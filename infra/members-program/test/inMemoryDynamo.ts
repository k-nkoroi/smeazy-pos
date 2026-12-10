import type { TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import {
  ConditionalCheckFailedError,
  TransactionCanceledError,
  type DynamoStore,
} from '../src/lib/dynamo.ts';

type ItemMap = Record<string, unknown>;

function keyOf(key: { PK: string; SK: string }): string {
  return `${key.PK}||${key.SK}`;
}

function deepClone<T>(v: T): T {
  return structuredClone(v);
}

function resolveName(raw: string, names?: Record<string, string>): string {
  return names?.[raw] ?? raw;
}

function evalCondition(
  expr: string | undefined,
  existing: ItemMap | undefined,
  names?: Record<string, string>,
  values?: Record<string, unknown>,
): boolean {
  if (!expr) return true;
  const clauses = expr.split(/\s+AND\s+/i).map((c) => c.trim());
  for (const clause of clauses) {
    if (/^attribute_not_exists\(([^)]+)\)$/i.test(clause)) {
      if (existing !== undefined) return false;
      continue;
    }
    if (/^attribute_exists\(([^)]+)\)$/i.test(clause)) {
      if (existing === undefined) return false;
      continue;
    }
    const cmp = /^([#\w]+)\s*(=|>=|<=|<|>)\s*(:\w+)$/.exec(clause);
    if (cmp) {
      if (!existing) return false;
      const attr = resolveName(cmp[1], names);
      const op = cmp[2];
      const expected = values?.[cmp[3]];
      const actual = existing[attr];
      if (op === '=' && actual !== expected) return false;
      if (op === '>=' && !(Number(actual) >= Number(expected))) return false;
      if (op === '<=' && !(Number(actual) <= Number(expected))) return false;
      if (op === '<' && !(Number(actual) < Number(expected))) return false;
      if (op === '>' && !(Number(actual) > Number(expected))) return false;
      continue;
    }
    throw new Error(`Unsupported test ConditionExpression clause: ${clause}`);
  }
  return true;
}

function applyUpdateExpression(
  target: ItemMap,
  expr: string,
  names?: Record<string, string>,
  values?: Record<string, unknown>,
): void {
  // Split SET and ADD sections (supports "ADD a :x SET b = :y" or "SET ... ADD ...")
  const setMatch = /\bSET\s+(.+?)(?=\s+\bADD\b|$)/i.exec(expr);
  const addMatch = /\bADD\s+(.+?)(?=\s+\bSET\b|$)/i.exec(expr);

  if (addMatch) {
    for (const part of addMatch[1].split(',').map((s) => s.trim()).filter(Boolean)) {
      const m = /^([#\w]+)\s+(:\w+)$/.exec(part);
      if (!m) throw new Error(`Unsupported ADD clause: ${part}`);
      const attr = resolveName(m[1], names);
      const delta = Number(values?.[m[2]] ?? 0);
      target[attr] = Number(target[attr] ?? 0) + delta;
    }
  }

  if (setMatch) {
    for (const part of setMatch[1].split(',').map((s) => s.trim()).filter(Boolean)) {
      const arith = /^([#\w]+)\s*=\s*([#\w]+)\s*([+-])\s*(:\w+)$/.exec(part);
      if (arith) {
        const dest = resolveName(arith[1], names);
        const src = resolveName(arith[2], names);
        const op = arith[3];
        const operand = Number(values?.[arith[4]] ?? 0);
        target[dest] = op === '+' ? Number(target[src] ?? 0) + operand : Number(target[src] ?? 0) - operand;
        continue;
      }
      const assign = /^([#\w]+)\s*=\s*(:\w+)$/.exec(part);
      if (assign) {
        const dest = resolveName(assign[1], names);
        target[dest] = deepClone(values?.[assign[2]]);
        continue;
      }
      throw new Error(`Unsupported SET clause: ${part}`);
    }
  }
}

/**
 * Full atomic single-table DynamoDB simulator for Phase 5 E2E verification.
 * Evaluates ConditionExpressions and performs all-or-nothing rollback on TransactWriteItems!
 */
export class InMemoryDynamoTransactStore implements DynamoStore {
  private items = new Map<string, ItemMap>();

  async getItem<T>(key: { PK: string; SK: string }): Promise<T | null> {
    const found = this.items.get(keyOf(key));
    return found ? (deepClone(found) as T) : null;
  }

  async putItem(item: Record<string, unknown>, conditionExpression?: string): Promise<void> {
    const k = keyOf({ PK: String(item.PK), SK: String(item.SK) });
    const existing = this.items.get(k);
    if (!evalCondition(conditionExpression, existing)) {
      throw new ConditionalCheckFailedError();
    }
    this.items.set(k, deepClone(item));
  }

  async updateItem(params: {
    key: { PK: string; SK: string };
    updateExpression: string;
    conditionExpression?: string;
    expressionAttributeNames?: Record<string, string>;
    expressionAttributeValues?: Record<string, unknown>;
  }): Promise<Record<string, unknown> | null> {
    const k = keyOf(params.key);
    const existing = this.items.get(k);
    if (
      !evalCondition(
        params.conditionExpression,
        existing,
        params.expressionAttributeNames,
        params.expressionAttributeValues,
      )
    ) {
      throw new ConditionalCheckFailedError();
    }
    const next: ItemMap = existing ? deepClone(existing) : { PK: params.key.PK, SK: params.key.SK };
    applyUpdateExpression(
      next,
      params.updateExpression,
      params.expressionAttributeNames,
      params.expressionAttributeValues,
    );
    this.items.set(k, next);
    return deepClone(next);
  }

  async queryByPkPrefix<T>(
    pk: string,
    skPrefix: string,
    options?: { scanForward?: boolean; limit?: number },
  ): Promise<T[]> {
    const matches = Array.from(this.items.values())
      .filter((it) => it.PK === pk && String(it.SK).startsWith(skPrefix))
      .sort((a, b) => String(a.SK).localeCompare(String(b.SK)));
    if (options?.scanForward === false) matches.reverse();
    const limited = options?.limit ? matches.slice(0, options.limit) : matches;
    return limited.map((it) => deepClone(it) as T);
  }

  async queryGsi1<T>(
    gsi1Pk: string,
    options?: { skPrefix?: string; skLt?: string; limit?: number },
  ): Promise<T[]> {
    const matches = Array.from(this.items.values())
      .filter((it) => {
        if (it.GSI1PK !== gsi1Pk) return false;
        const sk = String(it.GSI1SK ?? '');
        if (options?.skPrefix && !sk.startsWith(options.skPrefix)) return false;
        if (options?.skLt && !(sk < options.skLt)) return false;
        return true;
      })
      .sort((a, b) => String(a.GSI1SK ?? '').localeCompare(String(b.GSI1SK ?? '')));
    const limited = options?.limit ? matches.slice(0, options.limit) : matches;
    return limited.map((it) => deepClone(it) as T);
  }

  async transactWrite(
    txItems: NonNullable<TransactWriteCommandInput['TransactItems']>,
  ): Promise<void> {
    // Stage on a cloned snapshot so any failure rolls back 100% atomically!
    const staged = new Map<string, ItemMap>();
    for (const [k, v] of this.items.entries()) staged.set(k, deepClone(v));

    const reasons: Array<{ Code?: string; Message?: string }> = [];
    let failed = false;

    for (const op of txItems) {
      if (op.Put) {
        const item = op.Put.Item as ItemMap;
        const k = keyOf({ PK: String(item.PK), SK: String(item.SK) });
        const ok = evalCondition(
          op.Put.ConditionExpression,
          staged.get(k),
          op.Put.ExpressionAttributeNames,
          op.Put.ExpressionAttributeValues,
        );
        if (!ok) {
          failed = true;
          reasons.push({ Code: 'ConditionalCheckFailed' });
        } else {
          staged.set(k, deepClone(item));
          reasons.push({ Code: 'None' });
        }
      } else if (op.Update) {
        const key = op.Update.Key as { PK: string; SK: string };
        const k = keyOf(key);
        const existing = staged.get(k);
        const ok = evalCondition(
          op.Update.ConditionExpression,
          existing,
          op.Update.ExpressionAttributeNames,
          op.Update.ExpressionAttributeValues,
        );
        if (!ok) {
          failed = true;
          reasons.push({ Code: 'ConditionalCheckFailed' });
        } else {
          const next: ItemMap = existing ? deepClone(existing) : { PK: key.PK, SK: key.SK };
          applyUpdateExpression(
            next,
            op.Update.UpdateExpression ?? '',
            op.Update.ExpressionAttributeNames,
            op.Update.ExpressionAttributeValues,
          );
          staged.set(k, next);
          reasons.push({ Code: 'None' });
        }
      } else {
        reasons.push({ Code: 'None' });
      }
    }

    if (failed) {
      throw new TransactionCanceledError('Transaction cancelled due to conditional check failure', reasons);
    }

    this.items = staged;
  }
}
