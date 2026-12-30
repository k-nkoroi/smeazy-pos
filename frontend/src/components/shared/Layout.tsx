import { useState, useEffect } from 'react'
import { Link, useLocation } from 'react-router-dom'
import {
  Menu, LayoutDashboard, FileText, Grid3X3, Package, Sparkles, User, RotateCcw,
  Cloud, Wifi, WifiOff, RefreshCw, Radio, X,
} from 'lucide-react'
import clsx from 'clsx'
import toast from 'react-hot-toast'
import { Sidebar } from './Sidebar'
import { TableAlertsWidget } from './TableAlertsWidget'
import { SyncStatusPill } from './SyncStatusPill'
import { PosClock } from './PosClock'
import { LicenseGuard } from './LicenseGuard'
import { Spinner } from './Spinner'
import { useAuthStore, useDeviceStore } from '../../hooks/useAuth'
import { isLicenseLocked, useLicenseStore } from '../../hooks/useLicenseStore'
import { can, isExecutiveOnly } from '../../lib/permissions'
import {
  authApi,
  apiErrorMessage,
  getServerUrl,
  setServerUrl,
  getRemoteLiveUrl,
  setRemoteLiveUrl,
  getSupabaseCloudConfig,
  probeServer,
} from '../../lib/api'
import {
  getRemoteExecMeta,
  pullRemoteExecSnapshot,
  loadRemoteExecSnapshot,
  authenticateRemoteExec,
} from '../../lib/remoteExecStore'
import { uninstallRemoteExecSnapshotAdapter } from '../../lib/remoteExecAdapter'
import { posTimeAgo } from '../../lib/clock'

export function Layout({ children }: { children: React.ReactNode }) {
  const [drawerOpen, setDrawerOpen] = useState(false)
  const location = useLocation()
  const { user, isRemoteExec, remoteMode, setAuth } = useAuthStore()
  const setBusiness = useDeviceStore(s => s.setBusiness)
  const roles = user?.roles
  const licenseInfo = useLicenseStore(s => s.info)
  const licenseLocked = !isRemoteExec && isLicenseLocked(licenseInfo)
  const isRemotePortal = isRemoteExec || remoteMode === 'live'
  const execOnly = !isRemotePortal && isExecutiveOnly(roles)
  const pairedLan = getServerUrl()
  const cloudCfg = getSupabaseCloudConfig()
  const remoteMeta = getRemoteExecMeta()

  // LAN Client unreachable host banner state
  const [lanHostOffline, setLanHostOffline] = useState(false)
  const [retryingHost, setRetryingHost] = useState(false)

  useEffect(() => {
    const onHostStatus = (ev: Event) => {
      const detail = (ev as CustomEvent).detail
      setLanHostOffline(detail?.reachable === false)
    }
    window.addEventListener('smeazy:host-status', onHostStatus)
    return () => window.removeEventListener('smeazy:host-status', onHostStatus)
  }, [])

  async function retryPairedHost() {
    if (!pairedLan) return
    setRetryingHost(true)
    try {
      await probeServer(pairedLan, 4500)
      setLanHostOffline(false)
      toast.success('Reconnected to Host Server!')
    } catch {
      toast.error('Host Server is still unreachable. Check Wi-Fi and that SMEazy POS is open on the counter PC.')
    } finally {
      setRetryingHost(false)
    }
  }

  // Remote Portal interactive state (Sync Now + Connect Live modal)
  const [syncingSnap, setSyncingSnap] = useState(false)
  const [showLiveModal, setShowLiveModal] = useState(false)
  const [liveUrlInput, setLiveUrlInput] = useState(() => getRemoteLiveUrl() ?? '')
  const [liveEmail, setLiveEmail] = useState(() => user?.email ?? '')
  const [livePassword, setLivePassword] = useState('')
  const [connectingLive, setConnectingLive] = useState(false)

  async function handleSyncSnapshotNow() {
    if (!cloudCfg?.url || !cloudCfg?.key) {
      toast.error('Supabase credentials not configured')
      return
    }
    setSyncingSnap(true)
    try {
      const res = await pullRemoteExecSnapshot(cloudCfg.url, cloudCfg.key)
      toast.success(`Cloud snapshot updated (${res.totalRows.toLocaleString()} rows)`)
      // Soft-refresh current view by reloading route data
      window.dispatchEvent(new CustomEvent('smeazy:remote-snapshot-updated'))
    } catch (err: any) {
      toast.error(err?.message ?? 'Snapshot sync failed')
    } finally {
      setSyncingSnap(false)
    }
  }

  async function handleConnectLive(e: React.FormEvent) {
    e.preventDefault()
    if (!liveUrlInput.trim()) return toast.error('Enter your venue server URL (e.g. https://pos.myvenue.co.ke or 192.168.1.20:8000)')
    if (!liveEmail.trim() || !livePassword) return toast.error('Enter your email and password for live server sign-in')
    setConnectingLive(true)
    try {
      const { url } = await probeServer(liveUrlInput.trim(), 7000)
      uninstallRemoteExecSnapshotAdapter()
      setServerUrl(url)
      setRemoteLiveUrl(url)
      const res = await authApi.login({ email: liveEmail.trim(), password: livePassword })
      const authData = res.data.data
      setAuth({ ...authData, isRemoteExec: false, remoteMode: 'live' })
      if (authData.business) setBusiness(authData.business)
      setShowLiveModal(false)
      setLivePassword('')
      toast.success(`Live Remote Mode connected to ${url}`)
    } catch (err: any) {
      toast.error(apiErrorMessage(err, 'Could not connect live to that venue server. Check the URL, firewall, and credentials.'))
    } finally {
      setConnectingLive(false)
    }
  }

  async function handleSwitchBackToSnapshot() {
    const snap = await loadRemoteExecSnapshot()
    if (!snap || !user?.email) {
      toast.error('No cached Supabase snapshot available')
      return
    }
    try {
      setServerUrl(null)
      const authData = await authenticateRemoteExec(snap, user.email)
      setAuth(authData)
      toast.success('Switched to Read-Only Cloud Snapshot mode')
    } catch (err: any) {
      toast.error(err?.message ?? 'Could not switch to snapshot mode')
    }
  }

  const mobileTabs = execOnly
    ? [
        { href: '/executive', label: 'Insights', icon: Sparkles },
        { href: '/profile',   label: 'Profile',  icon: User },
      ]
    : isRemotePortal
      ? [
          { href: '/executive', label: 'Insights', icon: Sparkles },
          { href: '/dashboard', label: 'Home',     icon: LayoutDashboard },
          { href: '/orders',    label: 'Orders',   icon: FileText },
          { href: '/inventory', label: 'Stock',    icon: Package },
          { href: '/refunds',   label: 'Refunds',  icon: RotateCcw },
        ]
      : [
          can(roles, 'dashboard')      && { href: '/dashboard', label: 'Home',      icon: LayoutDashboard },
          can(roles, 'orders')         && { href: '/orders',    label: 'Orders',    icon: FileText },
          can(roles, 'pos')            && { href: '/floor',     label: 'Floor',     icon: Grid3X3 },
          can(roles, 'inventory')      && { href: '/inventory', label: 'Stock',     icon: Package },
          can(roles, 'refund_request') && { href: '/refunds',   label: 'Refunds',   icon: RotateCcw },
        ].filter(Boolean).slice(0, 5) as { href: string; label: string; icon: any }[]

  return (
    <div className="min-h-dvh-screen bg-slate-100 print:bg-white">
      <Sidebar mobileOpen={drawerOpen} onClose={() => setDrawerOpen(false)} />
      <main className="lg:ml-56 min-h-dvh-screen pb-mobile-nav lg:pb-0 print:ml-0 print:pb-0">
        {/* Responsive Top Header Bar */}
        <header className="sticky top-0 z-20 bg-slate-900 border-b border-slate-800 px-3 sm:px-6 py-2.5 flex items-center justify-between gap-2 safe-top print:hidden">
          <div className="flex items-center gap-2.5 min-w-0">
            <button
              type="button"
              onClick={() => setDrawerOpen(true)}
              className="lg:hidden p-2 rounded-lg text-slate-300 hover:text-white hover:bg-slate-800 shrink-0"
              aria-label="Open menu"
            >
              <Menu className="w-5 h-5" />
            </button>
            <div className="text-xs text-slate-300 font-medium truncate hidden sm:flex items-center gap-2">
              <span>
                {isRemoteExec
                  ? 'SMEazy Remote Executive Portal'
                  : remoteMode === 'live'
                    ? 'SMEazy Remote Portal (Live)'
                    : execOnly
                      ? 'SMEazy Executive Suite'
                      : 'SMEazy POS'}
              </span>
              {isRemoteExec && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-cyan-950 border border-cyan-800 text-cyan-300 text-[10px] font-semibold">
                  <Cloud className="w-3 h-3" /> Cloud Snapshot · Read-Only
                </span>
              )}
              {remoteMode === 'live' && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-950 border border-emerald-700 text-emerald-300 text-[10px] font-semibold">
                  <Radio className="w-3 h-3" /> Live Venue Connected
                </span>
              )}
              {!isRemotePortal && cloudCfg?.enabled && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-cyan-950 border border-cyan-800 text-cyan-300 text-[10px] font-semibold">
                  <Cloud className="w-3 h-3" /> Cloud
                </span>
              )}
              {!isRemotePortal && pairedLan && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-950 border border-emerald-800 text-emerald-300 text-[10px] font-semibold">
                  <Wifi className="w-3 h-3" /> LAN
                </span>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <PosClock />
            {!isRemoteExec && !licenseLocked && <SyncStatusPill />}
            {!execOnly && !isRemoteExec && !licenseLocked && <TableAlertsWidget />}
          </div>
        </header>

        {/* Non-crashing LAN Client Host Unreachable Banner */}
        {lanHostOffline && pairedLan && !isRemotePortal && (
          <div className="px-3 sm:px-6 py-2 bg-rose-600 text-white text-xs flex flex-wrap items-center justify-between gap-2 print:hidden">
            <div className="flex items-center gap-2">
              <WifiOff className="w-4 h-4 shrink-0" />
              <span>
                <strong>Cannot reach Host Server</strong> (<span className="font-mono">{pairedLan}</span>). Check Wi-Fi connection and that SMEazy POS is running on the counter PC.
              </span>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={retryingHost}
                onClick={retryPairedHost}
                className="px-2.5 py-1 rounded-lg bg-white text-rose-700 font-semibold hover:bg-rose-50 inline-flex items-center gap-1"
              >
                <RefreshCw className={clsx('w-3.5 h-3.5', retryingHost && 'animate-spin')} /> Retry
              </button>
              <Link
                to="/settings#cloud-sync"
                className="px-2.5 py-1 rounded-lg bg-rose-800 hover:bg-rose-900 text-white font-semibold"
              >
                Change Host
              </Link>
            </div>
          </div>
        )}

        {/* Full-Functionality Executive Remote Portal Mode Bar */}
        {isRemotePortal && (
          <div
            className={clsx(
              'px-3 sm:px-6 py-2 border-b text-xs flex flex-wrap items-center justify-between gap-2 print:hidden',
              isRemoteExec
                ? 'bg-cyan-50 border-cyan-200 text-cyan-950'
                : 'bg-emerald-50 border-emerald-200 text-emerald-950',
            )}
          >
            <div className="flex items-center gap-2 flex-wrap">
              {isRemoteExec ? (
                <>
                  <Cloud className="w-4 h-4 text-cyan-700 shrink-0" />
                  <span>
                    <strong>Cloud Snapshot Mode (All Modules Read-Only)</strong>
                    {remoteMeta?.syncedAt ? ` · Synced ${posTimeAgo(remoteMeta.syncedAt)}` : ''}
                  </span>
                </>
              ) : (
                <>
                  <Radio className="w-4 h-4 text-emerald-700 shrink-0" />
                  <span>
                    <strong>Live Remote Mode (Full Read &amp; Write)</strong> · Connected to{' '}
                    <span className="font-mono">{pairedLan || getRemoteLiveUrl()}</span>
                  </span>
                </>
              )}
            </div>
            <div className="flex items-center gap-2">
              {isRemoteExec ? (
                <>
                  <button
                    type="button"
                    disabled={syncingSnap}
                    onClick={handleSyncSnapshotNow}
                    className="px-2.5 py-1 rounded-lg bg-white border border-cyan-300 hover:bg-cyan-100 text-cyan-900 font-semibold inline-flex items-center gap-1"
                  >
                    <RefreshCw className={clsx('w-3.5 h-3.5', syncingSnap && 'animate-spin')} />
                    Sync Now
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowLiveModal(true)}
                    className="px-2.5 py-1 rounded-lg bg-cyan-700 hover:bg-cyan-800 text-white font-semibold inline-flex items-center gap-1"
                  >
                    <Radio className="w-3.5 h-3.5" /> Connect Live
                  </button>
                </>
              ) : cloudCfg?.enabled ? (
                <button
                  type="button"
                  onClick={handleSwitchBackToSnapshot}
                  className="px-2.5 py-1 rounded-lg bg-white border border-emerald-300 hover:bg-emerald-100 text-emerald-900 font-semibold inline-flex items-center gap-1"
                >
                  <Cloud className="w-3.5 h-3.5" /> Switch to Snapshot
                </button>
              ) : null}
            </div>
          </div>
        )}

        <LicenseGuard>
          <div className="p-3 sm:p-5 lg:p-6 max-w-screen-2xl mx-auto print:p-0 print:max-w-none">
            {children}
          </div>
        </LicenseGuard>
      </main>

      {/* Connect Live Venue Modal */}
      {showLiveModal && (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 p-4 print:hidden">
          <form onSubmit={handleConnectLive} className="bg-white rounded-2xl w-full max-w-md shadow-2xl overflow-hidden">
            <div className="p-5 border-b border-slate-100 flex items-center justify-between">
              <h3 className="font-bold text-base flex items-center gap-2 text-slate-900">
                <Radio className="w-4 h-4 text-emerald-600" /> Connect Live to Venue POS
              </h3>
              <button type="button" onClick={() => setShowLiveModal(false)} className="p-1 rounded hover:bg-slate-100">
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="p-5 space-y-3">
              <p className="text-xs text-slate-500">
                Enter your venue&apos;s reachable HTTPS, Tailscale, or LAN SMEazy POS address and sign in with your
                password for real-time read &amp; write control across all POS modules.
              </p>
              <div>
                <label className="label">Venue Server URL</label>
                <input
                  className="input font-mono text-xs"
                  value={liveUrlInput}
                  onChange={e => setLiveUrlInput(e.target.value)}
                  placeholder="https://pos.myvenue.co.ke or 192.168.1.20:8000"
                  required
                  autoFocus
                />
              </div>
              <div>
                <label className="label">Email</label>
                <input
                  type="email"
                  className="input"
                  value={liveEmail}
                  onChange={e => setLiveEmail(e.target.value)}
                  required
                />
              </div>
              <div>
                <label className="label">Password</label>
                <input
                  type="password"
                  className="input"
                  value={livePassword}
                  onChange={e => setLivePassword(e.target.value)}
                  placeholder="••••••••"
                  required
                />
              </div>
            </div>
            <div className="p-5 border-t border-slate-100 flex justify-end gap-2">
              <button type="button" onClick={() => setShowLiveModal(false)} className="btn-secondary">Cancel</button>
              <button type="submit" disabled={connectingLive} className="btn-primary">
                {connectingLive ? <Spinner size="sm" /> : 'Connect Live'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Adaptive Mobile Bottom Navigation Bar */}
      {mobileTabs.length > 0 && (
        <nav className="lg:hidden fixed bottom-0 inset-x-0 z-30 bg-slate-900 border-t border-slate-800 flex items-center justify-around px-1 py-1.5 safe-bottom print:hidden">
          {mobileTabs.map(({ href, label, icon: Icon }) => {
            const active = location.pathname === href || location.pathname.startsWith(href + '/')
            if (licenseLocked) {
              return (
                <span
                  key={href}
                  className="flex flex-col items-center justify-center gap-0.5 px-2.5 py-1 rounded-lg text-[11px] font-medium min-w-[56px] text-slate-600 opacity-40 pointer-events-none select-none"
                >
                  <Icon className="w-4 h-4" />
                  <span className="truncate">{label}</span>
                </span>
              )
            }
            return (
              <Link
                key={href}
                to={href}
                className={clsx(
                  'flex flex-col items-center justify-center gap-0.5 px-2.5 py-1 rounded-lg text-[11px] font-medium min-w-[56px] transition-colors',
                  active ? 'text-white bg-brand-600/90' : 'text-slate-400 hover:text-white'
                )}
              >
                <Icon className="w-4 h-4" />
                <span className="truncate">{label}</span>
              </Link>
            )
          })}
          <button
            type="button"
            onClick={() => setDrawerOpen(true)}
            className="flex flex-col items-center justify-center gap-0.5 px-2.5 py-1 rounded-lg text-[11px] font-medium text-slate-400 hover:text-white min-w-[56px]"
          >
            <Menu className="w-4 h-4" />
            <span>More</span>
          </button>
        </nav>
      )}
    </div>
  )
}
