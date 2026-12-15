import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
  type TransactWriteCommandInput,
} from '@aws-sdk/lib-dynamodb';
import type { MemberCardChipType } from './ntag21x.ts';

// ── Single-Table Key Builders (`MembersProgramTable`) ────────────────────────
export const Keys = {
  memberProfile: (memberId: string) => ({ PK: `MEMBER#${memberId}`, SK: 'PROFILE' as const }),
  cardMeta: (cardUid: string) => ({ PK: `CARD#${cardUid}`, SK: 'META' as const }),
  ledgerTxn: (memberId: string, isoTs: string, txnId: string) => ({
    PK: `MEMBER#${memberId}`,
    SK: `TXN#${isoTs}#${txnId}`,
  }),
  idemLock: (key: string) => ({ PK: `IDEM#${key}`, SK: 'LOCK' as const }),
  quote: (quoteId: string) => ({ PK: `QUOTE#${quoteId}`, SK: 'META' as const }),
  phoneGsi: (phone: string) => `PHONE#${phone}`,
  memberCardsGsi: (memberId: string) => `MEMBER#${memberId}`,
  stkStatusGsi: (status: 'PENDING' | 'COMPLETED' | 'FAILED') => `STK_STATUS#${status}`,
};

// ── Stored Single-Table Entity Shapes ────────────────────────────────────────
export interface MemberProfileItem {
  PK: string;
  SK: 'PROFILE';
  entity_type: 'MEMBER_PROFILE';
  member_id: string;
  phone: string;
  name: string;
  status: 'ACTIVE' | 'FROZEN';
  points_balance: number;
  pin_hash?: string;
  always_require_pin?: boolean;
  failed_pin_attempts?: number;
  created_at: string;
  updated_at: string;
  GSI1PK: string; // PHONE#<phone>
  GSI1SK: string; // MEMBER#<member_id>
}

export interface CardMetaItem {
  PK: string;
  SK: 'META';
  entity_type: 'CARD_META';
  card_uid: string;
  member_id: string;
  chip_type: MemberCardChipType;
  status: 'ACTIVE' | 'REVOKED';
  /** Key version identifier used to derive the per-card HMAC-SHA256 binding / Block 4 token. */
  key_id: string;
  /** SHA-256 hex digest of the verified 16-byte Sector 1 Block 4 token for MIFARE Classic 1K cards. */
  block4_token_hash?: string;
  /** Monotonic 24-bit NTAG 21x anti-replay counter (or server tap count for MIFARE Classic 1K). */
  last_ctr: number;
  originality_sig_hex?: string;
  label?: string;
  replay_attempts?: number;
  last_anomaly_at?: string;
  provisioned_at: string;
  revoked_at?: string;
  revoked_reason?: string;
  GSI1PK: string; // MEMBER#<member_id>
  GSI1SK: string; // CARD#<card_uid>
}

export interface LedgerTxnItem {
  PK: string;
  SK: string; // TXN#<iso_ts>#<txn_id>
  entity_type: 'LEDGER_TXN';
  txn_id: string;
  member_id: string;
  timestamp: string;
  type: 'TOPUP' | 'REDEMPTION' | 'REVERSAL';
  points_delta: number;
  kes_equivalent: number;
  pos_order_id?: string;
  mpesa_receipt?: string;
  receipt_ref?: string;
  idempotency_key: string;
  notes?: string;
}

export interface IdemLockItem {
  PK: string; // IDEM#<key>
  SK: 'LOCK';
  entity_type: 'IDEM_LOCK';
  idempotency_key: string;
  status: 'PENDING' | 'COMPLETED' | 'FAILED';
  checkout_request_id?: string;
  member_id: string;
  amount_kes: number;
  phone?: string;
  mpesa_receipt?: string;
  receipt_ref?: string;
  result_desc?: string;
  created_at: string;
  updated_at: string;
  ttl: number;
  GSI1PK?: string; // STK_STATUS#PENDING | COMPLETED | FAILED
  GSI1SK?: string; // <created_at>#<checkout_request_id>
}

export interface PosQuoteItem {
  PK: string; // QUOTE#<quote_id>
  SK: 'META';
  entity_type: 'POS_QUOTE';
  quote_id: string;
  pos_order_id: string;
  regular_total_kes: number;
  member_total_kes: number;
  discount_applied_kes: number;
  points_required: number;
  created_by: string;
  created_at: string;
  expires_at: string;
  ttl: number;
}

/**
 * Minimal storage port mirroring AWS DynamoDB DocumentClient operations.
 * Production uses `AwsDynamoStore`; Phase 5 E2E tests plug in `InMemoryDynamoTransactStore`
 * enforcing every single ConditionExpression & atomic rollback!
 */
export interface DynamoStore {
  getItem<T>(key: { PK: string; SK: string }): Promise<T | null>;
  putItem(item: Record<string, unknown>, conditionExpression?: string): Promise<void>;
  updateItem(params: {
    key: { PK: string; SK: string };
    updateExpression: string;
    conditionExpression?: string;
    expressionAttributeNames?: Record<string, string>;
    expressionAttributeValues?: Record<string, unknown>;
  }): Promise<Record<string, unknown> | null>;
  queryByPkPrefix<T>(pk: string, skPrefix: string, options?: { scanForward?: boolean; limit?: number }): Promise<T[]>;
  queryGsi1<T>(gsi1Pk: string, options?: { skPrefix?: string; skLt?: string; limit?: number }): Promise<T[]>;
  transactWrite(items: NonNullable<TransactWriteCommandInput['TransactItems']>): Promise<void>;
}

export class TransactionCanceledError extends Error {
  readonly reasons: Array<{ Code?: string; Message?: string }>;
  constructor(message: string, reasons: Array<{ Code?: string; Message?: string }> = []) {
    super(message);
    this.name = 'TransactionCanceledException';
    this.reasons = reasons;
  }
}

export class ConditionalCheckFailedError extends Error {
  constructor(message = 'ConditionalCheckFailedException') {
    super(message);
    this.name = 'ConditionalCheckFailedException';
  }
}

export class AwsDynamoStore implements DynamoStore {
  private readonly doc: DynamoDBDocumentClient;
  private readonly tableName: string;

  constructor(
    tableName = process.env.TABLE_NAME ?? 'smeazy-members-program-prod',
    client = new DynamoDBClient({}),
  ) {
    this.tableName = tableName;
    this.doc = DynamoDBDocumentClient.from(client, {
      marshallOptions: { removeUndefinedValues: true },
    });
  }

  async getItem<T>(key: { PK: string; SK: string }): Promise<T | null> {
    const resp = await this.doc.send(new GetCommand({ TableName: this.tableName, Key: key }));
    return (resp.Item as T | undefined) ?? null;
  }

  async putItem(item: Record<string, unknown>, conditionExpression?: string): Promise<void> {
    try {
      await this.doc.send(
        new PutCommand({
          TableName: this.tableName,
          Item: item,
          ConditionExpression: conditionExpression,
        }),
      );
    } catch (err: unknown) {
      if ((err as { name?: string })?.name === 'ConditionalCheckFailedException') {
        throw new ConditionalCheckFailedError();
      }
      throw err;
    }
  }

  async updateItem(params: {
    key: { PK: string; SK: string };
    updateExpression: string;
    conditionExpression?: string;
    expressionAttributeNames?: Record<string, string>;
    expressionAttributeValues?: Record<string, unknown>;
  }): Promise<Record<string, unknown> | null> {
    try {
      const resp = await this.doc.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: params.key,
          UpdateExpression: params.updateExpression,
          ConditionExpression: params.conditionExpression,
          ExpressionAttributeNames: params.expressionAttributeNames,
          ExpressionAttributeValues: params.expressionAttributeValues,
          ReturnValues: 'ALL_NEW',
        }),
      );
      return (resp.Attributes as Record<string, unknown> | undefined) ?? null;
    } catch (err: unknown) {
      if ((err as { name?: string })?.name === 'ConditionalCheckFailedException') {
        throw new ConditionalCheckFailedError();
      }
      throw err;
    }
  }

  async queryByPkPrefix<T>(
    pk: string,
    skPrefix: string,
    options?: { scanForward?: boolean; limit?: number },
  ): Promise<T[]> {
    const resp = await this.doc.send(
      new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)',
        ExpressionAttributeValues: { ':pk': pk, ':sk': skPrefix },
        ScanIndexForward: options?.scanForward ?? false,
        Limit: options?.limit,
      }),
    );
    return (resp.Items as T[] | undefined) ?? [];
  }

  async queryGsi1<T>(
    gsi1Pk: string,
    options?: { skPrefix?: string; skLt?: string; limit?: number },
  ): Promise<T[]> {
    let keyCond = 'GSI1PK = :pk';
    const values: Record<string, unknown> = { ':pk': gsi1Pk };
    if (options?.skPrefix) {
      keyCond += ' AND begins_with(GSI1SK, :sk)';
      values[':sk'] = options.skPrefix;
    } else if (options?.skLt) {
      keyCond += ' AND GSI1SK < :sk';
      values[':sk'] = options.skLt;
    }
    const resp = await this.doc.send(
      new QueryCommand({
        TableName: this.tableName,
        IndexName: 'GSI1',
        KeyConditionExpression: keyCond,
        ExpressionAttributeValues: values,
        Limit: options?.limit,
      }),
    );
    return (resp.Items as T[] | undefined) ?? [];
  }

  async transactWrite(
    items: NonNullable<TransactWriteCommandInput['TransactItems']>,
  ): Promise<void> {
    const scoped = items.map((entry) => {
      if (entry.Put) return { Put: { ...entry.Put, TableName: this.tableName } };
      if (entry.Update) return { Update: { ...entry.Update, TableName: this.tableName } };
      if (entry.Delete) return { Delete: { ...entry.Delete, TableName: this.tableName } };
      if (entry.ConditionCheck) {
        return { ConditionCheck: { ...entry.ConditionCheck, TableName: this.tableName } };
      }
      return entry;
    });
    try {
      await this.doc.send(new TransactWriteCommand({ TransactItems: scoped }));
    } catch (err: unknown) {
      const typed = err as {
        name?: string;
        message?: string;
        CancellationReasons?: Array<{ Code?: string; Message?: string }>;
      };
      if (typed?.name === 'TransactionCanceledException') {
        throw new TransactionCanceledError(
          typed.message ?? 'DynamoDB transaction canceled',
          typed.CancellationReasons ?? [],
        );
      }
      throw err;
    }
  }
}

// ── Atomic Mutation Helpers (Spec Section 2 — Single TransactWriteItems) ─────

/**
 * Atomically credit a member wallet from a confirmed M-Pesa receipt inside a single
 * `TransactWriteItems` call:
 * 1. Put `IDEM#MPESA#<receipt>` with `attribute_not_exists(PK)` (prevents duplicate credit).
 * 2. Update `MEMBER#<member_id> PROFILE`: increment `points_balance`.
 * 3. Put immutable `TXN#<iso>#<txnId>` ledger record.
 * 4. Optionally update `IDEM#<checkoutRequestId> LOCK` status to `COMPLETED`.
 */
export async function atomicCreditMpesaTopUp(
  store: DynamoStore,
  params: {
    memberId: string;
    mpesaReceipt: string;
    checkoutRequestId?: string;
    amountKes: number;
    pointsToCredit: number;
    txnId: string;
    nowIso: string;
  },
): Promise<{ alreadyProcessed: boolean }> {
  const ttl = Math.floor(Date.now() / 1000) + 90 * 24 * 3600;
  const idemKey = `MPESA#${params.mpesaReceipt}`;

  const transactItems: NonNullable<TransactWriteCommandInput['TransactItems']> = [
    {
      Put: {
        TableName: '',
        Item: {
          ...Keys.idemLock(idemKey),
          entity_type: 'IDEM_LOCK',
          idempotency_key: idemKey,
          status: 'COMPLETED',
          checkout_request_id: params.checkoutRequestId,
          member_id: params.memberId,
          amount_kes: params.amountKes,
          mpesa_receipt: params.mpesaReceipt,
          created_at: params.nowIso,
          updated_at: params.nowIso,
          ttl,
        },
        ConditionExpression: 'attribute_not_exists(PK)',
      },
    },
    {
      Update: {
        TableName: '',
        Key: Keys.memberProfile(params.memberId),
        UpdateExpression: 'ADD points_balance :pts SET updated_at = :now',
        ConditionExpression: 'attribute_exists(PK)',
        ExpressionAttributeValues: {
          ':pts': params.pointsToCredit,
          ':now': params.nowIso,
        },
      },
    },
    {
      Put: {
        TableName: '',
        Item: {
          ...Keys.ledgerTxn(params.memberId, params.nowIso, params.txnId),
          entity_type: 'LEDGER_TXN',
          txn_id: params.txnId,
          member_id: params.memberId,
          timestamp: params.nowIso,
          type: 'TOPUP',
          points_delta: params.pointsToCredit,
          kes_equivalent: params.amountKes,
          mpesa_receipt: params.mpesaReceipt,
          idempotency_key: idemKey,
        },
        ConditionExpression: 'attribute_not_exists(PK)',
      },
    },
  ];

  if (params.checkoutRequestId) {
    transactItems.push({
      Update: {
        TableName: '',
        Key: Keys.idemLock(params.checkoutRequestId),
        UpdateExpression:
          'SET #status = :completed, mpesa_receipt = :rcpt, updated_at = :now, GSI1PK = :gsi1pk',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: {
          ':completed': 'COMPLETED',
          ':rcpt': params.mpesaReceipt,
          ':now': params.nowIso,
          ':gsi1pk': Keys.stkStatusGsi('COMPLETED'),
        },
      },
    });
  }

  try {
    await store.transactWrite(transactItems);
    return { alreadyProcessed: false };
  } catch (err) {
    if (err instanceof TransactionCanceledError) {
      if (err.reasons[0]?.Code === 'ConditionalCheckFailed') {
        return { alreadyProcessed: true };
      }
    }
    throw err;
  }
}

/**
 * Atomically redeem points for an NTAG 21x card tap inside a single `TransactWriteItems` call:
 * 1. Put `IDEM#<idempotency_key>` with `attribute_not_exists(PK)`.
 * 2. Update `MEMBER#<member_id> PROFILE`: `ConditionExpression: #status = :active AND points_balance >= :cost`.
 * 3. Update `CARD#<card_uid> META`: `ConditionExpression: #status = :active AND last_ctr < :new_ctr`.
 * 4. Put immutable `TXN#<iso>#<txnId>` ledger record.
 */
export async function atomicRedeemNtag21xPoints(
  store: DynamoStore,
  params: {
    idempotencyKey: string;
    memberId: string;
    cardUid: string;
    newCounter: number;
    chipType?: MemberCardChipType;
    pointsCost: number;
    kesEquivalent: number;
    posOrderId: string;
    receiptRef: string;
    txnId: string;
    nowIso: string;
  },
): Promise<void> {
  const ttl = Math.floor(Date.now() / 1000) + 90 * 24 * 3600;
  const isMifare = params.chipType === 'MIFARE_CLASSIC_1K';
  const cardUpdateItem: NonNullable<TransactWriteCommandInput['TransactItems']>[number] = isMifare
    ? {
        Update: {
          TableName: '',
          Key: Keys.cardMeta(params.cardUid),
          UpdateExpression: 'ADD last_ctr :one SET updated_at = :now',
          ConditionExpression: '#status = :active',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: {
            ':active': 'ACTIVE',
            ':one': 1,
            ':now': params.nowIso,
          },
        },
      }
    : {
        Update: {
          TableName: '',
          Key: Keys.cardMeta(params.cardUid),
          UpdateExpression: 'SET last_ctr = :new_ctr, updated_at = :now',
          ConditionExpression: '#status = :active AND last_ctr < :new_ctr',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: {
            ':active': 'ACTIVE',
            ':new_ctr': params.newCounter,
            ':now': params.nowIso,
          },
        },
      };

  const transactItems: NonNullable<TransactWriteCommandInput['TransactItems']> = [
    {
      Put: {
        TableName: '',
        Item: {
          ...Keys.idemLock(params.idempotencyKey),
          entity_type: 'IDEM_LOCK',
          idempotency_key: params.idempotencyKey,
          status: 'COMPLETED',
          member_id: params.memberId,
          amount_kes: params.kesEquivalent,
          receipt_ref: params.receiptRef,
          created_at: params.nowIso,
          updated_at: params.nowIso,
          ttl,
        },
        ConditionExpression: 'attribute_not_exists(PK)',
      },
    },
    {
      Update: {
        TableName: '',
        Key: Keys.memberProfile(params.memberId),
        UpdateExpression: 'SET points_balance = points_balance - :cost, updated_at = :now',
        ConditionExpression: '#status = :active AND points_balance >= :cost',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: {
          ':active': 'ACTIVE',
          ':cost': params.pointsCost,
          ':now': params.nowIso,
        },
      },
    },
    cardUpdateItem,
    {
      Put: {
        TableName: '',
        Item: {
          ...Keys.ledgerTxn(params.memberId, params.nowIso, params.txnId),
          entity_type: 'LEDGER_TXN',
          txn_id: params.txnId,
          member_id: params.memberId,
          timestamp: params.nowIso,
          type: 'REDEMPTION',
          points_delta: -params.pointsCost,
          kes_equivalent: params.kesEquivalent,
          pos_order_id: params.posOrderId,
          receipt_ref: params.receiptRef,
          idempotency_key: params.idempotencyKey,
        },
        ConditionExpression: 'attribute_not_exists(PK)',
      },
    },
  ];

  await store.transactWrite(transactItems);
}
