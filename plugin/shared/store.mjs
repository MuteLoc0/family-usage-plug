import {
  lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync,
  renameSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';

export const POOLS = {
  gemini: 'Gemini Models',
  claude_gpt: 'Claude & GPT',
};
export const DAY_MS = 86_400_000;

export function isDirectory(dir) {
  try {
    return statSync(dir).isDirectory();
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return false;
    throw err;
  }
}

export function listDir(dir) {
  try {
    return readdirSync(dir);
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return [];
    throw err;
  }
}

function geminiDir(env) {
  return join(env.HOME || homedir(), '.gemini');
}

export function resolveAppDataDir(env = process.env) {
  if (env.ANTIGRAVITY_APP_DATA_DIR) return resolve(env.ANTIGRAVITY_APP_DATA_DIR);
  if (env.ANTIGRAVITY_EXECUTABLE_DATA_DIR) {
    for (let dir = resolve(env.ANTIGRAVITY_EXECUTABLE_DATA_DIR); dir !== dirname(dir); dir = dirname(dir)) {
      if (basename(dir) === 'sidecar_data') return dirname(dir);
    }
  }
  return join(geminiDir(env), 'antigravity');
}

export function resolveAppDataDirs(env = process.env) {
  const primary = resolveAppDataDir(env);
  const parent = dirname(primary);
  const dirs = env.ANTIGRAVITY_APP_DATA_DIRS === undefined ? [
    primary,
    ...(basename(parent) === '.gemini' ? listDir(parent)
      .filter((name) => name.startsWith('antigravity')).map((name) => join(parent, name)) : []),
  ] : env.ANTIGRAVITY_APP_DATA_DIRS.split(delimiter).flatMap((list) => list.split(','))
    .map((dir) => dir.trim()).filter(Boolean);
  return [...new Set(dirs.filter((dir) => isDirectory(join(dir, 'brain'))).map((dir) => realpathSync(dir)))];
}

export function resolveDataDir(env = process.env) {
  if (env.AGY_FAMILY_DATA_DIR) return resolve(env.AGY_FAMILY_DATA_DIR);
  const primary = resolveAppDataDir(env);
  const parent = dirname(primary);
  const shared = basename(parent) === '.gemini' && basename(primary).startsWith('antigravity')
    ? join(parent, 'antigravity') : primary;
  return join(shared, 'agy_family_usage');
}

function ensureDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

export function readJson(path, fallback = null) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return fallback;
    throw err;
  }
}

function writeAtomic(path, content) {
  ensureDir(dirname(path));
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, content, { mode: 0o600 });
    renameSync(temporary, path);
  } finally {
    removeFile(temporary);
  }
}

function removeFile(path) {
  try {
    unlinkSync(path);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
}

export function writeJson(path, value) {
  writeAtomic(path, JSON.stringify(value, null, 2) + '\n');
}

export function eventKey(event) {
  return `${event.conv_id_hash}:${event.step_index}`;
}

export function readOutbox(dataDir) {
  try {
    return new Map(readFileSync(join(dataDir, 'outbox.jsonl'), 'utf8').split('\n')
      .filter(Boolean).map((line) => {
        const event = JSON.parse(line);
        return [eventKey(event), event];
      }));
  } catch (err) {
    if (err.code === 'ENOENT') return new Map();
    throw err;
  }
}

export function writeOutbox(dataDir, events) {
  const lines = Array.from(events.values(), (event) => JSON.stringify(event) + '\n');
  writeAtomic(join(dataDir, 'outbox.jsonl'), lines.join(''));
}

function ownerIsAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err.code === 'EPERM') return true;
    if (err.code === 'ESRCH') return false;
    throw err;
  }
}

export function lockIsHeld(dataDir, name) {
  try {
    return ownerIsAlive(Number(readlinkSync(join(dataDir, name)).match(/^(\d+):/)?.[1]));
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'EINVAL') return false;
    throw err;
  }
}

// Symlink creation publishes the owner and acquires the lock in one operation.
export function acquireLock(dataDir, name) {
  ensureDir(dataDir);
  const path = join(dataDir, name);
  const owner = `${process.pid}:${randomUUID()}`;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      symlinkSync(owner, path);
      return () => {
        try {
          if (readlinkSync(path) === owner) unlinkSync(path);
        } catch (err) {
          if (err.code !== 'ENOENT') throw err;
        }
      };
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
    try {
      const stat = lstatSync(path);
      let pid;
      if (stat.isSymbolicLink()) pid = Number(readlinkSync(path).match(/^(\d+):/)?.[1]);
      else if (stat.isFile()) {
        try {
          pid = readJson(path)?.pid;
        } catch (err) {
          if (!(err instanceof SyntaxError)) throw err;
        }
      }
      if (ownerIsAlive(pid) || (!pid && Date.now() - stat.mtimeMs < 30_000)) return null;
      if (lstatSync(path).ino === stat.ino) removeFile(path);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }
  return null;
}

export async function withStateLock(dataDir, update, waitMs = 1200) {
  const deadline = Date.now() + waitMs;
  do {
    const release = acquireLock(dataDir, 'state.lock');
    if (release) {
      try {
        return update();
      } finally {
        release();
      }
    }
    if (Date.now() >= deadline) break;
    await delay(15);
  } while (true);
  throw new Error('Local usage state is busy');
}

export function readSyncState(dataDir) {
  return readJson(join(dataDir, 'sync_state.json'), {});
}

export function writeSyncState(dataDir, state) {
  writeJson(join(dataDir, 'sync_state.json'), state);
}
