import { useEffect, useState, useCallback } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  Cloud,
  CloudOff,
  Wifi,
  WifiOff,
  Server,
  Smartphone,
  RefreshCw,
  HardDriveDownload,
  RotateCcw,
  CheckCircle2,
  AlertTriangle,
  Copy,
  ShieldCheck,
  ChevronDown,
  ChevronUp,
  LogOut,
  QrCode,
  X,
} from 'lucide-react'
import toast from 'react-hot-toast'
import clsx from 'clsx'
import {
  syncApi,
  apiErrorMessage,
  testHostHealth,
  type ServerInfo,
  type HostHealthCheckResult,
} from '../../lib/api'
import {
  getRuntimeMode,
  setRuntimeMode,
  getPairedHostUrl,
  setPairedHostUrl,
  getRuntimeModeLabel,
  addRecentHost,
  isAndroidRuntime,
  isTauriRuntime,
  type RuntimeMode,
} from '../../lib/runtimeMode'
import { useAuthStore, useDeviceStore } from '../../hooks/useAuth'
import { formatPosDateTime } from '../../lib/clock'
import { QrCodeSvg } from '../../lib/qrSvg'
import { Spinner } from '../shared/Spinner'

interface Props {
  serverInfo: ServerInfo | null
  canManage: boolean
}

export function ConnectionAndSyncSection({ serverInfo, canManage }: Props) {
  const navigate = useNavigate()
  const logout = useAuthStore((s) => s.logout)
  const clearBusiness = useDeviceStore((s) => s.clearBusiness)
  const business = useDeviceStore((s) => s.business)

  const [mode, setMode] = useState<RuntimeMode>(() => getRuntimeMode())
  const [pairedUrl, setPairedUrl] = useState<string>(() => getPairedHostUrl() ?? '')
  const [lanTest, setLanTest] = useState<HostHealthCheckResult | null>(null)
  const [lanTesting, setLanTesting] = useState(false)
  const [lanError, setLanError] = useState('')
  const [showQr, setShowQr] = useState(false)

  // Cloud Sync & Backup state (HOST_SERVER / STANDALONE_MOBILE)
  const [syncCfg, setSyncCfg] = useState<any>(null)
  const [supaUrl, setSupaUrl] = useState('')
  const [supaAnonKey, setSupaAnonKey] = useState('')
  const [authEmail, setAuthEmail] = useState('')
  const [authPassword, setAuthPassword] = useState('')
  const [deviceName, setDeviceName] = useState('')
  const [syncEnabled, setSyncEnabled] = useState(false)

  const [saving, setSaving] = useState(false)
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [showErrors, setShowErrors] = useState(false)
  const [outboxItems, setOutboxItems] = useState<any[]>([])
  const [loadingOutbox, setLoadingOutbox] = useState(false)

  // Restore backup modal
  const [showRestoreModal, setShowRestoreModal] = useState(false)
  const [backups, setBackups] = useState<any[]>([])
  const [loadingBackups, setLoadingBackups] = useState(false)
  const [restoringPath, setRestoringPath] = useState<string | null>(null)

  // Change Host inline form (for LAN_CLIENT)
  const [editingHost, setEditingHost] = useState(false)
  const [hostInput, setHostInput] = useState(() => getPairedHostUrl() ?? '')

  const loadSyncState = useCallback(async () => {
    if (getRuntimeMode() === 'LAN_CLIENT') return
    try {
      const res = await syncApi.getConfig()
      const d = res.data?.data
      if (d) {
        setSyncCfg(d)
        if (d.supabase_url) setSupaUrl(d.supabase_url)
        if (d.auth_email) setAuthEmail(d.auth_email)
        if (d.device_name) setDeviceName(d.device_name)
        setSyncEnabled(Boolean(d.sync_enabled))
      }
    } catch {
      /* offline or demo */
    }
  }, [])

  useEffect(() => {
    loadSyncState()
    if (getRuntimeMode() === 'LAN_CLIENT' && getPairedHostUrl()) {
      runLanTest(getPairedHostUrl()!)
    }
  }, [loadSyncState])

  async function runLanTest(target: string) {
    setLanTesting(true)
    setLanError('')
    try {
      const res = await testHostHealth(target, 5000)
      setLanTest(res)
    } catch (err: any) {
      setLanTest(null)
      setLanError(
        err?.message === 'NOT_SMEAZY'
          ? 'Host answered, but it is not a SMEazy POS server.'
          : 'Host unreachable. Check Wi-Fi, disable AP isolation, and verify Windows Firewall allows TCP port 8000.',
      )
    } finally {
      setLanTesting(false)
    }
  }

  async function handleSaveNewHost(e: React.FormEvent) {
    e.preventDefault()
    if (!hostInput.trim()) return toast.error('Enter the Host Server IP or URL')
    setLanTesting(true)
    setLanError('')
    try {
      const res = await testHostHealth(hostInput.trim(), 5000)
      setPairedHostUrl(res.url)
      setRuntimeMode('LAN_CLIENT')
      addRecentHost({ url: res.url, businessName: res.business?.name, version: res.version })
      setPairedUrl(res.url)
      setLanTest(res)
      setEditingHost(false)
      toast.success(`Paired with ${res.business?.name ?? res.url} (${res.latencyMs}ms)`)
    } catch (err: any) {
      setLanError(apiErrorMessage(err, 'Could not reach host server on TCP port 8000'))
    } finally {
      setLanTesting(false)
    }
  }

  async function handleChangeConnectionMode(targetMode: 'wizard' | 'standalone') {
    const pending = Number(syncCfg?.pending_outbox_count ?? 0)
    if (mode === 'STANDALONE_MOBILE' && pending > 0) {
      const proceed = window.confirm(
        `Warning: This standalone device has ${pending} unsynced local outbox change(s) not yet pushed to Supabase Cloud.\n\nSync Now first so you don't leave local changes behind. Continue switching mode anyway?`,
      )
      if (!proceed) return
    }
    if (targetMode === 'standalone') {
      const nextMode: RuntimeMode = isTauriRuntime && isAndroidRuntime ? 'STANDALONE_MOBILE' : 'HOST_SERVER'
      setPairedHostUrl(null)
      setRuntimeMode(nextMode)
      setMode(nextMode)
      logout()
      clearBusiness()
      toast.success(`Switched to ${getRuntimeModeLabel(nextMode)} mode`)
      navigate('/register')
    } else {
      logout()
      clearBusiness()
      navigate('/register')
    }
  }

  async function handleSaveSyncConfig(e: React.FormEvent) {
    e.preventDefault()
    if (!canManage) return
    if (supaAnonKey.trim().startsWith('sb_secret_')) {
      return toast.error('Never enter a Supabase secret / service_role key. Use the Publishable / Anon Key.')
    }
    setSaving(true)
    try {
      const res = await syncApi.updateConfig({
        supabase_url: supaUrl.trim() || undefined,
        supabase_anon_key: supaAnonKey.trim() || undefined,
        sync_enabled: syncEnabled,
        runtime_mode: mode,
        device_name: deviceName.trim() || undefined,
        auth_email: authEmail.trim() || undefined,
        auth_password: authPassword || undefined,
      })
      setSyncCfg(res.data?.data)
      setAuthPassword('')
      setSupaAnonKey('')
      toast.success(
        authPassword
          ? 'Signed into Supabase Auth & saved Cloud Sync configuration'
          : 'Cloud Sync settings saved',
      )
    } catch (err: any) {
      toast.error(apiErrorMessage(err, 'Failed to save Cloud Sync configuration'))
    } finally {
      setSaving(false)
    }
  }

  async function handleSyncNow() {
    setBusyAction('sync')
    try {
      const [pushRes, pullRes] = await Promise.all([syncApi.pushNow(), syncApi.pullNow()])
      const p = pushRes.data?.data ?? {}
      const d = pullRes.data?.data ?? {}
      if (p.auth_expired || d.auth_expired) {
        toast.error('Supabase sync session expired — enter your Sync Password and click Save & Sign In.')
      } else if (p.error || d.error) {
        toast.error(p.error || d.error)
      } else {
        toast.success(`Synced! Pushed ${p.accepted ?? 0} outbox event(s), pulled ${d.applied ?? 0} remote update(s).`)
      }
      await loadSyncState()
    } catch (err: any) {
      toast.error(apiErrorMessage(err, 'Sync failed'))
    } finally {
      setBusyAction(null)
    }
  }

  async function handleBackupNow() {
    setBusyAction('backup')
    try {
      const res = await syncApi.backupNow()
      const snap = res.data?.data
      toast.success(
        `Cloud backup uploaded (${((snap?.size_bytes ?? 0) / 1024).toFixed(1)} KB · SHA-256 verified)`,
      )
      await loadSyncState()
    } catch (err: any) {
      toast.error(apiErrorMessage(err, 'Cloud backup failed — verify private bucket pos-backups & Auth session'))
    } finally {
      setBusyAction(null)
    }
  }

  async function openOutboxDrawer() {
    const next = !showErrors
    setShowErrors(next)
    if (!next) return
    setLoadingOutbox(true)
    try {
      const res = await syncApi.listOutbox({ limit: 40 })
      setOutboxItems(res.data?.data?.items ?? [])
    } catch (err: any) {
      toast.error(apiErrorMessage(err, 'Could not load sync outbox'))
    } finally {
      setLoadingOutbox(false)
    }
  }

  async function handleRetryFailed() {
    setBusyAction('retry')
    try {
      const res = await syncApi.retryFailed()
      toast.success(`Re-queued ${res.data?.data?.requeued ?? 0} failed item(s)`)
      await handleSyncNow()
      const list = await syncApi.listOutbox({ limit: 40 })
      setOutboxItems(list.data?.data?.items ?? [])
    } catch (err: any) {
      toast.error(apiErrorMessage(err, 'Retry failed'))
    } finally {
      setBusyAction(null)
    }
  }

  async function openRestoreModal() {
    setShowRestoreModal(true)
    setLoadingBackups(true)
    try {
      const res = await syncApi.listBackups()
      setBackups(res.data?.data?.backups ?? [])
    } catch (err: any) {
      toast.error(apiErrorMessage(err, 'Could not load cloud backups'))
    } finally {
      setLoadingBackups(false)
    }
  }

  async function handleRestoreBackup(snap: any) {
    const ok = window.confirm(
      `Restore cloud backup from ${snap.created_at}?\n\nSMEazy POS will first verify the SHA-256 checksum and save a local safety copy (smeazy.db.pre-restore). Local fiscal keys and licensing certificates are preserved untouched.`,
    )
    if (!ok) return
    setRestoringPath(snap.storage_path)
    try {
      const res = await syncApi.restoreBackup({
        storage_path: snap.storage_path,
        expected_sha256: snap.sha256,
      })
      const d = res.data?.data
      toast.success(`Restored ${d?.restored_rows ?? 0} records! Safety copy saved to smeazy.db.pre-restore.`)
      setShowRestoreModal(false)
    } catch (err: any) {
      toast.error(apiErrorMessage(err, 'Restore failed'))
    } finally {
      setRestoringPath(null)
    }
  }

  async function handleDisconnectCloud() {
    if (!window.confirm('Disconnect Supabase Cloud Sync on this device? Local SQLite data remains intact.')) return
    setBusyAction('disconnect')
    try {
      await syncApi.disconnect()
      setSyncEnabled(false)
      toast.success('Disconnected from Supabase Cloud Sync')
      await loadSyncState()
    } catch (err: any) {
      toast.error(apiErrorMessage(err, 'Failed to disconnect'))
    } finally {
      setBusyAction(null)
    }
  }

  const primaryLanAddress =
    serverInfo && serverInfo.addresses.length > 0
      ? `http://${serverInfo.addresses[0]}:${serverInfo.port || '8000'}`
      : null

  const ModeIcon =
    mode === 'HOST_SERVER' ? Server : mode === 'LAN_CLIENT' ? Wifi : Smartphone

  return (
    <div id="cloud-sync" className="space-y-6">
      {/* ── Active Runtime Mode & LAN Connection Card ─────────────────────────── */}
      <div className="card p-5 sm:p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <ModeIcon className="w-5 h-5 text-brand-600" />
            <div>
              <h2 className="font-semibold text-lg">Connection Mode &amp; Local Network</h2>
              <p className="text-xs text-slate-500">
                Cross-platform runtime mode persisted on this terminal
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <span
              className={clsx(
                'inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold border',
                mode === 'HOST_SERVER'
                  ? 'bg-indigo-50 text-indigo-800 border-indigo-200'
                  : mode === 'LAN_CLIENT'
                    ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                    : 'bg-cyan-50 text-cyan-800 border-cyan-200',
              )}
            >
              <ModeIcon className="w-3.5 h-3.5" />
              {getRuntimeModeLabel(mode)}
            </span>
            <button
              type="button"
              onClick={() => handleChangeConnectionMode('wizard')}
              className="btn-secondary py-1.5 px-3 text-xs"
            >
              Change Connection Mode
            </button>
          </div>
        </div>

        {/* HOST_SERVER panel */}
        {mode === 'HOST_SERVER' && (
          <div className="rounded-xl bg-slate-50 border border-slate-200 p-4 space-y-3">
            <p className="text-sm text-slate-700">
              This machine is running as the <strong>Host Server</strong> on TCP port{' '}
              <code className="bg-white border border-slate-200 px-1.5 py-0.5 rounded font-mono text-xs">
                {serverInfo?.port ?? '8000'}
              </code>
              . Waiter tablets on the same Wi-Fi choose <strong>Join Existing Business</strong> and enter:
            </p>
            {serverInfo && serverInfo.addresses.length > 0 ? (
              <div className="flex flex-wrap items-center gap-2">
                {serverInfo.addresses.map((addr) => {
                  const full = `${addr}:${serverInfo.port || '8000'}`
                  return (
                    <div
                      key={addr}
                      className="inline-flex items-center gap-2 px-3.5 py-2 rounded-lg bg-white border border-slate-300 font-mono text-sm font-semibold text-slate-900"
                    >
                      <span>{full}</span>
                      <button
                        type="button"
                        onClick={() => {
                          navigator.clipboard?.writeText(full)
                          toast.success(`Copied ${full}`)
                        }}
                        className="text-slate-400 hover:text-slate-700"
                        title="Copy host address"
                      >
                        <Copy className="w-4 h-4" />
                      </button>
                    </div>
                  )
                })}
                {primaryLanAddress && (
                  <button
                    type="button"
                    onClick={() => setShowQr((v) => !v)}
                    className="btn-secondary py-2 px-3 text-xs inline-flex items-center gap-1.5"
                  >
                    <QrCode className="w-4 h-4" />
                    {showQr ? 'Hide Pairing QR' : 'Show Pairing QR'}
                  </button>
                )}
              </div>
            ) : (
              <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-lg p-3">
                Could not auto-detect LAN IPv4 address. Connect to Wi-Fi/Ethernet or run{' '}
                <code className="font-mono">ipconfig</code> and use port {serverInfo?.port ?? '8000'}.
              </p>
            )}

            {showQr && primaryLanAddress && (
              <div className="inline-flex flex-col items-center bg-white border border-slate-200 rounded-xl p-4 shadow-sm">
                <QrCodeSvg value={primaryLanAddress} size={156} />
                <p className="font-mono text-xs text-slate-700 mt-2">{primaryLanAddress}</p>
                <p className="text-[11px] text-slate-500">Local Wi-Fi pairing URL</p>
              </div>
            )}

            <p className="text-xs text-slate-500">
              Firewall tip: Allow <strong>SMEazy POS</strong> (TCP port 8000) on Private networks in Windows Firewall and disable Wi-Fi AP/Client Isolation on your router.
            </p>
          </div>
        )}

        {/* LAN_CLIENT panel */}
        {mode === 'LAN_CLIENT' && (
          <div className="rounded-xl bg-slate-50 border border-slate-200 p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="space-y-0.5">
                <p className="text-xs uppercase font-semibold tracking-wide text-slate-500">
                  Connected Host Server
                </p>
                <p className="font-mono text-sm font-bold text-slate-900">{pairedUrl || 'Not configured'}</p>
              </div>
              <div className="flex items-center gap-2">
                {lanTest ? (
                  <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-emerald-100 text-emerald-800 text-xs font-semibold">
                    <Wifi className="w-3.5 h-3.5" /> Online · {lanTest.latencyMs}ms · v{lanTest.version}
                  </span>
                ) : lanError ? (
                  <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-rose-100 text-rose-800 text-xs font-semibold">
                    <WifiOff className="w-3.5 h-3.5" /> Unreachable
                  </span>
                ) : null}
              </div>
            </div>

            {lanError && (
              <p className="text-xs text-rose-700 bg-rose-50 border border-rose-200 rounded-lg px-3 py-2">
                {lanError}
              </p>
            )}

            {editingHost ? (
              <form onSubmit={handleSaveNewHost} className="flex flex-wrap gap-2">
                <input
                  className="input flex-1 min-w-[220px] font-mono text-sm"
                  value={hostInput}
                  onChange={(e) => setHostInput(e.target.value)}
                  placeholder="192.168.1.50:8000"
                  autoFocus
                />
                <button type="submit" disabled={lanTesting} className="btn-primary text-xs">
                  {lanTesting ? <Spinner size="sm" /> : 'Test & Save Host'}
                </button>
                <button type="button" onClick={() => setEditingHost(false)} className="btn-secondary text-xs">
                  Cancel
                </button>
              </form>
            ) : (
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={lanTesting || !pairedUrl}
                  onClick={() => runLanTest(pairedUrl)}
                  className="btn-secondary text-xs inline-flex items-center gap-1.5"
                >
                  {lanTesting ? <Spinner size="sm" /> : <RefreshCw className="w-3.5 h-3.5" />}
                  Test Connection
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setHostInput(pairedUrl)
                    setEditingHost(true)
                  }}
                  className="btn-secondary text-xs"
                >
                  Change Host
                </button>
                <button
                  type="button"
                  onClick={() => handleChangeConnectionMode('standalone')}
                  className="btn-secondary text-xs"
                >
                  Switch to Standalone
                </button>
              </div>
            )}

            <div className="rounded-lg bg-indigo-50 border border-indigo-200 px-3 py-2 text-xs text-indigo-900">
              <strong>Supabase Cloud Sync &amp; Backups are managed by the Host Server.</strong> LAN Client terminals never run duplicate cloud sync writers so stock and revenue records stay consistent.
            </div>
          </div>
        )}

        {/* STANDALONE_MOBILE info banner */}
        {mode === 'STANDALONE_MOBILE' && (
          <div className="rounded-xl bg-cyan-50 border border-cyan-200 px-4 py-3 text-xs text-cyan-950 flex items-start gap-2.5">
            <ShieldCheck className="w-4 h-4 text-cyan-700 shrink-0 mt-0.5" />
            <div>
              <strong>Zero-Port In-Process SQLite Mode Active:</strong> All POS operations execute directly against this device&apos;s private SQLite database via Tauri IPC (no background TCP port 8000, immune to Android Doze kills). Configure Supabase Cloud Sync below to back up data off-site and share orders/stock across multiple standalone tablets.
            </div>
          </div>
        )}
      </div>

      {/* ── Supabase Bidirectional Cloud Sync & Backup (HOST_SERVER & STANDALONE_MOBILE only) ── */}
      {mode !== 'LAN_CLIENT' && (
        <div className="card p-5 sm:p-6 space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Cloud className="w-5 h-5 text-cyan-600" />
              <div>
                <h2 className="font-semibold text-lg">Supabase Cloud Sync &amp; Off-Site Backups</h2>
                <p className="text-xs text-slate-500">
                  Authenticated RLS sync (`authenticated` role only — zero `service_role` keys, zero synced secrets)
                </p>
              </div>
            </div>
            <label className="flex items-center gap-2 cursor-pointer">
              <span className="text-xs font-medium text-slate-600">
                Sync {syncEnabled ? 'Enabled' : 'Paused'}
              </span>
              <button
                type="button"
                disabled={!canManage}
                onClick={() => setSyncEnabled((v) => !v)}
                className={clsx(
                  'w-11 h-6 rounded-full transition-colors relative disabled:opacity-50',
                  syncEnabled ? 'bg-cyan-600' : 'bg-slate-300',
                )}
              >
                <span
                  className="absolute top-0.5 w-5 h-5 bg-white rounded-full transition-all"
                  style={{ left: syncEnabled ? '22px' : '2px' }}
                />
              </button>
            </label>
          </div>

          {syncCfg?.auth_expired && (
            <div className="rounded-xl bg-rose-50 border border-rose-300 px-4 py-3 text-xs text-rose-900 flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0" />
              <span>
                Your Supabase Auth sync session expired. Local POS operations remain queued safely — re-enter your Sync Password below and click <strong>Save &amp; Sign In</strong> to resume pushing.
              </span>
            </div>
          )}

          {/* Live Status Cards */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <div className="rounded-xl bg-slate-50 border border-slate-200 p-3">
              <p className="text-[11px] uppercase font-semibold text-slate-500">Pending Outbox</p>
              <p
                className={clsx(
                  'text-xl font-bold mt-1',
                  (syncCfg?.pending_outbox_count ?? 0) > 0 ? 'text-amber-600' : 'text-emerald-700',
                )}
              >
                {syncCfg?.pending_outbox_count ?? 0}
              </p>
              <p className="text-[11px] text-slate-500">
                {syncCfg?.failed_outbox_count ?? 0} failed · {syncCfg?.synced_outbox_count ?? 0} synced
              </p>
            </div>
            <div className="rounded-xl bg-slate-50 border border-slate-200 p-3">
              <p className="text-[11px] uppercase font-semibold text-slate-500">Last Push</p>
              <p className="text-sm font-bold text-slate-900 mt-1.5 truncate">
                {syncCfg?.last_push_at ? formatPosDateTime(syncCfg.last_push_at) : 'Never'}
              </p>
              <p className="text-[11px] text-slate-500">
                {syncCfg?.authenticated ? 'Authenticated JWT' : 'Not signed in'}
              </p>
            </div>
            <div className="rounded-xl bg-slate-50 border border-slate-200 p-3">
              <p className="text-[11px] uppercase font-semibold text-slate-500">Last Pull</p>
              <p className="text-sm font-bold text-slate-900 mt-1.5 truncate">
                {syncCfg?.last_pull_at ? formatPosDateTime(syncCfg.last_pull_at) : 'Never'}
              </p>
              <p className="text-[11px] text-slate-500 font-mono">
                Cursor #{syncCfg?.last_pull_cursor ?? 0}
              </p>
            </div>
            <div className="rounded-xl bg-slate-50 border border-slate-200 p-3">
              <p className="text-[11px] uppercase font-semibold text-slate-500">Last Cloud Backup</p>
              <p className="text-sm font-bold text-slate-900 mt-1.5 truncate">
                {syncCfg?.last_backup_at ? formatPosDateTime(syncCfg.last_backup_at) : 'Never'}
              </p>
              <p className="text-[11px] text-slate-500">
                {syncCfg?.last_backup_size_bytes
                  ? `${(syncCfg.last_backup_size_bytes / 1024).toFixed(1)} KB (.json.gz)`
                  : 'Private pos-backups'}
              </p>
            </div>
          </div>

          {business?.id && (
            <div className="rounded-lg bg-slate-50 border border-slate-200 px-3 py-2 text-xs text-slate-600 flex flex-wrap items-center justify-between gap-2">
              <span>
                Company Sync ID (for <code className="font-mono">pos_company_members</code>):{' '}
                <code className="font-mono font-semibold text-slate-900">{business.id}</code>
              </span>
              <button
                type="button"
                onClick={() => {
                  navigator.clipboard?.writeText(business.id)
                  toast.success('Copied Company Sync ID')
                }}
                className="text-brand-600 hover:underline inline-flex items-center gap-1 font-medium"
              >
                <Copy className="w-3.5 h-3.5" /> Copy ID
              </button>
            </div>
          )}

          <form onSubmit={handleSaveSyncConfig} className="space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="label">Supabase Project URL</label>
                <input
                  className="input"
                  disabled={!canManage}
                  value={supaUrl}
                  onChange={(e) => setSupaUrl(e.target.value)}
                  placeholder="https://your-project-ref.supabase.co"
                />
              </div>
              <div>
                <label className="label">Publishable / Anon Key (Never service_role)</label>
                <input
                  type="password"
                  className="input"
                  disabled={!canManage}
                  value={supaAnonKey}
                  onChange={(e) => setSupaAnonKey(e.target.value)}
                  placeholder={syncCfg?.has_anon_key ? '•••••••• (saved — leave blank to keep)' : 'eyJhbGciOi... or sb_publishable_...'}
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <label className="label">Sync Account Email (Supabase Auth)</label>
                <input
                  type="email"
                  className="input"
                  disabled={!canManage}
                  value={authEmail}
                  onChange={(e) => setAuthEmail(e.target.value)}
                  placeholder="sync@yourvenue.co.ke"
                />
              </div>
              <div>
                <label className="label">Sync Account Password</label>
                <input
                  type="password"
                  className="input"
                  disabled={!canManage}
                  value={authPassword}
                  onChange={(e) => setAuthPassword(e.target.value)}
                  placeholder={syncCfg?.authenticated ? '•••••••• (authenticated)' : 'Enter password to sign in'}
                />
              </div>
              <div>
                <label className="label">Device Label</label>
                <input
                  className="input"
                  disabled={!canManage}
                  value={deviceName}
                  onChange={(e) => setDeviceName(e.target.value)}
                  placeholder="Main Counter PC / Tablet 1"
                />
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <div className="flex flex-wrap gap-2">
                <button
                  type="submit"
                  disabled={!canManage || saving}
                  className="btn-primary text-xs sm:text-sm inline-flex items-center gap-1.5"
                >
                  {saving ? <Spinner size="sm" /> : <CheckCircle2 className="w-4 h-4" />}
                  {authPassword ? 'Save & Sign In to Cloud' : 'Save Sync Config'}
                </button>
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={handleSyncNow}
                  className="btn-secondary text-xs sm:text-sm inline-flex items-center gap-1.5"
                >
                  {busyAction === 'sync' ? <Spinner size="sm" /> : <RefreshCw className="w-4 h-4 text-cyan-600" />}
                  Sync Now
                </button>
                <button
                  type="button"
                  disabled={!canManage || busyAction !== null}
                  onClick={handleBackupNow}
                  className="btn-secondary text-xs sm:text-sm inline-flex items-center gap-1.5"
                >
                  {busyAction === 'backup' ? <Spinner size="sm" /> : <HardDriveDownload className="w-4 h-4 text-emerald-600" />}
                  Back Up Now
                </button>
                <button
                  type="button"
                  disabled={!canManage || busyAction !== null}
                  onClick={openRestoreModal}
                  className="btn-secondary text-xs sm:text-sm inline-flex items-center gap-1.5"
                >
                  <RotateCcw className="w-4 h-4 text-amber-600" />
                  Restore from Backup
                </button>
              </div>
              {syncCfg?.authenticated && canManage && (
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={handleDisconnectCloud}
                  className="text-xs text-rose-600 hover:underline inline-flex items-center gap-1 font-medium"
                >
                  <LogOut className="w-3.5 h-3.5" /> Disconnect Cloud
                </button>
              )}
            </div>
          </form>

          {syncCfg?.last_error && (
            <div className="rounded-lg bg-amber-50 border border-amber-200 px-3 py-2 text-xs text-amber-900">
              <strong>Last sync notice:</strong> {syncCfg.last_error}
            </div>
          )}

          {/* Sync Outbox & Errors Drawer */}
          <div className="border-t border-slate-200 pt-3">
            <div className="flex items-center justify-between">
              <button
                type="button"
                onClick={openOutboxDrawer}
                className="text-xs font-semibold text-slate-700 hover:text-brand-600 inline-flex items-center gap-1.5"
              >
                {showErrors ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
                Sync Outbox &amp; Error Queue ({syncCfg?.pending_outbox_count ?? 0} pending, {syncCfg?.failed_outbox_count ?? 0} failed)
              </button>
              {((syncCfg?.failed_outbox_count ?? 0) > 0 || (syncCfg?.pending_outbox_count ?? 0) > 0) && canManage && (
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={handleRetryFailed}
                  className="text-xs font-semibold text-brand-600 hover:underline"
                >
                  Retry Failed / Stuck
                </button>
              )}
            </div>

            {showErrors && (
              <div className="mt-3 max-h-64 overflow-y-auto border border-slate-200 rounded-xl divide-y divide-slate-100 bg-slate-50">
                {loadingOutbox ? (
                  <div className="p-4 flex justify-center"><Spinner size="sm" /></div>
                ) : outboxItems.length === 0 ? (
                  <p className="p-4 text-xs text-slate-500 text-center">No outbox events recorded yet.</p>
                ) : (
                  outboxItems.map((it) => (
                    <div key={it.id} className="px-3 py-2 text-xs flex flex-wrap items-center justify-between gap-2">
                      <div className="min-w-0">
                        <span className="font-mono font-semibold text-slate-800">{it.table_name}</span>{' '}
                        <span className="text-slate-500">({it.operation})</span>
                        {it.last_error && (
                          <p className="text-rose-600 text-[11px] truncate max-w-md">{it.last_error}</p>
                        )}
                      </div>
                      <span
                        className={clsx(
                          'px-2 py-0.5 rounded-full text-[10px] font-bold',
                          it.status === 'SYNCED'
                            ? 'bg-emerald-100 text-emerald-700'
                            : it.status === 'FAILED'
                              ? 'bg-rose-100 text-rose-700'
                              : 'bg-amber-100 text-amber-800',
                        )}
                      >
                        {it.status} · #{it.attempts}
                      </span>
                    </div>
                  ))
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Restore Backup Modal */}
      {showRestoreModal && (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-2xl w-full max-w-lg shadow-2xl overflow-hidden">
            <div className="p-5 border-b border-slate-100 flex items-center justify-between">
              <h3 className="font-bold text-base flex items-center gap-2 text-slate-900">
                <RotateCcw className="w-4 h-4 text-amber-600" /> Restore from Cloud Backup
              </h3>
              <button type="button" onClick={() => setShowRestoreModal(false)} className="p-1 rounded hover:bg-slate-100">
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="p-5 space-y-3 max-h-[65vh] overflow-y-auto">
              <p className="text-xs text-slate-500">
                Selecting a backup downloads it from your private <code className="font-mono">pos-backups</code> bucket, verifies its SHA-256 checksum, saves a local copy to <code className="font-mono">smeazy.db.pre-restore</code>, and restores non-secret records safely.
              </p>
              {loadingBackups ? (
                <div className="py-8 flex justify-center"><Spinner size="md" /></div>
              ) : backups.length === 0 ? (
                <div className="py-8 text-center text-xs text-slate-400">
                  <CloudOff className="w-8 h-8 mx-auto mb-2 text-slate-300" />
                  No cloud backups found yet. Click <strong>Back Up Now</strong> first.
                </div>
              ) : (
                <div className="space-y-2">
                  {backups.map((b) => (
                    <div
                      key={b.id}
                      className="border border-slate-200 rounded-xl p-3 flex items-center justify-between gap-3"
                    >
                      <div className="min-w-0">
                        <p className="text-sm font-semibold text-slate-900">
                          {formatPosDateTime(b.created_at)}
                        </p>
                        <p className="text-[11px] font-mono text-slate-500 truncate">
                          v{b.schema_version} · {(Number(b.size_bytes || 0) / 1024).toFixed(1)} KB · {String(b.sha256 || '').slice(0, 12)}…
                        </p>
                      </div>
                      <button
                        type="button"
                        disabled={restoringPath !== null}
                        onClick={() => handleRestoreBackup(b)}
                        className="btn-secondary py-1.5 px-3 text-xs shrink-0"
                      >
                        {restoringPath === b.storage_path ? <Spinner size="sm" /> : 'Restore'}
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
            <div className="p-4 border-t border-slate-100 flex justify-end">
              <button type="button" onClick={() => setShowRestoreModal(false)} className="btn-secondary text-xs">
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
