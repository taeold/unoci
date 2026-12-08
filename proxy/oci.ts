/**
 * Zero-dependency, SSRF-hardened OCI Registry v2 client using only standard
 * Web Fetch, Web Crypto, and DecompressionStream.
 * Works identically in Cloudflare Workers, Bun, and Node 22+.
 */

import { StreamingSha256 } from "./sha256.ts";

export interface ParsedImageRef {
  registry: string;
  repo: string;
  reference: string;
}

export interface OciLayerDesc {
  digest: string;
  mediaType: string;
  size: number;
}

export interface ResolvedOciImage {
  ref: ParsedImageRef;
  manifestDigest: string;
  /** Top-level OCI Index / Manifest List digest if resolved from a multi-arch index. */
  indexDigest?: string;
  layers: OciLayerDesc[];
  config: {
    env: string[];
    workingDir: string;
    entrypoint: string[];
    cmd: string[];
  };
}

export class OciValidationError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "OciValidationError";
    this.status = status;
  }
}

export const SHA256_DIGEST_RE = /^sha256:[a-f0-9]{64}$/;
const REPO_NAME_RE = /^[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*$/;
const TAG_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;
const REGISTRY_HOST_RE =
  /^(?:localhost|[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+)(?::[0-9]{1,5})?$/i;

const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
const MAX_CONFIG_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 5;

const BLOCKED_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".localdomain",
  ".home.arpa",
  ".svc",
  ".cluster.local",
];
const METADATA_FETCH_TIMEOUT_MS = 15_000;
const BLOB_FETCH_TIMEOUT_MS = 120_000;

/**
 * Validate that an upstream OCI registry / auth / redirect URL is safe to fetch.
 * Blocks SSRF against cloud metadata, loopback, private IPs, userinfo confusion,
 * non-HTTPS schemes, and non-443 ports.
 */
export function assertSafeUpstreamUrl(rawUrl: string): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new OciValidationError(`invalid upstream URL: ${rawUrl}`);
  }

  if (url.username || url.password) {
    throw new OciValidationError("upstream URL must not contain credentials");
  }

  if (url.protocol !== "https:") {
    throw new OciValidationError(`upstream URL must use https: (${url.protocol})`);
  }
  if (url.port !== "" && url.port !== "443") {
    throw new OciValidationError(`upstream URL port ${url.port} is not allowed`);
  }

  const host = url.hostname.toLowerCase().replace(/\.+$/, "");
  if (!host || !host.includes(".")) {
    throw new OciValidationError(`upstream host "${host}" is not a public domain`);
  }
  // Reject IPv6 literals ([::1], etc.)
  if (host.startsWith("[") || host.includes(":")) {
    throw new OciValidationError(`IPv6 literal host "${host}" is not allowed`);
  }
  // Reject IPv4 literals (URL parser normalizes octal/hex/int IPs to dotted quad, plus guard numeric forms)
  if (/^(?:\d+\.)*\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) {
    throw new OciValidationError(`IP literal host "${host}" is not allowed`);
  }
  if (host === "localhost" || host === "metadata" || BLOCKED_HOST_SUFFIXES.some((s) => host.endsWith(s))) {
    throw new OciValidationError(`private/local host "${host}" is not allowed`);
  }

  return url;
}

export function validateParsedRef(ref: ParsedImageRef): ParsedImageRef {
  const registry = ref.registry.toLowerCase();
  if (!REGISTRY_HOST_RE.test(registry) || registry.length > 255) {
    throw new OciValidationError(`invalid registry hostname: ${ref.registry}`);
  }
  assertSafeUpstreamUrl(`https://${registry}/v2/`);

  if (!ref.repo || ref.repo.length > 256 || !REPO_NAME_RE.test(ref.repo)) {
    throw new OciValidationError(`invalid repository name: ${ref.repo}`);
  }
  if (!SHA256_DIGEST_RE.test(ref.reference) && !TAG_RE.test(ref.reference)) {
    throw new OciValidationError(`invalid image tag or digest: ${ref.reference}`);
  }
  return { registry, repo: ref.repo, reference: ref.reference };
}

export function parseImageRef(raw: string): ParsedImageRef {
  // Reject C0/C1 control chars, non-ASCII, whitespace, URL delimiters, and backslashes
  if (/[^\x21-\x7e]|[?#\\]/.test(raw)) {
    throw new OciValidationError("image reference contains invalid characters");
  }
  let clean = raw.trim().replace(/^\/+/, "");
  let reference = "latest";

  const atIdx = clean.indexOf("@");
  if (atIdx !== -1) {
    reference = clean.slice(atIdx + 1);
    clean = clean.slice(0, atIdx);
    // Reject extra '@' (e.g. docker.io@evil.com@sha256:...)
    if (reference.includes("@")) {
      throw new OciValidationError("image reference contains multiple '@' separators");
    }
  } else {
    const lastSlash = clean.lastIndexOf("/");
    const lastColon = clean.lastIndexOf(":");
    if (lastColon > lastSlash) {
      reference = clean.slice(lastColon + 1);
      clean = clean.slice(0, lastColon);
    }
  }

  const slashIdx = clean.indexOf("/");
  let registry = "registry-1.docker.io";
  let repo = clean;

  if (slashIdx === -1) {
    repo = `library/${clean}`;
  } else {
    const first = clean.slice(0, slashIdx);
    if (first.includes(".") || first.includes(":") || first.toLowerCase() === "localhost") {
      const firstLower = first.toLowerCase();
      registry =
        firstLower === "docker.io" || firstLower === "index.docker.io"
          ? "registry-1.docker.io"
          : firstLower;
      repo = clean.slice(slashIdx + 1);
      if (registry === "registry-1.docker.io" && !repo.includes("/")) {
        repo = `library/${repo}`;
      }
    } else {
      repo = clean;
    }
  }

  return validateParsedRef({ registry, repo, reference });
}

function parseWwwAuthenticate(header: string): Record<string, string> | null {
  const m = header.match(/^Bearer\s+(.+)$/i);
  if (!m) return null;
  const out: Record<string, string> = {};
  for (const part of m[1].matchAll(/([a-zA-Z0-9_-]+)="([^"]*)"/g)) {
    out[part[1]] = part[2];
  }
  return out;
}

async function safeFetch(
  initialUrl: string,
  headers: Record<string, string>,
  opts?: { fetchImpl?: typeof fetch; timeoutMs?: number }
): Promise<Response> {
  const doFetch = opts?.fetchImpl ?? fetch;
  const timeoutMs = opts?.timeoutMs ?? METADATA_FETCH_TIMEOUT_MS;
  let currentUrl = assertSafeUpstreamUrl(initialUrl);
  let currentHeaders: Record<string, string> = { ...headers };

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const init: RequestInit = {
      headers: currentHeaders,
      redirect: "manual",
    };
    if (timeoutMs > 0 && typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
      init.signal = AbortSignal.timeout(timeoutMs);
    }
    const res = await doFetch(currentUrl.toString(), init);

    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      if (!loc) return res;
      res.body?.cancel().catch(() => {});
      const nextUrl = assertSafeUpstreamUrl(new URL(loc, currentUrl).toString());
      // Never forward Authorization headers across origins!
      if (nextUrl.origin !== currentUrl.origin) {
        const nextHeaders: Record<string, string> = {};
        for (const [k, v] of Object.entries(currentHeaders)) {
          if (k.toLowerCase() !== "authorization") nextHeaders[k] = v;
        }
        currentHeaders = nextHeaders;
      }
      currentUrl = nextUrl;
      continue;
    }

    return res;
  }

  throw new Error(`too many redirects (>${MAX_REDIRECTS}) fetching ${initialUrl}`);
}

export async function ociFetch(
  url: string,
  opts: {
    accept?: string;
    token?: string;
    authHeader?: string;
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
  } = {}
): Promise<{ res: Response; token?: string }> {
  const headers: Record<string, string> = {};
  if (opts.accept) headers["Accept"] = opts.accept;
  if (opts.token) headers["Authorization"] = `Bearer ${opts.token}`;

  const targetUrl = assertSafeUpstreamUrl(url);
  let res = await safeFetch(url, headers, opts);
  if (res.status === 401) {
    const challenge = res.headers.get("www-authenticate");
    if (challenge) {
      const params = parseWwwAuthenticate(challenge);
      if (params?.realm) {
        res.body?.cancel().catch(() => {});
        const tokenUrl = assertSafeUpstreamUrl(params.realm);
        if (params.service) tokenUrl.searchParams.set("service", params.service);
        if (params.scope) tokenUrl.searchParams.set("scope", params.scope);
        const tokenHeaders: Record<string, string> = {};
        // Only forward caller authHeader when token realm shares the same origin as the target registry
        if (opts.authHeader && tokenUrl.origin === targetUrl.origin) {
          tokenHeaders["Authorization"] = opts.authHeader;
        }
        const tres = await safeFetch(tokenUrl.toString(), tokenHeaders, {
          ...opts,
          timeoutMs: METADATA_FETCH_TIMEOUT_MS,
        });
        if (!tres.ok) {
          throw new Error(`OCI token exchange failed (${tres.status}) at ${tokenUrl.origin}`);
        }
        const tj = (await readBoundedJson(tres, 256 * 1024)) as {
          token?: string;
          access_token?: string;
        };
        const tok = tj.token || tj.access_token;
        if (!tok) throw new Error("OCI token endpoint returned no token");
        headers["Authorization"] = `Bearer ${tok}`;
        res = await safeFetch(url, headers, opts);
        return { res, token: tok };
      }
    }
  }
  return { res, token: opts.token };
}

async function readBoundedBytes(res: Response, maxBytes: number): Promise<Uint8Array> {
  const cl = Number(res.headers.get("content-length") || "0");
  if (cl > maxBytes) {
    res.body?.cancel().catch(() => {});
    throw new OciValidationError(`upstream response too large (${cl} > ${maxBytes} bytes)`, 502);
  }
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > maxBytes) {
        reader.cancel().catch(() => {});
        throw new OciValidationError(`upstream response exceeded ${maxBytes} bytes`, 502);
      }
      chunks.push(value);
    }
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

async function readBoundedJson(res: Response, maxBytes: number): Promise<unknown> {
  const bytes = await readBoundedBytes(res, maxBytes);
  return JSON.parse(new TextDecoder().decode(bytes));
}

async function sha256Digest(bytes: Uint8Array): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  const hex = Array.from(new Uint8Array(hash))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `sha256:${hex}`;
}

async function verifiedManifestDigest(
  headerDigest: string | null,
  rawBytes: Uint8Array,
  expectedDigest?: string | null
): Promise<string> {
  const actual = await sha256Digest(rawBytes);
  if (expectedDigest && actual !== expectedDigest.toLowerCase()) {
    throw new OciValidationError(
      `manifest digest mismatch: expected ${expectedDigest.toLowerCase()}, got ${actual}`,
      502
    );
  }
  if (headerDigest) {
    const cleanHdr = headerDigest.trim().toLowerCase();
    if (SHA256_DIGEST_RE.test(cleanHdr) && cleanHdr !== actual) {
      throw new OciValidationError(
        `Docker-Content-Digest mismatch: header ${cleanHdr} != actual ${actual}`,
        502
      );
    }
  }
  return actual;
}

const MANIFEST_ACCEPT = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

export async function resolveArm64OciImage(
  rawRef: string,
  opts?: {
    authHeader?: string;
    mirrorOnly?: boolean;
    fetchImpl?: typeof fetch;
  }
): Promise<{ image: ResolvedOciImage; token?: string }> {
  let ref = parseImageRef(rawRef);

  const isDockerHub =
    ref.registry === "registry-1.docker.io" ||
    ref.registry === "mirror.gcr.io" ||
    ref.registry === "index.docker.io";
  const candidates: ParsedImageRef[] =
    isDockerHub && !opts?.authHeader
      ? opts?.mirrorOnly
        ? [{ ...ref, registry: "mirror.gcr.io" }]
        : [{ ...ref, registry: "mirror.gcr.io" }, { ...ref, registry: "registry-1.docker.io" }]
      : [ref];

  let first: { res: Response; token?: string } | null = null;
  let lastStatus = 0;
  for (const cand of candidates) {
    const attempt = await ociFetch(
      `https://${cand.registry}/v2/${cand.repo}/manifests/${cand.reference}`,
      {
        accept: MANIFEST_ACCEPT,
        authHeader: opts?.authHeader,
        fetchImpl: opts?.fetchImpl,
      }
    );
    if (attempt.res.ok) {
      ref = cand;
      first = attempt;
      break;
    }
    attempt.res.body?.cancel().catch(() => {});
    lastStatus = attempt.res.status;
  }

  if (!first) {
    if (opts?.mirrorOnly && isDockerHub && (lastStatus === 429 || lastStatus === 404)) {
      throw new Error(
        `${rawRef} is not cached in mirror.gcr.io (only popular public Docker Hub images are mirrored). Publish to ghcr.io and add your repo to allowlist.json, or self-host unoci.`
      );
    }
    throw new Error(`OCI manifest fetch failed (${lastStatus}) for ${rawRef}`);
  }
  const base = `https://${ref.registry}/v2/${ref.repo}`;
  let token = first.token;
  const firstBytes = await readBoundedBytes(first.res, MAX_MANIFEST_BYTES);
  const expectedFirstDigest = ref.reference.startsWith("sha256:") ? ref.reference.toLowerCase() : null;
  let manifestDigest = await verifiedManifestDigest(
    first.res.headers.get("docker-content-digest"),
    firstBytes,
    expectedFirstDigest
  );
  let indexDigest: string | undefined;
  let doc = JSON.parse(new TextDecoder().decode(firstBytes)) as Record<string, unknown>;

  // If multi-arch index / manifest list, select linux/arm64
  if (Array.isArray(doc.manifests)) {
    indexDigest = manifestDigest;
    const entries = doc.manifests as Array<{
      digest: string;
      mediaType?: string;
      platform?: { os?: string; architecture?: string; variant?: string };
    }>;
    const arm =
      entries.find(
        (m) => m.platform?.os === "linux" && m.platform?.architecture === "arm64" && m.platform?.variant === "v8"
      ) ??
      entries.find((m) => m.platform?.os === "linux" && m.platform?.architecture === "arm64");
    if (!arm) {
      throw new Error(`no linux/arm64 manifest found in ${rawRef}`);
    }
    if (typeof arm.digest !== "string" || !SHA256_DIGEST_RE.test(arm.digest)) {
      throw new OciValidationError(`invalid arm64 manifest digest in index: ${String(arm.digest)}`, 502);
    }
    const sub = await ociFetch(`${base}/manifests/${arm.digest}`, {
      accept: MANIFEST_ACCEPT,
      token,
      authHeader: opts?.authHeader,
      fetchImpl: opts?.fetchImpl,
    });
    if (!sub.res.ok) {
      throw new Error(`arm64 manifest fetch failed (${sub.res.status})`);
    }
    token = sub.token ?? token;
    const subBytes = await readBoundedBytes(sub.res, MAX_MANIFEST_BYTES);
    manifestDigest = await verifiedManifestDigest(
      sub.res.headers.get("docker-content-digest"),
      subBytes,
      arm.digest
    );
    doc = JSON.parse(new TextDecoder().decode(subBytes)) as Record<string, unknown>;
  }

  const rawLayers = Array.isArray(doc.layers) ? (doc.layers as OciLayerDesc[]) : [];
  const layers: OciLayerDesc[] = rawLayers.map((l) => {
    if (!l || typeof l.digest !== "string" || !SHA256_DIGEST_RE.test(l.digest)) {
      throw new OciValidationError(`invalid layer digest in manifest: ${String(l?.digest)}`, 502);
    }
    if (typeof l.size !== "number" || !Number.isFinite(l.size) || l.size < 0) {
      throw new OciValidationError(`invalid layer size for ${l.digest}`, 502);
    }
    return {
      digest: l.digest,
      mediaType: typeof l.mediaType === "string" ? l.mediaType : "",
      size: l.size,
    };
  });

  const configDesc = doc.config as { digest?: string } | undefined;
  let env: string[] = [];
  let workingDir = "/";
  let entrypoint: string[] = [];
  let cmd: string[] = [];

  if (configDesc?.digest) {
    if (!SHA256_DIGEST_RE.test(configDesc.digest)) {
      throw new OciValidationError(`invalid config digest: ${configDesc.digest}`, 502);
    }
    const cfgRes = await ociFetch(`${base}/blobs/${configDesc.digest}`, {
      token,
      authHeader: opts?.authHeader,
      fetchImpl: opts?.fetchImpl,
    });
    if (!cfgRes.res.ok) {
      cfgRes.res.body?.cancel().catch(() => {});
      throw new Error(`OCI config blob fetch failed (${cfgRes.res.status}) for ${configDesc.digest}`);
    }
    const cfgBytes = await readBoundedBytes(cfgRes.res, MAX_CONFIG_BYTES);
    const actualCfgDigest = await sha256Digest(cfgBytes);
    if (actualCfgDigest !== configDesc.digest.toLowerCase()) {
      throw new OciValidationError(
        `OCI config digest mismatch: expected ${configDesc.digest.toLowerCase()}, got ${actualCfgDigest}`,
        502
      );
    }
    const cfgJson = JSON.parse(new TextDecoder().decode(cfgBytes)) as {
      architecture?: string;
      os?: string;
      config?: { Env?: string[]; WorkingDir?: string; Entrypoint?: string[]; Cmd?: string[] };
    };
    if (cfgJson.architecture && cfgJson.architecture !== "arm64" && cfgJson.architecture !== "aarch64") {
      throw new Error(
        `image ${rawRef} is ${cfgJson.os || "linux"}/${cfgJson.architecture}-only (unkernel requires linux/arm64)`
      );
    }
    env = cfgJson.config?.Env ?? [];
    workingDir = cfgJson.config?.WorkingDir || "/";
    entrypoint = cfgJson.config?.Entrypoint ?? [];
    cmd = cfgJson.config?.Cmd ?? [];
  }

  return {
    token,
    image: {
      ref,
      manifestDigest,
      ...(indexDigest ? { indexDigest } : {}),
      layers,
      config: { env, workingDir, entrypoint, cmd },
    },
  };
}

/**
 * Fetch an OCI layer blob and return a ReadableStream of raw uncompressed tar bytes.
 * Enforces:
 *   1. Streaming compressed byte cap (defeats lying `layer.size`)
 *   2. Cryptographic SHA-256 verification of the raw blob against `layer.digest` before EOF
 *   3. Streaming post-decompression byte cap (defeats gzip bombs / trailing post-EOF payloads)
 */
export async function fetchLayerTarStream(
  ref: ParsedImageRef,
  layer: OciLayerDesc,
  opts?: {
    token?: string;
    authHeader?: string;
    maxCompressedBytes?: number;
    maxDecompressedBytes?: number;
    fetchImpl?: typeof fetch;
  }
): Promise<ReadableStream<Uint8Array>> {
  if (!SHA256_DIGEST_RE.test(layer.digest)) {
    throw new OciValidationError(`invalid layer digest: ${layer.digest}`);
  }
  const expectedHex = layer.digest.slice(7).toLowerCase();
  const url = `https://${ref.registry}/v2/${ref.repo}/blobs/${layer.digest}`;
  const { res } = await ociFetch(url, {
    token: opts?.token,
    authHeader: opts?.authHeader,
    timeoutMs: BLOB_FETCH_TIMEOUT_MS,
    fetchImpl: opts?.fetchImpl,
  });
  if (!res.ok || !res.body) {
    throw new Error(`failed to fetch OCI blob ${layer.digest}: ${res.status}`);
  }

  const cap = opts?.maxCompressedBytes ?? 0;
  const hasher = new StreamingSha256();
  let seenCompressed = 0;

  let body: ReadableStream<Uint8Array> = res.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        seenCompressed += chunk.byteLength;
        if (cap > 0 && seenCompressed > cap) {
          controller.error(
            new OciValidationError(`layer ${layer.digest} exceeded streaming cap (${cap} bytes)`, 413)
          );
          return;
        }
        hasher.update(chunk);
        controller.enqueue(chunk);
      },
      flush(controller) {
        const actualHex = hasher.digestHex();
        if (actualHex !== expectedHex) {
          controller.error(
            new OciValidationError(
              `layer digest mismatch: expected sha256:${expectedHex}, got sha256:${actualHex}`,
              502
            )
          );
        }
      },
    })
  );

  const isGzip =
    layer.mediaType.includes("gzip") ||
    layer.mediaType.endsWith(".tar+gzip") ||
    layer.mediaType.includes("tar.gzip");

  if (isGzip) {
    body = body.pipeThrough(
      new DecompressionStream("gzip") as unknown as TransformStream<Uint8Array, Uint8Array>
    );
  } else if (layer.mediaType.includes("zstd")) {
    throw new Error(
      `unsupported layer compression (${layer.mediaType}); only gzip and uncompressed tar are supported`
    );
  }

  const decompCap = opts?.maxDecompressedBytes ?? 0;
  if (decompCap > 0) {
    let seenDecompressed = 0;
    body = body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          seenDecompressed += chunk.byteLength;
          if (seenDecompressed > decompCap) {
            controller.error(
              new OciValidationError(
                `layer ${layer.digest} exceeded decompressed tar cap (${decompCap} bytes)`,
                413
              )
            );
            return;
          }
          controller.enqueue(chunk);
        },
      })
    );
  }

  return body;
}
