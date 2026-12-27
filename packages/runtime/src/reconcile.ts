import { existsSync } from 'node:fs';
import {
  type AgentMessage,
  EnginePersistenceError,
  type PersistedTurnBaseline,
  readPersistedBranchBaseline,
  readSanitizedPersistedMessages,
  validateAndInspectTranscriptFile,
} from '@mini-butty/engine';
import { RuntimeError } from './errors.js';
import type { SerializedGoalStore } from './goals.js';
import { isGoalDeclarationToolName } from './goalTools.js';
import { resolveAndVerifySessionPaths, type SerializedIndexStore } from './storage.js';
import type {
  InterruptionReason,
  PersistedInterruptionInfo,
  PersistedSessionRecord,
  PersistedSessionStatus,
  PersistedSessionSummary,
  RuntimeActiveRunInfo,
  RuntimeSessionPhase,
} from './types.js';

const DEFAULT_INTERRUPTION_WARNING =
  'Previous run did not settle cleanly (tool execution or turn state may have produced partial or unknown side effects). Automatic replay is disabled; inspect history and explicitly resolve interruption before continuing.';

export function mapEnginePersistenceError(error: unknown): never {
  if (error instanceof RuntimeError) {
    throw error;
  }
  if (error instanceof EnginePersistenceError) {
    switch (error.code) {
      case 'FORBIDDEN_DEFAULT_PI_PATH':
        throw new RuntimeError('DATA_DIR_FORBIDDEN', error.message, { cause: error });
      case 'STORAGE_BOUNDARY_VIOLATION':
        throw new RuntimeError('STORAGE_BOUNDARY_VIOLATION', error.message, { cause: error });
      case 'TRANSCRIPT_MISSING':
        throw new RuntimeError('TRANSCRIPT_MISSING', error.message, { cause: error });
      case 'TRANSCRIPT_CORRUPT':
        throw new RuntimeError('TRANSCRIPT_CORRUPT', error.message, { cause: error });
      case 'SESSION_IDENTITY_MISMATCH':
        throw new RuntimeError('PROJECT_MISMATCH', error.message, { cause: error });
      case 'UNSETTLED_BOUNDARY_UNPROVABLE':
        throw new RuntimeError('UNSETTLED_BOUNDARY_UNPROVABLE', error.message, { cause: error });
      default:
        throw new RuntimeError('INVALID_CONFIG', error.message, { cause: error });
    }
  }
  throw error;
}

export function buildInterruptionInfo(params: {
  readonly reason: InterruptionReason;
  readonly executionId?: string;
  readonly runId?: string;
  readonly baseline?: PersistedTurnBaseline;
  readonly unpairedToolCalls: PersistedInterruptionInfo['unpairedToolCalls'];
  readonly detectedAt?: string;
}): PersistedInterruptionInfo {
  return {
    status: 'interrupted',
    reason: params.reason,
    detectedAt: params.detectedAt ?? new Date().toISOString(),
    ...(params.executionId !== undefined ? { executionId: params.executionId } : {}),
    ...(params.runId !== undefined ? { runId: params.runId } : {}),
    ...(params.baseline !== undefined ? { baseline: structuredClone(params.baseline) } : {}),
    unpairedToolCalls: params.unpairedToolCalls,
    warning: DEFAULT_INTERRUPTION_WARNING,
    requiresExplicitHandling: true,
  };
}

export interface LiveSessionSummaryOverlay {
  readonly status?: PersistedSessionStatus;
  readonly phase: RuntimeSessionPhase;
  readonly isLoaded: boolean;
  readonly isBusy: boolean;
  readonly queueLength: number;
  readonly activeRun?: RuntimeActiveRunInfo;
  readonly interruption?: PersistedInterruptionInfo;
}

function derivePhaseWithoutLiveOverlay(
  record: PersistedSessionRecord,
  isLoaded: boolean
): RuntimeSessionPhase {
  if (!isLoaded) {
    return record.status === 'idle' || record.status === 'interrupted' ? 'unloaded' : 'unknown';
  }
  switch (record.status) {
    case 'idle':
      return 'idle';
    case 'in_flight':
      return 'running';
    case 'interrupted':
      return 'interrupted';
    default:
      return 'unknown';
  }
}

export function buildOpeningSessionSummary(params: {
  readonly sessionId: string;
  readonly projectId: string;
  readonly workspace: string;
  readonly startedAt: string;
}): PersistedSessionSummary {
  return {
    sessionId: params.sessionId,
    projectId: params.projectId,
    workspace: params.workspace,
    status: 'idle',
    transcriptCreated: false,
    isLoaded: false,
    phase: 'opening',
    isBusy: false,
    queueLength: 0,
    createdAt: params.startedAt,
    updatedAt: params.startedAt,
  };
}

export function toSessionSummary(
  record: PersistedSessionRecord,
  isLoadedOrOverlay: boolean | LiveSessionSummaryOverlay
): PersistedSessionSummary {
  const overlay: LiveSessionSummaryOverlay =
    typeof isLoadedOrOverlay === 'boolean'
      ? {
          isLoaded: isLoadedOrOverlay,
          phase: derivePhaseWithoutLiveOverlay(record, isLoadedOrOverlay),
          isBusy: false,
          queueLength: 0,
        }
      : isLoadedOrOverlay;

  const status = overlay.status ?? record.status;
  const interruption = overlay.interruption ?? record.interruption;
  const activeRun = overlay.activeRun
    ? {
        ...(overlay.activeRun.executionId !== undefined
          ? { executionId: overlay.activeRun.executionId }
          : {}),
        runId: overlay.activeRun.runId,
        kind: overlay.activeRun.kind,
        ...(overlay.activeRun.kind === 'prompt' && overlay.activeRun.origin !== undefined
          ? { origin: overlay.activeRun.origin }
          : {}),
        startedAt: overlay.activeRun.startedAt,
        ...(overlay.activeRun.kind === 'prompt' && overlay.activeRun.deliveryId !== undefined
          ? { deliveryId: overlay.activeRun.deliveryId }
          : {}),
      }
    : undefined;

  return {
    sessionId: record.sessionId,
    projectId: record.projectId,
    workspace: record.workspace,
    status,
    transcriptCreated: record.transcriptCreated,
    isLoaded: overlay.isLoaded,
    phase: overlay.phase,
    isBusy: overlay.isBusy,
    queueLength: overlay.queueLength,
    ...(activeRun !== undefined ? { activeRun } : {}),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    ...(record.lastSettledAt !== undefined ? { lastSettledAt: record.lastSettledAt } : {}),
    ...(interruption !== undefined ? { interruption: structuredClone(interruption) } : {}),
  };
}

export function buildIdleSessionRecord(
  current: PersistedSessionRecord,
  transcriptCreated: boolean,
  nextSessionFile?: string,
  acknowledgedTranscriptLeafId?: string
): PersistedSessionRecord {
  const now = new Date().toISOString();
  return {
    sessionId: current.sessionId,
    projectId: current.projectId,
    workspace: current.workspace,
    projectDirKey: current.projectDirKey,
    sessionDir: current.sessionDir,
    sessionFile: nextSessionFile ?? current.sessionFile,
    transcriptCreated,
    status: 'idle',
    createdAt: current.createdAt,
    updatedAt: now,
    lastSettledAt: now,
    ...(acknowledgedTranscriptLeafId !== undefined ? { acknowledgedTranscriptLeafId } : {}),
  };
}

export function buildInterruptedSessionRecord(
  current: PersistedSessionRecord,
  transcriptCreated: boolean,
  info: PersistedInterruptionInfo
): PersistedSessionRecord {
  return {
    sessionId: current.sessionId,
    projectId: current.projectId,
    workspace: current.workspace,
    projectDirKey: current.projectDirKey,
    sessionDir: current.sessionDir,
    sessionFile: current.sessionFile,
    transcriptCreated,
    status: 'interrupted',
    createdAt: current.createdAt,
    updatedAt: new Date().toISOString(),
    ...(current.lastSettledAt !== undefined ? { lastSettledAt: current.lastSettledAt } : {}),
    interruption: info,
  };
}

export function refreshInterruptionFromTranscript(params: {
  readonly dataDir: string;
  readonly record: PersistedSessionRecord;
  readonly fallback: PersistedInterruptionInfo;
}): PersistedInterruptionInfo {
  try {
    const { resolvedDir, resolvedFile } = resolveAndVerifySessionPaths(
      params.dataDir,
      params.record
    );
    if (!existsSync(resolvedFile)) {
      return params.fallback;
    }
    const inspection = validateAndInspectTranscriptFile({
      sessionDir: resolvedDir,
      sessionFile: resolvedFile,
      expectedSessionId: params.record.sessionId,
      expectedCwd: params.record.workspace,
    });
    return buildInterruptionInfo({
      reason: params.fallback.reason,
      ...(params.fallback.runId !== undefined ? { runId: params.fallback.runId } : {}),
      ...(params.fallback.baseline !== undefined ? { baseline: params.fallback.baseline } : {}),
      unpairedToolCalls: inspection.unpairedToolCalls,
      detectedAt: params.fallback.detectedAt,
    });
  } catch {
    return params.fallback;
  }
}

function detectUnsettledGoalDeclarationInLatestTurn(params: {
  readonly resolvedDir: string;
  readonly resolvedFile: string;
  readonly record: PersistedSessionRecord;
  readonly goalStore: SerializedGoalStore;
}): boolean {
  const activeGoal = params.goalStore.getActiveGoalForSession(params.record.sessionId);
  if (!activeGoal) {
    return false;
  }
  if (params.record.acknowledgedTranscriptLeafId !== undefined) {
    try {
      const currentBaseline = readPersistedBranchBaseline({
        sessionDir: params.resolvedDir,
        sessionFile: params.resolvedFile,
        expectedSessionId: params.record.sessionId,
        expectedCwd: params.record.workspace,
      });
      if (
        currentBaseline.kind === 'entry' &&
        currentBaseline.leafId === params.record.acknowledgedTranscriptLeafId
      ) {
        return false;
      }
    } catch {
      // Fall through to normal inspection if baseline cannot be read.
    }
  }
  if (params.record.lastSettledAt !== undefined) {
    const lastSettledMs = Date.parse(params.record.lastSettledAt);
    const goalUpdatedMs = Date.parse(activeGoal.updatedAt);
    if (
      !Number.isNaN(lastSettledMs) &&
      !Number.isNaN(goalUpdatedMs) &&
      goalUpdatedMs > lastSettledMs
    ) {
      return false;
    }
  }

  let messages: readonly AgentMessage[];
  try {
    messages = readSanitizedPersistedMessages({
      sessionDir: params.resolvedDir,
      sessionFile: params.resolvedFile,
      expectedSessionId: params.record.sessionId,
      cwd: params.record.workspace,
    });
  } catch (error) {
    mapEnginePersistenceError(error);
  }

  let turnStartIdx = 0;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg && (msg.role === 'user' || msg.role === 'custom')) {
      turnStartIdx = i + 1;
      break;
    }
  }
  const latestTurnMessages = messages.slice(turnStartIdx);
  if (latestTurnMessages.length === 0) {
    return false;
  }

  const declarationCalls = new Map<string, string>();
  const succeededDeclarationCalls: { readonly toolCallId: string; readonly toolName: string }[] =
    [];
  for (const msg of latestTurnMessages) {
    if (msg.role === 'assistant' && Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (
          typeof block === 'object' &&
          block !== null &&
          block.type === 'toolCall' &&
          typeof block.id === 'string' &&
          typeof block.name === 'string' &&
          isGoalDeclarationToolName(block.name)
        ) {
          declarationCalls.set(block.id, block.name);
        }
      }
      continue;
    }
    if (msg.role === 'toolResult' && typeof msg.toolCallId === 'string') {
      const toolName = declarationCalls.get(msg.toolCallId);
      if (toolName !== undefined && msg.isError !== true) {
        succeededDeclarationCalls.push({ toolCallId: msg.toolCallId, toolName });
      }
    }
  }

  if (succeededDeclarationCalls.length === 0) {
    return false;
  }

  for (const call of succeededDeclarationCalls) {
    if (
      call.toolName === 'goal_complete' &&
      params.goalStore.hasCommittedGoalResultForToolCallId(params.record, call.toolCallId)
    ) {
      continue;
    }
    return true;
  }
  return false;
}

/**
 * Reconciles an unloaded session record against its persisted Pi JSONL file (if present)
 * without opening a model runtime or sending any model/tool requests.
 */
export async function reconcileSessionRecord(params: {
  readonly dataDir: string;
  readonly indexStore: SerializedIndexStore;
  readonly goalStore?: SerializedGoalStore;
  readonly sessionId: string;
  readonly isLoaded: boolean;
  readonly onInterrupted?: (record: PersistedSessionRecord) => void;
}): Promise<PersistedSessionRecord> {
  const snapshot = params.indexStore.getSnapshot();
  const current = snapshot.sessions[params.sessionId];
  if (!current) {
    throw new RuntimeError('SESSION_NOT_FOUND', `Session "${params.sessionId}" not found.`);
  }

  // Live loaded sessions manage their active in-flight run directly in memory.
  if (params.isLoaded) {
    return current;
  }

  const { resolvedDir, resolvedFile } = resolveAndVerifySessionPaths(params.dataDir, current);
  const fileExists = existsSync(resolvedFile);

  if (!current.transcriptCreated && !fileExists) {
    if (current.status === 'idle') {
      return current;
    }
    if (current.status === 'interrupted' && current.interruption !== undefined) {
      return current;
    }
    const baseline = current.activeRun?.baseline ?? current.interruption?.baseline;
    const interruption =
      current.interruption ??
      buildInterruptionInfo({
        reason: current.status === 'in_flight' ? 'unsettled_run' : 'unknown_state',
        ...(current.activeRun?.executionId !== undefined
          ? { executionId: current.activeRun.executionId }
          : {}),
        ...(current.activeRun?.runId !== undefined ? { runId: current.activeRun.runId } : {}),
        ...(baseline !== undefined ? { baseline } : {}),
        unpairedToolCalls: [],
      });
    const { result } = await params.indexStore.mutate((draft) => {
      const target = draft.sessions[params.sessionId];
      if (!target) {
        throw new RuntimeError('SESSION_NOT_FOUND', `Session "${params.sessionId}" not found.`);
      }
      if (target.status === 'interrupted' && target.interruption !== undefined) {
        return { record: target, newlyInterrupted: false };
      }
      const nextRecord: PersistedSessionRecord = {
        sessionId: target.sessionId,
        projectId: target.projectId,
        workspace: target.workspace,
        projectDirKey: target.projectDirKey,
        sessionDir: target.sessionDir,
        sessionFile: target.sessionFile,
        transcriptCreated: false,
        status: 'interrupted',
        createdAt: target.createdAt,
        updatedAt: new Date().toISOString(),
        ...(target.lastSettledAt !== undefined ? { lastSettledAt: target.lastSettledAt } : {}),
        interruption,
      };
      draft.sessions[params.sessionId] = nextRecord;
      return { record: nextRecord, newlyInterrupted: target.status !== 'interrupted' };
    });
    if (result.newlyInterrupted) {
      params.onInterrupted?.(result.record);
    }
    return result.record;
  }

  if (current.transcriptCreated && !fileExists) {
    throw new RuntimeError(
      'TRANSCRIPT_MISSING',
      `Transcript file missing for session "${current.sessionId}" at "${resolvedFile}". Refusing to silently create replacement history.`
    );
  }

  let inspection: ReturnType<typeof validateAndInspectTranscriptFile>;
  try {
    inspection = validateAndInspectTranscriptFile({
      sessionDir: resolvedDir,
      sessionFile: resolvedFile,
      expectedSessionId: current.sessionId,
      expectedCwd: current.workspace,
    });
  } catch (error) {
    mapEnginePersistenceError(error);
  }

  const hasUnpaired = inspection.unpairedToolCalls.length > 0;
  const hasUnsettledGoal =
    !hasUnpaired &&
    current.status === 'idle' &&
    params.goalStore !== undefined &&
    detectUnsettledGoalDeclarationInLatestTurn({
      resolvedDir,
      resolvedFile,
      record: current,
      goalStore: params.goalStore,
    });
  const needsInterrupt =
    hasUnpaired ||
    hasUnsettledGoal ||
    current.status === 'in_flight' ||
    current.status === 'interrupted';

  if (needsInterrupt) {
    const reason: InterruptionReason = hasUnpaired
      ? 'unpaired_tool_call'
      : hasUnsettledGoal
        ? 'unsettled_goal'
        : current.status === 'in_flight'
          ? 'unsettled_run'
          : (current.interruption?.reason ?? 'unknown_state');
    const baseline = current.activeRun?.baseline ?? current.interruption?.baseline;
    const interruption = buildInterruptionInfo({
      reason,
      ...(current.activeRun?.executionId !== undefined
        ? { executionId: current.activeRun.executionId }
        : current.interruption?.executionId !== undefined
          ? { executionId: current.interruption.executionId }
          : {}),
      ...(current.activeRun?.runId !== undefined
        ? { runId: current.activeRun.runId }
        : current.interruption?.runId !== undefined
          ? { runId: current.interruption.runId }
          : {}),
      ...(baseline !== undefined ? { baseline } : {}),
      unpairedToolCalls: inspection.unpairedToolCalls,
      ...(current.interruption?.detectedAt !== undefined && !hasUnpaired
        ? { detectedAt: current.interruption.detectedAt }
        : {}),
    });

    const changed =
      current.status !== 'interrupted' ||
      !current.transcriptCreated ||
      current.activeRun !== undefined ||
      JSON.stringify(current.interruption?.baseline ?? null) !==
        JSON.stringify(interruption.baseline ?? null) ||
      JSON.stringify(current.interruption?.unpairedToolCalls ?? []) !==
        JSON.stringify(interruption.unpairedToolCalls);

    if (!changed) {
      return current;
    }

    const { result } = await params.indexStore.mutate((draft) => {
      const target = draft.sessions[params.sessionId];
      if (!target) {
        throw new RuntimeError('SESSION_NOT_FOUND', `Session "${params.sessionId}" not found.`);
      }
      const nextRecord: PersistedSessionRecord = {
        sessionId: target.sessionId,
        projectId: target.projectId,
        workspace: target.workspace,
        projectDirKey: target.projectDirKey,
        sessionDir: target.sessionDir,
        sessionFile: target.sessionFile,
        transcriptCreated: true,
        status: 'interrupted',
        createdAt: target.createdAt,
        updatedAt: new Date().toISOString(),
        ...(target.lastSettledAt !== undefined ? { lastSettledAt: target.lastSettledAt } : {}),
        interruption,
      };
      draft.sessions[params.sessionId] = nextRecord;
      return { record: nextRecord, newlyInterrupted: target.status !== 'interrupted' };
    });
    if (result.newlyInterrupted) {
      params.onInterrupted?.(result.record);
    }
    return result.record;
  }

  if (!current.transcriptCreated) {
    const { result } = await params.indexStore.mutate((draft) => {
      const target = draft.sessions[params.sessionId];
      if (!target) {
        throw new RuntimeError('SESSION_NOT_FOUND', `Session "${params.sessionId}" not found.`);
      }
      const nextRecord: PersistedSessionRecord = {
        ...target,
        transcriptCreated: true,
        updatedAt: new Date().toISOString(),
      };
      draft.sessions[params.sessionId] = nextRecord;
      return nextRecord;
    });
    return result;
  }

  return current;
}
