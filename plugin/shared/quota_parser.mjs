import { DAY_MS } from './store.mjs';

const WEEKLY_BUCKETS = { 'gemini-weekly': 'gemini', '3p-weekly': 'claude_gpt' };
const NEXT_RESET_TOLERANCE_MS = 30 * 60_000;
const MID_WEEK_ANCHOR_MARGIN_MS = 600_000;

export function parseStatusLineQuota(quota) {
  const buckets = {};
  for (const [id, pool] of Object.entries(WEEKLY_BUCKETS)) {
    const bucket = quota?.[id];
    if (!bucket || bucket.disabled) continue;
    const next = typeof bucket.reset_time === 'string' ? Date.parse(bucket.reset_time) : NaN;
    const fraction = bucket.remaining_fraction;
    const remaining = Number.isFinite(fraction) && fraction >= 0 && fraction <= 1 ? fraction : null;
    if (remaining !== null || Number.isFinite(next)) buckets[pool] = { remaining, next };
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
