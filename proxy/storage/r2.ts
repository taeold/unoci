/**
 * Thin StorageBackend adapter wrapping Cloudflare Workers' native R2Bucket binding.
 */

import type {
  StorageBackend,
  StorageGetObject,
  StorageHeadObject,
  StorageListResult,
  StorageMultipartUpload,
  StoragePutOptions,
} from "./types.ts";

export interface R2BucketBinding {
  head(key: string): Promise<StorageHeadObject | null>;
  get(
    key: string,
    options?: { range?: { offset: number; length: number } }
  ): Promise<StorageGetObject | null>;
  list(options?: { prefix?: string; limit?: number }): Promise<StorageListResult>;
  put(key: string, value: Uint8Array | ArrayBuffer | string, options?: StoragePutOptions): Promise<unknown>;
  createMultipartUpload(key: string, options?: StoragePutOptions): Promise<{
    uploadPart(partNumber: number, value: Uint8Array): Promise<{ partNumber: number; etag: string }>;
    complete(parts: Array<{ partNumber: number; etag: string }>): Promise<unknown>;
    abort(): Promise<void>;
  }>;
}

export class R2Storage implements StorageBackend {
  constructor(private readonly bucket: R2BucketBinding) {}

  head(key: string): Promise<StorageHeadObject | null> {
    return this.bucket.head(key);
  }

  get(
    key: string,
    options?: { range?: { offset: number; length: number } }
  ): Promise<StorageGetObject | null> {
    return this.bucket.get(key, options);
  }

  list(options?: { prefix?: string; limit?: number }): Promise<StorageListResult> {
    return this.bucket.list(options);
  }

  async put(
    key: string,
    value: Uint8Array | ArrayBuffer | string,
    options?: StoragePutOptions
  ): Promise<void> {
    await this.bucket.put(key, value, options);
  }

  async createMultipartUpload(
    key: string,
    options?: StoragePutOptions
  ): Promise<StorageMultipartUpload> {
    const mpu = await this.bucket.createMultipartUpload(key, options);
    return {
      uploadPart: (partNumber, value) => mpu.uploadPart(partNumber, value),
      complete: async (parts) => {
        await mpu.complete(parts);
      },
      abort: () => mpu.abort(),
    };
  }
}
