import { useEffect, useMemo, useState } from 'react';
import { CheckCircle2, Nfc, Radio, ShieldCheck, X } from 'lucide-react';
import toast from 'react-hot-toast';
import {
  cancelNfcOperation,
  createMembersApiClient,
  createPosLoyaltyAdapter,
  detectNfcCapabilities,
  getWaitstaffAwsSession,
  readNtag21xCard,
  signInWaitstaffAws,
} from '../../lib/membersBridge';
import type {
  ManualBridgeInstruction,
  NfcCardReadEvent,
  PosQuoteResponse,
  PosRedeemResponse,
} from '@members-program/index';

interface MemberPointsModalProps {
  orderId: string;
  onClose: () => void;
  onOrderClosed: () => void;
}

export function MemberPointsModal({ orderId, onClose, onOrderClosed }: MemberPointsModalProps) {
  const nfcCaps = useMemo(() => detectNfcCapabilities(), []);
  const [awsSession, setAwsSession] = useState(() => getWaitstaffAwsSession());
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [quote, setQuote] = useState<PosQuoteResponse | null>(null);
  const [regularKes, setRegularKes] = useState<number>(0);
  const [tapEvent, setTapEvent] = useState<NfcCardReadEvent | null>(null);
  const [tapPayload, setTapPayload] = useState('');
  const [memberPin, setMemberPin] = useState('');
  const [idempotencyKey] = useState(() => `pos-${orderId}-${Date.now()}`);
  const [scanning, setScanning] = useState(false);
  const [busy, setBusy] = useState(false);
  const [approved, setApproved] = useState<PosRedeemResponse | null>(null);
  const [manualBridge, setManualBridge] = useState<ManualBridgeInstruction | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    return () => cancelNfcOperation();
  }, []);

  async function loadQuote() {
    setError(null);
    setBusy(true);
    try {
      const adapter = createPosLoyaltyAdapter();
      const active = await adapter.getActiveOrder(orderId);
      setRegularKes(active.totalKes);
      const client = createMembersApiClient();
      const q = await client.requestPosQuote({
        pos_order_id: active.orderId,
        regular_total_kes: active.totalKes,
        line_items: active.items.map((it) => ({
          sku: it.sku,
          qty: it.qty,
          price_kes: it.priceKes,
        })),
      });
      setQuote(q);
    } catch (err: any) {
      setError(err?.message || 'Failed to compute member quote');
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    if (awsSession) {
      loadQuote();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [awsSession]);

  async function handleSignIn(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const s = await signInWaitstaffAws(email, password);
      setAwsSession(s);
    } catch (err: any) {
      setError(err?.message || 'AWS Cognito sign-in failed');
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
      if (ev.ndefUri) setTapPayload(ev.ndefUri);
      toast.success(`Card tapped (${ev.uid})`);
    } catch (err: any) {
      setError(err?.message || 'NFC read failed');
    } finally {
      setScanning(false);
    }
  }

  async function handleApproveRedemption(e: React.FormEvent) {
    e.preventDefault();
    if (!quote) return;
    setError(null);
    setBusy(true);
    try {
      const client = createMembersApiClient();
      const redeemed = await client.redeemPosPoints({
        quote_id: quote.quote_id,
        pos_order_id: orderId,
        idempotency_key: idempotencyKey,
        nfc_tap_payload: (tapEvent?.ndefUri || tapPayload).trim(),
        hardware_uid: tapEvent?.uid,
        hardware_ctr: tapEvent?.hardwareCounter,
        member_pin: memberPin.trim() || undefined,
      });
      setApproved(redeemed);

      const adapter = createPosLoyaltyAdapter((instruction) => {
        setManualBridge(instruction);
      });
      const res = await adapter.applyMemberDiscountAndTender({
        orderId,
        discountKes: quote.discount_applied_kes,
        paidViaPointsKes: quote.member_total_kes,
        externalReceiptRef: redeemed.receipt_ref,
      });

      if (res.closed) {
        toast.success(`Settled via Member Points (${redeemed.receipt_ref})`);
        onOrderClosed();
      }
    } catch (err: any) {
      setError(err?.message || 'Redemption failed');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4">
      <div className="w-full max-w-md bg-slate-900 border border-indigo-500/40 rounded-2xl p-5 space-y-4 shadow-2xl">
        <div className="flex items-center justify-between">
          <h3 className="text-base font-bold text-white flex items-center gap-2">
            <Nfc className="w-5 h-5 text-indigo-400" /> Member Points (NTAG 21x NFC)
          </h3>
          <button
            type="button"
            onClick={() => {
              cancelNfcOperation();
              onClose();
            }}
            className="p-1 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {error && (
          <div className="p-3 rounded-xl bg-rose-950/70 border border-rose-700 text-rose-200 text-xs">
            {error}
          </div>
        )}

        {!awsSession ? (
          <form onSubmit={handleSignIn} className="space-y-3">
            <p className="text-xs text-slate-400">Sign in with your Cognito Waitstaff account to quote &amp; redeem member points.</p>
            <input
              type="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="Waitstaff AWS Email"
              className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-sm"
            />
            <input
              type="password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Password"
              className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-sm"
            />
            <button
              type="submit"
              disabled={busy}
              className="w-full py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-sm font-bold"
            >
              {busy ? 'Signing in…' : 'Connect Members Cloud'}
            </button>
          </form>
        ) : approved && manualBridge ? (
          <div className="space-y-3">
            <div className="p-4 rounded-xl bg-emerald-950/60 border border-emerald-600/60 space-y-2">
              <p className="text-sm font-black text-emerald-300 flex items-center gap-1.5">
                <CheckCircle2 className="w-4 h-4" /> AWS Loyalty Approved ({approved.member_name})
              </p>
              <p className="text-lg font-mono font-black text-white">{manualBridge.externalReceiptRef}</p>
              <p className="text-xs text-emerald-100">{manualBridge.instructions}</p>
              <p className="text-[11px] text-slate-300">
                Remaining wallet balance: {approved.remaining_points.toLocaleString()} pts
              </p>
            </div>
            <button
              type="button"
              onClick={onClose}
              className="w-full py-2.5 rounded-xl bg-indigo-600 text-white text-sm font-bold"
            >
              Done
            </button>
          </div>
        ) : quote ? (
          <form onSubmit={handleApproveRedemption} className="space-y-4">
            <div className="grid grid-cols-3 gap-2 p-3 rounded-xl bg-slate-950 border border-slate-800 text-center">
              <div>
                <p className="text-[10px] text-slate-400">Regular</p>
                <p className="text-xs font-semibold text-slate-300 line-through">
                  KES {regularKes.toLocaleString()}
                </p>
              </div>
              <div>
                <p className="text-[10px] text-slate-400">Member Price</p>
                <p className="text-sm font-black text-emerald-400">
                  KES {quote.member_total_kes.toLocaleString()}
                </p>
              </div>
              <div>
                <p className="text-[10px] text-slate-400">Points</p>
                <p className="text-sm font-black text-indigo-300">
                  {quote.points_required.toLocaleString()} pts
                </p>
              </div>
            </div>

            {nfcCaps.supported && nfcCaps.enabled && (
              <button
                type="button"
                onClick={handleTapCard}
                disabled={scanning}
                className="w-full py-3.5 rounded-xl bg-indigo-600/20 hover:bg-indigo-600/30 border-2 border-dashed border-indigo-400 text-indigo-200 font-bold text-xs flex items-center justify-center gap-2"
              >
                <Radio className={`w-4 h-4 ${scanning ? 'animate-ping' : ''}`} />
                {scanning
                  ? 'Hold member NTAG 21x card against phone…'
                  : tapEvent
                    ? `Scanned UID ${tapEvent.uid} — Tap Again`
                    : 'Tap Member NTAG 21x Card on Smartphone'}
              </button>
            )}

            <input
              type="text"
              value={tapPayload}
              onChange={(e) => setTapPayload(e.target.value)}
              placeholder="NTAG 21x tap URI or UID:CTR:TOKEN"
              className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-xs font-mono"
            />

            <div>
              <label className="block text-xs text-slate-400 mb-1">
                Member PIN{' '}
                {quote.pin_required_above_points !== undefined &&
                quote.points_required > quote.pin_required_above_points
                  ? '(Required)'
                  : '(Optional)'}
              </label>
              <input
                type="password"
                inputMode="numeric"
                value={memberPin}
                onChange={(e) => setMemberPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
                placeholder="••••"
                className="w-40 px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-sm font-mono tracking-widest"
              />
            </div>

            <button
              type="submit"
              disabled={busy || !tapPayload.trim()}
              className="w-full py-3 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white text-sm font-bold inline-flex items-center justify-center gap-2"
            >
              <ShieldCheck className="w-4 h-4" />
              {busy ? 'Processing…' : `Redeem ${quote.points_required.toLocaleString()} Points`}
            </button>
          </form>
        ) : (
          <p className="text-xs text-slate-400 py-4 text-center">Calculating member quote…</p>
        )}
      </div>
    </div>
  );
}
