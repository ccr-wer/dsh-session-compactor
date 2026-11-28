/**
 * Pure chunk planner for oversized compaction regions.
 *
 * Nothing here imports a host package: the token heuristic is re-implemented so
 * the planner can be exercised offline, and the engine passes host-priced values
 * in when it has them.
 *
 * @module dsh-session-compactor/chunk-plan
 */

/** Same density heuristic as `dsh-token-meter/estimate` (chars per token). */
const CHARS_PER_TOKEN = 4;
/** Per-block structural overhead, matching the host heuristic. */
const BLOCK_OVERHEAD = 4;
/** Role-field framing overhead, matching the host heuristic. */
const ROLE_OVERHEAD = 4;

/** Heuristic tokens for one content block. */
export function estimateBlock(block) {
  if (!block || typeof block !== 'object') return BLOCK_OVERHEAD;
  switch (block.type) {
    case 'text':
    case 'reasoning':
      return Math.ceil((block.text ?? '').length / CHARS_PER_TOKEN) + BLOCK_OVERHEAD;
    case 'tool-call':
      return (
        Math.ceil((block.name ?? '').length / CHARS_PER_TOKEN) +
        Math.ceil((block.arguments ?? '').length / CHARS_PER_TOKEN) +
        BLOCK_OVERHEAD
      );
    default:
      return BLOCK_OVERHEAD + Math.ceil(JSON.stringify(block).length / CHARS_PER_TOKEN);
  }
}

/** Heuristic tokens for one model-visible message. */
export function estimateMsg(message) {
  const content = message?.content;
  if (typeof content === 'string') {
    return Math.ceil(content.length / CHARS_PER_TOKEN) + ROLE_OVERHEAD;
  }
  const blocks = Array.isArray(content) ? content : [];
  if (message?.role === 'system') {
    let characters = 0;
    for (const block of blocks) {
      characters += block?.type === 'text' ? (block.text ?? '').length : JSON.stringify(block).length;
    }
    return Math.ceil(characters / CHARS_PER_TOKEN) + ROLE_OVERHEAD;
  }
  let tokens = 0;
  for (const block of blocks) tokens += estimateBlock(block);
  return tokens + ROLE_OVERHEAD;
}

/** Heuristic tokens for a list of messages. */
export function estimateMsgs(messages) {
  let tokens = 0;
  for (const message of messages) tokens += estimateMsg(message);
  return tokens;
}

/**
 * Group the replayed region into atomic turn groups.
 *
 * A group starts at a `user` message and owns the assistant message and every
 * tool-result that follows, so no chunk can split a tool-call/result pair.
 * Leading messages that are not `user` (a stray assistant or tool result whose
 * user message was projected away) open a group of their own.
 *
 * @param {any[]} messages - region messages in surface order, system excluded.
 * @returns {{ messages: any[], tokens: number }[]} atomic groups, in order.
 */
export function turnGroups(messages) {
  const groups = [];
  for (const message of messages) {
    if (message?.role === 'user' || groups.length === 0) {
      groups.push({ messages: [message], tokens: estimateMsg(message) });
      continue;
    }
    const last = groups[groups.length - 1];
    last.messages.push(message);
    last.tokens += estimateMsg(message);
  }
  return groups;
}

/**
 * Pack atomic turn groups into per-call chunks.
 * @param {{ messages: any[], tokens: number }[]} groups - atomic groups in order.
 * @param {number} perChunkBudget - content tokens allowed in one chunk.
 * @returns {any[][]} message arrays, one per summarization call, in order.
 */
export function packChunks(groups, perChunkBudget) {
  if (!(perChunkBudget > 0)) throw new RangeError(`perChunkBudget must be positive, got ${perChunkBudget}`);
  const chunks = [];
  let current = [];
  let currentTokens = 0;
  for (const group of groups) {
    if (current.length > 0 && currentTokens + group.tokens > perChunkBudget) {
      chunks.push(current);
      current = [];
      currentTokens = 0;
    }
    current.push(...group.messages);
    currentTokens += group.tokens;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/**
 * Decide how to split a region, or report the reason splitting is impossible.
 *
 * @param {{ messages: any[], tools?: any[] }} input - the replay prefix built by the host.
 * @param {{ messageBudgetTokens: number, safetyFactor?: number, summaryReserveTokens?: number, instructionTokens?: number, maxChunks?: number }} budget
 * @returns {{ feasible: boolean, reason?: string, chunks: any[][], staticPrefix: any[], toolsIncluded: boolean, perChunkTokens: number, staticTokens: number, regionTokens?: number }}
 */
export function planChunks(input, budget) {
  const safety = budget.safetyFactor ?? 2;
  const messages = Array.isArray(input.messages) ? input.messages : [];
  // Only a system message at the very head is the derived system prompt; a
  // system-role message anywhere else is region content and must be replayed.
  const leading = messages[0]?.role === 'system' ? messages[0] : undefined;
  const region = leading === undefined ? messages : messages.slice(1);
  const tools = Array.isArray(input.tools) && input.tools.length > 0 ? input.tools : undefined;

  // The instruction and the model's own checkpoint both have to fit, so they
  // compete with the history for the same envelope.
  const envelope =
    budget.messageBudgetTokens - (budget.summaryReserveTokens ?? 0) - (budget.instructionTokens ?? 0);
  // One serialized JSON array: the same shape the host heuristic prices.
  const toolTokens = tools === undefined ? 0 : estimateBlock({ tools });

  const variants = [];
  if (tools !== undefined) {
    variants.push({ toolsIncluded: true, prefix: leading === undefined ? [] : [leading], overhead: toolTokens });
  }
  variants.push({ toolsIncluded: false, prefix: leading === undefined ? [] : [leading], overhead: 0 });
  variants.push({ toolsIncluded: false, prefix: [], overhead: 0 });

  const groups = turnGroups(region);
  for (const variant of variants) {
    const staticTokens = estimateMsgs(variant.prefix) + variant.overhead;
    const perChunk = Math.floor((envelope - staticTokens) / safety);
    if (!(perChunk > 0)) continue;
    const oversized = groups.find((group) => group.tokens > perChunk);
    if (oversized !== undefined) {
      return {
        feasible: false,
        reason: `one atomic turn group costs ${oversized.tokens} tokens, above the ${perChunk}-token per-call content budget`,
        chunks: [],
        staticPrefix: [],
        toolsIncluded: false,
        perChunkTokens: perChunk,
        staticTokens,
      };
    }
    const chunks = packChunks(groups, perChunk);
    const maxChunks = budget.maxChunks ?? 0;
    if (maxChunks > 0 && chunks.length > maxChunks) {
      return {
        feasible: false,
        reason: `region needs ${chunks.length} summarization calls, above the configured maxChunks ${maxChunks}`,
        chunks: [],
        staticPrefix: [],
        toolsIncluded: false,
        perChunkTokens: perChunk,
        staticTokens,
      };
    }
    return {
      feasible: true,
      chunks,
      staticPrefix: variant.prefix,
      toolsIncluded: variant.toolsIncluded,
      perChunkTokens: perChunk,
      staticTokens,
      regionTokens: estimateMsgs(region),
    };
  }

  return {
    feasible: false,
    reason: `the summarization prefix alone costs more than the ${budget.messageBudgetTokens}-token message budget`,
    chunks: [],
    staticPrefix: [],
    toolsIncluded: false,
    perChunkTokens: 0,
    staticTokens: 0,
  };
}
