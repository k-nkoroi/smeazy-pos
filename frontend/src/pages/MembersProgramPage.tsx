import { useMemo, useState } from 'react';
import {
  CheckCircle2,
  CreditCard,
  LogOut,
  Nfc,
  Radio,
  Search,
  ShieldOff,
  Smartphone,
  UserPlus,
  XCircle,
} from 'lucide-react';
import toast from 'react-hot-toast';
import { Layout } from '../components/shared/Layout';
import {
  cancelNfcOperation,
  clearWaitstaffAwsSession,
  createMembersApiClient,
  detectNfcCapabilities,
  getWaitstaffAwsSession,
  loadMembersProgramConfig,
  readNtag21xCard,
  signInWaitstaffAws,
  writeNtag21xCard,
} from '../lib/membersBridge';
import type {
  MemberProfileSummary,
  NfcCardReadEvent,
  NfcCardWriteResult,
  Ntag21xChipType,
} from '@members-program/index';

export default function MembersProgramPage() {
  const cfg = useMemo(() => loadMembersProgramConfig(), []);
  const nfcCaps = useMemo(() => detectNfcCapabilities(), []);

  const [awsSession, setAwsSession] = useState(() => getWaitstaffAwsSession());
  const [awsEmail, setAwsEmail] = useState('');
  const [awsPassword, setAwsPassword] = useState('');
  const [signingIn, setSigningIn] = useState(false);

  // Member lookup & registration
  const [lookupPhone, setLookupPhone] = useState('2547');
  const [member, setMember] = useState<MemberProfileSummary | null>(null);
  const [regName, setRegName] = useState('');
  const [regPhone, setRegPhone] = useState('2547');
  const [regPin, setRegPin] = useState('');
  const [busy, setBusy] = useState(false);

  // Smartphone NFC read/write state
  const [scannedCard, setScannedCard] = useState<NfcCardReadEvent | null>(null);
  const [manualUid, setManualUid] = useState('');
  const [chipType, setChipType] = useState<Ntag21xChipType>('NTAG215');
  const [cardLabel, setCardLabel] = useState('Club Member Card');
  const [nfcBusy, setNfcBusy] = useState<'idle' | 'reading' | 'writing'>('idle');
  const [lastWrite, setLastWrite] = useState<NfcCardWriteResult | null>(null);
  const [testRead, setTestRead] = useState<NfcCardReadEvent | null>(null);

  async function handleAwsSignIn(e: React.FormEvent) {
    e.preventDefault();
    setSigningIn(true);
    try {
      const s = await signInWaitstaffAws(awsEmail, awsPassword);
      setAwsSession(s);
      setAwsPassword('');
      toast.success('Connected to AWS Members Program');
    } catch (err: any) {
      toast.error(err?.message || 'AWS Cognito sign-in failed');
    } finally {
      setSigningIn(false);
    }
  }

  async function handleLookupMember(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const client = createMembersApiClient();
      const m = await client.lookupMemberByPhone(lookupPhone.trim());
      setMember(m);
      setLastWrite(null);
      toast.success(`Loaded ${m.name} (${m.points_balance.toLocaleString()} pts)`);
    } catch (err: any) {
      setMember(null);
      toast.error(err?.message || 'Member not found');
    } finally {
      setBusy(false);
    }
  }

  async function handleRegisterMember(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const client = createMembersApiClient();
      const created = await client.registerMember({
        name: regName.trim(),
        phone: regPhone.trim(),
        initial_pin: regPin.trim() || undefined,
      });
      setLookupPhone(created.phone);
      const loaded = await client.lookupMemberByPhone(created.phone);
      setMember(loaded);
      setRegName('');
      setRegPin('');
      toast.success(`Registered ${created.name} — ready to provision NTAG 21x card`);
    } catch (err: any) {
      toast.error(err?.message || 'Could not register member');
    } finally {
      setBusy(false);
    }
  }

  async function handleScanBlankCard() {
    setNfcBusy('reading');
    setLastWrite(null);
    try {
      const ev = await readNtag21xCard({ timeoutMs: 30_000 });
      setScannedCard(ev);
      setManualUid(ev.uid);
      if (ev.chipType) setChipType(ev.chipType);
      toast.success(`Detected ${ev.chipType || 'NTAG 21x'} card · UID ${ev.uid}`);
    } catch (err: any) {
      toast.error(err?.message || 'Could not read NTAG 21x card');
    } finally {
      setNfcBusy('idle');
    }
  }

  async function handleProvisionAndWrite() {
    if (!member) {
      toast.error('Look up or register a member first');
      return;
    }
    const uid = (scannedCard?.uid || manualUid).trim();
    if (!uid) {
      toast.error('Tap an NTAG 21x card (or enter UID) first');
      return;
    }

    setBusy(true);
    try {
      const client = createMembersApiClient();
      const provisioned = await client.provisionCard({
        member_id: member.member_id,
        card_uid: uid,
        chip_type: chipType,
        originality_sig_hex: scannedCard?.originalitySigHex,
        label: cardLabel.trim() || `${chipType} Member Card`,
      });

      if (nfcCaps.supported && nfcCaps.enabled) {
        setBusy(false);
        setNfcBusy('writing');
        toast('Hold the NTAG 21x card flat against the back of this smartphone to write…', { icon: '📱' });
        const writeRes = await writeNtag21xCard(provisioned.write_plan, { timeoutMs: 45_000 });
        setLastWrite(writeRes);
        toast.success(writeRes.message);
      } else {
        setLastWrite({
          driver: 'manual',
          ok: true,
          uid: provisioned.card_uid,
          chipType: provisioned.chip_type,
          verifiedUri: provisioned.write_plan.ndefUri,
          hardwareMirrorLocked: false,
          message: 'Card bound in DynamoDB. Open SMEazy POS on an NFC Android smartphone to write the card.',
        });
        toast.success('Card bound in AWS DynamoDB (use NFC Android phone to write chip)');
      }

      // Refresh member card list
      const refreshed = await client.lookupMemberByPhone(member.phone);
      setMember(refreshed);
    } catch (err: any) {
      toast.error(err?.message || 'Provisioning failed');
    } finally {
      setBusy(false);
      setNfcBusy('idle');
    }
  }

  async function handleTestReadCard() {
    setNfcBusy('reading');
    try {
      const ev = await readNtag21xCard({ timeoutMs: 30_000 });
      setTestRead(ev);
      toast.success(`Read UID ${ev.uid}${ev.hardwareCounter != null ? ` · Ctr #${ev.hardwareCounter}` : ''}`);
    } catch (err: any) {
      toast.error(err?.message || 'NFC read failed');
    } finally {
      setNfcBusy('idle');
    }
  }

  async function handleRevokeCard(uid: string) {
    if (!confirm(`Revoke NTAG 21x card ${uid}? It will immediately stop working at POS.`)) return;
    setBusy(true);
    try {
      const client = createMembersApiClient();
      await client.revokeCard({ card_uid: uid, reason: 'Revoked via SMEazy POS front desk' });
      toast.success(`Card ${uid} revoked`);
      if (member) {
        setMember(await client.lookupMemberByPhone(member.phone));
      }
    } catch (err: any) {
      toast.error(err?.message || 'Revoke failed');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Layout>
      <div className="p-4 sm:p-6 max-w-6xl mx-auto space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-2xl font-bold text-white flex items-center gap-2">
              <Nfc className="w-6 h-6 text-indigo-400" /> Members &amp; Smartphone NFC Cards
            </h1>
            <p className="text-xs text-slate-400 mt-1">
              Datastream 2 (AWS Serverless · NTAG 213/215/216) · Bridge Mode:{' '}
              <span className="font-mono text-indigo-300">{cfg.bridgeMode}</span>
            </p>
          </div>

          <div className="flex items-center gap-2">
            <span
              className={`px-3 py-1.5 rounded-full text-xs font-semibold flex items-center gap-1.5 ${
                nfcCaps.supported && nfcCaps.enabled
                  ? 'bg-emerald-950 text-emerald-300 border border-emerald-700/60'
                  : 'bg-amber-950 text-amber-300 border border-amber-700/60'
              }`}
            >
              <Smartphone className="w-3.5 h-3.5" />
              {nfcCaps.driver === 'android-tauri'
                ? 'Android Native NFC (Read + Hardware Write/Lock)'
                : nfcCaps.driver === 'web-nfc'
                  ? 'Web NFC (Read + NDEF Write)'
                  : 'No Built-in NFC (Desktop Mode)'}
            </span>
            {awsSession && (
              <button
                type="button"
                onClick={() => {
                  clearWaitstaffAwsSession();
                  setAwsSession(null);
                  setMember(null);
                }}
                className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs inline-flex items-center gap-1.5"
              >
                <LogOut className="w-3.5 h-3.5" /> Disconnect AWS
              </button>
            )}
          </div>
        </div>

        {!awsSession ? (
          <form
            onSubmit={handleAwsSignIn}
            className="max-w-md bg-slate-900 border border-slate-800 rounded-2xl p-6 space-y-4"
          >
            <div>
              <h2 className="text-base font-bold text-white">Connect Waitstaff AWS Account</h2>
              <p className="text-xs text-slate-400 mt-1">
                Sign in with your Cognito <code className="font-mono">Waitstaff</code> account to register members and provision NTAG 21x cards.
              </p>
            </div>
            <div>
              <label className="block text-xs text-slate-300 mb-1">Cognito Waitstaff Email</label>
              <input
                type="email"
                required
                value={awsEmail}
                onChange={(e) => setAwsEmail(e.target.value)}
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-sm"
              />
            </div>
            <div>
              <label className="block text-xs text-slate-300 mb-1">Password</label>
              <input
                type="password"
                required
                value={awsPassword}
                onChange={(e) => setAwsPassword(e.target.value)}
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-sm"
              />
            </div>
            <button
              type="submit"
              disabled={signingIn}
              className="w-full py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-sm font-bold"
            >
              {signingIn ? 'Signing in…' : 'Sign In to Members Cloud'}
            </button>
          </form>
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            {/* Left Column: Lookup / Register Member */}
            <div className="space-y-6">
              <form
                onSubmit={handleLookupMember}
                className="bg-slate-900 border border-slate-800 rounded-2xl p-5 space-y-3"
              >
                <h2 className="text-sm font-bold text-white flex items-center gap-2">
                  <Search className="w-4 h-4 text-indigo-400" /> Lookup Existing Member
                </h2>
                <div className="flex gap-2">
                  <input
                    type="tel"
                    required
                    value={lookupPhone}
                    onChange={(e) => setLookupPhone(e.target.value)}
                    placeholder="254712345678"
                    className="flex-1 px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-sm font-mono"
                  />
                  <button
                    type="submit"
                    disabled={busy}
                    className="px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-bold"
                  >
                    Find
                  </button>
                </div>
              </form>

              <form
                onSubmit={handleRegisterMember}
                className="bg-slate-900 border border-slate-800 rounded-2xl p-5 space-y-3"
              >
                <h2 className="text-sm font-bold text-white flex items-center gap-2">
                  <UserPlus className="w-4 h-4 text-emerald-400" /> Enroll New Member
                </h2>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <input
                    type="text"
                    required
                    value={regName}
                    onChange={(e) => setRegName(e.target.value)}
                    placeholder="Full Name"
                    className="px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-sm"
                  />
                  <input
                    type="tel"
                    required
                    value={regPhone}
                    onChange={(e) => setRegPhone(e.target.value)}
                    placeholder="2547XXXXXXXX"
                    className="px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-sm font-mono"
                  />
                </div>
                <input
                  type="password"
                  inputMode="numeric"
                  value={regPin}
                  onChange={(e) => setRegPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
                  placeholder="Optional 4–6 digit redemption PIN"
                  className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-sm font-mono"
                />
                <button
                  type="submit"
                  disabled={busy}
                  className="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold"
                >
                  Register Member
                </button>
              </form>

              {member && (
                <div className="bg-slate-900 border border-indigo-500/40 rounded-2xl p-5 space-y-3">
                  <div className="flex items-start justify-between">
                    <div>
                      <p className="text-base font-bold text-white">{member.name}</p>
                      <p className="text-xs font-mono text-slate-400">{member.phone}</p>
                    </div>
                    <div className="text-right">
                      <p className="text-lg font-black text-indigo-300">
                        {member.points_balance.toLocaleString()} pts
                      </p>
                      <span className="text-[11px] text-slate-400">{member.status}</span>
                    </div>
                  </div>
                  <div className="space-y-2 pt-2 border-t border-slate-800">
                    <p className="text-xs font-semibold text-slate-300">Bound NTAG 21x Cards</p>
                    {member.cards.length === 0 ? (
                      <p className="text-xs text-slate-500">No cards provisioned yet.</p>
                    ) : (
                      member.cards.map((c) => (
                        <div
                          key={c.card_uid}
                          className="flex items-center justify-between p-2.5 rounded-lg bg-slate-950 border border-slate-800"
                        >
                          <div>
                            <p className="text-xs font-semibold text-white">
                              {c.label || c.chip_type} ({c.chip_type})
                            </p>
                            <p className="text-[11px] font-mono text-slate-400">
                              {c.card_uid} · Ctr #{c.last_ctr} · {c.status}
                            </p>
                          </div>
                          {c.status === 'ACTIVE' && (
                            <button
                              type="button"
                              onClick={() => handleRevokeCard(c.card_uid)}
                              className="px-2.5 py-1 rounded bg-rose-950 hover:bg-rose-900 text-rose-200 text-[11px] font-semibold inline-flex items-center gap-1"
                            >
                              <ShieldOff className="w-3 h-3" /> Revoke
                            </button>
                          )}
                        </div>
                      ))
                    )}
                  </div>
                </div>
              )}
            </div>

            {/* Right Column: Built-In Smartphone NFC Provisioner & Card Reader */}
            <div className="space-y-6">
              <div className="bg-slate-900 border border-slate-800 rounded-2xl p-5 space-y-4">
                <div className="flex items-center justify-between">
                  <h2 className="text-sm font-bold text-white flex items-center gap-2">
                    <CreditCard className="w-4 h-4 text-sky-400" /> Smartphone NTAG 21x Card Provisioner
                  </h2>
                  {nfcBusy !== 'idle' && (
                    <button
                      type="button"
                      onClick={() => {
                        cancelNfcOperation();
                        setNfcBusy('idle');
                      }}
                      className="text-xs text-rose-300 underline inline-flex items-center gap-1"
                    >
                      <XCircle className="w-3.5 h-3.5" /> Cancel NFC
                    </button>
                  )}
                </div>

                <p className="text-xs text-slate-400">
                  Use this smartphone&apos;s built-in NFC antenna to read a blank NTAG 213/215/216 card, register it in AWS DynamoDB, and write the hardware UID+Counter mirror &amp; 32-bit PWD lock — no ACR122U required.
                </p>

                {nfcCaps.supported && nfcCaps.enabled && (
                  <button
                    type="button"
                    onClick={handleScanBlankCard}
                    disabled={nfcBusy !== 'idle'}
                    className="w-full py-3.5 rounded-xl bg-sky-600/20 hover:bg-sky-600/30 border-2 border-dashed border-sky-400 text-sky-200 font-bold text-xs flex items-center justify-center gap-2"
                  >
                    <Radio className={`w-4 h-4 ${nfcBusy === 'reading' ? 'animate-ping' : ''}`} />
                    {nfcBusy === 'reading'
                      ? 'Hold NTAG 21x card against back of phone…'
                      : 'Step 1: Tap Blank NTAG 21x Card to Read UID & Chip'}
                  </button>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs text-slate-400 mb-1">Card 7-Byte UID</label>
                    <input
                      type="text"
                      value={manualUid}
                      onChange={(e) => setManualUid(e.target.value.toUpperCase())}
                      placeholder="04A1B2C3D4E5F6"
                      className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-xs font-mono"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-slate-400 mb-1">NTAG 21x Chip</label>
                    <select
                      value={chipType}
                      onChange={(e) => setChipType(e.target.value as Ntag21xChipType)}
                      className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-xs"
                    >
                      <option value="NTAG213">NTAG 213 (144 bytes)</option>
                      <option value="NTAG215">NTAG 215 (504 bytes)</option>
                      <option value="NTAG216">NTAG 216 (888 bytes)</option>
                    </select>
                  </div>
                </div>

                <div>
                  <label className="block text-xs text-slate-400 mb-1">Card Label</label>
                  <input
                    type="text"
                    value={cardLabel}
                    onChange={(e) => setCardLabel(e.target.value)}
                    className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-xs"
                  />
                </div>

                {scannedCard?.originalitySigHex && (
                  <p className="text-[11px] font-mono text-emerald-300 truncate">
                    NXP ECC Signature captured: {scannedCard.originalitySigHex.slice(0, 24)}…
                  </p>
                )}

                <button
                  type="button"
                  onClick={handleProvisionAndWrite}
                  disabled={!member || !manualUid.trim() || busy || nfcBusy !== 'idle'}
                  className="w-full py-3 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 text-white text-xs font-bold"
                >
                  {nfcBusy === 'writing'
                    ? 'Hold Card Flat on Smartphone — Writing & Locking…'
                    : busy
                      ? 'Provisioning in AWS…'
                      : 'Step 2: Bind to Member & Write Card via Smartphone NFC'}
                </button>

                {lastWrite && (
                  <div className="p-3.5 rounded-xl bg-emerald-950/60 border border-emerald-700/60 text-xs text-emerald-200 space-y-1">
                    <p className="font-bold flex items-center gap-1.5">
                      <CheckCircle2 className="w-4 h-4 text-emerald-400" /> {lastWrite.message}
                    </p>
                    <p className="font-mono text-[11px]">
                      UID: {lastWrite.uid} · Chip: {lastWrite.chipType} · Hardware Lock:{' '}
                      {lastWrite.hardwareMirrorLocked ? 'ACTIVE' : 'Web NFC NDEF Only'}
                    </p>
                  </div>
                )}
              </div>

              {/* Quick Card Diagnostic Reader */}
              <div className="bg-slate-900 border border-slate-800 rounded-2xl p-5 space-y-3">
                <h2 className="text-sm font-bold text-white">Test Read Any NTAG 21x Card</h2>
                <button
                  type="button"
                  onClick={handleTestReadCard}
                  disabled={!nfcCaps.supported || !nfcCaps.enabled || nfcBusy !== 'idle'}
                  className="px-4 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-white text-xs font-semibold"
                >
                  Tap Card to Inspect Counter &amp; NDEF Mirror
                </button>
                {testRead && (
                  <div className="p-3 rounded-xl bg-slate-950 border border-slate-800 text-xs font-mono space-y-1 text-slate-300">
                    <div>UID: {testRead.uid} ({testRead.chipType || 'Unknown chip'})</div>
                    <div>Hardware Counter: {testRead.hardwareCounter ?? 'N/A'}</div>
                    <div className="break-all">NDEF URI: {testRead.ndefUri || '(blank)'}</div>
                    {testRead.parsedTap && (
                      <div className="text-emerald-400">
                        Parsed Mirror OK · Ctr #{testRead.parsedTap.ctr} · Token {testRead.parsedTap.cardToken.slice(0, 8)}…
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    </Layout>
  );
}
