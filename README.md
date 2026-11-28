# dsh-session-compactor · 分段压缩

让「待摘要的历史放不进单次请求」的会话也能完成上下文压缩。

## 它解决什么

DSH 的压缩事务本身不要求会话有 `request/header`：`compactNow`（`/compact`）走的是
`selectCompactableRange(session, meter.measure(session), 0)`，只读 surface。真正卡住超大会话的是
**摘要请求自己先把上下文撑爆**——`dsh-compaction-basic` 的默认摘要器把整段历史 + 系统提示 + 工具
schema 重放成**一次** `ctx.llm.stream()` 调用，容量检查一次都没有。

本插件只装饰那一个钩子（宿主注释里写明 `summarize()` 是「the sole subclass customization hook」）：
区域装得下时原样交给宿主；装不下时把区域拆成多段依次摘要，段与段之间用宿主自己的
`<compacted-summary>` 框架把上一段的合并检查点带下去，因此**最后一段的输出就是整段历史的检查点**
（不会额外再发一次「整合请求」）。选段、事务、
`compaction/start → compaction/summary → user/message(surfaceOp:replace) → compaction/end`、
收缩判据（`framedSummaryTokenCount < shadowedRouteTokenCount`）全部仍是宿主代码。

## 行为

- 分段依据是**目标摘要模型**的容量：`ctx.llm.resolveModelInfo(provider, model).context.contextWindow`
  减去该次调用自己的 `maxTokens`，再乘安全系数。
- 安全系数 = `max(配置的 safetyFactor（默认 2）, 本会话历史 compaction/summary 的「provider 实价 ÷
  计划器估价」比值)`，再按 `maxSafetyFactor`（默认 8）封顶。比值取自同一条 `compaction/summary` 事件里
  的 `usage.inputTokens` 与 `shadowedTokenCount`：本机两份生产日志给出 **2.0217**（会话 B 成功那次）和
  **1.9461**（会话 A 被拒那次：provider 计 1,410,095 消息 token，计划器估 724,538），所以启发式
  chars/4 在中文会话上系统性低估约一倍——默认下限取 2，而不是宿主估算的 1×。
- 「路由实价 / 启发式估价」（`tokenMeter.measure().nodes`）这一锚点**已删除**：在会话 A 上它算出
  705,340 / 724,538 = 0.97，而同一批内容重放给 provider 的真实价格是 1.95×——它量的是带前缀缓存的增量
  记账，不是整段重放的单价，用它只会误导。
- 切分以「原子轮次组」为单位：一个 `user` 消息 + 其后所有 `assistant`/`tool-result` 永不拆开，
  因此不会切断工具调用/结果配对。
- 前缀取舍顺序：保留工具 schema（首段可复用 provider 前缀缓存）→ 丢工具留系统提示 → 两者都丢。
  只有当剩余预算连一个轮次组都装不下时才会走到第三步，且绝不丢弃任何区间消息。
- 区域估价优先用注入进来的宿主估算器 `ctx.tokenMeter.estimateMessage`（`inject` 里已声明
  `tokenMeter`；拿不到时用本插件自带的同名实现，二者由 parity 测试逐样本对齐）。
- 每段发请求前再算一次实际输入（含携带的检查点），并按**同一个安全系数**放大后与窗口比对，超预算就
  **抛错而不是发出一个注定被拒的请求**。这条硬拦原先用裸启发式比窗口，等于形同虚设，已修。
- 分段产生的结果不带 `llmStreamCall` 标记，也不带 `usage`：多次调用不能冒充一次可重建的流式调用。
- 任何「拆不动」的情形（模型没声明 `contextWindow`、单个轮次组过大、`maxChunks` 触顶）都退回宿主
  原来的单次调用，并写一条 `warn` 日志说明原因——失败可见，历史不动。

## 配置

插件行的 `config`（全部可选）：

| 键 | 默认 | 说明 |
|---|---|---|
| `mode` | `segment` | `report` 只记录判定、行为完全保持宿主原样 |
| `safetyFactor` | `2` | 启发式估价的安全系数下限，最小 1；纯中文会话可调到 2.5~3 |
| `maxSafetyFactor` | `8` | 安全系数（含历史实测比值）的封顶，防止一次压缩拆出几十段 |
| `maxChunks` | `0` | 单次压缩允许的最大分段数，`0` 表示不限 |
| `summaryCarryTokens` | `16384` | 为「携带上一段检查点」预留的 token 数 |
| `probeLog` | `true` | 把激活与每次判定写进插件目录的 `activation.log`（桌面端唯一的可见通道） |

摘要模型本身沿用宿主的 `BasicCompactionConfig`（`summarizationProvider` / `summarizationModel` /
`maxTokens` / `modelPolicies`），本插件不新增第二套目标配置。

## 本机实测（只读，未写任何会话文件）

用开发机的验收台（真实 `dsh-session` / `dsh-token-meter` / `dsh-compaction-basic` 代码跑等价于
`compactNow` 的完整事务，摘要调用由替身记录、不发真实请求；验收脚本不属于插件分发内容）对两份
生产会话日志做了重放。会话以 A/B 指代：

- **会话 A**（反复失败的那个超大会话）：4 次 `compaction/end(error)` 全是 provider 拒收
  `you requested 1475631 tokens (1410095 in the messages, 65536 in the completion)`，窗口 1,048,576。
  同一区间的计划器估价 724,538 → **真实比值 1.9461**。它没有成功的 `compaction/summary`，所以
  `summaryRatio` 取不到锚点，靠下限 2 兜住。
- **会话 B**：一次成功的 `compaction/summary`，`usage.inputTokens` 912,439 / `shadowedTokenCount`
  451,313 → **真实比值 2.0217**。

分段验收（安全系数 2）：

- **会话 A**（有 `request/header`，surface 3704 节点）@1,048,576 / 65,536 → 拆 **2 段**：启发式
  458,625 与 266,472，按 1.9461 折算 provider 口径 **892,531 与 518,582**，都在单次消息预算 983,040 内
  （第 1 段余量 9.2%）。覆盖 3,702/3,702 每条恰好一次；事务
  `compaction/start → compaction/summary → user/message(replace) → compaction/end` 全 ok；原日志
  10,866 条逐条比对零改写（唯一差异是 `Session.create` 自己补的 `session/end-seed`）。对照宿主不拆的
  结果就是那条 1,410,095 的拒收。
- **会话 B** 压缩前的现场（该会话此前已被应用自己压过一次，surface 现在只剩 8 节点 / 4,607
  tokens，所以要截断重放 `seq ≤ 10690` 才还原成超大会话）：截断后 `request/header: NONE`、3441 节点 /
  451,313 tokens，@262,144 / 65,536 → 拆 **8 段**（每段启发式 53,702–57,894，×2 投影 ≤ 115,788，预算
  196,608），3,439/3,439 每条恰好一次，事务闭合。8 段折算 provider 口径合计 ≈ 922,086，和生产实测
  那次单发的 912,439 差 1%（差额是重复携带的检查点）——折算口径对得上。
- 同一压缩前现场放到 1,048,576 / 65,536（装得下）：只发 **1 次**调用（3,439 条消息、451,313 启发式），
  输入与宿主原样一致；按 2.0217 折算 **912,420**，而生产那次真实计数是 **912,439**，误差 0.002%。
  这也是「缺 `request/header` 并不妨碍压缩」的直接证据。
- 单元测试 `node --test`：46 项全绿。含把本插件估价函数与宿主
  `dsh-token-meter/lib/types/estimate.js` 的 `estimateMessage` 逐样本对齐（CJK、图片引用、`tool-call`、
  未知块），安全系数下限 2、历史比值锚点、封顶、宿主估算器优先、无 meter 回落、检查点硬拦随系数缩放，
  以及桌面装载形状：根 fiber 没有 `compaction` 时不误挂、启动时已存在的 agent 被补挂、
  `agent/created` 监听器遇到敌意作用域不得抛、**Symbol 键的 `reflect.store` 交出隔间藏起来的引擎**
  （`Object.values` 会漏掉 Symbol 键，这条单测就守着 `Reflect.ownKeys` 的修法）、
  `probeLog: false` 时不写任何文件。

## 已知限制

- **分段路径已在真机验证通过**（2026-11-28，`activation.log` 12:56–12:58 UTC）：
  `patched BasicCompactionEngine via apply/registry:compaction-basic`（首扫命中）；第二次 apply 时
  compaction 尚未提供（`store=22 entries=227，没有 compaction provision`），8 秒后轮询补挂
  （`registry-scan:compaction-basic`）——两条挂载通道都真实命中过。随后 `/compact` 在
  会话 A 上 `region=724538 fits=false → summarizing in 2 segments (content budget 440948)`，
  39 秒后 `2 segments carried into the final checkpoint`，与离线验收预测（2 段）一致。
  分段后每段仍是同一模型的普通请求，摘要质量取决于模型本身，插件只保证不超预算。
- 分段会把「一次预热前缀缓存」变成 k 次调用，第 2 段起前缀不再与最后一次路由请求一致，
  缓存命中率下降——这是「先能压下来」换取的代价。安全系数下限从 1.25 抬到 2 之后，同样的会话段数
  约 ×1.6（会话 B 压缩前现场 5 段 → 8 段），调用数随之增加。
- 下限 2 是按本机两份日志（1.95 / 2.02）定的，**不是普适上界**。纯中文、无缓存的会话真实比值可能超过
  2；那时某一段仍会被 provider 拒收，整次压缩失败（历史不动、错误进 `compaction/end`），把
  `safetyFactor` 调到 2.5~3 再试即可。第一次成功之后 `summaryRatio` 会用该会话自己的实测比值，不再靠猜。
- 单个轮次组本身超过预算时（例如一次请求就塞进 300K tokens 工具结果）插件不会硬拆，
  因为拆开会破坏工具配对；此时退回宿主路径，并在日志里给出具体 token 数。
- 插件通过装饰宿主压缩类的 `summarize` 原型方法生效，因此对该上下文里**所有**会话生效；
  装得下的会话路径不变。
- 未提供侧栏按钮——`/compact` 命令已存在且共用同一条路径。
- 图标 `icon.svg` 只做了结构自检（良构、自包含、无 `text`/`script`/外链、714 字节）；本机没有可用的
  浏览器，**渲染后的外观未经验证**，插件页与列表行的实际显示需要你在安装后自己看一眼。

## 装载：桌面端的 `compaction` 不在本插件 fiber 的可见性链里

真机实测（`activation.log`）走了两轮否定结论才定位到正确通道：

- 2026-11-27 23:30–23:32（根/agent 作用域 inject 版）：`agent/created: 已注册 compaction 等待`
  注册上了但回调一次都没触发；同窗口 `/compact` 仍走宿主单次调用（会话日志 23:31、23:32 两次都是
  `1410095 in the messages` 被拒）。
- 2026-11-28 12:31–12:35（loader entry `entry.ctx.get('compaction')` 版）：`扫了 227→229 个 entry，
  没有 compaction`，连续 ~4 分钟零命中。

两个否定结论指向同一个根因——cordis 的服务可见性：

- bundle 的 patch 行由 `cordis-plugin-include` / `cordis-plugin-loader` 挂成 **loader entry**；
  `compaction-basic`（dsh-base patch 第 355 行）与 `command-compact`（第 360 行）各自一个 entry，
  互为**兄弟 fiber**。
- `ctx.compaction` 属性直取走「fiber **祖先链**向上遍历」（真 cordis 的 reflect 代理实现）：
  compaction 的 provision 落在兄弟 entry 的 fiber 上，不是本插件 fiber 的祖先，遍历到顶就抛
  `cannot get property "compaction" without inject`。
- `ctx.get(name)` 走 `store[ctx[isolate][name]]`（真 cordis 的 reflect 注册表查表）：非隔离服务在**本插件
  fiber 的 isolate 映射**里没有对应键时返回 undefined。`entry.ctx.get('compaction')` 之所以也全空，
  是因为遍历的是各 entry 的 ctx，而 `get` 只认 isolate 键——12:31 那轮的结构性失败就在这里。

正确通道不做服务发现，直接读**全树共享**的注册表 `ctx.reflect.store`。三条离线实测把它钉死：

- `reflect.store` 用 **Symbol 作键**（实测 `Symbol(compaction)`），每条 impl 记录带
  `{ uid, name, value, ctx, check, isolate, dependents }`，`impl.name` 恒为服务名 `'compaction'`，
  与 isolate 隔间键无关（隔离只改 `impl.isolate`，不改 `impl.name`）。
- 这个 store 是**全树同一份**：从兄弟 fiber 实测 `ctx.reflect.store === root.reflect.store`，
  在 compaction 由另一个兄弟 fiber 提供时，扫本插件 fiber 的 store 一样能扫到它。
- 因此 `Object.values(store)` 是错的（它跳过 Symbol 键，12:31 那版即便命中 store 也会读空）；
  必须用 `Reflect.ownKeys(store)` 枚举。这一版已改，并有 Symbol 键的单测守住。

挂载路径：`apply` 先扫一遍 `ctx.reflect.store`（via `apply/registry`），命中第一条
`impl.name === 'compaction'` 的记录就装饰它所属类的原型（`Symbol.for('dsh-session-compactor.segmented')`
幂等，不叠层）。启动时 compaction-basic 可能还没激活（本插件行排在它前面），扫不到就每 500 ms
有界轮询（via `registry-scan`）、至多 120 秒（`unref`，不拖进程），dispose 时清掉轮询。轮询噪声用
`store=N entries=M` 形状变化门控，只有形状变了或最终放弃才写一行，不再每扫必写。store 扫不到时，
退而遍历 `loader.entries()` 的 fiber provisions（BFS `fiber.provisions` / `fiber.children`）与
try/catch 属性直取作兜底。原有三条路径（根 `ctx.inject` / 根 `ctx.get` / `agent/created` +
`agents.list()`）原样保留，给 headless 等服务确实可见的拓扑兜底。
调 `llm` / `tokenMeter` 时优先用引擎自己的 `ctx`（宿主 `summarizeWithLlm(this.ctx, …)` 用的就是它），
其次传入的作用域，最后才是插件 fiber 的 ctx。

离线端到端实测（用真 `@deepseek-ai/cordis` + 真 `dsh-compaction-basic` 搭的复现脚本，
`probeLog:false` 不碰 `activation.log`）：引擎已就位时首扫即挂上、
summarize 先 `resolveModelInfo` 再分段 `stream`；引擎晚到 300 ms 时轮询在 1.5 s 内补挂、同样分段——
后者正是桌面端「插件行排在 compaction-basic 前」的时序。

`agent/created` 的监听体整体包在 try/catch 里：宿主用 `ctx.serial(carrier, 'agent/created', …)`
串行等待监听器，本插件绝不能让它 reject。

## 诊断探针

桌面端宿主日志不落盘（`dsh-app-boot` 只在启动抛错时才把 warn/error 收进
`StartupError`），渲染进程的 devtools 也看不到宿主，所以插件把激活与每次判定写到
`<插件目录>/activation.log`：一行一个决策点（`apply` / `attach attempt` / `patched <类名>` /
`decision: … window=… budget=… safety=… region=… fits=… meter=…` / 各条 `falling back` 原因）。
文件超过 256 KB 自动重建；写失败静默忽略，绝不影响压缩。用 `probeLog: false` 关掉。

## 安装与自检

在插件管理器里安装本目录（本地目录安装是链接检出，`files` 不过滤它，**改完代码只需重启应用，
不用重装**）。装完在 `cordis.patch.yml` 的对应行确认 `config`，然后重启应用并**打开一个会话**
（agent 作用域要等 `agent/created` 才出现）。生效的证据在 `<插件目录>/activation.log`：

```
apply: mode=segment safety=2 cap=8
ctx.get("compaction") returned nothing at apply time     ← 桌面端正常，服务不在根作用域
apply/registry: store=N entries=M，没有 compaction provision  ← 启动早期 compaction-basic 还没激活，正常
agent/created 事件到达
agent/created: 已注册 compaction 等待
attach attempt (registry-scan:store): engine=BasicCompactionEngine
attach (registry-scan:store): llm 取自 engine.ctx, tokenMeter=host
patched BasicCompactionEngine via registry-scan:store
decision: deepseek-account/deepseek-v4.1-flash window=1048576 maxTokens=65536 budget=983040 safety=2.00 region=724538 fits=false meter=host
session-compactor: 724538 tokens exceed the 983040-token budget … summarizing in 2 segments …
```

只看到 `apply:` 一行 = 插件没被加载（查插件管理器那一行的状态）；一直只有
`apply/registry: store=N entries=M，没有 compaction provision` 且无 `patched` = 全树注册表里始终没有
compaction（把 `store=N` 的 N 给我，N=0 说明宿主不是这套 cordis 拓扑）；有 `attach attempt` 但接着
`attach FAILED` = hook 定位失败（把那行给我）；有 `patched` 却看不到 `decision:` = `/compact` 走的不是
这个实例。宿主日志面板在桌面端不存在，所以这个文件是唯一通道。

对超大会话点 `/compact`：正常时 `activation.log` 里先出现 `decision: … fits=false`，
会话日志里跟着 `compaction/start → compaction/summary → user/message(replace) → compaction/end`。
若看到 `falling back` / `delegate:` 一类行，说明退回宿主单次调用，历史不会被改动。
想先观察不改行为，可把 `mode` 改成 `report` 再重启。


## 红线

不改写、不删除、不重排 `sessions/` 下任何文件；不清任何缓存；不碰 `dsh-lifecycle-cache-cleaner`。
压缩失败时历史保持原样，原因写进日志和 `compaction/end` 的 `error` 字段。
