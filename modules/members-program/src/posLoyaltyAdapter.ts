/**
 * SmeazyPosLoyaltyAdapter — Thin Non-Breaking Bridge to SMEazy POS.
 *
 * Connects the isolated AWS Members' Loyalty module to SMEazy POS's local Rust API
 * (`crates/smeazy-pos`) strictly through the `PosLoyaltyAdapter` interface.
 *
 * Non-Breaking Guarantees:
 * - Never touches legacy cash / mpesa / card checkout flows or thermal receipt schemas.
 * - Strictly refuses mutations when `ENABLE_MEMBERS_PROGRAM=false`.
 * - Defaults to `MANUAL_BRIDGE` fallback mode until programmatic tender integration is
 *   explicitly enabled in Phase 4.
 * - Never stores or trusts point balances locally — AWS DynamoDB is the sole source of truth.
 */

import {
  type MembersProgramConfig,
  assertMembersProgramEnabled,
  loadMembersProgramConfig,
} from './config.ts';
import type {
  ActiveOrderSnapshot,
  ApplyMemberDiscountAndTenderParams,
  ApplyMemberDiscountAndTenderResult,
  ManualBridgeInstruction,
  PosLoyaltyAdapter,
} from './types.ts';

/** Raw shape returned by SMEazy POS `GET /pos/orders/:id` wrapped in `ApiResponse<T>`. */
export interface SmeazyOrderItemDto {
  id: string;
  item_id?: string | null;
  name: string;
  sku?: string | null;
  quantity: number;
  unit_price: number;
  discount: number;
}

export interface SmeazyOrderDto {
  id: string;
  status: string;
  total_amount: number;
  discount: number;
  items: SmeazyOrderItemDto[];
}

export interface SmeazyCheckoutResultDto {
  order_id: string;
  status: string;
  total: number;
  paid: number;
  balance_due: number;
}

/**
 * Transport abstraction so this module stays decoupled from React, Zustand, or Axios.
 * Can be backed by SMEazy's existing local Rust API (`http://127.0.0.1:8000`) or mocked in tests.
 */
export interface SmeazyPosTransport {
  getOrder(orderId: string): Promise<SmeazyOrderDto>;
  applyOrderDiscount(orderId: string, discountKes: number): Promise<void>;
  checkoutOrder(
    orderId: string,
    payload: {
      payments: Array<{ method: string; amount: number; reference?: string }>;
      allow_partial?: boolean;
    },
  ): Promise<SmeazyCheckoutResultDto>;
}

export interface SmeazyPosLoyaltyAdapterOptions {
  transport: SmeazyPosTransport;
  config?: Partial<MembersProgramConfig>;
  /**
   * Optional callback invoked in `MANUAL_BRIDGE` mode so the waitstaff UI can display
   * the approved AWS `externalReceiptRef` and discounted amount to close the ticket manually.
   */
  onManualBridgeInstruction?: (instruction: ManualBridgeInstruction) => void;
}

function roundKes(value: number): number {
  return Math.round(value * 100) / 100;
}

export class SmeazyPosLoyaltyAdapter implements PosLoyaltyAdapter {
  private readonly transport: SmeazyPosTransport;
  private readonly config: MembersProgramConfig;
  private readonly onManualBridgeInstruction?: (instruction: ManualBridgeInstruction) => void;
  private lastManualInstruction: ManualBridgeInstruction | null = null;

  constructor(options: SmeazyPosLoyaltyAdapterOptions) {
    this.transport = options.transport;
    this.config = loadMembersProgramConfig(options.config);
    this.onManualBridgeInstruction = options.onManualBridgeInstruction;
  }

  /** Returns the latest MANUAL_BRIDGE instruction emitted, if any. */
  getLastManualBridgeInstruction(): ManualBridgeInstruction | null {
    return this.lastManualInstruction;
  }

  /**
   * Reads the current open POS order from SMEazy POS without modifying it.
   */
  async getActiveOrder(orderId: string): Promise<ActiveOrderSnapshot> {
    assertMembersProgramEnabled('getActiveOrder', this.config);

    const order = await this.transport.getOrder(orderId);
    if (order.status !== 'open') {
      throw new Error(`Order ${orderId} is not open (current status: ${order.status})`);
    }

    const netTotalKes = roundKes(Math.max(0, order.total_amount - (order.discount ?? 0)));

    return {
      orderId: order.id,
      totalKes: netTotalKes,
      items: (order.items ?? []).map((it) => ({
        sku: it.sku?.trim() || it.item_id || it.name,
        qty: it.quantity,
        priceKes: roundKes(it.unit_price),
      })),
    };
  }

  /**
   * Applies an AWS-approved member discount and records the "member_points" tender.
   *
   * - In `MANUAL_BRIDGE` mode (Phase 1 default): emits display instructions with the
   *   approved `externalReceiptRef` and returns `{ closed: false }` without mutating POS state.
   * - In `PROGRAMMATIC` mode: persists the order-level discount via `POST /pos/orders/:id/discount`
   *   (preserving audit log & `pos_orders.discount`) and settles via `POST /pos/orders/:id/checkout`
   *   using `method: "member_points"` and `reference: externalReceiptRef`.
   */
  async applyMemberDiscountAndTender(
    params: ApplyMemberDiscountAndTenderParams,
  ): Promise<ApplyMemberDiscountAndTenderResult> {
    assertMembersProgramEnabled('applyMemberDiscountAndTender', this.config);

    const discountKes = roundKes(Math.max(0, params.discountKes));
    const paidViaPointsKes = roundKes(Math.max(0, params.paidViaPointsKes));

    if (!params.externalReceiptRef.trim()) {
      throw new Error('externalReceiptRef from AWS redemption is required');
    }

    if (this.config.bridgeMode === 'MANUAL_BRIDGE') {
      const instruction: ManualBridgeInstruction = {
        mode: 'MANUAL_BRIDGE',
        orderId: params.orderId,
        tenderLabel: 'Member Points',
        tenderMethod: this.config.posTenderMethod,
        discountKes,
        paidViaPointsKes,
        externalReceiptRef: params.externalReceiptRef,
        instructions:
          `AWS Loyalty Approved (${params.externalReceiptRef}). ` +
          `Apply KES ${discountKes.toFixed(2)} member discount and close order ` +
          `${params.orderId} under "Member Points" for KES ${paidViaPointsKes.toFixed(2)}.`,
      };
      this.lastManualInstruction = instruction;
      this.onManualBridgeInstruction?.(instruction);
      return { closed: false };
    }

    // PROGRAMMATIC mode — non-breaking call to SMEazy POS existing endpoints.
    // Note: persist order-level discount via POST /pos/orders/:id/discount first because
    // PosService::checkout() subtracts req.discount from total without updating pos_orders.discount.
    if (discountKes > 0) {
      const current = await this.transport.getOrder(params.orderId);
      const updatedDiscount = roundKes((current.discount ?? 0) + discountKes);
      await this.transport.applyOrderDiscount(params.orderId, updatedDiscount);
    }

    const result = await this.transport.checkoutOrder(params.orderId, {
      payments: [
        {
          method: this.config.posTenderMethod,
          amount: paidViaPointsKes,
          reference: params.externalReceiptRef,
        },
      ],
      allow_partial: false,
    });

    return { closed: result.status === 'paid' };
  }
}

/**
 * Factory for a standard HTTP transport talking to a local/LAN SMEazy POS Rust API.
 */
export function createHttpSmeazyPosTransport(options: {
  baseUrl: string;
  getPosJwt: () => Promise<string> | string;
  fetchFn?: typeof fetch;
}): SmeazyPosTransport {
  const base = options.baseUrl.replace(/\/+$/, '');
  const fetchFn = options.fetchFn ?? globalThis.fetch.bind(globalThis);

  async function request<T>(method: 'GET' | 'PUT' | 'POST', path: string, body?: unknown): Promise<T> {
    const jwt = await options.getPosJwt();
    const res = await fetchFn(`${base}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${jwt}`,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const json = (await res.json()) as { data?: T; error?: string; message?: string };
    if (!res.ok) {
      throw new Error(json?.error || json?.message || `SMEazy POS request failed (${res.status})`);
    }
    return (json.data ?? (json as unknown as T));
  }

  return {
    getOrder: (orderId) => request<SmeazyOrderDto>('GET', `/pos/orders/${encodeURIComponent(orderId)}`),
    applyOrderDiscount: async (orderId, discountKes) => {
      await request('POST', `/pos/orders/${encodeURIComponent(orderId)}/discount`, {
        discount: discountKes,
      });
    },
    checkoutOrder: (orderId, payload) =>
      request<SmeazyCheckoutResultDto>(
        'POST',
        `/pos/orders/${encodeURIComponent(orderId)}/checkout`,
        payload,
      ),
  };
}
