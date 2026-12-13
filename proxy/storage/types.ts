/**
 * Runtime-agnostic object storage interface for unoci.
 * Implemented by S3Storage (AWS S3 / R2 S3 / GCS / MinIO / Tigris / B2),
 * FsStorage (local disk), and R2Storage (Cloudflare Worker native R2 binding).
 */

export interface StorageHeadObject {
  size: number;
  httpEtag: string;
  uploaded?: Date;
  customMetadata?: Record<string, string>;
}

export interface StorageGetObject extends StorageHeadObject {
  body: ReadableStream<Uint8Array>;
}

export interface StorageListResult {
  objects: Array<{ key: string; size: number }>;
  truncated: boolean;
}

export interface StoragePutOptions {
  httpMetadata?: { contentType?: string; cacheControl?: string };
  customMetadata?: Record<string, string>;
}

export interface StorageMultipartUpload {
  uploadPart(partNumber: number, value: Uint8Array): Promise<{ partNumber: number; etag: string }>;
  complete(parts: Array<{ partNumber: number; etag: string }>): Promise<void>;
  abort(): Promise<void>;
}

export interface StorageBackend {
  head(key: string): Promise<StorageHeadObject | null>;
  get(
    key: string,
    options?: { range?: { offset: number; length: number } }
  ): Promise<StorageGetObject | null>;
  list(options?: { prefix?: string; limit?: number }): Promise<StorageListResult>;
  put(key: string, value: Uint8Array | ArrayBuffer | string, options?: StoragePutOptions): Promise<void>;
  createMultipartUpload(key: string, options?: StoragePutOptions): Promise<StorageMultipartUpload>;
}
