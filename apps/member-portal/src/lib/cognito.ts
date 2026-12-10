/**
 * Lightweight Amazon Cognito IDP HTTP client (no heavyweight Amplify bundle).
 * Stores ONLY the Cognito auth session in sessionStorage — NEVER caches point balances.
 */

export interface CognitoConfig {
  region: string;
  userPoolClientId: string;
  apiBaseUrl: string;
}

export interface AuthSession {
  idToken: string;
  accessToken: string;
  refreshToken?: string;
  email: string;
  name?: string;
  groups: string[];
  expiresAt: number;
}

const SESSION_KEY = 'smeazy_members_cognito_session';

export function getPortalConfig(): CognitoConfig {
  return {
    region: (import.meta.env.VITE_AWS_REGION as string) || 'eu-west-1',
    userPoolClientId: (import.meta.env.VITE_COGNITO_CLIENT_ID as string) || '',
    apiBaseUrl: ((import.meta.env.VITE_MEMBERS_API_URL as string) || '').replace(/\/+$/, ''),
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

export async function cognitoSignUp(params: {
  email: string;
  password: string;
  name: string;
  phone: string;
}): Promise<void> {
  const cfg = getPortalConfig();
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
}

export async function cognitoConfirmSignUp(email: string, code: string): Promise<void> {
  const cfg = getPortalConfig();
  await cognitoCall('ConfirmSignUp', {
    ClientId: cfg.userPoolClientId,
    Username: email.trim().toLowerCase(),
    ConfirmationCode: code.trim(),
  });
}

export async function cognitoSignIn(email: string, password: string): Promise<AuthSession> {
  const cfg = getPortalConfig();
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
