//! Zero-dependency pure-Rust raw LZ4 block compressor for EROFS BIG_PCLUSTER (up to 64 KiB).
//!
//! Compresses a 64 KiB logical window (up to 16 × 4 KiB blocks) in a single O(N) pass using a
//! compact 2-slot hash table (16 KiB, fits in L1 cache) that picks the longer of the two most
//! recent candidates per hash bucket.
//!
//! If the compressed output fits strictly inside fewer 4 KiB physical blocks than the input
//! (`p_blks < l_blks`), the tail of the final physical block is zero-padded (classic EROFS
//! trailing-zero LZ4 layout, `EROFS_FEATURE_INCOMPAT_COMPR_CFGS | BIG_PCLUSTER`). Otherwise it
//! bails out early and returns `None` so the caller stores the chunk uncompressed.

pub const EROFS_BLOCK_SIZE: usize = 4096;
pub const MAX_CLUSTER_BLOCKS: usize = 16; // 64 KiB max window -> fits in u16 offsets & EROFS max_pclusterblks

const HASH_LOG: usize = 12;
const HASH_SIZE: usize = 1 << HASH_LOG;
const MIN_MATCH: usize = 4;
const LAST_LITERALS: usize = 5;
const MF_LIMIT: usize = 12;

#[inline]
fn read_u32_le(buf: &[u8], off: usize) -> u32 {
    u32::from_le_bytes([buf[off], buf[off + 1], buf[off + 2], buf[off + 3]])
}

#[inline]
fn hash4(v: u32) -> usize {
    ((v.wrapping_mul(2654435761u32)) >> (32 - HASH_LOG)) as usize
}

#[inline]
fn extra_len_bytes(len: usize) -> usize {
    if len < 15 {
        0
    } else {
        1 + (len - 15) / 255
    }
}

#[inline]
fn terminal_literals_size(lit_len: usize) -> usize {
    1 + extra_len_bytes(lit_len) + lit_len
}

fn write_terminal_literals(out: &mut [u8], mut out_pos: usize, lits: &[u8]) -> usize {
    let lit_len = lits.len();
    if lit_len >= 15 {
        out[out_pos] = 0xF0;
        out_pos += 1;
        let mut rem = lit_len - 15;
        while rem >= 255 {
            out[out_pos] = 255;
            out_pos += 1;
            rem -= 255;
        }
        out[out_pos] = rem as u8;
        out_pos += 1;
    } else {
        out[out_pos] = (lit_len as u8) << 4;
        out_pos += 1;
    }
    out[out_pos..out_pos + lit_len].copy_from_slice(lits);
    out_pos + lit_len
}

fn write_sequence(
    out: &mut [u8],
    mut out_pos: usize,
    max_out: usize,
    lits: &[u8],
    offset: u16,
    match_len: usize,
) -> Option<usize> {
    let lit_len = lits.len();
    let ml_code = match_len - MIN_MATCH;
    let needed = 1 + extra_len_bytes(lit_len) + lit_len + 2 + extra_len_bytes(ml_code);
    if out_pos + needed > max_out {
        return None;
    }

    let token_pos = out_pos;
    out_pos += 1;
    let lit_nib = if lit_len >= 15 { 15u8 } else { lit_len as u8 };
    let ml_nib = if ml_code >= 15 { 15u8 } else { ml_code as u8 };
    out[token_pos] = (lit_nib << 4) | ml_nib;

    if lit_len >= 15 {
        let mut rem = lit_len - 15;
        while rem >= 255 {
            out[out_pos] = 255;
            out_pos += 1;
            rem -= 255;
        }
        out[out_pos] = rem as u8;
        out_pos += 1;
    }
    out[out_pos..out_pos + lit_len].copy_from_slice(lits);
    out_pos += lit_len;

    out[out_pos..out_pos + 2].copy_from_slice(&offset.to_le_bytes());
    out_pos += 2;

    if ml_code >= 15 {
        let mut rem = ml_code - 15;
        while rem >= 255 {
            out[out_pos] = 255;
            out_pos += 1;
            rem -= 255;
        }
        out[out_pos] = rem as u8;
        out_pos += 1;
    }

    Some(out_pos)
}

#[inline]
fn extend_match(src: &[u8], mut a: usize, mut b: usize, match_limit: usize) -> usize {
    let start = b;
    while b + 8 <= match_limit {
        let va = u64::from_le_bytes([
            src[a], src[a + 1], src[a + 2], src[a + 3], src[a + 4], src[a + 5], src[a + 6], src[a + 7],
        ]);
        let vb = u64::from_le_bytes([
            src[b], src[b + 1], src[b + 2], src[b + 3], src[b + 4], src[b + 5], src[b + 6], src[b + 7],
        ]);
        let diff = va ^ vb;
        if diff != 0 {
            b += (diff.trailing_zeros() >> 3) as usize;
            return b - start;
        }
        a += 8;
        b += 8;
    }
    while b < match_limit && src[a] == src[b] {
        a += 1;
        b += 1;
    }
    b - start
}

/// Compress `src` (up to `MAX_CLUSTER_BLOCKS * 4096` = 64 KiB) into an EROFS BIG_PCLUSTER in `out`.
///
/// Returns `Some((p_blks, lz4_len))` if compression saves at least one full 4 KiB block
/// (`1 <= p_blks < l_blks`). `out[lz4_len .. p_blks * 4096]` is zero-padded.
/// Returns `None` if `src` is <= 4 KiB or does not save at least one 4 KiB block.
pub fn compress_erofs_big_pcluster(src: &[u8], out: &mut [u8]) -> Option<(usize, usize)> {
    let n = src.len();
    let l_blks = (n + EROFS_BLOCK_SIZE - 1) / EROFS_BLOCK_SIZE;
    if l_blks < 2 || l_blks > MAX_CLUSTER_BLOCKS {
        return None;
    }
    let max_out = (l_blks - 1) * EROFS_BLOCK_SIZE;
    debug_assert!(out.len() >= max_out);

    let mflimit = n.saturating_sub(MF_LIMIT);
    let match_limit = n.saturating_sub(LAST_LITERALS);

    // 2-slot hash table: 16 KiB total, keeps two most recent positions per bucket.
    let mut table = [[u16::MAX; 2]; HASH_SIZE];
    let mut anchor: usize = 0;
    let mut ip: usize = 0;
    let mut out_pos: usize = 0;

    while ip <= mflimit && ip + 4 <= n {
        let v = read_u32_le(src, ip);
        let h = hash4(v);
        let slots = table[h];
        // Update bucket (newest in slot 0, previous in slot 1)
        if ip < u16::MAX as usize {
            table[h] = [ip as u16, slots[0]];
        }

        let mut best_len: usize = 0;
        let mut best_cand: usize = 0;

        for &s in &slots {
            if s == u16::MAX {
                continue;
            }
            let cand = s as usize;
            if cand >= ip || ip - cand > 65535 {
                continue;
            }
            if read_u32_le(src, cand) != v {
                continue;
            }
            let mlen = MIN_MATCH + extend_match(src, cand + MIN_MATCH, ip + MIN_MATCH, match_limit);
            if mlen > best_len {
                best_len = mlen;
                best_cand = cand;
            }
        }

        if best_len >= MIN_MATCH {
            let mut m_ip = ip;
            let mut m_cand = best_cand;
            let mut m_len = best_len;

            // Back-extend match into pending literals (free extra compression!).
            while m_ip > anchor && m_cand > 0 && src[m_ip - 1] == src[m_cand - 1] {
                m_ip -= 1;
                m_cand -= 1;
                m_len += 1;
            }

            let offset = (m_ip - m_cand) as u16;
            out_pos = write_sequence(out, out_pos, max_out, &src[anchor..m_ip], offset, m_len)?;

            // Index one interior position near end of match for chaining without slowing down.
            let next_ip = m_ip + m_len;
            if next_ip >= 2 && next_ip <= mflimit && next_ip + 2 <= n {
                let p = next_ip - 2;
                let hv = hash4(read_u32_le(src, p));
                if p < u16::MAX as usize {
                    table[hv] = [p as u16, table[hv][0]];
                }
            }

            ip = next_ip;
            anchor = next_ip;
        } else {
            // Adaptive step: skip faster across incompressible runs (e.g. random/media data).
            let step = 1 + ((ip - anchor) >> 6);
            ip += step;
        }
    }

    let rem_lits = &src[anchor..];
    if out_pos + terminal_literals_size(rem_lits.len()) > max_out {
        return None;
    }
    let lz4_len = write_terminal_literals(out, out_pos, rem_lits);
    let p_blks = ((lz4_len + EROFS_BLOCK_SIZE - 1) / EROFS_BLOCK_SIZE).max(1);
    if p_blks >= l_blks {
        return None;
    }
    let padded_end = p_blks * EROFS_BLOCK_SIZE;
    out[lz4_len..padded_end].fill(0);
    Some((p_blks, lz4_len))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lz4_decompress(src: &[u8], expected_len: usize) -> Vec<u8> {
        let mut out = Vec::with_capacity(expected_len);
        let mut i = 0;
        while i < src.len() {
            let token = src[i];
            i += 1;
            let mut lit_len = (token >> 4) as usize;
            if lit_len == 15 {
                loop {
                    let b = src[i] as usize;
                    i += 1;
                    lit_len += b;
                    if b != 255 {
                        break;
                    }
                }
            }
            out.extend_from_slice(&src[i..i + lit_len]);
            i += lit_len;
            if i >= src.len() {
                break;
            }
            let offset = u16::from_le_bytes([src[i], src[i + 1]]) as usize;
            i += 2;
            let mut match_len = (token & 0x0f) as usize + MIN_MATCH;
            if (token & 0x0f) == 15 {
                loop {
                    let b = src[i] as usize;
                    i += 1;
                    match_len += b;
                    if b != 255 {
                        break;
                    }
                }
            }
            let start = out.len() - offset;
            for k in 0..match_len {
                let b = out[start + k];
                out.push(b);
            }
        }
        assert_eq!(out.len(), expected_len);
        out
    }

    #[test]
    fn roundtrip_big_pcluster_mid_ratio() {
        // 36 KiB pseudo-random + 28 KiB repeated -> ~1.6x ratio (would fail 4K cofs=0, succeeds in BIG_PCLUSTER!)
        let mut input = Vec::with_capacity(65536);
        let mut s: u32 = 0x12345678;
        for _ in 0..(36 * 1024) {
            s = s.wrapping_mul(1664525).wrapping_add(1013904223);
            input.push((s >> 24) as u8);
        }
        input.extend(core::iter::repeat(0x41u8).take(28 * 1024));
        let mut out = vec![0u8; 65536];
        let (p_blks, lz4_len) = compress_erofs_big_pcluster(&input, &mut out).expect("should compress");
        assert!(p_blks >= 8 && p_blks <= 12, "unexpected p_blks={}", p_blks);
        let dec = lz4_decompress(&out[..lz4_len], input.len());
        assert_eq!(dec, input);
    }

    #[test]
    fn roundtrip_unaligned_eof() {
        let mut input = Vec::new();
        for i in 0u32..400 {
            input.extend_from_slice(format!("line {:04} hello erofs big_pcluster!\n", i).as_bytes());
        }
        input.truncate(9216); // 2 * 4096 + 1024
        let mut out = vec![0u8; 65536];
        let (p_blks, lz4_len) = compress_erofs_big_pcluster(&input, &mut out).expect("should compress");
        assert_eq!(p_blks, 1);
        let dec = lz4_decompress(&out[..lz4_len], input.len());
        assert_eq!(dec, input);
    }

    #[test]
    fn incompressible_returns_none() {
        let mut input = Vec::with_capacity(65536);
        let mut s: u32 = 0xdeadbeef;
        for _ in 0..65536 {
            s = s.wrapping_mul(1664525).wrapping_add(1013904223);
            input.push((s >> 24) as u8);
        }
        let mut out = vec![0u8; 65536];
        assert!(compress_erofs_big_pcluster(&input, &mut out).is_none());
    }
}
