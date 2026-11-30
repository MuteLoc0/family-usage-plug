import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { readJson, writeJson } from './store.mjs';

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

export function hashConversationId(convId) {
  return 'c_' + sha256('agy-family:conv:v1:' + convId).slice(0, 20);
}

export function safeLabel(value) {
  if (typeof value !== 'string') return '';
  const label = value.trim();
  return label.length <= 160 && !/[@/\\\r\n\x00-\x1f\x7f]/.test(label) ? label : '';
}

export function emailMemberId(value) {
  const email = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return email.length <= 254 && /^[^@\s]+@[^@\s.]+(?:\.[^@\s.]+)+$/.test(email)
    ? 'usr_' + sha256('agy-family:v1:' + email).slice(0, 16) : null;
}

export function readAccounts(dataDir) {
  return readJson(join(dataDir, 'accounts.json'), { binding: null, profiles: {}, conversations: {} });
}

export function writeAccounts(dataDir, accounts) {
  writeJson(join(dataDir, 'accounts.json'), accounts);
}

// Retain the display label of the same account when upgrading an existing installation.
export function accountProfile(dataDir, id, previous = {}, name, tier) {
  const legacy = readJson(join(dataDir, 'identity_cache.json'));
  const legacyName = legacy?.accountEmailId === id ? safeLabel(legacy.name) : '';
  return {
    ...previous,
    name: safeLabel(name) || previous.name || legacyName,
    tierName: safeLabel(tier) || previous.tierName || '',
  };
}

export function newDeviceId() {
  return 'dev_' + randomUUID();
}

export function clientKind(env = process.env) {
  if (env.AGY_FAMILY_CLIENT_KIND) return env.AGY_FAMILY_CLIENT_KIND === 'cli' ? 'cli' : 'ide';
  return /antigravity-cli(?:\/|$)/.test(env.ANTIGRAVITY_APP_DATA_DIR || '') ? 'cli' : 'ide';
}

export function resolveMember(accountId, profile, deviceId, kind) {
  return {
    member_id: accountId,
    display_name: profile.name || '',
    identity_source: 'account_email_hash',
    device_id: deviceId,
    client_kind: kind,
    tier_name: profile.tierName || '',
  };
}
