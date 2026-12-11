/**
 * Members' Loyalty & RFID Points Wallet — Configuration & Feature Flag Guard.
 *
 * Supports TWO isolated Datastream 2 backends without losing any functionality:
 * - `supabase` (Recommended Free-Tier): 2nd free Supabase project (Auth + Edge Functions + Postgres ACID RPCs)
 * - `aws`: AWS Serverless stack (Cognito + API Gateway + Lambda + DynamoDB)
 *
 * Hard Constraints (Spec Section 0):
 * - Feature Flag Isolation: ENABLE_MEMBERS_PROGRAM defaults to `false` on fresh installs.
 * - Zero network calls or POS mutations may run while the flag is disabled.
 * - Server-Side Source of Truth: Point balances are NEVER stored or trusted locally.
 */

export type MembersBridgeMode = 'PROGRAMMATIC' | 'MANUAL_BRIDGE';
export type MembersCloudProvider = 'supabase' | 'aws';

export interface MembersProgramConfig {
  /** Master kill-switch. Must explicitly be "true" (via env or Members Area Setup) to activate. */
  enabled: boolean;
  /** Cloud backend provider for Datastream 2 ('supabase' recommended free-tier | 'aws'). */
  provider: MembersCloudProvider;
  /** Base HTTPS API endpoint (AWS API Gateway URL or `<2nd-supabase-url>/functions/v1/members-api`). */
  awsApiBaseUrl: string;
  /** 2nd Supabase project URL (isolated from Project 1 POS sync). */
  supabaseUrl?: string;
  /** 2nd Supabase project publishable anon key (sent as `apikey` header to Edge Functions). */
  supabaseAnonKey?: string;
  /** Shared POS Staff Bridge key (`POS_STAFF_API_KEY`) for automatic Cashier+/Waitstaff auth without a 2nd login. */
  posStaffApiKey?: string;
  /**
   * How approved redemptions integrate with the local SMEazy POS terminal:
   * - PROGRAMMATIC: applies member discount + closes order under "member_points" tender.
   * - MANUAL_BRIDGE: displays approved externalReceiptRef + discounted total for manual closure.
   */
  bridgeMode: MembersBridgeMode;
  /** Payment method string recorded in SMEazy `payment_records.method`. */
  posTenderMethod: string;
  /** Allow http:// localhost local testing only when explicitly set. */
  allowInsecureLocalApi: boolean;
}

export interface MembersRuntimeOverride {
  enabled?: boolean;
  provider?: MembersCloudProvider;
  supabaseUrl?: string;
  supabaseAnonKey?: string;
  posStaffApiKey?: string;
  awsApiBaseUrl?: string;
  bridgeMode?: MembersBridgeMode;
}

const RUNTIME_CONFIG_KEY = 'smeazy_members_runtime_config';

export class MembersProgramDisabledError extends Error {
  constructor(action: string) {
    super(
      `Members Program is disabled (ENABLE_MEMBERS_PROGRAM=false). Refusing to execute: ${action}`,
    );
    this.name = 'MembersProgramDisabledError';
  }
}

function readEnvFlag(name: string): string | undefined {
  const metaEnv = (import.meta as unknown as { env?: Record<string, string | undefined> })?.env;
  if (metaEnv && typeof metaEnv[name] === 'string') {
    return metaEnv[name];
  }
  const proc = (globalThis as unknown as { process?: { env?: Record<string, string | undefined> } })
    ?.process;
  if (proc?.env && typeof proc.env[name] === 'string') {
    return proc.env[name];
  }
  return undefined;
}

function parseBool(raw: string | undefined, fallback = false): boolean {
  if (raw == null) return fallback;
  return raw.trim().toLowerCase() === 'true';
}

/** Reads optional runtime connection settings saved by Cashiers/Admins in the Members Area. */
export function loadMembersRuntimeOverride(): MembersRuntimeOverride | null {
  try {
    const ls = (globalThis as unknown as { localStorage?: Storage })?.localStorage;
    const raw = ls?.getItem(RUNTIME_CONFIG_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as MembersRuntimeOverride;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/** Persists Datastream 2 endpoint/provider/flag settings (NEVER stores balances or card secrets). */
export function saveMembersRuntimeConfig(next: MembersRuntimeOverride): void {
  const ls = (globalThis as unknown as { localStorage?: Storage })?.localStorage;
  if (!ls) return;
  const cleaned: MembersRuntimeOverride = {
    enabled: Boolean(next.enabled),
    provider: next.provider === 'aws' ? 'aws' : 'supabase',
    supabaseUrl: next.supabaseUrl?.trim().replace(/\/+$/, '') || undefined,
    supabaseAnonKey: next.supabaseAnonKey?.trim() || undefined,
    posStaffApiKey: next.posStaffApiKey?.trim() || undefined,
    awsApiBaseUrl: next.awsApiBaseUrl?.trim().replace(/\/+$/, '') || undefined,
    bridgeMode: next.bridgeMode === 'MANUAL_BRIDGE' ? 'MANUAL_BRIDGE' : 'PROGRAMMATIC',
  };
  ls.setItem(RUNTIME_CONFIG_KEY, JSON.stringify(cleaned));
}

export function clearMembersRuntimeConfig(): void {
  const ls = (globalThis as unknown as { localStorage?: Storage })?.localStorage;
  ls?.removeItem(RUNTIME_CONFIG_KEY);
}

export function loadMembersProgramConfig(
  overrides: Partial<MembersProgramConfig> = {},
): MembersProgramConfig {
  const stored = loadMembersRuntimeOverride();

  const envEnabled =
    readEnvFlag('ENABLE_MEMBERS_PROGRAM') ?? readEnvFlag('VITE_ENABLE_MEMBERS_PROGRAM');
  const envSupabaseUrl = (
    readEnvFlag('MEMBERS_SUPABASE_URL') ?? readEnvFlag('VITE_MEMBERS_SUPABASE_URL') ?? ''
  ).replace(/\/+$/, '');
  const envSupabaseAnon =
    readEnvFlag('MEMBERS_SUPABASE_ANON_KEY') ?? readEnvFlag('VITE_MEMBERS_SUPABASE_ANON_KEY') ?? '';
  const envPosStaffKey =
    readEnvFlag('MEMBERS_POS_STAFF_API_KEY') ?? readEnvFlag('VITE_MEMBERS_POS_STAFF_API_KEY') ?? '';
  const envRawProvider = (
    readEnvFlag('MEMBERS_PROVIDER') ?? readEnvFlag('VITE_MEMBERS_PROVIDER') ?? ''
  )
    .trim()
    .toLowerCase();

  const supabaseUrl = (
    overrides.supabaseUrl ??
    stored?.supabaseUrl ??
    envSupabaseUrl
  ).replace(/\/+$/, '');
  const supabaseAnonKey =
    overrides.supabaseAnonKey ?? stored?.supabaseAnonKey ?? envSupabaseAnon;
  const posStaffApiKey =
    overrides.posStaffApiKey ?? stored?.posStaffApiKey ?? envPosStaffKey;

  const provider: MembersCloudProvider =
    overrides.provider ??
    stored?.provider ??
    (envRawProvider === 'aws'
      ? 'aws'
      : envRawProvider === 'supabase'
        ? 'supabase'
        : supabaseUrl
          ? 'supabase'
          : 'supabase');

  const envApiUrl =
    readEnvFlag('MEMBERS_API_BASE_URL') ?? readEnvFlag('VITE_MEMBERS_API_URL') ?? '';
  const explicitApiUrl = (
    overrides.awsApiBaseUrl ??
    stored?.awsApiBaseUrl ??
    envApiUrl
  ).replace(/\/+$/, '');
  const derivedApiUrl =
    provider === 'supabase' && supabaseUrl && !explicitApiUrl
      ? `${supabaseUrl}/functions/v1/members-api`
      : explicitApiUrl;

  const envBridge = (
    readEnvFlag('MEMBERS_BRIDGE_MODE') ??
    readEnvFlag('VITE_MEMBERS_BRIDGE_MODE') ??
    'MANUAL_BRIDGE'
  )
    .trim()
    .toUpperCase();

  const bridgeMode: MembersBridgeMode =
    overrides.bridgeMode ??
    stored?.bridgeMode ??
    (envBridge === 'PROGRAMMATIC' ? 'PROGRAMMATIC' : 'MANUAL_BRIDGE');

  const enabled =
    overrides.enabled ??
    (stored?.enabled !== undefined ? Boolean(stored.enabled) : parseBool(envEnabled, false));

  return {
    enabled,
    provider,
    awsApiBaseUrl: derivedApiUrl.replace(/\/+$/, ''),
    supabaseUrl: supabaseUrl || undefined,
    supabaseAnonKey: supabaseAnonKey || undefined,
    posStaffApiKey: posStaffApiKey || undefined,
    bridgeMode,
    posTenderMethod: overrides.posTenderMethod ?? 'member_points',
    allowInsecureLocalApi: overrides.allowInsecureLocalApi ?? false,
  };
}

export function isMembersProgramEnabled(overrides?: Partial<MembersProgramConfig>): boolean {
  return loadMembersProgramConfig(overrides).enabled;
}

export function assertMembersProgramEnabled(
  action: string,
  config: Pick<MembersProgramConfig, 'enabled'>,
): void {
  if (!config.enabled) {
    throw new MembersProgramDisabledError(action);
  }
}
