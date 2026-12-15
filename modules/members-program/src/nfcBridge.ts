/**
 * Built-In Smartphone NFC Reader/Writer Bridge for SMEazy POS.
 *
 * Allows ANY NFC-enabled Android smartphone with SMEazy POS installed (Tauri Android APK)
 * or Android Chrome PWA (Web NFC) to read AND write/provision NTAG 213/215/216 member cards
 * directly — zero external ACR122U hardware required!
 *
 * Transport priority:
 * 1. `android-tauri`: Native Android `NfcA` bridge (`window.SmeazyAndroidNfc`) wired in
 *    `MainActivity.kt` + `SmeazyNfcBridge.kt`. Supports full raw NTAG 21x reads
 *    (UID, GET_VERSION, READ_CNT, READ_SIG, NDEF) AND full hardware writes
 *    (NDEF TLV + UID/Counter ASCII mirror + 32-bit PWD/PACK + AUTH0 write-protection).
 * 2. `web-nfc`: Browser Web NFC API (`window.NDEFReader`) on Android Chrome — supports
 *    reading UID + NDEF URI mirror and writing NDEF URI records.
 * 3. `manual`: Fallback for non-NFC desktops (supports manual / USB keyboard-wedge input).
 */

import {
  type MemberCardChipType,
  type MifareBlock4WritePlan,
  type Ntag21xChipType,
  type Ntag21xWritePlan,
  type ParsedNtag21xTap,
  formatMifareTapPayload,
  normalizeCardUid,
  parseNtag21xTapPayload,
} from './ntag21x.ts';

export type NfcBridgeDriver = 'pn532-serial' | 'android-tauri' | 'web-nfc' | 'manual';

export interface SerialPortSummary {
  port_name: string;
  vid?: number | null;
  pid?: number | null;
  product?: string | null;
  manufacturer?: string | null;
  is_ch340: boolean;
}

export interface Pn532ReaderStatus {
  connected: boolean;
  port: string | null;
  manual_override: string | null;
  firmware: string | null;
  vid: number | null;
  pid: number | null;
  available_ports: SerialPortSummary[];
  error: string | null;
}

export interface NfcCapabilities {
  driver: NfcBridgeDriver;
  supported: boolean;
  enabled: boolean;
  canReadRawNtag21x: boolean;
  canReadWriteMifareClassic: boolean;
  canWriteHardwareMirrorAndPwd: boolean;
  canWriteNdef: boolean;
  port?: string | null;
  firmware?: string | null;
  reason?: string;
}

export interface NfcCardReadEvent {
  driver: NfcBridgeDriver;
  /** Hardware UID (4-byte MIFARE Classic 1K or 7-byte NTAG 21x, uppercase hex). */
  uid: string;
  sak?: number;
  chipType?: MemberCardChipType;
  /** 16-byte Sector 1, Block 4 cryptographic token (32 uppercase hex chars) for MIFARE Classic 1K. */
  block4TokenHex?: string | null;
  /** True when a freshly tapped MIFARE Classic 1K Block 4 (or NTAG card) is blank/unprovisioned. */
  isBlank?: boolean;
  /** Diagnostic label of the MIFARE key that authenticated Block 4 (e.g. `Key A (FF..FF)`). */
  authKeyUsed?: string | null;
  /** Compact `M1:<UID>:<TOKEN>` tap string when a provisioned MIFARE Classic 1K card is read. */
  mifareTapPayload?: string | null;
  /** Connected COM port when read via USB-Serial PN532. */
  port?: string;
  /** 24-bit hardware NFC_CNT read directly via READ_CNT (0x39 0x02) on NTAG 21x. */
  hardwareCounter?: number;
  /** 32-byte NXP ECC Originality Signature read via READ_SIG (0x3C 0x00) on native Android. */
  originalitySigHex?: string;
  /** Decoded NDEF URI from the tag (null if blank/unprovisioned or MIFARE Classic 1K). */
  ndefUri?: string | null;
  /** Parsed NTAG 21x loyalty tap payload if an NTAG 21x card is tapped. */
  parsedTap?: ParsedNtag21xTap;
}

export interface NfcCardWriteResult {
  driver: NfcBridgeDriver;
  ok: boolean;
  uid: string;
  chipType?: MemberCardChipType;
  blockWritten?: number;
  block4TokenHex?: string;
  authKeyUsed?: string;
  port?: string;
  verified?: boolean;
  hardwareCounter?: number;
  originalitySigHex?: string;
  verifiedUri?: string | null;
  hardwareMirrorLocked: boolean;
  message: string;
}

/** Shape exposed by Kotlin `SmeazyNfcBridge` via `WebView.addJavascriptInterface`. */
interface AndroidNfcJsInterface {
  getCapabilitiesJson(): string;
  startRead(requestId: string): void;
  startWrite(requestId: string, writePlanJson: string): void;
  cancel(): void;
}

interface WebNfcNdefRecord {
  recordType: string;
  mediaType?: string;
  data?: DataView;
}

interface WebNfcReadingEvent extends Event {
  serialNumber?: string;
  message: { records: WebNfcNdefRecord[] };
}

interface WebNfcReader {
  scan(options?: { signal?: AbortSignal }): Promise<void>;
  write(
    message: { records: Array<{ recordType: string; data: string }> },
    options?: { signal?: AbortSignal; overwrite?: boolean },
  ): Promise<void>;
  addEventListener(type: 'reading', listener: (ev: WebNfcReadingEvent) => void): void;
  addEventListener(type: 'readingerror', listener: (ev: Event) => void): void;
}

declare global {
  interface Window {
    SmeazyAndroidNfc?: AndroidNfcJsInterface;
    NDEFReader?: new () => WebNfcReader;
    __TAURI_INTERNALS__?: {
      invoke?: <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
    };
  }
}

const PN532_PORT_OVERRIDE_KEY = 'smeazy_pn532_com_port';

type TauriInvokeFn = <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
let customTauriInvoke: TauriInvokeFn | null = null;

/** Optionally inject `@tauri-apps/api/core` `invoke` from the frontend entry point. */
export function registerTauriInvoke(fn: TauriInvokeFn): void {
  customTauriInvoke = fn;
}

function getTauriInvoke(): TauriInvokeFn | null {
  if (customTauriInvoke) return customTauriInvoke;
  if (typeof window !== 'undefined' && typeof window.__TAURI_INTERNALS__?.invoke === 'function') {
    return window.__TAURI_INTERNALS__.invoke.bind(window.__TAURI_INTERNALS__);
  }
  return null;
}

/** True when running inside the Desktop Tauri shell (Windows/macOS/Linux — not Android mobile). */
export function isDesktopTauriRuntime(): boolean {
  if (typeof window === 'undefined') return false;
  if (window.SmeazyAndroidNfc) return false;
  return Boolean(customTauriInvoke || '__TAURI_INTERNALS__' in window);
}

/** Read optional manual COM port override (e.g. `"COM5"`) persisted in localStorage. */
export function getPn532PortOverride(): string | null {
  try {
    const raw = globalThis.localStorage?.getItem(PN532_PORT_OVERRIDE_KEY)?.trim();
    return raw || null;
  } catch {
    return null;
  }
}

/** Persist optional manual COM port override (`null` or `""` restores CH340 auto-detection). */
export function setPn532PortOverride(port: string | null): void {
  try {
    const clean = port?.trim() ?? '';
    if (!clean) globalThis.localStorage?.removeItem(PN532_PORT_OVERRIDE_KEY);
    else globalThis.localStorage?.setItem(PN532_PORT_OVERRIDE_KEY, clean);
  } catch {
    // Ignore storage errors
  }
}

/** Query the Desktop Rust backend for USB-Serial PN532 connection status & auto-detected COM port. */
export async function getPn532ReaderStatus(
  portOverride?: string | null,
): Promise<Pn532ReaderStatus> {
  const override = portOverride !== undefined ? portOverride : getPn532PortOverride();
  const inv = getTauriInvoke();
  if (!inv || !isDesktopTauriRuntime()) {
    return {
      connected: false,
      port: null,
      manual_override: override,
      firmware: null,
      vid: null,
      pid: null,
      available_ports: [],
      error: 'USB-Serial PN532 reader is available on Desktop SMEazy POS terminals',
    };
  }
  try {
    return await inv<Pn532ReaderStatus>('pn532_get_reader_status', {
      portOverride: override || null,
    });
  } catch (err) {
    return {
      connected: false,
      port: null,
      manual_override: override,
      firmware: null,
      vid: null,
      pid: null,
      available_ports: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

let activeWebNfcAbort: AbortController | null = null;

function randomRequestId(): string {
  return `nfc-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Inspect available NFC/RFID hardware on the current device (sync snapshot; call `getPn532ReaderStatus` on desktop for live COM probe). */
export function detectNfcCapabilities(pn532Status?: Pn532ReaderStatus | null): NfcCapabilities {
  if (typeof window === 'undefined') {
    return {
      driver: 'manual',
      supported: false,
      enabled: false,
      canReadRawNtag21x: false,
      canReadWriteMifareClassic: false,
      canWriteHardwareMirrorAndPwd: false,
      canWriteNdef: false,
      reason: 'Non-browser environment',
    };
  }

  if (window.SmeazyAndroidNfc) {
    try {
      const parsed = JSON.parse(window.SmeazyAndroidNfc.getCapabilitiesJson()) as {
        supported: boolean;
        enabled: boolean;
        reason?: string;
      };
      return {
        driver: 'android-tauri',
        supported: Boolean(parsed.supported),
        enabled: Boolean(parsed.enabled),
        canReadRawNtag21x: Boolean(parsed.supported && parsed.enabled),
        canReadWriteMifareClassic: Boolean(parsed.supported && parsed.enabled),
        canWriteHardwareMirrorAndPwd: Boolean(parsed.supported && parsed.enabled),
        canWriteNdef: Boolean(parsed.supported && parsed.enabled),
        reason: parsed.reason,
      };
    } catch (err) {
      return {
        driver: 'android-tauri',
        supported: false,
        enabled: false,
        canReadRawNtag21x: false,
        canReadWriteMifareClassic: false,
        canWriteHardwareMirrorAndPwd: false,
        canWriteNdef: false,
        reason: err instanceof Error ? err.message : 'Failed to inspect Android NFC adapter',
      };
    }
  }

  if (isDesktopTauriRuntime()) {
    const connected = Boolean(pn532Status?.connected);
    return {
      driver: 'pn532-serial',
      supported: true,
      enabled: connected,
      canReadRawNtag21x: connected,
      canReadWriteMifareClassic: connected,
      canWriteHardwareMirrorAndPwd: false,
      canWriteNdef: false,
      port: pn532Status?.port ?? null,
      firmware: pn532Status?.firmware ?? null,
      reason: connected
        ? `${pn532Status?.firmware ?? 'PN532'} connected on ${pn532Status?.port ?? 'USB-Serial'}`
        : pn532Status?.error ?? 'Plug in the USB-Serial PN532 reader (CH340) or set COM port override',
    };
  }

  if (typeof window.NDEFReader === 'function') {
    return {
      driver: 'web-nfc',
      supported: true,
      enabled: true,
      canReadRawNtag21x: false,
      canReadWriteMifareClassic: false,
      canWriteHardwareMirrorAndPwd: false,
      canWriteNdef: true,
      reason: 'Android Chrome Web NFC available (install SMEazy Android APK for hardware PWD/mirror provisioning)',
    };
  }

  return {
    driver: 'manual',
    supported: false,
    enabled: false,
    canReadRawNtag21x: false,
    canReadWriteMifareClassic: false,
    canWriteHardwareMirrorAndPwd: false,
    canWriteNdef: false,
    reason: 'No built-in NFC hardware detected on this device (connect USB PN532 reader or use an NFC Android terminal)',
  };
}

/** Cancel any pending NFC/RFID read or write session (Desktop PN532, Android NFC, or Web NFC). */
export function cancelNfcOperation(): void {
  if (activeWebNfcAbort) {
    activeWebNfcAbort.abort();
    activeWebNfcAbort = null;
  }
  if (typeof window !== 'undefined' && window.SmeazyAndroidNfc) {
    try {
      window.SmeazyAndroidNfc.cancel();
    } catch {
      // Ignore cancel cleanup errors
    }
  }
  const inv = getTauriInvoke();
  if (inv && isDesktopTauriRuntime()) {
    inv('pn532_cancel_operation').catch(() => {});
  }
}

/**
 * Unified Member Card Reader:
 * - On Desktop Tauri (`pn532-serial`): polls the USB-Serial PN532 reader (115200 baud) for a
 *   MIFARE Classic 1K (4-byte UID + Sector 1 Block 4 token) OR NTAG 21x card.
 * - On Android / Web NFC: delegates to `readNtag21xCard()`.
 */
export async function readMemberCard(options?: {
  timeoutMs?: number;
  portOverride?: string | null;
  signal?: AbortSignal;
}): Promise<NfcCardReadEvent> {
  const inv = getTauriInvoke();
  if (inv && isDesktopTauriRuntime()) {
    const timeoutMs = options?.timeoutMs ?? 25_000;
    const override = options?.portOverride !== undefined ? options.portOverride : getPn532PortOverride();
    const onAbort = () => {
      inv('pn532_cancel_operation').catch(() => {});
    };
    options?.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const raw = await inv<{
        ok: boolean;
        port: string;
        uid: string;
        sak: number;
        chip_type: string;
        block4_token_hex?: string | null;
        is_blank: boolean;
        auth_key_used?: string | null;
        ndef_uri?: string | null;
        hardware_counter?: number | null;
      }>('pn532_read_member_card', {
        portOverride: override || null,
        timeoutMs,
      });

      const uid = normalizeCardUid(raw.uid);
      const upperChip = String(raw.chip_type ?? 'MIFARE_CLASSIC_1K').toUpperCase();
      const chipType: MemberCardChipType =
        upperChip === 'NTAG213' || upperChip === 'NTAG215' || upperChip === 'NTAG216'
          ? upperChip
          : 'MIFARE_CLASSIC_1K';

      let parsedTap: ParsedNtag21xTap | undefined;
      if (raw.ndef_uri) {
        try {
          parsedTap = parseNtag21xTapPayload(raw.ndef_uri, {
            hardwareUid: uid,
            chipType: chipType !== 'MIFARE_CLASSIC_1K' ? chipType : undefined,
            hardwareCounter: raw.hardware_counter ?? undefined,
          });
        } catch {
          // Blank or non-member NDEF URI
        }
      }

      const b4 = raw.block4_token_hex ? raw.block4_token_hex.toUpperCase() : null;
      const mifareTapPayload =
        chipType === 'MIFARE_CLASSIC_1K' && b4 && !raw.is_blank
          ? formatMifareTapPayload(uid, b4)
          : null;

      return {
        driver: 'pn532-serial',
        uid,
        sak: raw.sak,
        chipType,
        block4TokenHex: b4,
        isBlank: Boolean(raw.is_blank),
        authKeyUsed: raw.auth_key_used ?? null,
        mifareTapPayload,
        port: raw.port,
        hardwareCounter: raw.hardware_counter ?? undefined,
        ndefUri: raw.ndef_uri ?? null,
        parsedTap,
      };
    } finally {
      options?.signal?.removeEventListener('abort', onAbort);
    }
  }

  return readNtag21xCard(options);
}

/**
 * Write a server-generated 16-byte cryptographic member token to MIFARE Classic 1K
 * Sector 1, Block 4 via the USB-Serial PN532 reader and verify read-back integrity.
 */
export async function provisionMifareCardBlock4(
  plan: MifareBlock4WritePlan,
  options?: { timeoutMs?: number; portOverride?: string | null; signal?: AbortSignal },
): Promise<NfcCardWriteResult> {
  // Native Android NFC (`MifareClassic` in SmeazyNfcBridge.kt)
  if (typeof window !== 'undefined' && window.SmeazyAndroidNfc) {
    const caps = detectNfcCapabilities();
    if (!caps.supported || !caps.enabled) {
      throw new Error(caps.reason || 'Android NFC is disabled — turn on NFC in Android Settings');
    }
    const timeoutMs = options?.timeoutMs ?? 45_000;
    const requestId = randomRequestId();
    return new Promise<NfcCardWriteResult>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        window.removeEventListener('smeazy-nfc-write', onEvent as EventListener);
        clearTimeout(timer);
        options?.signal?.removeEventListener('abort', onAbort);
      };
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        cleanup();
        fn();
      };
      const onAbort = () => {
        window.SmeazyAndroidNfc?.cancel();
        finish(() => reject(new Error('NFC write cancelled')));
      };
      const timer = setTimeout(() => {
        window.SmeazyAndroidNfc?.cancel();
        finish(() => reject(new Error('NFC write timed out — hold the MIFARE Classic 1K card flat against the phone')));
      }, timeoutMs);
      const onEvent = (ev: CustomEvent<{
        requestId: string;
        ok: boolean;
        error?: string;
        uid?: string;
        blockWritten?: number;
        block4TokenHex?: string;
        authKeyUsed?: string;
        verified?: boolean;
        message?: string;
      }>) => {
        const d = ev.detail;
        if (!d || d.requestId !== requestId) return;
        if (!d.ok) {
          finish(() => reject(new Error(d.error || 'Failed to write MIFARE Classic 1K card')));
          return;
        }
        finish(() =>
          resolve({
            driver: 'android-tauri',
            ok: true,
            uid: normalizeCardUid(d.uid ?? plan.expectedUid ?? ''),
            chipType: 'MIFARE_CLASSIC_1K',
            blockWritten: d.blockWritten ?? 4,
            block4TokenHex: d.block4TokenHex ?? plan.tokenHex,
            authKeyUsed: d.authKeyUsed,
            verified: Boolean(d.verified ?? true),
            hardwareMirrorLocked: false,
            message: d.message || 'MIFARE Classic 1K card provisioned & verified on Sector 1, Block 4',
          }),
        );
      };
      options?.signal?.addEventListener('abort', onAbort, { once: true });
      window.addEventListener('smeazy-nfc-write', onEvent as EventListener);
      window.SmeazyAndroidNfc!.startWrite(requestId, JSON.stringify(plan));
    });
  }

  const inv = getTauriInvoke();
  if (!inv || !isDesktopTauriRuntime()) {
    throw new Error('USB-Serial PN532 or Android NFC is required to write MIFARE Classic 1K cards');
  }
  const timeoutMs = options?.timeoutMs ?? 30_000;
  const override = options?.portOverride !== undefined ? options.portOverride : getPn532PortOverride();
  const onAbort = () => {
    inv('pn532_cancel_operation').catch(() => {});
  };
  options?.signal?.addEventListener('abort', onAbort, { once: true });

  try {
    const res = await inv<{
      ok: boolean;
      port: string;
      uid: string;
      sak: number;
      chip_type: string;
      block_written: number;
      block4_token_hex: string;
      auth_key_used: string;
      verified: boolean;
      message: string;
    }>('pn532_provision_member_card', {
      tokenHex: plan.tokenHex,
      expectedUid: plan.expectedUid || null,
      portOverride: override || null,
      timeoutMs,
    });

    return {
      driver: 'pn532-serial',
      ok: Boolean(res.ok),
      uid: normalizeCardUid(res.uid),
      chipType: 'MIFARE_CLASSIC_1K',
      blockWritten: res.block_written,
      block4TokenHex: res.block4_token_hex,
      authKeyUsed: res.auth_key_used,
      port: res.port,
      verified: Boolean(res.verified),
      hardwareMirrorLocked: false,
      message: res.message,
    };
  } finally {
    options?.signal?.removeEventListener('abort', onAbort);
  }
}

/**
 * Wait for a single NTAG 21x card tap on the smartphone's built-in NFC antenna.
 * Works for BOTH blank cards (returns UID, chipType, originalitySigHex for provisioning)
 * and provisioned member cards (returns parsedTap with UID, 24-bit counter, and HMAC cardToken).
 */
export async function readNtag21xCard(options?: {
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<NfcCardReadEvent> {
  const caps = detectNfcCapabilities();
  const timeoutMs = options?.timeoutMs ?? 30_000;

  if (caps.driver === 'android-tauri' && window.SmeazyAndroidNfc) {
    if (!caps.supported) {
      throw new Error(caps.reason || 'This Android device does not have NFC hardware');
    }
    if (!caps.enabled) {
      throw new Error('NFC is turned off in Android Settings — please enable NFC and try again');
    }

    const requestId = randomRequestId();
    return new Promise<NfcCardReadEvent>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        window.removeEventListener('smeazy-nfc-read', onEvent as EventListener);
        clearTimeout(timer);
        options?.signal?.removeEventListener('abort', onAbort);
      };
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        cleanup();
        fn();
      };
      const onAbort = () => {
        window.SmeazyAndroidNfc?.cancel();
        finish(() => reject(new Error('NFC scan cancelled')));
      };
      const timer = setTimeout(() => {
        window.SmeazyAndroidNfc?.cancel();
        finish(() => reject(new Error('NFC scan timed out — hold the NTAG 21x card steady against the back of the phone')));
      }, timeoutMs);

      const onEvent = (ev: CustomEvent<{
        requestId: string;
        ok: boolean;
        error?: string;
        uid?: string;
        chipType?: MemberCardChipType;
        block4TokenHex?: string | null;
        isBlank?: boolean;
        authKeyUsed?: string | null;
        hardwareCounter?: number;
        originalitySigHex?: string;
        ndefUri?: string | null;
      }>) => {
        const d = ev.detail;
        if (!d || d.requestId !== requestId) return;
        if (!d.ok) {
          finish(() => reject(new Error(d.error || 'Failed to read RFID card')));
          return;
        }
        try {
          const uid = normalizeCardUid(d.uid ?? '');
          const isM1 = d.chipType === 'MIFARE_CLASSIC_1K';
          const b4 = d.block4TokenHex ? d.block4TokenHex.toUpperCase() : null;
          const mifareTapPayload =
            isM1 && b4 && !d.isBlank ? formatMifareTapPayload(uid, b4) : null;
          let parsedTap: ParsedNtag21xTap | undefined;
          if (!isM1 && d.ndefUri) {
            try {
              parsedTap = parseNtag21xTapPayload(d.ndefUri, {
                hardwareUid: uid,
                chipType: d.chipType && d.chipType !== 'MIFARE_CLASSIC_1K' ? d.chipType : undefined,
                hardwareCounter: d.hardwareCounter,
              });
            } catch {
              // Blank or non-member NDEF URI — return raw card info so provisioning can proceed
            }
          }
          finish(() =>
            resolve({
              driver: 'android-tauri',
              uid,
              chipType: d.chipType,
              block4TokenHex: b4,
              isBlank: d.isBlank,
              authKeyUsed: d.authKeyUsed ?? null,
              mifareTapPayload,
              hardwareCounter: d.hardwareCounter,
              originalitySigHex: d.originalitySigHex,
              ndefUri: d.ndefUri ?? null,
              parsedTap,
            }),
          );
        } catch (err) {
          finish(() => reject(err instanceof Error ? err : new Error(String(err))));
        }
      };

      options?.signal?.addEventListener('abort', onAbort, { once: true });
      window.addEventListener('smeazy-nfc-read', onEvent as EventListener);
      window.SmeazyAndroidNfc!.startRead(requestId);
    });
  }

  if (caps.driver === 'web-nfc' && window.NDEFReader) {
    cancelNfcOperation();
    const abort = new AbortController();
    activeWebNfcAbort = abort;

    return new Promise<NfcCardReadEvent>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        options?.signal?.removeEventListener('abort', onAbort);
        abort.abort();
        if (activeWebNfcAbort === abort) activeWebNfcAbort = null;
      };
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        cleanup();
        fn();
      };
      const onAbort = () => finish(() => reject(new Error('NFC scan cancelled')));
      const timer = setTimeout(
        () => finish(() => reject(new Error('NFC scan timed out — tap the card against the phone NFC sensor'))),
        timeoutMs,
      );
      options?.signal?.addEventListener('abort', onAbort, { once: true });

      const reader = new window.NDEFReader!();
      reader.addEventListener('readingerror', () => {
        finish(() => reject(new Error('Could not read NFC tag — hold card steady and retry')));
      });
      reader.addEventListener('reading', (ev: WebNfcReadingEvent) => {
        try {
          const uid = ev.serialNumber ? normalizeCardUid(ev.serialNumber) : '';
          let ndefUri: string | null = null;
          const decoder = new TextDecoder();
          for (const rec of ev.message.records) {
            if ((rec.recordType === 'url' || rec.recordType === 'text') && rec.data) {
              ndefUri = decoder.decode(rec.data);
              break;
            }
          }
          let parsedTap: ParsedNtag21xTap | undefined;
          if (ndefUri) {
            try {
              parsedTap = parseNtag21xTapPayload(ndefUri, { hardwareUid: uid || undefined });
            } catch {
              // Unprovisioned tag
            }
          }
          finish(() =>
            resolve({
              driver: 'web-nfc',
              uid: uid || parsedTap?.uid || '',
              ndefUri,
              parsedTap,
            }),
          );
        } catch (err) {
          finish(() => reject(err instanceof Error ? err : new Error(String(err))));
        }
      });

      reader.scan({ signal: abort.signal }).catch((err: unknown) => {
        finish(() => reject(err instanceof Error ? err : new Error(String(err))));
      });
    });
  }

  throw new Error(caps.reason || 'Built-in NFC is unavailable on this device');
}

/**
 * Provision (write) a signed NTAG 213/215/216 member card directly from the smartphone.
 * - On SMEazy Android APK (`android-tauri`): writes NDEF TLV pages, enables hardware
 *   UID + 24-bit monotonic counter ASCII mirror, and sets per-card 32-bit PWD/PACK + AUTH0!
 * - On Android Chrome (`web-nfc`): writes the NDEF URI record directly via `NDEFReader.write()`.
 */
export async function writeNtag21xCard(
  plan: Ntag21xWritePlan,
  options?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<NfcCardWriteResult> {
  const caps = detectNfcCapabilities();
  const timeoutMs = options?.timeoutMs ?? 45_000;

  if (caps.driver === 'android-tauri' && window.SmeazyAndroidNfc) {
    if (!caps.supported || !caps.enabled) {
      throw new Error(caps.reason || 'Android NFC is disabled — turn on NFC in Android Settings');
    }

    const requestId = randomRequestId();
    return new Promise<NfcCardWriteResult>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        window.removeEventListener('smeazy-nfc-write', onEvent as EventListener);
        clearTimeout(timer);
        options?.signal?.removeEventListener('abort', onAbort);
      };
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        cleanup();
        fn();
      };
      const onAbort = () => {
        window.SmeazyAndroidNfc?.cancel();
        finish(() => reject(new Error('NFC write cancelled')));
      };
      const timer = setTimeout(() => {
        window.SmeazyAndroidNfc?.cancel();
        finish(() => reject(new Error('NFC write timed out — hold the NTAG 21x card flat against the phone')));
      }, timeoutMs);

      const onEvent = (ev: CustomEvent<{
        requestId: string;
        ok: boolean;
        error?: string;
        uid?: string;
        chipType?: Ntag21xChipType;
        hardwareCounter?: number;
        originalitySigHex?: string;
        verifiedUri?: string | null;
        message?: string;
      }>) => {
        const d = ev.detail;
        if (!d || d.requestId !== requestId) return;
        if (!d.ok) {
          finish(() => reject(new Error(d.error || 'Failed to write NTAG 21x card')));
          return;
        }
        finish(() =>
          resolve({
            driver: 'android-tauri',
            ok: true,
            uid: normalizeCardUid(d.uid ?? plan.expectedUid ?? ''),
            chipType: d.chipType ?? plan.chipType,
            hardwareCounter: d.hardwareCounter,
            originalitySigHex: d.originalitySigHex,
            verifiedUri: d.verifiedUri ?? null,
            hardwareMirrorLocked: true,
            message: d.message || 'NTAG 21x card provisioned with hardware UID+Counter mirror & PWD lock',
          }),
        );
      };

      options?.signal?.addEventListener('abort', onAbort, { once: true });
      window.addEventListener('smeazy-nfc-write', onEvent as EventListener);
      window.SmeazyAndroidNfc!.startWrite(requestId, JSON.stringify(plan));
    });
  }

  if (caps.driver === 'web-nfc' && window.NDEFReader) {
    cancelNfcOperation();
    const abort = new AbortController();
    activeWebNfcAbort = abort;
    const onAbort = () => abort.abort();
    options?.signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => abort.abort(), timeoutMs);

    try {
      const reader = new window.NDEFReader();
      await reader.write(
        { records: [{ recordType: 'url', data: plan.ndefUri }] },
        { signal: abort.signal, overwrite: true },
      );
      return {
        driver: 'web-nfc',
        ok: true,
        uid: plan.expectedUid ?? '',
        chipType: plan.chipType,
        verifiedUri: plan.ndefUri,
        hardwareMirrorLocked: false,
        message:
          'NDEF URI written via Web NFC. Note: use the installed SMEazy Android POS app to enable hardware UID+Counter mirror and 32-bit PWD write-protection.',
      };
    } finally {
      clearTimeout(timer);
      options?.signal?.removeEventListener('abort', onAbort);
      if (activeWebNfcAbort === abort) activeWebNfcAbort = null;
    }
  }

  throw new Error(caps.reason || 'Built-in NFC writing is unavailable on this device');
}
