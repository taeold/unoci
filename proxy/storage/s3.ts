/**
 * Zero-dependency S3-compatible StorageBackend using only Web Fetch + Web Crypto (AWS SigV4).
 * Works identically in Cloudflare Workers, Bun, and Node 22+ against:
 *   - AWS S3
 *   - Cloudflare R2 (S3 API endpoint)
 *   - Google Cloud Storage (S3 interop)
 *   - MinIO / Garage / SeaweedFS / Tigris / Backblaze B2
 */

import type {
  StorageBackend,
  StorageGetObject,
  StorageHeadObject,
  StorageListResult,
  StorageMultipartUpload,
  StoragePutOptions,
} from "./types.ts";

export interface S3StorageConfig {
  endpoint: string;
  bucket: string;
  region?: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  /** Default true (path-style `endpoint/bucket/key`, universal across S3/R2/GCS/MinIO). */
  forcePathStyle?: boolean;
  fetchImpl?: typeof fetch;
}

const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const te = new TextEncoder();

function toHex(buf: ArrayBuffer | Uint8Array): string {
  const arr = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let out = "";
  for (let i = 0; i < arr.length; i++) {
    out += arr[i].toString(16).padStart(2, "0");
  }
  return out;
}

async function sha256Hex(data: Uint8Array): Promise<string> {
  if (data.byteLength === 0) return EMPTY_SHA256;
  const hash = await crypto.subtle.digest("SHA-256", data as BufferSource);
  return toHex(hash);
}

async function hmacSha256(key: ArrayBuffer | Uint8Array, msg: string): Promise<ArrayBuffer> {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    key as BufferSource,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  return crypto.subtle.sign("HMAC", cryptoKey, te.encode(msg));
}

function encodeRfc3986(str: string): string {
  return encodeURIComponent(str).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function encodeS3Path(path: string): string {
  return path
    .split("/")
    .map((seg) => encodeRfc3986(seg))
    .join("/");
}

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function escapeXml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function parseCustomMetadata(headers: Headers): Record<string, string> | undefined {
  const meta: Record<string, string> = {};
  let found = false;
  headers.forEach((value, key) => {
    const lk = key.toLowerCase();
    if (lk.startsWith("x-amz-meta-")) {
      meta[lk.slice("x-amz-meta-".length)] = value;
      found = true;
    }
  });
  return found ? meta : undefined;
}

function parseContentRangeTotal(header: string | null): number | null {
  if (!header) return null;
  const m = header.match(/\/(\d+)$/);
  return m ? Number(m[1]) : null;
}

export class S3Storage implements StorageBackend {
  private readonly endpoint: URL;
  private readonly bucket: string;
  private readonly region: string;
  private readonly accessKeyId: string;
  private readonly secretAccessKey: string;
  private readonly sessionToken?: string;
  private readonly forcePathStyle: boolean;
  private readonly fetchImpl: typeof fetch;

  constructor(cfg: S3StorageConfig) {
    this.endpoint = new URL(cfg.endpoint.replace(/\/+$/, ""));
    this.bucket = cfg.bucket;
    this.region = cfg.region || "auto";
    this.accessKeyId = cfg.accessKeyId;
    this.secretAccessKey = cfg.secretAccessKey;
    this.sessionToken = cfg.sessionToken;
    this.forcePathStyle = cfg.forcePathStyle ?? true;
    this.fetchImpl = cfg.fetchImpl ?? fetch;
  }

  private buildUrl(key: string, query?: Record<string, string>): URL {
    const cleanKey = key.replace(/^\/+/, "");
    let base: URL;
    if (this.forcePathStyle) {
      base = new URL(this.endpoint.toString());
      const basePath = base.pathname.replace(/\/+$/, "");
      base.pathname = cleanKey
        ? `${basePath}/${encodeRfc3986(this.bucket)}/${encodeS3Path(cleanKey)}`
        : `${basePath}/${encodeRfc3986(this.bucket)}`;
    } else {
      base = new URL(this.endpoint.toString());
      base.hostname = `${this.bucket}.${base.hostname}`;
      const basePath = base.pathname.replace(/\/+$/, "");
      base.pathname = cleanKey ? `${basePath}/${encodeS3Path(cleanKey)}` : `${basePath}/`;
    }
    if (query) {
      const pairs = Object.entries(query).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      const qs = pairs.map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`).join("&");
      base.search = qs ? `?${qs}` : "";
    }
    return base;
  }

  private async signedFetch(
    method: string,
    key: string,
    opts: {
      query?: Record<string, string>;
      headers?: Record<string, string>;
      body?: Uint8Array;
    } = {}
  ): Promise<Response> {
    const url = this.buildUrl(key, opts.query);
    const bodyBytes = opts.body ?? new Uint8Array(0);
    const payloadHash = await sha256Hex(bodyBytes);

    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
    const dateStamp = amzDate.slice(0, 8);

    const headersToSign: Record<string, string> = {
      host: url.host,
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": amzDate,
    };
    if (this.sessionToken) {
      headersToSign["x-amz-security-token"] = this.sessionToken;
    }
    if (opts.headers) {
      for (const [k, v] of Object.entries(opts.headers)) {
        headersToSign[k.toLowerCase()] = v.trim();
      }
    }

    const sortedKeys = Object.keys(headersToSign).sort();
    const canonicalHeaders = sortedKeys.map((k) => `${k}:${headersToSign[k]}\n`).join("");
    const signedHeaders = sortedKeys.join(";");

    const canonicalQuery = opts.query
      ? Object.entries(opts.query)
          .map(([k, v]) => [encodeRfc3986(k), encodeRfc3986(v)] as const)
          .sort(([a1, a2], [b1, b2]) => (a1 !== b1 ? (a1 < b1 ? -1 : 1) : a2 < b2 ? -1 : a2 > b2 ? 1 : 0))
          .map(([k, v]) => `${k}=${v}`)
          .join("&")
      : "";

    const canonicalRequest = [
      method.toUpperCase(),
      url.pathname || "/",
      canonicalQuery,
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join("\n");

    const credentialScope = `${dateStamp}/${this.region}/s3/aws4_request`;
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      amzDate,
      credentialScope,
      await sha256Hex(te.encode(canonicalRequest)),
    ].join("\n");

    const kDate = await hmacSha256(te.encode(`AWS4${this.secretAccessKey}`), dateStamp);
    const kRegion = await hmacSha256(kDate, this.region);
    const kService = await hmacSha256(kRegion, "s3");
    const kSigning = await hmacSha256(kService, "aws4_request");
    const signature = toHex(await hmacSha256(kSigning, stringToSign));

    const authHeader = `AWS4-HMAC-SHA256 Credential=${this.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

    const reqHeaders = new Headers();
    for (const [k, v] of Object.entries(headersToSign)) {
      if (k !== "host") reqHeaders.set(k, v);
    }
    reqHeaders.set("Authorization", authHeader);

    const init: RequestInit = {
      method: method.toUpperCase(),
      headers: reqHeaders,
      body: opts.body !== undefined ? (bodyBytes as BodyInit) : undefined,
      redirect: "manual",
    };
    if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
      init.signal = AbortSignal.timeout(30_000);
    }
    return this.fetchImpl(url.toString(), init);
  }

  private buildPutHeaders(options?: StoragePutOptions): Record<string, string> {
    const headers: Record<string, string> = {};
    if (options?.httpMetadata?.contentType) {
      headers["content-type"] = options.httpMetadata.contentType;
    }
    if (options?.httpMetadata?.cacheControl) {
      headers["cache-control"] = options.httpMetadata.cacheControl;
    }
    if (options?.customMetadata) {
      for (const [k, v] of Object.entries(options.customMetadata)) {
        const safeKey = k.toLowerCase().replace(/[^a-z0-9_-]/g, "");
        if (safeKey) headers[`x-amz-meta-${safeKey}`] = String(v).replace(/[\r\n]/g, "");
      }
    }
    return headers;
  }

  async head(key: string): Promise<StorageHeadObject | null> {
    const res = await this.signedFetch("HEAD", key);
    if (res.status === 404) return null;
    if (!res.ok) {
      throw new Error(`S3 HEAD ${key} failed (${res.status})`);
    }
    const lm = res.headers.get("last-modified");
    return {
      size: Number(res.headers.get("content-length") || "0"),
      httpEtag: res.headers.get("etag") || "",
      uploaded: lm ? new Date(lm) : undefined,
      customMetadata: parseCustomMetadata(res.headers),
    };
  }

  async get(
    key: string,
    options?: { range?: { offset: number; length: number } }
  ): Promise<StorageGetObject | null> {
    const headers: Record<string, string> = {};
    if (options?.range) {
      const end = options.range.offset + options.range.length - 1;
      headers["range"] = `bytes=${options.range.offset}-${end}`;
    }
    const res = await this.signedFetch("GET", key, { headers });
    if (res.status === 404) {
      res.body?.cancel().catch(() => {});
      return null;
    }
    if (res.status === 416) {
      res.body?.cancel().catch(() => {});
      const total = parseContentRangeTotal(res.headers.get("content-range")) ?? 0;
      return {
        size: total,
        httpEtag: res.headers.get("etag") || "",
        body: new ReadableStream({
          start(c) {
            c.close();
          },
        }),
      };
    }
    if (!res.ok || !res.body) {
      const msg = await res.text().catch(() => "");
      throw new Error(`S3 GET ${key} failed (${res.status}): ${msg.slice(0, 200)}`);
    }
    const total =
      parseContentRangeTotal(res.headers.get("content-range")) ??
      Number(res.headers.get("content-length") || "0");
    return {
      size: total,
      httpEtag: res.headers.get("etag") || "",
      customMetadata: parseCustomMetadata(res.headers),
      body: res.body,
    };
  }

  async list(options?: { prefix?: string; limit?: number }): Promise<StorageListResult> {
    const query: Record<string, string> = { "list-type": "2" };
    if (options?.prefix) query["prefix"] = options.prefix;
    if (options?.limit) query["max-keys"] = String(options.limit);

    const res = await this.signedFetch("GET", "", { query });
    if (!res.ok) {
      const msg = await res.text().catch(() => "");
      throw new Error(`S3 LIST failed (${res.status}): ${msg.slice(0, 200)}`);
    }
    const xml = await res.text();
    const objects: Array<{ key: string; size: number }> = [];
    for (const block of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
      const km = block[1].match(/<Key>([\s\S]*?)<\/Key>/);
      const sm = block[1].match(/<Size>(\d+)<\/Size>/);
      if (km) {
        objects.push({
          key: decodeXmlEntities(km[1]),
          size: sm ? Number(sm[1]) : 0,
        });
      }
    }
    const truncated = /<IsTruncated>true<\/IsTruncated>/i.test(xml);
    return { objects, truncated };
  }

  async put(
    key: string,
    value: Uint8Array | ArrayBuffer | string,
    options?: StoragePutOptions
  ): Promise<void> {
    const body =
      typeof value === "string"
        ? te.encode(value)
        : value instanceof Uint8Array
          ? value
          : new Uint8Array(value);
    const headers = this.buildPutHeaders(options);
    const res = await this.signedFetch("PUT", key, { headers, body });
    if (!res.ok) {
      const msg = await res.text().catch(() => "");
      throw new Error(`S3 PUT ${key} failed (${res.status}): ${msg.slice(0, 200)}`);
    }
    res.body?.cancel().catch(() => {});
  }

  async createMultipartUpload(
    key: string,
    options?: StoragePutOptions
  ): Promise<StorageMultipartUpload> {
    const headers = this.buildPutHeaders(options);
    const initRes = await this.signedFetch("POST", key, {
      query: { uploads: "" },
      headers,
      body: new Uint8Array(0),
    });
    if (!initRes.ok) {
      const msg = await initRes.text().catch(() => "");
      throw new Error(`S3 CreateMultipartUpload ${key} failed (${initRes.status}): ${msg.slice(0, 200)}`);
    }
    const initXml = await initRes.text();
    const idMatch = initXml.match(/<UploadId>([\s\S]*?)<\/UploadId>/);
    if (!idMatch) {
      throw new Error(`S3 CreateMultipartUpload ${key} returned no UploadId`);
    }
    const uploadId = decodeXmlEntities(idMatch[1]);

    return {
      uploadPart: async (partNumber: number, value: Uint8Array) => {
        const res = await this.signedFetch("PUT", key, {
          query: { partNumber: String(partNumber), uploadId },
          body: value,
        });
        if (!res.ok) {
          const msg = await res.text().catch(() => "");
          throw new Error(`S3 UploadPart ${partNumber} failed (${res.status}): ${msg.slice(0, 200)}`);
        }
        const etag = res.headers.get("etag") || "";
        res.body?.cancel().catch(() => {});
        return { partNumber, etag };
      },
      complete: async (parts: Array<{ partNumber: number; etag: string }>) => {
        const sorted = [...parts].sort((a, b) => a.partNumber - b.partNumber);
        const xmlBody =
          `<CompleteMultipartUpload>` +
          sorted
            .map((p) => `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${escapeXml(p.etag)}</ETag></Part>`)
            .join("") +
          `</CompleteMultipartUpload>`;
        const res = await this.signedFetch("POST", key, {
          query: { uploadId },
          headers: { "content-type": "application/xml" },
          body: te.encode(xmlBody),
        });
        if (!res.ok) {
          const msg = await res.text().catch(() => "");
          throw new Error(`S3 CompleteMultipartUpload ${key} failed (${res.status}): ${msg.slice(0, 200)}`);
        }
        // S3 may return HTTP 200 OK with an in-body <Error> XML on async part assembly failure
        const respXml = await res.text();
        if (respXml.includes("<Error>") || !respXml.includes("<CompleteMultipartUploadResult")) {
          throw new Error(`S3 CompleteMultipartUpload ${key} returned error body: ${respXml.slice(0, 200)}`);
        }
      },
      abort: async () => {
        const res = await this.signedFetch("DELETE", key, {
          query: { uploadId },
        });
        res.body?.cancel().catch(() => {});
      },
    };
  }
}
