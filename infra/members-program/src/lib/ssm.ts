import { GetParametersCommand, SSMClient } from '@aws-sdk/client-ssm';

export interface DiscountRulesConfig {
  defaultDiscountPct: number;
  /** Optional map of SKU -> { memberPriceKes?: number; discountPct?: number }. */
  skuOverrides: Record<string, { memberPriceKes?: number; discountPct?: number }>;
}

export interface MembersRuntimeConfig {
  kesToPointsRate: number;
  pinThresholdPoints: number;
  /** Optional 2FA gate (defaults to `false` for streamlined 1FA card-only checkout). */
  requireMemberPin?: boolean;
  discountRules: DiscountRulesConfig;
  hmacMasterKey: string;
  webhookSecretToken: string;
  darajaConsumerKey: string;
  darajaConsumerSecret: string;
  darajaPasskey: string;
  darajaShortcode: string;
  tapBaseUrl: string;
}

export interface ConfigProvider {
  getConfig(): Promise<MembersRuntimeConfig>;
}

const CACHE_TTL_MS = 60_000;

export class SsmConfigProvider implements ConfigProvider {
  private readonly ssm: SSMClient;
  private readonly prefix: string;
  private cache: { value: MembersRuntimeConfig; expiresAt: number } | null = null;

  constructor(ssm = new SSMClient({}), prefix = process.env.SSM_PREFIX ?? '/smeazy/members') {
    this.ssm = ssm;
    this.prefix = prefix.replace(/\/+$/, '');
  }

  async getConfig(): Promise<MembersRuntimeConfig> {
    if (this.cache && Date.now() < this.cache.expiresAt) {
      return this.cache.value;
    }

    const keys = [
      `${this.prefix}/kes-to-points-rate`,
      `${this.prefix}/pin-threshold-points`,
      `${this.prefix}/require-member-pin`,
      `${this.prefix}/discount-rules`,
      `${this.prefix}/ntag21x/hmac-master-key`,
      `${this.prefix}/webhook/secret-token`,
      `${this.prefix}/daraja/consumer-key`,
      `${this.prefix}/daraja/consumer-secret`,
      `${this.prefix}/daraja/passkey`,
      `${this.prefix}/daraja/shortcode`,
    ];

    const values = new Map<string, string>();
    try {
      const resp = await this.ssm.send(
        new GetParametersCommand({ Names: keys, WithDecryption: true }),
      );
      for (const p of resp.Parameters ?? []) {
        if (p.Name && p.Value !== undefined) {
          values.set(p.Name, p.Value);
        }
      }
    } catch {
      // Allow env fallback in local dev / mock tests when AWS SSM is not reachable
    }

    const get = (suffix: string, envKey: string, fallback = ''): string =>
      values.get(`${this.prefix}/${suffix}`) ?? process.env[envKey] ?? fallback;

    let discountRules: DiscountRulesConfig = { defaultDiscountPct: 10, skuOverrides: {} };
    try {
      const parsed = JSON.parse(get('discount-rules', 'MEMBERS_DISCOUNT_RULES', '{}')) as Partial<DiscountRulesConfig>;
      discountRules = {
        defaultDiscountPct:
          typeof parsed.defaultDiscountPct === 'number' && Number.isFinite(parsed.defaultDiscountPct)
            ? Math.max(0, Math.min(100, parsed.defaultDiscountPct))
            : 10,
        skuOverrides: parsed.skuOverrides ?? {},
      };
    } catch {
      // Keep default 10% flat discount
    }

    const kesToPointsRate = Math.max(
      0.01,
      Number(get('kes-to-points-rate', 'KES_TO_POINTS_RATE', '1')) || 1,
    );
    const pinThresholdPoints = Math.max(
      0,
      Number(get('pin-threshold-points', 'PIN_THRESHOLD_POINTS', '500')) || 500,
    );
    const requireMemberPin =
      get('require-member-pin', 'REQUIRE_MEMBER_PIN', 'false').trim().toLowerCase() === 'true';

    const config: MembersRuntimeConfig = {
      kesToPointsRate,
      pinThresholdPoints,
      requireMemberPin,
      discountRules,
      hmacMasterKey: get('ntag21x/hmac-master-key', 'NTAG21X_HMAC_MASTER_KEY', ''),
      webhookSecretToken: get('webhook/secret-token', 'MPESA_WEBHOOK_SECRET_TOKEN', ''),
      darajaConsumerKey: get('daraja/consumer-key', 'DARAJA_CONSUMER_KEY', ''),
      darajaConsumerSecret: get('daraja/consumer-secret', 'DARAJA_CONSUMER_SECRET', ''),
      darajaPasskey: get('daraja/passkey', 'DARAJA_PASSKEY', ''),
      darajaShortcode: get('daraja/shortcode', 'DARAJA_SHORTCODE', '174379'),
      tapBaseUrl: process.env.TAP_BASE_URL ?? 'https://members.smeazypos.app',
    };

    this.cache = { value: config, expiresAt: Date.now() + CACHE_TTL_MS };
    return config;
  }
}

export class StaticConfigProvider implements ConfigProvider {
  private readonly cfg: MembersRuntimeConfig;
  constructor(cfg: MembersRuntimeConfig) {
    this.cfg = cfg;
  }
  async getConfig(): Promise<MembersRuntimeConfig> {
    return this.cfg;
  }
}
