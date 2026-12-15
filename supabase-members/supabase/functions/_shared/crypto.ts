/**
 * Pure Web Crypto (Deno + Node 20/24 compatible) NTAG 21x HMAC, PWD/PACK, and PIN crypto.
 * Uses identical derivation strings to `infra/members-program/src/lib/ntag21x.ts` so
 * physical cards work identically across Supabase or AWS deployments.
 */

const encoder = new TextEncoder();

function toHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0').toUpperCase();
  }
  return out;
}

function fromHex(hex: string): Uint8Array {
  const clean = hex.trim();
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function toBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

/** Constant-time byte array comparison to prevent timing side-channels. */
export function constantTimeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export function safeEqualStrings(expected: string, actual: string): boolean {
  if (!expected || !actual) return false;
  return constantTimeEqualBytes(encoder.encode(expected), encoder.encode(actual));
}

async function hmacSha256(secret: string, message: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(message));
  return new Uint8Array(sig);
}

/** Normalize 4-, 7-, or 10-byte NFC UID to uppercase hex without separators. */
export function normalizeCardUid(raw: string): string {
  const cleaned = raw.replace(/[:\s-]/g, '').toUpperCase();
  if (!/^[0-9A-F]{8}$|^[0-9A-F]{14}$|^[0-9A-F]{20}$/.test(cleaned)) {
    throw new Error(`Invalid NTAG 21x UID format: "${raw}"`);
  }
  return cleaned;
}

/** Per-card HMAC-SHA256 binding token (32 URL-safe chars = 192 bits) stored in NDEF. */
export async function deriveCardToken(
  masterKey: string,
  cardUid: string,
  keyId: string,
  memberId: string,
): Promise<string> {
  if (!masterKey || masterKey.length < 16) {
    throw new Error('NTAG21X_HMAC_MASTER_KEY secret is not configured');
  }
  const uid = normalizeCardUid(cardUid);
  const digest = await hmacSha256(masterKey, `CARD_TOKEN:${uid}:${keyId}:${memberId}`);
  return toBase64Url(digest).slice(0, 32);
}

/** Per-card NTAG 21x 32-bit PWD (8 hex) + 16-bit PACK (4 hex) for hardware write protection. */
export async function deriveCardPassword(
  masterKey: string,
  cardUid: string,
): Promise<{ pwdHex: string; packHex: string }> {
  if (!masterKey || masterKey.length < 16) {
    throw new Error('NTAG21X_HMAC_MASTER_KEY secret is not configured');
  }
  const uid = normalizeCardUid(cardUid);
  const digest = await hmacSha256(masterKey, `NTAG21X_PWD:${uid}`);
  return {
    pwdHex: toHex(digest.subarray(0, 4)),
    packHex: toHex(digest.subarray(4, 6)),
  };
}

/**
 * Derive a deterministic 16-byte (32 uppercase hex chars) cryptographic member token
 * stored in MIFARE Classic 1K (M1) Sector 1, Block 4.
 * Byte-for-byte identical to `infra/members-program/src/lib/ntag21x.ts`.
 */
export async function deriveMifareBlock4TokenHex(
  masterKey: string,
  cardUid: string,
  keyId: string,
  memberId: string,
): Promise<string> {
  if (!masterKey || masterKey.length < 16) {
    throw new Error('NTAG21X_HMAC_MASTER_KEY secret is not configured');
  }
  const uid = normalizeCardUid(cardUid);
  const digest = await hmacSha256(masterKey, `MIFARE_M1_B4:${uid}:${keyId}:${memberId}`);
  return toHex(digest.subarray(0, 16));
}

export async function sha256Hex(raw: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(raw));
  return toHex(new Uint8Array(digest));
}

export async function verifyMifareBlock4Token(
  masterKey: string,
  cardUid: string,
  keyId: string,
  memberId: string,
  presentedTokenHex: string,
  storedTokenHash?: string | null,
): Promise<boolean> {
  try {
    const clean = presentedTokenHex.replace(/[:\s-]/g, '').toUpperCase();
    if (!/^[0-9A-F]{32}$/.test(clean)) return false;
    const expected = await deriveMifareBlock4TokenHex(masterKey, cardUid, keyId, memberId);
    if (!safeEqualStrings(expected, clean)) return false;
    if (storedTokenHash) {
      const hash = await sha256Hex(clean);
      return safeEqualStrings(storedTokenHash.toUpperCase(), hash);
    }
    return true;
  } catch {
    return false;
  }
}

export async function verifyCardToken(
  masterKey: string,
  cardUid: string,
  keyId: string,
  memberId: string,
  presentedToken: string,
): Promise<boolean> {
  try {
    const expected = await deriveCardToken(masterKey, cardUid, keyId, memberId);
    return safeEqualStrings(expected, presentedToken.trim());
  } catch {
    return false;
  }
}

/** Salted PBKDF2-SHA256 (100,000 iterations) Member PIN hash using Web Crypto. */
export async function hashMemberPin(pin: string): Promise<string> {
  if (!/^\d{4,6}$/.test(pin)) {
    throw new Error('Member PIN must be 4 to 6 digits');
  }
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const baseKey = await crypto.subtle.importKey('raw', encoder.encode(pin), 'PBKDF2', false, [
    'deriveBits',
  ]);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: 100_000, hash: 'SHA-256' },
    baseKey,
    256,
  );
  return `pbkdf2$${toHex(salt)}$${toHex(new Uint8Array(bits))}`;
}

export async function verifyMemberPin(pin: string, storedHash?: string | null): Promise<boolean> {
  if (!storedHash) return false;
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'pbkdf2') return false;
  const [, saltHex, expectedHex] = parts;
  try {
    const salt = fromHex(saltHex);
    const expected = fromHex(expectedHex);
    const baseKey = await crypto.subtle.importKey('raw', encoder.encode(pin), 'PBKDF2', false, [
      'deriveBits',
    ]);
    const bits = await crypto.subtle.deriveBits(
      { name: 'PBKDF2', salt: salt as BufferSource, iterations: 100_000, hash: 'SHA-256' },
      baseKey,
      256,
    );
    return constantTimeEqualBytes(new Uint8Array(bits), expected);
  } catch {
    return false;
  }
}

export function validateOriginalitySignatureHex(sigHex?: string): string | undefined {
  if (!sigHex) return undefined;
  const clean = sigHex.replace(/[:\s-]/g, '').toUpperCase();
  if (!/^[0-9A-F]{64}$/.test(clean)) {
    throw new Error('originality_sig_hex must be exactly 32 bytes (64 hex chars)');
  }
  return clean;
}

async function deriveAesKeyFromMaster(masterKey: string): Promise<CryptoKey> {
  if (!masterKey || masterKey.length < 16) {
    throw new Error('NTAG21X_HMAC_MASTER_KEY secret is not configured');
  }
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(`MEMBER_REG_PWD:${masterKey}`));
  return crypto.subtle.importKey('raw', digest, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

/** Encrypts a pending applicant's chosen password at rest until POS staff approves or rejects. */
export async function encryptPendingPassword(masterKey: string, plaintext: string): Promise<string> {
  const key = await deriveAesKeyFromMaster(masterKey);
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    encoder.encode(plaintext),
  );
  return `aesgcm$${toHex(iv)}$${toHex(new Uint8Array(ct))}`;
}

/** Decrypts a pending applicant's password during POS staff approval (wiped to NULL immediately after). */
export async function decryptPendingPassword(masterKey: string, stored: string): Promise<string> {
  const parts = stored.split('$');
  if (parts.length !== 3 || parts[0] !== 'aesgcm') {
    throw new Error('Invalid encrypted password format');
  }
  const key = await deriveAesKeyFromMaster(masterKey);
  const iv = fromHex(parts[1]);
  const ct = fromHex(parts[2]);
  const pt = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: iv as BufferSource },
    key,
    ct as BufferSource,
  );
  return new TextDecoder().decode(pt);
}
