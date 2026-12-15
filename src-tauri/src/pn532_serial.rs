//! Auto-Detecting USB-Serial PN532 RFID Reader/Writer Driver (Desktop Only).
//!
//! Verified hardware target:
//! - PN532 (IC 0x32, FW 1.6) over CH340 USB-to-Serial bridge (`VID: 0x1A86`, `PID: 0x7523`) at `115200` baud (HSU mode).
//! - Primary cards: **MIFARE Classic 1K (M1)** — 4-byte UID (`SAK 0x08` / `0x18`), storing a
//!   server-generated 16-byte cryptographic member token in **Sector 1, Block 4**.
//! - Secondary compatibility: **NTAG 213 / 215 / 216** — 7-byte UID (`SAK 0x00`), NDEF URI mirror + 24-bit counter.
//!
//! Safety Guardrail:
//! - NEVER writes to Block 0 (manufacturer UID) or any Sector Trailer block (`3, 7, 11, ...`),
//!   preventing accidental card bricking.

#![cfg(desktop)]

use serde::{Deserialize, Serialize};
use serialport::{SerialPort, SerialPortType};
use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

pub const CH340_VID: u16 = 0x1A86;
pub const CH340_PID: u16 = 0x7523;
pub const PN532_BAUD_RATE: u32 = 115_200;

/// Sector 1, Block 0 (absolute Block 4) — dedicated 16-byte loyalty member token slot.
pub const MIFARE_MEMBER_BLOCK: u8 = 4;

const PN532_ACK: [u8; 6] = [0x00, 0x00, 0xFF, 0x00, 0xFF, 0x00];
const PN532_NACK: [u8; 6] = [0x00, 0x00, 0xFF, 0xFF, 0x00, 0x00];

/// PN532 HSU wakeup preamble: `55 55` followed by 12 zero bytes.
const PN532_WAKEUP: [u8; 14] = [
    0x55, 0x55, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
];

const CMD_GET_FIRMWARE_VERSION: u8 = 0x02;
const CMD_SAM_CONFIGURATION: u8 = 0x14;
const CMD_RF_CONFIGURATION: u8 = 0x32;
const CMD_IN_DATA_EXCHANGE: u8 = 0x40;
const CMD_IN_LIST_PASSIVE_TARGET: u8 = 0x4A;

const MIFARE_AUTH_KEY_A: u8 = 0x60;
const MIFARE_AUTH_KEY_B: u8 = 0x61;
const MIFARE_CMD_READ: u8 = 0x30;
const MIFARE_CMD_WRITE: u8 = 0xA0;

const KEY_FACTORY_DEFAULT: [u8; 6] = [0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF];
const KEY_NDEF_DEFAULT: [u8; 6] = [0xD3, 0xF7, 0xD3, 0xF7, 0xD3, 0xF7];

static SERIAL_LOCK: Mutex<()> = Mutex::new(());
static CANCEL_FLAG: AtomicBool = AtomicBool::new(false);

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SerialPortSummary {
    pub port_name: String,
    pub vid: Option<u16>,
    pub pid: Option<u16>,
    pub product: Option<String>,
    pub manufacturer: Option<String>,
    pub is_ch340: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Pn532ReaderStatus {
    pub connected: bool,
    pub port: Option<String>,
    pub manual_override: Option<String>,
    pub firmware: Option<String>,
    pub vid: Option<u16>,
    pub pid: Option<u16>,
    pub available_ports: Vec<SerialPortSummary>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Pn532CardReadResult {
    pub ok: bool,
    pub port: String,
    pub uid: String,
    pub sak: u8,
    /// `"MIFARE_CLASSIC_1K"` | `"NTAG213"` | `"NTAG215"` | `"NTAG216"` | `"NTAG21X"`
    pub chip_type: String,
    /// 32-char uppercase hex (16 bytes) read from MIFARE Classic 1K Sector 1, Block 4.
    pub block4_token_hex: Option<String>,
    /// True if Block 4 contains all 0x00 or all 0xFF bytes (blank/unprovisioned M1 card).
    pub is_blank: bool,
    /// Which key authenticated Block 4 (diagnostic info, never exposes secrets).
    pub auth_key_used: Option<String>,
    /// Optional NTAG 21x fields when an NTAG 21x card is tapped on the same PN532 reader.
    pub ndef_uri: Option<String>,
    pub hardware_counter: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Pn532CardWriteResult {
    pub ok: bool,
    pub port: String,
    pub uid: String,
    pub sak: u8,
    pub chip_type: String,
    pub block_written: u8,
    pub block4_token_hex: String,
    pub auth_key_used: String,
    pub verified: bool,
    pub message: String,
}

#[derive(Debug, Clone)]
struct PassiveTarget {
    tg: u8,
    sak: u8,
    uid: Vec<u8>,
}

/// Signal any active blocking PN532 card poll to stop immediately.
pub fn cancel_active_operation() {
    CANCEL_FLAG.store(true, Ordering::SeqCst);
}

fn reset_cancel_flag() {
    CANCEL_FLAG.store(false, Ordering::SeqCst);
}

fn is_cancelled() -> bool {
    CANCEL_FLAG.load(Ordering::SeqCst)
}

/// Strict MIFARE Classic 1K write safety guardrail.
/// Never allows writing Block 0 (manufacturer UID) or any Sector Trailer block (`3, 7, 11, ...`).
pub fn assert_safe_mifare_write_block(block: u8) -> Result<(), String> {
    if block == 0 {
        return Err("Safety guardrail: refusing to write Block 0 (manufacturer UID block)".into());
    }
    if (block + 1) % 4 == 0 {
        return Err(format!(
            "Safety guardrail: refusing to write Sector Trailer block {} (prevents bricking card)",
            block
        ));
    }
    if block != MIFARE_MEMBER_BLOCK {
        return Err(format!(
            "Safety guardrail: loyalty member token writes are restricted to Sector 1, Block {} (requested block {})",
            MIFARE_MEMBER_BLOCK, block
        ));
    }
    Ok(())
}

/// Classify ISO 14443-A card family from SAK + UID length.
pub fn classify_card_type(sak: u8, uid_len: usize) -> &'static str {
    if sak == 0x08 || sak == 0x18 || (uid_len == 4 && (sak & 0x08) != 0) {
        "MIFARE_CLASSIC_1K"
    } else if sak == 0x00 && uid_len == 7 {
        "NTAG21X"
    } else if uid_len == 4 {
        "MIFARE_CLASSIC_1K"
    } else {
        "NTAG21X"
    }
}

/// Encode uppercase hex string from byte slice.
pub fn bytes_to_hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        out.push_str(&format!("{:02X}", b));
    }
    out
}

/// Decode hex string (tolerates spaces/colons/hyphens) into bytes.
pub fn hex_to_bytes(raw: &str) -> Result<Vec<u8>, String> {
    let clean: String = raw
        .chars()
        .filter(|c| !matches!(c, ':' | '-' | ' ' | '\t' | '\r' | '\n'))
        .collect();
    if clean.is_empty() || clean.len() % 2 != 0 {
        return Err(format!("Invalid hex string length: '{}'", raw));
    }
    let mut out = Vec::with_capacity(clean.len() / 2);
    for i in (0..clean.len()).step_by(2) {
        let byte = u8::from_str_radix(&clean[i..i + 2], 16)
            .map_err(|_| format!("Invalid hex byte '{}' in '{}'", &clean[i..i + 2], raw))?;
        out.push(byte);
    }
    Ok(out)
}

/// Build a PN532 Normal Information Frame:
/// `00 00 FF <LEN> <LCS> D4 <CMD> [ARGS...] <DCS> 00`
pub fn build_hsu_frame(cmd: u8, args: &[u8]) -> Result<Vec<u8>, String> {
    let payload_len = 2 + args.len(); // 0xD4 + cmd + args
    if payload_len > 255 {
        return Err(format!("PN532 command payload too long ({} bytes)", payload_len));
    }
    let len = payload_len as u8;
    let lcs = 0u8.wrapping_sub(len);

    let mut sum: u8 = 0xD4u8.wrapping_add(cmd);
    for &b in args {
        sum = sum.wrapping_add(b);
    }
    let dcs = 0u8.wrapping_sub(sum);

    let mut frame = Vec::with_capacity(7 + payload_len);
    frame.extend_from_slice(&[0x00, 0x00, 0xFF, len, lcs, 0xD4, cmd]);
    frame.extend_from_slice(args);
    frame.push(dcs);
    frame.push(0x00);
    Ok(frame)
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    haystack.windows(needle.len()).position(|w| w == needle)
}

/// Parse a raw PN532 HSU byte stream for a complete response frame after stripping the ACK frame.
/// Returns:
/// - `Ok(Some(data))`: complete verified response payload after `D5 <cmd+1>`
/// - `Ok(None)`: incomplete buffer — keep reading more bytes
/// - `Err(msg)`: protocol error (NACK, checksum mismatch, unexpected response code, error frame)
pub fn try_parse_hsu_response(buf: &[u8], expected_cmd: u8) -> Result<Option<Vec<u8>>, String> {
    if find_subslice(buf, &PN532_NACK).is_some() {
        return Err("PN532 returned NACK frame".into());
    }

    // Strip standard ACK frame `00 00 FF 00 FF 00` if present; otherwise search from start.
    let search_start = match find_subslice(buf, &PN532_ACK) {
        Some(ack_pos) => ack_pos + PN532_ACK.len(),
        None => 0,
    };

    let tail = &buf[search_start..];
    // Locate response frame start code `00 00 FF` (skipping any extra ACK frames)
    let mut offset = 0usize;
    while offset + 6 <= tail.len() {
        let Some(rel) = find_subslice(&tail[offset..], &[0x00, 0x00, 0xFF]) else {
            return Ok(None);
        };
        let pos = offset + rel;
        let rem = &tail[pos..];
        if rem.len() < 6 {
            return Ok(None);
        }

        let b3 = rem[3];
        let b4 = rem[4];

        // Skip duplicate ACK frame `00 00 FF 00 FF 00`
        if b3 == 0x00 && b4 == 0xFF {
            offset = pos + 6;
            continue;
        }
        // Reject NACK frame `00 00 FF FF 00 00`
        if b3 == 0xFF && b4 == 0x00 {
            return Err("PN532 returned NACK frame".into());
        }

        // Extended information frame: `00 00 FF FF FF <LENm> <LENl> <LCS> <TFI> ... <DCS> 00`
        if b3 == 0xFF && b4 == 0xFF {
            if rem.len() < 8 {
                return Ok(None);
            }
            let len_m = rem[5];
            let len_l = rem[6];
            let lcs = rem[7];
            if len_m.wrapping_add(len_l).wrapping_add(lcs) != 0 {
                return Err("PN532 extended frame length checksum (LCS) mismatch".into());
            }
            let payload_len = ((len_m as usize) << 8) | (len_l as usize);
            let total_len = 8 + payload_len + 2; // header(8) + payload + DCS + postamble(00)
            if rem.len() < total_len {
                return Ok(None);
            }
            let payload = &rem[8..8 + payload_len];
            let dcs = rem[8 + payload_len];
            let sum = payload.iter().fold(0u8, |acc, &b| acc.wrapping_add(b));
            if sum.wrapping_add(dcs) != 0 {
                return Err("PN532 extended frame data checksum (DCS) mismatch".into());
            }
            return validate_response_payload(payload, expected_cmd).map(Some);
        }

        // Normal information frame: `00 00 FF <LEN> <LCS> <payload[LEN]> <DCS> 00`
        let len = b3 as usize;
        let lcs = b4;
        if b3.wrapping_add(lcs) != 0 {
            // Could be stray noise before a real preamble — advance by 1 byte
            offset = pos + 1;
            continue;
        }

        // PN532 application-level error frame (`LEN = 1`)
        if len == 1 {
            if rem.len() < 8 {
                return Ok(None);
            }
            let err_code = rem[5];
            return Err(format!("PN532 syntax/application error frame (0x{:02X})", err_code));
        }

        let total_len = 5 + len + 2; // 00 00 FF LEN LCS + payload(len) + DCS + 00
        if rem.len() < total_len {
            return Ok(None);
        }

        let payload = &rem[5..5 + len];
        let dcs = rem[5 + len];
        let sum = payload.iter().fold(0u8, |acc, &b| acc.wrapping_add(b));
        if sum.wrapping_add(dcs) != 0 {
            return Err("PN532 response data checksum (DCS) mismatch".into());
        }

        return validate_response_payload(payload, expected_cmd).map(Some);
    }

    Ok(None)
}

fn validate_response_payload(payload: &[u8], expected_cmd: u8) -> Result<Vec<u8>, String> {
    if payload.len() < 2 {
        return Err("PN532 response payload too short".into());
    }
    if payload[0] != 0xD5 {
        return Err(format!(
            "Unexpected PN532 frame identifier 0x{:02X} (expected 0xD5)",
            payload[0]
        ));
    }
    let expected_resp_cmd = expected_cmd.wrapping_add(1);
    if payload[1] != expected_resp_cmd {
        return Err(format!(
            "Unexpected PN532 response command 0x{:02X} (expected 0x{:02X})",
            payload[1], expected_resp_cmd
        ));
    }
    Ok(payload[2..].to_vec())
}

/// Abstract byte stream so the full PN532 HSU & MIFARE Classic auth/read/write logic
/// can be unit-tested deterministically without a physical COM port.
trait Pn532Stream {
    fn write_bytes(&mut self, data: &[u8]) -> Result<(), String>;
    fn read_available(&mut self, buf: &mut [u8]) -> Result<usize, String>;
    fn drain_input(&mut self);
}

struct SerialPortTransport {
    port: Box<dyn SerialPort>,
}

impl SerialPortTransport {
    fn open(port_name: &str) -> Result<Self, String> {
        let port = serialport::new(port_name, PN532_BAUD_RATE)
            .timeout(Duration::from_millis(60))
            .open()
            .map_err(|e| format!("Could not open serial port '{}': {}", port_name, e))?;
        Ok(Self { port })
    }
}

impl Pn532Stream for SerialPortTransport {
    fn write_bytes(&mut self, data: &[u8]) -> Result<(), String> {
        self.port
            .write_all(data)
            .map_err(|e| format!("Serial write failed: {}", e))?;
        self.port
            .flush()
            .map_err(|e| format!("Serial flush failed: {}", e))
    }

    fn read_available(&mut self, buf: &mut [u8]) -> Result<usize, String> {
        match self.port.read(buf) {
            Ok(n) => Ok(n),
            Err(e) if e.kind() == std::io::ErrorKind::TimedOut => Ok(0),
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => Ok(0),
            Err(e) => Err(format!("Serial read failed: {}", e)),
        }
    }

    fn drain_input(&mut self) {
        let mut trash = [0u8; 256];
        for _ in 0..8 {
            match self.port.read(&mut trash) {
                Ok(0) | Err(_) => break,
                Ok(_) => {}
            }
        }
    }
}

struct Pn532Session<T: Pn532Stream> {
    io: T,
}

impl<T: Pn532Stream> Pn532Session<T> {
    fn new(io: T) -> Self {
        Self { io }
    }

    /// Wake up PN532 from HSU low-power sleep (`55 55` + 12 zero bytes).
    fn wakeup(&mut self) -> Result<(), String> {
        self.io.drain_input();
        self.io.write_bytes(&PN532_WAKEUP)?;
        std::thread::sleep(Duration::from_millis(25));
        self.io.drain_input();
        Ok(())
    }

    /// Send an HSU command and await ACK + response payload within `timeout`.
    fn send_command(
        &mut self,
        cmd: u8,
        args: &[u8],
        timeout: Duration,
    ) -> Result<Vec<u8>, String> {
        let frame = build_hsu_frame(cmd, args)?;
        self.io.write_bytes(&frame)?;

        let deadline = Instant::now() + timeout;
        let mut acc: Vec<u8> = Vec::with_capacity(128);
        let mut chunk = [0u8; 128];

        while Instant::now() < deadline {
            if is_cancelled() {
                let _ = self.io.write_bytes(&PN532_ACK);
                return Err("NFC operation cancelled".into());
            }
            let n = self.io.read_available(&mut chunk)?;
            if n > 0 {
                acc.extend_from_slice(&chunk[..n]);
                if let Some(data) = try_parse_hsu_response(&acc, cmd)? {
                    return Ok(data);
                }
            } else {
                std::thread::sleep(Duration::from_millis(8));
            }
        }

        Err(format!(
            "PN532 timed out waiting for response to command 0x{:02X} (received {} bytes)",
            cmd,
            acc.len()
        ))
    }

    /// Verify PN532 chip identity (`IC=0x32`, FW `1.6`, etc.).
    fn get_firmware_version(&mut self) -> Result<String, String> {
        let data = self.send_command(CMD_GET_FIRMWARE_VERSION, &[], Duration::from_millis(700))?;
        if data.len() < 4 {
            return Err(format!("Unexpected GetFirmwareVersion length ({})", data.len()));
        }
        Ok(format!(
            "PN532 (IC 0x{:02X}, FW {}.{})",
            data[0], data[1], data[2]
        ))
    }

    /// Configure PN532 SAM in Normal mode (`0x14 01 14 01`) and bounded passive retries
    /// (`RFConfiguration 0x32 05 FF 01 14`) so card polling returns cleanly without hanging.
    fn configure_sam(&mut self) -> Result<(), String> {
        self.send_command(
            CMD_SAM_CONFIGURATION,
            &[0x01, 0x14, 0x01],
            Duration::from_millis(700),
        )?;
        // Set MxRtyPassiveActivation = 0x14 (~150ms per poll) so polling loops stay responsive & cancellable.
        let _ = self.send_command(
            CMD_RF_CONFIGURATION,
            &[0x05, 0xFF, 0x01, 0x14],
            Duration::from_millis(500),
        );
        Ok(())
    }

    /// Single non-hanging `InListPassiveTarget (0x4A 01 00)` poll for ISO 14443-A (106 kbps).
    fn list_passive_target_once(&mut self) -> Result<Option<PassiveTarget>, String> {
        let data = self.send_command(
            CMD_IN_LIST_PASSIVE_TARGET,
            &[0x01, 0x00],
            Duration::from_millis(600),
        )?;
        if data.is_empty() || data[0] == 0 {
            return Ok(None);
        }
        // [NbTg, Tg, SENS_RES_H, SENS_RES_L, SEL_RES(SAK), NFCIDLength, NFCID...]
        if data.len() < 6 {
            return Err(format!("Malformed InListPassiveTarget response ({} bytes)", data.len()));
        }
        let tg = data[1];
        let sak = data[4];
        let uid_len = data[5] as usize;
        if data.len() < 6 + uid_len || uid_len == 0 {
            return Err("Truncated NFCID in InListPassiveTarget response".into());
        }
        let uid = data[6..6 + uid_len].to_vec();
        Ok(Some(PassiveTarget { tg, sak, uid }))
    }

    /// Poll continuously until a card is placed on the PN532 antenna or timeout/cancel occurs.
    fn wait_for_target(&mut self, timeout: Duration) -> Result<PassiveTarget, String> {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if is_cancelled() {
                return Err("NFC operation cancelled".into());
            }
            match self.list_passive_target_once() {
                Ok(Some(t)) => return Ok(t),
                Ok(None) => std::thread::sleep(Duration::from_millis(60)),
                Err(e) if e.contains("timed out") => {
                    // Send ACK to abort any pending passive target wait cleanly before next poll
                    let _ = self.io.write_bytes(&PN532_ACK);
                    std::thread::sleep(Duration::from_millis(40));
                    self.io.drain_input();
                }
                Err(e) => return Err(e),
            }
        }
        Err("Timed out waiting for RFID card — hold the card flat on the USB PN532 reader".into())
    }

    /// Re-select the card after a failed M1 auth puts it in `HALT` state (`0x14`).
    fn reselect_target(&mut self) -> Result<PassiveTarget, String> {
        for _ in 0..4 {
            if let Ok(Some(t)) = self.list_passive_target_once() {
                return Ok(t);
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        Err("Card left the RF field during authentication retry — hold the card steady on the reader".into())
    }

    /// Resilient MIFARE Classic 1K authentication on `block`:
    /// Tries Key A (0x60) & Key B (0x61) across `[FF FF FF FF FF FF, D3 F7 D3 F7 D3 F7]`.
    /// Automatically re-selects the card (`InListPassiveTarget 0x4A 01 00`) whenever auth returns
    /// status `0x14` (or any non-zero auth error) so the card exits `HALT` before the next attempt!
    fn authenticate_mifare_block(
        &mut self,
        initial_target: &PassiveTarget,
        block: u8,
    ) -> Result<(PassiveTarget, String), String> {
        let candidates: [(u8, [u8; 6], &str); 4] = [
            (MIFARE_AUTH_KEY_A, KEY_FACTORY_DEFAULT, "Key A (FF..FF)"),
            (MIFARE_AUTH_KEY_B, KEY_FACTORY_DEFAULT, "Key B (FF..FF)"),
            (MIFARE_AUTH_KEY_A, KEY_NDEF_DEFAULT, "Key A (D3F7..F7)"),
            (MIFARE_AUTH_KEY_B, KEY_NDEF_DEFAULT, "Key B (D3F7..F7)"),
        ];

        let mut target = initial_target.clone();
        let mut last_status: u8 = 0x14;

        for (idx, (key_cmd, key_bytes, label)) in candidates.iter().enumerate() {
            // MIFARE Classic 1K uses the 4-byte UID (or trailing 4 bytes for 7-byte cascades).
            let uid4 = if target.uid.len() >= 4 {
                &target.uid[target.uid.len() - 4..]
            } else {
                return Err("Invalid MIFARE Classic UID length (expected 4 bytes)".into());
            };

            let mut args = Vec::with_capacity(13);
            args.push(target.tg);
            args.push(*key_cmd);
            args.push(block);
            args.extend_from_slice(key_bytes);
            args.extend_from_slice(uid4);

            let resp = self.send_command(CMD_IN_DATA_EXCHANGE, &args, Duration::from_millis(700))?;
            let status = resp.first().copied().unwrap_or(0xFF) & 0x3F;
            if status == 0x00 {
                return Ok((target, (*label).to_string()));
            }
            last_status = status;

            // Failed M1 auth (especially status 0x14) puts the card into HALT state.
            // Re-select via InListPassiveTarget before attempting the next key!
            if idx + 1 < candidates.len() {
                std::thread::sleep(Duration::from_millis(15));
                target = self.reselect_target()?;
            }
        }

        Err(format!(
            "MIFARE Classic authentication failed on Block {} across default & NDEF keys (last PN532 status 0x{:02X})",
            block, last_status
        ))
    }

    /// Read 16 bytes from MIFARE Classic Block `block` (requires prior sector auth).
    fn read_mifare_block(&mut self, tg: u8, block: u8) -> Result<[u8; 16], String> {
        let resp = self.send_command(
            CMD_IN_DATA_EXCHANGE,
            &[tg, MIFARE_CMD_READ, block],
            Duration::from_millis(700),
        )?;
        let status = resp.first().copied().unwrap_or(0xFF) & 0x3F;
        if status != 0x00 {
            return Err(format!(
                "MIFARE read failed on Block {} (PN532 status 0x{:02X})",
                block, status
            ));
        }
        if resp.len() < 17 {
            return Err(format!(
                "Truncated MIFARE read on Block {} (got {} bytes, expected 16)",
                block,
                resp.len().saturating_sub(1)
            ));
        }
        let mut out = [0u8; 16];
        out.copy_from_slice(&resp[1..17]);
        Ok(out)
    }

    /// Resilient MIFARE Classic 1K authenticate + write + byte-for-byte read-back verification:
    /// Handles cards where Key A is read-only (e.g. NDEF MAD access bits) by automatically
    /// re-selecting the card after HALT (`0x14`) and falling through to Key B!
    fn authenticate_and_write_mifare_block_verified(
        &mut self,
        initial_target: &PassiveTarget,
        block: u8,
        data: &[u8; 16],
    ) -> Result<String, String> {
        assert_safe_mifare_write_block(block)?;

        // Try Key A & Key B across factory default (FF..FF) and NDEF (D3F7..F7)
        let candidates: [(u8, [u8; 6], &str); 4] = [
            (MIFARE_AUTH_KEY_A, KEY_FACTORY_DEFAULT, "Key A (FF..FF)"),
            (MIFARE_AUTH_KEY_B, KEY_FACTORY_DEFAULT, "Key B (FF..FF)"),
            (MIFARE_AUTH_KEY_A, KEY_NDEF_DEFAULT, "Key A (D3F7..F7)"),
            (MIFARE_AUTH_KEY_B, KEY_NDEF_DEFAULT, "Key B (D3F7..F7)"),
        ];

        let mut target = initial_target.clone();
        let mut last_err = String::from("MIFARE Classic write authentication failed");

        for (idx, (key_cmd, key_bytes, label)) in candidates.iter().enumerate() {
            let uid4 = if target.uid.len() >= 4 {
                &target.uid[target.uid.len() - 4..]
            } else {
                return Err("Invalid MIFARE Classic UID length (expected 4 bytes)".into());
            };

            let mut args = Vec::with_capacity(13);
            args.push(target.tg);
            args.push(*key_cmd);
            args.push(block);
            args.extend_from_slice(key_bytes);
            args.extend_from_slice(uid4);

            let auth_resp =
                self.send_command(CMD_IN_DATA_EXCHANGE, &args, Duration::from_millis(700))?;
            let auth_status = auth_resp.first().copied().unwrap_or(0xFF) & 0x3F;
            if auth_status == 0x00 {
                match self.write_mifare_block_verified(target.tg, block, data) {
                    Ok(()) => return Ok((*label).to_string()),
                    Err(e) => {
                        // A read-only key may authenticate cleanly yet reject WRITE (0x14 -> HALT);
                        // re-select and try the next candidate key (e.g. Key B)!
                        last_err = format!("{} authenticated but write failed: {}", label, e);
                    }
                }
            } else {
                last_err = format!(
                    "{} auth failed on Block {} (PN532 status 0x{:02X})",
                    label, block, auth_status
                );
            }

            if idx + 1 < candidates.len() {
                std::thread::sleep(Duration::from_millis(15));
                target = self.reselect_target()?;
            }
        }

        Err(last_err)
    }

    /// Write 16 bytes to MIFARE Classic Block `block` with strict safety guardrail + read-back verification.
    fn write_mifare_block_verified(
        &mut self,
        tg: u8,
        block: u8,
        data: &[u8; 16],
    ) -> Result<(), String> {
        assert_safe_mifare_write_block(block)?;

        let mut args = Vec::with_capacity(19);
        args.push(tg);
        args.push(MIFARE_CMD_WRITE);
        args.push(block);
        args.extend_from_slice(data);

        let resp = self.send_command(CMD_IN_DATA_EXCHANGE, &args, Duration::from_millis(800))?;
        let status = resp.first().copied().unwrap_or(0xFF) & 0x3F;
        if status != 0x00 {
            return Err(format!(
                "MIFARE write failed on Block {} (PN532 status 0x{:02X})",
                block, status
            ));
        }

        // Immediately read Block 4 back to verify byte-for-byte integrity!
        let readback = self.read_mifare_block(tg, block)?;
        if &readback != data {
            return Err(format!(
                "Block {} read-back verification mismatch (wrote {}, read {})",
                block,
                bytes_to_hex(data),
                bytes_to_hex(&readback)
            ));
        }
        Ok(())
    }

    /// Best-effort read for NTAG 213/215/216 cards placed on the same PN532 reader.
    fn read_ntag21x_metadata(&mut self, tg: u8) -> (String, Option<u32>, Option<String>) {
        // 1. Identify NTAG variant via GET_VERSION (0x60)
        let mut chip = "NTAG21X".to_string();
        if let Ok(resp) = self.send_command(
            CMD_IN_DATA_EXCHANGE,
            &[tg, 0x60],
            Duration::from_millis(400),
        ) {
            if resp.first().copied().unwrap_or(0xFF) == 0x00 && resp.len() >= 8 {
                let v = &resp[1..];
                if v.len() >= 7 && v[1] == 0x04 && v[2] == 0x04 {
                    chip = match v[6] {
                        0x0F => "NTAG213".into(),
                        0x11 => "NTAG215".into(),
                        0x13 => "NTAG216".into(),
                        _ => "NTAG21X".into(),
                    };
                }
            }
        }

        // 2. Read 24-bit hardware NFC_CNT via READ_CNT (0x39 0x02)
        let mut counter: Option<u32> = None;
        if let Ok(resp) = self.send_command(
            CMD_IN_DATA_EXCHANGE,
            &[tg, 0x39, 0x02],
            Duration::from_millis(400),
        ) {
            if resp.first().copied().unwrap_or(0xFF) == 0x00 && resp.len() >= 4 {
                let c = (resp[1] as u32) | ((resp[2] as u32) << 8) | ((resp[3] as u32) << 16);
                counter = Some(c);
            }
        }

        // 3. Read user NDEF memory pages starting at page 0x04 (4 pages = 16 bytes per 0x30 read)
        let mut mem: Vec<u8> = Vec::with_capacity(144);
        for page in (4u8..40u8).step_by(4) {
            match self.send_command(
                CMD_IN_DATA_EXCHANGE,
                &[tg, MIFARE_CMD_READ, page],
                Duration::from_millis(400),
            ) {
                Ok(resp) if resp.first().copied().unwrap_or(0xFF) == 0x00 && resp.len() >= 17 => {
                    let chunk = &resp[1..17];
                    mem.extend_from_slice(chunk);
                    if chunk.contains(&0xFE) {
                        break;
                    }
                }
                _ => break,
            }
        }
        let ndef_uri = decode_type2_ndef_uri(&mem);
        (chip, counter, ndef_uri)
    }
}

/// Minimal Type-2 NDEF URI decoder for NTAG 21x interoperability on the USB PN532 reader.
fn decode_type2_ndef_uri(memory: &[u8]) -> Option<String> {
    let mut idx = 0usize;
    while idx < memory.len() {
        let tlv_type = memory[idx];
        idx += 1;
        if tlv_type == 0x00 {
            continue;
        }
        if tlv_type == 0xFE || idx >= memory.len() {
            break;
        }
        let mut length = memory[idx] as usize;
        idx += 1;
        if length == 0xFF {
            if idx + 1 >= memory.len() {
                break;
            }
            length = ((memory[idx] as usize) << 8) | (memory[idx + 1] as usize);
            idx += 2;
        }
        if tlv_type == 0x03 {
            let end = (idx + length).min(memory.len());
            let ndef = &memory[idx..end];
            if ndef.len() < 5 {
                return None;
            }
            let header = ndef[0];
            let sr = (header & 0x10) != 0;
            let il = (header & 0x08) != 0;
            let type_len = ndef[1] as usize;
            let mut pos = 2usize;
            let payload_len = if sr {
                let l = ndef[pos] as usize;
                pos += 1;
                l
            } else {
                if pos + 4 > ndef.len() {
                    return None;
                }
                let l = u32::from_be_bytes([ndef[pos], ndef[pos + 1], ndef[pos + 2], ndef[pos + 3]])
                    as usize;
                pos += 4;
                l
            };
            let id_len = if il {
                if pos >= ndef.len() {
                    return None;
                }
                let l = ndef[pos] as usize;
                pos += 1;
                l
            } else {
                0
            };
            if pos + type_len + id_len >= ndef.len() {
                return None;
            }
            let record_type = &ndef[pos..pos + type_len];
            pos += type_len + id_len;
            if type_len == 1 && record_type[0] == 0x55 && pos < ndef.len() {
                let prefix = match ndef[pos] {
                    0x01 => "http://www.",
                    0x02 => "https://www.",
                    0x03 => "http://",
                    0x04 => "https://",
                    _ => "",
                };
                let body_end = (pos + payload_len).min(ndef.len());
                let body = String::from_utf8_lossy(&ndef[pos + 1..body_end]);
                return Some(format!("{}{}", prefix, body));
            }
            return None;
        }
        idx = idx.saturating_add(length);
    }
    None
}

/// Enumerate all OS serial ports and flag CH340 USB-Serial adapters (`VID 0x1A86 / PID 0x7523`).
pub fn list_serial_ports() -> Vec<SerialPortSummary> {
    let Ok(ports) = serialport::available_ports() else {
        return Vec::new();
    };
    ports
        .into_iter()
        .map(|p| match p.port_type {
            SerialPortType::UsbPort(info) => {
                let is_ch340 = info.vid == CH340_VID && info.pid == CH340_PID;
                SerialPortSummary {
                    port_name: p.port_name,
                    vid: Some(info.vid),
                    pid: Some(info.pid),
                    product: info.product,
                    manufacturer: info.manufacturer,
                    is_ch340,
                }
            }
            _ => SerialPortSummary {
                port_name: p.port_name,
                vid: None,
                pid: None,
                product: None,
                manufacturer: None,
                is_ch340: false,
            },
        })
        .collect()
}

/// Pick the target COM port: honors optional manual override (e.g. `"COM5"`),
/// otherwise selects the first CH340 USB-Serial port (`VID 0x1A86 / PID 0x7523`).
fn resolve_candidate_ports(
    port_override: Option<&str>,
    available: &[SerialPortSummary],
) -> Vec<(String, Option<u16>, Option<u16>)> {
    if let Some(ov) = port_override.map(str::trim).filter(|s| !s.is_empty()) {
        let matched = available
            .iter()
            .find(|p| p.port_name.eq_ignore_ascii_case(ov));
        return vec![(
            matched.map(|m| m.port_name.clone()).unwrap_or_else(|| ov.to_string()),
            matched.and_then(|m| m.vid),
            matched.and_then(|m| m.pid),
        )];
    }

    // Prefer exact CH340 VID:PID matches first
    let mut candidates: Vec<(String, Option<u16>, Option<u16>)> = available
        .iter()
        .filter(|p| p.is_ch340)
        .map(|p| (p.port_name.clone(), p.vid, p.pid))
        .collect();

    // Fallback: description mentioning CH340 / USB-SERIAL / PN532 if driver omitted VID/PID
    if candidates.is_empty() {
        for p in available {
            let desc = format!(
                "{} {}",
                p.product.as_deref().unwrap_or(""),
                p.manufacturer.as_deref().unwrap_or("")
            )
            .to_uppercase();
            if desc.contains("CH340") || desc.contains("PN532") || desc.contains("USB-SERIAL") {
                candidates.push((p.port_name.clone(), p.vid, p.pid));
            }
        }
    }

    candidates
}

fn open_verified_pn532(
    port_override: Option<&str>,
) -> Result<(Pn532Session<SerialPortTransport>, String, String, Option<u16>, Option<u16>), String> {
    let available = list_serial_ports();
    let candidates = resolve_candidate_ports(port_override, &available);

    if candidates.is_empty() {
        return Err(
            "No USB PN532 reader detected (looking for CH340 VID:1A86 PID:7523). Plug in the USB reader or set a manual COM port override."
                .into(),
        );
    }

    let mut last_err = String::from("PN532 reader did not respond");
    for (port_name, vid, pid) in candidates {
        match SerialPortTransport::open(&port_name) {
            Ok(transport) => {
                let mut session = Pn532Session::new(transport);
                if let Err(e) = session.wakeup() {
                    last_err = format!("{} wakeup failed: {}", port_name, e);
                    continue;
                }
                match session.get_firmware_version() {
                    Ok(fw) => {
                        if let Err(e) = session.configure_sam() {
                            last_err = format!("{} SAMConfiguration failed: {}", port_name, e);
                            continue;
                        }
                        return Ok((session, port_name, fw, vid, pid));
                    }
                    Err(e) => {
                        last_err = format!("{} did not answer as PN532: {}", port_name, e);
                    }
                }
            }
            Err(e) => {
                last_err = e;
            }
        }
    }

    Err(last_err)
}

/// Probe and return live USB PN532 reader status (auto-detects CH340 or uses manual override).
pub fn get_reader_status(port_override: Option<String>) -> Pn532ReaderStatus {
    let available_ports = list_serial_ports();
    let clean_override = port_override
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let _guard = SERIAL_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    reset_cancel_flag();

    match open_verified_pn532(clean_override.as_deref()) {
        Ok((_session, port, fw, vid, pid)) => Pn532ReaderStatus {
            connected: true,
            port: Some(port),
            manual_override: clean_override,
            firmware: Some(fw),
            vid,
            pid,
            available_ports,
            error: None,
        },
        Err(err) => Pn532ReaderStatus {
            connected: false,
            port: None,
            manual_override: clean_override,
            firmware: None,
            vid: None,
            pid: None,
            available_ports,
            error: Some(err),
        },
    }
}

/// Poll USB PN532 reader for a member card tap:
/// - MIFARE Classic 1K (4-byte UID, SAK 0x08/0x18): authenticates Sector 1 Block 4 resiliently
///   and returns 4-byte UID + 16-byte Block 4 token hex.
/// - NTAG 21x (7-byte UID, SAK 0x00): reads GET_VERSION, 24-bit counter, and NDEF URI.
pub fn read_member_card(
    port_override: Option<String>,
    timeout_ms: Option<u64>,
) -> Result<Pn532CardReadResult, String> {
    let _guard = SERIAL_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    reset_cancel_flag();

    let clean_override = port_override
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let (mut session, port_name, _fw, _vid, _pid) =
        open_verified_pn532(clean_override.as_deref())?;

    let timeout = Duration::from_millis(timeout_ms.unwrap_or(25_000).clamp(2_000, 90_000));
    let target = session.wait_for_target(timeout)?;
    let uid_hex = bytes_to_hex(&target.uid);
    let card_family = classify_card_type(target.sak, target.uid.len());

    if card_family == "MIFARE_CLASSIC_1K" {
        let (authed_target, auth_label) =
            session.authenticate_mifare_block(&target, MIFARE_MEMBER_BLOCK)?;
        let block4 = session.read_mifare_block(authed_target.tg, MIFARE_MEMBER_BLOCK)?;
        let is_blank = block4.iter().all(|&b| b == 0x00) || block4.iter().all(|&b| b == 0xFF);
        let token_hex = bytes_to_hex(&block4);

        Ok(Pn532CardReadResult {
            ok: true,
            port: port_name,
            uid: uid_hex,
            sak: target.sak,
            chip_type: "MIFARE_CLASSIC_1K".into(),
            block4_token_hex: if is_blank { None } else { Some(token_hex) },
            is_blank,
            auth_key_used: Some(auth_label),
            ndef_uri: None,
            hardware_counter: None,
        })
    } else {
        let (chip, counter, ndef_uri) = session.read_ntag21x_metadata(target.tg);
        Ok(Pn532CardReadResult {
            ok: true,
            port: port_name,
            uid: uid_hex,
            sak: target.sak,
            chip_type: chip,
            block4_token_hex: None,
            is_blank: ndef_uri.is_none(),
            auth_key_used: None,
            ndef_uri,
            hardware_counter: counter,
        })
    }
}

/// Write a server-generated 16-byte cryptographic member token to MIFARE Classic 1K Sector 1,
/// Block 4 and immediately read Block 4 back to verify byte-for-byte integrity!
pub fn provision_member_card(
    token_hex: String,
    expected_uid: Option<String>,
    port_override: Option<String>,
    timeout_ms: Option<u64>,
) -> Result<Pn532CardWriteResult, String> {
    let token_bytes = hex_to_bytes(&token_hex)?;
    if token_bytes.len() != 16 {
        return Err(format!(
            "MIFARE Classic Block 4 token must be exactly 16 bytes (32 hex chars), got {} bytes",
            token_bytes.len()
        ));
    }
    if token_bytes.iter().all(|&b| b == 0x00) || token_bytes.iter().all(|&b| b == 0xFF) {
        return Err("Refusing to write an all-zero or all-FF blank token to Block 4".into());
    }
    let mut token_arr = [0u8; 16];
    token_arr.copy_from_slice(&token_bytes);
    let normalized_token_hex = bytes_to_hex(&token_arr);

    let normalized_expected_uid = expected_uid
        .as_deref()
        .map(|s| {
            s.chars()
                .filter(|c| !matches!(c, ':' | '-' | ' '))
                .collect::<String>()
                .to_uppercase()
        })
        .filter(|s| !s.is_empty());

    let _guard = SERIAL_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    reset_cancel_flag();

    let clean_override = port_override
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let (mut session, port_name, _fw, _vid, _pid) =
        open_verified_pn532(clean_override.as_deref())?;

    let timeout = Duration::from_millis(timeout_ms.unwrap_or(30_000).clamp(2_000, 90_000));
    let target = session.wait_for_target(timeout)?;
    let uid_hex = bytes_to_hex(&target.uid);

    if let Some(ref exp) = normalized_expected_uid {
        if exp != &uid_hex {
            return Err(format!(
                "Tapped card UID {} does not match expected card UID {} — place the same card on the reader",
                uid_hex, exp
            ));
        }
    }

    let card_family = classify_card_type(target.sak, target.uid.len());
    if card_family != "MIFARE_CLASSIC_1K" {
        return Err(format!(
            "Card UID {} (SAK 0x{:02X}) is {} — place a MIFARE Classic 1K (M1) card on the PN532 reader",
            uid_hex, target.sak, card_family
        ));
    }

    let auth_label = session.authenticate_and_write_mifare_block_verified(
        &target,
        MIFARE_MEMBER_BLOCK,
        &token_arr,
    )?;

    Ok(Pn532CardWriteResult {
        ok: true,
        port: port_name,
        uid: uid_hex.clone(),
        sak: target.sak,
        chip_type: "MIFARE_CLASSIC_1K".into(),
        block_written: MIFARE_MEMBER_BLOCK,
        block4_token_hex: normalized_token_hex,
        auth_key_used: auth_label,
        verified: true,
        message: format!(
            "MIFARE Classic 1K card {} provisioned & verified on Sector 1, Block 4",
            uid_hex
        ),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::VecDeque;

    fn build_mock_response(cmd: u8, payload: &[u8]) -> Vec<u8> {
        let len = (2 + payload.len()) as u8;
        let lcs = 0u8.wrapping_sub(len);
        let resp_cmd = cmd.wrapping_add(1);
        let mut sum: u8 = 0xD5u8.wrapping_add(resp_cmd);
        for &b in payload {
            sum = sum.wrapping_add(b);
        }
        let dcs = 0u8.wrapping_sub(sum);
        let mut out = Vec::new();
        out.extend_from_slice(&PN532_ACK);
        out.extend_from_slice(&[0x00, 0x00, 0xFF, len, lcs, 0xD5, resp_cmd]);
        out.extend_from_slice(payload);
        out.push(dcs);
        out.push(0x00);
        out
    }

    /// Simulated PN532 + MIFARE Classic 1K card that requires NDEF Key A (`D3 F7..`) on Sector 1
    /// and transitions into HALT state whenever authentication fails (requiring re-selection!).
    struct MockPn532M1 {
        uid: [u8; 4],
        sak: u8,
        block4: [u8; 16],
        required_key_cmd: u8,
        required_key: [u8; 6],
        selected: bool,
        authed: bool,
        rx_queue: VecDeque<u8>,
        reselect_count: usize,
    }

    impl MockPn532M1 {
        fn new_ndef_formatted(uid: [u8; 4]) -> Self {
            Self {
                uid,
                sak: 0x08,
                block4: [0u8; 16],
                required_key_cmd: MIFARE_AUTH_KEY_A,
                required_key: KEY_NDEF_DEFAULT,
                selected: false,
                authed: false,
                rx_queue: VecDeque::new(),
                reselect_count: 0,
            }
        }
    }

    impl Pn532Stream for MockPn532M1 {
        fn write_bytes(&mut self, data: &[u8]) -> Result<(), String> {
            if data == PN532_WAKEUP || data == PN532_ACK {
                return Ok(());
            }
            assert!(data.len() >= 9 && &data[0..3] == &[0x00, 0x00, 0xFF]);
            let len = data[3] as usize;
            let payload = &data[5..5 + len];
            assert_eq!(payload[0], 0xD4);
            let cmd = payload[1];
            let args = &payload[2..];

            let resp = match cmd {
                CMD_GET_FIRMWARE_VERSION => build_mock_response(cmd, &[0x32, 0x01, 0x06, 0x07]),
                CMD_SAM_CONFIGURATION | CMD_RF_CONFIGURATION => build_mock_response(cmd, &[]),
                CMD_IN_LIST_PASSIVE_TARGET => {
                    self.selected = true;
                    self.authed = false;
                    self.reselect_count += 1;
                    let mut p = vec![0x01, 0x01, 0x00, 0x04, self.sak, 0x04];
                    p.extend_from_slice(&self.uid);
                    build_mock_response(cmd, &p)
                }
                CMD_IN_DATA_EXCHANGE => {
                    let subcmd = args[1];
                    match subcmd {
                        MIFARE_AUTH_KEY_A | MIFARE_AUTH_KEY_B => {
                            if !self.selected {
                                build_mock_response(cmd, &[0x14])
                            } else if subcmd == self.required_key_cmd
                                && args[3..9] == self.required_key
                                && args[9..13] == self.uid
                            {
                                self.authed = true;
                                build_mock_response(cmd, &[0x00])
                            } else {
                                // Real M1 behavior: failed auth puts card into HALT!
                                self.selected = false;
                                self.authed = false;
                                build_mock_response(cmd, &[0x14])
                            }
                        }
                        MIFARE_CMD_READ => {
                            if !self.authed || args[2] != MIFARE_MEMBER_BLOCK {
                                build_mock_response(cmd, &[0x14])
                            } else {
                                let mut p = vec![0x00];
                                p.extend_from_slice(&self.block4);
                                build_mock_response(cmd, &p)
                            }
                        }
                        MIFARE_CMD_WRITE => {
                            if !self.authed || args[2] != MIFARE_MEMBER_BLOCK || args.len() < 19 {
                                build_mock_response(cmd, &[0x14])
                            } else {
                                self.block4.copy_from_slice(&args[3..19]);
                                build_mock_response(cmd, &[0x00])
                            }
                        }
                        _ => build_mock_response(cmd, &[0x27]),
                    }
                }
                _ => build_mock_response(cmd, &[]),
            };
            self.rx_queue.extend(resp);
            Ok(())
        }

        fn read_available(&mut self, buf: &mut [u8]) -> Result<usize, String> {
            let mut n = 0;
            while n < buf.len() {
                if let Some(b) = self.rx_queue.pop_front() {
                    buf[n] = b;
                    n += 1;
                } else {
                    break;
                }
            }
            Ok(n)
        }

        fn drain_input(&mut self) {
            self.rx_queue.clear();
        }
    }

    #[test]
    fn hsu_frame_and_ack_stripping_work() {
        let frame = build_hsu_frame(CMD_SAM_CONFIGURATION, &[0x01, 0x14, 0x01]).unwrap();
        // Payload: D4 14 01 14 01 (len=5, lcs=0xFB), sum=0xFE, dcs=0x02
        assert_eq!(frame, vec![0x00, 0x00, 0xFF, 0x05, 0xFB, 0xD4, 0x14, 0x01, 0x14, 0x01, 0x02, 0x00]);

        let raw_resp = build_mock_response(CMD_GET_FIRMWARE_VERSION, &[0x32, 0x01, 0x06, 0x07]);
        let parsed = try_parse_hsu_response(&raw_resp, CMD_GET_FIRMWARE_VERSION)
            .unwrap()
            .unwrap();
        assert_eq!(parsed, vec![0x32, 0x01, 0x06, 0x07]);
    }

    #[test]
    fn safety_guardrail_blocks_manufacturer_and_sector_trailers() {
        assert!(assert_safe_mifare_write_block(0).is_err());
        assert!(assert_safe_mifare_write_block(3).is_err());
        assert!(assert_safe_mifare_write_block(7).is_err());
        assert!(assert_safe_mifare_write_block(11).is_err());
        assert!(assert_safe_mifare_write_block(5).is_err());
        assert!(assert_safe_mifare_write_block(4).is_ok());
    }

    #[test]
    fn resilient_m1_auth_reselects_after_halt_and_verifies_block4_write() {
        let mock = MockPn532M1::new_ndef_formatted([0xA1, 0xB2, 0xC3, 0xD4]);
        let mut session = Pn532Session::new(mock);

        let fw = session.get_firmware_version().unwrap();
        assert_eq!(fw, "PN532 (IC 0x32, FW 1.6)");
        session.configure_sam().unwrap();

        let target = session.list_passive_target_once().unwrap().unwrap();
        assert_eq!(classify_card_type(target.sak, target.uid.len()), "MIFARE_CLASSIC_1K");

        // Key A (FF..FF) and Key B (FF..FF) both fail with 0x14 (HALT), forcing re-selection
        // before Key A (D3F7..F7) succeeds!
        let (authed, label) = session.authenticate_mifare_block(&target, 4).unwrap();
        assert_eq!(label, "Key A (D3F7..F7)");
        assert!(session.io.reselect_count >= 3);

        let token: [u8; 16] = [
            0x9F, 0x12, 0x34, 0x56, 0x78, 0x9A, 0xBC, 0xDE,
            0x01, 0x23, 0x45, 0x67, 0x89, 0xAB, 0xCD, 0xEF,
        ];
        session.write_mifare_block_verified(authed.tg, 4, &token).unwrap();
        let readback = session.read_mifare_block(authed.tg, 4).unwrap();
        assert_eq!(readback, token);
    }
}
