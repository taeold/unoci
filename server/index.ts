/**
 * Standalone self-hosted HTTP server for unoci (Bun / Node 22+, Cloud Run / Fly / Docker).
 *
 * Storage selection:
 *   - S3-compatible object store when S3_ENDPOINT + S3_BUCKET + S3_ACCESS_KEY_ID + S3_SECRET_ACCESS_KEY are set
 *     (AWS S3, Cloudflare R2 S3 API, GCS S3 interop, MinIO, Tigris, Backblaze B2)
 *   - Local filesystem cache (`UNOCI_DATA_DIR`, default `./data`) otherwise
 *
 * Usage:
 *   bun server/index.ts
 *   PORT=8080 UNOCI_ALLOW_ALL=true bun server/index.ts
 */

import { createReadStream, existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

import { handleUnociRequest, type UnociConfig } from "../proxy/core.ts";
import { FsStorage } from "../proxy/storage/fs.ts";
import { S3Storage } from "../proxy/storage/s3.ts";
import type { StorageBackend } from "../proxy/storage/types.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
};

function findWasmPath(explicit?: string): string {
  const candidates = [
    explicit,
    path.join(REPO_ROOT, "unoci.wasm"),
    path.join(REPO_ROOT, "worker/src/unoci.wasm"),
    path.join(REPO_ROOT, "target/wasm32-unknown-unknown/release/unoci.wasm"),
  ].filter((p): p is string => Boolean(p));

  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  throw new Error(
    `unoci.wasm not found (checked: ${candidates.join(", ")}). Build it with: cargo build --release --target wasm32-unknown-unknown --lib`
  );
}

function createStaticAssetsFetch(staticDir: string): (req: Request) => Promise<Response> {
  const absRoot = path.resolve(staticDir);
  return async (req: Request): Promise<Response> => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      return new Response("method not allowed", { status: 405 });
    }
    const url = new URL(req.url);
    let rel = url.pathname;
    try {
      rel = decodeURIComponent(rel);
    } catch {
      return new Response("bad request", { status: 400 });
    }
    if (rel === "/" || rel === "") rel = "/index.html";
    // Collapse duplicate leading slashes so /%2f_headers or //_headers cannot bypass checks
    rel = rel.replace(/^\/+/, "/");
    if (rel.includes("\0") || rel.includes("\\") || rel === "/_headers" || /(?:^|\/)\./.test(rel)) {
      return new Response("not found", { status: 404 });
    }

    const fullPath = path.resolve(absRoot, `.${rel}`);
    if (fullPath !== absRoot && !fullPath.startsWith(`${absRoot}${path.sep}`)) {
      return new Response("forbidden", { status: 403 });
    }

    let st;
    try {
      st = await fs.stat(fullPath);
      if (!st.isFile()) return new Response("not found", { status: 404 });
    } catch {
      return new Response("not found", { status: 404 });
    }

    const ext = path.extname(fullPath).toLowerCase();
    const contentType = MIME_TYPES[ext] || "application/octet-stream";
    const headers: Record<string, string> = {
      "Content-Type": contentType,
      "Content-Length": String(st.size),
      "Cache-Control": rel.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "public, max-age=60",
    };
    if (req.method === "HEAD") {
      return new Response(null, { status: 200, headers });
    }
    const stream = Readable.toWeb(createReadStream(fullPath)) as unknown as ReadableStream<Uint8Array>;
    return new Response(stream, { status: 200, headers });
  };
}

export function createStorageFromEnv(env: Record<string, string | undefined>): {
  storage: StorageBackend;
  label: string;
} {
  const endpoint = env.S3_ENDPOINT || env.AWS_ENDPOINT_URL;
  const bucket = env.S3_BUCKET;
  const accessKeyId = env.S3_ACCESS_KEY_ID || env.AWS_ACCESS_KEY_ID;
  const secretAccessKey = env.S3_SECRET_ACCESS_KEY || env.AWS_SECRET_ACCESS_KEY;

  if (endpoint && bucket && accessKeyId && secretAccessKey) {
    return {
      storage: new S3Storage({
        endpoint,
        bucket,
        region: env.S3_REGION || env.AWS_REGION || "auto",
        accessKeyId,
        secretAccessKey,
        sessionToken: env.S3_SESSION_TOKEN || env.AWS_SESSION_TOKEN,
        forcePathStyle: env.S3_FORCE_PATH_STYLE !== "false",
      }),
      label: `s3 (${endpoint}/${bucket})`,
    };
  }

  const dataDir = path.resolve(env.UNOCI_DATA_DIR || path.join(REPO_ROOT, "data"));
  return {
    storage: new FsStorage(dataDir),
    label: `fs (${dataDir})`,
  };
}

export interface ServerOptions {
  env?: Record<string, string | undefined>;
  storage?: StorageBackend;
  wasmModule?: WebAssembly.Module;
  staticDir?: string | null;
  fetchImpl?: typeof fetch;
}

export async function createUnociServer(opts: ServerOptions = {}): Promise<http.Server> {
  const env = opts.env ?? process.env;
  const wasmModule =
    opts.wasmModule ??
    (await WebAssembly.compile(await fs.readFile(findWasmPath(env.UNOCI_WASM_PATH))));
  const storage = opts.storage ?? createStorageFromEnv(env).storage;

  const staticDir =
    opts.staticDir !== undefined
      ? opts.staticDir
      : env.UNOCI_STATIC_DIR ||
        (existsSync(path.join(REPO_ROOT, "web/dist/index.html")) ? path.join(REPO_ROOT, "web/dist") : null);

  const assetsFetch = staticDir && existsSync(staticDir) ? createStaticAssetsFetch(staticDir) : undefined;
  const config: UnociConfig = {
    UNOCI_ALLOW_ALL: env.UNOCI_ALLOW_ALL,
    UNOCI_ALLOWLIST: env.UNOCI_ALLOWLIST,
    UNOCI_BLOCKLIST: env.UNOCI_BLOCKLIST,
    UNOCI_BLOCKED_DIGESTS: env.UNOCI_BLOCKED_DIGESTS,
    MAX_LAYER_COMPRESSED_BYTES: env.MAX_LAYER_COMPRESSED_BYTES,
    MAX_LAYER_UNPACKED_MIB: env.MAX_LAYER_UNPACKED_MIB,
    MAX_IMAGE_UNPACKED_MIB: env.MAX_IMAGE_UNPACKED_MIB,
    MAX_LAYER_INODES: env.MAX_LAYER_INODES,
    MAX_LAYERS_PER_IMAGE: env.MAX_LAYERS_PER_IMAGE,
    MAX_REPO_CACHED_LAYERS: env.MAX_REPO_CACHED_LAYERS,
    MAX_TOTAL_CACHED_IMAGES: env.MAX_TOTAL_CACHED_IMAGES,
  };

  return http.createServer(async (req, res) => {
    try {
      const proto = req.headers["x-forwarded-proto"] === "https" ? "https" : "http";
      const rawHost = typeof req.headers.host === "string" ? req.headers.host : "localhost";
      let url: string;
      try {
        const candidateHost = /^[a-zA-Z0-9._:-]+$/.test(rawHost) ? rawHost : "localhost";
        const safeReqUrl = (req.url || "/").replace(/^\/+/, "/");
        url = new URL(safeReqUrl, `${proto}://${candidateHost}`).toString();
      } catch {
        res.writeHead(400, { "Content-Type": "application/json", "X-Content-Type-Options": "nosniff" });
        res.end(JSON.stringify({ error: "invalid request URL or Host header" }));
        return;
      }

      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (v === undefined) continue;
        if (Array.isArray(v)) {
          for (const item of v) headers.append(k, item);
        } else {
          headers.set(k, v);
        }
      }

      const webReq = new Request(url, {
        method: req.method || "GET",
        headers,
      });

      const webRes = await handleUnociRequest(webReq, {
        storage,
        wasmModule,
        config,
        assetsFetch,
        fetchImpl: opts.fetchImpl,
      });

      const outHeaders: Record<string, string> = {};
      webRes.headers.forEach((v, k) => {
        outHeaders[k] = v;
      });
      res.writeHead(webRes.status, outHeaders);

      if (req.method === "HEAD" || !webRes.body) {
        res.end();
        return;
      }

      const nodeStream = Readable.fromWeb(webRes.body as unknown as import("node:stream/web").ReadableStream);
      res.on("close", () => {
        if (!res.writableEnded) nodeStream.destroy();
      });
      nodeStream.on("error", () => {
        if (!res.writableEnded) res.end();
      });
      nodeStream.pipe(res);
    } catch (err) {
      console.error(JSON.stringify({ event: "server_error", error: (err as Error).message }));
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json", "X-Content-Type-Options": "nosniff" });
      }
      res.end(JSON.stringify({ error: "internal server error" }));
    }
  });
}

// Start server when run directly
const isMain =
  typeof process !== "undefined" &&
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const port = Number(process.env.PORT || 8080);
  const host = process.env.HOST || "0.0.0.0";
  const { storage, label } = createStorageFromEnv(process.env);
  const server = await createUnociServer({ storage });
  server.listen(port, host, () => {
    console.log(`unoci listening on http://${host}:${port} [storage=${label}]`);
  });
}
