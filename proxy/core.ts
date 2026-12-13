/**
 * Runtime-agnostic unoci HTTP request handler.
 * Works identically on Cloudflare Workers (R2 or S3), Bun, and Node 22+ (S3 or local disk).
 *
 * Storage layout (unversioned, with cross-image shared layer deduplication):
 *   layer-data/<layerHex>.bin     Shared 4 KiB-aligned file payloads (60d TTL)
 *   layer-meta/<layerHex>.bin     Shared compact UOLX entry index (60d TTL)
 *   images/<manifestHex>.json     Tiny virtual EROFS extent map + OCI config & provenance (30d TTL)
 *   image-meta/<manifestHex>.meta Block 0 (KWDISTRO + superblock) + merged dirs/inodes (30d TTL)
 *   audit/repos/<reg>/<repo>/<hex>.json
 */

import { type AllowlistEnv, canonicalRepoId, checkImagePolicy, isDigestBlocked } from "./allowlist.ts";
import {
  fetchLayerTarStream,
  OciValidationError,
  parseImageRef,
  type OciImageConfig,
  type OciLayerDesc,
  type ParsedImageRef,
  type ResolvedOciImage,
  resolveArm64OciImage,
} from "./oci.ts";
import type { StorageBackend } from "./storage/types.ts";
import { ErofsLimitError, WasmErofsEncoder, WasmLayerExtractor } from "./wasm-erofs.ts";

export interface UnociConfig extends AllowlistEnv {
  MAX_LAYER_COMPRESSED_BYTES?: string;
  MAX_LAYER_UNPACKED_MIB?: string;
  MAX_IMAGE_UNPACKED_MIB?: string;
  MAX_LAYER_INODES?: string;
  MAX_LAYERS_PER_IMAGE?: string;
  MAX_REPO_CACHED_LAYERS?: string;
  MAX_TOTAL_CACHED_IMAGES?: string;
}

export interface UnociRuntime {
  storage: StorageBackend;
  wasmModule: WebAssembly.Module | Uint8Array | ArrayBuffer;
  config: UnociConfig;
  cache?: Cache;
  waitUntil?: (p: Promise<unknown>) => void;
  assetsFetch?: (request: Request) => Promise<Response>;
  fetchImpl?: typeof fetch;
}

interface VirtualExtent {
  /** Inclusive virtual start byte offset in the EROFS image. */
  start: number;
  /** Exclusive virtual end byte offset in the EROFS image. */
  end: number;
  /** Backing object key in storage. */
  key: string;
  /** Byte offset within the backing object corresponding to `start`. */
  srcOffset: number;
  /** Layer digest & compressed size metadata (for `?meta` responses). */
  layer?: { digest: string; size: number };
}

export interface VirtualImageManifest {
  digest: string;
  indexDigest?: string;
  repo?: string;
  totalBytes: number;
  metaBytes: number;
  inodes: number;
  metaBlkaddr: number;
  metaKey: string;
  codec?: "lz4-64k";
  config?: OciImageConfig;
  extents: VirtualExtent[];
}

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "Range, If-None-Match, Accept",
  "Access-Control-Expose-Headers":
    "Content-Length, Content-Range, Accept-Ranges, ETag, X-Unoci-Digest, X-Unoci-Cache, X-Unoci-Build-Ms, X-Unoci-Reused-Layers, X-Unoci-Error",
  "Cross-Origin-Resource-Policy": "cross-origin",
  "X-Content-Type-Options": "nosniff",
};

const BLOCK_SIZE = 4096;
const EXTENT_ALIGN_BLOCKS = 256; // 1 MiB virtual alignment -> aligned Range reads hit 1 shared extent
const CACHE_PAGE_BYTES = 1024 * 1024; // 1 MiB fixed Edge Cache pages prevent unaligned Range pollution
const MULTIPART_SIZE = 5 * 1024 * 1024; // 5 MiB minimum S3/R2 multipart part size
const LAYER_REFRESH_AGE_MS = 30 * 24 * 60 * 60 * 1000; // refresh shared layers >= 30d old (60d TTL vs 30d image TTL)
const ZERO_CHUNK_BYTES = 64 * 1024;

function parsePositiveInt(raw: string | undefined, fallback: number, allowZero = false): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n)) return fallback;
  if (allowZero ? n < 0 : n <= 0) return fallback;
  return n;
}

function imageAliasKey(indexDigest: string): string {
  return `image-aliases/${indexDigest.replace(/^sha256:/, "")}.json`;
}

// In-process request coalescing to prevent cache-miss stampedes within one isolate/server
const inFlightLayers = new Map<
  string,
  Promise<{ dataKey: string; dataBlocks: number; dataBytes: number; unpackedBytes: number; indexBytes: Uint8Array; cached: boolean }>
>();
const inFlightImages = new Map<
  string,
  Promise<{ manifest: VirtualImageManifest; hex: string; cached: boolean; reusedLayers: number; buildMs: number }>
>();

function layerDataKey(digest: string): string {
  return `layer-data/${digest.replace(/^sha256:/, "")}.bin`;
}

function layerMetaKey(digest: string): string {
  return `layer-meta/${digest.replace(/^sha256:/, "")}.bin`;
}

function imageManifestKey(manifestDigest: string): string {
  return `images/${manifestDigest.replace(/^sha256:/, "")}.json`;
}

function imageMetaKey(manifestDigest: string): string {
  return `image-meta/${manifestDigest.replace(/^sha256:/, "")}.meta`;
}

function jsonResponse(body: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  const errMsg =
    status >= 400 && body && typeof body === "object" && typeof (body as { error?: unknown }).error === "string"
      ? (body as { error: string }).error.replace(/[\r\n]+/g, " ").slice(0, 300)
      : null;
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...CORS_HEADERS,
      "Content-Type": "application/json",
      "X-Content-Type-Options": "nosniff",
      ...(errMsg ? { "X-Unoci-Error": errMsg } : {}),
      ...extraHeaders,
    },
  });
}

function parseRangeHeader(header: string, totalSize: number): { offset: number; length: number } | null {
  const m = header.match(/^bytes=(\d+)-(\d*)$/);
  if (!m) return null;
  const start = Number(m[1]);
  const end = m[2] ? Math.min(totalSize - 1, Number(m[2])) : totalSize - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return null;
  if (start < 0 || start >= totalSize || end < start) return null;
  return { offset: start, length: end - start + 1 };
}

const DEMO_CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval' https://static.cloudflareinsights.com",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' data:",
  "worker-src 'self' blob:",
  "connect-src 'self' https://cloudflareinsights.com",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join("; ");

export function withIsolationHeaders(res: Response): Response {
  const headers = new Headers(res.headers);
  headers.set("Cross-Origin-Opener-Policy", "same-origin");
  headers.set("Cross-Origin-Embedder-Policy", "require-corp");
  headers.set("Cross-Origin-Resource-Policy", "same-origin");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  headers.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  headers.set("Content-Security-Policy", DEMO_CSP);
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

/**
 * Parse a v0 distro URL path into an OCI image ref.
 * Canonical form: `/v0/<registry>/<repo>:<tag>` or `/v0/<registry>/<repo>@sha256:<hex>`.
 */
export function parseDirectDistroPath(pathname: string): string | null {
  let clean: string;
  try {
    clean = decodeURIComponent(pathname).replace(/^\/+/, "");
  } catch {
    return null;
  }
  if (!clean.startsWith("v0/")) return null;
  const ref = clean.slice(3);
  const slash = ref.indexOf("/");
  if (slash <= 0) return null;
  const first = ref.slice(0, slash).toLowerCase();
  const rest = ref.slice(slash + 1);
  if (!rest || !first.includes(".")) return null;
  return `${first}/${rest}`;
}

function buildKwDistroSlug(ref: ParsedImageRef): string {
  const slug = ref.repo
    .replace(/^library\//, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "")
    .slice(0, 24);
  return slug || "unoci";
}

export function buildUnociEnvScript(envList: string[]): string {
  const lines = envList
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

const KW_INIT_SCRIPT = `#!/run/kw-lower/bin/busybox sh
[ -r /etc/profile.d/unoci-env.sh ] && . /etc/profile.d/unoci-env.sh
exec /run/kw-lower/bin/busybox init
`;

const KW_INITTAB = `::sysinit:/usr/lib/kw/rc
::sysinit:/usr/lib/kw/net
hvc0::respawn:/usr/bin/kwbox tty login
::respawn:/usr/bin/kwbox tty serve
::ctrlaltdel:/sbin/reboot
::shutdown:/usr/lib/kw/shutdown
`;

// Pinned static aarch64 busybox:1.37-musl layer (~899 KiB gz / ~500 KiB LZ4) prepended as a
// shared bottom layer ONLY for distroless / FROM scratch images that lack /bin/sh, so unkernel's
// pre-pivot_root `chroot /mnt /bin/sh` check succeeds and users get a real shell + POSIX tools.
const DISTROLESS_SH_REF: ParsedImageRef = {
  registry: "mirror.gcr.io",
  repo: "library/busybox",
  reference: "1.37-musl",
};
const DISTROLESS_SH_LAYER: OciLayerDesc = {
  digest: "sha256:61debed77f7e72fe616a3e1979fb25c09fd55c1ef465ff2e3dfb0d7a9d52e96b",
  mediaType: "application/vnd.oci.image.layer.v1.tar+gzip",
  size: 899736,
};
// Distroless images (e.g. duckdb/duckdb) set root's login shell to /sbin/nologin in /etc/passwd,
// causing `kwbox tty login` on hvc0 (CLI `npx unkernel`) to respawn-loop. Override /etc/passwd
// ONLY when distroless BusyBox fallback is active.
const DISTROLESS_PASSWD = `root:x:0:0:root:/root:/bin/sh
nobody:x:65534:65534:nobody:/nonexistent:/bin/sh
nonroot:x:65532:65532:nonroot:/home/nonroot:/bin/sh
`;

function bgTask(runtime: UnociRuntime, promise: Promise<unknown>): Promise<void> {
  if (runtime.waitUntil) {
    runtime.waitUntil(promise);
    return Promise.resolve();
  }
  return promise.then(
    () => {},
    () => {}
  );
}

function isFreshEnough(uploaded?: Date): boolean {
  if (!uploaded) return true;
  return Date.now() - uploaded.getTime() < LAYER_REFRESH_AGE_MS;
}

function parseUolxDataBlocks(indexBytes: Uint8Array): number | null {
  if (
    indexBytes.byteLength < 16 ||
    indexBytes[0] !== 0x55 ||
    indexBytes[1] !== 0x4f ||
    indexBytes[2] !== 0x4c ||
    indexBytes[3] !== 0x58
  ) {
    return null;
  }
  const dv = new DataView(indexBytes.buffer, indexBytes.byteOffset, 16);
  // Require UOLX v3 (LZ4 64 KiB BIG_PCLUSTER layer-data) so v1/v2 layers auto-upgrade cleanly
  if (dv.getUint32(4, true) !== 3) return null;
  return dv.getUint32(8, true);
}

async function readStreamToBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value && value.byteLength > 0) {
      chunks.push(value);
      total += value.byteLength;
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

/**
 * Ensure one shared OCI layer exists in `layer-data/<sha>.bin` + `layer-meta/<sha>.bin`.
 * Reuses cached layers across all images (with staggered-TTL freshness check so no 30d
 * image manifest ever points to a 60d layer that could expire before it).
 */
async function ensureSharedLayer(
  runtime: UnociRuntime,
  ref: ParsedImageRef,
  layer: OciLayerDesc,
  opts: {
    token?: string;
    maxLayerUnpackedMiB: number;
    maxInodes: number;
    maxCompressedBytes: number;
  }
): Promise<{
  dataKey: string;
  dataBlocks: number;
  dataBytes: number;
  unpackedBytes: number;
  indexBytes: Uint8Array;
  cached: boolean;
}> {
  const inflightKey = layer.digest.toLowerCase();
  const pending = inFlightLayers.get(inflightKey);
  if (pending) {
    const res = await pending;
    return { ...res, cached: true };
  }

  const work = (async () => {
    const dKey = layerDataKey(layer.digest);
    const mKey = layerMetaKey(layer.digest);

    const metaHead = await runtime.storage.head(mKey);
    if (metaHead && isFreshEnough(metaHead.uploaded)) {
      const metaObj = await runtime.storage.get(mKey);
      if (metaObj) {
        const indexBytes = await readStreamToBytes(metaObj.body);
        const dataBlocks = parseUolxDataBlocks(indexBytes);
        if (dataBlocks !== null) {
          const dataBytes = dataBlocks * BLOCK_SIZE;
          const recordedUnpacked = Number(
            metaHead.customMetadata?.unpackedBytes ?? metaHead.customMetadata?.unpackedbytes ?? "0"
          );
          const unpackedBytes = Number.isFinite(recordedUnpacked) && recordedUnpacked > 0 ? recordedUnpacked : dataBytes;
          if (dataBlocks === 0) {
            return { dataKey: dKey, dataBlocks: 0, dataBytes: 0, unpackedBytes, indexBytes, cached: true };
          }
          const dataHead = await runtime.storage.head(dKey);
          if (dataHead && dataHead.size === dataBytes && isFreshEnough(dataHead.uploaded)) {
            return { dataKey: dKey, dataBlocks, dataBytes, unpackedBytes, indexBytes, cached: true };
          }
        }
      }
    }

    const httpMetadata = {
      contentType: "application/octet-stream",
      cacheControl: "public, max-age=31536000, immutable",
    };

    let mpuPromise: ReturnType<StorageBackend["createMultipartUpload"]> | null = null;
    let part1Pending: Uint8Array | null = null;
    let part1UploadPromise: Promise<void> | null = null;
    const uploadedParts: Array<{ partNumber: number; etag: string }> = [];

    try {
      const extractor = await WasmLayerExtractor.create(runtime.wasmModule, {
        partSize: MULTIPART_SIZE,
        maxUnpackedMiB: opts.maxLayerUnpackedMiB,
        maxEntries: opts.maxInodes,
        onPart: async (partNumber, bytes) => {
          if (partNumber === 1) {
            part1Pending = bytes;
            return;
          }
          if (!mpuPromise) {
            mpuPromise = runtime.storage.createMultipartUpload(dKey, { httpMetadata });
          }
          const activeMpu = await mpuPromise;
          if (part1Pending && !part1UploadPromise) {
            const p1 = part1Pending;
            part1Pending = null;
            part1UploadPromise = activeMpu.uploadPart(1, p1).then((u) => {
              uploadedParts.push(u);
            });
          }
          if (part1UploadPromise) await part1UploadPromise;
          const uploaded = await activeMpu.uploadPart(partNumber, bytes);
          uploadedParts.push(uploaded);
        },
      });

      // Allow tar header overhead (up to 64 MiB) above unpacked file payload limit
      const maxDecompressedBytes =
        opts.maxLayerUnpackedMiB > 0 ? (opts.maxLayerUnpackedMiB + 64) * 1024 * 1024 : 0;

      const tarStream = await fetchLayerTarStream(ref, layer, {
        token: opts.token,
        maxCompressedBytes: opts.maxCompressedBytes,
        maxDecompressedBytes,
        fetchImpl: runtime.fetchImpl,
      });
      const reader = tarStream.getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value && value.length > 0) {
          await extractor.push(value);
        }
      }

      const res = await extractor.finish();
      if (mpuPromise) {
        if (part1UploadPromise) await part1UploadPromise;
        const activeMpu = await mpuPromise;
        uploadedParts.sort((a, b) => a.partNumber - b.partNumber);
        await activeMpu.complete(uploadedParts);
      } else if (part1Pending) {
        await runtime.storage.put(dKey, part1Pending, {
          httpMetadata,
          customMetadata: { digest: layer.digest, blocks: String(res.dataBlocks) },
        });
      }

      await runtime.storage.put(mKey, res.indexBytes, {
        httpMetadata,
        customMetadata: {
          digest: layer.digest,
          blocks: String(res.dataBlocks),
          entries: String(res.entryCount),
          unpackedBytes: String(res.unpackedBytes),
        },
      });

      return {
        dataKey: dKey,
        dataBlocks: res.dataBlocks,
        dataBytes: res.dataBytes,
        unpackedBytes: res.unpackedBytes,
        indexBytes: res.indexBytes,
        cached: false,
      };
    } catch (err) {
      if (mpuPromise) {
        await mpuPromise.then((m) => m.abort()).catch(() => {});
      }
      throw err;
    }
  })();

  inFlightLayers.set(inflightKey, work);
  try {
    return await work;
  } finally {
    inFlightLayers.delete(inflightKey);
  }
}

async function loadVirtualManifest(
  runtime: UnociRuntime,
  hex: string,
  cacheOrigin: string,
  skipCache = false
): Promise<VirtualImageManifest | null> {
  const cache = runtime.cache;
  const mCacheKey = new Request(`${cacheOrigin}/_vimg/${hex}`, { method: "GET" });
  if (cache && !skipCache) {
    const hit = await cache.match(mCacheKey);
    if (hit) {
      const m = (await hit.json()) as VirtualImageManifest;
      if (m.config && m.metaBytes && m.codec === "lz4-64k") return m;
    }
  }
  const obj = await runtime.storage.get(imageManifestKey(hex));
  if (!obj) return null;
  const text = new TextDecoder().decode(await readStreamToBytes(obj.body));
  const manifest = JSON.parse(text) as VirtualImageManifest;
  if (!manifest.config || !manifest.metaBytes || manifest.codec !== "lz4-64k") return null;
  if (cache) {
    await bgTask(
      runtime,
      cache.put(
        mCacheKey,
        new Response(text, {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": "public, max-age=86400",
          },
        })
      )
    );
  }
  return manifest;
}

/**
 * Build a virtual extent-stitched EROFS image backed by shared `layer-data/<sha>.bin` objects
 * plus one compact per-image metadata blob (`image-meta/<hex>.meta`) and extent map (`images/<hex>.json`).
 */
async function ensureVirtualImage(
  runtime: UnociRuntime,
  image: ResolvedOciImage,
  canonicalRepo: string,
  cacheOrigin: string,
  opts: {
    token?: string;
    maxLayerUnpackedMiB: number;
    maxImageUnpackedMiB: number;
    maxInodes: number;
    maxCompressedBytes: number;
    forceRebuild?: boolean;
  }
): Promise<{
  manifest: VirtualImageManifest;
  hex: string;
  cached: boolean;
  reusedLayers: number;
  buildMs: number;
}> {
  const hex = image.manifestDigest.replace(/^sha256:/, "");
  if (!opts.forceRebuild) {
    const existing = await loadVirtualManifest(runtime, hex, cacheOrigin);
    if (existing) {
      return { manifest: existing, hex, cached: true, reusedLayers: image.layers.length, buildMs: 0 };
    }
  }

  const pending = inFlightImages.get(hex);
  if (pending) {
    const res = await pending;
    return { ...res, cached: true };
  }

  const work = (async () => {
    const t0 = Date.now();
    const maxImageUnpackedBytes = opts.maxImageUnpackedMiB > 0 ? opts.maxImageUnpackedMiB * 1024 * 1024 : 0;

    // Stitch metadata-first EROFS in a single Wasm encoder, releasing each layer's UOLX
    // index buffer immediately after applying it so Worker isolates never hold 20 buffers at once.
    const mKey = imageMetaKey(hex);
    const httpMetadata = {
      contentType: "application/octet-stream",
      cacheControl: "public, max-age=31536000, immutable",
    };

    const metaSink = (() => {
      let mpuPromise: ReturnType<StorageBackend["createMultipartUpload"]> | null = null;
      let singlePart: Uint8Array | null = null;
      let totalLen = 0;
      const uploadedParts: Array<{ partNumber: number; etag: string }> = [];
      return {
        onPart: async (partNumber: number, bytes: Uint8Array) => {
          totalLen += bytes.byteLength;
          // WasmErofsEncoder emits Parts 2..N first, then Part 1 LAST!
          if (partNumber === 1 && !mpuPromise) {
            singlePart = bytes;
            return;
          }
          if (!mpuPromise) {
            mpuPromise = runtime.storage.createMultipartUpload(mKey, {
              httpMetadata,
              customMetadata: { digest: image.manifestDigest, repo: canonicalRepo },
            });
          }
          const activeMpu = await mpuPromise;
          const uploaded = await activeMpu.uploadPart(partNumber, bytes);
          uploadedParts.push(uploaded);
        },
        commit: async (inodes: number, metaBlkaddr: number) => {
          if (mpuPromise) {
            const activeMpu = await mpuPromise;
            uploadedParts.sort((a, b) => a.partNumber - b.partNumber);
            await activeMpu.complete(uploadedParts);
          } else if (singlePart) {
            await runtime.storage.put(mKey, singlePart, {
              httpMetadata,
              customMetadata: {
                inodes: String(inodes),
                metaBlkaddr: String(metaBlkaddr),
                digest: image.manifestDigest,
                repo: canonicalRepo,
              },
            });
            singlePart = null;
          }
          return totalLen;
        },
        abort: async () => {
          if (mpuPromise) {
            await mpuPromise.then((m) => m.abort()).catch(() => {});
          }
        },
      };
    })();

    const encoder = await WasmErofsEncoder.create(runtime.wasmModule, {
      partSize: MULTIPART_SIZE,
      volumeName: "kwroot",
      ociWhiteouts: "flatten",
      maxUnpackedMiB: opts.maxImageUnpackedMiB,
      maxInodes: opts.maxInodes,
      onPart: metaSink.onPart,
    });

    const plannedLayers: Array<{
      layer: OciLayerDesc;
      dataKey: string;
      dataBlocks: number;
      relBaseBlk: number;
    }> = [];
    let relCurBlk = 0;
    let relEndBlk = 0;
    let totalImageUnpackedBytes = 0;
    let reusedLayers = 0;
    let usedDistrolessFallback = false;

    const applyLayer = (
      layer: OciLayerDesc,
      res: { dataKey: string; dataBlocks: number; indexBytes: Uint8Array },
      skipExisting = false
    ) => {
      let relBaseBlk = 0;
      if (res.dataBlocks > 0) {
        relBaseBlk = relCurBlk;
        relEndBlk = relBaseBlk + res.dataBlocks;
        relCurBlk = Math.ceil(relEndBlk / EXTENT_ALIGN_BLOCKS) * EXTENT_ALIGN_BLOCKS;
        plannedLayers.push({ layer, dataKey: res.dataKey, dataBlocks: res.dataBlocks, relBaseBlk });
      }
      encoder.applyLayerIndex(relBaseBlk, res.indexBytes, { skipExisting });
    };

    let stats;
    let metaTotalLen: number;
    try {
      for (const layer of image.layers) {
        const res = await ensureSharedLayer(runtime, image.ref, layer, {
          token: opts.token,
          maxLayerUnpackedMiB: opts.maxLayerUnpackedMiB,
          maxInodes: opts.maxInodes,
          maxCompressedBytes: opts.maxCompressedBytes,
        });
        totalImageUnpackedBytes += res.unpackedBytes;
        if (maxImageUnpackedBytes > 0 && totalImageUnpackedBytes > maxImageUnpackedBytes) {
          throw new ErofsLimitError("image exceeded unpacked size limit");
        }
        if (res.cached) reusedLayers++;
        applyLayer(layer, res, false);
      }

      // Distroless / FROM scratch support: if the image lacks /bin/sh (e.g. duckdb/duckdb or
      // Debian 12 merged-/usr distroless where /bin -> usr/bin), overlay one pinned static
      // busybox layer with skipExisting=true so existing image files & usrmerge symlinks stay intact.
      if (!encoder.hasPath("bin/sh")) {
        try {
          const bb = await ensureSharedLayer(runtime, DISTROLESS_SH_REF, DISTROLESS_SH_LAYER, {
            maxLayerUnpackedMiB: opts.maxLayerUnpackedMiB,
            maxInodes: opts.maxInodes,
            maxCompressedBytes: opts.maxCompressedBytes,
          });
          applyLayer(DISTROLESS_SH_LAYER, bb, true);
          usedDistrolessFallback = true;
        } catch {
          // Best-effort fallback; continue without busybox if mirror fetch fails
        }
      }

      encoder.setMetadataFirst(EXTENT_ALIGN_BLOCKS, relEndBlk);

      if (usedDistrolessFallback) {
        await encoder.addFile("etc/passwd", DISTROLESS_PASSWD, 0o644);
      }
      await encoder.addFile("etc/profile.d/unoci-env.sh", buildUnociEnvScript(image.config.env), 0o644);
      await encoder.addFile("etc/inittab", KW_INITTAB, 0o644);
      await encoder.addFile("usr/local/sbin/kw-init", KW_INIT_SCRIPT, 0o755);
      await encoder.addFile("usr/lib/kw-distro", `${buildKwDistroSlug(image.ref)}\n`, 0o644);
      await encoder.addFile("usr/lib/kw-image", `${image.manifestDigest}\n`, 0o644);

      stats = await encoder.finish();
      metaTotalLen = await metaSink.commit(stats.inodes, stats.metaBlkaddr);
    } catch (err) {
      await metaSink.abort();
      throw err;
    }

    const extents: VirtualExtent[] = [{ start: 0, end: metaTotalLen, key: mKey, srcOffset: 0 }];
    for (const p of plannedLayers) {
      const absStartBlk = stats.dataBaseBlk + p.relBaseBlk;
      extents.push({
        start: absStartBlk * BLOCK_SIZE,
        end: (absStartBlk + p.dataBlocks) * BLOCK_SIZE,
        key: p.dataKey,
        srcOffset: 0,
        layer: {
          digest: p.layer.digest,
          size: p.layer.size,
        },
      });
    }

    const manifest: VirtualImageManifest = {
      digest: image.manifestDigest,
      ...(image.indexDigest ? { indexDigest: image.indexDigest } : {}),
      repo: canonicalRepo,
      totalBytes: stats.totalBytes,
      metaBytes: metaTotalLen,
      inodes: stats.inodes,
      metaBlkaddr: stats.metaBlkaddr,
      metaKey: mKey,
      codec: "lz4-64k",
      config: image.config,
      extents,
    };
    const manifestText = JSON.stringify(manifest);
    await runtime.storage.put(imageManifestKey(hex), manifestText, {
      httpMetadata: {
        contentType: "application/json",
        cacheControl: "public, max-age=31536000, immutable",
      },
      customMetadata: {
        inodes: String(stats.inodes),
        totalBytes: String(stats.totalBytes),
        digest: image.manifestDigest,
        repo: canonicalRepo,
      },
    });

    if (image.indexDigest && image.indexDigest !== image.manifestDigest) {
      await bgTask(
        runtime,
        runtime.storage.put(
          imageAliasKey(image.indexDigest),
          JSON.stringify({ targetHex: hex, repo: canonicalRepo }),
          { httpMetadata: { contentType: "application/json" } }
        )
      );
    }

    if (runtime.cache) {
      await bgTask(
        runtime,
        runtime.cache.put(
          new Request(`${cacheOrigin}/_vimg/${hex}`, { method: "GET" }),
          new Response(manifestText, {
            status: 200,
            headers: {
              "Content-Type": "application/json",
              "Cache-Control": "public, max-age=86400",
            },
          })
        )
      );
    }

    return {
      manifest,
      hex,
      cached: false,
      reusedLayers,
      buildMs: Date.now() - t0,
    };
  })();

  inFlightImages.set(hex, work);
  try {
    return await work;
  } finally {
    inFlightImages.delete(hex);
  }
}

/**
 * Fetch one 1 MiB page of a backing storage object through Cloudflare Edge Cache.
 * Fixed page alignment prevents 1-byte-shifted Range pollution AND lets full-image GETs
 * share POP-cached 1 MiB blocks with Range reads.
 */
async function fetchCachedPage(
  runtime: UnociRuntime,
  key: string,
  pageIdx: number,
  cacheOrigin: string
): Promise<Uint8Array | null> {
  const cache = runtime.cache;
  const pageStart = pageIdx * CACHE_PAGE_BYTES;
  const cacheKey = new Request(`${cacheOrigin}/_r2p/${key}?p=${pageIdx}`, { method: "GET" });

  if (cache) {
    const hit = await cache.match(cacheKey);
    if (hit) {
      return new Uint8Array(await hit.arrayBuffer());
    }
  }

  const obj = await runtime.storage.get(key, {
    range: { offset: pageStart, length: CACHE_PAGE_BYTES },
  });
  if (!obj) return null;
  const bytes = await readStreamToBytes(obj.body);

  if (cache) {
    await bgTask(
      runtime,
      cache.put(
        cacheKey,
        new Response(bytes, {
          status: 200,
          headers: {
            "Content-Type": "application/octet-stream",
            "Cache-Control": "public, max-age=31536000, immutable",
          },
        })
      )
    );
  }
  return bytes;
}

/**
 * Fetch a byte slice `[relStart, relStart + length)` from a backing storage object.
 * When `runtime.cache` is present (Cloudflare Workers), reads through 1 MiB page-aligned
 * Edge Cache entries; otherwise streams directly from storage.
 */
async function fetchExtentSlice(
  runtime: UnociRuntime,
  ext: VirtualExtent,
  relStart: number,
  length: number,
  cacheOrigin: string
): Promise<ReadableStream<Uint8Array> | null> {
  if (!runtime.cache) {
    const obj = await runtime.storage.get(ext.key, { range: { offset: relStart, length } });
    return obj ? obj.body : null;
  }

  const firstPage = Math.floor(relStart / CACHE_PAGE_BYTES);
  const lastPage = Math.floor((relStart + length - 1) / CACHE_PAGE_BYTES);

  // Fast path: single page (99% of aligned Range reads) — fetch synchronously so missing extents return null -> 404
  if (firstPage === lastPage) {
    const pageBytes = await fetchCachedPage(runtime, ext.key, firstPage, cacheOrigin);
    if (!pageBytes) return null;
    const offInPage = relStart - firstPage * CACHE_PAGE_BYTES;
    const slice = pageBytes.subarray(offInPage, offInPage + length);
    return new ReadableStream<Uint8Array>({
      start(controller) {
        if (slice.byteLength > 0) controller.enqueue(slice);
        controller.close();
      },
    });
  }

  // Multi-page slice (or full-image GET): verify first page exists up front, then pull remaining pages on demand
  // so slow consumers never force the Worker isolate to buffer an entire image in RAM.
  const firstBytes = await fetchCachedPage(runtime, ext.key, firstPage, cacheOrigin);
  if (!firstBytes) return null;

  let nextPage = firstPage;
  let remaining = length;
  let pendingFirst: Uint8Array | null = firstBytes;

  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          while (remaining > 0 && nextPage <= lastPage) {
            let chunk: Uint8Array;
            if (pendingFirst !== null) {
              const firstOff = relStart - firstPage * CACHE_PAGE_BYTES;
              const take = Math.min(remaining, Math.max(0, pendingFirst.byteLength - firstOff));
              chunk = pendingFirst.subarray(firstOff, firstOff + take);
              pendingFirst = null;
            } else {
              const pageBytes = await fetchCachedPage(runtime, ext.key, nextPage, cacheOrigin);
              if (!pageBytes || pageBytes.byteLength === 0) {
                controller.error(new Error(`missing extent page ${ext.key}:${nextPage}`));
                return;
              }
              const take = Math.min(remaining, pageBytes.byteLength);
              chunk = pageBytes.subarray(0, take);
            }
            nextPage++;
            remaining -= chunk.byteLength;
            if (chunk.byteLength > 0) {
              controller.enqueue(chunk);
              if (remaining <= 0 || nextPage > lastPage) {
                controller.close();
              }
              return;
            }
          }
          controller.close();
        } catch (err) {
          controller.error(err);
        }
      },
    },
    { highWaterMark: 0 }
  );
}

type ByteSegment =
  | { kind: "zero"; len: number }
  | { kind: "extent"; ext: VirtualExtent; relStart: number; len: number };

function planSegments(extents: VirtualExtent[], start: number, endExclusive: number): ByteSegment[] {
  const segs: ByteSegment[] = [];
  let cursor = start;
  for (const ext of extents) {
    if (ext.end <= cursor) continue;
    if (ext.start >= endExclusive) break;
    if (ext.start > cursor) {
      segs.push({ kind: "zero", len: ext.start - cursor });
      cursor = ext.start;
    }
    const segEnd = Math.min(ext.end, endExclusive);
    const len = segEnd - cursor;
    if (len > 0) {
      segs.push({ kind: "extent", ext, relStart: ext.srcOffset + (cursor - ext.start), len });
      cursor = segEnd;
    }
  }
  if (cursor < endExclusive) {
    segs.push({ kind: "zero", len: endExclusive - cursor });
  }
  return segs;
}

function streamSegments(
  runtime: UnociRuntime,
  segments: ByteSegment[],
  cacheOrigin: string
): ReadableStream<Uint8Array> {
  let segIdx = 0;
  let zeroRem = 0;
  let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        for (;;) {
          if (activeReader) {
            const { value, done } = await activeReader.read();
            if (!done) {
              if (value && value.byteLength > 0) {
                controller.enqueue(value);
                return;
              }
              continue;
            }
            activeReader.releaseLock();
            activeReader = null;
          }

          if (zeroRem > 0) {
            const take = Math.min(zeroRem, ZERO_CHUNK_BYTES);
            zeroRem -= take;
            controller.enqueue(new Uint8Array(take));
            return;
          }

          if (segIdx >= segments.length) {
            controller.close();
            return;
          }

          const seg = segments[segIdx++];
          if (seg.kind === "zero") {
            zeroRem = seg.len;
            continue;
          }

          const sliceStream = await fetchExtentSlice(runtime, seg.ext, seg.relStart, seg.len, cacheOrigin);
          if (!sliceStream) {
            controller.error(new Error(`missing extent ${seg.ext.key}`));
            return;
          }
          activeReader = sliceStream.getReader();
        }
      } catch (err) {
        if (activeReader) {
          await activeReader.cancel(err).catch(() => {});
          activeReader = null;
        }
        controller.error(err);
      }
    },
    async cancel(reason) {
      if (activeReader) {
        await activeReader.cancel(reason).catch(() => {});
        activeReader = null;
      }
    },
  });
}

/**
 * Serve a virtual extent-stitched EROFS image over HEAD, GET, and HTTP 206 Range.
 */
async function serveVirtualErofs(
  request: Request,
  runtime: UnociRuntime,
  manifest: VirtualImageManifest,
  cacheOrigin: string,
  isImmutable: boolean,
  extraHeaders: Record<string, string> = {}
): Promise<Response> {
  const immutableCC = "public, max-age=31536000, immutable";
  const baseHeaders: Record<string, string> = {
    ...CORS_HEADERS,
    "Accept-Ranges": "bytes",
    "Content-Type": "application/octet-stream",
    "Cache-Control": isImmutable ? immutableCC : "public, max-age=300",
    ...extraHeaders,
  };

  if (request.method === "HEAD") {
    return new Response(null, {
      status: 200,
      headers: {
        ...baseHeaders,
        "Content-Length": String(manifest.totalBytes),
      },
    });
  }

  const rangeHdr = request.headers.get("range");
  if (rangeHdr) {
    const parsed = parseRangeHeader(rangeHdr, manifest.totalBytes);
    if (!parsed) {
      return new Response("range not satisfiable", {
        status: 416,
        headers: { ...CORS_HEADERS, "Content-Range": `bytes */${manifest.totalBytes}` },
      });
    }
    const start = parsed.offset;
    const length = parsed.length;
    const end = start + length - 1;
    // Digest URLs are immutable forever; mutable tag URLs MUST share one short TTL across all
    // offsets so an upstream tag update can never mix a fresh superblock with stale body chunks.
    const rangeCC = isImmutable ? immutableCC : "public, max-age=300";
    const respHeaders: Record<string, string> = {
      ...baseHeaders,
      "Cache-Control": rangeCC,
      "Content-Length": String(length),
      "Content-Range": `bytes ${start}-${end}/${manifest.totalBytes}`,
    };

    const segments = planSegments(manifest.extents, start, end + 1);
    // Fast path: 1 single extent (99% of unkernel Range reads with 1 MiB alignment)
    if (segments.length === 1 && segments[0].kind === "extent") {
      const seg = segments[0];
      const stream = await fetchExtentSlice(runtime, seg.ext, seg.relStart, seg.len, cacheOrigin);
      if (!stream) return new Response("not found", { status: 404, headers: CORS_HEADERS });
      return new Response(stream, { status: 206, headers: respHeaders });
    }
    if (segments.length === 1 && segments[0].kind === "zero") {
      return new Response(new Uint8Array(segments[0].len), { status: 206, headers: respHeaders });
    }

    return new Response(streamSegments(runtime, segments, cacheOrigin), {
      status: 206,
      headers: respHeaders,
    });
  }

  // Full GET (e.g. curl or unbox downloading entire EROFS to disk)
  const segments = planSegments(manifest.extents, 0, manifest.totalBytes);
  return new Response(streamSegments(runtime, segments, cacheOrigin), {
    status: 200,
    headers: {
      ...baseHeaders,
      "Content-Length": String(manifest.totalBytes),
    },
  });
}

function serveVirtualMetadata(
  manifest: VirtualImageManifest,
  hex: string,
  isImmutable: boolean,
  extraHeaders: Record<string, string> = {}
): Response {
  const layers = manifest.extents
    .filter((e) => e.layer)
    .map((e) => ({
      digest: e.layer!.digest,
      size: e.layer!.size,
    }));
  return jsonResponse(
    {
      digest: manifest.digest,
      hex,
      totalBytes: manifest.totalBytes,
      metaBytes: manifest.metaBytes,
      inodes: manifest.inodes,
      metaBlkaddr: manifest.metaBlkaddr,
      config: manifest.config || {
        env: [],
        workingDir: "/",
        entrypoint: [],
        cmd: [],
      },
      layers,
    },
    200,
    {
      "Cache-Control": isImmutable ? "public, max-age=31536000, immutable" : "public, max-age=300",
      ...extraHeaders,
    }
  );
}

function isManifestBlocked(manifest: VirtualImageManifest, env: UnociConfig): boolean {
  if (isDigestBlocked(manifest.digest, env)) return true;
  if (manifest.indexDigest && isDigestBlocked(manifest.indexDigest, env)) return true;
  for (const ext of manifest.extents) {
    if (ext.layer?.digest && isDigestBlocked(ext.layer.digest, env)) return true;
  }
  return false;
}

function handleError(err: unknown): Response {
  if (err instanceof ErofsLimitError) {
    return jsonResponse({ error: err.message }, 413);
  }
  if (err instanceof OciValidationError) {
    return jsonResponse({ error: err.message }, err.status);
  }
  const msg = err instanceof Error ? err.message : String(err);
  // Expose safe OCI resolution messages; redact internal storage/S3/filesystem details
  const isSafeOciError =
    /^(?:OCI |no linux\/arm64 |arm64 manifest |image .+ is .+-only|unsupported layer |failed to fetch OCI |.+ is not cached in mirror\.gcr\.io)/.test(
      msg
    );
  if (!isSafeOciError) {
    console.error(JSON.stringify({ event: "internal_error", error: msg }));
    return jsonResponse({ error: "upstream or storage error" }, 502);
  }
  return jsonResponse({ error: msg }, 502);
}

export async function handleUnociRequest(request: Request, runtime: UnociRuntime): Promise<Response> {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  const env = runtime.config;
  const url = new URL(request.url);
  const path = url.pathname;

  // 1. Versioned v0 distro endpoint:
  //    GET|HEAD /v0/docker.io/python:3.15-alpine
  //    GET|HEAD /v0/ghcr.io/astral-sh/uv:python3.15-alpine
  const directRef = parseDirectDistroPath(path);
  if (directRef !== null) {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("method not allowed", { status: 405, headers: CORS_HEADERS });
    }
    try {
      const parsedRef = parseImageRef(directRef);
      const policy = checkImagePolicy(parsedRef, env);
      if (!policy.allowed) {
        return jsonResponse({ error: policy.reason }, 403);
      }

      const isImmutable = parsedRef.reference.startsWith("sha256:");
      const repoId = policy.canonicalRepo;
      const allowAll = env.UNOCI_ALLOW_ALL === "true" || env.UNOCI_ALLOW_ALL === "1";

      // Preserve exact OCI tag case in resolveCacheKey (tags are case-sensitive)
      const cache = runtime.cache;
      const resolveKeyPath = `${repoId}:${parsedRef.reference}`;
      const resolveCacheKey = new Request(
        `${url.origin}/_meta/resolve/${encodeURIComponent(resolveKeyPath)}`,
        { method: "GET" }
      );
      let cachedHex: string | null = isImmutable ? parsedRef.reference.slice(7) : null;
      if (!cachedHex && cache) {
        const hit = await cache.match(resolveCacheKey);
        if (hit) {
          const j = (await hit.json()) as { hex?: string };
          if (j.hex && /^[a-f0-9]{64}$/.test(j.hex)) cachedHex = j.hex;
        }
      } else if (cachedHex) {
        const directManifest = await loadVirtualManifest(runtime, cachedHex, url.origin);
        if (!directManifest) {
          // Multi-arch @sha256:<indexHex> alias lookup (works both with and without runtime.cache)
          let aliased: string | null = null;
          if (cache) {
            const hit = await cache.match(resolveCacheKey);
            if (hit) {
              const j = (await hit.json()) as { hex?: string };
              if (j.hex && /^[a-f0-9]{64}$/.test(j.hex)) aliased = j.hex;
            }
          }
          if (!aliased) {
            const aliasObj = await runtime.storage.get(imageAliasKey(cachedHex));
            if (aliasObj) {
              try {
                const j = JSON.parse(new TextDecoder().decode(await readStreamToBytes(aliasObj.body))) as {
                  targetHex?: string;
                  repo?: string;
                };
                if (
                  j.targetHex &&
                  /^[a-f0-9]{64}$/.test(j.targetHex) &&
                  (allowAll || !j.repo || canonicalRepoId(j.repo) === repoId)
                ) {
                  aliased = j.targetHex;
                }
              } catch {
                // ignore corrupt alias
              }
            }
          }
          if (aliased) cachedHex = aliased;
        }
      }

      // Require explicit `?meta` query param so binary EROFS and JSON metadata never share one CDN URL
      const wantsJson = request.method === "GET" && !request.headers.has("range") && url.searchParams.has("meta");

      let staleManifestHex: string | null = null;
      if (cachedHex) {
        if (isDigestBlocked(cachedHex, env)) {
          return new Response("image blocked", { status: 451, headers: CORS_HEADERS });
        }
        const cachedManifest = await loadVirtualManifest(runtime, cachedHex, url.origin);
        const provenanceOk =
          cachedManifest &&
          (allowAll || !isImmutable || !cachedManifest.repo || canonicalRepoId(cachedManifest.repo) === repoId);
        if (cachedManifest && provenanceOk) {
          if (isManifestBlocked(cachedManifest, env)) {
            return new Response("image blocked", { status: 451, headers: CORS_HEADERS });
          }
          if (wantsJson) {
            return serveVirtualMetadata(cachedManifest, cachedHex, isImmutable, {
              ETag: `"meta-lz464k-${cachedHex}"`,
              "X-Unoci-Digest": `sha256:${cachedHex}`,
              "X-Unoci-Cache": "HIT",
            });
          }
          const res = await serveVirtualErofs(
            request,
            runtime,
            cachedManifest,
            url.origin,
            isImmutable,
            {
              ETag: `"lz464k-${cachedHex}"`,
              "X-Unoci-Digest": `sha256:${cachedHex}`,
              "X-Unoci-Cache": "HIT",
            }
          );
          if (res.status !== 404) {
            return res;
          }
          // Backing R2 blob expired while POP Edge Cache still held /_vimg/<hex>: evict and force rebuild.
          staleManifestHex = cachedHex;
          if (cache) {
            await cache.delete(new Request(`${url.origin}/_vimg/${cachedHex}`, { method: "GET" })).catch(() => {});
          }
        }
      }

      const maxCompressed = parsePositiveInt(env.MAX_LAYER_COMPRESSED_BYTES, 100 * 1024 * 1024);
      const maxLayerUnpackedMiB = parsePositiveInt(env.MAX_LAYER_UNPACKED_MIB, 384);
      const maxImageUnpackedMiB = parsePositiveInt(env.MAX_IMAGE_UNPACKED_MIB, 512);
      const maxInodes = parsePositiveInt(env.MAX_LAYER_INODES, 80_000);
      const maxLayers = parsePositiveInt(env.MAX_LAYERS_PER_IMAGE, 20);
      const maxRepoCached = parsePositiveInt(env.MAX_REPO_CACHED_LAYERS, 50, true);
      const maxTotalImages = parsePositiveInt(env.MAX_TOTAL_CACHED_IMAGES, 1000, true);

      const { image, token } = await resolveArm64OciImage(directRef, {
        mirrorOnly: policy.mirrorOnly,
        fetchImpl: runtime.fetchImpl,
      });
      const hex = image.manifestDigest.replace(/^sha256:/, "");
      if (
        isDigestBlocked(hex, env) ||
        (image.indexDigest && isDigestBlocked(image.indexDigest, env)) ||
        image.layers.some((l) => isDigestBlocked(l.digest, env))
      ) {
        return new Response("image blocked", { status: 451, headers: CORS_HEADERS });
      }
      if (image.layers.length > maxLayers) {
        return jsonResponse({ error: `image has ${image.layers.length} layers (max ${maxLayers})` }, 413);
      }
      let totalGz = 0;
      for (const l of image.layers) {
        if (l.size > maxCompressed) {
          return jsonResponse(
            { error: `layer ${l.digest} exceeds compressed size cap (${l.size} > ${maxCompressed} bytes)` },
            413
          );
        }
        totalGz += l.size;
      }

      const auditPrefix = `audit/repos/${repoId}/`;
      const isStaleRebuild = staleManifestHex !== null && hex === staleManifestHex;
      const already = isStaleRebuild ? true : await runtime.storage.head(imageManifestKey(hex));
      if (!already && maxTotalImages > 0) {
        const allCached = await runtime.storage.list({ prefix: "images/", limit: maxTotalImages + 1 });
        if (allCached.objects.length >= maxTotalImages) {
          console.log(JSON.stringify({ event: "global_cache_cap_reached", limit: maxTotalImages, repo: repoId }));
          return jsonResponse({ error: `public cache capacity reached (${maxTotalImages} images)` }, 503);
        }
      }
      // Enforce per-repository quota across ALL registries including mirror.gcr.io
      if (!already && maxRepoCached > 0) {
        const listed = await runtime.storage.list({ prefix: auditPrefix, limit: maxRepoCached + 1 });
        if (listed.objects.length >= maxRepoCached) {
          console.log(JSON.stringify({ event: "repo_budget_exceeded", repo: repoId, limit: maxRepoCached }));
          return jsonResponse({ error: `repository ${repoId} exceeded cached quota (${maxRepoCached})` }, 429);
        }
      }

      const built = await ensureVirtualImage(runtime, image, repoId, url.origin, {
        token,
        maxLayerUnpackedMiB,
        maxImageUnpackedMiB,
        maxInodes,
        maxCompressedBytes: maxCompressed,
        forceRebuild: isStaleRebuild,
      });

      if (cache) {
        await bgTask(
          runtime,
          cache.put(
            resolveCacheKey,
            new Response(JSON.stringify({ hex: built.hex }), {
              status: 200,
              headers: {
                "Content-Type": "application/json",
                "Cache-Control": isImmutable ? "public, max-age=31536000, immutable" : "public, max-age=300",
              },
            })
          )
        );
      }

      if (!built.cached) {
        const record = {
          event: "image_built",
          repo: repoId,
          ref: image.ref.reference,
          digest: image.manifestDigest,
          hex: built.hex,
          layers: image.layers.length,
          reusedLayers: built.reusedLayers,
          gzBytes: totalGz,
          erofsBytes: built.manifest.totalBytes,
          inodes: built.manifest.inodes,
          buildMs: built.buildMs,
          createdAt: new Date().toISOString(),
        };
        console.log(JSON.stringify(record));
        await bgTask(
          runtime,
          runtime.storage.put(`${auditPrefix}${built.hex}.json`, JSON.stringify(record), {
            httpMetadata: { contentType: "application/json" },
          })
        );
      }

      if (wantsJson) {
        return serveVirtualMetadata(built.manifest, built.hex, isImmutable, {
          ETag: `"meta-lz464k-${built.hex}"`,
          "X-Unoci-Digest": `sha256:${built.hex}`,
          "X-Unoci-Cache": built.cached ? "HIT" : "MISS",
          "X-Unoci-Build-Ms": String(built.buildMs),
          "X-Unoci-Reused-Layers": `${built.reusedLayers}/${image.layers.length}`,
        });
      }
      return serveVirtualErofs(request, runtime, built.manifest, url.origin, isImmutable, {
        ETag: `"lz464k-${built.hex}"`,
        "X-Unoci-Digest": `sha256:${built.hex}`,
        "X-Unoci-Cache": built.cached ? "HIT" : "MISS",
        "X-Unoci-Build-Ms": String(built.buildMs),
        "X-Unoci-Reused-Layers": `${built.reusedLayers}/${image.layers.length}`,
      });
    } catch (err) {
      return handleError(err);
    }
  }

  // 2. Health endpoint
  if (path === "/healthz") {
    return jsonResponse({
      service: "unoci",
      version: "v0",
      example: `${url.origin}/v0/docker.io/python:3.15-alpine`,
    });
  }

  // 3. Static demo site with COOP/COEP headers (og.png stays cross-origin for social crawlers)
  if (runtime.assetsFetch) {
    const assetRes = await runtime.assetsFetch(request);
    if (path === "/og.png") {
      const headers = new Headers(assetRes.headers);
      headers.set("Cross-Origin-Resource-Policy", "cross-origin");
      headers.set("X-Content-Type-Options", "nosniff");
      return new Response(assetRes.body, {
        status: assetRes.status,
        statusText: assetRes.statusText,
        headers,
      });
    }
    return withIsolationHeaders(assetRes);
  }

  return jsonResponse({ error: "not found" }, 404);
}
