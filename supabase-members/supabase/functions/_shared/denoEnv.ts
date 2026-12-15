/**
 * Deno runtime dependency builder for Supabase Edge Functions.
 */
import { WebDarajaClient } from './daraja.ts';
import { createSupabaseJwtVerifier, type RouterDeps } from './router.ts';
import { PostgrestMembersStore } from './store.ts';

declare const Deno: {
  env: { get(key: string): string | undefined };
};

function env(key: string, fallback = ''): string {
  return Deno.env.get(key) ?? fallback;
}

export function buildDenoRouterDeps(): RouterDeps {
  const supabaseUrl = env('SUPABASE_URL').replace(/\/+$/, '');
  const anonKey = env('SUPABASE_ANON_KEY');
  const serviceKey = env('SUPABASE_SERVICE_ROLE_KEY');
  const darajaModeRaw = env('DARAJA_MODE', 'sandbox').toLowerCase();
  const darajaMode =
    darajaModeRaw === 'live' ? 'live' : darajaModeRaw === 'mock' ? 'mock' : 'sandbox';

  return {
    store: new PostgrestMembersStore(supabaseUrl, serviceKey),
    daraja: new WebDarajaClient({
      mode: darajaMode,
      consumerKey: env('DARAJA_CONSUMER_KEY'),
      consumerSecret: env('DARAJA_CONSUMER_SECRET'),
      passkey: env('DARAJA_PASSKEY'),
      shortcode: env('DARAJA_SHORTCODE', '174379'),
    }),
    verifyAuthToken: createSupabaseJwtVerifier(supabaseUrl, anonKey),
    secrets: {
      hmacMasterKey: env('NTAG21X_HMAC_MASTER_KEY'),
      webhookSecretToken: env('MPESA_WEBHOOK_SECRET_TOKEN'),
      cronSecret: env('CRON_SECRET'),
      webhookPublicBaseUrl: `${supabaseUrl}/functions/v1/mpesa-webhook`,
      tapBaseUrl: env('TAP_BASE_URL', 'https://members.smeazypos.app'),
      posStaffApiKey: env('POS_STAFF_API_KEY') || undefined,
      requireMemberPin: env('REQUIRE_MEMBER_PIN', 'false').trim().toLowerCase() === 'true',
      supabaseUrl,
      supabaseServiceRoleKey: serviceKey,
    },
  };
}
