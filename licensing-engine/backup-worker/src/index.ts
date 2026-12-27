/**
 * SMEazy Digital Solutions — Off-Server Backup & Disaster-Recovery Worker
 * Runtime: Cloudflare Workers + D1 (SQLite) + Optional R2 Bucket
 *
 * Mirrors WordPress `smeazy_*` tables (`smeazy_agreement_versions`, `smeazy_orders`,
 * `smeazy_agreement_acceptances`, `smeazy_licenses` including `activation_date_locked` &
 * backdated beta dates, and `smeazy_license_events`).
 *
 * Security Invariants:
 * - Never stores plaintext license keys or Ed25519 private signing keys.
 * - Verifies `X-Smeazy-Signature = HMAC-SHA256(X-Smeazy-Timestamp + "." + rawBody)`
 *   with a strict 5-minute replay window on every `/sync/*` write.
 * - Protects `/admin/export` behind constant-time `Authorization: Bearer <ADMIN_READ_TOKEN>`.
 */

export interface Env {
  DB: D1Database;
  SNAPSHOT_BUCKET?: R2Bucket;
  BACKUP_HMAC_SECRET: string;
  ADMIN_READ_TOKEN: string;
  ALERT_WEBHOOK_URL?: string;
  SNAPSHOT_MAX_AGE_HOURS?: string;
}

const MAX_SKEW_SECS = 300; // 5-minute replay protection window

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

function timingSafeEqualHex(a: string, b: string): boolean {
  const aa = a.trim().toLowerCase();
  const bb = b.trim().toLowerCase();
  if (aa.length !== bb.length || aa.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < aa.length; i++) {
    diff |= aa.charCodeAt(i) ^ bb.charCodeAt(i);
  }
  return diff === 0;
}

export async function signBackupPayload(
  timestamp: string,
  rawBody: string,
  secret: string,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sigBuf = await crypto.subtle.sign(
    'HMAC',
    key,
    new TextEncoder().encode(`${timestamp}.${rawBody}`),
  );
  return Array.from(new Uint8Array(sigBuf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function verifyBackupSignature(
  timestamp: string | null,
  signature: string | null,
  rawBody: string,
  secret: string,
  nowSecs = Math.floor(Date.now() / 1000),
): Promise<{ ok: boolean; reason?: string }> {
  if (!timestamp || !signature || !/^\d+$/.test(timestamp)) {
    return { ok: false, reason: 'Missing or invalid X-Smeazy-Timestamp / X-Smeazy-Signature' };
  }
  const ts = Number.parseInt(timestamp, 10);
  if (Math.abs(nowSecs - ts) > MAX_SKEW_SECS) {
    return { ok: false, reason: 'Timestamp outside 5-minute replay window' };
  }
  const expected = await signBackupPayload(timestamp, rawBody, secret);
  if (!timingSafeEqualHex(expected, signature)) {
    return { ok: false, reason: 'Invalid HMAC-SHA256 signature' };
  }
  return { ok: true };
}

const tableColumnsCache = new Map<string, Set<string>>();

async function getTableColumns(db: D1Database, table: string): Promise<Set<string>> {
  const cached = tableColumnsCache.get(table);
  if (cached) return cached;
  const info = await db.prepare(`PRAGMA table_info(${table})`).all<{ name: string }>();
  const cols = new Set((info.results ?? []).map((r) => String(r.name)));
  if (cols.size > 0) {
    tableColumnsCache.set(table, cols);
  }
  return cols;
}

async function upsertRecord(db: D1Database, table: string, row: Record<string, unknown> | undefined): Promise<void> {
  if (!row || typeof row !== 'object') return;
  const cols = Object.keys(row).filter((k) => /^[a-z_][a-z0-9_]*$/i.test(k));
  if (cols.length === 0) return;

  // Never allow plaintext license keys or private signing keys into Cloudflare;
  // also filter to existing D1 table columns so additive WordPress columns never fail older D1 schemas.
  const existingCols = await getTableColumns(db, table);
  const safeCols = cols.filter(
    (c) =>
      c !== 'license_key' &&
      c !== 'license_key_plain' &&
      c !== 'ed25519_secret_b64' &&
      (existingCols.size === 0 || existingCols.has(c)),
  );
  if (safeCols.length === 0) return;
  const placeholders = safeCols.map(() => '?').join(', ');
  const values = safeCols.map((c) => {
    const v = row[c];
    return v === undefined ? null : v;
  });

  await db
    .prepare(`INSERT OR REPLACE INTO ${table} (${safeCols.join(', ')}) VALUES (${placeholders})`)
    .bind(...values)
    .run();
}

async function handleSyncEvent(req: Request, env: Env): Promise<Response> {
  const rawBody = await req.text();
  const check = await verifyBackupSignature(
    req.headers.get('X-Smeazy-Timestamp'),
    req.headers.get('X-Smeazy-Signature'),
    rawBody,
    env.BACKUP_HMAC_SECRET,
  );
  if (!check.ok) {
    return json(401, { error: { code: 'UNAUTHORIZED', message: check.reason } });
  }

  const parsed = JSON.parse(rawBody) as {
    event_id?: string;
    event_type?: string;
    payload?: {
      agreement?: Record<string, unknown>;
      order?: Record<string, unknown>;
      acceptance?: Record<string, unknown>;
      license?: Record<string, unknown>;
      event?: Record<string, unknown>;
    };
  };

  const eventId = String(parsed.event_id ?? '').trim();
  const eventType = String(parsed.event_type ?? 'UNKNOWN').trim();
  if (!eventId) {
    return json(400, { error: { code: 'BAD_REQUEST', message: 'event_id is required' } });
  }

  // Idempotent receipt check
  const existing = await env.DB.prepare('SELECT event_id FROM sync_receipts WHERE event_id = ?')
    .bind(eventId)
    .first();
  if (existing) {
    return json(200, { ok: true, idempotent_replay: true, event_id: eventId });
  }

  const p = parsed.payload ?? {};
  await upsertRecord(env.DB, 'smeazy_agreement_versions', p.agreement);
  await upsertRecord(env.DB, 'smeazy_orders', p.order);
  await upsertRecord(env.DB, 'smeazy_agreement_acceptances', p.acceptance);
  await upsertRecord(env.DB, 'smeazy_licenses', p.license);
  await upsertRecord(env.DB, 'smeazy_license_events', p.event);

  await env.DB.prepare(
    'INSERT OR IGNORE INTO sync_receipts (event_id, event_type, received_at) VALUES (?, ?, ?)',
  )
    .bind(eventId, eventType, new Date().toISOString())
    .run();

  return json(200, { ok: true, idempotent_replay: false, event_id: eventId });
}

async function handleSyncSnapshot(req: Request, env: Env): Promise<Response> {
  const rawBody = await req.text();
  const check = await verifyBackupSignature(
    req.headers.get('X-Smeazy-Timestamp'),
    req.headers.get('X-Smeazy-Signature'),
    rawBody,
    env.BACKUP_HMAC_SECRET,
  );
  if (!check.ok) {
    return json(401, { error: { code: 'UNAUTHORIZED', message: check.reason } });
  }

  const parsed = JSON.parse(rawBody) as {
    snapshot_id?: string;
    created_at?: string;
    payload_sha256?: string;
    byte_size?: number;
    record_counts?: Record<string, number>;
    blob?: string;
  };
  const snapshotId = String(parsed.snapshot_id ?? '').trim();
  const createdAt = String(parsed.created_at ?? new Date().toISOString());
  if (!snapshotId || !parsed.blob) {
    return json(400, { error: { code: 'BAD_REQUEST', message: 'snapshot_id and blob are required' } });
  }

  let storageBackend = 'D1_META_ONLY';
  let r2Key: string | null = null;
  if (env.SNAPSHOT_BUCKET) {
    const ym = createdAt.slice(0, 7);
    r2Key = `snapshots/${ym}/${snapshotId}.json.enc`;
    await env.SNAPSHOT_BUCKET.put(r2Key, parsed.blob, {
      httpMetadata: { contentType: 'application/octet-stream' },
      customMetadata: {
        snapshot_id: snapshotId,
        payload_sha256: String(parsed.payload_sha256 ?? ''),
        created_at: createdAt,
      },
    });
    storageBackend = 'R2';
  }

  await env.DB.prepare(
    `INSERT OR REPLACE INTO snapshot_registry
     (snapshot_id, created_at, payload_sha256, byte_size, storage_backend, r2_object_key, record_counts_json)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      snapshotId,
      createdAt,
      String(parsed.payload_sha256 ?? ''),
      Number(parsed.byte_size ?? parsed.blob.length),
      storageBackend,
      r2Key,
      JSON.stringify(parsed.record_counts ?? {}),
    )
    .run();

  return json(200, {
    ok: true,
    snapshot_id: snapshotId,
    storage_backend: storageBackend,
    r2_object_key: r2Key,
  });
}

async function handleHealth(env: Env): Promise<Response> {
  const lastEvent = await env.DB.prepare(
    'SELECT event_id, event_type, received_at FROM sync_receipts ORDER BY received_at DESC LIMIT 1',
  ).first();
  const lastSnap = await env.DB.prepare(
    'SELECT snapshot_id, created_at, storage_backend, byte_size, record_counts_json FROM snapshot_registry ORDER BY created_at DESC LIMIT 1',
  ).first();
  const licCount = await env.DB.prepare('SELECT COUNT(*) AS cnt FROM smeazy_licenses').first<{ cnt: number }>();

  return json(200, {
    ok: true,
    mirrored_licenses: licCount?.cnt ?? 0,
    r2_enabled: Boolean(env.SNAPSHOT_BUCKET),
    last_event: lastEvent ?? null,
    last_snapshot: lastSnap ?? null,
    server_time_utc: new Date().toISOString(),
  });
}

async function handleAdminExport(req: Request, env: Env): Promise<Response> {
  const auth = req.headers.get('Authorization') ?? '';
  const token = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
  if (!token || !timingSafeEqualHex(token, env.ADMIN_READ_TOKEN)) {
    return json(401, { error: { code: 'UNAUTHORIZED', message: 'Valid ADMIN_READ_TOKEN bearer token required' } });
  }

  const tables = [
    'smeazy_agreement_versions',
    'smeazy_orders',
    'smeazy_agreement_acceptances',
    'smeazy_licenses',
    'smeazy_license_events',
    'snapshot_registry',
  ];
  const dump: Record<string, unknown[]> = {};
  for (const t of tables) {
    const res = await env.DB.prepare(`SELECT * FROM ${t}`).all();
    dump[t] = res.results ?? [];
  }

  return json(200, {
    exported_at: new Date().toISOString(),
    source: 'cloudflare-d1-backup-mirror',
    tables: dump,
  });
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const method = req.method.toUpperCase();

    try {
      if (method === 'GET' && path === '/sync/health') {
        return await handleHealth(env);
      }
      if (method === 'POST' && path === '/sync/event') {
        return await handleSyncEvent(req, env);
      }
      if (method === 'POST' && path === '/sync/snapshot') {
        return await handleSyncSnapshot(req, env);
      }
      if (method === 'GET' && path === '/admin/export') {
        return await handleAdminExport(req, env);
      }
      return json(404, { error: { code: 'NOT_FOUND', message: `Unknown route ${method} ${path}` } });
    } catch (err) {
      return json(500, {
        error: {
          code: 'INTERNAL_ERROR',
          message: err instanceof Error ? err.message : 'Unexpected backup worker error',
        },
      });
    }
  },

  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    const maxAgeHours = Number.parseInt(env.SNAPSHOT_MAX_AGE_HOURS ?? '36', 10) || 36;
    const lastSnap = await env.DB.prepare(
      'SELECT snapshot_id, created_at FROM snapshot_registry ORDER BY created_at DESC LIMIT 1',
    ).first<{ snapshot_id: string; created_at: string }>();

    const ageHours = lastSnap?.created_at
      ? (Date.now() - Date.parse(lastSnap.created_at)) / 3_600_000
      : Number.POSITIVE_INFINITY;

    if (ageHours > maxAgeHours && env.ALERT_WEBHOOK_URL) {
      await fetch(env.ALERT_WEBHOOK_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          service: 'smeazy-license-backup',
          severity: 'WARNING',
          message: `SMEazy Licensing nightly backup snapshot is stale (${Number.isFinite(ageHours) ? ageHours.toFixed(1) + 'h' : 'never received'} > ${maxAgeHours}h threshold). Check HostAfrica cPanel cron!`,
          last_snapshot: lastSnap ?? null,
          checked_at: new Date().toISOString(),
        }),
      }).catch(() => {});
    }
  },
};
