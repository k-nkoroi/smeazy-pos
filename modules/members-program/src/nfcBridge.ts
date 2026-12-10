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
  type Ntag21xChipType,
  type Ntag21xWritePlan,
  type ParsedNtag21xTap,
  normalizeCardUid,
  parseNtag21xTapPayload,
} from './ntag21x.ts';

export type NfcBridgeDriver = 'android-tauri' | 'web-nfc' | 'manual';

export interface NfcCapabilities {
  driver: NfcBridgeDriver;
  supported: boolean;
  enabled: boolean;
  canReadRawNtag21x: boolean;
  canWriteHardwareMirrorAndPwd: boolean;
  canWriteNdef: boolean;
  reason?: string;
}

export interface NfcCardReadEvent {
  driver: NfcBridgeDriver;
  /** Hardware 7-byte UID from ISO 14443-A anticollision (normalized uppercase hex). */
  uid: string;
  chipType?: Ntag21xChipType;
  /** 24-bit hardware NFC_CNT read directly via READ_CNT (0x39 0x02) on native Android. */
  hardwareCounter?: number;
  /** 32-byte NXP ECC Originality Signature read via READ_SIG (0x3C 0x00) on native Android. */
  originalitySigHex?: string;
  /** Decoded NDEF URI from the tag (null if blank/unprovisioned card). */
  ndefUri?: string | null;
  /** Parsed loyalty tap payload if the card is already provisioned for SMEazy Members Program. */
  parsedTap?: ParsedNtag21xTap;
}

export interface NfcCardWriteResult {
  driver: NfcBridgeDriver;
  ok: boolean;
  uid: string;
  chipType?: Ntag21xChipType;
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
  }
}

let activeWebNfcAbort: AbortController | null = null;

function randomRequestId(): string {
  return `nfc-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Inspect available smartphone/browser NFC capabilities on the current device. */
export function detectNfcCapabilities(): NfcCapabilities {
  if (typeof window === 'undefined') {
    return {
      driver: 'manual',
      supported: false,
      enabled: false,
      canReadRawNtag21x: false,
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
        canWriteHardwareMirrorAndPwd: false,
        canWriteNdef: false,
        reason: err instanceof Error ? err.message : 'Failed to inspect Android NFC adapter',
      };
    }
  }

  if (typeof window.NDEFReader === 'function') {
    return {
      driver: 'web-nfc',
      supported: true,
      enabled: true,
      canReadRawNtag21x: false,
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
    canWriteHardwareMirrorAndPwd: false,
    canWriteNdef: false,
    reason: 'No built-in NFC hardware detected on this device (use an NFC Android phone or manual/USB input)',
  };
}

/** Cancel any pending NFC read/write session. */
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
        chipType?: Ntag21xChipType;
        hardwareCounter?: number;
        originalitySigHex?: string;
        ndefUri?: string | null;
      }>) => {
        const d = ev.detail;
        if (!d || d.requestId !== requestId) return;
        if (!d.ok) {
          finish(() => reject(new Error(d.error || 'Failed to read NTAG 21x card')));
          return;
        }
        try {
          const uid = normalizeCardUid(d.uid ?? '');
          let parsedTap: ParsedNtag21xTap | undefined;
          if (d.ndefUri) {
            try {
              parsedTap = parseNtag21xTapPayload(d.ndefUri, {
                hardwareUid: uid,
                chipType: d.chipType,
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
