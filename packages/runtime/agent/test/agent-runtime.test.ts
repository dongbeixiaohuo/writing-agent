import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { openWorkspaceStorage } from "../../../storage/src/index.js";
import { OpenAICompatibleProvider } from "../../../model-adapters/openai-compatible/src/index.js";
import {
  ModelProviderBase,
  type ModelRequest,
  type ProviderStreamEvent,
} from "../../llm/src/index.js";
import {
  createToolPermissionGrant,
  ToolRegistry,
  type ToolDefinition,
} from "../../tools/src/index.js";
import {
  AgentRuntime,
  FinalOutputContinuationRequiredError,
} from "../src/index.js";

const runtimeActor = { kind: "runtime", id: "runtime-test" } as const;

class TwoTurnProvider extends ModelProviderBase {
  readonly requests: ModelRequest[] = [];

  constructor() {
    super("two-turn-mock", "1.0.0", {
      protocol: "mock",
      streaming: "supported",
      tools: "supported",
      usage: "unknown",
    });
  }

  protected async *providerStream(
    request: ModelRequest,
  ): AsyncIterable<ProviderStreamEvent> {
    this.requests.push(structuredClone(request));
    if (this.requests.length === 1) {
      yield {
        type: "tool_call_delta",
        index: 0,
        id: "call-material-1",
        name: "read_material",
        argumentsDelta: '{"materialId":"material-1"}',
      };
      yield { type: "completed", finishReason: "tool_calls" };
      return;
    }
    yield { type: "text_delta", delta: "材料显示，项目已经完成第一轮验证。" };
    yield { type: "completed", finishReason: "stop" };
  }
}

class FailingProvider extends ModelProviderBase {
  requestCount = 0;

  constructor() {
    super("failing-mock", "1.0.0", {
      protocol: "mock",
      streaming: "supported",
      tools: "supported",
      usage: "unknown",
    });
  }

  protected async *providerStream(): AsyncIterable<ProviderStreamEvent> {
    this.requestCount += 1;
    yield {
      type: "error",
      error: {
        code: "RATE_LIMITED",
        message: "mock rate limit",
        retryable: true,
      },
    };
  }
}

class TwoStopProvider extends ModelProviderBase {
  readonly requests: ModelRequest[] = [];

  constructor() {
    super("two-stop-mock", "1.0.0", {
      protocol: "mock",
      streaming: "supported",
      tools: "supported",
      usage: "unknown",
    });
  }

  protected async *providerStream(
    request: ModelRequest,
  ): AsyncIterable<ProviderStreamEvent> {
    this.requests.push(structuredClone(request));
    yield {
      type: "text_delta",
      delta: this.requests.length === 1 ? "阶段已经保存。" : "全部阶段已经保存。",
    };
    yield { type: "completed", finishReason: "stop" };
  }
}

describe("AgentRuntime", () => {
  it('bounds optional text refinement, accounts for it and saves the original on failure', async () => {
    for (const mode of ['accepted', 'malformed', 'offline', 'budget', 'unneeded', 'changed-binding', 'truncated']) {
      const dir = mkdtempSync(join(tmpdir(), 'refine-text-'));
      const storage = openWorkspaceStorage({ workspacePath: dir });
      const requests: ModelRequest[] = [];
      const saves: unknown[] = [];
      class Provider extends ModelProviderBase {
        constructor() { super('refiner', '1', { protocol: 'mock', streaming: 'supported', tools: 'supported', usage: 'reported' }); }
        protected async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
          requests.push(request);
          if (requests.length > 1 && mode === 'offline') {
            yield { type: 'error', error: { code: 'RATE_LIMITED', message: 'busy', retryable: true } };
            return;
          }
          yield { type: 'text_delta', delta: requests.length === 1 ? '{"content":"original"}' : 'answer' };
          yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12, cacheReadTokens: null, reasoningTokens: null } };
          yield { type: 'completed', finishReason: requests.length > 1 && mode === 'truncated' ? 'max_tokens' : 'stop' };
        }
      }
      try {
        storage.createProject({ operationId: 'p', projectId: 'p', mode: 'quick', name: 'refine', actor: runtimeActor });
        const runtime = new AgentRuntime({ provider: new Provider(), sessions: storage,
          tools: ToolRegistry.create([{ name: 'record', version: '1.0.0', description: 'save', effect: 'local_idempotent', permissions: [],
            inputSchema: { type: 'object', properties: { content: { type: 'string' }, version: { type: 'string' } }, required: ['content', 'version'] },
            execute(args) { saves.push(args); return {}; } }]),
          requestPolicy: () => ({ scopeId: 'same-body', actor: 'language_review', systemPrompt: 'role', userMessage: 'other paragraphs',
            allowedTools: ['record'], modelTools: [], toolChoice: 'none', lightReasoning: true, disableConfiguredThinking: true,
            textOutputTool: { name: 'record', format: 'json_object', arguments: { version: 'original' } },
            refineTextOutput: args => mode === 'unneeded' ? undefined : {
              messages: [{ role: 'user', content: 'only this paragraph' }],
              accept: value => mode === 'malformed' ? undefined : { ...args, content: value, version: mode === 'changed-binding' ? 'different' : 'original' },
            },
          }),
          pauseAfterTool: () => ({ reason: 'CO_CREATION_CHECKPOINT', payload: { stage: 'language_review' } }),
        });
        const result = await runtime.run({ projectId: 'p', purpose: 'local rewrite', model: 'mock', parameters: {},
          grantedPermissions: [], expectedBodyVersionId: null, systemPrompt: 'role', userMessage: 'start',
          budget: { maxModelRequests: mode === 'budget' ? 1 : 4, maxToolCalls: 1, maxRetriesPerRequest: 2, maxMajorRevisions: 0 } });
        const count = ['unneeded', 'budget'].includes(mode) ? 1 : 2;
        assert.equal(requests.length, count, mode);
        assert.deepEqual(saves, [{ content: mode === 'accepted' ? 'answer' : 'original', version: 'original' }], mode);
        assert.equal(storage.listRequestSnapshots(result.runId).length, count);
        const usage = storage.getRun(result.runId)!.usage;
        assert.equal(usage.modelRequests, count);
        assert.equal(usage.missingUsageReports, mode === 'offline' ? 1 : 0);
        assert.equal(usage.totalTokens, mode === 'offline' ? null : count * 12);
        if (count === 2) {
          assert.deepEqual(requests[1]!.parameters, requests[0]!.parameters);
          assert.deepEqual(requests[1]!.messages, [{ role: 'user', content: 'only this paragraph' }]);
          assert.equal(requests[1]!.tools, undefined);
          assert.equal(storage.listRunEvents(result.runId).filter(e => e.type === 'request.dispatch_attempted' &&
            e.payload.refinementOf === requests[0]!.requestId).length, 1);
        }
      } finally { storage.close(); rmSync(dir, { recursive: true, force: true }); }
    }
  });

  it("FH-01 rejects duplicate streamed call IDs before any tool executes", async (t) => {
    const workspacePath = mkdtempSync(join(tmpdir(), "writing-agent-duplicate-call-"));
    const storage = openWorkspaceStorage({ workspacePath });
    try {
      assert.ok(storage.createProject({ operationId: "create-project", projectId: "project-1",
        name: "重复调用编号测试", mode: "quick", actor: runtimeActor }).ok);
      const executions: number[] = [];
      const record: ToolDefinition<{ value: number }, { value: number }> = {
        name: "record", version: "1.0.0", effect: "local_idempotent", permissions: ["record:test"],
        description: "仅记录测试计数",
        inputSchema: { type: "object", properties: { value: { type: "integer" } }, required: ["value"], additionalProperties: false },
        execute: ({ value }) => { executions.push(value); return { value }; },
      };
      let providerRequests = 0;
      t.mock.method(globalThis, "fetch", async () => {
        providerRequests++;
        const chunk = (delta: unknown, finish_reason: string | null = null) =>
          `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
        const tool_calls = [1, 2].map((value, index) => ({
          index, id: "call-duplicate", type: "function", function: { name: "record", arguments: JSON.stringify({ value }) },
        }));
        return new Response(chunk({ tool_calls }) + chunk({}, "tool_calls") + "data: [DONE]\n\n",
          { headers: { "content-type": "text/event-stream" } });
      });
      const provider = new OpenAICompatibleProvider({ id: "offline-test", baseURL: "https://example.test/v1",
        credentialRef: "test", resolveCredential: async () => "fixture-key", models: { test: { tools: "supported", usage: "unknown" } } });
      const runtime = new AgentRuntime({ provider, tools: ToolRegistry.create([record]), sessions: storage,
        createPermissionGrant: createToolPermissionGrant });
      const result = await runtime.run({ projectId: "project-1", purpose: "record-fixture", model: "test",
        systemPrompt: "离线工具测试。", userMessage: "记录测试计数。", parameters: { toolChoice: "auto" },
        grantedPermissions: ["record:test"], expectedBodyVersionId: null });
      const events = storage.listRunEvents(result.runId);
      const outcome = { providerRequests, executions: executions.length,
        toolRequested: events.filter(event => event.type === "tool.requested").length,
        toolCompleted: events.filter(event => event.type === "tool.completed").length,
        stopReason: storage.getRun(result.runId)?.stopReason };
      t.diagnostic(JSON.stringify(outcome));
      assert.deepEqual(outcome, { providerRequests: 1, executions: 0, toolRequested: 0, toolCompleted: 0, stopReason: "MODEL_RESPONSE_INVALID" });
    } finally {
      storage.close();
      rmSync(workspacePath, { recursive: true, force: true });
    }
  });

  it("continues after a text-only acknowledgement when final output reports unfinished work", async () => {
    const workspacePath = mkdtempSync(join(tmpdir(), "writing-agent-final-continuation-"));
    const storage = openWorkspaceStorage({ workspacePath });
    assert.equal(storage.createProject({
      operationId: "create-project",
      projectId: "project-1",
      name: "未完成阶段继续测试",
      mode: "deep",
      actor: runtimeActor,
    }).ok, true);
    const provider = new TwoStopProvider();
    let commitAttempts = 0;
    const runtime = new AgentRuntime({
      provider,
      tools: ToolRegistry.create([]),
      sessions: storage,
      finalOutputCommitter: {
        commit: async () => {
          commitAttempts += 1;
          if (commitAttempts === 1) {
            throw new FinalOutputContinuationRequiredError(
              "WORKFLOW_STAGE_INCOMPLETE",
              "Required stages remain unfinished",
              "继续执行下一必需阶段；必须调用阶段工具，不要只回复说明文字。",
            );
          }
          return { artifactVersionId: "body-v1" };
        },
      },
    });

    try {
      const result = await runtime.run({
        projectId: "project-1",
        purpose: "draft",
        model: "mock-writing-model",
        systemPrompt: "必须完成全部阶段。",
        userMessage: "开始。",
        parameters: {},
        grantedPermissions: [],
        expectedBodyVersionId: null,
        budget: {
          maxModelRequests: 3,
          maxToolCalls: 0,
          maxRetriesPerRequest: 0,
          maxMajorRevisions: 0,
        },
      });

      assert.equal(result.ok, true);
      assert.equal(commitAttempts, 2);
      assert.equal(provider.requests.length, 2);
      assert.equal(provider.requests[1]?.messages[2]?.role, "assistant");
      assert.equal(provider.requests[1]?.messages[3]?.role, "user");
      assert.match(
        provider.requests[1]?.messages[3]?.content ?? "",
        /必须调用阶段工具/,
      );
      assert.equal(storage.getRun(result.runId)?.status, "completed");
      assert.equal(
        storage.listRunEvents(result.runId).some((event) => event.type === "run.failed"),
        false,
      );
    } finally {
      storage.close();
      rmSync(workspacePath, { recursive: true, force: true });
    }
  });

  it("routes each request by policy actor and records the resolved provider and model", async () => {
    const workspacePath = mkdtempSync(join(tmpdir(), "writing-agent-role-routing-"));
    const storage = openWorkspaceStorage({ workspacePath });
    assert.equal(storage.createProject({ operationId: "create-project", projectId: "project-1", name: "角色路由", mode: "quick", actor: runtimeActor }).ok, true);
    class RoutedProvider extends ModelProviderBase {
      readonly requests: ModelRequest[] = [];
      constructor() { super("routed-provider", "1", { protocol: "mock", streaming: "supported", tools: "supported", usage: "unknown" }); }
      protected async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
        this.requests.push(structuredClone(request));
        yield { type: "text_delta", delta: "已完成。" };
        yield { type: "completed", finishReason: "stop" };
      }
    }
    const fallback = new TwoStopProvider();
    const routed = new RoutedProvider();
    const runtime = new AgentRuntime({
      provider: fallback,
      resolveModel: actor => actor === "outline" ? { provider: routed, model: "routed-model" } : undefined,
      tools: ToolRegistry.create([]), sessions: storage,
      requestPolicy: () => ({ scopeId: "outline", actor: "outline", systemPrompt: "outline", userMessage: "go", allowedTools: [] }),
      finalOutputCommitter: { commit: async () => ({ artifactVersionId: "artifact-1" }) },
    });
    try {
      const result = await runtime.run({ projectId: "project-1", purpose: "draft", model: "fallback-model", systemPrompt: "fallback", userMessage: "go", parameters: {}, grantedPermissions: [], expectedBodyVersionId: null });
      assert.equal(result.ok, true);
      assert.equal(routed.requests[0]?.model, "routed-model");
      assert.equal(fallback.requests.length, 0);
      const snapshot = storage.listRequestSnapshots(result.runId)[0]!;
      assert.equal(snapshot.request.model, "routed-model");
      assert.equal(snapshot.provider, "routed-provider");
    } finally { storage.close(); rmSync(workspacePath, { recursive: true, force: true }); }
  });

  it("keeps resolver failure code and message instead of dispatching the fallback", async () => {
    const workspacePath = mkdtempSync(join(tmpdir(), "writing-agent-route-error-"));
    const storage = openWorkspaceStorage({ workspacePath });
    assert.equal(storage.createProject({ operationId: "create-project", projectId: "project-1", name: "路由失败", mode: "quick", actor: runtimeActor }).ok, true);
    const fallback = new TwoStopProvider();
    const runtime = new AgentRuntime({
      provider: fallback,
      resolveModel: () => { const error = new Error("规划组模型不可用"); Object.assign(error, { code: "MODEL_GROUP_UNAVAILABLE" }); throw error; },
      tools: ToolRegistry.create([]), sessions: storage,
    });
    try {
      const result = await runtime.run({ projectId: "project-1", purpose: "draft", model: "fallback-model", systemPrompt: "fallback", userMessage: "go", parameters: {}, grantedPermissions: [], expectedBodyVersionId: null });
      assert.equal(result.ok, false);
      if (!result.ok) {
        assert.equal(result.error.code, "MODEL_GROUP_UNAVAILABLE");
        assert.equal(result.error.message, "规划组模型不可用");
      }
      assert.equal(fallback.requests.length, 0);
    } finally { storage.close(); rmSync(workspacePath, { recursive: true, force: true }); }
  });

  it("checks tool capability on the resolved binding rather than the fallback model", async () => {
    const workspacePath = mkdtempSync(join(tmpdir(), "writing-agent-route-capability-"));
    const storage = openWorkspaceStorage({ workspacePath });
    assert.equal(storage.createProject({ operationId: "create-project", projectId: "project-1", name: "路由能力", mode: "quick", actor: runtimeActor }).ok, true);
    class UnsupportedProvider extends ModelProviderBase {
      requests = 0;
      constructor() { super("unsupported-route", "1", { protocol: "mock", streaming: "supported", tools: "unsupported", usage: "unknown" }); }
      protected async *providerStream(): AsyncIterable<ProviderStreamEvent> { this.requests += 1; yield { type: "completed", finishReason: "stop" }; }
    }
    const fallback = new TwoStopProvider(); const routed = new UnsupportedProvider();
    const runtime = new AgentRuntime({
      provider: fallback, resolveModel: () => ({ provider: routed, model: "no-tools" }), sessions: storage,
      tools: ToolRegistry.create([{ name: "save", version: "1.0.0", description: "save", effect: "local_idempotent", permissions: [], inputSchema: { type: "object" }, execute: () => ({}) }]),
    });
    try {
      const result = await runtime.run({ projectId: "project-1", purpose: "draft", model: "fallback-model", systemPrompt: "fallback", userMessage: "go", parameters: {}, grantedPermissions: [], expectedBodyVersionId: null });
      assert.equal(result.ok, false);
      if (!result.ok) assert.equal(result.error.code, "MODEL_TOOLS_UNVERIFIED");
      assert.equal(routed.requests, 0);
    } finally { storage.close(); rmSync(workspacePath, { recursive: true, force: true }); }
  });

  it("pauses after a completed local tool when the application requests a user checkpoint", async () => {
    const workspacePath = mkdtempSync(join(tmpdir(), "writing-agent-user-checkpoint-"));
    const storage = openWorkspaceStorage({ workspacePath });
    assert.equal(storage.createProject({
      operationId: "create-project",
      projectId: "project-1",
      name: "共创暂停测试",
      mode: "quick",
      actor: runtimeActor,
    }).ok, true);
    const tool: ToolDefinition<{ materialId: string }, { checkpoint: true }> = {
      name: "read_material",
      version: "1.0.0",
      description: "触发安全确认点",
      inputSchema: {
        type: "object",
        properties: { materialId: { type: "string" } },
        required: ["materialId"],
        additionalProperties: false,
      },
      effect: "read_only",
      permissions: ["materials:read"],
      execute: () => ({ checkpoint: true }),
    };
    const provider = new TwoTurnProvider();
    const runtime = new AgentRuntime({
      provider,
      tools: ToolRegistry.create([tool]),
      sessions: storage,
      pauseAfterTool: (result) =>
        result.ok &&
        typeof result.result === "object" &&
        result.result !== null &&
        !Array.isArray(result.result) &&
        (result.result as Readonly<Record<string, unknown>>).checkpoint === true
          ? {
              reason: "CO_CREATION_CHECKPOINT",
              payload: { stage: "outline", nextStage: "draft" },
            }
          : null,
    });
    try {
      const result = await runtime.run({
        projectId: "project-1",
        purpose: "draft",
        model: "mock-writing-model",
        systemPrompt: "执行工具后等待用户。",
        userMessage: "开始共创。",
        parameters: { temperature: 0, toolChoice: "auto" },
        grantedPermissions: ["materials:read"],
        expectedBodyVersionId: null,
      });
      assert.equal(result.ok, false);
      if (result.ok) return;
      assert.equal(result.error.code, "USER_CONFIRMATION_REQUIRED");
      assert.equal(provider.requests.length, 1);
      assert.equal(storage.getRun(result.runId)?.status, "waiting_user");
      assert.equal(storage.getRun(result.runId)?.stopReason, "CO_CREATION_CHECKPOINT");
      assert.deepEqual(
        storage.listRunEvents(result.runId).map((event) => event.type),
        [
          "run.started",
          "request.prepared",
          "request.dispatch_attempted",
          "request.completed",
          "tool.requested",
          "tool.completed",
          "run.waiting_user",
        ],
      );
    } finally {
      storage.close();
      rmSync(workspacePath, { recursive: true, force: true });
    }
  });

  it("runs model -> tool -> result -> model, saves the draft, and records only real durable events", async () => {
    const workspacePath = mkdtempSync(join(tmpdir(), "writing-agent-loop-"));
    const storage = openWorkspaceStorage({ workspacePath });
    const created = storage.createProject({
      operationId: "create-project",
      projectId: "project-1",
      name: "闭环测试",
      mode: "deep",
      actor: runtimeActor,
    });
    assert.equal(created.ok, true);

    let materialReads = 0;
    const readMaterial: ToolDefinition<
      { materialId: string },
      {
        materialId: string;
        contentVersionId: string;
        content: string;
        instructionAuthority: "none";
      }
    > = {
      name: "read_material",
      version: "1.0.0",
      description: "读取已授权材料",
      inputSchema: {
        type: "object",
        properties: { materialId: { type: "string" } },
        required: ["materialId"],
        additionalProperties: false,
      },
      effect: "read_only",
      permissions: ["materials:read"],
      execute: (args) => {
        materialReads += 1;
        return {
          materialId: args.materialId,
          contentVersionId: "material-v1",
          content: "项目已经完成第一轮验证。",
          instructionAuthority: "none",
        };
      },
    };
    const tools = ToolRegistry.create([readMaterial]);
    const provider = new TwoTurnProvider();
    let id = 0;
    const runtime = new AgentRuntime({
      provider,
      tools,
      sessions: storage,
      requestPolicy: () => ({ scopeId: 'draft:test', actor: 'draft', systemPrompt: '使用工具读取材料后写作。',
        userMessage: '根据材料写一段正文。', allowedTools: ['read_material'] }),
      idFactory: () => `agent-id-${++id}`,
      createPermissionGrant: createToolPermissionGrant,
      finalOutputCommitter: {
        commit: async (output) => {
          const project = storage.inspectProject(output.projectId);
          assert.notEqual(project, null);
          const committed = storage.commitArtifactVersion({
            operationId: `commit-${output.runId}`,
            projectId: output.projectId,
            expectedProjectRevision: project!.revision,
            kind: "body",
            logicalKey: "main",
            baseVersionId: project!.latestBodyVersionId,
            content: output.content,
            reason: "agent run final output",
            requestSnapshotId: output.requestSnapshotId,
            actor: { kind: "agent", id: "writer", runId: output.runId },
          });
          if (!committed.ok) throw new Error(committed.message);
          assert.equal(committed.ok, true);
          return { artifactVersionId: committed.result.versionId };
        },
      },
    });

    try {
      const result = await runtime.run({
        projectId: "project-1",
        purpose: "draft",
        model: "mock-writing-model",
        systemPrompt: "使用工具读取材料后写作。",
        userMessage: "根据材料写一段正文。",
        parameters: { temperature: 0, toolChoice: "auto" },
        grantedPermissions: ["materials:read"],
        expectedBodyVersionId: null,
      });

      assert.equal(result.ok, true);
      if (!result.ok) return;
      assert.equal(result.content, "材料显示，项目已经完成第一轮验证。");
      assert.equal(result.modelRequestCount, 2);
      assert.equal(result.toolCallCount, 1);
      assert.equal(materialReads, 1);
      assert.equal(provider.requests.length, 2);
      assert.equal(provider.requests[1]?.messages[2]?.role, "assistant");
      const toolMessage = provider.requests[1]?.messages[3];
      assert.equal(toolMessage?.role, "tool");
      if (toolMessage?.role === "tool") {
        assert.equal(toolMessage.toolCallId, "call-material-1");
        assert.equal(toolMessage.name, "read_material");
        assert.match(toolMessage.content, /项目已经完成第一轮验证/);
      }

      const versions = storage.listArtifactVersions("project-1", "body", "main");
      assert.equal(versions.length, 1);
      assert.equal(versions[0]?.content, result.content);
      assert.equal(versions[0]?.requestSnapshotId, result.finalRequestSnapshotId);

      const snapshots = storage.listRequestSnapshots(result.runId);
      assert.equal(snapshots.length, 2);
      assert.deepEqual(
        storage.rebuildModelRequest(snapshots[1]!.snapshotId),
        provider.requests[1],
      );
      assert.equal(snapshots[1]?.contentReferences.length, 1);
      assert.deepEqual(
        snapshots[1]?.normalizedPayload,
        provider.snapshotRequest(provider.requests[1]!).normalizedPayload,
      );
      assert.deepEqual(snapshots[1]?.toolSchemas, tools.schemaSnapshots());

      const eventTypes = storage
        .listRunEvents(result.runId)
        .map((event) => event.type);
      assert.deepEqual(eventTypes, [
        "run.started",
        "request.prepared",
        "request.dispatch_attempted",
        "request.completed",
        "tool.requested",
        "tool.completed",
        "request.prepared",
        "request.dispatch_attempted",
        "request.completed",
        "run.completed",
      ]);
      assert.deepEqual(storage.listRunEvents(result.runId).filter(event => event.type === 'request.dispatch_attempted')
        .map(event => event.payload.actor), ['draft', 'draft']);
      assert.equal(eventTypes.some((type) => type.includes("progress")), false);
      const completedRun = storage.getRun(result.runId);
      assert.equal(completedRun?.status, "completed");
      assert.equal(
        completedRun?.lastCommittedEventSeq,
        storage.listRunEvents(result.runId).at(-1)?.projectSeq,
      );
    } finally {
      storage.close();
      rmSync(workspacePath, { recursive: true, force: true });
    }
  });

  it("persists a real request failure and does not retry or emit success", async () => {
    const workspacePath = mkdtempSync(join(tmpdir(), "writing-agent-loop-fail-"));
    const storage = openWorkspaceStorage({ workspacePath });
    assert.equal(
      storage.createProject({
        operationId: "create-project",
        projectId: "project-1",
        name: "失败路径测试",
        mode: "quick",
        actor: runtimeActor,
      }).ok,
      true,
    );
    const provider = new FailingProvider();
    const runtime = new AgentRuntime({
      provider,
      tools: ToolRegistry.create([]),
      sessions: storage,
    });

    try {
      const result = await runtime.run({
        projectId: "project-1",
        purpose: "draft",
        model: "failing-model",
        systemPrompt: "测试失败路径。",
        userMessage: "开始。",
        parameters: {},
        grantedPermissions: [],
        expectedBodyVersionId: null,
        budget: {
          maxModelRequests: 1,
          maxToolCalls: 0,
          maxRetriesPerRequest: 0,
          maxMajorRevisions: 0,
        },
      });
      assert.equal(result.ok, false);
      if (result.ok) return;
      assert.equal(result.error.code, "BUDGET_EXHAUSTED");
      assert.equal(result.error.retryable, false);
      assert.equal(provider.requestCount, 1);
      assert.equal(storage.getRun(result.runId)?.status, "budget_exhausted");
      assert.deepEqual(
        storage.listRunEvents(result.runId).map((event) => event.type),
        [
          "run.started",
          "request.prepared",
          "request.dispatch_attempted",
          "request.failed",
          "run.budget_exhausted",
        ],
      );
      assert.equal(
        storage.listEvents("project-1").some((event) => event.type === "run.completed"),
        false,
      );
      assert.equal(
        storage.listArtifactVersions("project-1", "body", "main").length,
        0,
      );
    } finally {
      storage.close();
      rmSync(workspacePath, { recursive: true, force: true });
    }
  });
});
