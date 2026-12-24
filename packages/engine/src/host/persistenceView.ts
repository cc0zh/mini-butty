import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { buildSessionProjection } from '@earendil-works/pi-coding-agent';
import { readValidatedTranscriptEntries } from '../persistence.js';
import { normalizeExplicitCwd, projectSystemMessageCwd } from '../session.js';
import {
  buildRedactorConfig,
  indexSensitiveValuesFromHistory,
  sanitizeEngineMessages,
  type ToolRedactionRule,
} from './redaction.js';
import type { HostRedactionOptions, HostToolInput, HostToolRegistration } from './types.js';

export interface ReadSanitizedPersistedMessagesOptions {
  readonly sessionDir: string;
  readonly sessionFile: string;
  readonly expectedSessionId?: string;
  readonly cwd?: string;
  readonly tools?: readonly HostToolInput[];
  readonly redaction?: HostRedactionOptions;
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

/**
 * Reads an existing persisted session transcript strictly in read-only mode (no `AgentSession`,
 * no model/tool execution, no disk mutation) and returns a deep-cloned, Host-redacted active
 * message view matching `ExecutionHostSession.getMessages()`.
 */
export function readSanitizedPersistedMessages(
  options: ReadSanitizedPersistedMessagesOptions
): readonly AgentMessage[] {
  const { entries: sessionEntries } = readValidatedTranscriptEntries({
    sessionDir: options.sessionDir,
    sessionFile: options.sessionFile,
    ...(options.expectedSessionId !== undefined
      ? { expectedSessionId: options.expectedSessionId }
      : {}),
  });

  const projection = buildSessionProjection([...sessionEntries]);
  const explicitCwd = normalizeExplicitCwd(options.cwd);
  const projected = projectSystemMessageCwd(structuredClone(projection.messages), explicitCwd);

  const toolRules = new Map<string, ToolRedactionRule>();
  for (const raw of options.tools ?? []) {
    const isReg = isToolRegistration(raw);
    const toolDef = isReg ? raw.tool : raw;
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
    toolRules.set(toolDef.name, { sensitiveParams, observableArgs });
  }

  const redactorConfig = buildRedactorConfig(options.redaction, toolRules);
  const scrubValuesByCallId = new Map<string, readonly string[]>();
  const knownSensitiveValues = new Set<string>();

  if (options.redaction?.secretValues) {
    const rawSecrets =
      typeof options.redaction.secretValues === 'function'
        ? options.redaction.secretValues()
        : options.redaction.secretValues;
    for (const secret of rawSecrets) {
      if (typeof secret === 'string' && secret.length >= 3) {
        knownSensitiveValues.add(secret);
      }
    }
  }

  indexSensitiveValuesFromHistory(
    projected,
    sessionEntries,
    redactorConfig,
    scrubValuesByCallId,
    knownSensitiveValues
  );

  return sanitizeEngineMessages(
    projected,
    redactorConfig,
    scrubValuesByCallId,
    undefined,
    knownSensitiveValues
  );
}
