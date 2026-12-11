import { useEffect, useMemo, useState } from 'react';
import {
  CheckCircle2,
  Delete,
  KeyRound,
  Nfc,
  Radio,
  RotateCcw,
  ShieldCheck,
  X,
} from 'lucide-react';
import toast from 'react-hot-toast';
import {
  cancelNfcOperation,
  createMembersApiClient,
  createPosLoyaltyAdapter,
  detectNfcCapabilities,
  getWaitstaffAwsSession,
  hasAutoPosStaffAuth,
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

const PIN_KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'C', '0', '⌫'] as const;

export function MemberPointsModal({ orderId, onClose, onOrderClosed }: MemberPointsModalProps) {
  const nfcCaps = useMemo(() => detectNfcCapabilities(), []);
  const [awsSession, setAwsSession] = useState(() => getWaitstaffAwsSession());
  const isAuthorized = hasAutoPosStaffAuth() || Boolean(awsSession);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');

  const [quote, setQuote] = useState<PosQuoteResponse | null>(null);
  const [regularKes, setRegularKes] = useState<number>(0);

  // 2-step flow: 'tap' (Waitress taps member card) -> 'pin' (Hand terminal to Member for 4-digit 2FA PIN) -> 'done'
  const [step, setStep] = useState<'tap' | 'pin' | 'done'>('tap');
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
      setError(err?.message || 'Failed to compute member discounted quote');
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    if (isAuthorized) {
      loadQuote();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAuthorized]);

  async function handleSignIn(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const s = await signInWaitstaffAws(email, password);
      setAwsSession(s);
    } catch (err: any) {
      setError(err?.message || 'Waitstaff Members sign-in failed');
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
        setTapPayload(ev.ndefUri);
        setMemberPin('');
        setStep('pin');
        toast.success('Card read! Hand device to Member for 4-digit PIN.');
      } else {
        setError('This NTAG 21x card is blank/unprovisioned. Provision it in the Members Area first.');
      }
    } catch (err: any) {
      setError(err?.message || 'NFC card read failed');
    } finally {
      setScanning(false);
    }
  }

  function handlePinKey(key: (typeof PIN_KEYS)[number]) {
    setError(null);
    if (key === 'C') {
      setMemberPin('');
      return;
    }
    if (key === '⌫') {
      setMemberPin((p) => p.slice(0, -1));
      return;
    }
    setMemberPin((p) => (p.length < 4 ? p + key : p));
  }

  async function handleApproveRedemption() {
    if (!quote) return;
    if (memberPin.length !== 4) {
      setError('Member must enter their 4-digit PIN to authorize payment');
      return;
    }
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
        member_pin: memberPin,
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

      setStep('done');
      if (res.closed) {
        toast.success(`Bill settled via Member Points (${redeemed.receipt_ref})`);
        onOrderClosed();
      }
    } catch (err: any) {
      const msg = err?.message || 'Redemption declined';
      setError(msg);
      // Clear wrong PIN immediately so Member can retry cleanly
      if (msg.toLowerCase().includes('pin')) {
        setMemberPin('');
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4">
      <div className="w-full max-w-md bg-slate-900 border border-indigo-500/40 rounded-2xl p-5 space-y-4 shadow-2xl">
        <div className="flex items-center justify-between">
          <h3 className="text-base font-bold text-white flex items-center gap-2">
            <Nfc className="w-5 h-5 text-indigo-400" />
            {step === 'pin' ? 'Member 2FA — Enter 4-Digit PIN' : 'Settle with Member Points'}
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

        {!isAuthorized ? (
          <form onSubmit={handleSignIn} className="space-y-3">
            <p className="text-xs text-slate-400">
              Sign in with your Members Waitstaff account to quote discounted rates &amp; redeem member points.
            </p>
            <input
              type="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="Waitstaff Email"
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
        ) : step === 'done' && approved ? (
          <div className="space-y-3">
            <div className="p-4 rounded-xl bg-emerald-950/60 border border-emerald-600/60 space-y-2">
              <p className="text-sm font-black text-emerald-300 flex items-center gap-1.5">
                <CheckCircle2 className="w-4 h-4" /> Authorized — {approved.member_name}
              </p>
              <p className="text-lg font-mono font-black text-white">{approved.receipt_ref}</p>
              {manualBridge && <p className="text-xs text-emerald-100">{manualBridge.instructions}</p>}
              <p className="text-xs text-slate-300">
                Remaining Points Balance: <strong>{approved.remaining_points.toLocaleString()} pts</strong>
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
        ) : !quote ? (
          <p className="text-xs text-slate-400 py-6 text-center">Calculating Member discounted total…</p>
        ) : step === 'tap' ? (
          /* STEP 1: WAITRESS TAPS MEMBER'S NTAG 21x CARD */
          <div className="space-y-4">
            <div className="grid grid-cols-3 gap-2 p-3 rounded-xl bg-slate-950 border border-slate-800 text-center">
              <div>
                <p className="text-[10px] text-slate-400">Regular Bill</p>
                <p className="text-xs font-semibold text-slate-400 line-through">
                  KES {regularKes.toLocaleString()}
                </p>
              </div>
              <div>
                <p className="text-[10px] text-emerald-400">Member Rate</p>
                <p className="text-sm font-black text-emerald-400">
                  KES {quote.member_total_kes.toLocaleString()}
                </p>
              </div>
              <div>
                <p className="text-[10px] text-indigo-300">Points Cost</p>
                <p className="text-sm font-black text-indigo-300">
                  {quote.points_required.toLocaleString()} pts
                </p>
              </div>
            </div>

            {quote.discount_applied_kes > 0 && (
              <p className="text-center text-xs text-emerald-300 font-medium">
                Member saves KES {quote.discount_applied_kes.toLocaleString()} on this order!
              </p>
            )}

            {nfcCaps.supported && nfcCaps.enabled ? (
              <button
                type="button"
                onClick={handleTapCard}
                disabled={scanning}
                className="w-full py-5 rounded-xl bg-indigo-600/20 hover:bg-indigo-600/30 border-2 border-dashed border-indigo-400 text-indigo-200 font-bold text-sm flex flex-col items-center justify-center gap-2"
              >
                <Radio className={`w-7 h-7 ${scanning ? 'animate-ping text-emerald-400' : 'text-indigo-300'}`} />
                <span>
                  {scanning
                    ? 'Hold Member NTAG 21x Card Against Terminal…'
                    : 'Tap Member Card on Terminal'}
                </span>
              </button>
            ) : (
              <p className="text-xs text-amber-300 bg-amber-950/50 border border-amber-700/50 rounded-xl p-3">
                No built-in NFC antenna on this terminal — scan via USB reader or paste tap URI below.
              </p>
            )}

            <div className="space-y-2">
              <input
                type="text"
                value={tapPayload}
                onChange={(e) => setTapPayload(e.target.value)}
                placeholder="Or enter/scan card tap URI (UID:CTR:TOKEN)"
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-xs font-mono"
              />
              {tapPayload.trim() && (
                <button
                  type="button"
                  onClick={() => {
                    setError(null);
                    setMemberPin('');
                    setStep('pin');
                  }}
                  className="w-full py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-sm font-bold"
                >
                  Continue to Member 4-Digit PIN →
                </button>
              )}
            </div>
          </div>
        ) : (
          /* STEP 2: HAND DEVICE TO MEMBER — MANDATORY 4-DIGIT 2FA PIN KEYPAD */
          <div className="space-y-4">
            <div className="p-3.5 rounded-xl bg-indigo-950/60 border border-indigo-500/40 text-center space-y-1">
              <p className="text-xs font-semibold text-indigo-200 flex items-center justify-center gap-1.5">
                <KeyRound className="w-4 h-4 text-sky-400" /> Hand Terminal to Member
              </p>
              <p className="text-sm font-black text-white">
                Authorize KES {quote.member_total_kes.toLocaleString()} ({quote.points_required.toLocaleString()} pts)
              </p>
              {tapEvent && (
                <p className="text-[11px] font-mono text-slate-400">
                  Card UID: {tapEvent.uid}
                </p>
              )}
            </div>

            {/* 4 Masked PIN Indicator Dots */}
            <div className="flex items-center justify-center gap-4 py-2">
              {[0, 1, 2, 3].map((idx) => (
                <div
                  key={idx}
                  className={`w-11 h-11 rounded-xl border-2 flex items-center justify-center text-2xl font-black transition-all ${
                    idx < memberPin.length
                      ? 'border-emerald-400 bg-emerald-950/50 text-emerald-300'
                      : 'border-slate-700 bg-slate-950 text-slate-600'
                  }`}
                >
                  {idx < memberPin.length ? '●' : ''}
                </div>
              ))}
            </div>

            {/* Large Touch-Friendly 4-Digit Numeric Keypad */}
            <div className="grid grid-cols-3 gap-2.5">
              {PIN_KEYS.map((key) => (
                <button
                  key={key}
                  type="button"
                  disabled={busy}
                  onClick={() => handlePinKey(key)}
                  className={`h-12 rounded-xl font-bold text-lg flex items-center justify-center transition-colors ${
                    key === 'C' || key === '⌫'
                      ? 'bg-slate-800 hover:bg-slate-700 text-slate-300 text-sm'
                      : 'bg-slate-800 hover:bg-slate-700 active:bg-indigo-600 text-white'
                  }`}
                >
                  {key === '⌫' ? <Delete className="w-5 h-5" /> : key}
                </button>
              ))}
            </div>

            <div className="flex gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setMemberPin('');
                  setStep('tap');
                }}
                className="px-3.5 py-3 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-semibold inline-flex items-center gap-1"
              >
                <RotateCcw className="w-3.5 h-3.5" /> Rescan
              </button>
              <button
                type="button"
                disabled={busy || memberPin.length !== 4}
                onClick={handleApproveRedemption}
                className="flex-1 py-3 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white text-sm font-bold inline-flex items-center justify-center gap-2"
              >
                <ShieldCheck className="w-4 h-4" />
                {busy ? 'Authorizing…' : 'Authorize & Settle Bill'}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
