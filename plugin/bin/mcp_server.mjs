import { createInterface } from 'node:readline';
import { clientView, CLIENT_VERSION, getHistory, scheduleDetachedSync, selectSummary, syncNow } from '../shared/sync_client.mjs';
import { resolveDataDir } from '../shared/store.mjs';

const env = { ...process.env };
env.AGY_FAMILY_CLIENT_KIND ||= /antigravity(?:-ide)?(?:\/|$)/.test(env.ANTIGRAVITY_APP_DATA_DIR || '')
  ? 'ide' : 'cli';
const dataDir = resolveDataDir(env);
const name = 'agy-family-usage';
const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const poolOption = { type: 'string', enum: ['all', 'gemini', 'claude_gpt'], default: 'all' };
const tools = [
  {
    name: 'family_usage_summary',
    description: 'Read the latest cached family weekly usage summary.',
    inputSchema: { type: 'object', properties: { pool: poolOption }, additionalProperties: false },
  },
  {
    name: 'family_usage_refresh',
    description: 'Sync local usage immediately and return the updated family summary.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'family_usage_history',
    description: 'Read archived weekly usage reports for the family group.',
    inputSchema: { type: 'object', properties: { pool: poolOption, limit: { type: 'integer', minimum: 1, default: 52 } }, additionalProperties: false },
  },
  {
    name: 'family_usage_pricing',
    description: 'Read the current model API pricing and weekly quota benchmarks.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
];

async function callTool(tool, args) {
  const view = clientView(dataDir);
  switch (tool) {
    case 'family_usage_summary':
      return { configured: view.configured, sync: view.sync, summary: selectSummary(view.summary, args.pool) };
    case 'family_usage_refresh': {
      const { ok, status, error, summary, sync } = await syncNow({ reason: 'manual', force: true, dataDir, env });
      return { ok, status, error, summary, sync };
    }
    case 'family_usage_history':
      return getHistory(dataDir, args);
    case 'family_usage_pricing':
      return view.pricing_config;
  }
}

function write(message) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
}

function fail(id, code, message) {
  write({ id, error: { code, message } });
}

function isObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value);
}

async function handle(line) {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    fail(null, -32700, 'Parse error');
    return;
  }
  if (!isObject(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    fail(null, -32600, 'Invalid Request');
    return;
  }
  if (!Object.hasOwn(message, 'id')) return; // Includes notifications/initialized.
  const { id, method, params } = message;
  if (typeof id !== 'string' && typeof id !== 'number') {
    fail(null, -32600, 'Invalid Request');
    return;
  }

  let result;
  switch (method) {
    case 'initialize':
      result = {
        protocolVersion: versions.includes(params?.protocolVersion) ? params.protocolVersion : versions[0],
        capabilities: { tools: {} },
        serverInfo: { name, version: CLIENT_VERSION },
      };
      break;
    case 'ping':
      result = {};
      break;
    case 'tools/list':
      result = { tools };
      break;
    case 'tools/call': {
      const tool = tools.find((entry) => entry.name === params?.name);
      const args = params?.arguments === undefined ? {} : params.arguments;
      if (!tool || !isObject(args) || Object.keys(args).some((key) => !Object.hasOwn(tool.inputSchema.properties, key))
        || (args.pool !== undefined && !poolOption.enum.includes(args.pool))
        || (args.limit !== undefined && (!Number.isSafeInteger(args.limit) || args.limit < 1))) {
        fail(id, -32602, 'Invalid tool or arguments');
        return;
      }
      try {
        const data = await callTool(tool.name, args);
        result = { content: [{ type: 'text', text: JSON.stringify(data) }] };
        if (tool.name === 'family_usage_refresh' && !data.ok) result.isError = true;
      } catch (err) {
        result = { isError: true, content: [{ type: 'text', text: err.message }] };
      }
      break;
    }
    default:
      fail(id, -32601, 'Method not found');
      return;
  }
  write({ id, result });
}

void scheduleDetachedSync({ reason: 'startup', env, dataDir }).catch((err) => {
  process.stderr.write('[family usage] ' + err.message + '\n');
});
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  if (line.trim()) await handle(line);
}
