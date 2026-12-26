// 历史思考（reasoning）请求级过滤：只在发给 provider 的请求副本上过滤历史
// assistant 消息的 reasoning 块（默认关闭；打开后保留最近 reasoningOffloadKeepTurns 个用户轮里的思考；
// 轮内所有步都保留，跨轮才剥离）。
//
// 关键判据（2026-12-24 深夜修正）：对 openai-completions 路由（pi-ai），带
// thinkingSignature = "reasoning_content" 的 thinking 块才会被发进请求并计费；无签名的
// thinking 块本来就不发。所以只保护不可还原的加密/脱敏块（redacted / encrypted*），
// 纯文本 reasoning（含带 thinkingSignature 的）一律剥离；删块后同步裁剪
// source.replayState.blocks 保持块对齐，避免适配器 replay 校验降级。
//
// 不写日志、不写事件、不改 session 状态、不改 deriveEventMessage，故 continuation /
// resumable 的来源哈希与检查点来源坐标都不受影响；配置关闭立即生效。

import { isReasoningBlock } from './reference-input.js';

const MARK = '__weaveReasoningFilter';
const PLACEHOLDER_TEXT = '[reasoning omitted]';

function blockTypeOf(block) {
  return typeof block?.type === 'string' ? block.type.trim().toLowerCase() : '';
}

function nonEmpty(value) {
  return typeof value === 'string' ? value.trim().length > 0 : Boolean(value);
}

/** 只有不可还原的加密/脱敏块才保留；带 thinkingSignature 的纯文本思考可剥。 */
function hasOpaqueReasoningPayload(block, message, index) {
  const type = blockTypeOf(block);
  if (type === 'redacted_thinking' || block.redacted === true) return true;
  for (const key of ['encrypted', 'encryptedContent', 'encrypted_content']) {
    if (nonEmpty(block[key])) return true;
  }
  const replay = message?.source?.replayState;
  if (replay && typeof replay === 'object') {
    for (const key of ['encrypted', 'encryptedContent', 'encrypted_content']) {
      if (nonEmpty(replay[key])) return true;
    }
    const rb = Array.isArray(replay.blocks) && index >= 0 && index < replay.blocks.length ? replay.blocks[index] : null;
    if (rb && rb.redacted === true) return true;
    if (rb) {
      for (const key of ['encrypted', 'encryptedContent', 'encrypted_content']) {
        if (nonEmpty(rb[key])) return true;
      }
    }
  }
  return false;
}

/** 过滤单条 assistant 消息的 reasoning 块；无变化返回原对象。 */
export function filterAssistantReasoning(message) {
  if (!message || message.role !== 'assistant' || !Array.isArray(message.content)) return message;
  const kept = [];
  const keptIndexes = [];
  let stripped = false;
  for (let index = 0; index < message.content.length; index += 1) {
    const block = message.content[index];
    if (isReasoningBlock(block) && !hasOpaqueReasoningPayload(block, message, index)) {
      stripped = true;
      continue;
    }
    kept.push(block);
    keptIndexes.push(index);
  }
  if (!stripped) return message;
  const content = kept.length > 0
    ? Object.freeze(kept)
    : Object.freeze([{ type: 'text', text: PLACEHOLDER_TEXT }]);
  let source = message.source;
  if (source && typeof source === 'object' && source.replayState && typeof source.replayState === 'object') {
    const replay = source.replayState;
    const blocks = replay.blocks;
    if (kept.length > 0 && Array.isArray(blocks) && blocks.length === message.content.length) {
      source = { ...source, replayState: { ...replay, blocks: Object.freeze(keptIndexes.map((i) => blocks[i])) } };
    } else {
      const { replayState: _dropped, ...rest } = source;
      source = Object.keys(rest).length > 0 ? rest : undefined;
    }
  }
  const next = { ...message, content };
  if (source === undefined) delete next.source;
  else if (source !== message.source) next.source = source;
  return Object.freeze(next);
}

/** 是否存在「可剥」的 reasoning 块：受保护的 redacted/encrypted 块不算，与索引侧 reasoningBlocksOf 判据一致。 */
function hasStrippableReasoning(message) {
  if (!message || message.role !== 'assistant' || !Array.isArray(message.content)) return false;
  return message.content.some((block, index) => isReasoningBlock(block) && !hasOpaqueReasoningPayload(block, message, index));
}

/** 是否真实用户消息：runtime-context / plugin / checkpoint 等注入虽然 role=user 也不算。 */
function isRealUserMessage(message) {
  if (!message || message.role !== 'user') return false;
  const kind = message.source?.kind;
  return kind === undefined || kind === null || kind === 'user';
}

/** assistant 消息是否带工具调用：带工具调用说明这一步还没答完，轮还没结束。 */
function hasToolCallBlock(message) {
  if (!message || message.role !== 'assistant' || !Array.isArray(message.content)) return false;
  return message.content.some((block) => {
    const type = blockTypeOf(block);
    return type === 'tool-call' || type === 'tool_call' || type === 'toolcall';
  });
}

/**
 * 一条真实用户消息是否「开启新轮」（而不是中途插话、停止/出错后的追话）。
 * 往前找最近的实质消息（跳过注入的 user 消息与 system 类）：
 *  - 碰到 assistant：无工具调用（已答完）→ 新轮；带工具调用（未答完/被中断）→ 同轮
 *  - 碰到 tool：工具刚返回、轮还在进行 → 同轮
 *  - 碰到另一条真实 user：用户连发（模型还没回）→ 同轮
 *  - 前面没有任何实质消息 → 新轮
 */
function startsNewRound(messages, index) {
  for (let i = index - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (!m) continue;
    if (m.role === 'assistant') return !hasToolCallBlock(m);
    if (m.role === 'tool') return false;
    if (m.role === 'user') {
      if (isRealUserMessage(m)) return false;
      continue;
    }
  }
  return true;
}

/**
 * 按「用户轮」保留：只有开启新轮的用户消息才让轮数 +1；轮内插话、停止/出错后的追话不算新轮。
 * 最靠近末尾的 keep 个用户轮里的思考原样保留，更早的轮才剥离；同一轮里无论多少步工具调用、
 * 多少条 assistant 消息都不计数、全部保留；受保护块（redacted / encrypted）始终保留且不占名额。
 * 数组中没有任何用户消息时，全部算作第 1 轮。
 */
export function filterRequestMessages(messages, { keepTurns = 2, isNewRound = null } = {}) {
  if (!Array.isArray(messages)) return messages;
  const keep = Math.max(0, Math.min(10, Math.trunc(Number(keepTurns) || 0)));
  const out = messages.slice();
  let roundFromEnd = 1;
  let changed = false;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (isRealUserMessage(message)) {
      // 优先用 session 事件给出的权威轮边界；拿不到时退回消息序列启发式。
      let isNew = typeof isNewRound === 'function' ? isNewRound(message) : undefined;
      if (isNew === undefined || isNew === null) isNew = startsNewRound(messages, index);
      if (isNew) roundFromEnd += 1;
      continue;
    }
    if (message?.role !== 'assistant') continue;
    if (!hasStrippableReasoning(message)) continue;
    if (roundFromEnd <= keep) continue;
    const next = filterAssistantReasoning(message);
    if (next !== message) { out[index] = next; changed = true; }
  }
  return changed ? out : messages;
}

export function filterGenerateOptions(options, config, hostTools) {
  if (!options || typeof options !== 'object') return options;
  if (config?.reasoningOffloadEnabled === false) return options;
  if (!Array.isArray(options.messages)) return options;
  if (!hostTools
    || typeof hostTools.markAgentLoopRequest !== 'function'
    || typeof hostTools.inheritRequest !== 'function'
    || typeof hostTools.isAgentLoopRequest !== 'function') return options;
  const keepTurns = config?.reasoningOffloadKeepTurns ?? 2;
  // 宿主能提供 session 事件维护的轮边界时，用它判定新轮起点（插话/追话与索引侧口径一致）；
  // 否则退回 filterRequestMessages 的消息序列启发式。
  let isNewRound = null;
  try {
    if (typeof hostTools.getRoundStarts === 'function' && typeof options.sessionId === 'string' && options.sessionId) {
      const state = hostTools.getRoundStarts(options.sessionId);
      if (state && state.seen === true) {
        const starts = state.starts instanceof Set ? state.starts : null;
        const users = state.users instanceof Set ? state.users : null;
        if (starts && users) {
          isNewRound = (message) => {
            const id = message?.id;
            if (typeof id !== 'string' || !id) return undefined;
            if (starts.has(id)) return true;
            if (users.has(id)) return false;
            return undefined;
          };
        }
      }
    }
  } catch { isNewRound = null; }
  const filtered = filterRequestMessages(options.messages, { keepTurns, isNewRound });
  if (filtered === options.messages) return options;
  const next = { ...options, messages: Object.freeze(filtered) };
  try {
    // 只给原本就是 agent loop 组装的主请求继承 loop 标记；摘要等辅助请求不能冒充主请求。
    if (hostTools.isAgentLoopRequest(options) === true) hostTools.markAgentLoopRequest(next);
    hostTools.inheritRequest(options, next);
  } catch { return options; }
  return Object.freeze(next);
}

export function installRequestReasoningFilter(llmService, getConfig, logger, hostTools, onStats) {
  if (!llmService || typeof llmService !== 'object') return null;
  if (!hostTools
    || typeof hostTools.markAgentLoopRequest !== 'function'
    || typeof hostTools.inheritRequest !== 'function'
    || typeof hostTools.isAgentLoopRequest !== 'function') return null;
  const originalPrepare = llmService.prepareCall;
  const originalStream = llmService.stream;
  if (typeof originalPrepare !== 'function' && typeof originalStream !== 'function') return null;
  if (originalPrepare?.[MARK] || originalStream?.[MARK]) return null;
  const readConfig = () => {
    try { return typeof getConfig === 'function' ? getConfig() ?? {} : {}; }
    catch { return {}; }
  };
  const reasoningTotals = (options) => {
    let blocks = 0, chars = 0, assistants = 0;
    const msgs = Array.isArray(options?.messages) ? options.messages : [];
    for (const m of msgs) {
      if (m?.role !== 'assistant' || !Array.isArray(m.content)) continue;
      assistants += 1;
      for (const b of m.content) if (isReasoningBlock(b)) { blocks += 1; chars += typeof b?.text === 'string' ? b.text.length : 0; }
    }
    return { blocks, chars, assistants, messages: msgs.length };
  };
  const stats = { calls: 0, filteredCalls: 0, lastEnabled: null, lastKeep: null, lastBefore: null, lastAfter: null };
  const filter = (options) => {
    try {
      const cfg = readConfig();
      const before = reasoningTotals(options);
      const out = filterGenerateOptions(options, cfg, hostTools);
      const after = reasoningTotals(out);
      stats.calls += 1;
      if (out !== options) stats.filteredCalls += 1;
      stats.lastEnabled = cfg?.reasoningOffloadEnabled !== false;
      stats.lastKeep = cfg?.reasoningOffloadKeepTurns ?? 2; // 单位：用户轮
      stats.lastBefore = before;
      stats.lastAfter = after;
      if (typeof onStats === 'function') { try { onStats({ ...stats }); } catch { /* ignore */ } }
      return out;
    } catch { return options; }
  };
  try {
    if (typeof originalPrepare === 'function') {
      const wrappedPrepare = async function (...args) {
        const prepared = await originalPrepare.apply(this, args);
        if (!prepared || typeof prepared.stream !== 'function') return prepared;
        return { ...prepared, stream: (options) => prepared.stream(filter(options)) };
      };
      wrappedPrepare[MARK] = true;
      llmService.prepareCall = wrappedPrepare;
    }
    if (typeof originalStream === 'function') {
      const wrappedStream = function (options, ...rest) {
        return originalStream.call(this, filter(options), ...rest);
      };
      wrappedStream[MARK] = true;
      llmService.stream = wrappedStream;
    }
  } catch (error) {
    try { if (typeof originalPrepare === 'function') llmService.prepareCall = originalPrepare; } catch { /* ignore */ }
    try { if (typeof originalStream === 'function') llmService.stream = originalStream; } catch { /* ignore */ }
    try { logger?.warn?.('[compaction-weave] reasoning offload request filter not installed: ' + (error?.message ?? error)); } catch { /* ignore */ }
    return null;
  }
  return () => {
    try {
      if (typeof originalPrepare === 'function' && llmService.prepareCall !== originalPrepare) llmService.prepareCall = originalPrepare;
    } catch { /* 恢复失败不挡卸载 */ }
    try {
      if (typeof originalStream === 'function' && llmService.stream !== originalStream) llmService.stream = originalStream;
    } catch { /* 恢复失败不挡卸载 */ }
  };
}

export const reasoningOffloadInternals = { filterRequestMessages, filterGenerateOptions, filterAssistantReasoning };
