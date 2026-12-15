/**
 * NXP NTAG 21x (NTAG 213 / NTAG 215 / NTAG 216) Protocol, NDEF ASCII Mirror Encoder,
 * and Tap Payload Parser.
 *
 * Implements the official NXP NTAG213/215/216 (ISO 14443-3A / NFC Forum Type 2) memory
 * map, hardware 7-byte UID + 24-bit monotonic NFC_CNT ASCII mirror offset math,
 * per-card 32-bit PWD/16-bit PACK write-protection configuration, and tap parsing.
 */

export type Ntag21xChipType = 'NTAG213' | 'NTAG215' | 'NTAG216';
export type MemberCardChipType = Ntag21xChipType | 'MIFARE_CLASSIC_1K';

export interface MifareBlock4WritePlan {
  chipType: 'MIFARE_CLASSIC_1K';
  expectedUid: string;
  sector: 1;
  block: 4;
  /** Server-generated 16-byte cryptographic member token (32 uppercase hex chars). */
  tokenHex: string;
}

export interface ParsedMifareTap {
  kind: 'MIFARE_CLASSIC_1K';
  uid: string;
  block4TokenHex: string;
  chipType: 'MIFARE_CLASSIC_1K';
  hardwareUid?: string;
  rawPayload?: string;
}

export type ParsedMemberCardTap =
  | ParsedMifareTap
  | ({ kind: 'NTAG21X' } & ParsedNtag21xTap);

export interface Ntag21xMemorySpec {
  chipType: Ntag21xChipType;
  /** Byte 6 of GET_VERSION (0x60) response. */
  storageSizeByte: number;
  totalPages: number;
  firstUserPage: number;
  lastUserPage: number;
  userMemoryBytes: number;
  cfg0Page: number;
  accessPage: number;
  pwdPage: number;
  packPage: number;
}

export const NTAG21X_SPECS: Record<Ntag21xChipType, Ntag21xMemorySpec> = {
  NTAG213: {
    chipType: 'NTAG213',
    storageSizeByte: 0x0f,
    totalPages: 45,
    firstUserPage: 0x04,
    lastUserPage: 0x27,
    userMemoryBytes: 144,
    cfg0Page: 0x29,
    accessPage: 0x2a,
    pwdPage: 0x2b,
    packPage: 0x2c,
  },
  NTAG215: {
    chipType: 'NTAG215',
    storageSizeByte: 0x11,
    totalPages: 135,
    firstUserPage: 0x04,
    lastUserPage: 0x81,
    userMemoryBytes: 504,
    cfg0Page: 0x83,
    accessPage: 0x84,
    pwdPage: 0x85,
    packPage: 0x86,
  },
  NTAG216: {
    chipType: 'NTAG216',
    storageSizeByte: 0x13,
    totalPages: 231,
    firstUserPage: 0x04,
    lastUserPage: 0xe1,
    userMemoryBytes: 888,
    cfg0Page: 0xe3,
    accessPage: 0xe4,
    pwdPage: 0xe5,
    packPage: 0xe6,
  },
};

export const NTAG21X_MIRROR_PLACEHOLDER = '00000000000000x000000'; // 14 UID + 'x' + 6 CTR = 21 ASCII chars

export interface Ntag21xPageWrite {
  page: number;
  /** Exactly 8 uppercase hex chars (4 bytes). */
  dataHex: string;
}

export interface Ntag21xWritePlan {
  chipType: Ntag21xChipType;
  expectedUid?: string;
  /** Full NDEF URI written to the tag (contains 21-char placeholder overwritten dynamically by chip). */
  ndefUri: string;
  /** Page index where hardware UID+CTR ASCII mirror begins (written to CFG0 byte 2). */
  mirrorPage: number;
  /** Byte offset (0..3) within mirrorPage where ASCII mirror begins (written to CFG0 bits 5:4). */
  mirrorByte: number;
  /** Sequential 4-byte user NDEF TLV pages starting at page 0x04. */
  userPages: Ntag21xPageWrite[];
  /** Configuration & password protection pages (PWD, PACK, CFG0, ACCESS). */
  configPages: Ntag21xPageWrite[];
  /** Previous 4-byte PWD hex if re-provisioning an already locked card. */
  existingPwdHex?: string;
}

export interface ParsedNtag21xTap {
  /** Normalized 7-byte (14 hex char) or 4-byte (8 hex char) uppercase UID without colons. */
  uid: string;
  /** 24-bit monotonic hardware NFC Read Counter (0..16777215). */
  ctr: number;
  /** Per-card server-issued HMAC-SHA256 binding token stored in write-protected NDEF. */
  cardToken: string;
  /** Optional hardware UID reported separately by NFC controller (serialNumber / NfcA tag.id). */
  hardwareUid?: string;
  /** Optional detected chip variant. */
  chipType?: Ntag21xChipType;
  /** Raw NDEF URI or payload string if present. */
  rawPayload?: string;
}

/** Identify NTAG 213/215/216 from the 8-byte NXP GET_VERSION (0x60) response. */
export function identifyNtag21xFromVersion(versionBytes: Uint8Array): Ntag21xChipType | null {
  if (versionBytes.length < 7) return null;
  // Byte 1 = vendor (0x04 = NXP), Byte 2 = product type (0x04 = NTAG)
  if (versionBytes[1] !== 0x04 || versionBytes[2] !== 0x04) return null;
  const storage = versionBytes[6];
  if (storage === 0x0f) return 'NTAG213';
  if (storage === 0x11) return 'NTAG215';
  if (storage === 0x13) return 'NTAG216';
  return null;
}

/** Normalize an NFC UID (strips colons/spaces/hyphens, uppercases, validates hex). */
export function normalizeCardUid(raw: string): string {
  const cleaned = raw.replace(/[:\s-]/g, '').toUpperCase();
  if (!/^[0-9A-F]{8}$|^[0-9A-F]{14}$|^[0-9A-F]{20}$/.test(cleaned)) {
    throw new Error(`Invalid NTAG 21x UID format: "${raw}" (expected 4, 7, or 10 bytes hex)`);
  }
  return cleaned;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0').toUpperCase();
  }
  return out;
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.replace(/\s+/g, '');
  if (clean.length % 2 !== 0 || !/^[0-9A-Fa-f]*$/.test(clean)) {
    throw new Error(`Invalid hex string: "${hex}"`);
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/**
 * Build a complete NTAG 213/215/216 write plan:
 * - Encodes an NFC Forum Type 2 NDEF URI TLV (`https://<tapHost>/tap?m=<21-char-mirror>&t=<cardToken>`).
 * - Calculates exact `(mirrorPage, mirrorByte)` so the NTAG 21x silicon dynamically mirrors
 *   `<14-hex-UID>x<6-hex-CTR>` on every RF tap.
 * - Generates `PWD`, `PACK`, `CFG0` (`MIRROR_CONF=11b`, `AUTH0=0x04`), and `ACCESS`
 *   (`NFC_CNT_EN=1`, `PROT=0` open-read/password-write, `AUTHLIM=5`).
 */
export function buildNtag21xWritePlan(params: {
  chipType: Ntag21xChipType;
  tapBaseUrl: string;
  cardToken: string;
  pwdHex: string;
  packHex: string;
  expectedUid?: string;
  existingPwdHex?: string;
  /** Set true ONLY when permanently locking CFG0/ACCESS (irreversible!). Default false. */
  lockConfigPermanently?: boolean;
}): Ntag21xWritePlan {
  const spec = NTAG21X_SPECS[params.chipType];
  if (!spec) {
    throw new Error(`Unsupported NTAG 21x chip type: ${params.chipType}`);
  }
  const pwd = hexToBytes(params.pwdHex);
  if (pwd.length !== 4) {
    throw new Error('NTAG 21x PWD must be exactly 4 bytes (8 hex chars)');
  }
  const pack = hexToBytes(params.packHex);
  if (pack.length !== 2) {
    throw new Error('NTAG 21x PACK must be exactly 2 bytes (4 hex chars)');
  }
  const token = params.cardToken.trim();
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(token)) {
    throw new Error('cardToken must be 16-64 URL-safe characters');
  }

  // Strip scheme into NDEF URI identifier code so URL fits cleanly inside NTAG213's 144 bytes!
  const normalizedBase = params.tapBaseUrl.replace(/\/+$/, '');
  let uriPrefixCode = 0x00;
  let strippedBase = normalizedBase;
  if (normalizedBase.startsWith('https://www.')) {
    uriPrefixCode = 0x02;
    strippedBase = normalizedBase.slice('https://www.'.length);
  } else if (normalizedBase.startsWith('https://')) {
    uriPrefixCode = 0x04;
    strippedBase = normalizedBase.slice('https://'.length);
  } else if (normalizedBase.startsWith('http://')) {
    uriPrefixCode = 0x03;
    strippedBase = normalizedBase.slice('http://'.length);
  }

  const uriSuffix = `/tap?m=${NTAG21X_MIRROR_PLACEHOLDER}&t=${token}`;
  const fullUri = `${normalizedBase}${uriSuffix}`;
  const uriBodyAscii = `${strippedBase}${uriSuffix}`;
  const encoder = new TextEncoder();
  const uriBodyBytes = encoder.encode(uriBodyAscii);

  // NDEF URI Record:
  // Header: MB=1, ME=1, CF=0, SR=1, IL=0, TNF=0x01 (Well-Known) => 0xD1
  // Type Length: 0x01, Payload Length: 1 + uriBodyBytes.length, Type: 'U' (0x55), Payload: [uriPrefixCode, ...uriBodyBytes]
  const payloadLen = 1 + uriBodyBytes.length;
  if (payloadLen > 255) {
    throw new Error(`NDEF URI record payload too long for Short Record (${payloadLen} bytes)`);
  }

  const ndefRecord = new Uint8Array(4 + payloadLen);
  ndefRecord[0] = 0xd1;
  ndefRecord[1] = 0x01;
  ndefRecord[2] = payloadLen;
  ndefRecord[3] = 0x55; // 'U'
  ndefRecord[4] = uriPrefixCode;
  ndefRecord.set(uriBodyBytes, 5);

  // Type 2 Tag TLV wrapper: [0x03, len (1 or 3 bytes), ...ndefRecord, 0xFE (Terminator TLV)]
  const tlvHeader =
    ndefRecord.length < 0xff
      ? new Uint8Array([0x03, ndefRecord.length])
      : new Uint8Array([0x03, 0xff, (ndefRecord.length >> 8) & 0xff, ndefRecord.length & 0xff]);

  const totalTlvLen = tlvHeader.length + ndefRecord.length + 1; // +1 for 0xFE terminator
  if (totalTlvLen > spec.userMemoryBytes) {
    throw new Error(
      `NDEF TLV (${totalTlvLen} bytes) exceeds ${spec.chipType} user memory (${spec.userMemoryBytes} bytes)`,
    );
  }

  // Pad to 4-byte page boundary
  const paddedLen = Math.ceil(totalTlvLen / 4) * 4;
  const userBuffer = new Uint8Array(paddedLen);
  userBuffer.set(tlvHeader, 0);
  userBuffer.set(ndefRecord, tlvHeader.length);
  userBuffer[tlvHeader.length + ndefRecord.length] = 0xfe;

  // Locate exact byte offset of NTAG21X_MIRROR_PLACEHOLDER inside userBuffer (starts at page 0x04)
  const placeholderCharOffset = uriBodyAscii.indexOf(NTAG21X_MIRROR_PLACEHOLDER);
  if (placeholderCharOffset < 0) {
    throw new Error('Failed to locate ASCII mirror placeholder inside NDEF URI');
  }
  // 5 bytes inside ndefRecord before uriBodyBytes begins: [0xD1, 0x01, payloadLen, 0x55, uriPrefixCode]
  const absoluteByteOffset = tlvHeader.length + 5 + placeholderCharOffset;
  const mirrorPage = spec.firstUserPage + Math.floor(absoluteByteOffset / 4);
  const mirrorByte = absoluteByteOffset % 4;

  // Verify mirror end fits inside user memory (21 ASCII bytes: 14 UID + 'x' + 6 CTR)
  const mirrorEndByte = absoluteByteOffset + NTAG21X_MIRROR_PLACEHOLDER.length;
  if (mirrorEndByte > spec.userMemoryBytes) {
    throw new Error('Mirror range overflows tag user memory');
  }

  const userPages: Ntag21xPageWrite[] = [];
  for (let i = 0; i < paddedLen; i += 4) {
    userPages.push({
      page: spec.firstUserPage + i / 4,
      dataHex: bytesToHex(userBuffer.subarray(i, i + 4)),
    });
  }

  // Program PWD and PACK BEFORE enabling AUTH0 in CFG0 so the card never locks with an unknown password!
  const packPageBytes = new Uint8Array([pack[0], pack[1], 0x00, 0x00]);
  // CFG0: [MIRROR, RFUI=0x00, MIRROR_PAGE, AUTH0=0x04]
  // MIRROR byte: MIRROR_CONF=11b (UID+CTR -> 0xC0) | (mirrorByte << 4) | STRG_MOD_EN (0x04)
  const mirrorCfgByte = 0xc0 | ((mirrorByte & 0x03) << 4) | 0x04;
  const cfg0Bytes = new Uint8Array([mirrorCfgByte, 0x00, mirrorPage & 0xff, 0x04]);
  // ACCESS: PROT=0 (write-only password protection; tapping reads freely!), CFGLCK=0/1,
  // NFC_CNT_EN=1 (0x10), NFC_CNT_PWD_PROT=0, AUTHLIM=5 (0x05) => 0x15 (or 0x55 if permanent config lock)
  const accessByte0 = (params.lockConfigPermanently ? 0x40 : 0x00) | 0x10 | 0x05;
  const accessBytes = new Uint8Array([accessByte0, 0x00, 0x00, 0x00]);

  const configPages: Ntag21xPageWrite[] = [
    { page: spec.pwdPage, dataHex: bytesToHex(pwd) },
    { page: spec.packPage, dataHex: bytesToHex(packPageBytes) },
    { page: spec.accessPage, dataHex: bytesToHex(accessBytes) },
    { page: spec.cfg0Page, dataHex: bytesToHex(cfg0Bytes) },
  ];

  return {
    chipType: params.chipType,
    expectedUid: params.expectedUid ? normalizeCardUid(params.expectedUid) : undefined,
    ndefUri: fullUri,
    mirrorPage,
    mirrorByte,
    userPages,
    configPages,
    existingPwdHex: params.existingPwdHex,
  };
}

/**
 * Decode an NDEF URI record directly from raw NTAG 21x user memory bytes (page 0x04 onwards).
 * Used by both Android NfcA reader and ACR122U reader after reading raw tag pages.
 */
export function decodeNdefUriFromType2Memory(memory: Uint8Array): string | null {
  let idx = 0;
  while (idx < memory.length) {
    const tlvType = memory[idx++];
    if (tlvType === 0x00) continue; // NULL TLV
    if (tlvType === 0xfe) break; // Terminator TLV
    if (idx >= memory.length) break;

    let length = memory[idx++];
    if (length === 0xff) {
      if (idx + 1 >= memory.length) break;
      length = (memory[idx] << 8) | memory[idx + 1];
      idx += 2;
    }

    if (tlvType === 0x03) {
      // NDEF Message TLV
      const ndef = memory.subarray(idx, Math.min(idx + length, memory.length));
      if (ndef.length < 5) return null;
      const header = ndef[0];
      const sr = (header & 0x10) !== 0;
      const il = (header & 0x08) !== 0;
      const typeLen = ndef[1];
      let pos = 2;
      let payloadLen: number;
      if (sr) {
        payloadLen = ndef[pos++];
      } else {
        if (pos + 3 >= ndef.length) return null;
        payloadLen =
          ((ndef[pos] << 24) | (ndef[pos + 1] << 16) | (ndef[pos + 2] << 8) | ndef[pos + 3]) >>> 0;
        pos += 4;
      }
      const idLen = il ? ndef[pos++] : 0;
      const typeBytes = ndef.subarray(pos, pos + typeLen);
      pos += typeLen + idLen;
      if (typeLen === 1 && typeBytes[0] === 0x55 && pos < ndef.length) {
        const prefixCode = ndef[pos];
        const body = ndef.subarray(pos + 1, Math.min(pos + payloadLen, ndef.length));
        const prefixes: Record<number, string> = {
          0x00: '',
          0x01: 'http://www.',
          0x02: 'https://www.',
          0x03: 'http://',
          0x04: 'https://',
        };
        const prefix = prefixes[prefixCode] ?? '';
        return prefix + new TextDecoder().decode(body);
      }
      return null;
    }
    idx += length;
  }
  return null;
}

/**
 * Parse ANY NTAG 21x tap payload format into a normalized `{ uid, ctr, cardToken }` tuple:
 * - Hardware-mirrored NDEF URI: `https://.../tap?m=04A1B2C3D4E5F6x00002A&t=<token>`
 * - Explicit query URI:         `https://.../tap?u=04A1B2C3D4E5F6&c=00002A&t=<token>`
 * - Compact string:             `04A1B2C3D4E5F6:00002A:<token>`
 * - JSON string:                `{"uid":"04A1B2C3D4E5F6","ctr":42,"card_token":"..."}`
 */
/** Format a MIFARE Classic 1K tap as a compact deterministic payload (`M1:<UID>:<32-HEX-TOKEN>`). */
export function formatMifareTapPayload(uid: string, block4TokenHex: string): string {
  const cleanUid = normalizeCardUid(uid);
  const cleanToken = block4TokenHex.replace(/[:\s-]/g, '').toUpperCase();
  if (!/^[0-9A-F]{32}$/.test(cleanToken)) {
    throw new Error('MIFARE Classic Block 4 token must be exactly 16 bytes (32 hex chars)');
  }
  return `M1:${cleanUid}:${cleanToken}`;
}

/**
 * Parse ANY member card tap (MIFARE Classic 1K Block 4 OR NTAG 21x NDEF mirror) into a
 * normalized discriminated union for backend verification.
 */
export function parseMemberCardTapPayload(
  raw: string,
  extra?: {
    hardwareUid?: string;
    chipType?: MemberCardChipType;
    hardwareCounter?: number;
    cardUid?: string;
    block4TokenHex?: string;
  },
): ParsedMemberCardTap {
  if (extra?.cardUid && extra?.block4TokenHex) {
    const uid = normalizeCardUid(extra.cardUid);
    const tok = extra.block4TokenHex.replace(/[:\s-]/g, '').toUpperCase();
    if (!/^[0-9A-F]{32}$/.test(tok)) {
      throw new Error('MIFARE Classic Block 4 token must be exactly 16 bytes (32 hex chars)');
    }
    return {
      kind: 'MIFARE_CLASSIC_1K',
      uid,
      block4TokenHex: tok,
      chipType: 'MIFARE_CLASSIC_1K',
      hardwareUid: extra.hardwareUid ? normalizeCardUid(extra.hardwareUid) : uid,
      rawPayload: raw || formatMifareTapPayload(uid, tok),
    };
  }

  const trimmed = raw.trim();
  if (trimmed.toUpperCase().startsWith('M1:')) {
    const parts = trimmed.split(':');
    if (parts.length !== 3) {
      throw new Error('Invalid MIFARE Classic tap format (expected M1:<UID>:<32-HEX-TOKEN>)');
    }
    const uid = normalizeCardUid(parts[1]);
    const tok = parts[2].replace(/[:\s-]/g, '').toUpperCase();
    if (!/^[0-9A-F]{32}$/.test(tok)) {
      throw new Error('Invalid MIFARE Classic Block 4 token (expected 32 hex chars)');
    }
    return {
      kind: 'MIFARE_CLASSIC_1K',
      uid,
      block4TokenHex: tok,
      chipType: 'MIFARE_CLASSIC_1K',
      hardwareUid: extra?.hardwareUid ? normalizeCardUid(extra.hardwareUid) : undefined,
      rawPayload: trimmed,
    };
  }

  if (trimmed.startsWith('{')) {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    const rawChip = String(obj.chip_type ?? obj.chipType ?? '').toUpperCase();
    const rawB4 = String(obj.block4_token_hex ?? obj.block4TokenHex ?? '').trim();
    if (rawChip === 'MIFARE_CLASSIC_1K' || rawB4) {
      const uid = normalizeCardUid(String(obj.uid ?? obj.card_uid ?? ''));
      const tok = rawB4.replace(/[:\s-]/g, '').toUpperCase();
      if (!/^[0-9A-F]{32}$/.test(tok)) {
        throw new Error('Invalid MIFARE Classic Block 4 token (expected 32 hex chars)');
      }
      return {
        kind: 'MIFARE_CLASSIC_1K',
        uid,
        block4TokenHex: tok,
        chipType: 'MIFARE_CLASSIC_1K',
        hardwareUid: extra?.hardwareUid ? normalizeCardUid(extra.hardwareUid) : undefined,
        rawPayload: trimmed,
      };
    }
  }

  const ntagChip =
    extra?.chipType && extra.chipType !== 'MIFARE_CLASSIC_1K' ? extra.chipType : undefined;
  const parsed = parseNtag21xTapPayload(trimmed, {
    hardwareUid: extra?.hardwareUid,
    chipType: ntagChip,
    hardwareCounter: extra?.hardwareCounter,
  });
  return { kind: 'NTAG21X', ...parsed };
}

export function parseNtag21xTapPayload(
  raw: string,
  extra?: { hardwareUid?: string; chipType?: Ntag21xChipType; hardwareCounter?: number },
): ParsedNtag21xTap {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('Empty NTAG 21x tap payload');
  }

  let uid = '';
  let ctr: number | null = null;
  let cardToken = '';
  let hardwareUid = extra?.hardwareUid ? normalizeCardUid(extra.hardwareUid) : undefined;
  let chipType = extra?.chipType;

  if (trimmed.startsWith('{')) {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    uid = normalizeCardUid(String(obj.uid ?? ''));
    const rawCtr = obj.ctr ?? obj.counter;
    ctr =
      typeof rawCtr === 'number'
        ? rawCtr
        : typeof rawCtr === 'string'
          ? /^[0-9A-Fa-f]{6}$/.test(rawCtr) && /[A-Fa-f]/.test(rawCtr)
            ? parseInt(rawCtr, 16)
            : Number.isFinite(Number(rawCtr))
              ? Number(rawCtr)
              : parseInt(rawCtr, 16)
          : NaN;
    cardToken = String(obj.card_token ?? obj.cardToken ?? obj.t ?? '').trim();
    if (!hardwareUid && typeof obj.hardware_uid === 'string' && obj.hardware_uid.trim()) {
      hardwareUid = normalizeCardUid(obj.hardware_uid);
    }
    if (!chipType && typeof obj.chip_type === 'string') {
      const upper = obj.chip_type.toUpperCase();
      if (upper === 'NTAG213' || upper === 'NTAG215' || upper === 'NTAG216') {
        chipType = upper;
      }
    }
  } else if (trimmed.startsWith('http://') || trimmed.startsWith('https://') || trimmed.includes('?')) {
    const url = new URL(trimmed.startsWith('http') ? trimmed : `https://tap.local/${trimmed.replace(/^\/+/, '')}`);
    const mirror = url.searchParams.get('m');
    cardToken = (url.searchParams.get('t') ?? url.searchParams.get('token') ?? '').trim();

    if (mirror) {
      // Hardware UID+CTR ASCII mirror format: `<14-hex-UID>x<6-hex-CTR>`
      const match = /^([0-9A-Fa-f]{8,20})[xX]([0-9A-Fa-f]{6})$/.exec(mirror.trim());
      if (!match) {
        throw new Error(`Invalid NTAG 21x mirror parameter "m": "${mirror}"`);
      }
      uid = normalizeCardUid(match[1]);
      ctr = parseInt(match[2], 16);
    } else {
      const u = url.searchParams.get('u') ?? url.searchParams.get('uid');
      const c = url.searchParams.get('c') ?? url.searchParams.get('ctr');
      if (!u) throw new Error('Missing UID parameter ("m" or "u") in NTAG 21x tap URI');
      uid = normalizeCardUid(u);
      if (c != null) {
        ctr = /^[0-9A-Fa-f]{6}$/.test(c.trim()) ? parseInt(c.trim(), 16) : Number(c.trim());
      } else if (extra?.hardwareCounter !== undefined) {
        ctr = extra.hardwareCounter;
      }
    }
  } else {
    // Compact format: UID:HEX_CTR:CARD_TOKEN
    const parts = trimmed.split(':');
    if (parts.length !== 3) {
      throw new Error('Unrecognized NTAG 21x payload format (expected URI, JSON, or UID:CTR:TOKEN)');
    }
    uid = normalizeCardUid(parts[0]);
    ctr = parseInt(parts[1], 16);
    cardToken = parts[2].trim();
  }

  // Fallback to controller hardware counter if NDEF mirror wasn't populated (e.g. Web NFC write without raw NfcA config)
  if ((ctr === null || Number.isNaN(ctr)) && extra?.hardwareCounter !== undefined) {
    ctr = extra.hardwareCounter;
  }

  if (!uid) {
    throw new Error('NTAG 21x tap payload is missing card UID');
  }
  if (ctr === null || !Number.isInteger(ctr) || ctr < 0 || ctr > 0xffffff) {
    throw new Error(`Invalid NTAG 21x 24-bit counter value: ${String(ctr)}`);
  }
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(cardToken)) {
    throw new Error('NTAG 21x tap payload is missing a valid card token');
  }

  // If the card still has the literal unmirrored placeholder UID (00000000000000),
  // allow fallback ONLY if hardwareUid was read natively from ISO 14443-A anticollision
  // AND hardwareCounter > 0; otherwise reject!
  if (/^0+$/.test(uid)) {
    if (hardwareUid && extra?.hardwareCounter !== undefined && extra.hardwareCounter > 0) {
      uid = hardwareUid;
      ctr = extra.hardwareCounter;
    } else {
      throw new Error('Card UID mirror is uninitialized (all zeros) — re-provision this NTAG 21x card');
    }
  }

  return {
    uid,
    ctr,
    cardToken,
    hardwareUid,
    chipType,
    rawPayload: trimmed,
  };
}
