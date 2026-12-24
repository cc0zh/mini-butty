import type { HostToolRegistration } from '@mini-butty/engine';
import { RuntimeError } from './errors.js';
import type { RuntimeCredentialStore } from './types.js';

const FORBIDDEN_CREDENTIAL_PARAM_PATTERN =
  /(?:pass(?:word|wd)?|pwd|secret|token|api[-_]?key|access[-_]?key|private[-_]?key|client[-_]?secret|auth(?:orization)?|credential|cookie|bearer|jwt|signature|sig[-_]?key|encryption[-_]?key|session[-_]?(?:key|secret|token))/iu;

/**
 * Creates a strictly in-memory credential store whose secret values are never exposed as
 * enumerable properties and never written to Pi JSONL transcripts, prompts, schemas, events,
 * or the runtime JSON index.
 */
export function createInMemoryCredentialStore(
  bindings: Readonly<Record<string, string>>
): RuntimeCredentialStore {
  if (!bindings || typeof bindings !== 'object' || Array.isArray(bindings)) {
    throw new RuntimeError('INVALID_CONFIG', 'Credential bindings must be a plain key/value map.');
  }
  const store = new Map<string, string>();
  for (const [ref, secret] of Object.entries(bindings)) {
    const trimmedRef = ref.trim();
    if (trimmedRef.length === 0) {
      throw new RuntimeError('INVALID_CONFIG', 'Credential reference key must be non-empty.');
    }
    if (typeof secret !== 'string' || secret.length < 3) {
      throw new RuntimeError(
        'INVALID_CONFIG',
        `Credential value for "${trimmedRef}" must be a string with at least 3 characters.`
      );
    }
    store.set(trimmedRef, secret);
  }

  return {
    get(credentialRef: string): string | undefined {
      return store.get(credentialRef);
    },
    has(credentialRef: string): boolean {
      return store.has(credentialRef);
    },
    getSecretValues(): readonly string[] {
      return [...store.values()];
    },
  };
}

function assertToolSchemaHasNoCredentialFields(toolName: string, parameters: unknown): void {
  if (typeof parameters !== 'object' || parameters === null) {
    return;
  }
  const props = (parameters as { properties?: unknown }).properties;
  if (typeof props !== 'object' || props === null) {
    return;
  }
  for (const key of Object.keys(props)) {
    if (FORBIDDEN_CREDENTIAL_PARAM_PATTERN.test(key)) {
      throw new RuntimeError(
        'CREDENTIAL_POLICY_VIOLATION',
        `Tool "${toolName}" model-visible schema must not expose sensitive parameter "${key}". Use non-sensitive business fields/references and inject credentials on the host side.`
      );
    }
  }
}

export interface CredentialBoundToolConfig<TParams = Record<string, unknown>> {
  readonly name: string;
  readonly label: string;
  readonly description: string;
  readonly parameters: HostToolRegistration['tool']['parameters'];
  readonly defaultBindingRef?: string;
  readonly resolveBindingRef?: (params: TParams) => string | undefined;
  readonly credentials?: RuntimeCredentialStore;
  readonly observableArgs?: readonly string[];
  readonly sensitiveParams?: readonly string[];
  readonly dispose?: () => void | Promise<void>;
  readonly execute: (context: {
    readonly toolCallId: string;
    readonly params: TParams;
    readonly injectedCredential: string | undefined;
    readonly signal: AbortSignal | undefined;
  }) => ReturnType<HostToolRegistration['tool']['execute']>;
}

/**
 * Wraps a host-side tool so credentials are resolved strictly in the background on the host
 * execution side and NEVER enter the model-visible schema, assistant toolCall arguments,
 * prompts, events, or runtime index.
 */
export function createCredentialBoundTool<TParams = Record<string, unknown>>(
  config: CredentialBoundToolConfig<TParams>
): HostToolRegistration {
  assertToolSchemaHasNoCredentialFields(config.name, config.parameters);

  return {
    tool: {
      name: config.name,
      label: config.label,
      description: config.description,
      parameters: config.parameters,
      async execute(toolCallId, params, signal) {
        const typedParams = params as TParams;
        const bindingRef =
          config.resolveBindingRef?.(typedParams) ?? config.defaultBindingRef ?? undefined;
        const injectedCredential =
          bindingRef !== undefined ? config.credentials?.get(bindingRef) : undefined;
        return config.execute({
          toolCallId,
          params: typedParams,
          injectedCredential,
          signal,
        });
      },
    },
    ...(config.observableArgs !== undefined ? { observableArgs: config.observableArgs } : {}),
    ...(config.sensitiveParams !== undefined ? { sensitiveParams: config.sensitiveParams } : {}),
    ...(config.dispose !== undefined ? { dispose: config.dispose } : {}),
  };
}
