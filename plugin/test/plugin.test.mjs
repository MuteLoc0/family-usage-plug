import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { processHookEvent } from '../hooks/tracker.mjs';
import { loadConfig, normalizeServerUrl, saveConfig, testServerConnection } from '../shared/config.mjs';
import { hashConversationId, identityFromUserStatus, resolveMember } from '../shared/identity.mjs';
import { DEFAULT_PRICING_CONFIG, computeTokenCost, loadPricingConfig, resolvePricingProfile } from '../shared/pricing.mjs';
import { parseQuotaSummary, parseUserStatusQuota, updateWeeklySnapshots } from '../shared/quota_parser.mjs';
import { DAY_MS, acquireLock, readJson, readOutbox, readSyncState, resolveAppDataDirs, resolveDataDir, writeJson, writeSyncState } from '../shared/store.mjs';
import { clientView, syncNow } from '../shared/sync_client.mjs';
import { createFamilyService } from '../sidecars/family_monitor/service.mjs';

const plugin = fileURLToPath(new URL('..', import.meta.url));
const iso = (time) => new Date(time).toISOString();
const minute = 60_000;
const token = 'mock-group-token';
const account = {
  email: '  Alice.Test@Example.org  ',
  name: 'Alice 张',
  userTier: { name: 'Google AI Pro', description: 'Pro subscription' },
};

function workspace(t) {
  const home = mkdtempSync(join(plugin, 'test', '.family-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const ide = join(home, '.gemini', 'antigravity');
  const cli = join(home, '.gemini', 'antigravity-cli');
  mkdirSync(join(ide, 'brain'), { recursive: true });
  mkdirSync(join(cli, 'brain'), { recursive: true });
  const dataDir = join(home, 'state');
  const env = {
    PATH: process.env.PATH, HOME: home, AGY_FAMILY_DATA_DIR: dataDir,
    ANTIGRAVITY_APP_DATA_DIR: ide,
  };
  return { ide, cli, dataDir, env };
}

function writeTranscript(root, id, records, options = {}) {
  const path = join(root, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, records.map((record) => JSON.stringify(record)).join('\n') + (options.noNewline ? '' : '\n'));
  if (options.mtime) utimesSync(path, options.mtime / 1000, options.mtime / 1000);
  return path;
}

function step(index, timestamp, model = 'Gemini 4 Neon') {
  return {
    step_index: index, created_at: iso(timestamp), model,
    input_tokens: 12_000, cache_read_tokens: 180_000, output_tokens: 2400,
    content: 'private assistant output', thinking: 'private deliberation', prompt: 'private prompt',
    tool_calls: [{ path: '/private/workspace/token-file' }], workspace: '/private/workspace',
    email: account.email.trim(),
  };
}

function quotaResponse(now) {
  return { response: { groups: [
    { displayName: 'Gemini Models', buckets: [
      { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.02, resetTime: iso(now + 5 * 60 * minute) },
      { bucketId: 'gemini-weekly', remainingFraction: 0.4, resetTime: iso(now + 5 * DAY_MS) },
    ] },
    { displayName: 'Claude & GPT', buckets: [
      { bucketId: '3p-weekly', window: 'weekly', remainingFraction: 0.8, resetTime: iso(now + 4 * DAY_MS) },
    ] },
    { displayName: 'Gemini Argon', buckets: [
      { bucketId: 'gemini-argon-wtu-weekly', window: 'weekly', remainingFraction: 0.99, resetTime: iso(now + 6 * DAY_MS) },
    ] },
  ] } };
}

function summary(now, overrides = {}) {
  return {
    generated_at: iso(now), usd_to_cny: 6.66,
    pools: {
      gemini: {
        pool_id: 'gemini', pool_label: 'Gemini Models', cycle_id: 31,
        last_reset_at: iso(now - 2 * DAY_MS), next_reset_at: iso(now + 5 * DAY_MS),
        official_consumed_pct: 60, tracked_cost_usd: 1.2, tracked_cost_cny: 7.992,
        unattributed_pct: 58, members: [], by_model: [], ...overrides,
      },
      claude_gpt: {
        pool_id: 'claude_gpt', pool_label: 'Claude & GPT', cycle_id: 32,
        last_reset_at: iso(now - 3 * DAY_MS), next_reset_at: iso(now + 4 * DAY_MS),
        members: [], by_model: [],
      },
    },
    overall: { tracked_cost_usd: 1.2, tracked_cost_cny: 7.992, members: [] },
  };
}

async function jsonServer(t, handler) {
  const server = createServer(async (req, res) => {
    try {
      let input = '';
      for await (const chunk of req) input += chunk;
      const json = (value, status = 200) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(value));
      };
      await handler(req, input && JSON.parse(input), json, res);
    } catch (err) {
      res.destroy(err);
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return 'http://127.0.0.1:' + server.address().port;
}

function launch(file, args, env, stdin) {
  const child = spawn(file, args, { cwd: plugin, env, stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  if (stdin !== undefined) child.stdin.end(stdin);
  const result = once(child, 'close').then(([code]) => ({ code, stdout, stderr }));
  return { child, result };
}

async function eventually(check, timeout = 4000) {
  const deadline = Date.now() + timeout;
  while (!check()) {
    assert.ok(Date.now() < deadline, 'Timed out waiting for background sync');
    await delay(20);
  }
}

test('normalizes domain, IP, localhost, and IPv6 server URLs', () => {
  const cases = {
    'quota.example.com': 'https://quota.example.com',
    ' https://quota.example.com/ ': 'https://quota.example.com',
    '192.168.1.10:8787': 'http://192.168.1.10:8787',
    'http://192.168.1.10:8787/': 'http://192.168.1.10:8787',
    '[::1]:8787': 'http://[::1]:8787',
    'localhost:8787': 'http://localhost:8787',
    'quota.example.com:8787': 'https://quota.example.com:8787',
  };
  for (const [input, expected] of Object.entries(cases)) assert.equal(normalizeServerUrl(input), expected);
  for (const input of ['file:///tmp/socket', 'javascript:alert(1)', 'ftp://host.site', 'http://bad host', 'http://-bad.host',
    'user:pass@host.site', 'https://site.test/path', 'host.test?x=1', 'http://127.1', 'http://::1', 'localhost:65536',
    'localhost:0', 'http://bad_name.example', 'http://[not-ip]:8787', '']) {
    assert.throws(() => normalizeServerUrl(input), /HTTP|valid|host|port|domain/i, input);
  }
});

test('tests public health and Bearer authentication independently', async (t) => {
  const requests = [];
  const server = await jsonServer(t, (req, _, json) => {
    requests.push([req.url, req.headers.authorization]);
    if (req.url === '/health') return json({ status: 'ok' });
    return req.headers.authorization === 'Bearer ' + token
      ? json({ pricing_config: DEFAULT_PRICING_CONFIG }) : json({ error: 'unauthorized' }, 401);
  });
  assert.deepEqual(await testServerConnection(server, token), {
    serverUrl: server, healthy: true, reachable: true, authenticated: true, error: null,
  });
  assert.equal((await testServerConnection(server, 'wrong')).authenticated, false);
  assert.ok(requests.some(([path, auth]) => path === '/api/v1/config' && auth === 'Bearer ' + token));
  assert.ok(requests.filter(([path]) => path === '/health').every(([, auth]) => auth === undefined));
});

test('parses weekly pools only and computes independent UTC reset anchors', () => {
  const now = Date.UTC(2026, 10, 28, 13);
  const parsed = parseQuotaSummary(quotaResponse(now), now);
  assert.deepEqual(Object.keys(parsed), ['gemini', 'claude_gpt']);
  const snap = updateWeeklySnapshots({}, parsed, now);
  assert.deepEqual(snap.gemini, {
    pool_id: 'gemini', observed_at: iso(now), remaining_fraction: 0.4,
    next_reset_at: iso(now + 5 * DAY_MS), last_reset_at: iso(now - 2 * DAY_MS),
    reset_source: 'next_reset_minus_7d', reset_confidence: 2,
  });
  assert.equal(snap.claude_gpt.last_reset_at, iso(now - 3 * DAY_MS));

  const status = parseUserStatusQuota({ userStatus: { cascadeModelConfigData: {
    quotaInfo: {
      'gemini-argon-wtu-weekly': { remainingFraction: 0.98, window: 'weekly' },
      'gemini-5h': { remainingFraction: 0.1, resetTime: iso(now + 6 * DAY_MS) },
      'gemini-weekly': { remainingFraction: 0.6 },
    },
    clientModelConfigs: [{
      modelOrAlias: { model: 'MODEL_PLACEHOLDER_42' }, modelId: 'Claude Sonnet',
      quotaInfo: { window: 'weekly', remainingFraction: 0.7 },
    }],
  } } }, now);
  assert.deepEqual(Object.keys(status.buckets), ['gemini', 'claude_gpt']);
  assert.equal(status.buckets.gemini.remaining, 0.6);
  assert.equal(status.buckets.claude_gpt.remaining, 0.7);
  assert.equal(status.aliases.MODEL_PLACEHOLDER_42, 'Claude Sonnet');
});

test('anchors a mid-week +3 day transition, excludes the exact 30-minute boundary, and detects fraction jumps', () => {
  const now = Date.UTC(2026, 10, 28, 13);
  const first = updateWeeklySnapshots({}, parseQuotaSummary(quotaResponse(now), now), now);
  const updated = updateWeeklySnapshots(first, {
    gemini: { remaining: 0.3, next: Date.parse(first.gemini.next_reset_at) + 3 * DAY_MS },
    claude_gpt: { remaining: 0.7, next: Date.parse(first.claude_gpt.next_reset_at) + 30 * minute },
  }, now + minute);
  assert.equal(updated.gemini.reset_source, 'transition_anchor');
  assert.equal(updated.gemini.reset_confidence, 3);
  assert.equal(updated.gemini.last_reset_at, iso(Date.parse(updated.gemini.next_reset_at) - 7 * DAY_MS));
  assert.equal(updated.claude_gpt.reset_confidence, 2);

  const fraction = updateWeeklySnapshots(updated, {
    gemini: { remaining: 0.45, next: NaN },
  }, now + 2 * minute);
  assert.equal(fraction.gemini.reset_confidence, 3);
  assert.equal(fraction.gemini.last_reset_at, iso(now + 2 * minute));
  const later = updateWeeklySnapshots(fraction, {
    gemini: { remaining: 0.44, next: NaN },
  }, now + 3 * minute);
  assert.equal(later.gemini.last_reset_at, fraction.gemini.last_reset_at);
  assert.equal(later.gemini.reset_confidence, 3);
});

test('uses hashed account identities and the sanitized Antigravity account name', () => {
  const hash = (text, length) => createHash('sha256').update(text).digest('hex').slice(0, length);
  const cache = identityFromUserStatus({ userStatus: account }, Date.now());
  const member = resolveMember(cache, 'dev_abc', 'ide');
  assert.deepEqual(member, {
    member_id: 'usr_' + hash('agy-family:v1:alice.test@example.org', 16),
    display_name: 'Alice 张', identity_source: 'account_email_hash', device_id: 'dev_abc',
    client_kind: 'ide', tier_name: 'Google AI Pro',
  });
  const named = identityFromUserStatus({ userStatus: { name: account.name } }, Date.now());
  const nameMember = resolveMember(named, 'dev_abc', 'cli');
  assert.equal(nameMember.member_id, 'usr_' + hash('agy-family:name:v1:alice 张', 16));
  assert.equal(nameMember.identity_source, 'account_name_hash');
  assert.equal(nameMember.display_name, account.name);
  const anonymous = resolveMember(null, 'dev_abc', 'cli');
  assert.equal(anonymous.member_id, 'dev_abc');
  assert.equal(anonymous.identity_source, 'device_id');
  assert.equal(anonymous.display_name, 'Member');
  assert.equal(hashConversationId('some-conversation'), 'c_' + hash('agy-family:conv:v1:some-conversation', 20));
  assert.ok(!/example\.org/i.test(JSON.stringify([cache, member])));
  const badName = identityFromUserStatus({ userStatus: { ...account, name: account.email } }, Date.now());
  assert.equal(badName.name, '');
  assert.equal(resolveMember(badName, 'dev_abc', 'cli').display_name, 'Member');
});

test('ignores and clears legacy identity settings on load and save', async (t) => {
  const { dataDir } = workspace(t);
  const path = join(dataDir, 'config.json');
  const legacy = { nickname: 'Old Name', identityMode: 'device', identity_mode: 'device' };
  writeJson(path, { ...legacy, serverUrl: 'https://example.org', groupToken: token, syncIntervalSec: 45, enabled: false });
  const loaded = loadConfig(dataDir);
  assert.deepEqual(loaded, {
    nickname: '', identityMode: 'account', serverUrl: 'https://example.org',
    groupToken: token, syncIntervalSec: 45, enabled: false,
  });
  const saved = await saveConfig(dataDir, { ...legacy, nickname: 42, syncIntervalSec: 60 });
  assert.deepEqual(saved, { ...loaded, syncIntervalSec: 60 });
  assert.deepEqual(readJson(path), saved);
});

test('uses ordered pricing and calculates API-equivalent cost at the contract rates', () => {
  const { models, usd_to_cny, weekly_quota_usd } = DEFAULT_PRICING_CONFIG;
  assert.equal(usd_to_cny, 6.66);
  assert.deepEqual(weekly_quota_usd, { gemini: 120, claude_gpt: 120 });
  assert.deepEqual(models.map(({ key }) => key), [
    'gemini-4-carbon', 'gemini-4-argon', 'gemini-4-neon', 'gemini-4-hydrogen', 'gemini-3.8-flash',
    'gemini-pro', 'gemini-flash', 'claude-opus', 'claude-sonnet', 'gpt', 'default',
  ]);
  const tokens = { input_tokens: 1_000_000, cache_read_tokens: 1_000_000, output_tokens: 1_000_000 };
  for (const [name, key, input, cacheRead, output] of [
    ['Gemini 4 Carbon', 'gemini-4-carbon', 4, 0.20, 20],
    ['gemini-pro-orchestrator', 'gemini-4-carbon', 4, 0.20, 20],
    ['gemini-pro-orchestrator-argon', 'gemini-4-argon', 4, 0.20, 20],
    [' GEMINI-PRO-ORCHESTRATOR-NEON ', 'gemini-4-neon', 3, 0.15, 15],
    ['gemini-4-hydrogen', 'gemini-4-hydrogen', 1.5, 0.075, 7.5],
    ['gemini-3.8-flash', 'gemini-3.8-flash', 0.75, 0.075, 3.75],
    ['Gemini 3.6 Flash', 'gemini-3.8-flash', 0.75, 0.075, 3.75],
    ['gemini-3.1-pro', 'gemini-pro', 2, 0.20, 12],
    ['gemini-2.5-flash', 'gemini-flash', 0.30, 0.03, 2.50],
    ['Claude Opus', 'claude-opus', 4, 0.20, 20],
    ['Claude Sonnet', 'claude-sonnet', 2, 0.10, 10],
    ['GPT Codex', 'gpt', 2, 0.10, 10],
    ['auto', 'default', 1.5, 0.075, 7.5],
  ]) {
    const result = computeTokenCost(tokens, name);
    assert.equal(result.pricing_profile_key, key, name);
    assert.deepEqual([result.input_usd, result.cache_read_usd, result.output_usd], [input, cacheRead, output], name);
    assert.equal(result.total_cny, (input + cacheRead + output) * 6.66, name);
  }
  assert.equal(resolvePricingProfile('gemini-pro-orchestrator-unclassified').key, 'gemini-pro');
  const cost = computeTokenCost(step(1, Date.now()), 'Gemini 4 Neon');
  assert.ok(Math.abs(cost.total_usd - 0.099) < 1e-10);
  assert.ok(Math.abs(cost.total_cny - 0.65934) < 1e-10);
});

test('round-trips sanitized usage, deduplicates roots, widens the scan window, and adopts server prices', async (t) => {
  const { dataDir, env, ide, cli } = workspace(t);
  const now = Date.now();
  const seen = [];
  const pricing = structuredClone(DEFAULT_PRICING_CONFIG);
  pricing.version = 11;
  pricing.models.find(({ key }) => key === 'gemini-4-neon').input_per_1m = 6;
  let disconnect = true;
  const server = await jsonServer(t, (req, data, json, res) => {
    if (req.url === '/api/v1/sync') {
      assert.equal(req.headers.authorization, 'Bearer ' + token);
      seen.push(data);
      if (disconnect) return res.destroy();
      return json({
        server_utc: iso(now), ingest: { received_events: data.events.length },
        pricing_config: pricing,
        summary: summary(now, { last_reset_at: iso(now - 4 * DAY_MS), next_reset_at: iso(now + 3 * DAY_MS) }),
      });
    }
    return json({}, 404);
  });
  const rpcCalls = [];
  env.ANTIGRAVITY_LS_ADDRESS = await jsonServer(t, (req, _, json) => {
    rpcCalls.push(req.url.split('/').at(-1));
    if (req.url.endsWith('/GetUserStatus')) {
      return json({ userStatus: { ...account, cascadeModelConfigData: {
        clientModelConfigs: [{ modelOrAlias: { model: 'MODEL_PLACEHOLDER_42' }, modelId: 'gemini-4-neon-high' }],
      } } });
    }
    return json(quotaResponse(now));
  });
  writeJson(join(dataDir, 'config.json'), { serverUrl: server, groupToken: token, identityMode: 'device', nickname: 'Old Nickname' });
  const conv = 'private-conversation-id';
  const early = step(1, now - 3 * DAY_MS);
  const current = step(2, now - 10 * minute, 'MODEL_PLACEHOLDER_42');
  writeTranscript(ide, conv, [{ ...current, input_tokens: 99 }], { mtime: now - 30 * minute });
  const path = writeTranscript(cli, conv, [early, current], { mtime: now - minute });
  const oldPath = writeTranscript(ide, 'historical', [step(1, now - 75 * DAY_MS)], { mtime: now - 75 * DAY_MS });
  const oldHashed = hashConversationId('historical');

  const failed = await syncNow({ reason: 'interval', env, now: () => now });
  assert.equal(failed.status, 'error');
  assert.ok(failed.sync.lastErrorAt.endsWith('Z'));
  const outbox = readFileSync(join(dataDir, 'outbox.jsonl'), 'utf8');
  assert.equal(readOutbox(dataDir).size, 1);
  assert.deepEqual(rpcCalls.sort(), ['GetUserStatus', 'RetrieveUserQuotaSummary']);
  assert.equal((await syncNow({ reason: 'interval', env, now: () => now + 1000 })).status, 'cooldown');
  assert.equal(readFileSync(join(dataDir, 'outbox.jsonl'), 'utf8'), outbox);

  disconnect = false;
  const uploaded = await syncNow({ reason: 'manual', force: true, env, now: () => now + 2000 });
  assert.equal(uploaded.ok, true);
  assert.equal(seen[1].client_pricing_version, 1);
  assert.equal(seen[1].sync_reason, 'manual');
  assert.equal(seen[1].events.length, 1);
  const event = seen[1].events[0];
  assert.equal(event.input_tokens, current.input_tokens);
  assert.equal(event.model_name, 'gemini-4-neon-high');
  assert.equal(event.conv_id_hash, hashConversationId(conv));
  assert.equal(seen[1].member.display_name, account.name);
  assert.equal(seen[1].member.identity_source, 'account_email_hash');
  assert.equal(seen[1].quota_snapshots.length, 2);
  assert.deepEqual(Object.keys(event).sort(), [
    'cache_read_tokens', 'client_cache_read_usd', 'client_cost_usd', 'client_input_usd', 'client_output_usd',
    'conv_id_hash', 'input_tokens', 'model_name', 'occurred_at', 'output_tokens', 'pool_id',
    'pricing_profile_key', 'step_index',
  ]);
  const wire = JSON.stringify(seen);
  for (const privateValue of [dataDir, conv, oldPath, oldHashed, account.email.trim(), 'private prompt',
    'private assistant output', 'private deliberation', '/private/workspace']) {
    assert.ok(!wire.includes(privateValue), privateValue);
  }
  assert.ok(!readFileSync(join(dataDir, 'identity_cache.json'), 'utf8').includes(account.email.trim()));
  assert.equal(readOutbox(dataDir).size, 0);
  assert.equal(loadPricingConfig(dataDir).version, 11);
  assert.equal(readSyncState(dataDir).cycles.gemini.last_reset_at, iso(now - 4 * DAY_MS));
  assert.deepEqual(readJson(join(dataDir, 'cached_summary.json')), uploaded.summary);

  appendFileSync(path, JSON.stringify(step(3, now)) + '\n');
  assert.equal((await syncNow({ reason: 'manual', force: true, env, now: () => now + 3000 })).ok, true);
  assert.equal(seen[2].client_pricing_version, 11);
  assert.deepEqual(seen[2].events.map((x) => x.step_index), [1, 3]);
  assert.ok(seen[2].events.every((x) => Math.abs(x.client_cost_usd - 0.135) < 1e-10));
  assert.equal((await syncNow({ reason: 'manual', force: true, env, now: () => now + 4000 })).ok, true);
  assert.deepEqual(seen[3].events, []);
});

test('a blocked sync fails fast and leaves any update queued during the upload', async (t) => {
  const { dataDir, env, ide } = workspace(t);
  const now = Date.now();
  const syncs = [];
  let unblock;
  const gate = new Promise((resolve) => { unblock = resolve; });
  const server = await jsonServer(t, async (req, data, json) => {
    if (req.url !== '/api/v1/sync') return json({}, 404);
    syncs.push(data);
    if (syncs.length === 1) await gate;
    return json({ pricing_config: DEFAULT_PRICING_CONFIG, summary: summary(now) });
  });
  await saveConfig(dataDir, { serverUrl: server, groupToken: token });
  const path = writeTranscript(ide, 'concurrent', [step(1, now)], { noNewline: true });
  const active = syncNow({ env, force: true, reason: 'manual' });
  await eventually(() => syncs.length === 1);
  try {
    const second = await syncNow({ env, force: true, reason: 'manual' });
    assert.equal(second.status, 'busy');
    writeFileSync(path, JSON.stringify({ ...step(1, now), output_tokens: 8000 }) + '\n');
    const hook = launch('./hooks/run.sh', [], env, JSON.stringify({ hookEventName: 'PostInvocation', conversationId: 'concurrent' }));
    assert.deepEqual(await hook.result, { code: 0, stdout: '{}\n', stderr: '' });
  } finally {
    unblock();
  }
  assert.equal((await active).ok, true);
  assert.equal([...readOutbox(dataDir).values()][0].output_tokens, 8000);
  assert.equal((await syncNow({ env, force: true, reason: 'manual' })).ok, true);
  assert.equal(syncs[1].events[0].output_tokens, 8000);
  assert.equal((await syncNow({ env, force: true, reason: 'manual' })).ok, true);
  assert.deepEqual(syncs[2].events, []);
});

test('hooks debounce a detached SessionStart sync and throttle PostInvocation and Stop', async (t) => {
  const { dataDir, env, ide, cli } = workspace(t);
  const seen = [];
  const now = Date.now();
  let releaseSlow;
  const slow = new Promise((resolve) => { releaseSlow = resolve; });
  const address = await jsonServer(t, async (req, data, json) => {
    if (req.url !== '/api/v1/sync') return json({}, 404);
    seen.push(data);
    await slow;
    json({ pricing_config: DEFAULT_PRICING_CONFIG, summary: summary(now) });
  });
  await saveConfig(dataDir, { serverUrl: address, groupToken: token });
  const run = async (hookEventName) => {
    const timer = performance.now();
    const { result } = launch('./hooks/run.sh', [hookEventName], env, '{}');
    assert.deepEqual(await result, { code: 0, stdout: '{}\n', stderr: '' });
    assert.ok(performance.now() - timer < 1400, 'hook must exit without waiting for the remote response');
  };
  try {
    await run('SessionStart');
    await eventually(() => seen.length === 1);
    assert.equal(seen[0].sync_reason, 'startup');
    assert.ok(readSyncState(dataDir).lastSyncAttemptAt);
    await run('SessionStart');
    await run('PostInvocation');
    await run('Stop');
  } finally {
    releaseSlow();
  }
  await eventually(() => clientView(dataDir).sync.lastSyncAt);
  await run('SessionStart');
  assert.equal(seen.length, 1);
  writeSyncState(dataDir, { ...readSyncState(dataDir), lastSyncAttemptAt: iso(Date.now() - 299_000) });
  await run('PostInvocation');
  await run('Stop');
  assert.equal(seen.length, 1);
  assert.equal(Date.now() - Date.parse(readSyncState(dataDir).lastSyncAttemptAt) > 290_000, true);
  writeSyncState(dataDir, { ...readSyncState(dataDir), lastSyncAttemptAt: iso(Date.now() - 301_000) });
  await run('Stop');
  await eventually(() => seen.length === 2);
  assert.equal(seen[1].sync_reason, 'interval');

  assert.deepEqual(resolveAppDataDirs(env).sort(), [cli, ide].sort());
  const custom = join(dirname(env.HOME), 'non-gemini-fixture');
  assert.deepEqual(resolveAppDataDirs({ ...env, ANTIGRAVITY_APP_DATA_DIR: custom }), []);
  assert.equal(resolveDataDir({ HOME: env.HOME, ANTIGRAVITY_APP_DATA_DIR: cli }),
    join(ide, 'agy_family_usage'));
});

test('non-startup hooks reuse fresh local quota and bound stalled LS calls', async (t) => {
  const { dataDir, env } = workspace(t);
  const now = Date.now();
  let calls = 0;
  let stalled = false;
  env.ANTIGRAVITY_LS_ADDRESS = await jsonServer(t, (req, _, json) => {
    calls++;
    if (stalled) return;
    return json(req.url.endsWith('/GetUserStatus') ? { userStatus: account } : quotaResponse(now));
  });
  await processHookEvent({}, { env, eventName: 'SessionStart', now: () => now });
  assert.equal(calls, 2);
  assert.equal(readJson(join(dataDir, 'weekly_quota.json')).snapshots.gemini.remaining_fraction, 0.4);
  await processHookEvent({}, { env, eventName: 'PreInvocation', now: () => now + 10_000 });
  assert.equal(calls, 2);
  stalled = true;
  const start = performance.now();
  await processHookEvent({}, { env, eventName: 'Stop', now: () => now + 31_000 });
  assert.equal(calls, 4);
  assert.ok(performance.now() - start < 1300, 'local RPC must leave time within the 3 second hook budget');
});

test('sync lock recovers from a stale PID', (t) => {
  const { dataDir } = workspace(t);
  mkdirSync(dataDir);
  symlinkSync('2147483647:stale', join(dataDir, 'sync.lock'));
  const release = acquireLock(dataDir, 'sync.lock');
  assert.equal(typeof release, 'function');
  assert.equal(acquireLock(dataDir, 'sync.lock'), null);
  release();
});

test('stdio MCP supports initialize, tools/list, and all four tools', async (t) => {
  const { dataDir, env } = workspace(t);
  const now = Date.now();
  const calls = [];
  const server = await jsonServer(t, (req, data, json) => {
    calls.push([req.url, data]);
    if (req.url === '/api/v1/sync') return json({ pricing_config: DEFAULT_PRICING_CONFIG, summary: summary(now) });
    if (req.url.startsWith('/api/v1/history?')) return json({ cycles: [{ cycle_id: 42, pool_id: 'gemini' }] });
    return json({}, 404);
  });
  await saveConfig(dataDir, { serverUrl: server, groupToken: token });
  await syncNow({ env, force: true, reason: 'manual' }); // Debounce automatic startup during protocol assertions.
  const { child, result } = launch('./bin/run_mcp.sh', [], env);
  t.after(() => child.kill());
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let nextId = 1;
  function write(message) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  }
  async function request(method, params) {
    const id = nextId++;
    write({ id, method, params });
    const { value } = await lines.next();
    const response = JSON.parse(value);
    assert.equal(response.id, id);
    return response;
  }
  async function tool(name, args) {
    const response = await request('tools/call', { name, arguments: args });
    assert.ok(!response.result.isError);
    return JSON.parse(response.result.content[0].text);
  }
  const initial = await request('initialize', { protocolVersion: '2025-06-18' });
  assert.equal(initial.result.protocolVersion, '2025-06-18');
  write({ method: 'notifications/initialized' });
  const list = await request('tools/list');
  assert.deepEqual(list.result.tools.map(({ name }) => name), [
    'family_usage_summary', 'family_usage_refresh', 'family_usage_history', 'family_usage_pricing',
  ]);
  assert.equal((await tool('family_usage_summary', { pool: 'gemini' })).summary.cycle_id, 31);
  assert.equal((await tool('family_usage_pricing')).weekly_quota_usd.gemini, 120);
  assert.equal((await tool('family_usage_history', { pool: 'gemini', limit: 2 })).cycles[0].cycle_id, 42);
  assert.equal((await tool('family_usage_refresh')).summary.pools.claude_gpt.cycle_id, 32);
  assert.equal((await request('tools/call', { name: 'family_usage_summary', arguments: { pool: 'unknown' } })).error.code, -32602);
  child.stdin.end();
  const exit = await result;
  assert.equal(exit.code, 0);
  assert.equal(exit.stderr, '');
  assert.equal(calls.filter(([url]) => url === '/api/v1/sync').at(-1)[1].member.client_kind, 'ide');
  assert.ok(calls.some(([url]) => url === '/api/v1/history?limit=2&pool=gemini'));
});

test('direct CLI config, status, pricing, and forced sync share the same local state', async (t) => {
  const { dataDir, env } = workspace(t);
  const now = Date.now();
  let syncs = 0;
  const server = await jsonServer(t, (req, body, json) => {
    if (req.url === '/api/v1/sync') {
      syncs++;
      assert.equal(body.member.client_kind, 'cli');
      return json({ pricing_config: DEFAULT_PRICING_CONFIG, summary: summary(now) });
    }
    return json({ cycles: [] });
  });
  const cli = async (...args) => (await launch(process.execPath, ['bin/family_usage_cli.mjs', ...args], env, '').result);
  writeJson(join(dataDir, 'identity_cache.json'), identityFromUserStatus(account, now));
  const saved = await cli('config', '--server', server, '--token', token, '--nickname', 'Old Nickname',
    '--identity-mode', 'device', '--interval', '30');
  assert.equal(saved.code, 0);
  assert.match(saved.stdout, /Group token  Saved/);
  assert.ok(!saved.stdout.includes(token));
  assert.match(saved.stdout, /Alice 张/);
  assert.match(saved.stdout, /account \(locked\)/);
  assert.ok(!saved.stdout.includes('Old Nickname'));
  assert.equal(clientView(dataDir).config.nickname, '');
  assert.equal(clientView(dataDir).config.identityMode, 'account');
  assert.match((await cli('sync')).stdout, /Official used/);
  assert.match((await cli('sync')).stdout, /Last sync/);
  assert.equal(syncs, 2);
  assert.match((await cli('status', '--pool', 'gemini')).stdout, /Gemini Models/);
  assert.match((await cli('pricing')).stdout, /gemini-4-neon/);
  assert.match((await cli('history')).stdout, /No archived weekly reports/);
});

test('Sidecar handles masked configuration, manual refresh, history, and read-only server pricing', async (t) => {
  const { dataDir, env } = workspace(t);
  const calls = [];
  const now = Date.now();
  const pricing = structuredClone(DEFAULT_PRICING_CONFIG);
  pricing.version = 3;
  pricing.usd_to_cny = 7;
  pricing.weekly_quota_usd = { gemini: 130, claude_gpt: 170 };
  pricing.plan_hint = 'Family Plan';
  const server = await jsonServer(t, (req, body, json) => {
    calls.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
    if (req.url === '/health') return json({ status: 'ok' });
    if (req.url === '/api/v1/config') return json({ pricing_config: pricing });
    if (req.url.startsWith('/api/v1/history?')) return json({ cycles: [{ cycle_id: 17 }] });
    if (req.url === '/api/v1/history/17') return json({ cycle_id: 17, members: [] });
    return json({ pricing_config: pricing, summary: summary(now) });
  });

  const sidecar = createFamilyService({ env, dataDir });
  t.after(() => sidecar.stop());
  assert.equal(sidecar.state().configured, false);
  assert.equal(sidecar.state().accountName, '');
  assert.equal(sidecar.pricing, undefined);
  assert.equal(sidecar.quotaBudget, undefined);
  const local = await sidecar.save({
    serverUrl: server, groupToken: token, nickname: 'Old Nickname', identityMode: 'device',
    syncIntervalSec: 45, test: true,
  });
  assert.equal(local.connection.authenticated, true);
  assert.equal(local.config.syncIntervalSec, 45);
  assert.equal(local.config.hasGroupToken, true);
  assert.equal(local.config.nickname, '');
  assert.equal(local.config.identityMode, 'account');
  assert.ok(!JSON.stringify(local).includes(token));
  env.ANTIGRAVITY_LS_ADDRESS = await jsonServer(t, (req, _, json) => {
    json(req.url.endsWith('/GetUserStatus') ? { userStatus: account } : quotaResponse(now));
  });
  assert.equal((await sidecar.test({ serverUrl: server + '/' })).authenticated, true);
  assert.equal((await sidecar.start()).status, 'synced');
  assert.equal(sidecar.state().accountName, account.name);
  assert.equal((await sidecar.refresh()).status, 'synced');
  assert.equal((await sidecar.history({ pool: 'gemini' })).cycles[0].cycle_id, 17);
  assert.equal((await sidecar.historyDetail({ cycleId: '17' })).cycle_id, 17);

  assert.equal(sidecar.state().pricing_config.version, 3);
  assert.equal(sidecar.state().pricing_config.usd_to_cny, 7);
  assert.equal(sidecar.state().pricing_config.weekly_quota_usd.claude_gpt, 170);
  assert.deepEqual(calls.filter(({ method }) => method === 'PUT'), []);
  await assert.rejects(sidecar.save({ syncIntervalSec: 5 }), /between 30/);
  assert.equal((await sidecar.save({ enabled: false })).config.enabled, false);
  assert.equal((await sidecar.refresh()).status, 'disabled');
});
