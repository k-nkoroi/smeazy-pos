import { SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { parseDarajaCallbackPayload } from '../lib/daraja.ts';
import { badRequest, forbidden, internalError, ok, parseJsonBody } from '../lib/http.ts';
import { safeEqualStrings } from '../lib/ntag21x.ts';
import { SsmConfigProvider, type ConfigProvider } from '../lib/ssm.ts';

export interface SqsPublisher {
  sendMessage(queueUrl: string, messageBody: string): Promise<void>;
}

class AwsSqsPublisher implements SqsPublisher {
  private readonly sqs: SQSClient;
  constructor(sqs = new SQSClient({})) {
    this.sqs = sqs;
  }
  async sendMessage(queueUrl: string, messageBody: string): Promise<void> {
    await this.sqs.send(new SendMessageCommand({ QueueUrl: queueUrl, MessageBody: messageBody }));
  }
}

export interface MpesaWebhookDeps {
  configProvider?: ConfigProvider;
  sqs?: SqsPublisher;
  queueUrl?: string;
}

/**
 * Public HTTPS M-Pesa Daraja STK Push Callback endpoint:
 * - Verifies secret path token via constant-time comparison.
 * - Validates Daraja callback schema (`Body.stkCallback`).
 * - Immediately buffers raw payload onto SQS and replies HTTP 200 `{ ResultCode: 0, ResultDesc: "Accepted" }`.
 */
export function createMpesaWebhookHandler(deps: MpesaWebhookDeps = {}) {
  const configProvider = deps.configProvider ?? new SsmConfigProvider();
  const sqs = deps.sqs ?? new AwsSqsPublisher();

  return async function mpesaWebhookHandler(
    event: APIGatewayProxyEventV2,
  ): Promise<APIGatewayProxyStructuredResultV2> {
    try {
      const cfg = await configProvider.getConfig();
      const presentedToken = event.pathParameters?.webhookToken ?? '';
      if (!cfg.webhookSecretToken || !safeEqualStrings(cfg.webhookSecretToken, presentedToken)) {
        return forbidden('Invalid webhook token');
      }

      let rawBody: unknown;
      try {
        rawBody = parseJsonBody<unknown>(event);
        parseDarajaCallbackPayload(rawBody); // Schema verification before queuing
      } catch (err) {
        return badRequest(err instanceof Error ? err.message : 'Invalid Daraja callback schema');
      }

      const queueUrl = deps.queueUrl ?? process.env.CALLBACK_QUEUE_URL ?? '';
      if (!queueUrl) {
        return internalError('CALLBACK_QUEUE_URL is not configured');
      }

      await sqs.sendMessage(queueUrl, JSON.stringify(rawBody));
      return ok({ ResultCode: 0, ResultDesc: 'Accepted' });
    } catch (err) {
      console.error('mpesaWebhook error:', err);
      return internalError('Failed to enqueue M-Pesa callback');
    }
  };
}

export const handler = createMpesaWebhookHandler();
