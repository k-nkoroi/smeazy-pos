import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MembersApiClient,
  SmeazyPosLoyaltyAdapter,
  createHttpSmeazyPosTransport,
  type SmeazyPosTransport,
} from '../../modules/members-program/src/index.ts';
import {
  deriveCardPassword as awsDeriveCardPassword,
  deriveCardToken as awsDeriveCardToken,
  deriveMifareBlock4TokenHex as awsDeriveMifareBlock4TokenHex,
} from '../../infra/members-program/src/lib/ntag21x.ts';
import { SimulatedNtag21xTag } from '../../tools/card-provisioner/src/acr122u.ts';
import {
  Pn532SerialClient,
  SimulatedPn532M1Transport,
} from '../../tools/card-provisioner/src/pn532Serial.ts';
import {
  deriveCardPassword,
  deriveCardToken,
  deriveMifareBlock4TokenHex,
} from '../supabase/functions/_shared/crypto.ts';
import type { DarajaClient, StkQueryResponse } from '../supabase/functions/_shared/daraja.ts';
import {
  handleMembersApiRequest,
  handleMpesaWebhookRequest,
  handleStkReconcilerRequest,
  type RouterDeps,
  type SupabaseAuthUser,
} from '../supabase/functions/_shared/router.ts';
import type {
  AtomicApproveManualTopUpResult,
  AtomicManualTopUpResult,
  AtomicRedeemResult,
  IdemLockRow,
  ManualTopUpRequestRow,
  MemberCardRow,
  MemberLedgerRow,
  MemberProfileRow,
  MemberRegistrationRequestRow,
  MpesaCallbackQueueRow,
  PosQuoteRow,
  ProgramSettings,
  SupabaseMembersStore,
} from '../supabase/functions/_shared/store.ts';

/** In-memory mirror of `supabase-members/schema.sql` tables & PostgreSQL ACID RPCs. */
class InMemorySupabaseMembersStore implements SupabaseMembersStore {
  members = new Map<string, MemberProfileRow>();
  cards = new Map<string, MemberCardRow>();
  ledger: MemberLedgerRow[] = [];
  locks = new Map<string, IdemLockRow>();
  quotes = new Map<string, PosQuoteRow>();
  queue = new Map<string, MpesaCallbackQueueRow>();
  requests = new Map<string, MemberRegistrationRequestRow>();
  manualTopupRequests = new Map<string, ManualTopUpRequestRow>();
  settings: ProgramSettings = {
    kesToPointsRate: 1,
    pinThresholdPoints: 500,
    requireMemberPin: undefined,
    discountRules: {
      defaultDiscountPct: 10,
      skuOverrides: { 'TUSKER-500': { memberPriceKes: 250 } },
    },
    manualPaymentInstructions: 'Pay via M-Pesa Paybill 522522 or Cash at reception, then verify with the cashier.',
  };
  nowFn: () => Date;

  constructor(nowFn: () => Date = () => new Date()) {
    this.nowFn = nowFn;
  }

  async getProgramSettings() {
    return this.settings;
  }
  async updateProgramSettings(patch: Partial<ProgramSettings>) {
    this.settings = {
      kesToPointsRate: patch.kesToPointsRate ?? this.settings.kesToPointsRate,
      pinThresholdPoints: patch.pinThresholdPoints ?? this.settings.pinThresholdPoints,
      requireMemberPin: patch.requireMemberPin ?? this.settings.requireMemberPin,
      discountRules: patch.discountRules ?? this.settings.discountRules,
      manualPaymentInstructions: patch.manualPaymentInstructions ?? this.settings.manualPaymentInstructions,
    };
    return this.settings;
  }
  async listMembers(search?: string, limit = 100) {
    const q = search?.trim().toLowerCase();
    return Array.from(this.members.values())
      .filter((m) => !q || m.name.toLowerCase().includes(q) || m.phone.includes(q))
      .slice(0, limit);
  }
  async getMemberById(id: string) {
    return this.members.get(id) ?? null;
  }
  async getMemberByAuthUserId(authUserId: string) {
    return Array.from(this.members.values()).find((m) => m.auth_user_id === authUserId) ?? null;
  }
  async getMemberByPhone(phone: string) {
    return Array.from(this.members.values()).find((m) => m.phone === phone) ?? null;
  }
  async createMemberProfile(input: {
    auth_user_id?: string | null;
    phone: string;
    name: string;
    pin_hash?: string | null;
  }): Promise<MemberProfileRow> {
    const now = this.nowFn().toISOString();
    const row: MemberProfileRow = {
      member_id: crypto.randomUUID(),
      auth_user_id: input.auth_user_id ?? null,
      phone: input.phone,
      name: input.name,
      status: 'ACTIVE',
      points_balance: 0,
      pin_hash: input.pin_hash ?? null,
      always_require_pin: false,
      failed_pin_attempts: 0,
      created_at: now,
      updated_at: now,
    };
    this.members.set(row.member_id, row);
    return row;
  }
  async updateMemberProfile(
    memberId: string,
    patch: Partial<
      Pick<
        MemberProfileRow,
        'auth_user_id' | 'status' | 'pin_hash' | 'always_require_pin' | 'failed_pin_attempts'
      >
    >,
  ) {
    const cur = this.members.get(memberId);
    if (!cur) throw new Error('Member not found');
    Object.assign(cur, patch, { updated_at: this.nowFn().toISOString() });
  }
  async getCardByUid(uid: string) {
    return this.cards.get(uid) ?? null;
  }
  async listCardsByMember(memberId: string) {
    return Array.from(this.cards.values()).filter((c) => c.member_id === memberId);
  }
  async upsertCard(
    card: Omit<MemberCardRow, 'provisioned_at' | 'replay_attempts'> & { replay_attempts?: number },
  ): Promise<MemberCardRow> {
    const existing = this.cards.get(card.card_uid);
    const row: MemberCardRow = {
      ...card,
      replay_attempts: card.replay_attempts ?? existing?.replay_attempts ?? 0,
      provisioned_at: existing?.provisioned_at ?? this.nowFn().toISOString(),
    };
    this.cards.set(row.card_uid, row);
    return row;
  }
  async revokeCard(cardUid: string, reason: string) {
    const c = this.cards.get(cardUid);
    if (!c) return;
    c.status = 'REVOKED';
    c.revoked_at = this.nowFn().toISOString();
    c.revoked_reason = reason;
  }
  async listLedgerByMember(memberId: string, limit: number) {
    return this.ledger
      .filter((t) => t.member_id === memberId)
      .slice()
      .reverse()
      .slice(0, limit);
  }
  async createQuote(quote: Omit<PosQuoteRow, 'created_at'>): Promise<PosQuoteRow> {
    const row: PosQuoteRow = { ...quote, created_at: this.nowFn().toISOString() };
    this.quotes.set(row.quote_id, row);
    return row;
  }
  async getQuote(quoteId: string) {
    return this.quotes.get(quoteId) ?? null;
  }
  async createPendingStkLock(lock: {
    checkout_request_id: string;
    member_id: string;
    amount_kes: number;
    phone: string;
  }) {
    const now = this.nowFn().toISOString();
    this.locks.set(lock.checkout_request_id, {
      idempotency_key: lock.checkout_request_id,
      checkout_request_id: lock.checkout_request_id,
      status: 'PENDING',
      member_id: lock.member_id,
      amount_kes: lock.amount_kes,
      phone: lock.phone,
      created_at: now,
      updated_at: now,
    });
  }
  async getIdemLock(key: string) {
    return this.locks.get(key) ?? null;
  }
  async listStalePendingStkLocks(olderThanIso: string, limit: number) {
    return Array.from(this.locks.values())
      .filter((l) => l.status === 'PENDING' && l.created_at < olderThanIso)
      .slice(0, limit);
  }
  async markStkLockFailed(checkoutRequestId: string, reason: string) {
    const l = this.locks.get(checkoutRequestId);
    if (l && l.status === 'PENDING') {
      l.status = 'FAILED';
      l.result_desc = reason;
      l.updated_at = this.nowFn().toISOString();
    }
  }
  async enqueueMpesaCallback(checkoutRequestId: string, rawPayload: unknown) {
    const id = crypto.randomUUID();
    this.queue.set(id, {
      id,
      checkout_request_id: checkoutRequestId,
      raw_payload: rawPayload,
      status: 'PENDING',
      attempts: 0,
      created_at: this.nowFn().toISOString(),
    });
    return id;
  }
  async listPendingCallbacks(limit: number) {
    return Array.from(this.queue.values())
      .filter((q) => q.status === 'PENDING' || q.status === 'RETRY')
      .slice(0, limit);
  }
  async updateCallbackQueueRow(
    id: string,
    patch: { status: MpesaCallbackQueueRow['status']; attempts?: number; last_error?: string | null },
  ) {
    const row = this.queue.get(id);
    if (row) Object.assign(row, patch);
  }

  async createRegistrationRequest(input: {
    name: string;
    email: string;
    phone: string;
    pin_hash?: string | null;
    password_encrypted?: string | null;
    notes?: string | null;
  }): Promise<MemberRegistrationRequestRow> {
    const now = this.nowFn().toISOString();
    const row: MemberRegistrationRequestRow = {
      request_id: crypto.randomUUID(),
      name: input.name,
      email: input.email.toLowerCase(),
      phone: input.phone,
      pin_hash: input.pin_hash ?? null,
      password_encrypted: input.password_encrypted ?? null,
      notes: input.notes ?? null,
      status: 'PENDING',
      created_at: now,
      updated_at: now,
    };
    this.requests.set(row.request_id, row);
    return row;
  }

  async listRegistrationRequests(
    status?: 'PENDING' | 'APPROVED' | 'REJECTED',
    limit = 100,
  ): Promise<MemberRegistrationRequestRow[]> {
    return Array.from(this.requests.values())
      .filter((r) => !status || r.status === status)
      .slice(0, limit);
  }

  async getRegistrationRequestById(requestId: string): Promise<MemberRegistrationRequestRow | null> {
    return this.requests.get(requestId) ?? null;
  }

  async findLatestRegistrationRequestByEmail(
    email: string,
  ): Promise<MemberRegistrationRequestRow | null> {
    const clean = email.trim().toLowerCase();
    return (
      Array.from(this.requests.values())
        .filter((r) => r.email.toLowerCase() === clean)
        .reverse()[0] ?? null
    );
  }

  async findPendingRegistrationRequest(
    email: string,
    phone: string,
  ): Promise<MemberRegistrationRequestRow | null> {
    const cleanEmail = email.trim().toLowerCase();
    return (
      Array.from(this.requests.values()).find(
        (r) => r.status === 'PENDING' && (r.email.toLowerCase() === cleanEmail || r.phone === phone),
      ) ?? null
    );
  }

  async updateRegistrationRequest(
    requestId: string,
    patch: Partial<
      Pick<
        MemberRegistrationRequestRow,
        'status' | 'member_id' | 'reviewed_by' | 'reviewed_at' | 'review_notes' | 'password_encrypted'
      >
    >,
  ): Promise<MemberRegistrationRequestRow> {
    const cur = this.requests.get(requestId);
    if (!cur) throw new Error('Registration request not found');
    Object.assign(cur, patch, { updated_at: this.nowFn().toISOString() });
    return cur;
  }

  async createManualTopUpRequest(input: {
    member_id: string;
    payment_method: 'MPESA_MANUAL' | 'CASH';
    amount_kes: number;
    points_expected: number;
    payment_reference?: string | null;
    payer_phone?: string | null;
    notes?: string | null;
  }): Promise<ManualTopUpRequestRow> {
    const now = this.nowFn().toISOString();
    const row: ManualTopUpRequestRow = {
      request_id: crypto.randomUUID(),
      member_id: input.member_id,
      payment_method: input.payment_method,
      amount_kes: input.amount_kes,
      points_expected: input.points_expected,
      payment_reference: input.payment_reference ? input.payment_reference.trim().toUpperCase() : null,
      payer_phone: input.payer_phone ?? null,
      notes: input.notes ?? null,
      status: 'PENDING',
      created_at: now,
      updated_at: now,
    };
    this.manualTopupRequests.set(row.request_id, row);
    return row;
  }

  async listManualTopUpRequests(
    status?: 'PENDING' | 'APPROVED' | 'REJECTED',
    limit = 100,
  ): Promise<ManualTopUpRequestRow[]> {
    return Array.from(this.manualTopupRequests.values())
      .filter((r) => !status || r.status === status)
      .reverse()
      .slice(0, limit);
  }

  async listManualTopUpRequestsByMember(memberId: string, limit = 50): Promise<ManualTopUpRequestRow[]> {
    return Array.from(this.manualTopupRequests.values())
      .filter((r) => r.member_id === memberId)
      .reverse()
      .slice(0, limit);
  }

  async getManualTopUpRequestById(requestId: string): Promise<ManualTopUpRequestRow | null> {
    return this.manualTopupRequests.get(requestId) ?? null;
  }

  async hasMpesaReceiptBeenUsed(paymentReference: string): Promise<boolean> {
    const clean = paymentReference.trim().toUpperCase();
    if (!clean) return false;
    const inLedger = this.ledger.some((t) => (t.mpesa_receipt ?? '').trim().toUpperCase() === clean);
    const inReqs = Array.from(this.manualTopupRequests.values()).some(
      (r) =>
        r.payment_method === 'MPESA_MANUAL' &&
        (r.payment_reference ?? '').trim().toUpperCase() === clean &&
        (r.status === 'PENDING' || r.status === 'APPROVED'),
    );
    return inLedger || inReqs;
  }

  async rejectManualTopUpRequest(
    requestId: string,
    reviewedBy: string,
    reviewNotes?: string | null,
  ): Promise<ManualTopUpRequestRow> {
    const row = this.manualTopupRequests.get(requestId);
    if (!row) throw new Error('Manual top-up request not found');
    const now = this.nowFn().toISOString();
    row.status = 'REJECTED';
    row.reviewed_by = reviewedBy;
    row.reviewed_at = now;
    row.review_notes = reviewNotes ?? 'Declined';
    row.updated_at = now;
    return row;
  }

  async atomicCreditManualTopUp(params: {
    memberId: string;
    paymentMethod: 'MPESA_MANUAL' | 'CASH';
    amountKes: number;
    pointsToCredit: number;
    paymentReference?: string | null;
    idempotencyKey?: string | null;
    verifiedBy: string;
    notes?: string | null;
  }): Promise<AtomicManualTopUpResult> {
    const ref = (params.paymentReference ?? '').trim().toUpperCase();
    const idemKey =
      (params.idempotencyKey ?? '').trim() || `MANUAL_TXN#${crypto.randomUUID()}`;
    const existingLock = this.locks.get(idemKey);
    if (existingLock) {
      const m = this.members.get(params.memberId);
      const tx = this.ledger.find((t) => t.idempotency_key === idemKey);
      return { ok: true, already_processed: true, new_balance: m?.points_balance ?? 0, txn_id: tx?.txn_id };
    }
    if (params.paymentMethod === 'MPESA_MANUAL') {
      if (!ref) return { ok: false, code: 'BAD_REQUEST', message: 'M-Pesa confirmation code required' };
      const dupLedger = this.ledger.some((t) => (t.mpesa_receipt ?? '').trim().toUpperCase() === ref);
      if (dupLedger) {
        return { ok: false, code: 'DUPLICATE_RECEIPT', message: `M-Pesa confirmation code ${ref} has already been credited` };
      }
    }
    const member = this.members.get(params.memberId);
    if (!member) return { ok: false, code: 'MEMBER_NOT_FOUND', message: 'Member not found' };
    if (member.status !== 'ACTIVE') return { ok: false, code: 'WALLET_FROZEN', message: 'Member wallet is frozen' };
    const now = this.nowFn().toISOString();
    this.locks.set(idemKey, {
      idempotency_key: idemKey,
      status: 'COMPLETED',
      member_id: params.memberId,
      amount_kes: params.amountKes,
      mpesa_receipt: params.paymentMethod === 'MPESA_MANUAL' ? ref : null,
      receipt_ref: ref || null,
      created_at: now,
      updated_at: now,
    });
    member.points_balance += params.pointsToCredit;
    const txnId = crypto.randomUUID();
    this.ledger.push({
      txn_id: txnId,
      member_id: params.memberId,
      type: 'TOPUP',
      points_delta: params.pointsToCredit,
      kes_equivalent: params.amountKes,
      mpesa_receipt: params.paymentMethod === 'MPESA_MANUAL' ? ref : null,
      receipt_ref: ref || null,
      payment_method: params.paymentMethod,
      verified_by: params.verifiedBy,
      idempotency_key: idemKey,
      notes: params.notes ?? null,
      created_at: now,
    });
    return { ok: true, already_processed: false, new_balance: member.points_balance, txn_id: txnId };
  }

  async atomicApproveManualTopUpRequest(params: {
    requestId: string;
    pointsToCredit: number;
    reviewedBy: string;
    reviewNotes?: string | null;
  }): Promise<AtomicApproveManualTopUpResult> {
    const req = this.manualTopupRequests.get(params.requestId);
    if (!req) return { ok: false, code: 'NOT_FOUND', message: 'Request not found' };
    if (req.status !== 'PENDING') return { ok: false, code: 'ALREADY_REVIEWED', message: 'Request already reviewed' };
    const idemKey =
      req.payment_method === 'MPESA_MANUAL' && req.payment_reference
        ? `MANUAL_MPESA#${req.payment_reference.trim().toUpperCase()}`
        : `MANUAL_REQ#${req.request_id}`;
    const credit = await this.atomicCreditManualTopUp({
      memberId: req.member_id,
      paymentMethod: req.payment_method,
      amountKes: req.amount_kes,
      pointsToCredit: params.pointsToCredit,
      paymentReference: req.payment_reference,
      idempotencyKey: idemKey,
      verifiedBy: params.reviewedBy,
      notes: params.reviewNotes || req.notes,
    });
    if (!credit.ok) return credit;
    const now = this.nowFn().toISOString();
    req.status = 'APPROVED';
    req.reviewed_by = params.reviewedBy;
    req.reviewed_at = now;
    req.review_notes = params.reviewNotes ?? null;
    req.txn_id = credit.txn_id ?? null;
    req.updated_at = now;
    return {
      ok: true,
      request_id: req.request_id,
      member_id: req.member_id,
      points_credited: params.pointsToCredit,
      new_balance: credit.new_balance,
      txn_id: credit.txn_id,
    };
  }

  async atomicCreditMpesaTopUp(params: {
    memberId: string;
    mpesaReceipt: string;
    checkoutRequestId?: string;
    amountKes: number;
    pointsToCredit: number;
  }) {
    const idemKey = `MPESA#${params.mpesaReceipt.trim()}`;
    const member = this.members.get(params.memberId);
    if (!member) throw new Error('Member not found');
    if (this.locks.has(idemKey)) {
      return { already_processed: true, new_balance: member.points_balance };
    }
    const now = this.nowFn().toISOString();
    this.locks.set(idemKey, {
      idempotency_key: idemKey,
      status: 'COMPLETED',
      member_id: params.memberId,
      amount_kes: params.amountKes,
      mpesa_receipt: params.mpesaReceipt,
      created_at: now,
      updated_at: now,
    });
    member.points_balance += params.pointsToCredit;
    const txnId = crypto.randomUUID();
    this.ledger.push({
      txn_id: txnId,
      member_id: params.memberId,
      type: 'TOPUP',
      points_delta: params.pointsToCredit,
      kes_equivalent: params.amountKes,
      mpesa_receipt: params.mpesaReceipt,
      idempotency_key: idemKey,
      created_at: now,
    });
    if (params.checkoutRequestId) {
      const stk = this.locks.get(params.checkoutRequestId);
      if (stk) {
        stk.status = 'COMPLETED';
        stk.mpesa_receipt = params.mpesaReceipt;
      }
    }
    return { already_processed: false, new_balance: member.points_balance, txn_id: txnId };
  }

  async atomicRedeemNtag21xPoints(params: {
    idempotencyKey: string;
    memberId: string;
    cardUid: string;
    newCounter: number;
    pointsCost: number;
    kesEquivalent: number;
    posOrderId: string;
    receiptRef: string;
  }): Promise<AtomicRedeemResult> {
    const existing = this.locks.get(params.idempotencyKey);
    if (existing?.status === 'COMPLETED') {
      const m = this.members.get(existing.member_id);
      return {
        ok: true,
        idempotent_replay: true,
        receipt_ref: existing.receipt_ref ?? undefined,
        remaining_points: m?.points_balance ?? 0,
        member_name: m?.name ?? 'Member',
      };
    }
    const member = this.members.get(params.memberId);
    if (!member) return { ok: false, code: 'MEMBER_NOT_FOUND', message: 'Member not found' };
    if (member.status !== 'ACTIVE') return { ok: false, code: 'WALLET_FROZEN', message: 'Wallet frozen' };
    if (member.points_balance < params.pointsCost) {
      return { ok: false, code: 'INSUFFICIENT_POINTS', message: 'Insufficient points balance' };
    }
    const card = this.cards.get(params.cardUid);
    if (!card) return { ok: false, code: 'CARD_NOT_FOUND', message: 'Card not found' };
    if (card.status !== 'ACTIVE') return { ok: false, code: 'CARD_REVOKED', message: 'Card revoked' };
    if (card.chip_type !== 'MIFARE_CLASSIC_1K' && params.newCounter <= card.last_ctr) {
      card.replay_attempts += 1;
      card.last_anomaly_at = this.nowFn().toISOString();
      return { ok: false, code: 'REPLAY_DETECTED', message: 'Replay or cloned card detected' };
    }

    const now = this.nowFn().toISOString();
    this.locks.set(params.idempotencyKey, {
      idempotency_key: params.idempotencyKey,
      status: 'COMPLETED',
      member_id: params.memberId,
      amount_kes: params.kesEquivalent,
      receipt_ref: params.receiptRef,
      created_at: now,
      updated_at: now,
    });
    member.points_balance -= params.pointsCost;
    card.last_ctr = card.chip_type === 'MIFARE_CLASSIC_1K' ? card.last_ctr + 1 : params.newCounter;
    const txnId = crypto.randomUUID();
    this.ledger.push({
      txn_id: txnId,
      member_id: params.memberId,
      type: 'REDEMPTION',
      points_delta: -params.pointsCost,
      kes_equivalent: params.kesEquivalent,
      pos_order_id: params.posOrderId,
      receipt_ref: params.receiptRef,
      idempotency_key: params.idempotencyKey,
      created_at: now,
    });
    return {
      ok: true,
      idempotent_replay: false,
      receipt_ref: params.receiptRef,
      remaining_points: member.points_balance,
      member_name: member.name,
      txn_id: txnId,
    };
  }
}

test('Web Crypto (Supabase Edge Functions) produces byte-for-byte identical NTAG 21x tokens & PWD/PACK as AWS Lambda', async () => {
  const masterKey = 'shared-master-key-for-supabase-and-aws-parity-2026';
  const uid = '04A1B2C3D4E5F6';
  const keyId = 'k-2026-12-10-v1';
  const memberId = 'member-parity-1';

  const supaTok = await deriveCardToken(masterKey, uid, keyId, memberId);
  const awsTok = awsDeriveCardToken(masterKey, uid, keyId, memberId);
  assert.equal(supaTok, awsTok);

  const supaPwd = await deriveCardPassword(masterKey, uid);
  const awsPwd = awsDeriveCardPassword(masterKey, uid);
  assert.deepEqual(supaPwd, awsPwd);

  const supaM1 = await deriveMifareBlock4TokenHex(masterKey, 'A1B2C3D4', keyId, memberId);
  const awsM1 = awsDeriveMifareBlock4TokenHex(masterKey, 'A1B2C3D4', keyId, memberId);
  assert.equal(supaM1, awsM1);
  assert.match(supaM1, /^[0-9A-F]{32}$/);
});

test('2nd-Supabase E2E: Daraja STK Top-Up -> Webhook -> Duplicate Skip -> 3m pg_cron Reconciler -> NTAG 21x Redemption -> Replay Block -> Freeze Lost Card', async () => {
  let clockMs = Date.parse('2026-12-10T10:00:00.000Z');
  const now = () => new Date(clockMs);
  const store = new InMemorySupabaseMembersStore(now);

  let stkSeq = 0;
  const queryMap = new Map<string, StkQueryResponse>();
  const daraja: DarajaClient = {
    async initiateStkPush() {
      stkSeq += 1;
      return {
        MerchantRequestID: `MR-SUPA-${stkSeq}`,
        CheckoutRequestID: `ws_CO_SUPA_${stkSeq}`,
        ResponseCode: '0',
        ResponseDescription: 'Success',
      };
    },
    async queryStkStatus(id) {
      return queryMap.get(id) ?? { ResponseCode: '0', ResponseDescription: 'Pending', CheckoutRequestID: id };
    },
  };

  const tokens = new Map<string, SupabaseAuthUser>([
    ['waitstaff-jwt', { id: 'waiter-auth-1', email: 'waiter@cotr.co.ke', name: 'Grace', role: 'waitstaff' }],
    ['member-jwt', { id: 'member-auth-1', email: 'david@club.co.ke', phone: '254711223344', name: 'David', role: 'member' }],
  ]);

  const deps: RouterDeps = {
    store,
    daraja,
    verifyAuthToken: async (jwt) => tokens.get(jwt) ?? null,
    secrets: {
      hmacMasterKey: 'supabase-members-hmac-master-secret-key-2026-0123456789',
      webhookSecretToken: 'supa-daraja-webhook-secret-998877',
      cronSecret: 'supa-pg-cron-secret-445566',
      webhookPublicBaseUrl: 'https://members-proj.supabase.co/functions/v1/mpesa-webhook',
      tapBaseUrl: 'https://members.smeazypos.app',
      // Verify optional 2FA gate works when explicitly enabled
      requireMemberPin: true,
    },
    now,
  };

  // Bridge MembersApiClient directly over our Edge Function router via custom fetchFn!
  let sawApiKeyHeader = false;
  const edgeFetch: typeof fetch = async (input, init) => {
    const req = new Request(String(input), init);
    if (req.headers.get('apikey') === 'sb_publishable_members_anon_test') {
      sawApiKeyHeader = true;
    }
    return handleMembersApiRequest(req, deps);
  };

  const memberClient = new MembersApiClient({
    config: {
      enabled: true,
      provider: 'supabase',
      supabaseUrl: 'https://members-proj.supabase.co',
      supabaseAnonKey: 'sb_publishable_members_anon_test',
    },
    getCognitoJwt: () => 'member-jwt',
    fetchFn: edgeFetch,
  });

  const waitstaffClient = new MembersApiClient({
    config: {
      enabled: true,
      provider: 'supabase',
      supabaseUrl: 'https://members-proj.supabase.co',
      supabaseAnonKey: 'sb_publishable_members_anon_test',
    },
    getCognitoJwt: () => 'waitstaff-jwt',
    fetchFn: edgeFetch,
  });

  // 1. Member opens portal -> auto-bootstraps profile & sets PIN 1234
  const initialProfile = await memberClient.getMemberProfile();
  assert.equal(initialProfile.points_balance, 0);
  assert.equal(sawApiKeyHeader, true);
  await memberClient.setMemberPin({ pin: '1234', always_require_pin: false });

  // 2. Member initiates KES 1,500 M-Pesa STK top-up
  const topup1 = await memberClient.initiateTopUp({ amount_kes: 1500, phone: '254711223344' });
  assert.equal(topup1.checkout_request_id, 'ws_CO_SUPA_1');

  // 3. Daraja webhook rejects bad token (403) and credits atomically on valid token (200)
  const cbPayload = {
    Body: {
      stkCallback: {
        CheckoutRequestID: 'ws_CO_SUPA_1',
        ResultCode: 0,
        ResultDesc: 'Processed',
        CallbackMetadata: {
          Item: [
            { Name: 'Amount', Value: 1500 },
            { Name: 'MpesaReceiptNumber', Value: 'SUPA1500XYZ' },
          ],
        },
      },
    },
  };
  const badWh = await handleMpesaWebhookRequest(
    new Request('https://members-proj.supabase.co/functions/v1/mpesa-webhook?token=wrong', {
      method: 'POST',
      body: JSON.stringify(cbPayload),
    }),
    deps,
  );
  assert.equal(badWh.status, 403);

  const okWh = await handleMpesaWebhookRequest(
    new Request(
      `https://members-proj.supabase.co/functions/v1/mpesa-webhook?token=${deps.secrets.webhookSecretToken}`,
      { method: 'POST', body: JSON.stringify(cbPayload) },
    ),
    deps,
  );
  assert.equal(okWh.status, 200);
  assert.deepEqual(await okWh.json(), { ResultCode: 0, ResultDesc: 'Accepted' });

  // Duplicate webhook replay must be idempotent (balance stays 1,500)
  await handleMpesaWebhookRequest(
    new Request(
      `https://members-proj.supabase.co/functions/v1/mpesa-webhook?token=${deps.secrets.webhookSecretToken}`,
      { method: 'POST', body: JSON.stringify(cbPayload) },
    ),
    deps,
  );
  assert.equal((await memberClient.getMemberProfile()).points_balance, 1500);

  // 4. 3-minute pg_cron reconciler handles stale PENDING locks (1 paid -> +500 pts, 1 cancelled -> FAILED)
  const topup2 = await memberClient.initiateTopUp({ amount_kes: 500, phone: '254711223344' });
  const topup3 = await memberClient.initiateTopUp({ amount_kes: 300, phone: '254711223344' });
  queryMap.set(topup2.checkout_request_id, {
    ResponseCode: '0',
    ResponseDescription: 'OK',
    CheckoutRequestID: topup2.checkout_request_id,
    ResultCode: '0',
    MpesaReceiptNumber: 'SUPA500RECON',
  });
  queryMap.set(topup3.checkout_request_id, {
    ResponseCode: '0',
    ResponseDescription: 'Cancelled',
    CheckoutRequestID: topup3.checkout_request_id,
    ResultCode: '1032',
    ResultDesc: 'User cancelled',
  });
  clockMs += 4 * 60 * 1000;
  const reconRes = await handleStkReconcilerRequest(
    new Request('https://members-proj.supabase.co/functions/v1/stk-reconciler', {
      method: 'POST',
      headers: { 'x-cron-secret': deps.secrets.cronSecret },
    }),
    deps,
  );
  assert.equal(reconRes.status, 200);
  const reconBody = (await reconRes.json()) as { checked: number; credited: number; failed: number };
  assert.equal(reconBody.checked, 2);
  assert.equal(reconBody.credited, 1);
  assert.equal(reconBody.failed, 1);
  assert.equal((await memberClient.getMemberProfile()).points_balance, 2000);

  // 5. Waitstaff looks up member, provisions NTAG 215 card & writes via simulated smartphone NFC
  const lookedUp = await waitstaffClient.lookupMemberByPhone('254711223344');
  assert.equal(lookedUp.points_balance, 2000);

  const card = new SimulatedNtag21xTag('04CCBBAA998877', 'NTAG215');
  const provisioned = await waitstaffClient.provisionCard({
    member_id: lookedUp.member_id,
    card_uid: card.uid,
    chip_type: 'NTAG215',
    originality_sig_hex: card.originalitySigHex,
  });
  card.applyWritePlan(provisioned.write_plan!);

  // 6. Quote via PosLoyaltyAdapter + Tap NTAG 215 + PIN + Atomic Redemption + PROGRAMMATIC settlement
  const mockPos = { status: 'open', discount: 0, paidMethod: '', paidRef: '' };
  const transport: SmeazyPosTransport = {
    async getOrder(orderId) {
      return {
        id: orderId,
        status: mockPos.status,
        total_amount: 1000,
        discount: mockPos.discount,
        items: [
          { id: '1', name: 'Tusker', sku: 'TUSKER-500', quantity: 2, unit_price: 300, discount: 0 },
          { id: '2', name: 'Nyama', sku: 'NYAMA-01', quantity: 1, unit_price: 400, discount: 0 },
        ],
      };
    },
    async applyOrderDiscount(_id, d) {
      mockPos.discount = d;
    },
    async checkoutOrder(id, payload) {
      mockPos.status = 'paid';
      mockPos.paidMethod = payload.payments[0].method;
      mockPos.paidRef = payload.payments[0].reference ?? '';
      return { order_id: id, status: 'paid', total: 860, paid: 860, balance_due: 0 };
    },
  };
  const adapter = new SmeazyPosLoyaltyAdapter({
    transport,
    config: { enabled: true, provider: 'supabase', bridgeMode: 'PROGRAMMATIC' },
  });
  const active = await adapter.getActiveOrder('ORD-SUPA-1');
  const quote = await waitstaffClient.requestPosQuote({
    pos_order_id: active.orderId,
    regular_total_kes: active.totalKes,
    line_items: active.items.map((i) => ({ sku: i.sku, qty: i.qty, price_kes: i.priceKes })),
  });
  assert.equal(quote.member_total_kes, 860);
  assert.equal(quote.discount_applied_kes, 140);

  const tap1 = card.tap();
  // Missing PIN above 500 pts rejected
  await assert.rejects(
    () =>
      waitstaffClient.redeemPosPoints({
        quote_id: quote.quote_id,
        pos_order_id: active.orderId,
        idempotency_key: 'idem-supa-1',
        nfc_tap_payload: tap1.ndefUri!,
        hardware_uid: tap1.uid,
      }),
    /4-digit PIN/,
  );

  // Valid PIN succeeds atomically
  const approved = await waitstaffClient.redeemPosPoints({
    quote_id: quote.quote_id,
    pos_order_id: active.orderId,
    idempotency_key: 'idem-supa-1',
    nfc_tap_payload: tap1.ndefUri!,
    hardware_uid: tap1.uid,
    member_pin: '1234',
  });
  assert.equal(approved.status, 'APPROVED');
  assert.equal(approved.remaining_points, 1140);

  const settled = await adapter.applyMemberDiscountAndTender({
    orderId: active.orderId,
    discountKes: quote.discount_applied_kes,
    paidViaPointsKes: quote.member_total_kes,
    externalReceiptRef: approved.receipt_ref,
  });
  assert.equal(settled.closed, true);
  assert.equal(mockPos.paidMethod, 'member_points');
  assert.equal(mockPos.paidRef, approved.receipt_ref);

  // 7. When optional 2FA is enabled + pinThresholdPoints = 0, small bills also enforce 4-digit PIN
  store.settings.pinThresholdPoints = 0;
  const q2 = await waitstaffClient.requestPosQuote({ pos_order_id: 'ORD-SUPA-2', regular_total_kes: 200 });
  const tapSmall = card.tap(); // ctr = 2
  await assert.rejects(
    () =>
      waitstaffClient.redeemPosPoints({
        quote_id: q2.quote_id,
        pos_order_id: 'ORD-SUPA-2',
        idempotency_key: 'idem-supa-small-nopin',
        nfc_tap_payload: tapSmall.ndefUri!,
        hardware_uid: tapSmall.uid,
      }),
    /4-digit PIN/,
  );

  // 8. Replay attack (reusing tap1 ctr=1 with valid PIN) rejected 409 REPLAY_DETECTED
  await assert.rejects(
    () =>
      waitstaffClient.redeemPosPoints({
        quote_id: q2.quote_id,
        pos_order_id: 'ORD-SUPA-2',
        idempotency_key: 'idem-supa-2',
        nfc_tap_payload: tap1.ndefUri!,
        hardware_uid: tap1.uid,
        member_pin: '1234',
      }),
    /Replay or cloned card/,
  );

  // 9. Cashier+ Members Area admin APIs: directory search, ledger view, discount update, PIN reset
  const dir = await waitstaffClient.listMembers('David');
  assert.equal(dir.items.length, 1);
  assert.equal(dir.items[0].points_balance, 1140);
  const adminLedger = await waitstaffClient.getMemberLedgerAdmin(lookedUp.member_id);
  assert.ok(adminLedger.items.length >= 3);
  const updatedCfg = await waitstaffClient.updateProgramConfig({ default_discount_pct: 15 });
  assert.equal(updatedCfg.default_discount_pct, 15);
  await waitstaffClient.resetMemberPin(lookedUp.member_id, '5678');

  // 10. Member one-tap Freeze Lost Card immediately blocks tap3 (ctr=3)
  const frozen = await memberClient.freezeLostCard({ reason: 'Lost card' });
  assert.deepEqual(frozen.revoked_card_uids, [card.uid]);

  const tap3 = card.tap();
  await assert.rejects(
    () =>
      waitstaffClient.redeemPosPoints({
        quote_id: q2.quote_id,
        pos_order_id: 'ORD-SUPA-2',
        idempotency_key: 'idem-supa-3',
        nfc_tap_payload: tap3.ndefUri!,
        hardware_uid: tap3.uid,
        member_pin: '5678',
      }),
    /revoked or frozen/i,
  );
});

test('Automatic POS Staff Bridge authorization (Cashier+ full Members Area, Waitstaff POS-only, Storekeeper denied)', async () => {
  const store = new InMemorySupabaseMembersStore();
  const deps: RouterDeps = {
    store,
    daraja: {
      initiateStkPush: async () => ({
        MerchantRequestID: 'M',
        CheckoutRequestID: 'C',
        ResponseCode: '0',
        ResponseDescription: 'OK',
        CustomerMessage: 'OK',
      }),
      queryStkStatus: async () => ({ ResultCode: '0', ResultDesc: 'OK' }),
    },
    verifyAuthToken: async () => null, // No Supabase JWT needed!
    secrets: {
      hmacMasterKey: 'a'.repeat(64),
      webhookSecretToken: 'wh-secret',
      cronSecret: 'cron-secret',
      webhookPublicBaseUrl: 'https://proj2.supabase.co/functions/v1/mpesa-webhook',
      tapBaseUrl: 'https://adira.co.ke/members',
      posStaffApiKey: 'pos-bridge-secret-32byte-hex',
    },
  };

  const mockFetch: typeof fetch = async (input, init) => {
    const req = new Request(String(input), init);
    return handleMembersApiRequest(req, deps);
  };

  // Cashier+ automatically manages members & discounts with zero second login
  const cashierClient = new MembersApiClient({
    config: {
      enabled: true,
      provider: 'supabase',
      supabaseUrl: 'https://proj2.supabase.co',
      supabaseAnonKey: 'anon-key',
      posStaffApiKey: 'pos-bridge-secret-32byte-hex',
    },
    getPosStaffIdentity: () => ({
      id: 'staff-cashier-1',
      email: 'cashier@adira.co.ke',
      name: 'Mary Cashier',
      roles: ['cashier'],
    }),
    fetchFn: mockFetch,
  });

  const reg = await cashierClient.registerMember({
    name: 'Amina Hassan',
    phone: '254799887766',
    initial_pin: '4321',
  });
  assert.equal(reg.name, 'Amina Hassan');
  const dir = await cashierClient.listMembers('Amina');
  assert.equal(dir.items.length, 1);

  // Waitstaff automatically gets POS quote access, but is blocked from Members Area management
  const waiterClient = new MembersApiClient({
    config: {
      enabled: true,
      provider: 'supabase',
      supabaseUrl: 'https://proj2.supabase.co',
      supabaseAnonKey: 'anon-key',
      posStaffApiKey: 'pos-bridge-secret-32byte-hex',
    },
    getPosStaffIdentity: () => ({
      id: 'staff-waiter-1',
      email: 'waiter@adira.co.ke',
      name: 'John Waiter',
      roles: ['operational_staff'],
    }),
    fetchFn: mockFetch,
  });

  const q = await waiterClient.requestPosQuote({ pos_order_id: 'ORD-BRIDGE-1', regular_total_kes: 1000 });
  assert.equal(q.member_total_kes, 900);
  await assert.rejects(() => waiterClient.listMembers(), /Cashier, Admin, or Owner role is required/i);

  // Storekeeper is denied Members Cloud operations
  const storekeeperClient = new MembersApiClient({
    config: {
      enabled: true,
      provider: 'supabase',
      supabaseUrl: 'https://proj2.supabase.co',
      supabaseAnonKey: 'anon-key',
      posStaffApiKey: 'pos-bridge-secret-32byte-hex',
    },
    getPosStaffIdentity: () => ({
      id: 'staff-store-1',
      roles: ['storekeeper'],
    }),
    fetchFn: mockFetch,
  });
  await assert.rejects(() => storekeeperClient.requestPosQuote({ pos_order_id: 'ORD-X', regular_total_kes: 500 }), /not authorized/i);
});

test('Website member registration (no email verification) -> POS Cashier+ approval -> active member with PIN', async () => {
  const store = new InMemorySupabaseMembersStore();
  let createdAuthPayload: { email: string; password: string; name: string; phone: string } | null = null;
  const deps: RouterDeps = {
    store,
    daraja: {
      initiateStkPush: async () => ({
        MerchantRequestID: 'M',
        CheckoutRequestID: 'C',
        ResponseCode: '0',
        ResponseDescription: 'OK',
        CustomerMessage: 'OK',
      }),
      queryStkStatus: async () => ({ ResultCode: '0', ResultDesc: 'OK' }),
    },
    verifyAuthToken: async () => null,
    createAuthUser: async (input) => {
      createdAuthPayload = input;
      return 'auth-uid-approved-001';
    },
    secrets: {
      hmacMasterKey: 'b'.repeat(64),
      webhookSecretToken: 'wh-secret',
      cronSecret: 'cron-secret',
      webhookPublicBaseUrl: 'https://proj2.supabase.co/functions/v1/mpesa-webhook',
      tapBaseUrl: 'https://adira.co.ke/members',
      posStaffApiKey: 'pos-bridge-secret-key',
    },
  };

  // 1. Visitor submits application on website (public endpoint, no JWT, no email verification code)
  const submitRes = await handleMembersApiRequest(
    new Request('https://proj2.supabase.co/functions/v1/members-api/v1/public/member-requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: 'anon-key' },
      body: JSON.stringify({
        name: 'James Brown',
        email: 'james@adira.co.ke',
        phone: '254758919311',
        password: 'StrongPassword123',
        initial_pin: '2580',
      }),
    }),
    deps,
  );
  assert.equal(submitRes.status, 201);
  const submitted = (await submitRes.json()) as { request_id: string; status: string };
  assert.equal(submitted.status, 'PENDING');

  // 2. Pending status endpoint reports PENDING while waiting for POS approval
  const statusRes = await handleMembersApiRequest(
    new Request(
      'https://proj2.supabase.co/functions/v1/members-api/v1/public/member-requests/status?email=james%40adira.co.ke',
      { method: 'GET', headers: { apikey: 'anon-key' } },
    ),
    deps,
  );
  const statusBody = (await statusRes.json()) as { status: string };
  assert.equal(statusBody.status, 'PENDING');

  // 3. POS Cashier sees pending request and approves it
  const mockFetch: typeof fetch = async (input, init) => {
    return handleMembersApiRequest(new Request(String(input), init), deps);
  };
  const cashierClient = new MembersApiClient({
    config: {
      enabled: true,
      provider: 'supabase',
      supabaseUrl: 'https://proj2.supabase.co',
      supabaseAnonKey: 'anon-key',
      posStaffApiKey: 'pos-bridge-secret-key',
    },
    getPosStaffIdentity: () => ({
      id: 'staff-1',
      email: 'cashier@adira.co.ke',
      name: 'CoTR Admin',
      roles: ['entrepreneur'],
    }),
    fetchFn: mockFetch,
  });

  const pendingList = await cashierClient.listRegistrationRequests('PENDING');
  assert.equal(pendingList.pending_count, 1);
  assert.equal(pendingList.items[0].name, 'James Brown');

  const approved = await cashierClient.approveRegistrationRequest(submitted.request_id);
  assert.equal(approved.status, 'APPROVED');
  assert.equal(approved.member.name, 'James Brown');
  assert.equal(approved.member.has_pin, true);
  assert.equal(createdAuthPayload?.email, 'james@adira.co.ke');
  assert.equal(createdAuthPayload?.password, 'StrongPassword123');

  // Password ciphertext must be wiped immediately after approval
  const storedReq = await store.getRegistrationRequestById(submitted.request_id);
  assert.equal(storedReq?.password_encrypted, null);

  // Member now appears in active directory and pending queue is empty
  const dir = await cashierClient.listMembers('James');
  assert.equal(dir.items.length, 1);
  const afterPending = await cashierClient.listRegistrationRequests('PENDING');
  assert.equal(afterPending.pending_count, 0);
});

test('2nd-Supabase E2E: MIFARE Classic 1K (PN532 Block 4) + 1FA Card-Only Checkout + Insufficient Points Shortfall', async () => {
  const store = new InMemorySupabaseMembersStore();
  // Default 1FA card-only mode (requireMemberPin = false)
  const deps: RouterDeps = {
    store,
    daraja: {
      async initiateStkPush() {
        return { MerchantRequestID: 'M1', CheckoutRequestID: 'C1', ResponseCode: '0', ResponseDescription: 'OK' };
      },
      async queryStkStatus(id) {
        return { ResponseCode: '0', ResponseDescription: 'OK', CheckoutRequestID: id };
      },
    },
    verifyAuthToken: async () => null,
    secrets: {
      hmacMasterKey: 'supabase-m1-hmac-master-secret-key-2026-0123456789abcdef',
      webhookSecretToken: 'wh-m1',
      cronSecret: 'cron-m1',
      webhookPublicBaseUrl: 'https://members-proj.supabase.co/functions/v1/mpesa-webhook',
      tapBaseUrl: 'https://adira.co.ke/members',
      posStaffApiKey: 'pos-bridge-m1-secret',
      requireMemberPin: false,
    },
  };

  const mockFetch: typeof fetch = async (input, init) =>
    handleMembersApiRequest(new Request(String(input), init), deps);

  const cashierClient = new MembersApiClient({
    config: {
      enabled: true,
      provider: 'supabase',
      supabaseUrl: 'https://members-proj.supabase.co',
      supabaseAnonKey: 'sb_publishable_m1_test',
      posStaffApiKey: 'pos-bridge-m1-secret',
    },
    getPosStaffIdentity: () => ({
      id: 'staff-cashier-1',
      email: 'cashier@adira.co.ke',
      name: 'Reception Cashier',
      roles: ['cashier'],
    }),
    fetchFn: mockFetch,
  });

  // 1. Register member WITHOUT a PIN (1FA card-only mode!) & credit 800 points
  const created = await cashierClient.registerMember({
    name: 'Kiraithe Nkoroi',
    phone: '254758919311',
  });
  await store.atomicCreditMpesaTopUp({
    memberId: created.member_id,
    mpesaReceipt: 'MPESA_M1_800',
    amountKes: 800,
    pointsToCredit: 800,
  });

  // 2. 2-phase safe MIFARE Classic 1K provisioning via PN532 simulator (NDEF key fallback + Block 4 read-back)
  const transport = new SimulatedPn532M1Transport({ uidHex: 'DEADBEEF', sak: 0x08, keyMode: 'ndef' });
  const pn532 = new Pn532SerialClient(transport);
  await pn532.wakeup();
  await pn532.configureSam();
  const blank = await pn532.readMifareBlock4();
  assert.equal(blank.isBlank, true);

  const prep = await cashierClient.provisionCard({
    member_id: created.member_id,
    card_uid: blank.uid,
    chip_type: 'MIFARE_CLASSIC_1K',
    phase: 'prepare',
  });
  assert.equal(prep.status, 'PENDING_WRITE');
  assert.match(prep.block4_token_hex ?? '', /^[0-9A-F]{32}$/);
  assert.equal(await store.getCardByUid('DEADBEEF'), null);

  const written = await pn532.provisionMifareBlock4(prep.block4_token_hex!, blank.uid);
  assert.equal(written.verified, true);

  const committed = await cashierClient.provisionCard({
    member_id: created.member_id,
    card_uid: written.uid,
    chip_type: 'MIFARE_CLASSIC_1K',
    phase: 'commit',
    key_id: prep.key_id,
    block4_token_hex: written.block4TokenHex,
    verified_readback: true,
    label: 'VIP M1 Card',
  });
  assert.equal(committed.status, 'ACTIVE');

  // 3. Tap M1 card at checkout -> Quote previews balance + sufficient_points = true + require_member_pin = false
  const tap = await pn532.readMifareBlock4();
  const q1 = await cashierClient.requestPosQuote({
    pos_order_id: 'ORD-SUPA-M1-1',
    regular_total_kes: 500, // 10% discount -> 450 pts
    card_uid: tap.uid,
    block4_token_hex: tap.block4TokenHex!,
  });
  assert.equal(q1.member_name, 'Kiraithe Nkoroi');
  assert.equal(q1.member_points_balance, 800);
  assert.equal(q1.points_required, 450);
  assert.equal(q1.sufficient_points, true);
  assert.equal(q1.require_member_pin, false);

  // 4. Redeem atomically with ZERO PIN (1FA!) -> remaining 350 pts
  const redeemed = await cashierClient.redeemPosPoints({
    quote_id: q1.quote_id,
    pos_order_id: 'ORD-SUPA-M1-1',
    idempotency_key: 'idem-supa-m1-1',
    card_uid: tap.uid,
    block4_token_hex: tap.block4TokenHex!,
  });
  assert.equal(redeemed.status, 'APPROVED');
  assert.equal(redeemed.remaining_points, 350);

  // 5. Insufficient points check (350 pts left, order costs 540 pts -> shortfall 190, ZERO charge!)
  const q2 = await cashierClient.requestPosQuote({
    pos_order_id: 'ORD-SUPA-M1-2',
    regular_total_kes: 600,
    card_uid: tap.uid,
    block4_token_hex: tap.block4TokenHex!,
  });
  assert.equal(q2.sufficient_points, false);
  assert.equal(q2.member_points_balance, 350);
  assert.equal(q2.points_required, 540);
  assert.equal(q2.points_shortfall, 190);

  await assert.rejects(
    () =>
      cashierClient.redeemPosPoints({
        quote_id: q2.quote_id,
        pos_order_id: 'ORD-SUPA-M1-2',
        idempotency_key: 'idem-supa-m1-2',
        card_uid: tap.uid,
        block4_token_hex: tap.block4TokenHex!,
      }),
    /Insufficient points balance/,
  );
  // Balance untouched!
  const after = await store.getMemberById(created.member_id);
  assert.equal(after?.points_balance, 350);

  // 6. Toggling 2FA ON and then OFF via /v1/members/config must persist cleanly (even if env default was true!)
  deps.secrets.requireMemberPin = true;
  const turnedOff = await cashierClient.updateProgramConfig({ require_member_pin: false });
  assert.equal(turnedOff.require_pin_always, false);
  const fetchedCfg = await cashierClient.getProgramConfig();
  assert.equal(fetchedCfg.require_pin_always, false);
  const turnedOn = await cashierClient.updateProgramConfig({ require_member_pin: true });
  assert.equal(turnedOn.require_pin_always, true);
  const backOff = await cashierClient.updateProgramConfig({ require_member_pin: false });
  assert.equal(backOff.require_pin_always, false);

  // 7. Regression: 100% member discount (0 pts) + HTTP POS transport uses POST /pos/orders/:id/discount
  //    with Content-Type: application/json and {"discount": ...} object body (never HTTP 415).
  await cashierClient.updateProgramConfig({ default_discount_pct: 100, require_member_pin: false });
  const q100 = await cashierClient.requestPosQuote({
    pos_order_id: 'ORD-SUPA-M1-FREE',
    regular_total_kes: 6850,
    card_uid: tap.uid,
    block4_token_hex: tap.block4TokenHex!,
  });
  assert.equal(q100.discount_applied_kes, 6850);
  assert.equal(q100.member_total_kes, 0);
  assert.equal(q100.points_required, 0);
  assert.equal(q100.sufficient_points, true);

  const redeemedFree = await cashierClient.redeemPosPoints({
    quote_id: q100.quote_id,
    pos_order_id: 'ORD-SUPA-M1-FREE',
    idempotency_key: 'idem-supa-m1-free',
    card_uid: tap.uid,
    block4_token_hex: tap.block4TokenHex!,
  });
  assert.equal(redeemedFree.status, 'APPROVED');
  assert.equal(redeemedFree.remaining_points, 350);

  const calls: Array<{ method: string; path: string; contentType: string | null; body: unknown }> = [];
  const httpTransport = createHttpSmeazyPosTransport({
    baseUrl: 'http://127.0.0.1:8000',
    getPosJwt: () => 'pos-jwt',
    fetchFn: async (input, init) => {
      const url = new URL(String(input));
      const method = (init?.method ?? 'GET').toUpperCase();
      const hdrs = new Headers(init?.headers);
      const parsed = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({
        method,
        path: url.pathname,
        contentType: hdrs.get('content-type'),
        body: parsed,
      });
      if (method === 'GET' && url.pathname === '/pos/orders/ORD-SUPA-M1-FREE') {
        return new Response(
          JSON.stringify({
            data: { id: 'ORD-SUPA-M1-FREE', status: 'open', total_amount: 6850, discount: 0, items: [] },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (method === 'POST' && url.pathname === '/pos/orders/ORD-SUPA-M1-FREE/discount') {
        assert.equal(hdrs.get('content-type'), 'application/json');
        assert.deepEqual(parsed, { discount: 6850 });
        return new Response(JSON.stringify({ data: { id: 'ORD-SUPA-M1-FREE', discount: 6850 } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (method === 'POST' && url.pathname === '/pos/orders/ORD-SUPA-M1-FREE/checkout') {
        return new Response(
          JSON.stringify({
            data: { order_id: 'ORD-SUPA-M1-FREE', status: 'paid', total: 0, paid: 0, balance_due: 0 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ error: `Unexpected ${method} ${url.pathname}` }), { status: 404 });
    },
  });
  const freeAdapter = new SmeazyPosLoyaltyAdapter({
    transport: httpTransport,
    config: { enabled: true, provider: 'supabase', bridgeMode: 'PROGRAMMATIC' },
  });
  const settledFree = await freeAdapter.applyMemberDiscountAndTender({
    orderId: 'ORD-SUPA-M1-FREE',
    discountKes: q100.discount_applied_kes,
    paidViaPointsKes: q100.member_total_kes,
    externalReceiptRef: redeemedFree.receipt_ref,
  });
  assert.equal(settledFree.closed, true);
  const discCall = calls.find((c) => c.path.endsWith('/discount'));
  assert.equal(discCall?.method, 'POST');
  assert.deepEqual(discCall?.body, { discount: 6850 });
});

test('Manual / Offline Cash & M-Pesa Top-Ups + Verification Queue -> Points Credit -> Normal M1 Redemption', async () => {
  const store = new InMemorySupabaseMembersStore();
  const tokens = new Map<string, SupabaseAuthUser>([
    ['member-jwt', { id: 'member-manual-auth-1', email: 'wambui@club.co.ke', phone: '254722112233', name: 'Wambui Njoroge', role: 'member' }],
  ]);

  const deps: RouterDeps = {
    store,
    daraja: {
      initiateStkPush: async () => {
        throw new Error('Daraja STK Push should NOT be called during manual/offline workflow');
      },
      queryStkStatus: async () => ({ ResponseCode: '0', ResponseDescription: 'OK' }),
    },
    verifyAuthToken: async (jwt) => tokens.get(jwt) ?? null,
    secrets: {
      hmacMasterKey: 'manual-offline-hmac-master-key-2026-0123456789abcdef',
      webhookSecretToken: 'wh-manual',
      cronSecret: 'cron-manual',
      webhookPublicBaseUrl: 'https://members-proj.supabase.co/functions/v1/mpesa-webhook',
      tapBaseUrl: 'https://adira.co.ke/members',
      posStaffApiKey: 'pos-bridge-manual-secret',
      requireMemberPin: false,
    },
  };

  const mockFetch: typeof fetch = async (input, init) =>
    handleMembersApiRequest(new Request(String(input), init), deps);

  const memberClient = new MembersApiClient({
    config: {
      enabled: true,
      provider: 'supabase',
      supabaseUrl: 'https://members-proj.supabase.co',
      supabaseAnonKey: 'anon-manual-key',
    },
    getCognitoJwt: () => 'member-jwt',
    fetchFn: mockFetch,
  });

  const cashierClient = new MembersApiClient({
    config: {
      enabled: true,
      provider: 'supabase',
      supabaseUrl: 'https://members-proj.supabase.co',
      supabaseAnonKey: 'anon-manual-key',
      posStaffApiKey: 'pos-bridge-manual-secret',
    },
    getPosStaffIdentity: () => ({
      id: 'staff-cashier-manual',
      email: 'cashier@venue.co.ke',
      name: 'Grace Cashier',
      roles: ['cashier'],
    }),
    fetchFn: mockFetch,
  });

  // 1. Cashier updates manual payment instructions & member opens portal to see them
  const cfgUpdated = await cashierClient.updateProgramConfig({
    default_discount_pct: 10,
    kes_to_points_rate: 1,
    manual_payment_instructions: 'Paybill 522522 Acc 123456 or Cash at Reception desk',
  });
  assert.equal(cfgUpdated.manual_payment_instructions, 'Paybill 522522 Acc 123456 or Cash at Reception desk');

  const profile = await memberClient.getMemberProfile();
  assert.equal(profile.points_balance, 0);
  assert.equal(profile.manual_payment_instructions, 'Paybill 522522 Acc 123456 or Cash at Reception desk');

  // 2. Cashier directly verifies KES 1,000 Cash at reception (+1,000 pts) — idempotent offline replay safe!
  const cashRes = await cashierClient.creditManualTopUp({
    member_id: profile.member_id,
    payment_method: 'CASH',
    amount_kes: 1000,
    payment_reference: 'RCPT-001',
    idempotency_key: 'offline-cash-idem-001',
    notes: 'Paid cash at reception desk',
  });
  assert.equal(cashRes.points_credited, 1000);
  assert.equal(cashRes.new_balance, 1000);
  assert.equal(cashRes.verified_by, 'Grace Cashier');

  // Replaying the same offline idempotency_key MUST NOT double-credit!
  const cashReplay = await cashierClient.creditManualTopUp({
    member_id: profile.member_id,
    payment_method: 'CASH',
    amount_kes: 1000,
    payment_reference: 'RCPT-001',
    idempotency_key: 'offline-cash-idem-001',
  });
  assert.equal(cashReplay.already_processed, true);
  assert.equal(cashReplay.new_balance, 1000);

  // 3. Member submits offline M-Pesa confirmation code from portal -> Cashier approves -> +1,500 pts
  const submitted = await memberClient.submitManualTopUpRequest({
    amount_kes: 1500,
    payment_method: 'MPESA_MANUAL',
    payment_reference: 'tl48abcd9x',
    notes: 'Paid via M-Pesa Paybill 522522',
  });
  assert.equal(submitted.status, 'PENDING');
  assert.equal(submitted.payment_reference, 'TL48ABCD9X');
  assert.equal(submitted.points_expected, 1500);

  // Submitting duplicate M-Pesa confirmation code must fail with 409
  await assert.rejects(
    () =>
      memberClient.submitManualTopUpRequest({
        amount_kes: 1500,
        payment_method: 'MPESA_MANUAL',
        payment_reference: 'TL48ABCD9X',
      }),
    /already been submitted or credited/i,
  );

  // Cashier inspects pending queue and approves
  const pendingQueue = await cashierClient.listManualTopUpRequests('PENDING');
  assert.equal(pendingQueue.pending_count, 1);
  assert.equal(pendingQueue.items[0].member_name, 'Wambui Njoroge');

  const approvedTopup = await cashierClient.approveManualTopUpRequest(submitted.request_id, 'Verified on M-Pesa SMS');
  assert.equal(approvedTopup.status, 'APPROVED');
  assert.equal(approvedTopup.points_credited, 1500);
  assert.equal(approvedTopup.new_balance, 2500);

  // Attempting to directly credit the same M-Pesa code again at counter must fail 409 DUPLICATE_RECEIPT
  await assert.rejects(
    () =>
      cashierClient.creditManualTopUp({
        member_id: profile.member_id,
        payment_method: 'MPESA_MANUAL',
        amount_kes: 1500,
        payment_reference: 'TL48ABCD9X',
      }),
    /already been credited/i,
  );

  // Member submits a second Cash request and Cashier declines it
  const cashReq2 = await memberClient.submitManualTopUpRequest({
    amount_kes: 500,
    payment_method: 'CASH',
    notes: 'Will pay later',
  });
  const rejected = await cashierClient.rejectManualTopUpRequest(cashReq2.request_id, 'No cash received yet');
  assert.equal(rejected.status, 'REJECTED');

  // 4. Provision M1 card & settle a KES 1,000 bill (10% discount -> 900 pts) seamlessly from the manually loaded points!
  const transport = new SimulatedPn532M1Transport({ uidHex: 'CAFE1234', sak: 0x08, keyMode: 'factory' });
  const pn532 = new Pn532SerialClient(transport);
  await pn532.wakeup();
  await pn532.configureSam();
  const prep = await cashierClient.provisionCard({
    member_id: profile.member_id,
    card_uid: 'CAFE1234',
    chip_type: 'MIFARE_CLASSIC_1K',
    phase: 'prepare',
  });
  const written = await pn532.provisionMifareBlock4(prep.block4_token_hex!, 'CAFE1234');
  await cashierClient.provisionCard({
    member_id: profile.member_id,
    card_uid: written.uid,
    chip_type: 'MIFARE_CLASSIC_1K',
    phase: 'commit',
    key_id: prep.key_id,
    block4_token_hex: written.block4TokenHex,
    verified_readback: true,
  });

  const tap = await pn532.readMifareBlock4();
  const quote = await cashierClient.requestPosQuote({
    pos_order_id: 'ORD-MANUAL-REDEEM-1',
    regular_total_kes: 1000,
    card_uid: tap.uid,
    block4_token_hex: tap.block4TokenHex!,
  });
  assert.equal(quote.sufficient_points, true);
  assert.equal(quote.member_points_balance, 2500);
  assert.equal(quote.points_required, 900);

  const redeemed = await cashierClient.redeemPosPoints({
    quote_id: quote.quote_id,
    pos_order_id: 'ORD-MANUAL-REDEEM-1',
    idempotency_key: 'idem-manual-redeem-1',
    card_uid: tap.uid,
    block4_token_hex: tap.block4TokenHex!,
  });
  assert.equal(redeemed.status, 'APPROVED');
  assert.equal(redeemed.remaining_points, 1600);

  // Verify ledger records payment_method & verified_by cleanly
  const ledger = await memberClient.getMemberLedger(10);
  assert.equal(ledger.points_balance, 1600);
  const mpesaEntry = ledger.items.find((t) => t.mpesa_receipt === 'TL48ABCD9X');
  assert.equal(mpesaEntry?.payment_method, 'MPESA_MANUAL');
  assert.equal(mpesaEntry?.verified_by, 'Grace Cashier');
});
