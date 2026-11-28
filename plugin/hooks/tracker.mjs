import { pathToFileURL } from 'node:url';
import { loadConfig } from '../shared/config.mjs';
import { readLocalObservation } from '../shared/ls_client.mjs';
import { resolveDataDir, withStateLock } from '../shared/store.mjs';
import { collectLocal, scheduleDetachedSync } from '../shared/sync_client.mjs';

const HOOKS = ['SessionStart', 'PreInvocation', 'PostInvocation', 'Stop'];

export async function processHookEvent(payload, { env = process.env, now = Date.now } = {}) {
  if (!HOOKS.includes(payload?.hookEventName)) return {};
  const nowMs = now();
  const dataDir = resolveDataDir(env);
  const config = loadConfig(dataDir);
  if (!config.enabled) return {};
  const startup = payload.hookEventName === 'SessionStart';
  const observation = await readLocalObservation({ dataDir, env, nowMs, startup });
  try {
    await withStateLock(dataDir, () => {
      const current = loadConfig(dataDir);
      if (!current.enabled) return;
      const convId = payload.conversationId || env.ANTIGRAVITY_CONVERSATION_ID;
      const target = convId ? { convId, transcriptPath: payload.transcriptPath, modelHint: payload.modelName } : undefined;
      if (target || observation) {
        collectLocal({
          env, dataDir, config: current, nowMs, observation, target,
          scan: Boolean(target), deadline: Date.now() + 500, byteLimit: 2 * 1024 * 1024,
        });
      }
    }, 125);
  } finally {
    await scheduleDetachedSync({ env, dataDir, reason: startup ? 'startup' : 'interval', nowMs });
  }
  return {};
}

async function main() {
  try {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    const input = Buffer.concat(chunks).toString('utf8').trim();
    if (input) await processHookEvent(JSON.parse(input));
  } catch {
    // Lifecycle hooks always return a successful, empty hook response.
  }
  process.stdout.write('{}\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
