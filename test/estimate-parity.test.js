/**
 * Cross-checks the local heuristic against the host's shipped estimator.
 *
 * The plugin cannot import `@deepseek-ai/dsh-token-meter` (the `desktop` profile
 * resolves only four host packages), so this test reproduces the equality that
 * matters by reading the host source from the installed runtime when it is
 * present on this machine. It skips rather than fails elsewhere.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { estimateMsg } from '../lib/chunk-plan.js';

const CANDIDATES = [
  process.env.DSH_TOKEN_METER_ESTIMATE,
  fileURLToPath(new URL('../../node_modules/@deepseek-ai/dsh-token-meter/lib/types/estimate.js', import.meta.url)),
].filter(Boolean);

const hostPath = CANDIDATES.find((candidate) => existsSync(candidate));

const cases = [
  { role: 'user', content: [{ type: 'text', text: 'a'.repeat(1) }] },
  { role: 'user', content: [{ type: 'text', text: '行'.repeat(333) }] },
  { role: 'user', content: [] },
  { role: 'assistant', content: [{ type: 'reasoning', text: 'thinking'.repeat(50) }, { type: 'text', text: 'ok' }] },
  { role: 'assistant', content: [{ type: 'tool-call', callId: 'c1', name: 'read_file', arguments: '{"path":"/tmp/日本語"}' }] },
  { role: 'tool-result', toolCallId: 'c1', toolName: 'read_file', content: [{ type: 'text', text: 'x'.repeat(9_999) }] },
  { role: 'system', content: [{ type: 'text', text: 's'.repeat(4_096) }] },
  { role: 'user', content: [{ type: 'image', url: 'data:image/png;base64,AAAA' }] },
  { role: 'user', content: [{ type: 'text', text: 'a' }, { type: 'unknown-block', nested: { deep: [1, 2, 3] } }] },
];

test('the local heuristic prices identically to the host estimator', async (t) => {
  if (!hostPath) {
    t.skip('host dsh-token-meter estimate.js not found (set DSH_TOKEN_METER_ESTIMATE)');
    return;
  }
  const host = await import(pathToFileURL(hostPath).href);
  for (const [index, message] of cases.entries()) {
    assert.equal(
      estimateMsg(message),
      host.estimateMessage(message),
      `case ${index} diverged for ${JSON.stringify(message).slice(0, 120)}`,
    );
  }
});
