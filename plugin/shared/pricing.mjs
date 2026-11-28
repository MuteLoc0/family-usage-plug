import { join } from 'node:path';
import { readJson, writeJson } from './store.mjs';
import { requestServer } from './config.mjs';

export const DEFAULT_PRICING_CONFIG = {
  version: 1,
  updated_at: '2026-11-28T00:00:00Z',
  usd_to_cny: 7.25,
  plan_hint: 'Google AI Pro',
  weekly_quota_usd: { gemini: 120.0, claude_gpt: 120.0 },
  reset_tolerance_sec: 600,
  models: [
    {
      key: 'gemini-4-neon', label: 'Gemini 4 Neon', pool_id: 'gemini',
      patterns: ['neon'], input_per_1m: 3.0, cache_read_per_1m: 0.15, output_per_1m: 15.0,
    },
    {
      key: 'gemini-pro', label: 'Gemini Pro / Hydrogen / Argon', pool_id: 'gemini',
      patterns: ['pro', 'hydrogen', 'argon', 'carbon', 'ultra', 'gemini-3', 'gemini-4', 'gemini-2.5-pro'],
      input_per_1m: 1.25, cache_read_per_1m: 0.125, output_per_1m: 10.0,
    },
    {
      key: 'gemini-flash', label: 'Gemini Flash', pool_id: 'gemini',
      patterns: ['flash', 'lite', 'gemini-2.5-flash'],
      input_per_1m: 0.15, cache_read_per_1m: 0.015, output_per_1m: 0.60,
    },
    {
      key: 'claude-opus', label: 'Claude Opus', pool_id: 'claude_gpt',
      patterns: ['opus'], input_per_1m: 15.0, cache_read_per_1m: 1.5, output_per_1m: 75.0,
    },
    {
      key: 'claude-sonnet', label: 'Claude Sonnet / Haiku', pool_id: 'claude_gpt',
      patterns: ['claude', 'sonnet', 'haiku'], input_per_1m: 3.0, cache_read_per_1m: 0.30, output_per_1m: 15.0,
    },
    {
      key: 'gpt', label: 'GPT / o-series / Codex', pool_id: 'claude_gpt',
      patterns: ['gpt', 'o1', 'o3', 'o4', 'codex'], input_per_1m: 2.5, cache_read_per_1m: 0.25, output_per_1m: 10.0,
    },
    {
      key: 'default', label: 'Default (Auto)', pool_id: 'gemini',
      patterns: [], input_per_1m: 1.25, cache_read_per_1m: 0.125, output_per_1m: 10.0,
    },
  ],
};

export function loadPricingConfig(dataDir) {
  return readJson(join(dataDir, 'pricing_cache.json')) || DEFAULT_PRICING_CONFIG;
}

export function savePricingConfig(dataDir, config) {
  writeJson(join(dataDir, 'pricing_cache.json'), config);
}

export function resolvePricingProfile(modelName, pricing = DEFAULT_PRICING_CONFIG) {
  const raw = (modelName || '').trim().toLowerCase();
  if (raw && raw !== 'auto') {
    const matched = pricing.models.find((model) => model.key !== 'default' && (
      raw === model.key.toLowerCase() || model.patterns.some((pattern) => raw.includes(pattern.toLowerCase()))
    ));
    if (matched) return matched;
  }
  return pricing.models.find((model) => model.key === 'default') || DEFAULT_PRICING_CONFIG.models.at(-1);
}

export function computeTokenCost(tokens, modelName, pricing = DEFAULT_PRICING_CONFIG) {
  const profile = resolvePricingProfile(modelName, pricing);
  const input_usd = (tokens.input_tokens / 1_000_000) * profile.input_per_1m;
  const cache_read_usd = (tokens.cache_read_tokens / 1_000_000) * profile.cache_read_per_1m;
  const output_usd = (tokens.output_tokens / 1_000_000) * profile.output_per_1m;
  const total_usd = input_usd + cache_read_usd + output_usd;
  return {
    pricing_profile_key: profile.key,
    pool_id: profile.pool_id,
    input_usd,
    cache_read_usd,
    output_usd,
    total_usd,
    total_cny: total_usd * pricing.usd_to_cny,
  };
}

export function pushPricing(config, { usd_to_cny, models }) {
  return requestServer(config, '/api/v1/config/pricing', { method: 'PUT', body: { usd_to_cny, models } });
}

export function pushQuotaBudget(config, { weekly_quota_usd, plan_hint }) {
  return requestServer(config, '/api/v1/config/quota-budget', { method: 'PUT', body: { weekly_quota_usd, plan_hint } });
}
