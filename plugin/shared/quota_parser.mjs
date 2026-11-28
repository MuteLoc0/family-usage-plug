import { DAY_MS } from './store.mjs';

function weeklyBucket(bucket, poolHint, nowMs, modelHint = '') {
  const id = String(bucket?.bucketId || '');
  const label = String(bucket?.displayName || '');
  const window = String(bucket?.window || '').toLowerCase();
  const text = `${id} ${label}`;
  if (/argon/i.test(id) || (/\bargon\b/i.test(poolHint) && !/gemini\s*models/i.test(poolHint))
    || (!id && /\bargon\b/i.test(label))) return null;
  const next = typeof bucket?.resetTime === 'string' ? Date.parse(bucket.resetTime) : NaN;
  if (window === '5h' || /5\s*[- ]?\s*h(?:ours?)?\b|five\s*hour|5小时/i.test(text)) return null;
  const identified = /week|7\s*[- ]?\s*d(?:ays?)?\b|周/i.test(text);
  if (window !== 'weekly' && !identified && (window || next - nowMs <= 5.5 * 3_600_000 || !Number.isFinite(next))) {
    return null;
  }
  const names = `${id} ${poolHint} ${label} ${modelHint}`;
  let pool;
  if (/^3p[-_]|claude|gpt|sonnet|opus|haiku|codex|anthropic|openai|(?:^|[-_ ])o[134](?:[-_ ]|$)/i.test(names)) {
    pool = 'claude_gpt';
  } else if (/gemini|neon|hydrogen|carbon|flash|ultra/i.test(names)) {
    pool = 'gemini';
  } else {
    return null;
  }
  const fraction = bucket.remainingFraction;
  const remaining = Number.isFinite(fraction) ? Math.min(1, Math.max(0, fraction)) : null;
  if (remaining === null && !Number.isFinite(next)) return null;
  const canonical = id === (pool === 'gemini' ? 'gemini-weekly' : '3p-weekly');
  return { pool, remaining, next, priority: canonical ? 3 : window === 'weekly' || identified ? 2 : 1 };
}

function keepBest(buckets, bucket) {
  if (bucket && (!buckets[bucket.pool] || buckets[bucket.pool].priority < bucket.priority)) {
    buckets[bucket.pool] = bucket;
  }
}

export function parseQuotaSummary(raw, nowMs = Date.now()) {
  const buckets = {};
  for (const group of raw?.response?.groups || raw?.groups || []) {
    for (const bucket of group.buckets || []) {
      keepBest(buckets, weeklyBucket(bucket, group.displayName || '', nowMs));
    }
  }
  return buckets;
}

export function parseUserStatusQuota(raw, nowMs = Date.now()) {
  const status = raw?.userStatus || raw?.response?.userStatus || raw;
  const modelConfig = status?.cascadeModelConfigData;
  const buckets = {};
  const aliases = Object.create(null);
  for (const [id, quota] of Object.entries(modelConfig?.quotaInfo || status?.quotaInfo || {})) {
    keepBest(buckets, weeklyBucket({ bucketId: id, ...quota }, '', nowMs));
  }
  for (const model of modelConfig?.clientModelConfigs || []) {
    if (model.disabled) continue;
    const alias = model.modelOrAlias?.model;
    const name = model.modelId || model.label;
    if (typeof alias === 'string' && typeof name === 'string') aliases[alias] = name;
    if (model.quotaInfo) keepBest(buckets, weeklyBucket(model.quotaInfo, '', nowMs, name || ''));
  }
  return { buckets, aliases };
}

export function updateWeeklySnapshots(previous = {}, buckets, nowMs) {
  const snapshots = { ...previous };
  for (const [pool, bucket] of Object.entries(buckets)) {
    const prior = previous[pool];
    if (Date.parse(prior?.observed_at) >= nowMs) continue;
    const hasNext = Number.isFinite(bucket.next);
    const nextJump = hasNext && bucket.next - Date.parse(prior?.next_reset_at) > 30 * 60_000;
    const fractionJump = prior?.remaining_fraction != null && bucket.remaining != null
      && bucket.remaining - prior.remaining_fraction >= 0.15 - Number.EPSILON;
    const transition = nextJump || fractionJump;
    const sameCycle = !transition && prior?.reset_confidence === 3
      && (!hasNext || bucket.next === Date.parse(prior.next_reset_at)
        || (!prior.next_reset_at && Math.abs(bucket.next - 7 * DAY_MS - Date.parse(prior.last_reset_at)) <= 600_000));
    const resetMs = hasNext ? bucket.next - 7 * DAY_MS : transition ? nowMs
      : sameCycle ? Date.parse(prior.last_reset_at) : NaN;
    snapshots[pool] = {
      pool_id: pool,
      observed_at: new Date(nowMs).toISOString(),
      remaining_fraction: bucket.remaining,
      next_reset_at: hasNext ? new Date(bucket.next).toISOString() : null,
      last_reset_at: Number.isFinite(resetMs) ? new Date(resetMs).toISOString() : null,
      reset_source: transition || sameCycle ? 'transition_anchor' : hasNext ? 'next_reset_minus_7d' : 'unknown',
      reset_confidence: transition || sameCycle ? 3 : hasNext ? 2 : 0,
    };
  }
  return snapshots;
}
