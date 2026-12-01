import { DAY_MS } from './store.mjs';

const WEEKLY_BUCKETS = { 'gemini-weekly': 'gemini', '3p-weekly': 'claude_gpt' };
const NEXT_RESET_TOLERANCE_MS = 30 * 60_000;
const MID_WEEK_ANCHOR_MARGIN_MS = 600_000;

function parseWeeklyBucket(bucket) {
  if (!bucket || typeof bucket !== 'object' || bucket.disabled) return null;
  const parsedNext = typeof bucket.reset_time === 'string' ? Date.parse(bucket.reset_time) : NaN;
  const next = Number.isFinite(parsedNext) && parsedNext > 0 ? parsedNext : NaN;
  const fraction = bucket.remaining_fraction;
  const remaining = Number.isFinite(fraction) && fraction >= 0 && fraction <= 1 ? fraction : null;
  return remaining !== null || Number.isFinite(next) ? { remaining, next } : null;
}

export function parseStatusLineQuota(quota) {
  const buckets = {};
  for (const [id, pool] of Object.entries(WEEKLY_BUCKETS)) {
    const parsed = parseWeeklyBucket(quota?.[id]);
    if (parsed) buckets[pool] = parsed;
  }
  return buckets;
}

export function parseCliUsageQuota(payload) {
  const buckets = {};
  if (payload?.status !== 'SUCCESS') return buckets;
  const groups = payload?.command?.data?.groups;
  if (!Array.isArray(groups)) return buckets;
  for (const group of groups) {
    if (!Array.isArray(group?.buckets)) continue;
    for (const bucket of group.buckets) {
      if (!bucket || typeof bucket !== 'object' || !Object.hasOwn(WEEKLY_BUCKETS, bucket.id)) continue;
      const parsed = parseWeeklyBucket(bucket);
      if (parsed) buckets[WEEKLY_BUCKETS[bucket.id]] = parsed;
    }
  }
  return buckets;
}

export function updateWeeklySnapshots(previous = {}, buckets, nowMs) {
  const snapshots = { ...previous };
  for (const [pool, bucket] of Object.entries(buckets)) {
    const prior = previous[pool];
    if (Date.parse(prior?.observed_at) >= nowMs) continue;
    const hasNext = Number.isFinite(bucket.next);
    const priorNext = Date.parse(prior?.next_reset_at);
    const priorLast = Date.parse(prior?.last_reset_at);
    const sameNext = hasNext && Number.isFinite(priorNext)
      && Math.abs(bucket.next - priorNext) <= NEXT_RESET_TOLERANCE_MS;
    const nextJump = hasNext && bucket.next - priorNext > NEXT_RESET_TOLERANCE_MS;
    const fractionJump = prior?.remaining_fraction != null && bucket.remaining != null
      && (bucket.remaining - prior.remaining_fraction >= 0.15 - Number.EPSILON
        || (bucket.remaining >= 1 - 1e-6 && prior.remaining_fraction <= 0.95 + Number.EPSILON));
    const transition = nextJump || fractionJump;
    const midWeekRefill = fractionJump && !nextJump && sameNext;
    const sameCycle = !transition && prior?.reset_confidence === 3
      && (!hasNext || sameNext
        || (!prior.next_reset_at && Math.abs(bucket.next - 7 * DAY_MS - priorLast) <= MID_WEEK_ANCHOR_MARGIN_MS));
    const keepPriorAnchor = sameCycle && sameNext && Number.isFinite(priorLast)
      && priorLast > bucket.next - 7 * DAY_MS + MID_WEEK_ANCHOR_MARGIN_MS;
    const resetMs = midWeekRefill ? nowMs
      : keepPriorAnchor ? priorLast
      : hasNext ? bucket.next - 7 * DAY_MS
      : transition ? nowMs
      : sameCycle ? priorLast
      : NaN;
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
