import type { MagpieApi } from '../index.js';
import type {
  MockGatewayContext,
  MockGatewayUsage,
  RecordedGatewayRequest,
  TextStreamOptions,
} from './mockMagpieServer.js';

/**
 * Pi SDK 1.10.0 mock-gateway test adapter.
 *
 * Centralizes Pi-specific wire routing (such as identifying Pi's native compaction
 * summarization requests) and dual-protocol OpenAI Completions / Responses mock helpers
 * so contract-layer tests assert observable behavior without hardcoding Pi prompt strings.
 */
const PI_COMPACTION_SUMMARIZER_MARKER = 'You are a context summarization assistant';

export function isPiSummarizationRequest(req: RecordedGatewayRequest): boolean {
  return JSON.stringify(req.body).includes(PI_COMPACTION_SUMMARIZER_MARKER);
}

export function getWireToolNames(req: RecordedGatewayRequest): string[] {
  return (req.body.tools ?? [])
    .map((t) => (typeof t.name === 'string' ? t.name : t.function?.name))
    .filter((name): name is string => typeof name === 'string');
}

export function getLastWireUserText(ctx: MockGatewayContext, api: MagpieApi): string {
  if (api === 'openai-responses') {
    const items = ctx.request.body.input ?? [];
    for (let i = items.length - 1; i >= 0; i -= 1) {
      if (items[i]?.role === 'user') {
        const content = items[i]?.content;
        return typeof content === 'string'
          ? content
          : Array.isArray(content)
            ? content
                .map((p) => (typeof p === 'object' && p && 'text' in p ? String(p.text) : ''))
                .join('')
            : '';
      }
    }
    return '';
  }

  const messages = ctx.request.body.messages ?? [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'user') {
      const content = messages[i]?.content;
      return typeof content === 'string'
        ? content
        : Array.isArray(content)
          ? content
              .map((p) => (typeof p === 'object' && p && 'text' in p ? String(p.text) : ''))
              .join('')
          : '';
    }
  }
  return '';
}

export function getWireToolOutputsSinceLastUser(ctx: MockGatewayContext, api: MagpieApi): string[] {
  if (api === 'openai-responses') {
    const items = ctx.request.body.input ?? [];
    let lastUserIdx = -1;
    for (let i = items.length - 1; i >= 0; i -= 1) {
      if (items[i]?.role === 'user') {
        lastUserIdx = i;
        break;
      }
    }
    return items
      .slice(lastUserIdx + 1)
      .filter((item) => item.type === 'function_call_output')
      .map((item) => (typeof item.output === 'string' ? item.output : JSON.stringify(item.output)));
  }

  const messages = ctx.request.body.messages ?? [];
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'user') {
      lastUserIdx = i;
      break;
    }
  }
  return messages
    .slice(lastUserIdx + 1)
    .filter((msg) => msg.role === 'tool')
    .map((msg) => (typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content)));
}

export async function sendWireText(
  ctx: MockGatewayContext,
  api: MagpieApi,
  chunks: readonly string[],
  options?: TextStreamOptions
): Promise<void> {
  if (api === 'openai-responses') {
    await ctx.sendResponsesTextChunks(chunks, options);
    return;
  }
  await ctx.sendTextChunks(chunks, options);
}

export async function sendWireToolCall(
  ctx: MockGatewayContext,
  api: MagpieApi,
  options: {
    readonly id: string;
    readonly name: string;
    readonly args: Record<string, unknown>;
    readonly usage?: MockGatewayUsage;
  }
): Promise<void> {
  if (api === 'openai-responses') {
    await ctx.sendResponsesToolCall({
      callId: options.id,
      name: options.name,
      argumentsJson: JSON.stringify(options.args),
      ...(options.usage ? { usage: options.usage } : {}),
    });
    return;
  }
  await ctx.sendToolCall({
    id: options.id,
    name: options.name,
    argumentsJson: JSON.stringify(options.args),
    ...(options.usage ? { usage: options.usage } : {}),
  });
}

export async function sendWireOverflowError(
  ctx: MockGatewayContext,
  api: MagpieApi
): Promise<void> {
  if (api === 'openai-responses') {
    await ctx.sendResponsesFailedEvent(
      'context_length_exceeded',
      'Your input exceeds the context window of this model.'
    );
    return;
  }
  ctx.sendJsonError(
    400,
    "This model's maximum context length is 4096 tokens. However, your messages resulted in 5000 tokens."
  );
}

/**
 * Emits a clean HTTP 200 SSE stream containing valid protocol chunk(s) and ends the HTTP response
 * normally (`res.end()`, NOT `res.destroy()` and NOT malformed JSON) without a Completions
 * `finish_reason` or Responses terminal event (`response.completed`/`response.incomplete`/`response.failed`).
 */
export async function sendWireCleanEofIncompleteStream(
  ctx: MockGatewayContext,
  api: MagpieApi,
  partialDelta: string
): Promise<void> {
  ctx.sendSseHeaders();
  if (api === 'openai-responses') {
    const responseId = `resp_eof_${ctx.request.id}`;
    const messageId = `msg_eof_${ctx.request.id}`;
    await ctx.sendSseJson(
      { type: 'response.created', response: { id: responseId, status: 'in_progress' } },
      { event: 'response.created' }
    );
    await ctx.sendSseJson(
      {
        type: 'response.output_item.added',
        output_index: 0,
        item: {
          id: messageId,
          type: 'message',
          role: 'assistant',
          status: 'in_progress',
          content: [],
        },
      },
      { event: 'response.output_item.added' }
    );
    await ctx.sendSseJson(
      {
        type: 'response.output_text.delta',
        item_id: messageId,
        output_index: 0,
        content_index: 0,
        delta: partialDelta,
      },
      { event: 'response.output_text.delta' }
    );
  } else {
    await ctx.sendSseJson({
      id: `chatcmpl-eof-${ctx.request.id}`,
      object: 'chat.completion.chunk',
      created: Math.floor(Date.now() / 1000),
      model: ctx.request.body.model ?? 'magpie-mock-model',
      choices: [
        {
          index: 0,
          delta: { role: 'assistant', content: partialDelta },
          finish_reason: null,
        },
      ],
    });
  }
  ctx.request.finishedNormally = true;
  ctx.rawResponse.end();
}
