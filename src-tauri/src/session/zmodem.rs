use crate::models::SessionEvent;
use anyhow::{anyhow, bail, Context, Result};
use russh::client;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, UNIX_EPOCH};
use tauri::ipc::Channel;
use tokio::fs::{self, File};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt, SeekFrom};
use tokio::sync::mpsc;

const ZPAD: u8 = b'*'; // 0x2a
const ZDLE: u8 = 0x18; // CAN
const ZBIN: u8 = b'A'; // 0x41 (16-bit CRC binary header)
const ZHEX: u8 = b'B'; // 0x42 (16-bit CRC hex header)
const ZBIN32: u8 = b'C'; // 0x43 (32-bit CRC binary header)

const ZRQINIT: u8 = 0;
const ZRINIT: u8 = 1;
const ZSINIT: u8 = 2;
const ZACK: u8 = 3;
const ZFILE: u8 = 4;
const ZSKIP: u8 = 5;
const ZNAK: u8 = 6;
const ZABORT: u8 = 7;
const ZFIN: u8 = 8;
const ZRPOS: u8 = 9;
const ZDATA: u8 = 10;
const ZEOF: u8 = 11;
const ZFERR: u8 = 12;
const ZCAN: u8 = 16;

const ZCRCE: u8 = b'h'; // CRC next, frame ends, header follows
const ZCRCG: u8 = b'i'; // CRC next, frame continues nonstop
const ZCRCQ: u8 = b'j'; // CRC next, frame continues, ZACK expected
const ZCRCW: u8 = b'k'; // CRC next, ZACK expected, end of frame
const ZRUB0: u8 = b'l'; // Translated to 0x7f
const ZRUB1: u8 = b'm'; // Translated to 0xff

const CANFDX: u8 = 0x01;
const CANOVIO: u8 = 0x02;
const CANFC32: u8 = 0x20;

const XON: u8 = 0x11;
const SUBPACKET_CHUNK_SIZE: usize = 4096;
const FRAME_READ_TIMEOUT: Duration = Duration::from_secs(30);

/// Standard ZMODEM abort sequence (5x CAN + 5x BS + CR) that exits `rz`/`sz` back to shell prompt.
pub const ZMODEM_ABORT_SEQ: &[u8] = &[
    0x18, 0x18, 0x18, 0x18, 0x18, 0x08, 0x08, 0x08, 0x08, 0x08, b'\r',
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ZmodemKind {
    /// Remote ran `rz` (sent ZRINIT) -> local uploads files to remote.
    Rz,
    /// Remote ran `sz` (sent ZRQINIT) -> local downloads files from remote.
    Sz,
}

impl ZmodemKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Rz => "rz",
            Self::Sz => "sz",
        }
    }
}

/// Scans an incoming SSH byte stream for ZMODEM initiation headers (`**\x18B00` or `**\x18B01`),
/// handling headers split across chunk boundaries.
#[derive(Default)]
pub struct ZmodemDetector {
    tail: Vec<u8>,
}

impl ZmodemDetector {
    pub fn reset(&mut self) {
        self.tail.clear();
    }

    /// Inspects `chunk`. Returns `(prefix_for_terminal, Some((kind, trigger_bytes)))` if a
    /// ZMODEM trigger is found, or `(chunk_to_emit, None)` for normal terminal output.
    pub fn scan<'a>(&mut self, chunk: &'a [u8]) -> (Vec<u8>, Option<(ZmodemKind, Vec<u8>)>) {
        if chunk.is_empty() {
            return (Vec::new(), None);
        }

        let mut combined = Vec::with_capacity(self.tail.len() + chunk.len());
        combined.extend_from_slice(&self.tail);
        combined.extend_from_slice(chunk);

        if let Some((pos, kind)) = find_zmodem_trigger(&combined) {
            let prefix_end = if pos > self.tail.len() {
                pos - self.tail.len()
            } else {
                0
            };
            let prefix = chunk[..prefix_end].to_vec();
            let trigger_bytes = combined[pos..].to_vec();
            self.tail.clear();
            return (prefix, Some((kind, trigger_bytes)));
        }

        // Keep last 16 bytes for split-header detection across consecutive SSH packets.
        const MAX_TAIL: usize = 16;
        if combined.len() > MAX_TAIL {
            self.tail = combined[combined.len() - MAX_TAIL..].to_vec();
        } else {
            self.tail = combined;
        }
        (chunk.to_vec(), None)
    }
}

/// Finds `**\x18B01` (rz / ZRINIT) or `**\x18B00` (sz / ZRQINIT) in `buf`.
pub fn find_zmodem_trigger(buf: &[u8]) -> Option<(usize, ZmodemKind)> {
    const RZ_MAGIC: &[u8] = b"**\x18B01";
    const SZ_MAGIC: &[u8] = b"**\x18B00";
    if buf.len() < 6 {
        return None;
    }
    for i in 0..=buf.len() - 6 {
        if &buf[i..i + 6] == RZ_MAGIC {
            return Some((i, ZmodemKind::Rz));
        }
        if &buf[i..i + 6] == SZ_MAGIC {
            return Some((i, ZmodemKind::Sz));
        }
    }
    None
}

/// XMODEM / CCITT CRC-16 (poly 0x1021, init 0x0000).
pub fn crc16(data: &[u8]) -> u16 {
    let mut crc: u16 = 0;
    for &byte in data {
        crc ^= (byte as u16) << 8;
        for _ in 0..8 {
            if (crc & 0x8000) != 0 {
                crc = (crc << 1) ^ 0x1021;
            } else {
                crc <<= 1;
            }
        }
    }
    crc
}

/// IEEE 802.3 CRC-32 (reflected poly 0xEDB88320, init 0xFFFFFFFF, xorout 0xFFFFFFFF).
pub fn crc32(data: &[u8]) -> u32 {
    let mut crc: u32 = 0xFFFF_FFFF;
    for &byte in data {
        crc ^= byte as u32;
        for _ in 0..8 {
            if (crc & 1) != 0 {
                crc = (crc >> 1) ^ 0xEDB8_8320;
            } else {
                crc >>= 1;
            }
        }
    }
    !crc
}

fn should_escape(b: u8, prev: u8) -> bool {
    match b {
        ZDLE | 0x10 | 0x11 | 0x13 | 0x90 | 0x91 | 0x93 => true,
        0x0d | 0x8d => prev == b'@' || prev == (b'@' | 0x80),
        _ => false,
    }
}

pub fn zdle_escape(input: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(input.len() + input.len() / 8 + 8);
    let mut prev = 0u8;
    for &b in input {
        if should_escape(b, prev) {
            out.push(ZDLE);
            let esc = b ^ 0x40;
            out.push(esc);
            prev = esc;
        } else {
            out.push(b);
            prev = b;
        }
    }
    out
}

fn push_zdle_byte(out: &mut Vec<u8>, b: u8, prev: &mut u8) {
    if should_escape(b, *prev) {
        out.push(ZDLE);
        let esc = b ^ 0x40;
        out.push(esc);
        *prev = esc;
    } else {
        out.push(b);
        *prev = b;
    }
}

pub fn encode_hex_header(frame_type: u8, params: [u8; 4]) -> Vec<u8> {
    let raw = [frame_type, params[0], params[1], params[2], params[3]];
    let crc = crc16(&raw);
    let mut out = Vec::with_capacity(24);
    out.push(ZPAD);
    out.push(ZPAD);
    out.push(ZDLE);
    out.push(ZHEX);
    for b in raw {
        out.extend_from_slice(format!("{b:02x}").as_bytes());
    }
    out.extend_from_slice(format!("{:02x}{:02x}", (crc >> 8) as u8, (crc & 0xff) as u8).as_bytes());
    out.push(b'\r');
    out.push(b'\n');
    if frame_type != ZFIN && frame_type != ZACK {
        out.push(XON);
    }
    out
}

pub fn encode_bin16_header(frame_type: u8, params: [u8; 4]) -> Vec<u8> {
    let raw = [frame_type, params[0], params[1], params[2], params[3]];
    let crc = crc16(&raw);
    let mut out = Vec::with_capacity(18);
    out.push(ZPAD);
    out.push(ZDLE);
    out.push(ZBIN);
    let mut prev = ZBIN;
    for b in raw {
        push_zdle_byte(&mut out, b, &mut prev);
    }
    push_zdle_byte(&mut out, (crc >> 8) as u8, &mut prev);
    push_zdle_byte(&mut out, (crc & 0xff) as u8, &mut prev);
    out
}

pub fn encode_bin32_header(frame_type: u8, params: [u8; 4]) -> Vec<u8> {
    let raw = [frame_type, params[0], params[1], params[2], params[3]];
    let crc = crc32(&raw);
    let mut out = Vec::with_capacity(22);
    out.push(ZPAD);
    out.push(ZDLE);
    out.push(ZBIN32);
    let mut prev = ZBIN32;
    for b in raw {
        push_zdle_byte(&mut out, b, &mut prev);
    }
    for b in crc.to_le_bytes() {
        push_zdle_byte(&mut out, b, &mut prev);
    }
    out
}

pub fn encode_subpacket(data: &[u8], frame_end: u8, use_crc32: bool) -> Vec<u8> {
    let mut out = zdle_escape(data);
    out.push(ZDLE);
    out.push(frame_end);
    let mut prev = frame_end;
    if use_crc32 {
        let mut crc_input = Vec::with_capacity(data.len() + 1);
        crc_input.extend_from_slice(data);
        crc_input.push(frame_end);
        let crc = crc32(&crc_input);
        for b in crc.to_le_bytes() {
            push_zdle_byte(&mut out, b, &mut prev);
        }
    } else {
        let mut crc_input = Vec::with_capacity(data.len() + 1);
        crc_input.extend_from_slice(data);
        crc_input.push(frame_end);
        let crc = crc16(&crc_input);
        push_zdle_byte(&mut out, (crc >> 8) as u8, &mut prev);
        push_zdle_byte(&mut out, (crc & 0xff) as u8, &mut prev);
    }
    out
}

/// Sanitizes a remote filename offered by `sz` to prevent path traversal or invalid OS filenames.
pub fn sanitize_zmodem_filename(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        bail!("Remote ZMODEM filename is empty");
    }
    // Take only the final path segment across both POSIX and Windows separators.
    let segment = trimmed
        .rsplit(|c| c == '/' || c == '\\')
        .next()
        .unwrap_or("")
        .trim();
    if segment.is_empty() || segment == "." || segment == ".." {
        bail!("Rejected unsafe remote filename: {raw}");
    }
    let cleaned: String = segment
        .chars()
        .filter(|&c| !c.is_control() && c != '\0' && !matches!(c, '<' | '>' | ':' | '"' | '|' | '?' | '*'))
        .collect();
    let cleaned = cleaned.trim().trim_end_matches('.');
    if cleaned.is_empty() || cleaned == "." || cleaned == ".." {
        bail!("Rejected invalid remote filename: {raw}");
    }
    // Guard against Windows reserved device names.
    let upper = cleaned.to_ascii_uppercase();
    let stem = upper.split('.').next().unwrap_or("");
    if matches!(
        stem,
        "CON" | "PRN" | "AUX" | "NUL"
            | "COM1" | "COM2" | "COM3" | "COM4" | "COM5" | "COM6" | "COM7" | "COM8" | "COM9"
            | "LPT1" | "LPT2" | "LPT3" | "LPT4" | "LPT5" | "LPT6" | "LPT7" | "LPT8" | "LPT9"
    ) {
        return Ok(format!("_{cleaned}"));
    }
    Ok(cleaned.to_string())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ZHeader {
    frame_type: u8,
    params: [u8; 4],
    is_crc32: bool,
}

impl ZHeader {
    fn pos(&self) -> u64 {
        u32::from_le_bytes(self.params) as u64
    }
}

struct ByteStream {
    rx: mpsc::Receiver<Vec<u8>>,
    buf: Vec<u8>,
    pos: usize,
    cancel: Arc<AtomicBool>,
}

impl ByteStream {
    fn new(rx: mpsc::Receiver<Vec<u8>>, cancel: Arc<AtomicBool>) -> Self {
        Self {
            rx,
            buf: Vec::new(),
            pos: 0,
            cancel,
        }
    }

    async fn read_byte(&mut self, timeout: Duration) -> Result<u8> {
        if self.cancel.load(Ordering::Relaxed) {
            bail!("CANCELLED");
        }
        while self.pos >= self.buf.len() {
            let chunk = tokio::time::timeout(timeout, self.rx.recv())
                .await
                .map_err(|_| anyhow!("Timed out waiting for ZMODEM data"))?;
            if self.cancel.load(Ordering::Relaxed) {
                bail!("CANCELLED");
            }
            match chunk {
                Some(data) if !data.is_empty() => {
                    self.buf = data;
                    self.pos = 0;
                }
                Some(_) => continue,
                None => bail!("SSH stream closed during ZMODEM transfer"),
            }
        }
        let b = self.buf[self.pos];
        self.pos += 1;
        Ok(b)
    }

    async fn read_hex_byte(&mut self, timeout: Duration) -> Result<u8> {
        let hi = self.read_byte(timeout).await?;
        let lo = self.read_byte(timeout).await?;
        let decode = |c: u8| -> Result<u8> {
            match c {
                b'0'..=b'9' => Ok(c - b'0'),
                b'a'..=b'f' => Ok(c - b'a' + 10),
                b'A'..=b'F' => Ok(c - b'A' + 10),
                _ => bail!("Invalid hex digit in ZMODEM header: 0x{c:02x}"),
            }
        };
        Ok((decode(hi)? << 4) | decode(lo)?)
    }

    async fn read_zdle_byte(&mut self, timeout: Duration) -> Result<ZdleByte> {
        let b = self.read_byte(timeout).await?;
        if b != ZDLE {
            return Ok(ZdleByte::Data(b));
        }
        let next = self.read_byte(timeout).await?;
        match next {
            ZCRCE | ZCRCG | ZCRCQ | ZCRCW => Ok(ZdleByte::FrameEnd(next)),
            ZDLE => {
                // Consecutive CANs indicate abort
                Ok(ZdleByte::Can)
            }
            ZRUB0 => Ok(ZdleByte::Data(0x7f)),
            ZRUB1 => Ok(ZdleByte::Data(0xff)),
            other => Ok(ZdleByte::Data(other ^ 0x40)),
        }
    }

    async fn read_header(&mut self, timeout: Duration) -> Result<ZHeader> {
        let mut can_count = 0usize;
        loop {
            let b = self.read_byte(timeout).await?;
            if b == ZDLE {
                can_count += 1;
                if can_count >= 5 {
                    return Ok(ZHeader {
                        frame_type: ZCAN,
                        params: [0; 4],
                        is_crc32: false,
                    });
                }
                continue;
            }
            if b == ZPAD {
                can_count = 0;
                // Consume additional ZPADs
                let mut next = self.read_byte(timeout).await?;
                while next == ZPAD {
                    next = self.read_byte(timeout).await?;
                }
                if next != ZDLE {
                    continue;
                }
                let encoding = self.read_byte(timeout).await?;
                match encoding {
                    ZHEX => {
                        let mut raw = [0u8; 5];
                        for slot in &mut raw {
                            *slot = self.read_hex_byte(timeout).await?;
                        }
                        let crc_hi = self.read_hex_byte(timeout).await?;
                        let crc_lo = self.read_hex_byte(timeout).await?;
                        let expected = ((crc_hi as u16) << 8) | (crc_lo as u16);
                        let actual = crc16(&raw);
                        if actual != expected {
                            bail!("ZMODEM HEX header CRC-16 mismatch");
                        }
                        return Ok(ZHeader {
                            frame_type: raw[0],
                            params: [raw[1], raw[2], raw[3], raw[4]],
                            is_crc32: false,
                        });
                    }
                    ZBIN => {
                        let mut raw = [0u8; 5];
                        for slot in &mut raw {
                            *slot = match self.read_zdle_byte(timeout).await? {
                                ZdleByte::Data(v) => v,
                                ZdleByte::Can => {
                                    return Ok(ZHeader {
                                        frame_type: ZCAN,
                                        params: [0; 4],
                                        is_crc32: false,
                                    });
                                }
                                ZdleByte::FrameEnd(_) => bail!("Unexpected frame end in BIN16 header"),
                            };
                        }
                        let crc_hi = match self.read_zdle_byte(timeout).await? {
                            ZdleByte::Data(v) => v,
                            _ => bail!("Invalid BIN16 CRC byte"),
                        };
                        let crc_lo = match self.read_zdle_byte(timeout).await? {
                            ZdleByte::Data(v) => v,
                            _ => bail!("Invalid BIN16 CRC byte"),
                        };
                        let expected = ((crc_hi as u16) << 8) | (crc_lo as u16);
                        if crc16(&raw) != expected {
                            bail!("ZMODEM BIN16 header CRC-16 mismatch");
                        }
                        return Ok(ZHeader {
                            frame_type: raw[0],
                            params: [raw[1], raw[2], raw[3], raw[4]],
                            is_crc32: false,
                        });
                    }
                    ZBIN32 => {
                        let mut raw = [0u8; 5];
                        for slot in &mut raw {
                            *slot = match self.read_zdle_byte(timeout).await? {
                                ZdleByte::Data(v) => v,
                                ZdleByte::Can => {
                                    return Ok(ZHeader {
                                        frame_type: ZCAN,
                                        params: [0; 4],
                                        is_crc32: true,
                                    });
                                }
                                ZdleByte::FrameEnd(_) => bail!("Unexpected frame end in BIN32 header"),
                            };
                        }
                        let mut crc_bytes = [0u8; 4];
                        for slot in &mut crc_bytes {
                            *slot = match self.read_zdle_byte(timeout).await? {
                                ZdleByte::Data(v) => v,
                                _ => bail!("Invalid BIN32 CRC byte"),
                            };
                        }
                        let expected = u32::from_le_bytes(crc_bytes);
                        if crc32(&raw) != expected {
                            bail!("ZMODEM BIN32 header CRC-32 mismatch");
                        }
                        return Ok(ZHeader {
                            frame_type: raw[0],
                            params: [raw[1], raw[2], raw[3], raw[4]],
                            is_crc32: true,
                        });
                    }
                    _ => continue,
                }
            } else {
                can_count = 0;
            }
        }
    }

    async fn read_subpacket(&mut self, use_crc32: bool, timeout: Duration) -> Result<(Vec<u8>, u8)> {
        let mut data = Vec::with_capacity(SUBPACKET_CHUNK_SIZE);
        let frame_end = loop {
            match self.read_zdle_byte(timeout).await? {
                ZdleByte::Data(b) => {
                    data.push(b);
                    if data.len() > 65536 {
                        bail!("ZMODEM subpacket exceeded 64KB limit");
                    }
                }
                ZdleByte::FrameEnd(end) => break end,
                ZdleByte::Can => bail!("CANCELLED"),
            }
        };

        let mut crc_input = Vec::with_capacity(data.len() + 1);
        crc_input.extend_from_slice(&data);
        crc_input.push(frame_end);

        if use_crc32 {
            let mut crc_bytes = [0u8; 4];
            for slot in &mut crc_bytes {
                *slot = match self.read_zdle_byte(timeout).await? {
                    ZdleByte::Data(v) => v,
                    _ => bail!("Invalid subpacket CRC-32 byte"),
                };
            }
            let expected = u32::from_le_bytes(crc_bytes);
            if crc32(&crc_input) != expected {
                bail!("ZMODEM subpacket CRC-32 mismatch");
            }
        } else {
            let hi = match self.read_zdle_byte(timeout).await? {
                ZdleByte::Data(v) => v,
                _ => bail!("Invalid subpacket CRC-16 byte"),
            };
            let lo = match self.read_zdle_byte(timeout).await? {
                ZdleByte::Data(v) => v,
                _ => bail!("Invalid subpacket CRC-16 byte"),
            };
            let expected = ((hi as u16) << 8) | (lo as u16);
            if crc16(&crc_input) != expected {
                bail!("ZMODEM subpacket CRC-16 mismatch");
            }
        }

        Ok((data, frame_end))
    }
}

enum ZdleByte {
    Data(u8),
    FrameEnd(u8),
    Can,
}

async fn write_all(writer: &russh::ChannelWriteHalf<client::Msg>, data: &[u8]) -> Result<()> {
    writer
        .data_bytes(data.to_vec())
        .await
        .context("Failed to write ZMODEM frame to SSH channel")
}

fn emit_progress(
    channel: &Channel<SessionEvent>,
    kind: ZmodemKind,
    file_name: &str,
    bytes_transferred: u64,
    total_bytes: u64,
    speed_bytes_per_sec: u64,
) {
    let _ = channel.send(SessionEvent::ZmodemProgress {
        kind: kind.as_str().to_string(),
        file_name: file_name.to_string(),
        bytes_transferred,
        total_bytes,
        speed_bytes_per_sec,
    });
}

fn emit_done(
    channel: &Channel<SessionEvent>,
    kind: ZmodemKind,
    status: &str,
    message: String,
    file_count: usize,
) {
    let _ = channel.send(SessionEvent::ZmodemDone {
        kind: kind.as_str().to_string(),
        status: status.to_string(),
        message,
        file_count,
    });
}

/// Runs a ZMODEM upload (`rz` on remote) for one or more local file paths.
pub async fn run_zmodem_send(
    paths: Vec<String>,
    writer: Arc<russh::ChannelWriteHalf<client::Msg>>,
    rx: mpsc::Receiver<Vec<u8>>,
    cancel: Arc<AtomicBool>,
    events: Channel<SessionEvent>,
) {
    let result = run_zmodem_send_inner(&paths, &writer, rx, cancel.clone(), &events).await;
    match result {
        Ok(sent_count) => {
            emit_done(
                &events,
                ZmodemKind::Rz,
                "completed",
                format!("已通过 rz 上传 {sent_count} 个文件"),
                sent_count,
            );
        }
        Err(err) => {
            let _ = write_all(&writer, ZMODEM_ABORT_SEQ).await;
            let cancelled = cancel.load(Ordering::Relaxed) || err.to_string().contains("CANCELLED");
            emit_done(
                &events,
                ZmodemKind::Rz,
                if cancelled { "cancelled" } else { "failed" },
                if cancelled {
                    "已取消 rz 上传".to_string()
                } else {
                    format!("rz 上传失败: {err:#}")
                },
                0,
            );
        }
    }
}

async fn run_zmodem_send_inner(
    paths: &[String],
    writer: &russh::ChannelWriteHalf<client::Msg>,
    rx: mpsc::Receiver<Vec<u8>>,
    cancel: Arc<AtomicBool>,
    events: &Channel<SessionEvent>,
) -> Result<usize> {
    if paths.is_empty() {
        bail!("CANCELLED");
    }

    let mut stream = ByteStream::new(rx, cancel.clone());

    // Wait for remote ZRINIT (usually already queued from trigger detection).
    let zrinit = loop {
        let hdr = stream.read_header(FRAME_READ_TIMEOUT).await?;
        match hdr.frame_type {
            ZRINIT => break hdr,
            ZCAN | ZABORT => bail!("CANCELLED"),
            _ => continue,
        }
    };
    let use_crc32 = (zrinit.params[3] & CANFC32) != 0;

    // Pre-compute total size across selected files for ZFILE metadata.
    let mut file_infos = Vec::with_capacity(paths.len());
    let mut total_remaining_bytes = 0u64;
    for path_str in paths {
        let path = PathBuf::from(path_str);
        let meta = fs::metadata(&path)
            .await
            .with_context(|| format!("Cannot read local file: {path_str}"))?;
        if !meta.is_file() {
            continue;
        }
        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or_else(|| anyhow!("Invalid file name: {path_str}"))?
            .to_string();
        let mtime = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let size = meta.len();
        total_remaining_bytes = total_remaining_bytes.saturating_add(size);
        file_infos.push((path, name, size, mtime));
    }

    if file_infos.is_empty() {
        bail!("No regular files selected for rz upload");
    }

    let mut sent_count = 0usize;
    let total_files = file_infos.len();

    for (idx, (path, name, size, mtime)) in file_infos.into_iter().enumerate() {
        if cancel.load(Ordering::Relaxed) {
            bail!("CANCELLED");
        }
        let files_left = total_files - idx;
        let zfile_hdr = if use_crc32 {
            encode_bin32_header(ZFILE, [0, 0, 0, 0])
        } else {
            encode_bin16_header(ZFILE, [0, 0, 0, 0])
        };
        let meta_payload = format!(
            "{name}\0{size} {mtime:o} 0 0 {files_left} {total_remaining_bytes}\0"
        );
        let mut packet = zfile_hdr;
        packet.extend_from_slice(&encode_subpacket(meta_payload.as_bytes(), ZCRCW, use_crc32));
        write_all(writer, &packet).await?;

        // Wait for ZRPOS or ZSKIP.
        let mut offset = loop {
            let hdr = stream.read_header(FRAME_READ_TIMEOUT).await?;
            match hdr.frame_type {
                ZRPOS => break hdr.pos(),
                ZSKIP => {
                    offset_skip(&mut total_remaining_bytes, size);
                    break u64::MAX;
                }
                ZCAN | ZABORT | ZFERR => bail!("CANCELLED"),
                ZRINIT => continue,
                _ => continue,
            }
        };

        if offset == u64::MAX {
            continue;
        }

        let mut file = File::open(&path)
            .await
            .with_context(|| format!("Failed to open {}", path.display()))?;
        if offset > 0 && offset <= size {
            file.seek(SeekFrom::Start(offset)).await?;
        } else if offset > size {
            offset = 0;
        }

        let started = Instant::now();
        let mut last_emit = Instant::now() - Duration::from_secs(1);
        emit_progress(events, ZmodemKind::Rz, &name, offset, size, 0);

        let zdata_hdr = if use_crc32 {
            encode_bin32_header(ZDATA, (offset as u32).to_le_bytes())
        } else {
            encode_bin16_header(ZDATA, (offset as u32).to_le_bytes())
        };
        write_all(writer, &zdata_hdr).await?;

        let mut buf = vec![0u8; SUBPACKET_CHUNK_SIZE];
        loop {
            if cancel.load(Ordering::Relaxed) {
                bail!("CANCELLED");
            }
            let n = file.read(&mut buf).await?;
            if n == 0 {
                break;
            }
            offset += n as u64;
            let is_eof = offset >= size;
            let frame_end = if is_eof { ZCRCE } else { ZCRCG };
            let sub = encode_subpacket(&buf[..n], frame_end, use_crc32);
            write_all(writer, &sub).await?;

            if is_eof || last_emit.elapsed() >= Duration::from_millis(120) {
                let elapsed = started.elapsed().as_secs_f64().max(0.001);
                let speed = (offset as f64 / elapsed) as u64;
                emit_progress(events, ZmodemKind::Rz, &name, offset, size, speed);
                last_emit = Instant::now();
            }
        }

        // Send ZEOF and wait for remote ZRINIT acknowledgement.
        let zeof_hdr = if use_crc32 {
            encode_bin32_header(ZEOF, (offset as u32).to_le_bytes())
        } else {
            encode_bin16_header(ZEOF, (offset as u32).to_le_bytes())
        };
        write_all(writer, &zeof_hdr).await?;

        loop {
            let hdr = stream.read_header(FRAME_READ_TIMEOUT).await?;
            match hdr.frame_type {
                ZRINIT => break,
                ZCAN | ZABORT | ZFERR => bail!("CANCELLED"),
                _ => continue,
            }
        }

        total_remaining_bytes = total_remaining_bytes.saturating_sub(size);
        sent_count += 1;
    }

    // Finish session with ZFIN -> wait remote ZFIN -> send "OO".
    write_all(writer, &encode_hex_header(ZFIN, [0, 0, 0, 0])).await?;
    let _ = tokio::time::timeout(Duration::from_secs(3), async {
        while let Ok(hdr) = stream.read_header(Duration::from_secs(2)).await {
            if hdr.frame_type == ZFIN {
                break;
            }
        }
    })
    .await;
    let _ = write_all(writer, b"OO").await;

    Ok(sent_count)
}

fn offset_skip(total_remaining_bytes: &mut u64, size: u64) {
    *total_remaining_bytes = total_remaining_bytes.saturating_sub(size);
}

/// Runs a ZMODEM download (`sz` on remote) saving received files into `save_dir`.
pub async fn run_zmodem_receive(
    save_dir: String,
    writer: Arc<russh::ChannelWriteHalf<client::Msg>>,
    rx: mpsc::Receiver<Vec<u8>>,
    cancel: Arc<AtomicBool>,
    events: Channel<SessionEvent>,
) {
    let result = run_zmodem_receive_inner(Path::new(&save_dir), &writer, rx, cancel.clone(), &events).await;
    match result {
        Ok(recv_count) => {
            emit_done(
                &events,
                ZmodemKind::Sz,
                "completed",
                format!("已通过 sz 下载 {recv_count} 个文件"),
                recv_count,
            );
        }
        Err(err) => {
            let _ = write_all(&writer, ZMODEM_ABORT_SEQ).await;
            let cancelled = cancel.load(Ordering::Relaxed) || err.to_string().contains("CANCELLED");
            emit_done(
                &events,
                ZmodemKind::Sz,
                if cancelled { "cancelled" } else { "failed" },
                if cancelled {
                    "已取消 sz 下载".to_string()
                } else {
                    format!("sz 下载失败: {err:#}")
                },
                0,
            );
        }
    }
}

async fn run_zmodem_receive_inner(
    save_dir: &Path,
    writer: &russh::ChannelWriteHalf<client::Msg>,
    rx: mpsc::Receiver<Vec<u8>>,
    cancel: Arc<AtomicBool>,
    events: &Channel<SessionEvent>,
) -> Result<usize> {
    if !save_dir.is_dir() {
        bail!("Download target directory does not exist: {}", save_dir.display());
    }

    let mut stream = ByteStream::new(rx, cancel.clone());
    let zrinit_bytes = encode_hex_header(ZRINIT, [0, 0, 0, CANFDX | CANOVIO | CANFC32]);
    write_all(writer, &zrinit_bytes).await?;

    let mut recv_count = 0usize;
    let mut active_file: Option<(File, PathBuf, PathBuf, String, u64, u64, Instant, Instant)> = None;

    let res: Result<usize> = async {
        loop {
            if cancel.load(Ordering::Relaxed) {
                bail!("CANCELLED");
            }
            let hdr = stream.read_header(FRAME_READ_TIMEOUT).await?;
            match hdr.frame_type {
                ZRQINIT => {
                    write_all(writer, &zrinit_bytes).await?;
                }
                ZSINIT => {
                    let _ = stream.read_subpacket(hdr.is_crc32, FRAME_READ_TIMEOUT).await?;
                    write_all(writer, &encode_hex_header(ZACK, [0, 0, 0, 0])).await?;
                }
                ZFILE => {
                    let (meta_bytes, _) = stream.read_subpacket(hdr.is_crc32, FRAME_READ_TIMEOUT).await?;
                    let (file_name, file_size) = parse_zfile_metadata(&meta_bytes)?;
                    let final_path = save_dir.join(&file_name);
                    let temp_path = save_dir.join(format!(
                        ".{file_name}.qeush-zmodem-{}.part",
                        uuid::Uuid::new_v4().simple()
                    ));
                    let file = File::create(&temp_path)
                        .await
                        .with_context(|| format!("Failed to create {}", temp_path.display()))?;
                    let now = Instant::now();
                    emit_progress(events, ZmodemKind::Sz, &file_name, 0, file_size, 0);
                    active_file = Some((
                        file,
                        temp_path,
                        final_path,
                        file_name,
                        file_size,
                        0,
                        now,
                        now - Duration::from_secs(1),
                    ));
                    write_all(writer, &encode_hex_header(ZRPOS, 0u32.to_le_bytes())).await?;
                }
                ZDATA => {
                    let Some((
                        file,
                        _,
                        _,
                        file_name,
                        total_size,
                        written,
                        started,
                        last_emit,
                    )) = active_file.as_mut()
                    else {
                        write_all(writer, &encode_hex_header(ZNAK, [0, 0, 0, 0])).await?;
                        continue;
                    };
                    let _offset = hdr.pos();
                    loop {
                        if cancel.load(Ordering::Relaxed) {
                            bail!("CANCELLED");
                        }
                        let (chunk, frame_end) =
                            stream.read_subpacket(hdr.is_crc32, FRAME_READ_TIMEOUT).await?;
                        if !chunk.is_empty() {
                            file.write_all(&chunk).await?;
                            *written += chunk.len() as u64;
                        }
                        if frame_end == ZCRCE || last_emit.elapsed() >= Duration::from_millis(120) {
                            let elapsed = started.elapsed().as_secs_f64().max(0.001);
                            let speed = (*written as f64 / elapsed) as u64;
                            emit_progress(
                                events,
                                ZmodemKind::Sz,
                                file_name,
                                *written,
                                (*total_size).max(*written),
                                speed,
                            );
                            *last_emit = Instant::now();
                        }
                        match frame_end {
                            ZCRCG => continue,
                            ZCRCQ => {
                                write_all(
                                    writer,
                                    &encode_hex_header(ZACK, (*written as u32).to_le_bytes()),
                                )
                                .await?;
                                continue;
                            }
                            ZCRCW => {
                                write_all(
                                    writer,
                                    &encode_hex_header(ZACK, (*written as u32).to_le_bytes()),
                                )
                                .await?;
                                break;
                            }
                            ZCRCE => break,
                            _ => break,
                        }
                    }
                }
                ZEOF => {
                    if let Some((mut file, temp_path, final_path, file_name, total_size, written, started, _)) =
                        active_file.take()
                    {
                        file.flush().await?;
                        drop(file);
                        #[cfg(windows)]
                        if fs::metadata(&final_path).await.is_ok() {
                            let _ = fs::remove_file(&final_path).await;
                        }
                        fs::rename(&temp_path, &final_path).await.with_context(|| {
                            format!("Failed to finalize {}", final_path.display())
                        })?;
                        let elapsed = started.elapsed().as_secs_f64().max(0.001);
                        let speed = (written as f64 / elapsed) as u64;
                        emit_progress(
                            events,
                            ZmodemKind::Sz,
                            &file_name,
                            written,
                            total_size.max(written),
                            speed,
                        );
                        recv_count += 1;
                    }
                    write_all(writer, &zrinit_bytes).await?;
                }
                ZFIN => {
                    write_all(writer, &encode_hex_header(ZFIN, [0, 0, 0, 0])).await?;
                    // Consume optional "OO" without hanging if remote exits early.
                    let _ = tokio::time::timeout(Duration::from_millis(300), async {
                        let _ = stream.read_byte(Duration::from_millis(150)).await;
                        let _ = stream.read_byte(Duration::from_millis(150)).await;
                    })
                    .await;
                    break;
                }
                ZCAN | ZABORT | ZFERR => bail!("CANCELLED"),
                _ => continue,
            }
        }
        Ok(recv_count)
    }
    .await;

    if res.is_err() {
        if let Some((file, temp_path, _, _, _, _, _, _)) = active_file.take() {
            drop(file);
            let _ = fs::remove_file(&temp_path).await;
        }
    }
    res
}

fn parse_zfile_metadata(meta_bytes: &[u8]) -> Result<(String, u64)> {
    let nul_pos = meta_bytes
        .iter()
        .position(|&b| b == 0)
        .unwrap_or(meta_bytes.len());
    let raw_name = String::from_utf8_lossy(&meta_bytes[..nul_pos]).to_string();
    let safe_name = sanitize_zmodem_filename(&raw_name)?;
    let size = if nul_pos + 1 < meta_bytes.len() {
        let rest = &meta_bytes[nul_pos + 1..];
        let end = rest.iter().position(|&b| b == 0).unwrap_or(rest.len());
        let info = String::from_utf8_lossy(&rest[..end]);
        info.split_whitespace()
            .next()
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(0)
    } else {
        0
    };
    Ok((safe_name, size))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn crc16_matches_standard_zrinit_vector() {
        // Standard lrzsz ZRINIT header: **\x18B0100000023be50
        let raw = [ZRINIT, 0x00, 0x00, 0x00, 0x23];
        assert_eq!(crc16(&raw), 0xbe50);
        let hex = encode_hex_header(ZRINIT, [0, 0, 0, 0x23]);
        assert!(hex.starts_with(b"**\x18B0100000023be50\r\n"));
    }

    #[test]
    fn crc32_matches_ieee_check_vector() {
        assert_eq!(crc32(b"123456789"), 0xCBF4_3926);
    }

    #[test]
    fn zdle_escapes_control_bytes_and_at_cr() {
        let input = [ZDLE, 0x11, 0x13, b'@', 0x0d, b'A'];
        let escaped = zdle_escape(&input);
        assert_eq!(
            escaped,
            vec![
                ZDLE,
                ZDLE ^ 0x40,
                ZDLE,
                0x11 ^ 0x40,
                ZDLE,
                0x13 ^ 0x40,
                b'@',
                ZDLE,
                0x0d ^ 0x40,
                b'A'
            ]
        );
    }

    #[test]
    fn detects_rz_and_sz_headers_including_split_chunks() {
        let mut detector = ZmodemDetector::default();
        let (p1, t1) = detector.scan(b"rz waiting to receive.**\x18");
        assert_eq!(p1, b"rz waiting to receive.**\x18");
        assert!(t1.is_none());

        let (p2, t2) = detector.scan(b"B0100000023be50\r\n");
        assert!(p2.is_empty());
        let (kind, bytes) = t2.expect("should detect split ZRINIT");
        assert_eq!(kind, ZmodemKind::Rz);
        assert!(bytes.starts_with(b"**\x18B0100000023be50"));

        let (p3, t3) = detector.scan(b"prefix**\x18B00000000000000\r\n");
        assert_eq!(p3, b"prefix");
        let (kind, _) = t3.expect("should detect ZRQINIT");
        assert_eq!(kind, ZmodemKind::Sz);
    }

    #[test]
    fn sanitizes_remote_sz_filenames_against_traversal() {
        assert_eq!(sanitize_zmodem_filename("../../etc/passwd").unwrap(), "passwd");
        assert_eq!(sanitize_zmodem_filename(r"C:\Windows\test.log").unwrap(), "test.log");
        assert_eq!(sanitize_zmodem_filename("CON.txt").unwrap(), "_CON.txt");
        assert!(sanitize_zmodem_filename("..").is_err());
        assert!(sanitize_zmodem_filename("").is_err());
    }
}
