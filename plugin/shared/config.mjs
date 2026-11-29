import { isIP } from 'node:net';
import { join } from 'node:path';
import { readJson, resolveDataDir, withStateLock, writeJson } from './store.mjs';

const EDITABLE_DEFAULTS = {
  serverUrl: '',
  groupToken: '',
  syncIntervalSec: 300,
  enabled: true,
};

export const DEFAULT_CONFIG = Object.freeze({ ...EDITABLE_DEFAULTS, nickname: '', identityMode: 'account' });

export function normalizeServerUrl(value) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('Enter a server domain or IP address.');
  const input = value.trim();
  const explicitScheme = /^([a-z][a-z\d+.-]*):\/\//i.exec(input);
  if (explicitScheme && !/^https?$/i.test(explicitScheme[1])) {
    throw new Error('Server URL must use HTTP or HTTPS.');
  }
  const authority = (explicitScheme ? input.slice(explicitScheme[0].length) : input).replace(/\/$/, '');
  const parts = /^(\[[a-f\d:.]+\]|[^\[\]:/\\@?#%\s]+)(?::(\d+))?$/i.exec(authority);
  if (!parts) throw new Error('Enter a valid server host and optional port, without a path.');
  const [, host, port] = parts;
  const ip = isIP(host.replace(/^\[|\]$/g, ''));
  const local = host.toLowerCase() === 'localhost' || ip !== 0;
  if (port && Number(port) === 0) throw new Error('Server port must be between 1 and 65535.');
  const scheme = explicitScheme?.[1].toLowerCase() || (local ? 'http' : 'https');

  let url;
  try {
    url = new URL(`${scheme}://${authority}`);
  } catch {
    throw new Error('Invalid server host or port.');
  }
  if (!local) {
    const labels = url.hostname.replace(/\.$/, '').split('.');
    if (isIP(url.hostname) || url.hostname.length > 253 || (!explicitScheme && labels.length < 2)
      || labels.some((label) => !/^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(label))) {
      throw new Error('Invalid server hostname. Use a domain, IP address, or localhost.');
    }
  }
  return url.origin;
}

export function loadConfig(dataDir = resolveDataDir()) {
  const saved = readJson(join(dataDir, 'config.json')) ?? {};
  const config = { ...DEFAULT_CONFIG };
  for (const key of Object.keys(EDITABLE_DEFAULTS)) {
    if (Object.hasOwn(saved, key)) config[key] = saved[key];
  }
  return config;
}

export function isConfigured(config) {
  return Boolean(config.serverUrl && config.groupToken);
}

export function saveConfig(dataDir, patch) {
  return withStateLock(dataDir, () => {
    const config = loadConfig(dataDir);
    for (const key of Object.keys(EDITABLE_DEFAULTS)) {
      if (Object.hasOwn(patch, key)) config[key] = patch[key];
    }
    for (const key of ['serverUrl', 'groupToken']) {
      if (typeof config[key] !== 'string') throw new Error(`${key} must be text.`);
      config[key] = config[key].trim();
    }
    if (config.serverUrl) config.serverUrl = normalizeServerUrl(config.serverUrl);
    if (/[^\x21-\x7e]/.test(config.groupToken)) throw new Error('Group token must be printable ASCII without spaces.');
    config.syncIntervalSec = Number(config.syncIntervalSec);
    if (!Number.isSafeInteger(config.syncIntervalSec) || config.syncIntervalSec < 30
      || config.syncIntervalSec > 2_147_483) {
      throw new Error('Sync interval must be a whole number between 30 and 2147483 seconds.');
    }
    if (typeof config.enabled !== 'boolean') throw new Error('enabled must be true or false.');
    writeJson(join(dataDir, 'config.json'), config);
    return config;
  });
}

export class ServerError extends Error {
  constructor(message, status = null) {
    super(message);
    this.status = status;
  }
}

export async function requestServer(config, path, { method = 'GET', body, timeoutMs = 12_000 } = {}) {
  const url = normalizeServerUrl(config.serverUrl);
  let response;
  try {
    response = await fetch(url + path, {
      method,
      redirect: 'error',
      headers: {
        Accept: 'application/json',
        ...(path.startsWith('/api/v1/') ? { Authorization: `Bearer ${config.groupToken || ''}` } : {}),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const message = err.name === 'TimeoutError' ? 'Server request timed out.' : 'Could not reach the server.';
    throw new ServerError(message);
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new ServerError(response.status === 401 ? 'Invalid or missing group token.' :
      `Server returned HTTP ${response.status}.`, response.status);
  }
  try {
    return await response.json();
  } catch {
    throw new ServerError('Server returned an unreadable JSON response.', response.status);
  }
}

export async function testServerConnection(serverUrl, groupToken) {
  const result = { serverUrl: null, reachable: false, healthy: false, authenticated: null, error: null };
  try {
    result.serverUrl = normalizeServerUrl(serverUrl);
  } catch (err) {
    result.error = err.message;
    return result;
  }
  const config = { serverUrl: result.serverUrl, groupToken };
  const [health, auth] = await Promise.allSettled([
    requestServer(config, '/health', { timeoutMs: 4000 }),
    requestServer(config, '/api/v1/config', { timeoutMs: 4000 }),
  ]);
  result.reachable = [health, auth].some((check) => check.status === 'fulfilled' || check.reason.status != null);
  result.healthy = health.status === 'fulfilled' && health.value?.status === 'ok';
  if (auth.status === 'fulfilled') result.authenticated = Boolean(auth.value?.pricing_config);
  if (auth.status === 'rejected' && auth.reason.status === 401) result.authenticated = false;
  if (!result.healthy || !result.authenticated) {
    result.error = auth.reason?.message || health.reason?.message || 'Unexpected server response.';
  }
  return result;
}
