import type { APIGatewayProxyEventV2 } from 'aws-lambda';

export type CognitoGroup = 'Members' | 'Waitstaff';

export interface AuthenticatedCaller {
  sub: string;
  memberId: string;
  email?: string;
  phone?: string;
  name?: string;
  groups: string[];
}

function parseCognitoGroups(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.map((g) => String(g).trim()).filter(Boolean);
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    // API Gateway HTTP API sometimes serializes Cognito array claims as "[Members Waitstaff]"
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      return trimmed
        .slice(1, -1)
        .split(/[\s,]+/)
        .map((s) => s.replace(/^"|"$/g, '').trim())
        .filter(Boolean);
    }
    return trimmed
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

/** Extract authenticated Cognito JWT claims injected by API Gateway HTTP API Authorizer. */
export function extractCaller(event: APIGatewayProxyEventV2): AuthenticatedCaller | null {
  const ctx = event.requestContext as APIGatewayProxyEventV2['requestContext'] & {
    authorizer?: { jwt?: { claims?: Record<string, unknown> } };
  };
  const claims = ctx.authorizer?.jwt?.claims;
  if (!claims || !claims.sub) return null;

  const sub = String(claims.sub);
  const memberId = String(claims['custom:member_id'] ?? sub);
  return {
    sub,
    memberId,
    email: claims.email ? String(claims.email) : undefined,
    phone: claims.phone_number ? String(claims.phone_number) : undefined,
    name: claims.name ? String(claims.name) : undefined,
    groups: parseCognitoGroups(claims['cognito:groups']),
  };
}

export function hasGroup(caller: AuthenticatedCaller, required: CognitoGroup): boolean {
  return caller.groups.includes(required);
}
