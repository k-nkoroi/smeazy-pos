/**
 * Auto-Detecting USB-Serial PN532 HSU Driver (Node CLI Companion) for MIFARE Classic 1K (M1)
 * and NTAG 21x cards.
 *
 * Verified hardware target:
 * - PN532 (IC 0x32, FW 1.6) over CH340 USB-to-Serial bridge (`VID: 1A86`, `PID: 7523`, `115200` baud)
 * - Primary loyalty card storage: MIFARE Classic 1K Sector 1, Block 4 (16-byte server token)
 * - Strict safety guardrail: NEVER writes Block 0 (manufacturer UID) or Sector Trailers (3, 7, 11, ...)
 */

export const CH340_VID_HEX = '1A86';
export const CH340_PID_HEX = '7523';
export const PN532_BAUD_RATE = 115_200;
export const MIFARE_MEMBER_BLOCK = 4;

export const PN532_ACK = new Uint8Array([0x00, 0x00, 0xff, 0x00, 0xff, 0x00]);
export const PN532_NACK = new Uint8Array([0x00, 0x00, 0xff, 0xff, 0x00, 0x00]);
export const PN532_WAKEUP = new Uint8Array([
  0x55, 0x55, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
]);

export const CMD_GET_FIRMWARE_VERSION = 0x02;
export const CMD_SAM_CONFIGURATION = 0x14;
export const CMD_RF_CONFIGURATION = 0x32;
export const CMD_IN_DATA_EXCHANGE = 0x40;
export const CMD_IN_LIST_PASSIVE_TARGET = 0x4a;

export const MIFARE_AUTH_KEY_A = 0x60;
export const MIFARE_AUTH_KEY_B = 0x61;
export const MIFARE_CMD_READ = 0x30;
export const MIFARE_CMD_WRITE = 0xa0;

const KEY_FACTORY_DEFAULT = new Uint8Array([0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
const KEY_NDEF_DEFAULT = new Uint8Array([0xd3, 0xf7, 0xd3, 0xf7, 0xd3, 0xf7]);

export interface DetectedSerialPortInfo {
  path: string;
  vendorId?: string;
  productId?: string;
  manufacturer?: string;
  friendlyName?: string;
  isCh340: boolean;
}

export interface Pn532SerialTransport {
  write(bytes: Uint8Array): Promise<void>;
  readChunk(timeoutMs: number): Promise<Uint8Array>;
  drain(): Promise<void>;
  close(): Promise<void>;
}

export interface PassiveTargetInfo {
  tg: number;
  sak: number;
  uid: Uint8Array;
  uidHex: string;
  chipType: 'MIFARE_CLASSIC_1K' | 'NTAG21X';
}

export interface MifareReadOutcome {
  uid: string;
  sak: number;
  chipType: 'MIFARE_CLASSIC_1K';
  block4TokenHex: string | null;
  isBlank: boolean;
  authKeyUsed: string;
}

export interface MifareProvisionOutcome {
  ok: true;
  uid: string;
  sak: number;
  chipType: 'MIFARE_CLASSIC_1K';
  blockWritten: number;
  block4TokenHex: string;
  authKeyUsed: string;
  verified: true;
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0').toUpperCase();
  }
  return out;
}

export function hexToBytes(raw: string): Uint8Array {
  const clean = raw.replace(/[:\s-]/g, '');
  if (!clean || clean.length % 2 !== 0 || !/^[0-9A-Fa-f]+$/.test(clean)) {
    throw new Error(`Invalid hex string: "${raw}"`);
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function assertSafeMifareWriteBlock(block: number): void {
  if (block === 0) {
    throw new Error('Safety guardrail: refusing to write Block 0 (manufacturer UID block)');
  }
  if ((block + 1) % 4 === 0) {
    throw new Error(`Safety guardrail: refusing to write Sector Trailer block ${block}`);
  }
  if (block !== MIFARE_MEMBER_BLOCK) {
    throw new Error(
      `Safety guardrail: loyalty token writes are restricted to Sector 1, Block ${MIFARE_MEMBER_BLOCK} (requested ${block})`,
    );
  }
}

export function classifyCardType(sak: number, uidLen: number): 'MIFARE_CLASSIC_1K' | 'NTAG21X' {
  if (sak === 0x08 || sak === 0x18 || (uidLen === 4 && (sak & 0x08) !== 0)) {
    return 'MIFARE_CLASSIC_1K';
  }
  if (sak === 0x00 && uidLen === 7) return 'NTAG21X';
  return uidLen === 4 ? 'MIFARE_CLASSIC_1K' : 'NTAG21X';
}

export function buildHsuFrame(cmd: number, args: Uint8Array = new Uint8Array(0)): Uint8Array {
  const payloadLen = 2 + args.length;
  if (payloadLen > 255) throw new Error(`PN532 payload too long (${payloadLen})`);
  const len = payloadLen & 0xff;
  const lcs = (0x100 - len) & 0xff;
  let sum = (0xd4 + cmd) & 0xff;
  for (let i = 0; i < args.length; i++) sum = (sum + args[i]) & 0xff;
  const dcs = (0x100 - sum) & 0xff;

  const frame = new Uint8Array(7 + payloadLen);
  frame.set([0x00, 0x00, 0xff, len, lcs, 0xd4, cmd], 0);
  frame.set(args, 7);
  frame[7 + args.length] = dcs;
  frame[8 + args.length] = 0x00;
  return frame;
}

function findSequence(haystack: Uint8Array, needle: Uint8Array, startAt = 0): number {
  outer: for (let i = startAt; i <= haystack.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

/**
 * Strip standard PN532 ACK frame (`00 00 FF 00 FF 00`) and parse response payload after `D5 <CMD+1>`.
 * Returns `null` if the buffer does not yet hold a complete frame.
 */
export function tryParseHsuResponse(buf: Uint8Array, expectedCmd: number): Uint8Array | null {
  if (findSequence(buf, PN532_NACK) >= 0) {
    throw new Error('PN532 returned NACK frame');
  }
  const ackIdx = findSequence(buf, PN532_ACK);
  let offset = ackIdx >= 0 ? ackIdx + PN532_ACK.length : 0;

  while (offset + 6 <= buf.length) {
    const pos = findSequence(buf, new Uint8Array([0x00, 0x00, 0xff]), offset);
    if (pos < 0 || pos + 6 > buf.length) return null;

    const b3 = buf[pos + 3];
    const b4 = buf[pos + 4];
    if (b3 === 0x00 && b4 === 0xff) {
      offset = pos + 6;
      continue;
    }
    if (b3 === 0xff && b4 === 0x00) {
      throw new Error('PN532 returned NACK frame');
    }

    if (((b3 + b4) & 0xff) !== 0) {
      offset = pos + 1;
      continue;
    }
    const len = b3;
    if (len === 1) {
      if (pos + 8 > buf.length) return null;
      throw new Error(`PN532 error frame (0x${buf[pos + 5].toString(16).padStart(2, '0')})`);
    }
    const totalLen = 5 + len + 2;
    if (pos + totalLen > buf.length) return null;

    const payload = buf.subarray(pos + 5, pos + 5 + len);
    const dcs = buf[pos + 5 + len];
    let sum = 0;
    for (let i = 0; i < payload.length; i++) sum = (sum + payload[i]) & 0xff;
    if (((sum + dcs) & 0xff) !== 0) {
      throw new Error('PN532 response DCS checksum mismatch');
    }
    if (payload.length < 2 || payload[0] !== 0xd5) {
      throw new Error(`Unexpected PN532 TFI 0x${(payload[0] ?? 0).toString(16)}`);
    }
    const expectedResp = (expectedCmd + 1) & 0xff;
    if (payload[1] !== expectedResp) {
      throw new Error(
        `Unexpected PN532 response cmd 0x${payload[1].toString(16)} (expected 0x${expectedResp.toString(16)})`,
      );
    }
    return payload.slice(2);
  }
  return null;
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/** Auto-detect CH340 USB-Serial ports (`VID 1A86 / PID 7523`) using optional `serialport` package. */
export async function discoverPn532SerialPorts(
  portOverride?: string,
): Promise<{ selectedPort: string | null; ports: DetectedSerialPortInfo[] }> {
  if (portOverride?.trim()) {
    return {
      selectedPort: portOverride.trim(),
      ports: [{ path: portOverride.trim(), isCh340: true }],
    };
  }
  try {
    // Dynamic import so `tools/card-provisioner` remains runnable in zero-native-addon environments
    const modName = 'serialport';
    const sp = (await import(modName)) as {
      SerialPort?: { list(): Promise<Array<Record<string, unknown>>> };
    };
    const raw = sp.SerialPort ? await sp.SerialPort.list() : [];
    const ports: DetectedSerialPortInfo[] = raw.map((p) => {
      const vid = String(p.vendorId ?? '').toUpperCase();
      const pid = String(p.productId ?? '').toUpperCase();
      const isCh340 = vid === CH340_VID_HEX && pid === CH340_PID_HEX;
      return {
        path: String(p.path ?? ''),
        vendorId: vid || undefined,
        productId: pid || undefined,
        manufacturer: p.manufacturer ? String(p.manufacturer) : undefined,
        friendlyName: p.friendlyName ? String(p.friendlyName) : undefined,
        isCh340,
      };
    });
    const match =
      ports.find((p) => p.isCh340) ??
      ports.find((p) => /CH340|PN532|USB-SERIAL/i.test(`${p.friendlyName ?? ''} ${p.manufacturer ?? ''}`));
    return { selectedPort: match?.path ?? null, ports };
  } catch {
    return { selectedPort: null, ports: [] };
  }
}

export class Pn532SerialClient {
  private readonly transport: Pn532SerialTransport;

  constructor(transport: Pn532SerialTransport) {
    this.transport = transport;
  }

  async wakeup(): Promise<void> {
    await this.transport.drain();
    await this.transport.write(PN532_WAKEUP);
    await new Promise((r) => setTimeout(r, 25));
    await this.transport.drain();
  }

  async sendCommand(
    cmd: number,
    args: Uint8Array = new Uint8Array(0),
    timeoutMs = 800,
  ): Promise<Uint8Array> {
    const frame = buildHsuFrame(cmd, args);
    await this.transport.write(frame);

    const deadline = Date.now() + timeoutMs;
    let acc = new Uint8Array(0);
    while (Date.now() < deadline) {
      const chunk = await this.transport.readChunk(Math.min(100, Math.max(10, deadline - Date.now())));
      if (chunk.length > 0) {
        acc = concatBytes(acc, chunk);
        const parsed = tryParseHsuResponse(acc, cmd);
        if (parsed !== null) return parsed;
      }
    }
    throw new Error(`PN532 timed out waiting for cmd 0x${cmd.toString(16)}`);
  }

  async getFirmwareVersion(): Promise<string> {
    const d = await this.sendCommand(CMD_GET_FIRMWARE_VERSION);
    if (d.length < 4) throw new Error('Malformed GetFirmwareVersion response');
    return `PN532 (IC 0x${d[0].toString(16).toUpperCase().padStart(2, '0')}, FW ${d[1]}.${d[2]})`;
  }

  async configureSam(): Promise<void> {
    await this.sendCommand(CMD_SAM_CONFIGURATION, new Uint8Array([0x01, 0x14, 0x01]));
    try {
      await this.sendCommand(CMD_RF_CONFIGURATION, new Uint8Array([0x05, 0xff, 0x01, 0x14]));
    } catch {
      // Non-fatal on simulators that only implement core SAMConfiguration
    }
  }

  async listPassiveTargetOnce(): Promise<PassiveTargetInfo | null> {
    const d = await this.sendCommand(CMD_IN_LIST_PASSIVE_TARGET, new Uint8Array([0x01, 0x00]), 600);
    if (d.length === 0 || d[0] === 0) return null;
    const tg = d[1];
    const sak = d[4];
    const uidLen = d[5];
    const uid = d.slice(6, 6 + uidLen);
    return {
      tg,
      sak,
      uid,
      uidHex: bytesToHex(uid),
      chipType: classifyCardType(sak, uid.length),
    };
  }

  /**
   * Resilient MIFARE Classic 1K Sector 1 / Block 4 authentication:
   * Tries Key A (0x60) & Key B (0x61) across `[FF..FF, D3F7..F7]`.
   * Automatically re-selects the card (`InListPassiveTarget 0x4A 01 00`) whenever
   * status `0x14` (auth error) puts the card into `HALT` state!
   */
  async authenticateMifareBlock(
    initialTarget: PassiveTargetInfo,
    block: number = MIFARE_MEMBER_BLOCK,
  ): Promise<{ target: PassiveTargetInfo; authKeyUsed: string }> {
    const attempts: Array<{ cmd: number; key: Uint8Array; label: string }> = [
      { cmd: MIFARE_AUTH_KEY_A, key: KEY_FACTORY_DEFAULT, label: 'Key A (FF..FF)' },
      { cmd: MIFARE_AUTH_KEY_B, key: KEY_FACTORY_DEFAULT, label: 'Key B (FF..FF)' },
      { cmd: MIFARE_AUTH_KEY_A, key: KEY_NDEF_DEFAULT, label: 'Key A (D3F7..F7)' },
      { cmd: MIFARE_AUTH_KEY_B, key: KEY_NDEF_DEFAULT, label: 'Key B (D3F7..F7)' },
    ];

    let target = initialTarget;
    let lastStatus = 0x14;

    for (let i = 0; i < attempts.length; i++) {
      const { cmd, key, label } = attempts[i];
      const uid4 = target.uid.subarray(Math.max(0, target.uid.length - 4));
      const args = new Uint8Array(3 + 6 + uid4.length);
      args[0] = target.tg;
      args[1] = cmd;
      args[2] = block;
      args.set(key, 3);
      args.set(uid4, 9);

      const resp = await this.sendCommand(CMD_IN_DATA_EXCHANGE, args);
      const status = (resp[0] ?? 0xff) & 0x3f;
      if (status === 0x00) {
        return { target, authKeyUsed: label };
      }
      lastStatus = status;

      // Failed M1 auth (status 0x14) puts card into HALT — re-select before trying next key!
      if (i + 1 < attempts.length) {
        const reselected = await this.listPassiveTargetOnce();
        if (!reselected) {
          throw new Error('Card removed during authentication retry');
        }
        target = reselected;
      }
    }

    throw new Error(
      `MIFARE Classic authentication failed on Block ${block} (last status 0x${lastStatus.toString(16)})`,
    );
  }

  async readMifareBlock4(): Promise<MifareReadOutcome> {
    const target = await this.listPassiveTargetOnce();
    if (!target) throw new Error('No RFID card detected on PN532 reader');
    if (target.chipType !== 'MIFARE_CLASSIC_1K') {
      throw new Error(`Expected MIFARE Classic 1K card, found ${target.chipType} (SAK 0x${target.sak.toString(16)})`);
    }
    const { target: authed, authKeyUsed } = await this.authenticateMifareBlock(target, MIFARE_MEMBER_BLOCK);
    const resp = await this.sendCommand(
      CMD_IN_DATA_EXCHANGE,
      new Uint8Array([authed.tg, MIFARE_CMD_READ, MIFARE_MEMBER_BLOCK]),
    );
    const status = (resp[0] ?? 0xff) & 0x3f;
    if (status !== 0x00 || resp.length < 17) {
      throw new Error(`MIFARE Block 4 read failed (status 0x${status.toString(16)})`);
    }
    const block4 = resp.slice(1, 17);
    const isBlank = block4.every((b) => b === 0x00) || block4.every((b) => b === 0xff);
    return {
      uid: authed.uidHex,
      sak: authed.sak,
      chipType: 'MIFARE_CLASSIC_1K',
      block4TokenHex: isBlank ? null : bytesToHex(block4),
      isBlank,
      authKeyUsed,
    };
  }

  async provisionMifareBlock4(
    tokenHex: string,
    expectedUid?: string,
  ): Promise<MifareProvisionOutcome> {
    assertSafeMifareWriteBlock(MIFARE_MEMBER_BLOCK);
    const tokenBytes = hexToBytes(tokenHex);
    if (tokenBytes.length !== 16) {
      throw new Error(`Block 4 token must be exactly 16 bytes (32 hex chars), got ${tokenBytes.length}`);
    }

    const target = await this.listPassiveTargetOnce();
    if (!target) throw new Error('No RFID card detected on PN532 reader');
    if (expectedUid && target.uidHex !== expectedUid.replace(/[:\s-]/g, '').toUpperCase()) {
      throw new Error(`Card UID mismatch: expected ${expectedUid}, found ${target.uidHex}`);
    }
    if (target.chipType !== 'MIFARE_CLASSIC_1K') {
      throw new Error(`Expected MIFARE Classic 1K card, found ${target.chipType}`);
    }

    const { target: authed, authKeyUsed } = await this.authenticateMifareBlock(target, MIFARE_MEMBER_BLOCK);
    const writeArgs = new Uint8Array(19);
    writeArgs[0] = authed.tg;
    writeArgs[1] = MIFARE_CMD_WRITE;
    writeArgs[2] = MIFARE_MEMBER_BLOCK;
    writeArgs.set(tokenBytes, 3);

    const writeResp = await this.sendCommand(CMD_IN_DATA_EXCHANGE, writeArgs);
    const writeStatus = (writeResp[0] ?? 0xff) & 0x3f;
    if (writeStatus !== 0x00) {
      throw new Error(`MIFARE Block 4 write failed (status 0x${writeStatus.toString(16)})`);
    }

    // Immediate read-back integrity verification!
    const readResp = await this.sendCommand(
      CMD_IN_DATA_EXCHANGE,
      new Uint8Array([authed.tg, MIFARE_CMD_READ, MIFARE_MEMBER_BLOCK]),
    );
    const readStatus = (readResp[0] ?? 0xff) & 0x3f;
    if (readStatus !== 0x00 || readResp.length < 17) {
      throw new Error(`MIFARE Block 4 verification read failed (status 0x${readStatus.toString(16)})`);
    }
    const readbackHex = bytesToHex(readResp.slice(1, 17));
    const expectedHex = bytesToHex(tokenBytes);
    if (readbackHex !== expectedHex) {
      throw new Error(`Block 4 read-back mismatch (wrote ${expectedHex}, read ${readbackHex})`);
    }

    return {
      ok: true,
      uid: authed.uidHex,
      sak: authed.sak,
      chipType: 'MIFARE_CLASSIC_1K',
      blockWritten: MIFARE_MEMBER_BLOCK,
      block4TokenHex: expectedHex,
      authKeyUsed,
      verified: true,
    };
  }
}

/** Deterministic in-memory PN532 + MIFARE Classic 1K simulator for CLI `--simulate-m1` & tests. */
export class SimulatedPn532M1Transport implements Pn532SerialTransport {
  readonly uid: Uint8Array;
  readonly sak: number;
  readonly requiredKeyCmd: number;
  readonly requiredKey: Uint8Array;
  block4: Uint8Array = new Uint8Array(16);
  selected = false;
  authed = false;
  reselectCount = 0;
  private rxChunks: Uint8Array[] = [];

  constructor(params: {
    uidHex: string;
    sak?: number;
    keyMode?: 'factory' | 'ndef';
  }) {
    this.uid = hexToBytes(params.uidHex);
    this.sak = params.sak ?? 0x08;
    if (params.keyMode === 'ndef') {
      this.requiredKeyCmd = MIFARE_AUTH_KEY_A;
      this.requiredKey = KEY_NDEF_DEFAULT;
    } else {
      this.requiredKeyCmd = MIFARE_AUTH_KEY_A;
      this.requiredKey = KEY_FACTORY_DEFAULT;
    }
  }

  private enqueueResponse(cmd: number, payload: Uint8Array): void {
    const len = 2 + payload.length;
    const lcs = (0x100 - len) & 0xff;
    const respCmd = (cmd + 1) & 0xff;
    let sum = (0xd5 + respCmd) & 0xff;
    for (let i = 0; i < payload.length; i++) sum = (sum + payload[i]) & 0xff;
    const dcs = (0x100 - sum) & 0xff;
    const frame = new Uint8Array(PN532_ACK.length + 7 + payload.length + 2);
    frame.set(PN532_ACK, 0);
    frame.set([0x00, 0x00, 0xff, len, lcs, 0xd5, respCmd], PN532_ACK.length);
    frame.set(payload, PN532_ACK.length + 7);
    frame[PN532_ACK.length + 7 + payload.length] = dcs;
    frame[PN532_ACK.length + 8 + payload.length] = 0x00;
    this.rxChunks.push(frame);
  }

  async write(bytes: Uint8Array): Promise<void> {
    if (bytes.length === PN532_WAKEUP.length && bytes[0] === 0x55 && bytes[1] === 0x55) return;
    if (bytes.length === PN532_ACK.length && bytes[2] === 0xff && bytes[3] === 0x00) return;
    const len = bytes[3];
    const payload = bytes.subarray(5, 5 + len);
    const cmd = payload[1];
    const args = payload.subarray(2);

    if (cmd === CMD_GET_FIRMWARE_VERSION) {
      this.enqueueResponse(cmd, new Uint8Array([0x32, 0x01, 0x06, 0x07]));
      return;
    }
    if (cmd === CMD_SAM_CONFIGURATION || cmd === CMD_RF_CONFIGURATION) {
      this.enqueueResponse(cmd, new Uint8Array(0));
      return;
    }
    if (cmd === CMD_IN_LIST_PASSIVE_TARGET) {
      this.selected = true;
      this.authed = false;
      this.reselectCount += 1;
      const p = new Uint8Array(6 + this.uid.length);
      p.set([0x01, 0x01, 0x00, 0x04, this.sak, this.uid.length], 0);
      p.set(this.uid, 6);
      this.enqueueResponse(cmd, p);
      return;
    }
    if (cmd === CMD_IN_DATA_EXCHANGE) {
      const subcmd = args[1];
      if (subcmd === MIFARE_AUTH_KEY_A || subcmd === MIFARE_AUTH_KEY_B) {
        const presentedKey = args.subarray(3, 9);
        const presentedUid = args.subarray(9, 13);
        const keyMatches =
          subcmd === this.requiredKeyCmd &&
          presentedKey.every((b, i) => b === this.requiredKey[i]) &&
          presentedUid.every((b, i) => b === this.uid[i]);
        if (this.selected && keyMatches) {
          this.authed = true;
          this.enqueueResponse(cmd, new Uint8Array([0x00]));
        } else {
          // Real M1 behavior: failed auth puts card into HALT
          this.selected = false;
          this.authed = false;
          this.enqueueResponse(cmd, new Uint8Array([0x14]));
        }
        return;
      }
      if (subcmd === MIFARE_CMD_READ) {
        if (!this.authed || args[2] !== MIFARE_MEMBER_BLOCK) {
          this.enqueueResponse(cmd, new Uint8Array([0x14]));
          return;
        }
        const p = new Uint8Array(17);
        p[0] = 0x00;
        p.set(this.block4, 1);
        this.enqueueResponse(cmd, p);
        return;
      }
      if (subcmd === MIFARE_CMD_WRITE) {
        if (!this.authed || args[2] !== MIFARE_MEMBER_BLOCK || args.length < 19) {
          this.enqueueResponse(cmd, new Uint8Array([0x14]));
          return;
        }
        this.block4 = args.slice(3, 19);
        this.enqueueResponse(cmd, new Uint8Array([0x00]));
        return;
      }
    }
    this.enqueueResponse(cmd, new Uint8Array([0x27]));
  }

  async readChunk(_timeoutMs: number): Promise<Uint8Array> {
    return this.rxChunks.shift() ?? new Uint8Array(0);
  }

  async drain(): Promise<void> {
    this.rxChunks = [];
  }

  async close(): Promise<void> {
    this.rxChunks = [];
  }
}
