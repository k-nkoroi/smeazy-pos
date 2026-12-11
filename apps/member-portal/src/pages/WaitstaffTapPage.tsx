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
      if (ev.ndefUri) setManualPayload(ev.ndefUri);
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
      <div className="bg-white border border-neutral-200 rounded-xl p-5">
        <div className="flex items-center justify-between gap-2 mb-2">
          <div className="flex items-center gap-2">
            <Nfc className="w-4 h-4 text-neutral-700" />
            <h2 className="text-sm font-semibold text-neutral-900">Waitstaff NFC Redemption</h2>
          </div>
          <span
            className={`px-2.5 py-0.5 rounded-full text-[11px] font-semibold border ${
              nfcCaps.supported && nfcCaps.enabled
                ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                : 'bg-amber-50 text-amber-800 border-amber-200'
            }`}
          >
            NFC: {nfcCaps.driver}
          </span>
        </div>
        <p className="text-xs text-neutral-500">
          Quote a POS order, tap the member&apos;s NTAG 21x card, and confirm with their 4-digit PIN.
        </p>
      </div>

      {error && (
        <div className="p-3.5 rounded-lg bg-red-50 border border-red-200 text-red-800 text-sm flex items-center gap-2">
          <XCircle className="w-4 h-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {approved ? (
        <div className="bg-white border border-emerald-300 rounded-xl p-6 space-y-4">
          <div className="flex items-center gap-3">
            <CheckCircle2 className="w-7 h-7 text-emerald-700" />
            <div>
              <h3 className="text-base font-semibold text-neutral-900">Redemption Approved</h3>
              <p className="text-xs text-neutral-600">
                Member: <strong>{approved.member_name}</strong> · Remaining Balance:{' '}
                <strong>{approved.remaining_points.toLocaleString()} pts</strong>
              </p>
            </div>
          </div>

          <div className="p-4 rounded-lg bg-neutral-50 border border-neutral-200 space-y-1.5 text-sm">
            <p className="text-neutral-500 text-xs">POS Closure Reference</p>
            <p className="text-xl font-mono font-bold text-neutral-900">{approved.receipt_ref}</p>
            {quote && (
              <p className="text-xs text-neutral-600">
                Apply member discount <strong>KES {quote.discount_applied_kes.toFixed(2)}</strong> and tender{' '}
                <strong>KES {quote.member_total_kes.toFixed(2)}</strong> under <strong>Member Points</strong>.
              </p>
            )}
          </div>

          <button
            type="button"
            onClick={resetFlow}
            style={{ backgroundColor: cfg.accentColor }}
            className="w-full py-2.5 rounded-lg hover:opacity-90 text-white font-semibold text-sm"
          >
            Start Next Redemption
          </button>
        </div>
      ) : (
        <>
          <form onSubmit={handleRequestQuote} className="bg-white border border-neutral-200 rounded-xl p-5 space-y-3">
            <h3 className="text-sm font-semibold text-neutral-900">1. Request Member Quote</h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-neutral-600 mb-1">POS Order ID / Ticket #</label>
                <input
                  type="text"
                  required
                  value={posOrderId}
                  onChange={(e) => setPosOrderId(e.target.value)}
                  placeholder="ORD-1042"
                  className="w-full px-3 py-2 rounded-lg bg-white border border-neutral-300 text-neutral-900 text-sm font-mono"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-neutral-600 mb-1">Regular Order Total (KES)</label>
                <input
                  type="number"
                  required
                  min={1}
                  step="0.01"
                  value={regularTotal}
                  onChange={(e) => setRegularTotal(e.target.value)}
                  placeholder="1500"
                  className="w-full px-3 py-2 rounded-lg bg-white border border-neutral-300 text-neutral-900 text-sm font-medium"
                />
              </div>
            </div>
            <button
              type="submit"
              disabled={busy}
              style={{ backgroundColor: cfg.accentColor }}
              className="px-5 py-2 rounded-lg hover:opacity-90 text-white text-xs font-semibold"
            >
              {busy ? 'Calculating...' : 'Calculate Member Total'}
            </button>
          </form>

          {quote && (
            <form onSubmit={handleRedeem} className="bg-white border border-neutral-300 rounded-xl p-5 space-y-4">
              <div className="grid grid-cols-3 gap-3 p-3.5 rounded-lg bg-neutral-50 border border-neutral-200 text-center">
                <div>
                  <p className="text-[11px] text-neutral-500">Member Discount</p>
                  <p className="text-sm font-semibold text-emerald-700">
                    -KES {quote.discount_applied_kes.toLocaleString()}
                  </p>
                </div>
                <div>
                  <p className="text-[11px] text-neutral-500">Member Total</p>
                  <p className="text-sm font-semibold text-neutral-900">
                    KES {quote.member_total_kes.toLocaleString()}
                  </p>
                </div>
                <div>
                  <p className="text-[11px] text-neutral-500">Points Needed</p>
                  <p className="text-sm font-semibold text-neutral-900">
                    {quote.points_required.toLocaleString()} pts
                  </p>
                </div>
              </div>

              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-semibold text-neutral-900">2. Tap Member Card</h3>
                  {scanning && (
                    <button
                      type="button"
                      onClick={() => {
                        cancelNfcOperation();
                        setScanning(false);
                      }}
                      className="text-xs text-red-700 underline"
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
                    className="w-full py-3.5 rounded-lg bg-neutral-50 hover:bg-neutral-100 border border-dashed border-neutral-400 text-neutral-900 font-semibold text-sm flex items-center justify-center gap-2"
                  >
                    <Radio className={`w-4 h-4 ${scanning ? 'animate-ping' : ''}`} />
                    {scanning
                      ? 'Hold card flat against device...'
                      : tapEvent
                        ? `Card Read (UID ${tapEvent.uid}) — Tap Again`
                        : 'Tap Member NTAG 21x Card'}
                  </button>
                )}

                <input
                  type="text"
                  value={manualPayload}
                  onChange={(e) => setManualPayload(e.target.value)}
                  placeholder="NFC tap URI or UID:CTR:TOKEN"
                  className="w-full px-3 py-2 rounded-lg bg-white border border-neutral-300 text-neutral-900 text-xs font-mono"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-neutral-600 mb-1">
                  Member 4-Digit Transaction PIN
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
                  className="w-48 px-3 py-2 rounded-lg bg-white border border-neutral-300 text-neutral-900 text-sm font-mono tracking-widest"
                />
              </div>

              <button
                type="submit"
                disabled={busy || !manualPayload.trim() || memberPin.length !== 4}
                style={{ backgroundColor: cfg.accentColor }}
                className="w-full py-2.5 rounded-lg hover:opacity-90 disabled:opacity-45 text-white font-semibold text-sm inline-flex items-center justify-center gap-2"
              >
                <ShieldCheck className="w-4 h-4" />
                {busy ? 'Verifying & Deducting Points...' : `Approve Redemption (${quote.points_required} pts)`}
              </button>
            </form>
          )}
        </>
      )}
    </div>
  );
}
