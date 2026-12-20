import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  DESKTOP_RPC_METHODS,
  DesktopClientBridge,
  type DesktopRendererApi,
  type DesktopRpcRequest,
  type DesktopRpcResponse,
} from "../../../packages/client-bridge/src/desktop-bridge.js";
import {
  UI_BRIDGE_PROTOCOL_VERSION,
  type BridgeSnapshot,
  type ClientBridge,
} from "../../../packages/client-bridge/src/protocol.js";

function snapshot(revision = 1, generation = 1): BridgeSnapshot {
  return {
    revision,
    generation,
    workspaceId: "desktop-workspace",
    mode: "application",
    connection: "ready",
    selectedProjectId: "",
    selectedSessionId: "",
    projects: [],
    sessions: [],
    timelineBySession: {},
    runRecords: [],
    materialProcessWorkspace: { materials: [], evidence: null, outline: null, reviews: [], notice: "" },
    previewDocument: { id: null, title: "", version: 0, status: "empty", body: "" },
    revisionWorkspace: { bodyVersionId: null, projectRevision: 0, blocks: [], versions: [], proposals: [] },
    factCheckWorkspace: { status: "not_checked", snapshot: null, assessment: null, invalidations: [], provenance: [], notice: "" },
    deliveryWorkspace: { bodyVersionId: null, projectRevision: 0, gateStatus: "not_checked", formalExportEnabled: false, exports: [], notice: "" },
    settings: { theme: "system", language: "zh-CN", contentFontSize: 14, providerLabel: "未配置模型", credentialReference: null },
    activeRunId: null,
    brief: null,
    recoverableRuns: [],
    lastError: null,
    environmentNotice: "桌面本地运行时",
    composerHint: "请先新建项目",
  };
}

class FakeDesktopApi implements DesktopRendererApi {
  readonly requests: DesktopRpcRequest[] = [];
  #listener: ((value: BridgeSnapshot) => void) | null = null;

  async invoke(request: DesktopRpcRequest): Promise<DesktopRpcResponse> {
    this.requests.push(request);
    if (request.method === "handshake") {
      return {
        ok: true,
        result: {
          protocolVersion: UI_BRIDGE_PROTOCOL_VERSION,
          clientBuild: "desktop-test",
          runtimeBuild: "runtime-test",
          capabilities: ["desktop.ipc.allowlist"],
          mock: false,
          persistsUserProjects: true,
          workspaceId: "desktop-workspace",
        },
        snapshot: snapshot(),
      };
    }
    return {
      ok: true,
      result: ["sendMessage", "startConversation", "confirmConversation"].includes(request.method) ? { runId: "run-1" } : null,
      snapshot: snapshot(this.requests.length),
    };
  }

  subscribe(listener: (value: BridgeSnapshot) => void): () => void {
    this.#listener = listener;
    return () => {
      this.#listener = null;
    };
  }

  emit(value: BridgeSnapshot): void {
    this.#listener?.(value);
  }
}

describe("Desktop renderer bridge", () => {
  for (const action of ['retry', 'extend', 'continue'] as const) {
    it(`preserves the current fact-search ${action} decision through Electron`, async () => {
      const api = new FakeDesktopApi();
      const bridge: ClientBridge = new DesktopClientBridge(api, () => 'search-operation');
      try {
        await bridge.handshake();
        const factSearchDecision = { requestId: 'current-search-request', action };
        await bridge.resumeRun('waiting-run', 'resume', { factSearchDecision });
        assert.deepEqual(api.requests.at(-1), {
          protocolVersion: UI_BRIDGE_PROTOCOL_VERSION,
          method: 'resumeRun',
          args: ['waiting-run', 'resume', { operationId: 'search-operation', factSearchDecision }],
        });
        assert.equal(api.requests.some(request => request.method === 'sendMessage'), false);
      } finally { bridge.dispose(); }
    });
  }
  it("preserves explicit checkpoint approval through Electron without a synthetic author reply", async () => {
    const api = new FakeDesktopApi();
    const bridge: ClientBridge = new DesktopClientBridge(api, () => 'checkpoint-operation');
    await bridge.handshake();
    const checkpointApproval = { eventSeq: 42, bodyVersionId: 'body-v1', briefVersionId: 'brief-v1' };
    await bridge.resumeRun('waiting-run', 'resume', { checkpointApproval });
    assert.deepEqual(api.requests.at(-1)?.args, ['waiting-run', 'resume', {
      operationId: 'checkpoint-operation', checkpointApproval,
    }]);
    assert.equal(api.requests.some(request => request.method === 'sendMessage'), false);
    bridge.dispose();
  });
  for (const feedback of ['这不是标题，请重新拟三个，正文不要改', '提纲第二部分换个角度', '补充事实：授权材料中只有两项结论']) {
    it(`preserves checkpoint feedback through the desktop transport: ${feedback}`, async () => {
      const api = new FakeDesktopApi();
      const bridge: ClientBridge = new DesktopClientBridge(api, () => 'checkpoint-operation');
      await bridge.handshake();
      await bridge.resumeRun('waiting-run', 'resume', { feedback });
      assert.deepEqual(api.requests.at(-1)?.args, ['waiting-run', 'resume', { operationId: 'checkpoint-operation', feedback }]);
      bridge.dispose();
    });
  }
  it("allows every user-facing writing command through the Electron ingress", () => {
    for (const method of [
      "selectProject",
      "updateBrief",
      "confirmBrief",
      "startConversation",
      "confirmConversation",
      "runFactCheck",
      "configureNextPrompt",
      "nextPromptSuggestion",
      "nextPromptHistory",
      "failureAnalysisStatus",
      "configureFailureAnalysisModel",
      "analyzeRunFailure",
      "backupWorkspace",
      "selectWorkspaceRestoreBackup",
      "applyWorkspaceRestore",
      "deleteProject",
    ] as const) {
      assert.equal(DESKTOP_RPC_METHODS.includes(method), true, method);
    }
  });

  it("uses versioned allowlisted RPC without exposing an arbitrary channel", async () => {
    const api = new FakeDesktopApi();
    const bridge = new DesktopClientBridge(api, () => "operation-1");
    const handshake = await bridge.handshake();
    assert.equal(handshake.protocolVersion, UI_BRIDGE_PROTOCOL_VERSION);
    assert.equal(bridge.getSnapshot().workspaceId, "desktop-workspace");

    const result = await bridge.sendMessage("开始写作");
    assert.equal(result.runId, "run-1");
    assert.deepEqual(api.requests.map((request) => request.method), [
      "handshake",
      "sendMessage",
    ]);
    assert.deepEqual(api.requests[1]?.args, ["开始写作", { operationId: "operation-1", owner: { workspaceId: "desktop-workspace", projectId: "", sessionId: "" } }]);
    bridge.dispose();
  });

  it("selects a project without requiring an existing session", async () => {
    const api = new FakeDesktopApi();
    const bridge = new DesktopClientBridge(api);
    await bridge.handshake();

    await bridge.selectProject("project-empty");

    assert.deepEqual(api.requests.at(-1), {
      protocolVersion: UI_BRIDGE_PROTOCOL_VERSION,
      method: "selectProject",
      args: ["project-empty"],
    });
    bridge.dispose();
  });

  it("preserves the selected HTML layout across the Electron ingress", async () => {
    const api = new FakeDesktopApi();
    const bridge = new DesktopClientBridge(api, () => "operation-layout");
    await bridge.handshake();

    await bridge.exportPublication("html", { layoutPreset: "editorial" });

    assert.deepEqual(api.requests.at(-1), {
      protocolVersion: UI_BRIDGE_PROTOCOL_VERSION,
      method: "exportPublication",
      args: ["html", { operationId: "operation-layout", layoutPreset: "editorial" }],
    });
    bridge.dispose();
  });

  it('transmits a style ID and version separately from the author message', async () => {
    const api = new FakeDesktopApi(); const bridge = new DesktopClientBridge(api, () => 'style-command');
    await bridge.handshake();
    await bridge.startConversation('用户原文不变', { styleSelection: { id: 'my-style', version: 2 } });
    assert.deepEqual(api.requests.at(-1)?.args, ['用户原文不变', { operationId: 'style-command', styleSelection: { id: 'my-style', version: 2 } }]);
    await bridge.sendMessage('继续', { styleSelection: null });
    assert.deepEqual(api.requests.at(-1)?.args, ['继续', { operationId: 'style-command', styleSelection: null, owner: { workspaceId: 'desktop-workspace', projectId: '', sessionId: '' } }]);
    bridge.dispose();
  });

  it('sends reader-library commands and the selected reader group through desktop IPC', async () => {
    const api = new FakeDesktopApi();
    const bridge = new DesktopClientBridge(api, () => 'reader-command');
    await bridge.handshake();
    await bridge.readerLibrary({ action: 'selection', projectId: 'project-1' });
    assert.equal(api.requests.at(-1)?.method, 'readerLibrary');
    assert.deepEqual(api.requests.at(-1)?.args, [{ action: 'selection', projectId: 'project-1' }]);
    await bridge.startConversation('聊聊今年的工作', { readerGroupId: 'local-readers' });
    assert.deepEqual(api.requests.at(-1)?.args, ['聊聊今年的工作', { operationId: 'reader-command', readerGroupId: 'local-readers' }]);
    bridge.dispose();
  });

  it("ignores stale events and rejects another workspace", async () => {
    const api = new FakeDesktopApi();
    const bridge = new DesktopClientBridge(api);
    await bridge.handshake();
    const unsubscribe = bridge.subscribe(() => undefined);
    api.emit(snapshot(4, 2));
    api.emit(snapshot(3, 2));
    assert.equal(bridge.getSnapshot().revision, 4);
    assert.throws(
      () => api.emit({ ...snapshot(5, 2), workspaceId: "other-workspace" }),
      /WORKSPACE_SCOPE_MISMATCH/u,
    );
    unsubscribe();
    bridge.dispose();
  });
});

it('rejects a stale draft owner before desktop IPC dispatch', async () => {
  const api = new FakeDesktopApi();
  const bridge = new DesktopClientBridge(api);
  await bridge.handshake();
  const before = api.requests.length;
  await assert.rejects(bridge.sendMessage('other project text', { owner: { workspaceId: 'desktop-workspace', projectId: 'stale-project', sessionId: 'stale-session' } }), error => (error as {code: string}).code === 'DRAFT_OWNER_CHANGED');
  assert.equal(api.requests.length, before);
  bridge.dispose();
});
