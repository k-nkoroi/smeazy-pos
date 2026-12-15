import { randomUUID } from 'node:crypto';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { extractCaller, hasGroup } from '../lib/auth.ts';
import { computeMemberQuote, type QuoteLineInput } from '../lib/discounts.ts';
import {
  AwsDynamoStore,
  Keys,
  type CardMetaItem,
  type DynamoStore,
  type MemberProfileItem,
  type PosQuoteItem,
} from '../lib/dynamo.ts';
import {
  badRequest,
  forbidden,
  internalError,
  notFound,
  ok,
  parseJsonBody,
  unauthorized,
} from '../lib/http.ts';
import {
  normalizeCardUid,
  parseMemberCardTapPayload,
  verifyCardToken,
  verifyMifareBlock4Token,
} from '../lib/ntag21x.ts';
import { SsmConfigProvider, type ConfigProvider } from '../lib/ssm.ts';

export interface PosQuoteDeps {
  store?: DynamoStore;
  configProvider?: ConfigProvider;
  now?: () => Date;
  uuid?: () => string;
}

interface QuoteReqBody {
  pos_order_id?: unknown;
  regular_total_kes?: unknown;
  line_items?: QuoteLineInput[];
  card_uid?: unknown;
  block4_token_hex?: unknown;
  nfc_tap_payload?: unknown;
  hardware_uid?: unknown;
  hardware_ctr?: unknown;
}

/**
 * POST /v1/pos/quote (Auth: Waitstaff Cognito JWT)
 * Computes member discounted total + points required from SSM pricing rules
 * and persists a short-lived server-side Quote (10 min TTL) so `/v1/pos/redeem`
 * never trusts client-calculated discounts.
 */
export function createPosQuoteHandler(deps: PosQuoteDeps = {}) {
  const store = deps.store ?? new AwsDynamoStore();
  const configProvider = deps.configProvider ?? new SsmConfigProvider();
  const nowFn = deps.now ?? (() => new Date());
  const uuidFn = deps.uuid ?? randomUUID;

  return async function posQuoteHandler(
    event: APIGatewayProxyEventV2,
  ): Promise<APIGatewayProxyStructuredResultV2> {
    try {
      const caller = extractCaller(event);
      if (!caller) return unauthorized();
      if (!hasGroup(caller, 'Waitstaff')) {
        return forbidden('Waitstaff group role required to quote POS member redemptions');
      }

      let body: QuoteReqBody;
      try {
        body = parseJsonBody<QuoteReqBody>(event);
      } catch (err) {
        return badRequest(err instanceof Error ? err.message : 'Invalid JSON body');
      }

      const posOrderId = String(body.pos_order_id ?? '').trim();
      const regularTotalKes = Number(body.regular_total_kes);
      if (!posOrderId) return badRequest('pos_order_id is required');
      if (!Number.isFinite(regularTotalKes) || regularTotalKes <= 0) {
        return badRequest('regular_total_kes must be a positive number');
      }

      const cfg = await configProvider.getConfig();
      const computed = computeMemberQuote(
        regularTotalKes,
        Array.isArray(body.line_items) ? body.line_items : undefined,
        cfg.discountRules,
        cfg.kesToPointsRate,
      );

      const now = nowFn();
      const expiresAt = new Date(now.getTime() + 10 * 60 * 1000);
      const quoteId = `QT-${uuidFn().slice(0, 12).toUpperCase()}`;

      const quoteItem: PosQuoteItem = {
        ...Keys.quote(quoteId),
        entity_type: 'POS_QUOTE',
        quote_id: quoteId,
        pos_order_id: posOrderId,
        regular_total_kes: computed.regularTotalKes,
        member_total_kes: computed.memberTotalKes,
        discount_applied_kes: computed.discountAppliedKes,
        points_required: computed.pointsRequired,
        created_by: caller.sub,
        created_at: now.toISOString(),
        expires_at: expiresAt.toISOString(),
        ttl: Math.floor(expiresAt.getTime() / 1000),
      };

      await store.putItem(quoteItem as unknown as Record<string, unknown>);

      // Optional card verification + live balance/shortfall preview (for 1FA M1/NTAG tap checkout)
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
          return badRequest(
            err instanceof Error ? err.message : 'Invalid card tap payload',
            'INVALID_NFC_PAYLOAD',
          );
        }

        const card = await store.getItem<CardMetaItem>(Keys.cardMeta(parsedTap.uid));
        if (!card) return notFound('RFID card is not registered to any member', 'CARD_NOT_FOUND');
        if (card.status !== 'ACTIVE') {
          return forbidden('This RFID card has been revoked or frozen', 'CARD_REVOKED');
        }
        const member = await store.getItem<MemberProfileItem>(Keys.memberProfile(card.member_id));
        if (!member) return notFound('Member profile not found', 'MEMBER_NOT_FOUND');
        if (member.status !== 'ACTIVE') {
          return forbidden('Member wallet is currently frozen', 'WALLET_FROZEN');
        }

        const validToken =
          parsedTap.kind === 'MIFARE_CLASSIC_1K'
            ? verifyMifareBlock4Token(
                cfg.hmacMasterKey,
                card.card_uid,
                card.key_id,
                card.member_id,
                parsedTap.block4TokenHex,
                card.block4_token_hash,
              )
            : verifyCardToken(
                cfg.hmacMasterKey,
                card.card_uid,
                card.key_id,
                card.member_id,
                parsedTap.cardToken,
              );
        if (!validToken) {
          return forbidden('Invalid member card authentication token', 'INVALID_CARD_TOKEN');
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

      return ok({
        quote_id: quoteId,
        member_total_kes: computed.memberTotalKes,
        points_required: computed.pointsRequired,
        discount_applied_kes: computed.discountAppliedKes,
        require_member_pin: Boolean(cfg.requireMemberPin),
        pin_required_above_points: cfg.pinThresholdPoints,
        expires_at: expiresAt.toISOString(),
        ...memberPreview,
      });
    } catch (err) {
      console.error('posQuote error:', err);
      return internalError('Failed to generate member quote');
    }
  };
}

export const handler = createPosQuoteHandler();
