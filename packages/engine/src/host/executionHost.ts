import { randomUUID } from 'node:crypto';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { DEFAULT_MAGPIE_CONTEXT_WINDOW } from '../magpie.js';
import {
  createEngineSessionInternal,
  type InternalCompactionGuard,
  type InternalToolResultGuard,
} from '../session.js';
import type {
  EngineCompactOptions,
  EngineCompactResult,
  EngineContextUsage,
  EngineEvent,
  EngineInternalContinuationOptions,
  EnginePromptOptions,
  EngineRunResult,
  EngineSession,
  EngineSessionPersistenceInfo,
  EngineStartupMetrics,
} from '../types.js';
import { getToolApprovalInspector } from './approvalInspector.js';
import { assembleHostSystemPrompt } from './promptAssembly.js';
import {
  buildRedactorConfig,
  extractScrubValues,
  extractSensitiveValues,
  governToolErrorText,
  indexSensitiveValuesFromHistory,
  type SessionRedactorConfig,
  sanitizeCompactionPreparation,
  sanitizeCompactionResult,
  sanitizeEngineCompactResult,
  sanitizeEngineEvent,
  sanitizeEngineMessages,
  sanitizeEngineRunResult,
  sanitizeHostToolResultMessage,
  sanitizeToolArguments,
  scrubKnownSensitiveText,
  scrubToolResultSecrets,
  scrubUnknownValueSecrets,
  type ToolRedactionRule,
} from './redaction.js';
import { limitToolResultOutput, resolveToolOutputLimits } from './toolOutput.js';
import type {
  CreateExecutionHostSessionOptions,
  ExecutionHostSession,
  HostCleanupError,
  HostDisposeResult,
  HostToolApprovalInspector,
  HostToolApprovalResult,
  HostToolDefinition,
  HostToolInput,
  HostToolRegistration,
  HostToolTargetInspection,
  ToolPolicyDecision,
  ToolPolicyDenyCode,
} from './types.js';

/**
 * Valid host tool name format:
 * - Starts with ASCII letter, digit, or underscore (rejects Pi SDK `+name`/`-name` modifiers and whitespace)
 * - Contains only `[A-Za-z0-9_-]` (rejects Pi SDK `*` glob wildcards and invalid OpenAI function chars)
 * - Length 1..64
 */
export const HOST_TOOL_NAME_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/u;

const SAFE_DENY_CODE_PATTERN = /^[A-Za-z0-9_-]{1,48}$/u;
const DEFAULT_DISPOSE_GRACE_PERIOD_MS = 5_000;

export function isValidHostToolName(name: unknown): name is string {
  return typeof name === 'string' && HOST_TOOL_NAME_PATTERN.test(name);
}

export function validateHostToolName(name: unknown): string {
  if (!isValidHostToolName(name)) {
    throw new Error(
      `Invalid host tool name "${String(name)}": must match ${HOST_TOOL_NAME_PATTERN.source} (no whitespace, wildcards, or leading +/- modifiers).`
    );
  }
  return name;
}

function isToolRegistration(entry: HostToolInput): entry is HostToolRegistration {
  return (
    typeof entry === 'object' &&
    entry !== null &&
    'tool' in entry &&
    typeof entry.tool === 'object' &&
    entry.tool !== null
  );
}

function formatSafeError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function normalizeSafeDenyCode(code: unknown, fallback: ToolPolicyDenyCode): string {
  if (typeof code === 'string' && SAFE_DENY_CODE_PATTERN.test(code)) {
    return code;
  }
  return fallback;
}

function createSafeDenialError(toolName: string, code: string): Error {
  if (
    code === 'SESSION_DISPOSED' ||
    code === 'EXECUTION_ABORTED' ||
    code === 'APPROVAL_CANCELLED' ||
    code === 'APPROVAL_TIMED_OUT'
  ) {
    return new Error(`Tool "${toolName}" execution aborted [${code}].`);
  }
  return new Error(`Tool "${toolName}" execution denied by host policy [${code}].`);
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    'then' in value &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

function notifyHostObserver(onEvent: (event: EngineEvent) => void, event: EngineEvent): void {
  try {
    const result: unknown = onEvent(event);
    if (isPromiseLike(result)) {
      result.then(undefined, () => {
        // Isolate observer async rejections from host execution and settlement.
      });
    }
  } catch {
    // Isolate observer synchronous throws from host execution and settlement.
  }
}

function cloneSnapshot<T>(value: T): T {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  try {
    return structuredClone(value);
  } catch {
    return value;
  }
}

interface NormalizedToolEntry {
  readonly name: string;
  readonly tool: HostToolDefinition;
  readonly rule: ToolRedactionRule;
  readonly approvalInspector?: HostToolApprovalInspector;
  readonly dispose?: () => void | Promise<void>;
}

interface OwnedCleanupHook {
  readonly toolName: string;
  readonly dispose: () => void | Promise<void>;
  invoked: boolean;
}

async function runOwnedCleanupHooks(
  hooks: readonly OwnedCleanupHook[]
): Promise<readonly HostCleanupError[]> {
  const errors: HostCleanupError[] = [];
  for (let i = hooks.length - 1; i >= 0; i -= 1) {
    const hook = hooks[i];
    if (!hook || hook.invoked) {
      continue;
    }
    hook.invoked = true;
    try {
      await hook.dispose();
    } catch (error) {
      errors.push({
        toolName: hook.toolName,
        message: formatSafeError(error),
      });
    }
  }
  return errors;
}

function awaitWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(new Error('Aborted'));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(new Error('Aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      }
    );
  });
}

async function waitWithGracePeriod(promise: Promise<unknown>, graceMs: number): Promise<void> {
  if (graceMs <= 0) {
    await promise.catch(() => undefined);
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise.catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, graceMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/**
 * Creates a minimal, isolated Execution Host session wrapping `createEngineSession`:
 * - Validates tool name format and uniqueness across ALL supplied tools (including ungranted ones)
 * - Assembles only explicitly granted tools into `customTools` without mutating shared definitions
 * - Re-checks policy, revocation, disposal, and cancellation at execution entry (and after async auth)
 * - Redacts outward tool arguments fail-closed across `onEvent`, results, and sanitized `getMessages()`
 * - Does not expose the raw `EngineSession`
 * - Enforces idempotent disposal and safe reverse-order single-invocation resource cleanup
 */
export async function createExecutionHostSession(
  options: CreateExecutionHostSessionOptions
): Promise<ExecutionHostSession> {
  const cleanupHooks: OwnedCleanupHook[] = [];
  const rawTools = options.tools ?? [];

  // Collect any host-owned tool cleanup hooks first so validation or creation failures never leak them.
  for (let i = 0; i < rawTools.length; i += 1) {
    const raw = rawTools[i];
    if (raw && isToolRegistration(raw) && typeof raw.dispose === 'function') {
      const label =
        typeof raw.tool?.name === 'string' && raw.tool.name.trim().length > 0
          ? raw.tool.name
          : `tool#${i}`;
      cleanupHooks.push({
        toolName: label,
        dispose: raw.dispose,
        invoked: false,
      });
    }
  }

  try {
    const disposeGracePeriodMs = options.disposeGracePeriodMs ?? DEFAULT_DISPOSE_GRACE_PERIOD_MS;
    if (!Number.isInteger(disposeGracePeriodMs) || disposeGracePeriodMs < 0) {
      throw new Error('disposeGracePeriodMs must be a non-negative integer.');
    }
    const configuredContextWindow = options.magpie.contextWindow ?? DEFAULT_MAGPIE_CONTEXT_WINDOW;
    const toolOutputLimits = resolveToolOutputLimits(options.toolOutput, configuredContextWindow);
    const normalizedEntries: NormalizedToolEntry[] = [];
    const seenToolNames = new Set<string>();
    const toolRules = new Map<string, ToolRedactionRule>();

    for (let i = 0; i < rawTools.length; i += 1) {
      const raw = rawTools[i];
      if (!raw || typeof raw !== 'object') {
        throw new Error(`Invalid tool registration at index ${i}: expected a tool definition.`);
      }

      const isReg = isToolRegistration(raw);
      const toolDef = isReg ? raw.tool : raw;
      if (!toolDef || typeof toolDef !== 'object' || typeof toolDef.execute !== 'function') {
        throw new Error(
          `Invalid tool definition at index ${i}: missing executable tool definition.`
        );
      }

      const name = validateHostToolName(toolDef.name);
      if (seenToolNames.has(name)) {
        throw new Error(`Duplicate host tool name "${name}" is not allowed.`);
      }
      seenToolNames.add(name);

      const sensitiveParams = new Set<string>();
      const observableArgs = new Set<string>();
      if (isReg) {
        for (const key of raw.sensitiveParams ?? []) {
          const normalized = key.trim().toLowerCase();
          if (normalized) {
            sensitiveParams.add(normalized);
          }
        }
        for (const key of raw.observableArgs ?? []) {
          const normalized = key.trim().toLowerCase();
          if (normalized) {
            observableArgs.add(normalized);
          }
        }
      }

      const rule: ToolRedactionRule = { sensitiveParams, observableArgs };
      toolRules.set(name, rule);
      const approvalInspector =
        isReg && raw.approvalInspector !== undefined
          ? raw.approvalInspector
          : getToolApprovalInspector(toolDef);
      normalizedEntries.push({
        name,
        tool: toolDef,
        rule,
        ...(approvalInspector !== undefined ? { approvalInspector } : {}),
        ...(isReg && typeof raw.dispose === 'function' ? { dispose: raw.dispose } : {}),
      });
    }

    // Default-deny allowlist: only explicitly named valid tools are granted at assembly time.
    const requestedAllowlist = new Set<string>();
    for (const allowedName of options.policy?.allowedTools ?? []) {
      requestedAllowlist.add(validateHostToolName(allowedName));
    }

    const redactorConfig: SessionRedactorConfig = buildRedactorConfig(options.redaction, toolRules);

    const grantedTools = new Set<string>();
    const revokedTools = new Set<string>();
    const hiddenTools = new Set<string>();
    const assembledEntries: NormalizedToolEntry[] = [];
    for (const entry of normalizedEntries) {
      if (requestedAllowlist.has(entry.name)) {
        grantedTools.add(entry.name);
        assembledEntries.push(entry);
      }
    }

    const disposeController = new AbortController();
    let disposed = false;
    let disposePromise: Promise<HostDisposeResult> | undefined;
    let activeRunPromise: Promise<EngineRunResult> | undefined;
    let activeCompactPromise: Promise<EngineCompactResult> | undefined;
    let activeRunAbortController: AbortController | undefined;
    let activeCompactAbortController: AbortController | undefined;
    let currentRunId = '';
    let resolvedSessionId = (options.sessionId ?? randomUUID()).trim();
    if (!resolvedSessionId) {
      throw new Error('sessionId must be a non-empty string when provided.');
    }

    const inFlightToolExecutions = new Set<Promise<unknown>>();
    const activeToolWaiters = new Map<string, Set<() => void>>();
    const scrubValuesByCallId = new Map<string, readonly string[]>();
    const knownSensitiveValues = new Set<string>();
    const registeredSecretSource = options.redaction?.secretValues;

    const notifyToolWaiters = (toolName: string): void => {
      const listeners = activeToolWaiters.get(toolName);
      if (!listeners) {
        return;
      }
      for (const listener of [...listeners]) {
        try {
          listener();
        } catch {
          // Isolate wait-invalidation listener errors.
        }
      }
    };

    const notifyAllToolWaiters = (): void => {
      for (const toolName of [...activeToolWaiters.keys()]) {
        notifyToolWaiters(toolName);
      }
    };

    const syncRegisteredSecrets = (): void => {
      if (!registeredSecretSource) {
        return;
      }
      const secrets =
        typeof registeredSecretSource === 'function'
          ? registeredSecretSource()
          : registeredSecretSource;
      for (const secret of secrets) {
        if (typeof secret === 'string' && secret.length >= 3) {
          knownSensitiveValues.add(secret);
        }
      }
    };
    syncRegisteredSecrets();

    const recordSensitiveValues = (toolName: string, rawArgs: unknown): void => {
      for (const secret of extractSensitiveValues(toolName, rawArgs, redactorConfig)) {
        knownSensitiveValues.add(secret);
      }
    };

    const wrappedCustomTools: HostToolDefinition[] = assembledEntries.map((entry) => {
      const originalTool = entry.tool;
      const toolName = entry.name;

      return {
        ...originalTool,
        async execute(toolCallId, params, piSignal, onUpdate, ctx) {
          const runSignal = activeRunAbortController?.signal;
          const resolveSignalDenialCode = (): ToolPolicyDenyCode => {
            if (disposed) {
              return 'SESSION_DISPOSED';
            }
            if (piSignal?.aborted || runSignal?.aborted || disposeController.signal.aborted) {
              return 'EXECUTION_ABORTED';
            }
            if (!grantedTools.has(toolName)) {
              return revokedTools.has(toolName) ? 'TOOL_REVOKED' : 'TOOL_NOT_GRANTED';
            }
            if (hiddenTools.has(toolName)) {
              return 'TOOL_HIDDEN';
            }
            return 'EXECUTION_ABORTED';
          };

          const assertToolUsable = (activeSignal?: AbortSignal): void => {
            if (disposed) {
              throw createSafeDenialError(toolName, 'SESSION_DISPOSED');
            }
            if (
              activeSignal?.aborted ||
              piSignal?.aborted ||
              runSignal?.aborted ||
              disposeController.signal.aborted
            ) {
              throw createSafeDenialError(toolName, 'EXECUTION_ABORTED');
            }
            if (!grantedTools.has(toolName)) {
              throw createSafeDenialError(
                toolName,
                revokedTools.has(toolName) ? 'TOOL_REVOKED' : 'TOOL_NOT_GRANTED'
              );
            }
            if (hiddenTools.has(toolName)) {
              throw createSafeDenialError(toolName, 'TOOL_HIDDEN');
            }
          };

          const runPolicyAuthorize = async (combinedSignal: AbortSignal): Promise<void> => {
            const authorize = options.policy?.authorize;
            if (!authorize) {
              return;
            }
            let decision: ToolPolicyDecision;
            try {
              const rawDecision = authorize({
                sessionId: resolvedSessionId,
                runId: currentRunId,
                toolCallId,
                toolName,
                args: cloneSnapshot(params),
                signal: combinedSignal,
              });
              decision = isPromiseLike(rawDecision)
                ? await awaitWithAbort(Promise.resolve(rawDecision), combinedSignal)
                : rawDecision;
            } catch {
              if (disposed) {
                throw createSafeDenialError(toolName, 'SESSION_DISPOSED');
              }
              if (combinedSignal.aborted) {
                throw createSafeDenialError(toolName, 'EXECUTION_ABORTED');
              }
              throw createSafeDenialError(toolName, 'POLICY_ERROR');
            }

            if (typeof decision !== 'object' || decision === null || decision.allowed !== true) {
              const code = normalizeSafeDenyCode(
                typeof decision === 'object' && decision !== null ? decision.code : undefined,
                'POLICY_DENIED'
              );
              throw createSafeDenialError(toolName, code);
            }
          };

          const governFailure = (error: unknown): never => {
            if (disposed) {
              throw createSafeDenialError(toolName, 'SESSION_DISPOSED');
            }
            if (combinedSignal.aborted) {
              throw createSafeDenialError(toolName, 'EXECUTION_ABORTED');
            }
            syncRegisteredSecrets();
            const scrubValues =
              scrubValuesByCallId.get(toolCallId) ??
              extractScrubValues(toolName, params, redactorConfig);
            // Scrub known sensitive/redacted argument values FIRST so truncation can never
            // split a secret across the cut boundary and leak an unscrubbed fragment.
            const boundedMessage = governToolErrorText(toolName, formatSafeError(error), {
              scrubValues,
              knownSensitiveValues,
              maxBytes: toolOutputLimits.effectiveMaxBytes,
            });
            throw new Error(boundedMessage);
          };

          // 1. Pre-check lifecycle, cancellation, and current grant status (fail-closed).
          assertToolUsable();

          const signals: AbortSignal[] = [disposeController.signal];
          if (piSignal) {
            signals.push(piSignal);
          }
          if (runSignal) {
            signals.push(runSignal);
          }
          const combinedSignal = AbortSignal.any(signals);

          // 2. Execution-time policy evaluation (sync or async, fail-closed).
          await runPolicyAuthorize(combinedSignal);

          // 3. Re-check disposal, cancellation, and revocation right before entering approval/execute.
          assertToolUsable(combinedSignal);

          // 4. Optional trusted target inspection & approval gate (only when configured).
          let inspection: HostToolTargetInspection | undefined;
          if (options.approval) {
            if (entry.approvalInspector) {
              try {
                inspection = await awaitWithAbort(
                  Promise.resolve(entry.approvalInspector.inspect(params, combinedSignal)),
                  combinedSignal
                );
              } catch (error) {
                governFailure(error);
              }
              assertToolUsable(combinedSignal);
            }

            syncRegisteredSecrets();
            recordSensitiveValues(toolName, params);
            const safeArgsPreview = scrubUnknownValueSecrets(
              sanitizeToolArguments(toolName, toolCallId, params, redactorConfig, {
                requireRecord: false,
              }),
              knownSensitiveValues
            );
            const scrubText = (text: string): string => {
              syncRegisteredSecrets();
              return knownSensitiveValues.size > 0
                ? scrubKnownSensitiveText(text, knownSensitiveValues)
                : text;
            };

            const toolWaitController = new AbortController();
            const onCombinedAbort = (): void => {
              toolWaitController.abort();
            };
            const onToolStateInvalidated = (): void => {
              toolWaitController.abort();
            };
            if (combinedSignal.aborted) {
              toolWaitController.abort();
            } else {
              combinedSignal.addEventListener('abort', onCombinedAbort, { once: true });
            }
            let waiterSet = activeToolWaiters.get(toolName);
            if (!waiterSet) {
              waiterSet = new Set();
              activeToolWaiters.set(toolName, waiterSet);
            }
            waiterSet.add(onToolStateInvalidated);

            let approvalResult: HostToolApprovalResult;
            try {
              approvalResult = await awaitWithAbort(
                Promise.resolve(
                  options.approval({
                    sessionId: resolvedSessionId,
                    runId: currentRunId,
                    toolCallId,
                    toolName,
                    safeArgsPreview,
                    scrubText,
                    ...(inspection !== undefined ? { inspection } : {}),
                    signal: toolWaitController.signal,
                    getSignalDenialCode: resolveSignalDenialCode,
                  })
                ),
                toolWaitController.signal
              );
            } catch {
              if (toolWaitController.signal.aborted) {
                throw createSafeDenialError(toolName, resolveSignalDenialCode());
              }
              throw createSafeDenialError(toolName, 'POLICY_ERROR');
            } finally {
              combinedSignal.removeEventListener('abort', onCombinedAbort);
              waiterSet.delete(onToolStateInvalidated);
              if (waiterSet.size === 0) {
                activeToolWaiters.delete(toolName);
              }
            }

            if (
              typeof approvalResult !== 'object' ||
              approvalResult === null ||
              approvalResult.approved !== true
            ) {
              const code = normalizeSafeDenyCode(
                typeof approvalResult === 'object' && approvalResult !== null
                  ? approvalResult.code
                  : undefined,
                'APPROVAL_DENIED'
              );
              throw createSafeDenialError(toolName, code);
            }

            // Re-verify lifecycle, grants, dynamic policy (if waited), and target binding before real execute.
            assertToolUsable(combinedSignal);
            if (approvalResult.waited && options.policy?.authorize) {
              await runPolicyAuthorize(combinedSignal);
              assertToolUsable(combinedSignal);
            }
            if (inspection) {
              try {
                await awaitWithAbort(
                  Promise.resolve(inspection.verifyBinding(combinedSignal)),
                  combinedSignal
                );
              } catch (error) {
                governFailure(error);
              }
              assertToolUsable(combinedSignal);
            }
          }

          // 5. Execute underlying tool with untouched original validated params.
          syncRegisteredSecrets();
          recordSensitiveValues(toolName, params);
          const execPromise = (async () => {
            try {
              const boundExecutor =
                inspection?.executeBound ?? entry.approvalInspector?.executeBound;
              const rawResult =
                boundExecutor && inspection
                  ? await boundExecutor(
                      toolCallId,
                      params,
                      combinedSignal,
                      onUpdate,
                      ctx,
                      inspection.targetKey
                    )
                  : await originalTool.execute(toolCallId, params, combinedSignal, onUpdate, ctx);
              syncRegisteredSecrets();
              const scrubbedResult =
                knownSensitiveValues.size > 0
                  ? scrubToolResultSecrets(rawResult, knownSensitiveValues).result
                  : rawResult;
              return limitToolResultOutput(scrubbedResult, toolOutputLimits.effectiveMaxBytes)
                .result as Awaited<ReturnType<HostToolDefinition['execute']>>;
            } catch (error) {
              return governFailure(error);
            }
          })();

          inFlightToolExecutions.add(execPromise);
          try {
            return await execPromise;
          } finally {
            inFlightToolExecutions.delete(execPromise);
          }
        },
      };
    });

    const assembledPrompt = assembleHostSystemPrompt({
      ...(options.systemPrompt !== undefined ? { systemPrompt: options.systemPrompt } : {}),
      ...(options.appendSystemPrompt !== undefined
        ? { appendSystemPrompt: options.appendSystemPrompt }
        : {}),
      ...(options.prompt !== undefined ? { prompt: options.prompt } : {}),
    });

    const compactionGuard: InternalCompactionGuard = {
      sanitizePreparation(preparation, branchEntries) {
        syncRegisteredSecrets();
        return sanitizeCompactionPreparation(
          preparation,
          branchEntries,
          redactorConfig,
          scrubValuesByCallId,
          knownSensitiveValues,
          revokedTools,
          toolOutputLimits.effectiveMaxBytes,
          hiddenTools
        );
      },
      sanitizeResult(result) {
        syncRegisteredSecrets();
        return sanitizeCompactionResult(result, knownSensitiveValues);
      },
      sanitizeErrorMessage(message) {
        syncRegisteredSecrets();
        return governToolErrorText('', message, { knownSensitiveValues });
      },
    };

    const toolResultGuard: InternalToolResultGuard = {
      sanitizeToolResultMessage(message) {
        syncRegisteredSecrets();
        return sanitizeHostToolResultMessage(message, {
          scrubValuesByCallId,
          revokedTools,
          hiddenTools,
          knownSensitiveValues,
          maxBytes: toolOutputLimits.effectiveMaxBytes,
        });
      },
    };

    const engineSession: EngineSession = await createEngineSessionInternal(
      {
        magpie: options.magpie,
        sessionId: resolvedSessionId,
        systemPrompt: assembledPrompt.systemPrompt,
        ...(assembledPrompt.appendSystemPrompt.length > 0
          ? { appendSystemPrompt: assembledPrompt.appendSystemPrompt }
          : {}),
        ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
        ...(wrappedCustomTools.length > 0 ? { customTools: wrappedCustomTools } : {}),
        ...(options.compaction !== undefined ? { compaction: options.compaction } : {}),
        ...(options.persistence !== undefined ? { persistence: options.persistence } : {}),
      },
      { compactionGuard, toolResultGuard }
    );
    resolvedSessionId = engineSession.sessionId;
    if (options.persistence?.mode === 'open') {
      indexSensitiveValuesFromHistory(
        engineSession.getMessages(),
        [],
        redactorConfig,
        scrubValuesByCallId,
        knownSensitiveValues
      );
    }

    const assembledTools = Object.freeze([...engineSession.activeTools]);
    const persistenceInfo = Object.freeze({ ...engineSession.persistenceInfo });
    const syncEngineActiveTools = (): void => {
      const visibleNames = assembledTools.filter(
        (name) => grantedTools.has(name) && !hiddenTools.has(name)
      );
      engineSession.setActiveTools(visibleNames);
    };

    const executeHostRun = async (
      trigger:
        | { readonly kind: 'user'; readonly input: string }
        | { readonly kind: 'internal_continuation' },
      promptOptions?: EnginePromptOptions
    ): Promise<EngineRunResult> => {
      if (disposed) {
        throw new Error(`ExecutionHostSession "${resolvedSessionId}" has already been disposed.`);
      }
      if (activeRunPromise || activeCompactPromise) {
        throw new Error(
          `ExecutionHostSession "${resolvedSessionId}" already has an active run or compaction in progress.`
        );
      }

      const runId = (promptOptions?.runId ?? randomUUID()).trim() || randomUUID();
      const runAbortController = new AbortController();
      activeRunAbortController = runAbortController;
      currentRunId = runId;

      const externalSignal = promptOptions?.signal;
      const onExternalAbort = (): void => {
        runAbortController.abort();
      };
      if (externalSignal) {
        if (externalSignal.aborted) {
          runAbortController.abort();
        } else {
          externalSignal.addEventListener('abort', onExternalAbort, { once: true });
        }
      }

      const onDisposeAbort = (): void => {
        runAbortController.abort();
      };
      if (disposeController.signal.aborted) {
        runAbortController.abort();
      } else {
        disposeController.signal.addEventListener('abort', onDisposeAbort, { once: true });
      }

      let runPromise: Promise<EngineRunResult> | undefined;
      runPromise = (async () => {
        try {
          const runOptions: EnginePromptOptions = {
            runId,
            signal: runAbortController.signal,
            ...(promptOptions?.transientContext !== undefined
              ? { transientContext: promptOptions.transientContext }
              : {}),
            onEvent: (event: EngineEvent) => {
              if (event.type === 'tool_call_start') {
                scrubValuesByCallId.set(
                  event.toolCallId,
                  extractScrubValues(event.toolName, event.args, redactorConfig)
                );
                recordSensitiveValues(event.toolName, event.args);
              }
              if (promptOptions?.onEvent) {
                const safeEvent = sanitizeEngineEvent(
                  event,
                  redactorConfig,
                  scrubValuesByCallId,
                  revokedTools,
                  knownSensitiveValues,
                  toolOutputLimits.effectiveMaxBytes,
                  hiddenTools
                );
                notifyHostObserver(promptOptions.onEvent, safeEvent);
              }
            },
          };
          const rawResult =
            trigger.kind === 'user'
              ? await engineSession.prompt(trigger.input, runOptions)
              : await engineSession.continueInternal(runOptions);

          return sanitizeEngineRunResult(
            rawResult,
            redactorConfig,
            scrubValuesByCallId,
            revokedTools,
            knownSensitiveValues,
            toolOutputLimits.effectiveMaxBytes,
            hiddenTools
          );
        } finally {
          externalSignal?.removeEventListener('abort', onExternalAbort);
          disposeController.signal.removeEventListener('abort', onDisposeAbort);
          if (activeRunAbortController === runAbortController) {
            activeRunAbortController = undefined;
          }
          if (activeRunPromise === runPromise) {
            activeRunPromise = undefined;
          }
          currentRunId = '';
        }
      })();

      activeRunPromise = runPromise;
      return runPromise;
    };

    return {
      get sessionId(): string {
        return resolvedSessionId;
      },
      get assembledTools(): readonly string[] {
        return assembledTools;
      },
      get startupMetrics(): EngineStartupMetrics {
        return engineSession.startupMetrics;
      },
      get persistenceInfo(): EngineSessionPersistenceInfo {
        return persistenceInfo;
      },
      get isIdle(): boolean {
        return engineSession.isIdle;
      },
      get isDisposed(): boolean {
        return disposed;
      },
      getGrantedTools(): readonly string[] {
        if (disposed) {
          return [];
        }
        return [...grantedTools];
      },
      getVisibleTools(): readonly string[] {
        if (disposed) {
          return Object.freeze([]);
        }
        return Object.freeze([...engineSession.activeTools]);
      },
      setToolVisibility(toolName: string, visible: boolean): boolean {
        if (disposed || !grantedTools.has(toolName)) {
          return false;
        }
        if (visible) {
          if (hiddenTools.delete(toolName)) {
            syncEngineActiveTools();
          }
          return true;
        }
        if (!hiddenTools.has(toolName)) {
          hiddenTools.add(toolName);
          syncEngineActiveTools();
          notifyToolWaiters(toolName);
        }
        return true;
      },
      isToolGranted(toolName: string): boolean {
        return !disposed && grantedTools.has(toolName);
      },
      revokeTool(toolName: string): boolean {
        if (!grantedTools.has(toolName)) {
          return false;
        }
        grantedTools.delete(toolName);
        revokedTools.add(toolName);
        hiddenTools.delete(toolName);
        engineSession.deactivateTool(toolName);
        notifyToolWaiters(toolName);
        return true;
      },
      revokeAllTools(): void {
        for (const name of grantedTools) {
          revokedTools.add(name);
        }
        grantedTools.clear();
        hiddenTools.clear();
        engineSession.deactivateAllTools();
        notifyAllToolWaiters();
      },
      prompt(input: string, promptOptions?: EnginePromptOptions): Promise<EngineRunResult> {
        return executeHostRun({ kind: 'user', input }, promptOptions);
      },
      continueInternal(options?: EngineInternalContinuationOptions): Promise<EngineRunResult> {
        return executeHostRun({ kind: 'internal_continuation' }, options);
      },
      async compact(compactOptions?: EngineCompactOptions): Promise<EngineCompactResult> {
        if (disposed) {
          throw new Error(`ExecutionHostSession "${resolvedSessionId}" has already been disposed.`);
        }
        if (activeRunPromise || activeCompactPromise) {
          throw new Error(
            `ExecutionHostSession "${resolvedSessionId}" already has an active run or compaction in progress.`
          );
        }

        const runId = (compactOptions?.runId ?? randomUUID()).trim() || randomUUID();
        const compactAbortController = new AbortController();
        activeCompactAbortController = compactAbortController;

        const externalSignal = compactOptions?.signal;
        const onExternalAbort = (): void => {
          compactAbortController.abort();
        };
        if (externalSignal) {
          if (externalSignal.aborted) {
            compactAbortController.abort();
          } else {
            externalSignal.addEventListener('abort', onExternalAbort, { once: true });
          }
        }

        const onDisposeAbort = (): void => {
          compactAbortController.abort();
        };
        if (disposeController.signal.aborted) {
          compactAbortController.abort();
        } else {
          disposeController.signal.addEventListener('abort', onDisposeAbort, { once: true });
        }

        const compactOnEvent = compactOptions?.onEvent;
        let compactPromise: Promise<EngineCompactResult> | undefined;
        compactPromise = (async () => {
          try {
            const rawResult = await engineSession.compact({
              runId,
              signal: compactAbortController.signal,
              ...(compactOptions?.customInstructions !== undefined
                ? { customInstructions: compactOptions.customInstructions }
                : {}),
              ...(compactOnEvent
                ? {
                    onEvent: (event: EngineEvent) => {
                      const safeEvent = sanitizeEngineEvent(
                        event,
                        redactorConfig,
                        scrubValuesByCallId,
                        revokedTools,
                        knownSensitiveValues,
                        toolOutputLimits.effectiveMaxBytes,
                        hiddenTools
                      );
                      notifyHostObserver(compactOnEvent, safeEvent);
                    },
                  }
                : {}),
            });

            return sanitizeEngineCompactResult(
              rawResult,
              redactorConfig,
              scrubValuesByCallId,
              revokedTools,
              knownSensitiveValues,
              toolOutputLimits.effectiveMaxBytes,
              hiddenTools
            );
          } finally {
            externalSignal?.removeEventListener('abort', onExternalAbort);
            disposeController.signal.removeEventListener('abort', onDisposeAbort);
            if (activeCompactAbortController === compactAbortController) {
              activeCompactAbortController = undefined;
            }
            if (activeCompactPromise === compactPromise) {
              activeCompactPromise = undefined;
            }
          }
        })();

        activeCompactPromise = compactPromise;
        return compactPromise;
      },
      async abort(): Promise<void> {
        if (disposed) {
          return;
        }
        activeRunAbortController?.abort();
        activeCompactAbortController?.abort();
        await engineSession.abort();
      },
      getContextUsage(): EngineContextUsage {
        return engineSession.getContextUsage();
      },
      getMessages(): readonly AgentMessage[] {
        syncRegisteredSecrets();
        return sanitizeEngineMessages(
          engineSession.getMessages(),
          redactorConfig,
          scrubValuesByCallId,
          revokedTools,
          knownSensitiveValues,
          toolOutputLimits.effectiveMaxBytes,
          hiddenTools
        );
      },
      dispose(): Promise<HostDisposeResult> {
        if (disposePromise) {
          return disposePromise;
        }
        // Synchronously stop accepting new calls and cancel active work before awaiting anything.
        disposed = true;
        for (const name of grantedTools) {
          revokedTools.add(name);
        }
        grantedTools.clear();
        hiddenTools.clear();
        engineSession.deactivateAllTools();
        activeRunAbortController?.abort();
        activeCompactAbortController?.abort();
        disposeController.abort();
        engineSession.dispose();

        const pendingRun = activeRunPromise;
        const pendingCompact = activeCompactPromise;
        disposePromise = (async (): Promise<HostDisposeResult> => {
          if (pendingRun) {
            await waitWithGracePeriod(pendingRun, disposeGracePeriodMs);
          }
          if (pendingCompact) {
            await waitWithGracePeriod(pendingCompact, disposeGracePeriodMs);
          }
          if (inFlightToolExecutions.size > 0) {
            await waitWithGracePeriod(
              Promise.allSettled([...inFlightToolExecutions]),
              disposeGracePeriodMs
            );
          }
          const cleanupErrors = await runOwnedCleanupHooks(cleanupHooks);
          scrubValuesByCallId.clear();
          knownSensitiveValues.clear();
          return { cleanupErrors };
        })();

        return disposePromise;
      },
    };
  } catch (error) {
    // Prevent resource leaks when validation or EngineSession creation fails.
    await runOwnedCleanupHooks(cleanupHooks);
    throw error;
  }
}
