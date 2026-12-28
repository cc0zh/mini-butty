import { Type } from 'typebox';
import { describe, expect, it } from 'vitest';
import { defineTool } from './defineTool.js';
import { createGoalDeclarationTools } from './goalTools.js';

class CustomToolError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

describe('[Phase 1] defineTool compiled TypeBox validation', () => {
  it('validates parameters, rejects unknown keys, and preserves custom error classes via mapValidationError', async () => {
    const Schema = Type.Object(
      {
        title: Type.String({ minLength: 1, maxLength: 64 }),
        count: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })),
      },
      { additionalProperties: false }
    );

    const reg = defineTool({
      name: 'demo_tool',
      label: 'Demo Tool',
      description: 'Demo schema-first tool',
      observableArgs: ['title'],
      parameters: Schema,
      mapValidationError: (ctx) => new CustomToolError('DEMO_INVALID', ctx.message),
      normalize: (parsed) => ({
        title: parsed.title.trim(),
        count: parsed.count ?? 1,
      }),
      async execute(_id, params) {
        return {
          content: [{ type: 'text', text: `${params.title}:${params.count}` }],
          details: params,
        };
      },
    });

    expect(reg.observableArgs).toEqual(['title']);
    expect(reg.tool.prepareArguments?.({ title: '  hello  ' })).toEqual({
      title: 'hello',
      count: 1,
    });

    const result = await reg.tool.execute(
      'tc-1',
      { title: 'world', count: 3 },
      undefined,
      undefined,
      undefined as never
    );
    expect(result.content).toEqual([{ type: 'text', text: 'world:3' }]);

    expect(() => reg.tool.prepareArguments?.({ title: 'ok', extraField: true })).toThrow(
      CustomToolError
    );
    try {
      reg.tool.prepareArguments?.({ title: 'ok', extraField: true });
    } catch (err) {
      expect(err).toBeInstanceOf(CustomToolError);
      expect((err as CustomToolError).code).toBe('DEMO_INVALID');
      expect((err as Error).message).toContain('extraField');
    }

    await expect(
      reg.tool.execute('tc-2', null, undefined, undefined, undefined as never)
    ).rejects.toMatchObject({
      code: 'DEMO_INVALID',
    });
    await expect(
      reg.tool.execute('tc-3', { title: '' }, undefined, undefined, undefined as never)
    ).rejects.toMatchObject({
      code: 'DEMO_INVALID',
    });
  });

  it('supports allowUndefinedInput when explicitly enabled and rejects undefined otherwise', async () => {
    const EmptyOptionalSchema = Type.Object(
      {
        limit: Type.Optional(Type.Integer({ minimum: 1 })),
      },
      { additionalProperties: false }
    );

    const strictReg = defineTool({
      name: 'strict_list',
      label: 'Strict List',
      description: 'Rejects undefined',
      parameters: EmptyOptionalSchema,
      async execute(_id, params) {
        return { content: [{ type: 'text', text: JSON.stringify(params) }], details: params };
      },
    });

    const lenientReg = defineTool({
      name: 'lenient_list',
      label: 'Lenient List',
      description: 'Allows undefined',
      allowUndefinedInput: true,
      parameters: EmptyOptionalSchema,
      async execute(_id, params) {
        return { content: [{ type: 'text', text: JSON.stringify(params) }], details: params };
      },
    });

    expect(() => strictReg.tool.prepareArguments?.(undefined)).toThrow(/expected a JSON object/);
    expect(lenientReg.tool.prepareArguments?.(undefined)).toEqual({});
    const res = await lenientReg.tool.execute(
      'tc-u',
      undefined,
      undefined,
      undefined,
      undefined as never
    );
    expect(res.content[0]).toEqual({ type: 'text', text: '{}' });
  });

  it('honors AbortSignal before execution', async () => {
    const controller = new AbortController();
    controller.abort();
    const reg = defineTool({
      name: 'abort_demo',
      label: 'Abort Demo',
      description: 'Abort test',
      abortMessage: 'custom abort message',
      parameters: Type.Object({}, { additionalProperties: false }),
      async execute() {
        return { content: [{ type: 'text', text: 'never' }], details: {} };
      },
    });
    await expect(
      reg.tool.execute('tc-abort', {}, controller.signal, undefined, undefined as never)
    ).rejects.toThrow('custom abort message');
  });

  it('validates goal_* declaration tools with TypeBox and rejects unknown keys', () => {
    const tools = createGoalDeclarationTools({
      enabledTools: new Set(['goal_complete', 'goal_blocked', 'goal_wait']),
      sink: {
        onDeclare: () => true,
      },
    });

    const goalComplete = tools.find((t) => t.tool.name === 'goal_complete');
    const goalBlocked = tools.find((t) => t.tool.name === 'goal_blocked');
    const goalWait = tools.find((t) => t.tool.name === 'goal_wait');
    expect(goalComplete).toBeDefined();
    expect(goalBlocked).toBeDefined();
    expect(goalWait).toBeDefined();

    expect(() => goalComplete?.tool.prepareArguments?.({ summary: 'done', unexpected: 1 })).toThrow(
      /unexpected/
    );
    expect(() => goalBlocked?.tool.prepareArguments?.({ reason: 'stuck', unexpected: 1 })).toThrow(
      /unexpected/
    );
    expect(() => goalWait?.tool.prepareArguments?.({ reason: 'waiting', unexpected: 1 })).toThrow(
      /unexpected/
    );
  });
});
