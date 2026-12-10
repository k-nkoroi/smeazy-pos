import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';

const BASE_HEADERS = {
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

export function jsonResponse(
  statusCode: number,
  body: unknown,
): APIGatewayProxyStructuredResultV2 {
  return {
    statusCode,
    headers: BASE_HEADERS,
    body: JSON.stringify(body),
  };
}

export const ok = (body: unknown) => jsonResponse(200, body);
export const created = (body: unknown) => jsonResponse(201, body);
export const badRequest = (message: string, code = 'BAD_REQUEST') =>
  jsonResponse(400, { code, message });
export const unauthorized = (message = 'Unauthorized', code = 'UNAUTHORIZED') =>
  jsonResponse(401, { code, message });
export const forbidden = (message = 'Forbidden', code = 'FORBIDDEN') =>
  jsonResponse(403, { code, message });
export const notFound = (message = 'Not found', code = 'NOT_FOUND') =>
  jsonResponse(404, { code, message });
export const conflict = (message: string, code = 'CONFLICT') =>
  jsonResponse(409, { code, message });
export const tooManyRequests = (message: string, code = 'LOCKED') =>
  jsonResponse(423, { code, message });
export const internalError = (message = 'Internal server error', code = 'INTERNAL_ERROR') =>
  jsonResponse(500, { code, message });

export function parseJsonBody<T>(event: APIGatewayProxyEventV2): T {
  const raw = event.body
    ? event.isBase64Encoded
      ? Buffer.from(event.body, 'base64').toString('utf8')
      : event.body
    : '';
  if (!raw.trim()) {
    throw new Error('Request body is empty');
  }
  return JSON.parse(raw) as T;
}

export function roundKes(value: number): number {
  return Math.round(value * 100) / 100;
}
