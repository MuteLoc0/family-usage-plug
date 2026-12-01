import { spawn } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { parseCliUsageQuota } from './quota_parser.mjs';

const MAX_OUTPUT_BYTES = 1024 * 1024;

function isFile(path) {
  if (!path) return false;
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function isExecutable(path) {
  if (!isFile(path)) return false;
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function hasCliConfig(env) {
  const home = env?.HOME || homedir();
  const cliDir = join(home, '.gemini', 'antigravity-cli');
  return isFile(join(cliDir, 'settings.json')) || isFile(join(cliDir, 'installation_id'));
}

export function findAgyBinary(env = process.env) {
  const disable = env?.AGY_FAMILY_DISABLE_CLI_QUOTA ?? process.env.AGY_FAMILY_DISABLE_CLI_QUOTA;
  if (disable === '1') return null;
  const configured = typeof env?.AGY_BIN === 'string' ? env.AGY_BIN.trim() : '';
  if (configured) return isExecutable(configured) ? configured : null;

  const home = env?.HOME || homedir();
  const rawPath = env?.PATH ?? env?.Path ?? '';
  const pathDirs = typeof rawPath === 'string' ? rawPath.split(delimiter).filter(Boolean) : [];
  const extraDirs = [
    join(home, '.local', 'bin'),
    join(home, '.antigravity', 'bin'),
    ...(process.platform === 'win32' ? [] : ['/opt/homebrew/bin', '/usr/local/bin']),
  ];
  const names = process.platform === 'win32' ? ['agy.exe', 'agy.cmd', 'agy'] : ['agy'];
  const seen = new Set();
  for (const dir of [...pathDirs, ...extraDirs]) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    for (const name of names) {
      const candidate = join(dir, name);
      if (isExecutable(candidate)) return candidate;
    }
  }
  return null;
}

function runAgyUsage(agyBin, env, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    let totalBytes = 0;
    const chunks = [];
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };

    let child;
    try {
      child = spawn(agyBin, ['-p', '/usage', '--output-format', 'json'], {
        env,
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
        ...(process.platform === 'win32' && /\.cmd$/i.test(agyBin) ? { shell: true } : {}),
      });
    } catch {
      resolve(null);
      return;
    }

    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish(null);
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_OUTPUT_BYTES) {
        try { child.kill(); } catch {}
        finish(null);
        return;
      }
      chunks.push(chunk);
    });

    child.once('error', () => finish(null));
    child.once('close', (code) => {
      if (code !== 0) {
        finish(null);
        return;
      }
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim();
        if (!text) {
          finish(null);
          return;
        }
        const buckets = parseCliUsageQuota(JSON.parse(text));
        finish(Object.keys(buckets).length ? buckets : null);
      } catch {
        finish(null);
      }
    });
  });
}

export async function fetchCliUsageQuota({ env = process.env, timeoutMs = 15_000 } = {}) {
  const agyBin = findAgyBinary(env);
  if (!agyBin) return null;
  const hasExplicitBin = typeof env?.AGY_BIN === 'string' && env.AGY_BIN.trim().length > 0;
  if (!hasExplicitBin && !hasCliConfig(env)) return null;
  return runAgyUsage(agyBin, env, timeoutMs);
}
