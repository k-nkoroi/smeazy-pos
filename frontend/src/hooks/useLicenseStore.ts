import { create } from 'zustand'
import { licenseApi } from '../lib/api'

export type LicenseStatusCode =
  | 'ACTIVE'
  | 'EXPIRED_GRACE'
  | 'DISCONNECTED'
  | 'SUSPENDED'
  | 'UNLICENSED'

export interface LicenseStatusInfo {
  status: LicenseStatusCode
  license_number_masked: string | null
  license_number: string | null
  anon_company_id: string | null
  plan_code: string | null
  cycle_code?: string | null
  renewal_cycle_months?: number | null
  is_lifetime?: boolean
  activation_date: string | null
  renewal_date: string | null
  grace_deadline_at: string | null
  grace_hours: number
  seconds_until_disconnect: number
  days_until_renewal: number
  cert_version: number
  last_verified_at: string | null
  server_time_utc: string
  clock_rollback_warning: boolean
  is_legacy_unlicensed: boolean
  support_email: string
  portal_url: string
}

interface LicenseStoreState {
  info: LicenseStatusInfo | null
  loading: boolean
  refreshing: boolean
  /** Offset (serverUtcMs - clientNowMs) so offline 1s countdown matches server UTC */
  serverOffsetMs: number
  fetchStatus: () => Promise<LicenseStatusInfo | null>
  refreshOnline: () => Promise<LicenseStatusInfo>
  applyOfflineToken: (token: string) => Promise<LicenseStatusInfo>
  activateExisting: (licenseKey: string) => Promise<LicenseStatusInfo>
  markDisconnectedFrom402: (payload: any) => void
  reset: () => void
}

function computeOffset(serverIso?: string | null): number {
  if (!serverIso) return 0
  const parsed = Date.parse(serverIso)
  return Number.isNaN(parsed) ? 0 : parsed - Date.now()
}

export const useLicenseStore = create<LicenseStoreState>()((set) => ({
  info: null,
  loading: false,
  refreshing: false,
  serverOffsetMs: 0,

  fetchStatus: async () => {
    set({ loading: true })
    try {
      const res = await licenseApi.status()
      const data = res.data?.data as LicenseStatusInfo | undefined
      if (data) {
        set({
          info: data,
          serverOffsetMs: computeOffset(data.server_time_utc),
          loading: false,
        })
        return data
      }
      set({ loading: false })
      return null
    } catch {
      set({ loading: false })
      return null
    }
  },

  refreshOnline: async () => {
    set({ refreshing: true })
    try {
      const res = await licenseApi.refresh()
      const data = res.data?.data as LicenseStatusInfo
      set({
        info: data,
        serverOffsetMs: computeOffset(data.server_time_utc),
        refreshing: false,
      })
      return data
    } catch (err) {
      set({ refreshing: false })
      throw err
    }
  },

  applyOfflineToken: async (token: string) => {
    set({ refreshing: true })
    try {
      const res = await licenseApi.applyToken(token)
      const data = res.data?.data as LicenseStatusInfo
      set({
        info: data,
        serverOffsetMs: computeOffset(data.server_time_utc),
        refreshing: false,
      })
      return data
    } catch (err) {
      set({ refreshing: false })
      throw err
    }
  },

  activateExisting: async (licenseKey: string) => {
    set({ refreshing: true })
    try {
      const res = await licenseApi.activateExisting(licenseKey)
      const data = res.data?.data as LicenseStatusInfo
      set({
        info: data,
        serverOffsetMs: computeOffset(data.server_time_utc),
        refreshing: false,
      })
      return data
    } catch (err) {
      set({ refreshing: false })
      throw err
    }
  },

  markDisconnectedFrom402: (payload: any) => {
    set((prev) => {
      const status: LicenseStatusCode =
        payload?.status === 'SUSPENDED' || payload?.code === 'LICENSE_SUSPENDED'
          ? 'SUSPENDED'
          : 'DISCONNECTED'
      return {
        info: {
          status,
          license_number_masked: prev.info?.license_number_masked ?? null,
          license_number: prev.info?.license_number ?? null,
          anon_company_id: prev.info?.anon_company_id ?? null,
          plan_code: prev.info?.plan_code ?? null,
          activation_date: prev.info?.activation_date ?? null,
          renewal_date: payload?.renewal_date ?? prev.info?.renewal_date ?? null,
          grace_deadline_at: payload?.grace_deadline_at ?? prev.info?.grace_deadline_at ?? null,
          grace_hours: prev.info?.grace_hours ?? 48,
          seconds_until_disconnect: 0,
          days_until_renewal: prev.info?.days_until_renewal ?? -2,
          cert_version: prev.info?.cert_version ?? 0,
          last_verified_at: prev.info?.last_verified_at ?? null,
          server_time_utc: new Date().toISOString(),
          clock_rollback_warning: prev.info?.clock_rollback_warning ?? false,
          is_legacy_unlicensed: false,
          support_email: payload?.support_email ?? prev.info?.support_email ?? 'support@structellect.co.ke',
          portal_url: payload?.portal_url ?? prev.info?.portal_url ?? 'https://smeazy.structellect.co.ke',
        },
      }
    })
  },

  reset: () => set({ info: null, loading: false, refreshing: false, serverOffsetMs: 0 }),
}))

/** Format remaining grace seconds as DD:HH:MM:SS (e.g. "01d 23h 45m 12s" or compact "01:23:45:12"). */
export function formatGraceCountdown(totalSeconds: number, compact = false): string {
  const s = Math.max(0, Math.floor(totalSeconds))
  const days = Math.floor(s / 86400)
  const hours = Math.floor((s % 86400) / 3600)
  const mins = Math.floor((s % 3600) / 60)
  const secs = s % 60
  const pad = (n: number) => String(n).padStart(2, '0')
  if (compact) {
    return `${pad(days)}:${pad(hours)}:${pad(mins)}:${pad(secs)}`
  }
  return `${pad(days)}d ${pad(hours)}h ${pad(mins)}m ${pad(secs)}s`
}

export function isLicenseLocked(info: LicenseStatusInfo | null): boolean {
  if (info?.is_lifetime && info.status !== 'SUSPENDED') return false
  return info?.status === 'DISCONNECTED' || info?.status === 'SUSPENDED'
}

export function formatLicenseCycleLabel(cycle?: string | null, isLifetime?: boolean): string {
  if (isLifetime || cycle === 'lifetime') return 'Lifetime License'
  switch ((cycle ?? 'annual').toLowerCase()) {
    case 'monthly': return 'Monthly (1 Month)'
    case 'semiannual': return '6-Month (Semi-Annual)'
    default: return 'Annual (12 Months)'
  }
}
