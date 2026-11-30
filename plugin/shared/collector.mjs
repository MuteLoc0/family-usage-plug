import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { hashConversationId, sha256 } from './identity.mjs';
import { computeTokenCost } from './pricing.mjs';
import { DAY_MS, POOLS, eventKey, listDir, readJson, readOutbox, writeJson, writeOutbox } from './store.mjs';

const BUFFER_BYTES = 128 * 1024;
const ID_PATTERN = /^[a-z\d_-]{1,120}$/i;
const TOKEN_FIELDS = ['input_tokens', 'cache_read_tokens', 'output_tokens'];

export function scanFloors(snapshots, authoritative, nowMs) {
  return Object.fromEntries(Object.keys(POOLS).map((pool) => {
    const anchors = [snapshots[pool]?.last_reset_at, authoritative[pool]?.last_reset_at]
      .map((iso) => Date.parse(iso)).filter(Number.isFinite);
    return [pool, anchors.length ? Math.min(...anchors) - 15 * 60_000 : nowMs - 8 * DAY_MS];
  }));
}

function transcriptInfo(path, convId) {
  try {
    const stat = statSync(path);
    if (stat.isFile()) return { path, convId, ...stat };
  } catch (err) {
    if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') throw err;
  }
  return null;
}

export function discoverTranscripts(roots, { convId, transcriptPath } = {}) {
  const files = new Map();
  function keep(file) {
    if (!file) return;
    const prior = files.get(file.convId);
    if (!prior || file.mtimeMs > prior.mtimeMs || (file.mtimeMs === prior.mtimeMs && file.size > prior.size)) {
      files.set(file.convId, file);
    }
  }
  for (const root of roots) {
    const brain = join(root, 'brain');
    for (const id of convId ? [convId] : listDir(brain)) {
      if (ID_PATTERN.test(id)) keep(transcriptInfo(join(brain, id, '.system_generated', 'logs', 'transcript.jsonl'), id));
    }
  }
  if (transcriptPath && convId && ID_PATTERN.test(convId)) keep(transcriptInfo(transcriptPath, convId));
  return files.values();
}

function modelLabel(value) {
  if (typeof value !== 'string') return '';
  const name = value.trim();
  return /^[a-z\d][a-z\d ._:+()&-]{0,159}$/i.test(name) ? name : '';
}

function tokenCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

export function priceEvent(event, pricing) {
  if (!/^c_[a-f\d]{20}$/.test(event.conv_id_hash)
    || !Number.isSafeInteger(event.step_index) || event.step_index < 0) return null;
  const occurred = Date.parse(event.occurred_at);
  if (!Number.isFinite(occurred)) return null;
  const raw = {
    conv_id_hash: event.conv_id_hash,
    step_index: event.step_index,
    occurred_at: new Date(occurred).toISOString(),
    model_name: modelLabel(event.model_name) || 'auto',
    input_tokens: tokenCount(event.input_tokens),
    cache_read_tokens: tokenCount(event.cache_read_tokens),
    output_tokens: tokenCount(event.output_tokens),
  };
  const cost = computeTokenCost(raw, raw.model_name, pricing);
  return {
    ...raw,
    pool_id: cost.pool_id,
    pricing_profile_key: cost.pricing_profile_key,
    client_cost_usd: cost.total_usd,
    client_input_usd: cost.input_usd,
    client_cache_read_usd: cost.cache_read_usd,
    client_output_usd: cost.output_usd,
  };
}

function tailSignature(fd, offset) {
  const size = Math.min(offset, 128);
  const bytes = Buffer.alloc(size);
  readSync(fd, bytes, 0, size, offset - size);
  return sha256(bytes);
}

function scanFile(file, old, { pricing, aliases, floors, scope, deadline, byteLimit, modelHint }, emit) {
  const hash = hashConversationId(file.convId);
  let fd;
  try {
    fd = openSync(file.path, 'r');
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return old;
    throw err;
  }
  try {
    const stat = fstatSync(fd);
    const fileKey = sha256(`${file.path}:${stat.dev}:${stat.ino}`);
    const rules = sha256(JSON.stringify([aliases, pricing.models.map(({key, pool_id, patterns}) => [key, pool_id, patterns])]));
    const sameFile = old?.scope === scope && old.fileKey === fileKey && old.rules === rules
      && stat.size >= old.offset && (stat.size > old.size || stat.mtimeMs === old.mtimeMs)
      && old.tail === tailSignature(fd, old.offset);
    const earlier = sameFile && Object.keys(floors).some((pool) => floors[pool] < old.floors[pool]);
    const resume = sameFile && !earlier;
    if (resume && old.complete && old.size === stat.size) return old;

    let offset = resume ? old.offset : 0;
    const hint = modelLabel(modelHint);
    let model = hint && hint.toLowerCase() !== 'auto' ? hint : resume ? old.model : '';
    let position = offset;
    let pending = [];
    const buffer = Buffer.allocUnsafe(BUFFER_BYTES);
    const end = Math.min(stat.size, offset + byteLimit);

    function parse(line, lineEnd) {
      let step;
      try {
        step = JSON.parse(line.toString('utf8'));
      } catch {
        return;
      }
      const rawModel = modelLabel(step?.model);
      if (rawModel && rawModel.toLowerCase() !== 'auto') model = rawModel;
      if (!step || !TOKEN_FIELDS.some((field) => tokenCount(step[field]) > 0)) return;
      const selected = rawModel && rawModel.toLowerCase() !== 'auto' ? rawModel : model;
      const event = priceEvent({
        conv_id_hash: hash,
        step_index: step.step_index,
        occurred_at: step.created_at,
        model_name: (Object.hasOwn(aliases, selected) && aliases[selected]) || selected,
        input_tokens: step.input_tokens,
        cache_read_tokens: step.cache_read_tokens,
        output_tokens: step.output_tokens,
      }, pricing);
      if (!event) return;
      const time = Date.parse(event.occurred_at);
      if (time < floors[event.pool_id]) return;
      if (earlier && lineEnd <= old.offset && time >= old.floors[event.pool_id]) return;
      emit(event);
    }

    while (position < end && Date.now() < deadline) {
      const size = readSync(fd, buffer, 0, Math.min(buffer.length, end - position), position);
      if (!size) break;
      const chunk = buffer.subarray(0, size);
      let start = 0;
      for (let newline = chunk.indexOf(10); newline !== -1; newline = chunk.indexOf(10, start)) {
        const partial = chunk.subarray(start, newline);
        offset = position + newline + 1;
        parse(pending.length ? Buffer.concat([...pending, partial]) : partial, offset);
        pending = [];
        start = newline + 1;
      }
      if (start < chunk.length) pending.push(Buffer.from(chunk.subarray(start)));
      position += size;
    }
    // A complete final JSON record need not have a newline. Keep the cursor at
    // the last newline so a later append can also finish a partial final write.
    const complete = position === stat.size;
    if (complete && pending.length) parse(Buffer.concat(pending), position);
    return {
      scope, fileKey, rules, floors, offset,
      size: stat.size, mtimeMs: stat.mtimeMs, complete, model, tail: tailSignature(fd, offset),
    };
  } finally {
    closeSync(fd);
  }
}

// Called inside the local state lock. The queue commits before its scan cursors.
export function collectToOutbox({
  dataDir, roots, pricing, quota, authoritative = {}, scope = '', nowMs = Date.now(),
  target, deadline = Infinity, byteLimit = Infinity,
}) {
  const floors = scanFloors(quota.snapshots || {}, authoritative, nowMs);
  const floor = Math.min(...Object.values(floors));
  const path = join(dataDir, 'scan_state.json');
  const cursors = readJson(path, {});
  const outbox = readOutbox(dataDir);
  let dirtyQueue = false;
  let dirtyCursors = false;
  for (const file of discoverTranscripts(roots, target)) {
    if (Date.now() >= deadline) break;
    if (file.mtimeMs < floor) continue;
    const hash = hashConversationId(file.convId);
    const cursor = scanFile(file, cursors[hash], {
      pricing, floors, scope, deadline, byteLimit, aliases: quota.aliases || {}, modelHint: target?.modelHint,
    }, (event) => {
      const key = eventKey(event);
      const previous = outbox.get(key);
      const queued = previous?.memberId ? { ...event, memberId: previous.memberId } : event;
      if (JSON.stringify(previous) !== JSON.stringify(queued)) {
        outbox.set(key, queued);
        dirtyQueue = true;
      }
    });
    if (cursor !== cursors[hash]) {
      cursors[hash] = cursor;
      dirtyCursors = true;
    }
  }
  if (dirtyQueue) writeOutbox(dataDir, outbox);
  if (dirtyCursors) writeJson(path, cursors);
  return outbox;
}
