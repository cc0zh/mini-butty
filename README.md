# mini-butty (Stage 1.0)

`mini-butty` 阶段 1.0 最小无界面后端执行内核：基于原版官方 Pi SDK（不 fork、不 patch），通过显式配置的 Magpie OpenAI-compatible 流式接口驱动内存会话与受控只读工具。

## 版本与环境基线

- **Node.js**: `>=22.19.0`（与官方 Pi SDK `engines.node` 对齐；本工作树实测 `v24.20.0`）
- **包管理**: `pnpm@10.4.1`（pnpm workspace）
- **核心官方依赖**:
  - `@earendil-works/pi-coding-agent`: `1.10.0`
  - `@earendil-works/pi-ai`: `1.10.0`
  - `@earendil-works/pi-agent-core`: `1.10.0`
  - `typebox`: `1.3.27`（用于受控工具参数 Schema，与 Pi SDK 内置版本一致）
- **工程工具**: TypeScript `5.9.3`（`strict` + `exactOptionalPropertyTypes` + `noUncheckedIndexedAccess`）、Biome `2.6.12`、Vitest `4.1.12`、tsx `4.23.16`

## 目录结构

```text
packages/engine/src/
  index.ts                   公开 API 导出
  types.ts                   配置、事件、结果与关联 ID 类型
  magpie.ts                  Magpie 显式 OpenAI-compatible 注册与 MAGPIE_* 环境变量解析
  resourceLoader.ts          纯内存 HeadlessResourceLoader（禁用目录扫描与资源发现）
  transientContext.ts        纯内部临时上下文格式化与消息类型标识（无 Host 反向依赖）
  session.ts                 基于 createAgentSession 的无界面内存会话封装
  host/                      阶段 2.1 Execution Host（工具校验装配、实例级权限与撤权、失败关闭脱敏、幂等回收）
  tools/catalogLookup.ts     无副作用、确定性的内存只读目录查询工具
  tools/glossaryLookup.ts    第二个无副作用合成只读工具（验证无需改动 session.ts 即可接入）
  tools/readTextFile.ts      M3.1 显式范围受控只读 UTF-8 文本工具与独立资源撤权作用域
  testing/mockMagpieServer.ts 本地 HTTP/1.1 SSE 模拟网关（离线全链路验证，不 mock SDK）
  testing/piGatewayAdapter.ts Pi SDK 1.10.0 模拟网关路由与双协议测试适配层
  testing/syncHelpers.ts     确定性同步原语（Deferred / Barrier / ActionRecorder / 防挂起超时）
  scripts/verify-e2e.ts      独立端到端验证与 SDK 导入/发现成本观测入口
  scripts/verify-soak.ts     独立离线长程稳定性验证（数百轮对话、多次压缩、并发与生命周期残留趋势）
  scripts/verify-live.ts     有条件的最小真实 Magpie 网关验证入口
```

## 最小公开调用示例

```ts
import { createCatalogLookupTool, createEngineSession } from '@mini-butty/engine';

const session = await createEngineSession({
  sessionId: 'demo-session-01',
  systemPrompt: '你是精简的无界面后端助手。',
  customTools: [createCatalogLookupTool()],
  magpie: {
    baseUrl: 'https://<magpie-host>/v1',
    modelId: '<model-id>',
    apiKey: '<explicit-api-key>',
  },
});

try {
  const result = await session.prompt('查询 MB-001 的目录条目', {
    runId: 'run-01',
    onEvent: (event) => {
      if (event.type === 'text_delta') {
        process.stdout.write(event.delta);
      }
    },
  });
  console.log({ outcome: result.outcome, settled: result.settled, text: result.text });
} finally {
  session.dispose();
}
```

## 运行与验证命令

```bash
pnpm install --frozen-lockfile  # 按锁文件安装依赖
pnpm typecheck                  # TypeScript strict 类型检查
pnpm check                      # Biome 格式与 lint 检查
pnpm test                       # Vitest 快速回归套件（对外契约/HTTP 行为测试 + 模块内部边界单测）
pnpm verify:e2e                 # 独立离线端到端样例（纯内存无宿主扫描、边界输入、中文分片、工具回填、取消复用、并发隔离、显式路由头）
pnpm verify:soak                # 独立离线长程稳定性验证（数百轮合成对话、多次真实 SDK 压缩、并发隔离与创建/取消/销毁资源趋势；不拖慢默认 test）
pnpm verify:live                # 有条件的最小真实 Magpie 网关验证（退出码：0=PASS，1=FAIL/FAILED/ABORTED，2=未配置）
```

## Magpie 环境变量与安全本机配置

`loadMagpieConfigFromEnv` **仅读取显式 `MAGPIE_*` 环境变量**，不读取 `~/.pi` / `PI_CODING_AGENT_DIR` / 其他 provider 环境变量，也不回退到隐式凭据。引擎按所选 `MAGPIE_API` 直接走官方 Pi SDK 对应协议，**不做自动试探或协议回退**，避免双请求。

> **安全提示**：密钥请**仅在用户本机终端会话中通过环境变量临时注入**（或使用受控本机密钥管理工具注入进程环境），**禁止在对话中发送密钥**，也不要把密钥、账户或凭据写入仓库文件。

| 变量名                  | 必填 | 说明                                                                                                                                   |
| ----------------------- | ---- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `MAGPIE_BASE_URL`       | 是   | 网关根地址（`http://` 或 `https://`，本机回环如 `http://127.0.0.1:<port>/v1`）                                                         |
| `MAGPIE_MODEL`          | 是   | 网关上的显式模型 ID（例如已配置的低用量模型 `deepseek/deepseek-flash`）                                                                |
| `MAGPIE_API_KEY`        | 是   | Bearer 鉴权密钥（仅存入内存 `InMemoryCredentialStore`，不落盘、不输出）                                                                |
| `MAGPIE_API`            | 否   | 显式协议：`openai-completions`（默认，`/v1/chat/completions`）或 `openai-responses`（`/v1/responses`）；未知值直接报错，不自动探测回退 |
| `MAGPIE_PROVIDER_ID`    | 否   | 隔离运行时的 provider 标识，默认 `magpie`（显式传入全空白将被拒绝）                                                                    |
| `MAGPIE_TIMEOUT_MS`     | 否   | 单次请求 HTTP 空闲超时（毫秒正整数），默认 `60000`                                                                                     |
| `MAGPIE_MAX_TOKENS`     | 否   | 输出 token 上限（正整数），默认 `4096`（`verify:live` 上限封顶为 `128`）                                                               |
| `MAGPIE_CONTEXT_WINDOW` | 否   | 上下文窗口大小（正整数），默认 `128000`                                                                                                |
| `MAGPIE_HEADERS_JSON`   | 否   | 附加静态请求头 JSON 对象（使用 Node 标准库校验合法头名/头值，按字面量透传，不做壳命令或环境变量展开）                                  |

### 显式会话路由头说明

- 需向网关传递显式会话路由头时，请通过 `magpie.headers` 或 `MAGPIE_HEADERS_JSON` 显式配置；引擎会对值做字面量转义，确保包含 `!` / `$` 等字符时原样透传而不触发 Pi SDK 的命令/环境变量求值。
- Pi SDK 默认在 `compat` 中发送的 `session_id` / `session-id`、`x-client-request-id`、`x-session-affinity` 及请求体 `prompt_cache_key` 属于**标准 OpenAI-compatible 亲和/缓存提示字段，不得推断为 Magpie 专用路由协议**；显式 `magpie.headers` 在 `openai-completions` 与 `openai-responses` 两种协议下均独立透传。

### 本机安全联调命令示例

```powershell
# PowerShell（本机回环 Magpie 网关 + openai-responses 示例；仅作用于当前终端会话，勿提交或粘贴密钥）
$env:MAGPIE_BASE_URL="http://127.0.0.1:<port>/v1"
$env:MAGPIE_API="openai-responses"        # 或省略 / 设为 openai-completions
$env:MAGPIE_MODEL="<configured-model-id>" # 如 deepseek/deepseek-flash
$env:MAGPIE_API_KEY="<your-local-key>"
# 如网关需要显式会话路由头，可附加：
# $env:MAGPIE_HEADERS_JSON='{"x-magpie-session":"live-check-01"}'
pnpm verify:live
```

`pnpm verify:live` 判定规则：

- 缺少或非法 `MAGPIE_*`：输出 `NOT_RUN_UNCONFIGURED`（`liveGatewayVerified: false`），退出码 `2`。
- 传输/网关报错或请求中断：分别输出 `FAILED` / `ABORTED`（`liveGatewayVerified: false`），跳过后续请求，退出码 `1`。
- 仅在同时满足以下条件时输出 `PASS`（`liveGatewayVerified: true`，退出码 `0`），不用 HTTP 200 冒充通过：
  1. 流式对话正常完成并结算，收到非空 `text_delta` 分片与非空最终回复；
  2. 受控只读工具 `lookup_catalog_entry` 被真实调用且针对 `MB-001` 返回 `found: true`，事件与会话消息中存在配对的 `toolCallId`（`assistant toolCall` -> `toolResult` -> 非空最终回复，至少 2 个 turn）。

## 默认资源发现与 SDK 导入成本说明

`pnpm verify:e2e` 内置轻量观测（离线模拟网关模式 `OFFLINE_MOCK_GATEWAY`，`liveGatewayVerified: false`）：

- **SDK 冷导入成本**: `@earendil-works/pi-ai` 约 `~105 ms`，`@earendil-works/pi-coding-agent` 约 `~1.6 s`。原因是 `pi-coding-agent` 公开入口会连带加载交互/TUI、图片处理及内置扩展相关模块；长驻后端进程只需冷导入一次即可复用。
- **零宿主资源发现与纯内存隔离**: `verify:e2e` **禁止**实例化 `DefaultResourceLoader`，杜绝扫描宿主 `HOME`/`USERPROFILE` 技能、项目上下文或执行外部扩展。引擎与 `verify:live` 统一使用纯内存 `HeadlessResourceLoader` + 合成虚拟 `cwd`/`agentDir` + `SettingsManager.inMemory()` + `SessionManager.inMemory()` + `ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false, allowModelNetwork: false })`，加载耗时 `<1 ms`，零磁盘读写、零隐式扩展/技能/上下文文件注入。

## 会话稳定性与事件契约

- **取消 (`abort` / `signal`) vs 销毁 (`dispose`)**：
  - 常规取消（`signal.abort()` 或 `session.abort()`）中止当前运行并结算为 `outcome: 'aborted'`（`session_settled.aborted = true`），会话回到空闲后可继续复用。
  - 运行中调用 `session.dispose()` 会中止底层请求、释放资源并将当前运行一次性结算为 `outcome: 'aborted'`（`session_settled.aborted = true`）；重复调用 `dispose()` 幂等安全，销毁后不可再调用 `prompt()`。若运行已正常结算后再调用 `dispose()`，不会反转既有 `completed` 结论。
- **观察者故障隔离 (`onEvent`)**：`onEvent` 回调中的同步抛出与异步拒绝均与引擎执行隔离——不会污染会话历史、不会阻塞执行、不会导致 `abort()`/`waitForIdle()` 挂起、不会泄漏运行锁，也不会触发 `unhandledRejection`；引擎自身错误（如已销毁调用、并发重入、模型未注册）保持显式抛出。
- **快照隔离**：`tool_call_start.args`、`turn_end.usage`、`EngineRunResult.usage`、`EngineRunResult.toolCalls` 与 `session.getMessages()` 均返回独立快照，修改观察到的事件或返回值不会篡改真实工具执行参数或内部消息历史。
- **多轮用量聚合 (`usage`)**：`EngineRunResult.usage` 聚合**单次 `prompt()` 运行内**所有实际报告了用量的轮次（不跨 `prompt()` 累计，保留合法 SDK 字段），每轮独立快照随 `turn_end.usage`（可选）输出；若上游网关未报告用量（或未完成有效轮次），`usage` 为 `undefined`。

## 阶段 2.1 / 2.2 / 2.3 Execution Host（工具装配、提示词与临时上下文、上下文预算与安全原生压缩）

在 `packages/engine/src/host/` 提供 `createExecutionHostSession`，在 `createEngineSession` 之上组合：

- **阶段 2.1**：工具校验与选择性装配、按实例隔离的权限与动态撤权、失败关闭脱敏、幂等回收。
- **阶段 2.2**：稳定提示词拼装与 Windows 虚拟路径保护、单次请求级临时上下文（纯内存 `context` 钩子，不改历史）、撤权顶层 `tools` 声明同步与轻量输入 Token 缓存命中率观测。
- **阶段 2.3**：Host 自定义工具单次输出 UTF-8 字节上限（默认 32 KiB，兼顾小窗口，头尾保留且不落盘）、复用 Pi `getContextUsage()`/`getSessionStats()` 的当前占用与预算查询（区分 `unknown`/`reported`/`estimated`/累积账单/`inputCache`），以及基于 Pi 官方 `session_before_compact` 与 `compact()` 的安全原生压缩（阈值自动压缩、手动 `compact()`、受限单次溢出恢复、摘要前后脱敏保护与 `transientContext`/撤权隔离）。

详细职责、默认值、统计口径与局限见 [packages/engine/src/host/README.md](packages/engine/src/host/README.md)。

> `getMessages()` 返回的是**当前活跃会话视图**（压缩后由 Pi 会话投影生成，包含 `compactionSummary` 与保留片段，不含已被摘要替换的更早原始消息）。

## 阶段 3.1 Session Runtime 与 M3.1 受限资源只读（`@mini-butty/runtime` / `@mini-butty/engine`）

在 `packages/runtime/` 提供阶段 3.1 持久化会话运行时，依赖 `@mini-butty/engine` 公开 Execution Host 能力（Engine 内仅最小适配 Pi 1.10.0 公开 `SessionManager.create` / `SessionManager.open`；未选持久化时仍默认纯内存）：

- **隔离存储**：显式 `dataDir`（禁写 `~/.pi` / `PI_CODING_AGENT_DIR`）、单写者锁、串行化与同目录临时文件原子替换的 `index.json`，以及原版 Pi JSONL 对话文件。
- **后台凭据注入与隐私边界**：不拦截改写 `SessionManager.appendMessage`，敏感凭据仅在宿主工具执行端从后台注入，在正常工具返回、报错、摘要与对外读取视图（`getMessages()` / `readSessionHistory()`）中脱敏；原始 JSONL 保留非凭据 `toolCall` 参数，且不承诺对用户任意正文自动脱敏。
- **内存 FIFO 排队与 `abort()` 清队**：会话忙时默认在内存 FIFO 排队（有界可配置、可选 `reject`），`abort()` 同步停止出队、清空所有待发并中止当前运行或压缩，等待安全收敛后可复用。
- **重开核权与崩溃对账**：重开时按可信项目/workspace 与当前最新权限重建 Host（默认拒绝，不从历史恢复授权）；异常重启存在未结算 `in_flight` 或无结果 `toolCall` 时仅标为 `interrupted` 并提醒可能存在未知副作用，严禁自动重放，须调用方显式 `resolveInterruption()` 处理后才可继续。
- **M3.1 受限资源只读**：保持 `project.workspace` 仅作为逻辑身份（允许非目录、绝不隐式授予 `cwd` 权限），通过 `@mini-butty/engine` 的 `createReadResourceScope` + `createReadTextFileTool` 显式授权文件/目录并支持按单份资料独立撤权（详见 [packages/engine/src/host/README.md](packages/engine/src/host/README.md) 第 9 节）。

详细设计与边界见 [packages/runtime/README.md](packages/runtime/README.md)。

## 测试分层与离线长程稳定性说明

为兼顾重构自由度与回归防护，测试按所保护行为分为两层，并将 Pi/内核特定适配回归单独标记（不引入重型外部依赖）：

1. **对外契约 / HTTP 行为测试（`[Contract / HTTP Behavior]`）**：仅从 `@mini-butty/engine` 公开入口与本机回环 HTTP SSE 模拟网关观察对外承诺（如撤权后移除声明、拒绝零执行、`tool_call_id`/`call_id` 配对、单终态、取消与销毁不复活、显式重试次数上限、响应头超时 vs 正常 EOF 不完整流 vs 读流中断、摘要正负对照脱敏与阳性内容延续、并发隔离与公开封装逃逸检查），**纯内部重构（包括将会话方法/getter 迁至原型）必须保持通过**；避免绑定 Pi 私有字段/方法、XML 标签格式、完整 JSON 快照、随机 ID 具体值或无契约依据的分段数/内部调用顺序，且用请求到达/事件门控替代固定等待猜时序。
2. **模块内部单测与适配层回归（`[Module Unit]` / `[Pi Adapter Regression]` / `[Internal Adapter]`）**：`[Module Unit]` 聚焦单模块纯算法与输入/格式边界，随职责拆分同步调整、不做跨层 mock；`[Pi Adapter Regression]` 与 `[Internal Adapter]` 明确隔离 Pi 1.10.0 分段摘要竞态、`compactionGuard` 内部守卫或 `ModelRuntime` 原型异常等适配级验证，避免与稳定对外契约混淆。
   - **流式超时边界说明**：Pi SDK 1.10.0 的 `timeoutMs` 覆盖**响应头等待超时**；测试分别独立覆盖响应头超时、正常 EOF 不完整流（200 + 合法分片后 `res.end()` 无终态标记）与读流中断（连接重置/畸形 JSON），本次不新增生产流内空闲超时。

### 独立离线长跑（`pnpm verify:soak`）

- 单独执行 `pnpm verify:soak`（内部启用 `node --expose-gc` 与进程级隔离环境变量，不拖慢 `pnpm test`，不访问真实网关或宿主配置）。
- 默认运行 3 个阶段：240 轮单会话长对话（覆盖阈值/溢出/手动压缩、超限输出裁剪、撤权持续、脱敏与 `transientContext` 隔离）+ 4 会话 × 20 轮双协议并发 + 40 轮（8 批 × 5）创建/正常完成/中途取消/中途销毁生命周期循环。
- 可通过 `SOAK_LONG_TURNS`、`SOAK_CONCURRENT_SESSIONS`、`SOAK_CONCURRENT_TURNS`、`SOAK_LIFECYCLE_BATCHES`、`SOAK_LIFECYCLE_BATCH_SIZE` 配置正整数规模（合法小值/最小值按实际配置工作量与对应不变量校验，不会空跑即绿；默认及以上规模保留 `>=300` 轮与 `>=10` 次压缩强度保障；非法值含 `0`/负数/空白/小数/非数字明确报错退出）。
- 报告严格区分**活跃历史增长（Phase 1 存活会话内 `SessionManager` 历史树留存，而活跃投影视图经压缩收敛）**与**销毁后残留趋势（Phase 3 至少 2 批次 `dispose()` 后多批对比采样）**，**绝不将单点内存读数作为泄漏证明**。

## 范围与已知限制

- 当前覆盖阶段 1.0 执行内核、阶段 2.x Execution Host、阶段 3.x `@mini-butty/runtime`（含持久化会话、受控文件/计算/联网工具、审批与 M3.4 轻量 Trace）以及阶段 M4.1/M4.2/M4.3/M4.4/M4.5（精确执行停止、原子组合撤回、`@mini-butty/secretary` 多任务定位、动态要求、暂停/恢复/取消、压缩/重开恢复、可信后台主动反馈与共享 `ask_user` 业务问答路由、显式授权的轻量后续编排/多源汇聚与有界独立复核，详见 [packages/secretary/README.md](packages/secretary/README.md)）；**不包含** Gateway、M4.6 整体验收、通用 DAG/Workflow 平台、持久消息队列、自动工具重放、SQLite/数据库、BTW、UI/TUI 或长期 Memory。
- 默认禁用全部 Pi 内置裸工具（无 shell、无读/写盘能力）；仅暴露调用方显式传入的 `customTools`。
- 同一 `EngineSession` 实例不支持并行重入 `prompt()`（会显式报错），多请求并发应使用独立 `EngineSession` 实例。
- 每次 `createEngineSession` 创建独立 `ModelRuntime` 与 `InMemoryCredentialStore` 以保证完全隔离；若未来需高并发低开销复用，可在后续阶段引入只读 `ModelRuntime` 共享策略。
- 离线验证（`pnpm test`、`pnpm verify:e2e`、`pnpm verify:soak`、`pnpm verify:runtime-soak`）仅覆盖本地 HTTP SSE 协议闭环与受控离线传输替身，不等价于真实 Magpie 网关线上联调结果；真实网关需显式配置 `MAGPIE_*` 并执行 `pnpm verify:live` 独立验证。
