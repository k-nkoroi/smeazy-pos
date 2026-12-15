import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Delete,
  KeyRound,
  Nfc,
  Radio,
  RotateCcw,
  ShieldCheck,
  Usb,
  X,
} from 'lucide-react';
import toast from 'react-hot-toast';
import {
  cancelNfcOperation,
  createMembersApiClient,
  createPosLoyaltyAdapter,
  detectNfcCapabilities,
  getPn532ReaderStatus,
  getWaitstaffAwsSession,
  hasAutoPosStaffAuth,
  isDesktopTauriRuntime,
  readMemberCard,
  signInWaitstaffAws,
  type Pn532ReaderStatus,
} from '../../lib/membersBridge';
import type {
  ActiveOrderSnapshot,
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
  const [pn532Status, setPn532Status] = useState<Pn532ReaderStatus | null>(null);
  const nfcCaps = useMemo(() => detectNfcCapabilities(pn532Status), [pn532Status]);
  const [awsSession, setAwsSession] = useState(() => getWaitstaffAwsSession());
  const isAuthorized = hasAutoPosStaffAuth() || Boolean(awsSession);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');

  const [activeOrder, setActiveOrder] = useState<ActiveOrderSnapshot | null>(null);
  const [quote, setQuote] = useState<PosQuoteResponse | null>(null);
  const [regularKes, setRegularKes] = useState<number>(0);

  // Streamlined 1FA flow:
  // 'tap' -> read card & verify balance ->
  //   - insufficient points -> 'insufficient' (no charge, clear shortfall + switch payment method)
  //   - sufficient points + 1FA (default) -> auto-charge & close order -> 'done'
  //   - sufficient points + optional 2FA enabled on server -> 'pin' -> 'done'
  const [step, setStep] = useState<'tap' | 'charging' | 'insufficient' | 'pin' | 'done'>('tap');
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
    if (isDesktopTauriRuntime()) {
      getPn532ReaderStatus().then(setPn532Status).catch(() => {});
    }
    return () => cancelNfcOperation();
  }, []);

  async function loadInitialQuote() {
    setError(null);
    setBusy(true);
    try {
      const adapter = createPosLoyaltyAdapter();
      const active = await adapter.getActiveOrder(orderId);
      setActiveOrder(active);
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
      loadInitialQuote();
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

  async function executeRedemption(
    verifiedQuote: PosQuoteResponse,
    cardInfo: {
      tapEvent?: NfcCardReadEvent | null;
      payload?: string;
      pin?: string;
    },
  ) {
    setBusy(true);
    setError(null);
    try {
      const ev = cardInfo.tapEvent ?? tapEvent;
      const isM1 = ev?.chipType === 'MIFARE_CLASSIC_1K' && Boolean(ev?.block4TokenHex);
      const rawPayload = (
        (isM1 ? ev?.mifareTapPayload : ev?.ndefUri) ||
        cardInfo.payload ||
        tapPayload
      ).trim();

      const client = createMembersApiClient();
      const redeemed = await client.redeemPosPoints({
        quote_id: verifiedQuote.quote_id,
        pos_order_id: orderId,
        idempotency_key: idempotencyKey,
        nfc_tap_payload: rawPayload || undefined,
        card_uid: isM1 ? ev?.uid : undefined,
        block4_token_hex: isM1 ? ev?.block4TokenHex ?? undefined : undefined,
        hardware_uid: ev?.uid,
        hardware_ctr: ev?.hardwareCounter,
        member_pin: cardInfo.pin || undefined,
      });
      setApproved(redeemed);

      const adapter = createPosLoyaltyAdapter((instruction) => {
        setManualBridge(instruction);
      });
      const res = await adapter.applyMemberDiscountAndTender({
        orderId,
        discountKes: verifiedQuote.discount_applied_kes,
        paidViaPointsKes: verifiedQuote.member_total_kes,
        externalReceiptRef: redeemed.receipt_ref,
      });

      setStep('done');
      if (res.closed) {
        toast.success(`Bill settled via Member Points (${redeemed.receipt_ref})`);
        onOrderClosed();
      }
    } catch (err: any) {
      const code = err?.code || err?.body?.code;
      if (code === 'INSUFFICIENT_POINTS') {
        const body = err?.body ?? {};
        setQuote((prev) =>
          prev
            ? {
                ...prev,
                member_name: body.member_name ?? prev.member_name,
                member_points_balance:
                  typeof body.available_points === 'number'
                    ? body.available_points
                    : prev.member_points_balance,
                points_required:
                  typeof body.required_points === 'number'
                    ? body.required_points
                    : prev.points_required,
                points_shortfall:
                  typeof body.shortfall_points === 'number'
                    ? body.shortfall_points
                    : prev.points_shortfall,
                sufficient_points: false,
              }
            : prev,
        );
        setStep('insufficient');
        return;
      }
      const msg = err?.response?.data?.error?.message || err?.message || 'Redemption declined';
      setError(msg);
      if (msg.toLowerCase().includes('pin')) {
        setMemberPin('');
        setStep('pin');
      } else {
        setStep('tap');
      }
    } finally {
      setBusy(false);
    }
  }

  async function verifyTappedCardAndProceed(ev: NfcCardReadEvent | null, manualPayload?: string) {
    if (!activeOrder) return;
    setError(null);
    setBusy(true);
    try {
      const isM1 = ev?.chipType === 'MIFARE_CLASSIC_1K' && Boolean(ev?.block4TokenHex);
      const rawPayload = (
        (isM1 ? ev?.mifareTapPayload : ev?.ndefUri) ||
        manualPayload ||
        tapPayload
      ).trim();

      if (!rawPayload && !isM1) {
        setError('This RFID card appears blank/unprovisioned. Provision it in the Members Area first.');
        setStep('tap');
        return;
      }

      const client = createMembersApiClient();
      const verifiedQuote = await client.requestPosQuote({
        pos_order_id: activeOrder.orderId,
        regular_total_kes: activeOrder.totalKes,
        line_items: activeOrder.items.map((it) => ({
          sku: it.sku,
          qty: it.qty,
          price_kes: it.priceKes,
        })),
        card_uid: isM1 ? ev?.uid : undefined,
        block4_token_hex: isM1 ? ev?.block4TokenHex ?? undefined : undefined,
        nfc_tap_payload: rawPayload || undefined,
        hardware_uid: ev?.uid,
        hardware_ctr: ev?.hardwareCounter,
      });

      setQuote(verifiedQuote);

      // Insufficient points -> DO NOT CHARGE! Display exact balance, required points & shortfall
      if (verifiedQuote.sufficient_points === false) {
        setStep('insufficient');
        return;
      }

      // Optional 2FA gate (only when server explicitly enables REQUIRE_MEMBER_PIN=true)
      if (verifiedQuote.require_member_pin) {
        setMemberPin('');
        setStep('pin');
        toast.success(`Card verified (${verifiedQuote.member_name || 'Member'}) — enter 4-digit PIN.`);
        return;
      }

      // 1FA Card-Only Mode (default): automatically deduct points & close order!
      setStep('charging');
      await executeRedemption(verifiedQuote, { tapEvent: ev, payload: rawPayload });
    } catch (err: any) {
      setError(err?.message || 'Card authentication failed');
      setStep('tap');
    } finally {
      setBusy(false);
    }
  }

  async function handleTapCard() {
    setError(null);
    setScanning(true);
    try {
      const ev = await readMemberCard({ timeoutMs: 25_000 });
      setTapEvent(ev);
      if (ev.chipType === 'MIFARE_CLASSIC_1K') {
        if (ev.isBlank || !ev.block4TokenHex) {
          setError(
            `MIFARE Classic card ${ev.uid} is blank/unprovisioned (Block 4 empty). Provision it in Members Area first.`,
          );
          return;
        }
        const compact = ev.mifareTapPayload || `M1:${ev.uid}:${ev.block4TokenHex}`;
        setTapPayload(compact);
        setScanning(false);
        await verifyTappedCardAndProceed(ev, compact);
        return;
      }

      if (ev.ndefUri) {
        setTapPayload(ev.ndefUri);
        setScanning(false);
        await verifyTappedCardAndProceed(ev, ev.ndefUri);
      } else {
        setError('This NTAG 21x card is blank/unprovisioned. Provision it in the Members Area first.');
      }
    } catch (err: any) {
      setError(err?.message || 'RFID card read failed');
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

  async function handleApprovePinRedemption() {
    if (!quote) return;
    if (memberPin.length !== 4) {
      setError('Member must enter their 4-digit PIN to authorize payment');
      return;
    }
    await executeRedemption(quote, { pin: memberPin });
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4">
      <div className="w-full max-w-md bg-slate-900 border border-indigo-500/40 rounded-2xl p-5 space-y-4 shadow-2xl">
        <div className="flex items-center justify-between">
          <h3 className="text-base font-bold text-white flex items-center gap-2">
            <Nfc className="w-5 h-5 text-indigo-400" />
            {step === 'pin'
              ? 'Member PIN Verification'
              : step === 'insufficient'
                ? 'Insufficient Member Points'
                : 'Settle with Member Points'}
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

        {/* Reader Status Indicator */}
        {isAuthorized && (
          <div className="flex items-center justify-between text-[11px] px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800">
            <span className="flex items-center gap-1.5 text-slate-300">
              <Usb className="w-3.5 h-3.5 text-indigo-400" />
              {nfcCaps.driver === 'pn532-serial'
                ? nfcCaps.enabled
                  ? `USB PN532 Ready (${nfcCaps.port})`
                  : 'USB PN532 Not Detected'
                : nfcCaps.driver === 'android-tauri'
                  ? 'Android NFC Ready'
                  : nfcCaps.driver === 'web-nfc'
                    ? 'Web NFC Ready'
                    : 'Manual Tap Mode'}
            </span>
            <span className="text-emerald-400 font-semibold">
              {quote?.require_member_pin ? '2FA PIN Mode' : '1FA Tap-to-Pay'}
            </span>
          </div>
        )}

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
                <CheckCircle2 className="w-4 h-4" /> Paid — {approved.member_name}
              </p>
              <p className="text-lg font-mono font-black text-white">{approved.receipt_ref}</p>
              {approved.points_deducted != null && (
                <p className="text-xs text-emerald-200">
                  Points Deducted: <strong>{approved.points_deducted.toLocaleString()} pts</strong>
                  {approved.discount_applied_kes ? ` (Saved KES ${approved.discount_applied_kes.toLocaleString()})` : ''}
                </p>
              )}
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
        ) : step === 'insufficient' && quote ? (
          <div className="space-y-4">
            <div className="p-4 rounded-xl bg-amber-950/70 border border-amber-500/60 space-y-2.5">
              <p className="text-sm font-bold text-amber-300 flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                Not Enough Points — Account Was Not Charged
              </p>
              <p className="text-xs text-slate-200">
                Member: <strong>{quote.member_name || 'Registered Member'}</strong>
              </p>
              <div className="grid grid-cols-3 gap-2 pt-1 text-center">
                <div className="p-2 rounded-lg bg-slate-950/80 border border-slate-800">
                  <p className="text-[10px] text-slate-400">Current Balance</p>
                  <p className="text-sm font-black text-white">
                    {(quote.member_points_balance ?? 0).toLocaleString()} pts
                  </p>
                </div>
                <div className="p-2 rounded-lg bg-slate-950/80 border border-slate-800">
                  <p className="text-[10px] text-slate-400">Required</p>
                  <p className="text-sm font-black text-indigo-300">
                    {quote.points_required.toLocaleString()} pts
                  </p>
                </div>
                <div className="p-2 rounded-lg bg-rose-950/80 border border-rose-700/60">
                  <p className="text-[10px] text-rose-300">Shortfall</p>
                  <p className="text-sm font-black text-rose-300">
                    {(
                      quote.points_shortfall ??
                      Math.max(0, quote.points_required - (quote.member_points_balance ?? 0))
                    ).toLocaleString()}{' '}
                    pts
                  </p>
                </div>
              </div>
              <p className="text-[11px] text-amber-200/90">
                Please ask the member to top up via M-Pesa or settle this bill using Cash or M-Pesa.
              </p>
            </div>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => {
                  setTapEvent(null);
                  setTapPayload('');
                  setStep('tap');
                }}
                className="px-3.5 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold inline-flex items-center gap-1"
              >
                <RotateCcw className="w-3.5 h-3.5" /> Tap Different Card
              </button>
              <button
                type="button"
                onClick={() => {
                  cancelNfcOperation();
                  onClose();
                }}
                className="flex-1 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-bold"
              >
                Switch Payment Method (Cash / M-Pesa)
              </button>
            </div>
          </div>
        ) : step === 'charging' && quote ? (
          <div className="py-6 text-center space-y-2">
            <Radio className="w-8 h-8 text-emerald-400 animate-pulse mx-auto" />
            <p className="text-sm font-bold text-white">
              Charging {quote.points_required.toLocaleString()} pts from {quote.member_name || 'Member'}…
            </p>
            <p className="text-xs text-slate-400">
              Current balance: {(quote.member_points_balance ?? 0).toLocaleString()} pts · Closing order under Member Points
            </p>
          </div>
        ) : !quote ? (
          <p className="text-xs text-slate-400 py-6 text-center">Calculating Member discounted total…</p>
        ) : step === 'tap' ? (
          /* 1FA CARD-TAP SCREEN */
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
                disabled={scanning || busy}
                className="w-full py-5 rounded-xl bg-indigo-600/20 hover:bg-indigo-600/30 border-2 border-dashed border-indigo-400 text-indigo-200 font-bold text-sm flex flex-col items-center justify-center gap-2"
              >
                <Radio className={`w-7 h-7 ${scanning ? 'animate-ping text-emerald-400' : 'text-indigo-300'}`} />
                <span>
                  {scanning
                    ? nfcCaps.driver === 'pn532-serial'
                      ? `Place Member Card Flat on USB Reader (${nfcCaps.port})…`
                      : 'Hold Member Card Against Terminal…'
                    : 'Tap Member Card to Pay'}
                </span>
              </button>
            ) : (
              <div className="text-xs text-amber-300 bg-amber-950/50 border border-amber-700/50 rounded-xl p-3 flex items-center justify-between gap-2">
                <span>
                  {nfcCaps.reason || 'Connect USB PN532 reader (CH340) or paste card payload below.'}
                </span>
                {isDesktopTauriRuntime() && (
                  <button
                    type="button"
                    onClick={() => getPn532ReaderStatus().then(setPn532Status)}
                    className="px-2.5 py-1 rounded-lg bg-amber-900/80 hover:bg-amber-800 text-amber-100 font-semibold shrink-0"
                  >
                    Detect USB
                  </button>
                )}
              </div>
            )}

            <div className="space-y-2">
              <input
                type="text"
                value={tapPayload}
                onChange={(e) => setTapPayload(e.target.value)}
                placeholder="Or paste card payload (M1:UID:TOKEN or NTAG URI)"
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-xs font-mono"
              />
              {tapPayload.trim() && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => verifyTappedCardAndProceed(null, tapPayload)}
                  className="w-full py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white text-sm font-bold"
                >
                  {busy ? 'Verifying & Charging…' : 'Verify Card & Charge Points'}
                </button>
              )}
            </div>
          </div>
        ) : (
          /* OPTIONAL 2FA PIN KEYPAD (only shown if server sets REQUIRE_MEMBER_PIN=true) */
          <div className="space-y-4">
            <div className="p-3.5 rounded-xl bg-indigo-950/60 border border-indigo-500/40 text-center space-y-1">
              <p className="text-xs font-semibold text-indigo-200 flex items-center justify-center gap-1.5">
                <KeyRound className="w-4 h-4 text-sky-400" /> Hand Terminal to {quote.member_name || 'Member'}
              </p>
              <p className="text-sm font-black text-white">
                Authorize KES {quote.member_total_kes.toLocaleString()} ({quote.points_required.toLocaleString()} pts)
              </p>
              {quote.member_points_balance != null && (
                <p className="text-[11px] text-emerald-300">
                  Available Balance: {quote.member_points_balance.toLocaleString()} pts
                </p>
              )}
            </div>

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
                onClick={handleApprovePinRedemption}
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
