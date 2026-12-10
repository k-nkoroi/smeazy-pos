import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import {
  buildNtag21xWritePlan,
  normalizeCardUid,
  parseNtag21xTapPayload,
  type Ntag21xChipType,
  type Ntag21xWritePlan,
  type ParsedNtag21xTap,
} from '../../../../modules/members-program/src/ntag21x.ts';

export { buildNtag21xWritePlan, normalizeCardUid, parseNtag21xTapPayload };
export type { Ntag21xChipType, Ntag21xWritePlan, ParsedNtag21xTap };

/**
 * Derive a deterministic per-card HMAC-SHA256 binding token (32 URL-safe chars = 192 bits).
 * Stored in write-protected NTAG 21x NDEF memory locked with per-card 32-bit PWD/PACK.
 * Never reveals the SSM master key, and blocks forged UID-only clone attempts.
 */
export function deriveCardToken(
  masterKey: string,
  cardUid: string,
  keyId: string,
  memberId: string,
): string {
  if (!masterKey || masterKey.length < 16) {
    throw new Error('NTAG 21x HMAC master key is not configured in SSM Parameter Store');
  }
  const uid = normalizeCardUid(cardUid);
  const digest = createHmac('sha256', masterKey)
    .update(`CARD_TOKEN:${uid}:${keyId}:${memberId}`)
    .digest('base64url');
  return digest.slice(0, 32);
}

/**
 * Derive per-card NTAG 21x 32-bit PWD (8 hex chars) and 16-bit PACK (4 hex chars)
 * from the SSM master key + card UID so every physical card has a unique write password.
 */
export function deriveCardPassword(
  masterKey: string,
  cardUid: string,
): { pwdHex: string; packHex: string } {
  if (!masterKey || masterKey.length < 16) {
    throw new Error('NTAG 21x HMAC master key is not configured in SSM Parameter Store');
  }
  const uid = normalizeCardUid(cardUid);
  const digest = createHmac('sha256', masterKey)
    .update(`NTAG21X_PWD:${uid}`)
    .digest();
  const pwdHex = digest.subarray(0, 4).toString('hex').toUpperCase();
  const packHex = digest.subarray(4, 6).toString('hex').toUpperCase();
  return { pwdHex, packHex };
}

/** Constant-time HMAC verification of a tapped NTAG 21x card's binding token. */
export function verifyCardToken(
  masterKey: string,
  cardUid: string,
  keyId: string,
  memberId: string,
  presentedToken: string,
): boolean {
  try {
    const expected = deriveCardToken(masterKey, cardUid, keyId, memberId);
    const a = Buffer.from(expected, 'utf8');
    const b = Buffer.from(presentedToken.trim(), 'utf8');
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

/** Constant-time string comparison (for webhook path tokens, etc.). */
export function safeEqualStrings(expected: string, actual: string): boolean {
  if (!expected || !actual) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** Validate optional 32-byte (64 hex char) NXP ECC Originality Signature read via READ_SIG (0x3C). */
export function validateOriginalitySignatureHex(sigHex?: string): string | undefined {
  if (!sigHex) return undefined;
  const clean = sigHex.replace(/[:\s-]/g, '').toUpperCase();
  if (!/^[0-9A-F]{64}$/.test(clean)) {
    throw new Error('originality_sig_hex must be exactly 32 bytes (64 hex chars)');
  }
  return clean;
}

/** Hash a 4-6 digit member PIN with random 16-byte salt using Node built-in scrypt. */
export function hashMemberPin(pin: string): string {
  if (!/^\d{4,6}$/.test(pin)) {
    throw new Error('Member PIN must be 4 to 6 digits');
  }
  const salt = randomBytes(16).toString('hex');
  const derived = scryptSync(pin, salt, 32).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

/** Constant-time PIN verification against a stored `scrypt$salt$hash` string. */
export function verifyMemberPin(pin: string, storedHash?: string): boolean {
  if (!storedHash) return false;
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, expectedHex] = parts;
  try {
    const derived = scryptSync(pin, salt, 32);
    const expected = Buffer.from(expectedHex, 'hex');
    if (derived.length !== expected.length) return false;
    return timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}
