import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

// WHATWG Fetch / Node undici blocked ports >= 1024 (can be allocated by Windows dynamic port ranges starting at 1024).
const FETCH_BAD_PORTS = new Set([
  1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669,
  6697, 10080,
]);

export interface OpenAiChatMessage {
  readonly role: string;
  readonly content?: unknown;
  readonly tool_call_id?: string;
  readonly name?: string;
  readonly tool_calls?: ReadonlyArray<{
    readonly id: string;
    readonly type: string;
    readonly function: { readonly name: string; readonly arguments: string };
  }>;
}

export interface OpenAiResponsesInputItem {
  readonly type?: string;
  readonly role?: string;
  readonly content?: unknown;
  readonly id?: string;
  readonly call_id?: string;
  readonly name?: string;
  readonly arguments?: string;
  readonly output?: unknown;
}

export interface OpenAiChatCompletionBody {
  readonly model?: string;
  readonly stream?: boolean;
  readonly messages?: readonly OpenAiChatMessage[];
  readonly input?: readonly OpenAiResponsesInputItem[];
  readonly tools?: ReadonlyArray<{
    readonly type: string;
    readonly name?: string;
    readonly function?: { readonly name: string };
  }>;
  readonly prompt_cache_key?: string;
  readonly max_tokens?: number;
  readonly max_output_tokens?: number;
  readonly store?: boolean;
  readonly [key: string]: unknown;
}

export interface RecordedGatewayRequest {
  readonly id: number;
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly body: OpenAiChatCompletionBody;
  readonly authorization: string | undefined;
  readonly sessionHeader: string | undefined;
  readonly clientRequestId: string | undefined;
  readonly sessionAffinity: string | undefined;
  readonly promptCacheKey: string | undefined;
  aborted: boolean;
  finishedNormally: boolean;
  readonly closed: Promise<{ readonly aborted: boolean }>;
}

export interface MockGatewayUsage {
  readonly prompt_tokens: number;
  readonly completion_tokens: number;
  readonly total_tokens: number;
  readonly cached_tokens?: number;
  readonly cache_write_tokens?: number;
  readonly prompt_cache_hit_tokens?: number;
  readonly top_level_cached_tokens?: number;
  readonly reasoning_tokens?: number;
}

export interface TextStreamOptions {
  readonly delayMs?: number;
  /** Split raw UTF-8 buffers mid-character to test multi-byte Chinese SSE decoding. */
  readonly splitUtf8Bytes?: boolean;
  readonly lineEnding?: '\n' | '\r\n';
  readonly includeKeepAliveComments?: boolean;
  readonly usage?: MockGatewayUsage;
  /** Optional terminal finish reason (`'stop'` default, or `'length'` to simulate truncation). */
  readonly finishReason?: 'stop' | 'length';
  /** Optional deterministic hook invoked right before writing chunk `index`. */
  readonly onBeforeChunk?: (index: number) => Promise<void> | void;
  /** Optional deterministic hook invoked right after writing chunk `index`. */
  readonly onAfterChunk?: (index: number) => Promise<void> | void;
}

export interface ToolCallStreamOptions {
  readonly id: string;
  readonly name: string;
  readonly argumentsJson: string;
  readonly splitArguments?: boolean;
  readonly delayMs?: number;
  readonly usage?: MockGatewayUsage;
  readonly onBeforePart?: (index: number) => Promise<void> | void;
  readonly onAfterPart?: (index: number) => Promise<void> | void;
}

export interface ResponsesToolCallStreamOptions {
  readonly callId: string;
  readonly itemId?: string;
  readonly name: string;
  readonly argumentsJson: string;
  readonly splitArguments?: boolean;
  readonly delayMs?: number;
  readonly usage?: MockGatewayUsage;
  readonly onBeforePart?: (index: number) => Promise<void> | void;
  readonly onAfterPart?: (index: number) => Promise<void> | void;
}

export interface MockGatewayContext {
  readonly request: RecordedGatewayRequest;
  readonly rawRequest: IncomingMessage;
  readonly rawResponse: ServerResponse;
  isAborted(): boolean;
  wait(ms: number): Promise<boolean>;
  /**
   * Waits until the client aborts/closes this HTTP request, or until `maxWaitMs` elapses.
   * Returns `true` if aborted, `false` if the anti-hang timeout expired first.
   */
  waitUntilAborted(maxWaitMs?: number): Promise<boolean>;
  sendSseHeaders(): void;
  writeRaw(chunk: string | Buffer): Promise<void>;
  sendSseJson(
    payload: unknown,
    options?: {
      readonly event?: string;
      readonly lineEnding?: '\n' | '\r\n';
      readonly prefixComment?: string;
      readonly splitUtf8Bytes?: boolean;
    }
  ): Promise<void>;
  sendDone(lineEnding?: '\n' | '\r\n'): Promise<void>;
  sendTextChunks(chunks: readonly string[], options?: TextStreamOptions): Promise<void>;
  sendToolCall(options: ToolCallStreamOptions): Promise<void>;
  sendResponsesTextChunks(chunks: readonly string[], options?: TextStreamOptions): Promise<void>;
  sendResponsesToolCall(options: ResponsesToolCallStreamOptions): Promise<void>;
  sendResponsesFailedEvent(code: string, message: string): Promise<void>;
  sendJsonError(statusCode: number, message: string): void;
}

export type MockGatewayHandler = (ctx: MockGatewayContext) => Promise<void> | void;

export interface MockMagpieServer {
  readonly baseUrl: string;
  readonly requests: readonly RecordedGatewayRequest[];
  clearRequests(): void;
  close(): Promise<void>;
}

function readRequestBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer | string) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function normalizeHeaders(req: IncomingMessage): Record<string, string | undefined> {
  const normalized: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(req.headers)) {
    normalized[key.toLowerCase()] = Array.isArray(value) ? value.join(', ') : value;
  }
  return normalized;
}

function formatCompletionsUsage(usage: MockGatewayUsage) {
  const promptTokensDetails =
    usage.cached_tokens !== undefined || usage.cache_write_tokens !== undefined
      ? {
          ...(usage.cached_tokens !== undefined ? { cached_tokens: usage.cached_tokens } : {}),
          ...(usage.cache_write_tokens !== undefined
            ? { cache_write_tokens: usage.cache_write_tokens }
            : {}),
        }
      : undefined;
  return {
    prompt_tokens: usage.prompt_tokens,
    completion_tokens: usage.completion_tokens,
    total_tokens: usage.total_tokens,
    ...(promptTokensDetails !== undefined ? { prompt_tokens_details: promptTokensDetails } : {}),
    ...(usage.prompt_cache_hit_tokens !== undefined
      ? { prompt_cache_hit_tokens: usage.prompt_cache_hit_tokens }
      : {}),
    ...(usage.top_level_cached_tokens !== undefined
      ? { cached_tokens: usage.top_level_cached_tokens }
      : {}),
    ...(usage.reasoning_tokens !== undefined
      ? { completion_tokens_details: { reasoning_tokens: usage.reasoning_tokens } }
      : {}),
  };
}

function formatResponsesUsage(usage: MockGatewayUsage) {
  const inputTokensDetails =
    usage.cached_tokens !== undefined || usage.cache_write_tokens !== undefined
      ? {
          ...(usage.cached_tokens !== undefined ? { cached_tokens: usage.cached_tokens } : {}),
          ...(usage.cache_write_tokens !== undefined
            ? { cache_write_tokens: usage.cache_write_tokens }
            : {}),
        }
      : undefined;
  return {
    input_tokens: usage.prompt_tokens,
    output_tokens: usage.completion_tokens,
    total_tokens: usage.total_tokens,
    ...(inputTokensDetails !== undefined ? { input_tokens_details: inputTokensDetails } : {}),
    ...(usage.reasoning_tokens !== undefined
      ? { output_tokens_details: { reasoning_tokens: usage.reasoning_tokens } }
      : {}),
  };
}

function writeBuffer(res: ServerResponse, data: string | Buffer): Promise<void> {
  return new Promise((resolve) => {
    if (res.destroyed || res.writableEnded) {
      resolve();
      return;
    }
    res.write(data, () => resolve());
  });
}

/**
 * Real local HTTP/1.1 SSE server implementing OpenAI-compatible `/v1/chat/completions`
 * for full-path offline verification of the official Pi SDK without mocking the SDK.
 */
export async function startMockMagpieServer(
  handler: MockGatewayHandler
): Promise<MockMagpieServer> {
  const requests: RecordedGatewayRequest[] = [];
  let nextRequestId = 0;

  const server: Server = createServer(async (req, res) => {
    const requestId = ++nextRequestId;
    const headers = normalizeHeaders(req);
    let rawBody = '';
    try {
      rawBody = await readRequestBody(req);
    } catch {
      if (!res.headersSent) {
        res.writeHead(400, { 'content-type': 'application/json' });
      }
      res.end(JSON.stringify({ error: { message: 'Failed to read request body' } }));
      return;
    }

    let body: OpenAiChatCompletionBody = {};
    if (rawBody.trim().length > 0) {
      try {
        body = JSON.parse(rawBody) as OpenAiChatCompletionBody;
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Invalid JSON request body' } }));
        return;
      }
    }

    let resolveClosed!: (value: { readonly aborted: boolean }) => void;
    const closed = new Promise<{ readonly aborted: boolean }>((resolve) => {
      resolveClosed = resolve;
    });

    const recorded: RecordedGatewayRequest = {
      id: requestId,
      method: req.method ?? 'GET',
      url: req.url ?? '/',
      headers,
      body,
      authorization: headers.authorization,
      sessionHeader: headers.session_id ?? headers['session-id'],
      clientRequestId: headers['x-client-request-id'],
      sessionAffinity: headers['x-session-affinity'],
      promptCacheKey: typeof body.prompt_cache_key === 'string' ? body.prompt_cache_key : undefined,
      aborted: false,
      finishedNormally: false,
      closed,
    };
    requests.push(recorded);

    const abortListeners = new Set<() => void>();
    const markClosed = () => {
      if (!recorded.finishedNormally) {
        recorded.aborted = true;
        for (const listener of abortListeners) {
          listener();
        }
        abortListeners.clear();
      }
      resolveClosed({ aborted: recorded.aborted });
    };

    req.on('aborted', markClosed);
    res.on('close', markClosed);

    const ctx: MockGatewayContext = {
      request: recorded,
      rawRequest: req,
      rawResponse: res,
      isAborted(): boolean {
        return recorded.aborted || res.destroyed;
      },
      wait(ms: number): Promise<boolean> {
        if (recorded.aborted || res.destroyed) {
          return Promise.resolve(false);
        }
        return new Promise((resolve) => {
          const onAbort = () => {
            clearTimeout(timer);
            resolve(false);
          };
          const timer = setTimeout(() => {
            abortListeners.delete(onAbort);
            resolve(!recorded.aborted && !res.destroyed);
          }, ms);
          timer.unref();
          abortListeners.add(onAbort);
        });
      },
      waitUntilAborted(maxWaitMs = 10_000): Promise<boolean> {
        if (recorded.aborted || res.destroyed) {
          return Promise.resolve(true);
        }
        return new Promise((resolve) => {
          const onAbort = () => {
            clearTimeout(timer);
            resolve(true);
          };
          const timer = setTimeout(() => {
            abortListeners.delete(onAbort);
            resolve(recorded.aborted || res.destroyed);
          }, maxWaitMs);
          timer.unref();
          abortListeners.add(onAbort);
        });
      },
      sendSseHeaders(): void {
        if (!res.headersSent) {
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache',
            connection: 'keep-alive',
          });
          res.flushHeaders();
        }
      },
      async writeRaw(chunk: string | Buffer): Promise<void> {
        await writeBuffer(res, chunk);
      },
      async sendSseJson(payload, options): Promise<void> {
        const eol = options?.lineEnding ?? '\n';
        const prefix = options?.prefixComment ? `: ${options.prefixComment}${eol}` : '';
        const eventLine = options?.event ? `event: ${options.event}${eol}` : '';
        const frame = `${prefix}${eventLine}data: ${JSON.stringify(payload)}${eol}${eol}`;
        if (options?.splitUtf8Bytes) {
          const raw = Buffer.from(frame, 'utf8');
          // Split across odd byte lengths (2 bytes) so 3-byte Chinese UTF-8 codepoints span chunks.
          for (let offset = 0; offset < raw.length; offset += 2) {
            if (ctx.isAborted()) {
              return;
            }
            await writeBuffer(res, raw.subarray(offset, offset + 2));
          }
          return;
        }
        await writeBuffer(res, frame);
      },
      async sendDone(lineEnding = '\n'): Promise<void> {
        if (ctx.isAborted()) {
          return;
        }
        await writeBuffer(res, `data: [DONE]${lineEnding}${lineEnding}`);
      },
      async sendTextChunks(chunks, options): Promise<void> {
        ctx.sendSseHeaders();
        const model = body.model ?? 'magpie-mock-model';
        const completionId = `chatcmpl-mock-${requestId}`;
        const created = Math.floor(Date.now() / 1000);
        const eol = options?.lineEnding ?? '\n';

        for (let index = 0; index < chunks.length; index += 1) {
          if (ctx.isAborted()) {
            return;
          }
          if (options?.onBeforeChunk) {
            await options.onBeforeChunk(index);
            if (ctx.isAborted()) {
              return;
            }
          }
          if (options?.delayMs && options.delayMs > 0) {
            const ok = await ctx.wait(options.delayMs);
            if (!ok) {
              return;
            }
          }
          const delta: Record<string, unknown> = { content: chunks[index] };
          if (index === 0) {
            delta.role = 'assistant';
          }
          await ctx.sendSseJson(
            {
              id: completionId,
              object: 'chat.completion.chunk',
              created,
              model,
              choices: [{ index: 0, delta, finish_reason: null }],
            },
            {
              lineEnding: eol,
              ...(options?.includeKeepAliveComments
                ? { prefixComment: `keep-alive-${index}` }
                : {}),
              ...(options?.splitUtf8Bytes ? { splitUtf8Bytes: true } : {}),
            }
          );
          if (options?.onAfterChunk) {
            await options.onAfterChunk(index);
          }
        }

        if (ctx.isAborted()) {
          return;
        }
        await ctx.sendSseJson(
          {
            id: completionId,
            object: 'chat.completion.chunk',
            created,
            model,
            choices: [{ index: 0, delta: {}, finish_reason: options?.finishReason ?? 'stop' }],
            ...(options?.usage ? { usage: formatCompletionsUsage(options.usage) } : {}),
          },
          { lineEnding: eol }
        );
        await ctx.sendDone(eol);
        recorded.finishedNormally = true;
        res.end();
      },
      async sendToolCall(options): Promise<void> {
        ctx.sendSseHeaders();
        const model = body.model ?? 'magpie-mock-model';
        const completionId = `chatcmpl-tool-${requestId}`;
        const created = Math.floor(Date.now() / 1000);

        const argParts = options.splitArguments
          ? [
              options.argumentsJson.slice(0, Math.ceil(options.argumentsJson.length / 2)),
              options.argumentsJson.slice(Math.ceil(options.argumentsJson.length / 2)),
            ]
          : [options.argumentsJson];

        for (let i = 0; i < argParts.length; i += 1) {
          if (ctx.isAborted()) {
            return;
          }
          if (options.onBeforePart) {
            await options.onBeforePart(i);
            if (ctx.isAborted()) {
              return;
            }
          }
          if (options.delayMs && options.delayMs > 0) {
            const ok = await ctx.wait(options.delayMs);
            if (!ok) {
              return;
            }
          }
          const toolCallDelta =
            i === 0
              ? {
                  index: 0,
                  id: options.id,
                  type: 'function',
                  function: { name: options.name, arguments: argParts[i] },
                }
              : {
                  index: 0,
                  function: { arguments: argParts[i] },
                };

          await ctx.sendSseJson({
            id: completionId,
            object: 'chat.completion.chunk',
            created,
            model,
            choices: [
              {
                index: 0,
                delta:
                  i === 0
                    ? { role: 'assistant', content: null, tool_calls: [toolCallDelta] }
                    : { tool_calls: [toolCallDelta] },
                finish_reason: null,
              },
            ],
          });
          if (options.onAfterPart) {
            await options.onAfterPart(i);
          }
        }

        if (ctx.isAborted()) {
          return;
        }
        await ctx.sendSseJson({
          id: completionId,
          object: 'chat.completion.chunk',
          created,
          model,
          choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
          ...(options.usage ? { usage: formatCompletionsUsage(options.usage) } : {}),
        });
        await ctx.sendDone();
        recorded.finishedNormally = true;
        res.end();
      },
      async sendResponsesTextChunks(chunks, options): Promise<void> {
        ctx.sendSseHeaders();
        const responseId = `resp_mock_${requestId}`;
        const messageId = `msg_mock_${requestId}`;
        const eol = options?.lineEnding ?? '\n';

        await ctx.sendSseJson(
          { type: 'response.created', response: { id: responseId, status: 'in_progress' } },
          { event: 'response.created', lineEnding: eol }
        );

        const fullText = chunks.join('');
        const output: unknown[] = [];

        if (chunks.length > 0) {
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
            { event: 'response.output_item.added', lineEnding: eol }
          );

          for (let index = 0; index < chunks.length; index += 1) {
            if (ctx.isAborted()) {
              return;
            }
            if (options?.onBeforeChunk) {
              await options.onBeforeChunk(index);
              if (ctx.isAborted()) {
                return;
              }
            }
            if (options?.delayMs && options.delayMs > 0) {
              const ok = await ctx.wait(options.delayMs);
              if (!ok) {
                return;
              }
            }
            await ctx.sendSseJson(
              {
                type: 'response.output_text.delta',
                item_id: messageId,
                output_index: 0,
                content_index: 0,
                delta: chunks[index],
              },
              {
                event: 'response.output_text.delta',
                lineEnding: eol,
                ...(options?.includeKeepAliveComments
                  ? { prefixComment: `keep-alive-${index}` }
                  : {}),
                ...(options?.splitUtf8Bytes ? { splitUtf8Bytes: true } : {}),
              }
            );
            if (options?.onAfterChunk) {
              await options.onAfterChunk(index);
            }
          }

          if (ctx.isAborted()) {
            return;
          }

          const doneItem = {
            id: messageId,
            type: 'message',
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text: fullText, annotations: [] }],
          };
          output.push(doneItem);
          await ctx.sendSseJson(
            {
              type: 'response.output_item.done',
              output_index: 0,
              item: doneItem,
            },
            { event: 'response.output_item.done', lineEnding: eol }
          );
        }

        if (ctx.isAborted()) {
          return;
        }

        const isLength = options?.finishReason === 'length';
        await ctx.sendSseJson(
          {
            type: isLength ? 'response.incomplete' : 'response.completed',
            response: {
              id: responseId,
              status: isLength ? 'incomplete' : 'completed',
              ...(isLength ? { incomplete_details: { reason: 'max_output_tokens' } } : {}),
              output,
              ...(options?.usage ? { usage: formatResponsesUsage(options.usage) } : {}),
            },
          },
          { event: isLength ? 'response.incomplete' : 'response.completed', lineEnding: eol }
        );
        recorded.finishedNormally = true;
        res.end();
      },
      async sendResponsesToolCall(options): Promise<void> {
        ctx.sendSseHeaders();
        const responseId = `resp_tool_${requestId}`;
        const itemId = options.itemId ?? `fc_mock_${requestId}`;

        await ctx.sendSseJson(
          { type: 'response.created', response: { id: responseId, status: 'in_progress' } },
          { event: 'response.created' }
        );
        await ctx.sendSseJson(
          {
            type: 'response.output_item.added',
            output_index: 0,
            item: {
              id: itemId,
              type: 'function_call',
              call_id: options.callId,
              name: options.name,
              arguments: '',
              status: 'in_progress',
            },
          },
          { event: 'response.output_item.added' }
        );

        const argParts = options.splitArguments
          ? [
              options.argumentsJson.slice(0, Math.ceil(options.argumentsJson.length / 2)),
              options.argumentsJson.slice(Math.ceil(options.argumentsJson.length / 2)),
            ]
          : [options.argumentsJson];

        for (let i = 0; i < argParts.length; i += 1) {
          const part = argParts[i];
          if (ctx.isAborted()) {
            return;
          }
          if (options.onBeforePart) {
            await options.onBeforePart(i);
            if (ctx.isAborted()) {
              return;
            }
          }
          if (options.delayMs && options.delayMs > 0) {
            const ok = await ctx.wait(options.delayMs);
            if (!ok) {
              return;
            }
          }
          await ctx.sendSseJson(
            {
              type: 'response.function_call_arguments.delta',
              item_id: itemId,
              output_index: 0,
              delta: part,
            },
            { event: 'response.function_call_arguments.delta' }
          );
          if (options.onAfterPart) {
            await options.onAfterPart(i);
          }
        }

        if (ctx.isAborted()) {
          return;
        }
        await ctx.sendSseJson(
          {
            type: 'response.function_call_arguments.done',
            item_id: itemId,
            output_index: 0,
            arguments: options.argumentsJson,
          },
          { event: 'response.function_call_arguments.done' }
        );
        const doneItem = {
          id: itemId,
          type: 'function_call',
          call_id: options.callId,
          name: options.name,
          arguments: options.argumentsJson,
          status: 'completed',
        };
        await ctx.sendSseJson(
          {
            type: 'response.output_item.done',
            output_index: 0,
            item: doneItem,
          },
          { event: 'response.output_item.done' }
        );
        await ctx.sendSseJson(
          {
            type: 'response.completed',
            response: {
              id: responseId,
              status: 'completed',
              output: [doneItem],
              ...(options.usage ? { usage: formatResponsesUsage(options.usage) } : {}),
            },
          },
          { event: 'response.completed' }
        );
        recorded.finishedNormally = true;
        res.end();
      },
      async sendResponsesFailedEvent(code, message): Promise<void> {
        ctx.sendSseHeaders();
        const responseId = `resp_fail_${requestId}`;
        await ctx.sendSseJson(
          { type: 'response.created', response: { id: responseId, status: 'in_progress' } },
          { event: 'response.created' }
        );
        await ctx.sendSseJson(
          {
            type: 'response.failed',
            response: {
              id: responseId,
              status: 'failed',
              error: { code, message },
            },
          },
          { event: 'response.failed' }
        );
        recorded.finishedNormally = true;
        res.end();
      },
      sendJsonError(statusCode, message): void {
        if (!res.headersSent) {
          res.writeHead(statusCode, { 'content-type': 'application/json; charset=utf-8' });
        }
        recorded.finishedNormally = true;
        res.end(
          JSON.stringify({
            error: {
              message,
              type: 'mock_gateway_error',
              code: statusCode,
            },
          })
        );
      },
    };

    try {
      await handler(ctx);
      if (!res.writableEnded && !res.destroyed) {
        recorded.finishedNormally = true;
        res.end();
      }
    } catch (error) {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' });
      }
      if (!res.writableEnded && !res.destroyed) {
        recorded.finishedNormally = true;
        res.end(
          JSON.stringify({
            error: { message: error instanceof Error ? error.message : String(error) },
          })
        );
      }
    }
  });

  let boundPort = 0;
  for (let attempt = 0; attempt < 32; attempt += 1) {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    const port = (server.address() as AddressInfo).port;
    if (port >= 1024 && !FETCH_BAD_PORTS.has(port)) {
      boundPort = port;
      break;
    }
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
  if (boundPort === 0) {
    throw new Error('Failed to bind mock Magpie server to a Fetch-safe ephemeral port.');
  }

  const baseUrl = `http://127.0.0.1:${boundPort}/v1`;

  return {
    baseUrl,
    requests,
    clearRequests(): void {
      requests.length = 0;
    },
    close(): Promise<void> {
      return new Promise((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}
