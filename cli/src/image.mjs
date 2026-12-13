import { IMAGE_FORMAT, cacheKey, imageDir, pullPolicy, writeMetadata } from "./image-cache.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BaseDisk } from "unkernel/node";
import { parseImageRef, pullDirectOci } from "./oci-direct.mjs";

const DEFAULT_UNOCI_URL = process.env.UNOCI_URL || "https://unoci.dev/v0";
const CHUNK_SIZE = 256 * 1024;

export function getCacheDir(customDir) {
  if (customDir) return customDir;
  if (process.env.UNOCI_CACHE_DIR) return process.env.UNOCI_CACHE_DIR;
  if (process.env.XDG_CACHE_HOME) return path.join(process.env.XDG_CACHE_HOME, "unoci");
  return path.join(os.homedir(), ".cache", "unoci");
}

async function openUnociRemote(image, cacheDir, opts = {}) {
  const baseUrl = (opts.unociUrl || DEFAULT_UNOCI_URL).replace(/\/+$/, "");
  const ref = parseImageRef(image);
  const remoteDir = imageDir(cacheDir, cacheKey(baseUrl));
  const metaCacheDir = path.join(remoteDir, "meta");
  const metaCacheFile = path.join(metaCacheDir, `${cacheKey(ref.canonical)}.json`);
  fs.mkdirSync(metaCacheDir, { recursive: true });

  let meta = null;
  if (pullPolicy(opts) !== "always" && fs.existsSync(metaCacheFile)) {
    try {
      meta = JSON.parse(fs.readFileSync(metaCacheFile, "utf8"));
    } catch {}
  }

  if (!meta) {
    const res = await fetch(`${baseUrl}/${ref.canonical}?meta`, { signal: opts.signal });
    if (!res.ok) {
      const err = res.headers.get("x-unoci-error") || `HTTP ${res.status}`;
      const e = new Error(`unoci remote resolve failed (${res.status}): ${err}`);
      e.status = res.status;
      throw e;
    }
    const raw = await res.json();
    const digest = raw.digest;
    const totalBytes = raw.totalBytes || raw.unpackedBytes;
    if (!digest || !totalBytes) {
      throw new Error(`Incomplete ?meta response for ${ref.canonical}`);
    }
    meta = {
      canonical: ref.canonical,
      repo: `${ref.registry}/${ref.repo}`,
      digest,
      hex: digest.replace(/^sha256:/, ""),
      totalBytes,
      config: raw.config || {},
    };
    writeMetadata(metaCacheFile, meta);
  }

  const chunkDir = path.join(remoteDir, "chunks", meta.hex, String(meta.totalBytes));
  fs.mkdirSync(chunkDir, { recursive: true });

  const url = `${baseUrl}/${meta.repo}@${meta.digest}`;
  const memChunks = new Map();
  const inFlight = new Map();
  const stats = { cacheHits: 0, netFetches: 0, netBytes: 0 };

  async function loadChunk(idx) {
    const cached = memChunks.get(idx);
    if (cached) return cached;

    const file = path.join(chunkDir, `${idx}.bin`);
    if (fs.existsSync(file)) {
      const data = new Uint8Array(fs.readFileSync(file));
      memChunks.set(idx, data);
      stats.cacheHits++;
      return data;
    }

    let p = inFlight.get(idx);
    if (!p) {
      p = (async () => {
        const start = idx * CHUNK_SIZE;
        const end = Math.min(meta.totalBytes - 1, start + CHUNK_SIZE - 1);
        const res = await fetch(url, { headers: { Range: `bytes=${start}-${end}` } });
        if (res.status !== 206 && res.status !== 200) {
          throw new Error(`Range fetch failed (${res.status}) for ${url} [${start}-${end}]`);
        }
        const buf = new Uint8Array(await res.arrayBuffer());
        const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
        fs.writeFileSync(tmp, buf);
        try {
          fs.renameSync(tmp, file);
        } catch {
          fs.rmSync(tmp, { force: true });
        }
        memChunks.set(idx, buf);
        stats.netFetches++;
        stats.netBytes += buf.byteLength;
        return buf;
      })().finally(() => inFlight.delete(idx));
      inFlight.set(idx, p);
    }
    return p;
  }

  const diskBase = {
    size: meta.totalBytes,
    identity: `unoci:${IMAGE_FORMAT}:${cacheKey(baseUrl)}:${meta.digest}:${meta.totalBytes}`,
    read(off, len) {
      const c0 = Math.floor(off / CHUNK_SIZE);
      const c1 = Math.floor((off + len - 1) / CHUNK_SIZE);

      let allSync = true;
      for (let c = c0; c <= c1; c++) {
        if (!memChunks.has(c)) {
          allSync = false;
          break;
        }
      }
      const assemble = () => {
        if (c0 === c1) {
          const s = off - c0 * CHUNK_SIZE;
          return memChunks.get(c0).subarray(s, s + len);
        }
        const out = new Uint8Array(len);
        for (let c = c0; c <= c1; c++) {
          const s = Math.max(off, c * CHUNK_SIZE);
          const e = Math.min(off + len, (c + 1) * CHUNK_SIZE);
          out.set(memChunks.get(c).subarray(s - c * CHUNK_SIZE, e - c * CHUNK_SIZE), s - off);
        }
        return out;
      };
      if (allSync) return assemble();

      const fetches = [];
      for (let c = c0; c <= c1; c++) fetches.push(loadChunk(c));
      return Promise.all(fetches).then(assemble);
    },
  };

  return {
    meta,
    source: "unoci.dev",
    cacheDir,
    stats,
    createDisk: () => new BaseDisk(diskBase),
    close: () => {},
  };
}

/**
 * Resolve an OCI image into a bootable unkernel BlockDevice handle.
 * - Direct OCI registry pull (local unoci.wasm EROFS) is the DEFAULT —
 *   no allowlist, works with private registries (~/.docker/config.json), zero server dependency.
 * - Pass `opts.remote: true` (or UNOCI_REMOTE=1 / opts.unociUrl) to stream 256 KiB chunks
 *   lazily from unoci.dev (or a self-hosted unoci proxy), falling back to direct OCI if unavailable.
 */
export async function openImage(image, opts = {}) {
  const cacheDir = getCacheDir(opts.cacheDir);
  const useRemote = Boolean(opts.remote || opts.unociUrl || process.env.UNOCI_REMOTE === "1");

  // Offline mode requires a complete local disk. Lazy disks may fetch on any read.
  if (pullPolicy(opts) === "never" || !useRemote) {
    return pullDirectOci(image, cacheDir, opts);
  }
  try {
    return await openUnociRemote(image, cacheDir, opts);
  } catch (err) {
    if (opts.signal?.aborted || opts.noFallback) throw err;
    if (opts.onLog) {
      opts.onLog(`unoci: ${image} unavailable on remote (${err.message}), pulling directly`);
    }
    return pullDirectOci(image, cacheDir, opts);
  }
}

export { parseImageRef };
