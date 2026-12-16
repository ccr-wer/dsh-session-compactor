# dsh-session-compactor · 分段压缩

让**从 DeepSeek APP 导入的超大会话**也能完成上下文压缩：当待摘要的历史放不进单次请求时，
把它拆成多段依次摘要，而不是发一个注定被 provider 拒收的巨型请求。

## 缘起

DeepSeek APP 导进来的会话动辄上百万 tokens，点 `/compact` 只会得到
`Compaction could not produce a useful summary`。查下去发现卡点不在「导入」本身：宿主的默认
摘要器把整段历史重放成**一次没有任何容量检查**的 `llm.stream()` 调用，摘要请求自己先把上下文
撑爆。实测一例连续 4 次被拒，每次都是 `you requested 1475631 tokens`（窗口 1,048,576）——
重试无效，因为区间从未变过。本插件修的就是这个唯一卡点；顺带一条被证伪的传言：
「缺 `request/header` 导致压不动」不成立，生产日志里无 header 的会话被宿主单次调用压成功过。

## 工作方式

- 只装饰宿主压缩后端唯一的子类化钩子 `summarize()`。选段、
  `compaction/start → compaction/summary → user/message(replace) → compaction/end` 事务、
  收缩判据、保留策略全部仍是宿主代码；插件不写任何会话文件。
- 区域装得下 → 原样交给宿主，行为与未安装时一致；装不下 → 按**原子轮次组**（一条 `user`
  消息与其后的 `assistant`/`tool-result` 永不拆开，不会切断工具调用/结果配对）分段，段间用宿主
  自己的 `<compacted-summary>` 框架携带上一段的合并检查点，**最后一段的输出就是整段历史的
  检查点**，不会额外发一次「整合请求」。
- 分段预算同时受两条约束，取较小值作为每段目标：
  1. **单段绝对上限 `maxChunkTokens`（默认 120,000 heuristic tokens）**：即使目标模型有 1M 窗口，
     也不把单段做得过大，避免上游网关对超大请求返回 550 之类的错误。
  2. **目标模型窗口预算**：`messageBudget = contextWindow - maxTokens`，按安全系数折算后，再扣除
     system 前缀、tools、携带的检查点和 compaction 指令。
  安全系数 = `max(配置下限 2, 本会话历史压缩实测的 provider 实价 ÷ 计划器估价)`，按
  `maxSafetyFactor`（默认 8）封顶。两份生产日志的实测比值是 **1.95 / 2.02**——chars/4 启发式在
  中文会话上系统性低估约一倍，所以下限是 2 而不是 1。首次成功之后，该会话用自己的实测比值，
  不再靠猜。
- 单个不可拆的轮次组超过 `maxChunkTokens` 但仍在窗口预算内时，允许它独占一段；只有超过窗口预算
  才放弃拆分。规划器和发送前校验使用同一套公式（含 static prefix / checkpoint / 指令），不会再出现
  “规划通过、校验拒绝”。
- 每段发请求前按同一个系数复核实际输入（含携带的检查点），超预算就**抛错**，不发注定被拒的请求。
- 任何拆不动的情形（模型没声明 `contextWindow`、单个轮次组自身超预算、`maxChunks` 触顶）都退回
  宿主原来的单次调用并写 `warn` 日志——失败可见，历史不动。

## 安装与配置

DSH 插件管理器安装 npm 包 `dsh-session-compactor`（或本地目录链接），重启应用，打开会话点
`/compact`。插件行的 `config` 全部可选：

| 键 | 默认 | 说明 |
|---|---|---|
| `mode` | `segment` | `report` 只记录判定、行为完全保持宿主原样 |
| `maxChunkTokens` | `120000` | 每段动态内容的目标上限（heuristic tokens）；`0` 表示不设绝对上限，只按窗口算 |
| `safetyFactor` | `2` | 启发式估价的安全系数下限；一般无需调整，绝对上限已兜底 |
| `maxSafetyFactor` | `8` | 安全系数封顶，防止一次压缩拆出几十段 |
| `maxChunks` | `0` | 单次压缩允许的最大分段数，`0` 不限 |
| `summaryCarryTokens` | `16384` | 为携带上一段检查点预留的 token 数 |
| `probeLog` | `true` | 把激活与判定写进 `<插件目录>/activation.log` |

摘要目标模型沿用宿主的 `BasicCompactionConfig`（`summarizationProvider` /
`summarizationModel` / `maxTokens` / `modelPolicies`），本插件不设第二套目标配置。

## 自检

桌面端宿主日志不落盘，插件把每一步判定写到 `<插件目录>/activation.log`，一行一个决策点：

```
patched BasicCompactionEngine via apply/registry:compaction-basic   ← 装上了
decision: … window=1048576 budget=983040 safety=2.00 region=724538 fits=false
session-compactor: 724538 tokens exceed … summarizing in 2 segments …        ← 真的分段了
2 segments carried into the final checkpoint                                  ← 闭合
```

只有 `apply/registry: store=N entries=M，没有 compaction provision` 且始终无 `patched` =
挂载没成功，把这一行（含 N）反馈出来即可定位。`falling back` / `delegate:` 行 = 退回宿主单次
调用，历史不会被改动。用 `probeLog: false` 关闭。

## 装载机制（给改代码的人）

桌面端各 bundle 是互不可见的 loader entry（兄弟 fiber）：`ctx.compaction` 属性直取只沿 fiber
祖先链、`ctx.get` 只认 isolate 隔间键、跨 entry 的 `inject` 回调永不触发。本插件因此直读**全树
共享**的 `ctx.reflect.store`，按 `impl.name === 'compaction'` 匹配——隔间化只改 `impl.isolate`
不改 `impl.name`，所以对隔离免疫。两个易错点：store 的键是 **Symbol**（`Object.values` 读空，
必须 `Reflect.ownKeys`）；启动时序上本插件行可能排在 compaction-basic 之前，首扫落空就 500 ms
× 240 次有界轮询补齐（`unref`，不拖进程退出）。

## 实测记录

- **真机**（桌面端，1549 轮超大会话）：`/compact` → `region=724538 fits=false` → 2 段 →
  `2 segments carried into the final checkpoint`，39 秒完成，原会话日志逐条比对零改写。
- **离线重放**（真实 `dsh-session` / `dsh-token-meter` / `dsh-compaction-basic` 代码跑等价事务，
  摘要调用由替身记录，会话以 A/B 指代）：
  - 会话 A @1,048,576 / 65,536 → 2 段，每段折算 provider 口径 892,531 / 518,582 ≤ 预算 983,040，
    覆盖 3,702/3,702 每条恰好一次；对照宿主不拆的结果就是那条 1,410,095 的拒收。
  - 会话 B 压缩前现场 @262,144 / 65,536 → 8 段，合计折算 ≈ 922,086，与生产实测单发 912,439
    差 1%（差额是重复携带的检查点）。
  - 同一现场 @1,048,576（装得下）→ 只发 1 次、输入与宿主原样一致；折算 912,420 对比实测
    912,439，误差 0.002%——折算口径就是 provider 口径。
- **单元测试** `node --test`：50 项（49 过 + 1 项仅在能读到宿主 `dsh-token-meter` 源码时运行的
  估价对齐守卫）。

## 已知限制

- 下限 2 按本机两份 DeepSeek 中文日志定，**不是普适上界**。真实比值超过它的会话，某一段仍会
  被 provider 拒收（整次压缩失败、历史不动）；`maxChunkTokens` 默认 120k 已为 1M 窗口留足余量，
  如上游对单段还有更低限制，可下调 `maxChunkTokens`，通常不需要动 `safetyFactor`。
- 分段把「一次预热前缀缓存」变成 k 次调用，第 2 段起缓存命中率下降——这是「先能压下来」换取的
  代价；系数从 1.25 提到 2 后同样会话段数约 ×1.6。
- 装饰原型方法，对该上下文里**所有**会话生效；装得下的会话路径不变。
- 未提供侧栏按钮——`/compact` 命令已存在且共用同一条路径。
- 图标 `icon.svg` 只做了结构自检，渲染后的外观未经验证。

## License

MIT
