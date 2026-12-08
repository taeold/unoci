//! Spec-accurate single-pass streaming EROFS v1 encoder (4 KiB blocks, LZ4 BIG_PCLUSTER).
//!
//! Supports full POSIX modes, symlinks, hardlinks, char/block devices, FIFOs,
//! and in-tree OCI whiteout flattening (`.wh.<name>` and `.wh..wh..opq`).

use std::collections::BTreeMap;

use crate::lz4::{compress_erofs_big_pcluster, MAX_CLUSTER_BLOCKS};
use crate::tar::{TarEntryKind, TarHeader, TarSink};

pub const BLOCK_SIZE: usize = 4096;
const MAX_NAME_LEN: usize = 255;
const MAX_PATH_LEN: usize = 4096;
const MAX_SYMLINK_LEN: usize = 4096;
const MAX_SYMLINK_DEPTH: u8 = 16;
const MAX_TOTAL_SYMLINKS: u32 = 40;
const MAX_LAYER_INDEX_BYTES: usize = 16 * 1024 * 1024;
const MAX_IMAGE_META_BYTES: u64 = 16 * 1024 * 1024;
const EROFS_SUPER_MAGIC_V1: u32 = 0xE0F5_E1E2;
const EROFS_ISLOT_SIZE: usize = 32;
const EROFS_INODE_EXTENDED_SIZE: usize = 64;

// POSIX file type bits (S_IFMT)
const S_IFIFO: u16 = 0o010000;
const S_IFCHR: u16 = 0o020000;
const S_IFDIR: u16 = 0o040000;
const S_IFBLK: u16 = 0o060000;
const S_IFREG: u16 = 0o100000;
const S_IFLNK: u16 = 0o120000;

// EROFS dirent file_type values
const EROFS_FT_REG_FILE: u8 = 1;
const EROFS_FT_DIR: u8 = 2;
const EROFS_FT_CHRDEV: u8 = 3;
const EROFS_FT_BLKDEV: u8 = 4;
const EROFS_FT_FIFO: u8 = 5;
const EROFS_FT_SYMLINK: u8 = 7;

pub trait PartOutput {
    type Error;
    /// Called with 1-based part numbers. Parts 2..N are emitted as data streams;
    /// Part 1 (containing the finalized superblock at offset 1024) is emitted LAST
    /// so S3/R2 Multipart Upload can assemble the full image with O(part_size) RAM.
    fn write_part(&mut self, part_number: u32, data: &[u8]) -> Result<(), Self::Error>;
}

/// Simple contiguous Vec<u8> output for local testing and small (<5 MiB) images.
pub struct VecPartOutput {
    parts: BTreeMap<u32, Vec<u8>>,
}

impl VecPartOutput {
    pub fn new() -> Self {
        Self {
            parts: BTreeMap::new(),
        }
    }

    pub fn into_bytes(self) -> Vec<u8> {
        let total: usize = self.parts.values().map(|v| v.len()).sum();
        let mut out = Vec::with_capacity(total);
        for (_num, part) in self.parts {
            out.extend_from_slice(&part);
        }
        out
    }
}

impl PartOutput for VecPartOutput {
    type Error = String;
    fn write_part(&mut self, part_number: u32, data: &[u8]) -> Result<(), Self::Error> {
        self.parts.insert(part_number, data.to_vec());
        Ok(())
    }
}

#[derive(Debug, Clone)]
enum NodeKind {
    Dir {
        children: BTreeMap<String, usize>,
        dir_blkaddr: u32,
        dir_size: u64,
    },
    Regular {
        blkaddr: u32,
        size: u64,
        external: bool,
        /// Non-empty when stored as EROFS legacy LZ4 compressed pclusters (`layout = 1`).
        /// Each byte `k` is the number of 4 KiB logical blocks covered by consecutive physical block `i`
        /// (`1` = PLAIN uncompressed block, `2..=16` = HEAD1 + `k-1` NONHEAD LZ4 block).
        pcluster_runs: Vec<u8>,
    },
    Symlink {
        target: String,
        blkaddr: u32,
    },
    Special {
        rdev: u32,
    },
}

#[derive(Debug, Clone)]
struct Node {
    mode: u16,
    uid: u32,
    gid: u32,
    mtime: u64,
    nlink: u32,
    kind: NodeKind,
    nid: u64,
    ino: u32,
}

impl Node {
    fn ft(&self) -> u8 {
        match self.mode & 0o170000 {
            S_IFREG => EROFS_FT_REG_FILE,
            S_IFDIR => EROFS_FT_DIR,
            S_IFCHR => EROFS_FT_CHRDEV,
            S_IFBLK => EROFS_FT_BLKDEV,
            S_IFIFO => EROFS_FT_FIFO,
            S_IFLNK => EROFS_FT_SYMLINK,
            _ => EROFS_FT_REG_FILE,
        }
    }

    fn slot_count(&self) -> u64 {
        let bytes = match &self.kind {
            NodeKind::Regular {
                size,
                pcluster_runs,
                ..
            } if !pcluster_runs.is_empty() => {
                let nlc = ((*size + (BLOCK_SIZE as u64) - 1) / (BLOCK_SIZE as u64)) as usize;
                // 64B extended inode + 16B legacy z_erofs header/align + 8B per logical cluster
                EROFS_INODE_EXTENDED_SIZE + 16 + nlc * 8
            }
            _ => EROFS_INODE_EXTENDED_SIZE,
        };
        ((bytes + EROFS_ISLOT_SIZE - 1) / EROFS_ISLOT_SIZE) as u64
    }
}

/// Chunked output writer that holds Part 1 in RAM until `finish()` stamps the superblock,
/// while streaming Parts 2..N out immediately as soon as each `part_size` fills.
struct MultipartStream<O: PartOutput> {
    out: O,
    part_size: usize,
    part1: Vec<u8>,
    part1_full: bool,
    cur_part: Vec<u8>,
    next_part_no: u32,
    total_bytes: u64,
}

impl<O: PartOutput> MultipartStream<O> {
    fn new(out: O, part_size: usize) -> Self {
        assert!(part_size >= BLOCK_SIZE && part_size % BLOCK_SIZE == 0);
        Self {
            out,
            part_size,
            part1: Vec::with_capacity(part_size.min(64 * 1024)),
            part1_full: false,
            cur_part: Vec::new(),
            next_part_no: 2,
            total_bytes: 0,
        }
    }

    fn current_block(&self) -> u32 {
        (self.total_bytes / BLOCK_SIZE as u64) as u32
    }

    fn write_bytes(&mut self, mut data: &[u8]) -> Result<(), O::Error> {
        while !data.is_empty() {
            if !self.part1_full {
                let space = self.part_size - self.part1.len();
                let take = space.min(data.len());
                self.part1.extend_from_slice(&data[..take]);
                data = &data[take..];
                self.total_bytes += take as u64;
                if self.part1.len() == self.part_size {
                    self.part1_full = true;
                }
            } else {
                if self.cur_part.capacity() == 0 {
                    self.cur_part.reserve(self.part_size);
                }
                let space = self.part_size - self.cur_part.len();
                let take = space.min(data.len());
                self.cur_part.extend_from_slice(&data[..take]);
                data = &data[take..];
                self.total_bytes += take as u64;
                if self.cur_part.len() == self.part_size {
                    let part_no = self.next_part_no;
                    self.next_part_no += 1;
                    self.out.write_part(part_no, &self.cur_part)?;
                    self.cur_part.clear();
                }
            }
        }
        Ok(())
    }

    fn pad_to_block(&mut self) -> Result<(), O::Error> {
        let rem = (self.total_bytes % BLOCK_SIZE as u64) as usize;
        if rem != 0 {
            let zeros = [0u8; BLOCK_SIZE];
            self.write_bytes(&zeros[..BLOCK_SIZE - rem])?;
        }
        Ok(())
    }

    fn finish_with_superblock(
        mut self,
        sb: &[u8; 128],
        compr_cfgs: &[u8],
        write_kwdistro_header: bool,
        virtual_total_bytes: u64,
        prefetch_bytes: u64,
    ) -> Result<(O, u32, u64), O::Error> {
        self.pad_to_block()?;
        if !self.cur_part.is_empty() {
            let part_no = self.next_part_no;
            self.next_part_no += 1;
            self.out.write_part(part_no, &self.cur_part)?;
            self.cur_part.clear();
        }
        // Stamp unkernel KWDISTRO header in unused bytes 0..136 of Block 0:
        // - prefetch: fetches Block 0 + full EROFS metadata (or whole image if <= 16 MiB) upfront
        // - background: streams remaining blocks lazily for images <= 80 MiB
        let effective_bytes = if virtual_total_bytes > 0 {
            virtual_total_bytes
        } else {
            self.total_bytes
        };
        if write_kwdistro_header && self.part1.len() >= 136 {
            let mut kw = [0u8; 136];
            kw[0..8].copy_from_slice(b"KWDISTRO");
            kw[8..12].copy_from_slice(&1u32.to_le_bytes()); // version 1
            kw[12..16].copy_from_slice(&136u32.to_le_bytes()); // hlen 136
            kw[16..24].copy_from_slice(&effective_bytes.to_le_bytes());
            kw[24..32].copy_from_slice(&prefetch_bytes.to_le_bytes());
            kw[32..37].copy_from_slice(b"unoci");
            let bg: u64 = if prefetch_bytes >= effective_bytes {
                0
            } else if effective_bytes <= 80 * 1024 * 1024 {
                effective_bytes
            } else {
                0
            };
            kw[128..136].copy_from_slice(&bg.to_le_bytes());
            self.part1[0..136].copy_from_slice(&kw);
        }
        // Stamp superblock at offset 1024 (plus optional compr_cfgs at 1152) inside Part 1 and emit Part 1 LAST!
        self.part1[1024..1024 + 128].copy_from_slice(sb);
        if !compr_cfgs.is_empty() {
            self.part1[1024 + 128..1024 + 128 + compr_cfgs.len()].copy_from_slice(compr_cfgs);
        }
        self.out.write_part(1, &self.part1)?;
        let total_blocks = (effective_bytes / BLOCK_SIZE as u64) as u32;
        Ok((self.out, total_blocks, effective_bytes))
    }
}

pub struct ErofsBuilderOptions {
    pub volume_name: String,
    /// Must be a multiple of 4096. For S3/R2 Multipart Upload, use 5 * 1024 * 1024 (5 MiB).
    pub part_size: usize,
    /// Apply OCI `.wh.<name>` and `.wh..wh..opq` whiteouts in-tree across merged layers.
    pub flatten_whiteouts: bool,
    /// Hard cap on unpacked total output bytes (0 = unlimited). Kills gzip bombs immediately.
    pub max_unpacked_bytes: u64,
    /// Hard cap on inode count (0 = unlimited).
    pub max_inodes: u64,
    /// Hard cap on a single regular file size (0 = unlimited).
    pub max_file_bytes: u64,
}

impl Default for ErofsBuilderOptions {
    fn default() -> Self {
        Self {
            volume_name: "kwroot".to_string(),
            part_size: 5 * 1024 * 1024,
            flatten_whiteouts: true,
            max_unpacked_bytes: 256 * 1024 * 1024,
            max_inodes: 50_000,
            max_file_bytes: 128 * 1024 * 1024,
        }
    }
}

#[derive(Debug)]
pub enum ErofsError<E> {
    Output(E),
    LimitExceeded(&'static str),
}

impl<E: core::fmt::Display> core::fmt::Display for ErofsError<E> {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        match self {
            ErofsError::Output(e) => write!(f, "output error: {}", e),
            ErofsError::LimitExceeded(msg) => write!(f, "limit exceeded: {}", msg),
        }
    }
}

pub struct ErofsBuildStats {
    pub total_blocks: u32,
    pub total_bytes: u64,
    pub inodes: u64,
    pub meta_blkaddr: u32,
    pub data_base_blk: u32,
}

pub struct StreamingErofsBuilder<O: PartOutput> {
    opts: ErofsBuilderOptions,
    stream: MultipartStream<O>,
    /// When non-zero, places all metadata contiguously at blocks `0..meta_end_blk` and
    /// shifts external layer-data blocks to `ceil(meta_end_blk, data_align_blocks)`.
    data_align_blocks: u32,
    /// Span (in 4 KiB blocks) from the start of Layer 0 to the end of the last layer.
    external_data_blocks: u32,
    nodes: Vec<Node>,
    /// Total directory entries attached across the tree (bounds hardlink amplification).
    total_dirents: u64,
    /// Normalized path -> node index (used for hardlinks and parent resolution).
    path_to_node: BTreeMap<String, usize>,
    /// Active regular file currently receiving payload chunks.
    active_file_node: Option<usize>,
    active_file_written: u64,
}

impl<O: PartOutput> StreamingErofsBuilder<O> {
    pub fn new(out: O, opts: ErofsBuilderOptions) -> Result<Self, ErofsError<O::Error>> {
        if opts.part_size < BLOCK_SIZE || opts.part_size % BLOCK_SIZE != 0 {
            return Err(ErofsError::LimitExceeded("invalid_part_size"));
        }
        let mut stream = MultipartStream::new(out, opts.part_size);
        // Reserve Block 0 for superblock (offset 1024..1152).
        stream.write_bytes(&[0u8; BLOCK_SIZE]).map_err(ErofsError::Output)?;

        let root = Node {
            mode: S_IFDIR | 0o755,
            uid: 0,
            gid: 0,
            mtime: 0,
            nlink: 2,
            kind: NodeKind::Dir {
                children: BTreeMap::new(),
                dir_blkaddr: 0,
                dir_size: 0,
            },
            nid: 0,
            ino: 1,
        };
        let mut path_to_node = BTreeMap::new();
        path_to_node.insert(String::new(), 0);

        Ok(Self {
            opts,
            stream,
            data_align_blocks: 0,
            external_data_blocks: 0,
            nodes: vec![root],
            total_dirents: 0,
            path_to_node,
            active_file_node: None,
            active_file_written: 0,
        })
    }

    /// Enable metadata-first virtual stitching: Block 0 + injected files + symlinks + dirs +
    /// inodes sit contiguously at `0..meta_end_blk`, and external `layer-data` extents begin
    /// at the next `align_blocks` (1 MiB) boundary.
    pub fn set_metadata_first(&mut self, align_blocks: u32, external_data_blocks: u32) {
        self.data_align_blocks = align_blocks;
        self.external_data_blocks = external_data_blocks;
    }

    fn virtual_current_block(&self) -> u32 {
        self.stream.current_block()
    }

    /// Inject a synthetic directory (e.g. `dev`, `proc`, `sys`, `run`, `tmp`) if absent.
    pub fn ensure_dir(&mut self, raw_path: &str, mode: u16) -> Result<(), ErofsError<O::Error>> {
        let norm = normalize_path(raw_path);
        if norm.is_empty() {
            return Ok(());
        }
        if norm.len() > MAX_PATH_LEN {
            return Err(ErofsError::LimitExceeded("path_too_long"));
        }
        let idx = self.ensure_parent_dirs(&norm, mode)?;
        if let Some(n) = self.nodes.get_mut(idx) {
            n.mode = S_IFDIR | (mode & 0o7777);
        }
        Ok(())
    }

    /// Inject a synthetic regular file (e.g. `/etc/profile.d/oci.sh`) directly into the stream.
    pub fn add_file(&mut self, raw_path: &str, mode: u16, content: &[u8]) -> Result<(), ErofsError<O::Error>> {
        let hdr = TarHeader {
            path: raw_path.to_string(),
            linkname: String::new(),
            kind: TarEntryKind::Regular,
            mode: (mode & 0o7777) as u32,
            uid: 0,
            gid: 0,
            size: content.len() as u64,
            mtime: 0,
            dev_major: 0,
            dev_minor: 0,
        };
        self.on_entry_start(hdr)?;
        if !content.is_empty() {
            self.on_entry_data(content)?;
        }
        self.on_entry_end()?;
        Ok(())
    }

    /// Return `true` if `raw_path` exists in the current merged tree (resolving symlinked
    /// parent directories like `/bin -> usr/bin`, without creating any missing directories).
    pub fn has_path(&self, raw_path: &str) -> bool {
        if raw_path.as_bytes().contains(&0) {
            return false;
        }
        let norm = normalize_path(raw_path);
        if norm.is_empty() {
            return true;
        }
        let mut total_symlinks = 0u32;
        self.lookup_path_depth(&norm, 0, &mut total_symlinks).is_some()
    }

    fn lookup_path_depth(&self, norm_path: &str, depth: u8, total_symlinks: &mut u32) -> Option<usize> {
        if depth > MAX_SYMLINK_DEPTH || *total_symlinks > MAX_TOTAL_SYMLINKS {
            return None;
        }
        if norm_path.is_empty() {
            return Some(0);
        }
        let mut cur_idx = 0usize;
        let mut cur_path = String::new();
        let segs: Vec<&str> = norm_path.split('/').filter(|s| !s.is_empty()).collect();
        for (i, seg) in segs.iter().enumerate() {
            let mut child_idx = match &self.nodes[cur_idx].kind {
                NodeKind::Dir { children, .. } => *children.get(*seg)?,
                _ => return None,
            };
            if !cur_path.is_empty() {
                cur_path.push('/');
            }
            cur_path.push_str(seg);
            if i + 1 < segs.len() {
                while let NodeKind::Symlink { target, .. } = &self.nodes[child_idx].kind {
                    *total_symlinks += 1;
                    if *total_symlinks > MAX_TOTAL_SYMLINKS {
                        return None;
                    }
                    let resolved = if target.starts_with('/') {
                        normalize_path(target)
                    } else {
                        let parent = cur_path.rsplit_once('/').map(|(p, _)| p).unwrap_or("");
                        normalize_path(&format!("{}/{}", parent, target))
                    };
                    child_idx = self.lookup_path_depth(&resolved, depth + 1, total_symlinks)?;
                    cur_path = resolved;
                }
            }
            cur_idx = child_idx;
        }
        Some(cur_idx)
    }

    fn check_limits(&self, extra_bytes: u64) -> Result<(), ErofsError<O::Error>> {
        if self.opts.max_inodes > 0
            && ((self.nodes.len() as u64) >= self.opts.max_inodes || self.total_dirents >= self.opts.max_inodes)
        {
            return Err(ErofsError::LimitExceeded("max_inodes"));
        }
        if self.opts.max_unpacked_bytes > 0
            && self.stream.total_bytes.saturating_add(extra_bytes) > self.opts.max_unpacked_bytes
        {
            return Err(ErofsError::LimitExceeded("max_unpacked_bytes"));
        }
        Ok(())
    }

    fn ensure_parent_dirs(
        &mut self,
        norm_path: &str,
        default_mode: u16,
    ) -> Result<usize, ErofsError<O::Error>> {
        let mut total_symlinks = 0u32;
        self.ensure_parent_dirs_depth(norm_path, default_mode, 0, &mut total_symlinks)
    }

    fn ensure_parent_dirs_depth(
        &mut self,
        norm_path: &str,
        default_mode: u16,
        depth: u8,
        total_symlinks: &mut u32,
    ) -> Result<usize, ErofsError<O::Error>> {
        if depth >= MAX_SYMLINK_DEPTH || *total_symlinks >= MAX_TOTAL_SYMLINKS {
            return Err(ErofsError::LimitExceeded("symlink_loop"));
        }
        if norm_path.is_empty() {
            return Ok(0);
        }
        if norm_path.len() > MAX_PATH_LEN {
            return Err(ErofsError::LimitExceeded("path_too_long"));
        }
        let mut cur_idx = 0usize;
        let mut cur_path = String::new();
        for seg in norm_path.split('/') {
            if seg.is_empty() {
                continue;
            }
            if seg.len() > MAX_NAME_LEN {
                return Err(ErofsError::LimitExceeded("name_too_long"));
            }
            if !cur_path.is_empty() {
                cur_path.push('/');
            }
            cur_path.push_str(seg);

            // Resolve child directly from current parent directory (handles usrmerge cleanly)
            let existing_opt = match &self.nodes[cur_idx].kind {
                NodeKind::Dir { children, .. } => children.get(seg).copied(),
                _ => None,
            };
            if let Some(existing) = existing_opt {
                if let NodeKind::Symlink { target, .. } = &self.nodes[existing].kind {
                    *total_symlinks += 1;
                    if *total_symlinks > MAX_TOTAL_SYMLINKS {
                        return Err(ErofsError::LimitExceeded("symlink_loop"));
                    }
                    let target_clone = target.clone();
                    let resolved = if target_clone.starts_with('/') {
                        normalize_path(&target_clone)
                    } else {
                        let parent = cur_path.rsplit_once('/').map(|(p, _)| p).unwrap_or("");
                        normalize_path(&format!("{}/{}", parent, target_clone))
                    };
                    cur_path = resolved;
                    cur_idx = self.ensure_parent_dirs_depth(&cur_path, default_mode, depth + 1, total_symlinks)?;
                    continue;
                }
                if matches!(self.nodes[existing].kind, NodeKind::Dir { .. }) {
                    cur_idx = existing;
                    continue;
                }
            }
            self.check_limits(0)?;
            let new_idx = self.nodes.len();
            self.nodes.push(Node {
                mode: S_IFDIR | (default_mode & 0o7777),
                uid: 0,
                gid: 0,
                mtime: 0,
                nlink: 2,
                kind: NodeKind::Dir {
                    children: BTreeMap::new(),
                    dir_blkaddr: 0,
                    dir_size: 0,
                },
                nid: 0,
                ino: (new_idx + 1) as u32,
            });
            self.attach_child(cur_idx, seg, new_idx);
            self.path_to_node.insert(cur_path.clone(), new_idx);
            cur_idx = new_idx;
        }
        Ok(cur_idx)
    }

    fn remove_path_tree(&mut self, norm_prefix: &str) {
        let slash_prefix = format!("{}/", norm_prefix);
        self.path_to_node
            .retain(|k, _| k != norm_prefix && !k.starts_with(&slash_prefix));
    }

    fn clear_dir_children(&mut self, dir_idx: usize, dir_path: &str) {
        if let NodeKind::Dir { children, .. } = &mut self.nodes[dir_idx].kind {
            children.clear();
        }
        if dir_path.is_empty() {
            self.path_to_node.retain(|k, _| k.is_empty());
        } else {
            let slash_prefix = format!("{}/", dir_path);
            self.path_to_node.retain(|k, _| !k.starts_with(&slash_prefix));
        }
    }

    fn attach_child(&mut self, parent_idx: usize, name: &str, child_idx: usize) {
        if let NodeKind::Dir { children, .. } = &mut self.nodes[parent_idx].kind {
            if children.insert(name.to_string(), child_idx).is_none() {
                self.total_dirents += 1;
            }
        }
    }

    pub fn finish(mut self) -> Result<(O, ErofsBuildStats), ErofsError<O::Error>> {
        self.stream.pad_to_block().map_err(ErofsError::Output)?;

        // 1. Assign nids and inode numbers (root MUST be nid 0!).
        let mut next_nid: u64 = 0;
        for (idx, node) in self.nodes.iter_mut().enumerate() {
            node.nid = next_nid;
            node.ino = (idx + 1) as u32;
            next_nid += node.slot_count();
        }

        // Compute accurate directory nlinks (2 + number of child directories).
        let dir_nlinks: Vec<Option<u32>> = self
            .nodes
            .iter()
            .map(|n| match &n.kind {
                NodeKind::Dir { children, .. } => {
                    let subdirs = children
                        .values()
                        .filter(|&&cidx| matches!(self.nodes[cidx].kind, NodeKind::Dir { .. }))
                        .count() as u32;
                    Some(2 + subdirs)
                }
                _ => None,
            })
            .collect();
        for (i, nl) in dir_nlinks.into_iter().enumerate() {
            if let Some(v) = nl {
                self.nodes[i].nlink = v;
            }
        }

        // Compute parent index for each directory (for ".." entries).
        let mut parent_of = vec![0usize; self.nodes.len()];
        for (pidx, node) in self.nodes.iter().enumerate() {
            if let NodeKind::Dir { children, .. } = &node.kind {
                for &cidx in children.values() {
                    if matches!(self.nodes[cidx].kind, NodeKind::Dir { .. }) {
                        parent_of[cidx] = pidx;
                    }
                }
            }
        }

        // 2. Write symlink target blocks into the stream (enforcing metadata size cap so
        //    high-symlink layers cannot OOM 128 MB Cloudflare Worker isolates during finish()).
        for idx in 0..self.nodes.len() {
            let target_bytes = match &self.nodes[idx].kind {
                NodeKind::Symlink { target, .. } if !target.is_empty() => Some(target.as_bytes().to_vec()),
                _ => None,
            };
            if let Some(bytes) = target_bytes {
                self.stream.pad_to_block().map_err(ErofsError::Output)?;
                if self.data_align_blocks > 0
                    && self.stream.total_bytes.saturating_add(BLOCK_SIZE as u64) > MAX_IMAGE_META_BYTES
                {
                    return Err(ErofsError::LimitExceeded("image_meta_too_large"));
                }
                let blk = self.virtual_current_block();
                self.stream.write_bytes(&bytes).map_err(ErofsError::Output)?;
                self.stream.pad_to_block().map_err(ErofsError::Output)?;
                if let NodeKind::Symlink { blkaddr, .. } = &mut self.nodes[idx].kind {
                    *blkaddr = blk;
                }
            }
        }

        // 3. Write sorted 4 KiB directory blocks for every directory inode.
        for idx in 0..self.nodes.len() {
            let entries: Option<Vec<(String, u64, u8)>> = match &self.nodes[idx].kind {
                NodeKind::Dir { children, .. } => {
                    let mut list = Vec::with_capacity(children.len() + 2);
                    list.push((".".to_string(), self.nodes[idx].nid, EROFS_FT_DIR));
                    list.push(("..".to_string(), self.nodes[parent_of[idx]].nid, EROFS_FT_DIR));
                    for (name, &cidx) in children {
                        list.push((name.clone(), self.nodes[cidx].nid, self.nodes[cidx].ft()));
                    }
                    // EROFS binary search requires strict unsigned byte sort!
                    list.sort_by(|a, b| a.0.as_bytes().cmp(b.0.as_bytes()));
                    Some(list)
                }
                _ => None,
            };

            if let Some(list) = entries {
                self.stream.pad_to_block().map_err(ErofsError::Output)?;
                if self.data_align_blocks > 0 && self.stream.total_bytes >= MAX_IMAGE_META_BYTES {
                    return Err(ErofsError::LimitExceeded("image_meta_too_large"));
                }
                let start_blk = self.virtual_current_block();
                let dir_size = encode_dir_blocks(&list, &mut self.stream).map_err(ErofsError::Output)?;
                if let NodeKind::Dir {
                    dir_blkaddr,
                    dir_size: ds,
                    ..
                } = &mut self.nodes[idx].kind
                {
                    *dir_blkaddr = start_blk;
                    *ds = dir_size;
                }
            }
        }

        // 4. Write metadata area (inodes) starting at `meta_blkaddr`.
        self.stream.pad_to_block().map_err(ErofsError::Output)?;
        let meta_blkaddr = self.virtual_current_block();
        let inode_table_bytes = next_nid * 32;
        if self.data_align_blocks > 0
            && self.stream.total_bytes.saturating_add(inode_table_bytes) > MAX_IMAGE_META_BYTES
        {
            return Err(ErofsError::LimitExceeded("image_meta_too_large"));
        }
        let inode_table_blocks = ((inode_table_bytes + (BLOCK_SIZE as u64) - 1) / (BLOCK_SIZE as u64)) as u32;
        let meta_end_blk = meta_blkaddr + inode_table_blocks;
        let data_base_blk = if self.data_align_blocks > 0 {
            let a = self.data_align_blocks;
            ((meta_end_blk + a - 1) / a) * a
        } else {
            0
        };

        let mut inode_buf = [0u8; EROFS_INODE_EXTENDED_SIZE];
        let mut has_compressed = false;

        for node in &self.nodes {
            inode_buf.fill(0);
            let is_compressed = matches!(
                &node.kind,
                NodeKind::Regular { pcluster_runs, .. } if !pcluster_runs.is_empty()
            );
            if is_compressed {
                has_compressed = true;
            }
            // i_format: bit 0 = extended (1), bits 1..3 = layout (0 = FLAT_PLAIN, 1 = FLAT_COMPRESSION_LEGACY)
            let i_format: u16 = if is_compressed { 1 | (1 << 1) } else { 1 };
            let i_xattr_icount: u16 = 0;
            let (i_size, i_u): (u64, u32) = match &node.kind {
                NodeKind::Dir {
                    dir_blkaddr,
                    dir_size,
                    ..
                } => (*dir_size, *dir_blkaddr),
                NodeKind::Regular {
                    blkaddr,
                    size,
                    external,
                    pcluster_runs,
                } => {
                    if !pcluster_runs.is_empty() {
                        let total_pblks: u32 = pcluster_runs
                            .iter()
                            .map(|&b| ((b & 0x0f) + 1) as u32)
                            .sum();
                        (*size, total_pblks)
                    } else {
                        let abs_blk = if *external && *size > 0 {
                            data_base_blk.saturating_add(*blkaddr)
                        } else {
                            *blkaddr
                        };
                        (*size, abs_blk)
                    }
                }
                NodeKind::Symlink { target, blkaddr } => (target.len() as u64, *blkaddr),
                NodeKind::Special { rdev } => (0, *rdev),
            };

            inode_buf[0..2].copy_from_slice(&i_format.to_le_bytes());
            inode_buf[2..4].copy_from_slice(&i_xattr_icount.to_le_bytes());
            inode_buf[4..6].copy_from_slice(&node.mode.to_le_bytes());
            // 6..8 reserved
            inode_buf[8..16].copy_from_slice(&i_size.to_le_bytes());
            inode_buf[16..20].copy_from_slice(&i_u.to_le_bytes());
            inode_buf[20..24].copy_from_slice(&node.ino.to_le_bytes());
            inode_buf[24..28].copy_from_slice(&node.uid.to_le_bytes());
            inode_buf[28..32].copy_from_slice(&node.gid.to_le_bytes());
            inode_buf[32..40].copy_from_slice(&node.mtime.to_le_bytes());
            // 40..44 mtime_nsec = 0
            inode_buf[44..48].copy_from_slice(&node.nlink.to_le_bytes());

            self.stream.write_bytes(&inode_buf).map_err(ErofsError::Output)?;
            if let NodeKind::Regular {
                blkaddr,
                size,
                external,
                pcluster_runs,
            } = &node.kind
            {
                if !pcluster_runs.is_empty() {
                    // 16 bytes: 8B z_erofs_map_header (h_advise = 0x0002 Z_EROFS_ADVISE_BIG_PCLUSTER_1)
                    // + 8B legacy alignment padding.
                    const BIG_PCLUSTER_HDR: [u8; 16] = [
                        0, 0, 0, 0, 0x02, 0x00, 0, 0,
                        0, 0, 0, 0, 0, 0, 0, 0,
                    ];
                    self.stream
                        .write_bytes(&BIG_PCLUSTER_HDR)
                        .map_err(ErofsError::Output)?;
                    let mut cur_pblk = if *external {
                        data_base_blk.saturating_add(*blkaddr)
                    } else {
                        *blkaddr
                    };
                    let mut lc_emitted: usize = 0;
                    let mut lc_buf = [0u8; 8];
                    for &packed in pcluster_runs {
                        let l_blks = ((packed >> 4) + 1) as usize;
                        let p_blks = ((packed & 0x0f) + 1) as usize;
                        if p_blks == l_blks {
                            // Uncompressed run: emit `l_blks` PLAIN entries
                            for j in 0..l_blks {
                                let blk = cur_pblk.saturating_add(j as u32);
                                lc_buf[0..2].copy_from_slice(&0u16.to_le_bytes());
                                lc_buf[2..4].copy_from_slice(&0u16.to_le_bytes());
                                lc_buf[4..8].copy_from_slice(&blk.to_le_bytes());
                                self.stream.write_bytes(&lc_buf).map_err(ErofsError::Output)?;
                                lc_emitted += 1;
                            }
                            cur_pblk = cur_pblk.saturating_add(l_blks as u32);
                        } else {
                            // Compressed BIG_PCLUSTER (l_blks >= 2, 1 <= p_blks < l_blks):
                            // lc[0]: HEAD1 (advise=1, cofs=0, blkaddr=cur_pblk)
                            lc_buf[0..2].copy_from_slice(&1u16.to_le_bytes());
                            lc_buf[2..4].copy_from_slice(&0u16.to_le_bytes());
                            lc_buf[4..8].copy_from_slice(&cur_pblk.to_le_bytes());
                            self.stream.write_bytes(&lc_buf).map_err(ErofsError::Output)?;
                            lc_emitted += 1;
                            // lc[1]: NONHEAD with Z_EROFS_LI_D0_CBLKCNT (0x0800 | p_blks)
                            let d0_cblkcnt: u16 = 0x0800 | (p_blks as u16);
                            lc_buf[0..2].copy_from_slice(&2u16.to_le_bytes());
                            lc_buf[2..4].copy_from_slice(&0u16.to_le_bytes());
                            lc_buf[4..6].copy_from_slice(&d0_cblkcnt.to_le_bytes());
                            lc_buf[6..8].copy_from_slice(&((l_blks - 1) as u16).to_le_bytes());
                            self.stream.write_bytes(&lc_buf).map_err(ErofsError::Output)?;
                            lc_emitted += 1;
                            // lc[2..l_blks]: normal NONHEAD (delta0 = j, delta1 = l_blks - j)
                            for j in 2..l_blks {
                                lc_buf[0..2].copy_from_slice(&2u16.to_le_bytes());
                                lc_buf[2..4].copy_from_slice(&0u16.to_le_bytes());
                                lc_buf[4..6].copy_from_slice(&(j as u16).to_le_bytes());
                                lc_buf[6..8].copy_from_slice(&((l_blks - j) as u16).to_le_bytes());
                                self.stream.write_bytes(&lc_buf).map_err(ErofsError::Output)?;
                                lc_emitted += 1;
                            }
                            cur_pblk = cur_pblk.saturating_add(p_blks as u32);
                        }
                    }
                    let expected_nlc = ((*size + (BLOCK_SIZE as u64) - 1) / (BLOCK_SIZE as u64)) as usize;
                    debug_assert_eq!(lc_emitted, expected_nlc);
                    let written = EROFS_INODE_EXTENDED_SIZE + 16 + lc_emitted * 8;
                    let rem = written % EROFS_ISLOT_SIZE;
                    if rem != 0 {
                        let pad = [0u8; EROFS_ISLOT_SIZE];
                        self.stream
                            .write_bytes(&pad[..EROFS_ISLOT_SIZE - rem])
                            .map_err(ErofsError::Output)?;
                    }
                }
            }
        }

        // 5. Finalize image and stamp superblock into Part 1.
        self.stream.pad_to_block().map_err(ErofsError::Output)?;
        let actual_meta_end_blk = self.virtual_current_block();
        let total_blocks = if self.data_align_blocks > 0 && self.external_data_blocks > 0 {
            data_base_blk.saturating_add(self.external_data_blocks)
        } else {
            actual_meta_end_blk
        };
        let virtual_total_bytes = (total_blocks as u64) * (BLOCK_SIZE as u64);
        let prefetch_bytes = if self.data_align_blocks > 0 {
            if virtual_total_bytes <= 16 * 1024 * 1024 {
                virtual_total_bytes
            } else {
                (actual_meta_end_blk as u64) * (BLOCK_SIZE as u64)
            }
        } else {
            0
        };
        let inos = self.nodes.len() as u64;

        let mut sb = [0u8; 128];
        sb[0..4].copy_from_slice(&EROFS_SUPER_MAGIC_V1.to_le_bytes());
        // 4..8 checksum = 0, 8..12 feature_compat = 0
        sb[12] = 12; // blkszbits = 12 (4096)
        sb[13] = 0; // sb_extslots
        sb[14..16].copy_from_slice(&0u16.to_le_bytes()); // root_nid = 0
        sb[16..24].copy_from_slice(&inos.to_le_bytes());
        sb[36..40].copy_from_slice(&total_blocks.to_le_bytes());
        sb[40..44].copy_from_slice(&meta_blkaddr.to_le_bytes());
        // 44..48 xattr_blkaddr = 0
        let vol = self.opts.volume_name.as_bytes();
        let vlen = vol.len().min(15);
        sb[64..64 + vlen].copy_from_slice(&vol[..vlen]);
        let mut compr_cfgs = [0u8; 16];
        let compr_cfgs_slice: &[u8] = if has_compressed {
            // feature_incompat = 0x02 (EROFS_FEATURE_INCOMPAT_COMPR_CFGS | BIG_PCLUSTER)
            // u1.available_compr_algs = 0x01 (LZ4)
            sb[80..84].copy_from_slice(&0x02u32.to_le_bytes());
            sb[84..86].copy_from_slice(&0x01u16.to_le_bytes());
            // z_erofs_lz4_cfgs right after the 128-byte superblock:
            // size = 14 (u16), max_distance = 65535 (u16), max_pclusterblks = 16 (u16), 10B reserved zeros
            compr_cfgs[0..2].copy_from_slice(&14u16.to_le_bytes());
            compr_cfgs[2..4].copy_from_slice(&65535u16.to_le_bytes());
            compr_cfgs[4..6].copy_from_slice(&(MAX_CLUSTER_BLOCKS as u16).to_le_bytes());
            &compr_cfgs
        } else {
            &[]
        };

        let write_kwdistro = self.opts.flatten_whiteouts && self.opts.volume_name == "kwroot";
        let (out, final_blocks, total_bytes) = self
            .stream
            .finish_with_superblock(&sb, compr_cfgs_slice, write_kwdistro, virtual_total_bytes, prefetch_bytes)
            .map_err(ErofsError::Output)?;
        Ok((
            out,
            ErofsBuildStats {
                total_blocks: final_blocks,
                total_bytes,
                inodes: inos,
                meta_blkaddr,
                data_base_blk,
            },
        ))
    }

    /// Apply a cached UOLX v3 binary layer index into this EROFS tree, shifting regular-file
    /// block addresses by `base_blk` without re-streaming any file data blocks.
    ///
    /// Per the OCI layer spec, whiteouts (`.wh..wh..opq` and `.wh.<name>`) only apply to
    /// lower layers — never to sibling entries emitted earlier in the same layer tarball.
    /// When `flatten_whiteouts` is enabled we therefore run two passes over the index:
    /// pass 0 applies whiteouts against lower layers; pass 1 inserts all regular entries.
    pub fn apply_layer_index(&mut self, base_blk: u32, data: &[u8]) -> Result<(), ErofsError<O::Error>> {
        self.apply_layer_index_opts(base_blk, data, false)
    }

    pub fn apply_layer_index_opts(
        &mut self,
        base_blk: u32,
        data: &[u8],
        skip_existing: bool,
    ) -> Result<(), ErofsError<O::Error>> {
        if data.len() < 16 || &data[0..4] != b"UOLX" {
            return Err(ErofsError::LimitExceeded("invalid_layer_index"));
        }
        let ver = u32::from_le_bytes([data[4], data[5], data[6], data[7]]);
        if ver != 3 {
            return Err(ErofsError::LimitExceeded("unsupported_layer_index_version"));
        }
        let count = u32::from_le_bytes([data[12], data[13], data[14], data[15]]) as usize;
        let passes: &[bool] = if self.opts.flatten_whiteouts {
            &[true, false]
        } else {
            &[false]
        };

        for &whiteouts_only in passes {
            let mut pos = 16usize;
            for _ in 0..count {
                if pos + 44 > data.len() {
                    return Err(ErofsError::LimitExceeded("truncated_layer_index"));
                }
                let kind_code = data[pos];
                let mode = u16::from_le_bytes([data[pos + 2], data[pos + 3]]) as u32;
                let uid = u32::from_le_bytes([data[pos + 4], data[pos + 5], data[pos + 6], data[pos + 7]]);
                let gid = u32::from_le_bytes([data[pos + 8], data[pos + 9], data[pos + 10], data[pos + 11]]);
                let mtime = u64::from_le_bytes([
                    data[pos + 12], data[pos + 13], data[pos + 14], data[pos + 15],
                    data[pos + 16], data[pos + 17], data[pos + 18], data[pos + 19],
                ]);
                let size = u64::from_le_bytes([
                    data[pos + 20], data[pos + 21], data[pos + 22], data[pos + 23],
                    data[pos + 24], data[pos + 25], data[pos + 26], data[pos + 27],
                ]);
                let rel_blk = u32::from_le_bytes([data[pos + 28], data[pos + 29], data[pos + 30], data[pos + 31]]);
                let rdev = u32::from_le_bytes([data[pos + 32], data[pos + 33], data[pos + 34], data[pos + 35]]);
                let path_len = u16::from_le_bytes([data[pos + 36], data[pos + 37]]) as usize;
                let link_len = u16::from_le_bytes([data[pos + 38], data[pos + 39]]) as usize;
                let run_len = u32::from_le_bytes([data[pos + 40], data[pos + 41], data[pos + 42], data[pos + 43]]) as usize;
                pos += 44;
                let end_pos = pos
                    .checked_add(path_len)
                    .and_then(|v| v.checked_add(link_len))
                    .and_then(|v| v.checked_add(run_len))
                    .ok_or(ErofsError::LimitExceeded("truncated_layer_index"))?;
                if end_pos > data.len() {
                    return Err(ErofsError::LimitExceeded("truncated_layer_index"));
                }
                let path_str = core::str::from_utf8(&data[pos..pos + path_len])
                    .map_err(|_| ErofsError::LimitExceeded("invalid_utf8_path"))?;
                pos += path_len;
                let link_str = core::str::from_utf8(&data[pos..pos + link_len])
                    .map_err(|_| ErofsError::LimitExceeded("invalid_utf8_path"))?;
                pos += link_len;
                let runs_slice = &data[pos..pos + run_len];
                pos += run_len;

                if self.opts.flatten_whiteouts {
                    let base_name = path_str.trim_end_matches('/').rsplit('/').next().unwrap_or("");
                    let is_wh = base_name == ".wh..wh..opq"
                        || (base_name.starts_with(".wh.") && base_name.len() > 4);
                    if whiteouts_only != is_wh {
                        continue;
                    }
                }

                let kind = match kind_code {
                    0 => TarEntryKind::Regular,
                    1 => TarEntryKind::Directory,
                    2 => TarEntryKind::Symlink,
                    3 => TarEntryKind::Hardlink,
                    4 => TarEntryKind::CharDev,
                    5 => TarEntryKind::BlockDev,
                    6 => TarEntryKind::Fifo,
                    _ => TarEntryKind::Other,
                };
                let hdr = TarHeader {
                    path: path_str.to_string(),
                    linkname: link_str.to_string(),
                    kind,
                    mode,
                    uid,
                    gid,
                    size,
                    mtime,
                    dev_major: 0,
                    dev_minor: 0,
                };
                let pre_blk = if kind == TarEntryKind::Regular {
                    Some(if size > 0 { base_blk.saturating_add(rel_blk) } else { 0 })
                } else {
                    None
                };
                let runs = if kind == TarEntryKind::Regular && !runs_slice.is_empty() {
                    if size == 0 {
                        return Err(ErofsError::LimitExceeded("invalid_pcluster_runs"));
                    }
                    let expected_nlc = ((size + (BLOCK_SIZE as u64) - 1) / (BLOCK_SIZE as u64)) as u64;
                    let mut sum_l: u64 = 0;
                    for &packed in runs_slice {
                        let l_blks = ((packed >> 4) + 1) as u64;
                        let p_blks = ((packed & 0x0f) + 1) as u64;
                        if p_blks > l_blks {
                            return Err(ErofsError::LimitExceeded("invalid_pcluster_runs"));
                        }
                        sum_l = sum_l.saturating_add(l_blks);
                    }
                    if sum_l != expected_nlc {
                        return Err(ErofsError::LimitExceeded("invalid_pcluster_runs"));
                    }
                    runs_slice.to_vec()
                } else {
                    Vec::new()
                };
                if skip_existing && !path_str.is_empty() && self.has_path(path_str) {
                    continue;
                }
                self.insert_entry(hdr, pre_blk, Some(rdev), runs)?;
            }
        }
        Ok(())
    }

    fn insert_entry(
        &mut self,
        header: TarHeader,
        pre_allocated_blk: Option<u32>,
        pre_encoded_rdev: Option<u32>,
        pcluster_runs: Vec<u8>,
    ) -> Result<(), ErofsError<O::Error>> {
        self.active_file_node = None;
        self.active_file_written = 0;

        if header.path.as_bytes().contains(&0) || header.linkname.as_bytes().contains(&0) {
            return Err(ErofsError::LimitExceeded("nul_in_path"));
        }

        self.check_limits(0)?;
        if pre_allocated_blk.is_none()
            && header.kind == TarEntryKind::Regular
            && self.opts.max_file_bytes > 0
            && header.size > self.opts.max_file_bytes
        {
            return Err(ErofsError::LimitExceeded("max_file_bytes"));
        }

        let norm = normalize_path(&header.path);
        if norm.is_empty() {
            if header.kind == TarEntryKind::Directory {
                self.nodes[0].mode = S_IFDIR | ((header.mode as u16) & 0o7777);
                self.nodes[0].uid = header.uid;
                self.nodes[0].gid = header.gid;
                self.nodes[0].mtime = header.mtime;
            }
            return Ok(());
        }
        if norm.len() > MAX_PATH_LEN {
            return Err(ErofsError::LimitExceeded("path_too_long"));
        }

        let (parent_path, base_name) = match norm.rsplit_once('/') {
            Some((p, b)) => (p, b),
            None => ("", norm.as_str()),
        };
        if base_name.len() > MAX_NAME_LEN {
            return Err(ErofsError::LimitExceeded("name_too_long"));
        }
        if header.kind == TarEntryKind::Symlink && header.linkname.len() > MAX_SYMLINK_LEN {
            return Err(ErofsError::LimitExceeded("symlink_too_long"));
        }

        let parent_idx = self.ensure_parent_dirs(parent_path, 0o755)?;
        self.check_limits(0)?;

        // Handle OCI whiteouts in-tree when enabled.
        if self.opts.flatten_whiteouts {
            if base_name == ".wh..wh..opq" {
                self.clear_dir_children(parent_idx, parent_path);
                return Ok(());
            }
            if let Some(target_name) = base_name.strip_prefix(".wh.") {
                if !target_name.is_empty() {
                    if let NodeKind::Dir { children, .. } = &mut self.nodes[parent_idx].kind {
                        children.remove(target_name);
                    }
                    let victim = if parent_path.is_empty() {
                        target_name.to_string()
                    } else {
                        format!("{}/{}", parent_path, target_name)
                    };
                    self.remove_path_tree(&victim);
                    return Ok(());
                }
            }
        }

        match header.kind {
            TarEntryKind::Directory => {
                // Look up existing child directly on parent_idx so usrmerge symlinks (e.g. lib -> usr/lib)
                // update the real target directory in place instead of clobbering it.
                let existing_child = match &self.nodes[parent_idx].kind {
                    NodeKind::Dir { children, .. } => children.get(base_name).copied(),
                    _ => None,
                };
                if let Some(existing) = existing_child {
                    match &self.nodes[existing].kind {
                        NodeKind::Dir { .. } => {
                            let n = &mut self.nodes[existing];
                            n.mode = S_IFDIR | ((header.mode as u16) & 0o7777);
                            n.uid = header.uid;
                            n.gid = header.gid;
                            n.mtime = header.mtime;
                            return Ok(());
                        }
                        NodeKind::Symlink { .. } => {
                            // Preserve existing directory symlink (e.g. Debian/Alpine usrmerge `/bin -> usr/bin`)
                            // when an upper layer emits a `bin/` directory entry.
                            return Ok(());
                        }
                        _ => {}
                    }
                }
                let idx = self.nodes.len();
                self.nodes.push(Node {
                    mode: S_IFDIR | ((header.mode as u16) & 0o7777),
                    uid: header.uid,
                    gid: header.gid,
                    mtime: header.mtime,
                    nlink: 2,
                    kind: NodeKind::Dir {
                        children: BTreeMap::new(),
                        dir_blkaddr: 0,
                        dir_size: 0,
                    },
                    nid: 0,
                    ino: (idx + 1) as u32,
                });
                self.attach_child(parent_idx, base_name, idx);
                self.path_to_node.insert(norm, idx);
            }
            TarEntryKind::Regular => {
                let blkaddr = match pre_allocated_blk {
                    Some(b) => b,
                    None => {
                        self.stream.pad_to_block().map_err(ErofsError::Output)?;
                        if header.size > 0 {
                            self.virtual_current_block()
                        } else {
                            0
                        }
                    }
                };
                let idx = self.nodes.len();
                self.nodes.push(Node {
                    mode: S_IFREG | ((header.mode as u16) & 0o7777),
                    uid: header.uid,
                    gid: header.gid,
                    mtime: header.mtime,
                    nlink: 1,
                    kind: NodeKind::Regular {
                        blkaddr,
                        size: header.size,
                        external: pre_allocated_blk.is_some(),
                        pcluster_runs,
                    },
                    nid: 0,
                    ino: (idx + 1) as u32,
                });
                self.attach_child(parent_idx, base_name, idx);
                self.path_to_node.insert(norm, idx);
                if pre_allocated_blk.is_none() && header.size > 0 {
                    self.active_file_node = Some(idx);
                }
            }
            TarEntryKind::Hardlink => {
                let target_norm = normalize_path(&header.linkname);
                let mut total_symlinks = 0u32;
                let target_opt = self
                    .path_to_node
                    .get(&target_norm)
                    .copied()
                    .or_else(|| self.lookup_path_depth(&target_norm, 0, &mut total_symlinks));
                if let Some(target_idx) = target_opt {
                    if matches!(self.nodes[target_idx].kind, NodeKind::Dir { .. }) {
                        return Err(ErofsError::LimitExceeded("hardlink_to_dir"));
                    }
                    self.nodes[target_idx].nlink = self.nodes[target_idx].nlink.saturating_add(1);
                    self.attach_child(parent_idx, base_name, target_idx);
                    self.path_to_node.insert(norm, target_idx);
                }
            }
            TarEntryKind::Symlink => {
                let idx = self.nodes.len();
                self.nodes.push(Node {
                    mode: S_IFLNK | 0o777,
                    uid: header.uid,
                    gid: header.gid,
                    mtime: header.mtime,
                    nlink: 1,
                    kind: NodeKind::Symlink {
                        target: header.linkname,
                        blkaddr: 0,
                    },
                    nid: 0,
                    ino: (idx + 1) as u32,
                });
                self.attach_child(parent_idx, base_name, idx);
                self.path_to_node.insert(norm, idx);
            }
            TarEntryKind::CharDev | TarEntryKind::BlockDev | TarEntryKind::Fifo => {
                let ftype = match header.kind {
                    TarEntryKind::CharDev => S_IFCHR,
                    TarEntryKind::BlockDev => S_IFBLK,
                    _ => S_IFIFO,
                };
                let rdev = pre_encoded_rdev
                    .unwrap_or_else(|| encode_linux_dev(header.dev_major, header.dev_minor));
                let idx = self.nodes.len();
                self.nodes.push(Node {
                    mode: ftype | ((header.mode as u16) & 0o7777),
                    uid: header.uid,
                    gid: header.gid,
                    mtime: header.mtime,
                    nlink: 1,
                    kind: NodeKind::Special { rdev },
                    nid: 0,
                    ino: (idx + 1) as u32,
                });
                self.attach_child(parent_idx, base_name, idx);
                self.path_to_node.insert(norm, idx);
            }
            TarEntryKind::Other => {}
        }

        Ok(())
    }
}

impl<O: PartOutput> TarSink for StreamingErofsBuilder<O> {
    type Error = ErofsError<O::Error>;

    fn on_entry_start(&mut self, header: TarHeader) -> Result<(), Self::Error> {
        self.insert_entry(header, None, None, Vec::new())
    }

    fn on_entry_data(&mut self, data: &[u8]) -> Result<(), Self::Error> {
        if self.active_file_node.is_some() {
            self.check_limits(data.len() as u64)?;
            self.stream.write_bytes(data).map_err(ErofsError::Output)?;
            self.active_file_written += data.len() as u64;
        }
        Ok(())
    }

    fn on_entry_end(&mut self) -> Result<(), Self::Error> {
        if let Some(idx) = self.active_file_node.take() {
            if let NodeKind::Regular { size, .. } = &mut self.nodes[idx].kind {
                *size = self.active_file_written;
            }
            self.stream.pad_to_block().map_err(ErofsError::Output)?;
        }
        Ok(())
    }

    fn on_parse_error(&mut self, reason: &'static str) -> Self::Error {
        ErofsError::LimitExceeded(reason)
    }
}

fn encode_dir_blocks<O: PartOutput>(
    entries: &[(String, u64, u8)],
    stream: &mut MultipartStream<O>,
) -> Result<u64, O::Error> {
    let mut blocks_written: u64 = 0;
    let mut last_block_len: usize = 0;
    let mut i = 0;

    while i < entries.len() {
        // Pack as many entries as fit in one 4096-byte directory block.
        let mut count = 0usize;
        let mut names_len = 0usize;
        while i + count < entries.len() {
            let nlen = entries[i + count].0.len();
            let needed = (count + 1) * 12 + names_len + nlen;
            if needed > BLOCK_SIZE {
                break;
            }
            count += 1;
            names_len += nlen;
        }
        if count == 0 {
            // Defensive guard: MAX_NAME_LEN = 255 guarantees every entry fits in a 4 KiB block.
            i += 1;
            continue;
        }

        let mut blk = [0u8; BLOCK_SIZE];
        let mut nameoff = count * 12;
        for j in 0..count {
            let (ref name, nid, ftype) = entries[i + j];
            let d = j * 12;
            blk[d..d + 8].copy_from_slice(&nid.to_le_bytes());
            blk[d + 8..d + 10].copy_from_slice(&(nameoff as u16).to_le_bytes());
            blk[d + 10] = ftype;
            blk[d + 11] = 0;
            let nb = name.as_bytes();
            blk[nameoff..nameoff + nb.len()].copy_from_slice(nb);
            nameoff += nb.len();
        }

        stream.write_bytes(&blk)?;
        blocks_written += 1;
        last_block_len = nameoff;
        i += count;
    }

    if blocks_written == 0 {
        return Ok(0);
    }
    Ok((blocks_written - 1) * BLOCK_SIZE as u64 + last_block_len as u64)
}

fn encode_linux_dev(major: u32, minor: u32) -> u32 {
    (minor & 0xff) | ((major & 0xfff) << 8) | ((minor & !0xff) << 12)
}

fn normalize_path(raw: &str) -> String {
    let mut parts: Vec<&str> = Vec::new();
    for seg in raw.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            parts.pop();
        } else {
            parts.push(seg);
        }
    }
    parts.join("/")
}

// ============================================================================
// Per-layer data + UOLX binary index extractor (for shared layer-data/ storage)
// ============================================================================

struct LinearPartStream<O: PartOutput> {
    out: O,
    part_size: usize,
    buf: Vec<u8>,
    next_part_no: u32,
    total_bytes: u64,
}

impl<O: PartOutput> LinearPartStream<O> {
    fn new(out: O, part_size: usize) -> Self {
        Self {
            out,
            part_size,
            buf: Vec::with_capacity(part_size.min(64 * 1024)),
            next_part_no: 1,
            total_bytes: 0,
        }
    }

    fn current_block(&self) -> u32 {
        (self.total_bytes / BLOCK_SIZE as u64) as u32
    }

    fn write_bytes(&mut self, mut data: &[u8]) -> Result<(), O::Error> {
        while !data.is_empty() {
            if self.buf.capacity() < self.part_size && self.buf.len() + data.len() > self.buf.capacity() {
                self.buf.reserve(self.part_size - self.buf.len());
            }
            let space = self.part_size - self.buf.len();
            let take = space.min(data.len());
            self.buf.extend_from_slice(&data[..take]);
            data = &data[take..];
            self.total_bytes += take as u64;
            if self.buf.len() == self.part_size {
                let part_no = self.next_part_no;
                self.next_part_no += 1;
                self.out.write_part(part_no, &self.buf)?;
                self.buf.clear();
            }
        }
        Ok(())
    }

    fn pad_to_block(&mut self) -> Result<(), O::Error> {
        let rem = (self.total_bytes % BLOCK_SIZE as u64) as usize;
        if rem != 0 {
            let zeros = [0u8; BLOCK_SIZE];
            self.write_bytes(&zeros[..BLOCK_SIZE - rem])?;
        }
        Ok(())
    }

    fn finish(mut self) -> Result<(O, u32, u64), O::Error> {
        self.pad_to_block()?;
        if !self.buf.is_empty() {
            let part_no = self.next_part_no;
            self.next_part_no += 1;
            self.out.write_part(part_no, &self.buf)?;
            self.buf.clear();
        }
        let blocks = (self.total_bytes / BLOCK_SIZE as u64) as u32;
        Ok((self.out, blocks, self.total_bytes))
    }
}

pub struct LayerExtractStats {
    pub data_blocks: u32,
    pub data_bytes: u64,
    pub entry_count: u32,
    pub unpacked_bytes: u64,
    pub index: Vec<u8>,
}

/// Streams a single OCI layer tar into:
///   1. 4 KiB-aligned LZ4 BIG_PCLUSTER (up to 64 KiB) or plain regular-file blobs (`PartOutput`, O(part_size) RAM)
///   2. Compact `UOLX` v3 binary entry index (1 packed byte per up-to-64 KiB run: `(l_blks-1)<<4 | (p_blks-1)`).
pub struct LayerDataExtractor<O: PartOutput> {
    stream: LinearPartStream<O>,
    max_unpacked_bytes: u64,
    unpacked_bytes: u64,
    max_entries: u32,
    max_file_bytes: u64,
    index: Vec<u8>,
    entry_count: u32,
    active_regular_size_offset: Option<usize>,
    active_run_count_offset: Option<usize>,
    active_compress: bool,
    active_written: u64,
    active_phys_blocks: usize,
    file_buf: Vec<u8>,
    lz4_out: Vec<u8>,
    active_runs: Vec<u8>,
}

impl<O: PartOutput> LayerDataExtractor<O> {
    pub fn new(
        out: O,
        part_size: usize,
        max_unpacked_bytes: u64,
        max_entries: u32,
        max_file_bytes: u64,
    ) -> Result<Self, ErofsError<O::Error>> {
        if part_size < BLOCK_SIZE || part_size % BLOCK_SIZE != 0 {
            return Err(ErofsError::LimitExceeded("invalid_part_size"));
        }
        let mut index = Vec::with_capacity(4096);
        index.extend_from_slice(&[0u8; 16]); // UOLX v3 header placeholder
        Ok(Self {
            stream: LinearPartStream::new(out, part_size),
            max_unpacked_bytes,
            unpacked_bytes: 0,
            max_entries,
            max_file_bytes,
            index,
            entry_count: 0,
            active_regular_size_offset: None,
            active_run_count_offset: None,
            active_compress: false,
            active_written: 0,
            active_phys_blocks: 0,
            file_buf: Vec::with_capacity(MAX_CLUSTER_BLOCKS * BLOCK_SIZE),
            lz4_out: vec![0u8; MAX_CLUSTER_BLOCKS * BLOCK_SIZE],
            active_runs: Vec::new(),
        })
    }

    fn check_limits(&self, extra_bytes: u64) -> Result<(), ErofsError<O::Error>> {
        if self.max_entries > 0 && self.entry_count >= self.max_entries {
            return Err(ErofsError::LimitExceeded("max_entries"));
        }
        if self.max_unpacked_bytes > 0
            && self.unpacked_bytes.saturating_add(extra_bytes) > self.max_unpacked_bytes
        {
            return Err(ErofsError::LimitExceeded("max_unpacked_bytes"));
        }
        Ok(())
    }

    fn drain_compress_buffer(&mut self, is_eof: bool) -> Result<(), ErofsError<O::Error>> {
        let window_bytes = MAX_CLUSTER_BLOCKS * BLOCK_SIZE;
        let zeros = [0u8; BLOCK_SIZE];
        loop {
            if !is_eof && self.file_buf.len() < window_bytes {
                break;
            }
            if self.file_buf.is_empty() {
                break;
            }
            let take = self.file_buf.len().min(window_bytes);
            let l_blks = (take + BLOCK_SIZE - 1) / BLOCK_SIZE;
            if l_blks >= 2 {
                if let Some((p_blks, _lz4_len)) =
                    compress_erofs_big_pcluster(&self.file_buf[..take], &mut self.lz4_out)
                {
                    self.stream
                        .write_bytes(&self.lz4_out[..p_blks * BLOCK_SIZE])
                        .map_err(ErofsError::Output)?;
                    let packed = (((l_blks - 1) as u8) << 4) | ((p_blks - 1) as u8);
                    self.active_runs.push(packed);
                    self.active_phys_blocks += p_blks;
                    self.file_buf.drain(..take);
                    continue;
                }
            }
            // Incompressible or final <= 4 KiB chunk: write raw + zero-pad tail to 4 KiB boundary
            self.stream
                .write_bytes(&self.file_buf[..take])
                .map_err(ErofsError::Output)?;
            let rem = take % BLOCK_SIZE;
            if rem != 0 {
                self.stream
                    .write_bytes(&zeros[..BLOCK_SIZE - rem])
                    .map_err(ErofsError::Output)?;
            }
            let packed = (((l_blks - 1) as u8) << 4) | ((l_blks - 1) as u8);
            self.active_runs.push(packed);
            self.active_phys_blocks += l_blks;
            self.file_buf.drain(..take);
        }
        Ok(())
    }

    pub fn finish(mut self) -> Result<(O, LayerExtractStats), ErofsError<O::Error>> {
        if self.active_regular_size_offset.is_some() {
            return Err(ErofsError::LimitExceeded("truncated_tar_entry"));
        }
        let (out, data_blocks, data_bytes) = self.stream.finish().map_err(ErofsError::Output)?;
        self.index[0..4].copy_from_slice(b"UOLX");
        self.index[4..8].copy_from_slice(&3u32.to_le_bytes());
        self.index[8..12].copy_from_slice(&data_blocks.to_le_bytes());
        self.index[12..16].copy_from_slice(&self.entry_count.to_le_bytes());
        Ok((
            out,
            LayerExtractStats {
                data_blocks,
                data_bytes,
                entry_count: self.entry_count,
                unpacked_bytes: self.unpacked_bytes,
                index: self.index,
            },
        ))
    }
}

impl<O: PartOutput> TarSink for LayerDataExtractor<O> {
    type Error = ErofsError<O::Error>;

    fn on_entry_start(&mut self, header: TarHeader) -> Result<(), Self::Error> {
        self.active_regular_size_offset = None;
        self.active_run_count_offset = None;
        self.active_compress = false;
        self.active_written = 0;
        self.active_phys_blocks = 0;
        self.file_buf.clear();
        self.active_runs.clear();

        if header.path.as_bytes().contains(&0) || header.linkname.as_bytes().contains(&0) {
            return Err(ErofsError::LimitExceeded("nul_in_path"));
        }
        if header.kind == TarEntryKind::Other {
            return Ok(());
        }
        self.check_limits(0)?;
        if header.kind == TarEntryKind::Regular
            && self.max_file_bytes > 0
            && header.size > self.max_file_bytes
        {
            return Err(ErofsError::LimitExceeded("max_file_bytes"));
        }

        let norm = normalize_path(&header.path);
        if norm.len() > MAX_PATH_LEN {
            return Err(ErofsError::LimitExceeded("path_too_long"));
        }
        for seg in norm.split('/') {
            if seg.len() > MAX_NAME_LEN {
                return Err(ErofsError::LimitExceeded("name_too_long"));
            }
        }
        if header.kind == TarEntryKind::Symlink && header.linkname.len() > MAX_SYMLINK_LEN {
            return Err(ErofsError::LimitExceeded("symlink_too_long"));
        }

        let kind_code: u8 = match header.kind {
            TarEntryKind::Regular => 0,
            TarEntryKind::Directory => 1,
            TarEntryKind::Symlink => 2,
            TarEntryKind::Hardlink => 3,
            TarEntryKind::CharDev => 4,
            TarEntryKind::BlockDev => 5,
            TarEntryKind::Fifo => 6,
            TarEntryKind::Other => return Ok(()),
        };

        let rel_blk = if header.kind == TarEntryKind::Regular && header.size > 0 {
            self.stream.pad_to_block().map_err(ErofsError::Output)?;
            self.stream.current_block()
        } else {
            0
        };

        let rdev = match header.kind {
            TarEntryKind::CharDev | TarEntryKind::BlockDev => {
                encode_linux_dev(header.dev_major, header.dev_minor)
            }
            _ => 0,
        };

        let path_bytes = norm.as_bytes();
        let link_bytes = header.linkname.as_bytes();
        if path_bytes.len() > u16::MAX as usize || link_bytes.len() > u16::MAX as usize {
            return Err(ErofsError::LimitExceeded("path_too_long"));
        }
        let rec_bytes = 44usize.saturating_add(path_bytes.len()).saturating_add(link_bytes.len());
        if self.index.len().saturating_add(rec_bytes) > MAX_LAYER_INDEX_BYTES {
            return Err(ErofsError::LimitExceeded("layer_index_too_large"));
        }
        self.check_limits(rec_bytes as u64)?;
        self.unpacked_bytes = self.unpacked_bytes.saturating_add(rec_bytes as u64);

        self.index.push(kind_code);
        self.index.push(0);
        self.index.extend_from_slice(&((header.mode as u16) & 0o7777).to_le_bytes());
        self.index.extend_from_slice(&header.uid.to_le_bytes());
        self.index.extend_from_slice(&header.gid.to_le_bytes());
        self.index.extend_from_slice(&header.mtime.to_le_bytes());
        let size_off = self.index.len();
        self.index.extend_from_slice(&header.size.to_le_bytes());
        self.index.extend_from_slice(&rel_blk.to_le_bytes());
        self.index.extend_from_slice(&rdev.to_le_bytes());
        self.index.extend_from_slice(&(path_bytes.len() as u16).to_le_bytes());
        self.index.extend_from_slice(&(link_bytes.len() as u16).to_le_bytes());
        let run_count_off = self.index.len();
        self.index.extend_from_slice(&0u32.to_le_bytes());
        self.index.extend_from_slice(path_bytes);
        self.index.extend_from_slice(link_bytes);

        self.entry_count += 1;
        if header.kind == TarEntryKind::Regular && header.size > 0 {
            self.active_regular_size_offset = Some(size_off);
            self.active_run_count_offset = Some(run_count_off);
            // Files < 8 KiB (1..2 logical blocks, or <= 4096 bytes) can't save a 4 KiB block unless > 4096 bytes!
            self.active_compress = header.size > BLOCK_SIZE as u64;
        }
        Ok(())
    }

    fn on_entry_data(&mut self, data: &[u8]) -> Result<(), Self::Error> {
        self.check_limits(data.len() as u64)?;
        self.unpacked_bytes = self.unpacked_bytes.saturating_add(data.len() as u64);
        if self.active_regular_size_offset.is_some() {
            self.active_written += data.len() as u64;
            if self.active_compress {
                self.file_buf.extend_from_slice(data);
                if self.file_buf.len() >= MAX_CLUSTER_BLOCKS * BLOCK_SIZE {
                    self.drain_compress_buffer(false)?;
                }
            } else {
                self.stream.write_bytes(data).map_err(ErofsError::Output)?;
            }
        }
        Ok(())
    }

    fn on_entry_end(&mut self) -> Result<(), Self::Error> {
        if let Some(off) = self.active_regular_size_offset.take() {
            self.index[off..off + 8].copy_from_slice(&self.active_written.to_le_bytes());
            if self.active_compress {
                self.drain_compress_buffer(true)?;
                let logical_blocks =
                    ((self.active_written + (BLOCK_SIZE as u64) - 1) / (BLOCK_SIZE as u64)) as usize;
                // Only emit compressed lcluster run map if compression actually saved >= 1 block!
                if self.active_phys_blocks < logical_blocks {
                    if let Some(rc_off) = self.active_run_count_offset.take() {
                        if self.index.len().saturating_add(self.active_runs.len()) > MAX_LAYER_INDEX_BYTES {
                            return Err(ErofsError::LimitExceeded("layer_index_too_large"));
                        }
                        let rc = self.active_runs.len() as u32;
                        self.index[rc_off..rc_off + 4].copy_from_slice(&rc.to_le_bytes());
                        self.index.extend_from_slice(&self.active_runs);
                    }
                }
            } else {
                self.stream.pad_to_block().map_err(ErofsError::Output)?;
            }
            self.active_run_count_offset = None;
            self.active_compress = false;
            self.active_phys_blocks = 0;
            self.file_buf.clear();
            self.active_runs.clear();
        }
        Ok(())
    }

    fn on_parse_error(&mut self, reason: &'static str) -> Self::Error {
        ErofsError::LimitExceeded(reason)
    }
}
