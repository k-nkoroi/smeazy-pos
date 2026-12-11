import { useState } from 'react';
import { LogOut, Nfc, Wallet } from 'lucide-react';
import { clearStoredSession, getPortalConfig, loadStoredSession, type AuthSession } from './lib/cognito';
import AuthPage from './pages/AuthPage';
import MemberDashboard from './pages/MemberDashboard';
import WaitstaffTapPage from './pages/WaitstaffTapPage';

export default function App() {
  const cfg = getPortalConfig();
  const [session, setSession] = useState<AuthSession | null>(() => loadStoredSession());
  const isWaitstaff = Boolean(session?.groups.includes('Waitstaff'));
  const isMember = Boolean(session?.groups.includes('Members')) || !isWaitstaff;
  const [view, setView] = useState<'member' | 'waitstaff'>(() => (isWaitstaff && !isMember ? 'waitstaff' : 'member'));

  if (!session) {
    return (
      <AuthPage
        onAuthenticated={(s) => {
          setSession(s);
          setView(s.groups.includes('Waitstaff') && !s.groups.includes('Members') ? 'waitstaff' : 'member');
        }}
      />
    );
  }

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100">
      <header className="sticky top-0 z-20 bg-slate-900/95 backdrop-blur border-b border-slate-800">
        <div className="max-w-4xl mx-auto px-4 py-3 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div
              className="w-8 h-8 rounded-lg flex items-center justify-center text-white font-black text-sm"
              style={{ backgroundColor: cfg.accentColor }}
            >
              {cfg.clubName[0]?.toUpperCase() || 'S'}
            </div>
            <div>
              <p className="text-sm font-bold text-white leading-tight">{cfg.clubName}</p>
              <p className="text-[11px] text-slate-400 truncate max-w-[160px]">{session.name || session.email}</p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {isWaitstaff && isMember && (
              <div className="flex bg-slate-950 p-1 rounded-lg border border-slate-800">
                <button
                  type="button"
                  onClick={() => setView('member')}
                  className={`px-2.5 py-1 rounded text-xs font-semibold inline-flex items-center gap-1 ${
                    view === 'member' ? 'bg-indigo-600 text-white' : 'text-slate-400'
                  }`}
                >
                  <Wallet className="w-3.5 h-3.5" /> Wallet
                </button>
                <button
                  type="button"
                  onClick={() => setView('waitstaff')}
                  className={`px-2.5 py-1 rounded text-xs font-semibold inline-flex items-center gap-1 ${
                    view === 'waitstaff' ? 'bg-indigo-600 text-white' : 'text-slate-400'
                  }`}
                >
                  <Nfc className="w-3.5 h-3.5" /> NFC POS
                </button>
              </div>
            )}

            <button
              type="button"
              onClick={() => {
                clearStoredSession();
                setSession(null);
              }}
              className="p-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300"
              title="Sign Out"
            >
              <LogOut className="w-4 h-4" />
            </button>
          </div>
        </div>
      </header>

      <main className="max-w-4xl mx-auto px-4 py-6">
        {view === 'waitstaff' && isWaitstaff ? (
          <WaitstaffTapPage session={session} />
        ) : (
          <MemberDashboard session={session} />
        )}
      </main>
    </div>
  );
}
