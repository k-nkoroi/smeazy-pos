import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowDownLeft,
  ArrowUpRight,
  Banknote,
  CheckCircle2,
  Cloud,
  CloudOff,
  CreditCard,
  KeyRound,
  LogOut,
  Nfc,
  Percent,
  Radio,
  RefreshCw,
  Search,
  ShieldCheck,
  ShieldOff,
  Smartphone,
  Usb,
  UserPlus,
  Users,
  XCircle,
} from 'lucide-react';
import toast from 'react-hot-toast';
import { Layout } from '../components/shared/Layout';
import {
  cancelNfcOperation,
  clearWaitstaffAwsSession,
  createMembersApiClient,
  detectNfcCapabilities,
  getLoggedInPosStaffIdentity,
  getPn532PortOverride,
  getPn532ReaderStatus,
  getWaitstaffAwsSession,
  hasAutoPosStaffAuth,
  hasMembersCloudAuth,
  hydrateMembersConfigFromServer,
  isDesktopTauriRuntime,
  loadMembersProgramConfig,
  provisionMifareCardBlock4,
  readMemberCard,
  saveMembersRuntimeConfig,
  setPn532PortOverride,
  signInWaitstaffAws,
  writeNtag21xCard,
  type MemberCardChipType,
  type MembersBridgeMode,
  type MembersCloudProvider,
  type Pn532ReaderStatus,
} from '../lib/membersBridge';
import { authApi } from '../lib/api';
import type {
  ManualPaymentMethod,
  ManualTopUpRequestDto,
  MemberLedgerEntry,
  MemberProfileSummary,
  MemberRegistrationRequestSummary,
  MembersProgramSettingsDto,
  NfcCardReadEvent,
  NfcCardWriteResult,
} from '@members-program/index';

type TabId = 'members' | 'topups' | 'cards' | 'discounts' | 'setup';

interface OfflineQueuedTopUp {
  idempotency_key: string;
  member_id: string;
  member_name: string;
  member_phone: string;
  payment_method: ManualPaymentMethod;
  amount_kes: number;
  payment_reference?: string;
  notes?: string;
  queued_at: string;
}

const OFFLINE_TOPUP_QUEUE_KEY = 'smeazy_offline_manual_topups_v1';

function readOfflineTopUpQueue(): OfflineQueuedTopUp[] {
  try {
    const raw = localStorage.getItem(OFFLINE_TOPUP_QUEUE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeOfflineTopUpQueue(items: OfflineQueuedTopUp[]) {
  try {
    localStorage.setItem(OFFLINE_TOPUP_QUEUE_KEY, JSON.stringify(items));
  } catch {
    // Ignore storage quota issues
  }
}

function formatPaymentMethodLabel(method?: string): string {
  switch ((method || '').toUpperCase()) {
    case 'CASH':
      return 'Cash';
    case 'MPESA_MANUAL':
      return 'Manual M-Pesa';
    case 'MPESA_STK':
      return 'M-Pesa STK';
    default:
      return method || '';
  }
}

export default function MembersProgramPage() {
  const [pn532Status, setPn532Status] = useState<Pn532ReaderStatus | null>(null);
  const [pn532PortInput, setPn532PortInput] = useState<string>(() => getPn532PortOverride() ?? '');
  const [checkingReader, setCheckingReader] = useState(false);
  const nfcCaps = useMemo(() => detectNfcCapabilities(pn532Status), [pn532Status]);
  const [cfg, setCfg] = useState(() => loadMembersProgramConfig());
  const [awsSession, setAwsSession] = useState(() => getWaitstaffAwsSession());
  const [activeTab, setActiveTab] = useState<TabId>(() =>
    loadMembersProgramConfig().enabled ? 'members' : 'setup',
  );

  // Setup & Cloud Config form state
  const [setupEnabled, setSetupEnabled] = useState(cfg.enabled);
  const [setupProvider, setSetupProvider] = useState<MembersCloudProvider>(cfg.provider);
  const [setupSupaUrl, setSetupSupaUrl] = useState(cfg.supabaseUrl ?? '');
  const [setupSupaAnon, setSetupSupaAnon] = useState(cfg.supabaseAnonKey ?? '');
  const [setupStaffBridgeKey, setSetupStaffBridgeKey] = useState(cfg.posStaffApiKey ?? '');
  const [setupAwsApi, setSetupAwsApi] = useState(cfg.provider === 'aws' ? cfg.awsApiBaseUrl : '');
  const [setupBridge, setSetupBridge] = useState<MembersBridgeMode>(
    cfg.bridgeMode === 'MANUAL_BRIDGE' && !cfg.enabled ? 'PROGRAMMATIC' : cfg.bridgeMode,
  );
  const [syncingStaff, setSyncingStaff] = useState(false);

  const posStaff = getLoggedInPosStaffIdentity();
  const autoAuthorized = Boolean(cfg.enabled && cfg.posStaffApiKey && posStaff);
  const isCloudAuthorized = autoAuthorized || Boolean(awsSession);

  // Waitstaff sign-in state
  const [staffEmail, setStaffEmail] = useState('');
  const [staffPassword, setStaffPassword] = useState('');
  const [signingIn, setSigningIn] = useState(false);

  // Members Directory, Pending Website Applications & Selected Member
  const [directory, setDirectory] = useState<MemberProfileSummary[]>([]);
  const [pendingRequests, setPendingRequests] = useState<MemberRegistrationRequestSummary[]>([]);
  const [loadingRequests, setLoadingRequests] = useState(false);
  const [reviewBusyId, setReviewBusyId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [loadingDirectory, setLoadingDirectory] = useState(false);
  const [selectedMember, setSelectedMember] = useState<MemberProfileSummary | null>(null);
  const [memberLedger, setMemberLedger] = useState<MemberLedgerEntry[]>([]);
  const [loadingLedger, setLoadingLedger] = useState(false);

  // Enrollment (requires mandatory 4-digit 2FA PIN)
  const [regName, setRegName] = useState('');
  const [regPhone, setRegPhone] = useState('2547');
  const [regPin, setRegPin] = useState('');
  const [resetPinValue, setResetPinValue] = useState('');
  const [busy, setBusy] = useState(false);

  // NFC / RFID Card Provisioning state (defaults to MIFARE Classic 1K on desktop USB PN532, NTAG215 on mobile)
  const [scannedCard, setScannedCard] = useState<NfcCardReadEvent | null>(null);
  const [manualUid, setManualUid] = useState('');
  const [chipType, setChipType] = useState<MemberCardChipType>(() =>
    isDesktopTauriRuntime() ? 'MIFARE_CLASSIC_1K' : 'NTAG215',
  );
  const [cardLabel, setCardLabel] = useState('Club Member Card');
  const [nfcBusy, setNfcBusy] = useState<'idle' | 'reading' | 'writing'>('idle');
  const [lastWrite, setLastWrite] = useState<NfcCardWriteResult | null>(null);
  const [testRead, setTestRead] = useState<NfcCardReadEvent | null>(null);

  // Discount, Points, Manual Instructions & Optional 2FA Program Config
  const [rules, setRules] = useState<MembersProgramSettingsDto | null>(null);
  const [discountPctInput, setDiscountPctInput] = useState('10');
  const [pointsRateInput, setPointsRateInput] = useState('1');
  const [requirePinInput, setRequirePinInput] = useState(false);
  const [skuOverridesJson, setSkuOverridesJson] = useState('{}');
  const [manualInstructionsInput, setManualInstructionsInput] = useState(
    'Pay via M-Pesa Paybill/Till or Cash at reception, then submit your M-Pesa confirmation code or verify with the cashier to credit your points wallet.',
  );
  const [savingRules, setSavingRules] = useState(false);

  // Manual Cash / Offline M-Pesa Top-Ups & Verification Queue
  const [pendingTopups, setPendingTopups] = useState<ManualTopUpRequestDto[]>([]);
  const [loadingTopups, setLoadingTopups] = useState(false);
  const [topupReviewBusyId, setTopupReviewBusyId] = useState<string | null>(null);
  const [manualTopupMethod, setManualTopupMethod] = useState<ManualPaymentMethod>('CASH');
  const [manualTopupAmount, setManualTopupAmount] = useState('1000');
  const [manualTopupRef, setManualTopupRef] = useState('');
  const [manualTopupNotes, setManualTopupNotes] = useState('');
  const [submittingManualTopup, setSubmittingManualTopup] = useState(false);
  const [offlineTopupQueue, setOfflineTopupQueue] = useState<OfflineQueuedTopUp[]>(() =>
    readOfflineTopUpQueue(),
  );
  const [syncingOfflineQueue, setSyncingOfflineQueue] = useState(false);

  const refreshPn532Reader = useCallback(async (override?: string | null) => {
    if (!isDesktopTauriRuntime()) return;
    setCheckingReader(true);
    try {
      const st = await getPn532ReaderStatus(override);
      setPn532Status(st);
    } finally {
      setCheckingReader(false);
    }
  }, []);

  useEffect(() => {
    refreshPn532Reader();
    return () => cancelNfcOperation();
  }, [refreshPn532Reader]);

  const loadDirectory = useCallback(async (query?: string) => {
    if (!hasMembersCloudAuth() || !loadMembersProgramConfig().enabled) return;
    setLoadingDirectory(true);
    try {
      const client = createMembersApiClient();
      const res = await client.listMembers(query);
      setDirectory(res.items);
    } catch (err: any) {
      toast.error(err?.message || 'Could not load members directory');
    } finally {
      setLoadingDirectory(false);
    }
  }, []);

  const loadPendingRequests = useCallback(async () => {
    if (!hasMembersCloudAuth() || !loadMembersProgramConfig().enabled) return;
    setLoadingRequests(true);
    try {
      const client = createMembersApiClient();
      const res = await client.listRegistrationRequests('PENDING');
      setPendingRequests(res.items ?? []);
    } catch {
      // Optional until member_registration_requests table is applied in Project 2
    } finally {
      setLoadingRequests(false);
    }
  }, []);

  const loadPendingTopups = useCallback(async () => {
    if (!hasMembersCloudAuth() || !loadMembersProgramConfig().enabled) return;
    setLoadingTopups(true);
    try {
      const client = createMembersApiClient();
      const res = await client.listManualTopUpRequests('PENDING');
      setPendingTopups(res.items ?? []);
    } catch {
      // Optional until member_manual_topup_requests table is applied in Project 2
    } finally {
      setLoadingTopups(false);
    }
  }, []);

  const loadRules = useCallback(async () => {
    if (!hasMembersCloudAuth() || !loadMembersProgramConfig().enabled) return;
    try {
      const client = createMembersApiClient();
      const data = await client.getProgramConfig();
      setRules(data);
      setDiscountPctInput(String(data.default_discount_pct));
      setPointsRateInput(String(data.kes_to_points_rate));
      setRequirePinInput(Boolean(data.require_pin_always));
      setSkuOverridesJson(JSON.stringify(data.sku_overrides ?? {}, null, 2));
      if (data.manual_payment_instructions !== undefined) {
        setManualInstructionsInput(data.manual_payment_instructions);
      }
    } catch {
      // Optional on legacy AWS stacks without /v1/members/config
    }
  }, []);

  // Hydrate shared business_settings Members Cloud config on page open
  useEffect(() => {
    hydrateMembersConfigFromServer().then(() => {
      const fresh = loadMembersProgramConfig();
      setCfg(fresh);
      setSetupEnabled(fresh.enabled);
      setSetupProvider(fresh.provider);
      setSetupSupaUrl(fresh.supabaseUrl ?? '');
      setSetupSupaAnon(fresh.supabaseAnonKey ?? '');
      setSetupStaffBridgeKey(fresh.posStaffApiKey ?? '');
      setSetupAwsApi(fresh.provider === 'aws' ? fresh.awsApiBaseUrl : '');
      setSetupBridge(fresh.bridgeMode);
      if (fresh.enabled && (hasAutoPosStaffAuth() || getWaitstaffAwsSession())) {
        setActiveTab((prev) => (prev === 'setup' ? 'members' : prev));
      }
    });
  }, []);

  useEffect(() => {
    if (isCloudAuthorized && cfg.enabled) {
      loadDirectory();
      loadPendingRequests();
      loadPendingTopups();
      loadRules();
    }
  }, [isCloudAuthorized, cfg.enabled, loadDirectory, loadPendingRequests, loadPendingTopups, loadRules]);

  const syncOfflineTopUpQueue = useCallback(
    async (silent = false) => {
      const queue = readOfflineTopUpQueue();
      if (queue.length === 0 || !hasMembersCloudAuth() || !loadMembersProgramConfig().enabled) return;
      setSyncingOfflineQueue(true);
      const remaining: OfflineQueuedTopUp[] = [];
      let syncedCount = 0;
      const client = createMembersApiClient();
      for (const item of queue) {
        try {
          await client.creditManualTopUp({
            member_id: item.member_id,
            payment_method: item.payment_method,
            amount_kes: item.amount_kes,
            payment_reference: item.payment_reference,
            idempotency_key: item.idempotency_key,
            notes: item.notes,
          });
          syncedCount += 1;
        } catch (err: any) {
          const status = Number(err?.status ?? 0);
          // Drop duplicate or permanent 4xx errors with notification; retain only network/5xx errors
          if (status >= 400 && status < 500) {
            if (!silent) toast.error(`Skipped queued top-up for ${item.member_name}: ${err?.message || 'Rejected'}`);
          } else {
            remaining.push(item);
          }
        }
      }
      writeOfflineTopUpQueue(remaining);
      setOfflineTopupQueue(remaining);
      setSyncingOfflineQueue(false);
      if (syncedCount > 0) {
        if (!silent) toast.success(`Synced ${syncedCount} queued offline top-up(s) to Members Cloud`);
        await loadDirectory(searchQuery);
        if (selectedMember) {
          try {
            const fresh = await client.lookupMemberByPhone(selectedMember.phone);
            setSelectedMember(fresh);
            const ledger = await client.getMemberLedgerAdmin(fresh.member_id, 50);
            setMemberLedger(ledger.items);
          } catch {
            // Ignore
          }
        }
      }
    },
    [loadDirectory, searchQuery, selectedMember],
  );

  useEffect(() => {
    const onOnline = () => {
      syncOfflineTopUpQueue(false);
    };
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, [syncOfflineTopUpQueue]);

  async function handleDirectManualTopUp(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedMember) {
      toast.error('Select a registered member first');
      return;
    }
    const amt = Number(manualTopupAmount);
    if (!Number.isFinite(amt) || amt <= 0) {
      toast.error('Enter a positive top-up amount in KES');
      return;
    }
    const ref = manualTopupRef.trim().toUpperCase();
    if (manualTopupMethod === 'MPESA_MANUAL' && !/^[A-Z0-9]{6,20}$/.test(ref)) {
      toast.error('Enter the M-Pesa confirmation code (6–20 letters/numbers, e.g. TL48ABCD9X)');
      return;
    }

    const idempotencyKey = `MANUAL_OFFLINE#${Date.now()}-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;

    setSubmittingManualTopup(true);
    try {
      const client = createMembersApiClient();
      const res = await client.creditManualTopUp({
        member_id: selectedMember.member_id,
        payment_method: manualTopupMethod,
        amount_kes: amt,
        payment_reference: ref || undefined,
        idempotency_key: idempotencyKey,
        notes: manualTopupNotes.trim() || undefined,
      });
      toast.success(
        res.already_processed
          ? `Already processed — ${selectedMember.name} balance: ${res.new_balance.toLocaleString()} pts`
          : `Credited +${res.points_credited.toLocaleString()} pts (${formatPaymentMethodLabel(manualTopupMethod)}) to ${selectedMember.name}`,
      );
      setManualTopupRef('');
      setManualTopupNotes('');
      const [fresh, ledger] = await Promise.all([
        client.lookupMemberByPhone(selectedMember.phone),
        client.getMemberLedgerAdmin(selectedMember.member_id, 50),
      ]);
      setSelectedMember(fresh);
      setMemberLedger(ledger.items);
      await loadDirectory(searchQuery);
    } catch (err: any) {
      const status = Number(err?.status ?? 0);
      if (status >= 400 && status < 500) {
        toast.error(err?.message || 'Manual top-up rejected');
      } else {
        // Offline or cloud unreachable -> queue durably in localStorage with deterministic idempotency key
        const nextItem: OfflineQueuedTopUp = {
          idempotency_key: idempotencyKey,
          member_id: selectedMember.member_id,
          member_name: selectedMember.name,
          member_phone: selectedMember.phone,
          payment_method: manualTopupMethod,
          amount_kes: amt,
          payment_reference: ref || undefined,
          notes: manualTopupNotes.trim() || undefined,
          queued_at: new Date().toISOString(),
        };
        const updated = [nextItem, ...readOfflineTopUpQueue()];
        writeOfflineTopUpQueue(updated);
        setOfflineTopupQueue(updated);
        setManualTopupRef('');
        setManualTopupNotes('');
        toast.success(
          `Saved to Offline Top-Up Queue for ${selectedMember.name}. It will credit automatically once online.`,
        );
      }
    } finally {
      setSubmittingManualTopup(false);
    }
  }

  async function handleApproveManualTopUp(req: ManualTopUpRequestDto) {
    setTopupReviewBusyId(req.request_id);
    try {
      const client = createMembersApiClient();
      const res = await client.approveManualTopUpRequest(req.request_id);
      toast.success(
        `Verified ${formatPaymentMethodLabel(req.payment_method)} — credited +${res.points_credited.toLocaleString()} pts to ${req.member_name || 'member'}`,
      );
      await Promise.all([loadPendingTopups(), loadDirectory(searchQuery)]);
      if (res.member && selectedMember?.member_id === res.member.member_id) {
        setSelectedMember(res.member);
        const ledger = await client.getMemberLedgerAdmin(res.member.member_id, 50);
        setMemberLedger(ledger.items);
      }
    } catch (err: any) {
      toast.error(err?.message || 'Could not approve manual top-up');
    } finally {
      setTopupReviewBusyId(null);
    }
  }

  async function handleRejectManualTopUp(req: ManualTopUpRequestDto) {
    const reason = prompt(`Reason for declining ${req.member_name || 'member'}'s top-up (KES ${req.amount_kes}):`);
    if (reason === null) return;
    setTopupReviewBusyId(req.request_id);
    try {
      const client = createMembersApiClient();
      await client.rejectManualTopUpRequest(req.request_id, reason.trim() || undefined);
      toast.success('Declined manual top-up request');
      await loadPendingTopups();
    } catch (err: any) {
      toast.error(err?.message || 'Could not decline manual top-up');
    } finally {
      setTopupReviewBusyId(null);
    }
  }

  async function handleApproveRequest(req: MemberRegistrationRequestSummary) {
    setReviewBusyId(req.request_id);
    try {
      const client = createMembersApiClient();
      const res = await client.approveRegistrationRequest(req.request_id);
      toast.success(`Approved ${req.name} — added to Registered Members!`);
      await Promise.all([loadDirectory(searchQuery), loadPendingRequests()]);
      if (res.member) {
        await selectMember(res.member);
      }
    } catch (err: any) {
      toast.error(err?.message || 'Could not approve member application');
    } finally {
      setReviewBusyId(null);
    }
  }

  async function handleRejectRequest(req: MemberRegistrationRequestSummary) {
    const reason = prompt(`Optional reason for declining ${req.name}'s application:`);
    if (reason === null) return;
    setReviewBusyId(req.request_id);
    try {
      const client = createMembersApiClient();
      await client.rejectRegistrationRequest(req.request_id, reason.trim() || undefined);
      toast.success(`Declined application from ${req.name}`);
      await loadPendingRequests();
    } catch (err: any) {
      toast.error(err?.message || 'Could not decline application');
    } finally {
      setReviewBusyId(null);
    }
  }

  async function selectMember(m: MemberProfileSummary) {
    setSelectedMember(m);
    setResetPinValue('');
    setLoadingLedger(true);
    try {
      const client = createMembersApiClient();
      const ledger = await client.getMemberLedgerAdmin(m.member_id, 50);
      setMemberLedger(ledger.items);
    } catch {
      setMemberLedger([]);
    } finally {
      setLoadingLedger(false);
    }
  }

  async function handleSaveCloudSetup(e: React.FormEvent) {
    e.preventDefault();
    if (setupEnabled && setupProvider === 'supabase' && (!setupSupaUrl.trim() || !setupSupaAnon.trim())) {
      toast.error('Enter your 2nd Supabase Project URL and Anon Key before enabling');
      return;
    }
    if (setupEnabled && setupProvider === 'aws' && !setupAwsApi.trim()) {
      toast.error('Enter your AWS API Gateway HTTPS URL before enabling');
      return;
    }
    saveMembersRuntimeConfig({
      enabled: setupEnabled,
      provider: setupProvider,
      supabaseUrl: setupProvider === 'supabase' ? setupSupaUrl : undefined,
      supabaseAnonKey: setupProvider === 'supabase' ? setupSupaAnon : undefined,
      posStaffApiKey: setupStaffBridgeKey.trim() || undefined,
      awsApiBaseUrl: setupProvider === 'aws' ? setupAwsApi : undefined,
      bridgeMode: setupBridge,
    });
    // Persist to SMEazy POS business_settings so all paired terminals & Android NFC devices auto-inherit it
    try {
      await authApi.updateMembersConfig({
        enabled: setupEnabled,
        provider: setupProvider,
        supabase_url: setupProvider === 'supabase' ? setupSupaUrl.trim() : '',
        supabase_anon_key: setupProvider === 'supabase' ? setupSupaAnon.trim() : '',
        pos_staff_api_key: setupStaffBridgeKey.trim(),
        api_base_url: setupProvider === 'aws' ? setupAwsApi.trim() : '',
        bridge_mode: setupBridge,
      });
    } catch {
      // Runtime cache still saved locally
    }
    const updated = loadMembersProgramConfig();
    setCfg(updated);
    toast.success(
      updated.enabled
        ? `Members Program ENABLED (${updated.provider === 'supabase' ? '2nd Supabase Project' : 'AWS Serverless'})${updated.posStaffApiKey ? ' · Auto-Auth Active' : ''}`
        : 'Members Program disabled (offline-only mode)',
    );
    if (updated.enabled && updated.posStaffApiKey) {
      setActiveTab('members');
      // Automatically synchronize POS Cashier+ & Waitstaff accounts to Supabase Auth in background
      handleSyncPosStaffRoles(true);
    }
  }

  async function handleSyncPosStaffRoles(silent = false) {
    setSyncingStaff(true);
    try {
      const staffRes = await authApi.listStaff();
      const rows = Array.isArray(staffRes.data?.data) ? staffRes.data.data : [];
      const payload = rows
        .filter((s: any) => s.is_active && s.email)
        .map((s: any) => ({ email: String(s.email), roles: Array.isArray(s.roles) ? s.roles : [s.role_type] }));
      const client = createMembersApiClient();
      const out = await client.syncStaffRoles(payload);
      if (!silent) {
        toast.success(`POS Staff permissions synced (${out.eligible_count} eligible staff, ${out.synced} cloud account(s) promoted)`);
      }
    } catch (err: any) {
      if (!silent) toast.error(err?.message || 'Could not sync staff roles');
    } finally {
      setSyncingStaff(false);
    }
  }

  async function handleStaffSignIn(e: React.FormEvent) {
    e.preventDefault();
    if (!cfg.enabled) {
      toast.error('Save and enable Members Program in Cloud Setup first');
      return;
    }
    setSigningIn(true);
    try {
      const s = await signInWaitstaffAws(staffEmail, staffPassword);
      setAwsSession(s);
      setStaffPassword('');
      toast.success('Connected to Members Cloud');
      setActiveTab('members');
    } catch (err: any) {
      toast.error(err?.message || 'Sign-in failed');
    } finally {
      setSigningIn(false);
    }
  }

  async function handleRegisterMember(e: React.FormEvent) {
    e.preventDefault();
    const cleanPin = regPin.trim();
    if (cleanPin && !/^\d{4}$/.test(cleanPin)) {
      toast.error('Optional PIN must be exactly 4 digits (or leave blank for 1FA card-only mode)');
      return;
    }
    setBusy(true);
    try {
      const client = createMembersApiClient();
      const created = await client.registerMember({
        name: regName.trim(),
        phone: regPhone.trim(),
        initial_pin: cleanPin || undefined,
      });
      const loaded = await client.lookupMemberByPhone(created.phone);
      setRegName('');
      setRegPhone('2547');
      setRegPin('');
      toast.success(`Enrolled ${created.name} — ready to provision RFID card`);
      await loadDirectory(searchQuery);
      await selectMember(loaded);
    } catch (err: any) {
      toast.error(err?.message || 'Could not enroll member');
    } finally {
      setBusy(false);
    }
  }

  async function handleResetPin(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedMember) return;
    if (!/^\d{4}$/.test(resetPinValue.trim())) {
      toast.error('Enter a 4-digit numeric PIN');
      return;
    }
    setBusy(true);
    try {
      const client = createMembersApiClient();
      await client.resetMemberPin(selectedMember.member_id, resetPinValue.trim());
      setResetPinValue('');
      toast.success(`Updated 4-digit 2FA PIN for ${selectedMember.name}`);
      const fresh = await client.lookupMemberByPhone(selectedMember.phone);
      setSelectedMember(fresh);
      await loadDirectory(searchQuery);
    } catch (err: any) {
      toast.error(err?.message || 'Could not reset PIN');
    } finally {
      setBusy(false);
    }
  }

  async function handleScanBlankCard() {
    setNfcBusy('reading');
    setLastWrite(null);
    try {
      const ev = await readMemberCard({ timeoutMs: 25_000 });
      setScannedCard(ev);
      setManualUid(ev.uid);
      if (ev.chipType) setChipType(ev.chipType);
      toast.success(
        `Detected ${ev.chipType || 'RFID'} card · UID ${ev.uid}${ev.authKeyUsed ? ` (${ev.authKeyUsed})` : ''}`,
      );
    } catch (err: any) {
      toast.error(err?.message || 'Could not read RFID card');
    } finally {
      setNfcBusy('idle');
    }
  }

  async function handleProvisionAndWrite() {
    if (!selectedMember) {
      toast.error('Select a registered member first');
      return;
    }

    const client = createMembersApiClient();

    // ── MIFARE Classic 1K (USB-Serial PN532 OR Android NFC): Safe Write + Read-Back Verify BEFORE Cloud Binding! ──
    if (chipType === 'MIFARE_CLASSIC_1K') {
      if (nfcCaps.canReadWriteMifareClassic && nfcCaps.enabled) {
        try {
          // Step A: If staff hasn't tapped a card yet, read its 4-byte UID directly from the reader now!
          let uid = (scannedCard?.uid || manualUid).trim();
          if (!uid) {
            setNfcBusy('reading');
            toast(
              nfcCaps.driver === 'pn532-serial'
                ? 'Place the MIFARE Classic 1K card flat on the USB PN532 reader…'
                : 'Hold the MIFARE Classic 1K card flat against the phone NFC sensor…',
            );
            const tapped = await readMemberCard({ timeoutMs: 25_000 });
            if (tapped.chipType !== 'MIFARE_CLASSIC_1K') {
              throw new Error(`Tapped card ${tapped.uid} is ${tapped.chipType}; select matching card type or tap an M1 card`);
            }
            setScannedCard(tapped);
            setManualUid(tapped.uid);
            uid = tapped.uid;
          }

          // Step B: Request 16-byte server-generated cryptographic Block 4 token WITHOUT binding DB yet
          setNfcBusy('idle');
          setBusy(true);
          const prepared = await client.provisionCard({
            member_id: selectedMember.member_id,
            card_uid: uid,
            chip_type: 'MIFARE_CLASSIC_1K',
            phase: 'prepare',
            label: cardLabel.trim() || 'MIFARE Classic 1K Member Card',
          });
          if (!prepared.mifare_write_plan || !prepared.block4_token_hex) {
            throw new Error('Server did not return a MIFARE Classic Block 4 token — redeploy members-api on your 2nd Supabase project');
          }

          // Step C: Write 16-byte token to Sector 1, Block 4 via USB PN532 or Android NFC and verify read-back!
          setBusy(false);
          setNfcBusy('writing');
          toast(
            nfcCaps.driver === 'pn532-serial'
              ? 'Keep M1 card flat on USB reader — writing Sector 1, Block 4 & verifying…'
              : 'Hold M1 card against phone — writing Sector 1, Block 4 & verifying…',
          );
          const writeRes = await provisionMifareCardBlock4(prepared.mifare_write_plan, {
            timeoutMs: 30_000,
          });
          if (!writeRes.verified) {
            throw new Error('Block 4 read-back verification did not complete');
          }

          // Step D: Commit UID + verified Block 4 token to cloud database!
          setNfcBusy('idle');
          setBusy(true);
          await client.provisionCard({
            member_id: selectedMember.member_id,
            card_uid: writeRes.uid,
            chip_type: 'MIFARE_CLASSIC_1K',
            phase: 'commit',
            key_id: prepared.key_id,
            block4_token_hex: writeRes.block4TokenHex,
            verified_readback: true,
            label: cardLabel.trim() || 'MIFARE Classic 1K Member Card',
          });

          setLastWrite(writeRes);
          toast.success(
            `Card ${writeRes.uid} written (Block 4 verified) & bound to ${selectedMember.name}!`,
          );
          const fresh = await client.lookupMemberByPhone(selectedMember.phone);
          setSelectedMember(fresh);
          await loadDirectory(searchQuery);
        } catch (err: any) {
          const msg = String(err?.message || 'MIFARE Classic card provisioning failed');
          if (msg.includes('NTAG213, NTAG215, or NTAG216') && !msg.includes('MIFARE_CLASSIC_1K')) {
            toast.error(
              'Your 2nd Supabase "members-api" Edge Function is outdated — redeploy it (npx supabase functions deploy members-api --no-verify-jwt) and apply schema.sql.',
            );
          } else {
            toast.error(msg);
          }
        } finally {
          setBusy(false);
          setNfcBusy('idle');
        }
        return;
      }

      // Desktop without USB reader connected -> allow manual UID binding only if entered explicitly
      const uid = (scannedCard?.uid || manualUid).trim();
      if (!uid) {
        toast.error('Connect your USB PN532 reader (CH340) or enter a 4-byte card UID first');
        return;
      }
      setBusy(true);
      try {
        const provisioned = await client.provisionCard({
          member_id: selectedMember.member_id,
          card_uid: uid,
          chip_type: 'MIFARE_CLASSIC_1K',
          label: cardLabel.trim() || 'MIFARE Classic 1K Member Card',
        });
        setLastWrite({
          driver: 'manual',
          ok: true,
          uid: provisioned.card_uid,
          chipType: 'MIFARE_CLASSIC_1K',
          blockWritten: 4,
          block4TokenHex: provisioned.block4_token_hex,
          hardwareMirrorLocked: false,
          message:
            'Card bound in cloud database. Connect your USB PN532 reader to write the 16-byte Block 4 token onto the physical card.',
        });
        toast.success('M1 card bound in cloud (connect USB PN532 to write Block 4 onto physical card)');
        const fresh = await client.lookupMemberByPhone(selectedMember.phone);
        setSelectedMember(fresh);
        await loadDirectory(searchQuery);
      } catch (err: any) {
        toast.error(err?.message || 'Card provisioning failed');
      } finally {
        setBusy(false);
      }
      return;
    }

    // ── NTAG 213 / 215 / 216 (Android Smartphone NFC / Web NFC) ──
    const uid = (scannedCard?.uid || manualUid).trim();
    if (!uid) {
      toast.error('Tap an NTAG 21x card (or enter UID) first');
      return;
    }

    setBusy(true);
    try {
      const provisioned = await client.provisionCard({
        member_id: selectedMember.member_id,
        card_uid: uid,
        chip_type: chipType,
        originality_sig_hex: scannedCard?.originalitySigHex,
        label: cardLabel.trim() || `${chipType} Member Card`,
      });

      if (
        (nfcCaps.driver === 'android-tauri' || nfcCaps.driver === 'web-nfc') &&
        nfcCaps.enabled &&
        provisioned.write_plan
      ) {
        setBusy(false);
        setNfcBusy('writing');
        toast('Hold the NTAG 21x card flat against the back of this device to write…');
        const writeRes = await writeNtag21xCard(provisioned.write_plan, { timeoutMs: 45_000 });
        setLastWrite(writeRes);
        toast.success(writeRes.message);
      } else {
        setLastWrite({
          driver: 'manual',
          ok: true,
          uid: provisioned.card_uid,
          chipType: provisioned.chip_type,
          verifiedUri: provisioned.write_plan?.ndefUri ?? null,
          hardwareMirrorLocked: false,
          message: 'Card bound in cloud database. Open SMEazy POS on an NFC Android smartphone to write the NTAG 21x card.',
        });
        toast.success('Card bound in database (use an NFC Android terminal to write physical NTAG 21x card)');
      }

      const fresh = await client.lookupMemberByPhone(selectedMember.phone);
      setSelectedMember(fresh);
      await loadDirectory(searchQuery);
    } catch (err: any) {
      toast.error(err?.message || 'Card provisioning failed');
    } finally {
      setBusy(false);
      setNfcBusy('idle');
    }
  }

  async function handleTestReadCard() {
    setNfcBusy('reading');
    try {
      const ev = await readMemberCard({ timeoutMs: 25_000 });
      setTestRead(ev);
      toast.success(
        `Read ${ev.chipType || 'RFID'} UID ${ev.uid}${
          ev.chipType === 'MIFARE_CLASSIC_1K'
            ? ev.isBlank
              ? ' · Blank Block 4'
              : ' · Block 4 Token OK'
            : ev.hardwareCounter != null
              ? ` · Ctr #${ev.hardwareCounter}`
              : ''
        }`,
      );
    } catch (err: any) {
      toast.error(err?.message || 'RFID read failed');
    } finally {
      setNfcBusy('idle');
    }
  }

  async function handleRevokeCard(uid: string) {
    if (!confirm(`Revoke NTAG 21x card ${uid}? It will immediately stop working at POS.`)) return;
    setBusy(true);
    try {
      const client = createMembersApiClient();
      await client.revokeCard({ card_uid: uid, reason: 'Revoked from SMEazy POS Members Area' });
      toast.success(`Card ${uid} revoked`);
      if (selectedMember) {
        setSelectedMember(await client.lookupMemberByPhone(selectedMember.phone));
      }
      await loadDirectory(searchQuery);
    } catch (err: any) {
      toast.error(err?.message || 'Revoke failed');
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveRules(e: React.FormEvent) {
    e.preventDefault();
    setSavingRules(true);
    try {
      const parsedOverrides = JSON.parse(skuOverridesJson || '{}');
      const client = createMembersApiClient();
      const updated = await client.updateProgramConfig({
        default_discount_pct: Number(discountPctInput),
        kes_to_points_rate: Number(pointsRateInput),
        require_member_pin: requirePinInput,
        sku_overrides: parsedOverrides,
        manual_payment_instructions: manualInstructionsInput.trim(),
      });
      setRules(updated);
      const serverPinState = Boolean(updated.require_pin_always);
      setRequirePinInput(serverPinState);
      if (serverPinState !== requirePinInput) {
        toast.error(
          'Your 2nd Supabase "members-api" Edge Function is still on an older version that locks 2FA ON. Redeploy members-api to apply 1FA card-only mode.',
        );
      } else {
        toast.success(
          `Saved Member rules (${updated.default_discount_pct}% discount, ${
            serverPinState ? '2FA PIN On' : '1FA Card-Only'
          })`,
        );
      }
    } catch (err: any) {
      toast.error(err?.message || 'Could not save discount rules');
    } finally {
      setSavingRules(false);
    }
  }

  const topupsBadgeCount = pendingTopups.length + offlineTopupQueue.length;
  const previewManualPoints = Math.max(
    0,
    Math.round(Number(manualTopupAmount || 0) * Number(rules?.kes_to_points_rate ?? 1)),
  );

  const tabs: Array<{ id: TabId; label: string; icon: any; badge?: number }> = [
    { id: 'members', label: 'Members Directory', icon: Users, badge: pendingRequests.length },
    { id: 'topups', label: 'Top-Ups & Verification', icon: Banknote, badge: topupsBadgeCount },
    { id: 'cards', label: 'RFID Card Provisioner', icon: CreditCard },
    { id: 'discounts', label: 'Discounts & Security', icon: Percent },
    { id: 'setup', label: 'Cloud Setup', icon: Cloud },
  ];

  return (
    <Layout>
      <div className="p-4 sm:p-6 max-w-6xl mx-auto space-y-5">
        {/* Header */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-2xl font-bold text-slate-900 flex items-center gap-2">
              <Nfc className="w-6 h-6 text-indigo-600" /> Members Area
              {pendingRequests.length > 0 && (
                <span className="px-2.5 py-0.5 rounded-full text-xs font-bold bg-amber-500 text-slate-950">
                  {pendingRequests.length} Pending Approval
                </span>
              )}
              {pendingTopups.length > 0 && (
                <span className="px-2.5 py-0.5 rounded-full text-xs font-bold bg-emerald-500 text-slate-950">
                  {pendingTopups.length} Pending Top-Up{pendingTopups.length === 1 ? '' : 's'}
                </span>
              )}
            </h1>
            <p className="text-xs text-slate-600 mt-1">
              Cashiers &amp; Management ·{' '}
              {cfg.enabled ? (
                <span className="text-emerald-700 font-semibold">
                  Active ({cfg.provider === 'supabase' ? '2nd Supabase Project' : 'AWS Serverless'} · {cfg.bridgeMode})
                </span>
              ) : (
                <span className="text-amber-700 font-semibold">Inactive — configure in Cloud Setup to enable</span>
              )}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <span
              className={`px-3 py-1.5 rounded-full text-xs font-semibold inline-flex items-center gap-1.5 ${
                nfcCaps.supported && nfcCaps.enabled
                  ? 'bg-emerald-950 text-emerald-300 border border-emerald-700/60'
                  : 'bg-slate-800 text-slate-300 border border-slate-700'
              }`}
            >
              {nfcCaps.driver === 'pn532-serial' ? (
                <Usb className="w-3.5 h-3.5" />
              ) : (
                <Smartphone className="w-3.5 h-3.5" />
              )}
              {nfcCaps.driver === 'pn532-serial'
                ? nfcCaps.enabled
                  ? `PN532 USB Ready (${nfcCaps.port})`
                  : 'USB PN532 Not Detected'
                : nfcCaps.driver === 'android-tauri'
                  ? 'Android NFC Ready (Read + Write/Lock)'
                  : nfcCaps.driver === 'web-nfc'
                    ? 'Web NFC Ready'
                    : 'Desktop Terminal (No RFID Reader)'}
            </span>
            {isDesktopTauriRuntime() && (
              <button
                type="button"
                onClick={() => refreshPn532Reader()}
                disabled={checkingReader}
                className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs inline-flex items-center gap-1"
                title="Re-scan USB-Serial ports for PN532 (CH340)"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${checkingReader ? 'animate-spin' : ''}`} />
                Detect USB
              </button>
            )}
            {awsSession && (
              <button
                type="button"
                onClick={() => {
                  clearWaitstaffAwsSession();
                  setAwsSession(null);
                  setDirectory([]);
                  setSelectedMember(null);
                }}
                className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs inline-flex items-center gap-1.5"
              >
                <LogOut className="w-3.5 h-3.5" /> Sign Out ({awsSession.email})
              </button>
            )}
          </div>
        </div>

        {/* Card Security Mode Banner */}
        <div className="p-3.5 rounded-xl bg-indigo-950/50 border border-indigo-700/40 flex flex-wrap items-center justify-between gap-2 text-xs text-indigo-200">
          <div className="flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-indigo-400 shrink-0" />
            {rules?.require_pin_always ? (
              <span>
                <strong>2-Factor Card Security Active:</strong> Staff tap the Member&apos;s RFID card and the Member enters their <strong>4-digit PIN</strong> to settle bills.
              </span>
            ) : (
              <span>
                <strong>1FA Tap-to-Pay Active (MIFARE Classic 1K &amp; NTAG 21x):</strong> Cashiers tap the Member&apos;s card on the USB PN532 reader (or Android NFC) to verify balance and settle bills instantly with no PIN prompt.
              </span>
            )}
          </div>
          {rules && (
            <span className="font-mono font-bold text-emerald-300">
              Member Discount: {rules.default_discount_pct}%
            </span>
          )}
        </div>

        {/* Navigation Tabs */}
        <div className="flex flex-wrap gap-1.5 bg-slate-900 p-1.5 rounded-xl border border-slate-800">
          {tabs.map(({ id, label, icon: Icon, badge }) => (
            <button
              key={id}
              type="button"
              onClick={() => setActiveTab(id)}
              className={`flex-1 min-w-[140px] flex items-center justify-center gap-2 px-3 py-2 rounded-lg text-xs font-semibold transition-colors ${
                activeTab === id
                  ? 'bg-indigo-600 text-white'
                  : 'text-slate-400 hover:text-white hover:bg-slate-800'
              }`}
            >
              <Icon className="w-4 h-4" />
              <span>{label}</span>
              {badge != null && badge > 0 && (
                <span className="px-1.5 py-0.5 rounded-full text-[10px] font-bold bg-amber-500 text-slate-950">
                  {badge}
                </span>
              )}
            </button>
          ))}
        </div>

        {/* TAB 4: CLOUD SETUP & ACTIVATION (Accessible even before enabling!) */}
        {activeTab === 'setup' && (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <form
              onSubmit={handleSaveCloudSetup}
              className="bg-slate-900 border border-slate-800 rounded-2xl p-5 space-y-4"
            >
              <div>
                <h2 className="text-base font-bold text-white flex items-center gap-2">
                  <Cloud className="w-5 h-5 text-indigo-400" /> Datastream 2 — Cloud Configuration
                </h2>
                <p className="text-xs text-slate-400 mt-1">
                  Connect a dedicated <strong>2nd Free-Tier Supabase project</strong> (recommended, $0/mo) or AWS Serverless stack. Your existing POS Supabase sync (Datastream 1) remains completely separate.
                </p>
              </div>

              <label className="flex items-center justify-between p-3.5 rounded-xl bg-slate-950 border border-slate-800 cursor-pointer">
                <div>
                  <p className="text-sm font-bold text-white">Enable Members Program on this Terminal</p>
                  <p className="text-xs text-slate-400">Shows &ldquo;Pay with Member Points (NFC)&rdquo; in POS Checkout</p>
                </div>
                <input
                  type="checkbox"
                  checked={setupEnabled}
                  onChange={(e) => setSetupEnabled(e.target.checked)}
                  className="w-5 h-5 accent-indigo-600"
                />
              </label>

              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setSetupProvider('supabase')}
                  className={`py-2.5 px-3 rounded-xl text-xs font-bold border ${
                    setupProvider === 'supabase'
                      ? 'bg-emerald-600/20 border-emerald-500 text-emerald-300'
                      : 'bg-slate-950 border-slate-800 text-slate-400'
                  }`}
                >
                  2nd Free-Tier Supabase (Recommended)
                </button>
                <button
                  type="button"
                  onClick={() => setSetupProvider('aws')}
                  className={`py-2.5 px-3 rounded-xl text-xs font-bold border ${
                    setupProvider === 'aws'
                      ? 'bg-indigo-600/20 border-indigo-500 text-indigo-300'
                      : 'bg-slate-950 border-slate-800 text-slate-400'
                  }`}
                >
                  AWS Serverless (SAM)
                </button>
              </div>

              {setupProvider === 'supabase' ? (
                <>
                  <div>
                    <label className="block text-xs text-slate-300 mb-1">2nd Supabase Project URL</label>
                    <input
                      type="url"
                      value={setupSupaUrl}
                      onChange={(e) => setSetupSupaUrl(e.target.value)}
                      placeholder="https://xxxxxxxxxxxx.supabase.co"
                      className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-xs font-mono"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-slate-300 mb-1">2nd Supabase Publishable / Anon Key</label>
                    <input
                      type="password"
                      value={setupSupaAnon}
                      onChange={(e) => setSetupSupaAnon(e.target.value)}
                      placeholder="eyJhbGciOiJIUzI1NiIs..."
                      className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-xs font-mono"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-slate-300 mb-1">
                      POS Staff Auto-Auth Bridge Key <span className="text-emerald-400">(Recommended — Zero 2nd Login)</span>
                    </label>
                    <input
                      type="password"
                      value={setupStaffBridgeKey}
                      onChange={(e) => setSetupStaffBridgeKey(e.target.value)}
                      placeholder="Matches POS_STAFF_API_KEY secret in Supabase Edge Functions"
                      className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-xs font-mono"
                    />
                    <p className="text-[11px] text-slate-400 mt-1">
                      When set, logged-in POS Cashiers, Admins &amp; Owners are automatically authorized to manage Members and Waitstaff can immediately tap Member cards — no manual SQL or second login required.
                    </p>
                  </div>
                </>
              ) : (
                <div>
                  <label className="block text-xs text-slate-300 mb-1">AWS API Gateway Base URL</label>
                  <input
                    type="url"
                    value={setupAwsApi}
                    onChange={(e) => setSetupAwsApi(e.target.value)}
                    placeholder="https://xxxxxxxx.execute-api.eu-west-1.amazonaws.com"
                    className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-xs font-mono"
                  />
                </div>
              )}

              <div>
                <label className="block text-xs text-slate-300 mb-1">POS Order Settlement Mode</label>
                <select
                  value={setupBridge}
                  onChange={(e) => setSetupBridge(e.target.value as MembersBridgeMode)}
                  className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-xs"
                >
                  <option value="PROGRAMMATIC">Automatic POS Settlement (Recommended — applies discount &amp; closes bill)</option>
                  <option value="MANUAL_BRIDGE">Manual Bridge (displays receipt ref for manual closure)</option>
                </select>
              </div>

              <button
                type="submit"
                className="w-full py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-sm font-bold"
              >
                Save Cloud Configuration
              </button>
            </form>

            {/* Automatic POS Staff Authorization Status & Optional Fallback Sign-In */}
            <div className="bg-slate-900 border border-slate-800 rounded-2xl p-5 space-y-4 h-fit">
              <div>
                <h2 className="text-base font-bold text-white flex items-center gap-2">
                  <ShieldCheck className="w-5 h-5 text-emerald-400" /> Staff Authorization
                </h2>
                <p className="text-xs text-slate-400 mt-1">
                  Logged-in POS Cashiers &amp; up are automatically authorized when the <strong>POS Staff Auto-Auth Bridge Key</strong> is configured (shared across all paired terminals).
                </p>
              </div>
              {autoAuthorized ? (
                <div className="space-y-3">
                  <div className="p-4 rounded-xl bg-emerald-950/60 border border-emerald-700/60 text-xs text-emerald-200 space-y-1">
                    <p className="font-bold flex items-center gap-1.5">
                      <CheckCircle2 className="w-4 h-4 text-emerald-400" /> Auto-Authorized via POS Session
                    </p>
                    <p>Staff: <strong>{posStaff?.name || posStaff?.email}</strong> ({posStaff?.roles.join(', ')})</p>
                    <p className="text-emerald-300/80">No separate cloud login or manual SQL promotion needed.</p>
                  </div>
                  <button
                    type="button"
                    disabled={syncingStaff}
                    onClick={() => handleSyncPosStaffRoles(false)}
                    className="w-full py-2 rounded-xl bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-slate-200 text-xs font-semibold inline-flex items-center justify-center gap-2"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${syncingStaff ? 'animate-spin' : ''}`} />
                    {syncingStaff ? 'Syncing POS Staff…' : 'Sync POS Staff Permissions to Members Cloud'}
                  </button>
                </div>
              ) : awsSession ? (
                <div className="p-4 rounded-xl bg-emerald-950/60 border border-emerald-700/60 text-xs text-emerald-200 space-y-1">
                  <p className="font-bold flex items-center gap-1.5">
                    <CheckCircle2 className="w-4 h-4 text-emerald-400" /> Signed in as {awsSession.email}
                  </p>
                  <p>Provider: {awsSession.provider.toUpperCase()}</p>
                </div>
              ) : (
                <form onSubmit={handleStaffSignIn} className="space-y-3">
                  <p className="text-[11px] text-amber-300">
                    Optional fallback: If you have not configured the POS Staff Bridge Key yet, you can sign in manually with a cloud account below.
                  </p>
                  <div>
                    <label className="block text-xs text-slate-300 mb-1">Cloud Staff Email</label>
                    <input
                      type="email"
                      required
                      value={staffEmail}
                      onChange={(e) => setStaffEmail(e.target.value)}
                      className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-sm"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-slate-300 mb-1">Password</label>
                    <input
                      type="password"
                      required
                      value={staffPassword}
                      onChange={(e) => setStaffPassword(e.target.value)}
                      className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-sm"
                    />
                  </div>
                  <button
                    type="submit"
                    disabled={signingIn || !cfg.enabled}
                    className="w-full py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white text-sm font-bold"
                  >
                    {signingIn ? 'Signing in…' : 'Sign In to Members Cloud'}
                  </button>
                </form>
              )}
            </div>
          </div>
        )}

        {/* Guard prompt for non-setup tabs when disconnected */}
        {activeTab !== 'setup' && (!cfg.enabled || !isCloudAuthorized) && (
          <div className="bg-slate-900 border border-amber-600/40 rounded-2xl p-6 text-center space-y-3">
            <p className="text-white font-bold text-base">
              {!cfg.enabled ? 'Members Program is Not Enabled Yet' : 'Configure POS Staff Auto-Auth Key or Sign In'}
            </p>
            <p className="text-xs text-slate-400 max-w-md mx-auto">
              Configure your 2nd Free-Tier Supabase project and <strong>POS Staff Auto-Auth Bridge Key</strong> in the <strong>Cloud Setup</strong> tab so all Cashiers+ and Waitstaff connect automatically.
            </p>
            <button
              type="button"
              onClick={() => setActiveTab('setup')}
              className="px-5 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-bold"
            >
              Open Cloud Setup
            </button>
          </div>
        )}

        {/* TAB 1: MEMBERS DIRECTORY & ENROLLMENT */}
        {activeTab === 'members' && cfg.enabled && isCloudAuthorized && (
          <div className="space-y-5">
            {/* Pending Website Membership Applications (Staff Approval Queue) */}
            {pendingRequests.length > 0 && (
              <div className="bg-amber-50 border-2 border-amber-400 rounded-2xl p-5 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <h2 className="text-sm font-bold text-amber-950">
                      Pending Website Membership Applications ({pendingRequests.length})
                    </h2>
                    <p className="text-xs text-amber-800">
                      Approve to activate the member&apos;s website login and add them to Registered Members ready for an NTAG 21x card.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={loadPendingRequests}
                    disabled={loadingRequests}
                    className="px-3 py-1.5 rounded-lg bg-white border border-amber-300 text-amber-900 text-xs font-semibold inline-flex items-center gap-1"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${loadingRequests ? 'animate-spin' : ''}`} />
                    Refresh
                  </button>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  {pendingRequests.map((req) => (
                    <div
                      key={req.request_id}
                      className="bg-white border border-amber-200 rounded-xl p-3.5 flex items-center justify-between gap-3"
                    >
                      <div className="min-w-0">
                        <p className="text-sm font-bold text-slate-900 truncate">{req.name}</p>
                        <p className="text-xs font-mono text-slate-600 truncate">
                          {req.phone} · {req.email}
                        </p>
                        <p className="text-[11px] text-slate-500 mt-0.5">
                          Submitted {new Date(req.created_at).toLocaleString()}
                          {req.has_pin ? ' · 4-Digit PIN Set' : ''}
                        </p>
                      </div>
                      <div className="flex flex-col gap-1.5 shrink-0">
                        <button
                          type="button"
                          disabled={reviewBusyId === req.request_id}
                          onClick={() => handleApproveRequest(req)}
                          className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 disabled:opacity-40 text-white text-xs font-bold"
                        >
                          {reviewBusyId === req.request_id ? 'Approving…' : 'Approve & Add'}
                        </button>
                        <button
                          type="button"
                          disabled={reviewBusyId === req.request_id}
                          onClick={() => handleRejectRequest(req)}
                          className="px-3 py-1 rounded-lg bg-white border border-rose-200 hover:bg-rose-50 text-rose-700 text-xs font-semibold"
                        >
                          Decline
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            {/* Left: Directory + Enroll */}
            <div className="lg:col-span-7 space-y-5">
              {/* Enroll New Member (Optional 4-Digit PIN for future 2FA) */}
              <form
                onSubmit={handleRegisterMember}
                className="bg-slate-900 border border-slate-800 rounded-2xl p-5 space-y-3"
              >
                <h2 className="text-sm font-bold text-white flex items-center gap-2">
                  <UserPlus className="w-4 h-4 text-emerald-400" /> Enroll New Member
                </h2>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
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
                  <input
                    type="password"
                    inputMode="numeric"
                    pattern="\d{4}"
                    maxLength={4}
                    value={regPin}
                    onChange={(e) => setRegPin(e.target.value.replace(/\D/g, '').slice(0, 4))}
                    placeholder="4-Digit PIN (optional)"
                    className="px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-sm font-mono tracking-widest"
                  />
                </div>
                <button
                  type="submit"
                  disabled={busy}
                  className="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold"
                >
                  {busy ? 'Enrolling…' : 'Enroll Member'}
                </button>
              </form>

              {/* Searchable Directory */}
              <div className="bg-slate-900 border border-slate-800 rounded-2xl p-5 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-sm font-bold text-white">Registered Members ({directory.length})</h2>
                  <button
                    type="button"
                    onClick={() => loadDirectory(searchQuery)}
                    disabled={loadingDirectory}
                    className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs inline-flex items-center gap-1"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${loadingDirectory ? 'animate-spin' : ''}`} /> Refresh
                  </button>
                </div>

                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    loadDirectory(searchQuery);
                  }}
                  className="flex gap-2"
                >
                  <div className="relative flex-1">
                    <Search className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
                    <input
                      type="text"
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      placeholder="Search by member name or 2547 phone…"
                      className="w-full pl-9 pr-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-xs"
                    />
                  </div>
                  <button
                    type="submit"
                    className="px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-bold"
                  >
                    Search
                  </button>
                </form>

                {directory.length === 0 ? (
                  <p className="text-xs text-slate-400 py-6 text-center">No members found.</p>
                ) : (
                  <div className="divide-y divide-slate-800 max-h-[420px] overflow-y-auto">
                    {directory.map((m) => {
                      const activeCount = m.cards.filter((c) => c.status === 'ACTIVE').length;
                      const isSel = selectedMember?.member_id === m.member_id;
                      return (
                        <button
                          key={m.member_id}
                          type="button"
                          onClick={() => selectMember(m)}
                          className={`w-full text-left py-3 px-3 rounded-lg flex items-center justify-between gap-3 transition-colors ${
                            isSel ? 'bg-indigo-950/70 border border-indigo-600/50' : 'hover:bg-slate-800/60'
                          }`}
                        >
                          <div className="min-w-0">
                            <p className="text-sm font-bold text-white truncate">{m.name}</p>
                            <p className="text-xs font-mono text-slate-400">
                              {m.phone} · {activeCount} active card(s) ·{' '}
                              {m.has_pin ? (
                                <span className="text-emerald-400">PIN Set</span>
                              ) : (
                                <span className="text-amber-400">PIN Missing</span>
                              )}
                            </p>
                          </div>
                          <div className="text-right shrink-0">
                            <p className="text-sm font-black text-indigo-300">
                              {m.points_balance.toLocaleString()} pts
                            </p>
                            <span
                              className={`text-[10px] font-bold ${
                                m.status === 'ACTIVE' ? 'text-emerald-400' : 'text-rose-400'
                              }`}
                            >
                              {m.status}
                            </span>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>

            {/* Right: Selected Member Detail, PIN Reset, Cards & Ledger */}
            <div className="lg:col-span-5 space-y-5">
              {!selectedMember ? (
                <div className="bg-slate-900 border border-slate-800 rounded-2xl p-8 text-center text-xs text-slate-400">
                  Select a member from the directory to view their wallet balance, provision or revoke NTAG 21x cards, reset their 4-digit PIN, or inspect their ledger.
                </div>
              ) : (
                <>
                  <div className="bg-slate-900 border border-indigo-500/40 rounded-2xl p-5 space-y-4">
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <h3 className="text-lg font-bold text-white">{selectedMember.name}</h3>
                        <p className="text-xs font-mono text-slate-400">{selectedMember.phone}</p>
                      </div>
                      <div className="text-right">
                        <p className="text-xl font-black text-indigo-300">
                          {selectedMember.points_balance.toLocaleString()} pts
                        </p>
                        <span className="text-[11px] text-emerald-400 font-semibold">
                          {selectedMember.status}
                        </span>
                      </div>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <button
                        type="button"
                        onClick={() => setActiveTab('topups')}
                        className="w-full py-2.5 px-3 rounded-xl bg-emerald-600/20 hover:bg-emerald-600/30 border border-emerald-500/50 text-emerald-200 text-xs font-bold inline-flex items-center justify-center gap-1.5"
                      >
                        <Banknote className="w-4 h-4" /> Load Points (Cash / M-Pesa)
                      </button>
                      <button
                        type="button"
                        onClick={() => setActiveTab('cards')}
                        className="w-full py-2.5 px-3 rounded-xl bg-sky-600/20 hover:bg-sky-600/30 border border-sky-500/50 text-sky-200 text-xs font-bold inline-flex items-center justify-center gap-1.5"
                      >
                        <CreditCard className="w-4 h-4" /> Provision RFID Card
                      </button>
                    </div>

                    {/* Reset 4-Digit 2FA PIN */}
                    <form onSubmit={handleResetPin} className="pt-3 border-t border-slate-800 space-y-2">
                      <label className="text-xs font-semibold text-slate-300 flex items-center gap-1.5">
                        <KeyRound className="w-3.5 h-3.5 text-sky-400" />
                        {selectedMember.has_pin ? 'Reset 4-Digit 2FA PIN' : 'Set Mandatory 4-Digit 2FA PIN'}
                      </label>
                      <div className="flex gap-2">
                        <input
                          type="password"
                          inputMode="numeric"
                          pattern="\d{4}"
                          maxLength={4}
                          required
                          value={resetPinValue}
                          onChange={(e) => setResetPinValue(e.target.value.replace(/\D/g, '').slice(0, 4))}
                          placeholder="••••"
                          className="w-32 px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-sm font-mono tracking-widest text-center"
                        />
                        <button
                          type="submit"
                          disabled={busy || resetPinValue.length !== 4}
                          className="px-4 py-2 rounded-lg bg-sky-600 hover:bg-sky-500 disabled:opacity-40 text-white text-xs font-bold"
                        >
                          Save PIN
                        </button>
                      </div>
                    </form>

                    {/* Bound Cards */}
                    <div className="pt-3 border-t border-slate-800 space-y-2">
                      <p className="text-xs font-semibold text-slate-300">Linked NTAG 21x Cards</p>
                      {selectedMember.cards.length === 0 ? (
                        <p className="text-xs text-slate-500">No RFID cards provisioned yet.</p>
                      ) : (
                        selectedMember.cards.map((c) => (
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

                  {/* Immutable Member Ledger */}
                  <div className="bg-slate-900 border border-slate-800 rounded-2xl p-5 space-y-3">
                    <h4 className="text-xs font-bold uppercase tracking-wider text-slate-400">
                      Recent Points Ledger
                    </h4>
                    {loadingLedger ? (
                      <p className="text-xs text-slate-400">Loading ledger…</p>
                    ) : memberLedger.length === 0 ? (
                      <p className="text-xs text-slate-500">No transactions yet.</p>
                    ) : (
                      <div className="divide-y divide-slate-800 max-h-64 overflow-y-auto">
                        {memberLedger.map((tx) => {
                          const pos = tx.points_delta >= 0;
                          return (
                            <div key={tx.txn_id} className="py-2 flex items-center justify-between gap-2 text-xs">
                              <div className="flex items-center gap-2 min-w-0">
                                {pos ? (
                                  <ArrowDownLeft className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                                ) : (
                                  <ArrowUpRight className="w-3.5 h-3.5 text-indigo-400 shrink-0" />
                                )}
                                <div className="min-w-0">
                                  <p className="text-white font-medium truncate">
                                    {tx.type}
                                    {tx.payment_method ? ` · ${formatPaymentMethodLabel(tx.payment_method)}` : ''}{' '}
                                    {tx.mpesa_receipt || tx.receipt_ref || tx.pos_order_id || ''}
                                  </p>
                                  <p className="text-[11px] text-slate-400">
                                    {new Date(tx.timestamp).toLocaleString()}
                                    {tx.verified_by ? ` · Verified by ${tx.verified_by}` : ''}
                                  </p>
                                </div>
                              </div>
                              <span className={`font-bold shrink-0 ${pos ? 'text-emerald-400' : 'text-rose-300'}`}>
                                {pos ? '+' : ''}
                                {tx.points_delta} pts
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>
          </div>
          </div>
        )}

        {/* TAB 1B: MANUAL CASH / OFFLINE M-PESA TOP-UPS & VERIFICATION QUEUE */}
        {activeTab === 'topups' && cfg.enabled && isCloudAuthorized && (
          <div className="space-y-5">
            {offlineTopupQueue.length > 0 && (
              <div className="bg-amber-950/60 border border-amber-500/50 rounded-2xl p-4 flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-start gap-2.5 text-xs text-amber-100">
                  <CloudOff className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                  <div>
                    <p className="font-bold">
                      {offlineTopupQueue.length} Offline Manual Top-Up{offlineTopupQueue.length === 1 ? '' : 's'} Waiting to Sync
                    </p>
                    <p className="text-amber-200/80 mt-0.5">
                      Recorded while offline with unique idempotency keys so points will never double-credit on sync.
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  disabled={syncingOfflineQueue}
                  onClick={() => syncOfflineTopUpQueue(false)}
                  className="px-4 py-2 rounded-lg bg-amber-500 hover:bg-amber-400 disabled:opacity-40 text-slate-950 text-xs font-bold inline-flex items-center gap-1.5"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${syncingOfflineQueue ? 'animate-spin' : ''}`} />
                  {syncingOfflineQueue ? 'Syncing…' : 'Sync Queued Top-Ups Now'}
                </button>
              </div>
            )}

            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
              {/* Left: Direct Counter Verification (Cash / Offline M-Pesa) */}
              <form
                onSubmit={handleDirectManualTopUp}
                className="lg:col-span-6 bg-slate-900 border border-slate-800 rounded-2xl p-5 space-y-4 h-fit"
              >
                <div>
                  <h2 className="text-sm font-bold text-white flex items-center gap-2">
                    <Banknote className="w-4 h-4 text-emerald-400" /> Counter Manual Top-Up (Cash / Offline M-Pesa)
                  </h2>
                  <p className="text-xs text-slate-400 mt-1">
                    Receive Cash or verify an offline M-Pesa confirmation message at reception and credit the member&apos;s points wallet immediately for normal RFID card redemption.
                  </p>
                </div>

                <div>
                  <label className="block text-xs text-slate-300 mb-1">Member Account</label>
                  <select
                    required
                    value={selectedMember?.member_id ?? ''}
                    onChange={(e) => {
                      const found = directory.find((m) => m.member_id === e.target.value) ?? null;
                      if (found) selectMember(found);
                    }}
                    className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-xs"
                  >
                    <option value="">— Select registered member —</option>
                    {directory.map((m) => (
                      <option key={m.member_id} value={m.member_id}>
                        {m.name} ({m.phone}) — {m.points_balance.toLocaleString()} pts
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-xs text-slate-300 mb-1">Payment Method</label>
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => setManualTopupMethod('CASH')}
                      className={`py-2.5 px-3 rounded-xl text-xs font-bold border transition-colors ${
                        manualTopupMethod === 'CASH'
                          ? 'bg-emerald-600/20 border-emerald-500 text-emerald-300'
                          : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-white'
                      }`}
                    >
                      Cash at Counter
                    </button>
                    <button
                      type="button"
                      onClick={() => setManualTopupMethod('MPESA_MANUAL')}
                      className={`py-2.5 px-3 rounded-xl text-xs font-bold border transition-colors ${
                        manualTopupMethod === 'MPESA_MANUAL'
                          ? 'bg-emerald-600/20 border-emerald-500 text-emerald-300'
                          : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-white'
                      }`}
                    >
                      Offline M-Pesa (Code)
                    </button>
                  </div>
                </div>

                <div className="grid grid-cols-4 gap-2">
                  {[500, 1000, 2000, 5000].map((amt) => (
                    <button
                      key={amt}
                      type="button"
                      onClick={() => setManualTopupAmount(String(amt))}
                      className={`py-1.5 rounded-lg text-xs font-semibold border ${
                        manualTopupAmount === String(amt)
                          ? 'bg-indigo-600 border-indigo-500 text-white'
                          : 'bg-slate-950 border-slate-800 text-slate-300 hover:border-slate-600'
                      }`}
                    >
                      KES {amt.toLocaleString()}
                    </button>
                  ))}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs text-slate-300 mb-1">Amount Received (KES)</label>
                    <input
                      type="number"
                      min={1}
                      max={500000}
                      step={1}
                      required
                      value={manualTopupAmount}
                      onChange={(e) => setManualTopupAmount(e.target.value)}
                      className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-sm font-bold"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-slate-300 mb-1">
                      {manualTopupMethod === 'MPESA_MANUAL'
                        ? 'M-Pesa Confirmation Code (Required)'
                        : 'Cash Receipt Ref (Optional)'}
                    </label>
                    <input
                      type="text"
                      required={manualTopupMethod === 'MPESA_MANUAL'}
                      value={manualTopupRef}
                      onChange={(e) => setManualTopupRef(e.target.value.toUpperCase())}
                      placeholder={manualTopupMethod === 'MPESA_MANUAL' ? 'e.g. TL48ABCD9X' : 'Auto-generated if blank'}
                      className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-sm font-mono uppercase"
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-xs text-slate-300 mb-1">Verification Notes (Optional)</label>
                  <input
                    type="text"
                    value={manualTopupNotes}
                    onChange={(e) => setManualTopupNotes(e.target.value)}
                    placeholder="e.g. Verified SMS on reception phone / Paid cash at front desk"
                    className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-xs"
                  />
                </div>

                <div className="p-3 rounded-xl bg-slate-950 border border-slate-800 flex items-center justify-between text-xs">
                  <span className="text-slate-400">
                    Points to credit ({rules?.kes_to_points_rate ?? 1} pt / KES):
                  </span>
                  <span className="text-base font-black text-emerald-400">
                    +{previewManualPoints.toLocaleString()} pts
                  </span>
                </div>

                <button
                  type="submit"
                  disabled={submittingManualTopup || !selectedMember}
                  className="w-full py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white text-xs font-bold"
                >
                  {submittingManualTopup
                    ? 'Verifying & Crediting Points…'
                    : `Verify ${formatPaymentMethodLabel(manualTopupMethod)} & Credit +${previewManualPoints.toLocaleString()} pts`}
                </button>
              </form>

              {/* Right: Pending Member-Submitted Manual Payment Proofs */}
              <div className="lg:col-span-6 bg-slate-900 border border-slate-800 rounded-2xl p-5 space-y-4">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <h2 className="text-sm font-bold text-white">
                      Pending Member Payment Proofs ({pendingTopups.length})
                    </h2>
                    <p className="text-xs text-slate-400 mt-0.5">
                      Offline M-Pesa codes and Cash notices submitted via the Member Portal awaiting cashier confirmation.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={loadPendingTopups}
                    disabled={loadingTopups}
                    className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs inline-flex items-center gap-1"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${loadingTopups ? 'animate-spin' : ''}`} />
                    Refresh
                  </button>
                </div>

                {pendingTopups.length === 0 ? (
                  <div className="p-6 rounded-xl bg-slate-950 border border-slate-800 text-center text-xs text-slate-400">
                    No pending manual top-up proofs right now. Members can submit offline M-Pesa confirmation codes or Cash notices from the Member Portal, or you can credit directly on the left.
                  </div>
                ) : (
                  <div className="space-y-3 max-h-[500px] overflow-y-auto">
                    {pendingTopups.map((req) => (
                      <div
                        key={req.request_id}
                        className="p-4 rounded-xl bg-slate-950 border border-slate-800 space-y-3"
                      >
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0">
                            <div className="flex items-center gap-2 flex-wrap">
                              <p className="text-sm font-bold text-white truncate">
                                {req.member_name || 'Member'}
                              </p>
                              <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-indigo-950 text-indigo-300 border border-indigo-700/60">
                                {formatPaymentMethodLabel(req.payment_method)}
                              </span>
                            </div>
                            <p className="text-xs font-mono text-slate-400 mt-0.5">
                              {req.member_phone || req.payer_phone}
                              {req.payment_reference ? ` · Ref: ${req.payment_reference}` : ''}
                            </p>
                            {req.notes && (
                              <p className="text-xs text-slate-300 mt-1">{req.notes}</p>
                            )}
                            <p className="text-[11px] text-slate-500 mt-1">
                              Submitted {new Date(req.created_at).toLocaleString()}
                            </p>
                          </div>
                          <div className="text-right shrink-0">
                            <p className="text-sm font-black text-emerald-400">
                              +{req.points_expected.toLocaleString()} pts
                            </p>
                            <p className="text-xs text-slate-400">
                              KES {req.amount_kes.toLocaleString()}
                            </p>
                          </div>
                        </div>

                        <div className="flex gap-2">
                          <button
                            type="button"
                            disabled={topupReviewBusyId === req.request_id}
                            onClick={() => handleApproveManualTopUp(req)}
                            className="flex-1 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white text-xs font-bold"
                          >
                            {topupReviewBusyId === req.request_id
                              ? 'Crediting…'
                              : 'Verify & Credit Points'}
                          </button>
                          <button
                            type="button"
                            disabled={topupReviewBusyId === req.request_id}
                            onClick={() => handleRejectManualTopUp(req)}
                            className="px-4 py-2 rounded-lg bg-slate-900 hover:bg-rose-950 border border-rose-800/60 text-rose-300 text-xs font-semibold"
                          >
                            Decline
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        )}

        {/* TAB 2: USB PN532 & SMARTPHONE NFC CARD PROVISIONER */}
        {activeTab === 'cards' && cfg.enabled && isCloudAuthorized && (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <div className="bg-slate-900 border border-slate-800 rounded-2xl p-5 space-y-4">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-bold text-white flex items-center gap-2">
                  <CreditCard className="w-4 h-4 text-sky-400" /> Issue / Provision Member RFID Card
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
                    <XCircle className="w-3.5 h-3.5" /> Cancel Scan
                  </button>
                )}
              </div>

              {/* Desktop USB PN532 Serial Reader Status & Optional COM Port Override */}
              {isDesktopTauriRuntime() && (
                <div className="p-3.5 rounded-xl bg-slate-950 border border-slate-800 space-y-2.5 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-slate-200 flex items-center gap-1.5">
                      <Usb className="w-3.5 h-3.5 text-sky-400" />
                      {pn532Status?.connected
                        ? `${pn532Status.firmware || 'PN532'} bound to ${pn532Status.port} (115200 baud)`
                        : 'USB-Serial PN532 Reader (CH340 VID:1A86 PID:7523)'}
                    </span>
                    <button
                      type="button"
                      onClick={() => refreshPn532Reader()}
                      disabled={checkingReader}
                      className="px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-300 text-[11px] inline-flex items-center gap-1"
                    >
                      <RefreshCw className={`w-3 h-3 ${checkingReader ? 'animate-spin' : ''}`} />
                      Refresh
                    </button>
                  </div>
                  {pn532Status && !pn532Status.connected && pn532Status.error && (
                    <p className="text-[11px] text-amber-300">{pn532Status.error}</p>
                  )}
                  <div className="flex gap-2 items-center">
                    <input
                      type="text"
                      value={pn532PortInput}
                      onChange={(e) => setPn532PortInput(e.target.value.toUpperCase())}
                      placeholder="Auto-detect CH340 (or override e.g. COM5)"
                      className="flex-1 px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-white text-[11px] font-mono"
                    />
                    <button
                      type="button"
                      onClick={() => {
                        setPn532PortOverride(pn532PortInput.trim() || null);
                        refreshPn532Reader(pn532PortInput.trim() || null);
                        toast.success(
                          pn532PortInput.trim()
                            ? `COM override set to ${pn532PortInput.trim()}`
                            : 'Restored CH340 auto-detection',
                        );
                      }}
                      className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-white text-[11px] font-semibold"
                    >
                      Apply Port
                    </button>
                  </div>
                </div>
              )}

              <div>
                <label className="block text-xs text-slate-400 mb-1">Assign Card to Member</label>
                <select
                  value={selectedMember?.member_id ?? ''}
                  onChange={(e) => {
                    const found = directory.find((m) => m.member_id === e.target.value) ?? null;
                    if (found) selectMember(found);
                  }}
                  className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-xs"
                >
                  <option value="">— Select registered member —</option>
                  {directory.map((m) => (
                    <option key={m.member_id} value={m.member_id}>
                      {m.name} ({m.phone}) — {m.points_balance} pts
                    </option>
                  ))}
                </select>
              </div>

              {nfcCaps.supported && nfcCaps.enabled && (
                <button
                  type="button"
                  onClick={handleScanBlankCard}
                  disabled={nfcBusy !== 'idle'}
                  className="w-full py-3.5 rounded-xl bg-sky-600/20 hover:bg-sky-600/30 border-2 border-dashed border-sky-400 text-sky-200 font-bold text-xs flex items-center justify-center gap-2"
                >
                  <Radio className={`w-4 h-4 ${nfcBusy === 'reading' ? 'animate-ping' : ''}`} />
                  {nfcBusy === 'reading'
                    ? nfcCaps.driver === 'pn532-serial'
                      ? `Place M1 / NTAG card flat on USB reader (${nfcCaps.port})…`
                      : 'Hold blank card against phone…'
                    : 'Step 1: Tap Blank Card to Read UID & Chip'}
                </button>
              )}

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-slate-400 mb-1">
                    {chipType === 'MIFARE_CLASSIC_1K' ? 'Card 4-Byte UID' : 'Card 7-Byte UID'}
                  </label>
                  <input
                    type="text"
                    value={manualUid}
                    onChange={(e) => setManualUid(e.target.value.toUpperCase())}
                    placeholder={chipType === 'MIFARE_CLASSIC_1K' ? 'A1B2C3D4' : '04A1B2C3D4E5F6'}
                    className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-xs font-mono"
                  />
                </div>
                <div>
                  <label className="block text-xs text-slate-400 mb-1">Card Hardware Type</label>
                  <select
                    value={chipType}
                    onChange={(e) => setChipType(e.target.value as MemberCardChipType)}
                    className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-xs"
                  >
                    <option value="MIFARE_CLASSIC_1K">MIFARE Classic 1K (M1 — Block 4)</option>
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

              <button
                type="button"
                onClick={handleProvisionAndWrite}
                disabled={
                  !selectedMember ||
                  busy ||
                  nfcBusy !== 'idle' ||
                  (!manualUid.trim() && !(chipType === 'MIFARE_CLASSIC_1K' && nfcCaps.driver === 'pn532-serial' && nfcCaps.enabled))
                }
                className="w-full py-3 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 text-white text-xs font-bold"
              >
                {nfcBusy === 'reading'
                  ? 'Waiting for M1 Card on USB PN532 Reader…'
                  : nfcBusy === 'writing'
                    ? chipType === 'MIFARE_CLASSIC_1K'
                      ? 'Writing 16-Byte Token to Sector 1, Block 4 & Verifying…'
                      : 'Hold Card Flat Against Device — Writing & Locking…'
                    : busy
                      ? 'Binding Verified Card in Cloud…'
                      : chipType === 'MIFARE_CLASSIC_1K'
                        ? 'Issue / Provision MIFARE Classic 1K Card (Write Block 4 + Verify)'
                        : 'Step 2: Bind to Member & Write NTAG 21x Card'}
              </button>

              {lastWrite && (
                <div className="p-3.5 rounded-xl bg-emerald-950/60 border border-emerald-700/60 text-xs text-emerald-200 space-y-1">
                  <p className="font-bold flex items-center gap-1.5">
                    <CheckCircle2 className="w-4 h-4 text-emerald-400" /> {lastWrite.message}
                  </p>
                  <p className="font-mono text-[11px] break-all">
                    UID: {lastWrite.uid} · Chip: {lastWrite.chipType}
                    {lastWrite.blockWritten ? ` · Sector 1 Block ${lastWrite.blockWritten} Verified` : ''}
                    {lastWrite.authKeyUsed ? ` · ${lastWrite.authKeyUsed}` : ''}
                    {lastWrite.port ? ` · ${lastWrite.port}` : ''}
                  </p>
                </div>
              )}
            </div>

            <div className="bg-slate-900 border border-slate-800 rounded-2xl p-5 space-y-3 h-fit">
              <h2 className="text-sm font-bold text-white">Test Read Any Member RFID Card</h2>
              <p className="text-xs text-slate-400">
                Verify a newly provisioned MIFARE Classic 1K (4-byte UID + Block 4 token) or NTAG 21x card before handing it to the member.
              </p>
              <button
                type="button"
                onClick={handleTestReadCard}
                disabled={!nfcCaps.supported || !nfcCaps.enabled || nfcBusy !== 'idle'}
                className="px-4 py-2.5 rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-white text-xs font-semibold"
              >
                Tap Card to Inspect UID &amp; Stored Token
              </button>
              {testRead && (
                <div className="p-3.5 rounded-xl bg-slate-950 border border-slate-800 text-xs font-mono space-y-1 text-slate-300">
                  <div>
                    UID: {testRead.uid} ({testRead.chipType || 'RFID'})
                    {testRead.sak !== undefined ? ` · SAK 0x${testRead.sak.toString(16).padStart(2, '0').toUpperCase()}` : ''}
                  </div>
                  {testRead.chipType === 'MIFARE_CLASSIC_1K' ? (
                    <>
                      <div>Auth Key: {testRead.authKeyUsed || 'Default'}</div>
                      <div className="break-all">
                        Sector 1, Block 4:{' '}
                        {testRead.isBlank ? (
                          <span className="text-amber-400">(blank / unprovisioned)</span>
                        ) : (
                          <span className="text-emerald-400">{testRead.block4TokenHex}</span>
                        )}
                      </div>
                    </>
                  ) : (
                    <>
                      <div>Hardware Counter: {testRead.hardwareCounter ?? 'N/A'}</div>
                      <div className="break-all">NDEF URI: {testRead.ndefUri || '(blank)'}</div>
                      {testRead.parsedTap && (
                        <div className="text-emerald-400">
                          Parsed Mirror OK · Ctr #{testRead.parsedTap.ctr} · Token {testRead.parsedTap.cardToken.slice(0, 10)}…
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>
          </div>
        )}

        {/* TAB 3: DISCOUNT & POINTS RULES */}
        {activeTab === 'discounts' && cfg.enabled && isCloudAuthorized && (
          <form
            onSubmit={handleSaveRules}
            className="max-w-xl bg-slate-900 border border-slate-800 rounded-2xl p-5 space-y-4"
          >
            <div>
              <h2 className="text-base font-bold text-white flex items-center gap-2">
                <Percent className="w-5 h-5 text-emerald-400" /> Member Discount Rates &amp; Points Conversion
              </h2>
              <p className="text-xs text-slate-400 mt-1">
                Registered Members automatically receive these discounted rates whenever settling a POS order with purchased points.
              </p>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs text-slate-300 mb-1">Default Member Discount (%)</label>
                <input
                  type="number"
                  min={0}
                  max={100}
                  step="0.5"
                  required
                  value={discountPctInput}
                  onChange={(e) => setDiscountPctInput(e.target.value)}
                  className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-sm font-bold"
                />
              </div>
              <div>
                <label className="block text-xs text-slate-300 mb-1">Points per 1 KES (Exchange Rate)</label>
                <input
                  type="number"
                  min={0.01}
                  step="0.01"
                  required
                  value={pointsRateInput}
                  onChange={(e) => setPointsRateInput(e.target.value)}
                  className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-sm font-bold"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs text-slate-300 mb-1">
                Optional Per-SKU Member Price / Discount Overrides (JSON)
              </label>
              <textarea
                rows={5}
                value={skuOverridesJson}
                onChange={(e) => setSkuOverridesJson(e.target.value)}
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-xs font-mono"
                placeholder='{"TUSKER-500": {"memberPriceKes": 250}}'
              />
            </div>

            <div>
              <label className="block text-xs text-slate-300 mb-1">
                Manual M-Pesa / Cash Payment Instructions (Shown in Member Portal)
              </label>
              <textarea
                rows={3}
                value={manualInstructionsInput}
                onChange={(e) => setManualInstructionsInput(e.target.value)}
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-xs"
                placeholder="e.g. Pay via M-Pesa Till 123456 or Cash at Reception, then submit your M-Pesa code or verify with the cashier."
              />
            </div>

            <label className="p-3.5 rounded-xl bg-slate-950 border border-slate-800 text-xs text-slate-300 flex items-center justify-between gap-3 cursor-pointer">
              <div className="flex items-start gap-2">
                <KeyRound className="w-4 h-4 text-sky-400 shrink-0 mt-0.5" />
                <div>
                  <p className="font-bold text-white">
                    Require Member 4-Digit PIN at Checkout (Optional 2FA)
                  </p>
                  <p className="text-[11px] text-slate-400 mt-0.5">
                    Disabled by default for streamlined <strong>1FA card-only tap</strong> checkout. Turn on at any time to re-enable PIN verification without changing cards or accounts.
                  </p>
                </div>
              </div>
              <input
                type="checkbox"
                checked={requirePinInput}
                onChange={(e) => setRequirePinInput(e.target.checked)}
                className="w-5 h-5 accent-indigo-600 shrink-0"
              />
            </label>

            <button
              type="submit"
              disabled={savingRules}
              className="px-5 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white text-xs font-bold"
            >
              {savingRules ? 'Saving…' : 'Save Discount & Points Rules'}
            </button>
          </form>
        )}
      </div>
    </Layout>
  );
}
