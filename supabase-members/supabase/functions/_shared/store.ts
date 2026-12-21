/**
 * Storage port & production Supabase PostgREST + ACID RPC adapter (service_role).
 */

import type { DiscountRulesConfig } from './discounts.ts';
import type { MemberCardChipType } from './ntag21x.ts';

export interface MemberProfileRow {
  member_id: string;
  auth_user_id?: string | null;
  phone: string;
  name: string;
  status: 'ACTIVE' | 'FROZEN';
  points_balance: number;
  pin_hash?: string | null;
  always_require_pin: boolean;
  failed_pin_attempts: number;
  created_at: string;
  updated_at: string;
}

export interface MemberCardRow {
  card_uid: string;
  member_id: string;
  chip_type: MemberCardChipType;
  status: 'ACTIVE' | 'REVOKED';
  key_id: string;
  block4_token_hash?: string | null;
  last_ctr: number;
  originality_sig_hex?: string | null;
  label?: string | null;
  replay_attempts: number;
  last_anomaly_at?: string | null;
  provisioned_at: string;
  revoked_at?: string | null;
  revoked_reason?: string | null;
}

export interface MemberLedgerRow {
  txn_id: string;
  member_id: string;
  type: 'TOPUP' | 'REDEMPTION' | 'REVERSAL';
  points_delta: number;
  kes_equivalent: number;
  pos_order_id?: string | null;
  mpesa_receipt?: string | null;
  receipt_ref?: string | null;
  payment_method?: string | null;
  verified_by?: string | null;
  idempotency_key: string;
  notes?: string | null;
  created_at: string;
}

export interface ManualTopUpRequestRow {
  request_id: string;
  member_id: string;
  payment_method: 'MPESA_MANUAL' | 'CASH';
  amount_kes: number;
  points_expected: number;
  payment_reference?: string | null;
  payer_phone?: string | null;
  notes?: string | null;
  status: 'PENDING' | 'APPROVED' | 'REJECTED';
  reviewed_by?: string | null;
  reviewed_at?: string | null;
  review_notes?: string | null;
  txn_id?: string | null;
  created_at: string;
  updated_at: string;
}

export interface AtomicManualTopUpResult {
  ok: boolean;
  already_processed?: boolean;
  code?: string;
  message?: string;
  new_balance?: number;
  txn_id?: string;
}

export interface AtomicApproveManualTopUpResult {
  ok: boolean;
  code?: string;
  message?: string;
  request_id?: string;
  member_id?: string;
  points_credited?: number;
  new_balance?: number;
  txn_id?: string;
}

export interface IdemLockRow {
  idempotency_key: string;
  status: 'PENDING' | 'COMPLETED' | 'FAILED';
  checkout_request_id?: string | null;
  member_id: string;
  amount_kes: number;
  phone?: string | null;
  mpesa_receipt?: string | null;
  receipt_ref?: string | null;
  result_desc?: string | null;
  created_at: string;
  updated_at: string;
}

export interface PosQuoteRow {
  quote_id: string;
  pos_order_id: string;
  regular_total_kes: number;
  member_total_kes: number;
  discount_applied_kes: number;
  points_required: number;
  created_by: string;
  created_at: string;
  expires_at: string;
}

export interface MpesaCallbackQueueRow {
  id: string;
  checkout_request_id: string;
  raw_payload: unknown;
  status: 'PENDING' | 'PROCESSED' | 'RETRY' | 'DEAD_LETTER';
  attempts: number;
  last_error?: string | null;
  created_at: string;
}

export interface MemberRegistrationRequestRow {
  request_id: string;
  name: string;
  email: string;
  phone: string;
  pin_hash?: string | null;
  password_encrypted?: string | null;
  notes?: string | null;
  status: 'PENDING' | 'APPROVED' | 'REJECTED';
  member_id?: string | null;
  reviewed_by?: string | null;
  reviewed_at?: string | null;
  review_notes?: string | null;
  created_at: string;
  updated_at: string;
}

export interface ProgramSettings {
  kesToPointsRate: number;
  pinThresholdPoints: number;
  /** Optional 2FA Member PIN toggle (defaults to `false` for 1FA card-only checkout). */
  requireMemberPin?: boolean;
  discountRules: DiscountRulesConfig;
  /** Editable venue instructions for offline/manual M-Pesa Paybill/Till or Cash payments. */
  manualPaymentInstructions?: string;
}

export interface AtomicRedeemResult {
  ok: boolean;
  idempotent_replay?: boolean;
  code?: string;
  message?: string;
  receipt_ref?: string;
  remaining_points?: number;
  member_name?: string;
  txn_id?: string;
}

export interface SupabaseMembersStore {
  getProgramSettings(): Promise<ProgramSettings>;
  updateProgramSettings(patch: Partial<ProgramSettings>): Promise<ProgramSettings>;
  listMembers(search?: string, limit?: number): Promise<MemberProfileRow[]>;
  getMemberById(memberId: string): Promise<MemberProfileRow | null>;
  getMemberByAuthUserId(authUserId: string): Promise<MemberProfileRow | null>;
  getMemberByPhone(phone: string): Promise<MemberProfileRow | null>;
  createMemberProfile(input: {
    auth_user_id?: string | null;
    phone: string;
    name: string;
    pin_hash?: string | null;
  }): Promise<MemberProfileRow>;
  updateMemberProfile(
    memberId: string,
    patch: Partial<
      Pick<
        MemberProfileRow,
        'auth_user_id' | 'status' | 'pin_hash' | 'always_require_pin' | 'failed_pin_attempts'
      >
    >,
  ): Promise<void>;

  getCardByUid(cardUid: string): Promise<MemberCardRow | null>;
  listCardsByMember(memberId: string): Promise<MemberCardRow[]>;
  upsertCard(card: Omit<MemberCardRow, 'provisioned_at' | 'replay_attempts'> & { replay_attempts?: number }): Promise<MemberCardRow>;
  revokeCard(cardUid: string, reason: string): Promise<void>;

  listLedgerByMember(memberId: string, limit: number): Promise<MemberLedgerRow[]>;

  createQuote(quote: Omit<PosQuoteRow, 'created_at'>): Promise<PosQuoteRow>;
  getQuote(quoteId: string): Promise<PosQuoteRow | null>;

  createPendingStkLock(lock: {
    checkout_request_id: string;
    member_id: string;
    amount_kes: number;
    phone: string;
  }): Promise<void>;
  getIdemLock(key: string): Promise<IdemLockRow | null>;
  listStalePendingStkLocks(olderThanIso: string, limit: number): Promise<IdemLockRow[]>;
  markStkLockFailed(checkoutRequestId: string, reason: string): Promise<void>;

  enqueueMpesaCallback(checkoutRequestId: string, rawPayload: unknown): Promise<string>;
  listPendingCallbacks(limit: number): Promise<MpesaCallbackQueueRow[]>;
  updateCallbackQueueRow(
    id: string,
    patch: { status: MpesaCallbackQueueRow['status']; attempts?: number; last_error?: string | null },
  ): Promise<void>;

  atomicCreditMpesaTopUp(params: {
    memberId: string;
    mpesaReceipt: string;
    checkoutRequestId?: string;
    amountKes: number;
    pointsToCredit: number;
  }): Promise<{ already_processed: boolean; new_balance: number; txn_id?: string }>;

  atomicRedeemNtag21xPoints(params: {
    idempotencyKey: string;
    memberId: string;
    cardUid: string;
    newCounter: number;
    pointsCost: number;
    kesEquivalent: number;
    posOrderId: string;
    receiptRef: string;
  }): Promise<AtomicRedeemResult>;

  createRegistrationRequest(input: {
    name: string;
    email: string;
    phone: string;
    pin_hash?: string | null;
    password_encrypted?: string | null;
    notes?: string | null;
  }): Promise<MemberRegistrationRequestRow>;
  listRegistrationRequests(
    status?: 'PENDING' | 'APPROVED' | 'REJECTED',
    limit?: number,
  ): Promise<MemberRegistrationRequestRow[]>;
  getRegistrationRequestById(requestId: string): Promise<MemberRegistrationRequestRow | null>;
  findLatestRegistrationRequestByEmail(email: string): Promise<MemberRegistrationRequestRow | null>;
  findPendingRegistrationRequest(email: string, phone: string): Promise<MemberRegistrationRequestRow | null>;
  updateRegistrationRequest(
    requestId: string,
    patch: Partial<
      Pick<
        MemberRegistrationRequestRow,
        'status' | 'member_id' | 'reviewed_by' | 'reviewed_at' | 'review_notes' | 'password_encrypted'
      >
    >,
  ): Promise<MemberRegistrationRequestRow>;

  createManualTopUpRequest(input: {
    member_id: string;
    payment_method: 'MPESA_MANUAL' | 'CASH';
    amount_kes: number;
    points_expected: number;
    payment_reference?: string | null;
    payer_phone?: string | null;
    notes?: string | null;
  }): Promise<ManualTopUpRequestRow>;
  listManualTopUpRequests(
    status?: 'PENDING' | 'APPROVED' | 'REJECTED',
    limit?: number,
  ): Promise<ManualTopUpRequestRow[]>;
  listManualTopUpRequestsByMember(memberId: string, limit?: number): Promise<ManualTopUpRequestRow[]>;
  getManualTopUpRequestById(requestId: string): Promise<ManualTopUpRequestRow | null>;
  hasMpesaReceiptBeenUsed(paymentReference: string): Promise<boolean>;
  rejectManualTopUpRequest(
    requestId: string,
    reviewedBy: string,
    reviewNotes?: string | null,
  ): Promise<ManualTopUpRequestRow>;
  atomicCreditManualTopUp(params: {
    memberId: string;
    paymentMethod: 'MPESA_MANUAL' | 'CASH';
    amountKes: number;
    pointsToCredit: number;
    paymentReference?: string | null;
    idempotencyKey?: string | null;
    verifiedBy: string;
    notes?: string | null;
  }): Promise<AtomicManualTopUpResult>;
  atomicApproveManualTopUpRequest(params: {
    requestId: string;
    pointsToCredit: number;
    reviewedBy: string;
    reviewNotes?: string | null;
  }): Promise<AtomicApproveManualTopUpResult>;
}

/**
 * Production PostgREST + PostgreSQL RPC client talking directly to the 2nd Supabase project
 * using `SUPABASE_SERVICE_ROLE_KEY` (zero heavy SDK dependencies, fast Deno cold starts).
 */
export class PostgrestMembersStore implements SupabaseMembersStore {
  private readonly baseUrl: string;
  private readonly serviceKey: string;

  constructor(supabaseUrl: string, serviceRoleKey: string) {
    this.baseUrl = supabaseUrl.replace(/\/+$/, '');
    this.serviceKey = serviceRoleKey;
  }

  private headers(prefer?: string): Record<string, string> {
    const h: Record<string, string> = {
      apikey: this.serviceKey,
      Authorization: `Bearer ${this.serviceKey}`,
      'Content-Type': 'application/json',
    };
    if (prefer) h.Prefer = prefer;
    return h;
  }

  private async rest<T>(method: string, path: string, body?: unknown, prefer?: string): Promise<T> {
    const res = await fetch(`${this.baseUrl}/rest/v1/${path}`, {
      method,
      headers: this.headers(prefer),
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    const parsed = text ? JSON.parse(text) : null;
    if (!res.ok) {
      throw new Error(parsed?.message || parsed?.hint || `PostgREST error ${res.status}: ${text}`);
    }
    return parsed as T;
  }

  async getProgramSettings(): Promise<ProgramSettings> {
    const rows = await this.rest<Array<{ key: string; value: string }>>(
      'GET',
      'program_config?select=key,value',
    );
    const map = new Map(rows.map((r) => [r.key, r.value]));
    let discountRules: DiscountRulesConfig = { defaultDiscountPct: 10, skuOverrides: {} };
    try {
      const parsed = JSON.parse(map.get('discount_rules') ?? '{}') as Partial<DiscountRulesConfig>;
      discountRules = {
        defaultDiscountPct:
          typeof parsed.defaultDiscountPct === 'number' ? parsed.defaultDiscountPct : 10,
        skuOverrides: parsed.skuOverrides ?? {},
      };
    } catch {
      // Keep defaults
    }
    const rawRequirePin = map.get('require_member_pin');
    return {
      kesToPointsRate: Math.max(0.01, Number(map.get('kes_to_points_rate') ?? '1') || 1),
      pinThresholdPoints: Math.max(0, Number(map.get('pin_threshold_points') ?? '500') || 500),
      requireMemberPin:
        rawRequirePin === undefined
          ? undefined
          : rawRequirePin.trim().toLowerCase() === 'true',
      discountRules,
      manualPaymentInstructions:
        map.get('manual_payment_instructions') ??
        'Pay via M-Pesa Paybill/Till or Cash at reception, then submit your M-Pesa confirmation code or verify with the cashier to credit your points wallet.',
    };
  }

  async updateProgramSettings(patch: Partial<ProgramSettings>): Promise<ProgramSettings> {
    const now = new Date().toISOString();
    const rows: Array<{ key: string; value: string; updated_at: string }> = [];
    if (patch.kesToPointsRate !== undefined) {
      rows.push({ key: 'kes_to_points_rate', value: String(patch.kesToPointsRate), updated_at: now });
    }
    if (patch.pinThresholdPoints !== undefined) {
      rows.push({ key: 'pin_threshold_points', value: String(patch.pinThresholdPoints), updated_at: now });
    }
    if (patch.requireMemberPin !== undefined) {
      rows.push({ key: 'require_member_pin', value: patch.requireMemberPin ? 'true' : 'false', updated_at: now });
    }
    if (patch.discountRules !== undefined) {
      rows.push({ key: 'discount_rules', value: JSON.stringify(patch.discountRules), updated_at: now });
    }
    if (patch.manualPaymentInstructions !== undefined) {
      rows.push({
        key: 'manual_payment_instructions',
        value: patch.manualPaymentInstructions.trim(),
        updated_at: now,
      });
    }
    if (rows.length > 0) {
      await this.rest('POST', 'program_config?on_conflict=key', rows, 'resolution=merge-duplicates');
    }
    return this.getProgramSettings();
  }

  async listMembers(search?: string, limit = 100): Promise<MemberProfileRow[]> {
    const safeLimit = Math.max(1, Math.min(200, limit));
    const q = search?.trim();
    if (q) {
      const enc = encodeURIComponent(`*${q}*`);
      return this.rest<MemberProfileRow[]>(
        'GET',
        `member_profiles?or=(name.ilike.${enc},phone.ilike.${enc})&order=created_at.desc&limit=${safeLimit}`,
      );
    }
    return this.rest<MemberProfileRow[]>(
      'GET',
      `member_profiles?order=created_at.desc&limit=${safeLimit}`,
    );
  }

  async getMemberById(memberId: string): Promise<MemberProfileRow | null> {
    const rows = await this.rest<MemberProfileRow[]>(
      'GET',
      `member_profiles?member_id=eq.${encodeURIComponent(memberId)}&limit=1`,
    );
    return rows[0] ?? null;
  }

  async getMemberByAuthUserId(authUserId: string): Promise<MemberProfileRow | null> {
    const rows = await this.rest<MemberProfileRow[]>(
      'GET',
      `member_profiles?auth_user_id=eq.${encodeURIComponent(authUserId)}&limit=1`,
    );
    return rows[0] ?? null;
  }

  async getMemberByPhone(phone: string): Promise<MemberProfileRow | null> {
    const rows = await this.rest<MemberProfileRow[]>(
      'GET',
      `member_profiles?phone=eq.${encodeURIComponent(phone)}&limit=1`,
    );
    return rows[0] ?? null;
  }

  async createMemberProfile(input: {
    auth_user_id?: string | null;
    phone: string;
    name: string;
    pin_hash?: string | null;
  }): Promise<MemberProfileRow> {
    const rows = await this.rest<MemberProfileRow[]>(
      'POST',
      'member_profiles',
      {
        auth_user_id: input.auth_user_id ?? null,
        phone: input.phone,
        name: input.name,
        pin_hash: input.pin_hash ?? null,
        status: 'ACTIVE',
        points_balance: 0,
      },
      'return=representation',
    );
    return rows[0];
  }

  async updateMemberProfile(
    memberId: string,
    patch: Partial<
      Pick<
        MemberProfileRow,
        'auth_user_id' | 'status' | 'pin_hash' | 'always_require_pin' | 'failed_pin_attempts'
      >
    >,
  ): Promise<void> {
    await this.rest(
      'PATCH',
      `member_profiles?member_id=eq.${encodeURIComponent(memberId)}`,
      { ...patch, updated_at: new Date().toISOString() },
    );
  }

  async getCardByUid(cardUid: string): Promise<MemberCardRow | null> {
    const rows = await this.rest<MemberCardRow[]>(
      'GET',
      `member_cards?card_uid=eq.${encodeURIComponent(cardUid)}&limit=1`,
    );
    return rows[0] ?? null;
  }

  async listCardsByMember(memberId: string): Promise<MemberCardRow[]> {
    return this.rest<MemberCardRow[]>(
      'GET',
      `member_cards?member_id=eq.${encodeURIComponent(memberId)}&order=provisioned_at.desc`,
    );
  }

  async upsertCard(
    card: Omit<MemberCardRow, 'provisioned_at' | 'replay_attempts'> & { replay_attempts?: number },
  ): Promise<MemberCardRow> {
    const rows = await this.rest<MemberCardRow[]>(
      'POST',
      'member_cards?on_conflict=card_uid',
      { ...card, updated_at: new Date().toISOString() },
      'resolution=merge-duplicates,return=representation',
    );
    return rows[0];
  }

  async revokeCard(cardUid: string, reason: string): Promise<void> {
    const now = new Date().toISOString();
    await this.rest('PATCH', `member_cards?card_uid=eq.${encodeURIComponent(cardUid)}`, {
      status: 'REVOKED',
      revoked_at: now,
      revoked_reason: reason,
      updated_at: now,
    });
  }

  async listLedgerByMember(memberId: string, limit: number): Promise<MemberLedgerRow[]> {
    return this.rest<MemberLedgerRow[]>(
      'GET',
      `member_ledger_txns?member_id=eq.${encodeURIComponent(memberId)}&order=created_at.desc&limit=${limit}`,
    );
  }

  async createQuote(quote: Omit<PosQuoteRow, 'created_at'>): Promise<PosQuoteRow> {
    const rows = await this.rest<PosQuoteRow[]>(
      'POST',
      'pos_quotes',
      quote,
      'return=representation',
    );
    return rows[0];
  }

  async getQuote(quoteId: string): Promise<PosQuoteRow | null> {
    const rows = await this.rest<PosQuoteRow[]>(
      'GET',
      `pos_quotes?quote_id=eq.${encodeURIComponent(quoteId)}&limit=1`,
    );
    return rows[0] ?? null;
  }

  async createPendingStkLock(lock: {
    checkout_request_id: string;
    member_id: string;
    amount_kes: number;
    phone: string;
  }): Promise<void> {
    await this.rest('POST', 'idem_locks', {
      idempotency_key: lock.checkout_request_id,
      checkout_request_id: lock.checkout_request_id,
      status: 'PENDING',
      member_id: lock.member_id,
      amount_kes: lock.amount_kes,
      phone: lock.phone,
    });
  }

  async getIdemLock(key: string): Promise<IdemLockRow | null> {
    const rows = await this.rest<IdemLockRow[]>(
      'GET',
      `idem_locks?idempotency_key=eq.${encodeURIComponent(key)}&limit=1`,
    );
    return rows[0] ?? null;
  }

  async listStalePendingStkLocks(olderThanIso: string, limit: number): Promise<IdemLockRow[]> {
    return this.rest<IdemLockRow[]>(
      'GET',
      `idem_locks?status=eq.PENDING&created_at=lt.${encodeURIComponent(olderThanIso)}&order=created_at.asc&limit=${limit}`,
    );
  }

  async markStkLockFailed(checkoutRequestId: string, reason: string): Promise<void> {
    await this.rest(
      'PATCH',
      `idem_locks?idempotency_key=eq.${encodeURIComponent(checkoutRequestId)}&status=eq.PENDING`,
      { status: 'FAILED', result_desc: reason, updated_at: new Date().toISOString() },
    );
  }

  async enqueueMpesaCallback(checkoutRequestId: string, rawPayload: unknown): Promise<string> {
    const rows = await this.rest<Array<{ id: string }>>(
      'POST',
      'mpesa_callback_queue',
      { checkout_request_id: checkoutRequestId, raw_payload: rawPayload, status: 'PENDING' },
      'return=representation',
    );
    return rows[0].id;
  }

  async listPendingCallbacks(limit: number): Promise<MpesaCallbackQueueRow[]> {
    return this.rest<MpesaCallbackQueueRow[]>(
      'GET',
      `mpesa_callback_queue?status=in.(PENDING,RETRY)&order=created_at.asc&limit=${limit}`,
    );
  }

  async updateCallbackQueueRow(
    id: string,
    patch: { status: MpesaCallbackQueueRow['status']; attempts?: number; last_error?: string | null },
  ): Promise<void> {
    await this.rest('PATCH', `mpesa_callback_queue?id=eq.${encodeURIComponent(id)}`, {
      ...patch,
      processed_at: patch.status === 'PROCESSED' ? new Date().toISOString() : undefined,
    });
  }

  async atomicCreditMpesaTopUp(params: {
    memberId: string;
    mpesaReceipt: string;
    checkoutRequestId?: string;
    amountKes: number;
    pointsToCredit: number;
  }): Promise<{ already_processed: boolean; new_balance: number; txn_id?: string }> {
    return this.rest('POST', 'rpc/atomic_credit_mpesa_topup', {
      p_member_id: params.memberId,
      p_mpesa_receipt: params.mpesaReceipt,
      p_checkout_request_id: params.checkoutRequestId ?? null,
      p_amount_kes: params.amountKes,
      p_points_to_credit: params.pointsToCredit,
    });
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
    return this.rest('POST', 'rpc/atomic_redeem_ntag21x_points', {
      p_idempotency_key: params.idempotencyKey,
      p_member_id: params.memberId,
      p_card_uid: params.cardUid,
      p_new_ctr: params.newCounter,
      p_points_cost: params.pointsCost,
      p_kes_equivalent: params.kesEquivalent,
      p_pos_order_id: params.posOrderId,
      p_receipt_ref: params.receiptRef,
    });
  }

  async createRegistrationRequest(input: {
    name: string;
    email: string;
    phone: string;
    pin_hash?: string | null;
    password_encrypted?: string | null;
    notes?: string | null;
  }): Promise<MemberRegistrationRequestRow> {
    const rows = await this.rest<MemberRegistrationRequestRow[]>(
      'POST',
      'member_registration_requests',
      {
        name: input.name,
        email: input.email.toLowerCase(),
        phone: input.phone,
        pin_hash: input.pin_hash ?? null,
        password_encrypted: input.password_encrypted ?? null,
        notes: input.notes ?? null,
        status: 'PENDING',
      },
      'return=representation',
    );
    return rows[0];
  }

  async listRegistrationRequests(
    status?: 'PENDING' | 'APPROVED' | 'REJECTED',
    limit = 100,
  ): Promise<MemberRegistrationRequestRow[]> {
    const safeLimit = Math.max(1, Math.min(200, limit));
    const filter = status ? `status=eq.${encodeURIComponent(status)}&` : '';
    return this.rest<MemberRegistrationRequestRow[]>(
      'GET',
      `member_registration_requests?${filter}order=created_at.desc&limit=${safeLimit}`,
    );
  }

  async getRegistrationRequestById(requestId: string): Promise<MemberRegistrationRequestRow | null> {
    const rows = await this.rest<MemberRegistrationRequestRow[]>(
      'GET',
      `member_registration_requests?request_id=eq.${encodeURIComponent(requestId)}&limit=1`,
    );
    return rows[0] ?? null;
  }

  async findLatestRegistrationRequestByEmail(
    email: string,
  ): Promise<MemberRegistrationRequestRow | null> {
    const rows = await this.rest<MemberRegistrationRequestRow[]>(
      'GET',
      `member_registration_requests?email=ilike.${encodeURIComponent(email.trim())}&order=created_at.desc&limit=1`,
    );
    return rows[0] ?? null;
  }

  async findPendingRegistrationRequest(
    email: string,
    phone: string,
  ): Promise<MemberRegistrationRequestRow | null> {
    const rows = await this.rest<MemberRegistrationRequestRow[]>(
      'GET',
      `member_registration_requests?status=eq.PENDING&or=(email.ilike.${encodeURIComponent(email.trim())},phone.eq.${encodeURIComponent(phone.trim())})&limit=1`,
    );
    return rows[0] ?? null;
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
    const rows = await this.rest<MemberRegistrationRequestRow[]>(
      'PATCH',
      `member_registration_requests?request_id=eq.${encodeURIComponent(requestId)}`,
      { ...patch, updated_at: new Date().toISOString() },
      'return=representation',
    );
    return rows[0];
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
    const rows = await this.rest<ManualTopUpRequestRow[]>(
      'POST',
      'member_manual_topup_requests',
      {
        member_id: input.member_id,
        payment_method: input.payment_method,
        amount_kes: input.amount_kes,
        points_expected: input.points_expected,
        payment_reference: input.payment_reference ? input.payment_reference.trim().toUpperCase() : null,
        payer_phone: input.payer_phone?.trim() || null,
        notes: input.notes?.trim() || null,
        status: 'PENDING',
      },
      'return=representation',
    );
    return rows[0];
  }

  async listManualTopUpRequests(
    status?: 'PENDING' | 'APPROVED' | 'REJECTED',
    limit = 100,
  ): Promise<ManualTopUpRequestRow[]> {
    const safeLimit = Math.max(1, Math.min(200, limit));
    const filter = status ? `status=eq.${encodeURIComponent(status)}&` : '';
    return this.rest<ManualTopUpRequestRow[]>(
      'GET',
      `member_manual_topup_requests?${filter}order=created_at.desc&limit=${safeLimit}`,
    );
  }

  async listManualTopUpRequestsByMember(
    memberId: string,
    limit = 50,
  ): Promise<ManualTopUpRequestRow[]> {
    const safeLimit = Math.max(1, Math.min(200, limit));
    return this.rest<ManualTopUpRequestRow[]>(
      'GET',
      `member_manual_topup_requests?member_id=eq.${encodeURIComponent(memberId)}&order=created_at.desc&limit=${safeLimit}`,
    );
  }

  async getManualTopUpRequestById(requestId: string): Promise<ManualTopUpRequestRow | null> {
    const rows = await this.rest<ManualTopUpRequestRow[]>(
      'GET',
      `member_manual_topup_requests?request_id=eq.${encodeURIComponent(requestId)}&limit=1`,
    );
    return rows[0] ?? null;
  }

  async hasMpesaReceiptBeenUsed(paymentReference: string): Promise<boolean> {
    const clean = paymentReference.trim().toUpperCase();
    if (!clean) return false;
    const [ledgerRows, reqRows] = await Promise.all([
      this.rest<Array<{ txn_id: string }>>(
        'GET',
        `member_ledger_txns?mpesa_receipt=ilike.${encodeURIComponent(clean)}&select=txn_id&limit=1`,
      ),
      this.rest<Array<{ request_id: string }>>(
        'GET',
        `member_manual_topup_requests?payment_method=eq.MPESA_MANUAL&payment_reference=ilike.${encodeURIComponent(clean)}&status=in.(PENDING,APPROVED)&select=request_id&limit=1`,
      ),
    ]);
    return ledgerRows.length > 0 || reqRows.length > 0;
  }

  async rejectManualTopUpRequest(
    requestId: string,
    reviewedBy: string,
    reviewNotes?: string | null,
  ): Promise<ManualTopUpRequestRow> {
    const now = new Date().toISOString();
    const rows = await this.rest<ManualTopUpRequestRow[]>(
      'PATCH',
      `member_manual_topup_requests?request_id=eq.${encodeURIComponent(requestId)}`,
      {
        status: 'REJECTED',
        reviewed_by: reviewedBy,
        reviewed_at: now,
        review_notes: reviewNotes?.trim() || 'Declined by reception staff',
        updated_at: now,
      },
      'return=representation',
    );
    return rows[0];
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
    return this.rest('POST', 'rpc/atomic_credit_manual_topup', {
      p_member_id: params.memberId,
      p_payment_method: params.paymentMethod,
      p_amount_kes: params.amountKes,
      p_points_to_credit: params.pointsToCredit,
      p_payment_reference: params.paymentReference ?? null,
      p_idempotency_key: params.idempotencyKey ?? null,
      p_verified_by: params.verifiedBy,
      p_notes: params.notes ?? null,
    });
  }

  async atomicApproveManualTopUpRequest(params: {
    requestId: string;
    pointsToCredit: number;
    reviewedBy: string;
    reviewNotes?: string | null;
  }): Promise<AtomicApproveManualTopUpResult> {
    return this.rest('POST', 'rpc/atomic_approve_manual_topup_request', {
      p_request_id: params.requestId,
      p_points_to_credit: params.pointsToCredit,
      p_reviewed_by: params.reviewedBy,
      p_review_notes: params.reviewNotes ?? null,
    });
  }
}
