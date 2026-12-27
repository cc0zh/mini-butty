import type {
  HostToolRegistration,
  ToolExecutionPolicyContext,
  ToolPolicyDecision,
  TransientContextItem,
} from '@mini-butty/engine';
import type {
  RuntimeRunOrigin,
  RuntimeToolContext,
  RuntimeTransientContextResolveContext,
} from '@mini-butty/runtime';
import { SecretaryError } from '../errors.js';
import { SECRETARY_SKILL_TOOL_NAMES } from '../prompts.js';
import {
  buildBoundedSkillsCatalogContext,
  createSecretarySkillTools,
  type ResolvedSkillsConfig,
  readSkillSegment,
  type SkillReadToolParams,
  type SkillToolCoordinator,
} from '../skills.js';
import type { SecretarySkillReadResult, SecretarySkillSummary } from '../types.js';
import type { SecretaryCapabilityHostView, SecretaryHostCapability } from './types.js';

const SECRETARY_SKILL_TOOL_SET: ReadonlySet<string> = new Set(SECRETARY_SKILL_TOOL_NAMES);

export interface SkillsCapability extends SecretaryHostCapability {
  listSkills(): readonly SecretarySkillSummary[];
}

export interface CreateSkillsCapabilityOptions {
  readonly config: ResolvedSkillsConfig;
  readonly host: SecretaryCapabilityHostView;
  readonly contextWindow?: number;
}

export function createSkillsCapability(options: CreateSkillsCapabilityOptions): SkillsCapability {
  const { config, host, contextWindow } = options;

  const isActiveForOrigin = (origin: RuntimeRunOrigin | undefined): boolean =>
    origin === 'user' && config.active;

  const coordinator: SkillToolCoordinator = {
    readSkill: async (params: SkillReadToolParams): Promise<SecretarySkillReadResult> => {
      if (host.isClosed()) {
        throw new SecretaryError('SECRETARY_CLOSED', 'SecretaryApp has been closed.');
      }
      const activeOrigin = host.getActiveMainOrigin();
      if (activeOrigin === 'host_background' || params.activeRun?.origin === 'host_background') {
        throw new SecretaryError(
          'BACKGROUND_FORBIDDEN',
          'Background processing turns cannot access skill_read.'
        );
      }
      if (!config.active) {
        throw new SecretaryError('SKILL_DISABLED', 'Foreground skills are not enabled.');
      }
      const turn = host.getActiveForegroundTurn();
      if (
        params.activeRun?.origin !== 'user' ||
        activeOrigin !== 'user' ||
        !turn ||
        params.activeRun.deliveryId !== turn.deliveryId ||
        params.activeRun.runId !== turn.runId
      ) {
        throw new SecretaryError(
          'SKILL_AUTHORITY_FORBIDDEN',
          'skill_read requires an active trusted foreground user turn.'
        );
      }
      const record = config.byName.get(params.name);
      if (!record) {
        throw new SecretaryError('SKILL_NOT_FOUND', `Skill "${params.name}" is not registered.`);
      }
      return readSkillSegment(record, {
        ...(params.offset !== undefined ? { offset: params.offset } : {}),
        ...(params.limit !== undefined ? { limit: params.limit } : {}),
      });
    },
  };

  return {
    id: 'skills',
    toolNames: SECRETARY_SKILL_TOOL_NAMES,

    isEnabledForMainSession(): boolean {
      return config.active;
    },

    createMainTools(toolContext: RuntimeToolContext): readonly HostToolRegistration[] {
      return createSecretarySkillTools({
        toolContext,
        coordinator,
        ...(contextWindow !== undefined ? { contextWindow } : {}),
      });
    },

    resolveHiddenTools(ctx: RuntimeTransientContextResolveContext): readonly string[] | undefined {
      return isActiveForOrigin(ctx.origin) ? undefined : SECRETARY_SKILL_TOOL_NAMES;
    },

    authorizeTool(ctx: ToolExecutionPolicyContext): ToolPolicyDecision | undefined {
      if (!SECRETARY_SKILL_TOOL_SET.has(ctx.toolName)) {
        return undefined;
      }
      const activeOrigin = host.getActiveMainOrigin();
      if (activeOrigin === 'host_background') {
        return { allowed: false, code: 'BACKGROUND_FORBIDDEN' };
      }
      if (activeOrigin !== 'user' || !host.getActiveForegroundTurn()) {
        return { allowed: false, code: 'SKILL_AUTHORITY_FORBIDDEN' };
      }
      if (!config.active) {
        return { allowed: false, code: 'SKILL_DISABLED' };
      }
      return { allowed: true };
    },

    resolveTransientContext(
      ctx: RuntimeTransientContextResolveContext
    ): readonly TransientContextItem[] | undefined {
      if (!isActiveForOrigin(ctx.origin)) {
        return undefined;
      }
      return [buildBoundedSkillsCatalogContext(config)];
    },

    listSkills(): readonly SecretarySkillSummary[] {
      if (host.isClosed()) {
        throw new SecretaryError('SECRETARY_CLOSED', 'SecretaryApp has been closed.');
      }
      return config.summaries;
    },
  };
}
