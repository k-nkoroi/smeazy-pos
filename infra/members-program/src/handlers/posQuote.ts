import { randomUUID } from 'node:crypto';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { extractCaller, hasGroup } from '../lib/auth.ts';
import { computeMemberQuote, type QuoteLineInput } from '../lib/discounts.ts';
import { AwsDynamoStore, Keys, type DynamoStore, type PosQuoteItem } from '../lib/dynamo.ts';
import {
  badRequest,
  forbidden,
  internalError,
  ok,
  parseJsonBody,
  unauthorized,
} from '../lib/http.ts';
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

      return ok({
        quote_id: quoteId,
        member_total_kes: computed.memberTotalKes,
        points_required: computed.pointsRequired,
        discount_applied_kes: computed.discountAppliedKes,
        pin_required_above_points: cfg.pinThresholdPoints,
        expires_at: expiresAt.toISOString(),
      });
    } catch (err) {
      console.error('posQuote error:', err);
      return internalError('Failed to generate member quote');
    }
  };
}

export const handler = createPosQuoteHandler();
