import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { describe, it } from "node:test";

import {
  collectModelEvents,
  type ModelRequest,
} from "../../../runtime/llm/src/index.js";
import { AnthropicCompatibleProvider } from "../src/index.js";

const fakeApiKey = "test-anthropic-key-not-a-real-secret";

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
}

function sendEvents(
  response: ServerResponse,
  events: readonly { readonly event: string; readonly data: unknown }[],
): void {
  response.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "request-id": "anthropic-request-1",
  });
  for (const entry of events) {
    response.write(`event: ${entry.event}\n`);
    response.write(`data: ${JSON.stringify(entry.data)}\n\n`);
  }
  response.end();
}

async function withLocalServer(
  handler: (request: IncomingMessage, response: ServerResponse) => void,
  run: (baseURL: string) => Promise<void>,
): Promise<void> {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.notEqual(address, null);
  assert.equal(typeof address, "object");
  if (address === null || typeof address === "string") return;
  try {
    await run(`http://127.0.0.1:${address.port}/v1`);
  } finally {
    server.close();
    await once(server, "close");
  }
}

function createProvider(baseURL: string): AnthropicCompatibleProvider {
  return new AnthropicCompatibleProvider({
    id: "local-anthropic-compatible",
    baseURL,
    credentialRef: "test/anthropic-compatible",
    resolveCredential: async (reference) => {
      assert.equal(reference, "test/anthropic-compatible");
      return fakeApiKey;
    },
    allowInsecureHttp: true,
    timeoutMs: 2_000,
    defaultMaxOutputTokens: 128,
    models: {
      "fixture-tool-model": { tools: "supported", usage: "reported" },
      "fixture-text-model": { tools: "supported", usage: "reported" },
    },
  });
}

it('keeps a streamed billing error distinct from malformed output and rate limits', async () => {
  await withLocalServer((_request, response) => sendEvents(response, [{ event: 'error', data: {
    type: 'error', error: { type: 'rate_limit_error', code: 'insufficient_quota', message: `余额不足 ${fakeApiKey}` },
  } }]), async baseURL => {
    const events = await collectModelEvents(createProvider(baseURL).stream({
      requestId: 'quota-in-stream', model: 'fixture-tool-model', messages: [{ role: 'user', content: '写一段' }], parameters: {},
    }));
    const terminal = events.at(-1);
    assert.ok(terminal?.type === 'error');
    assert.equal(terminal.error.code, 'QUOTA_EXCEEDED');
    assert.equal(terminal.error.retryable, false);
    assert.doesNotMatch(JSON.stringify(events), new RegExp(fakeApiKey));
  });
});

const readMaterialTool = {
  name: "read_material",
  description: "读取已导入材料",
  inputSchema: {
    type: "object",
    properties: { materialId: { type: "string" } },
    required: ["materialId"],
    additionalProperties: false,
  },
} as const;

describe("Anthropic-compatible provider", () => {
  it("uses verified model output defaults and respects explicit request or configuration limits", () => {
    const create = (defaultMaxOutputTokens?: number) => new AnthropicCompatibleProvider({
      id: 'test', baseURL: 'https://api.example.test/v1', credentialRef: 'test/key',
      models: {},
      resolveCredential: async () => fakeApiKey,
      ...(defaultMaxOutputTokens === undefined ? {} : { defaultMaxOutputTokens }),
    });
    const request: ModelRequest = { requestId: 'limits', model: 'MiniMax-M3', parameters: {}, messages: [{ role: 'user', content: '研究' }] };
    const automatic = create().snapshotRequest(request);
    assert.equal((automatic.normalizedPayload as any).max_tokens, 131072);
    assert.deepEqual(automatic.outputTokenLimit, { value: 131072, source: 'model_default' });
    assert.equal((create().snapshotRequest({ ...request, model: 'MiniMax-M2.7' }).normalizedPayload as any).max_tokens, 65536);
    assert.equal((create().snapshotRequest({ ...request, model: 'unknown-model' }).normalizedPayload as any).max_tokens, 32768,
      'unknown models get the shared modern floor (rc.50), not the legacy 4096 that truncated full-article stages');
    assert.deepEqual(create(2048).snapshotRequest(request).outputTokenLimit, { value: 2048, source: 'configuration' });
    assert.deepEqual(create(2048).snapshotRequest({ ...request, parameters: { maxOutputTokens: 1024 } }).outputTokenLimit,
      { value: 1024, source: 'request' });
  });
  it("merges vendor extraBody into the wire body without overriding protocol fields", () => {
    const provider = new AnthropicCompatibleProvider({
      id: "extra-body-test",
      baseURL: "https://example.test/v1",
      credentialRef: "test/key",
      resolveCredential: async () => "k",
      models: { "fixture-text-model": { tools: "supported", usage: "reported" } },
      defaultMaxOutputTokens: 128,
      extraBody: { thinking: { type: "disabled" }, model: "must-not-win", stream: false },
    });
    const snapshot = provider.snapshotRequest({
      requestId: "request-extra-body",
      model: "fixture-text-model",
      messages: [{ role: "user", content: "连接测试" }],
      parameters: {},
    });
    const payload = snapshot.normalizedPayload as Record<string, unknown>;
    assert.deepEqual(payload.thinking, { type: "disabled" });
    assert.equal(payload.model, "fixture-text-model");
    assert.equal(payload.stream, true);
  });

  it('disables configured thinking only for the audit request, on the actual wire', async () => {
    const bodies: Record<string, unknown>[] = [];
    await withLocalServer((request, response) => {
      void readJson(request).then(body => {
        bodies.push(body);
        sendEvents(response, [{ event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } } },
          { event: 'message_stop', data: { type: 'message_stop' } }]);
      });
    }, async baseURL => {
      const extraBody = { thinking: { type: 'enabled', budget_tokens: 8192 } };
      const provider = new AnthropicCompatibleProvider({ id: 'thinking-scope', baseURL, allowInsecureHttp: true, credentialRef: 'test/key',
        resolveCredential: async () => fakeApiKey, models: {}, extraBody });
      const request: ModelRequest = { requestId: 'audit', model: 'fixture', messages: [{ role: 'user', content: 'test' }],
        parameters: { disableConfiguredThinking: true } };
      const snapshot = provider.snapshotRequest(request);
      for await (const _event of provider.stream(request)) { /* collect wire only */ }
      for await (const _event of provider.stream({ ...request, requestId: 'writer', parameters: {} })) { /* next role */ }
      assert.deepEqual(bodies[0], snapshot.normalizedPayload);
      assert.deepEqual(bodies[0]!.thinking, { type: 'disabled' });
      assert.deepEqual(bodies[1]!.thinking, { type: 'enabled', budget_tokens: 8192 });
      assert.deepEqual(extraBody.thinking, { type: 'enabled', budget_tokens: 8192 });
      const plain = new AnthropicCompatibleProvider({ id: 'plain', baseURL, allowInsecureHttp: true, credentialRef: 'test/key', resolveCredential: async () => fakeApiKey, models: {} });
      assert.equal(Object.hasOwn(plain.snapshotRequest(request).normalizedPayload as object, 'thinking'), false);
    });
  });

  it('limits Step-5 effort on the tested route for light calls, preserving the author profile and creative turns', () => {
    const req: ModelRequest = { requestId: 'titles', model: 'stepfun-cn/step-5',
      messages: [{ role: 'user', content: 'test' }], parameters: { lightReasoning: true } };
    const payload = (id = 'cc-deepseek', request = req, extraBody = {}) => {
      const provider = new AnthropicCompatibleProvider({ id, baseURL: 'https://example.test/v1',
        credentialRef: 'test/key', resolveCredential: async () => fakeApiKey, models: {}, extraBody });
      return provider.snapshotRequest(request).normalizedPayload as Record<string, unknown>;
    };
    assert.deepEqual(payload().output_config, { effort: 'low' });
    assert.equal(payload().thinking, undefined);
    assert.equal(payload('different').output_config, undefined);
    assert.equal(payload(undefined, { ...req, parameters: {} }).output_config, undefined);
    assert.equal(payload(undefined, { ...req, model: 'stepfun-cn/other' }).output_config, undefined);
    assert.deepEqual(payload(undefined, req, { output_config: { effort: 'high' } }).output_config, { effort: 'high' });
    assert.equal(payload(undefined, req, { thinking: { type: 'enabled' } }).output_config, undefined);
  });

  it('uses light effort for first-party GLM fact extraction only', () => {
    for (const [baseURL, supported] of [['https://open.bigmodel.cn/api/anthropic/v1', true], ['https://example.test/v1', false]] as const) {
      const provider = new AnthropicCompatibleProvider({ id: 'glm', baseURL, credentialRef: 'test/key',
        resolveCredential: async () => fakeApiKey, models: {} });
      const request: ModelRequest = { requestId: 'extract', model: 'glm-5.3-flash',
        messages: [{ role: 'user', content: 'test' }], parameters: { lightReasoning: true } };
      const extract = provider.snapshotRequest(request).normalizedPayload as Record<string, unknown>;
      const other = provider.snapshotRequest({ ...request, parameters: {} }).normalizedPayload as Record<string, unknown>;
      assert.deepEqual(extract.output_config, supported ? { effort: 'low' } : undefined);
      assert.deepEqual(extract.thinking, supported ? { type: 'enabled' } : undefined);
      assert.equal(other.output_config, undefined);
      assert.equal(other.thinking, undefined);
    }
  });

  it('uses adaptive low effort for MiniMax Flash extraction on the desktop MiniMax endpoint', () => {
    const extraBody = { thinking: { type: 'adaptive' }, output_config: { effort: 'high' } };
    const request: ModelRequest = { requestId: 'extract', model: 'MiniMax-M3.1-Flash',
      messages: [{ role: 'user', content: 'test' }], parameters: { lightReasoning: true, disableConfiguredThinking: true } };
    const provider = new AnthropicCompatibleProvider({ id: 'minimax', baseURL: 'https://api.minimaxi.com/anthropic/v1',
      credentialRef: 'test/key', resolveCredential: async () => fakeApiKey, models: {}, extraBody });
    const extract = provider.snapshotRequest(request).normalizedPayload as Record<string, unknown>;
    const judgment = provider.snapshotRequest({ ...request, parameters: {} }).normalizedPayload as Record<string, unknown>;
    assert.deepEqual(extract.output_config, { effort: 'low' });
    assert.deepEqual(extract.thinking, { type: 'adaptive' });
    assert.deepEqual(judgment.output_config, { effort: 'high' });
    assert.deepEqual(judgment.thinking, { type: 'adaptive' });
    const full = provider.snapshotRequest({ ...request, model: 'MiniMax-M3' }).normalizedPayload as Record<string, unknown>;
    assert.deepEqual(full.thinking, { type: 'disabled' });
    assert.deepEqual(full.output_config, { effort: 'high' });
  });

  it("round-trips streamed tool use/results without putting the key in snapshots", async () => {
    const bodies: Record<string, unknown>[] = [];
    const apiKeyHeaders: Array<string | undefined> = [];
    const versionHeaders: Array<string | undefined> = [];

    await withLocalServer((request, response) => {
      void (async () => {
        assert.equal(request.url, "/v1/messages");
        apiKeyHeaders.push(
          Array.isArray(request.headers["x-api-key"])
            ? request.headers["x-api-key"][0]
            : request.headers["x-api-key"],
        );
        versionHeaders.push(
          Array.isArray(request.headers["anthropic-version"])
            ? request.headers["anthropic-version"][0]
            : request.headers["anthropic-version"],
        );
        const body = await readJson(request);
        bodies.push(body);

        if (bodies.length === 1) {
          sendEvents(response, [
            {
              event: "message_start",
              data: {
                type: "message_start",
                message: {
                  id: "msg-tool-1",
                  usage: {
                    input_tokens: 21,
                    cache_read_input_tokens: 3,
                    cache_creation_input_tokens: 0,
                    output_tokens: 1,
                  },
                },
              },
            },
            {
              event: "content_block_start",
              data: {
                type: "content_block_start",
                index: 0,
                content_block: {
                  type: "tool_use",
                  id: "toolu-material-1",
                  name: "read_material",
                  input: {},
                },
              },
            },
            {
              event: "content_block_delta",
              data: {
                type: "content_block_delta",
                index: 0,
                delta: {
                  type: "input_json_delta",
                  partial_json: "{\"material",
                },
              },
            },
            {
              event: "content_block_delta",
              data: {
                type: "content_block_delta",
                index: 0,
                delta: {
                  type: "input_json_delta",
                  partial_json: "Id\":\"material-1\"}",
                },
              },
            },
            {
              event: "content_block_stop",
              data: { type: "content_block_stop", index: 0 },
            },
            {
              event: "message_delta",
              data: {
                type: "message_delta",
                delta: { stop_reason: "tool_use", stop_sequence: null },
                usage: { output_tokens: 5 },
              },
            },
            { event: "message_stop", data: { type: "message_stop" } },
          ]);
          return;
        }

        sendEvents(response, [
          {
            event: "message_start",
            data: {
              type: "message_start",
              message: {
                id: "msg-text-1",
                usage: { input_tokens: 30, output_tokens: 1 },
              },
            },
          },
          {
            event: "content_block_start",
            data: {
              type: "content_block_start",
              index: 0,
              content_block: { type: "text", text: "" },
            },
          },
          {
            event: "content_block_delta",
            data: {
              type: "content_block_delta",
              index: 0,
              delta: { type: "text_delta", text: "材料正文已整理。" },
            },
          },
          {
            event: "content_block_stop",
            data: { type: "content_block_stop", index: 0 },
          },
          {
            event: "message_delta",
            data: {
              type: "message_delta",
              delta: { stop_reason: "end_turn", stop_sequence: null },
              usage: { output_tokens: 8 },
            },
          },
          { event: "message_stop", data: { type: "message_stop" } },
        ]);
      })().catch((error: unknown) => {
        response.destroy(error instanceof Error ? error : new Error(String(error)));
      });
    }, async (baseURL) => {
      const provider = createProvider(baseURL);
      const firstRequest: ModelRequest = {
        requestId: "anthropic-tool-1",
        model: "fixture-tool-model",
        messages: [
          { role: "system", content: "只使用已声明工具。" },
          { role: "user", content: "读取材料" },
        ],
        tools: [readMaterialTool],
        parameters: {
          temperature: 0,
          maxOutputTokens: 128,
          toolChoice: "required",
        },
      };
      const firstSnapshot = provider.snapshotRequest(firstRequest);
      const first = await collectModelEvents(provider.stream(firstRequest));
      const completedCall = first.find(
        (event) => event.type === "tool_call_complete",
      );
      assert.equal(completedCall?.type, "tool_call_complete");
      if (completedCall?.type !== "tool_call_complete") return;

      const secondRequest: ModelRequest = {
        requestId: "anthropic-text-1",
        model: "fixture-text-model",
        messages: [
          { role: "system", content: "只使用已声明工具。" },
          { role: "user", content: "读取材料" },
          { role: "assistant", content: "", toolCalls: [completedCall.call] },
          {
            role: "tool",
            toolCallId: completedCall.call.id,
            name: completedCall.call.name,
            content: "材料正文",
          },
        ],
        tools: [readMaterialTool],
        parameters: { temperature: 0, maxOutputTokens: 128 },
      };
      const secondSnapshot = provider.snapshotRequest(secondRequest);
      const second = await collectModelEvents(provider.stream(secondRequest));

      assert.deepEqual(
        first.filter((event) => event.type !== "response_activity").map((event) => event.type),
        [
          "tool_call_delta",
          "tool_call_delta",
          "tool_call_delta",
          "usage",
          "tool_call_complete",
          "completed",
        ],
      );
      assert.deepEqual(
        second.filter((event) => event.type !== "response_activity").map((event) => event.type),
        ["text_delta", "usage", "completed"],
      );
      assert.equal(
        second.find((event) => event.type === "text_delta")?.delta,
        "材料正文已整理。",
      );
      assert.equal(firstSnapshot.serializationVersion, provider.adapterVersion);
      assert.deepEqual(firstSnapshot.normalizedPayload, bodies[0]);
      assert.deepEqual(secondSnapshot.normalizedPayload, bodies[1]);
      assert.deepEqual(firstSnapshot.redactions, ["x-api-key"]);
      assert.deepEqual(firstSnapshot.unreconstructableFields, ["x-api-key"]);
      assert.deepEqual(bodies[0], {
        model: "fixture-tool-model",
        max_tokens: 128,
        system: "只使用已声明工具。",
        messages: [{ role: "user", content: "读取材料" }],
        stream: true,
        tools: [
          {
            name: "read_material",
            description: "读取已导入材料",
            input_schema: readMaterialTool.inputSchema,
          },
        ],
        temperature: 0,
        tool_choice: { type: "any" },
      });
      assert.deepEqual(bodies[1]?.messages, [
        { role: "user", content: "读取材料" },
        {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "toolu-material-1",
              name: "read_material",
              input: { materialId: "material-1" },
            },
          ],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu-material-1",
              content: "材料正文",
            },
          ],
        },
      ]);
      assert.deepEqual(apiKeyHeaders, [fakeApiKey, fakeApiKey]);
      assert.deepEqual(versionHeaders, ["2023-06-01", "2023-06-01"]);
      assert.equal(JSON.stringify(bodies).includes(fakeApiKey), false);
      assert.equal(provider.maxRetries, 0);
      assert.equal(provider.capabilities.protocol, "anthropic-messages");
    });
  });

  it("completes a compatible stream that omits usage without inventing zero cost", async () => {
    await withLocalServer((_request, response) => {
      sendEvents(response, [
        {
          event: "message_start",
          data: {
            type: "message_start",
            message: { id: "msg-no-usage", content: [] },
          },
        },
        {
          event: "content_block_start",
          data: {
            type: "content_block_start",
            index: 0,
            content_block: { type: "text", text: "" },
          },
        },
        {
          event: "content_block_delta",
          data: {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: "OK" },
          },
        },
        {
          event: "content_block_stop",
          data: { type: "content_block_stop", index: 0 },
        },
        {
          event: "message_delta",
          data: {
            type: "message_delta",
            delta: { stop_reason: "end_turn", stop_sequence: null },
          },
        },
        { event: "message_stop", data: { type: "message_stop" } },
      ]);
    }, async (baseURL) => {
      const provider = createProvider(baseURL);
      const events = await collectModelEvents(
        provider.stream({
          requestId: "anthropic-no-usage",
          model: "fixture-text-model",
          messages: [{ role: "user", content: "仅回复 OK" }],
          parameters: { maxOutputTokens: 16 },
        }),
      );

      assert.deepEqual(
        events.filter((event) => event.type !== "response_activity").map((event) => event.type),
        ["text_delta", "completed"],
      );
      assert.equal(JSON.stringify(events).includes('"amount":0'), false);
    });
  });

  it("reports thinking as private progress without exposing it as answer text", async () => {
    await withLocalServer((_request, response) => {
      sendEvents(response, [
        { event: "message_start", data: { type: "message_start", message: { id: "msg-thinking", usage: { input_tokens: 2, output_tokens: 0 } } } },
        { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "PRIVATE_THINKING" } } },
        { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "PRIVATE_MORE_THINKING" } } },
        { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
        { event: "content_block_start", data: { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } } },
        { event: "content_block_delta", data: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "完成。" } } },
        { event: "content_block_stop", data: { type: "content_block_stop", index: 1 } },
        { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } } },
        { event: "message_stop", data: { type: "message_stop" } },
      ]);
    }, async (baseURL) => {
      const events = await collectModelEvents(createProvider(baseURL).stream({
        requestId: "anthropic-thinking",
        model: "fixture-text-model",
        messages: [{ role: "user", content: "测试推理" }],
        parameters: { maxOutputTokens: 16 },
      }));

      assert.equal(events.at(-1)?.type, "completed");
      assert.ok(events.some((event) => event.type === "response_activity" && (event.phase as string) === "reasoning"));
      assert.equal(events.filter((event) => event.type === "text_delta").map((event) => event.type === "text_delta" ? event.delta : "").join(""), "完成。");
      assert.equal(JSON.stringify(events).includes("PRIVATE_THINKING"), false);
    });
  });

  it("preserves a complete tool input supplied in content_block_start", async () => {
    await withLocalServer((_request, response) => {
      sendEvents(response, [
        {
          event: "message_start",
          data: {
            type: "message_start",
            message: {
              id: "msg-complete-input",
              usage: { input_tokens: 4, output_tokens: 1 },
            },
          },
        },
        {
          event: "content_block_start",
          data: {
            type: "content_block_start",
            index: 0,
            content_block: {
              type: "tool_use",
              id: "toolu-complete-input",
              name: "read_material",
              input: { materialId: "material-complete" },
            },
          },
        },
        {
          event: "content_block_stop",
          data: { type: "content_block_stop", index: 0 },
        },
        {
          event: "message_delta",
          data: {
            type: "message_delta",
            delta: { stop_reason: "tool_use", stop_sequence: null },
            usage: { output_tokens: 4 },
          },
        },
        { event: "message_stop", data: { type: "message_stop" } },
      ]);
    }, async (baseURL) => {
      const provider = createProvider(baseURL);
      const events = await collectModelEvents(
        provider.stream({
          requestId: "anthropic-complete-input",
          model: "fixture-tool-model",
          messages: [{ role: "user", content: "读取材料" }],
          tools: [readMaterialTool],
          parameters: {
            maxOutputTokens: 32,
            toolChoice: "required",
          },
        }),
      );
      const call = events.find((event) => event.type === "tool_call_complete");
      assert.equal(call?.type, "tool_call_complete");
      if (call?.type !== "tool_call_complete") return;
      assert.deepEqual(call.call.arguments, { materialId: "material-complete" });
    });
  });

  it("rejects message_stop while a tool block is still structurally open", async () => {
    await withLocalServer((_request, response) => {
      sendEvents(response, [
        { event: "message_start", data: { type: "message_start", message: { id: "msg-open-tool", usage: { input_tokens: 2, output_tokens: 0 } } } },
        { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: {
          type: "tool_use", id: "toolu-open", name: "read_material", input: { materialId: "looks-complete-but-is-not" },
        } } },
        { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 2 } } },
        { event: "message_stop", data: { type: "message_stop" } },
      ]);
    }, async (baseURL) => {
      const events = await collectModelEvents(createProvider(baseURL).stream({
        requestId: "anthropic-open-tool",
        model: "fixture-tool-model",
        messages: [{ role: "user", content: "读取材料" }],
        tools: [readMaterialTool],
        parameters: { maxOutputTokens: 16, toolChoice: "required" },
      }));
      assert.equal(events.some((event) => event.type === "tool_call_complete"), false);
      const terminal = events.at(-1);
      assert.equal(terminal?.type, "error");
      if (terminal?.type !== "error") return;
      assert.equal(terminal.error.code, "MODEL_RESPONSE_INVALID");
      assert.equal(terminal.error.retryable, false);
    });
  });

  it("rejects a completed message without a stable message id", async () => {
    await withLocalServer((_request, response) => {
      sendEvents(response, [
        { event: "message_start", data: { type: "message_start", message: { usage: { input_tokens: 2, output_tokens: 0 } } } },
        { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "OK" } } },
        { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
        { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } } },
        { event: "message_stop", data: { type: "message_stop" } },
      ]);
    }, async (baseURL) => {
      const events = await collectModelEvents(createProvider(baseURL).stream({
        requestId: "anthropic-missing-message-id",
        model: "fixture-text-model",
        messages: [{ role: "user", content: "测试 message id" }],
        parameters: { maxOutputTokens: 16 },
      }));
      const terminal = events.at(-1);
      assert.equal(terminal?.type, "error");
      if (terminal?.type !== "error") return;
      assert.equal(terminal.error.code, "MODEL_RESPONSE_INVALID");
      assert.equal(terminal.error.retryable, false);
    });
  });

  it("classifies auth, route/model 404, quota, rate-limit and 5xx responses without exposing provider bodies", async () => {
    await withLocalServer((request, response) => {
      void (async () => {
        const body = await readJson(request);
        const model = String(body.model);
        const cases: Record<
          string,
          { status: number; type: string; message: string; retryAfter?: string }
        > = {
          "wrong-key": {
            status: 401,
            type: "authentication_error",
            message: `invalid ${fakeApiKey}`,
          },
          "no-quota": {
            status: 400,
            type: "billing_error",
            message: "credit balance exhausted",
          },
          "no-balance": {
            status: 403,
            type: "permission_error",
            message: "账户余额不足",
          },
          "rate-limited": {
            status: 429,
            type: "rate_limit_error",
            message: "too many requests",
            retryAfter: "1.5",
          },
          unavailable: {
            status: 503,
            type: "overloaded_error",
            message: "temporarily unavailable",
          },
          "missing-route": {
            status: 404,
            type: "not_found_error",
            message: "route not found",
          },
          "unknown-model": {
            status: 404,
            type: "not_found_error",
            message: "model MiniMax-X not found",
          },
        };
        const selected = cases[model];
        assert.notEqual(selected, undefined);
        if (selected === undefined) return;
        response.writeHead(selected.status, {
          "content-type": "application/json",
          "request-id": `anthropic-${model}`,
          ...(selected.retryAfter === undefined
            ? {}
            : { "retry-after": selected.retryAfter }),
        });
        response.end(
          JSON.stringify({
            type: "error",
            error: { type: selected.type, message: selected.message, debug: "C:\\private\\key.txt" },
          }),
        );
      })().catch((error: unknown) => {
        response.destroy(error instanceof Error ? error : new Error(String(error)));
      });
    }, async (baseURL) => {
      const provider = createProvider(baseURL);
      const cases = [
        ["wrong-key", "AUTH_FAILED", false],
        ["no-quota", "QUOTA_EXCEEDED", false],
        ["no-balance", "QUOTA_EXCEEDED", false],
        ["rate-limited", "RATE_LIMITED", true],
        ["unavailable", "PROVIDER_UNAVAILABLE", true],
        ["missing-route", "INVALID_REQUEST", false],
        ["unknown-model", "MODEL_UNSUPPORTED", false],
      ] as const;

      for (const [model, expectedCode, retryable] of cases) {
        const events = await collectModelEvents(
          provider.stream({
            requestId: `anthropic-${model}`,
            model,
            messages: [{ role: "user", content: "连接测试" }],
            parameters: { maxOutputTokens: 16 },
          }),
        );
        assert.equal(events.length, 1);
        assert.equal(events[0]?.type, "error");
        if (events[0]?.type !== "error") continue;
        assert.equal(events[0].error.code, expectedCode);
        assert.equal(events[0].error.retryable, retryable);
        assert.equal(events[0].error.providerRequestId, `anthropic-${model}`);
        assert.equal(JSON.stringify(events).includes(fakeApiKey), false);
        assert.equal(JSON.stringify(events).includes("C:\\private"), false);
        if (model === "wrong-key") {
          // The sanitized upstream reason is exposed, with the credential masked.
          assert.equal(events[0].error.providerDetail, "invalid ***");
        }
        if (model === "no-quota") {
          assert.equal(events[0].error.providerDetail, "credit balance exhausted");
        }
        if (model === "unknown-model") {
          assert.equal(events[0].error.providerDetail, "model MiniMax-X not found");
        }
        if (model === "rate-limited") {
          assert.equal(events[0].error.retryAfterMs, 1_500);
        }
      }
    });
  });

  it("rejects 307 redirects without forwarding the API key secret", async () => {
    let redirectedRequests = 0;
    let redirectedApiKey: string | string[] | undefined;
    let terminalCode: string | undefined;
    await withLocalServer((request, response) => {
      redirectedRequests += 1;
      redirectedApiKey = request.headers["x-api-key"];
      request.resume();
      response.writeHead(204);
      response.end();
    }, async (redirectTarget) => {
      await withLocalServer((_request, response) => {
        response.writeHead(307, { location: `${redirectTarget}/redirect-capture` });
        response.end();
      }, async (baseURL) => {
        const events = await collectModelEvents(
          createProvider(baseURL).stream({
            requestId: "anthropic-redirect-1",
            model: "fixture-text-model",
            messages: [{ role: "user", content: "连接测试" }],
            parameters: { maxOutputTokens: 16 },
          }),
        );

        const terminal = events.at(-1);
        assert.equal(terminal?.type, "error");
        if (terminal?.type === "error") terminalCode = terminal.error.code;
      });
    });

    assert.equal(redirectedRequests, 0);
    assert.equal(redirectedApiKey, undefined);
    assert.equal(terminalCode, "NETWORK_ERROR");
  });

  it("classifies EOF before message_stop as an interrupted retryable transport", async () => {
    await withLocalServer((_request, response) => {
      sendEvents(response, [
        {
          event: "message_start",
          data: {
            type: "message_start",
            message: {
              id: "msg-truncated",
              usage: { input_tokens: 2, output_tokens: 0 },
            },
          },
        },
        {
          event: "content_block_start",
          data: {
            type: "content_block_start",
            index: 0,
            content_block: { type: "text", text: "" },
          },
        },
        {
          event: "content_block_delta",
          data: {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: "partial" },
          },
        },
        {
          event: "content_block_stop",
          data: { type: "content_block_stop", index: 0 },
        },
        {
          event: "message_delta",
          data: {
            type: "message_delta",
            delta: { stop_reason: "end_turn" },
            usage: { output_tokens: 1 },
          },
        },
      ]);
    }, async (baseURL) => {
      const events = await collectModelEvents(
        createProvider(baseURL).stream({
          requestId: "anthropic-truncated",
          model: "fixture-text-model",
          messages: [{ role: "user", content: "测试截断" }],
          parameters: { maxOutputTokens: 16 },
        }),
      );

      assert.deepEqual(
        events.filter((event) => event.type !== "response_activity").map((event) => event.type),
        ["text_delta", "usage", "error"],
      );
      const terminal = events.at(-1);
      assert.equal(terminal?.type, "error");
      if (terminal?.type !== "error") return;
      assert.equal(terminal.error.code, "NETWORK_ERROR");
      assert.equal(terminal.error.retryable, true);
      assert.equal(terminal.error.providerRequestId, "anthropic-request-1");
    });
  });

  for (const stopReason of ['tool_use', 'max_tokens']) it(`rejects truncated tool JSON without executing it (${stopReason})`, async () => {
    await withLocalServer((_request, response) => {
      sendEvents(response, [
        {
          event: "message_start",
          data: {
            type: "message_start",
            message: {
              id: "msg-bad-json",
              usage: { input_tokens: 3, output_tokens: 0 },
            },
          },
        },
        {
          event: "content_block_start",
          data: {
            type: "content_block_start",
            index: 0,
            content_block: {
              type: "tool_use",
              id: "toolu-bad-json",
              name: "read_material",
              input: {},
            },
          },
        },
        {
          event: "content_block_delta",
          data: {
            type: "content_block_delta",
            index: 0,
            delta: {
              type: "input_json_delta",
              partial_json: '{"materialId":"unfinished',
            },
          },
        },
        {
          event: "content_block_stop",
          data: { type: "content_block_stop", index: 0 },
        },
        {
          event: "message_delta",
          data: {
            type: "message_delta",
            delta: { stop_reason: stopReason },
            usage: { output_tokens: stopReason === 'max_tokens' ? 4096 : 5 },
          },
        },
        { event: "message_stop", data: { type: "message_stop" } },
      ]);
    }, async (baseURL) => {
      const events = await collectModelEvents(
        createProvider(baseURL).stream({
          requestId: "anthropic-bad-json",
          model: "fixture-tool-model",
          messages: [{ role: "user", content: "读取材料" }],
          tools: [readMaterialTool],
          parameters: { maxOutputTokens: stopReason === 'max_tokens' ? 4096 : 16, toolChoice: "required" },
        }),
      );

      assert.equal(events.at(-1)?.type, "error");
      const terminal = events.at(-1);
      if (terminal?.type !== "error") return;
      assert.equal(terminal.error.code, stopReason === 'max_tokens' ? 'MODEL_OUTPUT_TRUNCATED' : 'MODEL_RESPONSE_INVALID');
      if (stopReason === 'max_tokens') assert.ok(terminal.error.providerRequestId);
      assert.equal(
        events.some((event) => event.type === "tool_call_complete"),
        false,
      );
    });
  });

  it("propagates cancellation while waiting for the next stream event", async () => {
    await withLocalServer((_request, response) => {
      response.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "request-id": "anthropic-abort-1",
      });
      response.write(
        `event: message_start\ndata: ${JSON.stringify({
          type: "message_start",
          message: {
            id: "msg-abort",
            usage: { input_tokens: 2, output_tokens: 0 },
          },
        })}\n\n`,
      );
      response.write(
        `event: content_block_start\ndata: ${JSON.stringify({
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        })}\n\n`,
      );
      response.write(
        `event: content_block_delta\ndata: ${JSON.stringify({
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "start" },
        })}\n\n`,
      );
    }, async (baseURL) => {
      const controller = new AbortController();
      const iterator = createProvider(baseURL)
        .stream({
          requestId: "anthropic-abort",
          model: "fixture-text-model",
          messages: [{ role: "user", content: "开始后停止" }],
          parameters: { maxOutputTokens: 16 },
          signal: controller.signal,
        })
        [Symbol.asyncIterator]();

      let first = await iterator.next();
      while (first.value?.type === "response_activity") first = await iterator.next();
      assert.equal(first.value?.type, "text_delta");
      controller.abort("fixture cancellation");
      const terminal = await iterator.next();
      assert.equal(terminal.value?.type, "error");
      if (terminal.value?.type !== "error") return;
      assert.equal(terminal.value.error.code, "ABORTED");
      assert.deepEqual(await iterator.next(), { done: true, value: undefined });
    });
  });

  it("S5: handles empty partial_json deltas cleanly while rejecting real start-vs-delta conflicts", async () => {
    const scenarios = [
      {
        name: "zero-empty",
        tool: {
          name: "read_conversation_history",
          description: "读取历史",
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
        },
        startInput: {},
        deltas: [""],
        expectOk: true,
        expectedArgs: {},
      },
      {
        name: "start-only",
        tool: readMaterialTool,
        startInput: { materialId: "E042" },
        deltas: [],
        expectOk: true,
        expectedArgs: { materialId: "E042" },
      },
      {
        name: "start-then-empty",
        tool: readMaterialTool,
        startInput: { materialId: "E042" },
        deltas: ["", ""],
        expectOk: true,
        expectedArgs: { materialId: "E042" },
      },
      {
        name: "empty-then-complete",
        tool: readMaterialTool,
        startInput: {},
        deltas: ["", '{"materialId":"E042"}'],
        expectOk: true,
        expectedArgs: { materialId: "E042" },
      },
      {
        name: "start-then-conflict",
        tool: readMaterialTool,
        startInput: { materialId: "E042" },
        deltas: ['{"materialId":"E099"}'],
        expectOk: false,
        expectedArgs: null,
      },
    ] as const;

    for (const scenario of scenarios) {
      await withLocalServer((_request, response) => {
        sendEvents(response, [
          {
            event: "message_start",
            data: { type: "message_start", message: { id: `msg-${scenario.name}`, usage: { input_tokens: 10, output_tokens: 1 } } },
          },
          {
            event: "content_block_start",
            data: {
              type: "content_block_start",
              index: 0,
              content_block: { type: "tool_use", id: `toolu_${scenario.name}`, name: scenario.tool.name, input: scenario.startInput },
            },
          },
          ...scenario.deltas.map((partial_json) => ({
            event: "content_block_delta",
            data: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json } },
          })),
          { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
          { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } } },
          { event: "message_stop", data: { type: "message_stop" } },
        ]);
      }, async (baseURL) => {
        const events = await collectModelEvents(createProvider(baseURL).stream({
          requestId: `req-${scenario.name}`,
          model: "fixture-tool-model",
          messages: [{ role: "user", content: "调用工具" }],
          tools: [scenario.tool],
          parameters: { toolChoice: "required" },
        }));
        const terminal = events.at(-1);
        if (scenario.expectOk) {
          assert.equal(terminal?.type, "completed", `${scenario.name}: 预期成功，实际 ${JSON.stringify(terminal)}`);
          const call = events.find((e) => e.type === "tool_call_complete");
          assert.ok(call && call.type === "tool_call_complete", `${scenario.name}: 应产出完整工具调用`);
          assert.deepEqual(call.call.arguments, scenario.expectedArgs, `${scenario.name}: 参数应精确一致`);
        } else {
          assert.equal(terminal?.type, "error", `${scenario.name}: 非空冲突必须报错`);
          if (terminal?.type === "error") assert.equal(terminal.error.code, "MODEL_RESPONSE_INVALID");
          assert.equal(events.some((e) => e.type === "tool_call_complete"), false, `${scenario.name}: 冲突时不得产出可执行调用`);
        }
      });
    }
  });
});
