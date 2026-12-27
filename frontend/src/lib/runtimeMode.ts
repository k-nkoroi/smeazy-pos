/**
 * SMEazy POS Cross-Platform Runtime Mode Registry (v4.2.0)
 *
 * Three explicit, persisted runtime modes:
 * - `HOST_SERVER`       (Windows Desktop / Linux Mini PC / Raspberry Pi): local smeazy-api on :8000,
 *                       serves LAN waiter tablets, runs single Supabase Sync & Backup Worker.
 * - `LAN_CLIENT`        (Android Tablet or secondary PC paired over Wi-Fi): talks to http://<HOST>:<PORT>,
 *                       never initializes local POS server, disables its own Supabase sync writer.
 * - `STANDALONE_MOBILE` (Independent Android tablet): private local SQLite accessed PURELY over
 *                       zero-port Tauri IPC (`local_api_request`), runs its own Supabase Sync & Backup Worker.
 */

export type RuntimeMode = 'HOST_SERVER' | 'LAN_CLIENT' | 'STANDALONE_MOBILE'

export interface RecentHostEntry {
  url: string
  businessName?: string
  version?: string
  lastUsedAt: string
}

const MODE_KEY = 'smeazy_runtime_mode'
const PAIRED_URL_KEY = 'smeazy_paired_host_url'
const LEGACY_SERVER_KEY = 'smeazy-server-url'
const LEGACY_IP_KEY = 'SMEAZY_PAIRED_IP'
const RECENT_HOSTS_KEY = 'smeazy_recent_hosts'

export const isTauriRuntime =
  typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window

export const isMobileRuntime =
  typeof navigator !== 'undefined' &&
  /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent)

export const isAndroidRuntime =
  typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent)

/** "192.168.1.50" -> "http://192.168.1.50:8000". Preserves explicit http(s):// and custom ports. */
export function normalizeHostUrl(input: string): string {
  let v = input.trim().replace(/\/+$/, '')
  if (!v) return ''
  if (!/^https?:\/\//i.test(v)) v = 'http://' + v
  const withoutProto = v.replace(/^https?:\/\//i, '')
  const hostOnly = withoutProto.split('/')[0]
  if (!hostOnly.includes(':')) {
    v = v.replace(hostOnly, `${hostOnly}:8000`)
  }
  return v
}

export function getPairedHostUrl(): string | null {
  try {
    const primary = localStorage.getItem(PAIRED_URL_KEY)
    if (primary && primary.trim()) return primary.trim()
    const legacyUrl = localStorage.getItem(LEGACY_SERVER_KEY)
    if (legacyUrl && legacyUrl.trim()) {
      localStorage.setItem(PAIRED_URL_KEY, legacyUrl.trim())
      return legacyUrl.trim()
    }
    const legacyIp = localStorage.getItem(LEGACY_IP_KEY)
    if (legacyIp && legacyIp.trim()) {
      const normalized = normalizeHostUrl(legacyIp)
      localStorage.setItem(PAIRED_URL_KEY, normalized)
      return normalized
    }
  } catch {
    /* storage unavailable */
  }
  return null
}

export function setPairedHostUrl(url: string | null): void {
  try {
    localStorage.removeItem(LEGACY_IP_KEY)
    if (url && url.trim()) {
      const clean = normalizeHostUrl(url)
      localStorage.setItem(PAIRED_URL_KEY, clean)
      localStorage.setItem(LEGACY_SERVER_KEY, clean)
    } else {
      localStorage.removeItem(PAIRED_URL_KEY)
      localStorage.removeItem(LEGACY_SERVER_KEY)
    }
  } catch {
    /* storage unavailable */
  }
}

export function getDefaultRuntimeMode(): RuntimeMode {
  if (isTauriRuntime && isMobileRuntime) return 'STANDALONE_MOBILE'
  return 'HOST_SERVER'
}

export function getRuntimeMode(): RuntimeMode {
  try {
    const stored = localStorage.getItem(MODE_KEY)
    if (stored === 'HOST_SERVER' || stored === 'LAN_CLIENT' || stored === 'STANDALONE_MOBILE') {
      // Safety: if stored as LAN_CLIENT without a paired host URL, fall back cleanly
      if (stored === 'LAN_CLIENT' && !getPairedHostUrl()) {
        return getDefaultRuntimeMode()
      }
      // Safety: desktop cannot execute mobile-only zero-port IPC; use HOST_SERVER
      if (stored === 'STANDALONE_MOBILE' && isTauriRuntime && !isMobileRuntime) {
        return 'HOST_SERVER'
      }
      return stored
    }
    if (getPairedHostUrl()) return 'LAN_CLIENT'
  } catch {
    /* storage unavailable */
  }
  return getDefaultRuntimeMode()
}

export function setRuntimeMode(mode: RuntimeMode): void {
  try {
    localStorage.setItem(MODE_KEY, mode)
    if (mode !== 'LAN_CLIENT') {
      setPairedHostUrl(null)
    }
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('smeazy:runtime-mode-changed', { detail: { mode } }))
    }
  } catch {
    /* storage unavailable */
  }
}

/** True ONLY when running inside Tauri Mobile in `STANDALONE_MOBILE` mode (zero TCP port 8000!). */
export function isZeroPortMobileIpc(): boolean {
  if (import.meta.env.VITE_DEMO_MODE === 'true') return false
  return isTauriRuntime && isMobileRuntime && getRuntimeMode() === 'STANDALONE_MOBILE'
}

export function getRuntimeModeLabel(mode: RuntimeMode = getRuntimeMode()): string {
  switch (mode) {
    case 'HOST_SERVER':
      return 'Host Server'
    case 'LAN_CLIENT':
      return 'LAN Waiter Terminal'
    case 'STANDALONE_MOBILE':
      return 'Standalone Device'
  }
}

export function getRecentHosts(): RecentHostEntry[] {
  try {
    const raw = localStorage.getItem(RECENT_HOSTS_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((x) => x && typeof x.url === 'string').slice(0, 6)
  } catch {
    return []
  }
}

export function addRecentHost(entry: Omit<RecentHostEntry, 'lastUsedAt'>): void {
  try {
    const cleanUrl = normalizeHostUrl(entry.url)
    if (!cleanUrl) return
    const existing = getRecentHosts().filter((h) => h.url !== cleanUrl)
    const next: RecentHostEntry[] = [
      { ...entry, url: cleanUrl, lastUsedAt: new Date().toISOString() },
      ...existing,
    ].slice(0, 6)
    localStorage.setItem(RECENT_HOSTS_KEY, JSON.stringify(next))
  } catch {
    /* storage unavailable */
  }
}

export function removeRecentHost(url: string): void {
  try {
    const next = getRecentHosts().filter((h) => h.url !== url)
    localStorage.setItem(RECENT_HOSTS_KEY, JSON.stringify(next))
  } catch {
    /* storage unavailable */
  }
}
