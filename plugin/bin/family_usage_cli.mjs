#!/usr/bin/env node
import { createInterface } from 'node:readline/promises';
import { bindAccount } from '../shared/account_state.mjs';
import { parseArgs } from 'node:util';
import { saveConfig } from '../shared/config.mjs';
import { POOLS, resolveDataDir } from '../shared/store.mjs';
import { clientView, getHistory, selectSummary, syncNow } from '../shared/sync_client.mjs';

const env = { ...process.env, AGY_FAMILY_CLIENT_KIND: 'cli' };
const dataDir = resolveDataDir(env);
const usd = (value) => Number.isFinite(value) ? '$' + value.toFixed(2) : '—';
const cny = (value) => Number.isFinite(value) ? '¥' + value.toFixed(2) : '—';
const pct = (value) => Number.isFinite(value) ? value.toFixed(2) + '%' : '—';
const date = (value) => Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString() : '—';

function width(value) {
  return Array.from(value).reduce((total, char) => total + (/\p{Script=Han}|\p{Script=Hangul}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Extended_Pictographic}/u.test(char) ? 2 : 1), 0);
}

function table(headers, rows, numeric = []) {
  const lines = [headers, ...rows].map((row) => row.map(String));
  const widths = headers.map((_, column) => Math.max(...lines.map((row) => width(row[column]))));
  for (const row of lines) {
    console.log(row.map((value, index) => {
      const padding = ' '.repeat(widths[index] - width(value));
      return numeric.includes(index) ? padding + value : value + padding;
    }).join('  ').trimEnd());
  }
}

function printSummary(view, pool = 'all') {
  const { summary, configured, sync } = view;
  console.log(!configured ? 'Server and group token are not configured.'
    : !view.config.enabled ? 'Sync is paused.'
      : sync.lastError ? 'Last sync failed. ' + sync.lastError
        : sync.lastSyncAt ? 'Last sync  ' + date(sync.lastSyncAt) : 'Waiting for first sync.');
  if (view.waitingForAccount) console.log('Some events are waiting for an account binding.');
  const selected = selectSummary(summary, pool);
  if (!selected) return;
  const pools = pool === 'all' ? Object.values(selected.pools) : [selected];
  table(['Pool', 'Weekly window', 'Official used', 'API USD', 'API CNY', 'Unattributed'], pools.map((entry) => [
    entry.pool_label, date(entry.last_reset_at) + ' – ' + date(entry.next_reset_at),
    pct(entry.official_consumed_pct), usd(entry.tracked_cost_usd), cny(entry.tracked_cost_cny), pct(entry.unattributed_pct),
  ]), [2, 3, 4, 5]);
  for (const entry of pools) {
    if (!entry.members?.length) continue;
    console.log('\n' + entry.pool_label);
    table(['Member', 'API USD', 'API CNY', 'Benchmark', 'Tracked share', 'Last active'], entry.members.map((member) => [
      member.display_name, usd(member.cost_usd), cny(member.cost_cny),
      pct(member.benchmark_pct), entry.tracked_cost_usd > 0 ? pct(member.relative_share_pct) : '—', date(member.last_active_at),
    ]), [1, 2, 3, 4]);
  }
}

function printPricing(pricing) {
  console.log(`Pricing v${pricing.version}  ·  USD → CNY ${pricing.usd_to_cny}  ·  ${pricing.plan_hint}`);
  for (const [pool, label] of Object.entries(POOLS)) {
    console.log(`${label}  ${usd(pricing.weekly_quota_usd[pool])} per week`);
  }
  console.log('\nUSD per million tokens');
  table(['Key', 'Pool', 'Input', 'Cache read', 'Output', 'Model'], pricing.models.map((model) => [
    model.key, POOLS[model.pool_id], model.input_per_1m, model.cache_read_per_1m, model.output_per_1m, model.label,
  ]), [2, 3, 4]);
}

const usage = `Usage: agy-family-usage <command>

  bind-account [--name DISPLAY_NAME]
  status [--pool all|gemini|claude_gpt]
  sync [--pool all|gemini|claude_gpt]
  history [--pool all|gemini|claude_gpt] [--limit 52]
  pricing
  config [--server URL] [--token TOKEN] [--interval SEC] [--enabled true|false]`;

const stringOption = { type: 'string' };

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === '--help' || args.includes('--help')) {
    console.log(usage);
    return;
  }
  const options = command === 'config' ? {
    server: stringOption, token: stringOption, nickname: stringOption, interval: stringOption,
    'identity-mode': stringOption, enabled: stringOption,
  } : command === 'bind-account' ? { name: stringOption } : command === 'history' ? { pool: stringOption, limit: stringOption }
    : ['status', 'sync'].includes(command) ? { pool: stringOption } : {};
  const { values } = parseArgs({ args, options });
  if (values.pool) selectSummary(null, values.pool);

  switch (command) {
    case 'bind-account': {
      let email;
      if (process.stdin.isTTY) {
        const reader = createInterface({ input: process.stdin, output: process.stdout });
        try {
          email = await reader.question('Antigravity account email: ');
        } finally {
          reader.close();
        }
      } else {
        const chunks = [];
        for await (const chunk of process.stdin) chunks.push(chunk);
        email = Buffer.concat(chunks).toString('utf8');
      }
      await bindAccount(dataDir, email, values.name);
      console.log('Account bound for conversations without an existing owner.');
      break;
    }
    case 'status':
      printSummary(clientView(dataDir), values.pool);
      break;
    case 'sync': {
      const view = await syncNow({ force: true, reason: 'cli', dataDir, env });
      printSummary(view, values.pool);
      if (view.status === 'busy') console.error('A sync is already in progress.');
      if (!view.ok) process.exitCode = 1;
      break;
    }
    case 'history': {
      const history = await getHistory(dataDir, values);
      if (history.cached) console.log('Showing previously retrieved reports.');
      if (!history.cycles.length) console.log('No archived weekly reports.');
      else table(['ID', 'Pool', 'Start', 'End', 'Official used', 'API USD', 'API CNY'], history.cycles.map((cycle) => [
        cycle.cycle_id, cycle.pool_label || POOLS[cycle.pool_id], date(cycle.last_reset_at), date(cycle.next_reset_at),
        pct(cycle.official_consumed_pct), usd(cycle.tracked_cost_usd), cny(cycle.tracked_cost_cny),
      ]), [0, 4, 5, 6]);
      break;
    }
    case 'pricing':
      printPricing(clientView(dataDir).pricing_config);
      break;
    case 'config': {
      const mapping = { server: 'serverUrl', token: 'groupToken', interval: 'syncIntervalSec', enabled: 'enabled' };
      if (values.enabled !== undefined && !['true', 'false'].includes(values.enabled)) {
        throw new Error('--enabled must be true or false.');
      }
      // Keep legacy flags parseable for existing scripts. Only editable settings are saved.
      const patch = Object.fromEntries(Object.entries(mapping).filter(([key]) => values[key] !== undefined).map(([key, field]) => [
        field, key === 'enabled' ? values[key] === 'true' : values[key],
      ]));
      if (Object.keys(patch).length) await saveConfig(dataDir, patch);
      const { config, accountName } = clientView(dataDir);
      table(['Setting', 'Value'], [
        ['Server', config.serverUrl || '—'], ['Group token', config.hasGroupToken ? 'Saved' : '—'],
        ['Nickname', accountName || 'Antigravity account name'], ['Identity', config.identityMode + ' (locked)'],
        ['Interval', config.syncIntervalSec + ' s'], ['Enabled', config.enabled ? 'Yes' : 'No'],
      ]);
      break;
    }
    default:
      throw new Error('Unknown command. Run with --help for usage.');
  }
}

try {
  await main();
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
}
