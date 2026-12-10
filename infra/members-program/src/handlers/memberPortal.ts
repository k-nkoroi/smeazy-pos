import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { extractCaller, hasGroup } from '../lib/auth.ts';
import {
  AwsDynamoStore,
  Keys,
  type CardMetaItem,
  type DynamoStore,
  type LedgerTxnItem,
  type MemberProfileItem,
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
import { hashMemberPin, normalizeCardUid } from '../lib/ntag21x.ts';
import { SsmConfigProvider, type ConfigProvider } from '../lib/ssm.ts';

export interface MemberPortalDeps {
  store?: DynamoStore;
  configProvider?: ConfigProvider;
  now?: () => Date;
}

/**
 * Member Portal self-service routes (Auth: Member Cognito JWT):
 * - GET  /v1/member/profile      (live authoritative DynamoDB balance + bound NTAG 21x cards)
 * - GET  /v1/member/ledger       (immutable TOPUP / REDEMPTION / REVERSAL history)
 * - POST /v1/member/cards/freeze (instant Freeze Lost Card + optional wallet freeze)
 * - POST /v1/member/pin          (set/update scrypt-hashed redemption PIN)
 */
export function createMemberPortalHandler(deps: MemberPortalDeps = {}) {
  const store = deps.store ?? new AwsDynamoStore();
  const configProvider = deps.configProvider ?? new SsmConfigProvider();
  const nowFn = deps.now ?? (() => new Date());

  return async function memberPortalHandler(
    event: APIGatewayProxyEventV2,
  ): Promise<APIGatewayProxyStructuredResultV2> {
    try {
      const caller = extractCaller(event);
      if (!caller) return unauthorized();
      if (!hasGroup(caller, 'Members')) {
        return forbidden('Members group role required');
      }

      const method = event.requestContext.http.method.toUpperCase();
      const path = event.rawPath;

      if (method === 'GET' && path.endsWith('/member/profile')) {
        const cfg = await configProvider.getConfig();
        let member = await store.getItem<MemberProfileItem>(Keys.memberProfile(caller.memberId));
        if (!member) {
          // Auto-bootstrap active zero-balance profile on first Cognito sign-in
          const nowIso = nowFn().toISOString();
          const phone = (caller.phone ?? '').replace(/^\+/, '');
          member = {
            ...Keys.memberProfile(caller.memberId),
            entity_type: 'MEMBER_PROFILE',
            member_id: caller.memberId,
            phone,
            name: caller.name ?? caller.email ?? 'SMEazy Member',
            status: 'ACTIVE',
            points_balance: 0,
            always_require_pin: false,
            created_at: nowIso,
            updated_at: nowIso,
            GSI1PK: Keys.phoneGsi(phone || caller.memberId),
            GSI1SK: `MEMBER#${caller.memberId}`,
          };
          await store.putItem(member as unknown as Record<string, unknown>, 'attribute_not_exists(PK)').catch(() => null);
        }

        const cards = await store.queryGsi1<CardMetaItem>(Keys.memberCardsGsi(caller.memberId), {
          skPrefix: 'CARD#',
        });

        return ok({
          member_id: member.member_id,
          phone: member.phone,
          name: member.name,
          status: member.status,
          points_balance: member.points_balance,
          has_pin: Boolean(member.pin_hash),
          always_require_pin: Boolean(member.always_require_pin),
          pin_threshold_points: cfg.pinThresholdPoints,
          cards: cards.map((c) => ({
            card_uid: c.card_uid,
            chip_type: c.chip_type,
            status: c.status,
            last_ctr: c.last_ctr,
            provisioned_at: c.provisioned_at,
            revoked_at: c.revoked_at,
            label: c.label,
          })),
        });
      }

      if (method === 'GET' && path.endsWith('/member/ledger')) {
        const member = await store.getItem<MemberProfileItem>(Keys.memberProfile(caller.memberId));
        if (!member) return notFound('Member profile not found');

        const rawLimit = Number(event.queryStringParameters?.limit ?? 50);
        const limit = Math.max(1, Math.min(200, Number.isFinite(rawLimit) ? rawLimit : 50));
        const txns = await store.queryByPkPrefix<LedgerTxnItem>(
          Keys.memberProfile(caller.memberId).PK,
          'TXN#',
          { scanForward: false, limit },
        );

        return ok({
          member_id: member.member_id,
          points_balance: member.points_balance,
          items: txns.map((t) => ({
            txn_id: t.txn_id,
            timestamp: t.timestamp,
            type: t.type,
            points_delta: t.points_delta,
            kes_equivalent: t.kes_equivalent,
            pos_order_id: t.pos_order_id,
            mpesa_receipt: t.mpesa_receipt,
            idempotency_key: t.idempotency_key,
            notes: t.notes,
          })),
        });
      }

      if (method === 'POST' && path.endsWith('/member/cards/freeze')) {
        let body: { card_uid?: string; freeze_wallet?: boolean; reason?: string } = {};
        try {
          if (event.body?.trim()) body = parseJsonBody(event);
        } catch (err) {
          return badRequest(err instanceof Error ? err.message : 'Invalid JSON body');
        }

        const member = await store.getItem<MemberProfileItem>(Keys.memberProfile(caller.memberId));
        if (!member) return notFound('Member profile not found');

        const cards = await store.queryGsi1<CardMetaItem>(Keys.memberCardsGsi(caller.memberId), {
          skPrefix: 'CARD#',
        });
        const targetUid = body.card_uid ? normalizeCardUid(body.card_uid) : null;
        const toRevoke = cards.filter(
          (c) => c.status === 'ACTIVE' && (!targetUid || c.card_uid === targetUid),
        );

        const nowIso = nowFn().toISOString();
        const reason = body.reason?.trim() || 'Member reported lost/stolen card via Member Portal';
        const revokedUids: string[] = [];

        for (const card of toRevoke) {
          await store.updateItem({
            key: Keys.cardMeta(card.card_uid),
            updateExpression:
              'SET #status = :revoked, revoked_at = :now, revoked_reason = :reason, updated_at = :now',
            expressionAttributeNames: { '#status': 'status' },
            expressionAttributeValues: {
              ':revoked': 'REVOKED',
              ':now': nowIso,
              ':reason': reason,
            },
          });
          revokedUids.push(card.card_uid);
        }

        let walletStatus = member.status;
        if (body.freeze_wallet) {
          await store.updateItem({
            key: Keys.memberProfile(caller.memberId),
            updateExpression: 'SET #status = :frozen, updated_at = :now',
            expressionAttributeNames: { '#status': 'status' },
            expressionAttributeValues: { ':frozen': 'FROZEN', ':now': nowIso },
          });
          walletStatus = 'FROZEN';
        }

        return ok({
          status: 'FROZEN',
          revoked_card_uids: revokedUids,
          wallet_status: walletStatus,
        });
      }

      if (method === 'POST' && path.endsWith('/member/pin')) {
        let body: { pin?: string; always_require_pin?: boolean };
        try {
          body = parseJsonBody(event);
        } catch (err) {
          return badRequest(err instanceof Error ? err.message : 'Invalid JSON body');
        }
        const pin = String(body.pin ?? '').trim();
        let pinHash: string;
        try {
          pinHash = hashMemberPin(pin);
        } catch (err) {
          return badRequest(err instanceof Error ? err.message : 'Invalid PIN');
        }

        const nowIso = nowFn().toISOString();
        await store.updateItem({
          key: Keys.memberProfile(caller.memberId),
          updateExpression:
            'SET pin_hash = :hash, always_require_pin = :always, failed_pin_attempts = :zero, updated_at = :now',
          conditionExpression: 'attribute_exists(PK)',
          expressionAttributeValues: {
            ':hash': pinHash,
            ':always': Boolean(body.always_require_pin),
            ':zero': 0,
            ':now': nowIso,
          },
        });
        return ok({ ok: true });
      }

      return notFound('Unknown member portal route');
    } catch (err) {
      console.error('memberPortal error:', err);
      return internalError('Member portal request failed');
    }
  };
}

export const handler = createMemberPortalHandler();
