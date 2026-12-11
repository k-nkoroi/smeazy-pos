import { useState } from 'react';
import { CheckCircle2, CreditCard, ShieldCheck, Smartphone } from 'lucide-react';
import {
  cognitoSignIn,
  getPortalConfig,
  submitMemberRegistrationRequest,
  type AuthSession,
} from '../lib/cognito';

interface AuthPageProps {
  onAuthenticated: (session: AuthSession) => void;
}

export default function AuthPage({ onAuthenticated }: AuthPageProps) {
  const cfg = getPortalConfig();
  const [mode, setMode] = useState<'signin' | 'signup'>('signin');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('2547');
  const [pin, setPin] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submittedMessage, setSubmittedMessage] = useState<string | null>(null);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setSubmittedMessage(null);
    setLoading(true);
    try {
      if (mode === 'signin') {
        const session = await cognitoSignIn(email, password);
        onAuthenticated(session);
      } else {
        if (!/^254[17]\d{8}$/.test(phone.trim())) {
          throw new Error('Phone must be 12 digits starting with 2547 or 2541 (no + or leading 0)');
        }
        if (!/^\d{4}$/.test(pin.trim())) {
          throw new Error('Choose a 4-digit numeric PIN for your Member Card');
        }
        const res = await submitMemberRegistrationRequest({
          email,
          password,
          name,
          phone: phone.trim(),
          initialPin: pin.trim(),
        });
        setSubmittedMessage(res.message);
        setPassword('');
        setPin('');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Request failed');
    } finally {
      setLoading(false);
    }
  }

  return (
    <div
      className={
        cfg.embedded
          ? 'py-8 px-4 bg-neutral-50 rounded-xl border border-neutral-200 flex items-center justify-center'
          : 'min-h-screen flex items-center justify-center p-4 bg-neutral-50'
      }
    >
      <div className="w-full max-w-md bg-white border border-neutral-200 rounded-xl p-7 shadow-sm">
        <div className="flex items-center gap-3 mb-6">
          <div
            className="w-10 h-10 rounded-lg flex items-center justify-center text-white font-semibold text-base shrink-0"
            style={{ backgroundColor: cfg.accentColor }}
          >
            {cfg.clubName[0]?.toUpperCase() || 'M'}
          </div>
          <div>
            <h1 className="text-lg font-semibold text-neutral-900 leading-tight">{cfg.clubName}</h1>
            <p className="text-xs text-neutral-500">Points Wallet &amp; Member Account</p>
          </div>
        </div>

        {((cfg.provider === 'supabase' && (!cfg.supabaseUrl || !cfg.supabaseAnonKey)) ||
          (cfg.provider === 'aws' && !cfg.userPoolClientId)) && (
          <div className="mb-4 p-3 rounded-lg bg-amber-50 border border-amber-200 text-amber-900 text-xs">
            Configure your Members Supabase Project URL and Key in WordPress Settings &rarr; SMEazy Members Portal.
          </div>
        )}

        <div className="grid grid-cols-2 gap-1 bg-neutral-100 p-1 rounded-lg mb-5">
          {(
            [
              ['signin', 'Sign In'],
              ['signup', 'Register'],
            ] as const
          ).map(([tab, label]) => (
            <button
              key={tab}
              type="button"
              onClick={() => {
                setMode(tab);
                setError(null);
                setSubmittedMessage(null);
              }}
              className={`py-2 text-xs font-medium rounded-md transition-colors ${
                mode === tab
                  ? 'bg-white text-neutral-900 shadow-sm'
                  : 'text-neutral-600 hover:text-neutral-900'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        {error && (
          <div className="mb-4 p-3 rounded-lg bg-red-50 border border-red-200 text-red-800 text-xs">
            {error}
          </div>
        )}

        {submittedMessage ? (
          <div className="py-4 text-center space-y-3">
            <div className="w-11 h-11 rounded-full bg-emerald-50 border border-emerald-200 text-emerald-700 mx-auto flex items-center justify-center">
              <CheckCircle2 className="w-5 h-5" />
            </div>
            <h2 className="text-base font-semibold text-neutral-900">Application Sent for Approval</h2>
            <p className="text-xs text-neutral-600 leading-relaxed">{submittedMessage}</p>
            <button
              type="button"
              onClick={() => {
                setSubmittedMessage(null);
                setMode('signin');
              }}
              style={{ backgroundColor: cfg.accentColor }}
              className="w-full py-2.5 rounded-lg hover:opacity-90 text-white font-semibold text-sm transition-opacity"
            >
              Back to Sign In
            </button>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="space-y-4">
            {mode === 'signup' && (
              <>
                <div>
                  <label className="block text-xs font-medium text-neutral-700 mb-1">Full Name</label>
                  <input
                    type="text"
                    required
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="Jane Mwangi"
                    className="w-full px-3 py-2.5 rounded-lg bg-white border border-neutral-300 text-neutral-900 text-sm focus:outline-none focus:border-neutral-900"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-neutral-700 mb-1">
                    M-Pesa Phone (2547XXXXXXXX)
                  </label>
                  <input
                    type="tel"
                    required
                    value={phone}
                    onChange={(e) => setPhone(e.target.value)}
                    placeholder="254712345678"
                    className="w-full px-3 py-2.5 rounded-lg bg-white border border-neutral-300 text-neutral-900 text-sm font-mono focus:outline-none focus:border-neutral-900"
                  />
                </div>
              </>
            )}

            <div>
              <label className="block text-xs font-medium text-neutral-700 mb-1">Email Address</label>
              <input
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="member@example.com"
                className="w-full px-3 py-2.5 rounded-lg bg-white border border-neutral-300 text-neutral-900 text-sm focus:outline-none focus:border-neutral-900"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-neutral-700 mb-1">Password</label>
              <input
                type="password"
                required
                minLength={8}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Minimum 8 characters"
                className="w-full px-3 py-2.5 rounded-lg bg-white border border-neutral-300 text-neutral-900 text-sm focus:outline-none focus:border-neutral-900"
              />
            </div>

            {mode === 'signup' && (
              <div>
                <label className="block text-xs font-medium text-neutral-700 mb-1">
                  4-Digit Card Transaction PIN
                </label>
                <input
                  type="password"
                  inputMode="numeric"
                  pattern="\d{4}"
                  maxLength={4}
                  required
                  value={pin}
                  onChange={(e) => setPin(e.target.value.replace(/\D/g, '').slice(0, 4))}
                  placeholder="••••"
                  className="w-full px-3 py-2.5 rounded-lg bg-white border border-neutral-300 text-neutral-900 text-sm font-mono tracking-widest focus:outline-none focus:border-neutral-900"
                />
                <p className="text-[11px] text-neutral-500 mt-1">
                  Used to authorize your Member Card at the POS once staff approves your registration.
                </p>
              </div>
            )}

            <button
              type="submit"
              disabled={loading}
              style={{ backgroundColor: cfg.accentColor }}
              className="w-full py-2.5 rounded-lg hover:opacity-90 disabled:opacity-45 text-white font-semibold text-sm transition-opacity"
            >
              {loading
                ? 'Please wait...'
                : mode === 'signin'
                  ? 'Sign In'
                  : 'Submit Registration for Staff Approval'}
            </button>
          </form>
        )}

        <div className="mt-6 pt-5 border-t border-neutral-200 grid grid-cols-3 gap-2 text-center text-[11px] text-neutral-500">
          <div className="flex flex-col items-center gap-1">
            <Smartphone className="w-4 h-4 text-neutral-700" />
            <span>M-Pesa Top-Up</span>
          </div>
          <div className="flex flex-col items-center gap-1">
            <CreditCard className="w-4 h-4 text-neutral-700" />
            <span>Member Card</span>
          </div>
          <div className="flex flex-col items-center gap-1">
            <ShieldCheck className="w-4 h-4 text-neutral-700" />
            <span>Card Freeze</span>
          </div>
        </div>
      </div>
    </div>
  );
}
