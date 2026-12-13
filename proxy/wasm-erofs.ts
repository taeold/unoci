/**
 * Zero-dependency JS/TS wrapper around our 76 KiB `unoci.wasm` streaming
 * tar-to-EROFS encoder. Works identically in Cloudflare Workers, Bun, Node,
 * and browsers with bounded RAM (~5–15 MiB regardless of layer size).
 */

export interface ErofsWasmStats {
  totalBlocks: number;
  totalBytes: number;
  inodes: number;
  metaBlkaddr: number;
  dataBaseBlk: number;
}

export class ErofsLimitError extends Error {
  constructor(message = "layer exceeded unpacked size or inode limit") {
    super(message);
    this.name = "ErofsLimitError";
  }
}

export interface StreamingErofsOptions {
  /** Must be a multiple of 4096. Use 5 * 1024 * 1024 for S3/R2 Multipart Upload. */
  partSize?: number;
  volumeName?: string;
  /**
   * OCI whiteout handling:
   * - true / "flatten" (default): apply .wh. deletions and .wh..wh..opq in-tree across layers
   * - false / "none": ignore whiteouts
   */
  ociWhiteouts?: boolean | "flatten" | "none";
  /** Maximum unpacked layer bytes in MiB (0 = unlimited). Default: 256. */
  maxUnpackedMiB?: number;
  /** Maximum number of inodes per layer (0 = unlimited). Default: 50000. */
  maxInodes?: number;
  /**
   * Called as parts fill (Parts 2..N first, then Part 1 LAST with stamped superblock).
   * Can be async (awaited cleanly by the driver between push() calls).
   */
  onPart: (partNumber: number, bytes: Uint8Array) => void | Promise<void>;
}

interface UnociWasmExports {
  memory: WebAssembly.Memory;
  wasm_alloc(len: number): number;
  wasm_free(ptr: number, len: number): void;
  erofs_init(
    partSize: number,
    ociWhiteouts: number,
    volPtr: number,
    volLen: number,
    maxUnpackedMiB: number,
    maxInodes: number
  ): number;
  erofs_push(ptr: number, len: number): number;
  erofs_next_layer(): number;
  erofs_ensure_dir(ptr: number, len: number, mode: number): number;
  erofs_add_file(pathPtr: number, pathLen: number, mode: number, dataPtr: number, dataLen: number): number;
  erofs_has_path(pathPtr: number, pathLen: number): number;
  erofs_set_metadata_first(alignBlocks: number, externalDataBlocks: number): number;
  erofs_apply_layer_index(baseBlk: number, ptr: number, len: number): number;
  erofs_apply_layer_index_skip_existing(baseBlk: number, ptr: number, len: number): number;
  erofs_finish(): number;
  erofs_stats_ptr(): number;
  layer_extract_init(partSize: number, maxUnpackedMiB: number, maxEntries: number): number;
  layer_extract_push(ptr: number, len: number): number;
  layer_extract_finish(): number;
  layer_extract_index_ptr(): number;
  layer_extract_stats_ptr(): number;
}

const encoder = new TextEncoder();

export class WasmErofsEncoder {
  private exports!: UnociWasmExports;
  private pendingUploads: Array<Promise<void>> = [];
  private uploadError: unknown = null;
  private onPart: (partNumber: number, bytes: Uint8Array) => void | Promise<void>;

  private constructor(onPart: StreamingErofsOptions["onPart"]) {
    this.onPart = onPart;
  }

  static async create(
    wasmModule: WebAssembly.Module | Uint8Array | ArrayBuffer,
    opts: StreamingErofsOptions
  ): Promise<WasmErofsEncoder> {
    const inst = new WasmErofsEncoder(opts.onPart);
    const imports = {
      env: {
        host_write_part: (partNo: number, ptr: number, len: number): number => {
          try {
            // Copy slice out of Wasm linear memory before Wasm reuses buffer.
            const copy = new Uint8Array(inst.exports.memory.buffer, ptr >>> 0, len >>> 0).slice();
            const res = inst.onPart(partNo, copy);
            if (res && typeof (res as Promise<void>).then === "function") {
              inst.pendingUploads.push(
                (res as Promise<void>).catch((err) => {
                  inst.uploadError = err;
                })
              );
            }
            return 0;
          } catch (err) {
            inst.uploadError = err;
            return -1;
          }
        },
      },
    };

    const compiled =
      wasmModule instanceof WebAssembly.Module
        ? wasmModule
        : await WebAssembly.compile(wasmModule as BufferSource);
    const instance = await WebAssembly.instantiate(compiled, imports);
    inst.exports = instance.exports as unknown as UnociWasmExports;

    const partSize = opts.partSize ?? 5 * 1024 * 1024;
    const maxUnpackedMiB = opts.maxUnpackedMiB ?? 256;
    const maxInodes = opts.maxInodes ?? 50_000;
    const volBytes = encoder.encode(opts.volumeName ?? "kwroot");
    const volPtr = inst.writeBytes(volBytes);
    try {
      const whMode = opts.ociWhiteouts === false || opts.ociWhiteouts === "none" ? 0 : 1;
      const rc = inst.exports.erofs_init(
        partSize,
        whMode,
        volPtr,
        volBytes.length,
        maxUnpackedMiB,
        maxInodes
      );
      if (rc === -2) throw new ErofsLimitError();
      if (rc !== 0) throw new Error(`erofs_init failed (${rc})`);
    } finally {
      inst.exports.wasm_free(volPtr, volBytes.length);
    }

    return inst;
  }

  private writeBytes(bytes: Uint8Array): number {
    const ptr = this.exports.wasm_alloc(bytes.length) >>> 0;
    new Uint8Array(this.exports.memory.buffer, ptr, bytes.length).set(bytes);
    return ptr;
  }

  async push(chunk: Uint8Array): Promise<void> {
    if (chunk.length === 0) return;
    const ptr = this.writeBytes(chunk);
    let rc = 0;
    try {
      rc = this.exports.erofs_push(ptr, chunk.length);
    } finally {
      this.exports.wasm_free(ptr, chunk.length);
    }
    await this.drainUploads();
    if (rc === -2) throw new ErofsLimitError();
    if (rc !== 0) throw new Error(`erofs_push failed (${rc})`);
  }

  nextLayer(): void {
    const rc = this.exports.erofs_next_layer();
    if (rc === -2) throw new ErofsLimitError("truncated tar layer");
    if (rc !== 0) throw new Error(`erofs_next_layer failed (${rc})`);
  }

  ensureDir(path: string, mode = 0o755): void {
    const b = encoder.encode(path);
    const ptr = this.writeBytes(b);
    try {
      const rc = this.exports.erofs_ensure_dir(ptr, b.length, mode);
      if (rc === -2) throw new ErofsLimitError();
      if (rc !== 0) throw new Error(`erofs_ensure_dir failed (${rc})`);
    } finally {
      this.exports.wasm_free(ptr, b.length);
    }
  }

  async addFile(path: string, content: Uint8Array | string, mode = 0o644): Promise<void> {
    const pb = encoder.encode(path);
    const db = typeof content === "string" ? encoder.encode(content) : content;
    const pPtr = this.writeBytes(pb);
    const dPtr = db.length > 0 ? this.writeBytes(db) : 0;
    try {
      const rc = this.exports.erofs_add_file(pPtr, pb.length, mode, dPtr, db.length);
      if (rc === -2) throw new ErofsLimitError();
      if (rc !== 0) throw new Error(`erofs_add_file failed (${rc})`);
    } finally {
      this.exports.wasm_free(pPtr, pb.length);
      if (dPtr) this.exports.wasm_free(dPtr, db.length);
    }
    await this.drainUploads();
  }

  hasPath(path: string): boolean {
    const pb = encoder.encode(path);
    const pPtr = this.writeBytes(pb);
    try {
      const rc = this.exports.erofs_has_path(pPtr, pb.length);
      if (rc < 0) throw new Error(`erofs_has_path failed (${rc})`);
      return rc === 1;
    } finally {
      this.exports.wasm_free(pPtr, pb.length);
    }
  }

  setMetadataFirst(alignBlocks: number, externalDataBlocks: number): void {
    const rc = this.exports.erofs_set_metadata_first(alignBlocks, externalDataBlocks);
    if (rc !== 0) throw new Error(`erofs_set_metadata_first failed (${rc})`);
  }

  applyLayerIndex(baseBlk: number, indexBytes: Uint8Array, opts?: { skipExisting?: boolean }): void {
    if (indexBytes.length === 0) return;
    const ptr = this.writeBytes(indexBytes);
    try {
      const rc = opts?.skipExisting
        ? this.exports.erofs_apply_layer_index_skip_existing(baseBlk, ptr, indexBytes.length)
        : this.exports.erofs_apply_layer_index(baseBlk, ptr, indexBytes.length);
      if (rc === -2) throw new ErofsLimitError();
      if (rc !== 0) throw new Error(`erofs_apply_layer_index failed (${rc})`);
    } finally {
      this.exports.wasm_free(ptr, indexBytes.length);
    }
  }

  async finish(): Promise<ErofsWasmStats> {
    const rc = this.exports.erofs_finish();
    await this.drainUploads();
    if (rc === -2) throw new ErofsLimitError();
    if (rc !== 0) throw new Error(`erofs_finish failed (${rc})`);

    const statsPtr = this.exports.erofs_stats_ptr() >>> 0;
    const dv = new DataView(this.exports.memory.buffer, statsPtr, 40);
    return {
      totalBlocks: Number(dv.getBigUint64(0, true)),
      totalBytes: Number(dv.getBigUint64(8, true)),
      inodes: Number(dv.getBigUint64(16, true)),
      metaBlkaddr: Number(dv.getBigUint64(24, true)),
      dataBaseBlk: Number(dv.getBigUint64(32, true)),
    };
  }

  private async drainUploads(): Promise<void> {
    if (this.pendingUploads.length > 0) {
      const list = this.pendingUploads.splice(0, this.pendingUploads.length);
      await Promise.all(list);
    }
    if (this.uploadError) {
      const err = this.uploadError;
      this.uploadError = null;
      throw err;
    }
  }
}

export interface LayerExtractResult {
  dataBlocks: number;
  dataBytes: number;
  entryCount: number;
  unpackedBytes: number;
  indexBytes: Uint8Array;
}

export interface LayerExtractOptions {
  partSize?: number;
  maxUnpackedMiB?: number;
  maxEntries?: number;
  onPart: (partNumber: number, bytes: Uint8Array) => void | Promise<void>;
}

/**
 * Streams a single OCI layer tarball into:
 *   1. Shared 4 KiB-aligned regular-file data blocks (`onPart`, Parts 1..N in order)
 *   2. Compact `UOLX` binary entry index for fast virtual EROFS stitching across images.
 */
export class WasmLayerExtractor {
  private exports!: UnociWasmExports;
  private pendingUploads: Array<Promise<void>> = [];
  private uploadError: unknown = null;
  private onPart: LayerExtractOptions["onPart"];

  private constructor(onPart: LayerExtractOptions["onPart"]) {
    this.onPart = onPart;
  }

  static async create(
    wasmModule: WebAssembly.Module | Uint8Array | ArrayBuffer,
    opts: LayerExtractOptions
  ): Promise<WasmLayerExtractor> {
    const inst = new WasmLayerExtractor(opts.onPart);
    const imports = {
      env: {
        host_write_part: (partNo: number, ptr: number, len: number): number => {
          try {
            const copy = new Uint8Array(inst.exports.memory.buffer, ptr >>> 0, len >>> 0).slice();
            const res = inst.onPart(partNo, copy);
            if (res && typeof (res as Promise<void>).then === "function") {
              inst.pendingUploads.push(
                (res as Promise<void>).catch((err) => {
                  inst.uploadError = err;
                })
              );
            }
            return 0;
          } catch (err) {
            inst.uploadError = err;
            return -1;
          }
        },
      },
    };

    const compiled =
      wasmModule instanceof WebAssembly.Module
        ? wasmModule
        : await WebAssembly.compile(wasmModule as BufferSource);
    const instance = await WebAssembly.instantiate(compiled, imports);
    inst.exports = instance.exports as unknown as UnociWasmExports;

    const rc = inst.exports.layer_extract_init(
      opts.partSize ?? 5 * 1024 * 1024,
      opts.maxUnpackedMiB ?? 256,
      opts.maxEntries ?? 80_000
    );
    if (rc === -2) throw new ErofsLimitError();
    if (rc !== 0) throw new Error(`layer_extract_init failed (${rc})`);
    return inst;
  }

  async push(chunk: Uint8Array): Promise<void> {
    if (chunk.length === 0) return;
    const ptr = this.exports.wasm_alloc(chunk.length) >>> 0;
    new Uint8Array(this.exports.memory.buffer, ptr, chunk.length).set(chunk);
    let rc = 0;
    try {
      rc = this.exports.layer_extract_push(ptr, chunk.length);
    } finally {
      this.exports.wasm_free(ptr, chunk.length);
    }
    await this.drainUploads();
    if (rc === -2) throw new ErofsLimitError();
    if (rc !== 0) throw new Error(`layer_extract_push failed (${rc})`);
  }

  async finish(): Promise<LayerExtractResult> {
    const rc = this.exports.layer_extract_finish();
    await this.drainUploads();
    if (rc === -2) throw new ErofsLimitError();
    if (rc !== 0) throw new Error(`layer_extract_finish failed (${rc})`);

    const statsPtr = this.exports.layer_extract_stats_ptr() >>> 0;
    const dv = new DataView(this.exports.memory.buffer, statsPtr, 40);
    const dataBlocks = Number(dv.getBigUint64(0, true));
    const dataBytes = Number(dv.getBigUint64(8, true));
    const entryCount = Number(dv.getBigUint64(16, true));
    const indexLen = Number(dv.getBigUint64(24, true));
    const unpackedBytes = Number(dv.getBigUint64(32, true));
    const indexPtr = this.exports.layer_extract_index_ptr() >>> 0;
    const indexBytes = new Uint8Array(this.exports.memory.buffer, indexPtr, indexLen).slice();

    return { dataBlocks, dataBytes, entryCount, unpackedBytes, indexBytes };
  }

  private async drainUploads(): Promise<void> {
    if (this.pendingUploads.length > 0) {
      const list = this.pendingUploads.splice(0, this.pendingUploads.length);
      await Promise.all(list);
    }
    if (this.uploadError) {
      const err = this.uploadError;
      this.uploadError = null;
      throw err;
    }
  }
}
