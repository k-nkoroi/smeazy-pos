// Supabase Edge Function #2: Safaricom Daraja M-Pesa STK Push Webhook
// Endpoint: https://<project-ref>.supabase.co/functions/v1/mpesa-webhook?token=<SECRET>

import { buildDenoRouterDeps } from '../_shared/denoEnv.ts';
import { handleMpesaWebhookRequest } from '../_shared/router.ts';

declare const Deno: {
  serve(handler: (req: Request) => Promise<Response> | Response): void;
};

const deps = buildDenoRouterDeps();
Deno.serve((req) => handleMpesaWebhookRequest(req, deps));
