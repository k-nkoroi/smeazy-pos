import { randomUUID } from 'node:crypto';
import type { SQSBatchResponse, SQSEvent } from 'aws-lambda';
import { parseDarajaCallbackPayload } from '../lib/daraja.ts';
import {
  AwsDynamoStore,
  Keys,
  atomicCreditMpesaTopUp,
  type DynamoStore,
  type IdemLockItem,
} from '../lib/dynamo.ts';
import { SsmConfigProvider, type ConfigProvider } from '../lib/ssm.ts';

export interface MpesaConsumerDeps {
  store?: DynamoStore;
  configProvider?: ConfigProvider;
  now?: () => Date;
  uuid?: () => string;
}

/**
 * SQS Consumer Lambda processing buffered Safaricom Daraja STK Push callbacks.
 * Executes atomic `TransactWriteItems` keyed on `IDEM#MPESA#<MpesaReceiptNumber>`
 * so duplicate callbacks or concurrent reconciler ticks never double-credit points.
 */
export function createMpesaConsumerHandler(deps: MpesaConsumerDeps = {}) {
  const store = deps.store ?? new AwsDynamoStore();
  const configProvider = deps.configProvider ?? new SsmConfigProvider();
  const nowFn = deps.now ?? (() => new Date());
  const uuidFn = deps.uuid ?? randomUUID;

  return async function mpesaConsumerHandler(event: SQSEvent): Promise<SQSBatchResponse> {
    const cfg = await configProvider.getConfig();
    const failures: SQSBatchResponse['batchItemFailures'] = [];

    for (const record of event.Records) {
      try {
        const parsed = parseDarajaCallbackPayload(JSON.parse(record.body));
        const stkLock = await store.getItem<IdemLockItem>(Keys.idemLock(parsed.checkoutRequestId));
        if (!stkLock) {
          console.warn(`No STK lock found for CheckoutRequestID=${parsed.checkoutRequestId}; ignoring`);
          continue;
        }

        const nowIso = nowFn().toISOString();

        if (parsed.resultCode !== 0) {
          // User cancelled or M-Pesa failed — mark PENDING lock as FAILED (idempotent)
          await store.updateItem({
            key: Keys.idemLock(parsed.checkoutRequestId),
            updateExpression:
              'SET #status = :failed, result_desc = :desc, updated_at = :now, GSI1PK = :gsi1pk',
            conditionExpression: '#status = :pending',
            expressionAttributeNames: { '#status': 'status' },
            expressionAttributeValues: {
              ':failed': 'FAILED',
              ':pending': 'PENDING',
              ':desc': parsed.resultDesc || `Daraja ResultCode ${parsed.resultCode}`,
              ':now': nowIso,
              ':gsi1pk': Keys.stkStatusGsi('FAILED'),
            },
          }).catch(() => null);
          continue;
        }

        const receipt = parsed.mpesaReceiptNumber?.trim();
        const amountKes = parsed.amountKes ?? stkLock.amount_kes;
        if (!receipt || !Number.isFinite(amountKes) || amountKes <= 0) {
          throw new Error(`Successful Daraja callback missing MpesaReceiptNumber or positive Amount`);
        }

        const pointsToCredit = Math.round(amountKes * cfg.kesToPointsRate);
        const res = await atomicCreditMpesaTopUp(store, {
          memberId: stkLock.member_id,
          mpesaReceipt: receipt,
          checkoutRequestId: parsed.checkoutRequestId,
          amountKes,
          pointsToCredit,
          txnId: uuidFn(),
          nowIso,
        });

        if (res.alreadyProcessed) {
          console.info(`Idempotent skip: M-Pesa receipt ${receipt} already credited`);
        }
      } catch (err) {
        console.error(`Failed processing SQS record ${record.messageId}:`, err);
        failures.push({ itemIdentifier: record.messageId });
      }
    }

    return { batchItemFailures: failures };
  };
}

export const handler = createMpesaConsumerHandler();
