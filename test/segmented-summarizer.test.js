/**
 * Exercises the decorated `summarize` hook against a stand-in that reproduces the
 * shipped backend's call shape, so segmentation can be verified without an agent,
 * a provider, or a session log.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { installSegmentedSummarizer } from '../lib/segmented-summarizer.js';

/** Base-class stand-in: records every input it was asked to summarize. */
class BaseEngine {
  constructor() {
    this.calls = [];
    this.config = {
      summarizationProvider: '',
      summarizationModel: '',
      maxTokens: 65_536,
      modelPolicies: [],
    };
  }

  async summarize(input, agent, signal) {
    signal?.throwIfAborted();
    this.calls.push(input);
    return {
      summary: [{ type: 'text', text: `checkpoint for ${input.messages.length} messages` }],
      rawOutput: [{ type: 'text', text: 'raw' }],
      llmStreamCall: true,
      provider: 'deepseek-account',
      model: 'deepseek-flash',
      maxTokens: 65_536,
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    };
  }
}

function harness({
  contextWindow = 1_048_576,
  config = {},
  options = {},
  header = { config: { provider: 'deepseek-account', model: 'deepseek-flash' } },
  checkpointTokens = 0,
} = {}) {
  const base = new (checkpointTokens > 0
    ? class extends BaseEngine {
      async summarize(input, agent, signal) {
        signal?.throwIfAborted();
        this.calls.push(input);
        return { summary: [{ type: 'text', text: 'x'.repeat(checkpointTokens * 4) }], provider: 'deepseek-account' };
      }
    }
    : class extends BaseEngine {})();
  Object.assign(base.config, config);
  const logs = [];
  const ctx = {
    llm: {
      resolveModelInfo: async () => ({ context: { contextWindow }, defaultMaxTokens: 256_000 }),
    },
    tokenMeter: {},
    logger: {
      info: (message) => logs.push(['info', message]),
      warn: (message) => logs.push(['warn', message]),
    },
  };
  const agent = {
    options: {},
    session: {
      id: 'session-under-test',
      requestHeader: () => header,
      toolHistory: () => [],
    },
  };
  const restore = installSegmentedSummarizer(base, ctx, options);
  return { base, ctx, agent, logs, restore };
}

const para = (tokens) => ({ type: 'text', text: 'x'.repeat(tokens * 4) });
const turns = (count, tokensEach) =>
  Array.from({ length: count }, () => ({ role: 'user', content: [para(tokensEach)] }));

test('a region that fits is delegated to the backend unchanged', async () => {
  const { base, agent } = harness();
  const input = { messages: turns(3, 1_000) };
  const result = await base.summarize(input, agent);
  assert.equal(base.calls.length, 1);
  assert.equal(base.calls[0], input);
  assert.equal(result.llmStreamCall, true);
  assert.deepEqual(result.usage, { inputTokens: 1, outputTokens: 1, totalTokens: 2 });
});

test('an oversized region is summarized segment by segment', async () => {
  const { base, agent, logs } = harness();
  const region = turns(30, 50_000);
  const result = await base.summarize({ messages: region }, agent);
  assert.ok(base.calls.length > 1, `expected segmentation, got ${base.calls.length} call`);
  assert.ok(base.calls.length < 30, `expected grouped segments, got ${base.calls.length} calls`);

  const replayed = base.calls.flatMap((call) => call.messages.filter((message) =>
    message.role === 'user'
    && (message.content[0]?.text.length ?? 0) > 40_000
    && !message.content[0].text.includes('<compacted-summary>')));
  assert.equal(replayed.length, 30, 'every region message must reach exactly one segment');
  assert.deepEqual(
    replayed.map((message) => message.content[0].text.length),
    region.map((message) => message.content[0].text.length),
    'segments must preserve region order',
  );

  for (const call of base.calls) {
    assert.ok(call.messages.at(-1).content[0].text.length > 40_000, 'each segment must end on its own region content');
  }
  assert.match(logs.map((entry) => entry[1]).join('\n'), /summarizing in \d+ segments/);

  assert.equal(result.llmStreamCall, undefined, 'a multi-call summary may not claim one stream call');
  assert.equal(result.usage, undefined, 'per-call usage cannot describe the whole run');
  assert.equal(result.provider, 'deepseek-account');
  assert.equal(result.maxTokens, 65_536);
});

test('every segment request stays inside the routed model window', async () => {
  const { base, agent } = harness();
  await base.summarize({ messages: turns(30, 50_000) }, agent);
  for (const call of base.calls) {
    const tokens = call.messages.reduce((total, message) => total + (message.content[0]?.text.length ?? 0) / 4, 0);
    assert.ok(tokens + 65_536 <= 1_048_576, `a segment would send ${tokens} tokens`);
  }
});

test('carried checkpoints are framed as a prior compaction summary', async () => {
  const { base, agent } = harness();
  await base.summarize({ messages: turns(30, 50_000) }, agent);
  const carried = base.calls.slice(1).flatMap((call) =>
    call.messages.filter((message) => message.content[0]?.text.includes('<compacted-summary>')));
  assert.ok(carried.length > 0, 'later segments must receive the consolidated checkpoint');
  assert.match(carried[0].content[0].text, /<\/compacted-summary>/);
});

test('tools are replayed on the first segment only', async () => {
  const { base, agent } = harness();
  const input = { tools: [{ name: 'bash', description: 'run a command', parameters: {} }], messages: turns(30, 50_000) };
  await base.summarize(input, agent);
  assert.deepEqual(base.calls[0].tools, input.tools);
  assert.ok(base.calls.slice(1).every((call) => call.tools === undefined));
});

test('a session with no request header summarizes against the configured model', async () => {
  const { base, agent } = harness({
    header: undefined,
    header: null,
    config: { summarizationProvider: 'deepseek-account', summarizationModel: 'deepseek-v4-flash' },
  });
  await base.summarize({ messages: turns(30, 50_000) }, agent);
  assert.ok(base.calls.length > 1, 'header-less imported sessions must still segment');
});

test('a session with no route at all falls through to the shipped path', async () => {
  const { base, logs } = harness({ header: null });
  const agent = { options: {}, session: { id: 'x', requestHeader: () => undefined, toolHistory: () => [] } };
  await base.summarize({ messages: turns(30, 50_000) }, agent);
  assert.equal(base.calls.length, 1);
  assert.deepEqual(logs, []);
});

test('a model without a declared context window falls through', async () => {
  const { base, agent, logs } = harness({ contextWindow: Number.NaN });
  await base.summarize({ messages: turns(30, 50_000) }, agent);
  assert.equal(base.calls.length, 1);
  assert.match(logs.map((entry) => entry[1]).join('\n'), /declares no contextWindow/);
});

test('a single turn group larger than the budget falls back instead of looping forever', async () => {
  const { base, agent, logs } = harness();
  await base.summarize({ messages: [{ role: 'user', content: [para(3_000_000)] }] }, agent);
  assert.equal(base.calls.length, 1);
  assert.match(logs.map((entry) => entry[1]).join('\n'), /atomic turn group/);
});

test('report mode logs the verdict and keeps the shipped behaviour', async () => {
  const { base, agent, logs } = harness({ options: { mode: 'report' } });
  await base.summarize({ messages: turns(30, 50_000) }, agent);
  assert.equal(base.calls.length, 1);
  assert.match(logs.map((entry) => entry[1]).join('\n'), /mode: report/);
});

test('cancellation is forwarded to the delegated call', async () => {
  const { base, agent } = harness();
  const controller = new AbortController();
  controller.abort(new Error('user cancelled'));
  await assert.rejects(() => base.summarize({ messages: turns(3, 1_000) }, agent, controller.signal), /user cancelled/);
  assert.equal(base.calls.length, 0);
});

test('the region is priced through the injected host meter', async () => {
  const { base, agent, ctx, logs } = harness();
  let asked = 0;
  ctx.tokenMeter.estimateMessage = (message) => {
    asked += 1;
    return (message.content?.[0]?.text.length ?? 0) > 1_000 ? 4_000_000 : 4;
  };
  const input = { messages: turns(1, 1_000) };
  await base.summarize(input, agent);
  assert.ok(asked > 0, 'the planner must ask ctx.tokenMeter rather than only its own copy');
  assert.notEqual(base.calls[0], input, 'a meter-priced overflow must take the segmented path');
  assert.match(logs.map((entry) => entry[1]).join('\n'), /4000000 tokens exceed the 983040-token budget/);
});

test('a session with no meter falls back to the local estimate', async () => {
  const { base, agent, ctx } = harness();
  delete ctx.tokenMeter;
  await base.summarize({ messages: turns(30, 50_000) }, agent);
  assert.ok(base.calls.length > 1, 'a missing tokenMeter must not disable segmentation');
});

test('the floor is two without any provider anchor', async () => {
  const { base, agent, logs } = harness();
  await base.summarize({ messages: turns(30, 50_000) }, agent);
  assert.match(logs.map((entry) => entry[1]).join('\n'), /at a 2\.00× safety factor/,
    'an unanchored heuristic must not be trusted at the chars/4 density');
});

test('a past summary tells the planner how much the heuristic under-priced this session', async () => {
  const { base, agent, logs } = harness({ options: { maxChunkTokens: 0 } });
  await base.summarize({ messages: turns(12, 100_000) }, agent);
  const floorCalls = base.calls.length;
  base.calls.length = 0;
  logs.length = 0;

  // The provider counted 3x what this session's own planner recorded for the
  // same region, which is only visible in the durable compaction/summary event.
  agent.session.log = [{
    type: 'compaction/summary',
    data: { usage: { inputTokens: 3_000_000 }, shadowedTokenCount: 1_000_000 },
  }];
  await base.summarize({ messages: turns(12, 100_000) }, agent);
  assert.match(logs.map((entry) => entry[1]).join('\n'), /3\.00× safety factor/);
  assert.ok(base.calls.length > floorCalls, `expected more segments, got ${floorCalls} → ${base.calls.length}`);
  assert.equal(base.calls.length, 4);
});

test('the empirical ratio is capped', async () => {
  const { base, agent, logs } = harness({ options: { maxSafetyFactor: 4 } });
  agent.session.log = [{
    type: 'compaction/summary',
    data: { usage: { inputTokens: 100_000_000 }, shadowedTokenCount: 1_000_000 },
  }];
  await base.summarize({ messages: turns(6, 100_000) }, agent);
  assert.match(logs.map((entry) => entry[1]).join('\n'), /at a 4\.00× safety factor/);
});

test('the pre-send guard scales the carried checkpoint by the safety factor', async () => {
  // A checkpoint far larger than the plan reserved for it. Priced with the raw
  // chars/4 heuristic it fits the window; only the measured under-pricing makes
  // the request illegal, which is exactly the request the provider rejects.
  const { base, agent } = harness({ checkpointTokens: 600_000 });
  await assert.rejects(
    () => base.summarize({ messages: turns(6, 100_000) }, agent),
    /segment 2 of \d+ would send .* refusing the request/,
  );
  assert.equal(base.calls.length, 1, 'segment 1 goes out before the oversized checkpoint is caught');
});

test('a high safety factor with a large static prefix still produces legal segments', async () => {
  const { base, agent } = harness({ options: { safetyFactor: 8, maxSafetyFactor: 8 } });
  const messages = [
    { role: 'system', content: [para(18_000)] },
    ...turns(8, 80_000),
  ];
  await base.summarize({ messages }, agent);
  assert.ok(base.calls.length > 1, `expected segmentation, got ${base.calls.length} call`);
  for (const call of base.calls) {
    const tokens = call.messages.reduce((total, message) => total + (message.content[0]?.text.length ?? 0) / 4, 0);
    assert.ok(tokens + 65_536 <= 1_048_576, `a segment would send ${tokens} tokens`);
  }
});

test('installing twice does not stack decorators', async () => {
  const { base, ctx, agent } = harness();
  const again = installSegmentedSummarizer(base, ctx, {});
  await base.summarize({ messages: turns(30, 50_000) }, agent);
  assert.ok(base.calls.length > 1);
  assert.ok(base.calls.length < 100, 'a stacked decorator would explode the call count');
  again();
});

test('restoring the hook returns the shipped single-call path', async () => {
  const { base, agent, restore } = harness();
  restore();
  await base.summarize({ messages: turns(30, 50_000) }, agent);
  assert.equal(base.calls.length, 1);
});
