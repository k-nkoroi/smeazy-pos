// Supabase Edge Function #1: Members Portal + Waitstaff POS + NTAG 21x Card Provisioning API
// Routes: /functions/v1/members-api/v1/{member/profile, member/ledger, wallet/topup,
//         member/cards/freeze, member/pin, pos/quote, pos/redeem, members/register,
//         members/lookup, cards/provision, cards/revoke}

import { buildDenoRouterDeps } from '../_shared/denoEnv.ts';
import { handleMembersApiRequest } from '../_shared/router.ts';

declare const Deno: {
  serve(handler: (req: Request) => Promise<Response> | Response): void;
};

const deps = buildDenoRouterDeps();
Deno.serve((req) => handleMembersApiRequest(req, deps));
