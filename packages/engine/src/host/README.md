# Execution Host（阶段 2.1 + 2.2）

`packages/engine/src/host/` 在现有 `createEngineSession` 之上提供最小无界面 **Execution Host**，负责：

- **阶段 2.1**：工具校验与选择性装配、按会话实例隔离的权限与动态撤权、失败关闭脱敏、幂等资源回收（不暴露原始 `EngineSession` 或 `AgentSession`）。
- **阶段 2.2**：稳定提示词拼装与虚拟路径保护、单次请求级临时上下文（不改历史）、撤权后顶层工具声明同步，以及轻量输入 Token 缓存命中率观测（全部基于原版官方 Pi SDK 1.10.0 公开 API，零补丁、零私有导入）。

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

- **固定顺序与去重**：`assembleHostSystemPrompt` 按固定顺序拼装可信系统提示词：`roleBaseline`（未提供或全空白时依次回退到 `systemPrompt`、`DEFAULT_HEADLESS_SYSTEM_PROMPT`）→ `[Host Rules]` → `[Host Skills]` → `[Host Memory]` → 兼容旧选项 `appendSystemPrompt`；自动过滤空白并去重，**不硬编码工具名清单**。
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

### 3. 工具装配、权限与撤权声明同步（阶段 2.1 + 2.2）

- **工具名校验与选择性装配**：对全部传入工具（含未授权工具）严格校验名称（`/^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/`）与唯一性；仅装配 `policy.allowedTools` 明确授权的包装器，绝不修改共享 `ToolDefinition`，不暴露原始 `EngineSession` 或 `AgentSession`。
- **撤权后顶层 `tools` 声明同步**：`EngineSession` 提供最小单调收缩接口 `deactivateTool` / `deactivateAllTools`（底层调用 Pi 公开 `AgentSession.setActiveToolsByName`，**永不可用于开通未授权或内置工具**）。调用 `host.revokeTool` / `host.revokeAllTools` 后，**下一次实际模型请求（含同一 prompt 的工具回填后续请求）顶层 `tools` 不再声明被撤工具**，全撤后默认配置下无任何可调用声明。
- **实际执行语义与错误码兼容**：
  - 保留 2.1 的全部执行入口校验（销毁、取消、撤权、`policy.authorize` 失败关闭及异步等待后复检）、脱敏与清理。
  - **已移除声明后模型凭记忆回调**：由于工具已从 `AgentSession` 活动集合移除，Pi SDK 在进入工具包装器前就会在 `prepareToolCall` 直接短路返回 `Tool <name> not found`（真实 `execute` 执行 **0 次**，无参数回显）；Execution Host 在对外事件、`EngineRunResult` 与 `getMessages()` 中仅对已撤工具集合内的该短路错误兼容映射为 `[TOOL_REVOKED]` 拒绝语义（绝不为此重新暴露工具或弱化授权；从未授权的幻觉工具保持原样拒绝）。
  - **同轮或异步授权期间撤权**：仍处于当轮工具集合中的调用由 2.1 包装器直接拦截并抛出 `[TOOL_REVOKED]`（真实 `execute` 执行 **0 次**）。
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
