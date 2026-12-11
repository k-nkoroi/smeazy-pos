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

  const [topupAmount, setTopupAmount] = useState('1000');
  const [topupPhone, setTopupPhone] = useState('2547');
  const [topupPending, setTopupPending] = useState<string | null>(null);
  const [submittingTopup, setSubmittingTopup] = useState(false);

  const [confirmFreeze, setConfirmFreeze] = useState(false);
  const [freezeWalletToo, setFreezeWalletToo] = useState(false);
  const [freezing, setFreezing] = useState(false);

  const [newPin, setNewPin] = useState('');
  const [alwaysPin, setAlwaysPin] = useState(true);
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
      setError(err instanceof Error ? err.message : 'Could not load wallet details');
    } finally {
      setLoading(false);
    }
  }, [client]);

  useEffect(() => {
    refresh();
  }, [refresh]);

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
          setToast('M-Pesa top-up confirmed. Points have been credited to your wallet.');
        }
      } catch {
        // Ignore transient poll errors
      }
      if (ticks >= 12) setTopupPending(null);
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
      setToast('Your 4-digit transaction PIN has been updated.');
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update PIN');
    } finally {
      setSavingPin(false);
    }
  }

  const activeCards = (profile?.cards ?? []).filter((c) => c.status === 'ACTIVE');

  return (
    <div className="space-y-5">
      {error && (
        <div className="p-3.5 rounded-lg bg-red-50 border border-red-200 text-red-800 text-sm">
          {error}
        </div>
      )}
      {toast && (
        <div className="p-3.5 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-800 text-sm">
          {toast}
        </div>
      )}

      {/* Balance Summary Card */}
      <div className="rounded-xl bg-neutral-900 text-white p-6 border border-neutral-800">
        <div className="flex items-start justify-between gap-4">
          <div>
            <p className="text-[11px] font-semibold uppercase tracking-widest text-neutral-400 flex items-center gap-1.5">
              <Wallet className="w-3.5 h-3.5" /> Available Points Balance
            </p>
            <p className="text-4xl font-semibold tracking-tight text-white mt-2">
              {loading && !profile ? '—' : profile?.points_balance.toLocaleString()}{' '}
              <span className="text-base font-normal text-neutral-400">pts</span>
            </p>
            <p className="text-xs text-neutral-400 mt-1.5">
              {profile?.name ?? session.email} · {profile?.phone || 'Phone not set'}
            </p>
          </div>
          <div className="flex flex-col items-end gap-2">
            <span
              className={`px-2.5 py-0.5 rounded-full text-[11px] font-semibold border ${
                profile?.status === 'FROZEN'
                  ? 'bg-red-950/60 text-red-200 border-red-800'
                  : 'bg-emerald-950/60 text-emerald-300 border-emerald-800'
              }`}
            >
              {profile?.status ?? 'ACTIVE'}
            </span>
            <button
              type="button"
              onClick={refresh}
              disabled={loading}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-neutral-800 hover:bg-neutral-700 text-neutral-200 text-xs font-medium transition-colors"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              Refresh
            </button>
          </div>
        </div>
      </div>

      {/* Top-Up + Linked Cards */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        <div className="bg-white border border-neutral-200 rounded-xl p-5">
          <div className="flex items-center gap-2 mb-4">
            <Smartphone className="w-4 h-4 text-neutral-700" />
            <h2 className="text-sm font-semibold text-neutral-900">M-Pesa Wallet Top-Up</h2>
          </div>

          <div className="grid grid-cols-4 gap-2 mb-4">
            {PRESET_AMOUNTS.map((amt) => (
              <button
                key={amt}
                type="button"
                onClick={() => setTopupAmount(String(amt))}
                className={`py-2 rounded-lg text-xs font-semibold border transition-colors ${
                  topupAmount === String(amt)
                    ? 'bg-neutral-900 border-neutral-900 text-white'
                    : 'bg-neutral-50 border-neutral-200 text-neutral-700 hover:border-neutral-400'
                }`}
              >
                KES {amt.toLocaleString()}
              </button>
            ))}
          </div>

          <form onSubmit={handleTopUp} className="space-y-3">
            <div>
              <label className="block text-xs font-medium text-neutral-600 mb-1">Amount (KES)</label>
              <input
                type="number"
                min={10}
                max={150000}
                step={1}
                required
                value={topupAmount}
                onChange={(e) => setTopupAmount(e.target.value)}
                className="w-full px-3 py-2 rounded-lg bg-white border border-neutral-300 text-neutral-900 text-sm font-medium focus:outline-none focus:border-neutral-900"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-neutral-600 mb-1">
                M-Pesa Phone (2547XXXXXXXX)
              </label>
              <input
                type="tel"
                required
                value={topupPhone}
                onChange={(e) => setTopupPhone(e.target.value)}
                placeholder="254712345678"
                className="w-full px-3 py-2 rounded-lg bg-white border border-neutral-300 text-neutral-900 text-sm font-mono focus:outline-none focus:border-neutral-900"
              />
            </div>
            <button
              type="submit"
              disabled={submittingTopup || profile?.status === 'FROZEN'}
              style={{ backgroundColor: cfg.accentColor }}
              className="w-full py-2.5 rounded-lg hover:opacity-90 disabled:opacity-45 text-white font-semibold text-sm transition-opacity"
            >
              {submittingTopup
                ? 'Sending M-Pesa Prompt...'
                : `Top Up KES ${Number(topupAmount || 0).toLocaleString()}`}
            </button>
          </form>

          {topupPending && (
            <p className="mt-3 text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg p-2.5">
              Awaiting M-Pesa PIN confirmation ({topupPending}). Your balance will refresh automatically.
            </p>
          )}
        </div>

        {/* Linked Member Cards */}
        <div className="bg-white border border-neutral-200 rounded-xl p-5 flex flex-col justify-between gap-4">
          <div>
            <div className="flex items-center justify-between mb-3">
              <div className="flex items-center gap-2">
                <CreditCard className="w-4 h-4 text-neutral-700" />
                <h2 className="text-sm font-semibold text-neutral-900">Linked Member Cards</h2>
              </div>
              <span className="text-xs text-neutral-500">{activeCards.length} active</span>
            </div>

            {(profile?.cards ?? []).length === 0 ? (
              <p className="text-xs text-neutral-600 bg-neutral-50 rounded-lg p-4 border border-neutral-200">
                No RFID card is linked to your account yet. Visit reception to issue and link your member card.
              </p>
            ) : (
              <div className="space-y-2">
                {profile!.cards.map((card) => (
                  <div
                    key={card.card_uid}
                    className="flex items-center justify-between p-3 rounded-lg bg-neutral-50 border border-neutral-200"
                  >
                    <div>
                      <p className="text-sm font-semibold text-neutral-900">
                        {card.label || card.chip_type}{' '}
                        <span className="text-[11px] font-mono text-neutral-500">({card.chip_type})</span>
                      </p>
                      <p className="text-xs font-mono text-neutral-500">
                        UID: {card.card_uid} · Tap #{card.last_ctr}
                      </p>
                    </div>
                    <span
                      className={`px-2 py-0.5 rounded-full text-[11px] font-semibold border ${
                        card.status === 'ACTIVE'
                          ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                          : 'bg-red-50 text-red-700 border-red-200'
                      }`}
                    >
                      {card.status}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="pt-3 border-t border-neutral-200">
            {!confirmFreeze ? (
              <button
                type="button"
                onClick={() => setConfirmFreeze(true)}
                disabled={activeCards.length === 0}
                className="w-full py-2.5 rounded-lg bg-white hover:bg-red-50 disabled:opacity-40 border border-red-300 text-red-700 font-semibold text-xs inline-flex items-center justify-center gap-2 transition-colors"
              >
                <ShieldAlert className="w-4 h-4" /> Freeze Lost Card
              </button>
            ) : (
              <div className="p-3.5 rounded-lg bg-red-50 border border-red-200 space-y-3">
                <p className="text-xs text-red-900 font-medium">
                  This immediately revokes all active RFID cards so they cannot be used at the POS.
                </p>
                <label className="flex items-center gap-2 text-xs text-red-800">
                  <input
                    type="checkbox"
                    checked={freezeWalletToo}
                    onChange={(e) => setFreezeWalletToo(e.target.checked)}
                    className="rounded"
                  />
                  Also freeze my wallet balance until reception verification
                </label>
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={handleFreezeLostCard}
                    disabled={freezing}
                    className="flex-1 py-2 rounded-lg bg-red-700 hover:bg-red-800 text-white text-xs font-semibold"
                  >
                    {freezing ? 'Freezing...' : 'Confirm Freeze'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmFreeze(false)}
                    className="px-4 py-2 rounded-lg bg-white border border-neutral-300 text-neutral-700 text-xs font-medium"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* 4-Digit Transaction PIN */}
      <div className="bg-white border border-neutral-200 rounded-xl p-5">
        <div className="flex items-center gap-2 mb-1.5">
          <KeyRound className="w-4 h-4 text-neutral-700" />
          <h2 className="text-sm font-semibold text-neutral-900">4-Digit Card Transaction PIN</h2>
        </div>
        <p className="text-xs text-neutral-500 mb-4">
          Your 4-digit PIN is required as second-factor verification whenever your member card is tapped at the POS.
        </p>
        <form onSubmit={handleSavePin} className="flex flex-col sm:flex-row gap-3 items-start sm:items-end">
          <div className="w-full sm:w-48">
            <label className="block text-xs font-medium text-neutral-600 mb-1">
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
              className="w-full px-3 py-2 rounded-lg bg-white border border-neutral-300 text-neutral-900 text-sm font-mono tracking-widest focus:outline-none focus:border-neutral-900"
            />
          </div>
          <label className="flex items-center gap-2 text-xs text-neutral-600 py-2">
            <input
              type="checkbox"
              checked={alwaysPin}
              onChange={(e) => setAlwaysPin(e.target.checked)}
            />
            Require PIN on every card transaction
          </label>
          <button
            type="submit"
            disabled={savingPin}
            style={{ backgroundColor: cfg.accentColor }}
            className="px-5 py-2.5 rounded-lg hover:opacity-90 text-white text-xs font-semibold transition-opacity"
          >
            {savingPin ? 'Saving...' : 'Update PIN'}
          </button>
        </form>
      </div>

      {/* Points Ledger */}
      <div className="bg-white border border-neutral-200 rounded-xl p-5">
        <h2 className="text-sm font-semibold text-neutral-900 mb-4">Points Transaction History</h2>
        {ledger.length === 0 ? (
          <p className="text-xs text-neutral-500">No wallet transactions recorded yet.</p>
        ) : (
          <div className="divide-y divide-neutral-200">
            {ledger.map((txn) => {
              const isCredit = txn.points_delta >= 0;
              return (
                <div key={txn.txn_id} className="py-3 flex items-center justify-between gap-3">
                  <div className="flex items-center gap-3 min-w-0">
                    <div
                      className={`w-8 h-8 rounded-lg flex items-center justify-center shrink-0 border ${
                        isCredit
                          ? 'bg-emerald-50 border-emerald-200 text-emerald-700'
                          : 'bg-neutral-50 border-neutral-200 text-neutral-700'
                      }`}
                    >
                      {isCredit ? (
                        <ArrowDownLeft className="w-4 h-4" />
                      ) : (
                        <ArrowUpRight className="w-4 h-4" />
                      )}
                    </div>
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-neutral-900 truncate">
                        {txn.type === 'TOPUP'
                          ? `M-Pesa Top-Up${txn.mpesa_receipt ? ` · ${txn.mpesa_receipt}` : ''}`
                          : txn.type === 'REDEMPTION'
                            ? `POS Redemption${txn.pos_order_id ? ` · Order ${txn.pos_order_id.slice(0, 8)}` : ''}`
                            : 'Reversal'}
                      </p>
                      <p className="text-xs text-neutral-500">
                        {new Date(txn.timestamp).toLocaleString()} · KES {txn.kes_equivalent.toLocaleString()}
                      </p>
                    </div>
                  </div>
                  <span
                    className={`text-sm font-semibold shrink-0 ${
                      isCredit ? 'text-emerald-700' : 'text-neutral-900'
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
