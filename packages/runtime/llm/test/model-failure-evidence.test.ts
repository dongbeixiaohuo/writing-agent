import assert from 'node:assert/strict';
import test from 'node:test';
import { collectModelEvents, type ModelRequest } from '../src/index.js';
import { OpenAICompatibleProvider } from '../../../model-adapters/openai-compatible/src/index.js';
import { OpenAIResponsesProvider } from '../../../model-adapters/openai-responses/src/index.js';
import { AnthropicCompatibleProvider } from '../../../model-adapters/anthropic-compatible/src/index.js';
import { modelServiceFailure } from '../../../client-bridge/src/run-failure-explanation.js';

test('all three protocols preserve evidence and distinguish billing, throttling and connection failures', async t => {
  const options = { id: 'test-gateway', baseURL: 'https://gateway.example.test/v1',
    credentialRef: 'offline', resolveCredential: async () => 'fixture-only',
    models: { 'test-model': { tools: 'supported' as const, usage: 'unknown' as const } } };
  const request: ModelRequest = { requestId: 'offline-request', model: 'test-model',
    messages: [{ role: 'user', content: '测试' }], parameters: {} };
  for (const Provider of [OpenAICompatibleProvider, OpenAIResponsesProvider, AnthropicCompatibleProvider]) {
    const provider = new Provider(options);
    async function fail(fetch: typeof globalThis.fetch) {
      const stub = t.mock.method(globalThis, 'fetch', fetch);
      try {
        const terminal = (await collectModelEvents(provider.stream(request))).at(-1);
        assert.ok(terminal?.type === 'error');
        return terminal.error;
      } finally { stub.mock.restore(); }
    }

    const headers = { 'x-request-id': 'upstream-401', 'request-id': 'upstream-401', 'retry-after': '7' };
    const quota = await fail(async () => Response.json({
      error: { code: 'billing_not_active', message: 'Your account has no remaining credits.' },
    }, { status: 429, headers }));
    assert.equal(quota.code, 'QUOTA_EXCEEDED', Provider.name);
    assert.match(modelServiceFailure(quota.code)!.title, /额度不足/u);
    const rate = await fail(async () => Response.json({
      error: { message: 'Quota exceeded: requests per minute.' },
    }, { status: 429, headers }));
    assert.equal(rate.code, 'RATE_LIMITED', Provider.name);
    assert.equal(rate.retryAfterMs, 7000);
    assert.match(modelServiceFailure(rate.code, undefined, { retryAfterMs: rate.retryAfterMs! })!.detail, /7 秒/u);

    const maintenance = await fail(async () => new Response(
      'event: error\ndata: {"type":"error","error":{"type":"gateway_upgrading","message":"HTTP 503 gateway_upgrading"}}\n\n',
      { headers: { 'content-type': 'text/event-stream' } }));
    assert.equal(maintenance.code, 'PROVIDER_UNAVAILABLE', Provider.name);
    assert.equal(maintenance.retryable, true);
    const rejected = await fail(async () => new Response(new ReadableStream({
      start(controller) { controller.error(new Error('private response body')); },
    }), { status: 401, headers }));
    assert.equal(rejected.code, 'AUTH_FAILED', Provider.name);
    assert.equal(rejected.status, 401);
    assert.equal(rejected.providerRequestId, 'upstream-401');
    assert.doesNotMatch(JSON.stringify(rejected), /private response body/u);

    const network = await fail(async () => {
      throw new TypeError('fetch failed', { cause: Object.assign(new Error('private hostname'), { code: 'ENOTFOUND' }) });
    });
    assert.equal(network.connectionIssue, 'dns', Provider.name);
    assert.match(modelServiceFailure(network.code, undefined, { connectionIssue: 'dns' })!.detail, /域名/u);
    assert.doesNotMatch(JSON.stringify(network), /private hostname/u);
  }
});
