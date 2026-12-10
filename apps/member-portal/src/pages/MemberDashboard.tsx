import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowDownLeft,
  ArrowUpRight,
  CreditCard,
  KeyRound,
  RefreshCw,
  ShieldAlert,
  Smartphone,
  Wallet,
} from 'lucide-react';
import {
  MembersApiClient,
  type MemberLedgerEntry,
  type MemberProfileSummary,
} from '@members-program/index';
import { getPortalConfig, type AuthSession } from '../lib/cognito';

interface MemberDashboardProps {
  session: AuthSession;
}

const PRESET_AMOUNTS = [500, 1000, 2000, 5000];

export default function MemberDashboard({ session }: MemberDashboardProps) {
  const cfg = getPortalConfig();
  const client = useMemo(
    () =>
      new MembersApiClient({
        config: {
          enabled: true,
          provider: cfg.provider,
          awsApiBaseUrl: cfg.apiBaseUrl,
          supabaseUrl: cfg.supabaseUrl || undefined,
          supabaseAnonKey: cfg.supabaseAnonKey || undefined,
          allowInsecureLocalApi: cfg.apiBaseUrl.startsWith('http://localhost'),
        },
        getCognitoJwt: () => session.idToken,
      }),
    [cfg.apiBaseUrl, cfg.provider, cfg.supabaseAnonKey, cfg.supabaseUrl, session.idToken],
  );

  const [profile, setProfile] = useState<MemberProfileSummary | null>(null);
  const [ledger, setLedger] = useState<MemberLedgerEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  // M-Pesa STK Push state
  const [topupAmount, setTopupAmount] = useState('1000');
  const [topupPhone, setTopupPhone] = useState('2547');
  const [topupPending, setTopupPending] = useState<string | null>(null);
  const [submittingTopup, setSubmittingTopup] = useState(false);

  // Freeze card confirmation state
  const [confirmFreeze, setConfirmFreeze] = useState(false);
  const [freezeWalletToo, setFreezeWalletToo] = useState(false);
  const [freezing, setFreezing] = useState(false);

  // Redemption PIN state
  const [newPin, setNewPin] = useState('');
  const [alwaysPin, setAlwaysPin] = useState(false);
  const [savingPin, setSavingPin] = useState(false);

  const refresh = useCallback(async () => {
    setError(null);
    setLoading(true);
    try {
      const [p, l] = await Promise.all([client.getMemberProfile(), client.getMemberLedger(50)]);
      setProfile(p);
      setLedger(l.items);
      if (p.phone) setTopupPhone(p.phone);
      setAlwaysPin(p.always_require_pin);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load wallet from Members Cloud');
    } finally {
      setLoading(false);
    }
  }, [client]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  // Poll authoritative DynamoDB balance briefly after an M-Pesa STK Push is initiated
  useEffect(() => {
    if (!topupPending) return;
    let ticks = 0;
    const id = setInterval(async () => {
      ticks += 1;
      try {
        const prevBalance = profile?.points_balance ?? 0;
        const fresh = await client.getMemberProfile();
        if (fresh.points_balance > prevBalance) {
          setProfile(fresh);
          const l = await client.getMemberLedger(50);
          setLedger(l.items);
          setTopupPending(null);
          setToast('M-Pesa top-up confirmed! Points credited to your wallet.');
        }
      } catch {
        // Ignore transient poll errors
      }
      if (ticks >= 12) {
        setTopupPending(null);
      }
    }, 5000);
    return () => clearInterval(id);
  }, [topupPending, client, profile?.points_balance]);

  async function handleTopUp(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setToast(null);
    setSubmittingTopup(true);
    try {
      const amt = parseInt(topupAmount, 10);
      const res = await client.initiateTopUp({ amount_kes: amt, phone: topupPhone.trim() });
      setTopupPending(res.checkout_request_id);
      setToast(res.message);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to send M-Pesa prompt');
    } finally {
      setSubmittingTopup(false);
    }
  }

  async function handleFreezeLostCard() {
    setError(null);
    setFreezing(true);
    try {
      const res = await client.freezeLostCard({
        freeze_wallet: freezeWalletToo,
        reason: 'Member triggered Freeze Lost Card from Member Portal',
      });
      setConfirmFreeze(false);
      setToast(
        `Frozen ${res.revoked_card_uids.length} active card(s). Wallet status: ${res.wallet_status}.`,
      );
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not freeze card');
    } finally {
      setFreezing(false);
    }
  }

  async function handleSavePin(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setSavingPin(true);
    try {
      await client.setMemberPin({ pin: newPin.trim(), always_require_pin: alwaysPin });
      setNewPin('');
      setToast('Redemption PIN updated securely.');
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update PIN');
    } finally {
      setSavingPin(false);
    }
  }

  const activeCards = (profile?.cards ?? []).filter((c) => c.status === 'ACTIVE');

  return (
    <div className="space-y-6">
      {error && (
        <div className="p-3.5 rounded-xl bg-rose-950/70 border border-rose-700/60 text-rose-200 text-sm">
          {error}
        </div>
      )}
      {toast && (
        <div className="p-3.5 rounded-xl bg-emerald-950/70 border border-emerald-700/60 text-emerald-200 text-sm">
          {toast}
        </div>
      )}

      {/* Live Authoritative Balance Card */}
      <div className="rounded-2xl bg-gradient-to-br from-indigo-600 via-indigo-700 to-slate-900 p-6 border border-indigo-500/40 shadow-xl">
        <div className="flex items-start justify-between gap-4">
          <div>
            <p className="text-xs uppercase tracking-wider text-indigo-200 flex items-center gap-1.5">
              <Wallet className="w-3.5 h-3.5" /> Authoritative Points Balance
            </p>
            <p className="text-4xl font-black text-white mt-2">
              {loading && !profile ? '—' : profile?.points_balance.toLocaleString()}{' '}
              <span className="text-lg font-semibold text-indigo-200">pts</span>
            </p>
            <p className="text-xs text-indigo-100/80 mt-1">
              {profile?.name ?? session.email} · {profile?.phone || 'Phone not set'}
            </p>
          </div>
          <div className="flex flex-col items-end gap-2">
            <span
              className={`px-2.5 py-1 rounded-full text-xs font-bold ${
                profile?.status === 'FROZEN'
                  ? 'bg-rose-500/20 text-rose-200 border border-rose-400/50'
                  : 'bg-emerald-500/20 text-emerald-200 border border-emerald-400/50'
              }`}
            >
              {profile?.status ?? 'ACTIVE'}
            </span>
            <button
              type="button"
              onClick={refresh}
              disabled={loading}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-white text-xs font-medium"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              Refresh
            </button>
          </div>
        </div>
      </div>

      {/* Top-Up + Freeze Lost Card Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* M-Pesa STK Push Top-Up */}
        <div className="bg-slate-900 border border-slate-800 rounded-2xl p-5">
          <div className="flex items-center gap-2 mb-4">
            <Smartphone className="w-5 h-5 text-emerald-400" />
            <h2 className="text-base font-bold text-white">M-Pesa Wallet Top-Up</h2>
          </div>

          <div className="grid grid-cols-4 gap-2 mb-4">
            {PRESET_AMOUNTS.map((amt) => (
              <button
                key={amt}
                type="button"
                onClick={() => setTopupAmount(String(amt))}
                className={`py-2 rounded-xl text-xs font-bold border transition-colors ${
                  topupAmount === String(amt)
                    ? 'bg-emerald-600 border-emerald-500 text-white'
                    : 'bg-slate-950 border-slate-700 text-slate-300 hover:border-slate-500'
                }`}
              >
                KES {amt.toLocaleString()}
              </button>
            ))}
          </div>

          <form onSubmit={handleTopUp} className="space-y-3">
            <div>
              <label className="block text-xs text-slate-400 mb-1">Amount (KES)</label>
              <input
                type="number"
                min={10}
                max={150000}
                step={1}
                required
                value={topupAmount}
                onChange={(e) => setTopupAmount(e.target.value)}
                className="w-full px-3.5 py-2.5 rounded-xl bg-slate-950 border border-slate-700 text-white text-sm font-semibold focus:outline-none focus:border-emerald-500"
              />
            </div>
            <div>
              <label className="block text-xs text-slate-400 mb-1">M-Pesa Phone (2547XXXXXXXX)</label>
              <input
                type="tel"
                required
                value={topupPhone}
                onChange={(e) => setTopupPhone(e.target.value)}
                placeholder="254712345678"
                className="w-full px-3.5 py-2.5 rounded-xl bg-slate-950 border border-slate-700 text-white text-sm font-mono focus:outline-none focus:border-emerald-500"
              />
            </div>
            <button
              type="submit"
              disabled={submittingTopup || profile?.status === 'FROZEN'}
              className="w-full py-3 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white font-bold text-sm"
            >
              {submittingTopup ? 'Sending STK Push…' : `Top Up KES ${Number(topupAmount || 0).toLocaleString()} via M-Pesa`}
            </button>
          </form>

          {topupPending && (
            <p className="mt-3 text-xs text-amber-300">
              Awaiting M-Pesa PIN confirmation ({topupPending})… checking balance automatically.
            </p>
          )}
        </div>

        {/* Bound NTAG 21x Cards + Instant Freeze */}
        <div className="bg-slate-900 border border-slate-800 rounded-2xl p-5 flex flex-col justify-between gap-4">
          <div>
            <div className="flex items-center justify-between mb-3">
              <div className="flex items-center gap-2">
                <CreditCard className="w-5 h-5 text-indigo-400" />
                <h2 className="text-base font-bold text-white">Linked NTAG 21x RFID Cards</h2>
              </div>
              <span className="text-xs text-slate-400">{activeCards.length} active</span>
            </div>

            {(profile?.cards ?? []).length === 0 ? (
              <p className="text-xs text-slate-400 bg-slate-950 rounded-xl p-4 border border-slate-800">
                No RFID card bound yet. Visit reception/front desk to tap &amp; bind an NTAG 21x member card.
              </p>
            ) : (
              <div className="space-y-2">
                {profile!.cards.map((card) => (
                  <div
                    key={card.card_uid}
                    className="flex items-center justify-between p-3 rounded-xl bg-slate-950 border border-slate-800"
                  >
                    <div>
                      <p className="text-sm font-semibold text-white">
                        {card.label || card.chip_type}{' '}
                        <span className="text-[11px] font-mono text-slate-400">({card.chip_type})</span>
                      </p>
                      <p className="text-xs font-mono text-slate-400">
                        UID: {card.card_uid} · Tap Ctr: #{card.last_ctr}
                      </p>
                    </div>
                    <span
                      className={`px-2 py-0.5 rounded-full text-[11px] font-bold ${
                        card.status === 'ACTIVE'
                          ? 'bg-emerald-950 text-emerald-300 border border-emerald-700/60'
                          : 'bg-rose-950 text-rose-300 border border-rose-700/60'
                      }`}
                    >
                      {card.status}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="pt-3 border-t border-slate-800">
            {!confirmFreeze ? (
              <button
                type="button"
                onClick={() => setConfirmFreeze(true)}
                disabled={activeCards.length === 0}
                className="w-full py-3 rounded-xl bg-rose-600/20 hover:bg-rose-600/30 disabled:opacity-40 border border-rose-500/50 text-rose-200 font-bold text-sm inline-flex items-center justify-center gap-2"
              >
                <ShieldAlert className="w-4 h-4" /> Freeze Lost Card Immediately
              </button>
            ) : (
              <div className="p-3.5 rounded-xl bg-rose-950/60 border border-rose-700 space-y-3">
                <p className="text-xs text-rose-200 font-medium">
                  This immediately revokes all active RFID cards so nobody can tap them at the POS.
                </p>
                <label className="flex items-center gap-2 text-xs text-rose-100">
                  <input
                    type="checkbox"
                    checked={freezeWalletToo}
                    onChange={(e) => setFreezeWalletToo(e.target.checked)}
                    className="rounded"
                  />
                  Also freeze my entire wallet until front-desk verification
                </label>
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={handleFreezeLostCard}
                    disabled={freezing}
                    className="flex-1 py-2 rounded-lg bg-rose-600 hover:bg-rose-500 text-white text-xs font-bold"
                  >
                    {freezing ? 'Freezing…' : 'Confirm Freeze'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmFreeze(false)}
                    className="px-4 py-2 rounded-lg bg-slate-800 text-slate-200 text-xs font-medium"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Redemption PIN Security */}
      <div className="bg-slate-900 border border-slate-800 rounded-2xl p-5">
        <div className="flex items-center gap-2 mb-2">
          <KeyRound className="w-5 h-5 text-sky-400" />
          <h2 className="text-base font-bold text-white">NTAG 21x Redemption PIN Protection</h2>
        </div>
        <p className="text-xs text-slate-400 mb-4">
          Your <strong>4-digit PIN</strong> is required as 2nd-factor authentication on <strong>every</strong> NTAG 21x card transaction at the POS.
        </p>
        <form onSubmit={handleSavePin} className="flex flex-col sm:flex-row gap-3 items-start sm:items-end">
          <div className="w-full sm:w-48">
            <label className="block text-xs text-slate-400 mb-1">
              {profile?.has_pin ? 'New 4-Digit PIN' : 'Set 4-Digit PIN'}
            </label>
            <input
              type="password"
              inputMode="numeric"
              pattern="\d{4}"
              maxLength={4}
              required
              value={newPin}
              onChange={(e) => setNewPin(e.target.value.replace(/\D/g, '').slice(0, 4))}
              placeholder="••••"
              className="w-full px-3.5 py-2.5 rounded-xl bg-slate-950 border border-slate-700 text-white text-sm font-mono tracking-widest"
            />
          </div>
          <label className="flex items-center gap-2 text-xs text-slate-300 py-2.5">
            <input
              type="checkbox"
              checked={alwaysPin}
              onChange={(e) => setAlwaysPin(e.target.checked)}
            />
            Require PIN on every tap
          </label>
          <button
            type="submit"
            disabled={savingPin}
            className="px-5 py-2.5 rounded-xl bg-sky-600 hover:bg-sky-500 text-white text-xs font-bold"
          >
            {savingPin ? 'Saving…' : 'Save PIN'}
          </button>
        </form>
      </div>

      {/* Immutable Ledger History */}
      <div className="bg-slate-900 border border-slate-800 rounded-2xl p-5">
        <h2 className="text-base font-bold text-white mb-4">Immutable Points Ledger</h2>
        {ledger.length === 0 ? (
          <p className="text-xs text-slate-400">No wallet transactions recorded yet.</p>
        ) : (
          <div className="divide-y divide-slate-800">
            {ledger.map((txn) => {
              const isCredit = txn.points_delta >= 0;
              return (
                <div key={txn.txn_id} className="py-3 flex items-center justify-between gap-3">
                  <div className="flex items-center gap-3 min-w-0">
                    <div
                      className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 ${
                        isCredit ? 'bg-emerald-950 text-emerald-400' : 'bg-indigo-950 text-indigo-300'
                      }`}
                    >
                      {isCredit ? (
                        <ArrowDownLeft className="w-4 h-4" />
                      ) : (
                        <ArrowUpRight className="w-4 h-4" />
                      )}
                    </div>
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-white truncate">
                        {txn.type === 'TOPUP'
                          ? `M-Pesa Top-Up${txn.mpesa_receipt ? ` · ${txn.mpesa_receipt}` : ''}`
                          : txn.type === 'REDEMPTION'
                            ? `POS Redemption${txn.pos_order_id ? ` · Order ${txn.pos_order_id.slice(0, 8)}` : ''}`
                            : 'Reversal'}
                      </p>
                      <p className="text-xs text-slate-400">
                        {new Date(txn.timestamp).toLocaleString()} · KES {txn.kes_equivalent.toLocaleString()}
                      </p>
                    </div>
                  </div>
                  <span
                    className={`text-sm font-black shrink-0 ${
                      isCredit ? 'text-emerald-400' : 'text-rose-300'
                    }`}
                  >
                    {isCredit ? '+' : ''}
                    {txn.points_delta.toLocaleString()} pts
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
