import { randomUUID } from 'node:crypto';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { extractCaller, hasGroup } from '../lib/auth.ts';
import {
  AwsDynamoStore,
  Keys,
  TransactionCanceledError,
  atomicRedeemNtag21xPoints,
  type CardMetaItem,
  type DynamoStore,
  type IdemLockItem,
  type MemberProfileItem,
  type PosQuoteItem,
} from '../lib/dynamo.ts';
import {
  badRequest,
  conflict,
  forbidden,
  internalError,
  notFound,
  ok,
  parseJsonBody,
  tooManyRequests,
  unauthorized,
} from '../lib/http.ts';
import {
  normalizeCardUid,
  parseMemberCardTapPayload,
  verifyCardToken,
  verifyMemberPin,
  verifyMifareBlock4Token,
} from '../lib/ntag21x.ts';
import { SsmConfigProvider, type ConfigProvider } from '../lib/ssm.ts';

export interface PosRedeemDeps {
  store?: DynamoStore;
  configProvider?: ConfigProvider;
  now?: () => Date;
  uuid?: () => string;
}

interface RedeemReqBody {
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
}

/**
 * POST /v1/pos/redeem (Auth: Waitstaff Cognito JWT)
 *
 * Multi-layer NTAG 21x (213/215/216) verification + atomic DynamoDB TransactWriteItems:
 * 1. Validates server-issued Quote (ownership, pos_order_id match, expiry).
 * 2. Parses NTAG 21x tap payload (`uid`, 24-bit monotonic `ctr`, HMAC `card_token`).
 * 3. Cross-checks hardware UID (from smartphone NfcA / Web NFC) against NDEF-mirrored UID.
 * 4. Verifies per-card HMAC-SHA256 binding token in constant time (`timingSafeEqual`).
 * 5. Enforces monotonic counter (`new_ctr > last_ctr`); logs clone/replay anomaly if violated.
 * 6. Enforces Member PIN if `points_required > PIN_THRESHOLD` or member `always_require_pin`.
 * 7. Executes single atomic `TransactWriteItems` across IDEM lock, Member wallet, Card counter, and TXN ledger.
 */
export function createPosRedeemHandler(deps: PosRedeemDeps = {}) {
  const store = deps.store ?? new AwsDynamoStore();
  const configProvider = deps.configProvider ?? new SsmConfigProvider();
  const nowFn = deps.now ?? (() => new Date());
  const uuidFn = deps.uuid ?? randomUUID;

  return async function posRedeemHandler(
    event: APIGatewayProxyEventV2,
  ): Promise<APIGatewayProxyStructuredResultV2> {
    try {
      const caller = extractCaller(event);
      if (!caller) return unauthorized();
      if (!hasGroup(caller, 'Waitstaff')) {
        return forbidden('Waitstaff group role required to process member redemptions');
      }

      let body: RedeemReqBody;
      try {
        body = parseJsonBody<RedeemReqBody>(event);
      } catch (err) {
        return badRequest(err instanceof Error ? err.message : 'Invalid JSON body');
      }

      const quoteId = String(body.quote_id ?? '').trim();
      const posOrderId = String(body.pos_order_id ?? '').trim();
      const idempotencyKey = String(body.idempotency_key ?? '').trim();
      const rawTap = String(body.nfc_tap_payload ?? body.nfc_sun_payload ?? '').trim();
      const explicitCardUid = typeof body.card_uid === 'string' ? body.card_uid.trim() : '';
      const explicitBlock4 = typeof body.block4_token_hex === 'string' ? body.block4_token_hex.trim() : '';
      const memberPin = body.member_pin !== undefined ? String(body.member_pin).trim() : undefined;

      if (!quoteId || !posOrderId || !idempotencyKey || (!rawTap && !(explicitCardUid && explicitBlock4))) {
        return badRequest(
          'quote_id, pos_order_id, idempotency_key, and nfc_tap_payload (or card_uid + block4_token_hex) are required',
        );
      }

      // 1. Check idempotency lock first so safe retries return the original approval
      const existingIdem = await store.getItem<IdemLockItem>(Keys.idemLock(idempotencyKey));
      if (existingIdem && existingIdem.status === 'COMPLETED' && existingIdem.receipt_ref) {
        const existingMember = await store.getItem<MemberProfileItem>(
          Keys.memberProfile(existingIdem.member_id),
        );
        return ok({
          status: 'APPROVED',
          receipt_ref: existingIdem.receipt_ref,
          remaining_points: existingMember?.points_balance ?? 0,
          member_name: existingMember?.name ?? 'Member',
          idempotent_replay: true,
        });
      }

      // 2. Load & validate server-side Quote
      const quote = await store.getItem<PosQuoteItem>(Keys.quote(quoteId));
      if (!quote) return notFound('Quote not found — request a fresh member quote', 'QUOTE_NOT_FOUND');
      if (quote.pos_order_id !== posOrderId) {
        return badRequest('Quote does not match pos_order_id', 'QUOTE_MISMATCH');
      }
      const now = nowFn();
      if (now.getTime() > new Date(quote.expires_at).getTime()) {
        return badRequest('Quote has expired — please request a fresh quote', 'QUOTE_EXPIRED');
      }

      // 3. Parse MIFARE Classic 1K (Block 4) or NTAG 21x tap payload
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
        return badRequest(
          err instanceof Error ? err.message : 'Invalid member card tap payload',
          'INVALID_NFC_PAYLOAD',
        );
      }

      // Cross-check hardware anticollision UID vs tap payload UID
      if (tap.hardwareUid && tap.hardwareUid !== tap.uid) {
        return forbidden(
          'Card hardware UID does not match tap payload UID (possible cloned tag)',
          'UID_MISMATCH',
        );
      }

      // 4. Load Card META & Member PROFILE from DynamoDB
      const card = await store.getItem<CardMetaItem>(Keys.cardMeta(tap.uid));
      if (!card) return notFound('RFID card is not registered to any member', 'CARD_NOT_FOUND');
      if (card.status !== 'ACTIVE') {
        return forbidden('This RFID card has been revoked or frozen', 'CARD_REVOKED');
      }

      const member = await store.getItem<MemberProfileItem>(Keys.memberProfile(card.member_id));
      if (!member) return notFound('Member profile not found', 'MEMBER_NOT_FOUND');
      if (member.status !== 'ACTIVE') {
        return forbidden('Member wallet is currently frozen', 'WALLET_FROZEN');
      }

      // 5. Verify per-card cryptographic token (MIFARE Classic 1K Block 4 OR NTAG 21x HMAC)
      const cfg = await configProvider.getConfig();
      if (tap.kind === 'MIFARE_CLASSIC_1K') {
        if (card.chip_type !== 'MIFARE_CLASSIC_1K') {
          return forbidden('Card type mismatch — expected NTAG 21x card payload', 'CARD_TYPE_MISMATCH');
        }
        const okM1 = verifyMifareBlock4Token(
          cfg.hmacMasterKey,
          card.card_uid,
          card.key_id,
          card.member_id,
          tap.block4TokenHex,
          card.block4_token_hash,
        );
        if (!okM1) {
          return forbidden('Invalid MIFARE Classic 1K Block 4 authentication token', 'INVALID_CARD_TOKEN');
        }
      } else {
        const tokenValid = verifyCardToken(
          cfg.hmacMasterKey,
          card.card_uid,
          card.key_id,
          card.member_id,
          tap.cardToken,
        );
        if (!tokenValid) {
          return forbidden('Invalid NTAG 21x card authentication token', 'INVALID_CARD_TOKEN');
        }

        // 6. Anti-replay & clone anomaly check for NTAG 21x monotonic 24-bit counter
        if (tap.ctr <= card.last_ctr) {
          await store
            .updateItem({
              key: Keys.cardMeta(card.card_uid),
              updateExpression:
                'ADD replay_attempts :one SET last_anomaly_at = :now',
              expressionAttributeValues: { ':one': 1, ':now': now.toISOString() },
            })
            .catch(() => null);
          return conflict(
            `Replay or cloned card detected (tap counter ${tap.ctr} <= last counter ${card.last_ctr})`,
            'REPLAY_DETECTED',
          );
        }
      }

      // 6b. Pre-flight insufficient points check (atomic guard also enforces points_balance >= cost)
      if (member.points_balance < quote.points_required) {
        return {
          statusCode: 400,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            code: 'INSUFFICIENT_POINTS',
            message: `Insufficient points balance for ${member.name} (required: ${quote.points_required} pts, available: ${member.points_balance} pts, shortfall: ${quote.points_required - member.points_balance} pts)`,
            member_name: member.name,
            available_points: member.points_balance,
            required_points: quote.points_required,
            shortfall_points: quote.points_required - member.points_balance,
          }),
        };
      }

      // 7. Optional 2FA Member PIN — gated behind `REQUIRE_MEMBER_PIN` (defaults to `false` for 1FA card-only checkout)
      const pinRequired =
        Boolean(cfg.requireMemberPin) &&
        (quote.points_required > cfg.pinThresholdPoints || Boolean(member.always_require_pin));
      if (pinRequired) {
        if (!member.pin_hash) {
          return badRequest(
            'Member must set a 4-digit transaction PIN before redeeming points via RFID card',
            'PIN_NOT_SET',
          );
        }
        if ((member.failed_pin_attempts ?? 0) >= 5) {
          return tooManyRequests(
            'Member PIN locked after 5 failed attempts — reset PIN in Members Area or Member Portal',
            'PIN_LOCKED',
          );
        }
        if (!memberPin) {
          return badRequest(
            'Member must enter their 4-digit PIN to authorize this transaction',
            'PIN_REQUIRED',
          );
        }
        if (!verifyMemberPin(memberPin, member.pin_hash)) {
          await store
            .updateItem({
              key: Keys.memberProfile(member.member_id),
              updateExpression: 'ADD failed_pin_attempts :one SET updated_at = :now',
              expressionAttributeValues: { ':one': 1, ':now': now.toISOString() },
            })
            .catch(() => null);
          return forbidden('Incorrect 4-digit Member PIN', 'INVALID_PIN');
        }
        if ((member.failed_pin_attempts ?? 0) > 0) {
          await store
            .updateItem({
              key: Keys.memberProfile(member.member_id),
              updateExpression: 'SET failed_pin_attempts = :zero, updated_at = :now',
              expressionAttributeValues: { ':zero': 0, ':now': now.toISOString() },
            })
            .catch(() => null);
        }
      }

      // 8. Execute single atomic TransactWriteItems across IDEM, MEMBER, CARD, and TXN
      const txnId = uuidFn();
      const receiptRef = `MBR-${now.toISOString().slice(0, 10).replace(/-/g, '')}-${txnId.slice(0, 6).toUpperCase()}`;

      try {
        await atomicRedeemNtag21xPoints(store, {
          idempotencyKey,
          memberId: member.member_id,
          cardUid: card.card_uid,
          chipType: card.chip_type,
          newCounter: tap.kind === 'NTAG21X' ? tap.ctr : (card.last_ctr ?? 0) + 1,
          pointsCost: quote.points_required,
          kesEquivalent: quote.member_total_kes,
          posOrderId,
          receiptRef,
          txnId,
          nowIso: now.toISOString(),
        });
      } catch (err) {
        if (err instanceof TransactionCanceledError) {
          if (err.reasons[0]?.Code === 'ConditionalCheckFailed') {
            return conflict('Duplicate idempotency_key submission', 'DUPLICATE_REQUEST');
          }
          if (err.reasons[1]?.Code === 'ConditionalCheckFailed') {
            return badRequest(
              `Insufficient points balance (required: ${quote.points_required}, available: ${member.points_balance})`,
              'INSUFFICIENT_POINTS',
            );
          }
          if (err.reasons[2]?.Code === 'ConditionalCheckFailed') {
            return conflict(
              'Concurrent card tap or replay detected (counter rejected atomically)',
              'REPLAY_DETECTED',
            );
          }
        }
        throw err;
      }

      return ok({
        status: 'APPROVED',
        receipt_ref: receiptRef,
        remaining_points: member.points_balance - quote.points_required,
        member_name: member.name,
        points_deducted: quote.points_required,
        member_total_kes: quote.member_total_kes,
        discount_applied_kes: quote.discount_applied_kes,
      });
    } catch (err) {
      console.error('posRedeem error:', err);
      return internalError('Failed to process member redemption');
    }
  };
}

export const handler = createPosRedeemHandler();
