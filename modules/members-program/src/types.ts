/**
 * Members' Loyalty & RFID Points Wallet — Contracts & Adapter Types (NTAG 21x).
 *
 * Defines the mandatory PosLoyaltyAdapter interface (Spec Section 3C) and
 * all AWS API Gateway HTTP API contracts for M-Pesa Top-Ups, NTAG 21x NFC
 * redemptions, Member Portal self-service, and Smartphone NFC card provisioning.
 */

import type {
  MemberCardChipType,
  MifareBlock4WritePlan,
  Ntag21xWritePlan,
} from './ntag21x.ts';

export interface ActiveOrderLineItem {
  sku: string;
  qty: number;
  priceKes: number;
}

export interface ActiveOrderSnapshot {
  orderId: string;
  totalKes: number;
  items: ActiveOrderLineItem[];
}

export interface ApplyMemberDiscountAndTenderParams {
  orderId: string;
  discountKes: number;
  paidViaPointsKes: number;
  externalReceiptRef: string;
}

export interface ApplyMemberDiscountAndTenderResult {
  closed: boolean;
}

/**
 * Mandatory thin adapter boundary between the isolated Members Program module
 * and SMEazy POS (Spec Section 3C).
 */
export interface PosLoyaltyAdapter {
  // Read current open cart/ticket from existing POS
  getActiveOrder(orderId: string): Promise<ActiveOrderSnapshot>;
  // Register "MEMBER_POINTS" as a non-breaking tender option in POS
  applyMemberDiscountAndTender(
    params: ApplyMemberDiscountAndTenderParams,
  ): Promise<ApplyMemberDiscountAndTenderResult>;
}

/**
 * Payload emitted to the UI when operating in `MANUAL_BRIDGE` fallback mode
 * so waitstaff can close the POS ticket under a manually recorded "Member Points" tender.
 */
export interface ManualBridgeInstruction {
  mode: 'MANUAL_BRIDGE';
  orderId: string;
  tenderLabel: string;
  tenderMethod: string;
  discountKes: number;
  paidViaPointsKes: number;
  externalReceiptRef: string;
  instructions: string;
}

// ── AWS API Gateway Contracts (Datastream 2 — Server-Side DynamoDB Truth) ─────

/** POST /v1/wallet/topup (Auth: Member Cognito JWT) */
export interface WalletTopUpRequest {
  /** Positive integer amount in KES. */
  amount_kes: number;
  /** Kenyan MSISDN: 12 digits starting with 254 (no '+' or leading '0'). */
  phone: string;
}

export interface WalletTopUpResponse {
  checkout_request_id: string;
  status: 'PENDING';
  amount_kes: number;
  message: string;
}

/** POST /v1/pos/quote (Auth: Waitstaff Cognito JWT) */
export interface PosQuoteLineItem {
  sku: string;
  qty: number;
  price_kes: number;
}

export interface PosQuoteRequest {
  pos_order_id: string;
  regular_total_kes: number;
  line_items?: PosQuoteLineItem[];
  /** Optional tapped card credentials to authenticate & preview member balance/shortfall before redemption. */
  card_uid?: string;
  block4_token_hex?: string;
  nfc_tap_payload?: string;
  hardware_uid?: string;
  hardware_ctr?: number;
}

export interface PosQuoteResponse {
  quote_id: string;
  member_total_kes: number;
  points_required: number;
  discount_applied_kes: number;
  /** False in 1FA card-only mode (default); true only if server enables REQUIRE_MEMBER_PIN=true. */
  require_member_pin?: boolean;
  pin_required_above_points?: number;
  expires_at?: string;
  /** Populated when card credentials were supplied with the quote request. */
  member_id?: string;
  member_name?: string;
  member_phone?: string;
  member_points_balance?: number;
  sufficient_points?: boolean;
  points_shortfall?: number;
  card_uid?: string;
  chip_type?: MemberCardChipType;
}

/** POST /v1/pos/redeem (Auth: Waitstaff / POS Staff Bridge) */
export interface PosRedeemRequest {
  quote_id: string;
  pos_order_id: string;
  idempotency_key: string;
  /**
   * Member card tap payload:
   * - MIFARE Classic 1K: `M1:<8-HEX-UID>:<32-HEX-BLOCK4-TOKEN>` (or explicit `card_uid` + `block4_token_hex`)
   * - NTAG 21x: NDEF URI `?m=<uid>x<ctr>&t=<token>`, compact `UID:CTR:TOKEN`, or JSON
   */
  nfc_tap_payload?: string;
  /** Backward-compatible alias accepted identically to `nfc_tap_payload`. */
  nfc_sun_payload?: string;
  /** MIFARE Classic 1K 4-byte UID (optional explicit field alongside `block4_token_hex`). */
  card_uid?: string;
  /** MIFARE Classic 1K 16-byte Sector 1, Block 4 cryptographic token (32 hex chars). */
  block4_token_hex?: string;
  /** Optional hardware UID reported by PN532 / smartphone NfcA / Web NFC for cross-check. */
  hardware_uid?: string;
  /** Optional 24-bit hardware counter read via READ_CNT (0x39 0x02) on NTAG 21x. */
  hardware_ctr?: number;
  /** Optional 4-6 digit Member PIN (only checked when server sets REQUIRE_MEMBER_PIN=true). */
  member_pin?: string;
}

export interface PosRedeemResponse {
  status: 'APPROVED';
  receipt_ref: string;
  remaining_points: number;
  member_name: string;
  points_deducted?: number;
  member_total_kes?: number;
  discount_applied_kes?: number;
}

/** Bound Member RFID card summary (MIFARE Classic 1K or NTAG 21x — never exposes secrets). */
export interface MemberCardSummary {
  card_uid: string;
  chip_type: MemberCardChipType;
  status: 'ACTIVE' | 'REVOKED';
  last_ctr: number;
  provisioned_at: string;
  revoked_at?: string;
  label?: string;
}

/** Read-only member balance & profile fetched directly from Datastream 2. */
export interface MemberProfileSummary {
  member_id: string;
  phone: string;
  name: string;
  status: 'ACTIVE' | 'FROZEN';
  points_balance: number;
  has_pin: boolean;
  always_require_pin: boolean;
  pin_threshold_points: number;
  kes_to_points_rate?: number;
  manual_payment_instructions?: string;
  cards: MemberCardSummary[];
}

export interface MemberLedgerEntry {
  txn_id: string;
  timestamp: string;
  type: 'TOPUP' | 'REDEMPTION' | 'REVERSAL';
  points_delta: number;
  kes_equivalent: number;
  pos_order_id?: string;
  mpesa_receipt?: string;
  receipt_ref?: string;
  payment_method?: string;
  verified_by?: string;
  idempotency_key: string;
  notes?: string;
}

export interface MemberLedgerResponse {
  member_id: string;
  points_balance: number;
  items: MemberLedgerEntry[];
}

/** POST /v1/member/cards/freeze (Auth: Member Cognito JWT) */
export interface FreezeLostCardRequest {
  /** Specific card UID to revoke; omit to freeze ALL active cards on this wallet. */
  card_uid?: string;
  /** Optionally freeze the wallet itself until front-desk re-verification. */
  freeze_wallet?: boolean;
  reason?: string;
}

export interface FreezeLostCardResponse {
  status: 'FROZEN';
  revoked_card_uids: string[];
  wallet_status: 'ACTIVE' | 'FROZEN';
}

/** POST /v1/member/pin (Auth: Member Cognito JWT) */
export interface SetMemberPinRequest {
  pin: string;
  always_require_pin?: boolean;
}

/** POST /v1/members/register (Auth: Waitstaff Cognito JWT) */
export interface RegisterMemberRequest {
  name: string;
  phone: string;
  initial_pin?: string;
}

export interface RegisterMemberResponse {
  member_id: string;
  name: string;
  phone: string;
  status: 'ACTIVE';
  points_balance: number;
}

/** POST /v1/cards/provision (also aliased at /v1/admin/cards/provision) */
export interface ProvisionCardRequest {
  member_id: string;
  card_uid: string;
  chip_type: MemberCardChipType;
  /**
   * Optional safe 2-phase M1 commit:
   * - `'prepare'`: derives 16-byte server Block 4 token WITHOUT binding in DB yet
   * - `'commit'`: binds UID + verified Block 4 token after physical read-back succeeds
   */
  phase?: 'prepare' | 'commit';
  /** Key ID returned by `phase: 'prepare'` (passed back on `phase: 'commit'`). */
  key_id?: string;
  /** Verified 16-byte Block 4 token hex read back from MIFARE Classic 1K card. */
  block4_token_hex?: string;
  /** True after desktop PN532 read-back confirmed Block 4 matches byte-for-byte. */
  verified_readback?: boolean;
  /** Optional 32-byte NXP ECC Originality Signature read via READ_SIG (0x3C 0x00) on NTAG 21x. */
  originality_sig_hex?: string;
  label?: string;
  /** Set true ONLY if permanently locking CFG0/ACCESS on NTAG 21x (irreversible). */
  lock_config_permanently?: boolean;
}

export interface ProvisionCardResponse {
  card_uid: string;
  member_id: string;
  chip_type: MemberCardChipType;
  status: 'ACTIVE' | 'PENDING_WRITE';
  key_id: string;
  /** 16-byte cryptographic member token (32 uppercase hex chars) for MIFARE Classic 1K Block 4. */
  block4_token_hex?: string;
  /** MIFARE Classic 1K Sector 1, Block 4 write plan for USB-Serial PN532 writer. */
  mifare_write_plan?: MifareBlock4WritePlan;
  /** Complete NTAG 21x hardware write plan (present for NTAG213/215/216 cards). */
  write_plan?: Ntag21xWritePlan;
}

/** POST /v1/cards/revoke (Auth: Waitstaff Cognito JWT) */
export interface RevokeCardRequest {
  card_uid: string;
  reason?: string;
}

/** GET/POST /v1/members/config — Configurable Member discount & points rules */
export interface MembersProgramSettingsDto {
  kes_to_points_rate: number;
  pin_threshold_points: number;
  require_pin_always: boolean;
  default_discount_pct: number;
  sku_overrides: Record<string, { memberPriceKes?: number; discountPct?: number }>;
  manual_payment_instructions?: string;
  api_version?: string;
}

export type ManualPaymentMethod = 'MPESA_MANUAL' | 'CASH';

export interface ManualTopUpRequestDto {
  request_id: string;
  member_id: string;
  member_name?: string;
  member_phone?: string;
  payment_method: ManualPaymentMethod;
  amount_kes: number;
  points_expected: number;
  payment_reference?: string;
  payer_phone?: string;
  notes?: string;
  status: 'PENDING' | 'APPROVED' | 'REJECTED';
  reviewed_by?: string;
  reviewed_at?: string;
  review_notes?: string;
  txn_id?: string;
  created_at: string;
}

export interface SubmitManualTopUpRequest {
  amount_kes: number;
  payment_method: ManualPaymentMethod;
  payment_reference?: string;
  payer_phone?: string;
  notes?: string;
}

export interface ListMyManualTopUpRequestsResponse {
  kes_to_points_rate: number;
  manual_payment_instructions?: string;
  items: ManualTopUpRequestDto[];
}

export interface DirectManualTopUpRequest {
  member_id: string;
  payment_method: ManualPaymentMethod;
  amount_kes: number;
  payment_reference?: string;
  idempotency_key?: string;
  notes?: string;
}

export interface DirectManualTopUpResponse {
  ok: boolean;
  already_processed?: boolean;
  member_id: string;
  member_name: string;
  payment_method: ManualPaymentMethod;
  payment_reference?: string;
  amount_kes: number;
  points_credited: number;
  new_balance: number;
  txn_id?: string;
  verified_by?: string;
}

export interface ListManualTopUpRequestsResponse {
  pending_count: number;
  items: ManualTopUpRequestDto[];
}

export interface ApproveManualTopUpResponse {
  request_id: string;
  status: 'APPROVED';
  points_credited: number;
  new_balance: number;
  txn_id?: string;
  member?: MemberProfileSummary;
}

/** GET /v1/members — Searchable Members Area directory */
export interface ListMembersResponse {
  items: MemberProfileSummary[];
}

/** Website registration application awaiting POS staff approval */
export interface MemberRegistrationRequestSummary {
  request_id: string;
  name: string;
  email: string;
  phone: string;
  has_pin: boolean;
  notes?: string;
  status: 'PENDING' | 'APPROVED' | 'REJECTED';
  member_id?: string;
  reviewed_by?: string;
  reviewed_at?: string;
  review_notes?: string;
  created_at: string;
}

export interface ListMemberRequestsResponse {
  pending_count: number;
  items: MemberRegistrationRequestSummary[];
}

export interface ApproveMemberRequestResponse {
  request_id: string;
  status: 'APPROVED';
  member: MemberProfileSummary;
}
