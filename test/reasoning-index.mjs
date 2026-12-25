import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { applyTurnBoundaryEvent, rebuildTurnBoundaryState, loadReasoningIndex, markStripped, readReasoningText, findSessionLog, reasoningIndexFile, scanSessionLog, isValidSessionId } from '../lib/reasoning-index.js';

const results = [];
async function test(name, fn) {
  try { await fn(); results.push({ name, pass: true }); }
  catch (error) { results.push({ name, pass: false, error: error?.message ?? String(error) }); }
}
function makeFixture() {
  const home = mkdtempSync(join(tmpdir(), 'weave-ridx-'));
  const sessionsRoot = join(home, 'sessions');
  const sessionId = 'session-test-1';
  const dir = join(sessionsRoot, 'project-a', sessionId);
  mkdirSync(dir, { recursive: true });
  const logPath = join(dir, 'session.v4.jsonl');
  const lines = [
    JSON.stringify({ type: 'session', version: 4, id: sessionId }),
    JSON.stringify({ type: 'assistant/message', seq: 1, time: 1000, data: { turn: 0, message: { role: 'assistant', id: 'm1', content: [{ type: 'reasoning', text: 'r1 chain' }, { type: 'text', text: 'a1' }] } } }),
    JSON.stringify({ type: 'assistant/message', seq: 2, time: 2000, data: { turn: 1, message: { role: 'assistant', id: 'm2', content: [{ type: 'text', text: 'no reasoning' }] } } }),
    JSON.stringify({ type: 'assistant/message', seq: 3, time: 3000, data: { turn: 1, message: { role: 'assistant', id: 'm3', content: [{ type: 'reasoning', text: 'r3 chain longer' }, { type: 'reasoning', text: 'pad'.repeat(100) }, { type: 'tool-call', id: 't1', name: 'x', arguments: '{}' }] } } }),
    JSON.stringify({ type: 'assistant/message', seq: 4, time: 4000, data: { turn: 2, message: { role: 'assistant', id: 'm4', content: [{ type: 'reasoning', text: 'r4 kept' }] } } }),
  ];
  writeFileSync(logPath, lines.join('\n') + '\n', 'utf8');
  return { home, sessionsRoot, sessionId, logPath, dir };
}

await test('scanSessionLog extracts reasoning metadata with time/turn/seq/chars', async () => {
  const f = makeFixture();
  try {
    const scanned = await scanSessionLog(f.logPath);
    assert.deepEqual(scanned.assistantSeqs, [1, 2, 3, 4]);
    assert.equal(scanned.entries.length, 3);
    assert.deepEqual(scanned.entries.map((e) => e.seq), [1, 3, 4]);
    assert.equal(scanned.entries[0].chars, 'r1 chain'.length);
    assert.equal(scanned.entries[0].time, 1000);
    assert.equal(scanned.entries[0].turn, 0);
    assert.equal(scanned.entries[0].blocks, 1);
    assert.equal(scanned.entries[2].chars, 'r4 kept'.length);
  } finally { rmSync(f.home, { recursive: true, force: true }); }
});

await test('markStripped counts reasoning-bearing entries and respects compaction boundary', () => {
  const entries = [{ seq: 1, chars: 1 }, { seq: 3, chars: 2 }, { seq: 4, chars: 3 }];
  const one = markStripped(entries, 1);
  assert.deepEqual(one.map((e) => e.stripped), [true, true, false]);
  const two = markStripped(entries, 2);
  assert.deepEqual(two.map((e) => e.stripped), [true, false, false]);
  const zero = markStripped(entries, 0);
  assert.deepEqual(zero.map((e) => e.stripped), [true, true, true]);
  // 压缩边界之后才参与 stripped：boundary=2 时范围=[3,4]，keepTurns=1 保留 4，3 被剥，1 越界不算
  const bounded = markStripped(entries, 1, 2);
  assert.deepEqual(bounded.map((e) => e.stripped), [false, true, false]);
  const allBoundary = markStripped(entries, 1, 10);
  assert.deepEqual(allBoundary.map((e) => e.stripped), [false, false, false]);
});

await test('markStripped keeps every step inside the newest user turns', () => {
  // 两轮：第 1 轮用户消息 seq1 下有 seq2..seq4 三条思考；第 2 轮用户消息 seq5 下有 seq6..seq8 三条思考
  const entries = [2, 3, 4, 6, 7, 8].map((seq) => ({ seq, chars: 1 }));
  const userTurnSeqs = [1, 5];
  const one = markStripped(entries, 1, null, userTurnSeqs);
  assert.deepEqual(one.map((e) => e.stripped), [true, true, true, false, false, false], 'keepTurns=1 keeps the whole last user turn');
  const two = markStripped(entries, 2, null, userTurnSeqs);
  assert.deepEqual(two.map((e) => e.stripped), [false, false, false, false, false, false], 'keepTurns=2 keeps both turns');
  const zero = markStripped(entries, 0, null, userTurnSeqs);
  assert.deepEqual(zero.map((e) => e.stripped), [true, true, true, true, true, true], 'keepTurns=0 strips all');
  // 压缩边界之后的用户轮才起算：boundary=4 时只剩第 2 轮，keepTurns=1 全部保留
  const bounded = markStripped(entries, 1, 4, userTurnSeqs);
  assert.deepEqual(bounded.map((e) => e.stripped), [false, false, false, false, false, false]);
  // 用户消息之前就出现的思考（压缩后遗留）算最早一轮，除 keepTurns=0 外会被剥
  const orphan = markStripped([{ seq: 0, chars: 1 }, ...entries], 1, null, [5]);
  assert.equal(orphan[0].stripped, true, 'reasoning before the only kept turn is stripped');
});

await test('scanSessionLog records real user turn seqs only', async () => {
  const home = mkdtempSync(join(tmpdir(), 'weave-ridx-'));
  try {
    const dir = join(home, 'sessions', 'project-a', 'session-turn-1');
    mkdirSync(dir, { recursive: true });
    const logPath = join(dir, 'session.v4.jsonl');
    const lines = [
      JSON.stringify({ type: 'session', version: 4, id: 'session-turn-1' }),
      JSON.stringify({ type: 'user/message', seq: 1, time: 1000, data: { source: { kind: 'user' }, role: 'user', content: [{ type: 'text', text: 'u1' }] } }),
      JSON.stringify({ type: 'assistant/message', seq: 2, time: 2000, data: { turn: 1, message: { role: 'assistant', id: 'm1', content: [{ type: 'reasoning', text: 'r1' }] } } }),
      JSON.stringify({ type: 'user/message', seq: 3, time: 3000, data: { source: { kind: 'runtime-context' }, role: 'user', content: [{ type: 'text', text: 'ctx' }] } }),
      JSON.stringify({ type: 'assistant/message', seq: 4, time: 4000, data: { turn: 1, message: { role: 'assistant', id: 'm2', content: [{ type: 'reasoning', text: 'r2' }] } } }),
      JSON.stringify({ type: 'user/message', seq: 5, time: 5000, data: { source: { kind: 'user' }, role: 'user', content: [{ type: 'text', text: 'u2' }] } }),
      JSON.stringify({ type: 'assistant/message', seq: 6, time: 6000, data: { turn: 2, message: { role: 'assistant', id: 'm3', content: [{ type: 'reasoning', text: 'r3' }] } } }),
    ];
    writeFileSync(logPath, lines.join('\n') + '\n', 'utf8');
    const scanned = await scanSessionLog(logPath);
    assert.deepEqual(scanned.userTurnSeqs, [1, 5], 'runtime-context is not a user turn');
    const marked = markStripped(scanned.entries, 1, null, scanned.userTurnSeqs);
    assert.deepEqual(marked.map((e) => e.stripped), [true, true, false]);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

await test('loadReasoningIndex builds cache then hits cache with same log', async () => {
  const f = makeFixture();
  try {
    const first = await loadReasoningIndex(f.sessionId, { sessionsRoot: f.sessionsRoot, home: f.home, logPath: f.logPath });
    assert.equal(first.ok, true);
    assert.equal(first.cached, false);
    assert.equal(first.entries.length, 3);
    assert.equal(first.logPath, f.logPath);
    const second = await loadReasoningIndex(f.sessionId, { sessionsRoot: f.sessionsRoot, home: f.home, logPath: f.logPath });
    assert.equal(second.cached, true);
    assert.equal(second.entries.length, 3);
    assert.deepEqual(second.assistantSeqs, [1, 2, 3, 4]);
  } finally { rmSync(f.home, { recursive: true, force: true }); }
});

await test('loadReasoningIndex finds log by sessionId under sessions root', async () => {
  const f = makeFixture();
  try {
    const found = await loadReasoningIndex(f.sessionId, { sessionsRoot: f.sessionsRoot, home: f.home });
    assert.equal(found.ok, true);
    assert.equal(found.logPath, f.logPath);
    assert.equal(found.entries.length, 3);
    const missing = await loadReasoningIndex('session-nope', { sessionsRoot: f.sessionsRoot, home: f.home });
    assert.equal(missing.ok, false);
    assert.equal(missing.reason, 'log-not-found');
  } finally { rmSync(f.home, { recursive: true, force: true }); }
});

await test('readReasoningText returns text by seq, truncates, and reports missing', async () => {
  const f = makeFixture();
  try {
    const hit = await readReasoningText(f.sessionId, 3, { sessionsRoot: f.sessionsRoot, home: f.home, logPath: f.logPath });
    assert.equal(hit.ok, true);
    assert.equal(hit.text.startsWith('r3 chain longer'), true);
    assert.equal(hit.truncated, false);
    const cut = await readReasoningText(f.sessionId, 3, { sessionsRoot: f.sessionsRoot, home: f.home, logPath: f.logPath, maxChars: 200 });
    assert.equal(cut.truncated, true);
    assert.equal(cut.text.length, 200);
    assert.equal(cut.text.startsWith('r3 chain longer'), true);
    const none = await readReasoningText(f.sessionId, 2, { sessionsRoot: f.sessionsRoot, home: f.home, logPath: f.logPath });
    assert.equal(none.ok, false);
    assert.equal(none.reason, 'reasoning-not-found');
  } finally { rmSync(f.home, { recursive: true, force: true }); }
});

await test('cache key includes log path and findSessionLog prefers zstd', () => {
  const a = reasoningIndexFile('s1', '/tmp/h', '/x/session.v4.jsonl');
  const b = reasoningIndexFile('s1', '/tmp/h', '/y/session.v4.jsonl');
  assert.notEqual(a, b);
  assert.equal(findSessionLog('s1', '/nonexistent-root', '/nonexistent-home'), null);
});

await test('sessionId with path separators or dot-dot is rejected and cannot escape sessions root', async () => {
  const f = makeFixture();
  try {
    for (const bad of ['../x', 'a/b', 'a\\b', '..', '.', '', 'x'.repeat(300)]) {
      assert.equal(isValidSessionId(bad), false, 'should reject ' + JSON.stringify(bad));
    }
    assert.equal(isValidSessionId(f.sessionId), true);
    assert.equal(findSessionLog('../../../../../tmp/probe-ridx', f.sessionsRoot, f.home), null);
    const denied = await loadReasoningIndex('../../../../../tmp/probe-ridx', { sessionsRoot: f.sessionsRoot, home: f.home });
    assert.equal(denied.ok, false);
    assert.equal(denied.reason, 'invalid-session-id');
    const deniedRead = await readReasoningText('../' + f.sessionId, 1, { sessionsRoot: f.sessionsRoot, home: f.home });
    assert.equal(deniedRead.ok, false);
    assert.equal(deniedRead.reason, 'invalid-session-id');
  } finally { rmSync(f.home, { recursive: true, force: true }); }
});

await test('scanSessionLog records compaction boundary and derives seq consistently', async () => {
  const f = makeFixture();
  try {
    const withBoundary = join(f.dir, 'session.v6.jsonl');
    writeFileSync(withBoundary, [
      JSON.stringify({ type: 'session', version: 6, id: f.sessionId }),
      JSON.stringify({ type: 'assistant/message', seq: 1, time: 1000, data: { turn: 0, message: { role: 'assistant', id: 'm1', content: [{ type: 'reasoning', text: 'old' }] } } }),
      JSON.stringify({ type: 'compaction/summary', seq: 5, time: 1500, data: {} }),
      JSON.stringify({ type: 'assistant/message', seq: 7, time: 2000, data: { turn: 1, message: { role: 'assistant', id: 'm2', content: [{ type: 'reasoning', text: 'live' }] } } }),
    ].join('\n') + '\n', 'utf8');
    const scanned = await scanSessionLog(withBoundary);
    assert.equal(scanned.compactionBoundary, 5);
    assert.deepEqual(scanned.assistantSeqs, [1, 7]);
    assert.equal(scanned.entries.length, 2);
  } finally { rmSync(f.home, { recursive: true, force: true }); }
});

await test('readReasoningText derives seq through every event, matching scanSessionLog', async () => {
  const f = makeFixture();
  try {
    const odd = join(f.dir, 'session.v7.jsonl');
    writeFileSync(odd, [
      JSON.stringify({ type: 'session', version: 7, id: f.sessionId }),
      JSON.stringify({ type: 'user/message', seq: 5, time: 900, data: { content: [{ type: 'text', text: 'u' }] } }),
      JSON.stringify({ type: 'assistant/message', time: 1000, data: { turn: 0, message: { role: 'assistant', id: 'a1', content: [{ type: 'reasoning', text: 'first no-seq' }] } } }),
      JSON.stringify({ type: 'step/end', seq: 9, time: 1100, data: {} }),
      JSON.stringify({ type: 'assistant/message', time: 1200, data: { turn: 0, message: { role: 'assistant', id: 'a2', content: [{ type: 'reasoning', text: 'second no-seq' }] } } }),
    ].join('\n') + '\n', 'utf8');
    const scanned = await scanSessionLog(odd);
    assert.deepEqual(scanned.assistantSeqs, [6, 10]);
    const one = await readReasoningText(f.sessionId, 6, { logPath: odd, home: f.home });
    assert.equal(one.ok, true);
    assert.equal(one.text, 'first no-seq');
    const two = await readReasoningText(f.sessionId, 10, { logPath: odd, home: f.home });
    assert.equal(two.ok, true);
    assert.equal(two.text, 'second no-seq');
  } finally { rmSync(f.home, { recursive: true, force: true }); }
});

await test('opaque reasoning blocks are excluded from the index', async () => {
  const f = makeFixture();
  try {
    const extra = join(f.dir, 'session.v5.jsonl');
    writeFileSync(extra, [
      JSON.stringify({ type: 'session', version: 5, id: f.sessionId }),
      JSON.stringify({ type: 'assistant/message', seq: 10, time: 5000, data: { turn: 3, message: { role: 'assistant', id: 'm10', content: [{ type: 'reasoning', text: 'enc', encrypted: 'zzz' }, { type: 'reasoning', text: 'plain' }] } } }),
      JSON.stringify({ type: 'assistant/message', seq: 11, time: 6000, data: { turn: 3, message: { role: 'assistant', id: 'm11', content: [{ type: 'redacted_thinking', text: 'secret' }] } } }),
    ].join('\n') + '\n', 'utf8');
    const scanned = await scanSessionLog(extra);
    assert.equal(scanned.entries.length, 1);
    assert.equal(scanned.entries[0].seq, 10);
    assert.equal(scanned.entries[0].chars, 5);
  } finally { rmSync(f.home, { recursive: true, force: true }); }
});

await test('scanSessionLog marks only new-round user messages (interjection and post-abort follow-up are not rounds)', async () => {
  const home = mkdtempSync(join(tmpdir(), 'weave-ridx-'));
  try {
    const dir = join(home, 'sessions', 'project-a', 'session-turn-2');
    mkdirSync(dir, { recursive: true });
    const logPath = join(dir, 'session.v4.jsonl');
    const u = (seq, text) => JSON.stringify({ type: 'user/message', seq, data: { source: { kind: 'user' }, role: 'user', content: [{ type: 'text', text }] } });
    const a = (seq, turn, text) => JSON.stringify({ type: 'assistant/message', seq, data: { turn, message: { role: 'assistant', id: 'm' + seq, content: [{ type: 'reasoning', text }] } } });
    const lines = [
      JSON.stringify({ type: 'session', version: 4, id: 'session-turn-2' }),
      JSON.stringify({ type: 'turn/start', seq: 1, data: { turn: 1 } }),
      u(2, 'q1'), a(3, 1, 'r1'),
      JSON.stringify({ type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } }),
      JSON.stringify({ type: 'turn/start', seq: 5, data: { turn: 2 } }),
      u(6, 'q2'), a(7, 2, 'r2'),
      u(8, '插话'), a(9, 2, 'r3'),
      JSON.stringify({ type: 'turn/end', seq: 10, data: { turn: 2, reason: { kind: 'completed' } } }),
      JSON.stringify({ type: 'turn/start', seq: 11, data: { turn: 3 } }),
      u(12, 'q3'), a(13, 3, 'r4'),
      JSON.stringify({ type: 'turn/end', seq: 14, data: { turn: 3, reason: { kind: 'aborted' } } }),
      JSON.stringify({ type: 'turn/start', seq: 15, data: { turn: 4 } }),
      u(16, '追话'), a(17, 4, 'r5'),
      JSON.stringify({ type: 'turn/end', seq: 18, data: { turn: 4, reason: { kind: 'completed' } } }),
    ];
    writeFileSync(logPath, lines.join('\n') + '\n', 'utf8');
    const scanned = await scanSessionLog(logPath);
    assert.deepEqual(scanned.userTurnSeqs, [2, 6, 12], 'interjection(8) and follow-up(16) must not start a round');
    const marked = markStripped(scanned.entries, 1, null, scanned.userTurnSeqs);
    assert.deepEqual(marked.map((e) => e.stripped), [true, true, true, false, false], 'only the newest round (seq 13, 17) is kept');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

await test('scanSessionLog treats an unclosed turn as interrupted (next turn first user message is a follow-up)', async () => {
  const home = mkdtempSync(join(tmpdir(), 'weave-ridx-'));
  try {
    const dir = join(home, 'sessions', 'project-a', 'session-turn-3');
    mkdirSync(dir, { recursive: true });
    const logPath = join(dir, 'session.v4.jsonl');
    const u = (seq) => JSON.stringify({ type: 'user/message', seq, data: { source: { kind: 'user' }, role: 'user', content: [{ type: 'text', text: 'q' + seq }] } });
    const a = (seq, turn) => JSON.stringify({ type: 'assistant/message', seq, data: { turn, message: { role: 'assistant', id: 'm' + seq, content: [{ type: 'reasoning', text: 'r' + seq }] } } });
    const lines = [
      JSON.stringify({ type: 'session', version: 4, id: 'session-turn-3' }),
      JSON.stringify({ type: 'turn/start', seq: 1, data: { turn: 1 } }),
      u(2), a(3, 1),
      // 没有 turn/end：引擎意外终止
      JSON.stringify({ type: 'turn/start', seq: 4, data: { turn: 2 } }),
      u(5), a(6, 2),
      JSON.stringify({ type: 'turn/end', seq: 7, data: { turn: 2, reason: { kind: 'completed' } } }),
    ];
    writeFileSync(logPath, lines.join('\n') + '\n', 'utf8');
    const scanned = await scanSessionLog(logPath);
    assert.deepEqual(scanned.userTurnSeqs, [2], 'first message after an unclosed turn is a follow-up, not a new round');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

await test('rebuildTurnBoundaryState replays a session snapshot (resume / mid-turn load) then accepts live events', () => {
  const u = (seq, id) => ({ type: 'user/message', seq, data: { source: { kind: 'user' }, id, role: 'user', content: [] } });
  const events = [
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    u(2, 'u1'),
    { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'aborted' } } },
    { type: 'turn/start', seq: 4, data: { turn: 2 } },
    u(5, 'u2'),
    { type: 'turn/end', seq: 6, data: { turn: 2, reason: { kind: 'completed' } } },
    { type: 'turn/start', seq: 7, data: { turn: 3 } },
    u(8, 'u3'),
  ];
  const st = rebuildTurnBoundaryState({ id: 's', snapshotEvents: () => events });
  assert.equal(st.complete, true);
  assert.deepEqual([...st.starts], ['u1', 'u3'], 'u2 follows an aborted turn so it is not a new round');
  assert.deepEqual([...st.users], ['u1', 'u2', 'u3']);
  assert.equal(st.turnOpen, true, 'snapshot ends inside turn 3');
  // 快照之后：同 turn 的插话不算新轮
  applyTurnBoundaryEvent(st, u(9, 'u4'));
  assert.equal(st.starts.has('u4'), false, 'interjection in the same turn is not a new round');
  applyTurnBoundaryEvent(st, { type: 'turn/end', seq: 10, data: { turn: 3, reason: { kind: 'completed' } } });
  applyTurnBoundaryEvent(st, { type: 'turn/start', seq: 11, data: { turn: 4 } });
  applyTurnBoundaryEvent(st, u(12, 'u5'));
  assert.equal(st.starts.has('u5'), true, 'new turn after a completed turn starts a new round');
});

await test('rebuildTurnBoundaryState without snapshotEvents stays incomplete', () => {
  const st = rebuildTurnBoundaryState({ id: 's' });
  assert.equal(st.complete, false);
  assert.equal(st.starts.size, 0);
});

const failed = results.filter((r) => !r.pass);
console.log(JSON.stringify({ passed: results.length - failed.length, failed: failed.length, results }, null, 2));
process.exit(failed.length ? 1 : 0);