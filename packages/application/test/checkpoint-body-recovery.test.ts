import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { ModelProviderBase, type ModelRequest, type ProviderStreamEvent } from "../../runtime/llm/src/index.js";
import { openWorkspaceStorage } from "../../storage/src/index.js";
import { WritingApplicationService } from "../src/index.js";
import { createWritingWorkflowTools, pendingStageCheckpoint, stageMarker } from "../src/workflow-tools.js";
import { collaborationState, publicStageFixtureEvents } from "./collaboration-fixture.js";
import { withCheckpointIntent, withIntentFixture } from "./intent-fixture.js";
import { createApplicationBridge } from '../../client-bridge/src/application-bridge.js';
import { DesktopClientBridge } from '../../client-bridge/src/desktop-bridge.js';
import { dispatchDesktopRpc } from '../../../apps/desktop/src/rpc-host.js';
import { createBuiltinReadTools, createToolPermissionGrant, ToolRegistry } from '../../runtime/tools/src/index.js';
import type { RuntimeEvent } from '../../runtime/session/src/index.js';
import { contentHash, type ArtifactVersion } from '../../writing-core/src/index.js';
import { resumedArtifactReadProgress } from '../src/artifact-read-progress.js';

it('requires every byte-bounded ledger page from the same version after resume', async () => {
  const content = '场景🎤 "原句"\n'.repeat(8000);
  const version: ArtifactVersion = { id: 'ledger', projectId: 'project', artifactId: 'evidence', kind: 'evidence', logicalKey: 'main',
    content, contentHash: contentHash(content), actor: { kind: 'agent', id: 'research', runId: 'r' }, parentVersionIds: [],
    requestSnapshotId: null, createdEventSeq: 1, createdAt: '2026-11-29T00:00:00Z', operationId: 'save', reason: 'research' };
  const getVersion = (id: string) => id === version.id ? version : null;
  const registry = ToolRegistry.create(createBuiltinReadTools({ versions: { getArtifactVersion: getVersion },
    materials: { listMaterials: () => [], getMaterial: () => null } }));
  const context = { projectId: 'project', runId: 'r', operationId: 'read', expectedBodyVersionId: null,
    abortSignal: new AbortController().signal, permissionGrant: createToolPermissionGrant({ projectId: 'project', runId: 'r', permissions: ['artifact:read'] }) };
  const receipts: RuntimeEvent[] = [], parts: string[] = [];
  let offset = 0;
  do {
    const args = offset ? { versionId: version.id, offset } : { versionId: version.id };
    const result = await registry.execute({ id: 'read-' + offset, name: 'read_artifact_version', arguments: args, rawArguments: JSON.stringify(args) }, context);
    assert.ok(result.ok && result.outputBytes <= 65536);
    const page = result.result as { offset: number; nextOffset: number; totalChars: number; content: string; truncated: boolean };
    assert.equal(page.offset, offset);
    assert.ok(page.nextOffset > offset);
    offset = page.nextOffset;
    parts.push(page.content);
    receipts.push({ id: 'r' + offset, runId: 'r', projectId: 'project', operationId: 'read', projectSeq: receipts.length + 1,
      occurredAt: version.createdAt, type: 'tool.completed', payload: { result } });
    if (!page.truncated) break;
  } while (receipts.length < 12);
  assert.ok(receipts.length >= 3);
  assert.equal(parts.join(''), content);
  const complete = (events: RuntimeEvent[]) => resumedArtifactReadProgress(events, getVersion).get(version.id)?.complete === true;
  assert.equal(complete(receipts), true);
  assert.equal(complete([receipts[0]!, receipts[0]!, ...receipts.slice(2)]), false, 'a duplicate cannot fill an interior gap');
  assert.equal(complete([...receipts.slice(0,-1), { ...receipts[0]!, type: 'run.resumed' }, receipts.at(-1)!]), false);
  const last = receipts.at(-1)!;
  const envelope = last.payload.result as { result: Record<string, unknown> };
  for (const override of [{contentHash:'old'}, {content:'替换'}, {versionId:'unbound'}]) {
    assert.equal(complete([...receipts.slice(0,-1), { ...last, payload: {result: {...envelope, result: {...envelope.result,...override}}} }]), false);
  }
});

class RecoveryProvider extends ModelProviderBase {
  readonly requests: ModelRequest[] = [];
  stub?: (request: ModelRequest, state: NonNullable<ReturnType<typeof collaborationState>>) => readonly ProviderStreamEvent[] | undefined;
  constructor() {
    super("checkpoint-recovery", "1.0.0", {
      protocol: "mock",
      tools: "supported",
      streaming: "supported",
      usage: "unknown",
    });
  }

  protected async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
    this.requests.push(structuredClone(request));
    const state = collaborationState(request);
    if (state === null) {
      yield { type: "text_delta", delta: "继续当前流程。" };
      yield { type: "completed", finishReason: "stop" };
      return;
    }
    const overridden = this.stub?.(request, state);
    if (overridden) { yield* overridden; return; }
    const alreadyReady = request.messages.some((message) =>
      message.role === "tool" && message.name === "assess_writing_readiness" &&
      JSON.parse(message.content).ok === true,
    );
    let name: string;
    let args: unknown;
    if (state.actor === "director") {
      const readIds = request.messages.flatMap((message) =>
        message.role === "tool" && message.name === "read_artifact_version"
          ? [JSON.parse(message.content).result?.versionId]
          : [],
      );
      const unread = !state.ready
        ? state.unreadArtifactVersionIds.find((id) => !readIds.includes(id))
        : undefined;
      if (unread !== undefined) {
        yield {
          type: "tool_call_delta",
          index: 0,
          id: `read-${request.requestId}`,
          name: "read_artifact_version",
          argumentsDelta: JSON.stringify({ versionId: unread }),
        };
        yield { type: "completed", finishReason: "tool_calls" };
        return;
      }
      if (!state.ready && !alreadyReady) {
        name = "assess_writing_readiness";
        args = { status: "ready", reason: "输入完整", questions: [] };
      } else {
        name = "director_decide";
        args = {
          action: state.nextStage === null ? "finish" : "dispatch",
          stage: state.nextStage,
          reason: "按当前已确认版本继续。",
          questions: [],
        };
      }
    } else if (state.actor === 'research' && !state.ready) {
      name = 'assess_writing_readiness';
      args = { status: 'ready', reason: '已读取本地材料', questions: [] };
    } else if (state.stage === "fact_check") {
      name = "submit_fact_check";
      args = { claims: [], noFactualClaimsReason: "没有外部事实主张。" };
    } else {
      name = "submit_writing_stage";
      args = {
        stage: state.stage,
        content: state.stage === "research"
          ? '{"claims":[],"notes":"无外部事实"}'
          : state.stage?.startsWith("review_")
            ? `${state.stage} 审校意见`
            : `# 当前稿件\n\n${state.stage} 正文。`,
      };
    }
    const publicEvents = publicStageFixtureEvents(request, name, args);
    if (publicEvents !== null) {
      yield* publicEvents;
      return;
    }
    yield {
      type: "tool_call_delta",
      index: 0,
      id: `${name}-${request.requestId}`,
      name,
      argumentsDelta: JSON.stringify(args),
    };
    yield { type: "completed", finishReason: "tool_calls" };
  }
}

function setup(options: { maxRetries?: number; includeMaterial?: boolean; mode?: 'quick' | 'deep';
  interactionMode?: 'autonomous' | 'co_creation'; researchConfirmationRequired?: boolean } = {}) {
  const workspacePath = mkdtempSync(join(tmpdir(), "checkpoint-body-recovery-"));
  const storage = openWorkspaceStorage({ workspacePath });
  const provider = new RecoveryProvider();
  const app = new WritingApplicationService({ storage, provider: withIntentFixture(provider),
    researchConfirmationRequired: options.researchConfirmationRequired ?? false });
  const actor = { kind: "user", id: "u" } as const;
  app.createProject({ operationId: "project", projectId: "p", name: "test", mode: options.mode ?? 'deep', actor });
  const materialIds = options.includeMaterial ? ['local-source'] : [];
  if (options.includeMaterial) assert.ok(app.importMaterial({ projectId: 'p', operationId: 'material', materialId: 'local-source',
    expectedProjectRevision: storage.inspectProject('p')!.revision, actor, sourceKind: 'pasted_text', displayName: '窗边记录',
    content: '周日傍晚，我在窗边听到风吹动梧桐。', sourceReference: null, role: 'user_firsthand',
    trustLabel: 'user_provided_untrusted', permissionScope: 'project_only' }).ok);
  const brief = app.saveWritingBrief({
    operationId: "brief",
    projectId: "p",
    expectedProjectRevision: storage.inspectProject("p")!.revision,
    baseVersionId: null,
    actor,
    brief: {
      schemaVersion: 1,
      topic: "当前稿件",
      genre: "narrative_observation",
      audience: "读者",
      lengthTarget: { targetCharacters: 800 },
      materialIds,
      constraints: [],
      interactionMode: options.interactionMode ?? "co_creation",
      authorAuthorization: {
        voice: "克制",
        styleReference: null,
        styleDecision: "user_confirmed",
        directionDecision: "user_confirmed",
        firsthandMaterialIds: [],
      },
      platform: null,
      publicationGoal: "not_applicable",
      confirmationStatus: "confirmed",
    },
  });
  assert.equal(brief.ok, true);
  const input = {
    projectId: "p",
    expectedProjectRevision: storage.inspectProject("p")!.revision,
    expectedBriefVersionId: storage.inspectProject("p")!.currentBriefVersionId!,
    model: "mock",
    parameters: {},
    budget: { maxModelRequests: 80, maxToolCalls: 100, maxRetriesPerRequest: options.maxRetries ?? 0, maxMajorRevisions: 1 },
  };
  return {
    storage,
    app,
    provider,
    input,
    workspacePath,
    close() {
      storage.close();
      rmSync(workspacePath, { recursive: true, force: true });
    },
  };
}

async function approveCurrentCheckpoint(f: ReturnType<typeof setup>, runId: string, operationId: string) {
  return f.app.resumeDraft(withCheckpointIntent(f.storage, {
    ...f.input,
    runId,
    operationId,
    decision: "resume",
    userInstruction: "确认以当前保存版本继续",
    expectedProjectRevision: f.storage.inspectProject("p")!.revision,
  })).result;
}

async function connectDesktop(service: WritingApplicationService, f: ReturnType<typeof setup>, sessionId: string) {
  const local = createApplicationBridge({ service, workspaceId: 'recovery', model: { model: 'mock', providerLabel: 'mock',
    credentialReference: 'mock', parameters: f.input.parameters, budget: f.input.budget } });
  const desktop = new DesktopClientBridge({ invoke: request => dispatchDesktopRpc(local, request),
    subscribe: listener => local.subscribe(() => listener(local.getSnapshot())) });
  await desktop.handshake();
  await desktop.selectSession('p', sessionId);
  return { desktop, close() { desktop.dispose(); local.dispose(); } };
}

async function waitForRun(storage: ReturnType<typeof openWorkspaceStorage>, runId: string) {
  for (let attempt = 0; attempt < 200 && storage.getRun(runId)?.status === 'running'; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.notEqual(storage.getRun(runId)?.status, 'running');
}

it('quick autonomous writing confirms even the empty saved research ledger before outlining', async () => {
  const f = setup({ mode: 'quick', interactionMode: 'autonomous', researchConfirmationRequired: true });
  let connected: Awaited<ReturnType<typeof connectDesktop>> | undefined;
  try {
    const run = await f.app.runDraft(f.input);
    const wait = f.storage.listRunEvents(run.runId).findLast(event => event.type === 'run.waiting_user');
    assert.equal(wait?.payload.stage, 'research');
    assert.equal(wait?.payload.nextStage, 'outline');
    assert.equal(wait?.payload.artifactVersionId, f.storage.inspectProject('p')!.currentEvidenceVersionId);
    assert.equal(f.provider.requests.some(request => collaborationState(request)?.actor === 'outline'), false);
    assert.throws(() => f.app.resumeDraft({ ...f.input, expectedProjectRevision: f.storage.inspectProject('p')!.revision,
      runId: run.runId, operationId: 'skip-author', decision: 'resume' }), { code: 'CHECKPOINT_DECISION_REQUIRED' });

    connected = await connectDesktop(f.app, f, run.sessionId);
    const snapshot = connected.desktop.getSnapshot();
    const card = snapshot.timelineBySession[run.sessionId]?.find(item => item.kind === 'message' && item.stage === 'research');
    assert.ok(card?.kind === 'message' && card.researchLedger);
    assert.match(card.body, /没有找到可入账的资料/u);
    assert.deepEqual(card.researchLedger.sources, []);
    assert.match(card.researchLedger.notes, /无外部事实/u);
    const approval = snapshot.recoverableRuns.find(recovery => recovery.runId === run.runId)?.checkpointApproval;
    assert.ok(approval);
    await connected.desktop.resumeRun(run.runId, 'resume', { operationId: 'approve-empty-ledger', checkpointApproval: approval });
    await waitForRun(f.storage, run.runId);
    assert.ok(f.provider.requests.some(request => collaborationState(request)?.actor === 'outline'));
  } finally { connected?.close(); f.close(); }
});

it('an author research change invalidates the earlier confirmation card and pauses on the updated ledger', async () => {
  const f = setup({ mode: 'quick', researchConfirmationRequired: true });
  try {
    const run = await f.app.runDraft(f.input);
    const first = f.app.getCheckpointApproval('p', run.runId);
    assert.ok(first);
    const userInstruction = '先补查风声与梧桐的公开观察记录。';
    const next = await f.app.resumeDraft(withCheckpointIntent(f.storage, { ...f.input, runId: run.runId, operationId: 'request-research-change',
      expectedProjectRevision: f.storage.inspectProject('p')!.revision, decision: 'resume', userInstruction }, 'revise_checkpoint')).result;
    assert.equal(f.storage.getRun(next.runId)?.stopReason, 'CO_CREATION_CHECKPOINT', JSON.stringify(next));
    const wait = f.storage.listRunEvents(run.runId).findLast(event => event.type === 'run.waiting_user');
    assert.equal(wait?.payload.stage, 'research');
    assert.ok(wait && wait.projectSeq > first.eventSeq);
    assert.ok(f.storage.listArtifactVersions('p', 'report', `workflow-invalidated:${run.runId}`)
      .some(version => JSON.parse(version.content).researchChangeRequest === userInstruction));
    assert.equal(f.provider.requests.some(request => collaborationState(request)?.actor === 'outline'), false);
    await assert.rejects(f.app.approveStageCheckpoint({ projectId: 'p', runId: run.runId, operationId: 'stale-research-approval', approval: first }), /已变化/u);
  } finally { f.close(); }
});

for (const scenario of ['live-marker-failure', 'live-after-two-rejections', 'restart-after-body', 'restart-after-marker', 'author-edited'] as const) {
  it(`reconciles an already saved draft through its original submission (${scenario})`, async () => {
    const f = setup({ mode: 'quick' });
    let reopened: ReturnType<typeof openWorkspaceStorage> | undefined;
    let desktop: Awaited<ReturnType<typeof connectDesktop>> | undefined;
    try {
      const live = scenario.startsWith('live-');
      if (scenario === 'live-after-two-rejections') {
        const rejected = ['正在撰写正文。', '仍在保存正文。'];
        f.provider.stub = (_request, state) => {
          const status = state.actor === 'draft' ? rejected.shift() : undefined;
          return status ? [{ type: 'text_delta', delta: status }, { type: 'completed', finishReason: 'stop' }] : undefined;
        };
      }
      const first = await f.app.runDraft(f.input);
      const markerKey = `workflow:${first.runId}:draft`;
      const commit = f.storage.commitArtifactVersion.bind(f.storage);
      let failedMarker = false;
      f.storage.commitArtifactVersion = command => {
        if (!failedMarker && command.logicalKey === markerKey && scenario !== 'restart-after-marker') {
          failedMarker = true;
          assert.ok(f.storage.inspectProject('p')!.latestBodyVersionId);
          throw new Error('simulated marker write failure');
        }
        return commit(command);
      };
      const settle = f.storage.settleRuntimeOperation.bind(f.storage);
      if (!live) {
        f.storage.settleRuntimeOperation = command => {
          if (command.runId === first.runId && (command.eventType === 'tool.completed' || command.eventType === 'tool.failed') &&
              f.storage.inspectProject('p')!.latestBodyVersionId &&
              f.storage.listRunEvents(first.runId).some(event => event.operationId === command.operationId &&
                event.type === 'tool.requested' && event.payload.actor === 'draft')) throw new Error('simulated process loss');
          return settle(command);
        };
        await assert.rejects(approveCurrentCheckpoint(f, first.runId, 'approve-outline'), /simulated process loss/u);
      } else {
        await approveCurrentCheckpoint(f, first.runId, 'approve-outline');
      }
      const originalBody = f.storage.listArtifactVersions('p', 'body', 'main')[0]!;
      const originalOperation = originalBody.operationId.replace(/:artifact$/u, '');
      const draftRequests = () => f.provider.requests.filter(request => collaborationState(request)?.actor === 'draft').length;
      let storage = f.storage;
      let authorVersionId: string | undefined;
      if (!live) {
        reopened = openWorkspaceStorage({ workspacePath: f.workspacePath });
        storage = reopened;
        const restarted = new WritingApplicationService({ storage, provider: withIntentFixture(f.provider) });
        assert.equal(restarted.recoverWorkspace()[0]?.runId, first.runId);
        assert.equal(storage.getRun(first.runId)?.status, 'interrupted');
        if (scenario === 'author-edited') {
          const edited = restarted.saveBody({ projectId: 'p', operationId: 'author-edit',
            expectedProjectRevision: storage.inspectProject('p')!.revision, baseBodyVersionId: originalBody.id,
            content: '# 作者保存的稿件\n\n作者已经补写了窗边的细节。', reason: 'author-edit', actor: { kind: 'user', id: 'u' } });
          assert.ok(edited.ok);
          authorVersionId = storage.inspectProject('p')!.latestBodyVersionId!;
        }
        desktop = await connectDesktop(restarted, f, first.sessionId);
        const recovery = desktop.desktop.getSnapshot().recoverableRuns.find(run => run.runId === first.runId)!;
        assert.equal(recovery.stopReason, 'PROCESS_INTERRUPTED');
        await desktop.desktop.resumeRun(first.runId, 'resume', { operationId: 'recover-draft' });
        await waitForRun(storage, first.runId);
      }
      assert.equal(draftRequests(), scenario === 'live-after-two-rejections' ? 3 : 1, 'recovering a saved body never requests a new draft');
      const markers = storage.listArtifactVersions('p', 'report', markerKey);
      const receipts = storage.listRunEvents(first.runId).filter(event => event.type === 'tool.completed' &&
        event.payload.recoveryOfOperationId === originalOperation);
      if (authorVersionId) {
        assert.equal(storage.inspectProject('p')!.latestBodyVersionId, authorVersionId);
        assert.equal(storage.listArtifactVersions('p', 'body', 'main').length, 2);
        assert.equal(storage.getRun(first.runId)?.stopReason, 'DRAFT_SUBMISSION_RECOVERY_REQUIRED');
        assert.equal(storage.listRunEvents(first.runId).findLast(e => e.type === 'run.waiting_user')?.payload.validationCode, 'BASE_VERSION_CONFLICT');
        assert.equal(markers.length, 0);
        assert.equal(receipts.length, 0);
      } else {
        assert.equal(storage.getRun(first.runId)?.stopReason, 'CO_CREATION_CHECKPOINT');
        assert.equal(storage.listArtifactVersions('p', 'body', 'main').length, 1);
        assert.equal(markers.length, 1);
        assert.equal(markers[0]!.operationId, `${originalOperation}:marker`);
        assert.equal(JSON.parse(markers[0]!.content).artifactVersionId, originalBody.id);
        assert.equal(receipts.length, 1);
        assert.match(JSON.stringify(receipts[0]!.payload.result), /"stage":"draft"/u);
        assert.equal(storage.listRunEvents(first.runId).findLast(e => e.type === 'run.waiting_user')?.payload.stage, 'draft');
        if (desktop) {
          await desktop.desktop.refresh();
          const timeline = desktop.desktop.getSnapshot().timelineBySession[first.sessionId] ?? [];
          const draftMessages = timeline.filter(item => item.kind === 'message' && item.stage === 'draft' && item.body.includes('已保存'));
          assert.equal(draftMessages.length, 1, JSON.stringify(timeline.map(item => item.kind === 'message' ? { stage: item.stage, body: item.body.slice(0, 140) } : item)));
        }
      }
    } finally { desktop?.close(); reopened?.close(); f.close(); }
  });
}

for (const [stage, reason, legacy] of [
  ['outline', 'MODEL_OUTPUT_TRUNCATED', false], ['draft', 'MODEL_OUTPUT_TRUNCATED', false],
  ['research', 'MODEL_REQUIRED_TOOL_MISSING', false], ['draft', 'MODEL_OUTPUT_TRUNCATED', true],
] as const) {
  it(`retries ${stage} after ${reason} through the desktop (${legacy ? 'previous release' : 'new run'})`, async () => {
    const f = setup({ mode: 'quick', maxRetries: 2, includeMaterial: true });
    let connected: Awaited<ReturnType<typeof connectDesktop>> | undefined;
    try {
      let fault = true;
      f.provider.stub = (_request, state) => fault && state.actor === stage ? [
        { type: 'text_delta', delta: '仅完成一部分，没有交付成果。' },
        { type: 'completed', finishReason: stage === 'research' ? 'stop' : 'max_tokens' },
      ] : undefined;
      if (legacy) {
        const pause = f.storage.pauseRun.bind(f.storage);
        f.storage.pauseRun = input => input.reason === reason ? f.storage.finishRun({ ...input, status: 'failed', stopReason: reason }) : pause(input);
      }
      const first = await f.app.runDraft(f.input);
      if (stage === 'draft') await approveCurrentCheckpoint(f, first.runId, 'approve-outline');
      assert.equal(f.storage.getRun(first.runId)?.stopReason, reason);
      assert.equal(f.storage.getRun(first.runId)?.status, legacy ? 'failed' : 'waiting_user');
      const originalDispatch = f.storage.listRunEvents(first.runId).findLast(event => event.type === 'tool.completed' &&
        (event.payload.result as { result?: { collaboration?: { stage?: string } } })?.result?.collaboration?.stage === stage);
      assert.ok(originalDispatch);
      const stageKey = `workflow:${first.runId}:${stage}`;
      assert.equal(f.storage.listArtifactVersions('p', 'report', stageKey).length, 0);
      const before = f.storage.inspectProject('p')!;
      const materialVersion = f.storage.getMaterial('p', 'local-source')!.contentVersionId;
      connected = await connectDesktop(f.app, f, first.sessionId);
      const snapshot = connected.desktop.getSnapshot();
      const recovery = snapshot.recoverableRuns.find(run => run.runId === first.runId)!;
      assert.equal(recovery.nextStage, stage);
      assert.equal(recovery.stopReason, reason);
      fault = false;
      await connected.desktop.resumeRun(first.runId, 'resume', { operationId: 'retry-stage' });
      await waitForRun(f.storage, first.runId);
      const events = f.storage.listRunEvents(first.runId);
      const retry = events.find(event => event.operationId === 'retry-stage')!;
      assert.equal(retry.payload.preservePendingAssignment, true);
      assert.equal(retry.payload.displayInstruction, undefined);
      assert.equal(events.some(event => event.type === 'tool.completed' && event.projectSeq > retry.projectSeq &&
        (event.payload.result as { result?: { collaboration?: { stage?: string } } })?.result?.collaboration?.stage === stage), false);
      assert.equal(f.storage.listArtifactVersions('p', 'report', stageKey).length, 1);
      assert.ok(events.some(event => event.type === 'tool.completed' && event.projectSeq > retry.projectSeq &&
        (event.payload.result as { result?: { stage?: string } })?.result?.stage === stage));
      assert.equal(f.storage.getMaterial('p', 'local-source')!.contentVersionId, materialVersion);
      if (stage !== 'research') assert.equal(f.storage.inspectProject('p')!.currentEvidenceVersionId, before.currentEvidenceVersionId);
      assert.equal(f.storage.getRun(first.runId)?.stopReason, 'CO_CREATION_CHECKPOINT');
    } finally { connected?.close(); f.close(); }
  });
}

it('includes the previous same-version draft rejection in the actual manual retry request', async () => {
  const f = setup({ mode: 'quick' });
  let connected: Awaited<ReturnType<typeof connectDesktop>> | undefined;
  try {
    f.provider.stub = (request, state) => state.actor === 'draft' && !request.messages[1]?.content.includes('上次退回')
      ? [{ type: 'text_delta', delta: '正在撰写正文。' }, { type: 'completed', finishReason: 'stop' }] : undefined;
    const first = await f.app.runDraft(f.input);
    await approveCurrentCheckpoint(f, first.runId, 'approve-outline');
    assert.equal(f.storage.getRun(first.runId)?.stopReason, 'STAGE_OUTPUT_NOT_SAVED');
    const count = f.provider.requests.length;
    connected = await connectDesktop(f.app, f, first.sessionId);
    await connected.desktop.resumeRun(first.runId, 'resume', { operationId: 'retry-draft' });
    await waitForRun(f.storage, first.runId);
    const request = f.provider.requests.slice(count).find(candidate => collaborationState(candidate)?.actor === 'draft');
    assert.match(request?.messages[1]?.content ?? '', /上次退回.*STAGE_OUTPUT_IS_STATUS_ONLY.*Return the complete stage deliverable/u);
    assert.equal(f.storage.getRun(first.runId)?.stopReason, 'CO_CREATION_CHECKPOINT');
    assert.equal(f.storage.listArtifactVersions('p', 'body', 'main').length, 1);
  } finally { connected?.close(); f.close(); }
});

it('explicit approval bypasses semantic classification, persists across restart and is consumed only once', async () => {
  const f = setup();
  let bridge: ReturnType<typeof createApplicationBridge> | undefined;
  try {
    const first = await f.app.runDraft(f.input);
    const count = f.provider.requests.length;
    const approval = f.app.getCheckpointApproval('p', first.runId)!;
    await f.app.approveStageCheckpoint({ projectId: 'p', runId: first.runId, operationId: 'explicit-ok', approval });
    assert.equal(f.provider.requests.length, count, 'recording an explicit click must make zero model requests');
    const receiptRun = f.storage.getRun('checkpoint-approval:explicit-ok')!;
    assert.equal(receiptRun.status, 'completed');
    assert.equal(receiptRun.usage.modelRequests, 0);
    const receipt = JSON.parse(f.storage.listArtifactVersions('p', 'report', `author-intent:${receiptRun.id}`)[0]!.content);
    assert.equal(receipt.intent, 'approve_checkpoint');
    assert.equal(receipt.decisionSource, 'explicit_checkpoint_button');
    const restarted = new WritingApplicationService({ storage: f.storage, provider: f.provider });
    assert.equal(restarted.continuePendingHandoffs(f.input).length, 1);
    for (let n = 0; n < 200 && f.storage.getRun(first.runId)?.status === 'running'; n++) await new Promise(r => setTimeout(r, 5));
    assert.equal(f.storage.listRunEvents(first.runId).findLast(e => e.type === 'run.waiting_user')?.payload.stage, 'draft');
    assert.deepEqual(f.provider.requests.slice(count).map(request => collaborationState(request)?.actor), ['draft']);
    bridge = createApplicationBridge({ service: restarted, workspaceId: 'approval', model: {
      model: 'mock', providerLabel: 'mock', credentialReference: null, parameters: {},
    } });
    await bridge.selectSession('p', first.sessionId);
    const messages = bridge.getSnapshot().timelineBySession[first.sessionId] ?? [];
    assert.equal(messages.filter(item => item.kind === 'message' && item.role === 'user' &&
      item.body === '认可当前阶段，继续下一步').length, 1);
    assert.equal(restarted.continuePendingHandoffs(f.input).length, 0);
    await restarted.approveStageCheckpoint({ projectId: 'p', runId: first.runId, operationId: 'explicit-ok', approval });
    assert.equal(restarted.continuePendingHandoffs(f.input).length, 0, 'duplicate click does not approve the new draft');
    await assert.rejects(restarted.approveStageCheckpoint({ projectId: 'p', runId: first.runId, operationId: 'old-card', approval }), /已变化/);
  } finally { bridge?.dispose(); f.close(); }
});

it('rejects explicit approval when the displayed body changed, without creating a receipt', async () => {
  const f = setup();
  try {
    const first = await f.app.runDraft(f.input);
    await approveCurrentCheckpoint(f, first.runId, 'outline');
    const approval = f.app.getCheckpointApproval('p', first.runId)!;
    assert.ok(approval.bodyVersionId);
    f.app.saveBody({ projectId: 'p', operationId: 'edit', expectedProjectRevision: f.storage.inspectProject('p')!.revision,
      baseBodyVersionId: approval.bodyVersionId, content: '# 改过的稿件\n\n不是刚才显示的版本。', reason: 'edit', actor: { kind: 'user', id: 'u' } });
    await assert.rejects(f.app.approveStageCheckpoint({ projectId: 'p', runId: first.runId, operationId: 'stale', approval }), /已变化/);
    assert.equal(f.storage.getRun('checkpoint-approval:stale'), null);
  } finally { f.close(); }
});

for (const concurrent of [false, true]) it(`deduplicates one checkpoint across different operation IDs (${concurrent ? 'concurrent' : 'restart'})`, async () => {
  const f = setup();
  try {
    const first = await f.app.runDraft(f.input);
    const approval = f.app.getCheckpointApproval('p', first.runId)!;
    const firstClick = f.app.approveStageCheckpoint({ projectId: 'p', runId: first.runId, operationId: 'click-a', approval });
    if (!concurrent) await firstClick;
    const restarted = new WritingApplicationService({ storage: f.storage, provider: f.provider });
    await Promise.all([firstClick, restarted.approveStageCheckpoint({ projectId: 'p', runId: first.runId, operationId: 'click-b', approval })]);
    const confirmations = f.storage.listRuns('p').filter(run => run.id.startsWith('checkpoint-approval:'));
    assert.equal(confirmations.length, 1, 'one displayed result must have only one receipt/outbox run');
    assert.equal(f.storage.listArtifactVersions('p', 'report', `author-turn:${confirmations[0]!.id}`).length, 1);
    assert.equal(restarted.continuePendingHandoffs(f.input).length, 1);
    for (let n = 0; n < 200 && f.storage.getRun(first.runId)?.status === 'running'; n++) await new Promise(r => setTimeout(r, 5));
    assert.equal(f.storage.listRunEvents(first.runId).findLast(e => e.type === 'run.waiting_user')?.payload.stage, 'draft');
    assert.equal(restarted.continuePendingHandoffs(f.input).length, 0);
    assert.equal(f.storage.listRuns('p').some(run =>
      f.storage.listArtifactVersions('p', 'report', `author-turn:${run.id}`).some(source =>
        f.storage.listArtifactVersions('p', 'report', `handoff-failure:${source.id}`).length > 0)), false);
    await assert.rejects(restarted.approveStageCheckpoint({ projectId: 'p', runId: first.runId, operationId: 'old-click', approval }), /已变化/);
  } finally { f.close(); }
});

for (const crashPoint of ['outbox', 'finish'] as const) it(`recovers an interrupted approval at ${crashPoint} without duplicating its durable decision`, async t => {
  const f = setup();
  try {
    const first = await f.app.runDraft(f.input);
    const approval = f.app.getCheckpointApproval('p', first.runId)!;
    const commit = f.storage.commitArtifactVersion.bind(f.storage);
    const finish = f.storage.finishRun.bind(f.storage);
    if (crashPoint === 'outbox') t.mock.method(f.storage, 'commitArtifactVersion', (input: Parameters<typeof commit>[0]) => {
      if (input.logicalKey === 'author-turn:checkpoint-approval:before-crash') throw new Error('PROCESS_CRASH');
      return commit(input);
    });
    else t.mock.method(f.storage, 'finishRun', (input: Parameters<typeof finish>[0]) => {
      if (input.runId === 'checkpoint-approval:before-crash') throw new Error('PROCESS_CRASH');
      return finish(input);
    });
    await assert.rejects(f.app.approveStageCheckpoint({ projectId: 'p', runId: first.runId, operationId: 'before-crash', approval }), /PROCESS_CRASH/);
    t.mock.restoreAll();
    f.storage.recoverProjectRuns('p');
    const restarted = new WritingApplicationService({ storage: f.storage, provider: f.provider });
    await restarted.approveStageCheckpoint({ projectId: 'p', runId: first.runId, operationId: 'after-crash', approval });
    assert.equal(f.storage.listRuns('p').filter(run => run.id.startsWith('checkpoint-approval:')).length, 1);
    assert.equal(f.storage.getRun('checkpoint-approval:before-crash')!.status, 'completed');
    assert.equal(f.storage.listArtifactVersions('p', 'report', 'author-intent:checkpoint-approval:before-crash').length, 1);
    assert.equal(f.storage.listArtifactVersions('p', 'report', 'author-turn:checkpoint-approval:before-crash').length, 1);
    assert.equal(restarted.continuePendingHandoffs(f.input).length, 1);
    for (let n = 0; n < 200 && f.storage.getRun(first.runId)?.status === 'running'; n++) await new Promise(r => setTimeout(r, 5));
    assert.equal(restarted.continuePendingHandoffs(f.input).length, 0);
  } finally { f.close(); }
});

it('does not reuse an interrupted operation for a changed brief', async t => {
  const f = setup();
  try {
    const first = await f.app.runDraft(f.input);
    const approval = f.app.getCheckpointApproval('p', first.runId)!;
    const commit = f.storage.commitArtifactVersion.bind(f.storage);
    t.mock.method(f.storage, 'commitArtifactVersion', (input: Parameters<typeof commit>[0]) => {
      if (input.logicalKey.startsWith('author-turn:checkpoint-approval:')) throw new Error('PROCESS_CRASH');
      return commit(input);
    });
    await assert.rejects(f.app.approveStageCheckpoint({ projectId: 'p', runId: first.runId, operationId: 'reused', approval }), /PROCESS_CRASH/);
    t.mock.restoreAll();
    f.storage.recoverProjectRuns('p');
    const project = f.storage.inspectProject('p')!;
    const brief = f.storage.getWritingBriefVersion(project.currentBriefVersionId!)!.brief;
    assert.equal(f.app.saveWritingBrief({ projectId: 'p', operationId: 'new-brief', expectedProjectRevision: project.revision,
      baseVersionId: project.currentBriefVersionId, actor: { kind: 'user', id: 'u' }, brief: { ...brief, constraints: ['新的要求'] } }).ok, true);
    const updated = f.app.getCheckpointApproval('p', first.runId)!;
    assert.notEqual(updated.briefVersionId, approval.briefVersionId);
    await assert.rejects(f.app.approveStageCheckpoint({ projectId: 'p', runId: first.runId, operationId: 'reused', approval: updated }),
      error => (error as { code?: string }).code === 'IDEMPOTENCY_CONFLICT');
  } finally { f.close(); }
});

it('recovers legacy misclassified approval at central revision through a bound UI action, without disabling the rework gate', async () => {
  const f = setup();
  let bridge: ReturnType<typeof createApplicationBridge> | undefined;
  try {
    const first = await f.app.runDraft(f.input);
    for (let n = 0; n < 4; n++) await approveCurrentCheckpoint(f, first.runId, `step-${n}`);
    assert.equal(f.storage.listRunEvents(first.runId).findLast(e => e.type === 'run.waiting_user')?.payload.stage, 'central_revision');
    await f.app.resumeDraft(withCheckpointIntent(f.storage, { ...f.input, runId: first.runId, operationId: 'legacy-wrong-intent',
      decision: 'resume', userInstruction: '提纲改成对比结构', expectedProjectRevision: f.storage.inspectProject('p')!.revision })).result;
    assert.equal(f.storage.getRun(first.runId)?.stopReason, 'TOOL_FAILURE_LOOP');
    assert.equal(f.storage.listRunEvents(first.runId).findLast(e => e.type === 'run.waiting_user')?.payload.validationCode, 'CHECKPOINT_REWORK_REQUIRED');
    bridge = createApplicationBridge({ service: f.app, workspaceId: 'recovery', initialProjectId: 'p',
      model: { model: 'mock', parameters: {}, providerLabel: 'mock', credentialReference: 'test', budget: f.input.budget } });
    const recovery = bridge.getSnapshot().recoverableRuns.find(r => r.runId === first.runId)!;
    assert.ok(recovery.checkpointApproval, 'a legacy blocked confirmation must offer an explicit decision, not a blind retry');
    await bridge.resumeRun(first.runId, 'resume', { operationId: 'corrected-approval', checkpointApproval: recovery.checkpointApproval });
    for (let n = 0; n < 200 && f.storage.getRun(first.runId)?.status === 'running'; n++) await new Promise(r => setTimeout(r, 5));
    assert.equal(f.storage.getRun(first.runId)?.stopReason, 'CO_CREATION_CHECKPOINT');
    assert.equal(f.storage.listRunEvents(first.runId).findLast(e => e.type === 'run.waiting_user')?.payload.stage, 'language_review');
    assert.equal(f.storage.listArtifactVersions('p', 'report', `workflow:${first.runId}:fact_check`).length, 0, 'new polished body still requires approval');
  } finally { bridge?.dispose(); f.close(); }
});

it('sends the explicitly approved central revision to language review after required reads', async () => {
  const f = setup();
  let connected: Awaited<ReturnType<typeof connectDesktop>> | undefined;
  try {
    const run = await f.app.runDraft(f.input);
    for (let n = 0; n < 4; n++) await approveCurrentCheckpoint(f, run.runId, `advance-to-revision-${n}`);
    const marker = stageMarker(f.storage, 'p', run.runId, 'central_revision')!;
    const bodyId = f.storage.inspectProject('p')!.latestBodyVersionId!;
    assert.equal(JSON.parse(marker.content).artifactVersionId, bodyId);
    connected = await connectDesktop(f.app, f, run.sessionId);
    const approval = connected.desktop.getSnapshot().recoverableRuns.find(run => run.checkpointStage === 'central_revision')?.checkpointApproval;
    assert.ok(approval);
    const requestCount = f.provider.requests.length;
    await connected.desktop.resumeRun(run.runId, 'resume', { operationId: 'approve-revision-from-desktop', checkpointApproval: approval });
    await waitForRun(f.storage, run.runId);
    const requests = f.provider.requests.slice(requestCount);
    assert.equal(collaborationState(requests[0]!)?.actor, 'language_review');
    assert.equal(collaborationState(requests[0]!)?.baseBodyVersionId, bodyId);
    const events = f.storage.listRunEvents(run.runId);
    const resumed = events.findLast(event => event.type === 'run.resumed')!;
    const after = events.filter(event => event.projectSeq > resumed.projectSeq);
    const reviewedAt = after.find(event => event.type === 'request.dispatch_attempted' && event.payload.actor === 'language_review')!.projectSeq;
    assert.ok(after.some(event => event.type === 'tool.completed' && event.projectSeq < reviewedAt &&
      (event.payload.result as any)?.toolName === 'read_artifact_version' && (event.payload.result as any)?.result?.versionId === bodyId));
    assert.equal(stageMarker(f.storage, 'p', run.runId, 'central_revision')?.id, marker.id);
    assert.equal(after.some(event => event.type === 'tool.requested' && event.payload.toolName === 'director_rework'), false);
  } finally { connected?.close(); f.close(); }
});

for (const laterChange of ['none', 'resume', 'author-turn'] as const) it(`only restores a director-only invalidation of the exact approved revision (later author instructions: ${laterChange})`, async () => {
  const f = setup();
  let connected: Awaited<ReturnType<typeof connectDesktop>> | undefined;
  try {
    const run = await f.app.runDraft(f.input);
    for (let n = 0; n < 4; n++) await approveCurrentCheckpoint(f, run.runId, `advance-for-legacy-${n}`);
    const marker = stageMarker(f.storage, 'p', run.runId, 'central_revision')!;
    const bodyId = f.storage.inspectProject('p')!.latestBodyVersionId!;
    const recorded = withCheckpointIntent(f.storage, { ...f.input, runId: run.runId, operationId: 'legacy-approved-revision', decision: 'resume',
      userInstruction: '确认这版修订，继续终审' });
    f.storage.resumeRun({ projectId: 'p', runId: run.runId, operationId: recorded.operationId, decision: 'resume',
      displayInstruction: recorded.userInstruction!, checkpointDecision: { markerId: marker.id, intent: 'approve_checkpoint', receiptId: recorded.intentReceiptId! } });
    const invalidatedStages = createWritingWorkflowTools({ storage: f.storage, projectId: 'p', mode: 'deep' }).invalidate({
      projectId: 'p', runId: run.runId, operationId: 'legacy-unrequested-rework', expectedBodyVersionId: bodyId,
      abortSignal: new AbortController().signal, permissionGrant: createToolPermissionGrant({ projectId: 'p', runId: run.runId, permissions: ['workflow:submit'] }),
    }, 'central_revision');
    f.storage.recordRunEvent({ projectId: 'p', runId: run.runId, operationId: 'legacy-unrequested-rework', type: 'tool.completed',
      payload: { result: { ok: true, toolName: 'director_decide', result: { collaboration: {
        actor: 'director', stage: 'central_revision', status: 'rework', invalidatedStages: [...invalidatedStages],
      } } } } });
    f.storage.recordRunEvent({ projectId: 'p', runId: run.runId, operationId: 'legacy-second-revision', type: 'tool.completed',
      payload: { result: { ok: true, toolName: 'director_decide', result: { collaboration: { actor: 'central_revision', stage: 'central_revision', status: 'dispatched',
        decisionId: 'legacy-second-revision', inputVersionIds: [bodyId], reason: '导演自行返工', expectedBodyVersionId: bodyId } } } } });
    f.storage.pauseRun({ projectId: 'p', runId: run.runId, operationId: 'legacy-invalid-output', reason: 'STAGE_OUTPUT_NOT_SAVED',
      payload: { stage: 'central_revision', validationCode: 'REVIEW_EDITS_INVALID' } });
    assert.equal(stageMarker(f.storage, 'p', run.runId, 'central_revision'), null);
    if (laterChange === 'none') connected = await connectDesktop(f.app, f, run.sessionId);
    const revisionMessages = () => connected?.desktop.getSnapshot().timelineBySession[run.sessionId]
      ?.filter(item => item.kind === 'message' && item.stage === 'central_revision');
    const revisionStatus = () => connected?.desktop.getSnapshot().runRecords.find(record => record.id === run.runId)
      ?.stages.find(stage => stage.id === 'central_revision')?.status;
    const originalMessages = revisionMessages();
    if (connected) assert.notEqual(revisionStatus(), 'completed');

    const newInstruction = '现在请重新修改开头，再让我确认。';
    if (laterChange === 'author-turn') {
      const sibling = f.app.startAuthorTurn({ projectId: 'p', sessionId: run.sessionId, model: 'mock', parameters: {}, userInstruction: newInstruction });
      await sibling.result;
      assert.equal(f.storage.listRunEvents(sibling.runId).find(event => event.type === 'run.started')?.payload.displayInstruction, newInstruction);
    }
    const before = f.provider.requests.length;
    if (connected) {
      await connected.desktop.resumeRun(run.runId, 'resume', { operationId: 'resume-legacy-wait' });
      await waitForRun(f.storage, run.runId);
    } else {
      await f.app.resumeDraft({ ...f.input, runId: run.runId, operationId: 'resume-legacy-wait', decision: 'resume',
        expectedProjectRevision: f.storage.inspectProject('p')!.revision,
        ...(laterChange === 'resume' ? { userInstruction: newInstruction } : {}) }).result;
    }
    const requests = f.provider.requests.slice(before).map(request => collaborationState(request));
    const last = stageMarker(f.storage, 'p', run.runId, 'central_revision');
    if (laterChange !== 'none') {
      assert.notEqual(last?.reason, 'workflow-stage-restored-approved-central-revision');
      assert.ok(requests.some(request => request?.actor === 'central_revision'));
      assert.equal(requests.some(request => request?.actor === 'language_review'), false);
    } else {
      assert.equal(last?.reason, 'workflow-stage-restored-approved-central-revision');
      assert.equal(JSON.parse(last!.content).artifactVersionId, bodyId);
      assert.equal(requests[0]?.actor, 'language_review');
      assert.equal(requests[0]?.baseBodyVersionId, bodyId);
      assert.equal(requests.some(request => request?.actor === 'central_revision'), false);
      await connected!.desktop.refresh();
      assert.equal(revisionStatus(), 'completed');
      assert.equal(originalMessages?.length, 1);
      assert.deepEqual(revisionMessages(), originalMessages, 'recovery retains the original revision message and its timing');
    }
  } finally { connected?.close(); f.close(); }
});

for (const checkpointStage of ['outline', 'draft']) it(`classifies the new reply against the saved ${checkpointStage} instead of replaying handled objections`, async () => {
  const f = setup();
  try {
    const first = await f.app.runDraft({ ...f.input, userInstruction: '旧意见：反复提及整理稿，请改好。' });
    if (checkpointStage === 'draft') await approveCurrentCheckpoint(f, first.runId, 'intent-outline');
    const turn = f.app.startAuthorTurn({ projectId: 'p', sessionId: first.sessionId, model: 'mock', parameters: {}, userInstruction: '认可；' });
    await turn.result;
    const request = f.storage.listRequestSnapshots(turn.runId)[0]!.request;
    const context = JSON.parse(request.messages.find(m => m.role === 'user')!.content);
    assert.equal(context.currentUserMessage, '认可；');
    assert.ok(context.context.savedResult.includes(`${checkpointStage} 正文`));
    assert.equal(JSON.stringify(context.context).includes('旧意见：'), false);
    assert.match(context.context.interpretationRule, /已经处理/);
  } finally { f.close(); }
});

it("rebinds a manually saved draft after explicit confirmation and reviews that exact version", async () => {
  const f = setup();
  try {
    const first = await f.app.runDraft(f.input);
    const outlineResult = await approveCurrentCheckpoint(f, first.runId, "approve-outline");
    assert.equal(f.storage.listRunEvents(first.runId).findLast((event) => event.type === "run.waiting_user")?.payload.stage, "draft", JSON.stringify({ outlineResult, run: f.storage.getRun(first.runId), tail: f.storage.listRunEvents(first.runId).slice(-5) }));

    const beforeEdit = f.storage.inspectProject("p")!;
    const edited = f.app.saveBody({
      operationId: "manual-draft-edit",
      projectId: "p",
      expectedProjectRevision: beforeEdit.revision,
      baseBodyVersionId: beforeEdit.latestBodyVersionId!,
      content: "# 用户当前稿\n\n保留这段手动修改。",
      reason: "author edit at checkpoint",
      actor: { kind: "user", id: "u" },
    });
    assert.equal(edited.ok, true);
    if (!edited.ok) return;

    const resumed = await approveCurrentCheckpoint(f, first.runId, "approve-current-draft");
    assert.equal(resumed.ok, false, JSON.stringify(resumed));
    assert.equal(f.storage.getRun(first.runId)?.stopReason, "CO_CREATION_CHECKPOINT");
    assert.equal(f.storage.listRunEvents(first.runId).findLast((event) => event.type === "run.waiting_user")?.payload.stage, "review_reader");
    assert.equal(f.storage.inspectProject("p")!.latestBodyVersionId, edited.result.versionId);
    const reviewMarker = f.storage.listArtifactVersions("p", "report", `workflow:${first.runId}:review_reader`).at(-1)!;
    const review = f.storage.getArtifactVersion(JSON.parse(reviewMarker.content).artifactVersionId)!;
    assert.equal(JSON.parse(review.content).bodyVersionId, edited.result.versionId);
    assert.equal(f.storage.listRunEvents(first.runId).some((event) =>
      ["WRITING_INPUT_REQUIRED", "REVIEW_DRAFT_CHANGED"].includes((event.payload.result as any)?.error?.code)), false);
  } finally {
    f.close();
  }
});

it("accepts carried reviews only through their persisted source-run envelope", async () => {
  const f = setup();
  try {
    const first = await f.app.runDraft(f.input);
    let lastResult: unknown;
    for (let index = 0; index < 3; index += 1) {
      lastResult = await approveCurrentCheckpoint(f, first.runId, `source-approve-${index}`);
    }
    assert.equal(f.storage.listRunEvents(first.runId).findLast((event) => event.type === "run.waiting_user")?.payload.stage, "review_editor", JSON.stringify({ lastResult, run: f.storage.getRun(first.runId), tail: f.storage.listRunEvents(first.runId).slice(-5) }));
    f.app.cancelDraft({ projectId: "p", runId: first.runId, operationId: "cancel-source", reason: "restart application" });

    const second = await f.app.runDraft({
      ...f.input,
      sessionId: f.storage.getRun(first.runId)!.sessionId,
      expectedProjectRevision: f.storage.inspectProject("p")!.revision,
      userInstruction: "继续保存的流程",
    });
    assert.equal(f.storage.getRun(second.runId)?.stopReason, "CO_CREATION_CHECKPOINT");
    assert.equal(f.storage.listRunEvents(second.runId).findLast((event) => event.type === "run.waiting_user")?.payload.stage, "review_editor");

    const resumed = await approveCurrentCheckpoint(f, second.runId, "approve-carried-review");
    assert.equal(resumed.ok, false, JSON.stringify(resumed));
    assert.equal(f.storage.listRunEvents(second.runId).findLast((event) => event.type === "run.waiting_user")?.payload.stage, "central_revision");
    assert.equal(f.storage.listRunEvents(second.runId).some((event) =>
      (event.payload.result as any)?.error?.code === "REVIEW_BINDING_INVALID"), false);
  } finally {
    f.close();
  }
});

it("invalidates stale reviews after a confirmed manual edit and then advances after the replacement review", async () => {
  const f = setup();
  try {
    const first = await f.app.runDraft(f.input);
    await approveCurrentCheckpoint(f, first.runId, "review-edit-outline");
    await approveCurrentCheckpoint(f, first.runId, "review-edit-draft");
    assert.equal(f.storage.listRunEvents(first.runId).findLast((event) => event.type === "run.waiting_user")?.payload.stage, "review_reader");
    const staleMarker = f.storage.listArtifactVersions("p", "report", `workflow:${first.runId}:review_reader`).at(-1)!;

    const beforeEdit = f.storage.inspectProject("p")!;
    const edited = f.app.saveBody({
      operationId: "manual-edit-after-review",
      projectId: "p",
      expectedProjectRevision: beforeEdit.revision,
      baseBodyVersionId: beforeEdit.latestBodyVersionId!,
      content: "# 用户审阅稿\n\n这是确认时的当前正文。",
      reason: "author edit after review",
      actor: { kind: "user", id: "u" },
    });
    assert.equal(edited.ok, true);
    if (!edited.ok) return;

    await approveCurrentCheckpoint(f, first.runId, "approve-edited-review");
    assert.equal(f.storage.listRunEvents(first.runId).findLast((event) => event.type === "run.waiting_user")?.payload.stage, "review_reader");
    const invalidations = f.storage.listArtifactVersions("p", "report", `workflow-invalidated:${first.runId}`)
      .flatMap((version) => JSON.parse(version.content).markerIds ?? []);
    assert.ok(invalidations.includes(staleMarker.id));
    const replacementMarker = f.storage.listArtifactVersions("p", "report", `workflow:${first.runId}:review_reader`).at(-1)!;
    assert.notEqual(replacementMarker.id, staleMarker.id);
    const replacement = f.storage.getArtifactVersion(JSON.parse(replacementMarker.content).artifactVersionId)!;
    assert.equal(JSON.parse(replacement.content).bodyVersionId, edited.result.versionId);

    await approveCurrentCheckpoint(f, first.runId, "approve-replacement-review");
    assert.equal(f.storage.listRunEvents(first.runId).findLast((event) => event.type === "run.waiting_user")?.payload.stage, "review_editor");
  } finally {
    f.close();
  }
});

it("carries a revision request as pending work, preserves its exact text, and never advances the stale draft", async () => {
  const f = setup();
  try {
    const first = await f.app.runDraft(f.input);
    await approveCurrentCheckpoint(f, first.runId, "revise-carry-outline");
    assert.equal(f.storage.listRunEvents(first.runId).findLast((event) => event.type === "run.waiting_user")?.payload.stage, "draft");
    const originalBodyId = f.storage.inspectProject("p")!.latestBodyVersionId!;
    const revisionText = "提纲改成对比结构";
    await f.app.resumeDraft(withCheckpointIntent(f.storage, {
      ...f.input,
      runId: first.runId,
      operationId: "request-draft-revision",
      decision: "resume",
      userInstruction: revisionText,
      expectedProjectRevision: f.storage.inspectProject("p")!.revision,
    })).result;
    f.app.cancelDraft({ projectId: "p", runId: first.runId, operationId: "cancel-revision-source", reason: "restart after revision request" });

    const requestCount = f.provider.requests.length;
    const second = await f.app.runDraft({
      ...f.input,
      sessionId: f.storage.getRun(first.runId)!.sessionId,
      expectedProjectRevision: f.storage.inspectProject("p")!.revision,
      userInstruction: "继续未完成的返工",
    });
    assert.equal(f.storage.getRun(second.runId)?.stopReason, "CO_CREATION_CHECKPOINT");
    assert.equal(f.storage.listRunEvents(second.runId).findLast((event) => event.type === "run.waiting_user")?.payload.stage, "draft");
    assert.equal(f.storage.listArtifactVersions("p", "report", `workflow:${second.runId}:review_editor`).length, 0,
      "the stale draft must not be treated as approved and sent to review");
    assert.ok(f.storage.getArtifactVersion(originalBodyId), "the original body version must remain recoverable");
    const rework = f.storage.listArtifactVersions("p", "report", `workflow-carried-rework:${second.runId}`).at(-1);
    assert.ok(rework, "the author revision request must be persisted before carried stages are rebuilt");
    assert.equal(JSON.parse(rework.content).instruction, revisionText);
    const draftRequest = f.provider.requests.slice(requestCount).find(request => collaborationState(request)?.stage === "draft");
    assert.ok(draftRequest);
    assert.match(JSON.stringify(draftRequest.messages), /提纲改成对比结构/u,
      "the replacement draft must receive the persisted author instruction");
  } finally {
    f.close();
  }
});

async function rebuildDraftFromCarriedRevision(f: ReturnType<typeof setup>, prefix: string) {
  const first = await f.app.runDraft(f.input);
  await approveCurrentCheckpoint(f, first.runId, `${prefix}-outline`);
  const revisionText = "提纲改成对比结构";
  await f.app.resumeDraft(withCheckpointIntent(f.storage, {
    ...f.input,
    runId: first.runId,
    operationId: `${prefix}-request-revision`,
    decision: "resume",
    userInstruction: revisionText,
    expectedProjectRevision: f.storage.inspectProject("p")!.revision,
  })).result;
  f.app.cancelDraft({ projectId: "p", runId: first.runId, operationId: `${prefix}-cancel-source`, reason: "restart after revision request" });
  const second = await f.app.runDraft({
    ...f.input,
    sessionId: f.storage.getRun(first.runId)!.sessionId,
    expectedProjectRevision: f.storage.inspectProject("p")!.revision,
    userInstruction: "继续未完成的返工",
  });
  assert.equal(f.storage.listRunEvents(second.runId).findLast((event) => event.type === "run.waiting_user")?.payload.stage, "draft");
  return { second, revisionText };
}

it("reuses a rebuilt draft awaiting confirmation instead of executing the carried revision again", async () => {
  const f = setup();
  try {
    const { second, revisionText } = await rebuildDraftFromCarriedRevision(f, "unapproved-rebuild");
    const rebuiltBodyId = f.storage.inspectProject("p")!.latestBodyVersionId!;
    const rebuiltMarker = f.storage.listArtifactVersions("p", "report", `workflow:${second.runId}:draft`).at(-1)!;
    const rebuiltArtifactId = JSON.parse(rebuiltMarker.content).artifactVersionId;
    f.app.cancelDraft({ projectId: "p", runId: second.runId, operationId: "cancel-unapproved-rebuild", reason: "restart before approval" });

    const requestCount = f.provider.requests.length;
    const third = await f.app.runDraft({
      ...f.input,
      sessionId: f.storage.getRun(second.runId)!.sessionId,
      expectedProjectRevision: f.storage.inspectProject("p")!.revision,
      userInstruction: "恢复刚保存的返工稿",
    });
    assert.equal(f.storage.listRunEvents(third.runId).findLast((event) => event.type === "run.waiting_user")?.payload.stage, "draft");
    assert.equal(f.storage.inspectProject("p")!.latestBodyVersionId, rebuiltBodyId);
    assert.equal(f.provider.requests.slice(requestCount).some(request => collaborationState(request)?.stage === "draft"), false,
      "a saved replacement needs confirmation, not another draft request");
    const carriedMarker = f.storage.listArtifactVersions("p", "report", `workflow:${third.runId}:draft`).at(-1)!;
    assert.equal(JSON.parse(carriedMarker.content).artifactVersionId, rebuiltArtifactId);
    const carriedRework = f.storage.listArtifactVersions("p", "report", `workflow-carried-rework:${third.runId}`).at(-1)!;
    assert.equal(JSON.parse(carriedRework.content).instruction, revisionText);
  } finally {
    f.close();
  }
});

it("reuses an approved rebuilt draft and resumes at its pending review without repeating the revision", async () => {
  const f = setup();
  try {
    const { second } = await rebuildDraftFromCarriedRevision(f, "approved-rebuild");
    await approveCurrentCheckpoint(f, second.runId, "approve-rebuilt-draft");
    assert.equal(f.storage.listRunEvents(second.runId).findLast((event) => event.type === "run.waiting_user")?.payload.stage, "review_reader");
    const rebuiltBodyId = f.storage.inspectProject("p")!.latestBodyVersionId!;
    const rebuiltMarker = f.storage.listArtifactVersions("p", "report", `workflow:${second.runId}:draft`).at(-1)!;
    const rebuiltArtifactId = JSON.parse(rebuiltMarker.content).artifactVersionId;
    f.app.cancelDraft({ projectId: "p", runId: second.runId, operationId: "cancel-approved-rebuild", reason: "restart after approval" });

    const requestCount = f.provider.requests.length;
    const third = await f.app.runDraft({
      ...f.input,
      sessionId: f.storage.getRun(second.runId)!.sessionId,
      expectedProjectRevision: f.storage.inspectProject("p")!.revision,
      userInstruction: "恢复已认可的返工稿",
    });
    assert.equal(f.storage.listRunEvents(third.runId).findLast((event) => event.type === "run.waiting_user")?.payload.stage, "review_reader");
    assert.equal(f.storage.inspectProject("p")!.latestBodyVersionId, rebuiltBodyId);
    assert.equal(f.provider.requests.slice(requestCount).some(request => collaborationState(request)?.stage === "draft"), false);
    const carriedMarker = f.storage.listArtifactVersions("p", "report", `workflow:${third.runId}:draft`).at(-1)!;
    assert.equal(JSON.parse(carriedMarker.content).artifactVersionId, rebuiltArtifactId);
  } finally {
    f.close();
  }
});

for (const decision of ["resume", "retry_unknown"] as const) {
  it(`legacy resume author-intent recovery is ${decision === "resume" ? "accepted" : "not mistaken for approval"}`, async () => {
    const f = setup();
    try {
      const first = await f.app.runDraft(f.input);
      const prepared = withCheckpointIntent(f.storage, {
        ...f.input,
        runId: first.runId,
        operationId: `legacy-${decision}`,
        decision,
        userInstruction: "确认继续",
        expectedProjectRevision: f.storage.inspectProject("p")!.revision,
      });
      f.storage.resumeRun({
        projectId: "p",
        runId: first.runId,
        operationId: `legacy-resume-${decision}`,
        decision,
        ...(prepared.userInstruction === undefined ? {} : { displayInstruction: prepared.userInstruction }),
      });
      const checkpoint = pendingStageCheckpoint(f.storage, "p", first.runId);
      assert.equal(checkpoint === null, decision === "resume");
    } finally {
      f.close();
    }
  });
}

it('resumes language review on the accepted body after a gateway outage through the desktop bridge', async () => {
  const f = setup({ maxRetries: 0 });
  let connected: Awaited<ReturnType<typeof connectDesktop>> | undefined;
  try {
    const run = await f.app.runDraft(f.input);
    for (let n = 0; n < 4; n++) await approveCurrentCheckpoint(f, run.runId, 'advance-' + n);
    let offline = true;
    f.provider.stub = (_, state) => offline && state.actor === 'language_review'
      ? [{ type: 'error', error: { code: 'PROVIDER_UNAVAILABLE', message: 'HTTP 503', retryable: true } }] : undefined;
    await approveCurrentCheckpoint(f, run.runId, 'approve-before-outage');
    connected = await connectDesktop(f.app, f, run.sessionId);
    const desk = connected.desktop;
    const recovery = () => desk.getSnapshot().recoverableRuns.find(item => item.runId === run.runId);
    assert.equal(recovery()?.stopReason, 'PROVIDER_UNAVAILABLE');
    const baseBodyVersionId = f.storage.inspectProject('p')!.latestBodyVersionId!;
    const block = f.storage.getBodyDocument(baseBodyVersionId)!.blocks.at(-1)!;
    const preview = await desk.proposeRevision({ baseBodyVersionId, instruction: '改结尾', edits: [{
      type: 'replace', targetBlockId: block.id, baseBlockHash: block.contentHash, content: '我出门时，雨停了。',
    }] });
    const accepted = await desk.acceptRevision(preview.proposalId);
    assert.equal(accepted.status, 'created');
    assert.equal(recovery()?.retryBodyVersionId, accepted.versionId);
    const before = f.provider.requests.length;
    offline = false;
    assert.equal((await desk.sendMessage('接着往下写吧')).runId, run.runId);
    await waitForRun(f.storage, run.runId);
    const state = collaborationState(f.provider.requests[before]!);
    assert.equal(state?.actor, 'language_review');
    assert.equal(state?.baseBodyVersionId, accepted.versionId);
    assert.equal(f.storage.listRunEvents(run.runId).at(-1)?.payload.stage, 'language_review');
  } finally { connected?.close(); f.close(); }
});
