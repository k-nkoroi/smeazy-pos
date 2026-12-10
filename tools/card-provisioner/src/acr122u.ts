/**
 * ACS ACR122U PC/SC ISO 14443-3A APDU Builder & NTAG 213/215/216 Emulator.
 *
 * Translates any `Ntag21xWritePlan` (identical to the one executed natively by
 * `SmeazyNfcBridge.kt` on Android smartphones) into ACS ACR122U PN532 InCommunicateThru
 * (`FF 00 00 00 <Lc> D4 42 ...`) APDU frames for desktop front-desk desks using ACR122U.
 */

import {
  NTAG21X_SPECS,
  decodeNdefUriFromType2Memory,
  identifyNtag21xFromVersion,
  normalizeCardUid,
  type Ntag21xChipType,
  type Ntag21xWritePlan,
} from '../../../modules/members-program/src/ntag21x.ts';

export interface Acr122uApduStep {
  label: string;
  apdu: Buffer;
}

/** PC/SC Get Data — reads the 7-byte ISO 14443-A UID. */
export function buildReadUidApdu(): Buffer {
  return Buffer.from([0xff, 0xca, 0x00, 0x00, 0x00]);
}

/** Wrap a raw NTAG 21x command in PN532 InCommunicateThru (`D4 42`) for ACR122U. */
export function wrapPn532InCommunicateThru(ntagCmd: Buffer): Buffer {
  const header = Buffer.from([0xff, 0x00, 0x00, 0x00, ntagCmd.length + 2, 0xd4, 0x42]);
  return Buffer.concat([header, ntagCmd]);
}

/** NTAG 21x GET_VERSION (`0x60`) via ACR122U. */
export function buildGetVersionApdu(): Buffer {
  return wrapPn532InCommunicateThru(Buffer.from([0x60]));
}

/** NTAG 21x READ_SIG (`0x3C 0x00`) — 32-byte NXP ECC Originality Signature. */
export function buildReadSigApdu(): Buffer {
  return wrapPn532InCommunicateThru(Buffer.from([0x3c, 0x00]));
}

/** NTAG 21x READ_CNT (`0x39 0x02`) — 24-bit monotonic NFC Read Counter. */
export function buildReadCounterApdu(): Buffer {
  return wrapPn532InCommunicateThru(Buffer.from([0x39, 0x02]));
}

/** NTAG 21x PWD_AUTH (`0x1B <4-byte PWD>`) via ACR122U. */
export function buildPwdAuthApdu(pwdHex: string): Buffer {
  const pwd = Buffer.from(pwdHex.trim(), 'hex');
  if (pwd.length !== 4) throw new Error('NTAG 21x PWD must be 4 bytes');
  return wrapPn532InCommunicateThru(Buffer.concat([Buffer.from([0x1b]), pwd]));
}

/** NTAG 21x WRITE (`0xA2 <page> <4 bytes>`) via ACR122U. */
export function buildWritePageApdu(page: number, dataHex: string): Buffer {
  const data = Buffer.from(dataHex.trim(), 'hex');
  if (data.length !== 4) throw new Error(`Page 0x${page.toString(16)} requires 4 bytes`);
  return wrapPn532InCommunicateThru(Buffer.concat([Buffer.from([0xa2, page & 0xff]), data]));
}

/** Build the ordered sequence of ACR122U APDUs to provision an NTAG 21x card. */
export function buildAcr122uProvisionApdus(plan: Ntag21xWritePlan): Acr122uApduStep[] {
  const steps: Acr122uApduStep[] = [];
  if (plan.existingPwdHex) {
    steps.push({
      label: 'PWD_AUTH (unlock existing card)',
      apdu: buildPwdAuthApdu(plan.existingPwdHex),
    });
  }
  for (const p of plan.userPages) {
    steps.push({
      label: `WRITE user page 0x${p.page.toString(16).padStart(2, '0')}`,
      apdu: buildWritePageApdu(p.page, p.dataHex),
    });
  }
  for (const c of plan.configPages) {
    steps.push({
      label: `WRITE config page 0x${c.page.toString(16).padStart(2, '0')}`,
      apdu: buildWritePageApdu(c.page, c.dataHex),
    });
  }
  return steps;
}

/**
 * Software simulator of a physical NXP NTAG 213 / 215 / 216 chip!
 * Enforces real page memory, PWD/AUTH0 write protection, hardware 24-bit NFC_CNT
 * auto-increment on every tap, and live UID+CTR ASCII mirroring into user pages!
 */
export class SimulatedNtag21xTag {
  readonly uid: string;
  readonly chipType: Ntag21xChipType;
  readonly originalitySigHex: string;
  private readonly pages: Uint8Array[];
  private nfcCounter = 0;
  private authenticated = false;

  constructor(uid: string, chipType: Ntag21xChipType = 'NTAG215') {
    this.uid = normalizeCardUid(uid);
    this.chipType = chipType;
    this.originalitySigHex = 'A5'.repeat(32);
    const spec = NTAG21X_SPECS[chipType];
    this.pages = Array.from({ length: spec.totalPages }, () => new Uint8Array(4));
    // Factory defaults: AUTH0 = 0xFF (no password protection yet), PWD = FF FF FF FF
    this.pages[spec.cfg0Page] = new Uint8Array([0x04, 0x00, 0x00, 0xff]);
    this.pages[spec.accessPage] = new Uint8Array([0x00, 0x00, 0x00, 0x00]);
    this.pages[spec.pwdPage] = new Uint8Array([0xff, 0xff, 0xff, 0xff]);
    this.pages[spec.packPage] = new Uint8Array([0x00, 0x00, 0x00, 0x00]);
  }

  getVersionBytes(): Uint8Array {
    const storage = NTAG21X_SPECS[this.chipType].storageSizeByte;
    return new Uint8Array([0x00, 0x04, 0x04, 0x02, 0x01, 0x00, storage, 0x03]);
  }

  authenticate(pwdHex: string): boolean {
    const spec = NTAG21X_SPECS[this.chipType];
    const supplied = Buffer.from(pwdHex, 'hex');
    const actual = Buffer.from(this.pages[spec.pwdPage]);
    this.authenticated = supplied.equals(actual);
    return this.authenticated;
  }

  writePage(page: number, dataHex: string): void {
    const spec = NTAG21X_SPECS[this.chipType];
    const auth0 = this.pages[spec.cfg0Page][3];
    if (page >= auth0 && !this.authenticated) {
      throw new Error(`Page 0x${page.toString(16)} is PWD-protected (AUTH0=0x${auth0.toString(16)})`);
    }
    const bytes = Buffer.from(dataHex, 'hex');
    if (bytes.length !== 4) throw new Error('Expected 4 bytes');
    this.pages[page] = new Uint8Array(bytes);
  }

  applyWritePlan(plan: Ntag21xWritePlan): void {
    if (plan.existingPwdHex) {
      this.authenticate(plan.existingPwdHex);
    }
    for (const u of plan.userPages) this.writePage(u.page, u.dataHex);
    for (const c of plan.configPages) this.writePage(c.page, c.dataHex);
    // Reset volatile auth state after RF field drop
    this.authenticated = false;
  }

  /** Simulates a physical RF tap: increments 24-bit NFC_CNT (if NFC_CNT_EN=1) and renders hardware ASCII mirror! */
  tap(): { uid: string; chipType: Ntag21xChipType; counter: number; ndefUri: string | null } {
    const spec = NTAG21X_SPECS[this.chipType];
    const cfg0 = this.pages[spec.cfg0Page];
    const access = this.pages[spec.accessPage];

    const cntEnabled = (access[0] & 0x10) !== 0;
    if (cntEnabled) {
      this.nfcCounter = (this.nfcCounter + 1) & 0xffffff;
    }

    // Flatten user pages (0x04..lastUserPage) into a snapshot buffer
    const userPageCount = spec.lastUserPage - spec.firstUserPage + 1;
    const mem = new Uint8Array(userPageCount * 4);
    for (let i = 0; i < userPageCount; i++) {
      mem.set(this.pages[spec.firstUserPage + i], i * 4);
    }

    // Apply NTAG 21x hardware UID+CTR ASCII mirror if MIRROR_CONF == 11b
    const mirrorConf = (cfg0[0] >> 6) & 0x03;
    const mirrorByte = (cfg0[0] >> 4) & 0x03;
    const mirrorPage = cfg0[2];
    if (mirrorConf === 0x03 && mirrorPage >= spec.firstUserPage) {
      const mirrorAscii = `${this.uid}x${this.nfcCounter.toString(16).toUpperCase().padStart(6, '0')}`;
      const mirrorBytes = new TextEncoder().encode(mirrorAscii);
      const offset = (mirrorPage - spec.firstUserPage) * 4 + mirrorByte;
      mem.set(mirrorBytes, offset);
    }

    const detected = identifyNtag21xFromVersion(this.getVersionBytes()) ?? this.chipType;
    return {
      uid: this.uid,
      chipType: detected,
      counter: this.nfcCounter,
      ndefUri: decodeNdefUriFromType2Memory(mem),
    };
  }
}
