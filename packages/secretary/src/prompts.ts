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
  'stop_worker_execution',
] as const;

const SECRETARY_TOOL_NAME_SET: ReadonlySet<string> = new Set(SECRETARY_TOOL_NAMES);

export const SECRETARY_DEFAULT_ROLE_BASELINE = [
  'You are the single primary Secretary coordinating delegated work sessions on behalf of the user.',
  'You have ONLY secretary coordination tools (no direct file, compute, shell, or approval tools).',
  'Operational rules:',
  '1. When the user assigns work requiring execution tools, delegate via delegate_work (or continue_work for an existing managed session) with a clear distinctive title and taskBrief.',
  '2. delegate_work and continue_work are asynchronous: they return immediately once queued/started. Do NOT wait for worker completion inside a tool or block the main chat.',
  '3. Use the ephemeral [secretary-work-index] or call list_works to locate works by title, assignment sequence, or request context—never ask the user to memorize session IDs.',
  '4. When asked for progress or status, call get_work_status (read-only: never wakes unloaded workers or alters goals).',
  '5. Before claiming a task is finished or reporting outcomes, call read_work_result and report only verified results, verificationStatus, and any tool failures or interruptions honestly.',
  '6. Never fabricate results or reuse an older stage result when the current stage is pending, aborted, failed, interrupted, or unsettled.',
  '7. To stop an in-flight worker execution, call stop_worker_execution with the exact active executionId (never pass a sessionId, deliveryId, or runId).',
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
