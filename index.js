/**
 * dsh-session-compactor — let oversized sessions compact.
 *
 * Host plugin entry. The capability is one prototype-level decoration of the
 * mounted compaction backend's `summarize` hook: when the replayed region cannot
 * fit one request, it is summarized segment by segment instead of in a single
 * call that the provider will reject. Everything else (range selection, the
 * `compaction/start` → `compaction/summary` → `user/message` replace →
 * `compaction/end` transaction, the shrink guard, retention) stays the shipped
 * backend's code.
 *
 * @module dsh-session-compactor
 */

import { appendFileSync, statSync, rmSync } from 'node:fs';
import { installSegmentedSummarizer } from './lib/segmented-summarizer.js';

export const inject = ['compaction', 'llm', 'tokenMeter'];

/**
 * Activation/decision probe, written next to this file.
 *
 * The desktop host's logger never reaches disk (`dsh-app-boot` only collects
 * warn/error into a startup error that is discarded when boot succeeds), and the
 * renderer's devtools cannot see the host process, so this file is the only
 * channel that shows whether the decoration attached and why it did not. Bounded
 * by size, silent on any failure, and switchable off with `probeLog: false`.
 */
const PROBE_FILE = new URL('./activation.log', import.meta.url);
const PROBE_MAX_BYTES = 256 * 1024;

function probe(line) {
  try {
    if (statSync(PROBE_FILE).size > PROBE_MAX_BYTES) rmSync(PROBE_FILE);
  } catch {
    /* 还没写过 */
  }
  try {
    appendFileSync(PROBE_FILE, `${new Date().toISOString()} ${line}\n`);
  } catch {
    /* 探针失败不影响压缩 */
  }
}

/** Bounded, positive number, or the shipped default. */
function number(value, fallback, min = 0) {
  const parsed = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof parsed !== 'number' || !Number.isFinite(parsed) || parsed < min) return fallback;
  return parsed;
}

export function apply(ctx, config = {}) {
  /** One-line-per-decision diagnostic; `probeLog: false` silences it. */
  const probeOn = config.probeLog !== false;
  const note = (line) => {
    if (probeOn) probe(line);
  };
  const options = {
    mode: config.mode === 'report' ? 'report' : 'segment',
    safetyFactor: number(config.safetyFactor, 2, 1),
    maxSafetyFactor: number(config.maxSafetyFactor, 8, 1),
    maxChunkTokens: Math.floor(number(config.maxChunkTokens, 120_000, 0)),
    maxChunks: Math.floor(number(config.maxChunks, 0, 0)),
    summaryCarryTokens: Math.floor(number(config.summaryCarryTokens, 16_384, 1)),
    note,
  };
  const disposers = new Set();
  const seen = new Set();
  note(`apply: mode=${options.mode} safety=${options.safetyFactor} cap=${options.maxSafetyFactor} chunkCap=${options.maxChunkTokens}`);

  const attach = (engine, via, scoped) => {
    note(`attach attempt (${via}): engine=${engine?.constructor?.name ?? typeof engine}`);
    if (!engine || seen.has(engine.constructor)) return;
    seen.add(engine.constructor);
    /**
     * 调用 llm / tokenMeter 用「已经声明过这些服务的那个 ctx」：引擎自己的 ctx 最可靠
     * （宿主的 BasicCompactionEngine 就是用它调 summarizeWithLlm 的），其次才是注入回调
     * 带来的作用域。插件 fiber 的 ctx 在桌面端可能压根没有这些服务，取属性还会抛。
     */
    let host = ctx;
    let hostVia = 'plugin ctx';
    for (const [label, candidate] of [['engine.ctx', engine.ctx], ['scoped', scoped]]) {
      try {
        if (candidate && typeof candidate.llm?.resolveModelInfo === 'function') {
          host = candidate;
          hostVia = label;
          break;
        }
      } catch {
        /* 该 ctx 没声明 llm，取属性会抛：跳过 */
      }
    }
    let meterSeen = 'none';
    try {
      meterSeen = typeof host.tokenMeter?.estimateMessage === 'function' ? 'host' : 'none';
    } catch {
      /* tokenMeter 未声明，按 none 处理，分段会用本插件估价 */
    }
    note(`attach (${via}): llm 取自 ${hostVia}, tokenMeter=${meterSeen}`);
    try {
      const restore = installSegmentedSummarizer(engine, host, options);
      disposers.add(restore);
      note(`patched ${engine.constructor?.name ?? '?'} via ${via}`);
      ctx.logger?.info?.(
        `session-compactor: segmented summarization enabled on ${engine.constructor?.name ?? 'compaction backend'} `
        + `(${via}, mode: ${options.mode}, safety ${options.safetyFactor}×)`,
      );
    } catch (error) {
      note(`attach FAILED (${via}): ${error?.message ?? error}`);
      ctx.logger?.warn?.(`session-compactor: ${error?.message ?? error}`);
    }
  };

  if (typeof ctx.inject === 'function') {
    ctx.inject(['compaction'], (scoped) => {
      ctx.effect(() => attach(scoped.compaction ?? scoped, 'ctx.inject', scoped));
    });
  }
  const direct = typeof ctx.get === 'function' ? ctx.get('compaction') : undefined;
  if (direct) attach(direct, 'ctx.get');
  else note('ctx.get("compaction") returned nothing at apply time');

  /**
   * 桌面端实测（activation.log）：根作用域与 agent 作用域的 inject 等待注册了但回调
   * 永不触发；逐个 `entry.ctx.get('compaction')` 也永远空——cordis 的 `ctx.get` 只按
   * isolate 隔间键查 `reflect.store`，未隔间化的服务键为 undefined，从任何 ctx 都
   * get 不到。可见性按「fiber 祖先链 + 隔间键」过滤，`compaction` 的 provision 只在
   * compaction-basic entry 自己的链里，根 fiber / agent.ctx / 本插件 fiber 都在链外。
   *
   * 所以最终挂载路径绕开可见性规则，直接读注册表原表：`ctx.reflect.store` 的 impl
   * 记录带 `name` 与 `value`（全树唯一一份，键是 Symbol——`Object.values` 会跳过
   * Symbol 键，必须 `Reflect.ownKeys`）；兜底再扫 loader entry 的 fiber provisions
   * 子树与属性直取。
   */
  /** provisions named `compaction` in this fiber and its subtree, visibility bypassed. */
  const fiberProvisions = (fiber) => {
    const out = [];
    const visited = new Set();
    const stack = [fiber];
    while (stack.length) {
      const f = stack.pop();
      if (!f || visited.has(f)) continue;
      visited.add(f);
      for (const provision of f.provisions ?? []) {
        if (provision?.name === 'compaction' && provision.value) out.push(provision.value);
      }
      for (const child of f.children ?? []) stack.push(child);
    }
    return out;
  };
  let lastShape = '';
  const fromRegistry = (via) => {
    let store;
    try {
      store = ctx.reflect?.store;
    } catch {
      store = undefined;
    }
    // 真 cordis 的 store 用 Symbol 作键，Object.values 看不到它们。
    for (const key of Reflect.ownKeys(store ?? {})) {
      const impl = store[key];
      if (impl?.name === 'compaction' && impl.value) {
        attach(impl.value, `${via}:${impl.ctx?.fiber?.entry?.options?.id ?? 'store'}`, impl.ctx);
        return true;
      }
    }
    let loader;
    let entries = [];
    try {
      loader = typeof ctx.get === 'function' ? ctx.get('loader') : undefined;
      entries = loader
        ? (typeof loader.entries === 'function' ? [...loader.entries()] : Object.values(loader.store ?? {}))
        : [];
    } catch (error) {
      note(`${via}: 读 loader entries 抛错 ${error?.message ?? error}`);
    }
    const shape = `store=${Reflect.ownKeys(store ?? {}).length} entries=${entries.length}`;
    for (const entry of entries) {
      const id = entry?.options?.id ?? '?';
      const fiber = entry?.ctx?.fiber;
      let engine = fiberProvisions(fiber)[0];
      if (!engine) {
        for (const candidate of [entry?.ctx, fiber?.ctx]) {
          try {
            if (candidate?.compaction) {
              engine = candidate.compaction;
              break;
            }
          } catch {
            /* 该 ctx 在可见性链外：换下一个 */
          }
        }
      }
      if (engine) {
        attach(engine, `${via}:${id}`, entry.ctx ?? fiber?.ctx);
        return true;
      }
    }
    if (shape !== lastShape) {
      lastShape = shape;
      note(`${via}: ${shape}，没有 compaction provision`);
    }
    return false;
  };
  if (!fromRegistry('apply/registry')) {
    // 本插件行排在 compaction-basic 之前，启动时它可能还没激活；有界轮询补齐。
    let scans = 0;
    const timer = setInterval(() => {
      scans += 1;
      if (fromRegistry('registry-scan') || scans >= 240) {
        clearInterval(timer);
        if (scans >= 240) note('registry-scan: 120 秒内没找到 compaction provision，停止轮询');
      }
    }, 500);
    timer.unref?.();
    disposers.add(() => clearInterval(timer));
  }

  /**
   * 桌面端把 compaction 挂在 agent 自己的作用域里，根 fiber 的 inject 永远不触发
   * （activation.log 实测：apply 跑了两行就再无 attach）。所以还要从 agent 侧拿一次实例：
   * 拿到任意一个实例就能装饰它所属类的原型，之后所有 agent 的压缩都走分段。
   *
   * 顺序必须是先 `inject` 再 `get`：cordis 对未声明服务取属性会抛
   * `cannot get property "compaction" without inject`，先取属性会让等待注册不上（实测踩过）。
   */
  const fromScope = (scope, via) => {
    if (!scope) return;
    if (typeof scope.inject === 'function') {
      try {
        scope.inject(['compaction'], (inner) => {
          const engine = inner?.compaction ?? inner;
          note(`${via}/inject 回调触发: engine=${engine?.constructor?.name ?? typeof engine}`);
          attach(engine, `${via}/inject`, inner ?? scope);
        });
        note(`${via}: 已注册 compaction 等待`);
      } catch (error) {
        note(`${via}: inject 抛错 ${error?.message ?? error}`);
      }
    }
    try {
      const engine = typeof scope.get === 'function' ? scope.get('compaction') : undefined;
      if (engine) attach(engine, `${via}/get`, scope);
    } catch (error) {
      note(`${via}: ctx.get 抛错 ${error?.message ?? error}`);
    }
  };

  if (typeof ctx.on === 'function') {
    // The host awaits `agent/created` listeners serially before publishing the
    // agent, so nothing here may throw — a rejection would break agent creation.
    ctx.on('agent/created', (payload) => {
      try {
        note('agent/created 事件到达');
        fromScope(payload?.agent?.ctx, 'agent/created');
      } catch (error) {
        note(`agent/created 处理抛错（已吞）: ${error?.message ?? error}`);
      }
    });
  }
  try {
    for (const agent of (typeof ctx.get === 'function' ? ctx.get('agents')?.list?.() ?? [] : [])) {
      fromScope(agent?.ctx, 'agents.list');
    }
  } catch (error) {
    note(`agents.list: ${error?.message ?? error}`);
  }

  return () => {
    for (const restore of disposers) restore();
    disposers.clear();
    seen.clear();
  };
}

export default apply;
