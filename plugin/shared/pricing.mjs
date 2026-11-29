import { join } from 'node:path';
import { readJson, writeJson } from './store.mjs';

export const DEFAULT_PRICING_CONFIG = {
  version: 1,
  updated_at: '2026-11-30T00:00:00Z',
  usd_to_cny: 6.66,
  plan_hint: 'Google AI Pro',
  weekly_quota_usd: { gemini: 120.0, claude_gpt: 120.0 },
  reset_tolerance_sec: 600,
  models: [
    {
      key: 'gemini-4-carbon', label: 'Gemini 4 Carbon', pool_id: 'gemini',
      patterns: ['carbon'], input_per_1m: 4.0, cache_read_per_1m: 0.20, output_per_1m: 20.0,
    },
    {
      key: 'gemini-4-argon', label: 'Gemini 4 Argon', pool_id: 'gemini',
      patterns: ['argon'], input_per_1m: 4.0, cache_read_per_1m: 0.20, output_per_1m: 20.0,
    },
    {
      key: 'gemini-4-neon', label: 'Gemini 4 Neon', pool_id: 'gemini',
      patterns: ['neon'], input_per_1m: 3.0, cache_read_per_1m: 0.15, output_per_1m: 15.0,
    },
    {
      key: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', pool_id: 'gemini',
      patterns: ['hydrogen'], input_per_1m: 1.5, cache_read_per_1m: 0.075, output_per_1m: 7.5,
    },
    {
      key: 'gemini-3.8-flash', label: 'Gemini 3.8 / 3.6 Flash', pool_id: 'gemini',
      patterns: ['3.8-flash', '3.8 flash', '3.6-flash', '3.6 flash'],
      input_per_1m: 0.75, cache_read_per_1m: 0.075, output_per_1m: 3.75,
    },
    {
      key: 'gemini-pro', label: 'Gemini 3.1 / 2.5 Pro', pool_id: 'gemini',
      patterns: ['gemini-3.1-pro', 'gemini-3', 'gemini-2.5-pro', 'pro', 'ultra', 'gemini-4'],
      input_per_1m: 2.0, cache_read_per_1m: 0.20, output_per_1m: 12.0,
    },
    {
      key: 'gemini-flash', label: 'Gemini Flash', pool_id: 'gemini',
      patterns: ['flash', 'lite', 'gemini-2.5-flash'],
      input_per_1m: 0.30, cache_read_per_1m: 0.03, output_per_1m: 2.50,
    },
    {
      key: 'claude-opus', label: 'Claude Opus 5.5', pool_id: 'claude_gpt',
      patterns: ['opus'], input_per_1m: 4.0, cache_read_per_1m: 0.20, output_per_1m: 20.0,
    },
    {
      key: 'claude-sonnet', label: 'Claude Sonnet 5.5 / Haiku', pool_id: 'claude_gpt',
      patterns: ['claude', 'sonnet', 'haiku'], input_per_1m: 2.0, cache_read_per_1m: 0.10, output_per_1m: 10.0,
    },
    {
      key: 'gpt', label: 'GPT / o-series / Codex', pool_id: 'claude_gpt',
      patterns: ['gpt', 'o1', 'o3', 'o4', 'codex'], input_per_1m: 2.0, cache_read_per_1m: 0.10, output_per_1m: 10.0,
    },
    {
      key: 'default', label: 'Default (Auto)', pool_id: 'gemini',
      patterns: [], input_per_1m: 1.5, cache_read_per_1m: 0.075, output_per_1m: 7.5,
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
      raw === model.key.toLowerCase()
      || (raw === 'gemini-pro-orchestrator' && model.key === 'gemini-4-carbon')
      || model.patterns.some((pattern) => raw.includes(pattern.toLowerCase()))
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
