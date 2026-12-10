import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { extractCaller, hasGroup } from '../lib/auth.ts';
import {
  KENYAN_MSISDN_RE,
  SafaricomDarajaClient,
  type DarajaClient,
} from '../lib/daraja.ts';
import {
  AwsDynamoStore,
  Keys,
  type DynamoStore,
  type IdemLockItem,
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
import { SsmConfigProvider, type ConfigProvider, type MembersRuntimeConfig } from '../lib/ssm.ts';

export interface WalletTopupDeps {
  store?: DynamoStore;
  configProvider?: ConfigProvider;
  createDarajaClient?: (cfg: MembersRuntimeConfig) => DarajaClient;
  callbackBaseUrl?: string;
  now?: () => Date;
}

interface TopupBody {
  amount_kes?: unknown;
  phone?: unknown;
}

export function createWalletTopupHandler(deps: WalletTopupDeps = {}) {
  const store = deps.store ?? new AwsDynamoStore();
  const configProvider = deps.configProvider ?? new SsmConfigProvider();
  const makeDaraja =
    deps.createDarajaClient ?? ((cfg: MembersRuntimeConfig) => new SafaricomDarajaClient(cfg));
  const nowFn = deps.now ?? (() => new Date());

  return async function walletTopupHandler(
    event: APIGatewayProxyEventV2,
  ): Promise<APIGatewayProxyStructuredResultV2> {
    try {
      const caller = extractCaller(event);
      if (!caller) return unauthorized();
      if (!hasGroup(caller, 'Members')) {
        return forbidden('Only authenticated Members may initiate wallet top-ups');
      }

      let body: TopupBody;
      try {
        body = parseJsonBody<TopupBody>(event);
      } catch (err) {
        return badRequest(err instanceof Error ? err.message : 'Invalid JSON body');
      }

      const amountKes = Number(body.amount_kes);
      const phone = String(body.phone ?? '').trim();

      if (!Number.isInteger(amountKes) || amountKes <= 0 || amountKes > 150_000) {
        return badRequest('amount_kes must be a positive integer between 1 and 150,000');
      }
      if (!KENYAN_MSISDN_RE.test(phone)) {
        return badRequest('phone must be a 12-digit Kenyan number in format 2547XXXXXXXX or 2541XXXXXXXX');
      }

      const member = await store.getItem<MemberProfileItem>(Keys.memberProfile(caller.memberId));
      if (!member) {
        return notFound('Member profile not found — please contact front desk');
      }
      if (member.status !== 'ACTIVE') {
        return forbidden('Wallet is currently frozen; unfreeze before topping up', 'WALLET_FROZEN');
      }

      const cfg = await configProvider.getConfig();
      const callbackBase = (deps.callbackBaseUrl ?? process.env.CALLBACK_BASE_URL ?? '').replace(/\/+$/, '');
      if (!callbackBase || !cfg.webhookSecretToken) {
        return internalError('M-Pesa callback URL or webhook secret token is not configured');
      }
      const callbackUrl = `${callbackBase}/v1/webhooks/mpesa/callback/${encodeURIComponent(cfg.webhookSecretToken)}`;

      const daraja = makeDaraja(cfg);
      const stkResp = await daraja.initiateStkPush({
        phone,
        amountKes,
        accountReference: `MBR-${caller.memberId.slice(0, 8).toUpperCase()}`,
        transactionDesc: 'SMEazy TopUp',
        callbackUrl,
      });

      const now = nowFn();
      const nowIso = now.toISOString();
      const ttl = Math.floor(now.getTime() / 1000) + 7 * 24 * 3600;
      const lockItem: IdemLockItem = {
        ...Keys.idemLock(stkResp.CheckoutRequestID),
        entity_type: 'IDEM_LOCK',
        idempotency_key: stkResp.CheckoutRequestID,
        status: 'PENDING',
        checkout_request_id: stkResp.CheckoutRequestID,
        member_id: caller.memberId,
        amount_kes: amountKes,
        phone,
        created_at: nowIso,
        updated_at: nowIso,
        ttl,
        GSI1PK: Keys.stkStatusGsi('PENDING'),
        GSI1SK: `${nowIso}#${stkResp.CheckoutRequestID}`,
      };

      await store.putItem(lockItem as unknown as Record<string, unknown>, 'attribute_not_exists(PK)');

      return ok({
        checkout_request_id: stkResp.CheckoutRequestID,
        status: 'PENDING',
        amount_kes: amountKes,
        message: stkResp.CustomerMessage || 'M-Pesa prompt sent to your phone — enter PIN to complete top-up.',
      });
    } catch (err) {
      console.error('walletTopup error:', err);
      return internalError(err instanceof Error ? err.message : 'Failed to initiate M-Pesa top-up');
    }
  };
}

export const handler = createWalletTopupHandler();
