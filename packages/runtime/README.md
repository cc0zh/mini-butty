# @mini-butty/runtime (Stage 3.1)

`@mini-butty/runtime` 在 `@mini-butty/engine` 公开 Execution Host 能力之上提供阶段 3.1 最小会话运行时：基于原版 Pi SDK JSONL 文件与独立轻量 JSON 目录索引实现会话持久化、跨进程重开与最小崩溃对账。

## 核心设计原则

1. **隔离目录与存储结构**
   - 必须显式传入 `dataDir`（绝对路径）；缺失、空白、相对路径或指向 `~/.pi` / `PI_CODING_AGENT_DIR` 时直接拒绝，绝不回退默认 Pi 目录。
   - 磁盘布局：

     ```text
     <dataDir>/
       runtime.lock                        # 单写者进程锁（含 stale PID 回收检查）
       index.json                          # 轻量 JSON 目录索引（同目录临时文件 + 原子重命名替换）
       projects/<slug>_<sha256>/sessions/
         <timestamp>_<sessionId>.jsonl     # 原版 Pi SDK SessionManager JSONL 对话文件
     ```
   - 索引更新在 Runtime 内串行化并通过同目录临时文件原子替换，避免多项目/多会话并发互相覆盖索引；不把索引与 JSONL 捆绑为同一事务。
   - 逻辑会话区别于运行实例：`unload()` / `unloadSession()` 释放内存与工具资源，不删除磁盘 JSONL 或索引条目；Runtime 无自动物理删除。
   - 空会话在首条 user/assistant 消息前 Pi 尚未建立 `.jsonl` 文件，重开时保留原 `sessionId`；索引缺失（当 `projects/` 非空时）、索引损坏、JSONL 缺失/损坏或身份/路径越界均失败关闭，绝不静默创建替代历史。

2. **原始 JSONL 隐私边界与后台凭据注入**
   - **禁止包装或改写 `SessionManager.appendMessage`**：无 Proxy、无猴子补丁、无原地抹除 `assistant toolCall` 参数，确保模型多轮上下文记忆完整。
   - **敏感凭据走后台注入、不进模型工具参数**：使用 `createInMemoryCredentialStore` 与 `createCredentialBoundTool` 时，模型可见工具 Schema 仅暴露业务字段或非敏感引用；凭据仅在宿主执行端绑定，不进入 `prompt`、`schema`、`transientContext`、事件、`index.json` 或 JSONL。
   - 复用 Execution Host 的工具结果（含正常返回与报错）、`details`、压缩摘要及对外读取视图（`getMessages()` / `readSessionHistory()`）脱敏与限量，确保后台注入的模拟凭据不会回传模型或写入磁盘。
   - **原始 JSONL 隐私边界**：磁盘上的原始 `.jsonl` 保留模型发出的非凭据 `assistant toolCall` 业务参数，且**不保证对用户任意自由文本正文做自动脱敏**；对外展示应使用 `session.getMessages()` 或 `runtime.readSessionHistory()` 提供的脱敏读取视图。

3. **忙时内存 FIFO 队列与 `abort()` 清队**
   - 会话忙时默认采用每会话独立的内存有界 FIFO 队列（`busyPolicy: 'queue'`，默认 `maxQueueSize: 32`，可选 `busyPolicy: 'reject'`），不依赖 Pi 隐式 `steer`/`followUp` 队列。
   - 每条已接收 `send()` 独立结算：未执行的排队项在 `abort()`、单条 `signal` 中止、`unload()` 或 `runtime.close()` 时立即通知调用者（`executed: false, outcome: 'aborted', cancellationReason, events: []`），零出站请求、零假运行事件、零遗留 Promise。
   - `abort()` 同步阻止继续出队、清空当时全部待发队列并立即中止当前运行或压缩，等待安全收敛后会话可继续复用；迟到事件无法复活已取消任务或污染重开实例。

4. **重开核权与崩溃中断对账（严禁自动重放）**
   - 每次 `openSession()` 均依据可信 `project.projectId`、`project.workspace` 与调用方当前传入的最新 `tools`/`policy` 重建 Execution Host（无授权默认拒绝，绝不从历史恢复权限）。
   - 执行前先在 `index.json` 记录 `in_flight` 在途状态；若执行后索引结算写失败，实例会立即在内存进入阻断的 `interrupted` 状态并清空待发队列，杜绝未处理前的 `send()`/`compact()`/`unload()`/`close()` 洗白为 `idle`。
   - 异常重启后若存在未结算 `in_flight` 状态或有效投影分支（通过 Pi 官方 `buildSessionProjection` 计入 `context_edit` 豁免）仍存在无结果 `toolCall`，`getSession()` / `reconcileSession()` / `openSession()` 均不发送任何模型或工具请求，只标记为 `status: 'interrupted'` 并附带可能存在未知副作用的明确提醒，**严禁自动重跑工具**。
   - 处于 `interrupted` 状态的会话会阻塞 `send()` 与 `compact()`，需调用方显式调用 `resolveInterruption({ strategy })`（`'acknowledge'` | `'close-unpaired-tool-calls'` | `'discard-unsettled-turn'`）后方可继续。同一已加载 `RuntimeSession` 实例内已成功执行的永久撤权（`revokeTool` / `revokeAllTools`，含临时隐藏或恢复异步间隙期间撤权）在 `resolveInterruption()` 重建 Host 时保持单调收缩、绝不重新授予；仅显式 `unload()` 后再 `openSession()` 时才依据新传入 `policy` 重新授权。

5. **状态机与实例所有权收敛（阶段 3.1.1 / 3.2.3）**
   - `SessionRegistry`（`src/registry.ts`）在首个 `await` 前按 `sessionId` 同步占坑（`opening` / `loaded` / `unloading`）与 token 校验，杜绝并发 `openSession()` 双实例与旧卸载误删新实例。
   - `RuntimeSessionImpl`（`src/sessionInstance.ts`）通过单一判别联合 `SessionLifecycleState`（`idle` / `running` / `aborting` / `interrupted` / `resolving` / `unloading` / `unloaded`，`src/lifecycle.ts`）裁决全部生命周期；`resolveInterruption()` 在首个 `await` 与 JSONL 编辑前同步获取独占 `resolving` 权，阻断并发二次恢复及期间的 `send()`/`compact()`，并赋予 `unload()`/`close()` 抢占优先权与临时未接管 Host 的确定性回收；`ActiveRunHandle` 通过单一 `executionStage`（`pre_host` → `run_started` → `in_host` → `host_finished`）与 `done` 信号显式区分未进入 Host、正在 Host 执行与 Host 已结束等待结算：`unload()` / `unloadSession()` / `close()` 对处于 `pre_host`（如正在等待共享 `index.json` 串行写入队列）、`run_started`（回调内取消/卸载）或 `host_finished` 的运行等待其确定性完成撤销写盘、单次终态结算与 `done` 收敛后再释放槽位与锁，仅对真正仍处于 `in_host` 且超出 `disposeGracePeriodMs` 的不合作运行标记 `interrupted`（`unsettled_run`），彻底消除执行前卸载误中断且绝不掩盖真实超时中断。
   - 专项验证命令：`pnpm verify:runtime-soak`（独立离线长跑，与 Engine `verify:soak` 分离，按发送时记录预期并在结算时核对）。

6. **消息投递编号、即时回执与单条队列操作（阶段 3.2.1）**
   - **回执与兼容边界**：`send(input, options)` 保持原有等待终态结果语义（兼容原有 `runId` 行为并在结果中补充 `deliveryId`）；新增 `deliver(input, options)` 与 `send()` 共用同一受理逻辑，立即返回 `RuntimeDeliveryReceipt`（含 `deliveryId`、`runId`、`initialStatus`、`deduplicated`、排队时的 0-based `queuePosition` 及可独立等待的 `result`）。会话空闲立即出队运行时 `initialStatus === 'running'`，忙时入队期间报告 `initialStatus === 'queued'`，绝不虚报已运行。排队期间的 `runId` 为受理时分配的预留值（实际出队执行沿用该值；若在排队期间被撤回或取消，终态仍保留该预留 `runId`）。受理时一次性提取 `input`、显式 `runId` 与 `transientContext` 快照供摘要和执行共用，不冻结或改动调用方对象，并保留原始 `signal` 与 `onEvent` 回调语义；内部结算值、首位调用方、每位并发重试者与后续缓存各自获得独立的结果快照，互不污染。
   - **去重范围与冲突检测**：`deliveryId` 可显式传入或自动生成，仅在**当前已加载会话实例内存**中生效（`src/delivery.ts` 的 `DeliveryLedger`），不写入 `index.json` 或 Pi JSONL，实例 `unload()` / `close()` / 进程重启后释放，不同会话实例互不影响。去重键校验 `input`、显式 `runId` 与规范化 `transientContext`：重试须保持原显式 `runId` 传参方式（首次显式传入 `runId` 则重试须传同值，首次省略则重试也应省略并复用首次分配的预留 `runId`）。同 `deliveryId` 同内容重试复用原状态/终态（含 `aborted` 与 `withdrawn`），不额外占队位、不重发模型/工具请求，且不被第二次调用的 `signal` 误取消；同号不同内容抛出 `DELIVERY_CONFLICT` 且不影响原投递。所有被拒收的调用（如 `QUEUE_FULL`、`SESSION_BUSY`、`SESSION_INTERRUPTED`、`INVALID_CONFIG`、`DELIVERY_CONFLICT`）均不记为已受理。
   - **有界记录与淘汰策略**：仍在队或正在执行的 `deliveryId` 在生命周期内始终有效、不会被淘汰；已结算记录按结算顺序最多保留最近 **128** 条，超出后淘汰最早已结算记录（释放后同号可重新作为新投递受理）。已结算缓存不回放 `events`（清空为 `[]`），也不保留 `onEvent` 回调或原始 `transientContext` 文本，仅保留终态摘要字段与结果。
   - **单队列只读快照与单条撤回**：直接复用每会话唯一内存 FIFO 与取消结算实现，`getQueueSnapshot()` 返回冻结的只读待发视图（`deliveryId`、`runId`、0-based `position`、`enqueuedAt`），调用方不可修改内部队列；`withdrawDelivery(deliveryId)` 从待发队列移除单条消息并立即以 `cancellationReason: 'delivery_withdrawn'` 结算（零模型请求、零工具、零事件、零 JSONL 记录），保留其他待发项顺序且不干扰正在运行的任务；若该投递已出队进入运行或已结算/已撤回/不存在，则明确返回 `{ withdrawn: false, status, reason }`，绝不误停运行。

7. **实时只读状态与队列查询（阶段 3.2.2-A）**
   - **组合只读查询视图**：`listSessions(filter?)`、`getSession(identity)`（以及 `reconcileSession` / `resolveInterruption` 返回值）在保持原有 `PersistedSessionSummary` 持久化字段与 `status`（`'idle' | 'in_flight' | 'interrupted'`）语义的前提下，组合当前实例的实时字段 `phase`、`isBusy`、`queueLength` 与 `activeRun`（仅在 `'running'` / `'aborting'` 时返回 `{ runId, kind, startedAt, deliveryId? }`，区分 `'prompt'` 与 `'compact'`；手动压缩不含 `deliveryId`，排队预留编号绝不提前显示为 `activeRun`）。
   - **Runtime 级队列查询**：`getSessionQueue(identity)` 按与 `getSession` / `readSessionHistory` 一致的 `projectId`/`workspace` 所有权规则校验，已加载时直接复用 `session.getQueueSnapshot()`，未加载或 `opening`/`unloading` 时返回冻结空数组 `[]`，未知会话抛出 `SESSION_NOT_FOUND`。
   - **阶段与空值契约**：`phase` 取值明确区分为 `'unloaded'`（未加载，需结合 `status`/`interruption` 查看持久化中断状态）、`'opening'`（加载/创建中，`isLoaded: false`）、`'idle'`、`'running'`、`'aborting'`、`'interrupted'`（已加载待处理）、`'resolving'`（中断恢复中）、`'unloading'`（卸载中，`isLoaded: false`）与 `'unknown'`（无有效实例且无法判定时的防御回退）。查询不隐式创建/重开会话、不触发模型或工具调用、不为实时字段写入 `index.json` 或 JSONL，也不返回提示正文、工具参数、回调或底层实例；跨实例重开与并发卸载交错下只从同一纪元实例读取，避免拼接不同纪元状态或阻塞在业务执行/卸载释放上。
   - **范围限制**：阶段 3.2.2-A 不包含历史消息分页与稳定条目读取（3.2.2-B，保留既有 `readSessionHistory()`）以及 Runtime 级事件订阅（3.2.2-C），也不根据无依据的猜测推断更细粒度的工具/生成子阶段。

8. **只读分支可见正文读取与分页（阶段 3.2.2-B）**
   - **只读入口与职责边界**：`runtime.readSessionMessages(options)` 与 `runtime.readSessionMessage(options)` 仅接收业务身份（`projectId`、`sessionId`、可选 `workspace`）和查询参数，不接受任意文件路径、工具配置或脱敏覆写，不暴露 Pi `SessionManager` 或原始记录；由 Engine 负责校验 JSONL、遍历当前持久化分支并应用全链 `context_edit`，由 Host 先执行对外安全处理后再提取可读正文，Runtime 负责身份鉴权、分页与分段切片。保留 `readSessionHistory()` 与 `getMessages()` 的现有模型上下文语义。
   - **查询范围与可见性规则**：
     - 以 Pi `SessionEntry.id` 作为稳定 `entryId`（独立于 `runId` 与 `deliveryId`）。
     - 仅沿当前持久化分支（leaf → root）返回带有非空白可读正文的 `user` / `assistant` 文本，保留原始缩进、换行与多段顺序（多段非空文本块按序以 `\n` 拼接），跳过纯空白及非正文块，不返回思考（`thinking`）、工具调用参数（`toolCall`）、工具结果（`toolResult`）、系统消息（`system`）、压缩摘要（`compactionSummary`）、旁支、回退退出记录或被 `context_edit(null)` / `discard-unsettled-turn` 弃置的条目。
     - 压缩仅影响模型投影，当前分支上压缩前的原文仍可读取；整条持久化分支上的 `context_edit`（含跨压缩边界的编辑）按时间顺序生效，以最终生效版本为准。
     - 仅读取已完整落盘记录：运行中已落盘的用户消息可读，内存排队项与未结算流式回复不进入历史；查询不自动加载 Host、不等待运行/打开/卸载锁、不触发模型/工具、不对账写盘、不改变 `index.json` 或 JSONL；空会话尚未落盘返回空列表（或单条 `MESSAGE_NOT_FOUND`），而 `transcriptCreated: true` 却缺文件或文件损坏时显式抛出 `TRANSCRIPT_MISSING` / `TRANSCRIPT_CORRUPT`。
   - **默认值、硬上限与偏移单位**：
     - 列表分页 `readSessionMessages`：按对话先后顺序返回最近消息；`limit` 默认 `6`（硬上限 `20`），`previewMaxChars` 默认 `2000`（硬上限 `20000`），`pageMaxChars` 默认 `16000`（硬上限 `64000`）。向前翻页使用严格排除锚点的 `beforeEntryId`（锚点不可见时抛出 `INVALID_CURSOR`）；单条超长首项按 `min(previewMaxChars, pageMaxChars)`（至少 1 个码点）切片以保证翻页前进不死循环；返回 `entryId`、`role`、可用 `timestamp`、`text`、`totalChars`、`truncated`、`contentHash`、`hasMore`、`nextBeforeEntryId`。
     - 单条分段 `readSessionMessage`：按 `entryId` 读取，默认 `offset = 0`、`maxChars = 20000`（硬上限 `30000`）；记录不可见抛出 `MESSAGE_NOT_FOUND`，非法分页/偏移/预算参数抛出 `INVALID_CONFIG`。
     - **偏移单位（`offsetUnit: 'codePoint'`）**：所有 `offset`、`maxChars`、`previewMaxChars`、`pageMaxChars`、`totalChars` 与 `returnedChars` 均以 **Unicode 码点（code point）** 计量，保证中文与 emoji（如 `🚀`）跨段切片不拆坏 UTF-16 代理对，按 `nextOffset` 连续拼接可精确还原可见全文；同时返回基于当前生效全文计算的 `contentHash`（SHA-256），当同一 `entryId` 的文本被 `context_edit` 替换后不会返回旧版缓存分片。
   - **冷读成本说明**：为遵守“不建第二套数据库、索引或缓存”边界，每次查询直接对持久化 Pi JSONL 执行只读冷扫描（时间与内存复杂度为底层 JSONL 文件字节数与条目数 `O(N)`），输出侧受上述条数与码点上限约束；因此长会话下输出大小有界，但底层冷读耗时随历史条目总数线性增长。

9. **进程内 Runtime 统一事件订阅（阶段 3.2.2-C）**
   - **订阅入口与筛选**：`runtime.subscribe(options, listener)` 仅在当前进程内存生效，支持全部（`{}`）、`projectId`、`sessionId` 或两者同时匹配（自动覆盖后续新建与卸载重开），`includeExecutionDetails` 默认 `false`，返回幂等退订函数；显式无效/空白/非法的筛选字段或未知属性会直接抛出 `INVALID_IDENTITY` / `INVALID_CONFIG`，绝不静默退化为全订阅。`runtime.close()` 后释放全部订阅且不再触发回调，并拒绝新增订阅（`RUNTIME_CLOSED`）。
   - **事件内容与隐私边界**：事件对象只读（`Object.freeze`），携带 `SessionRuntime` 实例内单调递增 `seq`（筛选后允许出现序号间隔）、`timestamp`、`type`、`projectId`、`sessionId`，按真实关系附带 `runId` / `deliveryId`。默认仅派发状态通知（`session_opened`、`session_unloading`、`session_unloaded`、`session_interrupted`、`session_interruption_resolved`、`delivery_queued`、`delivery_withdrawn`、`delivery_cancelled`、`run_started`、`run_finished`、`run_settled`）；仅当 `includeExecutionDetails: true` 时附加活动元数据（`tool_started`、`tool_finished`、`compaction_started`、`compaction_finished`）。不传播正文、`text_delta`、工具原始参数/返回、原始异常文本、`transientContext`、压缩摘要正文或凭据；调用方未传入 `onEvent` 时仍可订阅，且不影响原有 `send`/`deliver`/`compact` 的 `onEvent`。
   - **语义与顺序保证（含阶段 3.2.3 执行边界）**：仅真正入队等待的新增投递发 `delivery_queued`（其 `runId` 为预留值，不代表已执行；手动 `compact()` 无 `deliveryId`；自动压缩按 `mode: 'auto'` 附着于所属运行而不另起运行）；去重重试、冲突与拒收不产生事件；每条已受理投递有且仅有一个可识别终态通知（`delivery_withdrawn`、`delivery_cancelled` 或 `run_settled`），覆盖执行前写失败、取消、结算写失败与卸载超时（超时未确认结局不虚报成功，不越过卸载重开发出迟到事件）；对账/中断恢复仅在实际状态变化时发出。`run_settled` 在实例内存状态与索引结算更新之后、下一条运行启动之前派发；当 `kind === 'prompt'` 时，`run_settled` 显式携带与 `RuntimeSendResult.executed` 同源（源自 `hasEnteredHostExecution(executionStage)` 单一事实来源）的 `executed: boolean`，与 `outcome`（`'completed' | 'aborted' | 'failed' | 'unknown'`）和 `settled`/`interrupted`/`sessionStatus` 正交区分“是否进入实际 Host 执行”“结果如何”与“是否确定落盘结算”：例如 `run_started` 回调内同步取消为 `executed: false, outcome: 'aborted', settled: true`（若撤销写盘失败则为 `executed: false, outcome: 'failed', settled: false, interrupted: true`），SSE 到达后取消为 `executed: true, outcome: 'aborted', settled: true`，Host 结束后结算写失败为 `executed: true, outcome: 'failed', settled: false, interrupted: true`，卸载超时 past `disposeGracePeriodMs` 为 `executed: true, outcome: 'unknown', settled: false, interrupted: true`；手动 `compact()`（`kind === 'compact'`）不冒充消息投递，不含 `deliveryId` 与 `executed`。派发器对回调同步抛出、异步拒绝、永久 pending、事件对象篡改、回调内退订及重入触发均保持顺序与故障隔离（同一进程内不保证 CPU 密集型同步阻塞回调无阻塞）。
   - **推荐消费方式与非保证项**：建议先调用 `runtime.subscribe(...)` 建立监听，再通过 3.2.2-A（`getSession` / `listSessions` / `getSessionQueue`）读取初始状态快照；若异步查询期间收到相关状态/卸载通知，应舍弃旧快照并重新查询；需要正文时按需调用 3.2.2-B（`readSessionMessages` / `readSessionMessage`），当前不提供 `runId` 与 `entryId` 的精确映射，也不承诺跨进程事件回放、过滤后 `seq` 连续或全局事务快照。

10. **通用可选会话目标与独立持久化（阶段 3.3.1）**

- **公开能力与模块边界**：在 `SessionRuntime` 公开 `createGoal`、`getGoal`、`listGoals`、`updateGoal`、`pauseGoal`、`resumeGoal`、`cancelGoal`（实现内聚在 `src/goals.ts`，不向 `sessionInstance.ts` 添加目标状态分支）。Goal 完全独立于 Session 忙闲、运行队列与中断状态：`active` 仅表示目标有效，`resumeGoal` 不启动执行，`pauseGoal` / `cancelGoal` 不触发 `abort()`，读取与变更均不隐式加载 Host 也不发送模型请求。
- **六态演进与 3.3.1 开放边界**：`SessionGoalStatus` 按六态模型定义（`'active' | 'paused' | 'cancelled' | 'completed' | 'blocked' | 'waiting'`），其中 `'active' | 'paused' | 'blocked' | 'waiting'` 为非终态，`'completed' | 'cancelled'` 为终态。3.3.1 仅开放创建（`'active'`）、更新正文（`'active'` / `'paused'`）、暂停（`'active' -> 'paused'`）、恢复（`'paused' -> 'active'`）与取消（`'active' | 'paused' -> 'cancelled'`），不假装实现 `goal_complete` / `goal_blocked` / `goal_wait`、结果验证或自动续跑。
- **不变量与乐观并发方案**：
  - **查询排序与不变量**：`listGoals(filter?)` 按 `updatedAt` 降序、同时间按 `createdAt` 降序、再按 `goalId` 码点升序返回只读冻结列表（不依赖区域设置、不修改存储顺序、不触发写盘与时间戳改写）。每个已有会话最多存在一个非终态 Goal；暂停期间调用 `createGoal` 拒绝（`GOAL_ALREADY_EXISTS`），绝不静默覆盖；取消为终态并保留历史记录（区分于无目标会话），之后 `createGoal` 会生成不同的稳定 `goalId`（不可复用已存在 `goalId`）。
  - **时间与状态一致性边界**：`createdAt`、`updatedAt`、`pausedAt`、`cancelledAt` 及文件头 `updatedAt` 均按带显式时区（`Z` 或 `±HH:MM`）的严格 ISO-8601 日历时间校验，禁止静默日期归一化并按 UTC 毫秒比较（兼容跨时区表示与同毫秒连续转换）；`active` 禁带 `pausedAt`/`cancelledAt`（且 `revision === 1` 须为 `active` 并满足 `updatedAt === createdAt`），`paused` 须带 `pausedAt` 禁带 `cancelledAt`（`revision === 2` 须满足 `pausedAt === updatedAt`），`cancelled` 须带 `cancelledAt` 禁带 `pausedAt` 且须满足 `cancelledAt === updatedAt`。在 `revision >= 2` 下，兼容旧版（3.3.1）在系统时钟回拨时合法写出的时间倒序记录（如 `updatedAt < createdAt`、`pausedAt < createdAt`、`pausedAt > updatedAt` 或 `cancelledAt === updatedAt < createdAt`；因 `goals.json` `schemaVersion: 1` 不记录写入器版本或回拨原因，仅按可合法生成形态区分），启动/查询/关闭均不主动重写旧文件或抬升版本；`listGoals()` 直接按存储的实际时间戳排序。3.3.1.1 起变更现有目标时单调钳位至既有记录时间戳，并保证变更后写盘结果可再次加载；持久化损坏或违反上述约束统一抛出 `GOAL_STORE_CORRUPT`，不覆盖原文件并释放锁。
  - 所有变更操作（`updateGoal` / `pauseGoal` / `resumeGoal` / `cancelGoal`）均强制要求精确 `goalId` 与正整数 `expectedRevision`：修订号不匹配抛出 `GOAL_CONFLICT`，旧 `goalId` 在新目标建立后无法误改新目标；状态不允许或重复转换（如重复暂停/恢复/取消、修改已取消目标）抛出 `GOAL_INVALID_TRANSITION`；目标正文拒绝空白与 NUL 字符（`INVALID_CONFIG`），保留原始合法文本（含单字符与多行中文/emoji）；输入在进入异步队列前同步提取，所有返回值均返回冻结快照（`Object.freeze`），外部修改不污染内部状态。
  - 全部操作通过 `indexStore` 与 `registry` 验证真实会话与 `projectId` / `workspace` 归属（复用 `workspacesEqual` 规范化），未知会话无法创建孤立目标（`SESSION_NOT_FOUND`）。
- **独立原子存储**：仅在发生 Goal 写入时于显式 `dataDir` 下维护 `<dataDir>/goals.json`（沿用同目录临时文件 + `fsync` + 原子重命名与串行队列 `SerializedGoalStore`），不修改 `index.json` 或 Pi JSONL；普通无 Goal 会话不生成 `goals.json` 或无意义记录。写失败（`WRITE_FAILED`）绝不提前公布内存状态；损坏或与 `index.json` 矛盾的 `goals.json` 在启动时抛出 `GOAL_STORE_CORRUPT` 并拒绝静默覆盖；`runtime.close()` 等待在途 Goal 写盘完成后再释放目录锁，关闭后任何旧引用均被拒绝（`RUNTIME_CLOSED`）。

11. **目标感知与受控工具可见性（阶段 3.3.2-A）**

- **分层职责与最小契约**：
  - `EngineSession.setActiveTools(toolNames)` 仅在创建时预注册的 `customTools` 集合内通过官方 Pi `AgentSession.setActiveToolsByName` 同步可见工具（永不可启用内置、未知或未注册工具）。
  - `ExecutionHostSession` 提供 `getVisibleTools()` 与 `setToolVisibility(toolName, visible)`（仅对仍在 `grantedTools` 且未被永久撤销的工具生效；隐藏状态不阻断 `revokeTool`/`revokeAllTools`，且在 `execute` 入口与异步 `authorize` 返回后均复检，短期短路与拒绝统一脱敏为 `[TOOL_HIDDEN]` / `[TOOL_REVOKED]`），不感知 Goal 业务概念；同实例内的永久撤权同时由 `RuntimeSession` 维护并在 `resolveInterruption()` 重建候选 Host 时强制同步。
  - `RuntimeHostSessionOptions.goalTools?: readonly string[]` 显式声明需绑定有效 Goal 的已授权工具（不按工具名前缀猜测，不授予额外权限，不误伤普通工具）；`RuntimeSession.getVisibleTools()` 提供只读可见视图（不暴露任意工具激活权限）。
- **每轮绑定与隔离注入**：
  - 每次 `prompt` 实际出队进入 Host 前绑定当时已成功提交的 `active` Goal 不可变快照（`goalId` + `revision` + `text`）；未设置、暂停或已取消时不注入 Goal 且隐藏 `goalTools`。
  - 通过现有 `transientContext` 通道（label `active-session-goal`）与用户显式 `transientContext` 合并注入：首请求与同轮工具回填各出现一次，稳定系统提示词不抖动，绝不写入模型历史/JSONL、压缩请求或摘要；动态 Goal 不进入投递 `payloadDigest`，不破坏同 `deliveryId` 去重重试（模型主动复述除外）。
- **同轮只缩不扩与严格 `(goalId, revision)` 校验**：
  - Goal 写入成功后（写盘失败不发布）按精确会话实例同步可见性；若本轮已绑定 Goal 且最新 committed 状态不再满足 `status === 'active' && goalId === bound.goalId && revision === bound.revision`（含同 ID 改版、不同 ID 同版、暂停/取消、暂停再恢复），立即在当前实例隐藏 `goalTools` 使后续未发出的同轮回填请求立即摘除，并在执行前及异步 `authorize` 挂起返回后复检拦截（未开始的过期调用真实 `execute = 0`）；本轮目标正文快照保持固定，首次启用、暂停再恢复或换目标均在下一 Run 生效（无需 `unload + open`）。
- **范围限制**：本阶段不包含 `goal_complete` / `goal_blocked` / `goal_wait`、完成裁决、`GoalResult`、自动续跑、工作流或消息关联。

12. **内置 Goal 声明工具、内部结算裁决与六态持久化（阶段 3.3.2-B）**

- **显式选用、Allowlist 交互与安全边界（`src/goalTools.ts`）**：
  - `RuntimeHostSessionOptions.goalDeclarationTools?: boolean | readonly GoalDeclarationToolName[]` 默认关闭（`false`）；仅当显式传入 `true`（全部三个）或非空子集（`'goal_complete' | 'goal_blocked' | 'goal_wait'`）时，Runtime 注册对应的内置工具并自动将其并入本次会话的有效 `allowedTools` 与受控 `goalTools` 集合，调用方无需在 `policy.allowedTools` 中重复列出；未选中的内置工具与用户自定义工具（即使在 `policy.allowedTools` 中允许）绝不扩大授权，也不受影响。
  - 若用户 `tools` 中存在与**已选中**内置声明工具同名的自定义工具，稳定抛出 `INVALID_CONFIG`；关闭或未被选中的同名自定义工具按普通工具处理，绝对不能伪造 Goal 声明。
  - 内置声明工具完整遵守用户 `policy.authorize`、同实例永久 `revokeTool`/`revokeAllTools`、`resolveInterruption()` 重建同步及活跃目标可见性门控；仅当存在 `active` Goal 且至少一个声明工具当前可用时，才通过 `transientContext`（label `goal-declaration-rules`）注入简短使用规则，稳定系统提示词保持不变。
  - 参数严格校验单字段白名单（`goal_complete({summary})`、`goal_blocked({reason})`、`goal_wait({reason})`），`additionalProperties: false` 且显式禁止非字符串强转与 `goalId`/`revision`/`sessionId`/`runId` 等额外字段；原始输入与后台 `credentials`/`secretValues` 脱敏后的最终写入文本**均须**满足非空白、无 NUL 字节且长度不超过 **4000 UTF-16 码元**（`string.length`，与 Pi `pi-schema` `maxLength` 一致），由工具层与 `SerializedGoalStore.settleGoal` 共用同一校验函数 `isValidGoalDeclarationFinalText`。脱敏后超限以脱敏且可修正的错误拒收（不静默截断、不回显原文、不写 `goals.json`），允许后续回合有效重提；工具返回值仅告知已记录声明待结算，不立即改写 Goal、不回显参数原文；纯助手文本自称完成绝不改变 Goal。注意区分既有持久化边界：原版 Pi JSONL 仍按零拦截原则保留模型原始 `assistant toolCall` 参数，而 `goals.json`、`getMessages()`、`readSessionHistory()` 与运行事件均执行脱敏。
- **回合批次裁决、并行顺序无关与溢出兼容**：
  - 声明归属绑定当次实际执行的 `RuntimeSession` 与出队时的 `(goalId, revision)` 快照，仅采信 Runtime 自建工具真实成功执行记录（不以全局 `runId` 或工具名识别），保留原始 `toolCallId`（含 OpenAI Responses `|` 后缀）。
  - 复用 `turn_start`、`tool_call_start`、`tool_call_end`、`turn_end` 按同一助手消息批次裁决，与并行/顺序执行及完成顺序无关，并以完整 `toolCallId`（含 OpenAI Responses `call_id|item.id` 后缀）精确匹配：同批出现多条有效声明（含同类重复与矛盾）一律拒收（`conflicting_declarations`）；格式不合法或被拒调用不算有效声明，后续批次可重新提交；同批或声明后批次出现工具失败（`isError: true`）令该声明失效（`tool_failed_in_batch` / `tool_failed_after_declaration`），更早批次失败不封死后续干净批次，且不从冲突批次回退选中更早声明；正常上下文溢出恢复（`turn_end` 无工具失败 + `compaction_start/end` `overflow`）不等同于工具错误，不破坏既有有效声明。
  - **单批闭合普通工具异常 vs 跨批证据残缺（3.3.2-B.1）**：若某批次仅包含普通工具且按 `turn_start`/`tool_call_start`/`tool_call_end`/`turn_end` 完整闭合（例如 `openai-responses` 同条助手消息出现重复 `toolCallId` 的多个普通工具调用，或 `openai-completions` 跨 `index` 复用同一 `id`），该受污染批次本身不得误提交，并使更早批次尚未结算的提案失效（`incomplete_evidence`）以防回退复活，但**不**永久封死后续以全新唯一编号与完整证据明确重提的新声明；反之，若同一批中声明工具与普通工具或另一声明共用 `toolCallId`、存在无法归属的事件、缺少必要闭合或跨批失序，则整次 Run 保持保守拒收（`incomplete_evidence`）。
- **内部结算路径与双文件故障边界**：
  - 裁决通过 Runtime 内部结算路径同步协调，仅当实际执行的 `prompt` 获 Host `outcome: 'completed'` 且 `settled: true`、未中断/未卸载/未关闭/未取消时才允许生效。先原子结算 `index.json` 为 `idle`，再在 `SerializedGoalStore` 串行队列内原子复核目标 `goalId`、活跃状态与 `revision` 并同一次原子写入目标状态与摘要/原因；完成 Goal 裁决与工具可见性同步后，再写入去重缓存、发送 `run_settled`、兑现调用结果并调度下一条队列消息（保证重试不重复裁决，下一条绝不读到已结束目标）。
  - `RuntimeSendResult`（`executed: true`）与 `run_settled`（`kind: 'prompt'`）提供一致的可选冻结 `goalSettlement`（`committed` / `rejected` / `no_proposal` 及安全枚举字段，不含正文、原始原因、参数或异常原文）。
  - 故障边界：`index.json` 结算失败按既有中断处理，不提交 Goal；`index.json` 成功后若 `goals.json` 写失败，保持原 Goal 不变，明确报告 `goalSettlement: { status: 'rejected', reason: 'write_failed' }`，不把正常会话误标 `interrupted` 也不谎报成功；两文件无跨文件事务，重启绝不自动重放。
- **六态持久化与受控恢复/编辑（`src/goals.ts`）**：
  - `completed` 为终态（记录 `completedAt` 与 `completionSummary`），不可变并释放非终态槽位；`blocked` / `waiting`（各自记录 `blockedAt`+`blockedReason` / `waitingAt`+`waitingReason`）占未结束槽位，支持显式 `resumeGoal`（转 `active` 并清除不相容字段，不自动运行）与 `cancelGoal`（转 `cancelled` 并清除不相容字段）；允许 `updateGoal` 编辑 `blocked`/`waiting` 正文并推进 `revision` 与 `updatedAt`，保留原状态、原原因与原进入时间（重载允许 `blockedAt`/`waitingAt` 早于 `updatedAt`），并持续拦截损坏状态组合与非法时间戳。
  - **升级读取兼容（3.3.2-B.1）**：读取端 `readAndValidateGoalsFile` 继续仅校验既有 `completionSummary`/`blockedReason`/`waitingReason` 为非空白且无 NUL 的字符串而不对其套用 `4000` 新写上界，从而无损兼容 `185bd47` 合法写出的脱敏超长记录（不在开库时重写或丢弃，支持编辑旧 `blocked`/`waiting` 正文并保留原原因与进入时间、继续写入其他正常记录及二次重启，且不弱化原有损坏检测与锁释放）。
  - **范围限制**：本阶段不包含产物证据、`GoalResult`、自动续跑/唤醒、秘书编排或 `runId`→`entryId` 映射。

13. **结构化 GoalResult、同文件原子升级与按 ID 查询（阶段 3.3.2-C）**

- **扩展 `goal_complete` 与载荷边界（`src/goalResults.ts`、`src/goalTools.ts`）**：
  - 仅扩展内置 `goal_complete`，保留 `{summary}` 最小调用并可选接收 `artifacts`（最多 `8` 项：`{kind:'file'|'url'|'note'|'commit'|'other', ref:1..512, label?:1..200}`）与 `checks`（最多 `8` 项：`{name:1..200, outcome:'passed'|'failed'|'skipped', detail?:1..500}`）；`summary` 必填 `1..4000` UTF-16 码元，所有文本按 UTF-16 码元计数并拒绝纯空白与 NUL，整个 `claim` 序列化 JSON 不超过 `24 KiB` UTF-8；`goal_blocked`/`goal_wait` 仍只接收 `{reason}`。
  - 在 `prepareArguments` 阶段先于 Pi 类型强转和 `null` 丢弃校验原始嵌套类型、严格数组/普通对象、枚举值与内外层白名单（拒绝未知字段与伪造系统字段）；`execute` 阶段对每个自由文本字段递归执行敏感值脱敏并在原输入与脱敏后复检字段上界及 `24 KiB` 总量，失败不静默截断、不回显敏感参数、不记录有效声明，允许后续回合合法重提。`claim` 仅保存模型自报内容，Runtime 不读盘、不执行检查、不联网验证。
- **结果构造、来源归因与结算发布（`src/goals.ts`）**：
  - 仅当真实内置 `goal_complete` 通过回合批次裁决并在 `SerializedGoalStore` 串行队列内复核同一 `active` `goalId` + 绑定 `revision` 后，才在同一次原子写盘中构造并发布不可变 `GoalResult`（即使只传 `{summary}` 也生成）：含 Runtime 生成的唯一稳定 UUID `resultId`、`goalId`、完成后 `goalRevision`、`sessionId`、`projectId`、`workspace`、`claim`、`provenance:{runId, deliveryId, toolCallId, recordedAt}`（保留 Responses 复合 `toolCallId` 全串，`recordedAt` 与单调钳位 `completedAt` 同源）与 `verification:{status:'unverified'}`。
  - 失败、冲突、撤回、取消、版本变更或 `blocked`/`waiting` 均不生成可见结果；同实例 `deliveryId` 去重命中返回原 `resultId`（不重复结算，不承诺跨实例防重）。保留先 `index.json` 后 `goals.json` 的结算顺序，提交完成后 `run_settled` 及下一条排队运行方可观察到结果与目标终态。
  - `SessionGoal` 保留 `completionSummary` 并新增轻量 `resultId`；`RuntimeGoalSettlement` 与 `run_settled` 仅新增轻量 `resultId`，列表/历史/队列/工具回填/投递缓存均不传播 `claim`、`toolCallId` 或敏感参数（原版 Pi JSONL 隐私边界不变）。
- **v1/v2 原子演进、读取校验与降级保护**：
  - `<dataDir>/goals.json` 读兼容 `schemaVersion: 1` 与 `2`。只读或无结构化结果写入时不主动升版；首次成功写入新 `GoalResult` 时在顶层 `results` 映射写入明细并原子升至 `schemaVersion: 2`，之后所有变更保持 v2 与历史 `results`。
  - 旧版仅含 `completionSummary` 的已完成目标继续可读且绝不臆造来源/结果，同时保留 3.3.2-B.1 的 `11000` 码元旧记录与时间回拨兼容。读取端严格校验键/ID、会话/项目/工作区归属、目标状态与 `goalRevision`/`recordedAt`、`claim.summary === completionSummary` 与一对一引用完整性，损坏时拒绝覆盖并释放目录锁；旧版（`14246a4`）遇到 v2 时因 `schemaVersion !== 1` 明确以 `GOAL_STORE_CORRUPT` 拒开、不改数据且释放锁，避免静默丢弃 `results`。
- **受控查询入口与范围边界**：
  - `runtime.getGoalResult({projectId, sessionId, workspace?, goalId?, resultId?})` 要求 `goalId`/`resultId` 至少提供一个，两者同传须一致匹配；先校验运行时状态、身份合法性与会话/项目/工作区归属（语义同 `getGoal`），对无结果、未完成、旧目标、不匹配或跨会话键返回 `undefined`（绝不回落最新结果），返回深冻结隔离副本且不加载 Host、不读取历史或产物文件。
  - 发现仍通过 `listGoals` 完成，不提供 `listGoalResults`；不包含 Task、Assignment、attemptId、TaskResult、`reopenGoal`、核验/关单、自动续跑/唤醒、工作流、`runId`→`entryId` 或 SQLite。

14. **受控单次内部续跑输入与可证中断恢复基线（阶段 3.3.3-A）**

- **自然聊天零负担与来源不可伪造**：普通 `send` / `deliver`（含 `'继续'`、进度询问、补充要求或与系统信号文本相同的输入）始终作为普通可见 `user` 消息处理，不自动创建/改写/暂停/恢复 Goal，不从关键词猜测来源或授权，也不接受来源或自定义消息伪造字段；`createGoal`、`resumeGoal`、`openSession` 与 `resolveInterruption` 均不发送任何模型请求。
- **包内单次内部续跑入口（`runInternalContinuation`）**：仅在包内（`src/sessionInstance.ts`，不从 `@mini-butty/runtime` 公开导出）提供受控单次执行入口，强制绑定已成功提交的 `active` 目标 `(expectedGoalId, expectedGoalRevision)`，完全复用现有内存 FIFO 队列、`DeliveryLedger`（含不同来源同 `deliveryId` 冲突检测）、Host 权限与异步撤权守卫、按轮目标快照、内置声明结算与生命周期事件。若排队期间或入 Host 前绑定目标不再满足活跃与精确版本要求，自动以 `cancellationReason: 'goal_stale'` 安全取消（零模型/工具请求，零 JSONL 落盘）。
- **可证恢复边界记录与兼容性**：每次运行在写入 `in_flight` 前通过 Engine `readPersistedBranchBaseline` 记录当前持久化分支基线（已知空历史 `{ kind: 'empty' }` 或确切持久化尾 `leafId`）并随 `activeRun.baseline` / `interruption.baseline` 持久化（无 `baseline` 字段的旧版 `index.json` 保持完全兼容）。显式 `resolveInterruption({ strategy: 'discard-unsettled-turn' })` 严格按 `baseline` 仅舍弃该次未结算尾部，保护此前所有用户消息、助手回复及未关联 `custom_message`；若基线无法证明（如混杂历史无基线、基线不在当前活跃分支、基线后存在 `compaction`/`branch_summary` 或跨界编辑），则明确抛出 `UNSETTLED_BOUNDARY_UNPROVABLE` 拒绝破坏性舍弃并完整保留历史，绝不擅自 `acknowledge` 或自动重放。
- **范围限制**：阶段 3.3.3-A 仅建立单次受控续跑输入与恢复基础，不包含自动调度循环、预算、无进展算法、唤醒、Task/秘书或 `runId`→`entryId` 完整映射。

15. **显式启用、受控有限的 Goal 自动续跑（阶段 3.3.3-B）**

- **显式开启方式与权限前置（`RuntimeHostSessionOptions.goalAutoContinuation`）**：
  - 默认关闭（`false`）；仅当在 `createSession` / `openSession` 中显式传入 `goalAutoContinuation: true` 或 `{ enabled: true, maxConsecutiveRuns?, maxToolCallsPerRun? }` 时启用。
  - 启用要求 `goalDeclarationTools` 已启用且至少包含 `'goal_complete'`（否则抛出 `INVALID_CONFIG`），绝不自动授予或扩大任何工具权限；运行前及每次续跑前均校验 `'goal_complete'` 未被永久撤权或隐藏。
  - 仅由外部有效用户输入（`send` / `deliver`）实际执行结算后触发续跑链；`createGoal`、`updateGoal`、`pauseGoal`、`resumeGoal`、`openSession`、`resolveInterruption`、查询、`subscribe`、手动 `compact`、去重重试或单凭 `active + idle` 均绝不自行发模型请求。普通 `send` / `deliver` 仅等待自身本轮结算，不阻塞等待整条自动续跑链。
- **用户优先与抢占边界**：
  - 自动续跑不占用内存 FIFO 用户队列名额，在当前用户 FIFO 队列全空、让出当前微任务/调度轮并再次复核最后边界后才调度 `runInternalContinuation`。
  - 若用户在 `run_finished`、`run_settled`（同步或微任务）、`await send()` 后立即再发、以及内部续跑尚未进入 Host 的 `pre_host`（等待 `index.json` 写盘）或 `run_started` 期间发起新请求，尚未进入 Host 的自动续跑会被立即抢占取消（`user_preempted` / `user_input_pending`，零 Host 执行与零模型请求），且无论 `busyPolicy` 为 `'reject'` 还是 `'queue'`，都不会挤掉本可接受的第一条用户输入或使其误报 `SESSION_BUSY` / `QUEUE_FULL`。一旦自动续跑已真正进入 Host（`in_host`），则沿用原有 `queue` / `reject` 与 `abort()` 契约，不擅自打断已开始的工具。
- **叫停、失效与再启动语义**：
  - `session.abort()` 为明确全局叫停（含两轮之间让出窗口、`pre_host`、`run_started`、`in_host` 及 `host_finished` 收尾期间）：立即终止待触发与在途续跑且不改变已承诺的 Goal 状态；`pauseGoal` / `cancelGoal` / `updateGoal` / `revokeTool('goal_complete')` 仅使当前续跑资格立即失效，不冒充 `abort()` 清空用户排队消息。
  - 任何已停止、到限、中断、失败、被拒或被叫停的旧链不会因自身回调、暂停恢复、恢复中断、手动压缩、去重重试或 `unload` + `openSession` 擅自重启；仅当用户主动发出新的有效 `send` / `deliver` 时才会按新起链重新开始。
- **有限硬上限、终止原因与已知边界（`src/goalAutoContinuation.ts`）**：
  - **连续自动 Run 上限（`maxConsecutiveRuns`）**：默认 `25`（正整数，测试可配置低值），计量单位为单条续跑链内连续自动执行的内部续跑 Run 次数（不含触发该链的用户输入 Run）；达到上限后立即停止并保持 `idle`，由上层从 `run_settled.autoContinuation`（或前序 `pre_host` / 让出窗口取消时的 `goal_auto_continuation_stopped` 事件）读取精确终止原因（如 `max_consecutive_runs`、`max_tool_calls_per_run`、`goal_completed`、`goal_blocked`、`goal_waiting`、`goal_paused`、`goal_cancelled`、`goal_changed`、`declaration_rejected`、`declaration_denied`、`declaration_channel_unavailable`、`user_input_pending`、`run_aborted`、`run_not_completed`、`session_interrupted` 等）。
  - **单次自动 Run 内工具调用上界（`maxToolCallsPerRun`）**：默认 `25`（正整数），计量单位为单次自动续跑 Run 内 `tool_call_start` 触发次数。一旦超过 `maxToolCallsPerRun`，在进入第 `maxToolCallsPerRun + 1` 次真实工具执行前通过受控 `AbortController` / `AgentSession.abort()` 立即中止当前 Run：后续工具与后续回合模型请求均不再发出，当前 Run 以 `outcome: 'aborted', settled: true, sessionStatus: 'idle'` 收敛（不标记 `interrupted`、不提交 Goal 声明），并终止续跑链（`max_tool_calls_per_run`）。注：同一并行工具批次中早于超限调用已进入异步 `execute` 的工具通过共享 `AbortSignal` 协同中止，单次工具内部耗时仍受其对 `signal` 响应性与网关 `timeoutMs` 约束。
  - **范围限制**：阶段 3.3.3-B 仅提供上述单实例内存基础保险；跨重启累计预算、定时唤醒、秘书编排工作流与 `runId`→`entryId` 映射留待后续阶段（连续无进展保护见 3.3.3-C）。

16. **基础无进展检测与安全暂停保护（阶段 3.3.3-C）**

- **适用范围与计数单位（`src/goalAutoContinuation.ts`）**：
  - 仅在显式启用 `goalAutoContinuation` 且 3.3.3-B 判定同一续跑链可继续时生效；无需用户新增必填配置参数。
  - 严格按**已完成且成功结算（`outcome: 'completed'`, `settled: true`, `executed: true`）的整轮内部自动续跑 Run** 计数，绝不按 SSE 分片、工具回填或单次 HTTP 请求数计数。
  - 外部有效用户输入触发的首轮 Run（`origin: 'user'`）绝不计入无进展空转，仅在最终回复非空时提供对照基准；当尚无基准时，自动续跑产出的第一条非空新回复建立基准，本身不算重复。
  - 仅在当前已加载 `RuntimeSession` 内存维护链内有界状态（连续无进展轮数与规范化非空回复的 SHA-256 摘要，不保存原文、工具参数或敏感信息，不额外写入 `index.json` / `goals.json` / JSONL）。
- **可判断与不可判断的进展边界**：
  - **无进展证据**：本自动 Run 无成功工具活动（`toolCalls` 为空或全部 `isError: true`）且满足以下之一：（a）最终可见助手回复为空或仅空白字符；（b）最终可见助手回复与上一可比较非空回复连续相同（仅对 `\r\n`→`\n` 及首尾空白做保守规范化，严格保留数字、大小写、内部空白、标点与中文等有意义差异）。
  - **清零条件**：只要本自动 Run 存在至少一次成功工具调用（`!isError`，即使尾答为空或重复状态文本），或无成功工具但产出了与上一基准不同的实质非空新回复，即清零连续无进展计数；**注意**：清零无进展计数**不重置** 3.3.3-B 的 `maxConsecutiveRuns` 与 `maxToolCallsPerRun` 硬上限。
  - **不做复杂猜测的边界**：对于持续成功调用工具但语义上原地踏步的情况（如重复查询同一只读状态），Runtime 不做工具参数/结果指纹猜测，交由 3.3.3-B 的 `maxConsecutiveRuns`（默认 25）与 `maxToolCallsPerRun`（默认 25）硬上限兜底。
- **两段阈值、纠偏与安全暂停（默认阈值 `2` / `3`）**：
  - **连续第 2 次无进展（`NO_PROGRESS_CORRECTION_THRESHOLD = 2`）**：仅当 3.3.3-B 允许继续下一自动轮时，通过既有 `transientContext`（label `goal-no-progress-guidance`）在下一轮附带一次简短非授权纠偏提示（要求改变做法或如实说明阻碍，禁止虚报完成）；若已达 `maxConsecutiveRuns`、被用户抢占或不再允许续跑，则直接停跑且不发送额外请求。该提示不写入用户历史或 JSONL，同轮工具回填时按 Engine `transientContext` 规则仅注入一次。
  - **连续第 3 次无进展（`NO_PROGRESS_STOP_THRESHOLD = 3`）**：立即停止自动推进（不再发下一请求），先确保会话回到 `idle`；若当前不存在更高优先级终止条件且同一 `(goalId, revision)` 仍为 `active`，则在 `SerializedGoalStore` 串行队列内原子复核 `(goalId, revision, active)` 与未抢占/未中止状态后，复用既有 `paused` 状态持久化暂停（不造 `GoalResult`），并在 `run_settled.autoContinuation` 报告 `reason: 'no_progress'` 与 `goalPaused: true`。调用方随后可通过既有 `resumeGoal`（零模型请求）显式恢复并由新用户输入重新开链。
  - **暂停写失败兜底**：若 `goals.json` 原子写入失败（`WRITE_FAILED`），保持原 Goal 状态与 `revision` 不变（不谎报 `paused`、不造 `GoalResult`、不将正常 `idle` 会话误标 `interrupted`），同时确保不再自动续跑，并在 `run_settled.autoContinuation` 报告 `reason: 'no_progress', goalPaused: false, errorCode: 'WRITE_FAILED'`；恢复时排查存储写权限/磁盘问题后手动调用 `pauseGoal`/`updateGoal`/`cancelGoal`，或 `unload()` + `openSession()`（零请求）并由新用户输入接管。
- **终止优先级与用户优先隔离**：
  - 已有安全、目标与用户决定严格优先于 `no_progress`：依次优先判定 `disabled` → `runtime_closed` → `session_unloaded` → `not_prompt_run` → `not_executed` → `run_aborted`（含 `userAborted`）→ `max_tool_calls_per_run` → `session_interrupted` → `run_not_settled` → `run_not_completed` → `goal_not_bound` → `goal_completed`/`goal_blocked`/`goal_waiting` → `declaration_rejected` → `declaration_denied` → `goal_changed`/`goal_paused`/`goal_cancelled` → `declaration_channel_unavailable` → `user_input_pending` → `no_progress` → `max_consecutive_runs`。因此用户排入新消息、目标版本并发变更、主动 `abort()` 或已触发声明结算时绝不会误暂停新目标或旧目标。
  - 任何已受理的新有效用户输入开启全新链（清除/隔离旧链计数与待发纠偏提示）；去重重试、冲突投递、被拒收调用或排队后撤回均不会凭空开链或污染当前链；`abort()`、`compact()`、`unload()` + `openSession()` 或 `pauseGoal`→`resumeGoal` 均不会复活旧链。

17. **M3.2 工具权限审批与可撤销会话级始终允许（`src/approvals.ts`）**

- **默认兼容与分层复用**：未显式传入 `approval` 配置时保持旧行为；普通异步 `policy.authorize` 不会触发 `approval_requested`；`tool_started` 仅表示进入工具门控，不代表工具实际已执行。`ExecutionHostSession` 在 `policy.authorize` 之后、真实 `execute` 之前运行可选通用审批门控，并通过 `HostToolApprovalInspector`（如 `read_text_file` / `ReadResourceScope` 内置绑定，核心调度不硬编码读工具业务）在审批前完成可信目标解析与基础资源权限检查，未授权路径、隐藏/未授予工具、策略拒绝均在进入审批前直接失败关闭，绝不通过审批放宽基础权限。
- **最小公开用法**：

```ts
const scope = createReadResourceScope({ directories: [docsDir] });
const session = await runtime.createSession({
  project: { projectId: 'proj-1', workspace: '/virtual/proj-1' },
  magpie,
  tools: [createReadTextFileTool({ scope })],
  policy: { allowedTools: [READ_TEXT_FILE_TOOL_NAME] },
  approval: {
    defaultTimeoutMs: 60_000,
    tools: {
      [READ_TEXT_FILE_TOOL_NAME]: {
        mode: 'prompt',
        allowAlways: true,
        impact: 'Read UTF-8 text from an authorized target file',
      },
    },
  },
});

const unsub = runtime.subscribe({}, (event) => {
  if (event.type === 'approval_requested') {
    const dirOpt = event.allowAlwaysOptions.find((o) => o.kind === 'directory');
    void session.resolveApproval({
      approvalId: event.approvalId,
      decision: 'allow_always', // 或 'allow_once' / 'deny' / 'cancel'
      ...(dirOpt ? { scopeId: dirOpt.scopeId } : {}),
    });
  }
});

// 列出与撤销持久化的会话级始终允许规则（跨重启生效，加载/未加载会话均可调用）
const rules = await runtime.listApprovalRules({
  projectId: 'proj-1',
  sessionId: session.sessionId,
});
if (rules[0]) {
  await runtime.revokeApprovalRule({
    projectId: 'proj-1',
    sessionId: session.sessionId,
    ruleId: rules[0].ruleId,
  });
}
```

- **待决态与四类决定语义**：
  - 每个 `RuntimeSession` 实例仅在内存持有唯一待决审批集合（`session.getPendingApprovals()` 与 `session.resolveApproval()`），复用 `runtime.subscribe` 默认状态通道派发 `approval_requested` / `approval_resolved`，并保持既有 `RuntimeSessionPhase` 兼容。
  - 每次审批分配唯一 `approvalId`（禁止仅按 `runId` 匹配）；并行工具调用各自独立；重复、迟到、错会话的决定不产生额外执行或有效规则。展示信息经 Host 脱敏并做码点有界截断，绝不泄露后台凭据、原始参数、文件正文或无关路径。
  - `allow_once` 仅本次有效；`deny` 拒绝本次操作；`cancel` 仅取消本次请示而不中止整轮或清空队列；超时按 `defaultTimeoutMs` / `timeoutMs` 安全结束。在等待期间撤销工具（`revokeTool`/`revokeAllTools`）、隐藏工具（`setToolVisibility(..., false)`）、有效资源权限消失（如 `scope.revokeFile`/`revokeDirectory`；文件与目录叠加授权且目标仍有效时不误杀）、`abort()` 或 `unload()`/`close()` 会立即结束对应待决项并清理订阅与定时器。
  - 批准后、实际执行前仍复核会话有效、工具授予/可见性、动态 `policy.authorize` 与目标绑定（如等待期间解析目标变更则以 `TARGET_BINDING_CHANGED` 拒绝并零读取）；在启用 `goalAutoContinuation` 时，单轮内发生审批拒绝/取消/超时将停止自动续跑（`reason: 'approval_rejected'`），避免误触发。
- **`allow_always` 范围、重启与失效限制**：
  - 仅当配置明确允许记忆、非 `always_confirm` / `highRisk`、且可信检查器能安全界定范围时才提供 `allow_always`；禁止记忆的场景伪造 `allow_always` 或伪造 `scopeId` 均直接抛错拒绝（`APPROVAL_DECISION_FORBIDDEN` / `APPROVAL_SCOPE_INVALID`）。
  - 可选范围事先在 `allowAlwaysOptions` 明确列出（如精确单个文件或明确选定的已授权目录，绝不从单文件默认扩到父目录，不按工具名单独匹配）；匹配严格依据可信规范化身份，不跨会话、项目、workspace、操作或同名不同目录目标。
  - 持久规则保存在 `<dataDir>/approvals.json`（沿用串行原子写入，不写原始参数、正文或凭据；不存待决项）。重开或跨进程重启后记住的仅是免重复请示，每次仍照常校验 Host 策略与当前 `ReadResourceScope` / Workspace 权限；文件损坏或写失败（`APPROVAL_STORE_CORRUPT` / `WRITE_FAILED`）均失败关闭，绝不悄悄放行或虚报保存/撤销成功；在途撤回/中止竞态不会在磁盘留下失效新规则。
  - **已知限制**：不提供 RBAC、跨用户策略、UI、Gateway、秘书编排、独立全量事件数据库或 F2 修复；在途已开始执行的工具副作用不承诺回滚。

18. **M3.4 轻量 Trace、执行消歧与助手 `entryId` 可靠关联（`src/trace.ts`）**

- **最小排障与评估用法**：

```ts
// 1. 通过订阅实时区分同会话复用 runId / 跨会话 / 用户 vs 自动续跑 / 工具真实门控
const unsub = runtime.subscribe({ includeExecutionDetails: true }, (event) => {
  if (event.type === 'tool_finished') {
    // tool_started 早于授权；仅 enteredExecution === true 表示真正进入工具 execute()
    console.log(
      event.executionId,
      event.toolName,
      event.enteredExecution,
      event.stage,
      event.reasonCode
    );
  }
  if (event.type === 'run_settled') {
    console.log(
      event.executionId,
      event.origin,
      event.outcome,
      event.stage,
      event.reasonCode,
      event.assistantEntryIds
    );
  }
});

// 2. 从回执或运行事件中保存 executionId（或已取得的 entryId），压缩/重开后凭稳定锚点精确读取
const sendRes = await session.send('请整理资料并计算税后总额', { runId: 'shared-run' });
if (sendRes.executed && sendRes.executionId) {
  const traceLookup = await runtime.getExecutionTrace({
    projectId: 'proj-1',
    sessionId: session.sessionId,
    executionId: sendRes.executionId, // 必填；可选 runId/deliveryId 仅作严格一致校验，绝不回退
  });
  const replies = await runtime.readExecutionMessages({
    projectId: 'proj-1',
    sessionId: session.sessionId,
    executionId: sendRes.executionId,
  });
  // replies.status === 'resolved' -> items 为当前活动分支可见助手正文（可保存 item.entryId 后续直连 readSessionMessage）；unavailableEntries 标明被舍弃/旁支/缺失条目
  // 若仅持 runId/deliveryId 查看最近 64 条窗口候选，请使用 listExecutionTraces({ projectId, sessionId, runId, deliveryId })
}
```

- **唯一执行标识与阶段语义**：每次实际调度执行（含 `prompt` 用户输入 / `internal_continuation` 自动续跑与手动 `compact`）分配独立 UUID `executionId`，透传至 `RuntimeActiveRunInfo`、`RuntimeDeliveryReceipt`（即时进入运行时）、`RuntimePendingApproval`、`RuntimeEvent`、`RuntimeSendResult` 与 `GoalResult.provenance`；同会话复用 `runId`、卸载重开后复用 `deliveryId` 均产生不同 `executionId`。`run_settled` 与 Trace 记录复用已有耗时、`usage`、`compactionUsage`、`inputCache`、`compactions` 与安全 `stage`（`pre_host` | `run_started` | `in_host` | `host_finished` | `post_host_settlement` | `unload_timeout`）及结构化 `reasonCode`（缺失用量/缓存保持 `undefined` 或 `'missing'`，绝不伪造 `0`）。
- **实例内可查 vs 重开后可查**：
  - **仅实例内可查**：未进队列或队列中撤回/取消的投递明细、内存 `DeliveryLedger`（最多 128 条已结算投递去重缓存）、`getQueueSnapshot()`、`getPendingApprovals()`、实时 `subscribe` 流（含未进入 Host 的 `delivery_queued`/`delivery_withdrawn`/`delivery_cancelled`）。
  - **重开后可查**：`<dataDir>/traces.json`（每会话有界保留最近 **64** 条执行摘要，仅存必需 ID、阶段、结构化原因、用量/缓存、压缩摘要元数据、有界工具边界元数据与 `assistantEntryIds`，绝不写入提示词、回复正文、工具参数/结果、临时上下文或凭据）、`index.json`（含 `activeRun`/`interruption` 及可选 `executionId`）、`goals.json`（含 `GoalResult`）、`approvals.json` 与原版 Pi JSONL 活动分支（通过 `getExecutionTrace`、`listExecutionTraces`、`readExecutionMessages`、`readSessionMessage` 按需冷读，绝不持有已销毁会话引用，不修复 M2 已知 F2）。
- **容错、兼容与职责边界**：
  - 严格区分四者：**执行身份**（`executionId`/`runId`/`deliveryId`）、**原始可见回复**（`assistantEntryIds` 经 `readExecutionMessages` / `readSessionMessage` 在当前活动分支受控读取）、**GoalResult 自报**（`verification.status === 'unverified'`）与**客观验收**（外部评估程序直接校验磁盘文件等副作用）。
  - **可靠锚点与旧通知/过期淘汰处理**：外部消费者应保存 `send`/`enqueue`/`compact` 回执或 `run_started`/`run_settled` 事件中的 `executionId`（或已通过 `readExecutionMessages` 取得的 `entryId`，后续可直连 `readSessionMessage({ entryId })` 读取，不受 64 条 Trace 窗口淘汰影响）。`getExecutionTrace` 与 `readExecutionMessages` 均**强制要求 `executionId`**（可选 `runId`/`deliveryId` 仅作严格一致校验，任意一项不匹配绝不回退为弱键匹配）：
    - 仅凭旧通知弱键（未传 `executionId`）调用：`readExecutionMessages` 返回 `{ status: 'unassociated', reason: 'missing_execution_id' }`（`getExecutionTrace` 抛出 `INVALID_CONFIG`）；
    - 超过每会话 64 条窗口已淘汰、ID 不存在或 `executionId` 与附加 `runId`/`deliveryId` 错配：返回 `{ status: 'unassociated', reason: 'execution_not_found' }` / `{ status: 'not_found' }`，绝不会把同 `runId`/同 `deliveryId` 的更新执行张冠李戴为当前回复；
    - `listExecutionTraces({ projectId, sessionId, runId?, deliveryId?, limit? })` 明确仅作**最近 64 条窗口内的候选筛选**，而非全历史唯一定位；
    - **零条正文 vs 歧义（`ambiguous`）**：该次执行已结算且证明无可见助手回复（`entryAssociation: 'none'`）时 `readExecutionMessages` 正常返回 `{ status: 'resolved', items: [], unavailableEntries: [] }`；仅当多条记录意外共享同一 `executionId` 时才返回 `status: 'ambiguous'`（`getExecutionTrace` 同理）；被 `discard-unsettled-turn` / `context_edit(null)` 舍弃、落入旁支、无边界证据（`boundary_unprovable`）或未结算超时（`execution_unsettled`）均明确报告，绝不虚报。
  - 兼容无 `traces.json` 的旧版 `dataDir`；`traces.json` 写失败或历史文件损坏绝不阻止运行时启动、绝不中断会话或错标 `interrupted`、绝不重放工具或影响 Goal 结算（损坏文件保留原样并在 Trace 查询时显式返回 `trace_store_corrupt`）。不包含全量事件持久化、回放引擎、监控面板、Eval 框架或数据库。

19. **M4.1 精确执行定向停止（`session.stopExecution(expectedExecutionId)`）**

- **获取目标 ID**：
  - 仅使用精确 `executionId`（绝不降级按 `runId`、`deliveryId`、`sessionId` 或“最近执行”猜测）：
    - `session.deliver()` 在会话空闲即时执行（`initialStatus === 'running'`）时在回执 `receipt.executionId` 直接返回；排队项（`initialStatus === 'queued'`）在出队执行前尚无 `executionId`（如需撤回未出队消息，请使用 `session.withdrawDelivery(deliveryId)`）。
    - 任意实际调度的执行（含排队后出队的 `prompt`、自动续跑 `internal_continuation` 与手动 `compact()`）均可通过 `runtime.subscribe()`（`run_started`、`approval_requested` 或 `includeExecutionDetails` 明细事件）及实时查询 `runtime.getSession()` / `listSessions()` 的 `activeRun.executionId` 获取。
- **区分请求发出与真正结算**：
  - `stopExecution(expectedExecutionId)` 在同一同步不可交错边界内完成身份匹配与取消发出：空白/含 NUL/非字符串输入抛出 `INVALID_CONFIG`；已卸载/关闭返回 `session_unloaded`；无活动执行返回 `not_active`；活动执行已切换为其他 `executionId`（即使复用同 `runId`/`deliveryId`）返回 `execution_mismatch`；Host 已结束正在结算（`host_finished`）返回 `already_finished` 且绝不误拒已完成的 Goal 声明；已在停返回 `already_stopping`；命中则立即发出取消并返回 `{ executionId, stopRequested: true, alreadyStopping: false, reason: 'stop_requested', kind, stage }`，不会阻塞等待不响应的工具。
  - `stopRequested: true` 仅代表取消请求已发出，**是否真正停止及终态真相**须以 `receipt.result` / `send()` 返回值、`run_settled`（`pre_host` 未启动阶段为 `delivery_cancelled`）或 `runtime.getExecutionTrace({ executionId })` 中的 `outcome`、`executed`、`settled`、`stage` 与 `reasonCode`（如 `EXECUTION_STOPPED`）为准。
- **队列与边界保证**：
  - 仅停止命中的当前执行：保留内存 FIFO 队列中其他已受理投递与 `DeliveryLedger` 去重/撤回状态，待当前执行安全收敛后按原顺序继续出队；不改变 `session.abort()` 的中止+清队+禁止随后续跑契约。
  - 命中并取消的当次执行不会自动复活或继续触发自动续跑；无匹配或在两轮之间无活动执行时调用不会抑制 pending continuation，也不会改写 Goal 正文或状态；当前所有具 `executionId` 的活动执行类型（`prompt` 用户消息、`internal_continuation` 与手动 `compact()`）均支持定向停止。

20. **M4.3 原子组合停止与指定排队撤回原语（`session.stopExecutionAndWithdraw(options)`）**

- **动机与最小边界**：若仅先调用 `stopExecution` 再循环 `withdrawDelivery`，在活动运行恰好进入结算收尾与出队间隙时，旧队列中的后续项或已武装的 `goalAutoContinuation` 可能抢跑启动；而使用 `abort()` 又会误清队列中无关的新增投递。为此仅新增通用原子控制方法 `stopExecutionAndWithdraw({ expectedExecutionId?, withdrawDeliveryIds?, stopMatchingActiveDeliveries?, stopActiveInternalContinuationForGoalId?, cancelPendingAutoContinuation? })`。
- **同步原子语义**：在同一同步调度边界内先按 `withdrawDeliveryIds` 逐条从内存 FIFO 队列或 `DeliveryLedger` 撤回指定投递（保留未列入的无关排队项），按需同步取消已武装的 `pendingAutoContinuation` 定时器，再按 `expectedExecutionId`（或开启 `stopMatchingActiveDeliveries` 时刚切入 `pre_host` 的目标 `deliveryId`、或指定 `goalId` 的在途 `internal_continuation`）停止活动执行，绝不误停无关投递或调用全局 `abort()`。

21. **M4.4 可信后台唤醒、轮次工具可见性与非阻塞外部等待（通用最小能力）**

- **后台执行来源（`host_background`）与用户绝对优先**：`session.deliverBackground(options?)`（不可由 `send()`/`deliver()` 伪造）在当前会合法起一轮带 `origin: 'host_background'` 与 `EngineInternalTriggerDescriptor` 的受控内部唤醒。普通用户输入与后台调度严格遵循用户优先：当用户新输入或 `abort()` 到来时，尚未进入 Host 的排队 `host_background` 投递会自动让位撤回（`cancellationReason: 'user_preempted'`）；运行中状态保持独立 Trace 与 `origin` 记录。
- **轮次工具可见性覆写（`resolveTurnToolVisibility`）**：宿主可通过 `RuntimeHostSessionOptions.resolveTurnToolVisibility({ origin, activeGoal, ... })` 在每次进入 Host 前以及单次运行中工具状态切换后同步收窄可见工具（仅在已有 `grantedTools` 且未被永久撤权内生效），确保 `host_background` 与 `user` 轮次暴露互不越界的受控工具集。
- **工具运行时上下文与外部等待（`RuntimeToolContext`）**：自定义工具工厂支持 `tools(context)` 接收只读上下文：`context.getActiveRun()` 读取当前执行的可信 `{ origin, executionId, deliveryId, runId }`，`context.requestExternalWait({ reason })` 在工具执行成功后向 `GoalRunDeclarationTracker` 与自动续跑评估器登记 `externalWaitRequested: true`。由此阻塞在同一助手批次或后续文本里的 `goal_complete` 越过等待，当轮安全收敛让出执行权（有 Goal 时原子转入 `'waiting'`，自动续跑以 `'external_wait'` 停止），待外部答复后再按新阶段继续。
