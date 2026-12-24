import { InMemoryCredentialStore } from '@earendil-works/pi-ai';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { describe, expect, it } from 'vitest';
import { createMagpieRegistration, loadMagpieConfigFromEnv } from './magpie.js';
import { CATALOG_LOOKUP_TOOL_NAME, createCatalogLookupTool } from './tools/catalogLookup.js';

describe('magpie configuration', () => {
  it('normalizes trailing slashes and enables session affinity headers explicitly', () => {
    const reg = createMagpieRegistration({
      baseUrl: 'https://magpie.example.invalid/v1///',
      modelId: 'magpie-chat-1',
      apiKey: 'test-key-literal-$ENV-!cmd',
    });

    expect(reg.api).toBe('openai-completions');
    expect(reg.baseUrl).toBe('https://magpie.example.invalid/v1');
    expect(reg.providerId).toBe('magpie');
    expect(reg.providerConfig.api).toBe('openai-completions');
    expect(reg.providerConfig.authHeader).toBe(true);
    expect(reg.fallbackModel.api).toBe('openai-completions');
    if (reg.fallbackModel.api === 'openai-completions') {
      expect(reg.fallbackModel.compat?.sendSessionAffinityHeaders).toBe(true);
      expect(reg.fallbackModel.compat?.sessionAffinityFormat).toBe('openai');
      expect(reg.fallbackModel.compat?.promptCacheKeyMode).toBe('enabled');
    }
  });

  it('registers explicit openai-responses protocol without auto-fallback and rejects unknown api', () => {
    const reg = createMagpieRegistration({
      api: 'openai-responses',
      baseUrl: 'http://127.0.0.1:3425/v1/',
      modelId: 'deepseek/deepseek-flash',
      apiKey: 'local-test-key',
    });

    expect(reg.api).toBe('openai-responses');
    expect(reg.providerConfig.api).toBe('openai-responses');
    expect(reg.fallbackModel.api).toBe('openai-responses');
    expect(reg.fallbackModel.compat?.sessionAffinityFormat).toBe('openai');
    expect(reg.fallbackModel.compat?.promptCacheKeyMode).toBe('enabled');

    expect(() =>
      createMagpieRegistration({
        api: 'anthropic-messages' as never,
        baseUrl: 'http://127.0.0.1:3425/v1',
        modelId: 'm',
        apiKey: 'k',
      })
    ).toThrow(/openai-completions, openai-responses/);

    expect(() =>
      createMagpieRegistration({
        api: '   ' as never,
        baseUrl: 'http://127.0.0.1:3425/v1',
        modelId: 'm',
        apiKey: 'k',
      })
    ).toThrow(/openai-completions, openai-responses/);
  });

  it('rejects missing or invalid explicit configuration values', () => {
    expect(() =>
      createMagpieRegistration({ baseUrl: 'ftp://bad.host/v1', modelId: 'm', apiKey: 'k' })
    ).toThrow(/http: or https:/);
    expect(() =>
      createMagpieRegistration({ baseUrl: 'http://127.0.0.1:8080/v1', modelId: '  ', apiKey: 'k' })
    ).toThrow(/modelId/);
    expect(() =>
      createMagpieRegistration({ baseUrl: 'http://127.0.0.1:8080/v1', modelId: 'm', apiKey: '  ' })
    ).toThrow(/apiKey/);
    expect(() =>
      createMagpieRegistration({
        baseUrl: 'http://127.0.0.1:8080/v1',
        modelId: 'm',
        apiKey: 'k',
        maxTokens: 0,
      })
    ).toThrow(/maxTokens/);
  });

  it('reports missing MAGPIE_* env vars without falling back to other providers', () => {
    const result = loadMagpieConfigFromEnv({
      OPENAI_API_KEY: 'sk-should-be-ignored',
      OPENAI_BASE_URL: 'https://api.openai.com/v1',
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.missing).toEqual(['MAGPIE_BASE_URL', 'MAGPIE_MODEL', 'MAGPIE_API_KEY']);
      expect(result.invalid).toEqual([]);
    }
  });

  it('parses valid MAGPIE_* env vars and rejects malformed optional fields without leaking keys', () => {
    const valid = loadMagpieConfigFromEnv({
      MAGPIE_BASE_URL: 'https://gateway.example.invalid/v1',
      MAGPIE_MODEL: 'magpie-mini',
      MAGPIE_API_KEY: 'secret-token-value',
      MAGPIE_MAX_TOKENS: '256',
      MAGPIE_TIMEOUT_MS: '15000',
      MAGPIE_HEADERS_JSON: '{"x-env":"staging"}',
    });

    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.config.modelId).toBe('magpie-mini');
      expect(valid.config.maxTokens).toBe(256);
      expect(valid.config.timeoutMs).toBe(15_000);
      expect(valid.config.headers).toEqual({ 'x-env': 'staging' });
    }

    const invalid = loadMagpieConfigFromEnv({
      MAGPIE_BASE_URL: 'not-a-url',
      MAGPIE_MODEL: 'magpie-mini',
      MAGPIE_API_KEY: 'secret-never-appear-in-error',
      MAGPIE_TIMEOUT_MS: '-1',
      MAGPIE_HEADERS_JSON: '["bad"]',
    });

    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      const serialized = JSON.stringify(invalid);
      expect(serialized).not.toContain('secret-never-appear-in-error');
      expect(invalid.invalid.length).toBe(3);
    }

    const crlfHeaders = loadMagpieConfigFromEnv({
      MAGPIE_BASE_URL: 'https://gateway.example.invalid/v1',
      MAGPIE_MODEL: 'magpie-mini',
      MAGPIE_API_KEY: 'secret-never-appear-crlf',
      MAGPIE_HEADERS_JSON: '{"x-route":"ok\\r\\ninjected"}',
    });
    expect(crlfHeaders.ok).toBe(false);
    if (!crlfHeaders.ok) {
      expect(JSON.stringify(crlfHeaders)).not.toContain('secret-never-appear-crlf');
      expect(crlfHeaders.invalid[0]).toContain('invalid HTTP header');
    }

    const responsesEnv = loadMagpieConfigFromEnv({
      MAGPIE_BASE_URL: 'http://127.0.0.1:3425/v1',
      MAGPIE_API: '  OPENAI-RESPONSES  ',
      MAGPIE_MODEL: 'deepseek/deepseek-flash',
      MAGPIE_API_KEY: 'k-resp',
    });
    expect(responsesEnv.ok).toBe(true);
    if (responsesEnv.ok) {
      expect(responsesEnv.config.api).toBe('openai-responses');
    }

    const badApiAndProvider = loadMagpieConfigFromEnv({
      MAGPIE_BASE_URL: 'http://127.0.0.1:3425/v1',
      MAGPIE_API: 'unknown-proto',
      MAGPIE_PROVIDER_ID: '   ',
      MAGPIE_MODEL: 'm1',
      MAGPIE_API_KEY: 'secret-must-not-leak-api',
      MAGPIE_HEADERS_JSON: '{"bad header":"ok"}',
    });
    expect(badApiAndProvider.ok).toBe(false);
    if (!badApiAndProvider.ok) {
      const serialized = JSON.stringify(badApiAndProvider);
      expect(serialized).not.toContain('secret-must-not-leak-api');
      expect(badApiAndProvider.invalid).toHaveLength(3);
    }
  });

  it('escapes literal $ and ! header values for Pi SDK providerConfig while rejecting invalid HTTP headers', () => {
    const reg = createMagpieRegistration({
      baseUrl: 'https://magpie.example.invalid/v1',
      modelId: 'magpie-chat-1',
      apiKey: 'k',
      headers: {
        'x-route-cmd': '!echo pwned',
        'x-route-env': '$HOME/secret',
        'x-route-both': '!a$B',
        'x-route-dollar-bang': '$!literal',
      },
    });

    expect(reg.providerConfig.headers).toEqual({
      'x-route-cmd': '$!echo pwned',
      'x-route-env': '$$HOME/secret',
      'x-route-both': '$!a$$B',
      'x-route-dollar-bang': '$$!literal',
    });
    expect(reg.fallbackModel.headers).toEqual({
      'x-route-cmd': '!echo pwned',
      'x-route-env': '$HOME/secret',
      'x-route-both': '!a$B',
      'x-route-dollar-bang': '$!literal',
    });

    expect(() =>
      createMagpieRegistration({
        baseUrl: 'https://magpie.example.invalid/v1',
        modelId: 'magpie-chat-1',
        apiKey: 'k',
        headers: { '   ': 'val' },
      })
    ).toThrow(/Invalid Magpie HTTP header/);

    expect(() =>
      createMagpieRegistration({
        baseUrl: 'https://magpie.example.invalid/v1',
        modelId: 'magpie-chat-1',
        apiKey: 'k',
        headers: { 'bad name:': 'val' },
      })
    ).toThrow(/Invalid Magpie HTTP header/);

    expect(() =>
      createMagpieRegistration({
        baseUrl: 'https://magpie.example.invalid/v1',
        modelId: 'magpie-chat-1',
        apiKey: 'k',
        headers: { 'x-route': 'a\nb' },
      })
    ).toThrow(/Invalid Magpie HTTP header/);

    expect(() =>
      createMagpieRegistration({
        baseUrl: 'https://magpie.example.invalid/v1',
        modelId: 'magpie-chat-1',
        apiKey: 'k',
        headers: { 'x-route': '中文非法头值' },
      })
    ).toThrow(/Invalid Magpie HTTP header/);
  });

  it('resolves registered models directly from official ModelRuntime.getModel for both protocols', async () => {
    for (const api of ['openai-completions', 'openai-responses'] as const) {
      const reg = createMagpieRegistration({
        api,
        baseUrl: 'http://127.0.0.1:4321/v1/',
        modelId: `model-${api}`,
        modelName: `Model ${api}`,
        providerId: `provider-${api}`,
        apiKey: 'explicit-runtime-key',
        contextWindow: 64_000,
        maxTokens: 1024,
        headers: { 'x-literal': '!cmd-$ENV' },
      });

      const runtime = await ModelRuntime.create({
        credentials: new InMemoryCredentialStore(),
        modelsPath: null,
        refreshOnCreate: false,
        allowModelNetwork: false,
      });
      runtime.registerProvider(reg.providerId, reg.providerConfig);
      await runtime.setRuntimeApiKey(reg.providerId, reg.apiKey);

      const resolved = runtime.getModel(reg.providerId, reg.modelId);
      expect(resolved).toBeDefined();
      expect(resolved?.api).toBe(api);
      expect(resolved?.id).toBe(reg.modelId);
      expect(resolved?.name).toBe(`Model ${api}`);
      expect(resolved?.provider).toBe(reg.providerId);
      expect(resolved?.baseUrl).toBe('http://127.0.0.1:4321/v1');
      expect(resolved?.contextWindow).toBe(64_000);
      expect(resolved?.maxTokens).toBe(1024);

      expect(runtime.getModel(reg.providerId, 'non-existent-model')).toBeUndefined();
    }
  });
});

describe('catalogLookup deterministic read-only tool', () => {
  it('performs case-insensitive deterministic lookup and handles missing IDs', async () => {
    const tool = createCatalogLookupTool();
    expect(tool.name).toBe(CATALOG_LOOKUP_TOOL_NAME);

    const found = await tool.execute(
      'call-1',
      { id: '  mb-001 ' },
      undefined,
      undefined,
      {} as never
    );
    expect(found.details?.found).toBe(true);
    expect(found.details?.entry?.id).toBe('MB-001');

    const missing = await tool.execute(
      'call-2',
      { id: 'MB-999' },
      undefined,
      undefined,
      {} as never
    );
    expect(missing.details?.found).toBe(false);
    expect(missing.content[0]?.type).toBe('text');
  });

  it('rejects execution when signal is already aborted', async () => {
    const tool = createCatalogLookupTool();
    const controller = new AbortController();
    controller.abort();

    await expect(
      tool.execute('call-abort', { id: 'MB-001' }, controller.signal, undefined, {} as never)
    ).rejects.toThrow(/aborted/i);
  });
});
