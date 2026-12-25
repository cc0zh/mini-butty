# Execution Host（阶段 2.1 + 2.2 + 2.3）

`packages/engine/src/host/` 在现有 `createEngineSession` 之上提供最小无界面 **Execution Host**，负责：

- **阶段 2.1**：工具校验与选择性装配、按会话实例隔离的权限与动态撤权、失败关闭脱敏、幂等资源回收（不暴露原始 `EngineSession` 或 `AgentSession`）。
- **阶段 2.2**：稳定提示词拼装与虚拟路径保护、单次请求级临时上下文（不改历史）、撤权后顶层工具声明同步，以及轻量输入 Token 缓存命中率观测（全部基于原版官方 Pi SDK 1.10.0 公开 API，零补丁、零私有导入）。
- **阶段 2.3**：自定义工具输出字节上限、基于 Pi 原生接口的上下文预算查询，以及默认安全的原生上下文压缩（阈值自动压缩、手动压缩、受限单次溢出恢复与摘要脱敏保护）。

## 最小用法

```ts
import {
  CATALOG_LOOKUP_TOOL_NAME,
  createCatalogLookupTool,
  createExecutionHostSession,
  createGlossaryLookupTool,
  formatInputCacheHitRate,
  GLOSSARY_LOOKUP_TOOL_NAME,
} from '@mini-butty/engine';

const host = await createExecutionHostSession({
  sessionId: 'host-demo-01',
  magpie: {
    baseUrl: 'https://<magpie-host>/v1',
    modelId: '<model-id>',
    apiKey: '<explicit-api-key>',
  },
  // 阶段 2.2：稳定角色基线 + 显式可信宿主片段（默认空，绝不自动发现）
  prompt: {
    roleBaseline: '你是受控无界面执行助手。',
    hostRules: ['仅依据事实作答，不臆测未提供信息。'],
    skills: ['可选显式可信技能文本片段'],
    memory: ['可选显式可信记忆摘要片段'],
  },
  tools: [
    createCatalogLookupTool(),
    {
      tool: createGlossaryLookupTool(),
      sensitiveParams: ['contextNote'],
      observableArgs: ['term'],
      dispose: () => {
        // 会话级资源释放（宿主保证至多调用一次）
      },
    },
  ],
  policy: {
    // 默认拒绝：仅显式列入 allowedTools 的合法工具会被装配
    allowedTools: [CATALOG_LOOKUP_TOOL_NAME, GLOSSARY_LOOKUP_TOOL_NAME],
    authorize: ({ toolName }) => ({ allowed: toolName === GLOSSARY_LOOKUP_TOOL_NAME }),
  },
});

try {
  // 单次请求临时上下文：仅出现在本次 run 的请求视图中，不写入历史、下一次输入不残留
  const result = await host.prompt('查询 EXECUTION_HOST', {
    transientContext: { label: 'request-note', content: '仅本次请求参考的外部摘要' },
  });
  console.log('inputCache:', formatInputCacheHitRate(result.inputCache));

  // 撤权后同时同步移除后续请求（含同一 run 工具回填请求）顶层 tools 声明
  host.revokeTool(GLOSSARY_LOOKUP_TOOL_NAME);
} finally {
  await host.dispose(); // 幂等销毁，释放宿主拥有的会话与工具资源
}
```

## 核心契约与边界说明

### 1. 稳定提示词拼装与虚拟路径保护（阶段 2.2）

- **固定顺序与去重**：可信系统提示词按固定顺序拼装：`roleBaseline`（未提供或全空白时依次回退到 `systemPrompt`、`DEFAULT_HEADLESS_SYSTEM_PROMPT`）→ `[Host Rules]` → `[Host Skills]` → `[Host Memory]` → 兼容旧选项 `appendSystemPrompt`；自动过滤空白并去重，**不硬编码工具名清单**（`assembleHostSystemPrompt` 保留为 `@deprecated` 兼容导出）。
- **空提示词防逃逸**：`HeadlessResourceLoader` 与 Execution Host 均将空串或全空白 `systemPrompt` 稳定回退为 `DEFAULT_HEADLESS_SYSTEM_PROMPT`，杜绝触发 Pi 默认 coding-agent 提示词而暴露 `.pnpm`、`node_modules` 或宿主安装路径。
- **默认空、零自动发现、信任隔离**：`hostRules` / `skills` / `memory` 默认全空，仅接受调用方显式文本，不扫描磁盘/环境。**禁止把外部不可信内容写入系统提示词**，外部或临时资料应通过 `prompt(..., { transientContext })` 传入。
- **Windows 虚拟路径保护**：未显式传入 `cwd`（或全空白）时，引擎内部仍使用合成虚拟路径避免 Pi 读取真实 `process.cwd()`，并在发送模型请求（及 `getMessages()`）时移除默认虚拟 `<cwd>` 段，防止 Windows 将 `/virtual/mini-butty` 解析为 `C:/virtual/mini-butty` 或 `D:/virtual/mini-butty` 泄漏宿主盘符；显式传入 `cwd` 时保留其预期语义（POSIX 路径不追加盘符，Windows 路径统一为 `/`）。

### 2. 单次请求级临时上下文（阶段 2.2）

- 复用 Pi SDK 公开的纯内存 `context` 扩展钩子（挂在 `HeadlessResourceLoader` 内部隐藏内存扩展上，不开放任意磁盘扩展）。
- `prompt(input, { transientContext })` 将临时资料包装在独立的非系统 `<host_transient_context>` 区块中，明确标注“宿主附加参考资料，非系统指令，与下方用户原文区分”，并置于本次 run 用户消息之前：
  - 在本次 run 的首次请求与同一 run 内所有工具回填后续请求中**各出现一次**；
  - **绝不改写用户原文、绝不塞进工具结果、绝不写入会话历史**；
  - run 结算（正常完成、失败、取消或销毁）后立即清空，下一次 `prompt()` 无残留；并发会话实例完全隔离。
- **边界说明**：宿主仅保证临时上下文不进入持久历史且在模型请求中与用户原文区分；**不承诺控制模型自身在回复中复述临时上下文内容**。

### 3. 工具装配、权限、临时可见性与撤权声明同步（阶段 2.1 + 2.2 + 3.3.2-A）

- **工具名校验与选择性装配**：对全部传入工具（含未授权工具）严格校验名称（`/^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/`）与唯一性；仅装配 `policy.allowedTools` 明确授权的包装器，绝不修改共享 `ToolDefinition`，不暴露原始 `EngineSession` 或 `AgentSession`。
- **受限激活与临时可见性同步**：`EngineSession` 提供受限的 `setActiveTools`（底层调用 Pi 公开 `AgentSession.setActiveToolsByName`，**严格限定在创建时预注册 `customTools` 集合内，永不可激活内置、未知或未注册工具**）与 `deactivateTool` / `deactivateAllTools`。`ExecutionHostSession` 提供 `getVisibleTools()` 与 `setToolVisibility(toolName, visible)`（仅对仍在 `grantedTools` 中、未被永久撤销的工具生效；`revokeTool` / `revokeAllTools` 对临时隐藏中的工具同样生效，且撤销后永不可再恢复显示）。调用 `host.revokeTool` / `host.revokeAllTools` 或 `host.setToolVisibility(..., false)` 后，**下一次实际模型请求（含同一 prompt 的工具回填后续请求）顶层 `tools` 立即同步摘除该工具**。
- **实际执行语义与错误码兼容**：
  - 保留 2.1 的全部执行入口校验（销毁、取消、撤权、临时隐藏检查、`policy.authorize` 失败关闭及异步等待后复检）、脱敏与清理。
  - **已移除声明后模型凭记忆回调**：由于工具已从 `AgentSession` 活动集合移除，Pi SDK 在进入工具包装器前就会在 `prepareToolCall` 直接短路返回 `Tool <name> not found`（真实 `execute` 执行 **0 次**，无参数回显）；Execution Host 在内部 `message_end` 治理及对外事件、`EngineRunResult` 与 `getMessages()` 中按永久撤销优先于临时隐藏的规则兼容映射为 `[TOOL_REVOKED]` / `[TOOL_HIDDEN]` 拒绝语义并受 `toolOutput.maxBytes` 约束（绝不为此重新暴露工具或弱化授权；从未授权的幻觉工具保持原样拒绝）。
  - **同轮或异步授权期间撤权或隐藏**：仍处于当轮工具集合中的调用由 2.1 包装器在授权前后直接拦截并抛出 `[TOOL_REVOKED]` / `[TOOL_HIDDEN]`（真实 `execute` 执行 **0 次**）。
  - 已在途请求不会被修改；已进入真实 `execute` 的动作不能保证回滚（仅传递 `AbortSignal`）。

### 4. 默认安全脱敏与生命周期（阶段 2.1）

- 对外的 `onEvent`、`EngineRunResult` 与 `getMessages()` 默认采用失败关闭 `'redact-all'` 脱敏；授权工具的真实 `execute` 仍接收原始校验参数。脱敏仅覆盖结构化工具参数与错误文本，不对模型自由文本或正常工具正文作脱敏承诺。
- 常规取消（`signal.abort()` / `host.abort()`）后会话可复用；`host.dispose()` 幂等，同步撤权并取消活跃执行、销毁内部 `EngineSession`，并按注册逆序（LIFO）单次执行宿主拥有的工具 `dispose` 回调，单点失败隔离记录在 `cleanupErrors` 中。

### 5. 轻量输入 Token 缓存命中率观测（阶段 2.2）

- 通过 `turn_end.inputCache`、`EngineRunResult.inputCache` 与公开帮助函数 `computeTurnInputCacheStats` / `summarizeRunInputCacheStats` / `formatInputCacheHitRate` 提供只读统计（不引入缓存预热、TTL 或外部遥测平台）。
- **统计口径（基于官方 Pi SDK 1.10.0 真实换算）**：
  - Pi SDK 1.10.0 在 `openai-completions` 与 `openai-responses` 下均已将 `cached_tokens`（含 `prompt_tokens_details.cached_tokens`、`prompt_cache_hit_tokens`、顶层 `cached_tokens`、`input_tokens_details.cached_tokens`）与 `cache_write_tokens` 从 `usage.input` 中扣除；`usage.cacheWrite1h` 为 `usage.cacheWrite` 的子集。
  - **分子**：`cacheReadTokens = usage.cacheRead`。
  - **分母**：`totalInputTokens = usage.input + usage.cacheRead + usage.cacheWrite`（**不含 `output`，不重复计入 `cached_tokens` 或 `cacheWrite1h`**）。
  - **整次 run 汇总**：按总量加权 `sum(cacheReadTokens) / sum(totalInputTokens)`，绝不对各轮百分比做简单算术平均。
  - **缺失 / 未知 / 分母为 0 / 混合轮次**：
    - 引擎通过 Pi 公开 `provider_stream_event` 检查原始响应是否显式上报了数值型缓存字段：仅在显式上报 `0` 且 `totalInputTokens > 0` 时输出 `status: 'measured', hitRate: 0`（`0.0%`）；上游未上报缓存字段时输出 `status: 'missing', hitRate: undefined`；直接传入归一化 `Usage` 且缺少字段存在性标记时，对 `cacheRead === 0` 输出 `status: 'unknown', hitRate: undefined`，绝不虚报 `0%`。
    - `totalInputTokens === 0` 输出 `status: 'zero_input', hitRate: undefined`。
    - 多轮中存在部分轮次有数据、部分轮次缺失/未知时，输出 `status: 'partial', complete: false, hitRate: undefined`（另附 `measuredOnlyHitRate` 仅供诊断，不冒充完整命中率）。

### 6. 工具输出限制与上下文预算查询（阶段 2.3）

- **工具单次输出上限 (`toolOutput`)**：
  - 默认上限为 `32 KiB`（`32768` UTF-8 字节），可通过 `toolOutput.maxBytes` 配置；默认启用小窗口自适应（`adaptToContextWindow: true`），当 `contextWindow < 32768` 时按 `max(512, floor(contextWindow))` 字节收窄上限，避免单次工具结果立即撑爆小窗口。
  - 按**整个工具结果（含多个文本块）**总 UTF-8 字节计量，超限时在 Unicode 码点边界安全保留头尾与诚实省略提示（不切坏 UTF-8 多字节字符或 UTF-16 代理对，原文不落盘、不伪造保存路径），保留非文本块（如 `image`）、`details` 与 `toolCallId` 配对。
  - 工具抛出错误及 Pi **执行前参数校验失败**（含多字段 schema 拒绝与畸形 JSON `argumentsError`）均统一**先清理参数回显（`Received arguments:` / V8 畸形 JSON 片段）并脱敏已知敏感字段，再按有效 UTF-8 字节上限裁剪**，避免截断将已知敏感字段切半而绕过脱敏。
  - **执行前校验错误早期治理与边界**：由于 Pi SDK 1.10.0 的 `tool_result` 钩子仅在工具真实 `execute()` 返回后触发，执行前拒绝（`validateToolArguments` / `argumentsError` / `Tool not found`）会跳过 `tool_result`；Execution Host 通过 Pi 官方 `message_end` 扩展钩子在 `toolResult` 进入 `SessionManager` 历史、`agent.state.messages`、下一次模型 HTTP 请求与压缩摘要前完成统一脱敏与限长（保留安全诊断、`toolCallId` 与 `isError: true`，不把模型此前生成的 assistant `toolCall` 原始参数计入 `toolResult` 预算或篡改纯 `createEngineSession()` 语义）。在 Pi 1.10.0 内部事件顺序中 `tool_execution_end` 先于 `message_end` 触发，Host 边界对 `onEvent` / `toolCalls` / `getMessages()` 同步执行同一治理；同时 `createExecutionHostSession` 刻意不向外部公开暴露原始 `EngineSession` / `SessionManager`。
- **上下文占用与预算查询 (`getContextUsage()`)**：
  - 直接复用 Pi SDK 公开 `session.getContextUsage()`、`session.getSessionStats()` 与 `calculateContextTokens()`，不自创中文分词或独立估算算法。
  - 严格区分四类指标：
    1. `source: 'unknown'`（空会话、刚压缩完尚未收到下一次模型响应，此时 `tokens`/`remainingTokens`/`percent`/`ratio` 均为 `null`）；
    2. `source: 'reported'`（来自最新有效 post-compaction 上游 usage）vs `source: 'estimated'`（上游未报/全零 usage 或存在尾随消息，使用 Pi 原生 `chars/4` 估算）；
    3. `tokens`/`remainingTokens`/`percent`/`ratio`/`compactionThresholdTokens`（当前窗口占用与余量）vs `cumulativeUsage`（跨轮及摘要累积账单）；
    4. `inputCache`（主请求输入缓存命中率，绝不被压缩摘要请求污染）。

### 7. 安全原生压缩（阶段 2.3）

- **简洁配置与默认兼容**：`compaction` 默认禁用（`enabled: false`，完整保持 2.2 行为）；开启后复用 Pi 原生阈值自动压缩、手动 `compact()` 与受限溢出恢复，**不盲目开启普通网络错误重试**（`retry.enabled: false, maxRetries: 0`）。
- **小窗口自适应 (`resolveEffectiveCompactionSettings`)**：标准窗口沿用 Pi 默认值（`reserveTokens: 16384`, `keepRecentTokens: 20000`）；小窗口下未显式配置或配置 `>= contextWindow` 时自动按比例收窄（默认预留约 25%，保留最近约 35% 活跃预算），保证阈值与切分点可用。
- **溢出恢复与事件语义**：provider 明确返回上下文溢出错误时，可恢复场景下最多触发一次压缩重试，保留已完成工具调用不重跑，不将首次 `agent_end` 误判为最终结果；`compaction_start` / `compaction_end` 与 `EngineRunResult.compactions` / `compactionUsage` 独立汇报，不重复计入主请求 `usage` 或污染 `inputCache`。
- **失败关闭摘要脱敏**：Host 通过内部受控 `session_before_compact` 拦截并直接调用官方导出的 `compact()`（不递归调用 `session.compact()`，不暴露原始 Pi 会话或任意钩子）：
  - 发送给摘要模型前，使用复用 2.1 `redact-all` / `sensitive-only` / `observableArgs` 与错误清洗语义的脱敏副本覆盖 `messagesToSummarize`、`turnPrefixMessages`（同轮拆分段）与 `previousSummary`，并清空 `fileOps`；真实工具仍接收原始校验参数。
  - 摘要返回后与对外事件/错误/`getMessages()` 再次清理已知敏感参数值；任何异常、截断（`stopReason: 'length'`）、空白摘要、取消或销毁均失败关闭拒绝提交，**绝不降级回退到 Pi 未脱敏默认摘要**。
- **`transientContext` 与撤权保护**：`transientContext` 永不进入历史或摘要、不跨轮残留；同轮工具回填及 split-turn 压缩后仍绑定当次输入（位于 `compactionSummary` 之后、保留工具调用/结果之前，绝不落在最后 `toolResult` 后冒充新用户消息）。已撤工具在压缩后不复活。
- **`getMessages()` 语义**：返回当前活跃会话投影视图（压缩后包含 `compactionSummary` 及保留片段，不包含已被摘要替代的更早消息）。
- **明确局限**：脱敏仅针对结构化工具参数、错误清洗及已知敏感参数值，**不承诺清理任意自由文本中的未标记敏感信息**；不提供压缩策略框架、独立分词器、后台预压缩、微压缩或会话持久化。
- **测试边界与稳定性验证**：新增对外契约回归集中在 [contractInterleaving.test.ts](../contractInterleaving.test.ts)（覆盖 `prompt`/`compact` 重入、溢出与分段摘要中途 `abort`/`dispose` 抗迟到响应、异步授权故障与多会话并发隔离、摘要脱敏正负对照与公开封装断言），模块边界单测集中在 [moduleBoundaries.test.ts](../moduleBoundaries.test.ts)，长程稳定性通过独立的 `pnpm verify:soak`（[verify-soak.ts](../scripts/verify-soak.ts)）离线验证。

### 8. 受控单次内部续跑与可证舍弃边界（阶段 3.3.3-A）

- **受控内部续跑（`continueInternal`）**：`EngineSession` 与 `ExecutionHostSession` 提供专用的 `continueInternal(options)` 入口（不接受任意正文或来源覆盖参数），复用与 `prompt()` 完全相同的单次运行锁、权限授权、撤权、工具输出治理、`transientContext` 与事件/用量结算通路；底层通过 Pi 公开 `sendCustomMessage(..., { triggerTurn: true })` 落盘为 `custom_message`（`customType: 'mini_butty_internal_continuation'`, `display: false`），正文仅为固定无业务正文且明确不新增授权的信号 `INTERNAL_CONTINUATION_SIGNAL`。
- **临时上下文定位与摘要请求实测边界**：`findTransientContextInsertIndex` 同时识别普通 `user` 触发消息与 `mini_butty_internal_continuation` 自定义触发消息，确保 `transientContext`（含目标快照与声明规则）在初次请求与工具回填请求中均准确插入在当次触发消息之前，并在 split-turn 溢出压缩后置于 `compactionSummary` 之后、保留工具调用之前（不入历史、不入摘要、不跨轮残留）。Pi SDK 1.10.0 的 `convertToLlm()` 与 `serializeConversation()` 会将 `custom_message` 在主请求与摘要请求中转换为 `role: 'user'` / `[User]: ...`，因此固定信号必须保持极短、无业务正文并显式声明 `user_authorized=false; grants_permission=none`，由宿主临时注入、Pi 自定义固定信号与模型主动复述三者严格区分。
- **可证舍弃边界（`readPersistedBranchBaseline` / `resolveInterruptedTranscript`）**：`persistence.ts` 提供 `readPersistedBranchBaseline()` 读取当前持久化分支尾 ID（明确区分已知空历史 `{ kind: 'empty' }` 与既有记录 `{ kind: 'entry', leafId }`），`resolveInterruptedTranscript(..., { strategy: 'discard-unsettled-turn', turnBaseline })` 严格仅舍弃 `turnBaseline` 之后当前活跃分支的可编辑条目；若基线缺失（如混杂历史或已结算尾部的旧记录）、基线不在活跃分支（回退/切换分支）、基线后发生 `compaction`/`branch_summary` 或跨界 `context_edit`，或基线前已存在未配对调用，则以 `UNSETTLED_BOUNDARY_UNPROVABLE` 拒绝破坏性舍弃并完整保留历史（仅无歧义的旧版普通 `user` 未结算尾部维持兼容）。

### 9. 受控资源范围只读能力（M3.1）

在 `packages/engine/src/tools/readTextFile.ts` 提供 `createReadResourceScope` 与单一受限只读工具 `createReadTextFileTool`（`READ_TEXT_FILE_TOOL_NAME = 'read_text_file'`），用于可信宿主显式授权两份资料或指定输入目录的 UTF-8 文本只读访问：

```ts
import {
  createExecutionHostSession,
  createReadResourceScope,
  createReadTextFileTool,
  READ_TEXT_FILE_TOOL_NAME,
} from '@mini-butty/engine';

const scope = createReadResourceScope({
  files: [fileA, fileB],
  directories: [inputDir],
});

const host = await createExecutionHostSession({
  magpie,
  tools: [createReadTextFileTool({ scope })],
  policy: { allowedTools: [READ_TEXT_FILE_TOOL_NAME] },
});

// 单独收回一份资料权限；另一份授权资料与 read_text_file 工具本身仍可继续使用
scope.revokeFile(fileA);
```

- **默认拒绝与零隐式授权**：默认不装配到 `createEngineSession`、`createExecutionHostSession` 或 `@mini-butty/runtime` 会话；即使工具可见，空 `ReadResourceScope` 或未列入范围的路径一律拒绝。Runtime 的 `project.workspace` 保持逻辑身份语义（允许非目录），绝不隐式授予 `cwd` 或 `project.workspace` 读权限；同 `workspace` 的不同会话须各自传入独立 `scope`。
- **选型说明（未直接复用 Pi `createReadTool`）**：经核对官方 Pi SDK 1.10.0 `createReadTool`（`dist/core/tools/read.js` 与 `path-utils.js`），其在调用 `ReadOperations.access` 前会先执行 `resolveReadPathAsync(path, ctx?.cwd || cwd)`，展开 `~` 并按多变体探测宿主文件系统 `F_OK`，且超长行错误会回显 `${path}` 并提示 `bash: sed`。因此 M3.1 采用基于公开 `defineTool` 的单一最小受限实现，完全杜绝 `~`、`file://`、驱动器相对路径与 `cwd` 回退探测。
- **元数据校验 vs 实际内容读取**：
  - 词法越界、`..` 逃逸、相对路径无目录授权、未授权绝对路径与已撤权路径在纯内存阶段直接拒绝（`[RESOURCE_ACCESS_DENIED]` / `[INVALID_PATH]`），零 `lstat`/`realpath`/`open` 系统调用；
  - 词法命中候选后先执行 `lstat` + `realpath` 校验规范化目标仍在授权文件或授权目录子树内（拦截指向范围外的符号链接与 Windows junction），再经 `open` + `fstat` 校验非常规文件（`[NOT_REGULAR_FILE]`）与体积上限（默认 `1 MiB`，`[FILE_TOO_LARGE]`），分块读取时检测 NUL 字节与无效 UTF-8（`[UNSUPPORTED_BINARY_FILE]`），并在入口、异步 `policy.authorize` 返回后、打开前及读取返回前多次复检最新 `scope` 授权与 `AbortSignal`。
  - 错误消息与 `details` 均不回显无关宿主路径或文件内容，并受 Execution Host `toolOutput.maxBytes`（默认 32 KiB）与参数脱敏约束。
- **独立观察与未保证边界**：拒绝时未授权文件内容读取量为零（可在独立脚本或测试中通过包裹/spy `node:fs/promises` 的 `open` 为 0 次调用，以及检验 `tool_call_end`/`getMessages()`/网关请求无未授权哨兵文本与宿主路径独立验证）。本能力为**应用层受控工具边界，不宣称 OS 沙箱**：在无 `O_NOFOLLOW`/目录句柄钉扎（如 Windows）的平台上，不保证防御 `realpath()` 与 `open()` 之间的并发文件系统 TOCTOU 路径替换竞争，也不承诺撤回已向模型提供的内容或已发生的操作。

### 10. 通用审批门控与目标绑定检查器（M3.2）

- `CreateExecutionHostSessionOptions.approval` 提供可选、默认关闭的 Host 执行前审批门控（位于 `policy.authorize` 之后、`originalTool.execute` 之前）；未配置时保持原有行为，普通异步 `policy.authorize` 不会误触发人工审批。
- 通过 `HostToolApprovalInspector`（`HostToolRegistration.approvalInspector` 或 `createReadTextFileTool` 内置注册）实现与核心调度解耦的目标预检、可信范围枚举（单个授权文件或已授权目录）、范围撤权通知、执行前绑定复核（`verifyBinding` / `executeBound`，拦截等待期目标漂移）以及工具撤销/隐藏时的立即等待中止信号。

### 11. M3.3 受控文件工具套件（`list_files` / `find_files` / `grep_text` / `write_text_file` / `edit_text_file`）

- **默认关闭与权限隔离**：五项工具均默认关闭，须由可信宿主显式构造并经 `policy.allowedTools` 装配；绝不隐式授予 `process.cwd()` 或逻辑 `workspace` 权限。
  - **读侧复用 `ReadResourceScope`**：`createListFilesTool`（`list_files`）、`createFindFilesTool`（`find_files`）与 `createGrepTextTool`（`grep_text`）共用 `ReadResourceScope`，与 `read_text_file` 保持同源范围约束；单文件授权时仅枚举/检索该文件本身，不暴露相邻目录成员；读侧授权与读侧 `allow_always` 规则绝不授予写或编辑权限。
  - **写侧（仅新建）`WriteResourceScope`**：`createWriteResourceScope` + `createWriteTextFileTool`（`write_text_file`）仅允许在显式授权目录或目标文件路径下**新建** UTF-8 文本文件（拒绝 NUL 字节与超限内容），默认且仅支持新建；冲突拒绝（`[FILE_ALREADY_EXISTS]`），最终通过 `O_WRONLY | O_CREAT | O_EXCL`（附加可用 `O_NOFOLLOW`）原子排他创建防止并发抢占，禁止静默覆盖。
  - **编辑侧 `EditResourceScope`**：`createEditResourceScope` + `createEditTextFileTool`（`edit_text_file`）仅对另有明确授权的已有 UTF-8 文本文件做**唯一精准局部替换**；`WriteResourceScope` 授权新建并不自动获得编辑既有或新建文件的权限。未匹配（`[EDIT_NOT_FOUND]`）、歧义（`[EDIT_AMBIGUOUS]`）或审批期间目标/内容变化（`[TARGET_BINDING_CHANGED]`）均拒绝执行并保持原文件完整；尽量保留未编辑部分、原始换行（`\r\n` / `\n`）与 UTF-8 BOM。

```ts
import {
  createEditResourceScope,
  createEditTextFileTool,
  createExecutionHostSession,
  createFindFilesTool,
  createGrepTextTool,
  createListFilesTool,
  createReadResourceScope,
  createReadTextFileTool,
  createWriteResourceScope,
  createWriteTextFileTool,
  EDIT_TEXT_FILE_TOOL_NAME,
  FIND_FILES_TOOL_NAME,
  GREP_TEXT_TOOL_NAME,
  LIST_FILES_TOOL_NAME,
  READ_TEXT_FILE_TOOL_NAME,
  WRITE_TEXT_FILE_TOOL_NAME,
} from '@mini-butty/engine';

const readScope = createReadResourceScope({ directories: [docsDir] });
const writeScope = createWriteResourceScope({ directories: [notesDir] });
const editScope = createEditResourceScope({ files: [targetNote] });

const host = await createExecutionHostSession({
  magpie,
  tools: [
    createListFilesTool({ scope: readScope }),
    createFindFilesTool({ scope: readScope }),
    createGrepTextTool({ scope: readScope }),
    createReadTextFileTool({ scope: readScope }),
    createWriteTextFileTool({ scope: writeScope }),
    createEditTextFileTool({ scope: editScope }),
  ],
  policy: {
    allowedTools: [
      LIST_FILES_TOOL_NAME,
      FIND_FILES_TOOL_NAME,
      GREP_TEXT_TOOL_NAME,
      READ_TEXT_FILE_TOOL_NAME,
      WRITE_TEXT_FILE_TOOL_NAME,
      EDIT_TEXT_FILE_TOOL_NAME,
    ],
  },
});
```

- **模式范围与遍历限额（纯 Node 标准库，无外部命令/Shell）**：
  - `list_files`：受 `maxEntries`（默认 `200`）与 `limit` 限制；不随符号链接或 Windows junction 穿透到范围外。
  - `find_files`：支持线性时间简单通配符 `*`、`?`、`**`（不含正则），受 `maxResults`（默认 `200`）、`maxDepth`（默认 `20`）与 `maxVisitedEntries`（默认 `10000`）限制，递归遍历不跟随目录符号链接/junction 以避免越界与循环。
  - `grep_text`：**仅支持安全简明的字面量（literal substring）检索**（不求值正则表达式，零 ReDoS 风险），可选简单文件名过滤 `filePattern` 与 `caseSensitive`（默认 `true`）；受 `maxFileBytes`（默认 `1 MiB`）、`maxResults`（默认 `100`）、`maxDepth`、`maxVisitedEntries` 与单行有界预览 `maxLinePreviewChars`（默认 `240` 码点）约束，自动跳过二进制/非 UTF-8 与超限文件，返回可复查路径、1 起始行号/列号与有界片段。
  - `write_text_file` 与 `edit_text_file` 均接入 M3.2 `HostToolApprovalInspector`（默认不把正文/`oldText`/`newText` 复制到预览事件；支持等待期目标/内容变更检测、撤权/隐藏/拒绝/中止拦截，无审批配置时同样独立强制作用域与目标校验）。
- **真正提交边界与不可兑现的 OS 级并发保证**：
  - **`write_text_file` 提交边界**：若授权目录下缺少中间子目录则逐段校验后创建，最终通过 `O_CREAT | O_EXCL` 在内核原子独占创建目标文件并写入 + `fsync`（写入未完成即关闭并尽最大努力删除该新建半成品，绝不删除既有冲突文件）。
  - **`edit_text_file` 提交边界**：先校验读取原字节、SHA-256 摘要与 `lstat` 元数据快照；写入同目录随机临时文件并 `fsync` 关闭，在原子 `rename` 前最后一次复检 `AbortSignal`、作用域授权与目标 `lstat`（`ino`/`dev`/`size`/`mtimeNs`）未漂移后再 `rename` 替换，写失败或并发漂移时删除临时文件并完整保留既有原件。
  - **不可兑现的 OS 级并发保证**：受限于通用文件系统（如 Windows / POSIX 缺乏针对常规文件“仅当 inode/内容未变时才原子替换”的条件 `rename` 系统调用及无全局目录句柄钉扎），无法消除最终预检与 `rename`/`open` 之间的极微秒级文件系统 TOCTOU 竞争窗口，也不宣称 OS 级强沙箱或跨进程分布式锁。

### 12. M3.3 受控联网工具（`web_search` / `web_fetch`）

- **最简启用（默认关闭，零隐式外发）**：两项工具默认不装配；须由可信宿主显式传入 `tools` 并列入 `policy.allowedTools` 才对模型可见；未启用、审批拒绝/取消或执行前撤权均为零外发。模型不可指定搜索后端地址、密钥或 HTTP 请求头。

```ts
import {
  createExecutionHostSession,
  createWebFetchTool,
  createWebSearchTool,
  WEB_FETCH_TOOL_NAME,
  WEB_SEARCH_TOOL_NAME,
} from '@mini-butty/engine';

const host = await createExecutionHostSession({
  magpie: {
    baseUrl: 'https://<magpie-host>/v1',
    api: 'openai-responses', // web_search 仅支持明确启用的兼容 openai-responses 通道
    modelId: '<model-id>',
    apiKey: '<explicit-api-key>',
  },
  tools: [createWebSearchTool(), createWebFetchTool()],
  policy: {
    allowedTools: [WEB_SEARCH_TOOL_NAME, WEB_FETCH_TOOL_NAME],
  },
});
```

- **`web_search` 与 `web_fetch` 的职责与策略分离**：
  - **`web_search`（受信任 Magpie 服务端检索）**：复用当前会话在 `ModelRuntime` 注册的 Magpie 模型与凭据（`ctx.model` + `ctx.modelRegistry.getApiKeyAndHeaders`），向受信任 Magpie `/responses` 发送最小检索请求（`tools: [{ type: 'web_search' }]`, `include: ['web_search_call.action.sources']`）。仅对明确启用且兼容 `openai-responses` 的通道生效；对 `openai-completions` 直接返回 `[WEB_SEARCH_UNSUPPORTED]`（零请求），绝不静默切换模型/协议、向 Exa 或第三方转发或绕过 Magpie 直连供应商。严禁携凭据跟随 HTTP 3xx 重定向（`[WEB_SEARCH_REDIRECT_BLOCKED]`），严格校验响应中存在服务端 `web_search_call` 与有效 `http(s)` 来源（拒绝仅凭模型生成链接宣称已联网 `[WEB_SEARCH_NOT_PERFORMED]`），并区分无结果（`status: 'no_results'`）、限流、未搜索、不支持、认证失败、普通错误、超时与中止。
  - **`web_fetch`（公开网页只读获取）**：直连公开 `http(s)` URL（经 `node:dns/promises` 解析并通过 `undici` `Agent` 固定连接已校验公网 IP，不走 `HTTP_PROXY`/`HTTPS_PROXY` 环境代理，不转发 Magpie 凭据或宿主头）。严格拒绝非 `http(s)` 协议、URL 内嵌凭据、`localhost`/`*.localhost`/`*.local`/`*.internal`、单标签主机名及环回/私网/链路本地/CGNAT/ULA/IPv4-mapped 私网 IP；每次重定向均重新校验协议、公开地址与宿主 `authorizeTarget`（如有）。
- **对外发送的数据、限额与不可信资料隔离**：
  - `web_search` 对外仅向受信任 Magpie 端点发送 `model`、包含 `query`（上限 `1000` 码点）的检索输入与宿主静态认证头；默认超时 `30_000 ms`，最多保留 `20` 条来源、摘要上限 `8_000` 码点、响应上限 `2 MiB`。
  - `web_fetch` 对外仅发送 `GET` 目标 URL（不含 `#fragment` 与凭据）及最小公开头（`user-agent`、`accept`、`accept-language`）；默认超时 `30_000 ms`、最大跳转 `5` 次、响应体上限 `2 MiB`、仅支持 HTML/XHTML、`text/*`、`application/json`、`application/xml`、`*+json`、`*+xml`、`application/javascript`、`application/x-ndjson`（拒绝二进制并立即取消流）。分页 `offset` 按 Unicode 码点推进，每页同时受 `maxPageChars`（默认 `12_000`）与 `maxPageBytes`（默认 `16 KiB`）约束，兼容中文/emoji 与 Host `32 KiB` 输出预算。
  - 两者的审批预览（`HostToolApprovalInspector`）、持久化 `approvals.json` 规则与错误消息均不暴露原始 URL 查询参数值（`?key=[REDACTED]` / `?sha256=...`）、私有 IP 地址或 Magpie 密钥；返回正文均附带 `UNTRUSTED_WEB_NOTICE`，按不可信外部资料处理，绝不扩大文件作用域或工具权限。
- **成熟组件与离线依赖边界**：
  - HTTP 传输与固定 IP 连接使用显式声明的 `undici@8.12.4`。
  - 本工作环境离线 pnpm 缓存未包含 `@mozilla/readability`、`linkedom`、`turndown`（及 `@types/turndown`），因此本阶段 HTML 正文提取采用内建线性时间（O(N)）轻量简报提取器（`htmlBriefing.ts`，无脚本执行与回溯 ReDoS），完成标题提取、`<main>`/`<article>` 优先选取、脚本/样式/隐藏元素剔除、基础块级 Markdown 化与实体解码；不自造大型完整 DOM/Readability 解析器。如需切换至 Readability + linkedom + turndown，联网后可在 `packages/engine` 执行 `pnpm --filter @mini-butty/engine add @mozilla/readability linkedom turndown` 与 `-D @types/turndown`。
  - **模拟验证与真实联调边界**：`pnpm test` 中的 `webTools.test.ts` 与 `webToolsRuntime.test.ts` 使用真实 Pi SDK 1.10.0 + 本机回环 HTTP/SSE 模拟 Magpie 及 `@mini-butty/engine/testing` 的受控传输验证全链路契约，**不等价于真实公网与真实 Magpie 网关在生产环境中的服务端 `web_search` 实际计费、配额或上游兼容性联调结果**。

### 13. M3.4 工具真实执行边界与轻量助手条目追踪

- **工具请求 vs 真正进入执行**：`EngineEvent` `tool_call_start` 早于 Host 策略与审批门控触发，不能等同真实执行；Host 在 `tool_call_end` 与 `ObservedToolCall` 上直接附带来自门控本身的结构化字段 `enteredExecution`（仅当 `originalTool.execute` / `boundExecutor` 实际被调用时为 `true`）、`executionStage`（`'preparation' | 'pre_check' | 'policy' | 'approval' | 'binding_check' | 'execution'`）与 `reasonCode`（不从可被脱敏/截断的错误文案反推）。注意：`enteredExecution: true` 仅证明进入了工具执行体，不证明文件写盘成功等外部副作用，客观验收须由外部检查器核对。
- **单次运行助手 `entryId` 关联与受控只读回查**：`EngineRunResult` 返回基于 `sessionManager.getLeafId()`（执行前）与 `sessionManager.getBranch()`（执行后，计入活动分支 `context_edit` 与可读文本规则）推导的 `assistantEntryIds`（0、1 或 N 条）及 `entryAssociation`（`'associated' | 'none' | 'unprovable'`）；`readSanitizedPersistedAssistantEntriesByIds` 提供只读按 `entryId` 校验与 Host 脱敏读取，显式区分 `visible`、`discarded_or_omitted`、`side_branch`、`not_visible_assistant` 与 `missing_in_transcript`。
