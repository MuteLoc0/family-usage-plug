#!/usr/bin/env node
import { observeStatusLine } from '../shared/account_state.mjs';
import { resolveDataDir } from '../shared/store.mjs';
import { scheduleDetachedSync } from '../shared/sync_client.mjs';

try {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const env = { ...process.env, AGY_FAMILY_CLIENT_KIND: 'cli' };
  const dataDir = resolveDataDir(env);
  const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const change = await observeStatusLine(dataDir, input);
  if (change) {
    await scheduleDetachedSync({
      env, dataDir, reason: 'interval', bypassCooldown: Boolean(change.bypassCooldown),
    });
  }
} catch {
  // The optional status line command keeps the built-in status line available.
}
