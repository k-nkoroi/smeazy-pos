import { useState, useEffect } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { LayoutDashboard, Store, ArrowLeft, Delete, Cloud, RefreshCw, Sparkles, Settings2 } from 'lucide-react'
import toast from 'react-hot-toast'
import clsx from 'clsx'
import {
  authApi, apiErrorMessage,
  getServerUrl, setServerUrl,
  getSupabaseCloudConfig, setSupabaseCloudConfig,
} from '../lib/api'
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

type Mode = 'choose' | 'admin' | 'pos' | 'cloud' | 'remote_exec'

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

  // Remote Executive Portal (Supabase pull-only JSON) state
  const [supaUrl, setSupaUrl] = useState(existingCloud?.url ?? '')
  const [supaKey, setSupaKey] = useState(existingCloud?.key ?? '')
  const [syncingCloud, setSyncingCloud] = useState(false)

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
   * Authenticate an Executive account locally against the pulled JSON snapshot.
   * Non-executive operational accounts are denied remote access.
   */
  async function remoteExecLogin(e: React.FormEvent) {
    e.preventDefault()
    if (!email.trim() || !password) return toast.error('Enter your Executive email and password')
    setLoading(true)
    try {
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
      toast.error(err?.message ?? 'Executive sign-in failed')
    } finally {
      setLoading(false)
    }
  }

  async function leaveServer() {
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
    <div className="min-h-screen bg-slate-900 flex items-center justify-center p-4">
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
                    ? 'Sign in with Executive account (read-only Supabase)'
                    : 'Connect via Supabase for read-only Executive insights'}
                </p>
              </div>
            </button>

            {!business && (
              <p className="text-center text-slate-400 text-sm mt-6">
                No business yet? <Link to="/register" className="text-brand-400 hover:underline font-medium">Set up or join here</Link>
              </p>
            )}
            {(getServerUrl() || existingCloud?.enabled) && (
              <p className="text-center text-slate-500 text-xs mt-5">
                {getServerUrl() ? `LAN Server ${getServerUrl()}` : 'Remote Executive Portal (Supabase)'} ·{' '}
                <button type="button" onClick={leaveServer} className="text-brand-400 hover:underline">Change</button>
              </p>
            )}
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
                <Sparkles className="w-3 h-3" /> Remote Executive Portal
              </div>
              <h2 className="text-white font-bold text-lg">Executive Sign In</h2>
              <p className="text-slate-400 text-xs mt-0.5">
                Read-only cloud snapshot · Restricted to Executive accounts.
                {remoteMeta?.syncedAt && (
                  <span className="block text-slate-500 mt-1">
                    Last pulled {posTimeAgo(remoteMeta.syncedAt)} ({remoteMeta.totalRows.toLocaleString()} records)
                  </span>
                )}
              </p>
            </div>

            <div>
              <label className="block text-sm font-medium text-slate-300 mb-1.5">Executive Email</label>
              <input type="email" value={email} onChange={e => setEmail(e.target.value)}
                className="w-full bg-slate-700 border border-slate-600 rounded-lg px-3.5 py-2.5 text-white text-sm placeholder:text-slate-500 focus:outline-none focus:border-cyan-500"
                placeholder="exec@business.com" autoComplete="email" autoFocus />
            </div>
            <div>
              <label className="block text-sm font-medium text-slate-300 mb-1.5">Password</label>
              <input type="password" value={password} onChange={e => setPassword(e.target.value)}
                className="w-full bg-slate-700 border border-slate-600 rounded-lg px-3.5 py-2.5 text-white text-sm placeholder:text-slate-500 focus:outline-none focus:border-cyan-500"
                placeholder="••••••••" autoComplete="current-password" />
            </div>
            <button type="submit" disabled={loading}
              className="w-full bg-cyan-600 hover:bg-cyan-700 text-white font-semibold py-3 rounded-xl transition-colors disabled:opacity-50 flex items-center justify-center gap-2">
              {loading ? <Spinner size="sm" /> : <><Sparkles className="w-4 h-4" /> Sign In to Executive Dashboard</>}
            </button>
          </form>
        )}
      </div>
    </div>
  )
}
