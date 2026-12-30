import { useState, useRef } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import {
  Upload,
  Building2,
  Wifi,
  ArrowLeft,
  CheckCircle2,
  Cloud,
  KeyRound,
  Smartphone,
  Clock,
  Trash2,
} from 'lucide-react'
import toast from 'react-hot-toast'
import {
  authApi,
  syncApi,
  apiErrorMessage,
  testHostHealth,
  setServerUrl,
  setSupabaseCloudConfig,
  type HostHealthCheckResult,
} from '../lib/api'
import {
  setRuntimeMode,
  setPairedHostUrl,
  getRecentHosts,
  addRecentHost,
  removeRecentHost,
  isTauriRuntime,
  isAndroidRuntime,
  type RecentHostEntry,
} from '../lib/runtimeMode'
import { useAuthStore, useDeviceStore } from '../hooks/useAuth'
import { Spinner } from '../components/shared/Spinner'
import { pullRemoteExecSnapshot } from '../lib/remoteExecStore'

type OnboardMode = 'choose' | 'new' | 'network' | 'standalone_cloud' | 'supabase'

export default function RegisterPage() {
  const navigate = useNavigate()
  const setAuth = useAuthStore((s) => s.setAuth)
  const fileRef = useRef<HTMLInputElement>(null)
  const setBusiness = useDeviceStore((s) => s.setBusiness)
  const setRegister = useDeviceStore((s) => s.setRegister)

  // LAN Client Network Pairing state
  const [address, setAddress] = useState('')
  const [port, setPort] = useState('8000')
  const [probing, setProbing] = useState(false)
  const [pairError, setPairError] = useState('')
  const [found, setFound] = useState<HostHealthCheckResult | null>(null)
  const [recentHosts, setRecentHosts] = useState<RecentHostEntry[]>(() => getRecentHosts())

  // Standalone Join via Supabase Cloud (authenticated local SQLite bootstrap)
  const [cloudUrl, setCloudUrl] = useState('')
  const [cloudAnonKey, setCloudAnonKey] = useState('')
  const [cloudEmail, setCloudEmail] = useState('')
  const [cloudPassword, setCloudPassword] = useState('')
  const [cloudBootBusy, setCloudBootBusy] = useState(false)
  const [cloudBootErr, setCloudBootErr] = useState('')

  // Remote Executive Portal (read-only JSON snapshot)
  const [supaUrl, setSupaUrl] = useState('')
  const [supaKey, setSupaKey] = useState('')
  const [supaBusy, setSupaBusy] = useState(false)
  const [supaError, setSupaError] = useState('')

  const [mode, setMode] = useState<OnboardMode>('choose')
  const [loading, setLoading] = useState(false)
  const [logoPreview, setLogoPreview] = useState<string>('')
  const [form, setForm] = useState({
    license_key: '',
    business_name: '',
    registration_no: '',
    username: '',
    email: '',
    password: '',
    confirm: '',
  })
  const [regError, setRegError] = useState('')

  const standaloneMode = isTauriRuntime && isAndroidRuntime ? 'STANDALONE_MOBILE' : 'HOST_SERVER'

  function handleLogoUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    if (!file) return
    if (file.size > 500 * 1024) return toast.error('Logo must be under 500 KB')
    const reader = new FileReader()
    reader.onload = () => setLogoPreview(reader.result as string)
    reader.readAsDataURL(file)
  }

  async function findServer(e?: React.FormEvent, overrideTarget?: string) {
    e?.preventDefault()
    const rawHost = (overrideTarget ?? address).trim()
    if (!rawHost) return setPairError('Enter the IP address shown on the Counter PC / Mini PC')
    const candidate =
      rawHost.includes('://') || rawHost.includes(':')
        ? rawHost
        : `${rawHost}:${port.trim() || '8000'}`
    setProbing(true)
    setPairError('')
    setFound(null)
    try {
      const res = await testHostHealth(candidate, 5000)
      setFound(res)
    } catch (err: any) {
      if (err?.message === 'NOT_SMEAZY') {
        setPairError('A server answered at that address, but it is not a SMEazy POS Host Server.')
      } else if (err?.response) {
        setPairError(`Host answered with HTTP ${err.response.status}. Update SMEazy POS on the host PC to v4.2.0+.`)
      } else {
        setPairError(
          'Could not reach that host. Verify: (1) both devices are on the same Wi-Fi, (2) router AP/Client Isolation is disabled, (3) SMEazy POS is open on the host PC, and (4) Windows Firewall allows TCP port 8000 on Private networks.',
        )
      }
    } finally {
      setProbing(false)
    }
  }

  function joinLanBusiness() {
    if (!found?.business) return
    setPairedHostUrl(found.url)
    setRuntimeMode('LAN_CLIENT')
    addRecentHost({
      url: found.url,
      businessName: found.business.name,
      version: found.version,
    })
    setRecentHosts(getRecentHosts())
    setRegister(null)
    setBusiness({
      id: found.business.id,
      name: found.business.name,
      industry_package: found.business.industry_package,
      logo_url: found.business.logo_url ?? undefined,
    })
    toast.success(`Connected to ${found.business.name} over Wi-Fi (${found.latencyMs}ms)`)
    navigate('/login')
  }

  async function joinStandaloneViaSupabase(e: React.FormEvent) {
    e.preventDefault()
    if (!cloudUrl.trim() || !cloudAnonKey.trim() || !cloudEmail.trim() || !cloudPassword) {
      return setCloudBootErr('Enter Supabase URL, Publishable/Anon Key, Sync Email, and Password')
    }
    if (cloudAnonKey.trim().startsWith('sb_secret_')) {
      return setCloudBootErr('Never use a service_role / secret key. Enter your Publishable / Anon Key.')
    }
    setCloudBootBusy(true)
    setCloudBootErr('')
    try {
      // Ensure local standalone mode before invoking zero-port IPC / local backend bootstrap
      setPairedHostUrl(null)
      setRuntimeMode(standaloneMode)
      const res = await syncApi.bootstrap({
        supabase_url: cloudUrl.trim(),
        supabase_key: cloudAnonKey.trim(),
        auth_email: cloudEmail.trim(),
        auth_password: cloudPassword,
        auto_sync: true,
        runtime_mode: standaloneMode,
      })
      const biz = res.data?.data?.business
      if (biz) {
        setRegister(null)
        setBusiness({
          id: biz.id,
          name: biz.name,
          industry_package: biz.industry_package,
          logo_url: biz.logo_url ?? undefined,
        })
      }
      toast.success(`Synced ${biz?.name ?? 'company'} into local SQLite! Sign in with your staff account.`)
      navigate('/login')
    } catch (err: any) {
      setCloudBootErr(apiErrorMessage(err, 'Failed to join company via Supabase Cloud'))
    } finally {
      setCloudBootBusy(false)
    }
  }

  async function connectRemoteExecPortal(e: React.FormEvent) {
    e.preventDefault()
    if (!supaUrl.trim() || !supaKey.trim()) {
      return setSupaError('Enter both your Supabase Project URL and Anon Key')
    }
    setSupaBusy(true)
    setSupaError('')
    try {
      setServerUrl(null)
      const res = await pullRemoteExecSnapshot(supaUrl.trim(), supaKey.trim())
      setSupabaseCloudConfig({ url: supaUrl.trim(), key: supaKey.trim(), enabled: true })
      setRegister(null)
      setBusiness({
        id: res.snapshot.business.id,
        name: res.snapshot.business.name,
        industry_package: res.snapshot.business.industry_package,
        logo_url: res.snapshot.business.logo_url ?? undefined,
      })
      toast.success(`Synced ${res.snapshot.business.name} (${res.totalRows.toLocaleString()} records). Sign in with your Executive account.`)
      navigate('/login?mode=remote_exec')
    } catch (err: any) {
      setSupaError(err?.message ?? 'Failed to pull data from Supabase')
    } finally {
      setSupaBusy(false)
    }
  }

  async function submitNewBusiness(e: React.FormEvent) {
    e.preventDefault()
    setRegError('')
    const cleanKey = form.license_key.trim().toUpperCase().replace(/\s+/g, '')
    if (!cleanKey) {
      const m = 'A valid SMEazy POS License Number (SMZ-XXXX-XXXX-XXXX-XXXX) is required to register a new company.'
      setRegError(m)
      return toast.error(m)
    }
    if (!form.business_name.trim()) return toast.error('Business name required')
    if (!form.username.trim() || form.username.length < 3) return toast.error('Username must be at least 3 characters')
    if (!form.email.trim()) return toast.error('Email required')
    if (form.password.length < 8) return toast.error('Password must be at least 8 characters')
    if (form.password !== form.confirm) return toast.error('Passwords do not match')
    setLoading(true)
    try {
      setPairedHostUrl(null)
      setRuntimeMode(standaloneMode)
      const res = await authApi.register({
        license_key: cleanKey,
        business_name: form.business_name,
        registration_no: form.registration_no || undefined,
        logo_url: logoPreview || undefined,
        username: form.username,
        email: form.email,
        password: form.password,
      })
      setAuth(res.data.data)
      toast.success(`License activated! Welcome to SMEazy POS, ${form.business_name}!`)
      navigate('/dashboard')
    } catch (err: any) {
      const msg = apiErrorMessage(err, 'Registration failed')
      setRegError(msg)
      toast.error(msg)
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="min-h-dvh-screen bg-slate-900 flex items-center justify-center p-4 safe-top safe-bottom">
      <div className="w-full max-w-md">
        <div className="text-center mb-6">
          <div className="w-16 h-16 bg-brand-600 rounded-2xl flex items-center justify-center text-white text-3xl font-black mx-auto mb-4">S</div>
          <h1 className="text-2xl font-bold text-white">Set Up SMEazy POS</h1>
          <p className="text-slate-400 text-sm mt-1">Choose how this device connects</p>
        </div>

        {mode === 'choose' && (
          <div className="space-y-3">
            {/* Option 1: LAN Client (Best for Offline Multi-Device) */}
            <button
              onClick={() => setMode('network')}
              className="w-full bg-slate-800 hover:bg-slate-700 border border-emerald-700/70 hover:border-emerald-400 rounded-2xl p-5 flex items-center gap-4 transition-all"
            >
              <div className="w-12 h-12 rounded-xl bg-emerald-600 flex items-center justify-center shrink-0">
                <Wifi className="w-6 h-6 text-white" />
              </div>
              <div className="text-left">
                <p className="text-white font-semibold">Connect to Counter PC / Mini PC</p>
                <p className="text-slate-400 text-xs mt-0.5">
                  Local Wi-Fi waiter terminal (LAN Client) — best for instant offline multi-device sync. No license key needed.
                </p>
              </div>
            </button>

            {/* Option 2A: Standalone New Company */}
            <button
              onClick={() => setMode('new')}
              className="w-full bg-slate-800 hover:bg-slate-700 border border-slate-700 hover:border-brand-500 rounded-2xl p-5 flex items-center gap-4 transition-all"
            >
              <div className="w-12 h-12 rounded-xl bg-brand-600 flex items-center justify-center shrink-0">
                <Building2 className="w-6 h-6 text-white" />
              </div>
              <div className="text-left">
                <p className="text-white font-semibold">
                  {isAndroidRuntime ? 'Use Standalone — Register New Company' : 'Host Server — Register New Company'}
                </p>
                <p className="text-slate-400 text-xs mt-0.5">
                  {isAndroidRuntime
                    ? 'Local private SQLite via zero-port IPC + optional Supabase cloud sync'
                    : 'Run this PC as your venue Host Server with local SQLite'}
                </p>
              </div>
            </button>

            {/* Option 2B: Standalone Join Existing Company via Supabase Cloud */}
            <button
              onClick={() => setMode('standalone_cloud')}
              className="w-full bg-slate-800 hover:bg-slate-700 border border-slate-700 hover:border-indigo-400 rounded-2xl p-5 flex items-center gap-4 transition-all"
            >
              <div className="w-12 h-12 rounded-xl bg-indigo-600 flex items-center justify-center shrink-0">
                <Smartphone className="w-6 h-6 text-white" />
              </div>
              <div className="text-left">
                <p className="text-white font-semibold">Standalone — Join via Supabase Cloud</p>
                <p className="text-slate-400 text-xs mt-0.5">
                  Pull an existing company into local SQLite for independent offline operation with bidirectional cloud sync
                </p>
              </div>
            </button>

            {/* Option 3: Remote Executive Portal */}
            <button
              onClick={() => setMode('supabase')}
              className="w-full bg-slate-800 hover:bg-slate-700 border border-slate-700 hover:border-cyan-500 rounded-2xl p-4 flex items-center gap-4 transition-all"
            >
              <div className="w-11 h-11 rounded-xl bg-cyan-600 flex items-center justify-center shrink-0">
                <Cloud className="w-5 h-5 text-white" />
              </div>
              <div className="text-left">
                <p className="text-white font-semibold text-sm">Remote Executive Portal</p>
                <p className="text-slate-400 text-xs mt-0.5">Read-only cloud snapshot or live remote management for Owners &amp; Executives</p>
              </div>
            </button>

            <p className="text-center text-slate-400 text-sm mt-6">
              Already set up? <Link to="/login" className="text-brand-400 hover:underline font-medium">Sign in</Link>
            </p>
          </div>
        )}

        {/* ── LAN Client Network Pairing Screen ── */}
        {mode === 'network' && (
          <div className="bg-slate-800 rounded-2xl p-6 border border-slate-700 space-y-4">
            <button
              type="button"
              onClick={() => { setMode('choose'); setFound(null); setPairError('') }}
              className="flex items-center gap-1 text-slate-400 hover:text-white text-sm"
            >
              <ArrowLeft className="w-4 h-4" /> Back
            </button>
            <div className="text-center">
              <div className="w-14 h-14 rounded-2xl bg-slate-700 flex items-center justify-center mx-auto mb-3">
                <Wifi className="w-7 h-7 text-emerald-400" />
              </div>
              <h2 className="text-white font-semibold text-lg">Connect to Counter PC / Mini PC</h2>
              <p className="text-slate-400 text-xs mt-1">
                On your Host PC open <span className="text-slate-200">Settings → Connection Mode</span> and enter its IP address below.
              </p>
            </div>

            {!found && (
              <form onSubmit={findServer} className="space-y-3">
                <div className="grid grid-cols-3 gap-2">
                  <div className="col-span-2">
                    <label className="block text-xs font-medium text-slate-300 mb-1">Host IP or Address</label>
                    <input
                      value={address}
                      onChange={(e) => { setAddress(e.target.value); setPairError('') }}
                      className="w-full bg-slate-700 border border-slate-600 rounded-lg px-3 py-2.5 text-white text-sm font-mono placeholder:text-slate-500 focus:outline-none focus:border-emerald-500"
                      placeholder="192.168.1.50"
                      inputMode="url"
                      autoCapitalize="none"
                      autoCorrect="off"
                      autoFocus
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-300 mb-1">Port</label>
                    <input
                      value={port}
                      onChange={(e) => setPort(e.target.value)}
                      className="w-full bg-slate-700 border border-slate-600 rounded-lg px-3 py-2.5 text-white text-sm font-mono placeholder:text-slate-500 focus:outline-none focus:border-emerald-500"
                      placeholder="8000"
                      inputMode="numeric"
                    />
                  </div>
                </div>

                {pairError && (
                  <div className="rounded-xl bg-rose-950/80 border border-rose-700 text-rose-200 p-3 text-xs leading-relaxed">
                    {pairError}
                  </div>
                )}

                <button
                  type="submit"
                  disabled={probing}
                  className="w-full bg-emerald-600 hover:bg-emerald-700 text-white font-semibold py-3 rounded-xl transition-colors disabled:opacity-50 flex items-center justify-center gap-2"
                >
                  {probing ? <><Spinner size="sm" /> Testing GET /health...</> : 'Test Connection'}
                </button>

                {recentHosts.length > 0 && (
                  <div className="pt-2 border-t border-slate-700 space-y-2">
                    <p className="text-[11px] uppercase tracking-wider font-semibold text-slate-400 flex items-center gap-1">
                      <Clock className="w-3 h-3" /> Recent Paired Hosts
                    </p>
                    <div className="space-y-1.5">
                      {recentHosts.map((h) => (
                        <div
                          key={h.url}
                          className="flex items-center justify-between gap-2 bg-slate-900/70 border border-slate-700 rounded-lg px-3 py-2"
                        >
                          <button
                            type="button"
                            onClick={() => {
                              setAddress(h.url)
                              findServer(undefined, h.url)
                            }}
                            className="text-left min-w-0 flex-1"
                          >
                            <p className="text-xs font-semibold text-white truncate">
                              {h.businessName || h.url}
                            </p>
                            <p className="text-[11px] font-mono text-slate-400 truncate">{h.url}</p>
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              removeRecentHost(h.url)
                              setRecentHosts(getRecentHosts())
                            }}
                            className="text-slate-500 hover:text-rose-400 p-1"
                            title="Remove saved host"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </form>
            )}

            {found && (
              <div className="space-y-4">
                <div className="flex items-center gap-3 bg-emerald-950/60 border border-emerald-700 rounded-xl p-4">
                  {found.business?.logo_url ? (
                    <img src={found.business.logo_url} alt="" className="w-12 h-12 rounded-xl object-contain bg-white p-1" />
                  ) : (
                    <CheckCircle2 className="w-8 h-8 text-emerald-400 shrink-0" />
                  )}
                  <div className="text-left min-w-0">
                    <p className="text-white font-semibold truncate">
                      {found.business?.name ?? 'Host Ready (No business yet)'}
                    </p>
                    <p className="text-emerald-300 text-xs font-mono">
                      {found.url} · {found.latencyMs}ms · v{found.version} · {found.status}
                    </p>
                  </div>
                </div>
                {found.business ? (
                  <button
                    onClick={joinLanBusiness}
                    className="w-full bg-emerald-600 hover:bg-emerald-700 text-white font-semibold py-3 rounded-xl transition-colors"
                  >
                    Join {found.business.name} (LAN Client)
                  </button>
                ) : (
                  <p className="text-xs text-amber-300 bg-amber-950/70 border border-amber-700 rounded-lg p-3">
                    That host server has no company registered yet. Complete company onboarding on the Host PC first, then connect here.
                  </p>
                )}
                <button onClick={() => setFound(null)} className="w-full text-slate-400 hover:text-white text-sm">
                  Test a different address
                </button>
              </div>
            )}
          </div>
        )}

        {/* ── Standalone Join via Supabase Cloud ── */}
        {mode === 'standalone_cloud' && (
          <div className="bg-slate-800 rounded-2xl p-6 border border-slate-700 space-y-4">
            <button
              type="button"
              onClick={() => { setMode('choose'); setCloudBootErr('') }}
              className="flex items-center gap-1 text-slate-400 hover:text-white text-sm"
            >
              <ArrowLeft className="w-4 h-4" /> Back
            </button>
            <div className="text-center">
              <div className="w-14 h-14 rounded-2xl bg-slate-700 flex items-center justify-center mx-auto mb-3">
                <Smartphone className="w-7 h-7 text-indigo-400" />
              </div>
              <h2 className="text-white font-semibold text-lg">Join Existing Company (Standalone)</h2>
              <p className="text-slate-400 text-xs mt-1">
                Sign in with your venue&apos;s Supabase Sync Account to pull company data into this device&apos;s local SQLite database and enable bidirectional cloud sync.
              </p>
            </div>
            <form onSubmit={joinStandaloneViaSupabase} className="space-y-3">
              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1">Supabase Project URL</label>
                <input
                  value={cloudUrl}
                  onChange={(e) => { setCloudUrl(e.target.value); setCloudBootErr('') }}
                  className="w-full bg-slate-700 border border-slate-600 rounded-lg px-3.5 py-2.5 text-white text-sm placeholder:text-slate-500 focus:outline-none focus:border-indigo-400"
                  placeholder="https://xxxx.supabase.co"
                  inputMode="url"
                  autoCapitalize="none"
                  autoCorrect="off"
                  autoFocus
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1">Publishable / Anon Key</label>
                <input
                  type="password"
                  value={cloudAnonKey}
                  onChange={(e) => { setCloudAnonKey(e.target.value); setCloudBootErr('') }}
                  className="w-full bg-slate-700 border border-slate-600 rounded-lg px-3.5 py-2.5 text-white text-sm placeholder:text-slate-500 focus:outline-none focus:border-indigo-400"
                  placeholder="eyJhbGciOi... (never service_role)"
                />
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">Sync Auth Email</label>
                  <input
                    type="email"
                    value={cloudEmail}
                    onChange={(e) => setCloudEmail(e.target.value)}
                    className="w-full bg-slate-700 border border-slate-600 rounded-lg px-3 py-2.5 text-white text-sm placeholder:text-slate-500 focus:outline-none focus:border-indigo-400"
                    placeholder="sync@venue.co.ke"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">Sync Password</label>
                  <input
                    type="password"
                    value={cloudPassword}
                    onChange={(e) => setCloudPassword(e.target.value)}
                    className="w-full bg-slate-700 border border-slate-600 rounded-lg px-3 py-2.5 text-white text-sm placeholder:text-slate-500 focus:outline-none focus:border-indigo-400"
                    placeholder="••••••••"
                  />
                </div>
              </div>
              {cloudBootErr && (
                <div className="rounded-xl bg-rose-950/80 border border-rose-700 text-rose-200 p-3 text-xs">
                  {cloudBootErr}
                </div>
              )}
              <button
                type="submit"
                disabled={cloudBootBusy}
                className="w-full bg-indigo-600 hover:bg-indigo-700 text-white font-semibold py-3 rounded-xl transition-colors disabled:opacity-50 flex items-center justify-center gap-2"
              >
                {cloudBootBusy ? <><Spinner size="sm" /> Pulling Local SQLite...</> : 'Pull Company & Enter Staff Login'}
              </button>
            </form>
          </div>
        )}

        {/* ── Remote Executive Portal Setup ── */}
        {mode === 'supabase' && (
          <div className="bg-slate-800 rounded-2xl p-6 border border-slate-700">
            <button type="button" onClick={() => { setMode('choose'); setSupaError('') }} className="flex items-center gap-1 text-slate-400 hover:text-white text-sm mb-4">
              <ArrowLeft className="w-4 h-4" /> Back
            </button>
            <div className="text-center mb-5">
              <div className="w-16 h-16 rounded-2xl bg-slate-700 flex items-center justify-center mx-auto mb-4">
                <Cloud className="w-8 h-8 text-cyan-400" />
              </div>
              <h2 className="text-white font-semibold text-lg mb-1">Remote Executive Portal</h2>
              <p className="text-slate-400 text-sm">
                Pulls a sanitized read-only JSON snapshot from Supabase so Executives can view analytics and POS modules remotely without a local server.
              </p>
            </div>
            <form onSubmit={connectRemoteExecPortal} className="space-y-4">
              <div>
                <label className="block text-sm font-medium text-slate-300 mb-1.5">Supabase Project URL</label>
                <input value={supaUrl} onChange={(e) => { setSupaUrl(e.target.value); setSupaError('') }}
                  className="w-full bg-slate-700 border border-slate-600 rounded-lg px-3.5 py-2.5 text-white text-sm placeholder:text-slate-500 focus:outline-none focus:border-cyan-500"
                  placeholder="https://xxxx.supabase.co" inputMode="url" autoCapitalize="none" autoCorrect="off" autoFocus />
              </div>
              <div>
                <label className="block text-sm font-medium text-slate-300 mb-1.5">Supabase Anon Key</label>
                <input type="password" value={supaKey} onChange={(e) => { setSupaKey(e.target.value); setSupaError('') }}
                  className="w-full bg-slate-700 border border-slate-600 rounded-lg px-3.5 py-2.5 text-white text-sm placeholder:text-slate-500 focus:outline-none focus:border-cyan-500"
                  placeholder="eyJhbGciOi..." />
              </div>
              {supaError && <p className="text-sm text-red-400">{supaError}</p>}
              <button type="submit" disabled={supaBusy}
                className="w-full bg-cyan-600 hover:bg-cyan-700 text-white font-semibold py-3 rounded-xl transition-colors disabled:opacity-50 flex items-center justify-center gap-2">
                {supaBusy ? <><Spinner size="sm" /> Pulling Snapshot...</> : 'Connect & Continue to Exec Login'}
              </button>
            </form>
          </div>
        )}

        {/* ── New Company Registration (Existing License Number Flow) ── */}
        {mode === 'new' && (
          <>
            <button type="button" onClick={() => setMode('choose')} className="flex items-center gap-1 text-slate-400 hover:text-white text-sm mb-3">
              <ArrowLeft className="w-4 h-4" /> Back
            </button>
            <form onSubmit={submitNewBusiness} className="bg-slate-800 rounded-2xl p-6 space-y-4 border border-slate-700">
              <div className="flex items-center gap-2 text-emerald-400 text-xs font-semibold uppercase tracking-widest">
                <KeyRound className="w-3.5 h-3.5" /> SMEazy POS License Number
              </div>
              <div>
                <input
                  value={form.license_key}
                  onChange={(e) => { setForm((p) => ({ ...p, license_key: e.target.value.toUpperCase() })); setRegError('') }}
                  className="w-full bg-slate-900 border border-slate-600 rounded-lg px-3.5 py-2.5 text-white font-mono text-sm tracking-wider placeholder:text-slate-500 focus:outline-none focus:border-emerald-500"
                  placeholder="SMZ-XXXX-XXXX-XXXX-XXXX *"
                  autoCapitalize="characters"
                  autoCorrect="off"
                  spellCheck={false}
                />
                <p className="text-slate-400 text-xs mt-1.5 leading-relaxed">
                  Issued in your SMEazy account at{' '}
                  <span className="text-slate-200">smeazy.structellect.co.ke</span>. Required once per company — unlimited devices.
                </p>
              </div>

              {regError && (
                <div className="rounded-xl bg-rose-950/80 border border-rose-700 text-rose-200 px-3.5 py-2.5 text-xs leading-relaxed">
                  {regError}
                </div>
              )}

              <div className="flex items-center gap-2 text-brand-400 text-xs font-semibold uppercase tracking-widest pt-1">
                <Building2 className="w-3.5 h-3.5" /> Business Details
              </div>
              <div className="flex items-center gap-4">
                <button type="button" onClick={() => fileRef.current?.click()}
                  className="w-20 h-20 rounded-2xl border-2 border-dashed border-slate-600 hover:border-brand-500 flex items-center justify-center overflow-hidden bg-slate-700 shrink-0 transition-colors">
                  {logoPreview
                    ? <img src={logoPreview} alt="logo" className="w-full h-full object-contain" />
                    : <Upload className="w-6 h-6 text-slate-500" />}
                </button>
                <div className="flex-1">
                  <p className="text-slate-300 text-sm font-medium">Business logo</p>
                  <p className="text-slate-500 text-xs mt-0.5">PNG/JPG under 500 KB. Used on receipts &amp; sidebar. Optional.</p>
                  <input ref={fileRef} type="file" accept="image/*" className="hidden" onChange={handleLogoUpload} />
                </div>
              </div>
              <input value={form.business_name} onChange={(e) => setForm((p) => ({ ...p, business_name: e.target.value }))}
                className="w-full bg-slate-700 border border-slate-600 rounded-lg px-3.5 py-2.5 text-white text-sm placeholder:text-slate-500 focus:outline-none focus:border-brand-500"
                placeholder="Business name *" />
              <input value={form.registration_no} onChange={(e) => setForm((p) => ({ ...p, registration_no: e.target.value }))}
                className="w-full bg-slate-700 border border-slate-600 rounded-lg px-3.5 py-2.5 text-white text-sm placeholder:text-slate-500 focus:outline-none focus:border-brand-500"
                placeholder="Registration number (optional)" />

              <div className="flex items-center gap-2 text-brand-400 text-xs font-semibold uppercase tracking-widest pt-2">
                Owner Account
              </div>
              <div className="grid grid-cols-2 gap-3">
                <input value={form.username} onChange={(e) => setForm((p) => ({ ...p, username: e.target.value }))}
                  className="bg-slate-700 border border-slate-600 rounded-lg px-3.5 py-2.5 text-white text-sm placeholder:text-slate-500 focus:outline-none focus:border-brand-500"
                  placeholder="Username *" autoComplete="username" />
                <input type="email" value={form.email} onChange={(e) => setForm((p) => ({ ...p, email: e.target.value }))}
                  className="bg-slate-700 border border-slate-600 rounded-lg px-3.5 py-2.5 text-white text-sm placeholder:text-slate-500 focus:outline-none focus:border-brand-500"
                  placeholder="Email *" autoComplete="email" />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <input type="password" value={form.password} onChange={(e) => setForm((p) => ({ ...p, password: e.target.value }))}
                  className="bg-slate-700 border border-slate-600 rounded-lg px-3.5 py-2.5 text-white text-sm placeholder:text-slate-500 focus:outline-none focus:border-brand-500"
                  placeholder="Password (8+ chars) *" autoComplete="new-password" />
                <input type="password" value={form.confirm} onChange={(e) => setForm((p) => ({ ...p, confirm: e.target.value }))}
                  className="bg-slate-700 border border-slate-600 rounded-lg px-3.5 py-2.5 text-white text-sm placeholder:text-slate-500 focus:outline-none focus:border-brand-500"
                  placeholder="Confirm password *" autoComplete="new-password" />
              </div>

              <button type="submit" disabled={loading}
                className="w-full bg-brand-600 hover:bg-brand-700 text-white font-semibold py-3 rounded-xl transition-colors disabled:opacity-50 flex items-center justify-center">
                {loading ? <Spinner size="sm" /> : 'Create Business & Start'}
              </button>
            </form>
            <p className="text-center text-slate-400 text-sm mt-6">
              Already registered? <Link to="/login" className="text-brand-400 hover:underline font-medium">Sign in</Link>
            </p>
          </>
        )}
      </div>
    </div>
  )
}
