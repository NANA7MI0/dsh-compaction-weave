import assert from 'node:assert/strict';
import { internals } from '../lib/context-truth.js';

const { readOccupancy, settleOccupancyReading, resolveOptions, shouldEmitOccupancy } = internals;

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, pass: true });
  } catch (error) {
    results.push({ name, pass: false, error: error?.message ?? String(error), stack: error?.stack });
  }
}

function projectionsCtx(state) {
  return {
    get(key) {
      if (key !== 'sessionProjections') return undefined;
      return { stateOf(session, name) { return name === 'contextPressure' ? state : undefined; } };
    },
  };
}

function sessionWith({ requestContext } = {}) {
  const session = {
    requestHeader: () => ({ config: { maxTokens: 8192 } }),
  };
  if (requestContext !== undefined) session.requestContext = () => requestContext;
  return session;
}

const options = resolveOptions({});

await test('projectedTokens is reproduced from the folded host state', () => {
  // wire.view: max(0, pressureTokens + surfaceTokens - sampledSurfaceTokens)
  const ctx = projectionsCtx({ pressureTokens: 50000, surfaceTokens: 80000, sampledSurfaceTokens: 29000, contextWindow: 1000000 });
  const meter = { measure: () => ({ totalTokens: 50000 }) };
  const reading = readOccupancy(ctx, sessionWith({ requestContext: { contextWindow: 1000000 } }), options, () => meter);
  assert.equal(reading.used, 101000);
  assert.equal(reading.window, 1000000);
  assert.equal(reading.source, 'projection');
});

await test('pressureTokens is the fallback when the projection has no sample', () => {
  const ctx = projectionsCtx({ pressureTokens: 700000, surfaceTokens: 80000, contextWindow: 1000000 });
  const meter = { measure: () => ({ totalTokens: 50000 }) };
  const reading = readOccupancy(ctx, sessionWith({ requestContext: { contextWindow: 1000000 } }), options, () => meter);
  assert.equal(reading.used, 700000);
});

await test('meter measures when the projection carries no figure', () => {
  const ctx = projectionsCtx({ contextWindow: 1000000 });
  const meter = { measure: () => ({ totalTokens: 42000 }) };
  const reading = readOccupancy(ctx, sessionWith({ requestContext: { contextWindow: 1000000 } }), options, () => meter);
  assert.equal(reading.used, 42000);
  assert.equal(reading.source, 'meter');
});

await test('requestContext supplies the window when the projection has none', () => {
  const ctx = projectionsCtx({ pressureTokens: 101000 });
  const meter = { measure: () => ({ totalTokens: 50000 }) };
  const reading = readOccupancy(ctx, sessionWith({ requestContext: { contextWindow: 1000000 } }), options, () => meter);
  assert.equal(reading.used, 101000);
  assert.equal(reading.window, 1000000);
});

await test('a throwing projection falls back to the meter', () => {
  const ctx = {
    get(key) {
      if (key !== 'sessionProjections') return undefined;
      return { stateOf() { throw new Error('projection not ready'); } };
    },
  };
  const meter = { measure: () => ({ totalTokens: 33000 }) };
  const reading = readOccupancy(ctx, sessionWith({ requestContext: { contextWindow: 1000000 } }), options, () => meter);
  assert.equal(reading.used, 33000);
});

await test('three assembly misses drop the fallback figure', () => {
  const session = sessionWith();
  const fallback = { used: 33000, window: 1000000, source: 'meter' };
  const first = settleOccupancyReading(session, fallback);
  const second = settleOccupancyReading(session, fallback);
  const third = settleOccupancyReading(session, fallback);
  assert.equal(first.used, 33000);
  assert.equal(second.used, 33000);
  assert.equal(third.used, undefined);
  assert.equal(third.source, 'unavailable');
});

await test('a projection hit clears the miss streak', () => {
  const session = sessionWith();
  const fallback = { used: 33000, window: 1000000, source: 'meter' };
  const hit = { used: 120000, window: 1000000, source: 'projection' };
  settleOccupancyReading(session, fallback);
  settleOccupancyReading(session, fallback);
  assert.equal(settleOccupancyReading(session, hit).used, 120000);
  assert.equal(settleOccupancyReading(session, fallback).used, 33000);
});

await test('quiet at or below 50%, one emit per 5% step between 50% and 75%', () => {
  const session = sessionWith();
  const step = () => ({});
  assert.equal(shouldEmitOccupancy(session, step(), 500000, 1000000), false);
  assert.equal(shouldEmitOccupancy(session, step(), 549000, 1000000), false);
  assert.equal(shouldEmitOccupancy(session, step(), 550000, 1000000), true);
  assert.equal(shouldEmitOccupancy(session, step(), 560000, 1000000), false);
  assert.equal(shouldEmitOccupancy(session, step(), 600000, 1000000), true);
  assert.equal(shouldEmitOccupancy(session, step(), 649000, 1000000), false);
  assert.equal(shouldEmitOccupancy(session, step(), 650000, 1000000), true);
  assert.equal(shouldEmitOccupancy(session, step(), 700000, 1000000), true);
});

await test('early milestones: one emit at 20% and one at 40%, then quiet below 50%', () => {
  const session = sessionWith();
  const step = () => ({});
  assert.equal(shouldEmitOccupancy(session, step(), 100000, 1000000), false);
  assert.equal(shouldEmitOccupancy(session, step(), 199000, 1000000), false);
  assert.equal(shouldEmitOccupancy(session, step(), 200000, 1000000), true);
  assert.equal(shouldEmitOccupancy(session, step(), 250000, 1000000), false);
  assert.equal(shouldEmitOccupancy(session, step(), 399000, 1000000), false);
  assert.equal(shouldEmitOccupancy(session, step(), 400000, 1000000), true);
  assert.equal(shouldEmitOccupancy(session, step(), 450000, 1000000), false);
  // 回落再升不重复提醒
  assert.equal(shouldEmitOccupancy(session, step(), 300000, 1000000), false);
  assert.equal(shouldEmitOccupancy(session, step(), 410000, 1000000), false);
});

await test('falling from above 50% into the early zone does not emit 20/40', () => {
  const session = sessionWith();
  const step = () => ({});
  assert.equal(shouldEmitOccupancy(session, step(), 600000, 1000000), true);
  assert.equal(shouldEmitOccupancy(session, step(), 800000, 1000000), true);
  assert.equal(shouldEmitOccupancy(session, step(), 350000, 1000000), false);
  assert.equal(shouldEmitOccupancy(session, step(), 310000, 1000000), false);
  assert.equal(shouldEmitOccupancy(session, step(), 410000, 1000000), true);
  assert.equal(shouldEmitOccupancy(session, step(), 450000, 1000000), false);
});

await test('at or above 75% every assembly emits', () => {
  const session = sessionWith();
  assert.equal(shouldEmitOccupancy(session, {}, 750000, 1000000), true);
  assert.equal(shouldEmitOccupancy(session, {}, 751000, 1000000), true);
  assert.equal(shouldEmitOccupancy(session, {}, 790000, 1000000), true);
});

await test('same assembly reads the same decision twice', () => {
  const session = sessionWith();
  const assembly = {};
  assert.equal(shouldEmitOccupancy(session, assembly, 600000, 1000000), true);
  assert.equal(shouldEmitOccupancy(session, assembly, 600000, 1000000), true);
  assert.equal(shouldEmitOccupancy(session, {}, 600000, 1000000), false);
});

console.log(
  JSON.stringify(
    {
      passed: results.filter((r) => r.pass).length,
      failed: results.filter((r) => !r.pass).length,
      results,
    },
    null,
    2,
  ),
);
if (results.some((r) => !r.pass)) process.exitCode = 1;
