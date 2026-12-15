import assert from 'node:assert/strict';
import test from 'node:test';
import type { APIGatewayProxyEventV2, SQSEvent } from 'aws-lambda';
import {
  MembersProgramDisabledError,
  SmeazyPosLoyaltyAdapter,
  type ManualBridgeInstruction,
  type SmeazyPosTransport,
} from '../../../modules/members-program/src/index.ts';
import { SimulatedNtag21xTag } from '../../../tools/card-provisioner/src/acr122u.ts';
import {
  Pn532SerialClient,
  SimulatedPn532M1Transport,
} from '../../../tools/card-provisioner/src/pn532Serial.ts';
import { createCardAdminHandler } from '../src/handlers/cardAdmin.ts';
import { createMemberPortalHandler } from '../src/handlers/memberPortal.ts';
import { createMpesaConsumerHandler } from '../src/handlers/mpesaConsumer.ts';
import { createMpesaWebhookHandler, type SqsPublisher } from '../src/handlers/mpesaWebhook.ts';
import { createPosQuoteHandler } from '../src/handlers/posQuote.ts';
import { createPosRedeemHandler } from '../src/handlers/posRedeem.ts';
import { createStkReconcilerHandler } from '../src/handlers/stkReconciler.ts';
import { createWalletTopupHandler } from '../src/handlers/walletTopup.ts';
import type { DarajaClient, StkQueryResponse } from '../src/lib/daraja.ts';
import { Keys, type CardMetaItem } from '../src/lib/dynamo.ts';
import {
  buildNtag21xWritePlan,
  deriveCardPassword,
  deriveCardToken,
  parseNtag21xTapPayload,
  verifyCardToken,
} from '../src/lib/ntag21x.ts';
import { StaticConfigProvider, type MembersRuntimeConfig } from '../src/lib/ssm.ts';
import { InMemoryDynamoTransactStore } from './inMemoryDynamo.ts';

const TEST_CONFIG: MembersRuntimeConfig = {
  kesToPointsRate: 1,
  pinThresholdPoints: 500,
  requireMemberPin: false,
  discountRules: {
    defaultDiscountPct: 10,
    skuOverrides: {
      'TUSKER-500': { memberPriceKes: 250 },
    },
  },
  hmacMasterKey: 'test-ntag21x-master-hmac-secret-key-2026-0123456789abcdef',
  webhookSecretToken: 'daraja-webhook-secret-9f8e7d6c5b4a',
  darajaConsumerKey: 'sandbox-key',
  darajaConsumerSecret: 'sandbox-secret',
  darajaPasskey: 'sandbox-passkey',
  darajaShortcode: '174379',
  tapBaseUrl: 'https://members.smeazypos.app',
};

function makeApiEvent(params: {
  method: string;
  path: string;
  body?: unknown;
  query?: Record<string, string>;
  pathParameters?: Record<string, string>;
  caller?: { sub: string; memberId?: string; groups: string[]; phone?: string; name?: string };
}): APIGatewayProxyEventV2 {
  return {
    version: '2.0',
    routeKey: `${params.method} ${params.path}`,
    rawPath: params.path,
    rawQueryString: '',
    headers: { 'content-type': 'application/json' },
    queryStringParameters: params.query,
    pathParameters: params.pathParameters,
    body: params.body !== undefined ? JSON.stringify(params.body) : undefined,
    isBase64Encoded: false,
    requestContext: {
      accountId: '000000000000',
      apiId: 'test-api',
      domainName: 'api.members.local',
      domainPrefix: 'api',
      http: {
        method: params.method,
        path: params.path,
        protocol: 'HTTP/1.1',
        sourceIp: '127.0.0.1',
        userAgent: 'test',
      },
      requestId: 'req-1',
      routeKey: `${params.method} ${params.path}`,
      stage: '$default',
      time: new Date().toISOString(),
      timeEpoch: Date.now(),
      authorizer: params.caller
        ? {
            jwt: {
              claims: {
                sub: params.caller.sub,
                'custom:member_id': params.caller.memberId ?? params.caller.sub,
                'cognito:groups': params.caller.groups,
                phone_number: params.caller.phone ?? '+254712345678',
                name: params.caller.name ?? 'Test User',
              },
              scopes: [],
            },
          }
        : undefined,
    },
  } as unknown as APIGatewayProxyEventV2;
}

function makeDarajaCallbackBody(params: {
  checkoutRequestId: string;
  resultCode: number;
  resultDesc: string;
  amount?: number;
  receipt?: string;
  phone?: string;
}) {
  return {
    Body: {
      stkCallback: {
        MerchantRequestID: 'MR-001',
        CheckoutRequestID: params.checkoutRequestId,
        ResultCode: params.resultCode,
        ResultDesc: params.resultDesc,
        CallbackMetadata:
          params.resultCode === 0
            ? {
                Item: [
                  { Name: 'Amount', Value: params.amount },
                  { Name: 'MpesaReceiptNumber', Value: params.receipt },
                  { Name: 'PhoneNumber', Value: params.phone ?? '254712345678' },
                ],
              }
            : undefined,
      },
    },
  };
}

test('NTAG 213/215/216 hardware ASCII mirror, PWD write-protection, and HMAC verification', () => {
  for (const chipType of ['NTAG213', 'NTAG215', 'NTAG216'] as const) {
    const uid = '04A1B2C3D4E5F6';
    const memberId = 'member-001';
    const keyId = 'k-2026-v1';
    const token = deriveCardToken(TEST_CONFIG.hmacMasterKey, uid, keyId, memberId);
    const { pwdHex, packHex } = deriveCardPassword(TEST_CONFIG.hmacMasterKey, uid);

    const plan = buildNtag21xWritePlan({
      chipType,
      tapBaseUrl: TEST_CONFIG.tapBaseUrl,
      cardToken: token,
      pwdHex,
      packHex,
      expectedUid: uid,
    });

    const tag = new SimulatedNtag21xTag(uid, chipType);
    tag.applyWritePlan(plan);

    // After provisioning, AUTH0=0x04 must block unauthenticated writes!
    assert.throws(() => tag.writePage(0x04, 'DEADBEEF'), /PWD-protected/);

    // RF taps remain open and dynamically increment the 24-bit monotonic counter inside the NDEF URI!
    const tap1 = tag.tap();
    const tap2 = tag.tap();
    assert.ok(tap1.ndefUri?.includes(`${uid}x000001`));
    assert.ok(tap2.ndefUri?.includes(`${uid}x000002`));

    const parsed = parseNtag21xTapPayload(tap2.ndefUri!, { hardwareUid: tap2.uid, chipType });
    assert.equal(parsed.uid, uid);
    assert.equal(parsed.ctr, 2);
    assert.equal(
      verifyCardToken(TEST_CONFIG.hmacMasterKey, uid, keyId, memberId, parsed.cardToken),
      true,
    );
    assert.equal(
      verifyCardToken(TEST_CONFIG.hmacMasterKey, uid, keyId, memberId, 'forgedToken123456789012345'),
      false,
    );
  }
});

test('E2E M-Pesa Daraja Sandbox Top-Up -> Webhook -> SQS -> Atomic Credit -> Duplicate Rejection + 3m Reconciler', async () => {
  const store = new InMemoryDynamoTransactStore();
  const cfgProvider = new StaticConfigProvider(TEST_CONFIG);
  const queuedMessages: string[] = [];
  const mockSqs: SqsPublisher = {
    async sendMessage(_q, body) {
      queuedMessages.push(body);
    },
  };

  let stkSeq = 0;
  const queryResponses = new Map<string, StkQueryResponse>();
  const mockDaraja: DarajaClient = {
    async initiateStkPush() {
      stkSeq += 1;
      return {
        MerchantRequestID: `MR-${stkSeq}`,
        CheckoutRequestID: `ws_CO_TEST_${stkSeq}`,
        ResponseCode: '0',
        ResponseDescription: 'Success. Request accepted for processing',
        CustomerMessage: 'Success. Request accepted for processing',
      };
    },
    async queryStkStatus(checkoutRequestId) {
      return (
        queryResponses.get(checkoutRequestId) ?? {
          ResponseCode: '0',
          ResponseDescription: 'Pending',
          CheckoutRequestID: checkoutRequestId,
        }
      );
    },
  };

  let clockMs = Date.parse('2026-12-09T09:00:00.000Z');
  const now = () => new Date(clockMs);

  const cardAdmin = createCardAdminHandler({ store, configProvider: cfgProvider, now });
  const topupHandler = createWalletTopupHandler({
    store,
    configProvider: cfgProvider,
    createDarajaClient: () => mockDaraja,
    callbackBaseUrl: 'https://api.members.test',
    now,
  });
  const webhookHandler = createMpesaWebhookHandler({
    configProvider: cfgProvider,
    sqs: mockSqs,
    queueUrl: 'https://sqs.test/mpesa',
  });
  const consumerHandler = createMpesaConsumerHandler({ store, configProvider: cfgProvider, now });
  const portalHandler = createMemberPortalHandler({ store, configProvider: cfgProvider, now });
  const reconcilerHandler = createStkReconcilerHandler({
    store,
    configProvider: cfgProvider,
    createDarajaClient: () => mockDaraja,
    now,
  });

  // 1. Register member
  const regRes = await cardAdmin(
    makeApiEvent({
      method: 'POST',
      path: '/v1/members/register',
      body: { name: 'Amina Ochieng', phone: '254712345678' },
      caller: { sub: 'waiter-1', groups: ['Waitstaff'] },
    }),
  );
  assert.equal(regRes.statusCode, 201);
  const { member_id: memberId } = JSON.parse(regRes.body!);

  // 2. Member initiates M-Pesa STK Push top-up for KES 2,000
  const topupRes = await topupHandler(
    makeApiEvent({
      method: 'POST',
      path: '/v1/wallet/topup',
      body: { amount_kes: 2000, phone: '254712345678' },
      caller: { sub: memberId, memberId, groups: ['Members'] },
    }),
  );
  assert.equal(topupRes.statusCode, 200);
  const topupBody = JSON.parse(topupRes.body!);
  assert.equal(topupBody.checkout_request_id, 'ws_CO_TEST_1');

  // 3. Reject invalid webhook path secret token
  const badWebhook = await webhookHandler(
    makeApiEvent({
      method: 'POST',
      path: '/v1/webhooks/mpesa/callback/wrong-token',
      pathParameters: { webhookToken: 'wrong-token' },
      body: makeDarajaCallbackBody({
        checkoutRequestId: 'ws_CO_TEST_1',
        resultCode: 0,
        resultDesc: 'OK',
        amount: 2000,
        receipt: 'UAB9990001',
      }),
    }),
  );
  assert.equal(badWebhook.statusCode, 403);

  // 4. Valid Daraja webhook enqueues SQS & responds immediately with ResultCode 0
  const callbackPayload = makeDarajaCallbackBody({
    checkoutRequestId: 'ws_CO_TEST_1',
    resultCode: 0,
    resultDesc: 'The service request is processed successfully.',
    amount: 2000,
    receipt: 'UAB9990001',
  });
  const goodWebhook = await webhookHandler(
    makeApiEvent({
      method: 'POST',
      path: `/v1/webhooks/mpesa/callback/${TEST_CONFIG.webhookSecretToken}`,
      pathParameters: { webhookToken: TEST_CONFIG.webhookSecretToken },
      body: callbackPayload,
    }),
  );
  assert.equal(goodWebhook.statusCode, 200);
  assert.deepEqual(JSON.parse(goodWebhook.body!), { ResultCode: 0, ResultDesc: 'Accepted' });
  assert.equal(queuedMessages.length, 1);

  // 5. SQS Consumer atomically credits 2,000 points
  const sqsEvent = {
    Records: [{ messageId: 'm1', body: queuedMessages[0] }],
  } as unknown as SQSEvent;
  const consume1 = await consumerHandler(sqsEvent);
  assert.equal(consume1.batchItemFailures.length, 0);

  // 6. Duplicate callback replay must NOT double-credit!
  const consume2 = await consumerHandler(sqsEvent);
  assert.equal(consume2.batchItemFailures.length, 0);

  const profileRes = await portalHandler(
    makeApiEvent({
      method: 'GET',
      path: '/v1/member/profile',
      caller: { sub: memberId, memberId, groups: ['Members'] },
    }),
  );
  assert.equal(JSON.parse(profileRes.body!).points_balance, 2000);

  // 7. Test 3-minute EventBridge Reconciler (1 paid via query, 1 cancelled by user)
  const topup2 = await topupHandler(
    makeApiEvent({
      method: 'POST',
      path: '/v1/wallet/topup',
      body: { amount_kes: 500, phone: '254712345678' },
      caller: { sub: memberId, memberId, groups: ['Members'] },
    }),
  );
  const topup3 = await topupHandler(
    makeApiEvent({
      method: 'POST',
      path: '/v1/wallet/topup',
      body: { amount_kes: 750, phone: '254712345678' },
      caller: { sub: memberId, memberId, groups: ['Members'] },
    }),
  );
  const id2 = JSON.parse(topup2.body!).checkout_request_id;
  const id3 = JSON.parse(topup3.body!).checkout_request_id;

  queryResponses.set(id2, {
    ResponseCode: '0',
    ResponseDescription: 'Success',
    CheckoutRequestID: id2,
    ResultCode: '0',
    ResultDesc: 'Processed',
    MpesaReceiptNumber: 'UAB9990002',
  });
  queryResponses.set(id3, {
    ResponseCode: '0',
    ResponseDescription: 'Cancelled',
    CheckoutRequestID: id3,
    ResultCode: '1032',
    ResultDesc: 'Request cancelled by user',
  });

  // Advance clock by 4 minutes so both locks are stale (> 3 mins)
  clockMs += 4 * 60 * 1000;
  const recon = await reconcilerHandler();
  assert.equal(recon.checked, 2);
  assert.equal(recon.credited, 1);
  assert.equal(recon.failed, 1);

  const profileAfterRecon = JSON.parse(
    (
      await portalHandler(
        makeApiEvent({
          method: 'GET',
          path: '/v1/member/profile',
          caller: { sub: memberId, memberId, groups: ['Members'] },
        }),
      )
    ).body!,
  );
  assert.equal(profileAfterRecon.points_balance, 2500);
});

test('E2E NTAG 21x Provision -> PosLoyaltyAdapter (Feature Flag + MANUAL_BRIDGE + PROGRAMMATIC) -> Optional 2FA PIN -> Replay Block -> Freeze Lost Card', async () => {
  const store = new InMemoryDynamoTransactStore();
  // Explicitly enable optional 2FA gate to verify REQUIRE_MEMBER_PIN=true remains intact for future phase
  const cfgProvider = new StaticConfigProvider({ ...TEST_CONFIG, requireMemberPin: true });
  const cardAdmin = createCardAdminHandler({ store, configProvider: cfgProvider });
  const portalHandler = createMemberPortalHandler({ store, configProvider: cfgProvider });
  const quoteHandler = createPosQuoteHandler({ store, configProvider: cfgProvider });
  const redeemHandler = createPosRedeemHandler({ store, configProvider: cfgProvider });
  const consumerHandler = createMpesaConsumerHandler({ store, configProvider: cfgProvider });
  const topupHandler = createWalletTopupHandler({
    store,
    configProvider: cfgProvider,
    createDarajaClient: () => ({
      async initiateStkPush() {
        return {
          MerchantRequestID: 'MR-9',
          CheckoutRequestID: 'ws_CO_TOPUP_9',
          ResponseCode: '0',
          ResponseDescription: 'Accepted',
        };
      },
      async queryStkStatus(id) {
        return { ResponseCode: '0', ResponseDescription: 'OK', CheckoutRequestID: id };
      },
    }),
    callbackBaseUrl: 'https://api.members.test',
  });

  // 1. Verify hard guardrail: PosLoyaltyAdapter refuses execution when ENABLE_MEMBERS_PROGRAM=false
  const mockPosState = {
    orderId: 'ORD-555',
    discount: 0,
    totalAmount: 1000,
    status: 'open',
    recordedPayments: [] as Array<{ method: string; amount: number; reference?: string }>,
  };
  const posTransport: SmeazyPosTransport = {
    async getOrder(orderId) {
      return {
        id: orderId,
        status: mockPosState.status,
        total_amount: mockPosState.totalAmount,
        discount: mockPosState.discount,
        items: [
          { id: 'l1', item_id: 'i1', name: 'Tusker Lager', sku: 'TUSKER-500', quantity: 2, unit_price: 300, discount: 0 },
          { id: 'l2', item_id: 'i2', name: 'Chips', sku: 'CHIPS-01', quantity: 1, unit_price: 400, discount: 0 },
        ],
      };
    },
    async applyOrderDiscount(_orderId, discountKes) {
      mockPosState.discount = discountKes;
    },
    async checkoutOrder(orderId, payload) {
      mockPosState.recordedPayments.push(...payload.payments);
      mockPosState.status = 'paid';
      return {
        order_id: orderId,
        status: 'paid',
        total: mockPosState.totalAmount - mockPosState.discount,
        paid: payload.payments.reduce((s, p) => s + p.amount, 0),
        balance_due: 0,
      };
    },
  };

  const disabledAdapter = new SmeazyPosLoyaltyAdapter({
    transport: posTransport,
    config: { enabled: false },
  });
  await assert.rejects(
    () => disabledAdapter.getActiveOrder('ORD-555'),
    MembersProgramDisabledError,
  );

  // 2. Enroll member, set PIN (4321), top up 1,500 points, and provision an NTAG 215 card
  const regRes = await cardAdmin(
    makeApiEvent({
      method: 'POST',
      path: '/v1/members/register',
      body: { name: 'Brian Kamau', phone: '254722111222', initial_pin: '4321' },
      caller: { sub: 'waiter-1', groups: ['Waitstaff'] },
    }),
  );
  const { member_id: memberId } = JSON.parse(regRes.body!);

  await topupHandler(
    makeApiEvent({
      method: 'POST',
      path: '/v1/wallet/topup',
      body: { amount_kes: 1500, phone: '254722111222' },
      caller: { sub: memberId, memberId, groups: ['Members'] },
    }),
  );
  await consumerHandler({
    Records: [
      {
        messageId: 'msg-topup',
        body: JSON.stringify(
          makeDarajaCallbackBody({
            checkoutRequestId: 'ws_CO_TOPUP_9',
            resultCode: 0,
            resultDesc: 'OK',
            amount: 1500,
            receipt: 'UAB7771500',
            phone: '254722111222',
          }),
        ),
      },
    ],
  } as unknown as SQSEvent);

  // Simulate blank NTAG 215 tapped on smartphone -> provision -> write plan to card
  const card = new SimulatedNtag21xTag('04998877665544', 'NTAG215');
  const provRes = await cardAdmin(
    makeApiEvent({
      method: 'POST',
      path: '/v1/cards/provision',
      body: {
        member_id: memberId,
        card_uid: card.uid,
        chip_type: card.chipType,
        originality_sig_hex: card.originalitySigHex,
        label: 'VIP Gold Card',
      },
      caller: { sub: 'waiter-1', groups: ['Waitstaff'] },
    }),
  );
  assert.equal(provRes.statusCode, 201);
  const provisioned = JSON.parse(provRes.body!);
  card.applyWritePlan(provisioned.write_plan);

  // 3. Read open POS order via PosLoyaltyAdapter & quote with SKU override (2x Tusker @ 250 = 500 + Chips 400*0.9 = 360 => 860 KES!)
  const enabledAdapter = new SmeazyPosLoyaltyAdapter({
    transport: posTransport,
    config: { enabled: true, bridgeMode: 'PROGRAMMATIC' },
  });
  const activeOrder = await enabledAdapter.getActiveOrder('ORD-555');
  assert.equal(activeOrder.totalKes, 1000);

  const quoteRes = await quoteHandler(
    makeApiEvent({
      method: 'POST',
      path: '/v1/pos/quote',
      body: {
        pos_order_id: activeOrder.orderId,
        regular_total_kes: activeOrder.totalKes,
        line_items: activeOrder.items.map((it) => ({
          sku: it.sku,
          qty: it.qty,
          price_kes: it.priceKes,
        })),
      },
      caller: { sub: 'waiter-1', groups: ['Waitstaff'] },
    }),
  );
  assert.equal(quoteRes.statusCode, 200);
  const quote = JSON.parse(quoteRes.body!);
  assert.equal(quote.member_total_kes, 860);
  assert.equal(quote.discount_applied_kes, 140);
  assert.equal(quote.points_required, 860);

  // 4. Tap NTAG 215 card on smartphone (ctr = 1)
  const tap1 = card.tap();
  assert.equal(tap1.counter, 1);

  // 4a. Above 500-point PIN threshold -> missing PIN rejected without mutating wallet/counter
  const noPinRes = await redeemHandler(
    makeApiEvent({
      method: 'POST',
      path: '/v1/pos/redeem',
      body: {
        quote_id: quote.quote_id,
        pos_order_id: 'ORD-555',
        idempotency_key: 'idem-ord-555',
        nfc_tap_payload: tap1.ndefUri,
        hardware_uid: tap1.uid,
      },
      caller: { sub: 'waiter-1', groups: ['Waitstaff'] },
    }),
  );
  assert.equal(noPinRes.statusCode, 400);
  assert.equal(JSON.parse(noPinRes.body!).code, 'PIN_REQUIRED');

  // 4b. UID spoofing mismatch rejected
  const spoofRes = await redeemHandler(
    makeApiEvent({
      method: 'POST',
      path: '/v1/pos/redeem',
      body: {
        quote_id: quote.quote_id,
        pos_order_id: 'ORD-555',
        idempotency_key: 'idem-ord-555',
        nfc_tap_payload: tap1.ndefUri,
        hardware_uid: '04FFFFFFFFFFFF',
        member_pin: '4321',
      },
      caller: { sub: 'waiter-1', groups: ['Waitstaff'] },
    }),
  );
  assert.equal(spoofRes.statusCode, 403);
  assert.equal(JSON.parse(spoofRes.body!).code, 'UID_MISMATCH');

  // 4c. Valid PIN -> APPROVED atomically!
  const redeemRes = await redeemHandler(
    makeApiEvent({
      method: 'POST',
      path: '/v1/pos/redeem',
      body: {
        quote_id: quote.quote_id,
        pos_order_id: 'ORD-555',
        idempotency_key: 'idem-ord-555',
        nfc_tap_payload: tap1.ndefUri,
        hardware_uid: tap1.uid,
        member_pin: '4321',
      },
      caller: { sub: 'waiter-1', groups: ['Waitstaff'] },
    }),
  );
  assert.equal(redeemRes.statusCode, 200);
  const approved = JSON.parse(redeemRes.body!);
  assert.equal(approved.status, 'APPROVED');
  assert.equal(approved.remaining_points, 640);
  assert.equal(approved.member_name, 'Brian Kamau');

  // 5. Apply tender in MANUAL_BRIDGE mode (returns closed: false + instruction) and PROGRAMMATIC mode (closes POS ticket!)
  let emittedManual: ManualBridgeInstruction | null = null;
  const manualAdapter = new SmeazyPosLoyaltyAdapter({
    transport: posTransport,
    config: { enabled: true, bridgeMode: 'MANUAL_BRIDGE' },
    onManualBridgeInstruction: (i) => {
      emittedManual = i;
    },
  });
  const manualRes = await manualAdapter.applyMemberDiscountAndTender({
    orderId: 'ORD-555',
    discountKes: quote.discount_applied_kes,
    paidViaPointsKes: quote.member_total_kes,
    externalReceiptRef: approved.receipt_ref,
  });
  assert.equal(manualRes.closed, false);
  assert.equal(emittedManual!.externalReceiptRef, approved.receipt_ref);
  assert.equal(mockPosState.status, 'open');

  const progRes = await enabledAdapter.applyMemberDiscountAndTender({
    orderId: 'ORD-555',
    discountKes: quote.discount_applied_kes,
    paidViaPointsKes: quote.member_total_kes,
    externalReceiptRef: approved.receipt_ref,
  });
  assert.equal(progRes.closed, true);
  assert.equal(mockPosState.status, 'paid');
  assert.equal(mockPosState.discount, 140);
  assert.equal(mockPosState.recordedPayments[0].method, 'member_points');
  assert.equal(mockPosState.recordedPayments[0].amount, 860);
  assert.equal(mockPosState.recordedPayments[0].reference, approved.receipt_ref);

  // 6. Replay Attack Test: replaying tap1 (ctr=1) on a new quote must be rejected 409 REPLAY_DETECTED!
  const q2 = JSON.parse(
    (
      await quoteHandler(
        makeApiEvent({
          method: 'POST',
          path: '/v1/pos/quote',
          body: { pos_order_id: 'ORD-556', regular_total_kes: 200 },
          caller: { sub: 'waiter-1', groups: ['Waitstaff'] },
        }),
      )
    ).body!,
  );
  const replayRes = await redeemHandler(
    makeApiEvent({
      method: 'POST',
      path: '/v1/pos/redeem',
      body: {
        quote_id: q2.quote_id,
        pos_order_id: 'ORD-556',
        idempotency_key: 'idem-ord-556',
        nfc_tap_payload: tap1.ndefUri,
        hardware_uid: tap1.uid,
        member_pin: '4321',
      },
      caller: { sub: 'waiter-1', groups: ['Waitstaff'] },
    }),
  );
  assert.equal(replayRes.statusCode, 409);
  assert.equal(JSON.parse(replayRes.body!).code, 'REPLAY_DETECTED');
  const cardMetaAfterReplay = await store.getItem<CardMetaItem>(Keys.cardMeta(card.uid));
  assert.equal(cardMetaAfterReplay?.replay_attempts, 1);

  // 7. Insufficient Points Test (640 available, trying to spend 900 -> atomic rollback, last_ctr remains 1)
  const tap2 = card.tap(); // ctr = 2
  const q3 = JSON.parse(
    (
      await quoteHandler(
        makeApiEvent({
          method: 'POST',
          path: '/v1/pos/quote',
          body: { pos_order_id: 'ORD-557', regular_total_kes: 1000 },
          caller: { sub: 'waiter-1', groups: ['Waitstaff'] },
        }),
      )
    ).body!,
  );
  const insufRes = await redeemHandler(
    makeApiEvent({
      method: 'POST',
      path: '/v1/pos/redeem',
      body: {
        quote_id: q3.quote_id,
        pos_order_id: 'ORD-557',
        idempotency_key: 'idem-ord-557',
        nfc_tap_payload: tap2.ndefUri,
        hardware_uid: tap2.uid,
        member_pin: '4321',
      },
      caller: { sub: 'waiter-1', groups: ['Waitstaff'] },
    }),
  );
  assert.equal(insufRes.statusCode, 400);
  assert.equal(JSON.parse(insufRes.body!).code, 'INSUFFICIENT_POINTS');
  assert.equal((await store.getItem<CardMetaItem>(Keys.cardMeta(card.uid)))?.last_ctr, 1);

  // 8. One-Tap Freeze Lost Card blocks subsequent valid taps immediately!
  const freezeRes = await portalHandler(
    makeApiEvent({
      method: 'POST',
      path: '/v1/member/cards/freeze',
      body: { reason: 'Lost card at poolside' },
      caller: { sub: memberId, memberId, groups: ['Members'] },
    }),
  );
  assert.equal(freezeRes.statusCode, 200);
  assert.deepEqual(JSON.parse(freezeRes.body!).revoked_card_uids, [card.uid]);

  const tap3 = card.tap(); // ctr = 3
  const afterFreeze = await redeemHandler(
    makeApiEvent({
      method: 'POST',
      path: '/v1/pos/redeem',
      body: {
        quote_id: q2.quote_id,
        pos_order_id: 'ORD-556',
        idempotency_key: 'idem-ord-556-after-freeze',
        nfc_tap_payload: tap3.ndefUri,
        hardware_uid: tap3.uid,
      },
      caller: { sub: 'waiter-1', groups: ['Waitstaff'] },
    }),
  );
  assert.equal(afterFreeze.statusCode, 403);
  assert.equal(JSON.parse(afterFreeze.body!).code, 'CARD_REVOKED');
});

test('E2E MIFARE Classic 1K (PN532 Block 4) + 1FA Card-Only Checkout (Sufficient -> Auto-Charge; Insufficient -> Shortfall & Zero Charge)', async () => {
  const store = new InMemoryDynamoTransactStore();
  // Default config has requireMemberPin: false (1FA card-only checkout!)
  const cfgProvider = new StaticConfigProvider(TEST_CONFIG);
  const cardAdmin = createCardAdminHandler({ store, configProvider: cfgProvider });
  const quoteHandler = createPosQuoteHandler({ store, configProvider: cfgProvider });
  const redeemHandler = createPosRedeemHandler({ store, configProvider: cfgProvider });
  const consumerHandler = createMpesaConsumerHandler({ store, configProvider: cfgProvider });
  const topupHandler = createWalletTopupHandler({
    store,
    configProvider: cfgProvider,
    createDarajaClient: () => ({
      async initiateStkPush() {
        return {
          MerchantRequestID: 'MR-M1',
          CheckoutRequestID: 'ws_CO_M1_TOPUP',
          ResponseCode: '0',
          ResponseDescription: 'Accepted',
        };
      },
      async queryStkStatus(id) {
        return { ResponseCode: '0', ResponseDescription: 'OK', CheckoutRequestID: id };
      },
    }),
    callbackBaseUrl: 'https://api.members.test',
  });

  // 1. Register member WITHOUT a PIN (1FA mode!) & credit 1,000 points
  const regRes = await cardAdmin(
    makeApiEvent({
      method: 'POST',
      path: '/v1/members/register',
      body: { name: 'Grace Wanjiku', phone: '254722334455' },
      caller: { sub: 'cashier-1', groups: ['Waitstaff'] },
    }),
  );
  assert.equal(regRes.statusCode, 201);
  const memberId = JSON.parse(regRes.body!).member_id;

  await topupHandler(
    makeApiEvent({
      method: 'POST',
      path: '/v1/wallet/topup',
      body: { amount_kes: 1000, phone: '254722334455' },
      caller: { sub: memberId, memberId, groups: ['Members'] },
    }),
  );
  await consumerHandler({
    Records: [
      {
        messageId: 'm1-credit',
        body: JSON.stringify(
          makeDarajaCallbackBody({
            checkoutRequestId: 'ws_CO_M1_TOPUP',
            resultCode: 0,
            resultDesc: 'OK',
            amount: 1000,
            receipt: 'M1CREDIT001',
            phone: '254722334455',
          }),
        ),
      },
    ],
  } as unknown as SQSEvent);

  // 2. Safe 2-phase MIFARE Classic 1K provisioning: Prepare -> Write & Verify Block 4 via PN532 -> Commit!
  const transport = new SimulatedPn532M1Transport({ uidHex: 'A1B2C3D4', sak: 0x08, keyMode: 'ndef' });
  const pn532 = new Pn532SerialClient(transport);
  await pn532.wakeup();
  await pn532.configureSam();
  const blankCard = await pn532.readMifareBlock4();
  assert.equal(blankCard.isBlank, true);

  const prepRes = await cardAdmin(
    makeApiEvent({
      method: 'POST',
      path: '/v1/admin/cards/provision',
      body: {
        member_id: memberId,
        card_uid: blankCard.uid,
        chip_type: 'MIFARE_CLASSIC_1K',
        phase: 'prepare',
      },
      caller: { sub: 'cashier-1', groups: ['Waitstaff'] },
    }),
  );
  assert.equal(prepRes.statusCode, 200);
  const prepared = JSON.parse(prepRes.body!);
  assert.equal(prepared.status, 'PENDING_WRITE');
  assert.match(prepared.block4_token_hex, /^[0-9A-F]{32}$/);
  // Card is NOT yet bound in DynamoDB before physical write succeeds!
  assert.equal(await store.getItem(Keys.cardMeta('A1B2C3D4')), null);

  // Write 16-byte token to Sector 1, Block 4 & verify read-back via PN532
  const written = await pn532.provisionMifareBlock4(prepared.block4_token_hex, blankCard.uid);
  assert.equal(written.verified, true);

  // Commit binding to DynamoDB CARD#A1B2C3D4
  const commitRes = await cardAdmin(
    makeApiEvent({
      method: 'POST',
      path: '/v1/admin/cards/provision',
      body: {
        member_id: memberId,
        card_uid: written.uid,
        chip_type: 'MIFARE_CLASSIC_1K',
        phase: 'commit',
        key_id: prepared.key_id,
        block4_token_hex: written.block4TokenHex,
        verified_readback: true,
      },
      caller: { sub: 'cashier-1', groups: ['Waitstaff'] },
    }),
  );
  assert.equal(commitRes.statusCode, 201);
  const storedCard = await store.getItem<CardMetaItem>(Keys.cardMeta('A1B2C3D4'));
  assert.equal(storedCard?.chip_type, 'MIFARE_CLASSIC_1K');
  assert.ok(storedCard?.block4_token_hash);

  // 3. Tap M1 card at POS checkout -> Quote authenticates card & previews sufficient balance (1FA)
  const tapRead = await pn532.readMifareBlock4();
  const quoteRes = await quoteHandler(
    makeApiEvent({
      method: 'POST',
      path: '/v1/pos/quote',
      body: {
        pos_order_id: 'ORD-M1-100',
        regular_total_kes: 700,
        card_uid: tapRead.uid,
        block4_token_hex: tapRead.block4TokenHex,
      },
      caller: { sub: 'cashier-1', groups: ['Waitstaff'] },
    }),
  );
  assert.equal(quoteRes.statusCode, 200);
  const q1 = JSON.parse(quoteRes.body!);
  assert.equal(q1.member_name, 'Grace Wanjiku');
  assert.equal(q1.member_points_balance, 1000);
  assert.equal(q1.points_required, 630);
  assert.equal(q1.sufficient_points, true);
  assert.equal(q1.points_shortfall, 0);
  assert.equal(q1.require_member_pin, false);

  // 4. Forged Block 4 token must be rejected 403 INVALID_CARD_TOKEN
  const forgedRes = await redeemHandler(
    makeApiEvent({
      method: 'POST',
      path: '/v1/pos/redeem',
      body: {
        quote_id: q1.quote_id,
        pos_order_id: 'ORD-M1-100',
        idempotency_key: 'idem-m1-forged',
        card_uid: tapRead.uid,
        block4_token_hex: 'DEADBEEFDEADBEEFDEADBEEFDEADBEEF',
      },
      caller: { sub: 'cashier-1', groups: ['Waitstaff'] },
    }),
  );
  assert.equal(forgedRes.statusCode, 403);
  assert.equal(JSON.parse(forgedRes.body!).code, 'INVALID_CARD_TOKEN');

  // 5. Authentic M1 card tap redeems atomically with ZERO PIN (1FA card-only!)
  const okRedeem = await redeemHandler(
    makeApiEvent({
      method: 'POST',
      path: '/v1/pos/redeem',
      body: {
        quote_id: q1.quote_id,
        pos_order_id: 'ORD-M1-100',
        idempotency_key: 'idem-m1-100',
        card_uid: tapRead.uid,
        block4_token_hex: tapRead.block4TokenHex,
      },
      caller: { sub: 'cashier-1', groups: ['Waitstaff'] },
    }),
  );
  assert.equal(okRedeem.statusCode, 200);
  const approved = JSON.parse(okRedeem.body!);
  assert.equal(approved.status, 'APPROVED');
  assert.equal(approved.remaining_points, 370);
  assert.equal(approved.member_name, 'Grace Wanjiku');

  // 6. Insufficient Points check (370 pts left, order requires 540 pts -> shortfall 170, ZERO charge!)
  const quote2Res = await quoteHandler(
    makeApiEvent({
      method: 'POST',
      path: '/v1/pos/quote',
      body: {
        pos_order_id: 'ORD-M1-101',
        regular_total_kes: 600,
        card_uid: tapRead.uid,
        block4_token_hex: tapRead.block4TokenHex,
      },
      caller: { sub: 'cashier-1', groups: ['Waitstaff'] },
    }),
  );
  assert.equal(quote2Res.statusCode, 200);
  const q2 = JSON.parse(quote2Res.body!);
  assert.equal(q2.sufficient_points, false);
  assert.equal(q2.member_points_balance, 370);
  assert.equal(q2.points_required, 540);
  assert.equal(q2.points_shortfall, 170);

  const insufRedeem = await redeemHandler(
    makeApiEvent({
      method: 'POST',
      path: '/v1/pos/redeem',
      body: {
        quote_id: q2.quote_id,
        pos_order_id: 'ORD-M1-101',
        idempotency_key: 'idem-m1-101',
        card_uid: tapRead.uid,
        block4_token_hex: tapRead.block4TokenHex,
      },
      caller: { sub: 'cashier-1', groups: ['Waitstaff'] },
    }),
  );
  assert.equal(insufRedeem.statusCode, 400);
  const insufBody = JSON.parse(insufRedeem.body!);
  assert.equal(insufBody.code, 'INSUFFICIENT_POINTS');
  assert.equal(insufBody.available_points, 370);
  assert.equal(insufBody.required_points, 540);
  assert.equal(insufBody.shortfall_points, 170);
});
