import type { TransientContextItem } from '@mini-butty/engine';
import type { SecretaryWorkerSummary } from './types.js';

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

function isWorkerPriorityActive(worker: SecretaryWorkerSummary): boolean {
  return (
    worker.runtimeStatus.isBusy ||
    worker.runtimeStatus.queueLength > 0 ||
    worker.settlement === 'pending' ||
    worker.runtimeStatus.status === 'interrupted'
  );
}

export function sortWorkerSummariesForIndex(
  workers: readonly SecretaryWorkerSummary[]
): SecretaryWorkerSummary[] {
  return [...workers].sort((a, b) => {
    const aActive = isWorkerPriorityActive(a) ? 0 : 1;
    const bActive = isWorkerPriorityActive(b) ? 0 : 1;
    if (aActive !== bActive) {
      return aActive - bActive;
    }
    return b.assignmentSeq - a.assignmentSeq;
  });
}

/**
 * Builds a bounded, point-in-time read-only work index injected as ephemeral `transientContext`
 * right before a Secretary turn runs. Never persisted across turns and never authoritative over
 * live `list_works` / `get_work_status` checks.
 */
export function buildBoundedWorkIndexContext(params: {
  readonly workers: readonly SecretaryWorkerSummary[];
  readonly availableProfileRefs: readonly string[];
}): TransientContextItem {
  const sorted = sortWorkerSummariesForIndex(params.workers);
  const header = [
    `Available worker capability profiles: ${params.availableProfileRefs.length > 0 ? params.availableProfileRefs.join(', ') : '(none)'}`,
    `Managed works (total=${sorted.length}, snapshot at request time; call list_works or get_work_status for live state):`,
  ];

  if (sorted.length === 0) {
    header.push('(none)');
    return {
      label: WORK_INDEX_CONTEXT_LABEL,
      content: header.join('\n'),
    };
  }

  const lines = [...header];
  let totalChars = header.join('\n').length;
  let included = 0;

  for (const worker of sorted) {
    if (included >= MAX_WORK_INDEX_ITEMS) {
      break;
    }
    const titlePreview = truncateCodePoints(worker.title, 48);
    const reqPreview = truncateCodePoints(worker.originalUserRequest, 64);
    const execPart = worker.activeExecutionId
      ? ` activeExec=${worker.activeExecutionId}`
      : worker.settledExecutionId
        ? ` lastExec=${worker.settledExecutionId}`
        : '';
    const goalPart =
      worker.goalMode === 'goal' ? ` goal=${worker.goalStatus ?? 'unknown'}` : ' goal=none';
    const line = `- [#${worker.assignmentSeq}] "${titlePreview}" sessionId=${worker.sessionId} stage=v${worker.stageVersion} settlement=${worker.settlement} phase=${worker.runtimeStatus.phase} verify=${worker.verificationStatus} result=${worker.resultAvailable ? 'yes' : 'no'} profile=${worker.capabilityProfileRef}${goalPart}${execPart} | req="${reqPreview}"`;

    if (totalChars + 1 + line.length > MAX_WORK_INDEX_CHARS) {
      break;
    }
    lines.push(line);
    totalChars += 1 + line.length;
    included += 1;
  }

  if (included < sorted.length) {
    lines.push(`... (${sorted.length - included} more; call list_works to inspect)`);
  }

  return {
    label: WORK_INDEX_CONTEXT_LABEL,
    content: lines.join('\n'),
  };
}
