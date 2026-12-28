import type { HostToolDefinition, HostToolRegistration } from '@mini-butty/engine';
import { isPlainObject } from '@mini-butty/shared';
import type { Static, TSchema } from 'typebox';
import { Compile } from 'typebox/compile';

export interface ToolValidationErrorContext {
  readonly toolName: string;
  readonly rawArgs: unknown;
  readonly message: string;
  readonly path?: string;
}

export interface DefineToolConfig<TSchemaType extends TSchema, TPrepared = Static<TSchemaType>> {
  readonly name: string;
  readonly label: string;
  readonly description: string;
  readonly parameters: TSchemaType;
  readonly observableArgs?: readonly string[];
  readonly allowUndefinedInput?: boolean;
  readonly abortMessage?: string;
  readonly mapValidationError?: (context: ToolValidationErrorContext) => Error;
  readonly normalize?: (parsed: Static<TSchemaType>) => TPrepared;
  readonly execute: (
    toolCallId: string,
    params: TPrepared,
    signal: AbortSignal | undefined
  ) => ReturnType<HostToolDefinition['execute']>;
}

function formatSchemaValidationError(
  toolName: string,
  error:
    | {
        readonly keyword?: string;
        readonly schemaPath?: string;
        readonly instancePath?: string;
        readonly message?: string;
        readonly params?: Record<string, unknown>;
      }
    | undefined
): { readonly message: string; readonly path?: string } {
  if (!error) {
    return { message: `Invalid ${toolName} arguments: schema validation failed.` };
  }
  const path =
    typeof error.instancePath === 'string' && error.instancePath.length > 0
      ? error.instancePath
      : undefined;

  if (
    error.keyword === 'additionalProperties' ||
    (typeof error.schemaPath === 'string' && error.schemaPath.endsWith('/additionalProperties'))
  ) {
    const extra = Array.isArray(error.params?.additionalProperties)
      ? (error.params.additionalProperties[0] as unknown)
      : undefined;
    const extraField =
      typeof extra === 'string' ? extra : path !== undefined ? path.replace(/^\//u, '') : undefined;
    return {
      message:
        extraField !== undefined
          ? `Invalid ${toolName} arguments: unexpected field "${extraField}".`
          : `Invalid ${toolName} arguments: unexpected extra fields are forbidden.`,
      ...(path !== undefined ? { path } : {}),
    };
  }

  const detail = error.message ?? 'schema validation failed';
  return {
    message:
      path !== undefined
        ? `Invalid ${toolName} arguments at "${path}": ${detail}.`
        : `Invalid ${toolName} arguments: ${detail}.`,
    ...(path !== undefined ? { path } : {}),
  };
}

/**
 * Schema-first tool definition helper backed by TypeBox compiled runtime validation.
 * Compiles `parameters` once at registration time, wraps both `prepareArguments` and `execute`,
 * and delegates error construction to `mapValidationError` so each tool preserves its exact
 * domain error class and code.
 */
export function defineTool<TSchemaType extends TSchema, TPrepared = Static<TSchemaType>>(
  config: DefineToolConfig<TSchemaType, TPrepared>
): HostToolRegistration {
  const validator = Compile(config.parameters);
  const toError =
    config.mapValidationError ?? ((ctx: ToolValidationErrorContext) => new Error(ctx.message));

  const validate = (rawArgs: unknown): TPrepared => {
    const input = rawArgs === undefined && config.allowUndefinedInput ? {} : rawArgs;
    if (!isPlainObject(input)) {
      throw toError({
        toolName: config.name,
        rawArgs: input,
        message: `Invalid ${config.name} arguments: expected a JSON object.`,
      });
    }
    if (!validator.Check(input)) {
      let firstError:
        | {
            readonly keyword?: string;
            readonly schemaPath?: string;
            readonly instancePath?: string;
            readonly message?: string;
            readonly params?: Record<string, unknown>;
          }
        | undefined;
      for (const err of validator.Errors(input)) {
        firstError = err as typeof firstError;
        if (firstError?.keyword === 'additionalProperties') {
          break;
        }
      }
      const formatted = formatSchemaValidationError(config.name, firstError);
      throw toError({
        toolName: config.name,
        rawArgs: input,
        message: formatted.message,
        ...(formatted.path !== undefined ? { path: formatted.path } : {}),
      });
    }
    const parsed = input as Static<TSchemaType>;
    return config.normalize ? config.normalize(parsed) : (parsed as unknown as TPrepared);
  };

  const tool: HostToolDefinition = {
    name: config.name,
    label: config.label,
    description: config.description,
    parameters: config.parameters,
    prepareArguments(rawArgs: unknown) {
      return validate(rawArgs);
    },
    async execute(toolCallId, rawParams, signal) {
      if (signal?.aborted) {
        throw new Error(config.abortMessage ?? `Tool "${config.name}" aborted.`);
      }
      const validated = validate(rawParams);
      return config.execute(toolCallId, validated, signal);
    },
  };

  return {
    ...(config.observableArgs !== undefined ? { observableArgs: config.observableArgs } : {}),
    tool,
  };
}
