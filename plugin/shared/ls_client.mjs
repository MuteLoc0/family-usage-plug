import { join } from 'node:path';
import { identityFromUserStatus } from './identity.mjs';
import { parseQuotaSummary, parseUserStatusQuota, updateWeeklySnapshots } from './quota_parser.mjs';
import { readJson, writeJson } from './store.mjs';

const SERVICE = '/exa.language_server_pb.LanguageServerService/';
const FRESH_MS = 30_000;

async function callLsRpc(method, body, env, deadline) {
  const address = env.ANTIGRAVITY_LS_ADDRESS;
  if (!address) return null;
  const explicit = /^https?:\/\//i.test(address);
  for (const prefix of explicit ? [''] : ['http://', 'https://']) {
    const timeout = Math.min(explicit ? 900 : 450, deadline - Date.now());
    if (timeout <= 0) return null;
    try {
      const base = new URL(prefix + address);
      if (!['localhost', '127.0.0.1', '[::1]'].includes(base.hostname) || base.username || base.password) return null;
      const res = await fetch(base.origin + SERVICE + method, {
        method: 'POST',
        redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          ...(env.ANTIGRAVITY_CSRF_TOKEN ? { 'x-codeium-csrf-token': env.ANTIGRAVITY_CSRF_TOKEN } : {}),
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeout),
      });
      if (res.ok) return await res.json();
      await res.body?.cancel();
    } catch {
      // Some host versions provide an address without the scheme.
    }
  }
  return null;
}

export async function readLocalObservation({ env, dataDir, nowMs, startup = false }) {
  if (!env.ANTIGRAVITY_LS_ADDRESS) return null;
  const cached = readJson(join(dataDir, 'weekly_quota.json'));
  if (!startup && cached && nowMs - cached.observedAt < FRESH_MS) return null;
  const deadline = Date.now() + 900;
  const [summary, status] = await Promise.all([
    callLsRpc('RetrieveUserQuotaSummary', {}, env, deadline),
    callLsRpc('GetUserStatus', {
      metadata: { ideName: 'antigravity', extensionName: 'antigravity', locale: 'en' },
    }, env, deadline),
  ]);
  if (!summary && !status) return null;
  const { buckets, aliases } = parseUserStatusQuota(status, nowMs);
  return {
    buckets: { ...buckets, ...parseQuotaSummary(summary, nowMs) },
    aliases,
    identity: status ? identityFromUserStatus(status, nowMs) : null,
    observedAt: nowMs,
  };
}

export function commitLocalObservation(dataDir, observation) {
  const quotaPath = join(dataDir, 'weekly_quota.json');
  const identityPath = join(dataDir, 'identity_cache.json');
  const prior = readJson(quotaPath, { snapshots: {}, aliases: {} });
  if (!observation) return prior;
  if (observation.identity && observation.observedAt >= (readJson(identityPath)?.observedAt ?? -Infinity)) {
    writeJson(identityPath, observation.identity);
  }
  const quota = {
    snapshots: updateWeeklySnapshots(prior.snapshots, observation.buckets, observation.observedAt),
    aliases: {
      ...observation.aliases,
      ...prior.aliases,
      ...(observation.observedAt >= (prior.observedAt ?? -Infinity) ? observation.aliases : {}),
    },
    observedAt: Math.max(observation.observedAt, prior.observedAt ?? -Infinity),
  };
  writeJson(quotaPath, quota);
  return quota;
}
