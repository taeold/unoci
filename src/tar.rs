//! Streaming zero-dependency POSIX ustar / GNU / PAX tar parser.
//! Processes arbitrary chunk boundaries with O(1) memory for file payloads.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TarEntryKind {
    Regular,
    Directory,
    Symlink,
    Hardlink,
    CharDev,
    BlockDev,
    Fifo,
    Other,
}

#[derive(Debug, Clone)]
pub struct TarHeader {
    pub path: String,
    pub linkname: String,
    pub kind: TarEntryKind,
    pub mode: u32,
    pub uid: u32,
    pub gid: u32,
    pub size: u64,
    pub mtime: u64,
    pub dev_major: u32,
    pub dev_minor: u32,
}

pub trait TarSink {
    type Error;
    fn on_entry_start(&mut self, header: TarHeader) -> Result<(), Self::Error>;
    fn on_entry_data(&mut self, data: &[u8]) -> Result<(), Self::Error>;
    fn on_entry_end(&mut self) -> Result<(), Self::Error>;
    fn on_parse_error(&mut self, reason: &'static str) -> Self::Error;
}

const MAX_META_PAYLOAD: u64 = 64 * 1024;

enum State {
    ReadingHeader,
    ReadingPayload { remaining: u64, pad: u64 },
    ReadingMetaPayload { kind: u8, remaining: u64, pad: u64, buf: Vec<u8> },
    SkippingPad { remaining: u64 },
    Done,
}

pub struct StreamingTarParser {
    state: State,
    hdr_buf: [u8; 512],
    hdr_pos: usize,
    zero_blocks: u8,
    gnu_long_name: Option<String>,
    gnu_long_link: Option<String>,
    pax_path: Option<String>,
    pax_linkpath: Option<String>,
    pax_size: Option<u64>,
    pax_uid: Option<u32>,
    pax_gid: Option<u32>,
    pax_mtime: Option<u64>,
}

impl StreamingTarParser {
    pub fn new() -> Self {
        Self {
            state: State::ReadingHeader,
            hdr_buf: [0u8; 512],
            hdr_pos: 0,
            zero_blocks: 0,
            gnu_long_name: None,
            gnu_long_link: None,
            pax_path: None,
            pax_linkpath: None,
            pax_size: None,
            pax_uid: None,
            pax_gid: None,
            pax_mtime: None,
        }
    }

    /// Ensure the tar stream ended cleanly at an entry boundary (not mid-header, mid-payload,
    /// or with unconsumed metadata headers).
    pub fn finish<S: TarSink>(&self, sink: &mut S) -> Result<(), S::Error> {
        if self.hdr_pos != 0 {
            return Err(sink.on_parse_error("truncated_tar_header"));
        }
        match self.state {
            State::ReadingHeader | State::Done => {}
            State::ReadingPayload { .. } | State::ReadingMetaPayload { .. } | State::SkippingPad { .. } => {
                return Err(sink.on_parse_error("truncated_tar_entry"));
            }
        }
        if self.gnu_long_name.is_some()
            || self.gnu_long_link.is_some()
            || self.pax_path.is_some()
            || self.pax_linkpath.is_some()
            || self.pax_size.is_some()
        {
            return Err(sink.on_parse_error("dangling_tar_meta"));
        }
        Ok(())
    }

    pub fn push<S: TarSink>(&mut self, mut input: &[u8], sink: &mut S) -> Result<(), S::Error> {
        while !input.is_empty() {
            match self.state {
                State::Done => break,
                State::ReadingHeader => {
                    let take = (512 - self.hdr_pos).min(input.len());
                    self.hdr_buf[self.hdr_pos..self.hdr_pos + take].copy_from_slice(&input[..take]);
                    self.hdr_pos += take;
                    input = &input[take..];

                    if self.hdr_pos == 512 {
                        self.hdr_pos = 0;
                        if self.hdr_buf.iter().all(|&b| b == 0) {
                            self.zero_blocks += 1;
                            if self.zero_blocks >= 2 {
                                self.state = State::Done;
                            }
                            continue;
                        }
                        self.zero_blocks = 0;
                        self.process_header(sink)?;
                    }
                }
                State::ReadingPayload { mut remaining, pad } => {
                    let take = remaining.min(input.len() as u64) as usize;
                    if take > 0 {
                        sink.on_entry_data(&input[..take])?;
                        input = &input[take..];
                        remaining -= take as u64;
                    }
                    if remaining == 0 {
                        sink.on_entry_end()?;
                        if pad > 0 {
                            self.state = State::SkippingPad { remaining: pad };
                        } else {
                            self.state = State::ReadingHeader;
                        }
                    } else {
                        self.state = State::ReadingPayload { remaining, pad };
                    }
                }
                State::ReadingMetaPayload {
                    kind,
                    ref mut remaining,
                    pad,
                    ref mut buf,
                } => {
                    let take = (*remaining).min(input.len() as u64) as usize;
                    buf.extend_from_slice(&input[..take]);
                    input = &input[take..];
                    *remaining -= take as u64;
                    if *remaining == 0 {
                        let owned = core::mem::take(buf);
                        if let Err(reason) = self.apply_meta_payload(kind, &owned) {
                            return Err(sink.on_parse_error(reason));
                        }
                        if pad > 0 {
                            self.state = State::SkippingPad { remaining: pad };
                        } else {
                            self.state = State::ReadingHeader;
                        }
                    }
                }
                State::SkippingPad { mut remaining } => {
                    let take = remaining.min(input.len() as u64) as usize;
                    input = &input[take..];
                    remaining -= take as u64;
                    if remaining == 0 {
                        self.state = State::ReadingHeader;
                    } else {
                        self.state = State::SkippingPad { remaining };
                    }
                }
            }
        }
        Ok(())
    }

    fn process_header<S: TarSink>(&mut self, sink: &mut S) -> Result<(), S::Error> {
        let h = &self.hdr_buf;
        if !verify_tar_checksum(h) {
            return Err(sink.on_parse_error("invalid_tar_checksum"));
        }

        let typeflag = h[156];
        let raw_size = parse_tar_num(&h[124..136]).map_err(|r| sink.on_parse_error(r))?;

        // GNU long name ('L'), GNU long link ('K'), PAX extended ('x'), PAX global ('g')
        if matches!(typeflag, b'L' | b'K' | b'x' | b'g') {
            if self.pax_size.is_some() {
                return Err(sink.on_parse_error("unexpected_pax_size_before_meta"));
            }
            if raw_size > MAX_META_PAYLOAD {
                return Err(sink.on_parse_error("meta_header_too_large"));
            }
            let pad = (512 - (raw_size % 512)) % 512;
            if raw_size == 0 {
                self.state = State::ReadingHeader;
            } else {
                let sz = raw_size as usize;
                self.state = State::ReadingMetaPayload {
                    kind: typeflag,
                    remaining: raw_size,
                    pad,
                    buf: Vec::with_capacity(sz.min(8192)),
                };
            }
            return Ok(());
        }

        let name_field = read_cstr(&h[0..100]).map_err(|r| sink.on_parse_error(r))?;
        // POSIX ustar uses exact 6-byte magic "ustar\0"; GNU oldgnu uses "ustar  \0"
        // and stores atime/ctime at bytes 345..369 instead of a path prefix.
        let prefix_field = if &h[257..263] == b"ustar\0" {
            read_cstr(&h[345..500]).map_err(|r| sink.on_parse_error(r))?
        } else {
            ""
        };
        let default_path = if prefix_field.is_empty() {
            name_field.to_string()
        } else {
            format!("{}/{}", prefix_field, name_field)
        };

        let path = self
            .pax_path
            .take()
            .or_else(|| self.gnu_long_name.take())
            .unwrap_or(default_path);
        let linkname = match self.pax_linkpath.take().or_else(|| self.gnu_long_link.take()) {
            Some(s) => s,
            None => read_cstr(&h[157..257])
                .map_err(|r| sink.on_parse_error(r))?
                .to_string(),
        };

        if path.as_bytes().contains(&0) || linkname.as_bytes().contains(&0) {
            return Err(sink.on_parse_error("nul_in_path"));
        }

        let size = self.pax_size.take().unwrap_or(raw_size);
        let mode = parse_tar_num(&h[100..108]).map_err(|r| sink.on_parse_error(r))? as u32;
        let uid = match self.pax_uid.take() {
            Some(v) => v,
            None => parse_tar_num(&h[108..116]).map_err(|r| sink.on_parse_error(r))? as u32,
        };
        let gid = match self.pax_gid.take() {
            Some(v) => v,
            None => parse_tar_num(&h[116..124]).map_err(|r| sink.on_parse_error(r))? as u32,
        };
        let mtime = match self.pax_mtime.take() {
            Some(v) => v,
            None => parse_tar_num(&h[136..148]).map_err(|r| sink.on_parse_error(r))?,
        };
        let dev_major = parse_tar_num(&h[329..337]).map_err(|r| sink.on_parse_error(r))? as u32;
        let dev_minor = parse_tar_num(&h[337..345]).map_err(|r| sink.on_parse_error(r))? as u32;

        // Prevent tar stream framing desync:
        // - GNU sparse ('S') is unsupported
        // - Non-payload types ('1'..'6') and trailing-'/' '0' entries must not carry payload bytes
        if typeflag == b'S' {
            return Err(sink.on_parse_error("unsupported_gnu_sparse"));
        }
        if matches!(typeflag, b'1'..=b'6') && size > 0 {
            return Err(sink.on_parse_error("non_regular_with_payload"));
        }
        if matches!(typeflag, b'0' | 0) && path.ends_with('/') && size > 0 {
            return Err(sink.on_parse_error("dir_with_payload"));
        }

        let kind = match typeflag {
            b'0' | 0 => {
                if path.ends_with('/') {
                    TarEntryKind::Directory
                } else {
                    TarEntryKind::Regular
                }
            }
            b'1' => TarEntryKind::Hardlink,
            b'2' => TarEntryKind::Symlink,
            b'3' => TarEntryKind::CharDev,
            b'4' => TarEntryKind::BlockDev,
            b'5' => TarEntryKind::Directory,
            b'6' => TarEntryKind::Fifo,
            _ => TarEntryKind::Other,
        };

        let header = TarHeader {
            path,
            linkname,
            kind,
            mode,
            uid,
            gid,
            size,
            mtime,
            dev_major,
            dev_minor,
        };

        sink.on_entry_start(header)?;

        let payload_len = match kind {
            TarEntryKind::Regular | TarEntryKind::Other => size,
            _ => 0,
        };

        if payload_len == 0 {
            sink.on_entry_end()?;
            self.state = State::ReadingHeader;
        } else {
            let pad = (512 - (payload_len % 512)) % 512;
            self.state = State::ReadingPayload {
                remaining: payload_len,
                pad,
            };
        }

        Ok(())
    }

    fn apply_meta_payload(&mut self, kind: u8, buf: &[u8]) -> Result<(), &'static str> {
        match kind {
            b'L' => {
                let s = trim_nul_str(buf)?;
                self.gnu_long_name = Some(s.to_string());
            }
            b'K' => {
                let s = trim_nul_str(buf)?;
                self.gnu_long_link = Some(s.to_string());
            }
            b'x' => {
                let mut pos = 0;
                while pos < buf.len() {
                    let Some(sp) = buf[pos..].iter().position(|&b| b == b' ') else {
                        break;
                    };
                    let len_str = core::str::from_utf8(&buf[pos..pos + sp]).unwrap_or("");
                    let Ok(rec_len) = len_str.parse::<usize>() else {
                        break;
                    };
                    if rec_len <= sp + 1 || rec_len > buf.len() - pos {
                        break;
                    }
                    let rec = &buf[pos + sp + 1..pos + rec_len];
                    let rec = rec.strip_suffix(b"\n").unwrap_or(rec);
                    if let Some(eq) = rec.iter().position(|&b| b == b'=') {
                        let k = core::str::from_utf8(&rec[..eq]).unwrap_or("");
                        let val_bytes = &rec[eq + 1..];
                        match k {
                            "path" => {
                                if val_bytes.contains(&0) {
                                    return Err("nul_in_path");
                                }
                                let v = core::str::from_utf8(val_bytes).map_err(|_| "invalid_utf8_path")?;
                                self.pax_path = Some(v.to_string());
                            }
                            "linkpath" => {
                                if val_bytes.contains(&0) {
                                    return Err("nul_in_path");
                                }
                                let v = core::str::from_utf8(val_bytes).map_err(|_| "invalid_utf8_path")?;
                                self.pax_linkpath = Some(v.to_string());
                            }
                            "size" => {
                                let v = core::str::from_utf8(val_bytes).map_err(|_| "invalid_pax_size")?;
                                let n = v.parse::<u64>().map_err(|_| "invalid_pax_size")?;
                                self.pax_size = Some(n);
                            }
                            "uid" => {
                                if let Ok(v) = core::str::from_utf8(val_bytes) {
                                    if let Ok(n) = v.parse::<u32>() {
                                        self.pax_uid = Some(n);
                                    }
                                }
                            }
                            "gid" => {
                                if let Ok(v) = core::str::from_utf8(val_bytes) {
                                    if let Ok(n) = v.parse::<u32>() {
                                        self.pax_gid = Some(n);
                                    }
                                }
                            }
                            "mtime" => {
                                if let Ok(v) = core::str::from_utf8(val_bytes) {
                                    if let Some(sec) = v.split('.').next().and_then(|s| s.parse::<u64>().ok()) {
                                        self.pax_mtime = Some(sec);
                                    }
                                }
                            }
                            _ => {}
                        }
                    }
                    pos += rec_len;
                }
            }
            _ => {}
        }
        Ok(())
    }
}

fn verify_tar_checksum(h: &[u8; 512]) -> bool {
    let Ok(expected) = parse_tar_num(&h[148..156]) else {
        return false;
    };
    let mut unsigned_sum: u64 = 0;
    let mut signed_sum: i64 = 0;
    for (i, &b) in h.iter().enumerate() {
        let byte = if (148..156).contains(&i) { b' ' } else { b };
        unsigned_sum += byte as u64;
        signed_sum += (byte as i8) as i64;
    }
    expected == unsigned_sum || (signed_sum >= 0 && expected == signed_sum as u64)
}

fn read_cstr(bytes: &[u8]) -> Result<&str, &'static str> {
    let end = bytes.iter().position(|&b| b == 0).unwrap_or(bytes.len());
    core::str::from_utf8(&bytes[..end]).map_err(|_| "invalid_utf8_path")
}

fn trim_nul_str(bytes: &[u8]) -> Result<&str, &'static str> {
    let mut end = bytes.len();
    while end > 0 && bytes[end - 1] == 0 {
        end -= 1;
    }
    let trimmed = &bytes[..end];
    if trimmed.contains(&0) {
        return Err("nul_in_path");
    }
    core::str::from_utf8(trimmed).map_err(|_| "invalid_utf8_path")
}

fn parse_tar_num(field: &[u8]) -> Result<u64, &'static str> {
    if field.is_empty() {
        return Ok(0);
    }
    // GNU base-256 extension (positive only, no silent 64-bit truncation)
    if field[0] & 0x80 != 0 {
        if field[0] & 0x40 != 0 {
            return Err("negative_tar_num");
        }
        let first = (field[0] & 0x7f) as u64;
        if first != 0 && field.len() > 8 {
            return Err("tar_num_overflow");
        }
        let mut v: u64 = first;
        for (idx, &b) in field[1..].iter().enumerate() {
            if v > (u64::MAX >> 8) {
                return Err("tar_num_overflow");
            }
            if idx + 1 + 8 < field.len() && b != 0 {
                return Err("tar_num_overflow");
            }
            v = (v << 8) | (b as u64);
        }
        return Ok(v);
    }
    // POSIX octal: stop at first NUL byte so embedded NUL cannot desync from GNU tar / Python tarfile
    let nul_end = field.iter().position(|&b| b == 0).unwrap_or(field.len());
    let slice = &field[..nul_end];
    let mut start = 0;
    while start < slice.len() && slice[start] == b' ' {
        start += 1;
    }
    let mut end = slice.len();
    while end > start && slice[end - 1] == b' ' {
        end -= 1;
    }
    let digits = &slice[start..end];
    if digits.is_empty() {
        return Ok(0);
    }
    let mut v: u64 = 0;
    for &b in digits {
        if !(b'0'..=b'7').contains(&b) {
            return Err("invalid_tar_octal");
        }
        v = v
            .checked_mul(8)
            .and_then(|n| n.checked_add((b - b'0') as u64))
            .ok_or("tar_num_overflow")?;
    }
    Ok(v)
}
