import { useState } from 'react';
import { CreditCard, ShieldCheck, Smartphone } from 'lucide-react';
import {
  cognitoConfirmSignUp,
  cognitoSignIn,
  cognitoSignUp,
  getPortalConfig,
  type AuthSession,
} from '../lib/cognito';

interface AuthPageProps {
  onAuthenticated: (session: AuthSession) => void;
}

export default function AuthPage({ onAuthenticated }: AuthPageProps) {
  const cfg = getPortalConfig();
  const [mode, setMode] = useState<'signin' | 'signup' | 'confirm'>('signin');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('2547');
  const [code, setCode] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setNotice(null);
    setLoading(true);
    try {
      if (mode === 'signin') {
        const session = await cognitoSignIn(email, password);
        onAuthenticated(session);
      } else if (mode === 'signup') {
        if (!/^254[17]\d{8}$/.test(phone.trim())) {
          throw new Error('Phone must be 12 digits starting with 2547 or 2541 (no + or leading 0)');
        }
        await cognitoSignUp({ email, password, name, phone: phone.trim() });
        setNotice('Verification code sent to your email. Enter it below to activate your wallet.');
        setMode('confirm');
      } else {
        await cognitoConfirmSignUp(email, code);
        setNotice('Account confirmed! Sign in with your email and password.');
        setMode('signin');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Authentication failed');
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="min-h-screen flex items-center justify-center p-4 bg-gradient-to-b from-slate-950 via-slate-900 to-indigo-950">
      <div className="w-full max-w-md bg-slate-900/90 border border-slate-800 rounded-2xl p-6 shadow-2xl">
        <div className="flex items-center gap-3 mb-6">
          <div
            className="w-11 h-11 rounded-xl flex items-center justify-center text-white font-black text-xl"
            style={{ backgroundColor: cfg.accentColor }}
          >
            {cfg.clubName[0]?.toUpperCase() || 'S'}
          </div>
          <div>
            <h1 className="text-lg font-bold text-white">{cfg.clubName}</h1>
            <p className="text-xs text-slate-400">NTAG 21x RFID Points Wallet &amp; Member Portal</p>
          </div>
        </div>

        {((cfg.provider === 'supabase' && (!cfg.supabaseUrl || !cfg.supabaseAnonKey)) ||
          (cfg.provider === 'aws' && !cfg.userPoolClientId)) && (
          <div className="mb-4 p-3 rounded-xl bg-amber-950/60 border border-amber-700/50 text-amber-200 text-xs">
            Configure <code className="font-mono">VITE_MEMBERS_SUPABASE_URL</code> and{' '}
            <code className="font-mono">VITE_MEMBERS_SUPABASE_ANON_KEY</code> from your 2nd Free-Tier Supabase project (no AWS account required).
          </div>
        )}

        <div className="flex gap-1 bg-slate-950 p-1 rounded-xl mb-5">
          <button
            type="button"
            onClick={() => { setMode('signin'); setError(null); }}
            className={`flex-1 py-2 text-xs font-semibold rounded-lg transition-colors ${
              mode === 'signin' ? 'bg-indigo-600 text-white' : 'text-slate-400 hover:text-white'
            }`}
          >
            Sign In
          </button>
          <button
            type="button"
            onClick={() => { setMode('signup'); setError(null); }}
            className={`flex-1 py-2 text-xs font-semibold rounded-lg transition-colors ${
              mode === 'signup' ? 'bg-indigo-600 text-white' : 'text-slate-400 hover:text-white'
            }`}
          >
            Join Club
          </button>
          <button
            type="button"
            onClick={() => { setMode('confirm'); setError(null); }}
            className={`flex-1 py-2 text-xs font-semibold rounded-lg transition-colors ${
              mode === 'confirm' ? 'bg-indigo-600 text-white' : 'text-slate-400 hover:text-white'
            }`}
          >
            Verify
          </button>
        </div>

        {error && (
          <div className="mb-4 p-3 rounded-xl bg-rose-950/70 border border-rose-700/60 text-rose-200 text-xs">
            {error}
          </div>
        )}
        {notice && (
          <div className="mb-4 p-3 rounded-xl bg-emerald-950/70 border border-emerald-700/60 text-emerald-200 text-xs">
            {notice}
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          {mode === 'signup' && (
            <>
              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1">Full Name</label>
                <input
                  type="text"
                  required
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Jane Mwangi"
                  className="w-full px-3.5 py-2.5 rounded-xl bg-slate-950 border border-slate-700 text-white text-sm focus:outline-none focus:border-indigo-500"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1">M-Pesa Phone (2547XXXXXXXX)</label>
                <input
                  type="tel"
                  required
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  placeholder="254712345678"
                  className="w-full px-3.5 py-2.5 rounded-xl bg-slate-950 border border-slate-700 text-white text-sm font-mono focus:outline-none focus:border-indigo-500"
                />
              </div>
            </>
          )}

          <div>
            <label className="block text-xs font-medium text-slate-300 mb-1">Email</label>
            <input
              type="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="member@example.com"
              className="w-full px-3.5 py-2.5 rounded-xl bg-slate-950 border border-slate-700 text-white text-sm focus:outline-none focus:border-indigo-500"
            />
          </div>

          {mode !== 'confirm' ? (
            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1">Password</label>
              <input
                type="password"
                required
                minLength={8}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="••••••••"
                className="w-full px-3.5 py-2.5 rounded-xl bg-slate-950 border border-slate-700 text-white text-sm focus:outline-none focus:border-indigo-500"
              />
            </div>
          ) : (
            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1">6-Digit Verification Code</label>
              <input
                type="text"
                required
                value={code}
                onChange={(e) => setCode(e.target.value)}
                placeholder="123456"
                className="w-full px-3.5 py-2.5 rounded-xl bg-slate-950 border border-slate-700 text-white text-sm font-mono tracking-widest focus:outline-none focus:border-indigo-500"
              />
            </div>
          )}

          <button
            type="submit"
            disabled={loading}
            className="w-full py-3 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white font-semibold text-sm transition-colors"
          >
            {loading
              ? 'Please wait…'
              : mode === 'signin'
                ? 'Sign In'
                : mode === 'signup'
                  ? 'Create Member Account'
                  : 'Confirm Account'}
          </button>
        </form>

        <div className="mt-6 pt-5 border-t border-slate-800 grid grid-cols-3 gap-2 text-center text-[11px] text-slate-400">
          <div className="flex flex-col items-center gap-1">
            <Smartphone className="w-4 h-4 text-emerald-400" />
            <span>M-Pesa STK Top-Up</span>
          </div>
          <div className="flex flex-col items-center gap-1">
            <CreditCard className="w-4 h-4 text-indigo-400" />
            <span>NTAG 21x Tap</span>
          </div>
          <div className="flex flex-col items-center gap-1">
            <ShieldCheck className="w-4 h-4 text-sky-400" />
            <span>Instant Freeze</span>
          </div>
        </div>
      </div>
    </div>
  );
}
