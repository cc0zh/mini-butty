import type { TransientContextItem } from '@mini-butty/engine';
import type { SecretaryWorkerSummary, SecretaryWorkListSortOrder } from './types.js';

export const WORK_INDEX_CONTEXT_LABEL = 'secretary-work-index';
export const MAX_WORK_INDEX_ITEMS = 12;
export const MAX_WORK_INDEX_CHARS = 4_000;

function truncateCodePoints(text: string, maxCodePoints: number): string {
  const singleLine = text.replace(/\s+/gu, ' ').trim();
  const points = [...singleLine];
  if (points.length <= maxCodePoints) {
    return singleLine;
  }
  if (maxCodePoints <= 1) {
    return points.slice(0, maxCodePoints).join('');
  }
  return `${points.slice(0, maxCodePoints - 1).join('')}…`;
}

function truncateHeadTailCodePoints(text: string, maxCodePoints: number): string {
  const singleLine = text.replace(/\s+/gu, ' ').trim();
  const points = [...singleLine];
  if (points.length <= maxCodePoints) {
    return singleLine;
  }
  if (maxCodePoints <= 5) {
    return truncateCodePoints(singleLine, maxCodePoints);
  }
  const headLen = Math.floor((maxCodePoints - 1) * 0.45);
  const tailLen = maxCodePoints - 1 - headLen;
  return `${points.slice(0, headLen).join('')}…${points.slice(points.length - tailLen).join('')}`;
}

function isWorkerPriorityActive(worker: SecretaryWorkerSummary): boolean {
  return (
    worker.lifecycleStatus !== 'cancelled' &&
    (worker.runtimeStatus.isBusy ||
      worker.runtimeStatus.queueLength > 0 ||
      worker.settlement === 'pending' ||
      worker.runtimeStatus.status === 'interrupted')
  );
}

function getWorkerPriorityRank(worker: SecretaryWorkerSummary): number {
  if (worker.isFocused) {
    return 0;
  }
  if (isWorkerPriorityActive(worker)) {
    return 1;
  }
  if (worker.lifecycleStatus === 'paused') {
    return 2;
  }
  if (worker.lifecycleStatus === 'active') {
    return 3;
  }
  return 4;
}

export function sortWorkerSummaries(
  workers: readonly SecretaryWorkerSummary[],
  sortOrder: SecretaryWorkListSortOrder = 'priority'
): SecretaryWorkerSummary[] {
  const copy = [...workers];
  switch (sortOrder) {
    case 'assignment_asc':
      return copy.sort((a, b) => a.assignmentSeq - b.assignmentSeq);
    case 'assignment_desc':
      return copy.sort((a, b) => b.assignmentSeq - a.assignmentSeq);
    case 'recent_completed':
      return copy.sort((a, b) => {
        const aTime = a.lastSettledAt ?? '';
        const bTime = b.lastSettledAt ?? '';
        if (aTime !== bTime) {
          return bTime.localeCompare(aTime);
        }
        return b.assignmentSeq - a.assignmentSeq;
      });
    default:
      return copy.sort((a, b) => {
        const rankDiff = getWorkerPriorityRank(a) - getWorkerPriorityRank(b);
        if (rankDiff !== 0) {
          return rankDiff;
        }
        return b.assignmentSeq - a.assignmentSeq;
      });
  }
}

export function sortWorkerSummariesForIndex(
  workers: readonly SecretaryWorkerSummary[]
): SecretaryWorkerSummary[] {
  return sortWorkerSummaries(workers, 'priority');
}

function formatFocusSummary(worker: SecretaryWorkerSummary | undefined): string {
  if (!worker) {
    return '(none)';
  }
  return `[#${worker.assignmentSeq}] "${truncateCodePoints(worker.title, 36)}" sessionId=${worker.sessionId}`;
}

/**
 * Builds a bounded, point-in-time read-only work index injected as ephemeral `transientContext`
 * right before a Secretary turn runs, also returning the exact list of included `sessionId`s
 * so mutating tools can enforce current-turn observation guards.
 */
export function buildBoundedWorkIndexWithIncluded(params: {
  readonly workers: readonly SecretaryWorkerSummary[];
  readonly availableProfileRefs: readonly string[];
  readonly focusedSessionId?: string;
  readonly lastCompletedSessionId?: string;
}): {
  readonly item: TransientContextItem;
  readonly includedWorkers: readonly SecretaryWorkerSummary[];
} {
  const sorted = sortWorkerSummariesForIndex(params.workers);
  const focusedWorker = params.focusedSessionId
    ? params.workers.find((w) => w.sessionId === params.focusedSessionId)
    : params.workers.find((w) => w.isFocused);
  const lastCompletedWorker = params.lastCompletedSessionId
    ? params.workers.find((w) => w.sessionId === params.lastCompletedSessionId)
    : params.workers.find((w) => w.isLastCompleted);

  const header = [
    `Available worker capability profiles: ${params.availableProfileRefs.length > 0 ? params.availableProfileRefs.join(', ') : '(none)'}`,
    `Explicit user focus: ${formatFocusSummary(focusedWorker)} | Recently completed: ${formatFocusSummary(lastCompletedWorker)}`,
    `Managed works (total=${sorted.length}, listOrder=priority [focus/active first]; originalAssignmentOrder=#1..#N; call list_works or get_work_status for live state):`,
  ];

  if (sorted.length === 0) {
    header.push('(none)');
    return {
      item: {
        label: WORK_INDEX_CONTEXT_LABEL,
        content: header.join('\n'),
      },
      includedWorkers: [],
    };
  }

  const lines = [...header];
  const includedWorkers: SecretaryWorkerSummary[] = [];
  let totalChars = header.join('\n').length;
  const footerReserve = 64;

  for (const worker of sorted) {
    if (includedWorkers.length >= MAX_WORK_INDEX_ITEMS) {
      break;
    }
    const titlePreview = truncateCodePoints(worker.title, 40);
    const origPreview = truncateCodePoints(
      worker.originalRequirement || worker.originalUserRequest,
      48
    );
    const currPreview = truncateHeadTailCodePoints(worker.effectiveRequirement, 120);
    const reqPart =
      currPreview && currPreview !== origPreview
        ? `origReq="${origPreview}" currReq="${currPreview}"`
        : `req="${currPreview || origPreview}"`;

    const tags: string[] = [];
    if (worker.isFocused) tags.push('FOCUSED');
    if (worker.isLastCompleted) tags.push('LAST_COMPLETED');
    if (worker.deferredExecution) tags.push('DEFERRED_RESUME');
    const tagPart = tags.length > 0 ? ` [${tags.join(',')}]` : '';

    const execPart = worker.activeExecutionId
      ? ` activeExec=${worker.activeExecutionId}`
      : worker.settledExecutionId
        ? ` lastExec=${worker.settledExecutionId}`
        : '';
    const queuePart = worker.queuedCount > 0 ? ` queued=${worker.queuedCount}` : '';
    const goalPart =
      worker.goalMode === 'goal' ? ` goal=${worker.goalStatus ?? 'unknown'}` : ' goal=none';

    const line = `- [#${worker.assignmentSeq}]${tagPart} "${titlePreview}" sessionId=${worker.sessionId} lifecycle=${worker.lifecycleStatus} reqVer=v${worker.requirementVersion} stage=v${worker.stageVersion} settlement=${worker.settlement} phase=${worker.runtimeStatus.phase} verify=${worker.verificationStatus} result=${worker.resultAvailable ? 'yes' : 'no'}${goalPart}${queuePart}${execPart} | ${reqPart}`;

    if (totalChars + 1 + line.length + footerReserve > MAX_WORK_INDEX_CHARS) {
      break;
    }
    lines.push(line);
    totalChars += 1 + line.length;
    includedWorkers.push(worker);
  }

  if (includedWorkers.length < sorted.length) {
    lines.push(`... (${sorted.length - includedWorkers.length} more; call list_works to inspect)`);
  }

  return {
    item: {
      label: WORK_INDEX_CONTEXT_LABEL,
      content: lines.join('\n'),
    },
    includedWorkers,
  };
}

/**
 * Builds a bounded, point-in-time read-only work index injected as ephemeral `transientContext`
 * right before a Secretary turn runs. Never persisted across turns and never authoritative over
 * live `list_works` / `get_work_status` checks.
 */
export function buildBoundedWorkIndexContext(params: {
  readonly workers: readonly SecretaryWorkerSummary[];
  readonly availableProfileRefs: readonly string[];
  readonly focusedSessionId?: string;
  readonly lastCompletedSessionId?: string;
}): TransientContextItem {
  return buildBoundedWorkIndexWithIncluded(params).item;
}
