import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import type {
  HostApprovalScopeOption,
  HostToolApprovalRequest,
  HostToolApprovalResult,
  HostToolTargetInspection,
} from '@mini-butty/engine';
import { REDACTED_VALUE, truncateCodePoints as sharedTruncateCodePoints } from '@mini-butty/shared';
import { RuntimeError } from './errors.js';
import type { RuntimeEventPayload } from './events.js';
import { parseStrictIsoTimestampMs } from './goalResults.js';
import { createDeferredSignal, type DeferredSignal } from './lifecycle.js';
import {
  isPlainObject,
  validateIdentifier,
  validateWorkspace,
  verifySessionOwnership,
  workspacesEqual,
  writeJsonAtomically,
} from './storage.js';
import type {
  ApprovalDecisionChoice,
  ApprovalResolutionStatus,
  ApprovalScopeKind,
  ListApprovalRulesFilter,
  PersistedApprovalRule,
  ResolveToolApprovalOptions,
  RevokeApprovalRuleOptions,
  RuntimeApprovalConfig,
  RuntimeApprovalScopeOption,
  RuntimeApprovalsFile,
  RuntimeApprovalTargetInfo,
  RuntimeIndexFile,
  RuntimePendingApproval,
  RuntimeResolveApprovalResult,
  ToolApprovalClassification,
  ToolApprovalRequirement,
  ToolApprovalRuleConfig,
} from './types.js';

export const APPROVALS_FILENAME = 'approvals.json';
export const DEFAULT_APPROVAL_TIMEOUT_MS = 60_000;
export const MAX_APPROVAL_TIMEOUT_MS = 24 * 60 * 60 * 1_000;
const MAX_DISPLAY_TEXT_CODE_POINTS = 512;
const MAX_ARGS_PREVIEW_CODE_POINTS = 1024;
const MAX_SETTLED_APPROVAL_IDS = 256;
const HOST_TOOL_NAME_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/u;

const ALLOWED_APPROVAL_CONFIG_KEYS = new Set([
  'defaultMode',
  'defaultTimeoutMs',
  'tools',
  'classify',
]);
const ALLOWED_TOOL_RULE_KEYS = new Set(['mode', 'allowAlways', 'highRisk', 'timeoutMs', 'impact']);
const ALLOWED_CLASSIFY_RESULT_KEYS = ALLOWED_TOOL_RULE_KEYS;
const ALLOWED_RESOLVE_OPTIONS_KEYS = new Set(['approvalId', 'decision', 'scopeId']);
const ALLOWED_FILTER_KEYS = new Set(['projectId', 'sessionId', 'workspace', 'toolName']);
const ALLOWED_REVOKE_KEYS = new Set(['projectId', 'sessionId', 'workspace', 'ruleId']);
const APPROVALS_TOP_LEVEL_KEYS = new Set(['schemaVersion', 'updatedAt', 'rules']);
const PERSISTED_RULE_KEYS = new Set([
  'ruleId',
  'sessionId',
  'projectId',
  'workspace',
  'toolName',
  'scopeKind',
  'resourceKey',
  'displayTarget',
  'createdAt',
]);

const VALID_DECISIONS = new Set<ApprovalDecisionChoice>([
  'allow_once',
  'allow_always',
  'deny',
  'cancel',
]);
const VALID_REQUIREMENTS = new Set<ToolApprovalRequirement>(['none', 'prompt', 'always_confirm']);
const VALID_SCOPE_KINDS = new Set<ApprovalScopeKind>(['file', 'directory', 'resource']);

export interface NormalizedToolApprovalRule {
  readonly mode: ToolApprovalRequirement;
  readonly allowAlways: boolean;
  readonly highRisk: boolean;
  readonly timeoutMs?: number;
  readonly impact?: string;
}

export interface NormalizedRuntimeApprovalConfig {
  readonly defaultMode: ToolApprovalRequirement;
  readonly defaultTimeoutMs: number;
  readonly tools: ReadonlyMap<string, NormalizedToolApprovalRule>;
  readonly classify?: RuntimeApprovalConfig['classify'];
}

function truncateCodePoints(text: string, maxCodePoints: number): string {
  return sharedTruncateCodePoints(text, maxCodePoints, { ellipsis: '...' });
}

function sanitizeDisplayText(
  raw: string,
  scrubText: (text: string) => string,
  maxCodePoints = MAX_DISPLAY_TEXT_CODE_POINTS
): string {
  const withoutNul = raw.replace(/\0/g, '');
  const scrubbed = scrubText(withoutNul).trim();
  if (scrubbed.length === 0) {
    return REDACTED_VALUE;
  }
  return truncateCodePoints(scrubbed, maxCodePoints);
}

function sanitizeBoundedArgsPreview(
  safeArgsPreview: unknown,
  scrubText: (text: string) => string
): unknown {
  if (safeArgsPreview === undefined) {
    return undefined;
  }
  try {
    const serialized = JSON.stringify(safeArgsPreview);
    if (serialized === undefined) {
      return undefined;
    }
    const scrubbed = scrubText(serialized.replace(/\0/g, ''));
    const points = Array.from(scrubbed);
    if (points.length <= MAX_ARGS_PREVIEW_CODE_POINTS) {
      return JSON.parse(scrubbed) as unknown;
    }
    return Object.freeze({
      _truncatedPreview: true,
      preview: truncateCodePoints(scrubbed, MAX_ARGS_PREVIEW_CODE_POINTS),
    });
  } catch {
    return '[REDACTED]';
  }
}

function assertAllowedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  context: string,
  code: 'INVALID_CONFIG' | 'APPROVAL_STORE_CORRUPT'
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new RuntimeError(code, `Unknown key "${key}" in ${context}.`);
    }
  }
}

function validateRequirement(value: unknown, context: string): ToolApprovalRequirement {
  if (typeof value !== 'string' || !VALID_REQUIREMENTS.has(value as ToolApprovalRequirement)) {
    throw new RuntimeError(
      'INVALID_CONFIG',
      `Invalid ${context}: expected "none", "prompt", or "always_confirm".`
    );
  }
  return value as ToolApprovalRequirement;
}

function validateTimeoutMs(value: unknown, context: string): number {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > MAX_APPROVAL_TIMEOUT_MS
  ) {
    throw new RuntimeError(
      'INVALID_CONFIG',
      `Invalid ${context}: expected a positive safe integer between 1 and ${MAX_APPROVAL_TIMEOUT_MS}.`
    );
  }
  return value;
}

function normalizeSingleRuleConfig(
  raw: boolean | ToolApprovalRuleConfig,
  defaultMode: ToolApprovalRequirement,
  context: string
): NormalizedToolApprovalRule {
  if (typeof raw === 'boolean') {
    return {
      mode: raw ? 'prompt' : 'none',
      allowAlways: false,
      highRisk: false,
    };
  }
  if (!isPlainObject(raw)) {
    throw new RuntimeError(
      'INVALID_CONFIG',
      `Invalid ${context}: expected a boolean or configuration object.`
    );
  }
  assertAllowedKeys(raw, ALLOWED_TOOL_RULE_KEYS, context, 'INVALID_CONFIG');

  const mode =
    raw.mode !== undefined ? validateRequirement(raw.mode, `${context}.mode`) : defaultMode;
  let allowAlways = false;
  if (raw.allowAlways !== undefined) {
    if (typeof raw.allowAlways !== 'boolean') {
      throw new RuntimeError('INVALID_CONFIG', `Invalid ${context}.allowAlways: expected boolean.`);
    }
    allowAlways = raw.allowAlways;
  }
  let highRisk = false;
  if (raw.highRisk !== undefined) {
    if (typeof raw.highRisk !== 'boolean') {
      throw new RuntimeError('INVALID_CONFIG', `Invalid ${context}.highRisk: expected boolean.`);
    }
    highRisk = raw.highRisk;
  }
  const timeoutMs =
    raw.timeoutMs !== undefined
      ? validateTimeoutMs(raw.timeoutMs, `${context}.timeoutMs`)
      : undefined;
  let impact: string | undefined;
  if (raw.impact !== undefined) {
    if (
      typeof raw.impact !== 'string' ||
      raw.impact.includes('\0') ||
      raw.impact.trim().length === 0
    ) {
      throw new RuntimeError(
        'INVALID_CONFIG',
        `Invalid ${context}.impact: expected a non-empty string without NUL bytes.`
      );
    }
    impact = raw.impact.trim();
  }

  return {
    mode,
    allowAlways,
    highRisk,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(impact !== undefined ? { impact } : {}),
  };
}

export function normalizeRuntimeApprovalConfig(
  raw: RuntimeApprovalConfig | undefined
): NormalizedRuntimeApprovalConfig | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!isPlainObject(raw)) {
    throw new RuntimeError('INVALID_CONFIG', 'approval configuration must be a plain object.');
  }
  assertAllowedKeys(raw, ALLOWED_APPROVAL_CONFIG_KEYS, 'approval', 'INVALID_CONFIG');

  const defaultMode =
    raw.defaultMode !== undefined
      ? validateRequirement(raw.defaultMode, 'approval.defaultMode')
      : 'none';
  const defaultTimeoutMs =
    raw.defaultTimeoutMs !== undefined
      ? validateTimeoutMs(raw.defaultTimeoutMs, 'approval.defaultTimeoutMs')
      : DEFAULT_APPROVAL_TIMEOUT_MS;

  const tools = new Map<string, NormalizedToolApprovalRule>();
  if (raw.tools !== undefined) {
    if (!isPlainObject(raw)) {
      throw new RuntimeError('INVALID_CONFIG', 'approval.tools must be a plain object.');
    }
    if (!isPlainObject(raw.tools)) {
      throw new RuntimeError('INVALID_CONFIG', 'approval.tools must be a plain object.');
    }
    for (const [toolName, entry] of Object.entries(raw.tools)) {
      if (!HOST_TOOL_NAME_PATTERN.test(toolName)) {
        throw new RuntimeError(
          'INVALID_CONFIG',
          `Invalid tool name "${toolName}" in approval.tools.`
        );
      }
      tools.set(
        toolName,
        normalizeSingleRuleConfig(
          entry as boolean | ToolApprovalRuleConfig,
          defaultMode,
          `approval.tools["${toolName}"]`
        )
      );
    }
  }

  const classifyFn = (raw as RuntimeApprovalConfig).classify;
  if (classifyFn !== undefined && typeof classifyFn !== 'function') {
    throw new RuntimeError('INVALID_CONFIG', 'approval.classify must be a function.');
  }

  return {
    defaultMode,
    defaultTimeoutMs,
    tools,
    ...(classifyFn !== undefined ? { classify: classifyFn } : {}),
  };
}

function parseApprovalTimestampMs(raw: string, context: string): number {
  try {
    return parseStrictIsoTimestampMs(raw, context);
  } catch (error) {
    throw new RuntimeError(
      'APPROVAL_STORE_CORRUPT',
      error instanceof Error ? error.message : `Invalid ${context} timestamp.`,
      { cause: error }
    );
  }
}

function isStrictlyInsideCanonicalKey(dirKey: string, candidateKey: string): boolean {
  if (dirKey === candidateKey) {
    return false;
  }
  const hasTrailingSep = dirKey.endsWith('/') || dirKey.endsWith('\\');
  const separator = dirKey.includes('\\') && !dirKey.includes('/') ? '\\' : sep;
  const prefix = hasTrailingSep ? dirKey : `${dirKey}${separator}`;
  return candidateKey.startsWith(prefix);
}

function cloneFrozenScopeOption(option: RuntimeApprovalScopeOption): RuntimeApprovalScopeOption {
  return Object.freeze({
    scopeId: option.scopeId,
    kind: option.kind,
    displayTarget: option.displayTarget,
  });
}

function cloneFrozenPendingApproval(entry: RuntimePendingApproval): RuntimePendingApproval {
  return Object.freeze({
    approvalId: entry.approvalId,
    sessionId: entry.sessionId,
    projectId: entry.projectId,
    ...(entry.executionId !== undefined ? { executionId: entry.executionId } : {}),
    runId: entry.runId,
    ...(entry.deliveryId !== undefined ? { deliveryId: entry.deliveryId } : {}),
    toolCallId: entry.toolCallId,
    toolName: entry.toolName,
    action: entry.action,
    target: Object.freeze({
      kind: entry.target.kind,
      displayTarget: entry.target.displayTarget,
    }),
    impact: entry.impact,
    argsPreview: structuredClone(entry.argsPreview),
    allowedDecisions: Object.freeze([...entry.allowedDecisions]),
    allowAlwaysOptions: Object.freeze(entry.allowAlwaysOptions.map(cloneFrozenScopeOption)),
    requestedAt: entry.requestedAt,
    expiresAt: entry.expiresAt,
    timeoutMs: entry.timeoutMs,
  });
}

function cloneFrozenRule(rule: PersistedApprovalRule): PersistedApprovalRule {
  return Object.freeze({ ...rule });
}

function validatePersistedApprovalRule(
  raw: unknown,
  seenRuleIds: Set<string>,
  indexSnapshot: RuntimeIndexFile
): PersistedApprovalRule {
  if (!isPlainObject(raw)) {
    throw new RuntimeError('APPROVAL_STORE_CORRUPT', 'Approval rule entry must be a plain object.');
  }
  assertAllowedKeys(raw, PERSISTED_RULE_KEYS, 'persisted approval rule', 'APPROVAL_STORE_CORRUPT');

  if (
    typeof raw.ruleId !== 'string' ||
    typeof raw.sessionId !== 'string' ||
    typeof raw.projectId !== 'string' ||
    typeof raw.workspace !== 'string' ||
    typeof raw.toolName !== 'string' ||
    typeof raw.scopeKind !== 'string' ||
    typeof raw.resourceKey !== 'string' ||
    typeof raw.displayTarget !== 'string' ||
    typeof raw.createdAt !== 'string'
  ) {
    throw new RuntimeError('APPROVAL_STORE_CORRUPT', 'Malformed persisted approval rule fields.');
  }

  let ruleId: string;
  let sessionId: string;
  let projectId: string;
  let workspace: string;
  try {
    ruleId = validateIdentifier('ruleId', raw.ruleId);
    sessionId = validateIdentifier('sessionId', raw.sessionId);
    projectId = validateIdentifier('projectId', raw.projectId);
    workspace = validateWorkspace(raw.workspace);
  } catch (error) {
    throw new RuntimeError(
      'APPROVAL_STORE_CORRUPT',
      `Invalid identity fields in approval rule "${raw.ruleId}".`,
      { cause: error }
    );
  }

  if (seenRuleIds.has(ruleId)) {
    throw new RuntimeError(
      'APPROVAL_STORE_CORRUPT',
      `Duplicate ruleId "${ruleId}" in approvals store.`
    );
  }
  seenRuleIds.add(ruleId);

  const indexRecord = indexSnapshot.sessions[sessionId];
  if (!indexRecord) {
    throw new RuntimeError(
      'APPROVAL_STORE_CORRUPT',
      `Approval rule "${ruleId}" references unknown session "${sessionId}".`
    );
  }
  if (indexRecord.projectId !== projectId || !workspacesEqual(indexRecord.workspace, workspace)) {
    throw new RuntimeError(
      'APPROVAL_STORE_CORRUPT',
      `Approval rule "${ruleId}" ownership does not match session "${sessionId}" in runtime index.`
    );
  }

  if (!HOST_TOOL_NAME_PATTERN.test(raw.toolName)) {
    throw new RuntimeError(
      'APPROVAL_STORE_CORRUPT',
      `Approval rule "${ruleId}" has invalid toolName "${raw.toolName}".`
    );
  }
  if (!VALID_SCOPE_KINDS.has(raw.scopeKind as ApprovalScopeKind)) {
    throw new RuntimeError(
      'APPROVAL_STORE_CORRUPT',
      `Approval rule "${ruleId}" has invalid scopeKind "${raw.scopeKind}".`
    );
  }
  if (
    raw.resourceKey.includes('\0') ||
    raw.resourceKey.trim().length === 0 ||
    raw.resourceKey.length > 4096
  ) {
    throw new RuntimeError(
      'APPROVAL_STORE_CORRUPT',
      `Approval rule "${ruleId}" has invalid resourceKey.`
    );
  }
  if (
    raw.displayTarget.includes('\0') ||
    raw.displayTarget.trim().length === 0 ||
    Array.from(raw.displayTarget).length > MAX_DISPLAY_TEXT_CODE_POINTS
  ) {
    throw new RuntimeError(
      'APPROVAL_STORE_CORRUPT',
      `Approval rule "${ruleId}" has invalid displayTarget.`
    );
  }
  parseApprovalTimestampMs(raw.createdAt, `approval rule "${ruleId}" createdAt`);

  return {
    ruleId,
    sessionId,
    projectId,
    workspace,
    toolName: raw.toolName,
    scopeKind: raw.scopeKind as ApprovalScopeKind,
    resourceKey: raw.resourceKey,
    displayTarget: raw.displayTarget,
    createdAt: raw.createdAt,
  };
}

export function readAndValidateApprovalsFile(
  dataDir: string,
  indexSnapshot: RuntimeIndexFile
): RuntimeApprovalsFile {
  const filePath = join(dataDir, APPROVALS_FILENAME);
  if (!existsSync(filePath)) {
    return {
      schemaVersion: 1,
      updatedAt: new Date().toISOString(),
      rules: [],
    };
  }

  let rawText: string;
  try {
    rawText = readFileSync(filePath, 'utf8');
  } catch (error) {
    throw new RuntimeError(
      'APPROVAL_STORE_CORRUPT',
      `Failed to read approvals store "${filePath}": ${error instanceof Error ? error.message : String(error)}`,
      { cause: error }
    );
  }

  if (rawText.trim().length === 0) {
    throw new RuntimeError(
      'APPROVAL_STORE_CORRUPT',
      `Approvals store "${filePath}" is empty; refusing to silently reset rules.`
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    throw new RuntimeError(
      'APPROVAL_STORE_CORRUPT',
      `Approvals store "${filePath}" has invalid JSON.`,
      {
        cause: error,
      }
    );
  }

  if (
    !isPlainObject(parsed) ||
    parsed.schemaVersion !== 1 ||
    typeof parsed.updatedAt !== 'string' ||
    !Array.isArray(parsed.rules)
  ) {
    throw new RuntimeError(
      'APPROVAL_STORE_CORRUPT',
      `Approvals store "${filePath}" has invalid schema structure.`
    );
  }
  assertAllowedKeys(parsed, APPROVALS_TOP_LEVEL_KEYS, 'approvals store', 'APPROVAL_STORE_CORRUPT');
  parseApprovalTimestampMs(parsed.updatedAt, 'approvals store header updatedAt');

  const seenRuleIds = new Set<string>();
  const rules: PersistedApprovalRule[] = [];
  for (const item of parsed.rules) {
    rules.push(validatePersistedApprovalRule(item, seenRuleIds, indexSnapshot));
  }

  return {
    schemaVersion: 1,
    updatedAt: parsed.updatedAt,
    rules,
  };
}

export class SerializedApprovalRuleStore {
  readonly #dataDir: string;
  readonly #getIndexSnapshot: () => RuntimeIndexFile;
  #tail: Promise<void> = Promise.resolve();
  #cached: RuntimeApprovalsFile;
  #closed = false;

  constructor(dataDir: string, getIndexSnapshot: () => RuntimeIndexFile) {
    this.#dataDir = dataDir;
    this.#getIndexSnapshot = getIndexSnapshot;
    this.#cached = readAndValidateApprovalsFile(dataDir, getIndexSnapshot());
  }

  getSnapshot(): RuntimeApprovalsFile {
    return structuredClone(this.#cached);
  }

  findMatchingRule(params: {
    readonly sessionId: string;
    readonly projectId: string;
    readonly workspace: string;
    readonly toolName: string;
    readonly inspection: HostToolTargetInspection;
  }): PersistedApprovalRule | undefined {
    const { sessionId, projectId, workspace, toolName, inspection } = params;
    for (const rule of this.#cached.rules) {
      if (
        rule.sessionId !== sessionId ||
        rule.projectId !== projectId ||
        !workspacesEqual(rule.workspace, workspace) ||
        rule.toolName !== toolName
      ) {
        continue;
      }
      if (rule.scopeKind === 'file' || rule.scopeKind === 'resource') {
        if (rule.resourceKey === inspection.targetKey) {
          return cloneFrozenRule(rule);
        }
        continue;
      }
      if (rule.scopeKind === 'directory') {
        const matchesOfferedDir = inspection.allowAlwaysScopes.some(
          (scope) => scope.kind === 'directory' && scope.resourceKey === rule.resourceKey
        );
        if (
          matchesOfferedDir ||
          isStrictlyInsideCanonicalKey(rule.resourceKey, inspection.targetKey)
        ) {
          return cloneFrozenRule(rule);
        }
      }
    }
    return undefined;
  }

  async tryMutate<T>(
    mutator: (
      rules: PersistedApprovalRule[],
      index: RuntimeIndexFile
    ) => { readonly commit: boolean; readonly result: T },
    options?: {
      readonly onCommitted?: (result: T, committed: RuntimeApprovalsFile) => void;
    }
  ): Promise<T> {
    if (this.#closed) {
      throw new RuntimeError('RUNTIME_CLOSED', 'SessionRuntime has been closed.');
    }

    let outcome!: T;
    const run = this.#tail.then(() => {
      if (this.#closed) {
        throw new RuntimeError('RUNTIME_CLOSED', 'SessionRuntime has been closed.');
      }

      const current = this.getSnapshot();
      const draftRules: PersistedApprovalRule[] = [...current.rules];
      const index = this.#getIndexSnapshot();
      const decision = mutator(draftRules, index);
      if (!decision.commit) {
        outcome = decision.result;
        return;
      }

      let floorMs = parseApprovalTimestampMs(current.updatedAt, 'approvals store header updatedAt');
      for (const rule of draftRules) {
        const createdMs = parseApprovalTimestampMs(
          rule.createdAt,
          `approval rule "${rule.ruleId}"`
        );
        if (createdMs > floorMs) {
          floorMs = createdMs;
        }
      }
      const nextUpdatedAt = new Date(Math.max(Date.now(), floorMs)).toISOString();
      const next: RuntimeApprovalsFile = {
        schemaVersion: 1,
        updatedAt: nextUpdatedAt,
        rules: draftRules,
      };
      writeJsonAtomically(join(this.#dataDir, APPROVALS_FILENAME), next, 'runtime approvals');
      this.#cached = next;
      outcome = decision.result;
      options?.onCommitted?.(decision.result, next);
    });

    this.#tail = run.then(
      () => undefined,
      () => undefined
    );
    await run;
    return outcome;
  }

  listRules(
    filter?: ListApprovalRulesFilter,
    options?: {
      readonly verifySessionSlotOwnership?: (
        sessionId: string,
        projectId: string,
        workspace?: string
      ) => { readonly isOpening: boolean };
    }
  ): readonly PersistedApprovalRule[] {
    if (this.#closed) {
      throw new RuntimeError('RUNTIME_CLOSED', 'SessionRuntime has been closed.');
    }
    const filterObj: ListApprovalRulesFilter | undefined = filter;
    if (filterObj !== undefined) {
      if (!isPlainObject(filterObj)) {
        throw new RuntimeError(
          'INVALID_CONFIG',
          'listApprovalRules filter must be a plain object.'
        );
      }
      assertAllowedKeys(
        filterObj as Record<string, unknown>,
        ALLOWED_FILTER_KEYS,
        'listApprovalRules filter',
        'INVALID_CONFIG'
      );
    }

    const projectId =
      filter?.projectId !== undefined
        ? validateIdentifier('projectId', filter.projectId)
        : undefined;
    const sessionId =
      filter?.sessionId !== undefined
        ? validateIdentifier('sessionId', filter.sessionId)
        : undefined;
    const workspace =
      filter?.workspace !== undefined ? validateWorkspace(filter.workspace) : undefined;
    let toolName: string | undefined;
    if (filter?.toolName !== undefined) {
      if (typeof filter.toolName !== 'string' || !HOST_TOOL_NAME_PATTERN.test(filter.toolName)) {
        throw new RuntimeError(
          'INVALID_CONFIG',
          `Invalid toolName filter "${String(filter.toolName)}".`
        );
      }
      toolName = filter.toolName;
    }

    if (sessionId !== undefined) {
      if (projectId === undefined) {
        throw new RuntimeError(
          'INVALID_IDENTITY',
          'projectId is required when filtering listApprovalRules by sessionId.'
        );
      }
      const slotInfo = options?.verifySessionSlotOwnership?.(sessionId, projectId, workspace);
      const record = this.#getIndexSnapshot().sessions[sessionId];
      if (!record) {
        if (slotInfo?.isOpening) {
          return Object.freeze([]);
        }
        throw new RuntimeError('SESSION_NOT_FOUND', `Session "${sessionId}" was not found.`);
      }
      verifySessionOwnership(record, projectId, workspace);
    }

    const filtered = this.#cached.rules.filter((rule) => {
      if (projectId !== undefined && rule.projectId !== projectId) {
        return false;
      }
      if (sessionId !== undefined && rule.sessionId !== sessionId) {
        return false;
      }
      if (workspace !== undefined && !workspacesEqual(rule.workspace, workspace)) {
        return false;
      }
      if (toolName !== undefined && rule.toolName !== toolName) {
        return false;
      }
      return true;
    });

    filtered.sort((a, b) => {
      if (a.createdAt !== b.createdAt) {
        return b.createdAt.localeCompare(a.createdAt);
      }
      return a.ruleId < b.ruleId ? -1 : a.ruleId > b.ruleId ? 1 : 0;
    });

    return Object.freeze(filtered.map(cloneFrozenRule));
  }

  async revokeRule(options: RevokeApprovalRuleOptions): Promise<boolean> {
    if (this.#closed) {
      throw new RuntimeError('RUNTIME_CLOSED', 'SessionRuntime has been closed.');
    }
    if (!isPlainObject(options)) {
      throw new RuntimeError(
        'INVALID_CONFIG',
        'revokeApprovalRule options must be a plain object.'
      );
    }
    assertAllowedKeys(options, ALLOWED_REVOKE_KEYS, 'revokeApprovalRule options', 'INVALID_CONFIG');

    const projectId = validateIdentifier('projectId', options.projectId);
    const sessionId = validateIdentifier('sessionId', options.sessionId);
    const workspace =
      options.workspace !== undefined ? validateWorkspace(options.workspace) : undefined;
    const ruleId = validateIdentifier('ruleId', options.ruleId);

    const initialIndex = this.#getIndexSnapshot();
    const initialRecord = initialIndex.sessions[sessionId];
    if (!initialRecord) {
      throw new RuntimeError('SESSION_NOT_FOUND', `Session "${sessionId}" was not found.`);
    }
    verifySessionOwnership(initialRecord, projectId, workspace);

    return this.tryMutate((draftRules, index) => {
      const record = index.sessions[sessionId];
      if (!record) {
        throw new RuntimeError('SESSION_NOT_FOUND', `Session "${sessionId}" was not found.`);
      }
      verifySessionOwnership(record, projectId, workspace);

      const idx = draftRules.findIndex(
        (rule) =>
          rule.ruleId === ruleId &&
          rule.sessionId === sessionId &&
          rule.projectId === projectId &&
          workspacesEqual(rule.workspace, record.workspace)
      );
      if (idx < 0) {
        return { commit: false, result: false };
      }
      draftRules.splice(idx, 1);
      return { commit: true, result: true };
    });
  }

  async flush(): Promise<void> {
    await this.#tail;
  }

  close(): void {
    this.#closed = true;
  }
}

interface PendingApprovalEntry {
  readonly snapshot: RuntimePendingApproval;
  readonly offeredScopes: readonly HostApprovalScopeOption[];
  readonly offeredOptions: readonly RuntimeApprovalScopeOption[];
  readonly inspection?: HostToolTargetInspection;
  readonly signal: AbortSignal;
  readonly deferred: DeferredSignal<HostToolApprovalResult>;
  readonly emitResolved: (params: {
    readonly outcome: ApprovalResolutionStatus;
    readonly reason: string;
    readonly selectedScope?: RuntimeApprovalScopeOption;
    readonly ruleId?: string;
  }) => void;
  timer?: ReturnType<typeof setTimeout> | undefined;
  cleanup?: (() => void) | undefined;
  resolving: boolean;
  finalized: boolean;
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

function strictestRequirement(
  left: ToolApprovalRequirement,
  right: ToolApprovalRequirement
): ToolApprovalRequirement {
  const rank = (mode: ToolApprovalRequirement): number =>
    mode === 'always_confirm' ? 2 : mode === 'prompt' ? 1 : 0;
  return rank(left) >= rank(right) ? left : right;
}

export class SessionApprovalCoordinator {
  readonly #sessionId: string;
  readonly #projectId: string;
  readonly #workspace: string;
  readonly #config: NormalizedRuntimeApprovalConfig;
  readonly #ruleStore: SerializedApprovalRuleStore;
  readonly #isSessionRunning: () => boolean;
  readonly #isSessionUnloaded: () => boolean;
  readonly #isRuntimeClosed: () => boolean;
  readonly #getExecutionIdForRun: ((runId: string) => string | undefined) | undefined;
  readonly #getDeliveryIdForRun: (runId: string) => string | undefined;
  readonly #onApprovalRejectedInRun: (runId: string) => void;
  readonly #emitEvent: (payload: RuntimeEventPayload) => void;

  readonly #pending = new Map<string, PendingApprovalEntry>();
  readonly #settledOrder: string[] = [];
  readonly #settledSet = new Set<string>();

  constructor(params: {
    readonly sessionId: string;
    readonly projectId: string;
    readonly workspace: string;
    readonly config: NormalizedRuntimeApprovalConfig;
    readonly ruleStore: SerializedApprovalRuleStore;
    readonly isSessionRunning: () => boolean;
    readonly isSessionUnloaded: () => boolean;
    readonly isRuntimeClosed: () => boolean;
    readonly getExecutionIdForRun?: ((runId: string) => string | undefined) | undefined;
    readonly getDeliveryIdForRun: (runId: string) => string | undefined;
    readonly onApprovalRejectedInRun: (runId: string) => void;
    readonly emitEvent: (payload: RuntimeEventPayload) => void;
  }) {
    this.#sessionId = params.sessionId;
    this.#projectId = params.projectId;
    this.#workspace = params.workspace;
    this.#config = params.config;
    this.#ruleStore = params.ruleStore;
    this.#isSessionRunning = params.isSessionRunning;
    this.#isSessionUnloaded = params.isSessionUnloaded;
    this.#isRuntimeClosed = params.isRuntimeClosed;
    this.#getExecutionIdForRun = params.getExecutionIdForRun;
    this.#getDeliveryIdForRun = params.getDeliveryIdForRun;
    this.#onApprovalRejectedInRun = params.onApprovalRejectedInRun;
    this.#emitEvent = params.emitEvent;
  }

  getPendingApprovals(): readonly RuntimePendingApproval[] {
    const items = [...this.#pending.values()].map((entry) =>
      cloneFrozenPendingApproval(entry.snapshot)
    );
    items.sort((a, b) => {
      if (a.requestedAt !== b.requestedAt) {
        return a.requestedAt.localeCompare(b.requestedAt);
      }
      return a.approvalId < b.approvalId ? -1 : a.approvalId > b.approvalId ? 1 : 0;
    });
    return Object.freeze(items);
  }

  #recordSettledId(approvalId: string): void {
    if (this.#settledSet.has(approvalId)) {
      return;
    }
    this.#settledSet.add(approvalId);
    this.#settledOrder.push(approvalId);
    while (this.#settledOrder.length > MAX_SETTLED_APPROVAL_IDS) {
      const oldest = this.#settledOrder.shift();
      if (oldest !== undefined) {
        this.#settledSet.delete(oldest);
      }
    }
  }

  #finalizePendingEntry(
    entry: PendingApprovalEntry,
    params: {
      readonly hostResult: HostToolApprovalResult;
      readonly outcome: ApprovalResolutionStatus;
      readonly reason: string;
      readonly selectedScope?: RuntimeApprovalScopeOption;
      readonly ruleId?: string;
    }
  ): boolean {
    if (entry.finalized) {
      return false;
    }
    entry.finalized = true;
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    entry.cleanup?.();
    entry.cleanup = undefined;
    this.#pending.delete(entry.snapshot.approvalId);
    this.#recordSettledId(entry.snapshot.approvalId);

    if (
      params.outcome === 'denied' ||
      params.outcome === 'cancelled' ||
      params.outcome === 'timed_out' ||
      params.outcome === 'revoked'
    ) {
      this.#onApprovalRejectedInRun(entry.snapshot.runId);
    }

    entry.emitResolved({
      outcome: params.outcome,
      reason: params.reason,
      ...(params.selectedScope !== undefined ? { selectedScope: params.selectedScope } : {}),
      ...(params.ruleId !== undefined ? { ruleId: params.ruleId } : {}),
    });
    entry.deferred.resolve(params.hostResult);
    return true;
  }

  cancelAllPending(
    reason: 'session_aborted' | 'execution_stopped' | 'session_unloaded' | 'runtime_closed'
  ): void {
    const entries = [...this.#pending.values()];
    const outcome: ApprovalResolutionStatus =
      reason === 'session_aborted' || reason === 'execution_stopped' ? 'aborted' : 'unloaded';
    const hostCode =
      reason === 'session_aborted' || reason === 'execution_stopped'
        ? 'EXECUTION_ABORTED'
        : 'SESSION_DISPOSED';
    for (const entry of entries) {
      this.#finalizePendingEntry(entry, {
        hostResult: { approved: false, waited: true, code: hostCode },
        outcome,
        reason,
      });
    }
  }

  async handleHostApproval(request: HostToolApprovalRequest): Promise<HostToolApprovalResult> {
    if (this.#isRuntimeClosed() || !this.#isSessionRunning() || request.signal.aborted) {
      return { approved: false, waited: false, code: request.getSignalDenialCode() };
    }

    const staticRule = this.#config.tools.get(request.toolName);
    let effectiveMode: ToolApprovalRequirement = staticRule?.mode ?? this.#config.defaultMode;
    let effectiveHighRisk = staticRule?.highRisk ?? false;
    let allowAlwaysOptIn = staticRule?.allowAlways === true;
    let effectiveTimeoutMs = staticRule?.timeoutMs ?? this.#config.defaultTimeoutMs;
    let effectiveImpact = staticRule?.impact;

    const safeArgsPreview = sanitizeBoundedArgsPreview(request.safeArgsPreview, request.scrubText);
    const inspection = request.inspection;
    const offeredScopes: readonly HostApprovalScopeOption[] = inspection?.allowAlwaysScopes ?? [];
    const offeredOptions: readonly RuntimeApprovalScopeOption[] = offeredScopes.map((scope) =>
      cloneFrozenScopeOption({
        scopeId: scope.scopeId,
        kind: scope.kind,
        displayTarget: sanitizeDisplayText(scope.displayTarget, request.scrubText),
      })
    );

    const targetInfo: RuntimeApprovalTargetInfo = Object.freeze({
      kind: inspection?.targetKind ?? 'tool',
      displayTarget: sanitizeDisplayText(
        inspection?.displayTarget ?? request.toolName,
        request.scrubText
      ),
    });

    if (this.#config.classify) {
      let classification: ToolApprovalClassification;
      try {
        const preCanRemember =
          effectiveMode === 'prompt' &&
          !effectiveHighRisk &&
          allowAlwaysOptIn &&
          offeredOptions.length > 0;
        const raw = this.#config.classify({
          sessionId: this.#sessionId,
          projectId: this.#projectId,
          workspace: this.#workspace,
          runId: request.runId,
          toolCallId: request.toolCallId,
          toolName: request.toolName,
          safeArgsPreview,
          target: targetInfo,
          allowAlwaysOptions: preCanRemember ? offeredOptions : Object.freeze([]),
        });
        classification =
          raw && typeof (raw as PromiseLike<unknown>).then === 'function'
            ? await awaitWithAbort(Promise.resolve(raw), request.signal)
            : (raw as ToolApprovalClassification);
      } catch {
        if (request.signal.aborted) {
          return { approved: false, waited: false, code: request.getSignalDenialCode() };
        }
        return { approved: false, waited: false, code: 'POLICY_ERROR' };
      }

      if (!isPlainObject(classification)) {
        return { approved: false, waited: false, code: 'POLICY_ERROR' };
      }
      const typedClassification = classification as ToolApprovalClassification;
      for (const key of Object.keys(classification)) {
        if (!ALLOWED_CLASSIFY_RESULT_KEYS.has(key)) {
          return { approved: false, waited: false, code: 'POLICY_ERROR' };
        }
      }
      if (typedClassification.mode !== undefined) {
        if (
          typeof typedClassification.mode !== 'string' ||
          !VALID_REQUIREMENTS.has(typedClassification.mode)
        ) {
          return { approved: false, waited: false, code: 'POLICY_ERROR' };
        }
        effectiveMode = strictestRequirement(effectiveMode, typedClassification.mode);
      }
      if (classification.highRisk !== undefined) {
        if (typeof classification.highRisk !== 'boolean') {
          return { approved: false, waited: false, code: 'POLICY_ERROR' };
        }
        effectiveHighRisk = effectiveHighRisk || classification.highRisk;
      }
      if (classification.allowAlways !== undefined) {
        if (typeof classification.allowAlways !== 'boolean') {
          return { approved: false, waited: false, code: 'POLICY_ERROR' };
        }
        allowAlwaysOptIn = staticRule?.allowAlways === true && classification.allowAlways;
      }
      if (classification.timeoutMs !== undefined) {
        if (
          typeof classification.timeoutMs !== 'number' ||
          !Number.isSafeInteger(classification.timeoutMs) ||
          classification.timeoutMs < 1
        ) {
          return { approved: false, waited: false, code: 'POLICY_ERROR' };
        }
        effectiveTimeoutMs = Math.min(
          effectiveTimeoutMs,
          MAX_APPROVAL_TIMEOUT_MS,
          classification.timeoutMs
        );
      }
      if (classification.impact !== undefined) {
        if (
          typeof classification.impact !== 'string' ||
          classification.impact.includes('\0') ||
          classification.impact.trim().length === 0
        ) {
          return { approved: false, waited: false, code: 'POLICY_ERROR' };
        }
        effectiveImpact = classification.impact.trim();
      }
    }

    if (request.signal.aborted || this.#isRuntimeClosed() || !this.#isSessionRunning()) {
      return { approved: false, waited: false, code: request.getSignalDenialCode() };
    }

    if (effectiveMode === 'none') {
      return { approved: true, waited: false };
    }

    const canRemember =
      effectiveMode === 'prompt' &&
      !effectiveHighRisk &&
      allowAlwaysOptIn &&
      inspection !== undefined &&
      offeredScopes.length > 0;

    if (canRemember && inspection) {
      const matchedRule = this.#ruleStore.findMatchingRule({
        sessionId: this.#sessionId,
        projectId: this.#projectId,
        workspace: this.#workspace,
        toolName: request.toolName,
        inspection,
      });
      if (matchedRule) {
        return { approved: true, waited: false };
      }
    }

    const approvalId = randomUUID();
    const requestedAtMs = Date.now();
    const requestedAt = new Date(requestedAtMs).toISOString();
    const expiresAt = new Date(requestedAtMs + effectiveTimeoutMs).toISOString();
    const executionId = this.#getExecutionIdForRun?.(request.runId);
    const deliveryId = this.#getDeliveryIdForRun(request.runId);
    const actionLabel = sanitizeDisplayText(
      inspection?.action ?? request.toolName,
      request.scrubText
    );
    const impactLabel = sanitizeDisplayText(
      effectiveImpact ?? inspection?.impact ?? 'Tool execution requires explicit approval.',
      request.scrubText
    );
    const allowedDecisions: readonly ApprovalDecisionChoice[] = canRemember
      ? Object.freeze(['allow_once', 'allow_always', 'deny', 'cancel'])
      : Object.freeze(['allow_once', 'deny', 'cancel']);
    const visibleAllowAlwaysOptions = canRemember
      ? Object.freeze(offeredOptions.map(cloneFrozenScopeOption))
      : Object.freeze([]);

    const snapshot: RuntimePendingApproval = cloneFrozenPendingApproval({
      approvalId,
      sessionId: this.#sessionId,
      projectId: this.#projectId,
      ...(executionId !== undefined ? { executionId } : {}),
      runId: request.runId,
      ...(deliveryId !== undefined ? { deliveryId } : {}),
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      action: actionLabel,
      target: targetInfo,
      impact: impactLabel,
      argsPreview: safeArgsPreview,
      allowedDecisions,
      allowAlwaysOptions: visibleAllowAlwaysOptions,
      requestedAt,
      expiresAt,
      timeoutMs: effectiveTimeoutMs,
    });

    const deferred = createDeferredSignal<HostToolApprovalResult>();
    const entry: PendingApprovalEntry = {
      snapshot,
      offeredScopes: canRemember ? offeredScopes : [],
      offeredOptions: visibleAllowAlwaysOptions,
      ...(inspection !== undefined ? { inspection } : {}),
      signal: request.signal,
      deferred,
      emitResolved: ({ outcome, reason, selectedScope, ruleId }) => {
        this.#emitEvent({
          type: 'approval_resolved',
          projectId: this.#projectId,
          sessionId: this.#sessionId,
          approvalId,
          ...(executionId !== undefined ? { executionId } : {}),
          runId: request.runId,
          ...(deliveryId !== undefined ? { deliveryId } : {}),
          toolCallId: request.toolCallId,
          toolName: request.toolName,
          outcome,
          reason,
          ...(selectedScope !== undefined
            ? { selectedScope: cloneFrozenScopeOption(selectedScope) }
            : {}),
          ...(ruleId !== undefined ? { ruleId } : {}),
        });
      },
      resolving: false,
      finalized: false,
    };

    const onSignalAbort = (): void => {
      const code = request.getSignalDenialCode();
      const outcome: ApprovalResolutionStatus =
        code === 'SESSION_DISPOSED'
          ? 'unloaded'
          : code === 'TOOL_REVOKED' || code === 'TOOL_NOT_GRANTED' || code === 'TOOL_HIDDEN'
            ? 'revoked'
            : 'aborted';
      const reason =
        code === 'SESSION_DISPOSED'
          ? 'session_unloaded'
          : code === 'TOOL_REVOKED' || code === 'TOOL_NOT_GRANTED'
            ? 'tool_revoked'
            : code === 'TOOL_HIDDEN'
              ? 'tool_hidden'
              : 'session_aborted';
      this.#finalizePendingEntry(entry, {
        hostResult: { approved: false, waited: true, code },
        outcome,
        reason,
      });
    };

    request.signal.addEventListener('abort', onSignalAbort, { once: true });
    let unsubscribeInspection: (() => void) | undefined;
    if (inspection?.subscribeInvalidation) {
      let verifying = false;
      unsubscribeInspection = inspection.subscribeInvalidation(() => {
        if (entry.finalized || verifying) {
          return;
        }
        verifying = true;
        Promise.resolve()
          .then(() => inspection.verifyBinding(request.signal))
          .then(
            () => {
              verifying = false;
            },
            () => {
              verifying = false;
              if (entry.finalized) {
                return;
              }
              this.#finalizePendingEntry(entry, {
                hostResult: { approved: false, waited: true, code: 'RESOURCE_ACCESS_DENIED' },
                outcome: 'revoked',
                reason: 'resource_revoked',
              });
            }
          );
      });
    }

    entry.cleanup = () => {
      request.signal.removeEventListener('abort', onSignalAbort);
      unsubscribeInspection?.();
      unsubscribeInspection = undefined;
    };

    entry.timer = setTimeout(() => {
      this.#finalizePendingEntry(entry, {
        hostResult: { approved: false, waited: true, code: 'APPROVAL_TIMED_OUT' },
        outcome: 'timed_out',
        reason: 'timed_out',
      });
    }, effectiveTimeoutMs);
    entry.timer.unref();

    this.#pending.set(approvalId, entry);

    this.#emitEvent({
      type: 'approval_requested',
      projectId: this.#projectId,
      sessionId: this.#sessionId,
      approvalId: snapshot.approvalId,
      ...(snapshot.executionId !== undefined ? { executionId: snapshot.executionId } : {}),
      runId: snapshot.runId,
      ...(snapshot.deliveryId !== undefined ? { deliveryId: snapshot.deliveryId } : {}),
      toolCallId: snapshot.toolCallId,
      toolName: snapshot.toolName,
      action: snapshot.action,
      target: snapshot.target,
      impact: snapshot.impact,
      argsPreview: snapshot.argsPreview,
      allowedDecisions: snapshot.allowedDecisions,
      allowAlwaysOptions: snapshot.allowAlwaysOptions,
      requestedAt: snapshot.requestedAt,
      expiresAt: snapshot.expiresAt,
      timeoutMs: snapshot.timeoutMs,
    });

    return deferred.promise;
  }

  async resolveApproval(
    options: ResolveToolApprovalOptions
  ): Promise<RuntimeResolveApprovalResult> {
    if (!isPlainObject(options)) {
      throw new RuntimeError('INVALID_CONFIG', 'resolveApproval options must be a plain object.');
    }
    assertAllowedKeys(
      options,
      ALLOWED_RESOLVE_OPTIONS_KEYS,
      'resolveApproval options',
      'INVALID_CONFIG'
    );

    const approvalId = validateIdentifier('approvalId', options.approvalId);
    const decision = options.decision;
    if (typeof decision !== 'string' || !VALID_DECISIONS.has(decision)) {
      throw new RuntimeError(
        'INVALID_CONFIG',
        `Invalid approval decision "${String(decision)}": expected allow_once, allow_always, deny, or cancel.`
      );
    }
    if (options.scopeId !== undefined) {
      if (
        typeof options.scopeId !== 'string' ||
        options.scopeId.includes('\0') ||
        options.scopeId.trim().length === 0
      ) {
        throw new RuntimeError(
          'APPROVAL_SCOPE_INVALID',
          'Invalid approval scopeId: expected a non-empty string without NUL bytes.'
        );
      }
    }

    if (this.#isRuntimeClosed() || this.#isSessionUnloaded()) {
      return { approvalId, resolved: false, reason: 'session_unloaded' };
    }
    if (!this.#isSessionRunning()) {
      return {
        approvalId,
        resolved: false,
        reason: this.#settledSet.has(approvalId) ? 'already_resolved' : 'not_found',
      };
    }

    const entry = this.#pending.get(approvalId);
    if (!entry) {
      if (this.#settledSet.has(approvalId)) {
        return { approvalId, resolved: false, reason: 'already_resolved' };
      }
      return { approvalId, resolved: false, reason: 'not_found' };
    }
    if (entry.finalized || entry.resolving) {
      return { approvalId, resolved: false, reason: 'already_resolved' };
    }

    if (!entry.snapshot.allowedDecisions.includes(decision)) {
      throw new RuntimeError(
        'APPROVAL_DECISION_FORBIDDEN',
        `Decision "${decision}" is not permitted for approval "${approvalId}".`
      );
    }

    let chosenScope: HostApprovalScopeOption | undefined;
    let chosenOption: RuntimeApprovalScopeOption | undefined;
    if (decision === 'allow_always') {
      if (entry.offeredScopes.length === 0) {
        throw new RuntimeError(
          'APPROVAL_DECISION_FORBIDDEN',
          `No safe resource scope is available for allow_always on approval "${approvalId}".`
        );
      }
      if (options.scopeId !== undefined) {
        const idx = entry.offeredScopes.findIndex((s) => s.scopeId === options.scopeId);
        if (idx < 0) {
          throw new RuntimeError(
            'APPROVAL_SCOPE_INVALID',
            `Selected scopeId "${options.scopeId}" is not among offered scopes for approval "${approvalId}".`
          );
        }
        chosenScope = entry.offeredScopes[idx];
        chosenOption = entry.offeredOptions[idx];
      } else {
        chosenScope = entry.offeredScopes[0];
        chosenOption = entry.offeredOptions[0];
      }
      if (!chosenScope || !chosenOption) {
        throw new RuntimeError(
          'APPROVAL_SCOPE_INVALID',
          `Unable to resolve selected scope for approval "${approvalId}".`
        );
      }
      if (
        entry.inspection?.isScopeCurrentlyValid &&
        !entry.inspection.isScopeCurrentlyValid(chosenScope)
      ) {
        throw new RuntimeError(
          'APPROVAL_SCOPE_INVALID',
          `Selected scope "${chosenScope.scopeId}" is no longer valid for approval "${approvalId}".`
        );
      }
    }

    entry.resolving = true;
    try {
      if (decision === 'allow_once' || decision === 'allow_always') {
        if (entry.inspection) {
          try {
            await entry.inspection.verifyBinding(entry.signal);
          } catch {
            if (!entry.finalized) {
              this.#finalizePendingEntry(entry, {
                hostResult: { approved: false, waited: true, code: 'TARGET_BINDING_CHANGED' },
                outcome: 'revoked',
                reason: 'target_invalidated',
              });
            }
            return { approvalId, resolved: false, reason: 'already_resolved' };
          }
        }
      }

      if (
        entry.finalized ||
        this.#isRuntimeClosed() ||
        !this.#isSessionRunning() ||
        entry.signal.aborted
      ) {
        return {
          approvalId,
          resolved: false,
          reason: this.#settledSet.has(approvalId) ? 'already_resolved' : 'session_unloaded',
        };
      }

      if (decision === 'allow_always' && chosenScope && chosenOption) {
        const scopeToSave = chosenScope;
        const optionToSave = chosenOption;
        let resolvedRuleId = '';
        let committed = false;

        committed = await this.#ruleStore.tryMutate(
          (draftRules, index) => {
            const sessionRec = index.sessions[this.#sessionId];
            if (
              entry.finalized ||
              this.#isRuntimeClosed() ||
              !this.#isSessionRunning() ||
              entry.signal.aborted ||
              !sessionRec ||
              sessionRec.projectId !== this.#projectId ||
              !workspacesEqual(sessionRec.workspace, this.#workspace) ||
              (entry.inspection?.isScopeCurrentlyValid &&
                !entry.inspection.isScopeCurrentlyValid(scopeToSave))
            ) {
              return { commit: false, result: false };
            }

            const existingIdx = draftRules.findIndex(
              (rule) =>
                rule.sessionId === this.#sessionId &&
                rule.projectId === this.#projectId &&
                workspacesEqual(rule.workspace, this.#workspace) &&
                rule.toolName === entry.snapshot.toolName &&
                rule.scopeKind === scopeToSave.kind &&
                rule.resourceKey === scopeToSave.resourceKey
            );

            const now = new Date().toISOString();
            if (existingIdx >= 0) {
              const existingRule = draftRules[existingIdx];
              if (existingRule) {
                resolvedRuleId = existingRule.ruleId;
                draftRules[existingIdx] = {
                  ...existingRule,
                  displayTarget: optionToSave.displayTarget,
                  createdAt: now,
                };
              }
            } else {
              resolvedRuleId = randomUUID();
              draftRules.push({
                ruleId: resolvedRuleId,
                sessionId: this.#sessionId,
                projectId: this.#projectId,
                workspace: this.#workspace,
                toolName: entry.snapshot.toolName,
                scopeKind: scopeToSave.kind,
                resourceKey: scopeToSave.resourceKey,
                displayTarget: optionToSave.displayTarget,
                createdAt: now,
              });
            }
            return { commit: true, result: true };
          },
          {
            onCommitted: (didCommit) => {
              if (!didCommit) {
                return;
              }
              this.#finalizePendingEntry(entry, {
                hostResult: { approved: true, waited: true },
                outcome: 'approved_always',
                reason: 'user_decision',
                selectedScope: optionToSave,
                ruleId: resolvedRuleId,
              });
            },
          }
        );

        if (!committed) {
          return {
            approvalId,
            resolved: false,
            reason: this.#settledSet.has(approvalId) ? 'already_resolved' : 'session_unloaded',
          };
        }

        return {
          approvalId,
          resolved: true,
          outcome: 'approved_always',
          reason: 'resolved',
          ruleId: resolvedRuleId,
        };
      }

      if (decision === 'allow_once') {
        const finalized = this.#finalizePendingEntry(entry, {
          hostResult: { approved: true, waited: true },
          outcome: 'approved_once',
          reason: 'user_decision',
        });
        return finalized
          ? { approvalId, resolved: true, outcome: 'approved_once', reason: 'resolved' }
          : { approvalId, resolved: false, reason: 'already_resolved' };
      }

      if (decision === 'deny') {
        const finalized = this.#finalizePendingEntry(entry, {
          hostResult: { approved: false, waited: true, code: 'APPROVAL_DENIED' },
          outcome: 'denied',
          reason: 'user_decision',
        });
        return finalized
          ? { approvalId, resolved: true, outcome: 'denied', reason: 'resolved' }
          : { approvalId, resolved: false, reason: 'already_resolved' };
      }

      const finalized = this.#finalizePendingEntry(entry, {
        hostResult: { approved: false, waited: true, code: 'APPROVAL_CANCELLED' },
        outcome: 'cancelled',
        reason: 'user_decision',
      });
      return finalized
        ? { approvalId, resolved: true, outcome: 'cancelled', reason: 'resolved' }
        : { approvalId, resolved: false, reason: 'already_resolved' };
    } finally {
      if (!entry.finalized) {
        entry.resolving = false;
      }
    }
  }
}
