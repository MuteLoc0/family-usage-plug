import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { delimiter, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { processHookEvent } from '../hooks/tracker.mjs';
import { fetchCliUsageQuota, findAgyBinary } from '../shared/cli_quota.mjs';
import { loadConfig, normalizeServerUrl, saveConfig, testServerConnection } from '../shared/config.mjs';
import { bindAccount, observeStatusLine } from '../shared/account_state.mjs';
import { emailMemberId, hashConversationId, readAccounts, resolveMember } from '../shared/identity.mjs';
import { DEFAULT_PRICING_CONFIG, computeTokenCost, loadPricingConfig, resolvePricingProfile } from '../shared/pricing.mjs';
import { parseCliUsageQuota, parseStatusLineQuota, updateWeeklySnapshots } from '../shared/quota_parser.mjs';
import { DAY_MS, acquireLock, readJson, readOutbox, readSyncState, resolveAppDataDirs, resolveDataDir, writeJson, writeSyncState } from '../shared/store.mjs';
import { clientView, collectLocal, syncNow } from '../shared/sync_client.mjs';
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
    ANTIGRAVITY_APP_DATA_DIR: ide, AGY_FAMILY_DISABLE_CLI_QUOTA: '1',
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
  return {
    'gemini-5h': { remaining_fraction: 0.02, reset_time: iso(now + 5 * 60 * minute) },
    'gemini-weekly': { remaining_fraction: 0.4, reset_time: iso(now + 5 * DAY_MS) },
    '3p-weekly': { remaining_fraction: 0.8, reset_time: iso(now + 4 * DAY_MS) },
    'gemini-argon-wtu-weekly': { remaining_fraction: 0.99, reset_time: iso(now + 6 * DAY_MS) },
  };
}

function statusLine(now, extra = {}) {
  return { email: account.email, plan_tier: account.userTier.name, quota: quotaResponse(now), ...extra };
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
  const parsed = parseStatusLineQuota(quotaResponse(now));
  assert.deepEqual(Object.keys(parsed), ['gemini', 'claude_gpt']);
  const snap = updateWeeklySnapshots({}, parsed, now);
  assert.deepEqual(snap.gemini, {
    pool_id: 'gemini', observed_at: iso(now), remaining_fraction: 0.4,
    next_reset_at: iso(now + 5 * DAY_MS), last_reset_at: iso(now - 2 * DAY_MS),
    reset_source: 'next_reset_minus_7d', reset_confidence: 2,
  });
  assert.equal(snap.claude_gpt.last_reset_at, iso(now - 3 * DAY_MS));

  const disabled = parseStatusLineQuota({ '3p-weekly': { disabled: true, remaining_fraction: 0.4 } });
  assert.deepEqual(disabled, {});
});

test('anchors a mid-week +3 day transition, excludes the exact 30-minute boundary, and detects fraction jumps', () => {
  const now = Date.UTC(2026, 10, 28, 13);
  const first = updateWeeklySnapshots({}, parseStatusLineQuota(quotaResponse(now)), now);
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

test('normalizes email across devices and preserves the existing identity when status is empty', async (t) => {
  const { dataDir } = workspace(t);
  const hash = (text, length) => createHash('sha256').update(text).digest('hex').slice(0, length);
  const id = emailMemberId(account.email);
  assert.equal(id, 'usr_' + hash('agy-family:v1:alice.test@example.org', 16));
  assert.equal(emailMemberId('alice.test@example.org'), id);
  assert.equal(emailMemberId(account.name), null);
  await bindAccount(dataDir, account.email, account.name);
  await observeStatusLine(dataDir, statusLine(Date.now(), { conversation_id: 'some-conversation' }));
  await observeStatusLine(dataDir, { name: 'Other' });
  const accounts = readAccounts(dataDir);
  const member = resolveMember(id, accounts.profiles[id], 'dev_abc', 'ide');
  assert.deepEqual(member, {
    member_id: id, display_name: 'Alice 张', identity_source: 'account_email_hash', device_id: 'dev_abc',
    client_kind: 'ide', tier_name: 'Google AI Pro',
  });
  assert.equal(accounts.conversations[hashConversationId('some-conversation')], id);
  assert.ok(!/example\.org/i.test(JSON.stringify(accounts)));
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
  await bindAccount(dataDir, account.email, account.name);
  await observeStatusLine(dataDir, statusLine(now), now);
  writeJson(join(dataDir, 'weekly_quota.json'), {
    aliases: { MODEL_PLACEHOLDER_42: 'gemini-4-neon-high' },
    snapshots: readAccounts(dataDir).profiles[emailMemberId(account.email)].snapshots,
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
  assert.ok(!readFileSync(join(dataDir, 'accounts.json'), 'utf8').includes(account.email.trim()));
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
  await bindAccount(dataDir, account.email, account.name);
  await observeStatusLine(dataDir, statusLine(now), now);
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
  await observeStatusLine(dataDir, statusLine(now), now);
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
  const waitForUnlock = () => eventually(() => {
    const release = acquireLock(dataDir, 'sync.lock');
    if (!release) return false;
    release();
    return true;
  });
  await eventually(() => clientView(dataDir).sync.lastSyncAt);
  await waitForUnlock();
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
  await waitForUnlock();
  assert.equal(seen[1].sync_reason, 'interval');

  assert.deepEqual(resolveAppDataDirs(env).sort(), [cli, ide].sort());
  const custom = join(dirname(env.HOME), 'non-gemini-fixture');
  assert.deepEqual(resolveAppDataDirs({ ...env, ANTIGRAVITY_APP_DATA_DIR: custom }), []);
  assert.equal(resolveDataDir({ HOME: env.HOME, ANTIGRAVITY_APP_DATA_DIR: cli }),
    join(ide, 'agy_family_usage'));
});

test('keeps unresolved events local, then uploads by conversation owner after an account change', async (t) => {
  const { dataDir, env, ide, cli } = workspace(t);
  const now = Date.now();
  const sent = [];
  const server = await jsonServer(t, (req, body, json) => {
    if (req.url === '/api/v1/sync') sent.push(body);
    else assert.equal(req.url, '/api/v1/summary');
    json({ pricing_config: DEFAULT_PRICING_CONFIG, summary: summary(now) });
  });
  await saveConfig(dataDir, { serverUrl: server, groupToken: token });
  const first = writeTranscript(cli, 'first-account', [step(1, now)], { noNewline: true });
  assert.equal((await syncNow({ env, force: true })).waitingForAccount, true);
  assert.equal(sent.length, 0);
  const capture = launch('./bin/run_statusline.sh', [], env, JSON.stringify(
    statusLine(now, { conversation_id: 'first-account' }),
  ));
  assert.deepEqual(await capture.result, { code: 0, stdout: '', stderr: '' });
  await bindAccount(dataDir, 'second@example.org', 'Second');
  writeTranscript(ide, 'second-account', [step(1, now)]);
  // A rescan may happen when source content or pricing changes.
  appendFileSync(first, '\n' + JSON.stringify(step(2, now)));
  assert.equal((await syncNow({ env, force: true })).waitingForAccount, false);
  assert.equal(readOutbox(dataDir).size, 0);
  const firstEvents = sent.find(body => body.member.member_id === emailMemberId(account.email)).events;
  const secondEvents = sent.find(body => body.member.member_id === emailMemberId('second@example.org')).events;
  assert.deepEqual(firstEvents.map(e => e.step_index), [1, 2]);
  assert.equal(secondEvents[0].conv_id_hash, hashConversationId('second-account'));
  assert.equal(secondEvents.length, 1);
  assert.ok(!JSON.stringify(sent).includes('example.org'));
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
  await observeStatusLine(dataDir, statusLine(now), now);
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
  const bound = await launch(process.execPath, ['bin/family_usage_cli.mjs', 'bind-account', '--name', account.name], env, account.email).result;
  assert.equal(bound.code, 0);
  await observeStatusLine(dataDir, statusLine(now), now);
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
  await bindAccount(dataDir, account.email, account.name);
  await observeStatusLine(dataDir, statusLine(now), now);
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

test('anchors mid-week quota refills without next_reset_at change, preserves anchor, and rolls over next week', () => {
  const t0 = Date.UTC(2026, 10, 28, 13);
  const geminiNext = t0 + 5 * DAY_MS;
  const claudeNext = t0 + 4 * DAY_MS;
  const initial = updateWeeklySnapshots({}, {
    gemini: { remaining: 0.25, next: geminiNext },
    claude_gpt: { remaining: 0.90, next: claudeNext },
  }, t0);

  const t1 = t0 + 10 * minute;
  const refilled = updateWeeklySnapshots(initial, {
    gemini: { remaining: 1.0, next: geminiNext },
    claude_gpt: { remaining: 1.0, next: claudeNext },
  }, t1);
  for (const [pool, nextMs] of [['gemini', geminiNext], ['claude_gpt', claudeNext]]) {
    assert.equal(refilled[pool].last_reset_at, iso(t1), pool);
    assert.equal(refilled[pool].next_reset_at, iso(nextMs), pool);
    assert.equal(refilled[pool].reset_source, 'transition_anchor', pool);
    assert.equal(refilled[pool].reset_confidence, 3, pool);
  }

  const driftedRefill = updateWeeklySnapshots(initial, {
    claude_gpt: { remaining: 1.0, next: claudeNext + 10 * minute },
  }, t1);
  assert.equal(driftedRefill.claude_gpt.last_reset_at, iso(t1));
  assert.equal(driftedRefill.claude_gpt.reset_source, 'transition_anchor');
  assert.equal(driftedRefill.claude_gpt.reset_confidence, 3);

  const t2 = t1 + 15 * minute;
  const sameCycle = updateWeeklySnapshots(refilled, {
    gemini: { remaining: 0.96, next: geminiNext },
    claude_gpt: { remaining: 0.96, next: claudeNext - 5 * minute },
  }, t2);
  assert.equal(sameCycle.gemini.last_reset_at, iso(t1));
  assert.equal(sameCycle.gemini.next_reset_at, iso(geminiNext));
  assert.equal(sameCycle.gemini.reset_source, 'transition_anchor');
  assert.equal(sameCycle.gemini.reset_confidence, 3);
  assert.equal(sameCycle.claude_gpt.last_reset_at, iso(t1));
  assert.equal(sameCycle.claude_gpt.reset_source, 'transition_anchor');
  assert.equal(sameCycle.claude_gpt.reset_confidence, 3);

  const t3 = geminiNext + 10 * minute;
  const rolled = updateWeeklySnapshots(sameCycle, {
    gemini: { remaining: 0.98, next: geminiNext + 7 * DAY_MS },
    claude_gpt: { remaining: 0.98, next: claudeNext + 7 * DAY_MS },
  }, t3);
  assert.equal(rolled.gemini.last_reset_at, iso(geminiNext));
  assert.equal(rolled.gemini.next_reset_at, iso(geminiNext + 7 * DAY_MS));
  assert.equal(rolled.gemini.reset_source, 'transition_anchor');
  assert.equal(rolled.gemini.reset_confidence, 3);
  assert.equal(rolled.claude_gpt.last_reset_at, iso(claudeNext));
  assert.equal(rolled.claude_gpt.next_reset_at, iso(claudeNext + 7 * DAY_MS));
  assert.equal(rolled.claude_gpt.reset_source, 'transition_anchor');
  assert.equal(rolled.claude_gpt.reset_confidence, 3);
});

test('collectLocal uses accounts.json snapshots for scanFloors instead of stale weekly_quota.json while keeping aliases', async (t) => {
  const { dataDir, env, ide, cli } = workspace(t);
  const now = Date.now();
  writeJson(join(dataDir, 'weekly_quota.json'), {
    aliases: { MODEL_LEGACY_42: 'gemini-4-neon-high' },
    snapshots: {
      gemini: {
        pool_id: 'gemini',
        observed_at: iso(now - 30 * DAY_MS),
        remaining_fraction: 0.5,
        last_reset_at: iso(now - 35 * DAY_MS),
        next_reset_at: iso(now - 28 * DAY_MS),
        reset_source: 'next_reset_minus_7d',
        reset_confidence: 2,
      },
      claude_gpt: {
        pool_id: 'claude_gpt',
        observed_at: iso(now - 30 * DAY_MS),
        remaining_fraction: 0.5,
        last_reset_at: iso(now - 35 * DAY_MS),
        next_reset_at: iso(now - 28 * DAY_MS),
        reset_source: 'next_reset_minus_7d',
        reset_confidence: 2,
      },
    },
  });
  await observeStatusLine(dataDir, statusLine(now), now);
  writeTranscript(ide, 'stale-only', [step(1, now - 10 * DAY_MS)], { mtime: now - 10 * DAY_MS });
  writeTranscript(cli, 'current-conv', [
    step(1, now - 10 * DAY_MS),
    step(2, now - 10 * minute, 'MODEL_LEGACY_42'),
  ], { mtime: now - minute });

  const { outbox } = collectLocal({ dataDir, env, config: loadConfig(dataDir), nowMs: now });
  assert.equal(outbox.size, 1);
  const [only] = outbox.values();
  assert.equal(only.conv_id_hash, hashConversationId('current-conv'));
  assert.equal(only.step_index, 2);
  assert.equal(only.model_name, 'gemini-4-neon-high');
});

test('clientView reports accountReady for multi-account profiles and waitingForAccount only when unowned events exist', async (t) => {
  const { dataDir, env, cli } = workspace(t);
  const now = Date.now();

  let view = clientView(dataDir);
  assert.equal(view.accountReady, false);
  assert.equal(view.accountName, '');
  assert.equal(view.waitingForAccount, false);

  writeTranscript(cli, 'unowned-conv', [step(1, now - minute)]);
  collectLocal({ dataDir, env, config: loadConfig(dataDir), nowMs: now });
  view = clientView(dataDir);
  assert.equal(view.accountReady, false);
  assert.equal(view.waitingForAccount, true);

  await observeStatusLine(dataDir, statusLine(now, { email: 'alice@example.org', conversation_id: 'conv-a' }), now);
  await observeStatusLine(dataDir, statusLine(now, { email: 'bob@example.org', conversation_id: 'conv-b' }), now);
  view = clientView(dataDir);
  assert.equal(view.accountReady, true);
  assert.equal(view.accountName, '');
  assert.equal(view.waitingForAccount, true);

  await observeStatusLine(dataDir, statusLine(now, { email: 'alice@example.org', conversation_id: 'unowned-conv' }), now + 1000);
  collectLocal({ dataDir, env, config: loadConfig(dataDir), nowMs: now + 1000 });
  view = clientView(dataDir);
  assert.equal(view.accountReady, true);
  assert.equal(view.accountName, '');
  assert.equal(view.waitingForAccount, false);
});

test('conflicted conversations drop unattributed follow-up events without stalling outbox or waitingForAccount', async (t) => {
  const { dataDir, env, cli, ide } = workspace(t);
  const now = Date.now();
  const sent = [];
  const server = await jsonServer(t, (req, body, json) => {
    if (req.url === '/api/v1/sync') sent.push(body);
    return json({ pricing_config: DEFAULT_PRICING_CONFIG, summary: summary(now) });
  });
  await saveConfig(dataDir, { serverUrl: server, groupToken: token });

  const idA = emailMemberId('alice@example.org');
  const idB = emailMemberId('bob@example.org');
  const idC = emailMemberId('charlie@example.org');
  const sharedHash = hashConversationId('shared-conv');
  const unownedHash = hashConversationId('unowned-conv');

  const sharedPath = writeTranscript(cli, 'shared-conv', [step(1, now - 5 * minute)]);
  await observeStatusLine(dataDir, statusLine(now, { email: 'alice@example.org', conversation_id: 'shared-conv' }), now - 4 * minute);
  collectLocal({ dataDir, env, config: loadConfig(dataDir), nowMs: now - 4 * minute });

  await observeStatusLine(dataDir, statusLine(now, { email: 'bob@example.org', conversation_id: 'shared-conv' }), now - 3 * minute);
  assert.equal(readAccounts(dataDir).conversations[sharedHash], null);

  appendFileSync(sharedPath, JSON.stringify(step(2, now - 2 * minute)) + '\n');
  writeTranscript(ide, 'unowned-conv', [step(1, now - minute)]);

  const first = await syncNow({ env, force: true, reason: 'manual', now: () => now });
  assert.equal(first.ok, true);
  assert.equal(first.waitingForAccount, true);
  assert.equal(readOutbox(dataDir).size, 1);
  assert.equal([...readOutbox(dataDir).values()][0].conv_id_hash, unownedHash);

  const firstA = sent.find((body) => body.member.member_id === idA);
  const firstB = sent.find((body) => body.member.member_id === idB);
  assert.deepEqual(firstA.events.map((e) => [e.conv_id_hash, e.step_index]), [[sharedHash, 1]]);
  assert.deepEqual(firstB.events, []);

  await bindAccount(dataDir, 'charlie@example.org', 'Charlie');
  const second = await syncNow({ env, force: true, reason: 'manual', now: () => now + 1000 });
  assert.equal(second.ok, true);
  assert.equal(second.waitingForAccount, false);
  assert.equal(readOutbox(dataDir).size, 0);

  const charlieBatch = sent.find((body) => body.member.member_id === idC);
  assert.deepEqual(charlieBatch.events.map((e) => [e.conv_id_hash, e.step_index]), [[unownedHash, 1]]);
  const allUploaded = sent.flatMap((body) => body.events);
  assert.ok(!allUploaded.some((e) => e.conv_id_hash === sharedHash && e.step_index === 2));
});

test('orders quota-bearing batches before event-only batches and aggregates ingest across batches', async (t) => {
  const { dataDir, env, cli, ide } = workspace(t);
  const now = Date.now();
  const eventsOnlyId = emailMemberId('events-only@example.org');
  const quotaOwnerId = emailMemberId('quota-owner@example.org');
  const sent = [];
  const server = await jsonServer(t, (req, body, json) => {
    if (req.url !== '/api/v1/sync') return json({}, 404);
    sent.push(body);
    const ingest = body.member.member_id === quotaOwnerId
      ? { received_events: 1, inserted_events: 1, updated_events: 0, archived_cycle_events: 2, out_of_range_events: 1 }
      : { received_events: 2, inserted_events: 1, updated_events: 3, archived_cycle_events: 1, out_of_range_events: 4 };
    return json({ ingest, pricing_config: DEFAULT_PRICING_CONFIG, summary: summary(now) });
  });
  await saveConfig(dataDir, { serverUrl: server, groupToken: token });

  await bindAccount(dataDir, 'events-only@example.org', 'Events Only');
  writeTranscript(ide, 'conv-events', [step(1, now - 2 * minute), step(2, now - minute)]);
  await observeStatusLine(
    dataDir,
    statusLine(now, { email: 'quota-owner@example.org', conversation_id: 'conv-quota' }),
    now,
  );
  writeTranscript(cli, 'conv-quota', [step(1, now - minute)]);

  const result = await syncNow({ env, force: true, reason: 'manual', now: () => now });
  assert.equal(result.ok, true);
  assert.equal(sent.length, 2);
  assert.equal(sent[0].member.member_id, quotaOwnerId);
  assert.equal(sent[0].quota_snapshots.length, 2);
  assert.equal(sent[1].member.member_id, eventsOnlyId);
  assert.equal(sent[1].quota_snapshots.length, 0);
  assert.equal(sent[1].events.length, 2);
  assert.deepEqual(result.ingest, {
    received_events: 3,
    inserted_events: 2,
    updated_events: 3,
    archived_cycle_events: 3,
    out_of_range_events: 5,
  });
});

test('statusline bypasses sync cooldown on first account snapshot and mid-week refill transitions', async (t) => {
  const { dataDir, env } = workspace(t);
  const now = Date.now();
  const aliceReset = iso(now + 5 * DAY_MS);
  const bobReset = iso(now + 5 * DAY_MS);
  const bobId = emailMemberId('bob@example.org');
  const sent = [];
  const server = await jsonServer(t, (req, body, json) => {
    if (req.url === '/api/v1/sync') sent.push(body);
    return json({ pricing_config: DEFAULT_PRICING_CONFIG, summary: summary(now) });
  });
  await saveConfig(dataDir, { serverUrl: server, groupToken: token });

  const first = await observeStatusLine(dataDir, {
    email: 'alice@example.org',
    plan_tier: 'Google AI Pro',
    quota: { 'gemini-weekly': { remaining_fraction: 0.4, reset_time: aliceReset } },
  }, now - 5000);
  assert.deepEqual(first, { changed: true, bypassCooldown: true });

  const steady = await observeStatusLine(dataDir, {
    email: 'alice@example.org',
    plan_tier: 'Google AI Pro',
    quota: { 'gemini-weekly': { remaining_fraction: 0.35, reset_time: aliceReset } },
  }, now - 4000);
  assert.deepEqual(steady, { changed: true, bypassCooldown: false });

  const refill = await observeStatusLine(dataDir, {
    email: 'alice@example.org',
    plan_tier: 'Google AI Pro',
    quota: { 'gemini-weekly': { remaining_fraction: 1.0, reset_time: aliceReset } },
  }, now - 3000);
  assert.deepEqual(refill, { changed: true, bypassCooldown: true });

  assert.equal((await syncNow({ env, force: true, reason: 'manual' })).ok, true);
  assert.equal((await syncNow({ env, reason: 'interval' })).status, 'cooldown');

  const waitForWorker = async (predicate) => {
    await eventually(predicate);
    await eventually(() => {
      const release = acquireLock(dataDir, 'sync.lock');
      if (!release) return false;
      release();
      return true;
    });
  };

  const firstStatusLine = launch('./bin/run_statusline.sh', [], env, JSON.stringify({
    email: 'bob@example.org',
    plan_tier: 'Google AI Pro',
    quota: { 'gemini-weekly': { remaining_fraction: 0.4, reset_time: bobReset } },
  }));
  assert.deepEqual(await firstStatusLine.result, { code: 0, stdout: '', stderr: '' });
  await waitForWorker(() => sent.some((body) => body.member.member_id === bobId
    && body.quota_snapshots.some((s) => s.pool_id === 'gemini' && s.remaining_fraction === 0.4)));
  assert.equal((await syncNow({ env, reason: 'interval' })).status, 'cooldown');

  await delay(5);
  const refillStatusLine = launch('./bin/run_statusline.sh', [], env, JSON.stringify({
    email: 'bob@example.org',
    plan_tier: 'Google AI Pro',
    quota: { 'gemini-weekly': { remaining_fraction: 1.0, reset_time: bobReset } },
  }));
  assert.deepEqual(await refillStatusLine.result, { code: 0, stdout: '', stderr: '' });
  await waitForWorker(() => sent.some((body) => body.member.member_id === bobId
    && body.quota_snapshots.some((s) => s.pool_id === 'gemini'
      && s.remaining_fraction === 1
      && s.next_reset_at === bobReset
      && s.reset_source === 'transition_anchor'
      && s.reset_confidence === 3)));
});

function cliUsagePayload(groups, status = 'SUCCESS') {
  return {
    status,
    command: {
      name: 'usage',
      data: { groups },
    },
  };
}

function writeMockAgy(dir, name, source) {
  mkdirSync(dir, { recursive: true });
  const scriptPath = join(dir, name);
  const shebang = /\s/.test(process.execPath) ? '#!/usr/bin/env node' : `#!${process.execPath}`;
  writeFileSync(scriptPath, `${shebang}\n${source}\n`);
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

function readCallCount(counterPath) {
  if (!existsSync(counterPath)) return 0;
  return readFileSync(counterPath, 'utf8').trim().split('\n').filter(Boolean).length;
}

test('parseCliUsageQuota parses weekly buckets, ignores 5h and disabled buckets, filters epoch 0 resets, and rejects non-SUCCESS', () => {
  const now = Date.UTC(2026, 10, 28, 13);
  const geminiReset = now + 5 * DAY_MS;
  const thirdPartyReset = now + 4 * DAY_MS;
  const payload = cliUsagePayload([
    {
      name: 'Gemini',
      buckets: [
        { id: 'gemini-5h', remaining_fraction: 0.12, reset_time: iso(now + 2 * 60 * minute) },
        { id: 'gemini-weekly', remaining_fraction: 0.42, reset_time: iso(geminiReset) },
        { id: 'gemini-argon-wtu-weekly', remaining_fraction: 0.99, reset_time: iso(now + 6 * DAY_MS) },
      ],
    },
    {
      name: 'Third-Party',
      buckets: [
        { id: '3p-5h', remaining_fraction: 0.25, reset_time: iso(now + 3 * 60 * minute) },
        { id: '3p-weekly', remaining_fraction: 0.78, reset_time: iso(thirdPartyReset) },
      ],
    },
  ]);

  const parsed = parseCliUsageQuota(payload);
  assert.deepEqual(parsed, {
    gemini: { remaining: 0.42, next: geminiReset },
    claude_gpt: { remaining: 0.78, next: thirdPartyReset },
  });

  const withDisabled = parseCliUsageQuota(cliUsagePayload([
    {
      buckets: [
        { id: 'gemini-weekly', disabled: true, remaining_fraction: 0.5, reset_time: iso(geminiReset) },
        { id: '3p-weekly', remaining_fraction: 0.6, reset_time: iso(thirdPartyReset) },
      ],
    },
  ]));
  assert.deepEqual(withDisabled, {
    claude_gpt: { remaining: 0.6, next: thirdPartyReset },
  });

  const withEpochZero = parseCliUsageQuota(cliUsagePayload([
    {
      buckets: [
        { id: 'gemini-weekly', remaining_fraction: 0.65, reset_time: '1970-01-01T00:00:00Z' },
        { id: '3p-weekly', remaining_fraction: null, reset_time: '1970-01-01T00:00:00Z' },
      ],
    },
  ]));
  assert.deepEqual(Object.keys(withEpochZero), ['gemini']);
  assert.equal(withEpochZero.gemini.remaining, 0.65);
  assert.ok(Number.isNaN(withEpochZero.gemini.next));

  assert.deepEqual(parseCliUsageQuota(cliUsagePayload(payload.command.data.groups, 'ERROR')), {});
  assert.deepEqual(parseCliUsageQuota(cliUsagePayload(payload.command.data.groups, 'FAILED')), {});
  assert.deepEqual(parseCliUsageQuota({ status: 'SUCCESS', command: { data: {} } }), {});
  assert.deepEqual(parseCliUsageQuota(null), {});
});

test('findAgyBinary and fetchCliUsageQuota support mock execution, failure degradation, timeout, and uninitialized CLI guard', async (t) => {
  const { cli, env } = workspace(t);
  const now = Date.UTC(2026, 10, 28, 13);
  const binDir = join(env.HOME, 'mock-bin');
  const validPayload = cliUsagePayload([
    {
      buckets: [
        { id: 'gemini-5h', remaining_fraction: 0.1, reset_time: iso(now + 60 * minute) },
        { id: 'gemini-weekly', remaining_fraction: 0.6, reset_time: iso(now + 5 * DAY_MS) },
        { id: '3p-weekly', remaining_fraction: 0.85, reset_time: iso(now + 4 * DAY_MS) },
      ],
    },
  ]);

  const okScript = writeMockAgy(binDir, 'agy-ok', `
    const expected = ['-p', '/usage', '--output-format', 'json'];
    if (JSON.stringify(process.argv.slice(2)) !== JSON.stringify(expected)) process.exit(2);
    process.stdout.write(${JSON.stringify(JSON.stringify(validPayload))});
  `);
  const failScript = writeMockAgy(binDir, 'agy-fail', `
    process.stdout.write(${JSON.stringify(JSON.stringify(validPayload))});
    process.exit(1);
  `);
  const invalidJsonScript = writeMockAgy(binDir, 'agy-bad-json', `
    process.stdout.write('{not-json');
  `);
  const slowScript = writeMockAgy(binDir, 'agy-slow', `
    setTimeout(() => {
      process.stdout.write(${JSON.stringify(JSON.stringify(validPayload))});
    }, 5000);
  `);
  const nonExecPath = join(binDir, 'agy-nonexec');
  writeFileSync(nonExecPath, '#!/usr/bin/env node\n');
  chmodSync(nonExecPath, 0o644);

  assert.equal(findAgyBinary({ ...env, AGY_FAMILY_DISABLE_CLI_QUOTA: '1', AGY_BIN: okScript }), null);
  assert.equal(findAgyBinary({ ...env, AGY_FAMILY_DISABLE_CLI_QUOTA: '0', AGY_BIN: okScript }), okScript);
  assert.equal(findAgyBinary({ ...env, AGY_FAMILY_DISABLE_CLI_QUOTA: '0', AGY_BIN: nonExecPath }), null);
  assert.equal(findAgyBinary({ ...env, AGY_FAMILY_DISABLE_CLI_QUOTA: '0', AGY_BIN: join(binDir, 'missing') }), null);

  const enabledEnv = (bin) => ({ ...env, AGY_FAMILY_DISABLE_CLI_QUOTA: '0', AGY_BIN: bin });
  const parsed = await fetchCliUsageQuota({ env: enabledEnv(okScript) });
  assert.deepEqual(parsed, {
    gemini: { remaining: 0.6, next: now + 5 * DAY_MS },
    claude_gpt: { remaining: 0.85, next: now + 4 * DAY_MS },
  });

  assert.equal(await fetchCliUsageQuota({ env: enabledEnv(failScript) }), null);
  assert.equal(await fetchCliUsageQuota({ env: enabledEnv(invalidJsonScript) }), null);

  const startMs = performance.now();
  assert.equal(await fetchCliUsageQuota({ env: enabledEnv(slowScript), timeoutMs: 150 }), null);
  assert.ok(performance.now() - startMs < 2000, 'timed-out agy invocation should return promptly');

  const spyPath = join(env.HOME, 'path-spy.log');
  const pathAgy = writeMockAgy(binDir, 'agy', `
    import { appendFileSync } from 'node:fs';
    appendFileSync(${JSON.stringify(spyPath)}, 'called\\n');
    process.stdout.write(${JSON.stringify(JSON.stringify(validPayload))});
  `);
  const pathEnv = {
    ...env,
    AGY_FAMILY_DISABLE_CLI_QUOTA: '0',
    PATH: [binDir, dirname(process.execPath), env.PATH].filter(Boolean).join(delimiter),
  };
  assert.equal(findAgyBinary(pathEnv), pathAgy);
  assert.equal(await fetchCliUsageQuota({ env: pathEnv }), null);
  assert.equal(readCallCount(spyPath), 0);
  assert.equal(await fetchCliUsageQuota({ env: { ...env, AGY_FAMILY_DISABLE_CLI_QUOTA: '0' } }), null);

  writeJson(join(cli, 'settings.json'), {});
  const afterInit = await fetchCliUsageQuota({ env: pathEnv });
  assert.deepEqual(afterInit, parsed);
  assert.equal(readCallCount(spyPath), 1);
});

test('syncNow pulls /usage for a single bound account, advances weekly resets, and enforces 60s throttling', async (t) => {
  const { dataDir, env } = workspace(t);
  const t0 = Date.UTC(2026, 10, 28, 13);
  const payloadPath = join(env.HOME, 'mock-usage.json');
  const counterPath = join(env.HOME, 'mock-agy-calls.log');
  const mockAgy = writeMockAgy(join(env.HOME, 'mock-bin'), 'agy-dynamic', `
    import { appendFileSync, readFileSync } from 'node:fs';
    appendFileSync(${JSON.stringify(counterPath)}, 'call\\n');
    process.stdout.write(readFileSync(${JSON.stringify(payloadPath)}, 'utf8'));
  `);
  const cliEnv = { ...env, AGY_FAMILY_DISABLE_CLI_QUOTA: '0', AGY_BIN: mockAgy };

  const sent = [];
  const server = await jsonServer(t, (req, body, json) => {
    if (req.url === '/api/v1/sync') {
      sent.push(body);
      return json({ pricing_config: DEFAULT_PRICING_CONFIG, summary: summary(t0) });
    }
    return json({}, 404);
  });
  await saveConfig(dataDir, { serverUrl: server, groupToken: token, syncIntervalSec: 30 });
  await bindAccount(dataDir, account.email, account.name);
  const memberId = emailMemberId(account.email);

  writeJson(payloadPath, cliUsagePayload([
    {
      buckets: [
        { id: 'gemini-weekly', remaining_fraction: 0.55, reset_time: iso(t0 + 5 * DAY_MS) },
        { id: '3p-weekly', remaining_fraction: 0.7, reset_time: iso(t0 + 4 * DAY_MS) },
      ],
    },
  ]));

  const first = await syncNow({ force: true, reason: 'manual', env: cliEnv, now: () => t0 });
  assert.equal(first.ok, true);
  assert.equal(first.status, 'synced');
  assert.equal(readCallCount(counterPath), 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].member.member_id, memberId);
  assert.deepEqual(sent[0].quota_snapshots.find((s) => s.pool_id === 'gemini'), {
    pool_id: 'gemini',
    observed_at: iso(t0),
    remaining_fraction: 0.55,
    next_reset_at: iso(t0 + 5 * DAY_MS),
    last_reset_at: iso(t0 - 2 * DAY_MS),
    reset_source: 'next_reset_minus_7d',
    reset_confidence: 2,
  });
  assert.equal(sent[0].quota_snapshots.find((s) => s.pool_id === 'claude_gpt').remaining_fraction, 0.7);
  assert.equal(readAccounts(dataDir).profiles[memberId].quotaObservedAt, t0);
  assert.equal(readAccounts(dataDir).profiles[memberId].snapshots.gemini.remaining_fraction, 0.55);

  writeJson(payloadPath, cliUsagePayload([
    {
      buckets: [
        { id: 'gemini-weekly', remaining_fraction: 0.4, reset_time: iso(t0 + 5 * DAY_MS) },
        { id: '3p-weekly', remaining_fraction: 0.6, reset_time: iso(t0 + 4 * DAY_MS) },
      ],
    },
  ]));

  const throttled = await syncNow({ force: false, reason: 'interval', env: cliEnv, now: () => t0 + 35_000 });
  assert.equal(throttled.ok, true);
  assert.equal(throttled.status, 'synced');
  assert.equal(readCallCount(counterPath), 1);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].quota_snapshots.find((s) => s.pool_id === 'gemini').remaining_fraction, 0.55);

  const t1 = t0 + 45_000;
  writeJson(payloadPath, cliUsagePayload([
    {
      buckets: [
        { id: 'gemini-weekly', remaining_fraction: 0.98, reset_time: iso(t0 + 12 * DAY_MS) },
        { id: '3p-weekly', remaining_fraction: 1.0, reset_time: iso(t0 + 4 * DAY_MS) },
      ],
    },
  ]));
  const forced = await syncNow({ force: true, reason: 'manual', env: cliEnv, now: () => t1 });
  assert.equal(forced.ok, true);
  assert.equal(readCallCount(counterPath), 2);
  assert.equal(sent.length, 3);
  assert.deepEqual(sent[2].quota_snapshots.find((s) => s.pool_id === 'gemini'), {
    pool_id: 'gemini',
    observed_at: iso(t1),
    remaining_fraction: 0.98,
    next_reset_at: iso(t0 + 12 * DAY_MS),
    last_reset_at: iso(t0 + 5 * DAY_MS),
    reset_source: 'transition_anchor',
    reset_confidence: 3,
  });
  assert.deepEqual(sent[2].quota_snapshots.find((s) => s.pool_id === 'claude_gpt'), {
    pool_id: 'claude_gpt',
    observed_at: iso(t1),
    remaining_fraction: 1,
    next_reset_at: iso(t0 + 4 * DAY_MS),
    last_reset_at: iso(t1),
    reset_source: 'transition_anchor',
    reset_confidence: 3,
  });
  const stored = readAccounts(dataDir).profiles[memberId];
  assert.equal(stored.quotaObservedAt, t1);
  assert.equal(stored.snapshots.gemini.last_reset_at, iso(t0 + 5 * DAY_MS));
  assert.equal(stored.snapshots.gemini.reset_confidence, 3);
  assert.equal(stored.snapshots.claude_gpt.last_reset_at, iso(t1));

  const t2 = t1 + 65_000;
  const afterWindow = await syncNow({ force: false, reason: 'interval', env: cliEnv, now: () => t2 });
  assert.equal(afterWindow.ok, true);
  assert.equal(readCallCount(counterPath), 3);
});

test('syncNow skips /usage on unbound multi-account machines to prevent cross-account attribution', async (t) => {
  const { dataDir, env } = workspace(t);
  const now = Date.now();
  const counterPath = join(env.HOME, 'multi-account-calls.log');
  const mockAgy = writeMockAgy(join(env.HOME, 'mock-bin'), 'agy-multi', `
    import { appendFileSync } from 'node:fs';
    appendFileSync(${JSON.stringify(counterPath)}, 'call\\n');
    process.stdout.write(${JSON.stringify(JSON.stringify(cliUsagePayload([
      { buckets: [{ id: 'gemini-weekly', remaining_fraction: 0.99, reset_time: iso(now + 5 * DAY_MS) }] },
    ])))});
  `);
  const cliEnv = { ...env, AGY_FAMILY_DISABLE_CLI_QUOTA: '0', AGY_BIN: mockAgy };

  const sent = [];
  const server = await jsonServer(t, (req, body, json) => {
    if (req.url === '/api/v1/sync') sent.push(body);
    return json({ pricing_config: DEFAULT_PRICING_CONFIG, summary: summary(now) });
  });
  await saveConfig(dataDir, { serverUrl: server, groupToken: token });
  await observeStatusLine(dataDir, statusLine(now, { email: 'alice@example.org', conversation_id: 'conv-a' }), now - 2 * minute);
  await observeStatusLine(dataDir, statusLine(now, { email: 'bob@example.org', conversation_id: 'conv-b' }), now - 2 * minute);

  const accounts = readAccounts(dataDir);
  assert.equal(accounts.binding, null);
  assert.equal(Object.keys(accounts.profiles).length, 2);

  const result = await syncNow({ force: true, reason: 'manual', env: cliEnv, now: () => now });
  assert.equal(result.ok, true);
  assert.equal(sent.length, 2);
  assert.equal(readCallCount(counterPath), 0);
});

test('syncNow degrades gracefully and still uploads outbox events when mock agy exits non-zero', async (t) => {
  const { dataDir, env, ide } = workspace(t);
  const now = Date.now();
  const counterPath = join(env.HOME, 'failing-agy-calls.log');
  const mockAgy = writeMockAgy(join(env.HOME, 'mock-bin'), 'agy-error', `
    import { appendFileSync } from 'node:fs';
    appendFileSync(${JSON.stringify(counterPath)}, 'call\\n');
    process.exit(1);
  `);
  const cliEnv = { ...env, AGY_FAMILY_DISABLE_CLI_QUOTA: '0', AGY_BIN: mockAgy };

  const sent = [];
  const server = await jsonServer(t, (req, body, json) => {
    if (req.url === '/api/v1/sync') {
      sent.push(body);
      return json({
        ingest: { received_events: body.events.length, inserted_events: body.events.length },
        pricing_config: DEFAULT_PRICING_CONFIG,
        summary: summary(now),
      });
    }
    return json({}, 404);
  });
  await saveConfig(dataDir, { serverUrl: server, groupToken: token });
  await bindAccount(dataDir, account.email, account.name);
  writeTranscript(ide, 'graceful-degrade-conv', [step(1, now - minute)]);

  const result = await syncNow({ force: true, reason: 'manual', env: cliEnv, now: () => now });
  assert.equal(readCallCount(counterPath), 1);
  assert.equal(result.ok, true);
  assert.equal(result.status, 'synced');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].quota_snapshots.length, 0);
  assert.equal(sent[0].events.length, 1);
  assert.equal(sent[0].events[0].conv_id_hash, hashConversationId('graceful-degrade-conv'));
  assert.equal(readOutbox(dataDir).size, 0);
});
