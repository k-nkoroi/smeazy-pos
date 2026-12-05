/**
 * Remote Executive Portal — Pull-Only Supabase JSON Snapshot Store (v3.1.2).
 *
 * Designed for Android tablets/phones and remote desktop/web devices that do NOT
 * host a local SQLite database or sidecar server:
 * - Pulls read-only (`GET` only, never pushes/writes) from Supabase PostgREST.
 * - Saves the pulled dataset as a local JSON file (`remote_exec_data.json`) in
 *   Tauri's app_data_dir (with IndexedDB fallback in plain web browsers).
 * - Authenticates Executive & Owner accounts locally against the JSON snapshot
 *   using Argon2 password verification (native Rust via Tauri, or @noble/hashes
 *   in browser). Non-executive operational accounts are denied remote access.
 * - Feeds the Executive Insights dashboard directly from the local JSON file so
 *   switching date ranges & lenses is instant and works even while offline.
 */

import { isTauri, getSupabaseCloudConfig, setSupabaseCloudConfig } from './api'

export const REMOTE_EXEC_AUTO_SYNC_INTERVAL_MS = 2 * 60 * 1000 // 2 minutes (rational interval for remote execs)

export const REMOTE_EXEC_TABLES = [
  'tenants',
  'users',
  'user_profiles',
  'user_roles',
  'businesses',
  'staff_records',
  'staff_roles',
  'business_settings',
  'product_categories',
  'inventory_items',
  'inventory_batches',
  'inventory_movements',
  'pos_orders',
  'pos_order_items',
  'payment_records',
  'refund_requests',
  'table_service_requests',
] as const

export type RemoteExecTableName = (typeof REMOTE_EXEC_TABLES)[number]

export interface RemoteExecBusiness {
  id: string
  tenant_id: string
  name: string
  industry_package: string
  logo_url?: string | null
}

export interface RemoteExecSnapshot {
  schemaVersion: 1
  syncedAt: string
  supabaseUrl: string
  business: RemoteExecBusiness
  tables: Record<RemoteExecTableName, any[]>
  rowCounts: Record<string, number>
  totalRows: number
}

export interface PullRemoteExecResult {
  snapshot: RemoteExecSnapshot
  tablesSynced: number
  totalRows: number
  errors: string[]
  savedPath?: string
}

const META_KEY = 'smeazy-remote-exec-meta'
const IDB_NAME = 'smeazy_remote_exec_store'
const IDB_STORE = 'snapshots'
const IDB_KEY = 'latest'

// In-memory cache of the loaded JSON snapshot so date/lens switching is instant.
let cachedSnapshot: RemoteExecSnapshot | null = null

export interface RemoteExecMeta {
  syncedAt: string
  supabaseUrl: string
  businessName: string
  totalRows: number
  savedPath?: string
}

export function getRemoteExecMeta(): RemoteExecMeta | null {
  try {
    const raw = localStorage.getItem(META_KEY)
    return raw ? (JSON.parse(raw) as RemoteExecMeta) : null
  } catch {
    return null
  }
}

function setRemoteExecMeta(meta: RemoteExecMeta | null) {
  try {
    if (meta) localStorage.setItem(META_KEY, JSON.stringify(meta))
    else localStorage.removeItem(META_KEY)
  } catch { /* storage unavailable */ }
}

export function isRemoteExecConfigured(): boolean {
  const cfg = getSupabaseCloudConfig()
  return !!(cfg?.enabled && cfg.url && cfg.key)
}

function normalizeUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '')
}

// ── IndexedDB fallback for plain browser environments (avoids 5MB localStorage cap) ──
function openIdb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, 1)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        db.createObjectStore(IDB_STORE)
      }
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

async function idbSet(value: string): Promise<void> {
  const db = await openIdb()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, 'readwrite')
    tx.objectStore(IDB_STORE).put(value, IDB_KEY)
    tx.oncomplete = () => { db.close(); resolve() }
    tx.onerror = () => { db.close(); reject(tx.error) }
  })
}

async function idbGet(): Promise<string | null> {
  const db = await openIdb()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, 'readonly')
    const req = tx.objectStore(IDB_STORE).get(IDB_KEY)
    req.onsuccess = () => { db.close(); resolve(typeof req.result === 'string' ? req.result : null) }
    req.onerror = () => { db.close(); reject(req.error) }
  })
}

async function idbDelete(): Promise<void> {
  const db = await openIdb()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, 'readwrite')
    tx.objectStore(IDB_STORE).delete(IDB_KEY)
    tx.oncomplete = () => { db.close(); resolve() }
    tx.onerror = () => { db.close(); reject(tx.error) }
  })
}

// ── Local JSON File Storage (Tauri native JSON file on Windows/Android, IDB on Web) ──

export async function saveRemoteExecSnapshot(snapshot: RemoteExecSnapshot): Promise<string | undefined> {
  cachedSnapshot = snapshot
  const json = JSON.stringify(snapshot)
  let savedPath: string | undefined

  if (isTauri) {
    const { invoke } = await import('@tauri-apps/api/core')
    savedPath = await invoke<string>('save_remote_exec_json', { json })
  } else {
    try {
      await idbSet(json)
      savedPath = 'browser://indexeddb/remote_exec_data.json'
    } catch {
      localStorage.setItem('smeazy-remote-exec-json-fallback', json)
      savedPath = 'browser://localStorage/remote_exec_data.json'
    }
  }

  setRemoteExecMeta({
    syncedAt: snapshot.syncedAt,
    supabaseUrl: snapshot.supabaseUrl,
    businessName: snapshot.business.name,
    totalRows: snapshot.totalRows,
    savedPath,
  })
  return savedPath
}

export async function loadRemoteExecSnapshot(forceReload = false): Promise<RemoteExecSnapshot | null> {
  if (cachedSnapshot && !forceReload) return cachedSnapshot

  let raw: string | null = null
  if (isTauri) {
    try {
      const { invoke } = await import('@tauri-apps/api/core')
      raw = await invoke<string | null>('load_remote_exec_json')
    } catch {
      raw = null
    }
  } else {
    try {
      raw = await idbGet()
    } catch {
      raw = null
    }
    if (!raw) {
      try { raw = localStorage.getItem('smeazy-remote-exec-json-fallback') } catch { raw = null }
    }
  }

  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as RemoteExecSnapshot
    if (parsed && parsed.tables && parsed.business) {
      cachedSnapshot = parsed
      return parsed
    }
  } catch {
    return null
  }
  return null
}

export async function clearRemoteExecSnapshot(): Promise<void> {
  cachedSnapshot = null
  setRemoteExecMeta(null)
  setSupabaseCloudConfig(null)
  if (isTauri) {
    try {
      const { invoke } = await import('@tauri-apps/api/core')
      await invoke('delete_remote_exec_json')
    } catch { /* ignore */ }
  } else {
    try { await idbDelete() } catch { /* ignore */ }
    try { localStorage.removeItem('smeazy-remote-exec-json-fallback') } catch { /* ignore */ }
  }
}

// ── Pull-Only Supabase REST Client (strictly GET, zero mutations) ────────────

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs = 20_000): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(url, { ...init, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

/** Lightweight reachability probe to Supabase (read-only GET). */
export async function pingSupabase(rawUrl: string, rawKey: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return false
  const url = normalizeUrl(rawUrl)
  const key = rawKey.trim()
  if (!url || !key) return false
  try {
    const resp = await fetchWithTimeout(
      `${url}/rest/v1/businesses?select=id&limit=1`,
      {
        method: 'GET',
        headers: {
          apikey: key,
          Authorization: `Bearer ${key}`,
        },
      },
      6000,
    )
    return resp.ok
  } catch {
    return false
  }
}

async function pullTableRows(url: string, key: string, table: RemoteExecTableName): Promise<any[]> {
  const rows: any[] = []
  const pageSize = 1000
  let offset = 0

  // Paginate read-only GET requests until a short page is returned
  while (true) {
    const resp = await fetchWithTimeout(
      `${url}/rest/v1/${table}?select=*`,
      {
        method: 'GET',
        headers: {
          apikey: key,
          Authorization: `Bearer ${key}`,
          Range: `${offset}-${offset + pageSize - 1}`,
        },
      },
      25_000,
    )

    if (!resp.ok) {
      const txt = await resp.text().catch(() => '')
      throw new Error(`${table}: HTTP ${resp.status}${txt ? ` — ${txt.slice(0, 160)}` : ''}`)
    }

    const page = await resp.json()
    if (!Array.isArray(page)) {
      throw new Error(`${table}: unexpected response format`)
    }
    rows.push(...page)
    if (page.length < pageSize) break
    offset += pageSize
  }
  return rows
}

/**
 * Pull all executive-relevant tables from Supabase (strictly read-only GET)
 * and persist them as a local JSON file (`remote_exec_data.json`).
 * Never pushes or modifies any data in Supabase.
 */
export async function pullRemoteExecSnapshot(
  rawUrl: string,
  rawKey: string,
): Promise<PullRemoteExecResult> {
  const url = normalizeUrl(rawUrl)
  const key = rawKey.trim()
  if (!url) throw new Error('Supabase Project URL is required')
  if (!key) throw new Error('Supabase Anon Key is required')

  // Step 1: Verify connectivity and schema readiness
  let checkResp: Response
  try {
    checkResp = await fetchWithTimeout(
      `${url}/rest/v1/businesses?select=id,tenant_id,name,industry_package,logo_url,is_archived&limit=10`,
      {
        method: 'GET',
        headers: {
          apikey: key,
          Authorization: `Bearer ${key}`,
        },
      },
      12_000,
    )
  } catch (err: any) {
    throw new Error(
      err?.name === 'AbortError'
        ? 'Timed out connecting to Supabase. Check your internet connection.'
        : 'Cannot reach Supabase. Check your internet connection and Project URL.'
    )
  }

  if (!checkResp.ok) {
    const txt = await checkResp.text().catch(() => '')
    throw new Error(
      `Supabase rejected the connection (HTTP ${checkResp.status}). Verify your URL and Anon Key, and confirm supabase/full_schema.sql is applied.${txt ? ` (${txt.slice(0, 140)})` : ''}`
    )
  }

  const businessesCheck = await checkResp.json().catch(() => [])
  if (!Array.isArray(businessesCheck) || businessesCheck.length === 0) {
    throw new Error(
      'Connected to Supabase, but no business data was found yet. Push from your primary SMEazy POS terminal (Settings → Supabase Cloud Sync) first.'
    )
  }

  // Step 2: Pull tables in parallel batches of 5 (read-only GET)
  const tables = {} as Record<RemoteExecTableName, any[]>
  const rowCounts: Record<string, number> = {}
  const errors: string[] = []
  let tablesSynced = 0
  let totalRows = 0

  const batchSize = 5
  for (let i = 0; i < REMOTE_EXEC_TABLES.length; i += batchSize) {
    const batch = REMOTE_EXEC_TABLES.slice(i, i + batchSize)
    const results = await Promise.allSettled(
      batch.map(async tbl => ({ tbl, rows: await pullTableRows(url, key, tbl) }))
    )
    for (let j = 0; j < results.length; j++) {
      const tbl = batch[j]
      const r = results[j]
      if (r.status === 'fulfilled') {
        tables[tbl] = r.value.rows
        rowCounts[tbl] = r.value.rows.length
        totalRows += r.value.rows.length
        tablesSynced += 1
      } else {
        // Preserve previously cached rows for a table if a non-critical table errored
        tables[tbl] = cachedSnapshot?.tables?.[tbl] ?? []
        rowCounts[tbl] = tables[tbl].length
        errors.push(r.reason?.message ?? `${tbl}: pull failed`)
      }
    }
  }

  // If core auth/business tables failed completely, do not overwrite a good snapshot
  if (errors.length > 0 && (!tables.businesses?.length || !tables.users?.length)) {
    throw new Error(`Failed to sync required data from Supabase: ${errors[0]}`)
  }

  const activeBiz =
    (tables.businesses ?? []).find((b: any) => !b.is_archived || Number(b.is_archived) === 0) ??
    tables.businesses?.[0] ??
    businessesCheck[0]

  const snapshot: RemoteExecSnapshot = {
    schemaVersion: 1,
    syncedAt: new Date().toISOString(),
    supabaseUrl: url,
    business: {
      id: activeBiz.id,
      tenant_id: activeBiz.tenant_id,
      name: activeBiz.name,
      industry_package: activeBiz.industry_package ?? 'hospitality',
      logo_url: activeBiz.logo_url ?? null,
    },
    tables,
    rowCounts,
    totalRows,
  }

  const savedPath = await saveRemoteExecSnapshot(snapshot)

  return {
    snapshot,
    tablesSynced,
    totalRows,
    errors,
    savedPath,
  }
}

// ── Argon2 Verification (Native Rust in Tauri, @noble/hashes fallback in Web) ──

function decodePhcBase64(b64: string): Uint8Array {
  const padded = b64.replace(/-/g, '+').replace(/_/g, '/')
    + '='.repeat((4 - (b64.length % 4)) % 4)
  const bin = atob(padded)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i]
  return diff === 0
}

async function verifyArgon2InBrowser(password: string, phcHash: string): Promise<boolean> {
  // Format: $argon2id$v=19$m=19456,t=2,p=1$<salt>$<hash>
  const parts = phcHash.split('$').filter(Boolean)
  if (parts.length < 4) return false

  const variant = parts[0]
  let idx = 1
  let version = 0x13
  if (parts[idx]?.startsWith('v=')) {
    version = parseInt(parts[idx].slice(2), 10) || 0x13
    idx += 1
  }
  const paramStr = parts[idx]
  const saltB64 = parts[idx + 1]
  const hashB64 = parts[idx + 2]
  if (!paramStr || !saltB64 || !hashB64) return false

  let m = 19456
  let t = 2
  let p = 1
  for (const kv of paramStr.split(',')) {
    const [k, v] = kv.split('=')
    if (k === 'm') m = parseInt(v, 10)
    else if (k === 't') t = parseInt(v, 10)
    else if (k === 'p') p = parseInt(v, 10)
  }

  const salt = decodePhcBase64(saltB64)
  const expected = decodePhcBase64(hashB64)
  const argonMod = await import('@noble/hashes/argon2.js')
  const fn =
    variant === 'argon2id' ? argonMod.argon2idAsync
    : variant === 'argon2i' ? argonMod.argon2iAsync
    : variant === 'argon2d' ? argonMod.argon2dAsync
    : null
  if (!fn) return false

  const derived = await fn(password, salt, { m, t, p, version, dkLen: expected.length })
  return constantTimeEqual(derived, expected)
}

export async function verifyArgon2Hash(password: string, passwordHash: string): Promise<boolean> {
  if (!password || !passwordHash) return false
  if (isTauri) {
    const { invoke } = await import('@tauri-apps/api/core')
    return invoke<boolean>('verify_argon2_password', { password, passwordHash })
  }
  return verifyArgon2InBrowser(password, passwordHash)
}

// ── Executive-Only Local Authentication Against JSON Snapshot ────────────────

const ROLE_RANK: Record<string, number> = {
  admin_staff: 0,
  executive_staff: 1,
  cashier: 2,
  storekeeper: 3,
  operational_staff: 4,
  guest_contractor: 5,
}

function orderRoles(roles: string[]): string[] {
  const unique = Array.from(new Set(roles.filter(Boolean)))
  unique.sort((a, b) => (ROLE_RANK[a] ?? 9) - (ROLE_RANK[b] ?? 9))
  return unique
}

export interface RemoteExecAuthResult {
  token: string
  onboarding_complete: boolean
  isRemoteExec: true
  user: {
    id: string
    username: string
    email: string
    role: string
    roles: string[]
    display_name?: string
  }
  tenant: {
    id: string
    slug: string
    name: string
    plan_tier: string
  }
  business: {
    id: string
    name: string
    industry_package: string
    logo_url?: string
  }
}

export async function authenticateRemoteExec(
  snapshot: RemoteExecSnapshot,
  email: string,
  password: string,
): Promise<RemoteExecAuthResult> {
  const normEmail = email.trim().toLowerCase()
  if (!normEmail || !password) {
    throw new Error('Enter your email and password')
  }

  const users = snapshot.tables.users ?? []
  const userRow = users.find((u: any) => String(u.email ?? '').trim().toLowerCase() === normEmail)
  if (!userRow) {
    throw new Error('Invalid email or password')
  }

  const ok = await verifyArgon2Hash(password, String(userRow.password_hash ?? ''))
  if (!ok) {
    throw new Error('Invalid email or password')
  }

  // Resolve user_roles (active, newest first — mirrors IamService::login)
  const userRoles = (snapshot.tables.user_roles ?? [])
    .filter((r: any) => r.user_id === userRow.id && !r.revoked_at)
    .sort((a: any, b: any) => String(b.granted_at ?? '').localeCompare(String(a.granted_at ?? '')))

  const primaryRoleFromUserRoles: string = userRoles[0]?.role_type ?? 'customer'
  const tenantId: string = userRoles[0]?.tenant_id ?? snapshot.business.tenant_id

  // Resolve business for this user (primary owner OR active staff record)
  const staffRecords = (snapshot.tables.staff_records ?? []).filter((sr: any) => sr.user_id === userRow.id)
  const businesses = (snapshot.tables.businesses ?? []).filter((b: any) => !b.is_archived || Number(b.is_archived) === 0)
  const biz =
    businesses.find(
      (b: any) =>
        b.primary_user_id === userRow.id ||
        staffRecords.some((sr: any) => sr.business_id === b.id),
    ) ?? snapshot.business

  // Check if staff record is deactivated
  const bizStaffRecord = staffRecords.find((sr: any) => sr.business_id === biz.id)
  if (bizStaffRecord && bizStaffRecord.is_active != null && Number(bizStaffRecord.is_active) === 0) {
    throw new Error('This account has been deactivated')
  }

  // Assemble full role set (mirrors IamService::login)
  let roles: string[]
  if (primaryRoleFromUserRoles === 'entrepreneur' || primaryRoleFromUserRoles === 'solopreneur' || biz.primary_user_id === userRow.id) {
    roles = ['entrepreneur']
  } else {
    const sRoles = (snapshot.tables.staff_roles ?? [])
      .filter((sr: any) => sr.staff_user_id === userRow.id && sr.business_id === biz.id)
      .map((sr: any) => String(sr.role_type))
    roles = orderRoles(sRoles)
    if (roles.length === 0) {
      roles = [bizStaffRecord?.role_type ?? primaryRoleFromUserRoles]
    }
  }

  // Enforce Executive-only remote access (Executive & Owner only — Admin, Cashier, Storekeeper, Waitstaff denied)
  const hasExecAccess = roles.some(r => r === 'executive_staff' || r === 'entrepreneur' || r === 'solopreneur')
  if (!hasExecAccess) {
    throw new Error('Remote Supabase access is restricted to Executive accounts only.')
  }

  const tenantRow = (snapshot.tables.tenants ?? []).find((t: any) => t.id === tenantId) ?? {
    id: tenantId,
    slug: 'remote',
    name: `${biz.name} Workspace`,
    plan_tier: 'free',
  }

  const profileRow = (snapshot.tables.user_profiles ?? []).find((p: any) => p.user_id === userRow.id)
  const displayName = userRow.display_name || bizStaffRecord?.full_name || profileRow?.full_name || undefined

  return {
    token: `remote-exec:${userRow.id}:${Date.now()}`,
    onboarding_complete: true,
    isRemoteExec: true,
    user: {
      id: userRow.id,
      username: userRow.username,
      email: userRow.email,
      role: roles[0] ?? 'executive_staff',
      roles,
      display_name: displayName,
    },
    tenant: {
      id: tenantRow.id,
      slug: tenantRow.slug ?? 'remote',
      name: tenantRow.name ?? `${biz.name} Workspace`,
      plan_tier: tenantRow.plan_tier ?? 'free',
    },
    business: {
      id: biz.id,
      name: biz.name,
      industry_package: biz.industry_package ?? 'hospitality',
      logo_url: biz.logo_url ?? undefined,
    },
  }
}

/** Extract clock/payment settings from the JSON snapshot for useClockStore hydration. */
export function getClockSettingsFromSnapshot(
  snapshot: RemoteExecSnapshot,
  businessId: string,
): Record<string, any> {
  const map: Record<string, string> = {}
  for (const row of snapshot.tables.business_settings ?? []) {
    if (row.business_id === businessId && row.key) {
      map[String(row.key)] = row.value != null ? String(row.value) : ''
    }
  }
  return {
    clock_mode: map.clock_mode || 'system',
    clock_offset_minutes: parseInt(map.clock_offset_minutes || '0', 10) || 0,
    clock_timezone: map.clock_timezone || 'system',
    clock_24h: map.clock_24h === 'true',
  }
}

/** Extract read-only profile fields from the JSON snapshot for ProfilePage. */
export function getUserProfileFromSnapshot(snapshot: RemoteExecSnapshot, userId: string) {
  const user = (snapshot.tables.users ?? []).find((u: any) => u.id === userId)
  const profile = (snapshot.tables.user_profiles ?? []).find((p: any) => p.user_id === userId)
  const staff = (snapshot.tables.staff_records ?? []).find((s: any) => s.user_id === userId)
  return {
    user_id: userId,
    username: user?.username ?? '',
    email: user?.email ?? '',
    full_name: profile?.full_name ?? staff?.full_name ?? user?.display_name ?? '',
    phone: profile?.phone ?? staff?.phone ?? '',
    avatar_url: profile?.avatar_url ?? '',
    bio: profile?.bio ?? '',
  }
}
