import assert from 'node:assert/strict';
import { resolveConfig } from '../lib/config.js';
import { filterRequestMessages, filterGenerateOptions, filterAssistantReasoning, installRequestReasoningFilter } from '../lib/reasoning-offload.js';

const results = [];
async function test(name, fn) {
  try { await fn(); results.push({ name, pass: true }); }
  catch (error) { results.push({ name, pass: false, error: error?.message ?? String(error) }); }
}
const userMsg = (text = 'u') => ({ role: 'user', content: [{ type: 'text', text }] });
const asst = (text, reasoning) => reasoning === undefined
  ? { role: 'assistant', content: [{ type: 'text', text }] }
  : { role: 'assistant', content: [{ type: 'text', text }, { type: 'reasoning', text: reasoning }] };
const hasReasoning = (m) => Array.isArray(m?.content) && m.content.some((b) => b?.type === 'reasoning');
function makeHostTools() {
  const calls = { mark: 0, inherit: 0 };
  const loopRequests = new WeakSet();
  return {
    markAgentLoopRequest(obj) { calls.mark += 1; loopRequests.add(obj); return obj; },
    isAgentLoopRequest(obj) { return loopRequests.has(obj); },
    inheritRequest(from, to) { calls.inherit += 1; assert.ok(from); assert.ok(to); },
    calls,
  };
}

await test('config defaults disable reasoning offload (keepTurns default 2) and clamp', () => {
  const cfg = resolveConfig({}).config;
  assert.equal(cfg.reasoningOffloadEnabled, false);
  assert.equal(resolveConfig({ reasoningOffloadEnabled: true }).config.reasoningOffloadEnabled, true);
  assert.equal(cfg.reasoningOffloadKeepTurns, 2);
  assert.equal(resolveConfig({ reasoningOffloadEnabled: false }).config.reasoningOffloadEnabled, false);
  assert.equal(resolveConfig({ reasoningOffloadKeepTurns: 3 }).config.reasoningOffloadKeepTurns, 3);
  assert.equal(resolveConfig({ reasoningOffloadKeepTurns: 99 }).config.reasoningOffloadKeepTurns, 10);
  assert.equal(resolveConfig({ reasoningOffloadKeepTurns: -5 }).config.reasoningOffloadKeepTurns, 0);
});

await test('filterRequestMessages keeps newest assistant turns and strips older reasoning', () => {
  const messages = [userMsg(), asst('a1', 'r1'), userMsg(), asst('a2', 'r2'), userMsg(), asst('a3', 'r3')];
  const snapshot = JSON.stringify(messages);
  const out = filterRequestMessages(messages, { keepTurns: 1 });
  assert.notEqual(out, messages);
  assert.equal(hasReasoning(out[1]), false);
  assert.equal(hasReasoning(out[3]), false);
  assert.equal(hasReasoning(out[5]), true);
  assert.equal(out[0], messages[0]);
  assert.equal(JSON.stringify(messages), snapshot);
});

await test('messages without a user turn count as one turn; tool-only replies do not split turns', () => {
  const messages = [asst('a1', 'r1'), asst('tool-only'), asst('a2', 'r2'), asst('plain'), asst('a3', 'r3')];
  const keepOne = filterRequestMessages(messages, { keepTurns: 1 });
  assert.equal(keepOne, messages, 'one implicit turn: keepTurns>=1 keeps every reasoning block');
  const zero = filterRequestMessages(messages, { keepTurns: 0 });
  assert.equal(zero.some(hasReasoning), false, 'keepTurns=0 strips all');
  assert.equal(zero[1], messages[1], 'plain tool reply untouched');
});

await test('protected reasoning blocks always stay and earlier turns strip', () => {
  const protectedMsg = { role: 'assistant', content: [{ type: 'redacted_thinking', text: 'secret' }, { type: 'text', text: 'after' }] };
  const messages = [userMsg(), asst('a1', 'r1'), userMsg(), asst('a2', 'r2'), protectedMsg, asst('a3', 'r3')];
  const out = filterRequestMessages(messages, { keepTurns: 1 });
  assert.equal(hasReasoning(out[1]), false, 'earlier turn stripped');
  assert.equal(hasReasoning(out[3]), true, 'current turn kept');
  assert.equal(out[4], protectedMsg, 'protected message untouched');
  assert.equal(hasReasoning(out[5]), true, 'newest reasoning kept');
  // 混合：一条消息同时含受保护块与可剥块；在更早的轮里只删可剥块，保护块留下
  const mixed = { role: 'assistant', content: [{ type: 'redacted_thinking', text: 'secret' }, { type: 'reasoning', text: 'plain' }, { type: 'text', text: 'x' }] };
  const out2 = filterRequestMessages([mixed, userMsg(), asst('b1', 'r1')], { keepTurns: 1 });
  assert.equal(out2[0].content.some((b) => b.type === 'redacted_thinking'), true, 'protected block stays');
  assert.equal(out2[0].content.some((b) => b.type === 'reasoning'), false, 'strippable block removed from mixed message');
  assert.equal(hasReasoning(out2[2]), true, 'newest kept');
});

await test('keepTurns=0 strips all and a long user turn keeps every step in it', () => {
  const messages = [asst('a1', 'r1'), asst('a2', 'r2'), asst('a3', 'r3')];
  assert.equal(filterRequestMessages(messages, { keepTurns: 0 }).some(hasReasoning), false);
  const two = filterRequestMessages(messages, { keepTurns: 2 });
  assert.equal(two, messages, 'a single implicit turn is kept in full');
  const steps = [];
  for (let i = 0; i < 30; i += 1) steps.push(asst('step' + i, 'chain' + i));
  const multi = [userMsg('旧问题'), asst('old', 'old-chain'), userMsg('新问题'), ...steps];
  const out = filterRequestMessages(multi, { keepTurns: 1 });
  assert.equal(hasReasoning(out[1]), false, 'previous user turn stripped');
  for (let i = 0; i < 30; i += 1) assert.equal(hasReasoning(out[3 + i]), true, 'step ' + i + ' kept within the current turn');
  const outTwo = filterRequestMessages(multi, { keepTurns: 2 });
  assert.equal(hasReasoning(outTwo[1]), true, 'keepTurns=2 keeps both user turns');
});

await test('injected user-role messages are not turn boundaries', () => {
  const ctx = (text) => ({ role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text }] });
  const injectedInsideTurn = [userMsg('真用户'), asst('a1', 'r1'), ctx('注入'), asst('a2', 'r2'), asst('a3', 'r3')];
  const out = filterRequestMessages(injectedInsideTurn, { keepTurns: 1 });
  assert.equal(hasReasoning(out[1]), true, 'same user turn as newest: kept');
  assert.equal(hasReasoning(out[3]), true);
  assert.equal(hasReasoning(out[4]), true);
  const injectedBeforeNewTurn = [userMsg('u1'), asst('a1', 'r1'), userMsg('u2'), asst('a2', 'r2'), ctx('注入'), asst('a3', 'r3')];
  const out2 = filterRequestMessages(injectedBeforeNewTurn, { keepTurns: 1 });
  assert.equal(hasReasoning(out2[1]), false, 'earlier user turn stripped');
  assert.equal(hasReasoning(out2[3]), true, 'newest user turn kept');
  assert.equal(hasReasoning(out2[5]), true, 'injection does not start a new turn');
});

await test('thinkingSignature reasoning (reasoning_content) is stripped; opaque or redacted blocks stay', () => {
  const signed = {
    role: 'assistant',
    content: [{ type: 'text', text: 'a' }, { type: 'reasoning', text: 'r' }],
    source: { replayState: { blocks: [{ type: 'text' }, { type: 'reasoning', thinkingSignature: 'reasoning_content' }] } },
  };
  const out = filterAssistantReasoning(signed);
  assert.equal(hasReasoning(out), false);
  assert.equal(out.source.replayState.blocks.length, 1);
  assert.equal(out.source.replayState.blocks[0].type, 'text');
  const redacted = { role: 'assistant', content: [{ type: 'reasoning', text: 'r', redacted: true }] };
  assert.equal(filterAssistantReasoning(redacted), redacted);
  const encrypted = {
    role: 'assistant',
    content: [{ type: 'reasoning', text: 'r' }, { type: 'text', text: 'x' }],
    source: { replayState: { blocks: [{ type: 'reasoning', encrypted: 'abc' }, { type: 'text' }] } },
  };
  const out2 = filterAssistantReasoning(encrypted);
  assert.equal(hasReasoning(out2), true, 'encrypted block preserved');
  const plain = filterAssistantReasoning(asst('a', 'r'));
  assert.equal(hasReasoning(plain), false);
});

await test('replayState.blocks stays aligned with content after stripping', () => {
  const message = {
    role: 'assistant',
    content: [{ type: 'text', text: 't1' }, { type: 'reasoning', text: 'r' }, { type: 'text', text: 't2' }],
    source: { replayState: { model: 'm', blocks: [{ type: 'text', t: 'a' }, { type: 'reasoning', thinkingSignature: 'reasoning_content' }, { type: 'text', t: 'c' }] } },
  };
  const out = filterAssistantReasoning(message);
  assert.equal(out.content.length, 2);
  assert.equal(out.source.replayState.blocks.length, 2);
  assert.equal(out.source.replayState.blocks[0].t, 'a');
  assert.equal(out.source.replayState.blocks[1].t, 'c');
  assert.equal(out.source.replayState.model, 'm');
});

await test('message with only reasoning gets placeholder and drops replayState', () => {
  const only = { role: 'assistant', content: [{ type: 'reasoning', text: 'chain' }], source: { replayState: { blocks: [{ type: 'reasoning', thinkingSignature: 'reasoning_content' }] }, kind: 'model' } };
  const out = filterAssistantReasoning(only);
  assert.equal(out.content.length, 1);
  assert.equal(out.content[0].type, 'text');
  assert.equal(out.content[0].text, '[reasoning omitted]');
  assert.equal(out.source.replayState, undefined);
  assert.equal(out.source.kind, 'model');
  const noReasoning = asst('plain', undefined);
  assert.equal(filterAssistantReasoning(noReasoning), noReasoning);
});

await test('filterGenerateOptions requires host tools and rebinds identity on the new object', () => {
  const options = { provider: 'p', model: 'm', tools: [{ name: 't' }], messages: [userMsg('u1'), asst('a1', 'r1'), userMsg('u2'), asst('a2', 'r2')] };
  const cfg = { reasoningOffloadEnabled: true, reasoningOffloadKeepTurns: 1 };
  assert.equal(filterGenerateOptions(options, cfg), options, 'no host tools: unchanged');
  assert.equal(filterGenerateOptions(options, { reasoningOffloadEnabled: false, reasoningOffloadKeepTurns: 1 }, makeHostTools()), options);
  const tools = makeHostTools();
  const filtered = filterGenerateOptions(options, cfg, tools);
  assert.notEqual(filtered, options);
  assert.equal(filtered.provider, 'p');
  assert.equal(filtered.tools, options.tools);
  assert.equal(hasReasoning(filtered.messages[1]), false);
  assert.equal(hasReasoning(filtered.messages[3]), true);
  assert.ok(Object.isFrozen(filtered));
  assert.ok(Object.isFrozen(filtered.messages));
  assert.equal(tools.calls.mark, 0, 'unmarked auxiliary request must stay unmarked');
  assert.equal(tools.isAgentLoopRequest(filtered), false);
  assert.equal(tools.calls.inherit, 1);
  assert.equal(hasReasoning(options.messages[1]), true, 'original untouched');
  const markedOptions = { provider: 'p', model: 'm', messages: [userMsg(), asst('m1', 'r1'), userMsg(), asst('m2', 'r2')] };
  const tools2 = makeHostTools();
  tools2.markAgentLoopRequest(markedOptions);
  const markedFiltered = filterGenerateOptions(markedOptions, cfg, tools2);
  assert.equal(tools2.isAgentLoopRequest(markedFiltered), true, 'loop flag inherited');
  assert.equal(tools2.calls.mark, 2, 'manual mark + rebind mark');
  assert.equal(tools2.calls.inherit, 1);
  const unchanged = filterGenerateOptions(options, { reasoningOffloadEnabled: true, reasoningOffloadKeepTurns: 2 }, makeHostTools());
  assert.equal(unchanged, options);
});

await test('installRequestReasoningFilter needs host tools, wraps both entries, restores on dispose', async () => {
  const seen = [];
  const llm = {
    async prepareCall() { return Object.freeze({ config: { provider: 'p' }, stream: (opts) => { seen.push(['prepared', opts]); return opts; } }); },
    stream(opts) { seen.push(['stream', opts]); return opts; },
  };
  assert.equal(installRequestReasoningFilter(llm, () => ({}), null), null, 'no host tools: not installed');
  const origPrepare = llm.prepareCall, origStream = llm.stream;
  const cfg = { reasoningOffloadEnabled: true, reasoningOffloadKeepTurns: 1 };
  const tools = makeHostTools();
  const stats = [];
  const dispose = installRequestReasoningFilter(llm, () => cfg, null, tools, (s) => stats.push(s));
  assert.equal(typeof dispose, 'function');
  assert.notEqual(llm.prepareCall, origPrepare);
  assert.notEqual(llm.stream, origStream);
  assert.equal(installRequestReasoningFilter(llm, () => cfg, null, tools), null, 'double install guarded');
  const options = { provider: 'p', model: 'm', messages: [userMsg('u1'), asst('a1', 'r1'), userMsg('u2'), asst('a2', 'r2')] };
  const prepared = await llm.prepareCall();
  prepared.stream(options);
  llm.stream(options);
  assert.equal(seen.length, 2);
  assert.equal(hasReasoning(seen[0][1].messages[1]), false);
  assert.equal(hasReasoning(seen[0][1].messages[3]), true);
  assert.equal(hasReasoning(seen[1][1].messages[1]), false);
  assert.equal(hasReasoning(seen[1][1].messages[3]), true);
  assert.equal(tools.calls.mark, 0, 'auxiliary request stays unmarked');
  assert.equal(tools.calls.inherit, 2);
  assert.equal(tools.isAgentLoopRequest(seen[1][1]), false);
  assert.equal(hasReasoning(options.messages[1]), true);
  const markedOptions = { provider: 'p', model: 'm', messages: [userMsg(), asst('x1', 'q1'), userMsg(), asst('x2', 'q2')] };
  tools.markAgentLoopRequest(markedOptions);
  llm.stream(markedOptions);
  assert.equal(tools.isAgentLoopRequest(seen[2][1]), true, 'main loop request keeps loop flag');
  assert.equal(tools.calls.mark, 2);
  assert.equal(stats.length >= 3, true, 'stats callback invoked');
  assert.equal(stats[0].lastBefore.blocks, 2);
  assert.equal(stats[0].lastAfter.blocks, 1);
  cfg.reasoningOffloadEnabled = false;
  llm.stream(options);
  assert.equal(seen[3][1], options);
  dispose();
  assert.equal(llm.prepareCall, origPrepare);
  assert.equal(llm.stream, origStream);
});

await test('mid-turn interjection and post-abort follow-up do not start a new turn', () => {
  const toolCall = (id, r) => ({ role: 'assistant', content: [{ type: 'reasoning', text: r }, { type: 'tool-call', id, name: 'x', arguments: '{}' }] });
  const toolResult = (id) => ({ role: 'tool', toolCallId: id, content: [{ type: 'text', text: 'out' }] });
  const final = (text, r) => ({ role: 'assistant', content: r ? [{ type: 'reasoning', text: r }, { type: 'text', text }] : [{ type: 'text', text }] });
  const hasR = (m) => m.content.some((b) => b.type === 'reasoning');

  // 第 1 轮正常结束；第 2 轮进行中插话、然后结束
  const m = [
    userMsg('u1'), final('a1', 'r1'),
    userMsg('u2'), toolCall('c1', 'r2'), toolResult('c1'), userMsg('插话'), toolCall('c2', 'r3'), toolResult('c2'), final('a2', 'r4'),
  ];
  const out = filterRequestMessages(m, { keepTurns: 1 });
  assert.equal(hasR(out[1]), false, 'previous completed turn stripped');
  assert.equal(hasR(out[3]), true, 'current turn first step kept');
  assert.equal(hasR(out[6]), true, 'step after interjection still in the same turn');
  assert.equal(hasR(out[8]), true, 'current turn final kept');

  // 本轮开始后中断（最后一条 assistant 带工具调用），用户追话：不开启新轮
  const aborted = [
    userMsg('u1'), toolCall('c1', 'r1'), toolResult('c1'), userMsg('追话'), toolCall('c2', 'r2'), toolResult('c2'), final('a1', 'r3'),
  ];
  const out2 = filterRequestMessages(aborted, { keepTurns: 1 });
  assert.equal(out2, aborted, 'follow-up after an aborted turn stays in the same round: all reasoning kept');

  // 正常答完后，新用户消息才算新轮
  const normal = [userMsg('u1'), final('a1', 'r1'), userMsg('u2'), final('a2', 'r2')];
  const out3 = filterRequestMessages(normal, { keepTurns: 1 });
  assert.equal(hasR(out3[1]), false, 'completed previous turn stripped');
  assert.equal(hasR(out3[3]), true, 'new turn kept');

  // 连续两条用户消息（模型还没回）算同一轮
  const burst = [userMsg('u1'), userMsg('补充'), toolCall('c1', 'r1'), toolResult('c1'), final('a1', 'r2')];
  const out4 = filterRequestMessages(burst, { keepTurns: 1 });
  assert.equal(out4, burst, 'consecutive user messages before any reply stay in one turn');
});

await test('explicit isNewRound overrides the message-sequence heuristic', () => {
  const final = (text, r) => ({ role: 'assistant', content: [{ type: 'reasoning', text: r }, { type: 'text', text }] });
  const hasR = (m) => m.content.some((b) => b.type === 'reasoning');
  const messages = [
    { ...userMsg('u1'), id: 'u1' },
    { ...final('a1', 'r1'), id: 'a1' }, // 无工具调用：启发式会以为轮已结束
    { ...userMsg('插话'), id: 'u2' },
    { ...final('a2', 'r2'), id: 'a2' },
  ];
  const viaHeuristic = filterRequestMessages(messages, { keepTurns: 1 });
  assert.equal(hasR(viaHeuristic[1]), false, 'without an authoritative source the heuristic treats the interjection as a new turn');
  const isNewRound = (m) => (m.id === 'u1' ? true : m.id === 'u2' ? false : undefined);
  const authoritative = filterRequestMessages(messages, { keepTurns: 1, isNewRound });
  assert.equal(authoritative, messages, 'authoritative boundary keeps the whole interjected round');
});

await test('filterGenerateOptions prefers host round starts over the heuristic', () => {
  const hasR = (m) => m.content.some((b) => b.type === 'reasoning');
  const messages = [
    { ...userMsg('u1'), id: 'u1' },
    { role: 'assistant', id: 'a1', content: [{ type: 'reasoning', text: 'r1' }, { type: 'text', text: 'a1' }] },
    { ...userMsg('插话'), id: 'u2' },
    { role: 'assistant', id: 'a2', content: [{ type: 'reasoning', text: 'r2' }, { type: 'text', text: 'a2' }] },
  ];
  const cfg = { reasoningOffloadEnabled: true, reasoningOffloadKeepTurns: 1 };
  const options = { provider: 'p', model: 'm', sessionId: 's1', messages };
  const tools = makeHostTools();
  tools.getRoundStarts = (sid) => (sid === 's1' ? { seen: true, starts: new Set(['u1']), users: new Set(['u1', 'u2']) } : null);
  const filtered = filterGenerateOptions(options, cfg, tools);
  assert.equal(hasR(filtered.messages[1]), true, 'same-round reasoning kept with host starts');
  assert.equal(hasR(filtered.messages[3]), true);
  const tools2 = makeHostTools();
  tools2.getRoundStarts = () => null;
  const fallback = filterGenerateOptions(options, cfg, tools2);
  assert.equal(hasR(fallback.messages[1]), false, 'without host starts it falls back to the heuristic');
});

const failed = results.filter((r) => !r.pass);
console.log(JSON.stringify({ passed: results.length - failed.length, failed: failed.length, results }, null, 2));
process.exit(failed.length ? 1 : 0);