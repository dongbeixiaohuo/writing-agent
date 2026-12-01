import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { createApplicationBridge } from '../../client-bridge/src/application-bridge.js';
import { ModelProviderBase, type ModelRequest, type ProviderStreamEvent } from '../../runtime/llm/src/index.js';
import type { RuntimeEvent } from '../../runtime/session/src/index.js';
import { openWorkspaceStorage, type WorkspaceStorage } from '../../storage/src/index.js';
import { WritingApplicationService } from '../src/index.js';
import { factSubmissionForRun, stageMarker } from '../src/workflow-tools.js';
import { copyFactReplay } from './helpers/fixed-fact-replay.js';
import { factInputForModel } from './helpers/fact-judgment-wire.js';

const haveReplay = existsSync('.tmp/rc122-probe/ws.sqlite3');
const articleQuote = '研究者之前的另一项测试里，通用聊天机器人在法律查询上的幻觉率是58%到82%。';
const claimText = '把58%到82%的幻觉率用于前文列举的专业法律AI工具';
const model = { model: 'fixed-recovery', parameters: {} };

class RecoveryProvider extends ModelProviderBase {
  readonly requests: ModelRequest[] = [];

  constructor(private readonly conclusion: 'passed' | 'blocked') {
    super('fixed-recovery', '1', { protocol: 'mock', tools: 'supported', streaming: 'supported', usage: 'unknown' });
  }

  protected async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
    this.requests.push(request);
    const input = factInputForModel(request.messages[1]!.content);
    let result;
    if (input.factPhase === 'extract') {
      const body = input.body ?? Object.values(input.paragraphs).join('');
      assert.ok(body.includes(articleQuote));
      result = { claims: [{ articleQuote, claimText, location: 'body',
        matchedEvidenceIds:['E007'], suggestedQuery: '58% 82% general-purpose chatbots hallucinated legal queries' }], noFactualClaimsReason: '' };
    } else {
      assert.equal(input.factPhase, 'verify');
      assert.equal(input.claims[0].articleQuote, articleQuote);
      const row = input.claims[0].evidence.find((item: { source_quote: string }) => item.source_quote.includes('general-purpose chatbots'));
      assert.ok(row, '现实台账的引句指出通用聊天机器人');
      result = { judgments: [{ claimId: input.claims[0].claimId,
        status: this.conclusion === 'blocked' ? 'CONTRADICTED' : 'SUPPORTED', important: true,
        summary: this.conclusion === 'blocked' ? '台账引句的统计对象是通用聊天机器人。' : '台账引文确认了通用聊天机器人的调查范围。',
        action: this.conclusion === 'blocked' ? '确保幻觉率的陈述明确保留通用聊天机器人这一范围。' : '保留调查对象。',
        evidenceIds: [row.id] }] };
    }
    yield { type: 'text_delta', delta: JSON.stringify(result) };
    yield { type: 'completed', finishReason: 'stop' };
  }
}

type Replay = Awaited<ReturnType<typeof copyFactReplay>>;
type Entry = 'collaboration' | 'independent';
type Boundary = 'prepared' | 'assessment' | 'marker' | 'receipt';
const injectedInterruption = 'fixed-fact-recovery-boundary';

function withCopyDatabase(storage: WorkspaceStorage, apply: (database: DatabaseSync) => void): void {
  const database = new DatabaseSync(storage.databasePath);
  try { apply(database); } finally { database.close(); }
}

function adoptFixedCollaboration(f: Replay): void {
  const { storage, projectId, sourceRunId } = f;
  // This historical run predates the two extra reviews now required in deep mode.
  // Add the current prerequisites to the private copy while keeping its actual
  // manuscript, locked publication title, evidence, approvals and assignment.
  const draft = storage.listArtifactVersions(projectId, 'body', 'main').find(version => version.reason === 'workflow:draft')!;
  for (const stage of ['review_publish', 'review_reader'] as const) {
    const actor = { kind: 'agent', id: `writing-pack/${stage}`, runId: sourceRunId } as const;
    const commit = (logicalKey: string, reason: string, content: unknown) => {
      const saved = storage.commitArtifactVersion({ operationId: `replay-prerequisite:${logicalKey}`, projectId,
        expectedProjectRevision: storage.inspectProject(projectId)!.revision, kind: 'report', logicalKey,
        baseVersionId: null, content: JSON.stringify(content), actor, reason });
      assert.ok(saved.ok, JSON.stringify(saved));
      return saved.result.versionId;
    };
    const artifactVersionId = commit(`replay-review:${stage}`, `workflow:${stage}`, {
      schemaVersion: 'writing-review-v1', reviewType: stage, runId: sourceRunId, bodyVersionId: draft.id,
      content: '测试夹具补齐现行流程的审校产物。',
    });
    commit(`workflow:${sourceRunId}:${stage}`, `workflow-stage-complete:${stage}`, {
      schemaVersion: 'writing-workflow-stage-v1', runId: sourceRunId, stage, artifactVersionId, carriedDecision: 'approve_checkpoint',
    });
  }
  withCopyDatabase(f.storage, database => {
    database.prepare(`
      UPDATE events SET payload_json=json_set(payload_json, '$.factCheckProtocol', 'fixed-v1')
      WHERE run_id=? AND type='run.started'
    `).run(f.sourceRunId);
  });
}

function interruptAt(storage: WorkspaceStorage, boundary: Boundary): void {
  const settle = storage.settleRuntimeOperation.bind(storage);
  const commit = storage.commitArtifactVersion.bind(storage);
  if (boundary === 'assessment') {
    storage.commitArtifactVersion = input => {
      if (input.logicalKey.endsWith(':fact_check')) throw new Error(injectedInterruption);
      return commit(input);
    };
  }
  storage.settleRuntimeOperation = input => {
    const result = input.eventPayload.result as { toolName?: string } | undefined;
    const isPreparation = result?.toolName === 'prepare_fact_check' && input.state === 'completed';
    const isSubmission = result?.toolName === 'submit_fact_check';
    if (isSubmission && (boundary === 'assessment' || boundary === 'marker')) throw new Error(injectedInterruption);
    const saved = settle(input);
    if ((isPreparation && boundary === 'prepared') || (isSubmission && boundary === 'receipt')) throw new Error(injectedInterruption);
    return saved;
  };
}

async function runToBoundary(f: Replay, entry: Entry, boundary: Boundary, status: 'passed' | 'blocked'): Promise<string> {
  if (entry === 'collaboration') adoptFixedCollaboration(f);
  const provider = new RecoveryProvider(status);
  const app = new WritingApplicationService({ storage: f.storage, provider });
  interruptAt(f.storage, boundary);
  const project = f.storage.inspectProject(f.projectId)!;
  const input = { ...model, projectId: f.projectId, sessionId: f.sessionId, expectedProjectRevision: project.revision };
  const handle = entry === 'independent' ? app.startFactCheck(input)
    : app.resumeDraft({ ...input, expectedBriefVersionId: project.currentBriefVersionId!,
      runId: f.sourceRunId, operationId: 'open-fixed-collaboration', decision: 'resume' });
  const observation = await handle.result.then(result => result, error => error);
  assert.ok(observation instanceof Error && observation.message === injectedInterruption,
    JSON.stringify({ result: observation, phases: provider.requests.map(request => JSON.parse(request.messages[1]!.content).factPhase),
      recentSteps: f.storage.listRunEvents(handle.runId).slice(-5).map(event => {
        const result = event.payload.result as { toolName?: string; error?: unknown } | undefined;
        return { type: event.type, toolName: result?.toolName, error: result?.error, stopReason: event.payload.stopReason };
      }) }));
  assert.equal(f.storage.getRun(handle.runId)?.status, 'running');
  assert.deepEqual(provider.requests.map(request => JSON.parse(request.messages[1]!.content).factPhase),
    boundary === 'prepared' ? ['extract'] : ['extract', 'verify']);
  return handle.runId;
}

function reopen(f: Replay, provider: RecoveryProvider) {
  f.storage.close();
  const storage = openWorkspaceStorage({ workspacePath: f.workspacePath });
  const app = new WritingApplicationService({ storage, provider });
  app.recoverWorkspace();
  const bridge = createApplicationBridge({ service: app, model: { ...model, providerLabel: '离线替身', credentialReference: 'offline' },
    workspaceId: 'fact-recovery-replay',
    initialProjectId: f.projectId, initialSessionId: f.sessionId });
  return { storage, bridge, close() { bridge.dispose(); storage.close(); } };
}

function clean(f: Replay): void {
  try { f.cleanup(); } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'ERR_INVALID_STATE') throw error;
  }
}

async function stopRunning(storage: WorkspaceStorage, runId: string): Promise<void> {
  for (let i = 0; i < 300 && storage.getRun(runId)?.status === 'running'; i++) await sleep(20);
  assert.notEqual(storage.getRun(runId)?.status, 'running', 'the resumed run must reach a terminal or paused state');
}

function factReceipt(event: RuntimeEvent): boolean {
  const result = event.payload.result as { ok?: boolean; toolName?: string } | undefined;
  return event.type === 'tool.completed' && result?.ok === true && result.toolName === 'submit_fact_check';
}

for (const entry of ['collaboration', 'independent'] as const) {
  for (const conclusion of ['passed', 'blocked'] as const) {
    for (const breakpoint of ['assessment', 'marker'] as const) {
      it(`recovers a ${conclusion} ${entry} assessment after ${breakpoint} on a reopened copy`, { skip: !haveReplay }, async () => {
        const f = await copyFactReplay();
        try {
          const runId = await runToBoundary(f, entry, breakpoint, conclusion);
          const saved = factSubmissionForRun(f.storage, f.projectId, runId)!;
          assert.equal(saved.assessment.status, conclusion);
          assert.equal(saved.receipt, null);
          assert.equal(Boolean(stageMarker(f.storage, f.projectId, runId, 'fact_check')), breakpoint === 'marker');
          assert.equal(f.storage.listRuntimeOperations(runId).find(op => op.operationId === saved.recoveryOfOperationId)?.state, 'dispatched');
          const initial = f.storage.listRunEvents(runId);
          const originalRequest = initial.find(event => event.operationId === saved.recoveryOfOperationId && event.type === 'tool.requested')!;
          const lastSeq = f.storage.getProjectEventSequence(f.projectId);
          const provider = new RecoveryProvider(conclusion);
          const cold = reopen(f, provider);
          try {
            await cold.bridge.resumeRun(runId, 'resume', { operationId: 'cold-fact-receipt' });
            await stopRunning(cold.storage, runId);
            await cold.bridge.refresh();
            const events = cold.storage.listRunEvents(runId);
            const added = events.filter(event => event.projectSeq > lastSeq);
            const receipts = events.filter(factReceipt);
            assert.equal(provider.requests.length, 0, JSON.stringify(added.map(event => ({
              type: event.type, actor: event.payload.actor, toolName: event.payload.toolName,
              code: (event.payload.result as { error?: { code?: string } } | undefined)?.error?.code,
            }))));
            assert.equal(added.filter(event => event.type === 'request.dispatch_attempted').length, 0);
            assert.equal(cold.storage.listEvents(f.projectId, lastSeq).filter(event => event.type === 'fact.assessment_recorded').length, 0);
            assert.equal(receipts.length, 1);
            assert.equal(receipts[0]!.payload.recoveryOfOperationId, saved.recoveryOfOperationId);
            assert.equal(factSubmissionForRun(cold.storage, f.projectId, runId)?.assessment.id, saved.assessment.id);
            const finish = added.find(event => event.type === 'tool.requested' && event.payload.toolName === 'director_decide' &&
              (event.payload.arguments as { action?: string } | undefined)?.action === 'finish');
            if (entry === 'collaboration' && conclusion === 'passed') assert.ok(finish && receipts[0]!.projectSeq < finish.projectSeq);
            else assert.equal(finish, undefined);
            const finalRun = cold.storage.getRun(runId)!;
            assert.equal(finalRun.status, entry === 'collaboration' && conclusion === 'blocked' ? 'waiting_user' : 'completed');
            if (finalRun.status === 'waiting_user') assert.equal(finalRun.stopReason, 'FACT_CHECK_BLOCKED');
            const timeline = cold.bridge.getSnapshot().timelineBySession[f.sessionId] ?? [];
            const reports = timeline.filter(item => item.id.endsWith(':fact-report'));
            assert.equal(reports.length, 1);
            assert.equal(reports[0]!.id, `${receipts[0]!.id}:fact-report`);
            const recovered = timeline.find(item => item.id === originalRequest.id);
            assert.equal(recovered?.kind, 'tool');
            if (recovered?.kind === 'tool') assert.deepEqual([recovered.state, recovered.detail], ['success', '已由恢复完成']);
          } finally { cold.close(); }
        } finally { clean(f); }
      });
    }
  }
}

it('closes an independent run with a committed receipt before routing a model or dispatching a tool', { skip: !haveReplay }, async () => {
  const f = await copyFactReplay();
  try {
    const runId = await runToBoundary(f, 'independent', 'receipt', 'blocked');
    const saved = factSubmissionForRun(f.storage, f.projectId, runId)!;
    assert.ok(saved.receipt);
    const lastSeq = f.storage.listRunEvents(runId).at(-1)!.projectSeq;
    const provider = new RecoveryProvider('blocked');
    const cold = reopen(f, provider);
    try {
      await cold.bridge.resumeRun(runId, 'resume', { operationId: 'close-without-new-dispatch' });
      await stopRunning(cold.storage, runId);
      const added = cold.storage.listRunEvents(runId).filter(event => event.projectSeq > lastSeq);
      assert.equal(provider.requests.length, 0);
      assert.equal(added.filter(event => ['tool.requested', 'request.dispatch_attempted'].includes(event.type)).length, 0);
      assert.equal(cold.storage.getRun(runId)?.status, 'completed');
      assert.equal(cold.storage.getFactCheckStatus(f.projectId).status, 'blocked');
    } finally { cold.close(); }
  } finally { clean(f); }
});

for (const missingDispatch of [false, true]) {
  it(`rebuilds cold collaboration readiness from the actual verification dispatch (${missingDispatch ? 'missing' : 'present'})`, { skip: !haveReplay }, async () => {
    const f = await copyFactReplay();
    try {
      const runId = await runToBoundary(f, 'collaboration', 'prepared', 'passed');
      const lastSeq = f.storage.listRunEvents(runId).at(-1)!.projectSeq;
      assert.equal(factSubmissionForRun(f.storage, f.projectId, runId), null);
      const provider = new RecoveryProvider('passed');
      const cold = reopen(f, provider);
      try {
        if (missingDispatch) {
          const settle = cold.storage.settleRuntimeOperation.bind(cold.storage);
          cold.storage.settleRuntimeOperation = input => {
            const saved = settle(input);
            const result = input.eventPayload.result as { toolName?: string } | undefined;
            if (input.state === 'completed' && result?.toolName === 'record_fact_judgment') {
              const attempt = cold.storage.listRunEvents(runId).findLast(event =>
                event.type === 'request.dispatch_attempted' && event.payload.actor === 'fact_check')!;
              withCopyDatabase(cold.storage, database => database.prepare('DELETE FROM events WHERE id=?').run(attempt.id));
            }
            return saved;
          };
        }
        await cold.bridge.resumeRun(runId, 'resume', { operationId: 'cold-fact-readiness' });
        await stopRunning(cold.storage, runId);
        assert.deepEqual(provider.requests.map(request => JSON.parse(request.messages[1]!.content).factPhase), ['verify']);
        const project = cold.storage.inspectProject(f.projectId)!;
        const received = JSON.parse(provider.requests[0]!.messages[1]!.content);
        assert.deepEqual([received.bodyVersionId, received.evidenceVersionId, received.titleVersionId],
          [project.latestBodyVersionId, project.currentEvidenceVersionId, project.currentTitleVersionId]);
        const added = cold.storage.listRunEvents(runId).filter(event => event.projectSeq > lastSeq);
        if (missingDispatch) {
          const failed = added.find(event => event.type === 'tool.failed' && (event.payload.result as { toolName?: string } | undefined)?.toolName === 'submit_fact_check');
          assert.equal((failed?.payload.result as { error?: { code?: string } } | undefined)?.error?.code, 'READINESS_CONTEXT_READ_REQUIRED');
          assert.equal(factSubmissionForRun(cold.storage, f.projectId, runId), null);
        } else {
          assert.equal(added.filter(factReceipt).length, 1);
          assert.equal(factSubmissionForRun(cold.storage, f.projectId, runId)?.assessment.status, 'passed');
          assert.equal(cold.storage.getRun(runId)?.status, 'completed');
        }
      } finally { cold.close(); }
    } finally { clean(f); }
  });
}
