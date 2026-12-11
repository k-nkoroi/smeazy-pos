/**
 * Dual-Provider Auth Client for Member Portal & Waitstaff NFC PWA.
 * Supports:
 * - `supabase` (Recommended Free-Tier): 2nd Supabase project GoTrue Auth + Edge Functions
 * - `aws`: Amazon Cognito IDP + API Gateway
 *
 * Stores ONLY the auth session in sessionStorage — NEVER caches point balances.
 */

export interface PortalCloudConfig {
  provider: 'supabase' | 'aws';
  region: string;
  userPoolClientId: string;
  supabaseUrl: string;
  supabaseAnonKey: string;
  apiBaseUrl: string;
  clubName: string;
  accentColor: string;
  embedded: boolean;
  swUrl?: string;
}

export interface WindowPortalRuntimeConfig {
  provider?: 'supabase' | 'aws';
  supabaseUrl?: string;
  supabaseAnonKey?: string;
  apiBaseUrl?: string;
  region?: string;
  userPoolClientId?: string;
  clubName?: string;
  accentColor?: string;
  embedded?: boolean;
  swUrl?: string;
}

declare global {
  interface Window {
    __SMEAZY_MEMBERS_PORTAL_CONFIG__?: WindowPortalRuntimeConfig;
  }
}

export interface AuthSession {
  idToken: string;
  accessToken: string;
  refreshToken?: string;
  email: string;
  name?: string;
  groups: string[];
  provider: 'supabase' | 'aws';
  expiresAt: number;
}

const SESSION_KEY = 'smeazy_members_portal_session';

let runtimePortalOverride: WindowPortalRuntimeConfig | null = null;

export function setPortalRuntimeConfig(cfg: WindowPortalRuntimeConfig): void {
  runtimePortalOverride = cfg;
}

function normalizeSupabaseUrl(raw: string): string {
  const u = raw.trim();
  const dash = u.match(/^https?:\/\/supabase\.com\/dashboard\/project\/([a-z0-9-]+)/i);
  if (dash) return `https://${dash[1].toLowerCase()}.supabase.co`;
  return u.replace(/\/(rest|auth)\/v1.*$/i, '').replace(/\/+$/, '');
}

export function getPortalConfig(): PortalCloudConfig {
  const winCfg: WindowPortalRuntimeConfig =
    runtimePortalOverride ??
    (typeof window !== 'undefined' && window.__SMEAZY_MEMBERS_PORTAL_CONFIG__
      ? window.__SMEAZY_MEMBERS_PORTAL_CONFIG__
      : {});

  const supabaseUrl = normalizeSupabaseUrl(
    winCfg.supabaseUrl ?? ((import.meta.env.VITE_MEMBERS_SUPABASE_URL as string) || ''),
  );
  const supabaseAnonKey = (
    winCfg.supabaseAnonKey ?? ((import.meta.env.VITE_MEMBERS_SUPABASE_ANON_KEY as string) || '')
  ).trim();
  const rawProvider = (
    winCfg.provider ??
    ((import.meta.env.VITE_MEMBERS_PROVIDER as string) || '')
  )
    .trim()
    .toLowerCase();
  const provider: 'supabase' | 'aws' = rawProvider === 'aws' ? 'aws' : 'supabase';

  const explicitApi = (
    winCfg.apiBaseUrl ??
    ((import.meta.env.VITE_MEMBERS_API_URL as string) || '')
  ).replace(/\/+$/, '');
  const apiBaseUrl =
    provider === 'supabase' && supabaseUrl && !explicitApi
      ? `${supabaseUrl}/functions/v1/members-api`
      : explicitApi;

  return {
    provider,
    region: winCfg.region ?? ((import.meta.env.VITE_AWS_REGION as string) || 'eu-west-1'),
    userPoolClientId:
      winCfg.userPoolClientId ?? ((import.meta.env.VITE_COGNITO_CLIENT_ID as string) || ''),
    supabaseUrl,
    supabaseAnonKey,
    apiBaseUrl,
    clubName: winCfg.clubName?.trim() || 'Members Portal',
    accentColor: winCfg.accentColor?.trim() || '#18181B',
    embedded: Boolean(winCfg.embedded),
    swUrl: winCfg.swUrl,
  };
}

function decodeJwtPayload(jwt: string): Record<string, unknown> {
  const parts = jwt.split('.');
  if (parts.length < 2) return {};
  const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
  const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
  try {
    return JSON.parse(atob(padded)) as Record<string, unknown>;
  } catch {
    return {};
  }
}

async function cognitoCall<T>(target: string, body: Record<string, unknown>): Promise<T> {
  const cfg = getPortalConfig();
  if (!cfg.userPoolClientId) {
    throw new Error('VITE_COGNITO_CLIENT_ID is not configured');
  }
  const endpoint = `https://cognito-idp.${cfg.region}.amazonaws.com/`;
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-amz-json-1.1',
      'X-Amz-Target': `AWSCognitoIdentityProviderService.${target}`,
    },
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as T & { message?: string; __type?: string };
  if (!res.ok) {
    throw new Error(json.message || json.__type || `Cognito ${target} failed (${res.status})`);
  }
  return json;
}

export async function submitMemberRegistrationRequest(params: {
  email: string;
  password: string;
  name: string;
  phone: string;
  initialPin: string;
}): Promise<{ request_id: string; status: string; message: string }> {
  const cfg = getPortalConfig();
  if (cfg.provider === 'supabase') {
    if (!cfg.supabaseUrl || !cfg.supabaseAnonKey) {
      throw new Error('Members Supabase connection is not configured yet.');
    }
    const headers: Record<string, string> = {
      apikey: cfg.supabaseAnonKey,
      'Content-Type': 'application/json',
    };
    if (cfg.supabaseAnonKey.split('.').length === 3) {
      headers.Authorization = `Bearer ${cfg.supabaseAnonKey}`;
    }
    const res = await fetch(`${cfg.apiBaseUrl}/v1/public/member-requests`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: params.name.trim(),
        email: params.email.trim().toLowerCase(),
        phone: params.phone.trim(),
        password: params.password,
        initial_pin: params.initialPin.trim(),
      }),
    });
    const json = (await res.json().catch(() => ({}))) as {
      request_id?: string;
      status?: string;
      message?: string;
      error?: string;
    };
    if (!res.ok) {
      throw new Error(
        json.message ||
          json.error ||
          (res.status === 404
            ? 'Members registration endpoint is not deployed yet on Supabase Project 2.'
            : `Registration request failed (${res.status})`),
      );
    }
    return {
      request_id: json.request_id ?? '',
      status: json.status ?? 'PENDING',
      message:
        json.message ??
        'Your membership application has been sent to reception for staff approval.',
    };
  }

  const e164Phone = params.phone.startsWith('+') ? params.phone : `+${params.phone}`;
  await cognitoCall('SignUp', {
    ClientId: cfg.userPoolClientId,
    Username: params.email.trim().toLowerCase(),
    Password: params.password,
    UserAttributes: [
      { Name: 'email', Value: params.email.trim().toLowerCase() },
      { Name: 'name', Value: params.name.trim() },
      { Name: 'phone_number', Value: e164Phone },
    ],
  });
  return {
    request_id: '',
    status: 'PENDING',
    message: 'Your membership application has been submitted.',
  };
}

export async function checkRegistrationRequestStatus(
  email: string,
): Promise<{ status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'NONE'; review_notes?: string }> {
  const cfg = getPortalConfig();
  if (cfg.provider !== 'supabase' || !cfg.apiBaseUrl || !cfg.supabaseAnonKey) {
    return { status: 'NONE' };
  }
  try {
    const headers: Record<string, string> = { apikey: cfg.supabaseAnonKey };
    if (cfg.supabaseAnonKey.split('.').length === 3) {
      headers.Authorization = `Bearer ${cfg.supabaseAnonKey}`;
    }
    const res = await fetch(
      `${cfg.apiBaseUrl}/v1/public/member-requests/status?email=${encodeURIComponent(email.trim().toLowerCase())}`,
      { headers },
    );
    if (!res.ok) return { status: 'NONE' };
    return (await res.json()) as {
      status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'NONE';
      review_notes?: string;
    };
  } catch {
    return { status: 'NONE' };
  }
}

export async function cognitoSignIn(email: string, password: string): Promise<AuthSession> {
  const cfg = getPortalConfig();
  if (cfg.provider === 'supabase') {
    if (!cfg.supabaseUrl || !cfg.supabaseAnonKey) {
      throw new Error('Configure VITE_MEMBERS_SUPABASE_URL and VITE_MEMBERS_SUPABASE_ANON_KEY');
    }
    const res = await fetch(`${cfg.supabaseUrl}/auth/v1/token?grant_type=password`, {
      method: 'POST',
      headers: { apikey: cfg.supabaseAnonKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: email.trim().toLowerCase(),
        password,
      }),
    });
    const json = (await res.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      user?: {
        email?: string;
        user_metadata?: { name?: string };
        app_metadata?: { role?: string; groups?: string[] };
      };
      error_description?: string;
      msg?: string;
    };
    if (!res.ok || !json.access_token) {
      const reqState = await checkRegistrationRequestStatus(email);
      if (reqState.status === 'PENDING') {
        throw new Error(
          'Your membership application is awaiting staff approval at reception. You can sign in as soon as it is approved.',
        );
      }
      if (reqState.status === 'REJECTED') {
        throw new Error(
          reqState.review_notes
            ? `Your membership application was declined: ${reqState.review_notes}`
            : 'Your membership application was declined. Please contact reception.',
        );
      }
      throw new Error(json.error_description || json.msg || 'Invalid email or password');
    }
    const appRole = String(json.user?.app_metadata?.role ?? '').toLowerCase();
    const isWaitstaff =
      appRole === 'waitstaff' ||
      appRole === 'admin' ||
      (json.user?.app_metadata?.groups ?? []).some((g) => g.toLowerCase() === 'waitstaff');
    const session: AuthSession = {
      idToken: json.access_token,
      accessToken: json.access_token,
      refreshToken: json.refresh_token,
      email: json.user?.email || email.trim().toLowerCase(),
      name: json.user?.user_metadata?.name,
      groups: isWaitstaff ? ['Waitstaff', 'Members'] : ['Members'],
      provider: 'supabase',
      expiresAt: Date.now() + ((json.expires_in ?? 3600) - 60) * 1000,
    };
    sessionStorage.setItem(SESSION_KEY, JSON.stringify(session));
    return session;
  }

  const resp = await cognitoCall<{
    AuthenticationResult?: {
      IdToken: string;
      AccessToken: string;
      RefreshToken?: string;
      ExpiresIn: number;
    };
  }>('InitiateAuth', {
    AuthFlow: 'USER_PASSWORD_AUTH',
    ClientId: cfg.userPoolClientId,
    AuthParameters: {
      USERNAME: email.trim().toLowerCase(),
      PASSWORD: password,
    },
  });

  const auth = resp.AuthenticationResult;
  if (!auth?.IdToken) {
    throw new Error('Authentication challenge not completed');
  }

  const claims = decodeJwtPayload(auth.IdToken);
  const rawGroups = claims['cognito:groups'];
  const groups = Array.isArray(rawGroups) ? rawGroups.map(String) : [];

  const session: AuthSession = {
    idToken: auth.IdToken,
    accessToken: auth.AccessToken,
    refreshToken: auth.RefreshToken,
    email: String(claims.email ?? email),
    name: claims.name ? String(claims.name) : undefined,
    groups,
    provider: 'aws',
    expiresAt: Date.now() + (auth.ExpiresIn - 60) * 1000,
  };
  sessionStorage.setItem(SESSION_KEY, JSON.stringify(session));
  return session;
}

export function loadStoredSession(): AuthSession | null {
  try {
    const raw = sessionStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as AuthSession;
    if (!parsed.idToken || Date.now() >= parsed.expiresAt) {
      sessionStorage.removeItem(SESSION_KEY);
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function clearStoredSession(): void {
  sessionStorage.removeItem(SESSION_KEY);
}
