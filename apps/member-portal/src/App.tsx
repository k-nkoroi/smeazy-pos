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
  const [view, setView] = useState<'member' | 'waitstaff'>(() =>
    isWaitstaff && !isMember ? 'waitstaff' : 'member',
  );

  if (!session) {
    return (
      <AuthPage
        onAuthenticated={(s) => {
          setSession(s);
          setView(
            s.groups.includes('Waitstaff') && !s.groups.includes('Members')
              ? 'waitstaff'
              : 'member',
          );
        }}
      />
    );
  }

  return (
    <div
      className={
        cfg.embedded
          ? 'bg-neutral-50 text-neutral-900 rounded-xl border border-neutral-200 overflow-hidden shadow-sm'
          : 'min-h-screen bg-neutral-50 text-neutral-900'
      }
    >
      <header className="bg-white border-b border-neutral-200">
        <div className="max-w-4xl mx-auto px-5 py-3.5 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div
              className="w-8 h-8 rounded-lg flex items-center justify-center text-white font-semibold text-sm shrink-0"
              style={{ backgroundColor: cfg.accentColor }}
            >
              {cfg.clubName[0]?.toUpperCase() || 'M'}
            </div>
            <div className="min-w-0">
              <p className="text-sm font-semibold text-neutral-900 leading-tight truncate">
                {cfg.clubName}
              </p>
              <p className="text-xs text-neutral-500 truncate max-w-[200px]">
                {session.name || session.email}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {isWaitstaff && isMember && (
              <div className="flex bg-neutral-100 p-0.5 rounded-lg border border-neutral-200">
                <button
                  type="button"
                  onClick={() => setView('member')}
                  className={`px-2.5 py-1 rounded-md text-xs font-medium inline-flex items-center gap-1.5 transition-colors ${
                    view === 'member'
                      ? 'bg-white text-neutral-900 shadow-sm'
                      : 'text-neutral-600 hover:text-neutral-900'
                  }`}
                >
                  <Wallet className="w-3.5 h-3.5" /> Wallet
                </button>
                <button
                  type="button"
                  onClick={() => setView('waitstaff')}
                  className={`px-2.5 py-1 rounded-md text-xs font-medium inline-flex items-center gap-1.5 transition-colors ${
                    view === 'waitstaff'
                      ? 'bg-white text-neutral-900 shadow-sm'
                      : 'text-neutral-600 hover:text-neutral-900'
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
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-neutral-200 bg-white hover:bg-neutral-50 text-neutral-700 text-xs font-medium transition-colors"
              title="Sign Out"
            >
              <LogOut className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Sign Out</span>
            </button>
          </div>
        </div>
      </header>

      <main className="max-w-4xl mx-auto px-5 py-6">
        {view === 'waitstaff' && isWaitstaff ? (
          <WaitstaffTapPage session={session} />
        ) : (
          <MemberDashboard session={session} />
        )}
      </main>
    </div>
  );
}
