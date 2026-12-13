/**
 * Local filesystem StorageBackend for zero-cloud self-hosting (Bun / Node 22+).
 * Enforces strict path confinement inside `rootDir` so keys can never escape.
 */

import { createReadStream, createWriteStream } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Readable } from "node:stream";
import type {
  StorageBackend,
  StorageGetObject,
  StorageHeadObject,
  StorageListResult,
  StorageMultipartUpload,
  StoragePutOptions,
} from "./types.ts";

function sanitizeKey(rawKey: string): string {
  const key = rawKey.replace(/^\/+/, "");
  if (!key || key.includes("\0") || key.includes("\\")) {
    throw new Error(`invalid storage key: ${rawKey}`);
  }
  const parts = key.split("/");
  for (const p of parts) {
    if (!p || p === "." || p === ".." || p.startsWith(".unoci_")) {
      throw new Error(`unsafe storage key segment: ${rawKey}`);
    }
  }
  return parts.join("/");
}

export class FsStorage implements StorageBackend {
  private readonly objectsDir: string;
  private readonly metaDir: string;
  private readonly uploadsDir: string;

  constructor(rootDir: string) {
    const abs = path.resolve(rootDir);
    this.objectsDir = path.join(abs, "objects");
    this.metaDir = path.join(abs, ".unoci_meta");
    this.uploadsDir = path.join(abs, ".unoci_uploads");
  }

  private resolveSafe(baseDir: string, key: string, suffix = ""): string {
    const clean = sanitizeKey(key);
    const full = path.resolve(baseDir, `${clean}${suffix}`);
    if (full !== baseDir && !full.startsWith(`${baseDir}${path.sep}`)) {
      throw new Error(`storage key escapes root directory: ${key}`);
    }
    return full;
  }

  private async readMeta(key: string): Promise<Record<string, string> | undefined> {
    try {
      const raw = await fs.readFile(this.resolveSafe(this.metaDir, key, ".json"), "utf8");
      return JSON.parse(raw) as Record<string, string>;
    } catch {
      return undefined;
    }
  }

  private async writeMeta(key: string, meta?: Record<string, string>): Promise<void> {
    if (!meta || Object.keys(meta).length === 0) return;
    const p = this.resolveSafe(this.metaDir, key, ".json");
    await fs.mkdir(path.dirname(p), { recursive: true });
    await fs.mkdir(this.uploadsDir, { recursive: true });
    const tmp = path.join(this.uploadsDir, `meta-${crypto.randomUUID()}.json`);
    try {
      await fs.writeFile(tmp, JSON.stringify(meta));
      await fs.rename(tmp, p);
    } catch (err) {
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
  }

  async head(key: string): Promise<StorageHeadObject | null> {
    const filePath = this.resolveSafe(this.objectsDir, key);
    try {
      const st = await fs.stat(filePath);
      if (!st.isFile()) return null;
      return {
        size: st.size,
        httpEtag: `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`,
        uploaded: st.mtime,
        customMetadata: await this.readMeta(key),
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  }

  async get(
    key: string,
    options?: { range?: { offset: number; length: number } }
  ): Promise<StorageGetObject | null> {
    const filePath = this.resolveSafe(this.objectsDir, key);
    let st;
    try {
      st = await fs.stat(filePath);
      if (!st.isFile()) return null;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }

    const etag = `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
    const meta = await this.readMeta(key);

    if (options?.range) {
      if (options.range.offset >= st.size || options.range.length <= 0) {
        return {
          size: st.size,
          httpEtag: etag,
          customMetadata: meta,
          body: new ReadableStream({
            start(c) {
              c.close();
            },
          }),
        };
      }
      const start = options.range.offset;
      const end = Math.min(st.size - 1, start + options.range.length - 1);
      const nodeStream = createReadStream(filePath, { start, end });
      return {
        size: st.size,
        httpEtag: etag,
        customMetadata: meta,
        body: Readable.toWeb(nodeStream) as unknown as ReadableStream<Uint8Array>,
      };
    }

    const nodeStream = createReadStream(filePath);
    return {
      size: st.size,
      httpEtag: etag,
      customMetadata: meta,
      body: Readable.toWeb(nodeStream) as unknown as ReadableStream<Uint8Array>,
    };
  }

  async list(options?: { prefix?: string; limit?: number }): Promise<StorageListResult> {
    const prefix = (options?.prefix ?? "").replace(/^\/+/, "");
    const limit = options?.limit ?? 1000;
    const objects: Array<{ key: string; size: number }> = [];
    let truncated = false;

    const walk = async (dir: string, relPrefix: string) => {
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
        throw err;
      }
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const ent of entries) {
        if (objects.length >= limit) {
          truncated = true;
          return;
        }
        const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          if (!prefix || rel.startsWith(prefix) || prefix.startsWith(`${rel}/`)) {
            await walk(full, rel);
          }
        } else if (ent.isFile()) {
          if (!prefix || rel.startsWith(prefix)) {
            const st = await fs.stat(full);
            objects.push({ key: rel, size: st.size });
          }
        }
      }
    };

    await walk(this.objectsDir, "");
    return { objects, truncated };
  }

  async put(
    key: string,
    value: Uint8Array | ArrayBuffer | string,
    options?: StoragePutOptions
  ): Promise<void> {
    const filePath = this.resolveSafe(this.objectsDir, key);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.mkdir(this.uploadsDir, { recursive: true });
    const tmpPath = path.join(this.uploadsDir, `put-${crypto.randomUUID()}`);
    const buf =
      typeof value === "string"
        ? Buffer.from(value, "utf8")
        : value instanceof Uint8Array
          ? value
          : new Uint8Array(value);
    try {
      await fs.writeFile(tmpPath, buf);
      await this.writeMeta(key, options?.customMetadata);
      await fs.rename(tmpPath, filePath);
    } catch (err) {
      await fs.rm(tmpPath, { force: true }).catch(() => {});
      throw err;
    }
  }

  async createMultipartUpload(
    key: string,
    options?: StoragePutOptions
  ): Promise<StorageMultipartUpload> {
    const finalPath = this.resolveSafe(this.objectsDir, key);
    const uploadDir = path.join(this.uploadsDir, crypto.randomUUID());
    await fs.mkdir(uploadDir, { recursive: true });

    const partPaths = new Map<number, string>();

    return {
      uploadPart: async (partNumber: number, value: Uint8Array) => {
        const partPath = path.join(uploadDir, `part-${String(partNumber).padStart(6, "0")}`);
        await fs.writeFile(partPath, value);
        partPaths.set(partNumber, partPath);
        return { partNumber, etag: `"part-${partNumber}-${value.byteLength}"` };
      },
      complete: async (parts: Array<{ partNumber: number; etag: string }>) => {
        const sorted = [...parts].sort((a, b) => a.partNumber - b.partNumber);
        await fs.mkdir(path.dirname(finalPath), { recursive: true });
        const assembledPath = path.join(uploadDir, "assembled");
        const ws = createWriteStream(assembledPath);
        try {
          for (const p of sorted) {
            const pp = partPaths.get(p.partNumber);
            if (!pp) throw new Error(`missing multipart part ${p.partNumber}`);
            const data = await fs.readFile(pp);
            if (!ws.write(data)) {
              await new Promise<void>((resolve) => ws.once("drain", resolve));
            }
          }
          await new Promise<void>((resolve, reject) => {
            ws.end((err?: Error | null) => (err ? reject(err) : resolve()));
          });
          await this.writeMeta(key, options?.customMetadata);
          await fs.rename(assembledPath, finalPath);
        } finally {
          await fs.rm(uploadDir, { recursive: true, force: true }).catch(() => {});
        }
      },
      abort: async () => {
        await fs.rm(uploadDir, { recursive: true, force: true }).catch(() => {});
      },
    };
  }
}
