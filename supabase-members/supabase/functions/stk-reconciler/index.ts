// Supabase Edge Function #3: 3-Minute Stale STK Push & Queue Reconciler (pg_cron)
// Endpoint: https://<project-ref>.supabase.co/functions/v1/stk-reconciler

import { buildDenoRouterDeps } from '../_shared/denoEnv.ts';
import { handleStkReconcilerRequest } from '../_shared/router.ts';

declare const Deno: {
  serve(handler: (req: Request) => Promise<Response> | Response): void;
};

const deps = buildDenoRouterDeps();
Deno.serve((req) => handleStkReconcilerRequest(req, deps));
