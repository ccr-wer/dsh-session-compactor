import test from 'node:test';
import assert from 'node:assert/strict';
import {
  estimateBlock,
  estimateMsg,
  estimateMsgs,
  packChunks,
  planChunks,
  turnGroups,
} from '../lib/chunk-plan.js';

const text = (n) => ({ type: 'text', text: 'x'.repeat(n) });

test('prices text content at the host density heuristic', () => {
  // 1000 chars -> 250 content tokens + 4 block overhead + 4 role framing.
  assert.equal(estimateMsg({ role: 'user', content: [text(1000)] }), 258);
  assert.equal(estimateBlock(text(0)), 4);
  assert.equal(estimateMsg({ role: 'user', content: [] }), 4);
});

test('prices tool-call blocks by name and arguments, not by JSON framing', () => {
  const block = { type: 'tool-call', callId: 'call_1', name: 'read_file', arguments: '{"path":"a.txt"}' };
  const expected = Math.ceil('read_file'.length / 4) + Math.ceil('{"path":"a.txt"}'.length / 4) + 4;
  assert.equal(estimateBlock(block), expected);
});

test('prices a system message without per-block overhead', () => {
  assert.equal(estimateMsg({ role: 'system', content: [text(800)] }), 204);
});

test('a turn group keeps an assistant tool-call with its result', () => {
  const messages = [
    { role: 'user', content: [text(40)] },
    { role: 'assistant', content: [{ type: 'tool-call', callId: 'c1', name: 'bash', arguments: '{}' }] },
    { role: 'tool-result', toolCallId: 'c1', toolName: 'bash', content: [text(4_000_000)] },
    { role: 'assistant', content: [text(40)] },
    { role: 'user', content: [text(40)] },
  ];
  const groups = turnGroups(messages);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].messages.length, 4);
  assert.ok(groups[0].tokens > 900_000);
  assert.equal(groups[1].messages.length, 1);
});

test('stray non-user leading messages open a group instead of being dropped', () => {
  const groups = turnGroups([
    { role: 'assistant', content: [text(40)] },
    { role: 'user', content: [text(40)] },
  ]);
  assert.equal(groups.length, 2);
});

test('packing never splits a group and never exceeds the budget', () => {
  const groups = Array.from({ length: 20 }, () => ({ messages: [{ role: 'user', content: [text(40_000)] }], tokens: 10_004 }));
  const chunks = packChunks(groups, 30_000);
  assert.equal(chunks.length, 10);
  assert.equal(chunks.flat().length, 20);
  assert.ok(chunks.every((chunk) => chunk.length === 2));
});

test('plan reports an atomic group that cannot fit any variant', () => {
  const plan = planChunks(
    { messages: [{ role: 'user', content: [text(4_000_000)] }] },
    { messageBudgetTokens: 700_000 },
  );
  assert.equal(plan.feasible, false);
  assert.match(plan.reason, /atomic turn group/);
});

test('plan drops the system prompt before it gives up', () => {
  const plan = planChunks(
    {
      messages: [
        { role: 'system', content: [text(3_600_000)] },
        { role: 'user', content: [text(4_000)] },
      ],
    },
    { messageBudgetTokens: 1_000_000, summaryReserveTokens: 200_000 },
  );
  assert.equal(plan.feasible, true);
  assert.deepEqual(plan.staticPrefix, []);
});

test('plan replays tools while they fit and drops them when they do not', () => {
  const tools = [{ name: 'bash', description: 'z'.repeat(400_000), parameters: {} }];
  const messages = [
    { role: 'system', content: [text(400_000)] },
    { role: 'user', content: [text(400)] },
  ];
  const roomy = planChunks({ messages, tools }, { messageBudgetTokens: 1_200_000 });
  assert.equal(roomy.feasible, true);
  assert.equal(roomy.toolsIncluded, true);
  assert.equal(roomy.staticPrefix.length, 1);

  const tight = planChunks({ messages, tools }, { messageBudgetTokens: 200_000 });
  assert.equal(tight.feasible, true);
  assert.equal(tight.toolsIncluded, false);
  assert.ok(tight.perChunkTokens < roomy.perChunkTokens);
});

test('plan refuses when the reserved output leaves no content budget at all', () => {
  const plan = planChunks(
    { messages: [{ role: 'system', content: [text(3_900_000)] }, { role: 'user', content: [text(400)] }] },
    { messageBudgetTokens: 100_000, summaryReserveTokens: 250_000 },
  );
  assert.equal(plan.feasible, false);
  assert.match(plan.reason, /message budget/);
});

test('maxChunks bounds the number of summarization calls', () => {
  const messages = Array.from({ length: 20 }, () => ({ role: 'user', content: [text(400_000)] }));
  assert.equal(planChunks({ messages }, { messageBudgetTokens: 1_000_000 }).feasible, true);
  const capped = planChunks({ messages }, { messageBudgetTokens: 1_000_000, maxChunks: 2 });
  assert.equal(capped.feasible, false);
  assert.match(capped.reason, /maxChunks 2/);
});

test('the planner default is a factor of two, not the chars/4 density', () => {
  const messages = Array.from({ length: 8 }, () => ({ role: 'user', content: [text(800_000)] }));
  const loose = planChunks({ messages }, { messageBudgetTokens: 934_464, safetyFactor: 1 });
  const strict = planChunks({ messages }, { messageBudgetTokens: 934_464 });
  assert.equal(strict.perChunkTokens, Math.floor(loose.perChunkTokens / 2));
  assert.equal(strict.chunks.length, 4, 'halving the per-call content budget doubles the segments');
  assert.equal(loose.chunks.flat().length, 8);
  assert.equal(strict.chunks.flat().length, 8);
});

test('only a leading system message is hoisted; later ones stay in the region', () => {
  const head = { role: 'system', content: [text(400)] };
  const mid = { role: 'system', content: [text(400)] };
  const plan = planChunks(
    { messages: [head, { role: 'user', content: [text(400)] }, mid, { role: 'assistant', content: [text(400)] }] },
    { messageBudgetTokens: 100_000 },
  );
  assert.equal(plan.feasible, true);
  assert.deepEqual(plan.staticPrefix, [head]);
  const replayed = plan.chunks.flat();
  assert.equal(replayed.length, 3);
  assert.ok(replayed.includes(mid), 'a mid-region system message must still be summarized');
});

test('an imported session with no system head segments cleanly', () => {
  const messages = Array.from({ length: 8 }, () => ({ role: 'user', content: [text(800_000)] }));
  const plan = planChunks({ messages }, { messageBudgetTokens: 934_464, safetyFactor: 1.25 });
  assert.equal(plan.feasible, true);
  assert.equal(plan.chunks.length, 3);
  assert.equal(plan.chunks.flat().length, 8);
  assert.deepEqual(plan.staticPrefix, []);
});

test('maxChunkTokens caps ordinary chunks independently of the window', () => {
  const messages = Array.from({ length: 10 }, () => ({ role: 'user', content: [text(400_000)] }));
  const plan = planChunks({ messages }, { messageBudgetTokens: 1_000_000, maxChunkTokens: 120_000 });
  assert.equal(plan.feasible, true);
  assert.equal(plan.perChunkTokens, 120_000);
  assert.equal(plan.chunks.length, 10);
});

test('an indivisible group above the soft cap is still allowed while it fits the window', () => {
  const messages = [{ role: 'user', content: [text(600_000)] }];
  const plan = planChunks({ messages }, { messageBudgetTokens: 1_000_000, maxChunkTokens: 120_000 });
  assert.equal(plan.feasible, true);
  assert.equal(plan.chunks.length, 1);
  assert.equal(plan.perChunkTokens, 120_000);
  assert.ok(plan.windowPerChunkTokens >= 150_000);
});

test('the planner reserves static prefix and carry inside the same scaled budget as the guard', () => {
  const messages = [
    { role: 'system', content: [text(72_000)] },
    ...Array.from({ length: 8 }, () => ({ role: 'user', content: [text(320_000)] })),
  ];
  const budget = {
    messageBudgetTokens: 983_040,
    safetyFactor: 8,
    summaryReserveTokens: 16_384,
    instructionTokens: 13,
    maxChunkTokens: 120_000,
  };
  const plan = planChunks({ messages }, budget);
  assert.equal(plan.feasible, true);
  assert.ok(plan.chunks.length > 1);
  assert.ok(plan.windowPerChunkTokens > 0);
  for (const chunk of plan.chunks) {
    const tokens = plan.staticTokens + budget.summaryReserveTokens + estimateMsgs(chunk) + budget.instructionTokens;
    assert.ok(tokens * budget.safetyFactor <= budget.messageBudgetTokens);
  }
});
