import { randomUUID } from 'node:crypto';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { extractCaller, hasGroup } from '../lib/auth.ts';
import { KENYAN_MSISDN_RE } from '../lib/daraja.ts';
import {
  AwsDynamoStore,
  Keys,
  type CardMetaItem,
  type DynamoStore,
  type MemberProfileItem,
} from '../lib/dynamo.ts';
import {
  badRequest,
  conflict,
  created,
  forbidden,
  internalError,
  notFound,
  ok,
  parseJsonBody,
  unauthorized,
} from '../lib/http.ts';
import {
  buildNtag21xWritePlan,
  deriveCardPassword,
  deriveCardToken,
  deriveMifareBlock4TokenHex,
  hashMemberPin,
  normalizeCardUid,
  safeEqualStrings,
  sha256Hex,
  validateOriginalitySignatureHex,
  type MemberCardChipType,
  type Ntag21xChipType,
} from '../lib/ntag21x.ts';
import { SsmConfigProvider, type ConfigProvider } from '../lib/ssm.ts';

export interface CardAdminDeps {
  store?: DynamoStore;
  configProvider?: ConfigProvider;
  now?: () => Date;
  uuid?: () => string;
}

/**
 * Waitstaff / Front-Desk Member & NTAG 21x Card Provisioning routes (Auth: Waitstaff JWT):
 * - POST /v1/members/register  — Register a member profile & wallet (starting balance = 0)
 * - GET  /v1/members/lookup    — Find member + bound cards by phone (`2547XXXXXXXX`)
 * - POST /v1/cards/provision   — Bind NTAG 213/215/216 UID to member & return complete hardware write plan
 *                                (NDEF URI + exact ASCII mirror offset + per-card 32-bit PWD/PACK + AUTH0)
 *                                for built-in Android smartphone NFC writer or optional ACR122U CLI
 * - POST /v1/cards/revoke      — Revoke a lost/damaged card
 */
export function createCardAdminHandler(deps: CardAdminDeps = {}) {
  const store = deps.store ?? new AwsDynamoStore();
  const configProvider = deps.configProvider ?? new SsmConfigProvider();
  const nowFn = deps.now ?? (() => new Date());
  const uuidFn = deps.uuid ?? randomUUID;

  return async function cardAdminHandler(
    event: APIGatewayProxyEventV2,
  ): Promise<APIGatewayProxyStructuredResultV2> {
    try {
      const caller = extractCaller(event);
      if (!caller) return unauthorized();
      if (!hasGroup(caller, 'Waitstaff')) {
        return forbidden('Waitstaff group role required for member & card management');
      }

      const method = event.requestContext.http.method.toUpperCase();
      const path = event.rawPath;

      if (method === 'POST' && path.endsWith('/members/register')) {
        let body: { name?: string; phone?: string; initial_pin?: string };
        try {
          body = parseJsonBody(event);
        } catch (err) {
          return badRequest(err instanceof Error ? err.message : 'Invalid JSON body');
        }
        const name = String(body.name ?? '').trim();
        const phone = String(body.phone ?? '').trim();
        if (!name) return badRequest('Member name is required');
        if (!KENYAN_MSISDN_RE.test(phone)) {
          return badRequest('phone must be a 12-digit Kenyan number (2547XXXXXXXX or 2541XXXXXXXX)');
        }

        const existing = await store.queryGsi1<MemberProfileItem>(Keys.phoneGsi(phone), { limit: 1 });
        if (existing.length > 0) {
          return conflict(`A member with phone ${phone} is already registered`, 'PHONE_EXISTS');
        }

        let pinHash: string | undefined;
        if (body.initial_pin?.trim()) {
          try {
            pinHash = hashMemberPin(body.initial_pin.trim());
          } catch (err) {
            return badRequest(err instanceof Error ? err.message : 'Invalid initial_pin');
          }
        }

        const nowIso = nowFn().toISOString();
        const memberId = uuidFn();
        const item: MemberProfileItem = {
          ...Keys.memberProfile(memberId),
          entity_type: 'MEMBER_PROFILE',
          member_id: memberId,
          phone,
          name,
          status: 'ACTIVE',
          points_balance: 0,
          pin_hash: pinHash,
          always_require_pin: false,
          created_at: nowIso,
          updated_at: nowIso,
          GSI1PK: Keys.phoneGsi(phone),
          GSI1SK: `MEMBER#${memberId}`,
        };

        await store.putItem(item as unknown as Record<string, unknown>, 'attribute_not_exists(PK)');
        return created({
          member_id: memberId,
          name,
          phone,
          status: 'ACTIVE',
          points_balance: 0,
        });
      }

      if (method === 'GET' && path.endsWith('/members/lookup')) {
        const phone = String(event.queryStringParameters?.phone ?? '').trim();
        if (!KENYAN_MSISDN_RE.test(phone)) {
          return badRequest('phone query parameter must be 12-digit Kenyan format (2547XXXXXXXX)');
        }
        const matches = await store.queryGsi1<MemberProfileItem>(Keys.phoneGsi(phone), { limit: 1 });
        const member = matches[0];
        if (!member) return notFound('No member registered with that phone number');

        const cfg = await configProvider.getConfig();
        const cards = await store.queryGsi1<CardMetaItem>(Keys.memberCardsGsi(member.member_id), {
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

      if (
        method === 'POST' &&
        (path.endsWith('/cards/provision') || path.endsWith('/admin/cards/provision'))
      ) {
        let body: {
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
        try {
          body = parseJsonBody(event);
        } catch (err) {
          return badRequest(err instanceof Error ? err.message : 'Invalid JSON body');
        }

        const memberId = String(body.member_id ?? '').trim();
        if (!memberId) return badRequest('member_id is required');

        let cardUid: string;
        try {
          cardUid = normalizeCardUid(String(body.card_uid ?? ''));
        } catch (err) {
          return badRequest(err instanceof Error ? err.message : 'Invalid card_uid');
        }

        const rawChip = String(body.chip_type ?? 'MIFARE_CLASSIC_1K').toUpperCase();
        if (
          rawChip !== 'MIFARE_CLASSIC_1K' &&
          rawChip !== 'NTAG213' &&
          rawChip !== 'NTAG215' &&
          rawChip !== 'NTAG216'
        ) {
          return badRequest('chip_type must be MIFARE_CLASSIC_1K, NTAG213, NTAG215, or NTAG216');
        }
        const chipType = rawChip as MemberCardChipType;

        const member = await store.getItem<MemberProfileItem>(Keys.memberProfile(memberId));
        if (!member) return notFound('Member not found');
        if (member.status !== 'ACTIVE') {
          return forbidden('Cannot provision a card for a frozen member wallet');
        }

        const existingCard = await store.getItem<CardMetaItem>(Keys.cardMeta(cardUid));
        if (existingCard && existingCard.status === 'ACTIVE' && existingCard.member_id !== memberId) {
          return conflict(
            'This RFID card is already bound to another active member — revoke it first',
            'CARD_ALREADY_BOUND',
          );
        }

        const cfg = await configProvider.getConfig();
        const phase = String(body.phase ?? '').trim().toLowerCase();

        // ── MIFARE Classic 1K (Sector 1, Block 4 — 16-byte cryptographic token) ──
        if (chipType === 'MIFARE_CLASSIC_1K') {
          const keyId =
            phase === 'commit' && body.key_id?.trim()
              ? body.key_id.trim()
              : `k-${nowFn().toISOString().slice(0, 10)}-${uuidFn().slice(0, 6)}`;
          const expectedTokenHex = deriveMifareBlock4TokenHex(
            cfg.hmacMasterKey,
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

          // Safe 2-phase provisioning: return server token to write & verify read-back BEFORE binding in DynamoDB!
          if (phase === 'prepare') {
            return ok({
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
              return badRequest(
                'Verified Block 4 token does not match server-issued token for this card UID',
                'TOKEN_MISMATCH',
              );
            }
          }

          const nowIso = nowFn().toISOString();
          const cardItem: CardMetaItem = {
            ...Keys.cardMeta(cardUid),
            entity_type: 'CARD_META',
            card_uid: cardUid,
            member_id: memberId,
            chip_type: 'MIFARE_CLASSIC_1K',
            status: 'ACTIVE',
            key_id: keyId,
            block4_token_hash: sha256Hex(expectedTokenHex),
            last_ctr: existingCard?.last_ctr ?? 0,
            label: body.label?.trim() || 'MIFARE Classic 1K Member Card',
            provisioned_at: nowIso,
            GSI1PK: Keys.memberCardsGsi(memberId),
            GSI1SK: `CARD#${cardUid}`,
          };

          await store.putItem(cardItem as unknown as Record<string, unknown>);

          return created({
            card_uid: cardUid,
            member_id: memberId,
            chip_type: 'MIFARE_CLASSIC_1K',
            status: 'ACTIVE',
            key_id: keyId,
            block4_token_hex: expectedTokenHex,
            mifare_write_plan: mifareWritePlan,
          });
        }

        // ── NTAG 213 / 215 / 216 (7-byte UID + NDEF ASCII mirror + PWD/PACK) ──
        let originalitySigHex: string | undefined;
        try {
          originalitySigHex = validateOriginalitySignatureHex(body.originality_sig_hex);
        } catch (err) {
          return badRequest(err instanceof Error ? err.message : 'Invalid originality_sig_hex');
        }

        const ntagChip = chipType as Ntag21xChipType;
        const keyId = `k-${nowFn().toISOString().slice(0, 10)}-v1`;
        const cardToken = deriveCardToken(cfg.hmacMasterKey, cardUid, keyId, memberId);
        const { pwdHex, packHex } = deriveCardPassword(cfg.hmacMasterKey, cardUid);

        const writePlan = buildNtag21xWritePlan({
          chipType: ntagChip,
          tapBaseUrl: cfg.tapBaseUrl,
          cardToken,
          pwdHex,
          packHex,
          expectedUid: cardUid,
          existingPwdHex: existingCard ? pwdHex : undefined,
          lockConfigPermanently: Boolean(body.lock_config_permanently),
        });

        const nowIso = nowFn().toISOString();
        const cardItem: CardMetaItem = {
          ...Keys.cardMeta(cardUid),
          entity_type: 'CARD_META',
          card_uid: cardUid,
          member_id: memberId,
          chip_type: ntagChip,
          status: 'ACTIVE',
          key_id: keyId,
          // Preserve monotonic counter if re-provisioning an existing physical card!
          last_ctr: existingCard?.last_ctr ?? 0,
          originality_sig_hex: originalitySigHex ?? existingCard?.originality_sig_hex,
          label: body.label?.trim() || `${ntagChip} Member Card`,
          provisioned_at: nowIso,
          GSI1PK: Keys.memberCardsGsi(memberId),
          GSI1SK: `CARD#${cardUid}`,
        };

        await store.putItem(cardItem as unknown as Record<string, unknown>);

        return created({
          card_uid: cardUid,
          member_id: memberId,
          chip_type: ntagChip,
          status: 'ACTIVE',
          key_id: keyId,
          write_plan: writePlan,
        });
      }

      if (method === 'POST' && path.endsWith('/cards/revoke')) {
        let body: { card_uid?: string; reason?: string };
        try {
          body = parseJsonBody(event);
        } catch (err) {
          return badRequest(err instanceof Error ? err.message : 'Invalid JSON body');
        }
        let cardUid: string;
        try {
          cardUid = normalizeCardUid(String(body.card_uid ?? ''));
        } catch (err) {
          return badRequest(err instanceof Error ? err.message : 'Invalid card_uid');
        }
        const existing = await store.getItem<CardMetaItem>(Keys.cardMeta(cardUid));
        if (!existing) return notFound('Card not found');

        const nowIso = nowFn().toISOString();
        await store.updateItem({
          key: Keys.cardMeta(cardUid),
          updateExpression:
            'SET #status = :revoked, revoked_at = :now, revoked_reason = :reason, updated_at = :now',
          expressionAttributeNames: { '#status': 'status' },
          expressionAttributeValues: {
            ':revoked': 'REVOKED',
            ':now': nowIso,
            ':reason': body.reason?.trim() || 'Revoked at front desk',
          },
        });
        return ok({ status: 'REVOKED', card_uid: cardUid });
      }

      return notFound('Unknown card admin route');
    } catch (err) {
      console.error('cardAdmin error:', err);
      return internalError('Card administration request failed');
    }
  };
}

export const handler = createCardAdminHandler();
