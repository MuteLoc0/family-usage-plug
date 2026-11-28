import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectToOutbox, priceEvent } from './collector.mjs';
import { isConfigured, loadConfig, requestServer } from './config.mjs';
import { clientKind, newDeviceId, resolveMember, sha256 } from './identity.mjs';
import { commitLocalObservation, readLocalObservation } from './ls_client.mjs';
import { DEFAULT_PRICING_CONFIG, loadPricingConfig, pushPricing, pushQuotaBudget, savePricingConfig } from './pricing.mjs';
import {
  acquireLock, POOLS, readJson, readOutbox, readSyncState, resolveAppDataDirs, resolveDataDir,
  withStateLock, writeJson, writeOutbox, writeSyncState,
} from './store.mjs';

export const CLIENT_VERSION = '0.1.0';
const WORKER = fileURLToPath(new URL('../bin/sync_worker.mjs', import.meta.url));
const STARTUP_DEBOUNCE_MS = 15_000;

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

export function clientView(dataDir, config = loadConfig(dataDir)) {
  const state = readSyncState(dataDir);
  const scope = scopeOf(config);
  const { groupToken, ...masked } = config;
  return {
    config: { ...masked, hasGroupToken: Boolean(groupToken) },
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

export function collectLocal({ dataDir, env, config, nowMs, observation, target, deadline, byteLimit, scan = true }) {
  const quota = commitLocalObservation(dataDir, observation);
  const scope = scopeOf(config);
  const state = readSyncState(dataDir);
  const current = scope && state.cacheScope === scope;
  const pricing = current ? loadPricingConfig(dataDir) : DEFAULT_PRICING_CONFIG;
  return {
    quota,
    pricing,
    outbox: scan ? collectToOutbox({
      dataDir, roots: resolveAppDataDirs(env), quota, pricing, target, deadline, byteLimit, nowMs,
      authoritative: current ? state.cycles : undefined,
      scope,
    }) : null,
  };
}

export async function scheduleDetachedSync({
  reason, env = process.env, dataDir = resolveDataDir(env), nowMs = Date.now(),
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
      if (!isDue(config, state, scope, reason, nowMs)) return null;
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
    const observation = await readLocalObservation({ env, dataDir, nowMs });
    const pending = await withStateLock(dataDir, () => {
      const current = loadConfig(dataDir);
      if (!current.enabled || scopeOf(current) !== scope) return null;
      const { quota, pricing, outbox } = collectLocal({ dataDir, env, config: current, nowMs, observation });
      const identity = readJson(join(dataDir, 'identity_cache.json'));
      const member = resolveMember(current, identity, ensureDeviceId(dataDir), clientKind(env));
      const sent = new Map();
      const events = [];
      for (const [key, event] of outbox) {
        const priced = priceEvent(event, pricing);
        if (!priced) continue;
        sent.set(key, event);
        events.push(priced);
      }
      return { sent, body: {
        client_utc: new Date(nowMs).toISOString(),
        client_version: CLIENT_VERSION,
        sync_reason: reason,
        client_pricing_version: pricing.version,
        member,
        quota_snapshots: Object.keys(POOLS).map((pool) => quota.snapshots[pool]).filter(Boolean),
        events,
      } };
    });
    if (!pending) return { ok: false, status: 'superseded', ...clientView(dataDir) };

    const response = await requestServer(config, '/api/v1/sync', { method: 'POST', body: pending.body });
    const accepted = await withStateLock(dataDir, () => {
      if (scopeOf(loadConfig(dataDir)) !== scope) return false;
      const state = readSyncState(dataDir);
      adoptServerResult(dataDir, state, scope, response, new Date(now()).toISOString());
      if (pending.sent.size) {
        const outbox = readOutbox(dataDir);
        for (const [key, event] of pending.sent) {
          if (JSON.stringify(outbox.get(key)) === JSON.stringify(event)) outbox.delete(key);
        }
        writeOutbox(dataDir, outbox);
      }
      return true;
    });
    return { ok: accepted, status: accepted ? 'synced' : 'superseded', ingest: response.ingest, ...clientView(dataDir) };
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

async function updateServerSettings(dataDir, update, body) {
  const release = acquireLock(dataDir, 'sync.lock');
  if (!release) throw new Error('A sync is in progress. Try again shortly.');
  try {
    const config = requireConnection(dataDir);
    const scope = scopeOf(config);
    const response = await update(config, body);
    await withStateLock(dataDir, () => {
      if (scopeOf(loadConfig(dataDir)) !== scope) throw new Error('The server connection changed during the request.');
      adoptServerResult(dataDir, readSyncState(dataDir), scope, response);
    });
    return { pricing_config: response.pricing_config, summary: response.summary };
  } finally {
    release();
  }
}

export function updateServerPricing(dataDir, body) {
  return updateServerSettings(dataDir, pushPricing, body);
}

export function updateServerQuotaBudget(dataDir, body) {
  return updateServerSettings(dataDir, pushQuotaBudget, body);
}
