/**
 * Portable Safaricom Daraja M-Pesa STK Push client & callback parser (Deno + Node).
 */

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
  CheckoutRequestID: string;
  ResultCode?: string;
  ResultDesc?: string;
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

export interface DarajaSecrets {
  mode: 'sandbox' | 'live' | 'mock';
  consumerKey: string;
  consumerSecret: string;
  passkey: string;
  shortcode: string;
}

function formatTimestamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
}

export class WebDarajaClient implements DarajaClient {
  private readonly secrets: DarajaSecrets;
  private readonly baseUrl: string;
  private cachedToken: { token: string; expiresAt: number } | null = null;

  constructor(secrets: DarajaSecrets) {
    this.secrets = secrets;
    this.baseUrl =
      secrets.mode === 'live' ? 'https://api.safaricom.co.ke' : 'https://sandbox.safaricom.co.ke';
  }

  private async getToken(): Promise<string> {
    if (this.cachedToken && Date.now() < this.cachedToken.expiresAt) {
      return this.cachedToken.token;
    }
    const creds = btoa(`${this.secrets.consumerKey}:${this.secrets.consumerSecret}`);
    const res = await fetch(`${this.baseUrl}/oauth/v1/generate?grant_type=client_credentials`, {
      headers: { Authorization: `Basic ${creds}` },
    });
    if (!res.ok) throw new Error(`Daraja OAuth failed (${res.status}): ${await res.text()}`);
    const body = (await res.json()) as { access_token: string; expires_in?: string };
    const ttl = Math.max(60, Number(body.expires_in ?? 3599) - 120);
    this.cachedToken = { token: body.access_token, expiresAt: Date.now() + ttl * 1000 };
    return body.access_token;
  }

  async initiateStkPush(params: {
    phone: string;
    amountKes: number;
    accountReference: string;
    transactionDesc: string;
    callbackUrl: string;
  }): Promise<StkPushResponse> {
    const token = await this.getToken();
    const ts = formatTimestamp();
    const password = btoa(`${this.secrets.shortcode}${this.secrets.passkey}${ts}`);
    const res = await fetch(`${this.baseUrl}/mpesa/stkpush/v1/processrequest`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        BusinessShortCode: this.secrets.shortcode,
        Password: password,
        Timestamp: ts,
        TransactionType: 'CustomerPayBillOnline',
        Amount: params.amountKes,
        PartyA: params.phone,
        PartyB: this.secrets.shortcode,
        PhoneNumber: params.phone,
        CallBackURL: params.callbackUrl,
        AccountReference: params.accountReference.slice(0, 12),
        TransactionDesc: params.transactionDesc.slice(0, 13),
      }),
    });
    const body = (await res.json()) as StkPushResponse & { errorMessage?: string };
    if (!res.ok || body.ResponseCode !== '0') {
      throw new Error(body.errorMessage || body.ResponseDescription || `Daraja STK failed (${res.status})`);
    }
    return body;
  }

  async queryStkStatus(checkoutRequestId: string): Promise<StkQueryResponse> {
    const token = await this.getToken();
    const ts = formatTimestamp();
    const password = btoa(`${this.secrets.shortcode}${this.secrets.passkey}${ts}`);
    const res = await fetch(`${this.baseUrl}/mpesa/stkpushquery/v1/query`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        BusinessShortCode: this.secrets.shortcode,
        Password: password,
        Timestamp: ts,
        CheckoutRequestID: checkoutRequestId,
      }),
    });
    return (await res.json()) as StkQueryResponse;
  }
}

export interface ParsedDarajaCallback {
  checkoutRequestId: string;
  resultCode: number;
  resultDesc: string;
  amountKes?: number;
  mpesaReceiptNumber?: string;
  phoneNumber?: string;
}

export function parseDarajaCallbackPayload(raw: unknown): ParsedDarajaCallback {
  const stk = (raw as { Body?: { stkCallback?: Record<string, unknown> } })?.Body?.stkCallback;
  if (!stk || typeof stk !== 'object') {
    throw new Error('Missing Body.stkCallback in Daraja callback');
  }
  const checkoutRequestId = String(stk.CheckoutRequestID ?? '').trim();
  const resultCode = Number(stk.ResultCode);
  const resultDesc = String(stk.ResultDesc ?? '').trim();
  if (!checkoutRequestId || !Number.isInteger(resultCode)) {
    throw new Error('Invalid CheckoutRequestID or ResultCode');
  }

  let amountKes: number | undefined;
  let mpesaReceiptNumber: string | undefined;
  let phoneNumber: string | undefined;
  const items = (stk.CallbackMetadata as { Item?: Array<{ Name?: string; Value?: unknown }> } | undefined)?.Item;
  if (Array.isArray(items)) {
    for (const item of items) {
      if (item.Name === 'Amount') amountKes = Number(item.Value);
      else if (item.Name === 'MpesaReceiptNumber') mpesaReceiptNumber = String(item.Value ?? '').trim();
      else if (item.Name === 'PhoneNumber') phoneNumber = String(item.Value ?? '').trim();
    }
  }
  return { checkoutRequestId, resultCode, resultDesc, amountKes, mpesaReceiptNumber, phoneNumber };
}
