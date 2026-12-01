import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { observeCliQuota, resolveSingleAccountId } from './account_state.mjs';
import { fetchCliUsageQuota } from './cli_quota.mjs';
import { collectToOutbox, priceEvent } from './collector.mjs';
import { isConfigured, loadConfig, requestServer } from './config.mjs';
import { clientKind, newDeviceId, readAccounts, resolveMember, sha256, writeAccounts } from './identity.mjs';
import { DEFAULT_PRICING_CONFIG, loadPricingConfig, savePricingConfig } from './pricing.mjs';
import {
  acquireLock, POOLS, readJson, readOutbox, readSyncState, resolveAppDataDirs, resolveDataDir,
  withStateLock, writeJson, writeOutbox, writeSyncState,
} from './store.mjs';

export const CLIENT_VERSION = '0.1.1';
const WORKER = fileURLToPath(new URL('../bin/sync_worker.mjs', import.meta.url));
const STARTUP_DEBOUNCE_MS = 15_000;
const INGEST_FIELDS = [
  'received_events', 'inserted_events', 'updated_events',
  'archived_cycle_events', 'out_of_range_events',
];

function latestPoolSnapshots(accounts, nowMs) {
  const snapshots = {};
  for (const profile of Object.values(accounts?.profiles || {})) {
    for (const [pool, snapshot] of Object.entries(profile?.snapshots || {})) {
      if (!Object.hasOwn(POOLS, pool) || !snapshot || typeof snapshot !== 'object') continue;
      const observed = Date.parse(snapshot.observed_at);
      if (!Number.isFinite(observed) || !Number.isFinite(Date.parse(snapshot.last_reset_at))) continue;
      if (snapshot.next_reset_at && Date.parse(snapshot.next_reset_at) <= nowMs) continue;
      if (!snapshots[pool] || observed > Date.parse(snapshots[pool].observed_at)) {
        snapshots[pool] = snapshot;
      }
    }
  }
  return snapshots;
}

function scopeOf(config) {
  return isConfigured(config) ? sha256(JSON.stringify([config.serverUrl, config.groupToken])) : null;
}

function isDue(config, state, scope, reason, nowMs) {
  if (state.attemptScope !== scope || !state.lastSyncAttemptAt) return true;
  const cooldown = reason === 'startup' ? STARTUP_DEBOUNCE_MS : config.syncIntervalSec * 1000;
  return nowMs - Date.parse(state.lastSyncAttemptAt) >= cooldown;
}

function activeConfig(config) {
  if (!isConfigured(config)) return 'unconfigured';
  if (!config.enabled) return 'disabled';
  return null;
}

export function clientView(dataDir) {
  const config = loadConfig(dataDir);
  const state = readSyncState(dataDir);
  const scope = scopeOf(config);
  const { groupToken, ...masked } = config;
  const accounts = readAccounts(dataDir);
  const profiles = Object.values(accounts.profiles);
  const singleAccountId = resolveSingleAccountId(accounts);
  const profile = singleAccountId ? accounts.profiles[singleAccountId] : null;
  return {
    config: { ...masked, hasGroupToken: Boolean(groupToken) },
    accountName: profile?.name || '',
    accountReady: Boolean(accounts.binding && accounts.profiles[accounts.binding]) || profiles.length > 0,
    waitingForAccount: [...readOutbox(dataDir).values()].some(event => !event.memberId),
    configured: isConfigured(config),
    summary: scope && state.cacheScope === scope ? readJson(join(dataDir, 'cached_summary.json')) : null,
    pricing_config: scope && state.cacheScope === scope ? loadPricingConfig(dataDir) : DEFAULT_PRICING_CONFIG,
    sync: {
      lastSyncAt: state.cacheScope === scope ? state.lastSyncAt || null : null,
      lastSyncAttemptAt: state.attemptScope === scope ? state.lastSyncAttemptAt || null : null,
      lastError: state.attemptScope === scope ? state.lastError || null : null,
      lastErrorAt: state.attemptScope === scope ? state.lastErrorAt || null : null,
    },
  };
}

export function collectLocal({ dataDir, env, config, nowMs = Date.now(), target, deadline, byteLimit }) {
  const scope = scopeOf(config);
  const state = readSyncState(dataDir);
  const current = scope && state.cacheScope === scope;
  const pricing = current ? loadPricingConfig(dataDir) : DEFAULT_PRICING_CONFIG;
  const accounts = readAccounts(dataDir);
  const legacyQuota = readJson(join(dataDir, 'weekly_quota.json'), null);
  const quota = {
    aliases: legacyQuota?.aliases && typeof legacyQuota.aliases === 'object' ? legacyQuota.aliases : {},
    snapshots: latestPoolSnapshots(accounts, nowMs),
  };
  const outbox = collectToOutbox({
    dataDir, roots: resolveAppDataDirs(env), quota, pricing, target, deadline, byteLimit, nowMs,
    authoritative: current ? state.cycles : undefined, scope,
  });
  let queueChanged = false;
  let accountsChanged = false;
  for (const [key, event] of outbox) {
    const conversation = event.conv_id_hash;
    const knownConversation = Object.hasOwn(accounts.conversations, conversation);
    if (knownConversation && accounts.conversations[conversation] === null) {
      if (!event.memberId) {
        outbox.delete(key);
        queueChanged = true;
      }
      continue;
    }
    const owner = knownConversation
      ? accounts.conversations[conversation] : event.memberId || accounts.binding;
    if (owner && !knownConversation) {
      accounts.conversations[conversation] = owner;
      accountsChanged = true;
    }
    if (!event.memberId && owner) {
      outbox.set(key, { ...event, memberId: owner });
      queueChanged = true;
    }
  }
  if (accountsChanged) writeAccounts(dataDir, accounts);
  if (queueChanged) writeOutbox(dataDir, outbox);
  return { pricing, outbox, accounts };
}

export async function scheduleDetachedSync({
  reason, env = process.env, dataDir = resolveDataDir(env), nowMs = Date.now(), bypassCooldown = false,
}) {
  const connection = loadConfig(dataDir);
  if (activeConfig(connection)) return false;
  const release = acquireLock(dataDir, 'sync.lock');
  if (!release) return false;
  let reservation;
  try {
    reservation = await withStateLock(dataDir, () => {
      const config = loadConfig(dataDir);
      if (activeConfig(config)) return null;
      const scope = scopeOf(config);
      const state = readSyncState(dataDir);
      if (!bypassCooldown && !isDue(config, state, scope, reason, nowMs)) return null;
      const token = randomUUID();
      writeSyncState(dataDir, {
        ...state, attemptScope: scope, lastSyncAttemptAt: new Date(nowMs).toISOString(), reservation: token,
      });
      return token;
    }, 100);
  } finally {
    release();
  }
  if (!reservation) return false;

  const child = spawn(process.execPath, [WORKER, reason, reservation], {
    env: { ...env, AGY_FAMILY_DATA_DIR: dataDir }, detached: true, stdio: 'ignore',
  });
  child.once('error', () => {
    recordFailure(dataDir, reservation, 'Could not start the sync worker.').catch(() => {});
  });
  child.unref();
  return true;
}

async function recordFailure(dataDir, reservation, message) {
  await withStateLock(dataDir, () => {
    const state = readSyncState(dataDir);
    if (state.reservation !== reservation) return;
    writeSyncState(dataDir, { ...state, lastError: message, lastErrorAt: new Date().toISOString() });
  });
}

function adoptServerResult(dataDir, state, scope, response, syncedAt) {
  if (!Array.isArray(response?.pricing_config?.models) || !response.summary?.pools
    || !Number.isSafeInteger(response.pricing_config.version)) {
    throw new Error('Server returned an incomplete sync response.');
  }
  const cycles = Object.fromEntries(Object.keys(POOLS).map((pool) => {
    const cycle = response.summary.pools[pool];
    return [pool, {
      last_reset_at: cycle?.last_reset_at || null,
      next_reset_at: cycle?.next_reset_at || null,
    }];
  }));
  savePricingConfig(dataDir, response.pricing_config);
  writeJson(join(dataDir, 'cached_summary.json'), response.summary);
  writeSyncState(dataDir, {
    ...state, cacheScope: scope, cycles,
    ...(syncedAt ? { lastSyncAt: syncedAt, lastError: null, lastErrorAt: null } : {}),
  });
}

function ensureDeviceId(dataDir) {
  const path = join(dataDir, 'device_id.json');
  const existing = readJson(path);
  if (existing?.id) return existing.id;
  const id = newDeviceId();
  writeJson(path, { id });
  return id;
}

export async function syncNow({
  force = false, reason = 'interval', env = process.env, dataDir = resolveDataDir(env),
  reservation = null, now = Date.now,
} = {}) {
  if (!['startup', 'interval', 'manual', 'cli'].includes(reason)) throw new Error('Unknown sync reason.');
  if (reservation && (activeConfig(loadConfig(dataDir)) || readSyncState(dataDir).reservation !== reservation)) {
    return { ok: false, status: 'superseded', ...clientView(dataDir) };
  }
  const release = acquireLock(dataDir, 'sync.lock');
  if (!release) return { ok: false, status: 'busy', ...clientView(dataDir) };
  let attempt = reservation;
  try {
    const nowMs = now();
    const started = await withStateLock(dataDir, () => {
      const config = loadConfig(dataDir);
      const problem = activeConfig(config);
      if (problem) return { status: problem };
      const scope = scopeOf(config);
      const state = readSyncState(dataDir);
      if (reservation) {
        if (state.reservation !== reservation || state.attemptScope !== scope) return { status: 'superseded' };
      } else {
        if (!force && !isDue(config, state, scope, reason, nowMs)) return { status: 'cooldown' };
        attempt = randomUUID();
        writeSyncState(dataDir, {
          ...state, attemptScope: scope, lastSyncAttemptAt: new Date(nowMs).toISOString(), reservation: attempt,
        });
      }
      return { config, scope };
    });
    if (started.status) return { ok: false, status: started.status, ...clientView(dataDir) };

    const { config, scope } = started;
    const accounts = readAccounts(dataDir);
    const singleAccountId = resolveSingleAccountId(accounts);
    if (singleAccountId) {
      const observedAt = accounts.profiles[singleAccountId]?.quotaObservedAt || 0;
      if (force || !observedAt || nowMs - observedAt >= 60_000) {
        const buckets = await fetchCliUsageQuota({ env });
        if (buckets) await observeCliQuota(dataDir, buckets, now());
      }
    }

    const syncNowMs = Math.max(nowMs, now());
    const pending = await withStateLock(dataDir, () => {
      const current = loadConfig(dataDir);
      if (!current.enabled || scopeOf(current) !== scope) return null;
      const { pricing, outbox, accounts } = collectLocal({ dataDir, env, config: current, nowMs: syncNowMs });
      const groups = new Map();
      for (const [key, event] of outbox) {
        if (!accounts.profiles[event.memberId]) continue;
        const priced = priceEvent(event, pricing);
        if (!priced) continue;
        if (!groups.has(event.memberId)) groups.set(event.memberId, new Map());
        groups.get(event.memberId).set(key, { event, priced });
      }
      const batches = [];
      for (const [id, profile] of Object.entries(accounts.profiles)) {
        const sent = groups.get(id) || new Map();
        const quotaSnapshots = Object.values(profile.snapshots || {}).filter(snapshot =>
          !snapshot.next_reset_at || Date.parse(snapshot.next_reset_at) > syncNowMs);
        if (!sent.size && !quotaSnapshots.length) continue;
        batches.push({ sent, body: {
          client_utc: new Date(syncNowMs).toISOString(), client_version: CLIENT_VERSION,
          sync_reason: reason, client_pricing_version: pricing.version,
          member: resolveMember(id, profile, ensureDeviceId(dataDir), clientKind(env)),
          quota_snapshots: quotaSnapshots,
          events: [...sent.values()].map(({ priced }) => priced),
        } });
      }
      batches.sort((a, b) => Number(b.body.quota_snapshots.length > 0) - Number(a.body.quota_snapshots.length > 0));
      return batches;
    });
    if (!pending) return { ok: false, status: 'superseded', ...clientView(dataDir) };

    let response;
    let ingest;
    for (const batch of pending.length ? pending : [{ sent: new Map(), body: undefined }]) {
      response = batch.body
        ? await requestServer(config, '/api/v1/sync', { method: 'POST', body: batch.body })
        : await requestServer(config, '/api/v1/summary');
      if (batch.body && response?.ingest && typeof response.ingest === 'object') {
        ingest ||= Object.fromEntries(INGEST_FIELDS.map((field) => [field, 0]));
        for (const field of INGEST_FIELDS) {
          if (Number.isFinite(response.ingest[field])) ingest[field] += response.ingest[field];
        }
      }
      const accepted = await withStateLock(dataDir, () => {
        if (scopeOf(loadConfig(dataDir)) !== scope) return false;
        const state = readSyncState(dataDir);
        adoptServerResult(dataDir, state, scope, response, new Date(now()).toISOString());
        if (batch.sent.size) {
          const outbox = readOutbox(dataDir);
          for (const [key, { event, priced }] of batch.sent) {
            if (response.summary.pools[priced.pool_id]?.cycle_id != null
              && JSON.stringify(outbox.get(key)) === JSON.stringify(event)) outbox.delete(key);
          }
          writeOutbox(dataDir, outbox);
        }
        return true;
      });
      if (!accepted) return { ok: false, status: 'superseded', ...clientView(dataDir) };
    }
    return { ok: true, status: 'synced', ingest, ...clientView(dataDir) };
  } catch (err) {
    if (attempt) await recordFailure(dataDir, attempt, err.message);
    return { ok: false, status: 'error', error: err.message, ...clientView(dataDir) };
  } finally {
    release();
  }
}

function requireConnection(dataDir) {
  const config = loadConfig(dataDir);
  if (!isConfigured(config)) throw new Error('Configure a server and group token first.');
  return config;
}

export function selectSummary(summary, pool = 'all') {
  if (pool === 'all') return summary;
  if (!Object.hasOwn(POOLS, pool)) throw new Error('Invalid pool. Use all, gemini, or claude_gpt.');
  return summary?.pools?.[pool] || null;
}

async function cachedHistory(dataDir, endpoint) {
  const config = requireConnection(dataDir);
  const path = join(dataDir, 'cached_history.json');
  const scope = scopeOf(config);
  let result;
  try {
    result = await requestServer(config, endpoint);
  } catch (err) {
    const cached = readJson(path);
    if (err.status !== 401 && cached?.scope === scope && Object.hasOwn(cached.entries, endpoint)) {
      return { ...cached.entries[endpoint], cached: true };
    }
    throw err;
  }
  await withStateLock(dataDir, () => {
    if (scopeOf(loadConfig(dataDir)) !== scope) return;
    const cached = readJson(path);
    const entries = cached?.scope === scope ? cached.entries : {};
    writeJson(path, { scope, entries: { ...entries, [endpoint]: result } });
  });
  return result;
}

export function getHistory(dataDir, { pool = 'all', limit = 52 } = {}) {
  if (pool !== 'all' && !Object.hasOwn(POOLS, pool)) throw new Error('Invalid history pool.');
  limit = Number(limit);
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('History limit must be a positive integer.');
  const query = new URLSearchParams({ limit: String(limit) });
  if (pool !== 'all') query.set('pool', pool);
  return cachedHistory(dataDir, '/api/v1/history?' + query);
}

export function getHistoryDetail(dataDir, cycleId) {
  if (!/^[1-9]\d*$/.test(String(cycleId))) throw new Error('Invalid cycle ID.');
  return cachedHistory(dataDir, '/api/v1/history/' + cycleId);
}
