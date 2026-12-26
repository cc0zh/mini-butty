import type { HostPromptConfig, HostToolInput, HostToolRegistration } from '@mini-butty/engine';
import type { RuntimeHostSessionOptions } from '@mini-butty/runtime';
import { SecretaryError } from './errors.js';
import type {
  SecretaryToolName,
  WorkerCapabilityProfile,
  WorkerSessionBuildContext,
} from './types.js';

export const SECRETARY_TOOL_NAMES: readonly SecretaryToolName[] = [
  'delegate_work',
  'list_works',
  'get_work_status',
  'read_work_result',
  'continue_work',
  'revise_work',
  'retry_work',
  'pause_work',
  'resume_work',
  'cancel_work',
  'withdraw_work_delivery',
  'stop_worker_execution',
  'set_work_focus',
] as const;

const SECRETARY_TOOL_NAME_SET: ReadonlySet<string> = new Set(SECRETARY_TOOL_NAMES);

export const SECRETARY_DEFAULT_ROLE_BASELINE = [
  'You are the single primary Secretary coordinating delegated work sessions on behalf of the user.',
  'You have ONLY secretary coordination tools (no direct file, compute, shell, or approval tools).',
  'Operational rules:',
  '1. When the user assigns one or more tasks requiring execution tools, delegate each via delegate_work in the exact user assignment order with a clear distinctive title and taskBrief.',
  '2. Dispatch and control tools (delegate_work, continue_work, revise_work, retry_work, resume_work) are asynchronous: they return immediately once queued/started without blocking main chat.',
  '3. Use [secretary-work-index] and read-only list_works / get_work_status to resolve references by assignmentSeq (#1, #2...), distinctive title, original/effective requirement, [FOCUSED], or [LAST_COMPLETED]—never ask users to manage internal session IDs.',
  '4. Distinguish original assignment order (#1..#N), explicit user focus ([FOCUSED]), recently completed ([LAST_COMPLETED]), and list display order. Ordinary chat, knowledge questions, and read-only status checks never alter focus or requirements or wake unloaded workers.',
  '5. When a user reference is ambiguous across multiple candidates or lacks clear evidence, call list_works/get_work_status and ask the user to clarify using distinctive candidates (#seq, title, requirement summary)—never guess a mutating operation by fuzzy title.',
  '6. Choose the exact coordination tool by intent: revise_work (append keeps existing constraints; replace updates changed terms while preserving unchanged ones), retry_work (re-runs current requirement without changing it), continue_work (follow-up without changing business requirement), pause_work / resume_work (pause/resume whole work), cancel_work (permanently cancel whole work), withdraw_work_delivery (withdraw one queued delivery), stop_worker_execution (stop one active executionId only), set_work_focus (explicitly focus or clear focus).',
  '7. If a mutating/control tool rejects with STALE_REFERENCE, REQUIREMENT_CONFLICT, or STAGE_CONFLICT, refresh live state via list_works or get_work_status before retrying.',
  '8. Before claiming a task is finished, call read_work_result and report only verified results, verificationStatus, tool failures, or interruptions—never fabricate results or reuse historical results after a requirement revision, cancellation, pause, failure, abort, or empty reply.',
  '9. After stop/cancel, honestly report that work already in Host cannot be rolled back and state both the control request and actual settlement.',
].join('\n');

export function buildSecretaryHostPrompt(options?: {
  readonly prompt?: HostPromptConfig;
  readonly systemPrompt?: string;
  readonly appendSystemPrompt?: readonly string[];
}): {
  readonly prompt: HostPromptConfig;
  readonly appendSystemPrompt?: readonly string[];
} {
  const customBaseline =
    options?.prompt?.roleBaseline?.trim() || options?.systemPrompt?.trim() || undefined;
  const roleBaseline = customBaseline
    ? `${SECRETARY_DEFAULT_ROLE_BASELINE}\n\n${customBaseline}`
    : SECRETARY_DEFAULT_ROLE_BASELINE;

  const hostRules = [...(options?.prompt?.hostRules ?? [])];
  const skills = [...(options?.prompt?.skills ?? [])];
  const memory = [...(options?.prompt?.memory ?? [])];

  return {
    prompt: {
      roleBaseline,
      ...(hostRules.length > 0 ? { hostRules } : {}),
      ...(skills.length > 0 ? { skills } : {}),
      ...(memory.length > 0 ? { memory } : {}),
    },
    ...(options?.appendSystemPrompt && options.appendSystemPrompt.length > 0
      ? { appendSystemPrompt: options.appendSystemPrompt }
      : {}),
  };
}

function getHostToolName(entry: HostToolInput): string | undefined {
  if (typeof entry !== 'object' || entry === null) {
    return undefined;
  }
  if ('tool' in entry && typeof entry.tool === 'object' && entry.tool !== null) {
    return typeof entry.tool.name === 'string' ? entry.tool.name : undefined;
  }
  return 'name' in entry && typeof entry.name === 'string' ? entry.name : undefined;
}

/**
 * Compiles fresh, host-owned Runtime options for a Worker session from a trusted capability
 * profile. Enforces structural separation: workers cannot be granted any Secretary coordination
 * tools or self-approval capabilities.
 */
export function buildWorkerRuntimeHostOptions(params: {
  readonly profileRef: string;
  readonly profile: WorkerCapabilityProfile;
  readonly context: WorkerSessionBuildContext;
  readonly magpie: RuntimeHostSessionOptions['magpie'];
}): Omit<RuntimeHostSessionOptions, 'project'> {
  const { profileRef, profile, context, magpie } = params;
  const capabilities = profile.buildSessionCapabilities(context);

  const staticTools = typeof capabilities.tools === 'function' ? undefined : capabilities.tools;
  if (staticTools) {
    for (const entry of staticTools) {
      const name = getHostToolName(entry);
      if (name && SECRETARY_TOOL_NAME_SET.has(name)) {
        throw new SecretaryError(
          'FORBIDDEN_CAPABILITY',
          `Worker capability profile "${profileRef}" cannot grant secretary tool "${name}".`
        );
      }
    }
  }

  if (capabilities.policy?.allowedTools) {
    for (const allowedName of capabilities.policy.allowedTools) {
      if (SECRETARY_TOOL_NAME_SET.has(allowedName)) {
        throw new SecretaryError(
          'FORBIDDEN_CAPABILITY',
          `Worker capability profile "${profileRef}" cannot allowlist secretary tool "${allowedName}".`
        );
      }
    }
  }

  // Wrap tool factory if dynamic so secretary tools are rejected at build time too.
  const safeTools =
    typeof capabilities.tools === 'function'
      ? (toolCtx: { readonly credentials?: typeof capabilities.credentials }) => {
          const built = (
            capabilities.tools as (c: {
              readonly credentials?: typeof capabilities.credentials;
            }) => readonly HostToolInput[]
          )(toolCtx);
          for (const entry of built) {
            const name = getHostToolName(entry);
            if (name && SECRETARY_TOOL_NAME_SET.has(name)) {
              throw new SecretaryError(
                'FORBIDDEN_CAPABILITY',
                `Worker capability profile "${profileRef}" cannot grant secretary tool "${name}".`
              );
            }
          }
          return built;
        }
      : capabilities.tools;

  return {
    magpie,
    ...(profile.prompt !== undefined ? { prompt: profile.prompt } : {}),
    ...(profile.systemPrompt !== undefined ? { systemPrompt: profile.systemPrompt } : {}),
    ...(profile.appendSystemPrompt !== undefined
      ? { appendSystemPrompt: profile.appendSystemPrompt }
      : {}),
    ...(safeTools !== undefined ? { tools: safeTools } : {}),
    ...(capabilities.policy !== undefined ? { policy: capabilities.policy } : {}),
    ...(capabilities.credentials !== undefined ? { credentials: capabilities.credentials } : {}),
    ...(capabilities.redaction !== undefined ? { redaction: capabilities.redaction } : {}),
    ...(capabilities.toolOutput !== undefined ? { toolOutput: capabilities.toolOutput } : {}),
    ...(capabilities.goalTools !== undefined ? { goalTools: capabilities.goalTools } : {}),
    ...(capabilities.approval !== undefined ? { approval: capabilities.approval } : {}),
    ...(profile.compaction !== undefined ? { compaction: profile.compaction } : {}),
    ...(profile.queue !== undefined ? { queue: profile.queue } : {}),
    ...(profile.goalDeclarationTools !== undefined
      ? { goalDeclarationTools: profile.goalDeclarationTools }
      : {}),
    ...(profile.goalAutoContinuation !== undefined
      ? { goalAutoContinuation: profile.goalAutoContinuation }
      : {}),
    ...(profile.disposeGracePeriodMs !== undefined
      ? { disposeGracePeriodMs: profile.disposeGracePeriodMs }
      : {}),
  };
}

export function isSecretaryToolName(name: string): name is SecretaryToolName {
  return SECRETARY_TOOL_NAME_SET.has(name);
}

export type SecretaryToolRegistrationList = readonly HostToolRegistration[];
