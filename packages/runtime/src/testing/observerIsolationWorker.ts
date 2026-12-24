import {
  createDeferred,
  flushAsyncQueues,
  getLastWireUserText,
  isPiSummarizationRequest,
  sendWireText,
  startMockMagpieServer,
} from '@mini-butty/engine/testing';
import { createSessionRuntime } from '../index.js';

interface ObserverWorkerPayload {
  readonly mode: 'message-async-reject' | 'compact-async-reject';
  readonly dataDir: string;
  readonly projectId: string;
  readonly workspace: string;
  readonly sessionId: string;
}

async function main(): Promise<void> {
  const rawPayload = process.argv[2];
  if (!rawPayload) {
    throw new Error('Missing worker JSON payload argument.');
  }
  const payload = JSON.parse(rawPayload) as ObserverWorkerPayload;

  const server = await startMockMagpieServer(async (ctx) => {
    if (isPiSummarizationRequest(ctx.request)) {
      await sendWireText(ctx, 'openai-completions', ['compacted summary ok']);
      return;
    }
    const userText = getLastWireUserText(ctx, 'openai-completions');
    await sendWireText(ctx, 'openai-completions', [`reply:${userText}`]);
  });

  const runtime = await createSessionRuntime({ dataDir: payload.dataDir });
  const session = await runtime.createSession({
    sessionId: payload.sessionId,
    project: { projectId: payload.projectId, workspace: payload.workspace },
    magpie: {
      baseUrl: server.baseUrl,
      api: 'openai-completions',
      modelId: 'mock-model',
      apiKey: 'mock-observer-key',
    },
    compaction: { enabled: false, keepRecentTokens: 1, reserveTokens: 1 },
  });

  try {
    if (payload.mode === 'message-async-reject') {
      const sendEvents: string[] = [];
      let sendRejections = 0;
      const sendRes = await session.send('msg-async-reject', {
        onEvent: async (ev) => {
          sendEvents.push(ev.type);
          await Promise.resolve();
          sendRejections += 1;
          throw new Error(`observer-send-async-boom:${ev.type}`);
        },
      });
      await flushAsyncQueues();
      if (!sendRes.executed || sendRes.text !== 'reply:msg-async-reject') {
        throw new Error(`Unexpected sendRes: ${JSON.stringify(sendRes)}`);
      }
      if (!sendEvents.includes('text_delta') || sendRejections < 1) {
        throw new Error(
          `Expected send events & async rejections, got events=${sendEvents.join(',')} rejections=${sendRejections}`
        );
      }

      const deliverEvents: string[] = [];
      let deliverRejections = 0;
      const receipt = await session.deliver('deliver-async-reject', {
        deliveryId: 'subproc-deliv-async',
        onEvent: async (ev) => {
          deliverEvents.push(ev.type);
          await Promise.resolve();
          deliverRejections += 1;
          throw new Error(`observer-deliver-async-boom:${ev.type}`);
        },
      });
      const deliverRes = await receipt.result;
      await flushAsyncQueues();
      if (!deliverRes.executed || deliverRes.text !== 'reply:deliver-async-reject') {
        throw new Error(`Unexpected deliverRes: ${JSON.stringify(deliverRes)}`);
      }
      if (!deliverEvents.includes('text_delta') || deliverRejections < 1) {
        throw new Error(
          `Expected deliver events & async rejections, got events=${deliverEvents.join(',')} rejections=${deliverRejections}`
        );
      }

      // Verify execution does NOT await slow/pending observer
      const delayedRelease = createDeferred<void>();
      let observerSettledBeforeSendReturned = false;
      const nonBlockingRes = await session.send('non-blocking-msg', {
        onEvent: async (ev) => {
          if (ev.type === 'text_delta') {
            await delayedRelease.promise;
            observerSettledBeforeSendReturned = true;
          }
        },
      });
      const nonBlocking = !observerSettledBeforeSendReturned && nonBlockingRes.executed;
      delayedRelease.resolve();
      await flushAsyncQueues();
      if (!nonBlocking) {
        throw new Error('Expected send() not to wait on pending async observer.');
      }

      const reuseRes = await session.send('post-observer-reuse');
      if (!reuseRes.executed || reuseRes.text !== 'reply:post-observer-reuse') {
        throw new Error(`Unexpected reuseRes: ${JSON.stringify(reuseRes)}`);
      }

      await runtime.close();
      await server.close();
      process.stdout.write(
        `OBSERVER_WORKER_DONE:${JSON.stringify({
          mode: payload.mode,
          sendEventsCount: sendEvents.length,
          sendRejections,
          deliverEventsCount: deliverEvents.length,
          deliverRejections,
          nonBlocking,
          reused: true,
        })}\n`
      );
      return;
    }

    // compact-async-reject: seed two turns so manual compaction has prior history to summarize
    await session.send('seed-turn-1-for-compaction-history');
    await session.send('seed-turn-2-for-compaction-history');

    const compactEvents: string[] = [];
    let compactRejections = 0;
    const compactRes = await session.compact({
      onEvent: async (ev) => {
        compactEvents.push(ev.type);
        await Promise.resolve();
        compactRejections += 1;
        throw new Error(`observer-compact-async-boom:${ev.type}`);
      },
    });
    await flushAsyncQueues();

    if (compactRes.outcome !== 'completed' || !compactRes.settled || !compactRes.compacted) {
      throw new Error(`Unexpected compactRes: ${JSON.stringify(compactRes)}`);
    }
    if (
      !compactEvents.includes('compaction_start') ||
      !compactEvents.includes('compaction_end') ||
      compactRejections < 2
    ) {
      throw new Error(
        `Expected compact events & async rejections, got events=${compactEvents.join(',')} rejections=${compactRejections}`
      );
    }

    // Verify compact() does NOT await slow/pending observer
    await session.send('seed-turn-3-for-nonblocking-compaction');
    const delayedCompactRelease = createDeferred<void>();
    let compactObserverSettledEarly = false;
    const nonBlockingCompactRes = await session.compact({
      onEvent: async (ev) => {
        if (ev.type === 'compaction_start') {
          await delayedCompactRelease.promise;
          compactObserverSettledEarly = true;
        }
      },
    });
    const nonBlocking = !compactObserverSettledEarly && nonBlockingCompactRes.compacted;
    delayedCompactRelease.resolve();
    await flushAsyncQueues();
    if (!nonBlocking) {
      throw new Error('Expected compact() not to wait on pending async observer.');
    }

    const reuseRes = await session.send('post-compact-observer-reuse');
    if (!reuseRes.executed || reuseRes.text !== 'reply:post-compact-observer-reuse') {
      throw new Error(`Unexpected reuseRes: ${JSON.stringify(reuseRes)}`);
    }

    await runtime.close();
    await server.close();
    process.stdout.write(
      `OBSERVER_WORKER_DONE:${JSON.stringify({
        mode: payload.mode,
        compactEventsCount: compactEvents.length,
        compactRejections,
        compacted: compactRes.compacted,
        nonBlocking,
        reused: true,
      })}\n`
    );
  } finally {
    if (!runtime.isClosed) {
      await runtime.close().catch(() => undefined);
    }
    await server.close().catch(() => undefined);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
