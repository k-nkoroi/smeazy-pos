import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { Cloud, CloudOff, Wifi, WifiOff, Server, Smartphone } from 'lucide-react'
import clsx from 'clsx'
import { getRuntimeMode, getPairedHostUrl, type RuntimeMode } from '../../lib/runtimeMode'
import { syncApi } from '../../lib/api'

interface SyncIndicatorState {
  mode: RuntimeMode
  hostReachable: boolean
  syncEnabled: boolean
  authenticated: boolean
  authExpired: boolean
  pendingCount: number
  failedCount: number
  lastError: string | null
}

/**
 * Compact top-bar connection & cloud sync status indicator rendered alongside `<TableAlertsWidget />`.
 * - Green: Host/LAN connected or Cloud synced cleanly
 * - Amber: Pending offline outbox items waiting to sync
 * - Red: LAN host unreachable, auth expired, or failed outbox entries
 */
export function SyncStatusPill() {
  const [st, setSt] = useState<SyncIndicatorState>({
    mode: getRuntimeMode(),
    hostReachable: true,
    syncEnabled: false,
    authenticated: false,
    authExpired: false,
    pendingCount: 0,
    failedCount: 0,
    lastError: null,
  })

  useEffect(() => {
    let active = true

    const poll = async () => {
      const mode = getRuntimeMode()
      if (mode === 'LAN_CLIENT') {
        if (active) setSt((prev) => ({ ...prev, mode }))
        return
      }
      try {
        const res = await syncApi.status()
        const d = res.data?.data ?? {}
        if (!active) return
        setSt((prev) => ({
          ...prev,
          mode,
          syncEnabled: Boolean(d.auto_sync),
          authenticated: Boolean(d.authenticated),
          authExpired: Boolean(d.auth_expired),
          pendingCount: Number(d.pending_outbox_count ?? 0),
          failedCount: Number(d.failed_outbox_count ?? 0),
          lastError: d.last_error || null,
        }))
      } catch {
        /* stay silent when offline */
      }
    }

    poll()
    const id = setInterval(poll, 30_000)

    const onHostStatus = (ev: Event) => {
      const detail = (ev as CustomEvent).detail
      if (active) setSt((prev) => ({ ...prev, hostReachable: Boolean(detail?.reachable) }))
    }
    const onModeChange = () => {
      if (active) setSt((prev) => ({ ...prev, mode: getRuntimeMode() }))
    }

    window.addEventListener('smeazy:host-status', onHostStatus)
    window.addEventListener('smeazy:runtime-mode-changed', onModeChange)
    return () => {
      active = false
      clearInterval(id)
      window.removeEventListener('smeazy:host-status', onHostStatus)
      window.removeEventListener('smeazy:runtime-mode-changed', onModeChange)
    }
  }, [])

  if (st.mode === 'LAN_CLIENT') {
    const ok = st.hostReachable
    return (
      <Link
        to="/settings#cloud-sync"
        title={`Paired LAN Host: ${getPairedHostUrl() ?? 'Not set'}`}
        className={clsx(
          'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold border transition-colors',
          ok
            ? 'bg-emerald-950/90 border-emerald-700 text-emerald-300 hover:bg-emerald-900'
            : 'bg-rose-950 border-rose-600 text-rose-200 animate-pulse',
        )}
      >
        {ok ? <Wifi className="w-3.5 h-3.5" /> : <WifiOff className="w-3.5 h-3.5" />}
        <span className="hidden md:inline">{ok ? 'LAN Connected' : 'Host Offline'}</span>
      </Link>
    )
  }

  // HOST_SERVER or STANDALONE_MOBILE
  const isError = st.authExpired || st.failedCount > 0
  const isPending = !isError && st.pendingCount > 0

  const toneClass = isError
    ? 'bg-rose-950 border-rose-600 text-rose-200'
    : isPending
      ? 'bg-amber-950 border-amber-600 text-amber-200'
      : st.syncEnabled
        ? 'bg-emerald-950/90 border-emerald-700 text-emerald-300'
        : 'bg-slate-800 border-slate-700 text-slate-300'

  const label = isError
    ? st.authExpired
      ? 'Sync Auth Expired'
      : `${st.failedCount} Sync Err`
    : isPending
      ? `${st.pendingCount} Queued`
      : st.syncEnabled
        ? st.mode === 'STANDALONE_MOBILE'
          ? 'Standalone · Synced'
          : 'Host · Synced'
        : st.mode === 'STANDALONE_MOBILE'
          ? 'Standalone (Local)'
          : 'Host (Offline)'

  const Icon = isError
    ? CloudOff
    : st.syncEnabled
      ? Cloud
      : st.mode === 'STANDALONE_MOBILE'
        ? Smartphone
        : Server

  return (
    <Link
      to="/settings#cloud-sync"
      title={st.lastError || `Runtime Mode: ${st.mode}`}
      className={clsx(
        'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold border transition-colors hover:brightness-110',
        toneClass,
      )}
    >
      <Icon className="w-3.5 h-3.5 shrink-0" />
      <span className="hidden md:inline">{label}</span>
    </Link>
  )
}
