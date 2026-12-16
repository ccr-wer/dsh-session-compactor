/**
 * Segmented summarization for compaction regions too large for one request.
 *
 * Each segment is summarized through the host's own `summarize` hook, so the
 * provider call envelope, the compaction directive, error mapping and content
 * assembly stay exactly the shipped behaviour. Only the replayed message list
 * changes: segment 0 gets the region prefix verbatim, and every later segment
 * carries the consolidated checkpoint of what came before inside the host's own
 * `<compacted-summary>` framing — the directive already instructs the model to
 * merge such a block instead of copying it forward.
 *
 * The plugin imports no host package: the `desktop` profile resolves only
 * `cosmokit`, `schemastery`, `dsh-brand` and `dsh-typert-protocol`, so everything
 * is reached through the injected `ctx.compaction` instance.
 *
 * @module dsh-session-compactor/segmented-summarizer
 */

import { estimateMsg, estimateMsgs, planChunks } from './chunk-plan.js';

/** Marks an already patched prototype so repeated activation is a no-op. */
const PATCHED = Symbol.for('dsh-session-compactor.segmented');

/** The framing the shipped backend uses for a durable checkpoint. */
const SUMMARY_OPEN_TAG = '<compacted-summary>';
const SUMMARY_CLOSE_TAG = '</compacted-summary>';

/** Heuristic tokens of one serialized tool-schema list, mirroring the host arm. */
function toolTokens(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return 0;
  return 4 + Math.ceil(JSON.stringify(tools).length / 4);
}

/** Locate the base class that owns the `summarize` hook. */
function summarizerOwnerClass(engine) {
  const seen = new Set();
  let klass = engine?.constructor;
  while (typeof klass === 'function' && !seen.has(klass)) {
    seen.add(klass);
    if (typeof klass.prototype?.summarize === 'function') return klass;
    klass = Object.getPrototypeOf(klass);
  }
  return null;
}

/** Exact-target override merge, mirroring `resolveTargetPolicy`. */
function targetPolicy(config, target) {
  const override = (config.modelPolicies ?? []).find(
    (policy) => policy.provider === target.provider && policy.model === target.model,
  );
  return {
    summarizationProvider: override?.summarizationProvider ?? config.summarizationProvider,
    summarizationModel: override?.summarizationModel ?? config.summarizationModel,
    maxTokens: override?.maxTokens ?? config.maxTokens ?? override?.headroomTokens ?? config.headroomTokens,
  };
}

function nonEmptyPair(provider, model) {
  if (typeof provider === 'string' && provider.length > 0 && typeof model === 'string' && model.length > 0) {
    return { provider, model };
  }
  return null;
}

/**
 * The model one summarization call is routed to, and the output cap it sends.
 * Mirrors the shipped precedence: configured pair, then the durably routed
 * request, then the agent's own options; policy overrides are keyed by the
 * conversation target rather than the summary target.
 */
function resolveCall(config, agent) {
  const routed = nonEmptyPair(
    agent.session.requestHeader?.()?.config?.provider,
    agent.session.requestHeader?.()?.config?.model,
  );
  const conversation = routed ?? nonEmptyPair(agent.options?.provider, agent.options?.model);
  const policy = conversation === null ? config : targetPolicy(config, conversation);
  const target = nonEmptyPair(policy.summarizationProvider, policy.summarizationModel) ?? conversation;
  if (target === null) return null;
  return { target, maxTokens: Math.max(1, Math.floor(policy.maxTokens ?? 65_536)) };
}

/** Re-send the consolidated checkpoint of the segments already summarized. */
function priorCheckpointMessage(text) {
  return {
    role: 'user',
    content: [{
      type: 'text',
      text: `The block below is the consolidated checkpoint of the earlier segments of this conversation.\n\n${SUMMARY_OPEN_TAG}\n${text}\n${SUMMARY_CLOSE_TAG}`,
    }],
  };
}

function textOf(blocks) {
  return (blocks ?? []).filter((block) => block?.type === 'text').map((block) => block.text).join('\n\n');
}

/**
 * Empirical heuristic-to-provider ratio from this session's own past summaries.
 *
 * Every durable `compaction/summary` event records both the provider's counted
 * `usage.inputTokens` and the `shadowedTokenCount` the planner priced the same
 * region with. Two production logs put that ratio at 2.02x and 1.95x for
 * Chinese-heavy sessions, which is far above the fixed chars/4 heuristic, so a
 * session that has already summarized once tells us how much to trust the
 * heuristic for the next segmentation.
 *
 * @param {any} agent - agent whose session log carries the past attempts.
 * @param {number} cap - largest accepted factor.
 * @returns {number} the largest observed ratio, or 1 when none is available.
 */
function summaryRatio(agent, cap) {
  try {
    const log = agent?.session?.log ?? [];
    let ratio = 1;
    for (const event of log) {
      if (event?.type !== 'compaction/summary') continue;
      const input = event.data?.usage?.inputTokens;
      const priced = event.data?.shadowedTokenCount;
      if (!(input > 0) || !(priced > 0)) continue;
      ratio = Math.max(ratio, input / priced);
    }
    return Math.min(cap, ratio);
  } catch {
    return 1;
  }
}

/**
 * Replace one engine's summarization hook with the segmented planner.
 *
 * @param {any} engine - the `ctx.compaction` implementation to decorate.
 * @param {any} ctx - plugin context providing `llm` and `tokenMeter`.
 * @param {{ safetyFactor?: number, maxSafetyFactor?: number, maxChunkTokens?: number, maxChunks?: number, summaryCarryTokens?: number, mode?: string }} options - planner tuning.
 * @returns {() => void} restores the previous hook.
 */
export function installSegmentedSummarizer(engine, ctx, options = {}) {
  const klass = summarizerOwnerClass(engine);
  if (klass === null) throw new Error('dsh-session-compactor: no summarize() hook found on ctx.compaction');
  const proto = klass.prototype;
  if (proto[PATCHED]) return () => {};
  const original = proto.summarize;
  const log = (level, message) => {
    options.note?.(message);
    ctx?.logger?.[level]?.(message);
  };

  proto.summarize = async function summarize(input, agent, signal) {
    signal?.throwIfAborted();
    const config = this.config ?? {};
    const call = resolveCall(config, agent);
    if (call === null) {
      options.note?.('delegate: 摘要目标解析为 null（requestHeader 与 agent.options 都没有 provider/model 对）');
      return original.call(this, input, agent, signal);
    }

    let info;
    try {
      info = await ctx.llm.resolveModelInfo(call.target.provider, call.target.model, signal);
    } catch (error) {
      log('warn', `session-compactor: cannot size ${call.target.provider}/${call.target.model}: ${error?.message ?? error}`);
      return original.call(this, input, agent, signal);
    }
    const contextWindow = Number(info?.context?.contextWindow);
    if (!Number.isInteger(contextWindow) || contextWindow <= 0) {
      log('warn', `session-compactor: ${call.target.provider}/${call.target.model} declares no contextWindow`);
      return original.call(this, input, agent, signal);
    }

    const messageBudget = contextWindow - call.maxTokens;
    if (messageBudget <= 0) {
      options.note?.(`delegate: messageBudget=${messageBudget} ≤ 0（maxTokens=${call.maxTokens}）`);
      return original.call(this, input, agent, signal);
    }

    // The factor is the larger of the configured floor and the ratio the provider
    // itself reported for this session's last summarized region. It is a floor, not
    // a multiplier: both numbers already measure the true heuristic-to-provider
    // divergence (2.02x and 1.95x measured on production sessions) rather than an
    // adjustment to one.
    const cap = options.maxSafetyFactor ?? 8;
    const safety = Math.min(cap, Math.max(options.safetyFactor ?? 2, summaryRatio(agent, cap)));
    const price = typeof ctx.tokenMeter?.estimateMessage === 'function'
      ? (message) => ctx.tokenMeter.estimateMessage(message)
      : estimateMsg;
    const instructionTokens = price({ role: 'user', content: [{ type: 'text', text: SUMMARY_OPEN_TAG }] });
    const regionTokens = (input.messages ?? []).reduce((total, message) => total + price(message), 0)
      + toolTokens(input.tools);
    options.note?.(`decision: ${call.target.provider}/${call.target.model} window=${contextWindow} maxTokens=${call.maxTokens} `
      + `budget=${messageBudget} safety=${safety.toFixed(2)} region=${regionTokens} `
      + `fits=${(regionTokens + instructionTokens) * safety <= messageBudget} meter=${typeof ctx.tokenMeter?.estimateMessage === 'function' ? 'host' : 'local'}`);
    if ((regionTokens + instructionTokens) * safety <= messageBudget) return original.call(this, input, agent, signal);
    if (options.mode === 'report') {
      log('warn',
        `session-compactor: ${regionTokens} estimated tokens need segmentation for a `
        + `${contextWindow}-token window (mode: report, requesting anyway)`);
      return original.call(this, input, agent, signal);
    }

    // Reserve one carried checkpoint inside the same scaled input budget the
    // planner and the pre-send guard use. Output tokens are already excluded
    // from messageBudget, so they are not reserved a second time here.
    const carried = options.summaryCarryTokens ?? Math.min(call.maxTokens, 16_384);
    const plan = planChunks(input, {
      messageBudgetTokens: messageBudget,
      safetyFactor: safety,
      summaryReserveTokens: carried,
      instructionTokens,
      maxChunkTokens: options.maxChunkTokens ?? 0,
      maxChunks: options.maxChunks ?? 0,
    });
    if (!plan.feasible) {
      log('warn',
        `session-compactor: cannot segment ${regionTokens} tokens for a ${contextWindow}-token window `
        + `(${plan.reason}); falling back to a single summarization request`);
      return original.call(this, input, agent, signal);
    }

    log('info',
      `session-compactor: ${regionTokens} tokens exceed the ${messageBudget}-token budget at a ${safety.toFixed(2)}`
      + `× safety factor; summarizing in ${plan.chunks.length} segments (content budget ${plan.perChunkTokens} per call, `
      + `tools ${plan.toolsIncluded ? 'replayed' : 'dropped'})`);

    let prior = null;
    let last = null;
    for (let index = 0; index < plan.chunks.length; index += 1) {
      signal?.throwIfAborted();
      const messages = [
        ...plan.staticPrefix,
        ...(prior === null ? [] : [priorCheckpointMessage(textOf(prior.summary))]),
        ...plan.chunks[index],
      ];
      const subInput = {
        messages,
        ...(index === 0 && plan.toolsIncluded ? { tools: input.tools } : {}),
      };
      const projected = Math.ceil(
        (estimateMsgs(messages)
          + (index === 0 && plan.toolsIncluded ? toolTokens(input.tools) : 0)
          + instructionTokens) * safety,
      );
      if (projected > messageBudget) {
        throw new Error(
          `dsh-session-compactor: segment ${index + 1} of ${plan.chunks.length} would send ${projected} `
          + `tokens (heuristic priced, scaled by the applied ${safety.toFixed(2)}x factor) to the `
          + `${call.target.provider}/${call.target.model} ${contextWindow}-token window; `
          + 'refusing the request instead of overflowing it',
        );
      }
      last = await original.call(this, subInput, agent, signal);
      prior = last;
    }

    const consolidated = { ...last };
    delete consolidated.llmStreamCall;
    delete consolidated.usage;
    if (plan.chunks.length > 1) {
      log('info', `session-compactor: ${plan.chunks.length} segments carried into the final checkpoint`);
    }
    return consolidated;
  };
  Object.defineProperty(proto, PATCHED, { value: true, enumerable: false, configurable: true });

  return () => {
    proto.summarize = original;
    delete proto[PATCHED];
  };
}
