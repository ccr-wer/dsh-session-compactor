/**
 * Activation smoke tests for the bundle entry: the plugin must attach through the
 * documented `ctx.inject` form, tolerate a context without `inject`, and undo its
 * prototype patch on teardown.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { apply, inject } from '../index.js';

class Base {
  async summarize(input) {
    return { summary: [{ type: 'text', text: 'base' }], rawOutput: [], llmStreamCall: true, provider: 'p', model: 'm' };
  }
}

function fakeCtx({ via = 'inject', contextWindow = 1_048_576 } = {}) {
  const logs = [];
  const ctx = {
    llm: { resolveModelInfo: async () => ({ context: { contextWindow }, defaultMaxTokens: 256_000 }) },
    tokenMeter: {},
    logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
    get: (name) => (name === 'compaction' ? ctx.compaction : undefined),
  };
  ctx.compaction = new (class extends Base {})();
  ctx.compaction.config = { summarizationProvider: 'p', summarizationModel: 'm', maxTokens: 65_536, modelPolicies: [] };
  if (via === 'inject') {
    ctx.inject = (deps, factory) => factory({ compaction: ctx.compaction });
  }
  ctx.effect = (fn) => fn();
  ctx.logs = logs;
  return ctx;
}

const bigRegion = () => ({
  messages: Array.from({ length: 20 }, () => ({ role: 'user', content: [{ type: 'text', text: 'x'.repeat(200_000) }] })),
});
const agent = {
  options: {},
  session: { id: 's', requestHeader: () => ({ config: { provider: 'p', model: 'm' } }), toolHistory: () => [] },
};

test('injects the services it reads', () => {
  assert.deepEqual(inject, ['compaction', 'llm', 'tokenMeter']);
});

test('attaches through ctx.inject and segments an oversized region', async () => {
  const ctx = fakeCtx();
  const dispose = apply(ctx, { summarizationProvider: 'deepseek-account', summarizationModel: 'deepseek-flash', probeLog: false });
  await ctx.compaction.summarize(bigRegion(), agent);
  assert.match(ctx.logs.join('\n'), /segmented summarization enabled on /);
  assert.ok(ctx.logs.join('\n').includes('summarizing in'));
  assert.equal(typeof dispose, 'function');
  dispose();
});

test('attaches through ctx.get when the service is already present', async () => {
  const ctx = fakeCtx({ via: 'get' });
  apply(ctx, { probeLog: false });
  assert.match(ctx.logs.join('\n'), /ctx\.get/);
});

test('a missing context window leaves the shipped single call in place', async () => {
  const ctx = fakeCtx({ contextWindow: Number.NaN });
  apply(ctx, { probeLog: false });
  const result = await ctx.compaction.summarize(bigRegion(), agent);
  assert.equal(result.summary[0].text, 'base');
  assert.match(ctx.logs.join('\n'), /declares no contextWindow/);
});

test('teardown restores the original hook', async () => {
  const ctx = fakeCtx();
  const dispose = apply(ctx, { probeLog: false });
  dispose();
  const result = await ctx.compaction.summarize(bigRegion(), agent);
  assert.equal(result.summary[0].text, 'base');
});

test('activating twice does not double-count segments', async () => {
  const ctx = fakeCtx();
  apply(ctx, { probeLog: false });
  apply(ctx, { probeLog: false });
  const before = ctx.logs.length;
  await ctx.compaction.summarize(bigRegion(), agent);
  assert.equal(ctx.logs.slice(before).filter((line) => line.includes('summarizing in')).length, 1);
});

/**
 * The desktop shape measured on this machine: the root fiber has no `compaction`
 * (its `ctx.inject` waiter never fires and `ctx.get('compaction')` is undefined),
 * the engine lives in the agent's own scope, and that scope throws
 * `cannot get property "compaction" without inject` on bare property access.
 */
function desktopCtx({ engineThrowsOnInject = false, existingAgents = false } = {}) {
  const logs = [];
  const listeners = new Map();
  const engineCtx = {
    llm: { resolveModelInfo: async () => ({ context: { contextWindow: 1_048_576 }, defaultMaxTokens: 256_000 }) },
    tokenMeter: {},
    logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
  };
  const engine = new (class extends Base {})();
  engine.ctx = engineCtx;
  engine.config = { summarizationProvider: 'p', summarizationModel: 'm', maxTokens: 65_536, modelPolicies: [] };
  const agentScope = {
    inject: (deps, factory) => {
      if (engineThrowsOnInject) throw new Error('agent scope inject unavailable');
      if (deps.includes('compaction')) factory({ compaction: engine });
    },
  };
  Object.defineProperty(agentScope, 'compaction', {
    get() { throw new Error('cannot get property "compaction" without inject'); },
  });
  const ctx = {
    logger: engineCtx.logger,
    inject: () => {},
    get: (name) => (existingAgents && name === 'agents' ? { list: () => [{ ctx: agentScope }] } : undefined),
    effect: (fn) => fn(),
    on: (event, cb) => listeners.set(event, cb),
  };
  return { ctx, logs, engine, emit: (event, payload) => listeners.get(event)?.(payload), agentScope };
}

test('the desktop agent scope delivers the engine the root fiber never sees', async () => {
  const { ctx, logs, engine, emit, agentScope } = desktopCtx();
  apply(ctx, { probeLog: false });
  assert.ok(!logs.some((line) => line.includes('enabled on')), '根作用域不该挂上任何东西');
  emit('agent/created', { agent: { ...agent, ctx: agentScope } });
  assert.ok(logs.some((line) => line.includes('enabled on')), 'agent 作用域应该挂上');
  await engine.summarize(bigRegion(), agent);
  assert.ok(logs.some((line) => line.includes('summarizing in')), '装上的装饰真的把区域拆了段');
});

test('a pre-existing agent is picked up during activation', async () => {
  const { ctx, logs, engine } = desktopCtx({ existingAgents: true });
  apply(ctx, { probeLog: false });
  assert.ok(logs.some((line) => line.includes('enabled on')));
  await engine.summarize(bigRegion(), agent);
  assert.ok(logs.some((line) => line.includes('summarizing in')));
});

test('a hostile agent scope cannot break agent creation', () => {
  const { ctx, emit } = desktopCtx({ engineThrowsOnInject: true });
  apply(ctx, { probeLog: false });
  emit('agent/created', { agent: { ctx: throwingAgentScope() } });
});

function throwingAgentScope() {
  const scope = {
    inject: () => { throw new Error('cannot get property "compaction" without inject'); },
    get: () => { throw new Error('cannot get property "compaction" without inject'); },
  };
  Object.defineProperty(scope, 'compaction', {
    get() { throw new Error('cannot get property "compaction" without inject'); },
  });
  return scope;
}

/**
 * The measured desktop topology: `compaction` lives inside the compaction-basic
 * loader entry's isolate compartment, so no waiters on the root or agent scope
 * ever fire. The loader service is visible tree-wide and every entry exposes its
 * own ctx, which shares the provider's compartment key.
 */
test('the loader entry tree hands over the engine its compartments hide', async () => {
  const logs = [];
  const engine = new (class extends Base {})();
  engine.ctx = {
    llm: { resolveModelInfo: async () => ({ context: { contextWindow: 1_048_576 }, defaultMaxTokens: 256_000 }) },
    tokenMeter: {},
    logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
  };
  engine.config = { summarizationProvider: 'p', summarizationModel: 'm', maxTokens: 65_536, modelPolicies: [] };
  const entryCtx = { fiber: { provisions: [{ name: 'compaction', value: engine }] } };
  const loader = {
    store: {
      'compaction-basic': {
        options: { id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic' },
        ctx: entryCtx,
      },
    },
  };
  const ctx = {
    logger: engine.ctx.logger,
    inject: () => {},
    get: (name) => (name === 'loader' ? loader : undefined),
    effect: (fn) => fn(),
    on: () => {},
  };
  apply(ctx, { probeLog: false });
  assert.ok(logs.some((line) => line.includes('enabled on')), 'loader entry 的 fiber provisions 应该交出引擎');
  await engine.summarize(bigRegion(), agent);
  assert.ok(logs.some((line) => line.includes('summarizing in')), '装上的装饰真的把区域拆了段');
});

test('the reflect registry store hands over the engine without any visibility walk', async () => {
  const logs = [];
  const engine = new (class extends Base {})();
  engine.ctx = {
    llm: { resolveModelInfo: async () => ({ context: { contextWindow: 1_048_576 }, defaultMaxTokens: 256_000 }) },
    tokenMeter: {},
    logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
  };
  engine.config = { summarizationProvider: 'p', summarizationModel: 'm', maxTokens: 65_536, modelPolicies: [] };
  const ctx = {
    logger: engine.ctx.logger,
    inject: () => {},
    get: () => undefined,
    effect: (fn) => fn(),
    on: () => {},
    reflect: { store: { [Symbol('compaction')]: { name: 'compaction', value: engine, ctx: engine.ctx } } },
  };
  apply(ctx, { probeLog: false });
  assert.ok(logs.some((line) => line.includes('enabled on')), 'reflect.store 的 impl 记录应该交出引擎');
  await engine.summarize(bigRegion(), agent);
  assert.ok(logs.some((line) => line.includes('summarizing in')), '装上的装饰真的把区域拆了段');
});

test('probeLog false keeps the plugin directory clean', async () => {
  const { existsSync, renameSync } = await import('node:fs');
  const file = new URL('../activation.log', import.meta.url);
  // 真实运行时日志只暂存、不删除：本测试要断言的是「不新建」，不是「清场」。
  const stash = new URL(`../activation.log.${process.pid}.test-stash`, import.meta.url);
  const had = existsSync(file);
  if (had) renameSync(file, stash);
  try {
    const ctx = fakeCtx();
    apply(ctx, { probeLog: false });
    await ctx.compaction.summarize(bigRegion(), agent);
    assert.equal(existsSync(file), false);
  } finally {
    if (had) renameSync(stash, file);
  }
});
