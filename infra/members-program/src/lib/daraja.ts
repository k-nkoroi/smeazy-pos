import type { MembersRuntimeConfig } from './ssm.ts';

export const KENYAN_MSISDN_RE = /^254[17]\d{8}$/;

export interface StkPushResponse {
  MerchantRequestID: string;
  CheckoutRequestID: string;
  ResponseCode: string;
  ResponseDescription: string;
  CustomerMessage?: string;
}

export interface StkQueryResponse {
  ResponseCode: string;
  ResponseDescription: string;
  MerchantRequestID?: string;
  CheckoutRequestID: string;
  /** "0" = Success, "1032" = Cancelled by user, "1037" = Timed out, etc. */
  ResultCode?: string;
  ResultDesc?: string;
  /** Optional synthetic receipt when running sandbox/mock reconciliation. */
  MpesaReceiptNumber?: string;
}

export interface DarajaClient {
  initiateStkPush(params: {
    phone: string;
    amountKes: number;
    accountReference: string;
    transactionDesc: string;
    callbackUrl: string;
  }): Promise<StkPushResponse>;
  queryStkStatus(checkoutRequestId: string): Promise<StkQueryResponse>;
}

function formatDarajaTimestamp(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    String(date.getUTCFullYear()) +
    pad(date.getUTCMonth() + 1) +
    pad(date.getUTCDate()) +
    pad(date.getUTCHours()) +
    pad(date.getUTCMinutes()) +
    pad(date.getUTCSeconds())
  );
}

/**
 * Production / Sandbox Safaricom Daraja API client with warm Lambda OAuth 2.0 token cache.
 */
export class SafaricomDarajaClient implements DarajaClient {
  private readonly cfg: MembersRuntimeConfig;
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;
  private cachedToken: { token: string; expiresAt: number } | null = null;

  constructor(
    cfg: MembersRuntimeConfig,
    mode = process.env.DARAJA_MODE ?? 'sandbox',
    fetchFn: typeof fetch = globalThis.fetch.bind(globalThis),
  ) {
    this.cfg = cfg;
    this.baseUrl =
      mode === 'live' ? 'https://api.safaricom.co.ke' : 'https://sandbox.safaricom.co.ke';
    this.fetchFn = fetchFn;
  }

  private async getAccessToken(): Promise<string> {
    if (this.cachedToken && Date.now() < this.cachedToken.expiresAt) {
      return this.cachedToken.token;
    }
    const creds = Buffer.from(
      `${this.cfg.darajaConsumerKey}:${this.cfg.darajaConsumerSecret}`,
      'utf8',
    ).toString('base64');

    const res = await this.fetchFn(
      `${this.baseUrl}/oauth/v1/generate?grant_type=client_credentials`,
      { headers: { Authorization: `Basic ${creds}` } },
    );
    if (!res.ok) {
      throw new Error(`Daraja OAuth failed (${res.status}): ${await res.text()}`);
    }
    const body = (await res.json()) as { access_token: string; expires_in?: string };
    const ttlSeconds = Math.max(60, Number(body.expires_in ?? 3599) - 120);
    this.cachedToken = {
      token: body.access_token,
      expiresAt: Date.now() + ttlSeconds * 1000,
    };
    return body.access_token;
  }

  private buildPassword(timestamp: string): string {
    return Buffer.from(
      `${this.cfg.darajaShortcode}${this.cfg.darajaPasskey}${timestamp}`,
      'utf8',
    ).toString('base64');
  }

  async initiateStkPush(params: {
    phone: string;
    amountKes: number;
    accountReference: string;
    transactionDesc: string;
    callbackUrl: string;
  }): Promise<StkPushResponse> {
    const token = await this.getAccessToken();
    const timestamp = formatDarajaTimestamp();
    const res = await this.fetchFn(`${this.baseUrl}/mpesa/stkpush/v1/processrequest`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        BusinessShortCode: this.cfg.darajaShortcode,
        Password: this.buildPassword(timestamp),
        Timestamp: timestamp,
        TransactionType: 'CustomerPayBillOnline',
        Amount: params.amountKes,
        PartyA: params.phone,
        PartyB: this.cfg.darajaShortcode,
        PhoneNumber: params.phone,
        CallBackURL: params.callbackUrl,
        AccountReference: params.accountReference.slice(0, 12),
        TransactionDesc: params.transactionDesc.slice(0, 13),
      }),
    });
    const body = (await res.json()) as StkPushResponse & { errorMessage?: string };
    if (!res.ok || body.ResponseCode !== '0') {
      throw new Error(
        body.errorMessage || body.ResponseDescription || `Daraja STK Push failed (${res.status})`,
      );
    }
    return body;
  }

  async queryStkStatus(checkoutRequestId: string): Promise<StkQueryResponse> {
    const token = await this.getAccessToken();
    const timestamp = formatDarajaTimestamp();
    const res = await this.fetchFn(`${this.baseUrl}/mpesa/stkpushquery/v1/query`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        BusinessShortCode: this.cfg.darajaShortcode,
        Password: this.buildPassword(timestamp),
        Timestamp: timestamp,
        CheckoutRequestID: checkoutRequestId,
      }),
    });
    return (await res.json()) as StkQueryResponse;
  }
}

/** Parsed fields extracted from a Daraja STK Push callback payload. */
export interface ParsedDarajaCallback {
  merchantRequestId: string;
  checkoutRequestId: string;
  resultCode: number;
  resultDesc: string;
  amountKes?: number;
  mpesaReceiptNumber?: string;
  phoneNumber?: string;
}

export function parseDarajaCallbackPayload(raw: unknown): ParsedDarajaCallback {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Callback payload must be a JSON object');
  }
  const stk = (raw as { Body?: { stkCallback?: Record<string, unknown> } }).Body?.stkCallback;
  if (!stk || typeof stk !== 'object') {
    throw new Error('Missing Body.stkCallback in Daraja payload');
  }
  const checkoutRequestId = String(stk.CheckoutRequestID ?? '').trim();
  const merchantRequestId = String(stk.MerchantRequestID ?? '').trim();
  const resultCode = Number(stk.ResultCode);
  const resultDesc = String(stk.ResultDesc ?? '').trim();
  if (!checkoutRequestId || !Number.isInteger(resultCode)) {
    throw new Error('Invalid CheckoutRequestID or ResultCode in Daraja callback');
  }

  let amountKes: number | undefined;
  let mpesaReceiptNumber: string | undefined;
  let phoneNumber: string | undefined;

  const metaItems = (stk.CallbackMetadata as { Item?: Array<{ Name?: string; Value?: unknown }> } | undefined)
    ?.Item;
  if (Array.isArray(metaItems)) {
    for (const item of metaItems) {
      if (item.Name === 'Amount' && item.Value !== undefined) {
        amountKes = Number(item.Value);
      } else if (item.Name === 'MpesaReceiptNumber' && item.Value !== undefined) {
        mpesaReceiptNumber = String(item.Value).trim();
      } else if (item.Name === 'PhoneNumber' && item.Value !== undefined) {
        phoneNumber = String(item.Value).trim();
      }
    }
  }

  return {
    merchantRequestId,
    checkoutRequestId,
    resultCode,
    resultDesc,
    amountKes,
    mpesaReceiptNumber,
    phoneNumber,
  };
}
