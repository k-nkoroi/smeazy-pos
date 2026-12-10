import { useMemo, useState } from 'react';
import { CheckCircle2, Nfc, Radio, ShieldCheck, XCircle } from 'lucide-react';
import {
  MembersApiClient,
  cancelNfcOperation,
  detectNfcCapabilities,
  readNtag21xCard,
  type NfcCardReadEvent,
  type PosQuoteResponse,
  type PosRedeemResponse,
} from '@members-program/index';
import { getPortalConfig, type AuthSession } from '../lib/cognito';

interface WaitstaffTapPageProps {
  session: AuthSession;
}

export default function WaitstaffTapPage({ session }: WaitstaffTapPageProps) {
  const cfg = getPortalConfig();
  const nfcCaps = useMemo(() => detectNfcCapabilities(), []);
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

  const [posOrderId, setPosOrderId] = useState('');
  const [regularTotal, setRegularTotal] = useState('');
  const [quote, setQuote] = useState<PosQuoteResponse | null>(null);
  const [tapEvent, setTapEvent] = useState<NfcCardReadEvent | null>(null);
  const [manualPayload, setManualPayload] = useState('');
  const [memberPin, setMemberPin] = useState('');
  const [idempotencyKey, setIdempotencyKey] = useState('');
  const [scanning, setScanning] = useState(false);
  const [busy, setBusy] = useState(false);
  const [approved, setApproved] = useState<PosRedeemResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function handleRequestQuote(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setApproved(null);
    setTapEvent(null);
    setBusy(true);
    try {
      const q = await client.requestPosQuote({
        pos_order_id: posOrderId.trim(),
        regular_total_kes: Number(regularTotal),
      });
      setQuote(q);
      setIdempotencyKey(`redeem-${posOrderId.trim()}-${Date.now()}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to request member quote');
    } finally {
      setBusy(false);
    }
  }

  async function handleTapCard() {
    setError(null);
    setScanning(true);
    try {
      const ev = await readNtag21xCard({ timeoutMs: 30_000 });
      setTapEvent(ev);
      if (ev.ndefUri) {
        setManualPayload(ev.ndefUri);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'NFC scan failed');
    } finally {
      setScanning(false);
    }
  }

  async function handleRedeem(e: React.FormEvent) {
    e.preventDefault();
    if (!quote) return;
    setError(null);
    setBusy(true);
    try {
      const payload = (tapEvent?.ndefUri || manualPayload).trim();
      const res = await client.redeemPosPoints({
        quote_id: quote.quote_id,
        pos_order_id: posOrderId.trim(),
        idempotency_key: idempotencyKey || `redeem-${quote.quote_id}`,
        nfc_tap_payload: payload,
        hardware_uid: tapEvent?.uid,
        hardware_ctr: tapEvent?.hardwareCounter,
        member_pin: memberPin.trim() || undefined,
      });
      setApproved(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Redemption declined');
    } finally {
      setBusy(false);
    }
  }

  function resetFlow() {
    cancelNfcOperation();
    setQuote(null);
    setTapEvent(null);
    setManualPayload('');
    setMemberPin('');
    setApproved(null);
    setError(null);
  }

  return (
    <div className="space-y-5">
      <div className="bg-slate-900 border border-slate-800 rounded-2xl p-5">
        <div className="flex items-center justify-between gap-2 mb-3">
          <div className="flex items-center gap-2">
            <Nfc className="w-5 h-5 text-indigo-400" />
            <h2 className="text-base font-bold text-white">Waitstaff Smartphone NFC Redemption</h2>
          </div>
          <span
            className={`px-2.5 py-1 rounded-full text-[11px] font-bold ${
              nfcCaps.supported && nfcCaps.enabled
                ? 'bg-emerald-950 text-emerald-300 border border-emerald-700/60'
                : 'bg-amber-950 text-amber-300 border border-amber-700/60'
            }`}
          >
            NFC: {nfcCaps.driver}
          </span>
        </div>
        <p className="text-xs text-slate-400">
          Quote a POS order, tap the member&apos;s NTAG 21x card on the back of this smartphone, and close the POS ticket with the approved receipt reference.
        </p>
      </div>

      {error && (
        <div className="p-3.5 rounded-xl bg-rose-950/70 border border-rose-700 text-rose-200 text-sm flex items-center gap-2">
          <XCircle className="w-4 h-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {approved ? (
        <div className="bg-emerald-950/50 border border-emerald-600/60 rounded-2xl p-6 space-y-4">
          <div className="flex items-center gap-3">
            <CheckCircle2 className="w-8 h-8 text-emerald-400" />
            <div>
              <h3 className="text-lg font-black text-white">REDEMPTION APPROVED</h3>
              <p className="text-xs text-emerald-200">
                Member: <strong>{approved.member_name}</strong> · Remaining Balance:{' '}
                <strong>{approved.remaining_points.toLocaleString()} pts</strong>
              </p>
            </div>
          </div>

          <div className="p-4 rounded-xl bg-slate-950 border border-emerald-700/50 space-y-1.5 text-sm">
            <p className="text-slate-400 text-xs">MANUAL_BRIDGE POS Closure Reference:</p>
            <p className="text-xl font-mono font-black text-emerald-300">{approved.receipt_ref}</p>
            {quote && (
              <p className="text-xs text-slate-300">
                Apply member discount <strong>KES {quote.discount_applied_kes.toFixed(2)}</strong> and tender{' '}
                <strong>KES {quote.member_total_kes.toFixed(2)}</strong> under <strong>Member Points</strong>.
              </p>
            )}
          </div>

          <button
            type="button"
            onClick={resetFlow}
            className="w-full py-3 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white font-bold text-sm"
          >
            Start Next Redemption
          </button>
        </div>
      ) : (
        <>
          {/* Step 1: Quote */}
          <form onSubmit={handleRequestQuote} className="bg-slate-900 border border-slate-800 rounded-2xl p-5 space-y-3">
            <h3 className="text-sm font-bold text-white">1. Request Member Quote</h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs text-slate-400 mb-1">POS Order ID / Ticket #</label>
                <input
                  type="text"
                  required
                  value={posOrderId}
                  onChange={(e) => setPosOrderId(e.target.value)}
                  placeholder="ORD-1042"
                  className="w-full px-3.5 py-2.5 rounded-xl bg-slate-950 border border-slate-700 text-white text-sm font-mono"
                />
              </div>
              <div>
                <label className="block text-xs text-slate-400 mb-1">Regular Order Total (KES)</label>
                <input
                  type="number"
                  required
                  min={1}
                  step="0.01"
                  value={regularTotal}
                  onChange={(e) => setRegularTotal(e.target.value)}
                  placeholder="1500"
                  className="w-full px-3.5 py-2.5 rounded-xl bg-slate-950 border border-slate-700 text-white text-sm font-semibold"
                />
              </div>
            </div>
            <button
              type="submit"
              disabled={busy}
              className="px-5 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-bold"
            >
              {busy ? 'Quoting…' : 'Calculate Member Total'}
            </button>
          </form>

          {/* Step 2: Tap NTAG 21x & Redeem */}
          {quote && (
            <form onSubmit={handleRedeem} className="bg-slate-900 border border-indigo-600/40 rounded-2xl p-5 space-y-4">
              <div className="grid grid-cols-3 gap-3 p-3.5 rounded-xl bg-slate-950 border border-slate-800 text-center">
                <div>
                  <p className="text-[11px] text-slate-400">Member Discount</p>
                  <p className="text-sm font-bold text-emerald-400">
                    -KES {quote.discount_applied_kes.toLocaleString()}
                  </p>
                </div>
                <div>
                  <p className="text-[11px] text-slate-400">Member Total</p>
                  <p className="text-sm font-black text-white">
                    KES {quote.member_total_kes.toLocaleString()}
                  </p>
                </div>
                <div>
                  <p className="text-[11px] text-slate-400">Points Needed</p>
                  <p className="text-sm font-black text-indigo-300">
                    {quote.points_required.toLocaleString()} pts
                  </p>
                </div>
              </div>

              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-bold text-white">2. Tap Member NTAG 21x Card</h3>
                  {scanning && (
                    <button
                      type="button"
                      onClick={() => { cancelNfcOperation(); setScanning(false); }}
                      className="text-xs text-rose-300 underline"
                    >
                      Cancel scan
                    </button>
                  )}
                </div>

                {nfcCaps.supported && nfcCaps.enabled && (
                  <button
                    type="button"
                    onClick={handleTapCard}
                    disabled={scanning}
                    className="w-full py-4 rounded-xl bg-indigo-600/20 hover:bg-indigo-600/30 border-2 border-dashed border-indigo-400 text-indigo-200 font-bold text-sm flex items-center justify-center gap-2"
                  >
                    <Radio className={`w-5 h-5 ${scanning ? 'animate-ping' : ''}`} />
                    {scanning
                      ? 'Hold NTAG 21x card flat against back of phone…'
                      : tapEvent
                        ? `Card Read (UID ${tapEvent.uid}) — Tap Again to Rescan`
                        : 'Tap Member NTAG 21x Card on Smartphone'}
                  </button>
                )}

                <input
                  type="text"
                  value={manualPayload}
                  onChange={(e) => setManualPayload(e.target.value)}
                  placeholder="NFC tap URI or UID:CTR:TOKEN (auto-filled on smartphone tap)"
                  className="w-full px-3.5 py-2.5 rounded-xl bg-slate-950 border border-slate-700 text-white text-xs font-mono"
                />
              </div>

              <div>
                <label className="block text-xs text-slate-400 mb-1">
                  Member 4-Digit 2FA PIN (Required on all card transactions)
                </label>
                <input
                  type="password"
                  inputMode="numeric"
                  pattern="\d{4}"
                  maxLength={4}
                  required
                  value={memberPin}
                  onChange={(e) => setMemberPin(e.target.value.replace(/\D/g, '').slice(0, 4))}
                  placeholder="••••"
                  className="w-48 px-3.5 py-2.5 rounded-xl bg-slate-950 border border-slate-700 text-white text-sm font-mono tracking-widest"
                />
              </div>

              <button
                type="submit"
                disabled={busy || !manualPayload.trim() || memberPin.length !== 4}
                className="w-full py-3 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white font-bold text-sm inline-flex items-center justify-center gap-2"
              >
                <ShieldCheck className="w-4 h-4" />
                {busy ? 'Verifying & Deducting Points…' : `Approve Redemption (${quote.points_required} pts)`}
              </button>
            </form>
          )}
        </>
      )}
    </div>
  );
}
