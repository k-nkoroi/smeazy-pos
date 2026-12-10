/**
 * Members' Loyalty & RFID Points Wallet — Configuration & Feature Flag Guard.
 *
 * Hard Constraints (Spec Section 0):
 * - Feature Flag Isolation: ENABLE_MEMBERS_PROGRAM defaults to `false`.
 * - Zero network calls or POS mutations may run while the flag is disabled.
 * - Server-Side Source of Truth: Point balances are NEVER stored or trusted locally.
 */

export type MembersBridgeMode = 'PROGRAMMATIC' | 'MANUAL_BRIDGE';

export interface MembersProgramConfig {
  /** Master kill-switch. Must explicitly be "true" to activate any loyalty hook. */
  enabled: boolean;
  /** AWS API Gateway HTTP API base URL (e.g., https://api.members.example.com). */
  awsApiBaseUrl: string;
  /**
   * How approved redemptions integrate with the local SMEazy POS terminal:
   * - MANUAL_BRIDGE (default in Phase 1): returns approved externalReceiptRef + discounted
   *   total for staff to record manually without mutating legacy checkout flows.
   * - PROGRAMMATIC: applies order discount + records a non-breaking "member_points" tender
   *   via SMEazy POS checkout API.
   */
  bridgeMode: MembersBridgeMode;
  /** Payment method string recorded in SMEazy `payment_records.method`. */
  posTenderMethod: string;
  /** Allow http:// localhost AWS SAM local testing only when explicitly set. */
  allowInsecureLocalApi: boolean;
}

export class MembersProgramDisabledError extends Error {
  constructor(action: string) {
    super(
      `Members Program is disabled (ENABLE_MEMBERS_PROGRAM=false). Refusing to execute: ${action}`,
    );
    this.name = 'MembersProgramDisabledError';
  }
}

function readEnvFlag(name: string): string | undefined {
  // Support Vite browser builds (import.meta.env) without requiring Vite globals in Node.
  const metaEnv = (import.meta as unknown as { env?: Record<string, string | undefined> })?.env;
  if (metaEnv && typeof metaEnv[name] === 'string') {
    return metaEnv[name];
  }
  // Support Node.js / Lambda / CLI test runners.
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

export function loadMembersProgramConfig(
  overrides: Partial<MembersProgramConfig> = {},
): MembersProgramConfig {
  const envEnabled =
    readEnvFlag('ENABLE_MEMBERS_PROGRAM') ?? readEnvFlag('VITE_ENABLE_MEMBERS_PROGRAM');
  const envApiUrl =
    readEnvFlag('MEMBERS_API_BASE_URL') ?? readEnvFlag('VITE_MEMBERS_API_URL') ?? '';
  const envBridge = (
    readEnvFlag('MEMBERS_BRIDGE_MODE') ??
    readEnvFlag('VITE_MEMBERS_BRIDGE_MODE') ??
    'MANUAL_BRIDGE'
  )
    .trim()
    .toUpperCase();

  const bridgeMode: MembersBridgeMode =
    envBridge === 'PROGRAMMATIC' ? 'PROGRAMMATIC' : 'MANUAL_BRIDGE';

  return {
    enabled: overrides.enabled ?? parseBool(envEnabled, false),
    awsApiBaseUrl: (overrides.awsApiBaseUrl ?? envApiUrl).replace(/\/+$/, ''),
    bridgeMode: overrides.bridgeMode ?? bridgeMode,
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
