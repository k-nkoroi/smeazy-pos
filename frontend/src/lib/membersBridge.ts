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
  isMembersProgramEnabled,
  loadMembersProgramConfig,
  readNtag21xCard,
  saveMembersRuntimeConfig,
  writeNtag21xCard,
  type ManualBridgeInstruction,
  type MembersBridgeMode,
  type MembersCloudProvider,
  type PosStaffIdentity,
  type SmeazyPosTransport,
} from '@members-program/index';
import { authApi, posApi } from './api';
import { useAuthStore } from '../hooks/useAuth';

export {
  cancelNfcOperation,
  clearMembersRuntimeConfig,
  detectNfcCapabilities,
  isMembersProgramEnabled,
  loadMembersProgramConfig,
  readNtag21xCard,
  saveMembersRuntimeConfig,
  writeNtag21xCard,
};
export type { MembersBridgeMode, MembersCloudProvider };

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
      await posApi.applyDiscount(orderId, discountKes);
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
