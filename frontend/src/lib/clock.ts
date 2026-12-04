import { create } from 'zustand'
import { persist } from 'zustand/middleware'

export type ClockMode = 'system' | 'custom'

export interface ClockState {
  mode: ClockMode
  /** Signed offset in minutes relative to the device's system clock (only applied when mode === 'custom'). */
  offsetMinutes: number
  /** 'system' to use the device local timezone, or an IANA timezone string such as 'Africa/Nairobi'. */
  timezone: string
  /** Whether to render times in 24-hour format (HH:mm) vs 12-hour (h:mm a). */
  hour24: boolean
  setClockConfig: (cfg: Partial<Pick<ClockState, 'mode' | 'offsetMinutes' | 'timezone' | 'hour24'>>) => void
  syncFromSettings: (settings: Record<string, any> | null | undefined) => void
  resetToSystem: () => void
}

export const COMMON_TIMEZONES = [
  { value: 'system', label: 'Device System Timezone (Auto)' },
  { value: 'Africa/Nairobi', label: 'East Africa Time — Nairobi (UTC+3)' },
  { value: 'Africa/Kampala', label: 'East Africa Time — Kampala (UTC+3)' },
  { value: 'Africa/Dar_es_Salaam', label: 'East Africa Time — Dar es Salaam (UTC+3)' },
  { value: 'Africa/Kigali', label: 'Central Africa Time — Kigali (UTC+2)' },
  { value: 'Africa/Johannesburg', label: 'South Africa Time — Johannesburg (UTC+2)' },
  { value: 'Africa/Lagos', label: 'West Africa Time — Lagos (UTC+1)' },
  { value: 'Africa/Cairo', label: 'Egypt Time — Cairo (UTC+2)' },
  { value: 'UTC', label: 'UTC (Coordinated Universal Time)' },
  { value: 'Europe/London', label: 'London (GMT/BST)' },
  { value: 'Asia/Dubai', label: 'Dubai (GST, UTC+4)' },
  { value: 'America/New_York', label: 'New York (EST/EDT)' },
] as const

export const useClockStore = create<ClockState>()(
  persist(
    (set) => ({
      mode: 'system',
      offsetMinutes: 0,
      timezone: 'system',
      hour24: false,
      setClockConfig: (cfg) => set((prev) => ({ ...prev, ...cfg })),
      syncFromSettings: (settings) => {
        if (!settings) return
        const mode: ClockMode = settings.clock_mode === 'custom' ? 'custom' : 'system'
        const rawOffset = Number(settings.clock_offset_minutes ?? 0)
        const offsetMinutes = Number.isFinite(rawOffset) ? rawOffset : 0
        const timezone = typeof settings.clock_timezone === 'string' && settings.clock_timezone.trim()
          ? settings.clock_timezone.trim()
          : 'system'
        const hour24 = settings.clock_24h === true || settings.clock_24h === 'true'
        set({ mode, offsetMinutes, timezone, hour24 })
      },
      resetToSystem: () => set({ mode: 'system', offsetMinutes: 0, timezone: 'system' }),
    }),
    { name: 'smeazy-pos-clock' }
  )
)

/**
 * Parse a timestamp stored by SQLite (`YYYY-MM-DD HH:MM:SS` in UTC, no trailing 'Z')
 * or ISO-8601 into a proper JS Date representing the true instant.
 *
 * Root cause fixed in v3.1.0: SQLite's `datetime('now')` omits 'Z', causing JS
 * `new Date(...)` to treat UTC strings as local time (shifting timestamps off by
 * the local timezone offset, e.g., 3 hours behind in EAT/UTC+3).
 */
export function parseServerTimestamp(raw: string | Date | number | null | undefined): Date {
  if (raw == null) return getPosNow()
  if (raw instanceof Date) return raw
  if (typeof raw === 'number') return new Date(raw)
  const trimmed = String(raw).trim()
  if (!trimmed) return getPosNow()

  // SQLite format: "YYYY-MM-DD HH:MM:SS" or "YYYY-MM-DD HH:MM:SS.SSS" (no tz marker)
  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(trimmed)) {
    return new Date(trimmed.replace(' ', 'T') + 'Z')
  }
  // Date-only string "YYYY-MM-DD"
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return new Date(trimmed + 'T00:00:00')
  }
  const parsed = new Date(trimmed)
  return Number.isNaN(parsed.getTime()) ? getPosNow() : parsed
}

/** Effective offset in milliseconds when the user has configured a custom POS clock. */
export function getClockOffsetMs(state = useClockStore.getState()): number {
  return state.mode === 'custom' ? state.offsetMinutes * 60_000 : 0
}

/** Current POS clock Date (matches the system clock when mode === 'system'). */
export function getPosNow(state = useClockStore.getState()): Date {
  return new Date(Date.now() + getClockOffsetMs(state))
}

/** Apply the POS clock's custom offset (if enabled) to a server timestamp. */
export function toPosDate(raw: string | Date | number | null | undefined, state = useClockStore.getState()): Date {
  const base = parseServerTimestamp(raw)
  const offset = getClockOffsetMs(state)
  return offset !== 0 ? new Date(base.getTime() + offset) : base
}

function resolvedTimeZone(state = useClockStore.getState()): string | undefined {
  return state.timezone && state.timezone !== 'system' ? state.timezone : undefined
}

/** Format a server timestamp or Date using the active POS clock configuration. */
export function formatPosDateTime(
  raw: string | Date | number | null | undefined,
  opts?: { dateStyle?: 'short' | 'medium' | 'long' | 'full'; timeStyle?: 'short' | 'medium'; showSeconds?: boolean },
  state = useClockStore.getState()
): string {
  if (raw == null || raw === '') return '—'
  const d = toPosDate(raw, state)
  const tz = resolvedTimeZone(state)
  try {
    if (opts?.showSeconds) {
      return d.toLocaleString('en-KE', {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: !state.hour24,
        ...(tz ? { timeZone: tz } : {}),
      })
    }
    return d.toLocaleString('en-KE', {
      year: 'numeric',
      month: opts?.dateStyle === 'short' ? '2-digit' : 'short',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: !state.hour24,
      ...(tz ? { timeZone: tz } : {}),
    })
  } catch {
    return d.toLocaleString('en-KE')
  }
}

export function formatPosTime(
  raw: string | Date | number | null | undefined,
  showSeconds = false,
  state = useClockStore.getState()
): string {
  if (raw == null || raw === '') return '—'
  const d = toPosDate(raw, state)
  const tz = resolvedTimeZone(state)
  try {
    return d.toLocaleTimeString('en-KE', {
      hour: '2-digit',
      minute: '2-digit',
      ...(showSeconds ? { second: '2-digit' } : {}),
      hour12: !state.hour24,
      ...(tz ? { timeZone: tz } : {}),
    })
  } catch {
    return d.toLocaleTimeString('en-KE')
  }
}

export function formatPosDate(
  raw: string | Date | number | null | undefined,
  style: 'short' | 'medium' | 'long' = 'medium',
  state = useClockStore.getState()
): string {
  if (raw == null || raw === '') return '—'
  const d = toPosDate(raw, state)
  const tz = resolvedTimeZone(state)
  try {
    return d.toLocaleDateString('en-KE', {
      ...(style === 'long' ? { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' } : { year: 'numeric', month: 'short', day: 'numeric' }),
      ...(tz ? { timeZone: tz } : {}),
    })
  } catch {
    return d.toLocaleDateString('en-KE')
  }
}

/** Local YYYY-MM-DD date string according to the POS clock (for default filters & today's summary). */
export function getPosTodayIso(state = useClockStore.getState()): string {
  const d = getPosNow(state)
  const tz = resolvedTimeZone(state)
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      ...(tz ? { timeZone: tz } : {}),
    }).formatToParts(d)
    const y = parts.find(p => p.type === 'year')?.value ?? String(d.getFullYear())
    const m = parts.find(p => p.type === 'month')?.value ?? String(d.getMonth() + 1).padStart(2, '0')
    const day = parts.find(p => p.type === 'day')?.value ?? String(d.getDate()).padStart(2, '0')
    return `${y}-${m}-${day}`
  } catch {
    const y = d.getFullYear()
    const m = String(d.getMonth() + 1).padStart(2, '0')
    const day = String(d.getDate()).padStart(2, '0')
    return `${y}-${m}-${day}`
  }
}

/** Elapsed seconds since a server timestamp (correctly handling SQLite UTC strings). */
export function elapsedSecondsSince(raw: string | Date | number | null | undefined): number {
  const ts = parseServerTimestamp(raw).getTime()
  return Math.max(0, Math.floor((Date.now() - ts) / 1000))
}

/** Human-readable relative elapsed string ("12s ago", "4m ago", "1h ago"). */
export function posTimeAgo(raw: string | Date | number | null | undefined): string {
  const diff = elapsedSecondsSince(raw)
  if (diff < 60) return `${diff}s ago`
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`
  return `${Math.floor(diff / 86400)}d ago`
}

/** Helper for <input type="datetime-local"> value representing the current POS clock. */
export function toDateTimeLocalValue(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}
