/**
 * Self-contained NTAG 213/215/216 NDEF ASCII Mirror Write Plan Builder & Tap Parser
 * for Supabase Edge Functions (Deno runtime, zero external dependencies).
 * Produces byte-for-byte identical output to `modules/members-program/src/ntag21x.ts`.
 */

import { normalizeCardUid } from './crypto.ts';

export type Ntag21xChipType = 'NTAG213' | 'NTAG215' | 'NTAG216';
export type MemberCardChipType = Ntag21xChipType | 'MIFARE_CLASSIC_1K';

export interface MifareBlock4WritePlan {
  chipType: 'MIFARE_CLASSIC_1K';
  expectedUid: string;
  sector: 1;
  block: 4;
  tokenHex: string;
}

export type ParsedMemberCardTap =
  | {
      kind: 'MIFARE_CLASSIC_1K';
      uid: string;
      block4TokenHex: string;
      chipType: 'MIFARE_CLASSIC_1K';
      hardwareUid?: string;
    }
  | ({ kind: 'NTAG21X' } & ParsedNtag21xTap);

export interface Ntag21xPageWrite {
  page: number;
  dataHex: string;
}

export interface Ntag21xWritePlan {
  chipType: Ntag21xChipType;
  expectedUid?: string;
  ndefUri: string;
  mirrorPage: number;
  mirrorByte: number;
  userPages: Ntag21xPageWrite[];
  configPages: Ntag21xPageWrite[];
  existingPwdHex?: string;
}

export interface ParsedNtag21xTap {
  uid: string;
  ctr: number;
  cardToken: string;
  hardwareUid?: string;
  chipType?: Ntag21xChipType;
}

const SPECS: Record<
  Ntag21xChipType,
  {
    firstUserPage: number;
    userMemoryBytes: number;
    cfg0Page: number;
    accessPage: number;
    pwdPage: number;
    packPage: number;
  }
> = {
  NTAG213: { firstUserPage: 0x04, userMemoryBytes: 144, cfg0Page: 0x29, accessPage: 0x2a, pwdPage: 0x2b, packPage: 0x2c },
  NTAG215: { firstUserPage: 0x04, userMemoryBytes: 504, cfg0Page: 0x83, accessPage: 0x84, pwdPage: 0x85, packPage: 0x86 },
  NTAG216: { firstUserPage: 0x04, userMemoryBytes: 888, cfg0Page: 0xe3, accessPage: 0xe4, pwdPage: 0xe5, packPage: 0xe6 },
};

const PLACEHOLDER = '00000000000000x000000';

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0').toUpperCase();
  return out;
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.replace(/\s+/g, '');
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function buildNtag21xWritePlan(params: {
  chipType: Ntag21xChipType;
  tapBaseUrl: string;
  cardToken: string;
  pwdHex: string;
  packHex: string;
  expectedUid?: string;
  existingPwdHex?: string;
  lockConfigPermanently?: boolean;
}): Ntag21xWritePlan {
  const spec = SPECS[params.chipType];
  const pwd = hexToBytes(params.pwdHex);
  const pack = hexToBytes(params.packHex);
  const token = params.cardToken.trim();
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

  const uriSuffix = `/tap?m=${PLACEHOLDER}&t=${token}`;
  const fullUri = `${normalizedBase}${uriSuffix}`;
  const uriBodyAscii = `${strippedBase}${uriSuffix}`;
  const uriBodyBytes = new TextEncoder().encode(uriBodyAscii);
  const payloadLen = 1 + uriBodyBytes.length;

  const ndefRecord = new Uint8Array(4 + payloadLen);
  ndefRecord[0] = 0xd1;
  ndefRecord[1] = 0x01;
  ndefRecord[2] = payloadLen;
  ndefRecord[3] = 0x55;
  ndefRecord[4] = uriPrefixCode;
  ndefRecord.set(uriBodyBytes, 5);

  const tlvHeader =
    ndefRecord.length < 0xff
      ? new Uint8Array([0x03, ndefRecord.length])
      : new Uint8Array([0x03, 0xff, (ndefRecord.length >> 8) & 0xff, ndefRecord.length & 0xff]);
  const totalTlvLen = tlvHeader.length + ndefRecord.length + 1;
  if (totalTlvLen > spec.userMemoryBytes) {
    throw new Error(`NDEF TLV (${totalTlvLen} bytes) exceeds ${params.chipType} capacity`);
  }

  const paddedLen = Math.ceil(totalTlvLen / 4) * 4;
  const userBuffer = new Uint8Array(paddedLen);
  userBuffer.set(tlvHeader, 0);
  userBuffer.set(ndefRecord, tlvHeader.length);
  userBuffer[tlvHeader.length + ndefRecord.length] = 0xfe;

  const placeholderOffset = uriBodyAscii.indexOf(PLACEHOLDER);
  const absOffset = tlvHeader.length + 5 + placeholderOffset;
  const mirrorPage = spec.firstUserPage + Math.floor(absOffset / 4);
  const mirrorByte = absOffset % 4;

  const userPages: Ntag21xPageWrite[] = [];
  for (let i = 0; i < paddedLen; i += 4) {
    userPages.push({
      page: spec.firstUserPage + i / 4,
      dataHex: bytesToHex(userBuffer.subarray(i, i + 4)),
    });
  }

  const mirrorCfgByte = 0xc0 | ((mirrorByte & 0x03) << 4) | 0x04;
  const cfg0Bytes = new Uint8Array([mirrorCfgByte, 0x00, mirrorPage & 0xff, 0x04]);
  const accessByte0 = (params.lockConfigPermanently ? 0x40 : 0x00) | 0x10 | 0x05;
  const accessBytes = new Uint8Array([accessByte0, 0x00, 0x00, 0x00]);
  const packPageBytes = new Uint8Array([pack[0], pack[1], 0x00, 0x00]);

  return {
    chipType: params.chipType,
    expectedUid: params.expectedUid ? normalizeCardUid(params.expectedUid) : undefined,
    ndefUri: fullUri,
    mirrorPage,
    mirrorByte,
    userPages,
    configPages: [
      { page: spec.pwdPage, dataHex: bytesToHex(pwd) },
      { page: spec.packPage, dataHex: bytesToHex(packPageBytes) },
      { page: spec.accessPage, dataHex: bytesToHex(accessBytes) },
      { page: spec.cfg0Page, dataHex: bytesToHex(cfg0Bytes) },
    ],
    existingPwdHex: params.existingPwdHex,
  };
}

export function parseMemberCardTapPayload(
  raw: string,
  extra?: {
    hardwareUid?: string;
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
      };
    }
  }

  const parsed = parseNtag21xTapPayload(trimmed, {
    hardwareUid: extra?.hardwareUid,
    hardwareCounter: extra?.hardwareCounter,
  });
  return { kind: 'NTAG21X', ...parsed };
}

export function parseNtag21xTapPayload(
  raw: string,
  extra?: { hardwareUid?: string; hardwareCounter?: number },
): ParsedNtag21xTap {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('Empty NTAG 21x tap payload');

  let uid = '';
  let ctr: number | null = null;
  let cardToken = '';
  let hardwareUid = extra?.hardwareUid ? normalizeCardUid(extra.hardwareUid) : undefined;

  if (trimmed.startsWith('{')) {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    uid = normalizeCardUid(String(obj.uid ?? ''));
    const rawCtr = obj.ctr ?? obj.counter;
    ctr = typeof rawCtr === 'number' ? rawCtr : parseInt(String(rawCtr), 10);
    cardToken = String(obj.card_token ?? obj.cardToken ?? obj.t ?? '').trim();
    if (!hardwareUid && typeof obj.hardware_uid === 'string' && obj.hardware_uid.trim()) {
      hardwareUid = normalizeCardUid(obj.hardware_uid);
    }
  } else if (trimmed.startsWith('http://') || trimmed.startsWith('https://') || trimmed.includes('?')) {
    const url = new URL(trimmed.startsWith('http') ? trimmed : `https://tap.local/${trimmed.replace(/^\/+/, '')}`);
    const mirror = url.searchParams.get('m');
    cardToken = (url.searchParams.get('t') ?? url.searchParams.get('token') ?? '').trim();
    if (mirror) {
      const m = /^([0-9A-Fa-f]{8,20})[xX]([0-9A-Fa-f]{6})$/.exec(mirror.trim());
      if (!m) throw new Error(`Invalid NTAG 21x mirror parameter "m": "${mirror}"`);
      uid = normalizeCardUid(m[1]);
      ctr = parseInt(m[2], 16);
    } else {
      const u = url.searchParams.get('u') ?? url.searchParams.get('uid');
      const c = url.searchParams.get('c') ?? url.searchParams.get('ctr');
      if (!u) throw new Error('Missing UID parameter in tap URI');
      uid = normalizeCardUid(u);
      if (c != null) ctr = /^[0-9A-Fa-f]{6}$/.test(c.trim()) ? parseInt(c.trim(), 16) : Number(c.trim());
    }
  } else {
    const parts = trimmed.split(':');
    if (parts.length !== 3) throw new Error('Unrecognized NTAG 21x payload format');
    uid = normalizeCardUid(parts[0]);
    ctr = parseInt(parts[1], 16);
    cardToken = parts[2].trim();
  }

  if ((ctr === null || Number.isNaN(ctr)) && extra?.hardwareCounter !== undefined) {
    ctr = extra.hardwareCounter;
  }
  if (/^0+$/.test(uid)) {
    if (hardwareUid && extra?.hardwareCounter !== undefined && extra.hardwareCounter > 0) {
      uid = hardwareUid;
      ctr = extra.hardwareCounter;
    } else {
      throw new Error('Card UID mirror is uninitialized (all zeros)');
    }
  }
  if (ctr === null || !Number.isInteger(ctr) || ctr < 0 || ctr > 0xffffff) {
    throw new Error(`Invalid 24-bit counter: ${String(ctr)}`);
  }
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(cardToken)) {
    throw new Error('Missing or invalid NTAG 21x card binding token');
  }

  return { uid, ctr, cardToken, hardwareUid };
}
