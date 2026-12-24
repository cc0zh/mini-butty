import {
  CATALOG_LOOKUP_TOOL_NAME,
  createCatalogLookupTool,
  createEngineSession,
  loadMagpieConfigFromEnv,
  MAGPIE_ENV_VARS,
} from '../index.js';

function sanitizeBaseUrlForDisplay(baseUrl: string): string {
  try {
    const parsed = new URL(baseUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return '<invalid-url>';
  }
}

async function main(): Promise<void> {
  const loaded = loadMagpieConfigFromEnv(process.env);

  if (!loaded.ok) {
    console.log(
      JSON.stringify(
        {
          status: 'NOT_RUN_UNCONFIGURED',
          liveGatewayVerified: false,
          missingEnvVars: loaded.missing,
          invalidEnvVars: loaded.invalid,
          note: 'Offline mock verification is separate; live Magpie gateway verification did NOT run because required MAGPIE_* environment variables are absent or invalid.',
          reproduce: {
            powershell: `$env:${MAGPIE_ENV_VARS.baseUrl}="https://<magpie-host>/v1"; $env:${MAGPIE_ENV_VARS.model}="<model-id>"; $env:${MAGPIE_ENV_VARS.apiKey}="<your-key>"; pnpm verify:live`,
            bash: `${MAGPIE_ENV_VARS.baseUrl}="https://<magpie-host>/v1" ${MAGPIE_ENV_VARS.model}="<model-id>" ${MAGPIE_ENV_VARS.apiKey}="<your-key>" pnpm verify:live`,
          },
        },
        null,
        2
      )
    );
    process.exitCode = 2;
    return;
  }

  const config = {
    ...loaded.config,
    // Keep live verification strictly minimal & low-usage unless caller set an even lower limit.
    maxTokens: Math.min(loaded.config.maxTokens ?? 128, 128),
    timeoutMs: loaded.config.timeoutMs ?? 30_000,
  };

  const session = await createEngineSession({
    systemPrompt:
      '你是最小联调助手。请严格简短作答；若要求查询目录条目，必须调用 lookup_catalog_entry 工具后回答。',
    customTools: [createCatalogLookupTool()],
    magpie: config,
  });

  try {
    const streamCheck = await session.prompt('请仅用中文简短回复：联调正常', {
      runId: 'live-stream-check',
    });

    const toolCheck = await session.prompt(
      `请调用 ${CATALOG_LOOKUP_TOOL_NAME} 查询 ID 为 MB-001 的合成目录条目，并用一句话说明标题。`,
      { runId: 'live-tool-check' }
    );

    const passed =
      streamCheck.outcome === 'completed' &&
      streamCheck.text.trim().length > 0 &&
      toolCheck.outcome === 'completed' &&
      toolCheck.toolCalls.some((c) => c.toolName === CATALOG_LOOKUP_TOOL_NAME && !c.isError);

    console.log(
      JSON.stringify(
        {
          status: passed ? 'PASS' : 'FAIL',
          liveGatewayVerified: passed,
          target: {
            baseUrl: sanitizeBaseUrlForDisplay(config.baseUrl),
            modelId: config.modelId,
            apiKey: '[REDACTED]',
          },
          sessionId: session.sessionId,
          startupMetrics: session.startupMetrics,
          streamCheck: {
            outcome: streamCheck.outcome,
            settled: streamCheck.settled,
            durationMs: Number(streamCheck.durationMs.toFixed(2)),
            textPreview: streamCheck.text.slice(0, 120),
            errorMessage: streamCheck.errorMessage,
            usage: streamCheck.usage,
          },
          toolCheck: {
            outcome: toolCheck.outcome,
            settled: toolCheck.settled,
            durationMs: Number(toolCheck.durationMs.toFixed(2)),
            toolCalls: toolCheck.toolCalls.map((c) => ({
              toolCallId: c.toolCallId,
              toolName: c.toolName,
              isError: c.isError,
            })),
            textPreview: toolCheck.text.slice(0, 160),
            errorMessage: toolCheck.errorMessage,
            usage: toolCheck.usage,
          },
        },
        null,
        2
      )
    );

    if (!passed) {
      process.exitCode = 1;
    }
  } finally {
    session.dispose();
  }
}

await main();
