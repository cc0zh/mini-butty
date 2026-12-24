# Execution Host（阶段 2.1：工具装配与权限）

`packages/engine/src/host/` 在现有 `createEngineSession` 之上提供最小无界面 **Execution Host**，负责工具校验与装配、按会话实例隔离的权限控制、默认安全脱敏与资源回收，**不修改 `session.ts` 或 Pi SDK**，也不暴露允许绕过宿主的原始 `EngineSession`。

## 最小用法

```ts
import {
  CATALOG_LOOKUP_TOOL_NAME,
  createCatalogLookupTool,
  createExecutionHostSession,
  createGlossaryLookupTool,
  GLOSSARY_LOOKUP_TOOL_NAME,
} from '@mini-butty/engine';

const host = await createExecutionHostSession({
  sessionId: 'host-demo-01',
  magpie: {
    baseUrl: 'https://<magpie-host>/v1',
    modelId: '<model-id>',
    apiKey: '<explicit-api-key>',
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
  const result = await host.prompt('查询 EXECUTION_HOST');
  host.revokeTool(GLOSSARY_LOOKUP_TOOL_NAME); // 撤权后新调用不进入真实 execute
} finally {
  await host.dispose(); // 幂等销毁，释放宿主拥有的会话与工具资源
}
```

## 核心契约与边界说明

1. **工具名校验与选择性装配**：
   - 先对**全部传入工具（含未授权工具）**校验名称合法性（`/^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/`，禁止空白、`*` 通配符与 `+`/`-` 修饰符）与唯一性；重名或非法名直接拒绝，防止 SDK 后者覆盖前者或误开内置工具。
   - 仅将 `policy.allowedTools` 明确授权的工具包装后传入 `createEngineSession.customTools`；未授权工具与幻觉调用不会触达真实 `execute`。
2. **实例级权限隔离与撤权边界**：
   - 宿主按会话实例创建独立包装器，绝不修改共享 `ToolDefinition` 对象；同一工具定义可在并发会话中绑定不同策略。
   - 执行入口以当前状态再次校验（销毁、取消、撤权、`policy.authorize` 默认拒绝）；若 `authorize` 为异步等待，返回后在进入真实 `execute` 前会再次核验撤权与取消信号。
   - **已知边界**：已进入真实 `execute` 的动作不能保证回滚（仅传递 `AbortSignal`）；运行期 `revokeTool()` 后，模型上下文中已发出的旧工具声明可能仍可见，宿主不为隐藏旧声明改造 SDK 内核，而是在执行入口严格拦截。
3. **默认安全脱敏与范围说明**：
   - Pi SDK 可能在授权前发出携带原始参数的 `tool_execution_start`；宿主对外的 `onEvent`、`EngineRunResult`（含 `events` 与 `toolCalls`）以及 `getMessages()` 默认采用 `'redact-all'` 脱敏，且**脱敏失败（异常/恶意 getter/循环引用）一律失败关闭返回占位符，绝不退回原文**。
   - 授权工具的真实 `execute` 仍接收未经篡改的原始校验参数；协议 `toolCallId` 配对、流式 `text_delta` 与 `sessionId`/`runId`/`seq` 不受破坏。
   - 宿主拒绝错误为不含参数的固定模板；对外错误观察与包装后的工具异常会剥离 Pi SDK `Received arguments:` 回显并擦除追踪参数值。
   - **脱敏范围边界**：脱敏仅覆盖结构化工具参数、宿主拒绝/工具错误文本与 `getMessages()` 中的 `toolCall.arguments` / 错误 `toolResult`；**不对模型生成的自由文本（`text_delta` / `result.text`）或正常工具返回正文作脱敏承诺**。
4. **取消、幂等销毁与资源所有权**：
   - 常规取消（`signal.abort()` / `host.abort()`）中止活跃执行及等待中的异步授权，会话可复用。
   - `host.dispose()` 幂等：同步停止接收新调用、撤销授权、取消活跃执行并销毁内部 `EngineSession`，随后按注册逆序（LIFO）逐一执行宿主拥有的工具 `dispose` 回调；单个回调失败隔离记录在 `cleanupErrors` 中，不影响其余回调；每个回调至多执行一次。创建会话中途失败时亦执行相同逆序回收以避免泄漏。
   - **资源所有权**：
     - 宿主拥有：内部 `EngineSession`、`HostToolRegistration.dispose` 回调。
     - 调用方拥有：共享 `ToolDefinition`、外部 `AbortSignal`、`policy` 回调、`onEvent` 观察者与只读数据集（宿主不修改、不销毁）。
