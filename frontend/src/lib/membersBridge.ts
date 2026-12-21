/**
 * Thin POS-side bridge into the isolated `modules/members-program/` boundary.
 *
 * Supports BOTH:
 * - 2nd Free-Tier Supabase Project (`VITE_MEMBERS_PROVIDER=supabase`, recommended)
 * - AWS Serverless Cognito + API Gateway (`VITE_MEMBERS_PROVIDER=aws`)
 *
 * Hard Constraints:
 * - Strictly gated behind `VITE_ENABLE_MEMBERS_PROGRAM=true` (defaults to `false`).
 * - Zero impact on offline POS flows or Datastream 1 (Project 1 Supabase sync).
 * - Never caches or mutates member point balances locally.
 */

import {
  MembersApiClient,
  SmeazyPosLoyaltyAdapter,
  cancelNfcOperation,
  clearMembersRuntimeConfig,
  detectNfcCapabilities,
  getPn532PortOverride,
  getPn532ReaderStatus,
  isDesktopTauriRuntime,
  isMembersProgramEnabled,
  loadMembersProgramConfig,
  provisionMifareCardBlock4,
  readMemberCard,
  readNtag21xCard,
  registerTauriInvoke,
  saveMembersRuntimeConfig,
  setPn532PortOverride,
  writeNtag21xCard,
  type ManualBridgeInstruction,
  type MemberCardChipType,
  type MembersBridgeMode,
  type MembersCloudProvider,
  type Pn532ReaderStatus,
  type PosStaffIdentity,
  type SmeazyPosTransport,
} from '@members-program/index';
import { authApi, posApi } from './api';
import { useAuthStore } from '../hooks/useAuth';

// Wire Tauri 2 invoke dynamically so desktop PN532 commands work cleanly without breaking browser builds.
// In Live Demo mode (`VITE_DEMO_MODE=true`), wire our zero-network in-browser PN532 simulator instead.
if (import.meta.env.VITE_DEMO_MODE === 'true') {
  import('../demo/demoRouter')
    .then((mod) => {
      registerTauriInvoke((cmd, args) => mod.demoTauriInvoke(cmd, args));
    })
    .catch(() => {});
} else if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
  import('@tauri-apps/api/core')
    .then((mod) => {
      if (typeof mod.invoke === 'function') {
        registerTauriInvoke((cmd, args) => mod.invoke(cmd, args));
      }
    })
    .catch(() => {});
}

export {
  cancelNfcOperation,
  clearMembersRuntimeConfig,
  detectNfcCapabilities,
  getPn532PortOverride,
  getPn532ReaderStatus,
  isDesktopTauriRuntime,
  isMembersProgramEnabled,
  loadMembersProgramConfig,
  provisionMifareCardBlock4,
  readMemberCard,
  readNtag21xCard,
  saveMembersRuntimeConfig,
  setPn532PortOverride,
  writeNtag21xCard,
};
export type { MemberCardChipType, MembersBridgeMode, MembersCloudProvider, Pn532ReaderStatus };

const WAITSTAFF_SESSION_KEY = 'smeazy_pos_members_waitstaff_jwt';

export interface WaitstaffAwsSession {
  idToken: string;
  email: string;
  provider: 'supabase' | 'aws';
  expiresAt: number;
}

export function getWaitstaffAwsSession(): WaitstaffAwsSession | null {
  try {
    const raw = sessionStorage.getItem(WAITSTAFF_SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as WaitstaffAwsSession;
    if (!parsed.idToken || Date.now() >= parsed.expiresAt) {
      sessionStorage.removeItem(WAITSTAFF_SESSION_KEY);
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function clearWaitstaffAwsSession(): void {
  sessionStorage.removeItem(WAITSTAFF_SESSION_KEY);
}

/**
 * Returns the currently logged-in SMEazy POS staff identity so Cashiers+ and Waitstaff
 * are automatically authorized against the 2nd Supabase Members Edge Function with zero
 * second login and zero manual SQL role promotion.
 */
export function getLoggedInPosStaffIdentity(): PosStaffIdentity | null {
  const user = useAuthStore.getState().user;
  if (!user || !user.id) return null;
  const roles = Array.isArray(user.roles) && user.roles.length > 0
    ? user.roles
    : user.role
      ? [user.role]
      : [];
  if (roles.length === 0) return null;
  return {
    id: user.id,
    email: user.email || undefined,
    name: user.display_name || user.username || user.email || undefined,
    roles,
  };
}

/** True when POS Staff Bridge Key + logged-in POS staff automatically authorize Members Cloud calls. */
export function hasAutoPosStaffAuth(): boolean {
  const cfg = loadMembersProgramConfig();
  if (!cfg.enabled || !cfg.posStaffApiKey) return false;
  return getLoggedInPosStaffIdentity() !== null;
}

/** True when the terminal has either automatic POS staff bridge auth OR a legacy Waitstaff JWT session. */
export function hasMembersCloudAuth(): boolean {
  return hasAutoPosStaffAuth() || getWaitstaffAwsSession() !== null;
}

/**
 * Hydrates Members Loyalty Cloud configuration from the local SMEazy POS server
 * (`GET /members-config` backed by SQLite `business_settings`), so configuring Datastream 2
 * once on any Cashier+ terminal automatically activates all paired POS & Android NFC devices.
 */
export async function hydrateMembersConfigFromServer(): Promise<void> {
  try {
    const res = await authApi.membersConfig();
    const d = res.data?.data;
    if (!d) return;
    if (d.supabase_url || d.api_base_url || d.pos_staff_api_key || d.enabled) {
      saveMembersRuntimeConfig({
        enabled: Boolean(d.enabled),
        provider: d.provider === 'aws' ? 'aws' : 'supabase',
        supabaseUrl: d.supabase_url || undefined,
        supabaseAnonKey: d.supabase_anon_key || undefined,
        posStaffApiKey: d.pos_staff_api_key || undefined,
        awsApiBaseUrl: d.api_base_url || undefined,
        bridgeMode: d.bridge_mode === 'MANUAL_BRIDGE' ? 'MANUAL_BRIDGE' : 'PROGRAMMATIC',
      });
    }
  } catch {
    // Non-fatal — offline/unconfigured terminals keep current config
  }
}

/**
 * Sign in a Waitstaff account against Datastream 2 (2nd Free-Tier Supabase Auth by default,
 * or AWS Cognito when `VITE_MEMBERS_PROVIDER=aws`).
 */
export async function signInWaitstaffAws(email: string, password: string): Promise<WaitstaffAwsSession> {
  const cfg = loadMembersProgramConfig();

  if (cfg.provider === 'supabase') {
    if (!cfg.supabaseUrl || !cfg.supabaseAnonKey) {
      throw new Error(
        'Configure VITE_MEMBERS_SUPABASE_URL and VITE_MEMBERS_SUPABASE_ANON_KEY for your 2nd Supabase Members project',
      );
    }
    const res = await fetch(`${cfg.supabaseUrl}/auth/v1/token?grant_type=password`, {
      method: 'POST',
      headers: {
        apikey: cfg.supabaseAnonKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        email: email.trim().toLowerCase(),
        password,
      }),
    });
    const json = (await res.json()) as {
      access_token?: string;
      expires_in?: number;
      error_description?: string;
      msg?: string;
    };
    if (!res.ok || !json.access_token) {
      throw new Error(json.error_description || json.msg || 'Waitstaff Supabase sign-in failed');
    }
    const session: WaitstaffAwsSession = {
      idToken: json.access_token,
      email: email.trim().toLowerCase(),
      provider: 'supabase',
      expiresAt: Date.now() + ((json.expires_in ?? 3600) - 60) * 1000,
    };
    sessionStorage.setItem(WAITSTAFF_SESSION_KEY, JSON.stringify(session));
    return session;
  }

  const region = (import.meta.env.VITE_MEMBERS_AWS_REGION as string) || 'eu-west-1';
  const clientId = (import.meta.env.VITE_MEMBERS_COGNITO_CLIENT_ID as string) || '';
  if (!clientId) {
    throw new Error('VITE_MEMBERS_COGNITO_CLIENT_ID is not configured in .env');
  }

  const res = await fetch(`https://cognito-idp.${region}.amazonaws.com/`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-amz-json-1.1',
      'X-Amz-Target': 'AWSCognitoIdentityProviderService.InitiateAuth',
    },
    body: JSON.stringify({
      AuthFlow: 'USER_PASSWORD_AUTH',
      ClientId: clientId,
      AuthParameters: {
        USERNAME: email.trim().toLowerCase(),
        PASSWORD: password,
      },
    }),
  });
  const json = (await res.json()) as {
    AuthenticationResult?: { IdToken: string; ExpiresIn: number };
    message?: string;
    __type?: string;
  };
  if (!res.ok || !json.AuthenticationResult?.IdToken) {
    throw new Error(json.message || json.__type || 'Waitstaff AWS Cognito sign-in failed');
  }
  const session: WaitstaffAwsSession = {
    idToken: json.AuthenticationResult.IdToken,
    email: email.trim().toLowerCase(),
    provider: 'aws',
    expiresAt: Date.now() + (json.AuthenticationResult.ExpiresIn - 60) * 1000,
  };
  sessionStorage.setItem(WAITSTAFF_SESSION_KEY, JSON.stringify(session));
  return session;
}

/**
 * Zero-CORS fetch adapter routing Datastream 2 requests through the local Rust
 * SMEazy POS server (`POST /members-cloud/proxy`), completely eliminating Tauri
 * WebView CORS preflight "Failed to fetch" errors and surfacing clear HTTP diagnostics.
 */
const posMembersProxyFetch: typeof fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  const method = (init?.method ?? 'GET').toUpperCase();
  const headers: Record<string, string> = {};
  if (init?.headers) {
    if (init.headers instanceof Headers) {
      init.headers.forEach((v, k) => {
        headers[k] = v;
      });
    } else if (Array.isArray(init.headers)) {
      for (const [k, v] of init.headers) headers[k] = v;
    } else {
      Object.assign(headers, init.headers);
    }
  }
  let parsedBody: unknown = undefined;
  if (typeof init?.body === 'string' && init.body.trim()) {
    try {
      parsedBody = JSON.parse(init.body);
    } catch {
      parsedBody = init.body;
    }
  }

  try {
    const res = await authApi.membersCloudProxy({
      method,
      url,
      headers,
      body: parsedBody,
    });
    const payload = res.data?.data as { status: number; body: string } | undefined;
    if (!payload) {
      throw new Error('Empty response from local Members Cloud proxy');
    }
    let bodyText = payload.body ?? '';
    if (payload.status === 404 && url.includes('/functions/v1/members-api')) {
      const hasJsonMsg = bodyText.includes('"message"');
      if (!hasJsonMsg) {
        bodyText = JSON.stringify({
          code: 'EDGE_FUNCTION_NOT_DEPLOYED',
          message:
            'Supabase Edge Function "members-api" returned 404. Deploy it on your 2nd Supabase project: npx supabase functions deploy members-api --no-verify-jwt',
        });
      }
    }
    return new Response(bodyText, {
      status: payload.status,
      headers: { 'Content-Type': 'application/json' },
    });
  } catch (err: any) {
    // If local proxy endpoint isn't reachable (e.g. standalone web preview), fall back to native fetch
    const serverMsg = err?.response?.data?.error?.message;
    if (serverMsg) {
      throw new Error(serverMsg);
    }
    if (err?.response?.status === 404) {
      return globalThis.fetch(input, init);
    }
    throw err;
  }
};

export function createMembersApiClient(): MembersApiClient {
  const cfg = loadMembersProgramConfig();
  return new MembersApiClient({
    config: {
      ...cfg,
      allowInsecureLocalApi: cfg.awsApiBaseUrl.startsWith('http://localhost'),
    },
    getPosStaffIdentity: () => getLoggedInPosStaffIdentity(),
    getCognitoJwt: () => {
      const s = getWaitstaffAwsSession();
      if (!s) throw new Error('Configure POS Staff Bridge Key in Cloud Setup or sign in with your Members Waitstaff account');
      return s.idToken;
    },
    fetchFn: posMembersProxyFetch,
  });
}

/** Creates the thin PosLoyaltyAdapter backed by SMEazy POS's existing `posApi`. */
export function createPosLoyaltyAdapter(
  onManualBridgeInstruction?: (instruction: ManualBridgeInstruction) => void,
): SmeazyPosLoyaltyAdapter {
  const transport: SmeazyPosTransport = {
    getOrder: async (orderId) => {
      const res = await posApi.getOrder(orderId);
      return res.data.data;
    },
    applyOrderDiscount: async (orderId, discountKes) => {
      await posApi.applyDiscount(orderId, { discount: discountKes });
    },
    checkoutOrder: async (orderId, payload) => {
      const res = await posApi.checkout(orderId, {
        payments: payload.payments,
        allow_partial: payload.allow_partial,
      });
      return res.data.data;
    },
  };

  return new SmeazyPosLoyaltyAdapter({
    transport,
    config: loadMembersProgramConfig(),
    onManualBridgeInstruction,
  });
}
