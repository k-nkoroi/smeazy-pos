import { useState, useEffect, useRef } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { LayoutDashboard, Store, ArrowLeft, Delete, Cloud, RefreshCw, Sparkles, Settings2, Nfc, LogIn, LogOut } from 'lucide-react'
import toast from 'react-hot-toast'
import clsx from 'clsx'
import {
  authApi, shiftsApi, syncApi, apiErrorMessage, probeServer,
  getServerUrl, setServerUrl,
  getRemoteLiveUrl, setRemoteLiveUrl,
  getSupabaseCloudConfig, setSupabaseCloudConfig,
} from '../lib/api'
import { cancelNfcOperation, readMemberCard } from '../lib/membersBridge'
import { getRuntimeMode, getRuntimeModeLabel } from '../lib/runtimeMode'
import { uninstallRemoteExecSnapshotAdapter } from '../lib/remoteExecAdapter'
import { useAuthStore, useDeviceStore } from '../hooks/useAuth'
import { defaultHomeForRoles } from '../lib/permissions'
import { Spinner } from '../components/shared/Spinner'
import { useClockStore, posTimeAgo } from '../lib/clock'
import {
  pullRemoteExecSnapshot,
  loadRemoteExecSnapshot,
  clearRemoteExecSnapshot,
  authenticateRemoteExec,
  getClockSettingsFromSnapshot,
  getRemoteExecMeta,
} from '../lib/remoteExecStore'

type Mode = 'choose' | 'admin' | 'pos' | 'rfid_shift' | 'cloud' | 'remote_exec'

export default function LoginPage() {
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  const setAuth = useAuthStore(s => s.setAuth)
  const business = useDeviceStore(s => s.business)
  const setBusiness = useDeviceStore(s => s.setBusiness)
  const clearBusiness = useDeviceStore(s => s.clearBusiness)

  const existingCloud = getSupabaseCloudConfig()
  const remoteMeta = getRemoteExecMeta()

  // If redirected from onboarding (?mode=remote_exec), jump directly to Remote Executive Login
  const [mode, setMode] = useState<Mode>(() => {
    const m = searchParams.get('mode')
    if (m === 'remote_exec' && existingCloud?.enabled) return 'remote_exec'
    if (m === 'cloud') return 'cloud'
    return 'choose'
  })

  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [pin, setPin] = useState('')
  const [loading, setLoading] = useState(false)

  // Remote Executive Portal (Cloud Snapshot + optional Live Venue Server) state
  const [supaUrl, setSupaUrl] = useState(existingCloud?.url ?? '')
  const [supaKey, setSupaKey] = useState(existingCloud?.key ?? '')
  const [remoteLiveUrl, setRemoteLiveUrlInput] = useState(() => getRemoteLiveUrl() ?? '')
  const [remotePortalTab, setRemotePortalTab] = useState<'snapshot' | 'live'>(() => (getRemoteLiveUrl() ? 'live' : 'snapshot'))
  const [syncingCloud, setSyncingCloud] = useState(false)

  // Public RFID Shift Clock-In / Clock-Out Kiosk state
  const [scanningShiftRfid, setScanningShiftRfid] = useState(false)
  const [manualShiftUid, setManualShiftUid] = useState('')
  const [shiftTapResult, setShiftTapResult] = useState<{
    action: 'clock_in' | 'clock_out'
    staffName: string
    message: string
  } | null>(null)
  const shiftScanAbortRef = useRef<AbortController | null>(null)

  useEffect(() => {
    return () => {
      shiftScanAbortRef.current?.abort()
      cancelNfcOperation()
    }
  }, [])

  async function scanStaffRfidKiosk() {
    if (!business) return toast.error('No business paired on this device')
    shiftScanAbortRef.current?.abort()
    const ac = new AbortController()
    shiftScanAbortRef.current = ac
    setScanningShiftRfid(true)
    setShiftTapResult(null)
    try {
      const read = await readMemberCard({ timeoutMs: 25_000, signal: ac.signal })
      setLoading(true)
      const res = await shiftsApi.publicRfidTap({
        business_id: business.id,
        card_uid: read.uid,
        block4_token_hex: read.block4TokenHex ?? undefined,
        chip_type: read.chipType,
      })
      const d = res.data.data
      setShiftTapResult({
        action: d.action,
        staffName: d.staff_name,
        message: d.message,
      })
      toast.success(d.message)
    } catch (err: any) {
      if (!err?.message?.toLowerCase().includes('cancel')) {
        toast.error(apiErrorMessage(err, err?.message ?? 'RFID shift tap failed'))
      }
    } finally {
      setScanningShiftRfid(false)
      setLoading(false)
    }
  }

  async function manualStaffRfidKioskSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (!business || !manualShiftUid.trim()) return
    setLoading(true)
    try {
      const res = await shiftsApi.publicRfidTap({
        business_id: business.id,
        card_uid: manualShiftUid.trim(),
      })
      const d = res.data.data
      setShiftTapResult({
        action: d.action,
        staffName: d.staff_name,
        message: d.message,
      })
      setManualShiftUid('')
      toast.success(d.message)
    } catch (err: any) {
      toast.error(apiErrorMessage(err, 'Shift tap failed'))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    const m = searchParams.get('mode')
    if (m === 'remote_exec' || m === 'cloud') {
      setMode(m)
      setSearchParams({}, { replace: true })
    }
  }, [searchParams, setSearchParams])

  async function adminLogin(e: React.FormEvent) {
    e.preventDefault()
    if (!email || !password) return toast.error('Enter email and password')
    setLoading(true)
    try {
      const res = await authApi.login({ email, password })
      setAuth(res.data.data)
      navigate(defaultHomeForRoles(res.data.data.user?.roles))
    } catch (err: any) {
      toast.error(apiErrorMessage(err, 'Login failed'))
    } finally { setLoading(false) }
  }

  async function posLogin(enteredPin: string) {
    if (!business) return toast.error('No business registered on this device')
    if (enteredPin.length !== 4) return
    setLoading(true)
    try {
      const res = await authApi.pinLogin({ business_id: business.id, pin: enteredPin })
      setAuth(res.data.data)
      navigate(defaultHomeForRoles(res.data.data.user?.roles))
    } catch (err: any) {
      toast.error(apiErrorMessage(err, 'Invalid PIN'))
      setPin('')
    } finally { setLoading(false) }
  }

  /**
   * Pull read-only JSON snapshot directly from Supabase (no local server required),
   * save locally, and redirect immediately to the Remote Executive Login screen.
   */
  async function connectRemoteExecPortal(e?: React.FormEvent) {
    e?.preventDefault()
    if (!supaUrl.trim() || !supaKey.trim()) return toast.error('Enter Supabase Project URL and Anon Key')
    setSyncingCloud(true)
    try {
      setServerUrl(null)
      const res = await pullRemoteExecSnapshot(supaUrl.trim(), supaKey.trim())
      setSupabaseCloudConfig({ url: supaUrl.trim(), key: supaKey.trim(), enabled: true })
      setBusiness({
        id: res.snapshot.business.id,
        name: res.snapshot.business.name,
        industry_package: res.snapshot.business.industry_package,
        logo_url: res.snapshot.business.logo_url ?? undefined,
      })
      toast.success(`Synced ${res.snapshot.business.name} (${res.totalRows.toLocaleString()} records). Sign in with your Executive account.`)
      setMode('remote_exec')
    } catch (err: any) {
      toast.error(err?.message ?? 'Failed to pull data from Supabase')
    } finally {
      setSyncingCloud(false)
    }
  }

  /**
   * Sign into the Full-Functionality Remote Executive Portal:
   * - Live Venue Mode: authenticates via real `POST /auth/login` against reachable venue server (full read/write).
   * - Cloud Snapshot Mode: resolves Executive/Owner profile from authenticated Supabase snapshot (zero password hashes stored).
   */
  async function remoteExecLogin(e: React.FormEvent) {
    e.preventDefault()
    if (!email.trim()) return toast.error('Enter your Executive email')
    setLoading(true)
    try {
      if (remotePortalTab === 'live') {
        if (!remoteLiveUrl.trim()) {
          toast.error('Enter your venue server URL (e.g. https://pos.myvenue.co.ke or 192.168.1.20:8000)')
          return
        }
        if (!password) {
          toast.error('Enter your password for Live Venue sign-in')
          return
        }
        const { url } = await probeServer(remoteLiveUrl.trim(), 7000)
        uninstallRemoteExecSnapshotAdapter()
        setServerUrl(url)
        setRemoteLiveUrl(url)
        const res = await authApi.login({ email: email.trim(), password })
        const authData = res.data.data
        const roles: string[] = authData.user?.roles ?? []
        const hasExec = roles.some((r: string) => r === 'executive_staff' || r === 'entrepreneur' || r === 'solopreneur')
        if (!hasExec) {
          toast.error('Remote Executive Portal access is restricted to Executive & Owner accounts.')
          return
        }
        setAuth({ ...authData, isRemoteExec: false, remoteMode: 'live' })
        navigate('/executive')
        return
      }

      let snapshot = await loadRemoteExecSnapshot()
      if (!snapshot) {
        const cfg = getSupabaseCloudConfig()
        if (!cfg?.url || !cfg?.key) {
          toast.error('Enter your Supabase URL and Anon Key first')
          setMode('cloud')
          return
        }
        const pulled = await pullRemoteExecSnapshot(cfg.url, cfg.key)
        snapshot = pulled.snapshot
      }

      const authData = await authenticateRemoteExec(snapshot, email, password)
      useClockStore.getState().syncFromSettings(
        getClockSettingsFromSnapshot(snapshot, authData.business.id)
      )
      setAuth(authData)
      navigate('/executive')
    } catch (err: any) {
      toast.error(apiErrorMessage(err, err?.message ?? 'Executive sign-in failed'))
    } finally {
      setLoading(false)
    }
  }

  async function leaveServer() {
    if (getRuntimeMode() === 'STANDALONE_MOBILE') {
      try {
        const st = await syncApi.status()
        const pending = Number(st.data?.data?.pending_outbox_count ?? 0)
        if (pending > 0) {
          const ok = window.confirm(
            `This Standalone device has ${pending} unsynced local change(s) in its cloud outbox. Switch connection mode anyway?`,
          )
          if (!ok) return
        }
      } catch {
        /* ignore if not yet initialized */
      }
    }
    setServerUrl(null)
    await clearRemoteExecSnapshot()
    clearBusiness()
    navigate('/register')
  }

  function pressKey(d: string) {
    if (loading) return
    const next = (pin + d).slice(0, 4)
    setPin(next)
    if (next.length === 4) posLogin(next)
  }

  function openRemotePortal() {
    if (existingCloud?.enabled) {
      setMode('remote_exec')
    } else {
      setMode('cloud')
    }
  }

  const Logo = () => (
    <div className="text-center mb-8">
      {business?.logo_url
        ? <img src={business.logo_url} alt="" className="w-16 h-16 rounded-2xl object-contain bg-white mx-auto mb-4 p-1" />
        : <div className="w-16 h-16 bg-brand-600 rounded-2xl flex items-center justify-center text-white text-3xl font-black mx-auto mb-4">S</div>}
      <h1 className="text-2xl font-bold text-white">{business?.name ?? 'SMEazy POS'}</h1>
      {existingCloud?.enabled && (
        <span className="inline-flex items-center gap-1.5 mt-2 px-2.5 py-0.5 rounded-full bg-cyan-950 border border-cyan-700 text-cyan-300 text-xs font-medium">
          <Sparkles className="w-3 h-3" /> Remote Executive Portal Ready
        </span>
      )}
    </div>
  )

  return (
    <div className="min-h-dvh-screen bg-slate-900 flex items-center justify-center p-4 safe-top safe-bottom">
      <div className="w-full max-w-sm">
        <Logo />

        {mode === 'choose' && (
          <div className="space-y-3">
            <button onClick={() => setMode('admin')}
              className="w-full bg-slate-800 hover:bg-slate-700 border border-slate-700 hover:border-brand-500 rounded-2xl p-5 flex items-center gap-4 transition-all group">
              <div className="w-12 h-12 rounded-xl bg-brand-600 flex items-center justify-center shrink-0">
                <LayoutDashboard className="w-6 h-6 text-white" />
              </div>
              <div className="text-left">
                <p className="text-white font-semibold">Dashboard &amp; Executive</p>
                <p className="text-slate-400 text-sm">Local / LAN sign in with email &amp; password</p>
              </div>
            </button>
            <button onClick={() => setMode('pos')}
              className="w-full bg-slate-800 hover:bg-slate-700 border border-slate-700 hover:border-emerald-500 rounded-2xl p-5 flex items-center gap-4 transition-all group">
              <div className="w-12 h-12 rounded-xl bg-emerald-600 flex items-center justify-center shrink-0">
                <Store className="w-6 h-6 text-white" />
              </div>
              <div className="text-left">
                <p className="text-white font-semibold">POS Terminal</p>
                <p className="text-slate-400 text-sm">Staff sign in with 4-digit PIN</p>
              </div>
            </button>
            {business && (
              <button onClick={() => { setShiftTapResult(null); setMode('rfid_shift') }}
                className="w-full bg-slate-800 hover:bg-slate-700 border border-slate-700 hover:border-amber-500 rounded-2xl p-4 flex items-center gap-4 transition-all group">
                <div className="w-11 h-11 rounded-xl bg-amber-600 flex items-center justify-center shrink-0">
                  <Nfc className="w-5 h-5 text-white" />
                </div>
                <div className="text-left">
                  <p className="text-white font-semibold text-sm">Staff Shift Clock In / Out</p>
                  <p className="text-slate-400 text-xs">Tap your RFID staff badge · no login required</p>
                </div>
              </button>
            )}
            <button onClick={openRemotePortal}
              className="w-full bg-gradient-to-r from-slate-800 to-indigo-950/80 hover:from-slate-700 hover:to-indigo-900/80 border border-cyan-700/60 hover:border-cyan-400 rounded-2xl p-4 flex items-center gap-4 transition-all">
              <div className="w-11 h-11 rounded-xl bg-cyan-600 flex items-center justify-center shrink-0">
                <Cloud className="w-5 h-5 text-white" />
              </div>
              <div className="text-left flex-1 min-w-0">
                <p className="text-white font-semibold text-sm flex items-center gap-1.5">
                  <span>Remote Executive Portal</span>
                  <span className="px-1.5 py-0.5 rounded bg-cyan-950 border border-cyan-700 text-cyan-300 text-[10px] font-bold uppercase">Exec</span>
                </p>
                <p className="text-slate-400 text-xs mt-0.5">
                  {existingCloud?.enabled
                    ? 'Full POS modules · Cloud Snapshot or Live Venue connection'
                    : 'Connect via Supabase Snapshot or Live Venue URL'}
                </p>
              </div>
            </button>

            {!business && (
              <p className="text-center text-slate-400 text-sm mt-6">
                No business yet? <Link to="/register" className="text-brand-400 hover:underline font-medium">Set up or join here</Link>
              </p>
            )}
            <p className="text-center text-slate-500 text-xs mt-5">
              {getServerUrl()
                ? `LAN Client · ${getServerUrl()}`
                : existingCloud?.enabled
                  ? 'Remote Executive Portal (Supabase)'
                  : `Mode: ${getRuntimeModeLabel()}`}{' '}
              ·{' '}
              <button type="button" onClick={leaveServer} className="text-brand-400 hover:underline font-medium">
                Change Connection Mode
              </button>
            </p>
          </div>
        )}

        {mode === 'admin' && (
          <form onSubmit={adminLogin} className="bg-slate-800 rounded-2xl p-6 space-y-4 border border-slate-700">
            <button type="button" onClick={() => setMode('choose')} className="flex items-center gap-1 text-slate-400 hover:text-white text-sm">
              <ArrowLeft className="w-4 h-4" /> Back
            </button>
            <div>
              <label className="block text-sm font-medium text-slate-300 mb-1.5">Email</label>
              <input type="email" value={email} onChange={e => setEmail(e.target.value)}
                className="w-full bg-slate-700 border border-slate-600 rounded-lg px-3.5 py-2.5 text-white text-sm placeholder:text-slate-500 focus:outline-none focus:border-brand-500"
                placeholder="you@business.com" autoComplete="email" autoFocus />
            </div>
            <div>
              <label className="block text-sm font-medium text-slate-300 mb-1.5">Password</label>
              <input type="password" value={password} onChange={e => setPassword(e.target.value)}
                className="w-full bg-slate-700 border border-slate-600 rounded-lg px-3.5 py-2.5 text-white text-sm placeholder:text-slate-500 focus:outline-none focus:border-brand-500"
                placeholder="••••••••" autoComplete="current-password" />
            </div>
            <button type="submit" disabled={loading}
              className="w-full bg-brand-600 hover:bg-brand-700 text-white font-semibold py-3 rounded-xl transition-colors disabled:opacity-50 flex items-center justify-center">
              {loading ? <Spinner size="sm" /> : 'Sign In'}
            </button>
          </form>
        )}

        {mode === 'pos' && (
          <div className="bg-slate-800 rounded-2xl p-6 border border-slate-700">
            <button type="button" onClick={() => { setMode('choose'); setPin('') }} className="flex items-center gap-1 text-slate-400 hover:text-white text-sm mb-4">
              <ArrowLeft className="w-4 h-4" /> Back
            </button>
            <p className="text-center text-slate-300 text-sm mb-2">Enter your 4-digit PIN</p>
            <div className="flex justify-center gap-3 mb-6">
              {[0,1,2,3].map(i => (
                <div key={i} className={clsx('w-4 h-4 rounded-full border-2 transition-colors',
                  i < pin.length ? 'bg-emerald-500 border-emerald-500' : 'border-slate-600')} />
              ))}
            </div>
            <div className="grid grid-cols-3 gap-3">
              {['1','2','3','4','5','6','7','8','9'].map(d => (
                <button key={d} onClick={() => pressKey(d)} disabled={loading}
                  className="bg-slate-700 hover:bg-slate-600 active:scale-95 text-white text-2xl font-semibold rounded-xl py-4 transition-all disabled:opacity-50">
                  {d}
                </button>
              ))}
              <div />
              <button onClick={() => pressKey('0')} disabled={loading}
                className="bg-slate-700 hover:bg-slate-600 active:scale-95 text-white text-2xl font-semibold rounded-xl py-4 transition-all disabled:opacity-50">0</button>
              <button onClick={() => setPin(pin.slice(0, -1))} disabled={loading}
                className="bg-slate-700 hover:bg-slate-600 active:scale-95 text-white rounded-xl py-4 flex items-center justify-center transition-all disabled:opacity-50">
                <Delete className="w-6 h-6" />
              </button>
            </div>
            {loading && <div className="flex justify-center mt-4"><Spinner size="sm" /></div>}
          </div>
        )}

        {mode === 'rfid_shift' && (
          <div className="bg-slate-800 rounded-2xl p-6 border border-amber-700/60 space-y-4">
            <button
              type="button"
              onClick={() => {
                shiftScanAbortRef.current?.abort()
                cancelNfcOperation()
                setScanningShiftRfid(false)
                setShiftTapResult(null)
                setMode('choose')
              }}
              className="flex items-center gap-1 text-slate-400 hover:text-white text-sm"
            >
              <ArrowLeft className="w-4 h-4" /> Back
            </button>

            <div className="text-center">
              <h2 className="text-white font-bold text-lg">Staff Shift Attendance</h2>
              <p className="text-slate-400 text-xs mt-0.5">
                Tap your provisioned RFID badge on the USB reader or phone NFC sensor.
              </p>
            </div>

            {!scanningShiftRfid ? (
              <button
                type="button"
                onClick={scanStaffRfidKiosk}
                disabled={loading}
                className="w-full py-6 px-4 rounded-2xl border-2 border-dashed border-amber-500/70 bg-amber-950/30 hover:bg-amber-950/50 text-amber-200 font-semibold flex flex-col items-center gap-2 transition-colors disabled:opacity-50"
              >
                <Nfc className="w-9 h-9 text-amber-400" />
                <span>Tap RFID Badge to Clock In / Out</span>
              </button>
            ) : (
              <div className="w-full py-6 px-4 rounded-2xl border-2 border-amber-400 bg-amber-600/20 text-amber-100 flex flex-col items-center gap-2.5">
                <Spinner size="md" />
                <p className="text-sm font-semibold">Hold staff RFID badge steady on reader...</p>
                <button
                  type="button"
                  onClick={() => {
                    shiftScanAbortRef.current?.abort()
                    cancelNfcOperation()
                    setScanningShiftRfid(false)
                  }}
                  className="px-3 py-1 rounded-lg bg-slate-900/70 hover:bg-slate-900 text-xs font-medium text-slate-200"
                >
                  Cancel
                </button>
              </div>
            )}

            {shiftTapResult && (
              <div
                className={clsx(
                  'p-4 rounded-xl border text-sm flex items-start gap-2.5',
                  shiftTapResult.action === 'clock_in'
                    ? 'bg-emerald-950/70 border-emerald-600 text-emerald-200'
                    : 'bg-indigo-950/70 border-indigo-600 text-indigo-200',
                )}
              >
                {shiftTapResult.action === 'clock_in' ? (
                  <LogIn className="w-5 h-5 shrink-0 text-emerald-400 mt-0.5" />
                ) : (
                  <LogOut className="w-5 h-5 shrink-0 text-indigo-400 mt-0.5" />
                )}
                <div>
                  <p className="font-bold">{shiftTapResult.action === 'clock_in' ? 'CLOCKED IN' : 'CLOCKED OUT'}</p>
                  <p className="text-xs mt-0.5">{shiftTapResult.message}</p>
                </div>
              </div>
            )}

            <form onSubmit={manualStaffRfidKioskSubmit} className="pt-3 border-t border-slate-700 flex gap-2">
              <input
                value={manualShiftUid}
                onChange={e => setManualShiftUid(e.target.value.toUpperCase())}
                className="flex-1 bg-slate-700 border border-slate-600 rounded-lg px-3 py-2 text-white text-xs font-mono uppercase placeholder:text-slate-400 focus:outline-none focus:border-amber-500"
                placeholder="Manual UID fallback (e.g. 665A893B)"
              />
              <button
                type="submit"
                disabled={loading || !manualShiftUid.trim()}
                className="px-3.5 py-2 rounded-lg bg-slate-700 hover:bg-slate-600 text-white text-xs font-semibold disabled:opacity-40"
              >
                Tap
              </button>
            </form>
          </div>
        )}

        {mode === 'cloud' && (
          <form onSubmit={connectRemoteExecPortal} className="bg-slate-800 rounded-2xl p-6 space-y-4 border border-cyan-800/70">
            <button type="button" onClick={() => setMode(existingCloud?.enabled ? 'remote_exec' : 'choose')} className="flex items-center gap-1 text-slate-400 hover:text-white text-sm">
              <ArrowLeft className="w-4 h-4" /> Back
            </button>
            <div>
              <h2 className="text-white font-semibold flex items-center gap-2">
                <Cloud className="w-4 h-4 text-cyan-400" /> Remote Executive Portal Setup
              </h2>
              <p className="text-slate-400 text-xs mt-1">
                Enter your Supabase URL and Anon Key to pull a read-only JSON snapshot for Executive sign-in. Never pushes or writes to the cloud.
              </p>
            </div>
            <div>
              <label className="block text-sm font-medium text-slate-300 mb-1.5">Supabase Project URL</label>
              <input value={supaUrl} onChange={e => setSupaUrl(e.target.value)}
                className="w-full bg-slate-700 border border-slate-600 rounded-lg px-3.5 py-2.5 text-white text-sm placeholder:text-slate-500 focus:outline-none focus:border-cyan-500"
                placeholder="https://xxxx.supabase.co" inputMode="url" autoCapitalize="none" autoCorrect="off" autoFocus />
            </div>
            <div>
              <label className="block text-sm font-medium text-slate-300 mb-1.5">Supabase Anon Key</label>
              <input type="password" value={supaKey} onChange={e => setSupaKey(e.target.value)}
                className="w-full bg-slate-700 border border-slate-600 rounded-lg px-3.5 py-2.5 text-white text-sm placeholder:text-slate-500 focus:outline-none focus:border-cyan-500"
                placeholder="eyJhbGciOi..." />
            </div>
            <button type="submit" disabled={syncingCloud}
              className="w-full bg-cyan-600 hover:bg-cyan-700 text-white font-semibold py-3 rounded-xl transition-colors disabled:opacity-50 flex items-center justify-center gap-2">
              {syncingCloud ? <><Spinner size="sm" /> Pulling Snapshot...</> : <><RefreshCw className="w-4 h-4" /> Connect &amp; Continue to Exec Login</>}
            </button>
          </form>
        )}

        {mode === 'remote_exec' && (
          <form onSubmit={remoteExecLogin} className="bg-slate-800 rounded-2xl p-6 space-y-4 border border-cyan-800/70">
            <div className="flex items-center justify-between">
              <button type="button" onClick={() => setMode('choose')} className="flex items-center gap-1 text-slate-400 hover:text-white text-sm">
                <ArrowLeft className="w-4 h-4" /> Back
              </button>
              <button
                type="button"
                onClick={() => setMode('cloud')}
                className="flex items-center gap-1 text-cyan-400 hover:text-cyan-300 text-xs font-medium"
              >
                <Settings2 className="w-3.5 h-3.5" /> Supabase Key
              </button>
            </div>

            <div>
              <div className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-cyan-950 border border-cyan-800 text-cyan-300 text-[10px] font-bold uppercase tracking-wider mb-1.5">
                <Sparkles className="w-3 h-3" /> Full Remote Executive Portal
              </div>
              <h2 className="text-white font-bold text-lg">Executive Sign In</h2>
              <p className="text-slate-400 text-xs mt-0.5">
                Access all POS modules remotely. Restricted to Executive &amp; Owner accounts.
                {remoteMeta?.syncedAt && remotePortalTab === 'snapshot' && (
                  <span className="block text-slate-500 mt-1">
                    Last pulled {posTimeAgo(remoteMeta.syncedAt)} ({remoteMeta.totalRows.toLocaleString()} records)
                  </span>
                )}
              </p>
            </div>

            <div className="grid grid-cols-2 gap-1.5 bg-slate-900 p-1 rounded-xl border border-slate-700 text-xs">
              <button
                type="button"
                onClick={() => setRemotePortalTab('snapshot')}
                className={clsx(
                  'py-1.5 rounded-lg font-semibold transition-colors',
                  remotePortalTab === 'snapshot' ? 'bg-cyan-600 text-white' : 'text-slate-400 hover:text-white',
                )}
              >
                Cloud Snapshot
              </button>
              <button
                type="button"
                onClick={() => setRemotePortalTab('live')}
                className={clsx(
                  'py-1.5 rounded-lg font-semibold transition-colors',
                  remotePortalTab === 'live' ? 'bg-emerald-600 text-white' : 'text-slate-400 hover:text-white',
                )}
              >
                Live Venue Server
              </button>
            </div>

            {remotePortalTab === 'live' && (
              <div>
                <label className="block text-sm font-medium text-slate-300 mb-1.5">Venue Server URL</label>
                <input
                  value={remoteLiveUrl}
                  onChange={e => setRemoteLiveUrlInput(e.target.value)}
                  className="w-full bg-slate-700 border border-slate-600 rounded-lg px-3.5 py-2.5 text-white text-sm font-mono placeholder:text-slate-500 focus:outline-none focus:border-emerald-500"
                  placeholder="https://pos.myvenue.co.ke or 192.168.1.20:8000"
                />
              </div>
            )}

            <div>
              <label className="block text-sm font-medium text-slate-300 mb-1.5">Executive Email</label>
              <input type="email" value={email} onChange={e => setEmail(e.target.value)}
                className="w-full bg-slate-700 border border-slate-600 rounded-lg px-3.5 py-2.5 text-white text-sm placeholder:text-slate-500 focus:outline-none focus:border-cyan-500"
                placeholder="exec@business.com" autoComplete="email" autoFocus />
            </div>

            {remotePortalTab === 'live' ? (
              <div>
                <label className="block text-sm font-medium text-slate-300 mb-1.5">Password</label>
                <input type="password" value={password} onChange={e => setPassword(e.target.value)}
                  className="w-full bg-slate-700 border border-slate-600 rounded-lg px-3.5 py-2.5 text-white text-sm placeholder:text-slate-500 focus:outline-none focus:border-emerald-500"
                  placeholder="••••••••" autoComplete="current-password" />
              </div>
            ) : (
              <p className="text-[11px] text-slate-400 bg-slate-900/70 border border-slate-700 rounded-lg px-3 py-2">
                Authenticated via your Supabase Project Key (read-only across all modules; password hashes and API keys are never stored in cloud snapshots). Switch to <strong>Live Venue Server</strong> for write actions.
              </p>
            )}

            <button type="submit" disabled={loading}
              className={clsx(
                'w-full text-white font-semibold py-3 rounded-xl transition-colors disabled:opacity-50 flex items-center justify-center gap-2',
                remotePortalTab === 'live' ? 'bg-emerald-600 hover:bg-emerald-700' : 'bg-cyan-600 hover:bg-cyan-700',
              )}>
              {loading ? <Spinner size="sm" /> : <><Sparkles className="w-4 h-4" /> {remotePortalTab === 'live' ? 'Connect Live to Venue POS' : 'Open Remote Executive Portal'}</>}
            </button>
          </form>
        )}
      </div>
    </div>
  )
}
