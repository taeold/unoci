import { randomUUID } from "node:crypto";
import { IMAGE_FORMAT, cacheKey, imageDir, pullPolicy, writeMetadata } from "./image-cache.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BaseDisk } from "unkernel/node";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WASM_PATH = path.resolve(__dirname, "../wasm/unoci.wasm");
const PART_SIZE = 4 * 1024 * 1024; // 4 MiB aligned parts written directly to local .erofs

const KW_INIT_SCRIPT = `#!/run/kw-lower/bin/busybox sh
[ -r /etc/profile.d/unoci-env.sh ] && . /etc/profile.d/unoci-env.sh
[ -d /run/kw-lower/kw/distro/run ] && /run/kw-lower/bin/busybox cp -a /run/kw-lower/kw/distro/run/. /run/ 2>/dev/null || true
exec /run/kw-lower/bin/busybox init
`;

const KW_INITTAB = `::sysinit:/usr/lib/kw/rc
::sysinit:/usr/lib/kw/net
hvc0::respawn:/usr/bin/kwbox tty login
::respawn:/usr/bin/kwbox tty serve
::ctrlaltdel:/sbin/reboot
::shutdown:/usr/lib/kw/shutdown
`;

const encoder = new TextEncoder();
let cachedWasmModule = null;

async function loadUnociWasm() {
  if (!cachedWasmModule) {
    cachedWasmModule = await WebAssembly.compile(fs.readFileSync(WASM_PATH));
  }
  return cachedWasmModule;
}

export function parseImageRef(raw) {
  let clean = raw.trim().replace(/^https?:\/\/[^/]+\/v0\//i, "").replace(/^\/+/, "");
  let reference = "latest";
  const atIdx = clean.indexOf("@");
  if (atIdx !== -1) {
    reference = clean.slice(atIdx + 1);
    clean = clean.slice(0, atIdx);
    // Strip optional tag before @digest (e.g. mongo:7.0.34@sha256:...)
    const lastSlash = clean.lastIndexOf("/");
    const colonIdx = clean.indexOf(":", lastSlash + 1);
    if (colonIdx !== -1) clean = clean.slice(0, colonIdx);
  } else {
    const lastSlash = clean.lastIndexOf("/");
    const colonIdx = clean.indexOf(":", lastSlash + 1);
    if (colonIdx !== -1) {
      reference = clean.slice(colonIdx + 1);
      clean = clean.slice(0, colonIdx);
    }
  }

  let registry = "docker.io";
  let repo = clean;
  const firstSlash = clean.indexOf("/");
  if (firstSlash === -1) {
    repo = `library/${clean}`;
  } else {
    const firstSeg = clean.slice(0, firstSlash);
    if (firstSeg.includes(".") || firstSeg.includes(":") || firstSeg === "localhost") {
      registry = firstSeg.toLowerCase();
      repo = clean.slice(firstSlash + 1);
    }
  }
  const apiHost = registry === "docker.io" || registry === "index.docker.io"
    ? "registry-1.docker.io"
    : registry;
  const canonical = `${registry}/${repo}${reference.startsWith("sha256:") ? `@${reference}` : `:${reference}`}`;
  return { registry, apiHost, repo, reference, canonical };
}

function readDockerAuthHeader(registry) {
  try {
    const cfgPath = path.join(os.homedir(), ".docker", "config.json");
    if (!fs.existsSync(cfgPath)) return null;
    const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    const auths = cfg.auths || {};
    const candidates = registry === "docker.io"
      ? ["https://index.docker.io/v1/", "index.docker.io", "registry-1.docker.io", "docker.io"]
      : [registry, `https://${registry}`];
    for (const key of candidates) {
      const entry = auths[key];
      if (entry?.auth) return `Basic ${entry.auth}`;
    }
  } catch {}
  return null;
}

function parseWwwAuthenticate(header) {
  if (!header || !header.toLowerCase().startsWith("bearer ")) return null;
  const params = {};
  for (const m of header.slice(7).matchAll(/([a-zA-Z0-9_]+)="([^"]*)"/g)) {
    params[m[1]] = m[2];
  }
  return params.realm ? params : null;
}

async function registryFetch(url, { accept, token, basicAuth, signal } = {}) {
  const headers = {};
  if (accept) headers.Accept = accept;
  if (token) headers.Authorization = `Bearer ${token}`;
  else if (basicAuth) headers.Authorization = basicAuth;

  let res = await fetch(url, { headers, signal });
  if (res.status === 401) {
    const challenge = parseWwwAuthenticate(res.headers.get("www-authenticate"));
    if (challenge) {
      const tokenUrl = new URL(challenge.realm);
      if (challenge.service) tokenUrl.searchParams.set("service", challenge.service);
      if (challenge.scope) tokenUrl.searchParams.set("scope", challenge.scope);
      const tokenHeaders = basicAuth ? { Authorization: basicAuth } : {};
      const tokRes = await fetch(tokenUrl, { headers: tokenHeaders, signal });
      if (!tokRes.ok) throw new Error(`Registry token auth failed (${tokRes.status}) for ${tokenUrl}`);
      const tokJson = await tokRes.json();
      token = tokJson.token || tokJson.access_token;
      const retryHeaders = { ...headers, Authorization: `Bearer ${token}` };
      res = await fetch(url, { headers: retryHeaders, signal });
    }
  }
  return { res, token };
}

function buildEnvScript(envList) {
  const lines = (envList || [])
    .map((e) => {
      const eq = e.indexOf("=");
      if (eq <= 0) return "";
      const k = e.slice(0, eq);
      if (k === "IFS" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) return "";
      const v = e.slice(eq + 1).replace(/\0/g, "").replace(/'/g, "'\\''");
      return `export ${k}='${v}'`;
    })
    .filter(Boolean);
  return `${lines.join("\n")}\n`;
}

function parseExposedPorts(exposedObj) {
  if (!exposedObj || typeof exposedObj !== "object") return [];
  const ports = [];
  for (const key of Object.keys(exposedObj)) {
    const m = key.match(/^(\d+)(?:\/tcp)?$/i);
    if (m) ports.push(Number(m[1]));
  }
  return ports;
}

async function buildLocalErofs(ref, manifestDigest, config, layers, token, basicAuth, outFile, signal) {
  const wasmModule = await loadUnociWasm();
  const tmpFile = `${outFile}.${randomUUID()}.tmp`;
  const fd = fs.openSync(tmpFile, "w");

  let maxEnd = 0;
  let writeErr = null;
  let exports;

  const instance = await WebAssembly.instantiate(wasmModule, {
    env: {
      host_write_part: (partNo, ptr, len) => {
        try {
          const slice = new Uint8Array(exports.memory.buffer, ptr >>> 0, len >>> 0);
          const pos = (partNo - 1) * PART_SIZE;
          fs.writeSync(fd, slice, 0, slice.byteLength, pos);
          if (pos + slice.byteLength > maxEnd) maxEnd = pos + slice.byteLength;
          return 0;
        } catch (err) {
          writeErr = err;
          return -1;
        }
      },
    },
  });
  exports = instance.exports;

  const writeBytes = (bytes) => {
    const ptr = exports.wasm_alloc(bytes.length) >>> 0;
    new Uint8Array(exports.memory.buffer, ptr, bytes.length).set(bytes);
    return ptr;
  };
  const addFile = (filePath, content, mode = 0o644) => {
    const pb = encoder.encode(filePath);
    const db = typeof content === "string" ? encoder.encode(content) : content;
    const pPtr = writeBytes(pb);
    const dPtr = db.length > 0 ? writeBytes(db) : 0;
    try {
      const rc = exports.erofs_add_file(pPtr, pb.length, mode, dPtr, db.length);
      if (rc !== 0) throw new Error(`erofs_add_file(${filePath}) failed: ${rc}`);
    } finally {
      exports.wasm_free(pPtr, pb.length);
      if (dPtr) exports.wasm_free(dPtr, db.length);
    }
  };

  try {
    const volBytes = encoder.encode("kwroot");
    const volPtr = writeBytes(volBytes);
    try {
      // maxUnpackedMiB = 0 (unlimited locally), maxInodes = 0 (unlimited locally)
      const rc = exports.erofs_init(PART_SIZE, 1, volPtr, volBytes.length, 0, 0);
      if (rc !== 0) throw new Error(`erofs_init failed (${rc})`);
    } finally {
      exports.wasm_free(volPtr, volBytes.length);
    }

    for (let i = 0; i < layers.length; i++) {
      const layer = layers[i];
      const blobUrl = `https://${ref.apiHost}/v2/${ref.repo}/blobs/${layer.digest}`;
      const r = await registryFetch(blobUrl, { token, basicAuth, signal });
      token = r.token;
      if (!r.res.ok || !r.res.body) {
        throw new Error(`Failed to fetch layer ${layer.digest}: HTTP ${r.res.status}`);
      }
      let stream = r.res.body;
      const mt = layer.mediaType || "";
      if (mt.includes("gzip") || mt.endsWith(".tar+gzip")) {
        stream = stream.pipeThrough(new DecompressionStream("gzip"));
      } else if (mt.includes("zstd")) {
        throw new Error(`Unsupported zstd layer (${mt}) in ${ref.canonical}`);
      }

      const reader = stream.getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          const ptr = writeBytes(value);
          let rc = 0;
          try {
            rc = exports.erofs_push(ptr, value.byteLength);
          } finally {
            exports.wasm_free(ptr, value.byteLength);
          }
          if (writeErr) throw writeErr;
          if (rc !== 0) throw new Error(`erofs_push failed (${rc}) on layer ${i}`);
        }
      }
      if (i < layers.length - 1) {
        const rc = exports.erofs_next_layer();
        if (rc !== 0) throw new Error(`erofs_next_layer failed (${rc})`);
      }
    }

    const slug = ref.repo.replace(/^library\//, "").toLowerCase().replace(/[^a-z0-9]+/g, "").slice(0, 24) || "unoci";
    addFile("etc/profile.d/unoci-env.sh", buildEnvScript(config.env), 0o644);
    addFile("etc/inittab", KW_INITTAB, 0o644);
    addFile("usr/local/sbin/kw-init", KW_INIT_SCRIPT, 0o755);
    addFile("usr/lib/kw-distro", `${slug}\n`, 0o644);
    addFile("usr/lib/kw-image", `${manifestDigest}\n`, 0o644);

    const rc = exports.erofs_finish();
    if (writeErr) throw writeErr;
    if (rc !== 0) throw new Error(`erofs_finish failed (${rc})`);

    fs.closeSync(fd);
    fs.renameSync(tmpFile, outFile);
    return maxEnd;
  } catch (err) {
    try { fs.closeSync(fd); } catch {}
    fs.rmSync(tmpFile, { force: true });
    throw err;
  }
}

export function openLocalErofsDisk(erofsPath, digest, totalBytes) {
  let fd = null;
  const ensureFd = () => {
    if (fd === null) fd = fs.openSync(erofsPath, "r");
    return fd;
  };
  const diskBase = {
    size: totalBytes,
    identity: `unoci-direct:${IMAGE_FORMAT}:${digest}:${totalBytes}`,
    read(off, len) {
      const out = new Uint8Array(len);
      let readTotal = 0;
      const handle = ensureFd();
      while (readTotal < len) {
        const n = fs.readSync(handle, out, readTotal, len - readTotal, off + readTotal);
        if (n <= 0) break;
        readTotal += n;
      }
      return out;
    },
  };
  return {
    createDisk: () => new BaseDisk(diskBase),
    close: () => {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch {}
        fd = null;
      }
    },
  };
}

/**
 * Pull an arm64 OCI image directly from its registry (Docker Hub, GHCR, ECR, etc.)
 * and build a cached local EROFS disk using our bundled 107 KB unoci.wasm.
 * Zero dependency on unoci.dev!
 */
export async function pullDirectOci(image, cacheDir, opts = {}) {
  const ref = parseImageRef(image);
  const policy = pullPolicy(opts);
  const directDir = imageDir(cacheDir, "direct");
  fs.mkdirSync(directDir, { recursive: true });
  const safeRef = cacheKey(ref.canonical);
  const refMetaFile = path.join(directDir, `ref-${safeRef}.json`);

  if (policy !== "always" && fs.existsSync(refMetaFile)) {
    try {
      const meta = JSON.parse(fs.readFileSync(refMetaFile, "utf8"));
      const erofsPath = path.join(directDir, `${meta.hex}.erofs`);
      if (meta.canonical === ref.canonical && fs.statSync(erofsPath).size === meta.totalBytes) {
        const local = openLocalErofsDisk(erofsPath, meta.digest, meta.totalBytes);
        return {
          meta,
          source: "direct-cache",
          erofsPath,
          cacheDir,
          stats: { cacheHits: 1, netFetches: 0, netBytes: 0 },
          createDisk: local.createDisk,
          close: local.close,
        };
      }
    } catch {}
  }

  if (policy === "never") throw new Error(`No local image for ${ref.canonical} (--pull=never)`);
  opts.onLog?.(`unoci: pulling ${ref.canonical} (linux/arm64)`);
  const basicAuth = readDockerAuthHeader(ref.registry);
  const manifestAccept = [
    "application/vnd.oci.image.index.v1+json",
    "application/vnd.docker.distribution.manifest.list.v2+json",
    "application/vnd.oci.image.manifest.v1+json",
    "application/vnd.docker.distribution.manifest.v2+json",
  ].join(", ");

  const manifestUrl = `https://${ref.apiHost}/v2/${ref.repo}/manifests/${ref.reference}`;
  let { res, token } = await registryFetch(manifestUrl, { accept: manifestAccept, basicAuth, signal: opts.signal });
  if (!res.ok) {
    throw new Error(`Direct OCI manifest fetch failed (${res.status}) for ${ref.canonical}`);
  }
  let manifest = await res.json();
  let manifestDigest = res.headers.get("docker-content-digest") || "";

  // Multi-arch OCI Index / Docker Manifest List -> select linux/arm64
  if (Array.isArray(manifest.manifests)) {
    const arm64 = manifest.manifests.find(
      (m) =>
        m.platform?.os === "linux" &&
        (m.platform?.architecture === "arm64" || m.platform?.architecture === "aarch64") &&
        m.annotations?.["vnd.docker.reference.type"] !== "attestation-manifest",
    );
    if (!arm64?.digest) {
      throw new Error(`No linux/arm64 manifest found in ${ref.canonical}`);
    }
    manifestDigest = arm64.digest;
    const subUrl = `https://${ref.apiHost}/v2/${ref.repo}/manifests/${arm64.digest}`;
    const sub = await registryFetch(subUrl, {
      accept: "application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json",
      token,
      basicAuth,
      signal: opts.signal,
    });
    token = sub.token;
    if (!sub.res.ok) {
      throw new Error(`Direct OCI arm64 manifest fetch failed (${sub.res.status}) for ${ref.canonical}`);
    }
    manifest = await sub.res.json();
  }

  if (!manifest.config?.digest || !Array.isArray(manifest.layers)) {
    throw new Error(`Invalid OCI manifest for ${ref.canonical}`);
  }

  const cfgUrl = `https://${ref.apiHost}/v2/${ref.repo}/blobs/${manifest.config.digest}`;
  const cfgRes = await registryFetch(cfgUrl, { token, basicAuth, signal: opts.signal });
  token = cfgRes.token;
  if (!cfgRes.res.ok) {
    throw new Error(`Failed to fetch OCI config (${cfgRes.res.status}) for ${ref.canonical}`);
  }
  const rawCfg = await cfgRes.res.json();
  const c = rawCfg.config || {};
  const config = {
    env: Array.isArray(c.Env) ? c.Env : [],
    workingDir: c.WorkingDir || "/",
    entrypoint: Array.isArray(c.Entrypoint) ? c.Entrypoint : [],
    cmd: Array.isArray(c.Cmd) ? c.Cmd : [],
    user: c.User || "",
    exposedPorts: parseExposedPorts(c.ExposedPorts),
  };

  if (!manifestDigest) {
    manifestDigest = manifest.config.digest;
  }
  const hex = manifestDigest.replace(/^sha256:/, "");
  const erofsPath = path.join(directDir, `${hex}.erofs`);
  let totalBytes = 0;
  let netBytes = 0;
  if (fs.existsSync(erofsPath)) {
    totalBytes = fs.statSync(erofsPath).size;
  } else {
    netBytes = manifest.layers.reduce((acc, l) => acc + (l.size || 0), 0);
    opts.onLog?.(`unoci: converting ${manifest.layers.length} layers (${(netBytes / 1048576).toFixed(1)} MiB)`);
    totalBytes = await buildLocalErofs(ref, manifestDigest, config, manifest.layers, token, basicAuth, erofsPath, opts.signal);
  }

  const meta = {
    canonical: ref.canonical,
    repo: `${ref.registry}/${ref.repo}`,
    digest: manifestDigest,
    hex,
    totalBytes,
    config,
  };
  writeMetadata(refMetaFile, meta);

  const local = openLocalErofsDisk(erofsPath, meta.digest, meta.totalBytes);
  return {
    meta,
    source: "direct-oci",
    erofsPath,
    cacheDir,
    stats: { cacheHits: 0, netFetches: manifest.layers.length, netBytes },
    createDisk: local.createDisk,
    close: local.close,
  };
}
