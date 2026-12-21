import { useState, useRef } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { Upload, Building2, Wifi, ArrowLeft, CheckCircle2, Cloud, KeyRound } from 'lucide-react'
import toast from 'react-hot-toast'
import { authApi, apiErrorMessage, probeServer, setServerUrl, setSupabaseCloudConfig, type ServerInfo } from '../lib/api'
import { useAuthStore, useDeviceStore } from '../hooks/useAuth'
import { Spinner } from '../components/shared/Spinner'
import { pullRemoteExecSnapshot } from '../lib/remoteExecStore'

type OnboardMode = 'choose' | 'new' | 'network' | 'supabase'

export default function RegisterPage() {
  const navigate = useNavigate()
  const setAuth = useAuthStore(s => s.setAuth)
  const fileRef = useRef<HTMLInputElement>(null)
  const setBusiness = useDeviceStore(s => s.setBusiness)
  const setRegister = useDeviceStore(s => s.setRegister)
  // Network pairing
  const [address, setAddress] = useState('')
  const [probing, setProbing] = useState(false)
  const [pairError, setPairError] = useState('')
  const [found, setFound] = useState<{ url: string; info: ServerInfo } | null>(null)
  // Supabase cloud remote join
  const [supaUrl, setSupaUrl] = useState('')
  const [supaKey, setSupaKey] = useState('')
  const [supaBusy, setSupaBusy] = useState(false)
  const [supaError, setSupaError] = useState('')
  const [mode, setMode] = useState<OnboardMode>('choose')
  const [loading, setLoading] = useState(false)
  const [logoPreview, setLogoPreview] = useState<string>('')
  const [form, setForm] = useState({
    license_key: '',
    business_name: '', registration_no: '',
    username: '', email: '', password: '', confirm: '',
  })
  const [regError, setRegError] = useState('')

  function handleLogoUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    if (!file) return
    if (file.size > 500 * 1024) return toast.error('Logo must be under 500 KB')
    const reader = new FileReader()
    reader.onload = () => setLogoPreview(reader.result as string)
    reader.readAsDataURL(file)
  }

  async function findServer(e?: React.FormEvent) {
    e?.preventDefault()
    if (!address.trim()) return setPairError('Enter the address shown on the main PC')
    setProbing(true); setPairError(''); setFound(null)
    try {
      setFound(await probeServer(address))
    } catch (err: any) {
      if (err?.message === 'NOT_SMEAZY') setPairError('Something answered at that address, but it is not a SMEazy POS server.')
      else if (err?.response) setPairError(`The server answered with an error (${err.response.status}). Update SMEazy POS on the main PC to the latest version.`)
      else setPairError('Could not reach that address. Check that both devices are on the same Wi-Fi, SMEazy POS is open on the main PC, and Windows Firewall allows it on private networks.')
    } finally { setProbing(false) }
  }

  function joinBusiness() {
    if (!found?.info.business) return
    setServerUrl(found.url)
    setRegister(null)
    setBusiness({
      id: found.info.business.id,
      name: found.info.business.name,
      industry_package: found.info.business.industry_package,
      logo_url: found.info.business.logo_url ?? undefined,
    })
    toast.success(`Joined ${found.info.business.name}`)
    navigate('/login')
  }

  async function connectSupabaseCloud(e: React.FormEvent) {
    e.preventDefault()
    if (!supaUrl.trim() || !supaKey.trim()) {
      return setSupaError('Enter both your Supabase Project URL and Anon Key')
    }
    setSupaBusy(true); setSupaError('')
    try {
      setServerUrl(null) // pull-only remote JSON mode — no local backend server required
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

  async function submit(e: React.FormEvent) {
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
      const res = await authApi.register({
        license_key: cleanKey,
        business_name: form.business_name,
        registration_no: form.registration_no || undefined,
        logo_url: logoPreview || undefined,
        username: form.username, email: form.email, password: form.password,
      })
      setAuth(res.data.data)
      toast.success(`License activated! Welcome to SMEazy POS, ${form.business_name}!`)
      navigate('/dashboard')
    } catch (err: any) {
      const msg = apiErrorMessage(err, 'Registration failed')
      setRegError(msg)
      toast.error(msg)
    } finally { setLoading(false) }
  }

  return (
    <div className="min-h-screen bg-slate-900 flex items-center justify-center p-4">
      <div className="w-full max-w-md">
        <div className="text-center mb-6">
          <div className="w-16 h-16 bg-brand-600 rounded-2xl flex items-center justify-center text-white text-3xl font-black mx-auto mb-4">S</div>
          <h1 className="text-2xl font-bold text-white">Set Up SMEazy POS</h1>
          <p className="text-slate-400 text-sm mt-1">First time on this device</p>
        </div>

        {mode === 'choose' && (
          <div className="space-y-3">
            <button onClick={() => setMode('new')}
              className="w-full bg-slate-800 hover:bg-slate-700 border border-slate-700 hover:border-brand-500 rounded-2xl p-5 flex items-center gap-4 transition-all">
              <div className="w-12 h-12 rounded-xl bg-brand-600 flex items-center justify-center shrink-0">
                <Building2 className="w-6 h-6 text-white" />
              </div>
              <div className="text-left">
                <p className="text-white font-semibold">Register a New Business</p>
                <p className="text-slate-400 text-sm">Create a fresh business on this device</p>
              </div>
            </button>
            <button onClick={() => setMode('network')}
              className="w-full bg-slate-800 hover:bg-slate-700 border border-slate-700 hover:border-emerald-500 rounded-2xl p-5 flex items-center gap-4 transition-all">
              <div className="w-12 h-12 rounded-xl bg-emerald-600 flex items-center justify-center shrink-0">
                <Wifi className="w-6 h-6 text-white" />
              </div>
              <div className="text-left">
                <p className="text-white font-semibold">Join Existing Business</p>
                <p className="text-slate-400 text-sm">Connect to another device on your network</p>
              </div>
            </button>
            <button onClick={() => setMode('supabase')}
              className="w-full bg-slate-800 hover:bg-slate-700 border border-slate-700 hover:border-cyan-500 rounded-2xl p-5 flex items-center gap-4 transition-all">
              <div className="w-12 h-12 rounded-xl bg-cyan-600 flex items-center justify-center shrink-0">
                <Cloud className="w-6 h-6 text-white" />
              </div>
              <div className="text-left">
                <p className="text-white font-semibold">Remote Executive Portal</p>
                <p className="text-slate-400 text-sm">Read-only Supabase cloud access for Executives</p>
              </div>
            </button>
            <p className="text-center text-slate-400 text-sm mt-6">
              Already set up? <Link to="/login" className="text-brand-400 hover:underline font-medium">Sign in</Link>
            </p>
          </div>
        )}

        {mode === 'network' && (
          <div className="bg-slate-800 rounded-2xl p-6 border border-slate-700">
            <button type="button" onClick={() => { setMode('choose'); setFound(null); setPairError('') }} className="flex items-center gap-1 text-slate-400 hover:text-white text-sm mb-4">
              <ArrowLeft className="w-4 h-4" /> Back
            </button>
            <div className="text-center mb-5">
              <div className="w-16 h-16 rounded-2xl bg-slate-700 flex items-center justify-center mx-auto mb-4">
                <Wifi className="w-8 h-8 text-emerald-400" />
              </div>
              <h2 className="text-white font-semibold text-lg mb-1">Join Existing Business</h2>
              <p className="text-slate-400 text-sm">
                On the main PC open <span className="text-slate-200">Settings → Connect Other Devices</span> and type the address it shows. Both devices must be on the same Wi-Fi.
              </p>
            </div>

            {!found && (
              <form onSubmit={findServer} className="space-y-4">
                <div>
                  <label className="block text-sm font-medium text-slate-300 mb-1.5">Server address</label>
                  <input value={address} onChange={e => { setAddress(e.target.value); setPairError('') }}
                    className="w-full bg-slate-700 border border-slate-600 rounded-lg px-3.5 py-2.5 text-white text-sm placeholder:text-slate-500 focus:outline-none focus:border-emerald-500"
                    placeholder="192.168.1.20" inputMode="url" autoCapitalize="none" autoCorrect="off" autoFocus />
                </div>
                {pairError && <p className="text-sm text-red-400">{pairError}</p>}
                <button type="submit" disabled={probing}
                  className="w-full bg-emerald-600 hover:bg-emerald-700 text-white font-semibold py-3 rounded-xl transition-colors disabled:opacity-50 flex items-center justify-center">
                  {probing ? <Spinner size="sm" /> : 'Connect'}
                </button>
              </form>
            )}

            {found && (
              <div className="space-y-4">
                <div className="flex items-center gap-3 bg-slate-700/60 border border-slate-600 rounded-xl p-4">
                  {found.info.business?.logo_url
                    ? <img src={found.info.business.logo_url} alt="" className="w-12 h-12 rounded-xl object-contain bg-white p-1" />
                    : <CheckCircle2 className="w-8 h-8 text-emerald-400 shrink-0" />}
                  <div className="text-left min-w-0">
                    <p className="text-white font-semibold truncate">{found.info.business?.name ?? 'No business set up yet'}</p>
                    <p className="text-slate-400 text-xs">{found.url} · v{found.info.version}</p>
                  </div>
                </div>
                {found.info.business ? (
                  <button onClick={joinBusiness}
                    className="w-full bg-emerald-600 hover:bg-emerald-700 text-white font-semibold py-3 rounded-xl transition-colors">
                    Join {found.info.business.name}
                  </button>
                ) : (
                  <p className="text-sm text-amber-400">
                    That server has no business yet. Register the business on the main PC first, then come back here.
                  </p>
                )}
                <button onClick={() => setFound(null)} className="w-full text-slate-400 hover:text-white text-sm">Use a different address</button>
              </div>
            )}

            {!found && (
              <button onClick={() => setMode('new')} className="w-full text-slate-400 hover:text-white text-sm mt-4">Register a new business on this device instead</button>
            )}
          </div>
        )}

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
                Pulls a read-only JSON snapshot from Supabase so Executives can view live analytics remotely on Android or Windows without a local server.
              </p>
            </div>
            <form onSubmit={connectSupabaseCloud} className="space-y-4">
              <div>
                <label className="block text-sm font-medium text-slate-300 mb-1.5">Supabase Project URL</label>
                <input value={supaUrl} onChange={e => { setSupaUrl(e.target.value); setSupaError('') }}
                  className="w-full bg-slate-700 border border-slate-600 rounded-lg px-3.5 py-2.5 text-white text-sm placeholder:text-slate-500 focus:outline-none focus:border-cyan-500"
                  placeholder="https://xxxx.supabase.co" inputMode="url" autoCapitalize="none" autoCorrect="off" autoFocus />
              </div>
              <div>
                <label className="block text-sm font-medium text-slate-300 mb-1.5">Supabase Anon Key</label>
                <input type="password" value={supaKey} onChange={e => { setSupaKey(e.target.value); setSupaError('') }}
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

        {mode === 'new' && (
        <>
        <button type="button" onClick={() => setMode('choose')} className="flex items-center gap-1 text-slate-400 hover:text-white text-sm mb-3">
          <ArrowLeft className="w-4 h-4" /> Back
        </button>
        <form onSubmit={submit} className="bg-slate-800 rounded-2xl p-6 space-y-4 border border-slate-700">
          {/* License section */}
          <div className="flex items-center gap-2 text-emerald-400 text-xs font-semibold uppercase tracking-widest">
            <KeyRound className="w-3.5 h-3.5" /> SMEazy POS License Number
          </div>
          <div>
            <input
              value={form.license_key}
              onChange={e => { setForm(p => ({ ...p, license_key: e.target.value.toUpperCase() })); setRegError('') }}
              className="w-full bg-slate-900 border border-slate-600 rounded-lg px-3.5 py-2.5 text-white font-mono text-sm tracking-wider placeholder:text-slate-500 focus:outline-none focus:border-emerald-500"
              placeholder="SMZ-XXXX-XXXX-XXXX-XXXX *"
              autoCapitalize="characters"
              autoCorrect="off"
              spellCheck={false}
            />
            <p className="text-slate-400 text-xs mt-1.5 leading-relaxed">
              Issued in your SMEazy account at{' '}
              <span className="text-slate-200">smeazy.structellect.co.ke</span> after purchase. Required once per company — unlimited devices. Internet is required only for initial activation.
            </p>
          </div>

          {regError && (
            <div className="rounded-xl bg-rose-950/80 border border-rose-700 text-rose-200 px-3.5 py-2.5 text-xs leading-relaxed">
              {regError}
            </div>
          )}

          {/* Business section */}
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
          <input value={form.business_name} onChange={e => setForm(p => ({ ...p, business_name: e.target.value }))}
            className="w-full bg-slate-700 border border-slate-600 rounded-lg px-3.5 py-2.5 text-white text-sm placeholder:text-slate-500 focus:outline-none focus:border-brand-500"
            placeholder="Business name *" />
          <input value={form.registration_no} onChange={e => setForm(p => ({ ...p, registration_no: e.target.value }))}
            className="w-full bg-slate-700 border border-slate-600 rounded-lg px-3.5 py-2.5 text-white text-sm placeholder:text-slate-500 focus:outline-none focus:border-brand-500"
            placeholder="Registration number (optional)" />

          {/* Owner account section */}
          <div className="flex items-center gap-2 text-brand-400 text-xs font-semibold uppercase tracking-widest pt-2">
            Owner Account
          </div>
          <div className="grid grid-cols-2 gap-3">
            <input value={form.username} onChange={e => setForm(p => ({ ...p, username: e.target.value }))}
              className="bg-slate-700 border border-slate-600 rounded-lg px-3.5 py-2.5 text-white text-sm placeholder:text-slate-500 focus:outline-none focus:border-brand-500"
              placeholder="Username *" autoComplete="username" />
            <input type="email" value={form.email} onChange={e => setForm(p => ({ ...p, email: e.target.value }))}
              className="bg-slate-700 border border-slate-600 rounded-lg px-3.5 py-2.5 text-white text-sm placeholder:text-slate-500 focus:outline-none focus:border-brand-500"
              placeholder="Email *" autoComplete="email" />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <input type="password" value={form.password} onChange={e => setForm(p => ({ ...p, password: e.target.value }))}
              className="bg-slate-700 border border-slate-600 rounded-lg px-3.5 py-2.5 text-white text-sm placeholder:text-slate-500 focus:outline-none focus:border-brand-500"
              placeholder="Password (8+ chars) *" autoComplete="new-password" />
            <input type="password" value={form.confirm} onChange={e => setForm(p => ({ ...p, confirm: e.target.value }))}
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
