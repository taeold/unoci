pub mod erofs;
pub mod lz4;
pub mod tar;

use erofs::{
    ErofsBuildStats, ErofsBuilderOptions, ErofsError, LayerDataExtractor, LayerExtractStats,
    PartOutput, StreamingErofsBuilder,
};
use tar::StreamingTarParser;

/// High-level streaming converter: feed arbitrary tar byte chunks via `push()`,
/// then call `finish()` to emit the finalized EROFS parts (Part 1 emitted last).
pub struct TarToErofs<O: PartOutput> {
    parser: StreamingTarParser,
    builder: StreamingErofsBuilder<O>,
}

impl<O: PartOutput> TarToErofs<O> {
    pub fn new(out: O, opts: ErofsBuilderOptions) -> Result<Self, ErofsError<O::Error>> {
        Ok(Self {
            parser: StreamingTarParser::new(),
            builder: StreamingErofsBuilder::new(out, opts)?,
        })
    }

    pub fn push(&mut self, chunk: &[u8]) -> Result<(), ErofsError<O::Error>> {
        self.parser.push(chunk, &mut self.builder)
    }

    pub fn next_layer(&mut self) -> Result<(), ErofsError<O::Error>> {
        self.parser.finish(&mut self.builder)?;
        self.parser = StreamingTarParser::new();
        Ok(())
    }

    pub fn ensure_dir(&mut self, path: &str, mode: u16) -> Result<(), ErofsError<O::Error>> {
        self.builder.ensure_dir(path, mode)
    }

    pub fn add_file(&mut self, path: &str, mode: u16, content: &[u8]) -> Result<(), ErofsError<O::Error>> {
        self.builder.add_file(path, mode, content)
    }

    pub fn has_path(&self, path: &str) -> bool {
        self.builder.has_path(path)
    }

    pub fn set_metadata_first(&mut self, align_blocks: u32, external_data_blocks: u32) {
        self.builder.set_metadata_first(align_blocks, external_data_blocks);
    }

    pub fn apply_layer_index(&mut self, base_blk: u32, data: &[u8]) -> Result<(), ErofsError<O::Error>> {
        self.builder.apply_layer_index(base_blk, data)
    }

    pub fn apply_layer_index_skip_existing(&mut self, base_blk: u32, data: &[u8]) -> Result<(), ErofsError<O::Error>> {
        self.builder.apply_layer_index_opts(base_blk, data, true)
    }

    pub fn finish(mut self) -> Result<(O, ErofsBuildStats), ErofsError<O::Error>> {
        self.parser.finish(&mut self.builder)?;
        self.builder.finish()
    }
}

pub struct TarLayerExtractor<O: PartOutput> {
    parser: StreamingTarParser,
    extractor: LayerDataExtractor<O>,
}

impl<O: PartOutput> TarLayerExtractor<O> {
    pub fn new(
        out: O,
        part_size: usize,
        max_unpacked_bytes: u64,
        max_entries: u32,
        max_file_bytes: u64,
    ) -> Result<Self, ErofsError<O::Error>> {
        Ok(Self {
            parser: StreamingTarParser::new(),
            extractor: LayerDataExtractor::new(
                out,
                part_size,
                max_unpacked_bytes,
                max_entries,
                max_file_bytes,
            )?,
        })
    }

    pub fn push(&mut self, chunk: &[u8]) -> Result<(), ErofsError<O::Error>> {
        self.parser.push(chunk, &mut self.extractor)
    }

    pub fn finish(mut self) -> Result<(O, LayerExtractStats), ErofsError<O::Error>> {
        self.parser.finish(&mut self.extractor)?;
        self.extractor.finish()
    }
}

// ============================================================================
// Minimal zero-dependency Wasm ABI for Cloudflare Workers / Browser / Bun
// Error codes: 0 = ok, -1 = not initialized, -2 = limit exceeded (zip bomb / inode cap)
// ============================================================================
#[cfg(target_arch = "wasm32")]
mod wasm_abi {
    use core::cell::RefCell;
    use super::*;

    #[link(wasm_import_module = "env")]
    extern "C" {
        fn host_write_part(part_no: u32, ptr: *const u8, len: u32) -> i32;
    }

    struct WasmHostOut;

    impl PartOutput for WasmHostOut {
        type Error = i32;
        fn write_part(&mut self, part_number: u32, data: &[u8]) -> Result<(), Self::Error> {
            let rc = unsafe { host_write_part(part_number, data.as_ptr(), data.len() as u32) };
            if rc == 0 {
                Ok(())
            } else {
                Err(rc)
            }
        }
    }

    fn err_code(e: ErofsError<i32>) -> i32 {
        match e {
            ErofsError::Output(c) => if c == 0 { -3 } else { c },
            ErofsError::LimitExceeded(_) => -2,
        }
    }

    thread_local! {
        static INSTANCE: RefCell<Option<TarToErofs<WasmHostOut>>> = const { RefCell::new(None) };
        static LAST_STATS: RefCell<[u64; 5]> = const { RefCell::new([0; 5]) };
        static LAYER_EXTRACTOR: RefCell<Option<TarLayerExtractor<WasmHostOut>>> = const { RefCell::new(None) };
        static LAST_LAYER_INDEX: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
        static LAST_LAYER_STATS: RefCell<[u64; 5]> = const { RefCell::new([0; 5]) };
    }

    #[no_mangle]
    pub extern "C" fn wasm_alloc(len: usize) -> *mut u8 {
        let mut buf = Vec::<u8>::with_capacity(len);
        let ptr = buf.as_mut_ptr();
        core::mem::forget(buf);
        ptr
    }

    #[no_mangle]
    pub extern "C" fn wasm_free(ptr: *mut u8, len: usize) {
        if !ptr.is_null() {
            unsafe {
                drop(Vec::from_raw_parts(ptr, 0, len));
            }
        }
    }

    #[no_mangle]
    pub extern "C" fn erofs_init(
        part_size: u32,
        oci_whiteouts: u32,
        vol_ptr: *const u8,
        vol_len: u32,
        max_unpacked_mib: u32,
        max_inodes: u32,
    ) -> i32 {
        let vol = if vol_ptr.is_null() || vol_len == 0 {
            "kwroot".to_string()
        } else {
            let slice = unsafe { core::slice::from_raw_parts(vol_ptr, vol_len as usize) };
            core::str::from_utf8(slice).unwrap_or("kwroot").to_string()
        };
        let max_bytes = (max_unpacked_mib as u64) * 1024 * 1024;
        let opts = ErofsBuilderOptions {
            volume_name: vol,
            part_size: part_size as usize,
            flatten_whiteouts: oci_whiteouts != 0,
            max_unpacked_bytes: max_bytes,
            max_inodes: max_inodes as u64,
            max_file_bytes: if max_bytes > 0 { max_bytes.min(256 * 1024 * 1024) } else { 0 },
        };
        match TarToErofs::new(WasmHostOut, opts) {
            Ok(conv) => {
                INSTANCE.with(|cell| *cell.borrow_mut() = Some(conv));
                0
            }
            Err(e) => err_code(e),
        }
    }

    #[no_mangle]
    pub extern "C" fn erofs_push(ptr: *const u8, len: u32) -> i32 {
        if len == 0 {
            return 0;
        }
        if ptr.is_null() {
            return -2;
        }
        let slice = unsafe { core::slice::from_raw_parts(ptr, len as usize) };
        INSTANCE.with(|cell| {
            let mut guard = cell.borrow_mut();
            let Some(conv) = guard.as_mut() else {
                return -1;
            };
            match conv.push(slice) {
                Ok(()) => 0,
                Err(e) => err_code(e),
            }
        })
    }

    #[no_mangle]
    pub extern "C" fn erofs_next_layer() -> i32 {
        INSTANCE.with(|cell| {
            let mut guard = cell.borrow_mut();
            let Some(conv) = guard.as_mut() else {
                return -1;
            };
            match conv.next_layer() {
                Ok(()) => 0,
                Err(e) => err_code(e),
            }
        })
    }

    #[no_mangle]
    pub extern "C" fn erofs_ensure_dir(ptr: *const u8, len: u32, mode: u32) -> i32 {
        if len > 0 && ptr.is_null() {
            return -2;
        }
        let slice = if len == 0 {
            &[]
        } else {
            unsafe { core::slice::from_raw_parts(ptr, len as usize) }
        };
        let Ok(path) = core::str::from_utf8(slice) else {
            return -2;
        };
        INSTANCE.with(|cell| {
            let mut guard = cell.borrow_mut();
            let Some(conv) = guard.as_mut() else {
                return -1;
            };
            match conv.ensure_dir(path, mode as u16) {
                Ok(()) => 0,
                Err(e) => err_code(e),
            }
        })
    }

    #[no_mangle]
    pub extern "C" fn erofs_add_file(
        path_ptr: *const u8,
        path_len: u32,
        mode: u32,
        data_ptr: *const u8,
        data_len: u32,
    ) -> i32 {
        if (path_len > 0 && path_ptr.is_null()) || (data_len > 0 && data_ptr.is_null()) {
            return -2;
        }
        let path_slice = if path_len == 0 {
            &[]
        } else {
            unsafe { core::slice::from_raw_parts(path_ptr, path_len as usize) }
        };
        let Ok(path) = core::str::from_utf8(path_slice) else {
            return -2;
        };
        let data = if data_ptr.is_null() || data_len == 0 {
            &[]
        } else {
            unsafe { core::slice::from_raw_parts(data_ptr, data_len as usize) }
        };
        INSTANCE.with(|cell| {
            let mut guard = cell.borrow_mut();
            let Some(conv) = guard.as_mut() else {
                return -1;
            };
            match conv.add_file(path, mode as u16, data) {
                Ok(()) => 0,
                Err(e) => err_code(e),
            }
        })
    }

    #[no_mangle]
    pub extern "C" fn erofs_has_path(path_ptr: *const u8, path_len: u32) -> i32 {
        if path_len > 0 && path_ptr.is_null() {
            return -2;
        }
        let path_slice = if path_len == 0 {
            &[]
        } else {
            unsafe { core::slice::from_raw_parts(path_ptr, path_len as usize) }
        };
        let Ok(path) = core::str::from_utf8(path_slice) else {
            return 0;
        };
        INSTANCE.with(|cell| {
            let guard = cell.borrow();
            let Some(conv) = guard.as_ref() else {
                return -1;
            };
            if conv.has_path(path) { 1 } else { 0 }
        })
    }

    #[no_mangle]
    pub extern "C" fn erofs_finish() -> i32 {
        let conv = INSTANCE.with(|cell| cell.borrow_mut().take());
        let Some(conv) = conv else {
            return -1;
        };
        match conv.finish() {
            Ok((_out, stats)) => {
                LAST_STATS.with(|cell| {
                    *cell.borrow_mut() = [
                        stats.total_blocks as u64,
                        stats.total_bytes,
                        stats.inodes,
                        stats.meta_blkaddr as u64,
                        stats.data_base_blk as u64,
                    ];
                });
                0
            }
            Err(e) => err_code(e),
        }
    }

    #[no_mangle]
    pub extern "C" fn erofs_stats_ptr() -> *const u64 {
        LAST_STATS.with(|cell| cell.borrow().as_ptr())
    }

    #[no_mangle]
    pub extern "C" fn erofs_set_metadata_first(align_blocks: u32, external_data_blocks: u32) -> i32 {
        INSTANCE.with(|cell| {
            let mut guard = cell.borrow_mut();
            let Some(conv) = guard.as_mut() else {
                return -1;
            };
            conv.set_metadata_first(align_blocks, external_data_blocks);
            0
        })
    }

    #[no_mangle]
    pub extern "C" fn erofs_apply_layer_index(base_blk: u32, ptr: *const u8, len: u32) -> i32 {
        if len == 0 {
            return 0;
        }
        if ptr.is_null() {
            return -2;
        }
        let slice = unsafe { core::slice::from_raw_parts(ptr, len as usize) };
        INSTANCE.with(|cell| {
            let mut guard = cell.borrow_mut();
            let Some(conv) = guard.as_mut() else {
                return -1;
            };
            match conv.apply_layer_index(base_blk, slice) {
                Ok(()) => 0,
                Err(e) => err_code(e),
            }
        })
    }

    #[no_mangle]
    pub extern "C" fn erofs_apply_layer_index_skip_existing(base_blk: u32, ptr: *const u8, len: u32) -> i32 {
        if len == 0 {
            return 0;
        }
        if ptr.is_null() {
            return -2;
        }
        let slice = unsafe { core::slice::from_raw_parts(ptr, len as usize) };
        INSTANCE.with(|cell| {
            let mut guard = cell.borrow_mut();
            let Some(conv) = guard.as_mut() else {
                return -1;
            };
            match conv.apply_layer_index_skip_existing(base_blk, slice) {
                Ok(()) => 0,
                Err(e) => err_code(e),
            }
        })
    }

    #[no_mangle]
    pub extern "C" fn layer_extract_init(
        part_size: u32,
        max_unpacked_mib: u32,
        max_entries: u32,
    ) -> i32 {
        let max_bytes = (max_unpacked_mib as u64) * 1024 * 1024;
        let max_file = if max_bytes > 0 { max_bytes.min(256 * 1024 * 1024) } else { 0 };
        match TarLayerExtractor::new(WasmHostOut, part_size as usize, max_bytes, max_entries, max_file) {
            Ok(ext) => {
                LAYER_EXTRACTOR.with(|cell| *cell.borrow_mut() = Some(ext));
                0
            }
            Err(e) => err_code(e),
        }
    }

    #[no_mangle]
    pub extern "C" fn layer_extract_push(ptr: *const u8, len: u32) -> i32 {
        if len == 0 {
            return 0;
        }
        if ptr.is_null() {
            return -2;
        }
        let slice = unsafe { core::slice::from_raw_parts(ptr, len as usize) };
        LAYER_EXTRACTOR.with(|cell| {
            let mut guard = cell.borrow_mut();
            let Some(ext) = guard.as_mut() else {
                return -1;
            };
            match ext.push(slice) {
                Ok(()) => 0,
                Err(e) => err_code(e),
            }
        })
    }

    #[no_mangle]
    pub extern "C" fn layer_extract_finish() -> i32 {
        let ext = LAYER_EXTRACTOR.with(|cell| cell.borrow_mut().take());
        let Some(ext) = ext else {
            return -1;
        };
        match ext.finish() {
            Ok((_out, stats)) => {
                let idx_len = stats.index.len() as u64;
                LAST_LAYER_INDEX.with(|cell| *cell.borrow_mut() = stats.index);
                LAST_LAYER_STATS.with(|cell| {
                    *cell.borrow_mut() = [
                        stats.data_blocks as u64,
                        stats.data_bytes,
                        stats.entry_count as u64,
                        idx_len,
                        stats.unpacked_bytes,
                    ];
                });
                0
            }
            Err(e) => err_code(e),
        }
    }

    #[no_mangle]
    pub extern "C" fn layer_extract_index_ptr() -> *const u8 {
        LAST_LAYER_INDEX.with(|cell| cell.borrow().as_ptr())
    }

    #[no_mangle]
    pub extern "C" fn layer_extract_stats_ptr() -> *const u64 {
        LAST_LAYER_STATS.with(|cell| cell.borrow().as_ptr())
    }
}
