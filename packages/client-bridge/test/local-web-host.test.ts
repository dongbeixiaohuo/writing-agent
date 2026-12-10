import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { WritingApplicationService } from "../../application/src/index.js";
import { intentFixtureEvents } from "../../application/test/intent-fixture.js";
import type { ModelRequest, ProviderStreamEvent } from "../../runtime/llm/src/index.js";
import { openWorkspaceStorage } from "../../storage/src/index.js";
import type { WritingBrief } from "../../writing-core/src/index.js";
import { DEFAULT_READER_GROUP } from '../../writing-core/src/reader-group.js';
import { createApplicationBridge } from "../src/application-bridge.js";
import { startLocalWebHost } from "../src/local-web-host.js";
import { UI_BRIDGE_PROTOCOL_VERSION } from "../src/protocol.js";
import { createWebClientBridge } from "../src/web-bridge.js";
import { ImmediateWorkflowProvider } from "./helpers/workflow-provider.js";

const actor = { kind: "user", id: "local-web-test" } as const;

function seed(service: WritingApplicationService): void {
  const brief: WritingBrief = {
    schemaVersion: 1,
    topic: "本地 Web 安全桥接",
    genre: "explanatory_analysis",
    audience: "本地用户",
    lengthTarget: { targetCharacters: 600 },
    materialIds: ["material-1"],
    constraints: [],
    interactionMode: "autonomous",
    authorAuthorization: {
      voice: null,
      styleReference: null,
      styleDecision: "unspecified",
      directionDecision: "user_confirmed",
      firsthandMaterialIds: [],
    },
    platform: null,
    publicationGoal: "not_applicable",
    confirmationStatus: "confirmed",
  };
  assert.equal(
    service.createProject({
      operationId: "create-project",
      projectId: "project-1",
      name: "本地 Web 项目",
      mode: "quick",
      actor,
    }).ok,
    true,
  );
  assert.equal(
    service.importMaterial({
      operationId: "import-material",
      projectId: "project-1",
      expectedProjectRevision: 0,
      materialId: "material-1",
      displayName: "材料.md",
      sourceKind: "utf8_file",
      sourceReference: "D:\\private\\customer\\material.md",
      role: "source_verified",
      trustLabel: "user_provided_untrusted",
      permissionScope: "project_only",
      content: "PRIVATE-LOCAL-WEB-MATERIAL",
      actor,
    }).ok,
    true,
  );
  assert.equal(
    service.saveWritingBrief({
      operationId: "save-brief",
      projectId: "project-1",
      expectedProjectRevision: 1,
      baseVersionId: null,
      brief,
      actor,
    }).ok,
    true,
  );
}

function staticFixture(): { root: string; cleanup(): void } {
  const root = mkdtempSync(join(tmpdir(), "wa-web-static-"));
  mkdirSync(join(root, "assets"));
  writeFileSync(
    join(root, "index.html"),
    "<!doctype html><html><head><title>Writing Agent</title></head><body><script type=\"module\" src=\"/assets/app.js\"></script></body></html>",
    "utf8",
  );
  writeFileSync(join(root, "assets", "app.js"), "export const app = true\n", "utf8");
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function bootstrapFrom(html: string): string {
  const match = html.match(
    /<meta name="writing-agent-bootstrap-capability" content="([^"]+)">/u,
  );
  assert.notEqual(match, null);
  return match?.[1] ?? "";
}

async function loadBootstrap(origin: string): Promise<{
  token: string;
  response: Response;
}> {
  const response = await fetch(`${origin}/`);
  const html = await response.text();
  return { token: bootstrapFrom(html), response };
}

async function api(
  origin: string,
  route: string,
  capability: string,
  body: Readonly<Record<string, unknown>>,
  headers: Readonly<Record<string, string>> = {},
): Promise<Response> {
  return fetch(`${origin}${route}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin,
      "x-writing-agent-protocol": String(UI_BRIDGE_PROTOCOL_VERSION),
      "x-writing-agent-capability": capability,
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

function errorCode(payload: unknown): string | undefined {
  return (payload as { error?: { code?: string } }).error?.code;
}

async function apiWithHost(
  origin: string,
  route: string,
  capability: string,
  hostHeader: string,
): Promise<{ status: number; payload: unknown }> {
  const url = new URL(route, origin);
  const body = JSON.stringify({ protocolVersion: UI_BRIDGE_PROTOCOL_VERSION });
  return new Promise((resolveResponse, rejectResponse) => {
    const request = httpRequest(
      url,
      {
        method: "POST",
        headers: {
          host: hostHeader,
          origin,
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
          "x-writing-agent-protocol": String(UI_BRIDGE_PROTOCOL_VERSION),
          "x-writing-agent-capability": capability,
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          const payload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
          resolveResponse({ status: response.statusCode ?? 0, payload });
        });
      },
    );
    request.once("error", rejectResponse);
    request.end(body);
  });
}

describe("secure local Web host", () => {
  it('saves and selects a complete prompt set through the Web bridge', async () => {
    const fixture = staticFixture();
    const workspacePath = mkdtempSync(join(tmpdir(), 'wa-web-prompt-sets-'));
    const storage = openWorkspaceStorage({ workspacePath });
    const model = { model: 'fixture', providerLabel: 'fixture', credentialReference: 'test', parameters: {} };
    const host = await startLocalWebHost({ staticRoot: fixture.root, bridgeFactory: () => createApplicationBridge({
      service: new WritingApplicationService({ storage }), workspaceId: 'web-prompt-sets', model,
    }) });
    const bridge = createWebClientBridge({ baseUrl: host.origin, bootstrapCapability: (await loadBootstrap(host.origin)).token,
      fetchImpl(input, init = {}) {
        const headers = new Headers(init.headers);
        headers.set('origin', host.origin);
        return fetch(input, { ...init, headers });
      },
    });
    try {
      const api = bridge.rolePrompts;
      assert.ok(api);
      const role = (await api.listSets()).groups.find(group => group.uses.some(use => use.id === 'workflow.draft'))!;
      const builtIn = role.sets.find(set => set.id === role.defaultId)!;
      const values = { ...builtIn.values, 'workflow.draft': '用第一个真实场景开篇。', 'workflow.revision': '围绕读者关注的变化修订。' };
      await assert.rejects(api.saveSet({ group: role.group, name: '残缺', values: { 'workflow.draft': values['workflow.draft'] } }),
        { code: 'ROLE_PROMPT_INPUT_INVALID' });
      await assert.rejects(api.setDefaultSet({ group: role.group, id: 'missing' }), { code: 'ROLE_PROMPT_VERSION_NOT_FOUND' });
      const id = await api.saveSet({ group: role.group, name: '场景写法', values });
      assert.equal(storage.getRolePromptOverride('workflow.draft'), undefined);
      await api.setDefaultSet({ group: role.group, id });
      const updated = (await api.listSets()).groups.find(group => group.group === role.group)!;
      assert.equal(updated.defaultId, id);
      assert.deepEqual(updated.sets.find(set => set.id === id), { id, name: '场景写法', values });
      assert.equal(storage.getRolePromptOverride('workflow.draft'), values['workflow.draft']);
      assert.equal(storage.getRolePromptOverride('workflow.revision'), values['workflow.revision']);
    } finally {
      bridge.dispose();
      await host.close();
      storage.close();
      fixture.cleanup();
      rmSync(workspacePath, { recursive: true, force: true });
    }
  });

  it('keeps distinct reader groups for two new conversations across a workspace restart', async () => {
    const fixture = staticFixture();
    const workspacePath = mkdtempSync(join(tmpdir(), 'wa-web-readers-'));
    let storage = openWorkspaceStorage({ workspacePath });
    const provider = new class extends ImmediateWorkflowProvider {
      protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
        const intent = intentFixtureEvents(request);
        if (intent) { yield* intent; return; }
        const tool = request.tools?.some(item => item.name === 'respond_author') ? 'respond_author' : 'respond_writing_intake';
        const reply = '一起聊聊这个想法。';
        yield { type: 'tool_call_delta', index: 0, id: request.requestId, name: tool,
          argumentsDelta: JSON.stringify(tool === 'respond_author' ? { reply } : { reply, summary: '文章想法', questions: [] }) };
        yield { type: 'completed', finishReason: 'tool_calls' };
      }
    }();
    const model = { model: 'fixture', providerLabel: 'fixture', credentialReference: 'test', parameters: {} };
    const host = await startLocalWebHost({ staticRoot: fixture.root, bridgeFactory: () => createApplicationBridge({
      service: new WritingApplicationService({ storage, provider }), workspaceId: 'web-readers', model,
    }) });
    let hostClosed = false;
    const bridge = createWebClientBridge({ baseUrl: host.origin, bootstrapCapability: (await loadBootstrap(host.origin)).token,
      fetchImpl(input, init = {}) {
        const headers = new Headers(init.headers);
        headers.set('origin', host.origin);
        return fetch(input, { ...init, headers });
      },
    });
    const readers = DEFAULT_READER_GROUP.readers.map((_, index) => ({ name: `客户 ${index + 1}`, prompt: `以客户 ${index + 1} 的身份阅读并交流感受。` }));
    try {
      assert.ok(bridge.readerLibrary);
      assert.deepEqual((await bridge.readerLibrary({ action: 'list' })).groups, [DEFAULT_READER_GROUP]);
      await assert.rejects(bridge.readerLibrary({ action: 'save', group: { name: '空组', readers: [] } }), { code: 'READER_GROUP_INPUT_INVALID' });
      await assert.rejects(bridge.readerLibrary({ action: 'delete', id: DEFAULT_READER_GROUP.id }), { code: 'READER_GROUP_BUILTIN_READ_ONLY' });
      const { savedId: firstGroup } = await bridge.readerLibrary({ action: 'save', group: { name: '读者甲组', readers } });
      const { savedId: secondGroup } = await bridge.readerLibrary({ action: 'save', group: { name: '读者乙组', readers } });
      assert.ok(firstGroup && secondGroup && firstGroup !== secondGroup);

      await assert.rejects(bridge.startConversation('这条不应创建项目', { readerGroupId: 'gone' }), { code: 'READER_GROUP_NOT_FOUND' });
      assert.deepEqual(storage.listProjects(), []);

      const sessions = [];
      for (const [operationId, readerGroupId] of [['reader-first', firstGroup], ['reader-second', secondGroup]] as const) {
        const receipt = await bridge.startConversation('聊聊城市公共空间', { operationId, readerGroupId });
        const projectId = bridge.getSnapshot().selectedProjectId;
        for (let attempt = 0; attempt < 200 && storage.getRun(receipt.runId)?.status !== 'completed'; attempt++) {
          await new Promise(resolve => setTimeout(resolve, 5));
        }
        assert.equal(storage.getRun(receipt.runId)?.status, 'completed');
        assert.equal((await bridge.readerLibrary({ action: 'selection', projectId })).selectedId, readerGroupId);
        assert.deepEqual(await bridge.startConversation('聊聊城市公共空间', { operationId, readerGroupId }), receipt);
        await assert.rejects(bridge.startConversation('聊聊城市公共空间', { operationId, readerGroupId: DEFAULT_READER_GROUP.id }), { code: 'IDEMPOTENCY_KEY_REUSED' });
        sessions.push(projectId);
      }
      const [firstProject, secondProject] = sessions;
      assert.ok(firstProject && secondProject);
      const edited = readers.map((reader, index) => index === 0 ? { ...reader, prompt: '更新后，请说说你记住了哪一段。' } : reader);
      await bridge.readerLibrary({ action: 'save', group: { id: firstGroup, name: '读者甲组更新', readers: edited } });
      assert.deepEqual(storage.getSelectedReaderGroup(firstProject).readers, edited);
      const defaultOverride = { ...DEFAULT_READER_GROUP, readers: edited };
      const savedDefault = await bridge.readerLibrary({ action: 'save', group: defaultOverride });
      assert.equal(savedDefault.savedId, DEFAULT_READER_GROUP.id);
      assert.deepEqual(savedDefault.groups.filter(group => group.id === DEFAULT_READER_GROUP.id), [defaultOverride]);
      assert.deepEqual(savedDefault.groups[0], defaultOverride);
      assert.deepEqual(storage.getSelectedReaderGroup(secondProject).readers, readers);

      bridge.dispose();
      await host.close();
      hostClosed = true;
      storage.close();
      storage = openWorkspaceStorage({ workspacePath });
      const service = new WritingApplicationService({ storage });
      assert.equal(service.readerLibrary({ action: 'selection', projectId: firstProject }).selectedId, firstGroup);
      assert.equal(service.readerLibrary({ action: 'selection', projectId: secondProject }).selectedId, secondGroup);
      assert.deepEqual(storage.getSelectedReaderGroup(firstProject).readers, edited);
      service.readerLibrary({ action: 'delete', id: firstGroup });
      assert.equal(service.readerLibrary({ action: 'selection', projectId: firstProject }).selectedId, DEFAULT_READER_GROUP.id);
      assert.deepEqual(storage.getSelectedReaderGroup(firstProject), defaultOverride);
      assert.equal(service.readerLibrary({ action: 'selection', projectId: secondProject }).selectedId, secondGroup);
      service.readerLibrary({ action: 'select', projectId: firstProject, groupId: secondGroup });
      assert.equal(storage.getSelectedReaderGroup(firstProject).id, secondGroup);
      service.readerLibrary({ action: 'select', projectId: firstProject, groupId: DEFAULT_READER_GROUP.id });
      assert.deepEqual(storage.getSelectedReaderGroup(firstProject), defaultOverride);
      assert.throws(() => service.readerLibrary({ action: 'delete', id: DEFAULT_READER_GROUP.id }), /READER_GROUP_BUILTIN_READ_ONLY/u);
    } finally {
      bridge.dispose();
      if (!hostClosed) await host.close();
      storage.close();
      fixture.cleanup();
      rmSync(workspacePath, { recursive: true, force: true });
    }
  });

  it("FH-07 preserves selected, cleared and omitted styles through Local Web conversation commands", async () => {
    const fixture = staticFixture();
    const workspacePath = mkdtempSync(join(tmpdir(), "wa-web-style-"));
    const storage = openWorkspaceStorage({ workspacePath });
    const provider = new class extends ImmediateWorkflowProvider {
      protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
        const intent = intentFixtureEvents(request);
        if (intent) { yield* intent; return; }
        const authorReply = request.tools?.some(tool => tool.name === 'respond_author');
        const reply = '先聊聊城市步行。';
        yield { type: 'tool_call_delta', index: 0, id: request.requestId, name: authorReply ? 'respond_author' : 'respond_writing_intake',
          argumentsDelta: JSON.stringify(authorReply ? { reply } : { reply, summary: '记录写作想法', questions: ['想从哪里写起？'] }) };
        yield { type: 'completed', finishReason: 'tool_calls' };
      }
    }();
    const service = new WritingApplicationService({ storage, provider });
    const profile = storage.styleProfiles().list().find(p => p.builtin)!;
    const selection = { id: profile.id, version: profile.version };
    const host = await startLocalWebHost({ staticRoot: fixture.root, bridgeFactory: () => createApplicationBridge({
      service, workspaceId: 'web-style', model: { model: 'fixture', providerLabel: 'fixture', credentialReference: 'test', parameters: {} },
    }) });
    const requests: { route: string; body: Record<string, unknown> }[] = [];
    const remote = createWebClientBridge({ baseUrl: host.origin, bootstrapCapability: (await loadBootstrap(host.origin)).token,
      fetchImpl(input, init = {}) {
        const route = new URL(String(input)).pathname;
        if (route.endsWith('/start-conversation') || route.endsWith('/start-run')) {
          requests.push({ route, body: JSON.parse(String(init.body)) });
        }
        const headers = new Headers(init.headers);
        headers.set('origin', host.origin);
        return fetch(input, { ...init, headers });
      },
    });
    const waitForSavedReply = async (runId: string) => {
      for (let i = 0; i < 200 && storage.getRun(runId)?.status !== 'completed'; i++) {
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      const run = storage.getRun(runId);
      assert.equal(run?.status, 'completed', run?.stopReason ?? undefined);
      await remote.refresh();
    };
    try {
      const text = '写一篇城市步行文章';
      const started = await remote.startConversation(text, { operationId: 'op-1', styleSelection: selection });
      assert.deepEqual(requests.at(-1)?.body.styleSelection, selection);
      const projectId = remote.getSnapshot().selectedProjectId;
      const selected = service.getProjectStyleSelection(projectId);
      assert.equal(selected?.id, selection.id);
      assert.equal(selected?.version, selection.version);
      await waitForSavedReply(started.runId);

      const continued = await remote.sendMessage('从日常路线写起', { operationId: 'keep-style' });
      assert.equal(Object.hasOwn(requests.at(-1)!.body, 'styleSelection'), false);
      assert.deepEqual(service.getProjectStyleSelection(projectId), selected);
      await waitForSavedReply(continued.runId);
      const { workspaceId, selectedSessionId: sessionId } = remote.getSnapshot();
      const owner = { workspaceId, projectId, sessionId };
      assert.deepEqual(await remote.findMessageReceipt?.('从日常路线写起', owner, 'keep-style'), { runId: continued.runId, sessionId });
      assert.equal(await remote.findMessageReceipt?.('从日常路线写起', owner, 'unknown-message'), null);
      assert.deepEqual(await remote.sendMessage('从日常路线写起', { owner, operationId: 'keep-style' }), continued);
      assert.equal(service.getProjectProjection(projectId).runs.length, 2);

      const cleared = await remote.sendMessage('写我的常走路线', { operationId: 'clear-style', styleSelection: null });
      assert.equal(requests.at(-1)?.body.styleSelection, null);
      assert.equal(service.getProjectStyleSelection(projectId), null);
      await waitForSavedReply(cleared.runId);

      await remote.startConversation(text, { operationId: 'new-no-style' }).then(({ runId }) => waitForSavedReply(runId));
      assert.equal(Object.hasOwn(requests.at(-1)!.body, 'styleSelection'), false);
      assert.equal(service.getProjectStyleSelection(remote.getSnapshot().selectedProjectId), undefined);
      await remote.startConversation(text, { operationId: 'new-clear-style', styleSelection: null }).then(({ runId }) => waitForSavedReply(runId));
      assert.equal(requests.at(-1)?.body.styleSelection, null);
      assert.equal(service.getProjectStyleSelection(remote.getSnapshot().selectedProjectId), null);
    } finally {
      remote.dispose();
      await host.close();
      storage.close();
      fixture.cleanup();
      rmSync(workspacePath, { recursive: true, force: true });
    }
  });

  it('keeps an authenticated active session alive but expires an idle one', async () => {
    const fixture = staticFixture();
    const workspacePath = mkdtempSync(join(tmpdir(), 'wa-web-lease-'));
    const storage = openWorkspaceStorage({ workspacePath });
    const service = new WritingApplicationService({ storage });
    let timestamp = Date.now(), bridges = 0;
    const host = await startLocalWebHost({ staticRoot: fixture.root, sessionTtlMs: 100, now: () => timestamp,
      bridgeFactory: () => { bridges++; return createApplicationBridge({ service, workspaceId: 'workspace-lease',
        model: { model: 'mock', providerLabel: 'test', credentialReference: null, parameters: {} } }); } });
    try {
      const bootstrap = await loadBootstrap(host.origin);
      const handshake = await api(host.origin, '/api/v6/handshake', bootstrap.token, { protocolVersion: UI_BRIDGE_PROTOCOL_VERSION });
      assert.equal(handshake.status, 200);
      const token = (await handshake.json()).capability as string;
      timestamp += 90;
      assert.equal((await api(host.origin, '/api/v6/snapshot', token, {})).status, 200);
      timestamp += 90;
      assert.equal((await api(host.origin, '/api/v6/snapshot', token, {})).status, 200);
      assert.equal(bridges, 1);
      timestamp += 101;
      assert.equal((await api(host.origin, '/api/v6/snapshot', token, {})).status, 401);
    } finally { await host.close(); storage.close(); fixture.cleanup(); rmSync(workspacePath, { recursive: true, force: true }); }
  });
  it("binds random loopback and enforces Host, Origin, protocol, one-time bootstrap, and generation", async () => {
    const fixture = staticFixture();
    const workspacePath = mkdtempSync(join(tmpdir(), "wa-web-workspace-"));
    const storage = openWorkspaceStorage({ workspacePath });
    const service = new WritingApplicationService({
      storage,
      provider: new ImmediateWorkflowProvider("local-web-test"),
    });
    seed(service);
    const logs: unknown[] = [];
    let timestamp = Date.now();
    const host = await startLocalWebHost({
      staticRoot: fixture.root,
      bridgeFactory: () =>
        createApplicationBridge({
          service,
          workspaceId: "workspace-secure",
          model: {
            model: "test-model",
            providerLabel: "测试 Provider",
            credentialReference: "SECRET_ENV_NAME",
            parameters: { temperature: 0 },
          },
        }),
      logger: (event) => logs.push(event),
      pollTimeoutMs: 10,
      sessionTtlMs: 100,
      now: () => timestamp,
    });
    try {
      const url = new URL(host.origin);
      assert.equal(url.hostname, "127.0.0.1");
      assert.ok(host.port > 0);
      const parallelHost = await startLocalWebHost({
        staticRoot: fixture.root,
        bridgeFactory: () => {
          throw new Error("UNUSED_PARALLEL_HOST");
        },
      });
      try {
        assert.notEqual(parallelHost.port, host.port);
      } finally {
        await parallelHost.close();
      }

      const first = await loadBootstrap(host.origin);
      assert.equal(first.response.status, 200);
      assert.match(
        first.response.headers.get("content-security-policy") ?? "",
        /connect-src 'self'/u,
      );
      assert.equal(first.response.headers.get("referrer-policy"), "no-referrer");

      const badOrigin = await api(
        host.origin,
        "/api/v6/handshake",
        first.token,
        { protocolVersion: UI_BRIDGE_PROTOCOL_VERSION },
        { origin: "http://evil.example" },
      );
      assert.equal(badOrigin.status, 403);
      assert.equal(errorCode(await badOrigin.json()), "ORIGIN_REJECTED");

      const badHost = await apiWithHost(
        host.origin,
        "/api/v6/handshake",
        first.token,
        "127.0.0.1:1",
      );
      assert.equal(badHost.status, 403);
      assert.equal(errorCode(badHost.payload), "HOST_REJECTED");

      const badProtocol = await api(
        host.origin,
        "/api/v6/handshake",
        first.token,
        { protocolVersion: UI_BRIDGE_PROTOCOL_VERSION },
        { "x-writing-agent-protocol": "1" },
      );
      assert.equal(badProtocol.status, 409);
      assert.equal(
        errorCode(await badProtocol.json()),
        "PROTOCOL_VERSION_MISMATCH",
      );

      const handshakeResponse = await api(
        host.origin,
        "/api/v6/handshake",
        first.token,
        { protocolVersion: UI_BRIDGE_PROTOCOL_VERSION },
      );
      assert.equal(handshakeResponse.status, 200);
      const handshake = (await handshakeResponse.json()) as {
        capability: string;
        handshake: { mock: boolean; workspaceId: string };
      };
      assert.equal(handshake.handshake.mock, false);
      assert.equal(handshake.handshake.workspaceId, "workspace-secure");
      assert.ok(handshake.capability.length >= 32);

      const reused = await api(
        host.origin,
        "/api/v6/handshake",
        first.token,
        { protocolVersion: UI_BRIDGE_PROTOCOL_VERSION },
      );
      assert.equal(reused.status, 401);
      assert.equal(errorCode(await reused.json()), "CAPABILITY_REJECTED");

      const snapshotResponse = await api(
        host.origin,
        "/api/v6/snapshot",
        handshake.capability,
        {},
      );
      assert.equal(snapshotResponse.status, 200);
      const snapshotPayload = (await snapshotResponse.json()) as {
        snapshot: { generation: number };
      };
      const createResponse = await api(
        host.origin,
        "/api/v6/command/create-project",
        handshake.capability,
        {
          generation: snapshotPayload.snapshot.generation,
          operationId: "create-project-via-host",
          name: "Host 新项目",
          mode: "quick",
          topic: "受控项目创建",
          genre: "explanatory_analysis",
          audience: "测试读者",
          targetCharacters: 1800,
          constraints: ["不得虚构数据"],
          interactionMode: "autonomous",
          authorVoice: null,
          styleReference: null,
          styleDecision: "unspecified",
          directionDecision: "tentative",
          platform: null,
          publicationGoal: "not_applicable",
          materials: [{
            name: "合成材料",
            content: "仅用于本地 Host 集成测试。",
            role: "illustrative",
            sourceKind: "pasted_text",
            sourceReference: null,
          }],
        },
      );
      assert.equal(createResponse.status, 200);
      const createPayload = (await createResponse.json()) as {
        result: { projectId: string };
      };
      assert.equal(
        storage.inspectProject(createPayload.result.projectId)?.name,
        "Host 新项目",
      );
      const staleStart = await api(
        host.origin,
        "/api/v6/command/start-run",
        handshake.capability,
        {
          generation: snapshotPayload.snapshot.generation - 1,
          operationId: "must-not-run",
          text: "不应执行",
        },
      );
      assert.equal(staleStart.status, 409);
      assert.equal(
        errorCode(await staleStart.json()),
        "STALE_CLIENT_GENERATION",
      );
      assert.deepEqual(storage.listRuns("project-1"), []);
      const freshResponse = await api(host.origin, '/api/v6/snapshot', handshake.capability, {});
      const fresh = (await freshResponse.json()) as { snapshot: { generation: number } };
      const staleOwnerStart = await api(host.origin, '/api/v6/command/start-run', handshake.capability, {
        generation: fresh.snapshot.generation,
        operationId: 'must-not-run-stale-owner', text: '另一个项目的未发送材料',
        owner: { workspaceId: 'workspace-secure', projectId: 'project-1', sessionId: 'old-session' },
      });
      assert.equal(staleOwnerStart.status, 409);
      assert.equal(errorCode(await staleOwnerStart.json()), 'DRAFT_OWNER_CHANGED');
      assert.deepEqual(storage.listRuns(createPayload.result.projectId), []);


      timestamp += 101;
      const expiredSession = await api(
        host.origin,
        "/api/v6/snapshot",
        handshake.capability,
        {},
      );
      assert.equal(expiredSession.status, 401);
      assert.equal(
        errorCode(await expiredSession.json()),
        "CAPABILITY_REJECTED",
      );

      const serializedLogs = JSON.stringify(logs);
      assert.equal(serializedLogs.includes(first.token), false);
      assert.equal(serializedLogs.includes(handshake.capability), false);
      assert.equal(serializedLogs.includes("SECRET_ENV_NAME"), false);
      assert.equal(serializedLogs.includes("PRIVATE-LOCAL-WEB-MATERIAL"), false);
      assert.equal(serializedLogs.includes("D:\\private"), false);
    } finally {
      await host.close();
      storage.close();
      fixture.cleanup();
      rmSync(workspacePath, { recursive: true, force: true });
    }
  });

  it("runs the browser Remote against the real Application bridge and replays saved state", async () => {
    const fixture = staticFixture();
    const workspacePath = mkdtempSync(join(tmpdir(), "wa-web-remote-"));
    const storage = openWorkspaceStorage({ workspacePath });
    const service = new WritingApplicationService({
      storage,
      provider: new ImmediateWorkflowProvider("local-web-test"),
    });
    seed(service);
    const settingsState: {
      current: {
        theme: "light" | "dark" | "system";
        contentFontSize: number;
      } | null;
    } = { current: null };
    const uiSettingsPersistence = {
      load: () => settingsState.current,
      save: (value: { theme: "light" | "dark" | "system"; contentFontSize: number }) => {
        settingsState.current = { ...value };
      },
    };
    const host = await startLocalWebHost({
      staticRoot: fixture.root,
      bridgeFactory: () =>
        createApplicationBridge({
          service,
          workspaceId: "workspace-remote",
          model: {
            model: "test-model",
            providerLabel: "测试 Provider",
            credentialReference: "test",
            parameters: { temperature: 0 },
          },
          pollIntervalMs: 5,
          uiSettingsPersistence,
        }),
      pollTimeoutMs: 10,
    });
    const bootstrap = await loadBootstrap(host.origin);
    const browserFetch: typeof fetch = (input, init = {}) => {
      const headers = new Headers(init.headers);
      headers.set("origin", host.origin);
      return fetch(input, { ...init, headers });
    };
    const remote = createWebClientBridge({
      baseUrl: host.origin,
      bootstrapCapability: bootstrap.token,
      fetchImpl: browserFetch,
      pollDelayMs: 5,
      operationIdFactory: () => "remote-operation",
    });
    try {
      const handshake = await remote.handshake();
      assert.equal(handshake.workspaceId, "workspace-remote");
      assert.equal(remote.getSnapshot().brief?.topic, "本地 Web 安全桥接");
      await remote.updateSettings({ theme: "dark", contentFontSize: 16 });
      assert.equal(remote.getSnapshot().settings.theme, "dark");
      const { runId } = await remote.sendMessage("请开始写作", {
        operationId: "remote-start",
      });
      for (let attempts = 0; attempts < 100; attempts += 1) {
        if (storage.getRun(runId)?.status === "completed") break;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      assert.equal(storage.getRun(runId)?.status, "completed");
      await remote.refresh();
      assert.match(remote.getSnapshot().previewDocument.body, /回归草稿/u);
      assert.equal(remote.getSnapshot().activeRunId, null);
      const traceSnapshot = remote.getSnapshot();
      const modelStep = traceSnapshot.runRecords.find(record => record.id === runId)?.diagnostics?.trace?.find(step => step.kind === 'model');
      assert.ok(modelStep, 'real runtime persisted a model request');
      const detail = await remote.getRunTraceDetail({ projectId: traceSnapshot.selectedProjectId, sessionId: traceSnapshot.selectedSessionId, runId, stepId: modelStep.id });
      assert.ok(detail.sections.some(section => section.id === 'input' && section.text.includes('messages')));
      assert.ok(detail.sections.some(section => section.id === 'schema'));
      assert.equal(remote.getSnapshot(), traceSnapshot, 'read-only details do not refresh or replace the entire snapshot');
      await assert.rejects(() => remote.getRunTraceDetail({ projectId: 'other-project', sessionId: traceSnapshot.selectedSessionId, runId, stepId: modelStep.id }), /Local bridge request failed/);
      const workingCopy = await remote.saveWorkingCopy({
        operationId: "remote-working-copy",
      });
      assert.equal(workingCopy.mode, "working_copy");
      assert.equal(remote.getSnapshot().deliveryWorkspace.exports.length, 1);
      const revision = remote.getSnapshot().revisionWorkspace;
      const firstBlock = revision.blocks[0];
      const editableBlock = revision.blocks.at(-1);
      assert.notEqual(firstBlock, undefined);
      assert.notEqual(editableBlock, undefined);
      if (
        revision.bodyVersionId !== null &&
        firstBlock !== undefined &&
        editableBlock !== undefined
      ) {
        await remote.setBlockLock(
          revision.bodyVersionId,
          firstBlock.id,
          firstBlock.contentHash,
          "lock",
          { operationId: "remote-lock" },
        );
        assert.equal(remote.getSnapshot().revisionWorkspace.blocks[0]?.locked, true);
        const proposed = await remote.proposeRevision({
          baseBodyVersionId: revision.bodyVersionId,
          instruction: "Remote 局部修改",
          edits: [{
            type: "replace",
            targetBlockId: editableBlock.id,
            baseBlockHash: editableBlock.contentHash,
            content: "通过受保护的 Local Web Host 接受局部修改。",
          }],
        }, { operationId: "remote-propose" });
        assert.equal(
          remote.getSnapshot().revisionWorkspace.proposals.at(-1)?.id,
          proposed.proposalId,
        );
        const accepted = await remote.acceptRevision(proposed.proposalId, {
          operationId: "remote-accept",
        });
        assert.equal(accepted.status, "created");
        assert.match(
          remote.getSnapshot().previewDocument.body,
          /接受局部修改/u,
        );
      }

      remote.dispose();
      const secondBootstrap = await loadBootstrap(host.origin);
      const reconnected = createWebClientBridge({
        baseUrl: host.origin,
        bootstrapCapability: secondBootstrap.token,
        fetchImpl: browserFetch,
      });
      try {
        await reconnected.handshake();
        assert.match(
          reconnected.getSnapshot().previewDocument.body,
          /接受局部修改/u,
        );
        assert.equal(storage.listRuns("project-1").length, 1);
        assert.equal(reconnected.getSnapshot().deliveryWorkspace.exports.length, 1);
        assert.equal(reconnected.getSnapshot().settings.theme, "dark");
        assert.equal(reconnected.getSnapshot().settings.contentFontSize, 16);
        await reconnected.updateSettings({ theme: "system", contentFontSize: 14 });
        assert.equal(settingsState.current?.theme, "system");
      } finally {
        reconnected.dispose();
      }
    } finally {
      remote.dispose();
      await host.close();
      storage.close();
      fixture.cleanup();
      rmSync(workspacePath, { recursive: true, force: true });
    }
  });

  it("expires capabilities without placing either token in logs", async () => {
    const fixture = staticFixture();
    let timestamp = Date.now();
    const logs: unknown[] = [];
    const host = await startLocalWebHost({
      staticRoot: fixture.root,
      bridgeFactory: () => {
        throw new Error("BRIDGE_MUST_NOT_START_FOR_EXPIRED_BOOTSTRAP");
      },
      bootstrapTtlMs: 50,
      now: () => timestamp,
      logger: (event) => logs.push(event),
    });
    try {
      const bootstrap = await loadBootstrap(host.origin);
      timestamp += 51;
      const expired = await api(
        host.origin,
        "/api/v6/handshake",
        bootstrap.token,
        { protocolVersion: UI_BRIDGE_PROTOCOL_VERSION },
      );
      assert.equal(expired.status, 401);
      assert.equal(errorCode(await expired.json()), "CAPABILITY_REJECTED");
      assert.equal(JSON.stringify(logs).includes(bootstrap.token), false);
    } finally {
      await host.close();
      fixture.cleanup();
    }
  });
});
