import { randomUUID } from 'node:crypto';
import { SafaricomDarajaClient, type DarajaClient } from '../lib/daraja.ts';
import {
  AwsDynamoStore,
  Keys,
  atomicCreditMpesaTopUp,
  type DynamoStore,
  type IdemLockItem,
} from '../lib/dynamo.ts';
import { SsmConfigProvider, type ConfigProvider, type MembersRuntimeConfig } from '../lib/ssm.ts';

export interface StkReconcilerDeps {
  store?: DynamoStore;
  configProvider?: ConfigProvider;
  createDarajaClient?: (cfg: MembersRuntimeConfig) => DarajaClient;
  now?: () => Date;
  uuid?: () => string;
  staleAfterMs?: number;
}

export interface StkReconcileSummary {
  checked: number;
  credited: number;
  failed: number;
  stillPending: number;
}

/**
 * EventBridge Scheduler Lambda (every 3 minutes):
 * Queries `GSI1PK = STK_STATUS#PENDING` locks older than 3 minutes and calls
 * Daraja `stkpushquery/v1/query` to atomically finalize or expire them.
 */
export function createStkReconcilerHandler(deps: StkReconcilerDeps = {}) {
  const store = deps.store ?? new AwsDynamoStore();
  const configProvider = deps.configProvider ?? new SsmConfigProvider();
  const makeDaraja =
    deps.createDarajaClient ?? ((cfg: MembersRuntimeConfig) => new SafaricomDarajaClient(cfg));
  const nowFn = deps.now ?? (() => new Date());
  const uuidFn = deps.uuid ?? randomUUID;
  const staleAfterMs = deps.staleAfterMs ?? 3 * 60 * 1000;

  return async function stkReconcilerHandler(): Promise<StkReconcileSummary> {
    const cfg = await configProvider.getConfig();
    const daraja = makeDaraja(cfg);
    const now = nowFn();
    const cutoffIso = new Date(now.getTime() - staleAfterMs).toISOString();

    const staleLocks = await store.queryGsi1<IdemLockItem>(Keys.stkStatusGsi('PENDING'), {
      skLt: `${cutoffIso}#~`,
      limit: 50,
    });

    const summary: StkReconcileSummary = {
      checked: staleLocks.length,
      credited: 0,
      failed: 0,
      stillPending: 0,
    };

    for (const lock of staleLocks) {
      const checkoutRequestId = lock.checkout_request_id ?? lock.idempotency_key;
      try {
        const q = await daraja.queryStkStatus(checkoutRequestId);
        const nowIso = nowFn().toISOString();

        if (q.ResultCode === '0') {
          // Confirmed paid — credit atomically using receipt or deterministic CheckoutRequestID fallback
          const receipt = q.MpesaReceiptNumber?.trim() || `RECON-${checkoutRequestId}`;
          const pointsToCredit = Math.round(lock.amount_kes * cfg.kesToPointsRate);
          const res = await atomicCreditMpesaTopUp(store, {
            memberId: lock.member_id,
            mpesaReceipt: receipt,
            checkoutRequestId,
            amountKes: lock.amount_kes,
            pointsToCredit,
            txnId: uuidFn(),
            nowIso,
          });
          if (!res.alreadyProcessed) summary.credited += 1;
        } else if (q.ResultCode && q.ResultCode !== '') {
          // Daraja returned a terminal failure/cancellation/timeout code (e.g. 1032, 1037, 1)
          await store.updateItem({
            key: Keys.idemLock(checkoutRequestId),
            updateExpression:
              'SET #status = :failed, result_desc = :desc, updated_at = :now, GSI1PK = :gsi1pk',
            conditionExpression: '#status = :pending',
            expressionAttributeNames: { '#status': 'status' },
            expressionAttributeValues: {
              ':failed': 'FAILED',
              ':pending': 'PENDING',
              ':desc': q.ResultDesc || `Reconciled terminal ResultCode=${q.ResultCode}`,
              ':now': nowIso,
              ':gsi1pk': Keys.stkStatusGsi('FAILED'),
            },
          }).catch(() => null);
          summary.failed += 1;
        } else {
          // Still awaiting Daraja resolution; expire if older than 15 minutes
          const ageMs = now.getTime() - new Date(lock.created_at).getTime();
          if (ageMs > 15 * 60 * 1000) {
            await store.updateItem({
              key: Keys.idemLock(checkoutRequestId),
              updateExpression:
                'SET #status = :failed, result_desc = :desc, updated_at = :now, GSI1PK = :gsi1pk',
              conditionExpression: '#status = :pending',
              expressionAttributeNames: { '#status': 'status' },
              expressionAttributeValues: {
                ':failed': 'FAILED',
                ':pending': 'PENDING',
                ':desc': 'Expired after 15 minutes with no M-Pesa confirmation',
                ':now': nowIso,
                ':gsi1pk': Keys.stkStatusGsi('FAILED'),
              },
            }).catch(() => null);
            summary.failed += 1;
          } else {
            summary.stillPending += 1;
          }
        }
      } catch (err) {
        console.error(`STK reconcile failed for ${checkoutRequestId}:`, err);
        summary.stillPending += 1;
      }
    }

    return summary;
  };
}

export const handler = createStkReconcilerHandler();
