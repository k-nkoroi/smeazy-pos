/**
 * Isolated AWS API Gateway HTTP Client for the Members' Loyalty Program (NTAG 21x).
 *
 * Runs as an independent datastream alongside SMEazy POS's existing Supabase sync.
 * Strictly guarded by `ENABLE_MEMBERS_PROGRAM` so zero external traffic occurs
 * when the feature flag is false (default).
 */

import {
  type MembersProgramConfig,
  assertMembersProgramEnabled,
  loadMembersProgramConfig,
} from './config.ts';
import type {
  ApproveManualTopUpResponse,
  ApproveMemberRequestResponse,
  DirectManualTopUpRequest,
  DirectManualTopUpResponse,
  FreezeLostCardRequest,
  FreezeLostCardResponse,
  ListManualTopUpRequestsResponse,
  ListMemberRequestsResponse,
  ListMembersResponse,
  ListMyManualTopUpRequestsResponse,
  ManualTopUpRequestDto,
  MemberLedgerResponse,
  MemberProfileSummary,
  MembersProgramSettingsDto,
  PosQuoteRequest,
  PosQuoteResponse,
  PosRedeemRequest,
  PosRedeemResponse,
  ProvisionCardRequest,
  ProvisionCardResponse,
  RegisterMemberRequest,
  RegisterMemberResponse,
  RevokeCardRequest,
  SetMemberPinRequest,
  SubmitManualTopUpRequest,
  WalletTopUpRequest,
  WalletTopUpResponse,
} from './types.ts';

export interface PosStaffIdentity {
  id: string;
  email?: string;
  name?: string;
  roles: string[];
}

export interface MembersApiClientOptions {
  config?: Partial<MembersProgramConfig>;
  /** Provides a valid Supabase or Cognito JWT (Member or Waitstaff group). Optional when POS Staff Bridge auth is active. */
  getCognitoJwt?: () => Promise<string> | string;
  /** Provides the currently logged-in SMEazy POS staff identity for automatic Cashier+/Waitstaff authorization. */
  getPosStaffIdentity?: () => PosStaffIdentity | null;
  /** Optional custom fetch implementation for unit tests or Tauri HTTP bridges. */
  fetchFn?: typeof fetch;
}

const KENYAN_MSISDN_RE = /^254[17]\d{8}$/;

export class MembersApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly body: unknown;

  constructor(status: number, message: string, body?: unknown, code?: string) {
    super(message);
    this.name = 'MembersApiError';
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

export class MembersApiClient {
  private readonly config: MembersProgramConfig;
  private readonly getCognitoJwt?: () => Promise<string> | string;
  private readonly getPosStaffIdentity?: () => PosStaffIdentity | null;
  private readonly fetchFn: typeof fetch;

  constructor(options: MembersApiClientOptions) {
    this.config = loadMembersProgramConfig(options.config);
    this.getCognitoJwt = options.getCognitoJwt;
    this.getPosStaffIdentity = options.getPosStaffIdentity;
    this.fetchFn = options.fetchFn ?? globalThis.fetch.bind(globalThis);
  }

  private assertReady(action: string): string {
    assertMembersProgramEnabled(action, this.config);
    const base = this.config.awsApiBaseUrl;
    if (!base) {
      throw new Error(
        `MEMBERS_API_BASE_URL is not configured. Cannot execute ${action}.`,
      );
    }
    const isHttps = base.startsWith('https://');
    const isAllowedLocal =
      this.config.allowInsecureLocalApi &&
      (base.startsWith('http://127.0.0.1') || base.startsWith('http://localhost'));
    if (!isHttps && !isAllowedLocal) {
      throw new Error(
        `Members API URL must enforce HTTPS (received "${base}").`,
      );
    }
    return base;
  }

  private async requestJson<TRes>(
    method: 'GET' | 'POST',
    path: string,
    payload?: unknown,
  ): Promise<TRes> {
    const base = this.assertReady(`${method} ${path}`);
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (this.config.supabaseAnonKey) {
      headers.apikey = this.config.supabaseAnonKey;
    }

    const posStaff = this.config.posStaffApiKey ? this.getPosStaffIdentity?.() ?? null : null;
    if (this.config.posStaffApiKey && posStaff) {
      headers['x-pos-staff-key'] = this.config.posStaffApiKey;
      headers['x-pos-staff-id'] = posStaff.id;
      if (posStaff.email) headers['x-pos-staff-email'] = posStaff.email;
      if (posStaff.name) headers['x-pos-staff-name'] = posStaff.name;
      headers['x-pos-staff-roles'] = posStaff.roles.join(',');
      if (this.config.supabaseAnonKey && this.config.supabaseAnonKey.split('.').length === 3) {
        headers.Authorization = `Bearer ${this.config.supabaseAnonKey}`;
      }
    } else {
      const token = this.getCognitoJwt ? await this.getCognitoJwt() : '';
      if (!token) {
        throw new MembersApiError(401, 'Missing auth token or POS Staff Bridge Key for Members API request');
      }
      headers.Authorization = `Bearer ${token}`;
    }

    const res = await this.fetchFn(`${base}${path}`, {
      method,
      headers,
      body: payload !== undefined ? JSON.stringify(payload) : undefined,
    });

    const text = await res.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = text;
    }

    if (!res.ok) {
      const obj = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
      const msg =
        (obj?.message ? String(obj.message) : undefined) ??
        (obj?.error ? String(obj.error) : undefined) ??
        `Members API error (${res.status})`;
      const code = obj?.code ? String(obj.code) : undefined;
      throw new MembersApiError(res.status, msg, parsed, code);
    }

    return parsed as TRes;
  }

  // ── Member Portal Endpoints (Auth: Member Cognito JWT) ────────────────────

  /** GET /v1/member/profile — Authoritative DynamoDB balance & bound NTAG 21x cards. */
  async getMemberProfile(): Promise<MemberProfileSummary> {
    return this.requestJson<MemberProfileSummary>('GET', '/v1/member/profile');
  }

  /** GET /v1/member/ledger — Immutable transaction history. */
  async getMemberLedger(limit = 50): Promise<MemberLedgerResponse> {
    return this.requestJson<MemberLedgerResponse>('GET', `/v1/member/ledger?limit=${encodeURIComponent(String(limit))}`);
  }

  /** POST /v1/wallet/topup — Member M-Pesa Daraja STK Push top-up. */
  async initiateTopUp(req: WalletTopUpRequest): Promise<WalletTopUpResponse> {
    if (!Number.isInteger(req.amount_kes) || req.amount_kes <= 0) {
      throw new Error('amount_kes must be a positive integer');
    }
    if (!KENYAN_MSISDN_RE.test(req.phone)) {
      throw new Error('phone must be a 12-digit Kenyan number in format 2547XXXXXXXX or 2541XXXXXXXX');
    }
    return this.requestJson<WalletTopUpResponse>('POST', '/v1/wallet/topup', req);
  }

  /** POST /v1/wallet/manual-topup-request — Member submits offline M-Pesa confirmation code or Cash payment for staff verification. */
  async submitManualTopUpRequest(req: SubmitManualTopUpRequest): Promise<ManualTopUpRequestDto> {
    if (!Number.isFinite(req.amount_kes) || req.amount_kes <= 0) {
      throw new Error('amount_kes must be a positive amount');
    }
    if (req.payment_method === 'MPESA_MANUAL' && !req.payment_reference?.trim()) {
      throw new Error('M-Pesa confirmation code is required for manual M-Pesa top-ups');
    }
    return this.requestJson<ManualTopUpRequestDto>('POST', '/v1/wallet/manual-topup-request', req);
  }

  /** GET /v1/wallet/manual-topup-requests — Member views their submitted manual M-Pesa / Cash requests. */
  async listMyManualTopUpRequests(): Promise<ListMyManualTopUpRequestsResponse> {
    return this.requestJson<ListMyManualTopUpRequestsResponse>('GET', '/v1/wallet/manual-topup-requests');
  }

  /** POST /v1/member/cards/freeze — One-tap Freeze Lost Card. */
  async freezeLostCard(req: FreezeLostCardRequest = {}): Promise<FreezeLostCardResponse> {
    return this.requestJson<FreezeLostCardResponse>('POST', '/v1/member/cards/freeze', req);
  }

  /** POST /v1/member/pin — Set or update 4-6 digit redemption PIN. */
  async setMemberPin(req: SetMemberPinRequest): Promise<{ ok: boolean }> {
    if (!/^\d{4,6}$/.test(req.pin)) {
      throw new Error('PIN must be 4 to 6 digits');
    }
    return this.requestJson<{ ok: boolean }>('POST', '/v1/member/pin', req);
  }

  // ── Waitstaff & Front-Desk Endpoints (Auth: Waitstaff Cognito JWT) ────────

  /** POST /v1/pos/quote — Compute member discounted total & points required. */
  async requestPosQuote(req: PosQuoteRequest): Promise<PosQuoteResponse> {
    if (!req.pos_order_id.trim()) {
      throw new Error('pos_order_id is required');
    }
    if (!Number.isFinite(req.regular_total_kes) || req.regular_total_kes < 0) {
      throw new Error('regular_total_kes must be a non-negative number');
    }
    return this.requestJson<PosQuoteResponse>('POST', '/v1/pos/quote', req);
  }

  /** POST /v1/pos/redeem — Verify MIFARE Classic 1K (Block 4) or NTAG 21x card & atomically deduct points. */
  async redeemPosPoints(req: PosRedeemRequest): Promise<PosRedeemResponse> {
    if (!req.quote_id.trim() || !req.pos_order_id.trim() || !req.idempotency_key.trim()) {
      throw new Error('quote_id, pos_order_id, and idempotency_key are required');
    }
    const payloadStr = (req.nfc_tap_payload ?? req.nfc_sun_payload ?? '').trim();
    const hasMifareFields = Boolean(req.card_uid?.trim() && req.block4_token_hex?.trim());
    if (!payloadStr && !hasMifareFields) {
      throw new Error('nfc_tap_payload (or card_uid + block4_token_hex) is required');
    }
    return this.requestJson<PosRedeemResponse>('POST', '/v1/pos/redeem', {
      ...req,
      nfc_tap_payload:
        payloadStr ||
        `M1:${req.card_uid!.replace(/[:\s-]/g, '').toUpperCase()}:${req.block4_token_hex!.replace(/[:\s-]/g, '').toUpperCase()}`,
    });
  }

  /** POST /v1/members/register — Front-desk member onboarding. */
  async registerMember(req: RegisterMemberRequest): Promise<RegisterMemberResponse> {
    if (!req.name.trim()) throw new Error('Member name is required');
    if (!KENYAN_MSISDN_RE.test(req.phone)) {
      throw new Error('phone must be a 12-digit Kenyan number (2547XXXXXXXX / 2541XXXXXXXX)');
    }
    return this.requestJson<RegisterMemberResponse>('POST', '/v1/members/register', req);
  }

  /** GET /v1/members/lookup?phone=... — Find member by Kenyan phone before provisioning a card. */
  async lookupMemberByPhone(phone: string): Promise<MemberProfileSummary> {
    if (!KENYAN_MSISDN_RE.test(phone)) {
      throw new Error('phone must be a 12-digit Kenyan number (2547XXXXXXXX / 2541XXXXXXXX)');
    }
    return this.requestJson<MemberProfileSummary>(
      'GET',
      `/v1/members/lookup?phone=${encodeURIComponent(phone)}`,
    );
  }

  /** POST /v1/cards/provision — Register NTAG 213/215/216 card & get hardware write plan for smartphone NFC. */
  async provisionCard(req: ProvisionCardRequest): Promise<ProvisionCardResponse> {
    return this.requestJson<ProvisionCardResponse>('POST', '/v1/cards/provision', req);
  }

  /** POST /v1/cards/revoke — Revoke a lost or damaged NTAG 21x card from front desk. */
  async revokeCard(req: RevokeCardRequest): Promise<{ status: 'REVOKED'; card_uid: string }> {
    return this.requestJson<{ status: 'REVOKED'; card_uid: string }>('POST', '/v1/cards/revoke', req);
  }

  /** GET /v1/members — Searchable Members directory for Dashboard Members Area (Cashiers+). */
  async listMembers(search?: string, limit = 100): Promise<ListMembersResponse> {
    const qs = new URLSearchParams({ limit: String(limit) });
    if (search?.trim()) qs.set('search', search.trim());
    return this.requestJson<ListMembersResponse>('GET', `/v1/members?${qs.toString()}`);
  }

  /** GET /v1/members/ledger?member_id=... — View any member's immutable points ledger. */
  async getMemberLedgerAdmin(memberId: string, limit = 50): Promise<MemberLedgerResponse> {
    return this.requestJson<MemberLedgerResponse>(
      'GET',
      `/v1/members/ledger?member_id=${encodeURIComponent(memberId)}&limit=${encodeURIComponent(String(limit))}`,
    );
  }

  /** POST /v1/members/pin-reset — Set/reset a member's 4-digit 2FA transaction PIN. */
  async resetMemberPin(memberId: string, pin: string): Promise<{ ok: boolean }> {
    if (!/^\d{4}$/.test(pin.trim())) {
      throw new Error('Member 2FA PIN must be exactly 4 digits');
    }
    return this.requestJson<{ ok: boolean }>('POST', '/v1/members/pin-reset', {
      member_id: memberId,
      pin: pin.trim(),
    });
  }

  /** GET /v1/members/config — Load current member discount % & points rules. */
  async getProgramConfig(): Promise<MembersProgramSettingsDto> {
    return this.requestJson<MembersProgramSettingsDto>('GET', '/v1/members/config');
  }

  /** POST /v1/members/config — Save member discount %, points rate, manual instructions & optional 1FA/2FA PIN toggle. */
  async updateProgramConfig(patch: {
    kes_to_points_rate?: number;
    default_discount_pct?: number;
    require_member_pin?: boolean;
    sku_overrides?: Record<string, { memberPriceKes?: number; discountPct?: number }>;
    manual_payment_instructions?: string;
  }): Promise<MembersProgramSettingsDto> {
    return this.requestJson<MembersProgramSettingsDto>('POST', '/v1/members/config', patch);
  }

  /** POST /v1/members/manual-topup — Cashier+ directly verifies offline M-Pesa or Cash payment and credits points atomically. */
  async creditManualTopUp(req: DirectManualTopUpRequest): Promise<DirectManualTopUpResponse> {
    if (!req.member_id.trim()) throw new Error('member_id is required');
    if (!Number.isFinite(req.amount_kes) || req.amount_kes <= 0) {
      throw new Error('amount_kes must be positive');
    }
    if (req.payment_method === 'MPESA_MANUAL' && !req.payment_reference?.trim()) {
      throw new Error('M-Pesa confirmation code is required for manual M-Pesa top-ups');
    }
    return this.requestJson<DirectManualTopUpResponse>('POST', '/v1/members/manual-topup', req);
  }

  /** GET /v1/members/topup-requests — List member-submitted manual M-Pesa / Cash payment proofs awaiting verification. */
  async listManualTopUpRequests(
    status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'ALL' = 'PENDING',
  ): Promise<ListManualTopUpRequestsResponse> {
    return this.requestJson<ListManualTopUpRequestsResponse>(
      'GET',
      `/v1/members/topup-requests?status=${encodeURIComponent(status)}`,
    );
  }

  /** POST /v1/members/topup-requests/:id/approve — Verify manual payment proof and credit points to member wallet. */
  async approveManualTopUpRequest(
    requestId: string,
    reviewNotes?: string,
  ): Promise<ApproveManualTopUpResponse> {
    return this.requestJson<ApproveManualTopUpResponse>(
      'POST',
      `/v1/members/topup-requests/${encodeURIComponent(requestId)}/approve`,
      { request_id: requestId, review_notes: reviewNotes },
    );
  }

  /** POST /v1/members/topup-requests/:id/reject — Decline an unverifiable manual payment proof. */
  async rejectManualTopUpRequest(
    requestId: string,
    reason?: string,
  ): Promise<{ request_id: string; status: 'REJECTED' }> {
    return this.requestJson<{ request_id: string; status: 'REJECTED' }>(
      'POST',
      `/v1/members/topup-requests/${encodeURIComponent(requestId)}/reject`,
      { request_id: requestId, reason },
    );
  }

  /** POST /v1/staff/sync-roles — Auto-promote matching POS Cashier+/Waitstaff accounts in Supabase Auth (replaces manual SQL Step 6). */
  async syncStaffRoles(
    staff: Array<{ email: string; roles: string[] }>,
  ): Promise<{ synced: number; eligible_count: number }> {
    return this.requestJson<{ synced: number; eligible_count: number }>('POST', '/v1/staff/sync-roles', {
      staff,
    });
  }

  /** GET /v1/members/requests — List website membership applications awaiting POS staff approval. */
  async listRegistrationRequests(
    status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'ALL' = 'PENDING',
  ): Promise<ListMemberRequestsResponse> {
    return this.requestJson<ListMemberRequestsResponse>(
      'GET',
      `/v1/members/requests?status=${encodeURIComponent(status)}`,
    );
  }

  /** POST /v1/members/requests/:id/approve — Approve website member application and add them to active members. */
  async approveRegistrationRequest(
    requestId: string,
    reviewNotes?: string,
  ): Promise<ApproveMemberRequestResponse> {
    return this.requestJson<ApproveMemberRequestResponse>(
      'POST',
      `/v1/members/requests/${encodeURIComponent(requestId)}/approve`,
      { request_id: requestId, review_notes: reviewNotes },
    );
  }

  /** POST /v1/members/requests/:id/reject — Reject a website member application. */
  async rejectRegistrationRequest(
    requestId: string,
    reason?: string,
  ): Promise<{ request_id: string; status: 'REJECTED' }> {
    return this.requestJson<{ request_id: string; status: 'REJECTED' }>(
      'POST',
      `/v1/members/requests/${encodeURIComponent(requestId)}/reject`,
      { request_id: requestId, reason },
    );
  }
}
