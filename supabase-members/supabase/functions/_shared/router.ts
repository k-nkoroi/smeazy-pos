/**
 * Complete Portable HTTP Router for the 2nd Free-Tier Supabase Members Backend.
 * Serves the exact same `/v1/...` contracts as the AWS SAM backend so
 * `MembersApiClient`, `SmeazyPosLoyaltyAdapter`, `apps/member-portal`, and SMEazy POS
 * work identically across both cloud providers.
 */

import {
  decryptPendingPassword,
  deriveCardPassword,
  deriveCardToken,
  deriveMifareBlock4TokenHex,
  encryptPendingPassword,
  hashMemberPin,
  normalizeCardUid,
  safeEqualStrings,
  sha256Hex,
  validateOriginalitySignatureHex,
  verifyCardToken,
  verifyMemberPin,
  verifyMifareBlock4Token,
} from './crypto.ts';
import {
  KENYAN_MSISDN_RE,
  parseDarajaCallbackPayload,
  type DarajaClient,
} from './daraja.ts';
import { computeMemberQuote, type QuoteLineInput } from './discounts.ts';
import {
  buildNtag21xWritePlan,
  parseMemberCardTapPayload,
  type MemberCardChipType,
  type Ntag21xChipType,
} from './ntag21x.ts';
import type { MemberProfileRow, SupabaseMembersStore } from './store.ts';

export interface SupabaseAuthUser {
  id: string;
  email?: string;
  phone?: string;
  name?: string;
  role: 'member' | 'waitstaff' | 'admin_staff';
  authMethod?: 'jwt' | 'pos_staff_bridge';
}

export interface RouterDeps {
  store: SupabaseMembersStore;
  daraja: DarajaClient;
  verifyAuthToken: (bearerToken: string) => Promise<SupabaseAuthUser | null>;
  /** Optional hook (used in tests) to create a confirmed Supabase Auth user upon POS approval. */
  createAuthUser?: (input: {
    email: string;
    password: string;
    name: string;
    phone: string;
  }) => Promise<string>;
  secrets: {
    hmacMasterKey: string;
    webhookSecretToken: string;
    cronSecret: string;
    webhookPublicBaseUrl: string;
    tapBaseUrl: string;
    /** Shared secret between SMEazy POS and Datastream 2 Edge Functions for automatic POS staff authorization (no 2nd login or manual SQL needed). */
    posStaffApiKey?: string;
    /** Optional 2FA Member PIN toggle (defaults to `false` for 1FA card-only checkout). */
    requireMemberPin?: boolean;
    supabaseUrl?: string;
    supabaseServiceRoleKey?: string;
  };
  now?: () => Date;
}

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers':
    'authorization, apikey, content-type, x-client-info, x-cron-secret, x-pos-staff-key, x-pos-staff-id, x-pos-staff-email, x-pos-staff-name, x-pos-staff-roles',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Max-Age': '86400',
};

const POS_CASHIER_PLUS_ROLES = new Set([
  'entrepreneur',
  'solopreneur',
  'admin_staff',
  'cashier',
  'owner',
  'admin',
  'manager',
]);

const POS_WAITSTAFF_ROLES = new Set(['operational_staff', 'waitstaff']);

/**
 * Automatic POS Staff Bridge Authorization:
 * When SMEazy POS sends `x-pos-staff-key` (matching `POS_STAFF_API_KEY`) along with the
 * currently logged-in POS staff identity & roles, Cashiers & up are automatically authorized
 * for all Members Area management routes and Waitstaff+ for POS NFC checkout — eliminating
 * manual `UPDATE auth.users` SQL promotion and eliminating a second staff login screen.
 */
function resolvePosStaffBridge(
  req: Request,
  expectedKey?: string,
): { attempted: boolean; caller: SupabaseAuthUser | null; error?: string } {
  const presentedKey = (req.headers.get('x-pos-staff-key') ?? '').trim();
  if (!presentedKey) return { attempted: false, caller: null };

  if (!expectedKey || !safeEqualStrings(expectedKey, presentedKey)) {
    return {
      attempted: true,
      caller: null,
      error: 'Invalid POS Staff Bridge Key — ensure POS_STAFF_API_KEY matches in Members Cloud Setup and Supabase Secrets',
    };
  }

  const rawRoles = (req.headers.get('x-pos-staff-roles') ?? '')
    .split(',')
    .map((r) => r.trim().toLowerCase())
    .filter(Boolean);
  const isCashierPlus = rawRoles.some((r) => POS_CASHIER_PLUS_ROLES.has(r));
  const isWaitstaff = rawRoles.some((r) => POS_WAITSTAFF_ROLES.has(r));

  if (!isCashierPlus && !isWaitstaff) {
    return {
      attempted: true,
      caller: null,
      error: 'Logged-in POS role is not authorized for Members operations (Cashier+ for Members Area; Waitstaff+ for POS NFC checkout)',
    };
  }

  const staffId = (req.headers.get('x-pos-staff-id') ?? '').trim() || 'pos-staff';
  const staffEmail = (req.headers.get('x-pos-staff-email') ?? '').trim() || undefined;
  const staffName = (req.headers.get('x-pos-staff-name') ?? '').trim() || staffEmail || 'POS Staff';

  return {
    attempted: true,
    caller: {
      id: `pos:${staffId}`,
      email: staffEmail,
      name: staffName,
      role: isCashierPlus ? 'admin_staff' : 'waitstaff',
      authMethod: 'pos_staff_bridge',
    },
  };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...CORS_HEADERS,
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    },
  });
}

function errJson(status: number, code: string, message: string): Response {
  return json(status, { code, message });
}

/** Verify a Supabase Auth JWT by calling GoTrue `/auth/v1/user` on the 2nd Supabase project. */
export function createSupabaseJwtVerifier(supabaseUrl: string, anonKey: string) {
  const base = supabaseUrl.replace(/\/+$/, '');
  return async function verifyAuthToken(bearerToken: string): Promise<SupabaseAuthUser | null> {
    if (!bearerToken) return null;
    const res = await fetch(`${base}/auth/v1/user`, {
      headers: {
        apikey: anonKey,
        Authorization: `Bearer ${bearerToken}`,
      },
    });
    if (!res.ok) return null;
    const u = (await res.json()) as {
      id?: string;
      email?: string;
      phone?: string;
      user_metadata?: Record<string, unknown>;
      app_metadata?: Record<string, unknown>;
    };
    if (!u.id) return null;
    const appRole = String(u.app_metadata?.role ?? '').toLowerCase();
    const groups = Array.isArray(u.app_metadata?.groups)
      ? u.app_metadata.groups.map((g) => String(g).toLowerCase())
      : [];
    const isWaitstaff =
      appRole === 'waitstaff' || appRole === 'admin' || groups.includes('waitstaff');
    return {
      id: u.id,
      email: u.email,
      phone: u.phone || (u.user_metadata?.phone ? String(u.user_metadata.phone) : undefined),
      name: u.user_metadata?.name ? String(u.user_metadata.name) : u.email,
      role: isWaitstaff ? 'waitstaff' : 'member',
    };
  };
}

/** Extract logical `/v1/...` path regardless of `/functions/v1/members-api` mount prefix. */
function extractRoutePath(url: URL): string {
  const idx = url.pathname.lastIndexOf('/v1/');
  return idx >= 0 ? url.pathname.slice(idx) : url.pathname;
}

async function resolveOrBootstrapMember(
  store: SupabaseMembersStore,
  user: SupabaseAuthUser,
): Promise<MemberProfileRow> {
  const byAuth = await store.getMemberByAuthUserId(user.id);
  if (byAuth) return byAuth;

  const cleanPhone = (user.phone ?? '').replace(/^\+/, '').trim();
  if (cleanPhone && KENYAN_MSISDN_RE.test(cleanPhone)) {
    const byPhone = await store.getMemberByPhone(cleanPhone);
    if (byPhone) {
      if (!byPhone.auth_user_id) {
        await store.updateMemberProfile(byPhone.member_id, { auth_user_id: user.id });
      }
      return { ...byPhone, auth_user_id: user.id };
    }
  }

  return store.createMemberProfile({
    auth_user_id: user.id,
    phone: cleanPhone || `2547${user.id.replace(/[^0-9]/g, '').padEnd(8, '0').slice(0, 8)}`,
    name: user.name || user.email || 'SMEazy Member',
  });
}

async function processDarajaCallbackRecord(
  deps: RouterDeps,
  rawPayload: unknown,
): Promise<{ handled: boolean; alreadyProcessed?: boolean; failed?: boolean }> {
  const parsed = parseDarajaCallbackPayload(rawPayload);
  const stkLock = await deps.store.getIdemLock(parsed.checkoutRequestId);
  if (!stkLock) return { handled: false };

  if (parsed.resultCode !== 0) {
    await deps.store.markStkLockFailed(
      parsed.checkoutRequestId,
      parsed.resultDesc || `Daraja ResultCode ${parsed.resultCode}`,
    );
    return { handled: true, failed: true };
  }

  const receipt = parsed.mpesaReceiptNumber?.trim();
  const amountKes = parsed.amountKes ?? Number(stkLock.amount_kes);
  if (!receipt || !Number.isFinite(amountKes) || amountKes <= 0) {
    throw new Error('Successful Daraja callback missing MpesaReceiptNumber or positive Amount');
  }

  const settings = await deps.store.getProgramSettings();
  const pointsToCredit = Math.round(amountKes * settings.kesToPointsRate);
  const res = await deps.store.atomicCreditMpesaTopUp({
    memberId: stkLock.member_id,
    mpesaReceipt: receipt,
    checkoutRequestId: parsed.checkoutRequestId,
    amountKes,
    pointsToCredit,
  });

  return { handled: true, alreadyProcessed: res.already_processed };
}

function resolveRequireMemberPin(
  settings: { requireMemberPin?: boolean },
  secretDefault?: boolean,
): boolean {
  // Explicit DB setting (saved via Members Area UI) always takes precedence over env default
  if (settings.requireMemberPin !== undefined) {
    return Boolean(settings.requireMemberPin);
  }
  return Boolean(secretDefault);
}

/** Main Edge Function #1: `/functions/v1/members-api/v1/...` */
export async function handleMembersApiRequest(req: Request, deps: RouterDeps): Promise<Response> {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  try {
    const url = new URL(req.url);
    const route = extractRoutePath(url);
    const method = req.method.toUpperCase();
    const nowFn = deps.now ?? (() => new Date());

    // ── PUBLIC WEBSITE MEMBER REGISTRATION ROUTES (No JWT — Sent for POS Staff Approval) ──
    if (method === 'POST' && route === '/v1/public/member-requests') {
      const body = (await req.json().catch(() => ({}))) as {
        name?: string;
        email?: string;
        phone?: string;
        password?: string;
        initial_pin?: string;
        notes?: string;
      };
      const name = String(body.name ?? '').trim();
      const email = String(body.email ?? '').trim().toLowerCase();
      const phone = String(body.phone ?? '').trim();
      const password = String(body.password ?? '');
      const initialPin = String(body.initial_pin ?? '').trim();

      if (!name) return errJson(400, 'BAD_REQUEST', 'Full name is required');
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return errJson(400, 'BAD_REQUEST', 'A valid email address is required');
      }
      if (!KENYAN_MSISDN_RE.test(phone)) {
        return errJson(400, 'BAD_REQUEST', 'Phone must be 12 digits starting with 2547 or 2541');
      }
      if (password.length < 8) {
        return errJson(400, 'BAD_REQUEST', 'Password must be at least 8 characters');
      }
      if (!/^\d{4}$/.test(initialPin)) {
        return errJson(400, 'BAD_REQUEST', 'Please choose a 4-digit numeric PIN for POS card transactions');
      }

      if (await deps.store.getMemberByPhone(phone)) {
        return errJson(409, 'PHONE_EXISTS', 'A member with this phone number is already registered. Please sign in.');
      }
      const existingPending = await deps.store.findPendingRegistrationRequest(email, phone);
      if (existingPending) {
        return errJson(
          409,
          'REQUEST_PENDING',
          'A membership application for this email or phone is already pending staff approval.',
        );
      }

      const [pinHash, passwordEncrypted] = await Promise.all([
        hashMemberPin(initialPin),
        encryptPendingPassword(deps.secrets.hmacMasterKey, password),
      ]);

      const created = await deps.store.createRegistrationRequest({
        name,
        email,
        phone,
        pin_hash: pinHash,
        password_encrypted: passwordEncrypted,
        notes: body.notes?.trim() || null,
      });

      return json(201, {
        request_id: created.request_id,
        status: created.status,
        name: created.name,
        email: created.email,
        phone: created.phone,
        message: 'Membership application submitted. Once approved by our staff, you can sign in with your email and password.',
      });
    }

    if (method === 'GET' && route === '/v1/public/member-requests/status') {
      const email = String(url.searchParams.get('email') ?? '').trim().toLowerCase();
      if (!email) return json(200, { status: 'NONE' });
      const latest = await deps.store.findLatestRegistrationRequestByEmail(email);
      if (!latest) return json(200, { status: 'NONE' });
      return json(200, {
        status: latest.status,
        review_notes: latest.review_notes ?? undefined,
      });
    }

    let caller: SupabaseAuthUser | null = null;
    const bridge = resolvePosStaffBridge(req, deps.secrets.posStaffApiKey);
    if (bridge.attempted) {
      if (!bridge.caller) {
        return errJson(403, 'FORBIDDEN', bridge.error || 'Unauthorized POS staff bridge credentials');
      }
      caller = bridge.caller;
    } else {
      const authHeader = req.headers.get('authorization') ?? '';
      const bearer = authHeader.toLowerCase().startsWith('bearer ')
        ? authHeader.slice(7).trim()
        : '';
      caller = await deps.verifyAuthToken(bearer);
      if (caller) caller.authMethod = 'jwt';
    }
    if (!caller) return errJson(401, 'UNAUTHORIZED', 'Invalid or missing Supabase JWT or POS Staff Bridge Key');

    // ── MEMBER PORTAL ROUTES ───────────────────────────────────────────────
    if (method === 'GET' && route === '/v1/member/profile') {
      const [settings, member] = await Promise.all([
        deps.store.getProgramSettings(),
        resolveOrBootstrapMember(deps.store, caller),
      ]);
      const cards = await deps.store.listCardsByMember(member.member_id);
      return json(200, {
        member_id: member.member_id,
        phone: member.phone,
        name: member.name,
        status: member.status,
        points_balance: member.points_balance,
        has_pin: Boolean(member.pin_hash),
        always_require_pin: Boolean(member.always_require_pin),
        pin_threshold_points: settings.pinThresholdPoints,
        kes_to_points_rate: settings.kesToPointsRate,
        manual_payment_instructions: settings.manualPaymentInstructions,
        cards: cards.map((c) => ({
          card_uid: c.card_uid,
          chip_type: c.chip_type,
          status: c.status,
          last_ctr: c.last_ctr,
          provisioned_at: c.provisioned_at,
          revoked_at: c.revoked_at ?? undefined,
          label: c.label ?? undefined,
        })),
      });
    }

    if (method === 'GET' && route === '/v1/member/ledger') {
      const member = await resolveOrBootstrapMember(deps.store, caller);
      const rawLimit = Number(url.searchParams.get('limit') ?? '50');
      const limit = Math.max(1, Math.min(200, Number.isFinite(rawLimit) ? rawLimit : 50));
      const txns = await deps.store.listLedgerByMember(member.member_id, limit);
      return json(200, {
        member_id: member.member_id,
        points_balance: member.points_balance,
        items: txns.map((t) => ({
          txn_id: t.txn_id,
          timestamp: t.created_at,
          type: t.type,
          points_delta: t.points_delta,
          kes_equivalent: Number(t.kes_equivalent),
          pos_order_id: t.pos_order_id ?? undefined,
          mpesa_receipt: t.mpesa_receipt ?? undefined,
          receipt_ref: t.receipt_ref ?? undefined,
          payment_method: t.payment_method ?? undefined,
          verified_by: t.verified_by ?? undefined,
          idempotency_key: t.idempotency_key,
          notes: t.notes ?? undefined,
        })),
      });
    }

    if (method === 'POST' && route === '/v1/wallet/manual-topup-request') {
      const body = (await req.json().catch(() => ({}))) as {
        amount_kes?: unknown;
        payment_method?: unknown;
        payment_reference?: unknown;
        payer_phone?: unknown;
        notes?: unknown;
      };
      const amountKes = Number(body.amount_kes);
      const paymentMethod = String(body.payment_method ?? 'MPESA_MANUAL').trim().toUpperCase();
      const paymentReference = String(body.payment_reference ?? '').trim().toUpperCase();
      const payerPhone = String(body.payer_phone ?? '').trim();

      if (!Number.isFinite(amountKes) || amountKes <= 0 || amountKes > 500_000) {
        return errJson(400, 'BAD_REQUEST', 'amount_kes must be a positive amount up to 500,000 KES');
      }
      if (paymentMethod !== 'MPESA_MANUAL' && paymentMethod !== 'CASH') {
        return errJson(400, 'BAD_REQUEST', 'payment_method must be MPESA_MANUAL or CASH');
      }
      if (paymentMethod === 'MPESA_MANUAL' && !/^[A-Z0-9]{6,20}$/.test(paymentReference)) {
        return errJson(
          400,
          'BAD_REQUEST',
          'Enter a valid M-Pesa confirmation code (6–20 letters/numbers, e.g. TL48ABCD9X)',
        );
      }

      const [settings, member] = await Promise.all([
        deps.store.getProgramSettings(),
        resolveOrBootstrapMember(deps.store, caller),
      ]);
      if (member.status !== 'ACTIVE') {
        return errJson(403, 'WALLET_FROZEN', 'Wallet is currently frozen; unfreeze before submitting top-ups');
      }

      if (paymentMethod === 'MPESA_MANUAL') {
        const dup = await deps.store.hasMpesaReceiptBeenUsed(paymentReference);
        if (dup) {
          return errJson(
            409,
            'DUPLICATE_RECEIPT',
            `M-Pesa confirmation code ${paymentReference} has already been submitted or credited`,
          );
        }
      }

      const pointsExpected = Math.max(1, Math.round(amountKes * settings.kesToPointsRate));
      const created = await deps.store.createManualTopUpRequest({
        member_id: member.member_id,
        payment_method: paymentMethod as 'MPESA_MANUAL' | 'CASH',
        amount_kes: amountKes,
        points_expected: pointsExpected,
        payment_reference: paymentReference || null,
        payer_phone: payerPhone || member.phone,
        notes: typeof body.notes === 'string' ? body.notes.trim() || null : null,
      });

      return json(201, {
        request_id: created.request_id,
        member_id: created.member_id,
        member_name: member.name,
        member_phone: member.phone,
        payment_method: created.payment_method,
        amount_kes: Number(created.amount_kes),
        points_expected: created.points_expected,
        payment_reference: created.payment_reference ?? undefined,
        payer_phone: created.payer_phone ?? undefined,
        notes: created.notes ?? undefined,
        status: created.status,
        created_at: created.created_at,
      });
    }

    if (method === 'GET' && route === '/v1/wallet/manual-topup-requests') {
      const [settings, member] = await Promise.all([
        deps.store.getProgramSettings(),
        resolveOrBootstrapMember(deps.store, caller),
      ]);
      const rows = await deps.store.listManualTopUpRequestsByMember(member.member_id, 50);
      return json(200, {
        kes_to_points_rate: settings.kesToPointsRate,
        manual_payment_instructions: settings.manualPaymentInstructions,
        items: rows.map((r) => ({
          request_id: r.request_id,
          member_id: r.member_id,
          member_name: member.name,
          member_phone: member.phone,
          payment_method: r.payment_method,
          amount_kes: Number(r.amount_kes),
          points_expected: r.points_expected,
          payment_reference: r.payment_reference ?? undefined,
          payer_phone: r.payer_phone ?? undefined,
          notes: r.notes ?? undefined,
          status: r.status,
          reviewed_by: r.reviewed_by ?? undefined,
          reviewed_at: r.reviewed_at ?? undefined,
          review_notes: r.review_notes ?? undefined,
          txn_id: r.txn_id ?? undefined,
          created_at: r.created_at,
        })),
      });
    }

    if (method === 'POST' && route === '/v1/wallet/topup') {
      const body = (await req.json()) as { amount_kes?: unknown; phone?: unknown };
      const amountKes = Number(body.amount_kes);
      const phone = String(body.phone ?? '').trim();
      if (!Number.isInteger(amountKes) || amountKes <= 0 || amountKes > 150_000) {
        return errJson(400, 'BAD_REQUEST', 'amount_kes must be a positive integer between 1 and 150,000');
      }
      if (!KENYAN_MSISDN_RE.test(phone)) {
        return errJson(400, 'BAD_REQUEST', 'phone must be a 12-digit Kenyan number (2547XXXXXXXX / 2541XXXXXXXX)');
      }

      const member = await resolveOrBootstrapMember(deps.store, caller);
      if (member.status !== 'ACTIVE') {
        return errJson(403, 'WALLET_FROZEN', 'Wallet is currently frozen; unfreeze before topping up');
      }

      const callbackUrl = `${deps.secrets.webhookPublicBaseUrl.replace(/\/+$/, '')}?token=${encodeURIComponent(deps.secrets.webhookSecretToken)}`;
      const stkResp = await deps.daraja.initiateStkPush({
        phone,
        amountKes,
        accountReference: `MBR-${member.member_id.slice(0, 8).toUpperCase()}`,
        transactionDesc: 'SMEazy TopUp',
        callbackUrl,
      });

      await deps.store.createPendingStkLock({
        checkout_request_id: stkResp.CheckoutRequestID,
        member_id: member.member_id,
        amount_kes: amountKes,
        phone,
      });

      return json(200, {
        checkout_request_id: stkResp.CheckoutRequestID,
        status: 'PENDING',
        amount_kes: amountKes,
        message: stkResp.CustomerMessage || 'M-Pesa prompt sent — enter PIN to complete top-up.',
      });
    }

    if (method === 'POST' && route === '/v1/member/cards/freeze') {
      const body = (await req.json().catch(() => ({}))) as {
        card_uid?: string;
        freeze_wallet?: boolean;
        reason?: string;
      };
      const member = await resolveOrBootstrapMember(deps.store, caller);
      const cards = await deps.store.listCardsByMember(member.member_id);
      const targetUid = body.card_uid ? normalizeCardUid(body.card_uid) : null;
      const toRevoke = cards.filter(
        (c) => c.status === 'ACTIVE' && (!targetUid || c.card_uid === targetUid),
      );
      const reason = body.reason?.trim() || 'Member reported lost/stolen card via Member Portal';
      const revokedUids: string[] = [];
      for (const c of toRevoke) {
        await deps.store.revokeCard(c.card_uid, reason);
        revokedUids.push(c.card_uid);
      }

      let walletStatus = member.status;
      if (body.freeze_wallet) {
        await deps.store.updateMemberProfile(member.member_id, { status: 'FROZEN' });
        walletStatus = 'FROZEN';
      }
      return json(200, {
        status: 'FROZEN',
        revoked_card_uids: revokedUids,
        wallet_status: walletStatus,
      });
    }

    if (method === 'POST' && route === '/v1/member/pin') {
      const body = (await req.json()) as { pin?: string; always_require_pin?: boolean };
      const pinHash = await hashMemberPin(String(body.pin ?? '').trim());
      const member = await resolveOrBootstrapMember(deps.store, caller);
      await deps.store.updateMemberProfile(member.member_id, {
        pin_hash: pinHash,
        always_require_pin: Boolean(body.always_require_pin),
        failed_pin_attempts: 0,
      });
      return json(200, { ok: true });
    }

    // ── WAITSTAFF / POS CHECKOUT ROUTES (Waitstaff & Cashier+) ─────────────
    if (caller.role !== 'waitstaff' && caller.role !== 'admin_staff') {
      return errJson(403, 'FORBIDDEN', 'Waitstaff or Cashier+ role required for POS & card operations');
    }

    if (method === 'POST' && route === '/v1/pos/quote') {
      const body = (await req.json()) as {
        pos_order_id?: unknown;
        regular_total_kes?: unknown;
        line_items?: QuoteLineInput[];
        card_uid?: unknown;
        block4_token_hex?: unknown;
        nfc_tap_payload?: unknown;
        hardware_uid?: unknown;
        hardware_ctr?: unknown;
      };
      const posOrderId = String(body.pos_order_id ?? '').trim();
      const regularTotalKes = Number(body.regular_total_kes);
      if (!posOrderId || !Number.isFinite(regularTotalKes) || regularTotalKes <= 0) {
        return errJson(400, 'BAD_REQUEST', 'pos_order_id and positive regular_total_kes are required');
      }

      const settings = await deps.store.getProgramSettings();
      const requireMemberPin = resolveRequireMemberPin(settings, deps.secrets.requireMemberPin);
      const computed = computeMemberQuote(
        regularTotalKes,
        Array.isArray(body.line_items) ? body.line_items : undefined,
        settings.discountRules,
        settings.kesToPointsRate,
      );
      const now = nowFn();
      const expiresAt = new Date(now.getTime() + 10 * 60 * 1000).toISOString();
      const quoteId = `QT-${crypto.randomUUID().slice(0, 12).toUpperCase()}`;

      await deps.store.createQuote({
        quote_id: quoteId,
        pos_order_id: posOrderId,
        regular_total_kes: computed.regularTotalKes,
        member_total_kes: computed.memberTotalKes,
        discount_applied_kes: computed.discountAppliedKes,
        points_required: computed.pointsRequired,
        created_by: caller.id,
        expires_at: expiresAt,
      });

      // Optional card verification + authoritative balance/shortfall preview before redemption
      let memberPreview: Record<string, unknown> = {};
      const hasCard = Boolean(
        (typeof body.card_uid === 'string' && body.card_uid.trim() &&
          typeof body.block4_token_hex === 'string' && body.block4_token_hex.trim()) ||
        (typeof body.nfc_tap_payload === 'string' && body.nfc_tap_payload.trim()),
      );
      if (hasCard) {
        const hardwareUid =
          typeof body.hardware_uid === 'string' && body.hardware_uid.trim()
            ? normalizeCardUid(body.hardware_uid)
            : undefined;
        const hardwareCounter =
          typeof body.hardware_ctr === 'number' && Number.isInteger(body.hardware_ctr)
            ? body.hardware_ctr
            : undefined;
        let parsedTap;
        try {
          parsedTap = parseMemberCardTapPayload(String(body.nfc_tap_payload ?? ''), {
            hardwareUid,
            hardwareCounter,
            cardUid: typeof body.card_uid === 'string' ? body.card_uid : undefined,
            block4TokenHex:
              typeof body.block4_token_hex === 'string' ? body.block4_token_hex : undefined,
          });
        } catch (err) {
          return errJson(400, 'INVALID_NFC_PAYLOAD', err instanceof Error ? err.message : 'Invalid tap payload');
        }

        const card = await deps.store.getCardByUid(parsedTap.uid);
        if (!card) return errJson(404, 'CARD_NOT_FOUND', 'RFID card is not registered to any member');
        if (card.status !== 'ACTIVE') return errJson(403, 'CARD_REVOKED', 'RFID card has been revoked or frozen');

        const member = await deps.store.getMemberById(card.member_id);
        if (!member) return errJson(404, 'MEMBER_NOT_FOUND', 'Member profile not found');
        if (member.status !== 'ACTIVE') return errJson(403, 'WALLET_FROZEN', 'Member wallet is frozen');

        const tokenOk =
          parsedTap.kind === 'MIFARE_CLASSIC_1K'
            ? await verifyMifareBlock4Token(
                deps.secrets.hmacMasterKey,
                card.card_uid,
                card.key_id,
                card.member_id,
                parsedTap.block4TokenHex,
                card.block4_token_hash,
              )
            : await verifyCardToken(
                deps.secrets.hmacMasterKey,
                card.card_uid,
                card.key_id,
                card.member_id,
                parsedTap.cardToken,
              );
        if (!tokenOk) {
          return errJson(403, 'INVALID_CARD_TOKEN', 'Invalid member card authentication token');
        }

        const sufficient = member.points_balance >= computed.pointsRequired;
        memberPreview = {
          member_id: member.member_id,
          member_name: member.name,
          member_phone: member.phone,
          member_points_balance: member.points_balance,
          sufficient_points: sufficient,
          points_shortfall: sufficient ? 0 : computed.pointsRequired - member.points_balance,
          card_uid: card.card_uid,
          chip_type: card.chip_type,
        };
      }

      return json(200, {
        quote_id: quoteId,
        member_total_kes: computed.memberTotalKes,
        points_required: computed.pointsRequired,
        discount_applied_kes: computed.discountAppliedKes,
        require_member_pin: requireMemberPin,
        pin_required_above_points: settings.pinThresholdPoints,
        expires_at: expiresAt,
        ...memberPreview,
      });
    }

    if (method === 'POST' && route === '/v1/pos/redeem') {
      const body = (await req.json()) as {
        quote_id?: unknown;
        pos_order_id?: unknown;
        idempotency_key?: unknown;
        nfc_tap_payload?: unknown;
        nfc_sun_payload?: unknown;
        card_uid?: unknown;
        block4_token_hex?: unknown;
        hardware_uid?: unknown;
        hardware_ctr?: unknown;
        member_pin?: unknown;
      };
      const quoteId = String(body.quote_id ?? '').trim();
      const posOrderId = String(body.pos_order_id ?? '').trim();
      const idempotencyKey = String(body.idempotency_key ?? '').trim();
      const rawTap = String(body.nfc_tap_payload ?? body.nfc_sun_payload ?? '').trim();
      const explicitCardUid = typeof body.card_uid === 'string' ? body.card_uid.trim() : '';
      const explicitBlock4 = typeof body.block4_token_hex === 'string' ? body.block4_token_hex.trim() : '';
      const memberPin = body.member_pin !== undefined ? String(body.member_pin).trim() : undefined;

      if (!quoteId || !posOrderId || !idempotencyKey || (!rawTap && !(explicitCardUid && explicitBlock4))) {
        return errJson(
          400,
          'BAD_REQUEST',
          'quote_id, pos_order_id, idempotency_key, and nfc_tap_payload (or card_uid + block4_token_hex) are required',
        );
      }

      const quote = await deps.store.getQuote(quoteId);
      if (!quote) return errJson(404, 'QUOTE_NOT_FOUND', 'Quote not found');
      if (quote.pos_order_id !== posOrderId) return errJson(400, 'QUOTE_MISMATCH', 'Quote does not match pos_order_id');
      const now = nowFn();
      if (now.getTime() > new Date(quote.expires_at).getTime()) {
        return errJson(400, 'QUOTE_EXPIRED', 'Quote has expired');
      }

      const hardwareUid =
        typeof body.hardware_uid === 'string' && body.hardware_uid.trim()
          ? normalizeCardUid(body.hardware_uid)
          : undefined;
      const hardwareCounter =
        typeof body.hardware_ctr === 'number' && Number.isInteger(body.hardware_ctr)
          ? body.hardware_ctr
          : undefined;

      let tap;
      try {
        tap = parseMemberCardTapPayload(rawTap, {
          hardwareUid,
          hardwareCounter,
          cardUid: explicitCardUid || undefined,
          block4TokenHex: explicitBlock4 || undefined,
        });
      } catch (err) {
        return errJson(400, 'INVALID_NFC_PAYLOAD', err instanceof Error ? err.message : 'Invalid tap payload');
      }

      if (tap.hardwareUid && tap.hardwareUid !== tap.uid) {
        return errJson(403, 'UID_MISMATCH', 'Card hardware UID does not match tap payload UID');
      }

      const card = await deps.store.getCardByUid(tap.uid);
      if (!card) return errJson(404, 'CARD_NOT_FOUND', 'RFID card is not registered');
      if (card.status !== 'ACTIVE') return errJson(403, 'CARD_REVOKED', 'RFID card has been revoked or frozen');

      const member = await deps.store.getMemberById(card.member_id);
      if (!member) return errJson(404, 'MEMBER_NOT_FOUND', 'Member profile not found');
      if (member.status !== 'ACTIVE') return errJson(403, 'WALLET_FROZEN', 'Member wallet is frozen');

      if (tap.kind === 'MIFARE_CLASSIC_1K') {
        if (card.chip_type !== 'MIFARE_CLASSIC_1K') {
          return errJson(403, 'CARD_TYPE_MISMATCH', 'Card type mismatch — expected NTAG 21x payload');
        }
        const okM1 = await verifyMifareBlock4Token(
          deps.secrets.hmacMasterKey,
          card.card_uid,
          card.key_id,
          card.member_id,
          tap.block4TokenHex,
          card.block4_token_hash,
        );
        if (!okM1) {
          return errJson(403, 'INVALID_CARD_TOKEN', 'Invalid MIFARE Classic 1K Block 4 authentication token');
        }
      } else {
        const tokenValid = await verifyCardToken(
          deps.secrets.hmacMasterKey,
          card.card_uid,
          card.key_id,
          card.member_id,
          tap.cardToken,
        );
        if (!tokenValid) {
          return errJson(403, 'INVALID_CARD_TOKEN', 'Invalid NTAG 21x card authentication token');
        }
      }

      // Pre-flight insufficient points check (atomic RPC also enforces points_balance >= cost)
      if (member.points_balance < quote.points_required) {
        return json(400, {
          code: 'INSUFFICIENT_POINTS',
          message: `Insufficient points balance for ${member.name} (required: ${quote.points_required} pts, available: ${member.points_balance} pts, shortfall: ${quote.points_required - member.points_balance} pts)`,
          member_name: member.name,
          available_points: member.points_balance,
          required_points: quote.points_required,
          shortfall_points: quote.points_required - member.points_balance,
        });
      }

      // Optional 2FA Member PIN — gated behind `REQUIRE_MEMBER_PIN` (defaults to `false` for 1FA card-only checkout)
      const settings = await deps.store.getProgramSettings();
      const pinGateEnabled = resolveRequireMemberPin(settings, deps.secrets.requireMemberPin);
      const pinRequired =
        pinGateEnabled &&
        (quote.points_required > settings.pinThresholdPoints || Boolean(member.always_require_pin));
      if (pinRequired) {
        if (!member.pin_hash) {
          return errJson(
            400,
            'PIN_NOT_SET',
            'Member has not set a 4-digit transaction PIN yet — set PIN in Members Area or Member Portal first',
          );
        }
        if (member.failed_pin_attempts >= 5) {
          return errJson(423, 'PIN_LOCKED', 'Member PIN locked after 5 failed attempts — reset in Members Area or Member Portal');
        }
        if (!memberPin) {
          return errJson(
            400,
            'PIN_REQUIRED',
            'Member must enter their 4-digit PIN to authorize this card transaction',
          );
        }
        const pinOk = await verifyMemberPin(memberPin, member.pin_hash);
        if (!pinOk) {
          await deps.store.updateMemberProfile(member.member_id, {
            failed_pin_attempts: member.failed_pin_attempts + 1,
          });
          return errJson(403, 'INVALID_PIN', 'Incorrect 4-digit Member PIN');
        }
        if (member.failed_pin_attempts > 0) {
          await deps.store.updateMemberProfile(member.member_id, { failed_pin_attempts: 0 });
        }
      }

      const receiptRef = `MBR-${now.toISOString().slice(0, 10).replace(/-/g, '')}-${crypto.randomUUID().slice(0, 6).toUpperCase()}`;
      const rpcRes = await deps.store.atomicRedeemNtag21xPoints({
        idempotencyKey,
        memberId: member.member_id,
        cardUid: card.card_uid,
        newCounter: tap.kind === 'NTAG21X' ? tap.ctr : (card.last_ctr ?? 0) + 1,
        pointsCost: quote.points_required,
        kesEquivalent: Number(quote.member_total_kes),
        posOrderId,
        receiptRef,
      });

      if (!rpcRes.ok) {
        if (rpcRes.code === 'REPLAY_DETECTED') return errJson(409, 'REPLAY_DETECTED', rpcRes.message || 'Replay detected');
        if (rpcRes.code === 'CARD_REVOKED' || rpcRes.code === 'WALLET_FROZEN') {
          return errJson(403, rpcRes.code, rpcRes.message || 'Card or wallet frozen');
        }
        return errJson(400, rpcRes.code || 'BAD_REQUEST', rpcRes.message || 'Redemption failed');
      }

      return json(200, {
        status: 'APPROVED',
        receipt_ref: rpcRes.receipt_ref,
        remaining_points: rpcRes.remaining_points,
        member_name: rpcRes.member_name,
        points_deducted: quote.points_required,
        member_total_kes: Number(quote.member_total_kes),
        discount_applied_kes: Number(quote.discount_applied_kes),
        idempotent_replay: rpcRes.idempotent_replay || undefined,
      });
    }

    // ── MEMBERS AREA MANAGEMENT ROUTES (Cashiers & Up on POS Bridge, or Staff JWT) ──
    if (caller.authMethod === 'pos_staff_bridge' && caller.role !== 'admin_staff') {
      return errJson(403, 'FORBIDDEN', 'Cashier, Admin, or Owner role is required to manage the Members Area');
    }

    if (method === 'POST' && route === '/v1/staff/sync-roles') {
      const body = (await req.json().catch(() => ({}))) as {
        staff?: Array<{ email?: string; roles?: string[] }>;
      };
      const staffList = Array.isArray(body.staff) ? body.staff : [];
      const eligibleEmails = new Set(
        staffList
          .filter((s) => {
            const roles = (s.roles ?? []).map((r) => r.toLowerCase());
            return roles.some((r) => POS_CASHIER_PLUS_ROLES.has(r) || POS_WAITSTAFF_ROLES.has(r));
          })
          .map((s) => String(s.email ?? '').trim().toLowerCase())
          .filter(Boolean),
      );
      if (!deps.secrets.supabaseUrl || !deps.secrets.supabaseServiceRoleKey) {
        return json(200, { synced: 0, mode: 'bridge_only', eligible_count: eligibleEmails.size });
      }
      const base = deps.secrets.supabaseUrl.replace(/\/+$/, '');
      const listRes = await fetch(`${base}/auth/v1/admin/users?per_page=1000`, {
        headers: {
          apikey: deps.secrets.supabaseServiceRoleKey,
          Authorization: `Bearer ${deps.secrets.supabaseServiceRoleKey}`,
        },
      });
      if (!listRes.ok) {
        return json(200, { synced: 0, eligible_count: eligibleEmails.size });
      }
      const listed = (await listRes.json()) as {
        users?: Array<{ id: string; email?: string; app_metadata?: Record<string, unknown> }>;
      };
      let synced = 0;
      for (const u of listed.users ?? []) {
        const em = (u.email ?? '').trim().toLowerCase();
        if (!em || !eligibleEmails.has(em)) continue;
        if (String(u.app_metadata?.role ?? '').toLowerCase() === 'waitstaff') continue;
        const upd = await fetch(`${base}/auth/v1/admin/users/${encodeURIComponent(u.id)}`, {
          method: 'PUT',
          headers: {
            apikey: deps.secrets.supabaseServiceRoleKey,
            Authorization: `Bearer ${deps.secrets.supabaseServiceRoleKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            app_metadata: { ...(u.app_metadata ?? {}), role: 'waitstaff' },
          }),
        });
        if (upd.ok) synced += 1;
      }
      return json(200, { synced, eligible_count: eligibleEmails.size });
    }

    if (method === 'GET' && route === '/v1/members/requests') {
      const rawStatus = (url.searchParams.get('status') ?? 'PENDING').trim().toUpperCase();
      const statusFilter =
        rawStatus === 'ALL'
          ? undefined
          : rawStatus === 'APPROVED' || rawStatus === 'REJECTED'
            ? (rawStatus as 'APPROVED' | 'REJECTED')
            : ('PENDING' as const);
      const rows = await deps.store.listRegistrationRequests(statusFilter, 100);
      const pendingRows =
        statusFilter === 'PENDING'
          ? rows
          : await deps.store.listRegistrationRequests('PENDING', 100);
      return json(200, {
        pending_count: pendingRows.length,
        items: rows.map((r) => ({
          request_id: r.request_id,
          name: r.name,
          email: r.email,
          phone: r.phone,
          has_pin: Boolean(r.pin_hash),
          notes: r.notes ?? undefined,
          status: r.status,
          member_id: r.member_id ?? undefined,
          reviewed_by: r.reviewed_by ?? undefined,
          reviewed_at: r.reviewed_at ?? undefined,
          review_notes: r.review_notes ?? undefined,
          created_at: r.created_at,
        })),
      });
    }

    if (
      method === 'POST' &&
      (route === '/v1/members/requests/approve' ||
        /^\/v1\/members\/requests\/[^/]+\/approve$/.test(route))
    ) {
      const body = (await req.json().catch(() => ({}))) as {
        request_id?: string;
        review_notes?: string;
      };
      const pathMatch = route.match(/^\/v1\/members\/requests\/([^/]+)\/approve$/);
      const requestId = String(pathMatch?.[1] ?? body.request_id ?? '').trim();
      if (!requestId) return errJson(400, 'BAD_REQUEST', 'request_id is required');

      const pending = await deps.store.getRegistrationRequestById(requestId);
      if (!pending) return errJson(404, 'NOT_FOUND', 'Registration request not found');
      if (pending.status !== 'PENDING') {
        return errJson(409, 'ALREADY_REVIEWED', `Request has already been ${pending.status.toLowerCase()}`);
      }

      // Create or attach a pre-confirmed Supabase Auth user (zero email verification step!)
      let authUserId: string | null = null;
      if (pending.password_encrypted) {
        const plainPassword = await decryptPendingPassword(
          deps.secrets.hmacMasterKey,
          pending.password_encrypted,
        );
        if (deps.createAuthUser) {
          authUserId = await deps.createAuthUser({
            email: pending.email,
            password: plainPassword,
            name: pending.name,
            phone: pending.phone,
          });
        } else if (deps.secrets.supabaseUrl && deps.secrets.supabaseServiceRoleKey) {
          const base = deps.secrets.supabaseUrl.replace(/\/+$/, '');
          const createRes = await fetch(`${base}/auth/v1/admin/users`, {
            method: 'POST',
            headers: {
              apikey: deps.secrets.supabaseServiceRoleKey,
              Authorization: `Bearer ${deps.secrets.supabaseServiceRoleKey}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              email: pending.email,
              password: plainPassword,
              email_confirm: true,
              user_metadata: { name: pending.name, phone: pending.phone },
            }),
          });
          const createdAuth = (await createRes.json().catch(() => ({}))) as {
            id?: string;
            msg?: string;
            message?: string;
          };
          if (createRes.ok && createdAuth.id) {
            authUserId = createdAuth.id;
          } else {
            // If an auth user with this email already existed (e.g. from an earlier attempt), locate & confirm it
            const listRes = await fetch(`${base}/auth/v1/admin/users?per_page=1000`, {
              headers: {
                apikey: deps.secrets.supabaseServiceRoleKey,
                Authorization: `Bearer ${deps.secrets.supabaseServiceRoleKey}`,
              },
            });
            const listed = (await listRes.json().catch(() => ({}))) as {
              users?: Array<{ id: string; email?: string }>;
            };
            const existingUser = (listed.users ?? []).find(
              (u) => (u.email ?? '').toLowerCase() === pending.email.toLowerCase(),
            );
            if (existingUser) {
              authUserId = existingUser.id;
              await fetch(`${base}/auth/v1/admin/users/${encodeURIComponent(existingUser.id)}`, {
                method: 'PUT',
                headers: {
                  apikey: deps.secrets.supabaseServiceRoleKey,
                  Authorization: `Bearer ${deps.secrets.supabaseServiceRoleKey}`,
                  'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                  email_confirm: true,
                  password: plainPassword,
                  user_metadata: { name: pending.name, phone: pending.phone },
                }),
              });
            } else {
              return errJson(
                502,
                'AUTH_CREATE_FAILED',
                createdAuth.msg || createdAuth.message || 'Could not provision member login account',
              );
            }
          }
        }
      }

      // Create or update active member profile with chosen 4-digit PIN ready for POS 2FA
      let member = await deps.store.getMemberByPhone(pending.phone);
      if (member) {
        await deps.store.updateMemberProfile(member.member_id, {
          auth_user_id: authUserId ?? member.auth_user_id ?? null,
          pin_hash: pending.pin_hash ?? member.pin_hash ?? null,
          always_require_pin: true,
          status: 'ACTIVE',
        });
        member = (await deps.store.getMemberById(member.member_id)) ?? member;
      } else {
        member = await deps.store.createMemberProfile({
          auth_user_id: authUserId,
          name: pending.name,
          phone: pending.phone,
          pin_hash: pending.pin_hash ?? null,
        });
      }

      await deps.store.updateRegistrationRequest(requestId, {
        status: 'APPROVED',
        member_id: member.member_id,
        reviewed_by: caller.name || caller.email || caller.id,
        reviewed_at: nowFn().toISOString(),
        review_notes: body.review_notes?.trim() || null,
        password_encrypted: null, // Wipe encrypted password immediately on approval
      });

      return json(200, {
        request_id: requestId,
        status: 'APPROVED',
        member: {
          member_id: member.member_id,
          name: member.name,
          phone: member.phone,
          status: member.status,
          points_balance: member.points_balance,
          has_pin: Boolean(member.pin_hash),
          always_require_pin: true,
          pin_threshold_points: 0,
          cards: [],
        },
      });
    }

    if (
      method === 'POST' &&
      (route === '/v1/members/requests/reject' ||
        /^\/v1\/members\/requests\/[^/]+\/reject$/.test(route))
    ) {
      const body = (await req.json().catch(() => ({}))) as {
        request_id?: string;
        reason?: string;
      };
      const pathMatch = route.match(/^\/v1\/members\/requests\/([^/]+)\/reject$/);
      const requestId = String(pathMatch?.[1] ?? body.request_id ?? '').trim();
      if (!requestId) return errJson(400, 'BAD_REQUEST', 'request_id is required');

      const pending = await deps.store.getRegistrationRequestById(requestId);
      if (!pending) return errJson(404, 'NOT_FOUND', 'Registration request not found');
      if (pending.status !== 'PENDING') {
        return errJson(409, 'ALREADY_REVIEWED', `Request has already been ${pending.status.toLowerCase()}`);
      }

      await deps.store.updateRegistrationRequest(requestId, {
        status: 'REJECTED',
        reviewed_by: caller.name || caller.email || caller.id,
        reviewed_at: nowFn().toISOString(),
        review_notes: body.reason?.trim() || 'Declined by reception staff',
        password_encrypted: null, // Wipe encrypted password immediately on rejection
      });

      return json(200, { request_id: requestId, status: 'REJECTED' });
    }

    // ── MANUAL / OFFLINE CASH & M-PESA TOP-UPS + VERIFICATION QUEUE (Cashier+) ──
    if (method === 'POST' && route === '/v1/members/manual-topup') {
      const body = (await req.json().catch(() => ({}))) as {
        member_id?: string;
        payment_method?: string;
        amount_kes?: unknown;
        payment_reference?: string;
        idempotency_key?: string;
        notes?: string;
      };
      const memberId = String(body.member_id ?? '').trim();
      const paymentMethod = String(body.payment_method ?? 'CASH').trim().toUpperCase();
      const amountKes = Number(body.amount_kes);
      const rawRef = String(body.payment_reference ?? '').trim().toUpperCase();
      const idempotencyKey = String(body.idempotency_key ?? '').trim();
      const notes = String(body.notes ?? '').trim();

      if (!memberId) return errJson(400, 'BAD_REQUEST', 'member_id is required');
      if (paymentMethod !== 'MPESA_MANUAL' && paymentMethod !== 'CASH') {
        return errJson(400, 'BAD_REQUEST', 'payment_method must be MPESA_MANUAL or CASH');
      }
      if (!Number.isFinite(amountKes) || amountKes <= 0 || amountKes > 500_000) {
        return errJson(400, 'BAD_REQUEST', 'amount_kes must be positive and <= 500,000');
      }
      if (paymentMethod === 'MPESA_MANUAL' && !/^[A-Z0-9]{6,20}$/.test(rawRef)) {
        return errJson(
          400,
          'BAD_REQUEST',
          'M-Pesa confirmation code (6–20 letters/numbers) is required for manual M-Pesa top-ups',
        );
      }

      const [settings, member] = await Promise.all([
        deps.store.getProgramSettings(),
        deps.store.getMemberById(memberId),
      ]);
      if (!member) return errJson(404, 'MEMBER_NOT_FOUND', 'Member not found');
      if (member.status !== 'ACTIVE') return errJson(403, 'WALLET_FROZEN', 'Member wallet is frozen');

      const pointsToCredit = Math.max(1, Math.round(amountKes * settings.kesToPointsRate));
      const effectiveRef =
        rawRef || (paymentMethod === 'CASH' ? `CASH-${nowFn().toISOString().slice(0, 10).replace(/-/g, '')}-${crypto.randomUUID().slice(0, 4).toUpperCase()}` : '');
      const effectiveIdem = idempotencyKey || `MANUAL_TXN#${crypto.randomUUID()}`;
      const verifiedBy = caller.name || caller.email || caller.id;

      const rpcRes = await deps.store.atomicCreditManualTopUp({
        memberId,
        paymentMethod: paymentMethod as 'MPESA_MANUAL' | 'CASH',
        amountKes,
        pointsToCredit,
        paymentReference: effectiveRef,
        idempotencyKey: effectiveIdem,
        verifiedBy,
        notes:
          notes ||
          `Manual ${paymentMethod === 'CASH' ? 'Cash' : 'M-Pesa'} top-up verified by ${verifiedBy}`,
      });

      if (!rpcRes.ok) {
        if (rpcRes.code === 'DUPLICATE_RECEIPT') {
          return errJson(409, 'DUPLICATE_RECEIPT', rpcRes.message || 'M-Pesa confirmation code already credited');
        }
        if (rpcRes.code === 'WALLET_FROZEN') {
          return errJson(403, 'WALLET_FROZEN', rpcRes.message || 'Member wallet is frozen');
        }
        if (rpcRes.code === 'MEMBER_NOT_FOUND') {
          return errJson(404, 'MEMBER_NOT_FOUND', rpcRes.message || 'Member not found');
        }
        return errJson(400, rpcRes.code || 'BAD_REQUEST', rpcRes.message || 'Manual top-up failed');
      }

      return json(200, {
        ok: true,
        already_processed: Boolean(rpcRes.already_processed),
        member_id: member.member_id,
        member_name: member.name,
        payment_method: paymentMethod,
        payment_reference: effectiveRef,
        amount_kes: amountKes,
        points_credited: pointsToCredit,
        new_balance: rpcRes.new_balance ?? member.points_balance + pointsToCredit,
        txn_id: rpcRes.txn_id,
        verified_by: verifiedBy,
      });
    }

    if (method === 'GET' && route === '/v1/members/topup-requests') {
      const rawStatus = (url.searchParams.get('status') ?? 'PENDING').trim().toUpperCase();
      const statusFilter =
        rawStatus === 'ALL'
          ? undefined
          : rawStatus === 'APPROVED' || rawStatus === 'REJECTED'
            ? (rawStatus as 'APPROVED' | 'REJECTED')
            : ('PENDING' as const);
      const rows = await deps.store.listManualTopUpRequests(statusFilter, 100);
      const pendingRows =
        statusFilter === 'PENDING'
          ? rows
          : await deps.store.listManualTopUpRequests('PENDING', 100);

      const memberCache = new Map<string, MemberProfileRow | null>();
      const enriched = await Promise.all(
        rows.map(async (r) => {
          if (!memberCache.has(r.member_id)) {
            memberCache.set(r.member_id, await deps.store.getMemberById(r.member_id));
          }
          const m = memberCache.get(r.member_id);
          return {
            request_id: r.request_id,
            member_id: r.member_id,
            member_name: m?.name ?? 'Member',
            member_phone: m?.phone ?? r.payer_phone ?? '',
            payment_method: r.payment_method,
            amount_kes: Number(r.amount_kes),
            points_expected: r.points_expected,
            payment_reference: r.payment_reference ?? undefined,
            payer_phone: r.payer_phone ?? undefined,
            notes: r.notes ?? undefined,
            status: r.status,
            reviewed_by: r.reviewed_by ?? undefined,
            reviewed_at: r.reviewed_at ?? undefined,
            review_notes: r.review_notes ?? undefined,
            txn_id: r.txn_id ?? undefined,
            created_at: r.created_at,
          };
        }),
      );

      return json(200, {
        pending_count: pendingRows.length,
        items: enriched,
      });
    }

    if (
      method === 'POST' &&
      (route === '/v1/members/topup-requests/approve' ||
        /^\/v1\/members\/topup-requests\/[^/]+\/approve$/.test(route))
    ) {
      const body = (await req.json().catch(() => ({}))) as {
        request_id?: string;
        review_notes?: string;
      };
      const pathMatch = route.match(/^\/v1\/members\/topup-requests\/([^/]+)\/approve$/);
      const requestId = String(pathMatch?.[1] ?? body.request_id ?? '').trim();
      if (!requestId) return errJson(400, 'BAD_REQUEST', 'request_id is required');

      const pending = await deps.store.getManualTopUpRequestById(requestId);
      if (!pending) return errJson(404, 'NOT_FOUND', 'Manual top-up request not found');
      if (pending.status !== 'PENDING') {
        return errJson(409, 'ALREADY_REVIEWED', `Request has already been ${pending.status.toLowerCase()}`);
      }

      const settings = await deps.store.getProgramSettings();
      const pointsToCredit = Math.max(
        1,
        Math.round(Number(pending.amount_kes) * settings.kesToPointsRate),
      );
      const reviewedBy = caller.name || caller.email || caller.id;
      const rpcRes = await deps.store.atomicApproveManualTopUpRequest({
        requestId,
        pointsToCredit,
        reviewedBy,
        reviewNotes: body.review_notes?.trim() || null,
      });

      if (!rpcRes.ok) {
        if (rpcRes.code === 'DUPLICATE_RECEIPT') {
          return errJson(409, 'DUPLICATE_RECEIPT', rpcRes.message || 'M-Pesa confirmation code already credited');
        }
        if (rpcRes.code === 'ALREADY_REVIEWED') {
          return errJson(409, 'ALREADY_REVIEWED', rpcRes.message || 'Request already reviewed');
        }
        if (rpcRes.code === 'WALLET_FROZEN') {
          return errJson(403, 'WALLET_FROZEN', rpcRes.message || 'Member wallet is frozen');
        }
        return errJson(400, rpcRes.code || 'BAD_REQUEST', rpcRes.message || 'Could not approve top-up');
      }

      const member = await deps.store.getMemberById(pending.member_id);
      const cards = member ? await deps.store.listCardsByMember(member.member_id) : [];

      return json(200, {
        request_id: requestId,
        status: 'APPROVED',
        points_credited: rpcRes.points_credited ?? pointsToCredit,
        new_balance: rpcRes.new_balance ?? member?.points_balance ?? 0,
        txn_id: rpcRes.txn_id,
        member: member
          ? {
              member_id: member.member_id,
              phone: member.phone,
              name: member.name,
              status: member.status,
              points_balance: member.points_balance,
              has_pin: Boolean(member.pin_hash),
              always_require_pin: Boolean(member.always_require_pin),
              pin_threshold_points: settings.pinThresholdPoints,
              cards: cards.map((c) => ({
                card_uid: c.card_uid,
                chip_type: c.chip_type,
                status: c.status,
                last_ctr: c.last_ctr,
                provisioned_at: c.provisioned_at,
                revoked_at: c.revoked_at ?? undefined,
                label: c.label ?? undefined,
              })),
            }
          : undefined,
      });
    }

    if (
      method === 'POST' &&
      (route === '/v1/members/topup-requests/reject' ||
        /^\/v1\/members\/topup-requests\/[^/]+\/reject$/.test(route))
    ) {
      const body = (await req.json().catch(() => ({}))) as {
        request_id?: string;
        reason?: string;
      };
      const pathMatch = route.match(/^\/v1\/members\/topup-requests\/([^/]+)\/reject$/);
      const requestId = String(pathMatch?.[1] ?? body.request_id ?? '').trim();
      if (!requestId) return errJson(400, 'BAD_REQUEST', 'request_id is required');

      const pending = await deps.store.getManualTopUpRequestById(requestId);
      if (!pending) return errJson(404, 'NOT_FOUND', 'Manual top-up request not found');
      if (pending.status !== 'PENDING') {
        return errJson(409, 'ALREADY_REVIEWED', `Request has already been ${pending.status.toLowerCase()}`);
      }

      await deps.store.rejectManualTopUpRequest(
        requestId,
        caller.name || caller.email || caller.id,
        body.reason?.trim() || 'Payment could not be verified',
      );
      return json(200, { request_id: requestId, status: 'REJECTED' });
    }

    if (method === 'GET' && route === '/v1/members') {
      const q = url.searchParams.get('search') ?? undefined;
      const limit = Number(url.searchParams.get('limit') ?? '100');
      const [settings, rows] = await Promise.all([
        deps.store.getProgramSettings(),
        deps.store.listMembers(q, Number.isFinite(limit) ? limit : 100),
      ]);
      const items = await Promise.all(
        rows.map(async (m) => {
          const cards = await deps.store.listCardsByMember(m.member_id);
          return {
            member_id: m.member_id,
            phone: m.phone,
            name: m.name,
            status: m.status,
            points_balance: m.points_balance,
            has_pin: Boolean(m.pin_hash),
            always_require_pin: true,
            pin_threshold_points: settings.pinThresholdPoints,
            cards: cards.map((c) => ({
              card_uid: c.card_uid,
              chip_type: c.chip_type,
              status: c.status,
              last_ctr: c.last_ctr,
              provisioned_at: c.provisioned_at,
              revoked_at: c.revoked_at ?? undefined,
              label: c.label ?? undefined,
            })),
          };
        }),
      );
      return json(200, { items });
    }

    if (method === 'GET' && route === '/v1/members/ledger') {
      const memberId = String(url.searchParams.get('member_id') ?? '').trim();
      if (!memberId) return errJson(400, 'BAD_REQUEST', 'member_id query parameter is required');
      const member = await deps.store.getMemberById(memberId);
      if (!member) return errJson(404, 'NOT_FOUND', 'Member not found');
      const limit = Math.max(1, Math.min(200, Number(url.searchParams.get('limit') ?? '50') || 50));
      const txns = await deps.store.listLedgerByMember(memberId, limit);
      return json(200, {
        member_id: member.member_id,
        points_balance: member.points_balance,
        items: txns.map((t) => ({
          txn_id: t.txn_id,
          timestamp: t.created_at,
          type: t.type,
          points_delta: t.points_delta,
          kes_equivalent: Number(t.kes_equivalent),
          pos_order_id: t.pos_order_id ?? undefined,
          mpesa_receipt: t.mpesa_receipt ?? undefined,
          receipt_ref: t.receipt_ref ?? undefined,
          payment_method: t.payment_method ?? undefined,
          verified_by: t.verified_by ?? undefined,
          idempotency_key: t.idempotency_key,
          notes: t.notes ?? undefined,
        })),
      });
    }

    if (method === 'POST' && route === '/v1/members/pin-reset') {
      const body = (await req.json()) as { member_id?: string; pin?: string };
      const memberId = String(body.member_id ?? '').trim();
      const pin = String(body.pin ?? '').trim();
      if (!memberId || !/^\d{4}$/.test(pin)) {
        return errJson(400, 'BAD_REQUEST', 'member_id and a 4-digit numeric PIN are required');
      }
      const member = await deps.store.getMemberById(memberId);
      if (!member) return errJson(404, 'NOT_FOUND', 'Member not found');
      const pinHash = await hashMemberPin(pin);
      await deps.store.updateMemberProfile(memberId, {
        pin_hash: pinHash,
        always_require_pin: true,
        failed_pin_attempts: 0,
      });
      return json(200, { ok: true });
    }

    if (method === 'GET' && route === '/v1/members/config') {
      const settings = await deps.store.getProgramSettings();
      const requirePin = resolveRequireMemberPin(settings, deps.secrets.requireMemberPin);
      return json(200, {
        api_version: '4.0.0',
        kes_to_points_rate: settings.kesToPointsRate,
        pin_threshold_points: settings.pinThresholdPoints,
        require_pin_always: requirePin,
        default_discount_pct: settings.discountRules.defaultDiscountPct,
        sku_overrides: settings.discountRules.skuOverrides,
        manual_payment_instructions: settings.manualPaymentInstructions,
      });
    }

    if (method === 'POST' && route === '/v1/members/config') {
      const body = (await req.json()) as {
        kes_to_points_rate?: number;
        default_discount_pct?: number;
        require_member_pin?: boolean;
        sku_overrides?: Record<string, { memberPriceKes?: number; discountPct?: number }>;
        manual_payment_instructions?: string;
      };
      const current = await deps.store.getProgramSettings();
      const nextRate =
        body.kes_to_points_rate !== undefined && Number.isFinite(body.kes_to_points_rate) && body.kes_to_points_rate > 0
          ? body.kes_to_points_rate
          : current.kesToPointsRate;
      const nextPct =
        body.default_discount_pct !== undefined && Number.isFinite(body.default_discount_pct)
          ? Math.max(0, Math.min(100, body.default_discount_pct))
          : current.discountRules.defaultDiscountPct;
      const nextRequirePin =
        body.require_member_pin !== undefined
          ? Boolean(body.require_member_pin)
          : resolveRequireMemberPin(current, deps.secrets.requireMemberPin);
      const updated = await deps.store.updateProgramSettings({
        kesToPointsRate: nextRate,
        pinThresholdPoints: current.pinThresholdPoints,
        requireMemberPin: nextRequirePin,
        discountRules: {
          defaultDiscountPct: nextPct,
          skuOverrides: body.sku_overrides ?? current.discountRules.skuOverrides,
        },
        manualPaymentInstructions:
          body.manual_payment_instructions !== undefined
            ? String(body.manual_payment_instructions)
            : current.manualPaymentInstructions,
      });
      return json(200, {
        api_version: '4.0.0',
        kes_to_points_rate: updated.kesToPointsRate,
        pin_threshold_points: updated.pinThresholdPoints,
        require_pin_always: resolveRequireMemberPin(updated, deps.secrets.requireMemberPin),
        default_discount_pct: updated.discountRules.defaultDiscountPct,
        sku_overrides: updated.discountRules.skuOverrides,
        manual_payment_instructions: updated.manualPaymentInstructions,
      });
    }

    if (method === 'POST' && route === '/v1/members/register') {
      const body = (await req.json()) as { name?: string; phone?: string; initial_pin?: string };
      const name = String(body.name ?? '').trim();
      const phone = String(body.phone ?? '').trim();
      if (!name || !KENYAN_MSISDN_RE.test(phone)) {
        return errJson(400, 'BAD_REQUEST', 'Valid name and 12-digit Kenyan phone (2547XXXXXXXX) required');
      }
      if (await deps.store.getMemberByPhone(phone)) {
        return errJson(409, 'PHONE_EXISTS', `Member with phone ${phone} already exists`);
      }
      const pinHash = body.initial_pin?.trim()
        ? await hashMemberPin(body.initial_pin.trim())
        : null;
      const created = await deps.store.createMemberProfile({ name, phone, pin_hash: pinHash });
      return json(201, {
        member_id: created.member_id,
        name: created.name,
        phone: created.phone,
        status: created.status,
        points_balance: created.points_balance,
      });
    }

    if (method === 'GET' && route === '/v1/members/lookup') {
      const phone = String(url.searchParams.get('phone') ?? '').trim();
      if (!KENYAN_MSISDN_RE.test(phone)) {
        return errJson(400, 'BAD_REQUEST', 'phone must be 12-digit Kenyan format (2547XXXXXXXX)');
      }
      const member = await deps.store.getMemberByPhone(phone);
      if (!member) return errJson(404, 'NOT_FOUND', 'No member registered with that phone');
      const [settings, cards] = await Promise.all([
        deps.store.getProgramSettings(),
        deps.store.listCardsByMember(member.member_id),
      ]);
      return json(200, {
        member_id: member.member_id,
        phone: member.phone,
        name: member.name,
        status: member.status,
        points_balance: member.points_balance,
        has_pin: Boolean(member.pin_hash),
        always_require_pin: Boolean(member.always_require_pin),
        pin_threshold_points: settings.pinThresholdPoints,
        cards: cards.map((c) => ({
          card_uid: c.card_uid,
          chip_type: c.chip_type,
          status: c.status,
          last_ctr: c.last_ctr,
          provisioned_at: c.provisioned_at,
          revoked_at: c.revoked_at ?? undefined,
          label: c.label ?? undefined,
        })),
      });
    }

    if (method === 'POST' && (route === '/v1/cards/provision' || route === '/v1/admin/cards/provision')) {
      const body = (await req.json()) as {
        member_id?: string;
        card_uid?: string;
        chip_type?: string;
        phase?: string;
        key_id?: string;
        block4_token_hex?: string;
        verified_readback?: boolean;
        originality_sig_hex?: string;
        label?: string;
        lock_config_permanently?: boolean;
      };
      const memberId = String(body.member_id ?? '').trim();
      const cardUid = normalizeCardUid(String(body.card_uid ?? ''));
      const rawChip = String(body.chip_type ?? 'MIFARE_CLASSIC_1K').toUpperCase();
      if (
        rawChip !== 'MIFARE_CLASSIC_1K' &&
        rawChip !== 'NTAG213' &&
        rawChip !== 'NTAG215' &&
        rawChip !== 'NTAG216'
      ) {
        return errJson(400, 'BAD_REQUEST', 'chip_type must be MIFARE_CLASSIC_1K, NTAG213, NTAG215, or NTAG216');
      }
      const chipType = rawChip as MemberCardChipType;

      const member = await deps.store.getMemberById(memberId);
      if (!member) return errJson(404, 'NOT_FOUND', 'Member not found');
      if (member.status !== 'ACTIVE') return errJson(403, 'WALLET_FROZEN', 'Member wallet is frozen');

      const existing = await deps.store.getCardByUid(cardUid);
      if (existing && existing.status === 'ACTIVE' && existing.member_id !== memberId) {
        return errJson(409, 'CARD_ALREADY_BOUND', 'Card is already bound to another active member');
      }

      const phase = String(body.phase ?? '').trim().toLowerCase();

      // ── MIFARE Classic 1K (4-byte UID + Sector 1, Block 4 16-byte server token) ──
      if (chipType === 'MIFARE_CLASSIC_1K') {
        const keyId =
          phase === 'commit' && body.key_id?.trim()
            ? body.key_id.trim()
            : `k-${nowFn().toISOString().slice(0, 10)}-${crypto.randomUUID().slice(0, 6)}`;
        const expectedTokenHex = await deriveMifareBlock4TokenHex(
          deps.secrets.hmacMasterKey,
          cardUid,
          keyId,
          memberId,
        );
        const mifareWritePlan = {
          chipType: 'MIFARE_CLASSIC_1K' as const,
          expectedUid: cardUid,
          sector: 1 as const,
          block: 4 as const,
          tokenHex: expectedTokenHex,
        };

        // Safe 2-phase prepare: derive token so PN532 writes Block 4 & verifies read-back BEFORE DB bind!
        if (phase === 'prepare') {
          return json(200, {
            card_uid: cardUid,
            member_id: memberId,
            chip_type: chipType,
            status: 'PENDING_WRITE',
            key_id: keyId,
            block4_token_hex: expectedTokenHex,
            mifare_write_plan: mifareWritePlan,
          });
        }

        if (body.block4_token_hex?.trim()) {
          const presented = body.block4_token_hex.replace(/[:\s-]/g, '').toUpperCase();
          if (!safeEqualStrings(expectedTokenHex, presented)) {
            return errJson(400, 'TOKEN_MISMATCH', 'Verified Block 4 token does not match server-issued token');
          }
        }

        const tokenHash = await sha256Hex(expectedTokenHex);
        await deps.store.upsertCard({
          card_uid: cardUid,
          member_id: memberId,
          chip_type: 'MIFARE_CLASSIC_1K',
          status: 'ACTIVE',
          key_id: keyId,
          block4_token_hash: tokenHash,
          last_ctr: existing?.last_ctr ?? 0,
          originality_sig_hex: null,
          label: body.label?.trim() || 'MIFARE Classic 1K Member Card',
        });

        return json(201, {
          card_uid: cardUid,
          member_id: memberId,
          chip_type: 'MIFARE_CLASSIC_1K',
          status: 'ACTIVE',
          key_id: keyId,
          block4_token_hex: expectedTokenHex,
          mifare_write_plan: mifareWritePlan,
        });
      }

      // ── NTAG 213 / 215 / 216 ──
      const ntagChip = chipType as Ntag21xChipType;
      const sigHex = validateOriginalitySignatureHex(body.originality_sig_hex);
      const keyId = `k-${nowFn().toISOString().slice(0, 10)}-v1`;
      const cardToken = await deriveCardToken(deps.secrets.hmacMasterKey, cardUid, keyId, memberId);
      const { pwdHex, packHex } = await deriveCardPassword(deps.secrets.hmacMasterKey, cardUid);
      const writePlan = buildNtag21xWritePlan({
        chipType: ntagChip,
        tapBaseUrl: deps.secrets.tapBaseUrl,
        cardToken,
        pwdHex,
        packHex,
        expectedUid: cardUid,
        existingPwdHex: existing ? pwdHex : undefined,
        lockConfigPermanently: Boolean(body.lock_config_permanently),
      });

      await deps.store.upsertCard({
        card_uid: cardUid,
        member_id: memberId,
        chip_type: ntagChip,
        status: 'ACTIVE',
        key_id: keyId,
        block4_token_hash: null,
        last_ctr: existing?.last_ctr ?? 0,
        originality_sig_hex: sigHex ?? existing?.originality_sig_hex ?? null,
        label: body.label?.trim() || `${ntagChip} Member Card`,
      });

      return json(201, {
        card_uid: cardUid,
        member_id: memberId,
        chip_type: ntagChip,
        status: 'ACTIVE',
        key_id: keyId,
        write_plan: writePlan,
      });
    }

    if (method === 'POST' && route === '/v1/cards/revoke') {
      const body = (await req.json()) as { card_uid?: string; reason?: string };
      const cardUid = normalizeCardUid(String(body.card_uid ?? ''));
      const existing = await deps.store.getCardByUid(cardUid);
      if (!existing) return errJson(404, 'NOT_FOUND', 'Card not found');
      await deps.store.revokeCard(cardUid, body.reason?.trim() || 'Revoked at front desk');
      return json(200, { status: 'REVOKED', card_uid: cardUid });
    }

    return errJson(404, 'NOT_FOUND', `Unknown route: ${method} ${route}`);
  } catch (err) {
    console.error('members-api error:', err);
    return errJson(500, 'INTERNAL_ERROR', err instanceof Error ? err.message : 'Internal server error');
  }
}

/** Edge Function #2: Public Safaricom Daraja M-Pesa STK Push Webhook (`/functions/v1/mpesa-webhook`) */
export async function handleMpesaWebhookRequest(req: Request, deps: RouterDeps): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });
  try {
    const url = new URL(req.url);
    const queryToken = url.searchParams.get('token') ?? '';
    const pathParts = url.pathname.split('/').filter(Boolean);
    const tailToken = pathParts[pathParts.length - 1] !== 'mpesa-webhook' ? pathParts[pathParts.length - 1] : '';
    const presentedToken = queryToken || tailToken;

    if (!deps.secrets.webhookSecretToken || !safeEqualStrings(deps.secrets.webhookSecretToken, presentedToken)) {
      return errJson(403, 'FORBIDDEN', 'Invalid webhook secret token');
    }

    let rawBody: unknown;
    let parsed;
    try {
      rawBody = await req.json();
      parsed = parseDarajaCallbackPayload(rawBody);
    } catch (err) {
      return errJson(400, 'BAD_REQUEST', err instanceof Error ? err.message : 'Invalid Daraja callback');
    }

    // 1. Persist durably in Postgres callback queue (replaces SQS buffer)
    const queueId = await deps.store.enqueueMpesaCallback(parsed.checkoutRequestId, rawBody);

    // 2. Process immediately via atomic ACID RPC; if transient failure occurs, mark RETRY for 3-min reconciler
    try {
      await processDarajaCallbackRecord(deps, rawBody);
      await deps.store.updateCallbackQueueRow(queueId, { status: 'PROCESSED', attempts: 1, last_error: null });
    } catch (err) {
      await deps.store.updateCallbackQueueRow(queueId, {
        status: 'RETRY',
        attempts: 1,
        last_error: err instanceof Error ? err.message : String(err),
      });
    }

    return json(200, { ResultCode: 0, ResultDesc: 'Accepted' });
  } catch (err) {
    console.error('mpesa-webhook error:', err);
    return errJson(500, 'INTERNAL_ERROR', 'Failed to process M-Pesa callback');
  }
}

/** Edge Function #3: 3-Minute pg_cron Reconciler (`/functions/v1/stk-reconciler`) */
export async function handleStkReconcilerRequest(req: Request, deps: RouterDeps): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });
  try {
    const presented = req.headers.get('x-cron-secret') ?? '';
    if (!deps.secrets.cronSecret || !safeEqualStrings(deps.secrets.cronSecret, presented)) {
      return errJson(403, 'FORBIDDEN', 'Invalid cron secret');
    }

    const now = (deps.now ?? (() => new Date()))();
    let retriedCallbacks = 0;

    // 1. Drain any PENDING/RETRY callbacks from mpesa_callback_queue first
    const pendingCallbacks = await deps.store.listPendingCallbacks(25);
    for (const row of pendingCallbacks) {
      const nextAttempts = row.attempts + 1;
      try {
        await processDarajaCallbackRecord(deps, row.raw_payload);
        await deps.store.updateCallbackQueueRow(row.id, {
          status: 'PROCESSED',
          attempts: nextAttempts,
          last_error: null,
        });
        retriedCallbacks += 1;
      } catch (err) {
        await deps.store.updateCallbackQueueRow(row.id, {
          status: nextAttempts >= 5 ? 'DEAD_LETTER' : 'RETRY',
          attempts: nextAttempts,
          last_error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // 2. Query stale PENDING STK Push locks older than 3 minutes via Daraja stkpushquery
    const cutoffIso = new Date(now.getTime() - 3 * 60 * 1000).toISOString();
    const staleLocks = await deps.store.listStalePendingStkLocks(cutoffIso, 50);
    const settings = await deps.store.getProgramSettings();

    let credited = 0;
    let failed = 0;
    let stillPending = 0;

    for (const lock of staleLocks) {
      const checkoutId = lock.checkout_request_id || lock.idempotency_key;
      try {
        const q = await deps.daraja.queryStkStatus(checkoutId);
        if (q.ResultCode === '0') {
          const receipt = q.MpesaReceiptNumber?.trim() || `RECON-${checkoutId}`;
          const res = await deps.store.atomicCreditMpesaTopUp({
            memberId: lock.member_id,
            mpesaReceipt: receipt,
            checkoutRequestId: checkoutId,
            amountKes: Number(lock.amount_kes),
            pointsToCredit: Math.round(Number(lock.amount_kes) * settings.kesToPointsRate),
          });
          if (!res.already_processed) credited += 1;
        } else if (q.ResultCode && q.ResultCode !== '') {
          await deps.store.markStkLockFailed(checkoutId, q.ResultDesc || `ResultCode=${q.ResultCode}`);
          failed += 1;
        } else {
          const ageMs = now.getTime() - new Date(lock.created_at).getTime();
          if (ageMs > 15 * 60 * 1000) {
            await deps.store.markStkLockFailed(checkoutId, 'Expired after 15 minutes with no M-Pesa confirmation');
            failed += 1;
          } else {
            stillPending += 1;
          }
        }
      } catch {
        stillPending += 1;
      }
    }

    return json(200, {
      checked: staleLocks.length,
      credited,
      failed,
      stillPending,
      retriedCallbacks,
    });
  } catch (err) {
    console.error('stk-reconciler error:', err);
    return errJson(500, 'INTERNAL_ERROR', 'STK reconciliation failed');
  }
}
