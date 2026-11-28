import { createHash, randomUUID } from 'node:crypto';
import { userInfo } from 'node:os';

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

export function hashConversationId(convId) {
  return 'c_' + sha256('agy-family:conv:v1:' + convId).slice(0, 20);
}

export function safeLabel(value) {
  if (typeof value !== 'string') return '';
  const label = value.trim();
  // Profile names and nicknames can contain a mail address or path in place of a name.
  return label.length <= 160 && !/[@/\\\r\n\x00-\x1f\x7f]/.test(label) ? label : '';
}

export function identityFromUserStatus(raw, observedAt) {
  const status = raw?.userStatus || raw?.response?.userStatus || raw;
  const email = typeof status?.email === 'string' ? status.email.trim().toLowerCase() : '';
  const name = safeLabel(status?.name);
  return {
    observedAt,
    accountEmailId: email ? 'usr_' + sha256('agy-family:v1:' + email).slice(0, 16) : null,
    accountNameId: name ? 'usr_' + sha256('agy-family:name:v1:' + name.toLowerCase()).slice(0, 16) : null,
    name,
    tierName: safeLabel(status?.userTier?.name) || safeLabel(status?.userTier?.description),
  };
}

export function newDeviceId() {
  return 'dev_' + randomUUID();
}

export function clientKind(env = process.env) {
  if (env.AGY_FAMILY_CLIENT_KIND) return env.AGY_FAMILY_CLIENT_KIND === 'cli' ? 'cli' : 'ide';
  return /antigravity-cli(?:\/|$)/.test(env.ANTIGRAVITY_APP_DATA_DIR || '') ? 'cli' : 'ide';
}

export function resolveMember(config, cache, deviceId, kind) {
  const emailId = config.identityMode === 'account' ? cache?.accountEmailId : null;
  const nameId = config.identityMode === 'account' ? cache?.accountNameId : null;
  let username;
  try {
    username = safeLabel(userInfo().username);
  } catch {
    username = '';
  }
  return {
    member_id: emailId || nameId || deviceId,
    display_name: safeLabel(config.nickname) || safeLabel(cache?.name) || username || 'Member',
    identity_source: emailId ? 'account_email_hash' : nameId ? 'account_name_hash' : 'device_id',
    device_id: deviceId,
    client_kind: kind,
    tier_name: safeLabel(cache?.tierName),
  };
}
