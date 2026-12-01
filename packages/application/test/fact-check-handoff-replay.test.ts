import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createApplicationBridge } from '../../client-bridge/src/application-bridge.js';
import { AgentRuntime } from '../../runtime/agent/src/index.js';
import { ToolRegistry } from '../../runtime/tools/src/index.js';
import { openWorkspaceStorage } from '../../storage/src/index.js';
import { WritingApplicationService } from '../src/index.js';
import { factSubmissionForRun, recoverFactSubmission } from '../src/workflow-tools.js';
import { copyFactReplay, FactReplayProvider } from './helpers/fixed-fact-replay.js';

const replayOptions = { skip: !existsSync('.tmp/rc122-probe/ws.sqlite3') && 'Local RC122 replay database is unavailable' };
const model = { model: 'offline', parameters: {}, providerLabel: 'offline', credentialReference: 'offline' };
type Replay = Awaited<ReturnType<typeof copyFactReplay>>;

function openBridge(replay: Replay, provider: FactReplayProvider, configured = true) {
  const service = new WritingApplicationService({ storage: replay.storage, provider });
  const bridge = createApplicationBridge({ service, model: configured ? model : { ...model, credentialReference: null },
    initialProjectId: replay.projectId, workspaceId: 'offline-replay' });
  return { service, bridge };
}

function handoffs(replay: Replay) {
  return replay.storage.listEvents(replay.projectId).filter(event => event.type === 'run.started' && event.payload.sourceRunId === replay.sourceRunId);
}

function reports(bridge: ReturnType<typeof createApplicationBridge>, sessionId: string) {
  return (bridge.getSnapshot().timelineBySession[sessionId] ?? []).filter(item => item.id.endsWith(':fact-report'));
}

async function waitFor(predicate: () => boolean, description: string) {
  const deadline = Date.now() + 5_000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, description);
    await delay(10);
  }
}

function reopen(replay: Replay, provider: FactReplayProvider) {
  replay.storage.close();
  const reopened = { ...replay, storage: openWorkspaceStorage({ workspacePath: replay.workspacePath }) };
  new WritingApplicationService({ storage: reopened.storage, provider }).recoverWorkspace();
  return { reopened, ...openBridge(reopened, provider) };
}

for (const first of ['continue', 'recheck'] as const) test(`RC122 ${first} and Continue share a running check while the import is pending`, replayOptions, async () => {
  const replay = await copyFactReplay();
  const provider = new FactReplayProvider();
  const { bridge, service } = openBridge(replay, provider);
  const execute = ToolRegistry.prototype.execute;
  const resume = AgentRuntime.prototype.resume;
  const enter = service.enterFactCheck.bind(service);
  const selections: string[] = [];
  let imports = 0;
  let searchQueries = 0;
  let launches = 0;
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  ToolRegistry.prototype.execute = async function (invocation, context) {
    if (context.projectId === replay.projectId && invocation.name === 'search_fact_sources') searchQueries++;
    const result = await execute.call(this, invocation, context);
    if (context.projectId === replay.projectId && invocation.name === 'import_fact_source_rows') {
      imports++;
      await barrier;
    }
    return result;
  };
  AgentRuntime.prototype.resume = function (input, runId) {
    if (input.projectId === replay.projectId && input.purpose === 'writing-pack:fact-check') launches++;
    return resume.call(this, input, runId);
  };
  service.enterFactCheck = input => {
    const entry = enter(input);
    if (entry) selections.push(entry.run.id);
    return entry;
  };
  try {
    await bridge.selectSession(replay.projectId, replay.sessionId);
    const firstCommand = first === 'continue' ? bridge.resumeRun(replay.sourceRunId, 'resume', { operationId: 'click-one' })
      : bridge.runFactCheck({ operationId: 'click-one' });
    await firstCommand;
    await waitFor(() => imports === 1, 'the source import did not reach the barrier');
    const [started] = handoffs(replay);
    assert.ok(started?.runId);
    const target = started.runId;
    assert.equal(provider.requests.length, 1);
    assert.equal(replay.storage.listRunEvents(target).filter(e => e.type === 'request.dispatch_attempted').length, 1);
    await bridge.resumeRun(replay.sourceRunId, 'resume', { operationId: 'click-two' });
    assert.deepEqual(selections, [target, target]);
    assert.equal(bridge.getSnapshot().activeRunId, target);
    release();
    await waitFor(() => replay.storage.getRun(target)?.status !== 'running', 'the check did not finish');
    await bridge.refresh();
    assert.equal(replay.storage.getRun(target)?.status, 'completed');
    assert.equal(handoffs(replay).length, 1);
    assert.equal(launches, 1);
    const targetEvents = replay.storage.listRunEvents(target);
    assert.equal(targetEvents.filter(event => event.type === 'request.dispatch_attempted').length, 2);
    assert.equal(provider.requests.length, 2);
    const importReceipt = targetEvents.find(event => event.type === 'tool.completed' && (event.payload.result as any)?.toolName === 'import_fact_source_rows');
    const imported = (importReceipt?.payload.result as any)?.result;
    assert.ok(imported?.rows.length > 0);
    assert.ok(imported.rows.every((row: { sourceRunId: string }) => row.sourceRunId === replay.sourceRunId));
    assert.equal(imported.cacheHit, true);
    assert.equal(imported.quotaCharged, false);
    assert.ok(bridge.getSnapshot().timelineBySession[replay.sessionId]?.some(item => item.kind === 'tool' && item.label === '复用已有来源'));
    assert.equal(searchQueries, 0);
    assert.equal(reports(bridge, replay.sessionId).length, 1);
    assert.equal(replay.storage.getRun(replay.sourceRunId)?.stopReason, 'current_body_fact_check_started');
    assert.equal(bridge.getSnapshot().factCheckWorkspace.status, 'blocked');
    assert.equal(bridge.getSnapshot().deliveryWorkspace.formalExportEnabled, false);
    await assert.rejects(bridge.exportPublication('txt', { operationId: 'blocked-independent-export' }), { code: 'FACT_GATE_NOT_PASSED' });
  } finally {
    release();
    ToolRegistry.prototype.execute = execute;
    AgentRuntime.prototype.resume = resume;
    bridge.dispose();
    replay.cleanup();
  }
});

function createUnlaunchedHandoff(replay: Replay) {
  const { storage, projectId, sessionId, sourceRunId } = replay;
  const project = storage.inspectProject(projectId)!;
  const selected = storage.resolveFactCheckHandoff({ projectId, sessionId, runId: sourceRunId, mode: 'continue',
    expectedProjectRevision: project.revision, titleConfirmed: true, operationId: 'initial-transfer' }, {
    runId: 'unlaunched', projectId, sessionId, expectedBodyVersionId: project.latestBodyVersionId,
    planVersion: 'bounded-writing-loop-v2', purpose: 'writing-pack:fact-check', operationId: 'initial-transfer',
    displayInstruction: '重新核查当前稿件', budget: { maxModelRequests: 4, maxToolCalls: 18, maxRetriesPerRequest: 1, maxMajorRevisions: 0 },
  });
  assert.equal(selected.kind, 'target');
  assert.equal(storage.getRun(sourceRunId)?.status, 'budget_exhausted');
  return 'unlaunched';
}

for (const from of ['old', 'new', 'unknown'] as const) test(`RC122 restart after durable handoff continues from the ${from} entry`, replayOptions, async () => {
  const replay = await copyFactReplay();
  const provider = new FactReplayProvider();
  let restarted: ReturnType<typeof reopen> | undefined;
  try {
    const target = createUnlaunchedHandoff(replay);
    if (from === 'unknown') {
      const operationId = 'request-issued-before-close';
      replay.storage.prepareRuntimeOperation({ projectId: replay.projectId, runId: target, operationId,
        kind: 'model_request', effect: 'external_side_effect', input: { requestId: operationId } });
      replay.storage.dispatchRuntimeOperation({ projectId: replay.projectId, runId: target, operationId,
        eventType: 'request.dispatch_attempted', eventPayload: { requestId: operationId, actor: 'fact_extract' }, budgetUse: { modelRequests: 1 } });
    }
    restarted = reopen(replay, provider);
    const { bridge, reopened } = restarted;
    await bridge.selectSession(reopened.projectId, reopened.sessionId);
    assert.equal(provider.requests.length, 0);
    assert.equal(reopened.storage.getRun(reopened.sourceRunId)?.stopReason, 'current_body_fact_check_started');
    assert.deepEqual(bridge.getSnapshot().recoverableRuns.filter(run => run.sessionId === replay.sessionId).map(run => run.runId), [target]);
    const oldStatus = (bridge.getSnapshot().timelineBySession[replay.sessionId] ?? []).findLast(item => item.kind === 'tool' && item.label === '已转交核查');
    assert.ok(oldStatus);
    if (from === 'unknown') {
      assert.equal(reopened.storage.getRun(target)?.stopReason, 'UNKNOWN_EXTERNAL_OUTCOME');
      await assert.rejects(bridge.resumeRun(replay.sourceRunId, 'resume', { operationId: 'no-confirmation' }), { code: 'UNKNOWN_OUTCOME_REQUIRES_CONFIRMATION' });
      assert.equal(provider.requests.length, 0);
      await bridge.resumeRun(target, 'retry_unknown', { operationId: 'confirmed-retry' });
    } else await bridge.resumeRun(from === 'old' ? replay.sourceRunId : target, 'resume', { operationId: 'continue-after-restart' });
    await waitFor(() => reopened.storage.getRun(target)?.status === 'completed', 'recovered fact check did not finish');
    await bridge.refresh();
    assert.equal(handoffs(reopened).length, 1);
    assert.equal(reports(bridge, replay.sessionId).length, 1);
  } finally {
    restarted?.bridge.dispose();
    restarted?.reopened.storage.close();
    try { replay.cleanup(); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ERR_INVALID_STATE') throw error;
    }
  }
});

for (const status of ['failed', 'cancelled'] as const) test(`RC122 ${status} target is shown by Continue and retried only by explicit Recheck`, replayOptions, async () => {
  const replay = await copyFactReplay();
  const provider = new FactReplayProvider();
  const { bridge } = openBridge(replay, provider);
  try {
    const target = createUnlaunchedHandoff(replay);
    if (status === 'cancelled') await bridge.cancelRun(target, { operationId: 'user-stop' });
    else replay.storage.finishRun({ projectId: replay.projectId, runId: target, operationId: 'fact-failed', status, stopReason: 'TEST_FAILURE' });
    await bridge.selectSession(replay.projectId, replay.sessionId);
    await bridge.resumeRun(replay.sourceRunId, 'resume', { operationId: 'show-terminal' });
    assert.equal(handoffs(replay).length, 1);
    assert.equal(provider.requests.length, 0);
    assert.equal(bridge.getSnapshot().runRecords.find(record => record.id === target)?.status, status);
    const retry = await bridge.runFactCheck({ operationId: 'new-attempt' });
    assert.notEqual(retry.runId, target);
    await waitFor(() => replay.storage.getRun(retry.runId)?.status === 'completed', 'explicit recheck did not finish');
    assert.deepEqual(handoffs(replay).map(event => event.runId), [target, retry.runId]);
    assert.equal(new Set(handoffs(replay).map(event => event.payload.factCheckHandoffKey)).size, 1);
    assert.deepEqual(handoffs(replay).map(event => event.payload.factCheckFirstTargetRunId), [target, target]);
  } finally {
    bridge.dispose();
    replay.cleanup();
  }
});

function seedAssessment(replay: Replay, blocked: boolean, independent: boolean) {
  const { storage, projectId, sessionId } = replay;
  const runId = 'assessment-owner';
  const actor = { kind: 'agent', id: 'writing-pack/researcher', runId } as const;
  const operationId = 'initial-submit';
  const toolName = 'submit_fact_check';
  const callId = 'initial-submit-call';
  const claims = [{ claimId: 'C001', claimText: '78%的员工是自己带AI工具去上班的',
    claimType: 'number', location: 'body', status: blocked ? 'CONTRADICTED' : 'UNSUPPORTED', risk: blocked ? 'red' : 'yellow',
    supportScope: 'none', matchedEvidenceId: null, sourceReference: null, evidenceSummary: '当前来源仅覆盖 AI 使用者。',
    recommendedAction: '将员工改为 AI 使用者。' } as const];
  storage.startRun({ projectId, sessionId, runId, planVersion: 'test',
    purpose: independent ? 'writing-pack:fact-check' : 'writing-pack:draft', factCheckProtocol: 'fixed-v1' });
  // Model a historical submission whose assessment committed before the
  // formal receipt failed. Its original operation is recovery provenance.
  const submission = { callId, toolName, arguments: { claims, noFactualClaimsReason: '' } };
  storage.prepareRuntimeOperation({ projectId, runId, operationId, kind: 'tool_call', effect: 'local_idempotent', input: submission });
  assert.equal(storage.dispatchRuntimeOperation({ projectId, runId, operationId, eventType: 'tool.requested',
    eventPayload: { ...submission, actor: 'fact_check', origin: 'harness_workflow' }, budgetUse: { toolCalls: 1 } }).dispatched, true);
  const project = storage.inspectProject(projectId)!;
  const snapshot = storage.createFactCheckSnapshot({ projectId, operationId: `${operationId}:snapshot`, expectedProjectRevision: project.revision,
    bodyVersionId: project.latestBodyVersionId!, titleVersionId: project.currentTitleVersionId!, evidenceVersionId: project.currentEvidenceVersionId!, actor });
  assert.ok(snapshot.ok, JSON.stringify(snapshot));
  const { snapshotId } = snapshot.result;
  const evaluation = storage.evaluateFactCheckSnapshot({ projectId, snapshotId, operationId: `${operationId}:evaluation`,
    expectedProjectRevision: snapshot.projectRevision, actor, payload: { schemaVersion: 'fact-check-v2', snapshotId,
      bodyVersionId: project.latestBodyVersionId!, titleVersionId: project.currentTitleVersionId!,
      coverage: { body: true, title: true, distributionCopy: true }, noFactualClaimsReason: '', claims } });
  assert.ok(evaluation.ok, JSON.stringify(evaluation));
  const error = { code: 'FACT_SUBMISSION_RECOVERY_REQUIRED', retryable: true, message: 'Fixture interrupts the formal receipt.' };
  storage.settleRuntimeOperation({ projectId, runId, operationId, state: 'failed', eventType: 'tool.failed', error,
    eventPayload: { callId, result: { ok: false, toolName, callId, error } } });
  if (independent) storage.finishRun({ projectId, runId, operationId: 'close-assessment-owner', status: 'completed', stopReason: null });
  else storage.pauseRun({ projectId, runId, operationId: 'block-publication', reason: 'FACT_CHECK_BLOCKED' });
  const pending = factSubmissionForRun(storage, projectId, runId);
  assert.equal(pending?.recoveryOfOperationId, operationId);
  assert.equal(pending.receipt, null);
  return { runId, operationId, ...evaluation.result };
}

test('RC122 Continue adopts a saved assessment and repairs its receipt without a model or another run', replayOptions, async () => {
  const replay = await copyFactReplay();
  const provider = new FactReplayProvider();
  const { bridge } = openBridge(replay, provider, false);
  try {
    const saved = seedAssessment(replay, false, true);
    await bridge.selectSession(replay.projectId, replay.sessionId);
    assert.equal(handoffs(replay).length, 0);
    assert.equal(replay.storage.getRun(replay.sourceRunId)?.status, 'budget_exhausted');
    const before = replay.storage.listRuns(replay.projectId).length;
    const beforeResumes = replay.storage.listRunEvents(replay.sourceRunId).filter(event => event.type === 'run.resumed').length;
    assert.equal(reports(bridge, replay.sessionId).length, 0);
    await bridge.resumeRun(replay.sourceRunId, 'resume', { operationId: 'open-existing-assessment' });
    assert.equal((await bridge.runFactCheck({ operationId: 'find-existing-assessment' })).runId, saved.runId);
    assert.equal(replay.storage.listRuns(replay.projectId).length, before);
    assert.equal(replay.storage.listRunEvents(replay.sourceRunId).filter(event => event.type === 'run.resumed').length, beforeResumes);
    assert.equal(replay.storage.getRun(replay.sourceRunId)?.stopReason, 'current_body_fact_check_started');
    assert.equal(replay.storage.getFactCheckStatus(replay.projectId).assessment?.id, saved.assessmentId);
    assert.equal(factSubmissionForRun(replay.storage, replay.projectId, saved.runId)?.receipt?.payload.recoveryOfOperationId, saved.operationId);
    assert.equal(provider.requests.length, 0);
    assert.equal(reports(bridge, replay.sessionId).length, 1);
    const exported = await bridge.exportPublication('txt', { operationId: 'export-with-unverified-claim' });
    assert.equal(exported.mode, 'publication');
  } finally {
    bridge.dispose();
    replay.cleanup();
  }
});

test('RC122 a blocked collaborative report stays visible during a proposal and becomes stale when the author accepts it', replayOptions, async () => {
  const replay = await copyFactReplay();
  const provider = new FactReplayProvider();
  const { bridge } = openBridge(replay, provider, false);
  try {
    const saved = seedAssessment(replay, true, false);
    const recovered = recoverFactSubmission(replay.storage, replay.projectId, saved.runId, 'persist-fixture-receipt');
    assert.equal(recovered?.receipt?.payload.recoveryOfOperationId, saved.operationId);
    await bridge.selectSession(replay.projectId, replay.sessionId);
    const firstReport = reports(bridge, replay.sessionId);
    assert.equal(firstReport.length, 1);
    assert.ok(firstReport[0]?.kind === 'message' && typeof firstReport[0].activeDurationMs === 'number');
    const currentBodyId = bridge.getSnapshot().revisionWorkspace.bodyVersionId!;
    await bridge.resumeRun(saved.runId, 'resume', { operationId: 'view-blocked-report' });
    assert.equal(replay.storage.listRunEvents(saved.runId).filter(event => event.type === 'run.resumed').length, 0);
    assert.equal(replay.storage.getFactCheckStatus(replay.projectId).assessment?.id, saved.assessmentId);
    assert.deepEqual(reports(bridge, replay.sessionId), firstReport);
    assert.equal(bridge.getSnapshot().deliveryWorkspace.formalExportEnabled, false);
    const paragraph = bridge.getSnapshot().revisionWorkspace.blocks.find(block => block.content.includes('78%的员工'))!;
    assert.ok(paragraph);
    const revised = paragraph.content.replace('78%的员工', '78%的 AI 使用者');
    const { proposalId } = await bridge.proposeRevision({ baseBodyVersionId: currentBodyId, instruction: '修正统计分母',
      edits: [{ type: 'replace', targetBlockId: paragraph.id, baseBlockHash: paragraph.contentHash, content: revised }] }, { operationId: 'propose-author-correction' });
    assert.equal(bridge.getSnapshot().factCheckWorkspace.status, 'blocked');
    assert.deepEqual(reports(bridge, replay.sessionId), firstReport);
    const accepted = await bridge.acceptRevision(proposalId, { operationId: 'accept-author-correction' });
    assert.equal(accepted.status, 'created');
    assert.notEqual(accepted.versionId, currentBodyId);
    assert.ok(replay.storage.getArtifactVersion(accepted.versionId)?.content.includes('78%的 AI 使用者'));
    assert.equal(bridge.getSnapshot().factCheckWorkspace.status, 'stale');
    assert.ok(bridge.getSnapshot().factCheckWorkspace.invalidations.some(row => row.reason === 'body_version_changed'));
    assert.equal(provider.requests.length, 0);
  } finally {
    bridge.dispose();
    replay.cleanup();
  }
});
