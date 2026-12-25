// 历史思考链索引：按会话记录 assistant reasoning 的元数据（不复制正文），
// 供 reasoning_offload 工具快速列出“哪几轮有哪些思考、哪些被剥离”，以及按 seq 取原文。
//
// 索引缓存文件：$DSH_HOME/storages/dsh-compaction-weave/reasoning-index/<sha256(sessionId+logPath)>.json
// 首次查询需流式解压原始会话日志（本机 57 MB 日志约 2 秒），之后按日志 size/mtime 校验缓存，毫秒级读取。
//
// 安全：sessionId 只允许 [A-Za-z0-9._-]，拒绝路径分隔符与 ..；拼接结果 resolve 后必须仍在 sessions 根目录内。
// 范围：list 的 stripped 统计只在「最后一个压缩检查点之后」的 assistant 里计算（压缩前的旧消息已不在请求里），
// 并会在返回里带 scope 说明，避免把日志全量 assistant 误当成请求里实际被过滤的集合。

import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { createZstdDecompress } from 'node:zlib';

const INDEX_VERSION = 4;
const INDEX_DIR_NAME = 'reasoning-index';
const SAFE_SESSION_ID = /^[A-Za-z0-9._-]{1,200}$/;

function dshHome() {
  const fromEnv = process.env.DSH_HOME;
  if (typeof fromEnv === 'string' && fromEnv.length > 0) return fromEnv;
  return join(homedir(), '.dsh');
}

/** sessionId 合法性：非空、仅安全字符、不含 ..；否则返回 false。 */
export function isValidSessionId(sessionId) {
  if (typeof sessionId !== 'string' || !SAFE_SESSION_ID.test(sessionId)) return false;
  if (sessionId === '.' || sessionId === '..' || sessionId.includes('..')) return false;
  return true;
}

function isInside(parent, child) {
  const root = resolve(parent);
  const target = resolve(child);
  return target === root || target.startsWith(root + sep);
}

export function reasoningIndexDir(home) {
  return join(home || dshHome(), 'storages', 'dsh-compaction-weave', INDEX_DIR_NAME);
}

export function reasoningIndexFile(sessionId, home, logPath = null) {
  const key = logPath ? String(sessionId) + String.fromCharCode(0) + String(logPath) : String(sessionId);
  const hash = createHash('sha256').update(key).digest('hex');
  return join(reasoningIndexDir(home), hash + '.json');
}

/** 找会话原始日志（zstd 或明文 jsonl），找不到返回 null；非法 sessionId 直接返回 null。 */
export function findSessionLog(sessionId, sessionsRoot, home) {
  if (!isValidSessionId(sessionId)) return null;
  const roots = [];
  if (sessionsRoot) roots.push(sessionsRoot);
  roots.push(join(home || dshHome(), 'sessions'));
  for (const root of roots) {
    let entries = [];
    try { entries = readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const projectDir = resolve(root, entry.name);
      if (!isInside(root, projectDir)) continue;
      const candidate = resolve(projectDir, sessionId);
      if (!isInside(root, candidate) || !existsSync(candidate)) continue;
      let files = [];
      try { files = readdirSync(candidate).filter((name) => /^session\.v\d+\.jsonl(\.zstd)?$/.test(name)); }
      catch { continue; }
      const zstd = files.find((name) => name.endsWith('.zstd'));
      const plain = files.find((name) => !name.endsWith('.zstd'));
      const picked = zstd || plain;
      if (picked) {
        const logPath = resolve(candidate, picked);
        if (isInside(root, logPath)) return logPath;
      }
    }
  }
  return null;
}

function hasOpaqueReplayPayload(message, index) {
  const replay = message?.source?.replayState;
  if (!replay || typeof replay !== 'object') return false;
  for (const key of ['encrypted', 'encryptedContent', 'encrypted_content']) {
    const value = replay[key];
    if (typeof value === 'string' ? value.trim().length > 0 : Boolean(value)) return true;
  }
  const block = Array.isArray(replay.blocks) && index >= 0 && index < replay.blocks.length ? replay.blocks[index] : null;
  if (!block) return false;
  if (block.redacted === true) return true;
  for (const key of ['encrypted', 'encryptedContent', 'encrypted_content']) {
    const value = block[key];
    if (typeof value === 'string' ? value.trim().length > 0 : Boolean(value)) return true;
  }
  return false;
}

function reasoningBlocksOf(message) {
  const blocks = [];
  if (!message || message.role !== 'assistant' || !Array.isArray(message.content)) return blocks;
  for (let index = 0; index < message.content.length; index += 1) {
    const block = message.content[index];
    const type = typeof block?.type === 'string' ? block.type.trim().toLowerCase() : '';
    if (type !== 'reasoning' && type !== 'thinking' && type !== 'redacted_thinking') continue;
    if (type === 'redacted_thinking' || block.redacted === true) continue;
    if (block.encrypted || block.encryptedContent || block.encrypted_content) continue;
    if (hasOpaqueReplayPayload(message, index)) continue;
    blocks.push(typeof block.text === 'string' ? block.text : '');
  }
  return blocks;
}

/** 事件序号：优先用显式 seq；缺省时按“上一条已见序号 + 1”推算（与 readReasoningText 共用）。 */
function eventSeqOf(event, lastSeq) {
  if (typeof event?.seq === 'number' && Number.isSafeInteger(event.seq)) return event.seq;
  return lastSeq + 1;
}

/**
 * 流式扫描会话日志，提取所有 assistant reasoning 的元数据，并记下最后一个压缩检查点（compact-checkpoint）的序号
 * 和每个「新轮起点」的用户消息 seq（role=user 且 source.kind=user，忽略插件注入；同 turn 的插话、
 * 上一个 turn 未正常结束/未闭合后的追话都不算新轮起点）。
 * 返回 { entries: [{seq,time,turn,id,chars,blocks}], assistantSeqs: [seq...], userTurnSeqs: [seq...], compactionBoundary: number|null }。
 */
export async function scanSessionLog(logPath, { includeText = false } = {}) {
  const stream = createReadStream(logPath);
  const input = logPath.endsWith('.zstd') ? stream.pipe(createZstdDecompress()) : stream;
  const rl = createInterface({ input, crlfDelay: Infinity });
  const entries = [];
  const assistantSeqs = [];
  const userTurnSeqs = [];
  let compactionBoundary = null;
  let lastSeq = -1;
  // 轮边界跟踪：只有「新轮起点的用户消息」记进 userTurnSeqs。
  // 同一 turn 内的后续用户消息（插话）、上一个 turn 以 aborted / interrupted / error / max-tokens 结束
  // 或被意外终止（没闭合）后的第一条用户消息（追话）都不开启新轮。
  let turnOpen = false;
  let turnFirstUser = false;
  let lastTurnEndKind = null;
  try {
    for await (const line of rl) {
      if (!line || line[0] !== '{' || !line.includes('"type":"')) continue;
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      if (event.type === 'session') { if (typeof event.seq === 'number') lastSeq = event.seq; continue; }
      const currentSeq = eventSeqOf(event, lastSeq);
      lastSeq = currentSeq;
      if (event.type === 'compaction/summary' || event.type === 'compaction/end') {
        if (typeof event.seq === 'number') compactionBoundary = Math.max(compactionBoundary ?? -1, event.seq);
        continue;
      }
      if (event.type === 'turn/start') {
        if (turnOpen) lastTurnEndKind = 'interrupted';
        turnOpen = true;
        turnFirstUser = true;
        continue;
      }
      if (event.type === 'turn/end') {
        turnOpen = false;
        turnFirstUser = false;
        lastTurnEndKind = typeof event.data?.reason?.kind === 'string' ? event.data.reason.kind : 'completed';
        continue;
      }
      if (event.type === 'user/message') {
        const kind = event.data?.source?.kind ?? event.data?.message?.source?.kind;
        if (kind === undefined || kind === null || kind === 'user') {
          if (!turnOpen) {
            // 没有 turn 事件的旧日志（或异常顺序）：每条用户消息都开启新轮，保持兼容。
            userTurnSeqs.push(currentSeq);
          } else if (turnFirstUser) {
            turnFirstUser = false;
            if (lastTurnEndKind === null || lastTurnEndKind === 'completed') userTurnSeqs.push(currentSeq);
          }
        }
        continue;
      }
      if (event.type !== 'assistant/message') continue;
      assistantSeqs.push(currentSeq);
      const message = event.data?.message;
      const blocks = reasoningBlocksOf(message);
      if (blocks.length === 0) continue;
      const chars = blocks.reduce((n, text) => n + text.length, 0);
      const entry = {
        seq: currentSeq,
        time: typeof event.time === 'number' ? event.time : null,
        turn: typeof event.data?.turn === 'number' ? event.data.turn : null,
        id: typeof message?.id === 'string' ? message.id : null,
        chars,
        blocks: blocks.length,
      };
      if (includeText) entry.text = blocks.join("\n\n");
      entries.push(entry);
    }
  } finally {
    rl.close();
  }
  return { entries, assistantSeqs, userTurnSeqs, compactionBoundary };
}

function safeStat(file) {
  try { const st = statSync(file); return { size: st.size, mtimeMs: Math.trunc(st.mtimeMs) }; }
  catch { return null; }
}

/** 读取/构建会话的 reasoning 索引缓存；日志未变时直接读缓存（毫秒）。 */
export async function loadReasoningIndex(sessionId, { logPath = null, home = null, sessionsRoot = null, force = false } = {}) {
  if (!isValidSessionId(sessionId)) {
    return { ok: false, reason: 'invalid-session-id', sessionId: null, logPath: null, entries: [], assistantSeqs: [], userTurnSeqs: [], compactionBoundary: null, cached: false };
  }
  const resolvedLog = logPath || findSessionLog(sessionId, sessionsRoot, home);
  if (!resolvedLog || !existsSync(resolvedLog)) {
    return { ok: false, reason: 'log-not-found', sessionId, logPath: resolvedLog, entries: [], assistantSeqs: [], userTurnSeqs: [], compactionBoundary: null, cached: false };
  }
  const file = reasoningIndexFile(sessionId, home, resolvedLog);
  const stat = safeStat(resolvedLog);
  if (!force) {
    try {
      const cached = JSON.parse(readFileSync(file, 'utf8'));
      if (cached && cached.version === INDEX_VERSION && cached.logPath === resolvedLog
        && cached.logSize === stat.size && cached.logMtimeMs === stat.mtimeMs
        && Array.isArray(cached.entries) && Array.isArray(cached.assistantSeqs) && Array.isArray(cached.userTurnSeqs)) {
        return {
          ok: true, sessionId, logPath: resolvedLog, entries: cached.entries, assistantSeqs: cached.assistantSeqs,
          userTurnSeqs: cached.userTurnSeqs, compactionBoundary: cached.compactionBoundary ?? null, cached: true, cacheFile: file,
        };
      }
    } catch { /* 缓存缺失或损坏，重建 */ }
  }
  const scanned = await scanSessionLog(resolvedLog);
  const payload = {
    version: INDEX_VERSION,
    sessionId,
    logPath: resolvedLog,
    logSize: stat.size,
    logMtimeMs: stat.mtimeMs,
    scannedAt: new Date().toISOString(),
    entries: scanned.entries,
    assistantSeqs: scanned.assistantSeqs,
    userTurnSeqs: scanned.userTurnSeqs,
    compactionBoundary: scanned.compactionBoundary,
  };
  try {
    const dir = reasoningIndexDir(home);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const temporary = file + ".tmp-" + process.pid;
    writeFileSync(temporary, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 });
    renameSync(temporary, file);
  } catch { /* 缓存写失败不影响返回结果 */ }
  return {
    ok: true, sessionId, logPath: resolvedLog, entries: scanned.entries, assistantSeqs: scanned.assistantSeqs,
    userTurnSeqs: scanned.userTurnSeqs, compactionBoundary: scanned.compactionBoundary, cached: false, cacheFile: file,
  };
}

/**
 * 哪些 reasoning 被剥离：只看「最后一个压缩检查点之后」的 assistant（压缩前的已不在请求里），
 * 按用户轮保留：末尾 keepTurns 个用户轮里的思考全部保留（一轮内多少步都算同一轮），更早的轮剥离。
 * userTurnSeqs 是「新轮起点」用户消息的 seq（scanSessionLog 记录；插话、追话不算）；未提供时退回按条数保留，兼容旧调用。
 * 返回带 stripped 标记的条目（按 seq 升序）与统计。
 */
export function markStripped(entries, keepTurns = 2, compactionBoundary = null, userTurnSeqs = null) {
  const keep = Math.max(0, Math.min(10, Math.trunc(Number(keepTurns) || 0)));
  const inScope = entries.filter((entry) => compactionBoundary === null || compactionBoundary === undefined || entry.seq > compactionBoundary);
  const keptSeqSet = new Set();
  if (Array.isArray(userTurnSeqs)) {
    const rounds = userTurnSeqs
      .filter((seq) => typeof seq === 'number' && (compactionBoundary === null || compactionBoundary === undefined || seq > compactionBoundary))
      .sort((a, b) => a - b);
    const totalRounds = rounds.length;
    let cursor = totalRounds - 1;
    for (let k = inScope.length - 1; k >= 0; k -= 1) {
      const entry = inScope[k];
      while (cursor >= 0 && rounds[cursor] > entry.seq) cursor -= 1;
      const fromEnd = cursor < 0 ? totalRounds + 1 : totalRounds - cursor;
      if (fromEnd <= keep) keptSeqSet.add(entry.seq);
    }
  } else if (keep > 0) {
    for (const entry of inScope.slice(-keep)) keptSeqSet.add(entry.seq);
  }
  return entries.map((entry) => ({
    ...entry,
    stripped: inScope.some((item) => item.seq === entry.seq) && !keptSeqSet.has(entry.seq),
  }));
}

/** 取指定 seq 的 reasoning 原文；日志按 seq 顺序扫描，找到即停。 */
export async function readReasoningText(sessionId, seq, { logPath = null, home = null, sessionsRoot = null, maxChars = 8000 } = {}) {
  if (!isValidSessionId(sessionId)) return { ok: false, reason: 'invalid-session-id', sessionId: null };
  const resolvedLog = logPath || findSessionLog(sessionId, sessionsRoot, home);
  if (!resolvedLog || !existsSync(resolvedLog)) return { ok: false, reason: 'log-not-found', sessionId };
  const stream = createReadStream(resolvedLog);
  const input = resolvedLog.endsWith('.zstd') ? stream.pipe(createZstdDecompress()) : stream;
  const rl = createInterface({ input, crlfDelay: Infinity });
  const target = Number(seq);
  let found = null;
  let lastSeq = -1;
  const limit = Math.max(200, Math.min(200000, Math.trunc(Number(maxChars) || 8000)));
  try {
    for await (const line of rl) {
      if (!line || line[0] !== '{' || !line.includes('"type":"')) continue;
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      if (event.type === 'session') { if (typeof event.seq === 'number') lastSeq = event.seq; continue; }
      // 每条事件都参与序号推算，与 scanSessionLog 完全一致（否则无显式 seq 的日志会列得到读不到）。
      const currentSeq = eventSeqOf(event, lastSeq);
      lastSeq = currentSeq;
      if (event.type !== 'assistant/message' || currentSeq !== target) continue;
      const blocks = reasoningBlocksOf(event.data?.message);
      if (blocks.length > 0) found = blocks.join("\n\n");
      break;
    }
  } finally {
    rl.close();
  }
  if (found === null) return { ok: false, reason: 'reasoning-not-found', sessionId, seq: target };
  const truncated = found.length > limit;
  return { ok: true, sessionId, seq: target, chars: found.length, truncated, text: truncated ? found.slice(0, limit) : found };
}

/**
 * 在线轮边界状态机（与 scanSessionLog 同一套规则）：applyTurnBoundaryEvent 叠加单个事件，
 * rebuildTurnBoundaryState 用 session.snapshotEvents() 回放完整历史（恢复旧会话 / 插件中途加载时用）。
 * 状态字段：complete（是否基于完整历史）、turnOpen、turnFirstUser、lastTurnEndKind、starts（新轮起点 id）、
 * users（见过的真实用户消息 id）、lastSeq（回放到的最后事件 seq）。
 */
export function applyTurnBoundaryEvent(state, event) {
  if (!state || !event || typeof event.type !== 'string') return;
  if (event.type === 'turn/start') {
    if (state.turnOpen) state.lastTurnEndKind = 'interrupted';
    state.turnOpen = true;
    state.turnFirstUser = true;
    return;
  }
  if (event.type === 'turn/end') {
    state.turnOpen = false;
    state.turnFirstUser = false;
    state.lastTurnEndKind = typeof event.data?.reason?.kind === 'string' ? event.data.reason.kind : 'completed';
    return;
  }
  if (event.type !== 'user/message') return;
  const kind = event.data?.source?.kind ?? event.data?.message?.source?.kind;
  if (kind !== undefined && kind !== null && kind !== 'user') return;
  const id = event.data?.id;
  if (typeof id !== 'string' || !id) return;
  state.users.add(id);
  if (state.users.size > 8000) {
    state.users = new Set([...state.users].slice(-4000));
    state.starts = new Set([...state.starts].slice(-4000));
  }
  if (!state.turnOpen) { state.starts.add(id); return; }
  if (state.turnFirstUser) {
    state.turnFirstUser = false;
    if (state.lastTurnEndKind === null || state.lastTurnEndKind === 'completed') state.starts.add(id);
  }
}

export function rebuildTurnBoundaryState(session) {
  const state = {
    complete: false, turnOpen: false, turnFirstUser: false, lastTurnEndKind: null,
    starts: new Set(), users: new Set(), lastSeq: null,
  };
  try {
    if (session && typeof session.snapshotEvents === 'function') {
      const events = session.snapshotEvents();
      if (Array.isArray(events)) {
        for (const ev of events) applyTurnBoundaryEvent(state, ev);
        const last = events.length > 0 ? events[events.length - 1] : null;
        state.lastSeq = last && typeof last.seq === 'number' ? last.seq : null;
        state.complete = true;
      }
    }
  } catch { state.complete = false; }
  return state;
}

export const reasoningIndexInternals = { scanSessionLog, markStripped, reasoningIndexFile, reasoningIndexDir, findSessionLog, isValidSessionId };
