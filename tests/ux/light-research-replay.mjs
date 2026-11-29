/** Run with node --import tsx against a frozen SQLite backup of 智力脱离肉身. */
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, copyFileSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import { openWorkspaceStorage } from '../../packages/storage/src/index.ts';
import { ModelProviderBase } from '../../packages/runtime/llm/src/index.ts';
import { WritingApplicationService } from '../../packages/application/src/index.ts';
import { requestInputBreakdown } from '../../packages/client-bridge/src/request-input-breakdown.ts';

const [fixture, output, scenario] = process.argv.slice(2);
assert.ok(fixture && output && ['normal', 'timeout'].includes(scenario), 'Expected frozen DB, report path and normal or timeout');
const checksum = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
const originalHash = checksum(fixture);
const workspacePath = mkdtempSync(join(tmpdir(), 'wa-light-research-'));
mkdirSync(join(workspacePath, '.writing-agent'));
copyFileSync(fixture, join(workspacePath, '.writing-agent', 'workspace.sqlite3'));
const storage = openWorkspaceStorage({ workspacePath });
const projectId = 'project:d7b47691-92f2-47e3-b554-a437bea73511';
const historicalRun = 'd6ecdeab-8457-4883-aed1-e2858634a204';
const history = storage.listRunEvents(historicalRun);
const event = (seq) => history.find((e) => e.projectSeq === seq);
const queries = [81, 88, 95, 102].map((i) => event(i).payload.arguments.query);
const rows = new Map(queries.map((q, i) => [q, JSON.parse(event([87, 94, 101, 108][i]).payload.result.result.evidenceText)]));
const examples = [
  {
    ref: 'Q1R1',
    text: 'a team of three trained, independent human examiners',
    point: '研究比较三人评审组与换入 GPT-4 后评分的一致性。',
    boundary: '仅说明开放题评分的研究设计。',
  },
  {
    ref: 'Q3R1',
    text: 'problematic complaint-handling processes and inaccurate compliance reviews',
    point: '律所解读的纽约审计指出投诉处理和合规审查存在问题。',
    boundary: '只引用对该次审计的转述。',
  },
];
const abort = new AbortController();
const guard = setTimeout(() => abort.abort('test deadline'), 105_000);
const snapshots = [];
const lookups = [];
let directorRead = false,
  concurrency = 0,
  peakConcurrency = 0,
  providerError;
const originalFetch = globalThis.fetch;
globalThis.fetch = async (url, options) => {
  assert.equal(String(url), 'https://api.deepseek.com/v1/tools/search');
  const q = JSON.parse(options.body).query;
  assert.ok(rows.has(q));
  lookups.push(q);
  peakConcurrency = Math.max(peakConcurrency, ++concurrency);
  try {
    await delay(60);
    return Response.json({
      results: rows.get(q).map((r) => ({ title: r.title, url: r.url, summary: r.excerpt, date: r.publishedDate })),
    });
  } finally {
    concurrency--;
  }
};
const stateOf = (r) =>
  JSON.parse(
    r.messages
      .findLast((m) => m.role === 'user' && m.content.includes('COLLABORATION_STATE='))
      .content.split('COLLABORATION_STATE=')
      .at(-1),
  );
const outputTool = (r, name, args) => ({
  type: 'tool_call_delta',
  index: 0,
  id: 'offline-' + r.requestId,
  name,
  argumentsDelta: JSON.stringify(args),
});
class OfflineProvider extends ModelProviderBase {
  constructor() {
    super('rc128-offline', '1', { protocol: 'mock', streaming: 'supported', tools: 'supported', usage: 'unknown' });
  }
  async *providerStream(r) {
    try {
      const state = stateOf(r);
      snapshots.push({ id: r.requestId, actor: state.actor });
      assert.ok(snapshots.length <= 20);
      if (state.actor === 'director') {
        if (!directorRead) {
          directorRead = true;
          yield outputTool(r, 'read_material', { ...event(59).payload.arguments, maxChars: 12000 });
        } else if (state.unreadArtifactVersionIds.length) {
          yield outputTool(r, 'read_artifact_version', { versionId: state.unreadArtifactVersionIds[0] });
        } else {
          yield outputTool(
            r,
            'director_decide',
            state.nextStage === 'research'
              ? event(76).payload.arguments
              : {
                  action: 'dispatch',
                  stage: state.nextStage,
                  reason: '按作者已确认的方向继续。',
                  questions: [],
                  readinessReason: '已读取本阶段材料。',
                },
          );
        }
        yield { type: 'completed', finishReason: 'tool_calls' };
        return;
      }
      if (state.actor === 'research') {
        assert.equal(r.tools?.length ?? 0, 0);
        if (!state.passages) {
          yield { type: 'text_delta', delta: JSON.stringify({ queries }) };
        } else {
          for (const e of examples) assert.ok(state.passages.find((p) => p.id === e.ref)?.text.includes(e.text));
          if (scenario === 'timeout') {
            // A stalled provider may even ignore abort. The application must save on its own timer.
            await new Promise(() => {});
            return;
          }
          yield {
            type: 'text_delta',
            delta: JSON.stringify({
              selections: examples.map(({ ref: id, point, boundary }) => ({ id, point, boundary })),
              gaps: ['本次材料没有证明机器可以取代所有人的品味判断。'],
            }),
          };
        }
      } else if (state.actor === 'outline') {
        const question = state.confirmedFocus.question;
        const moments = examples.map((e) => {
          const reading = state.sourceReadings.find((s) => s.text.includes(e.text));
          assert.ok(reading, e.ref);
          return { sourceUrl: reading.url, quote: e.text, interest: e.boundary };
        });
        yield {
          type: 'text_delta',
          delta: JSON.stringify({
            content: '从一次评卷和一次招聘审计，分别写判断和担责。',
            prewriting: {
              decision: 'ready',
              promise: question,
              readerPayoff: '区分做出判断和承担后果。',
              reason: '两个例子足以展开。',
              queries: [],
              questions: [],
              readingRoute: { question, moments },
              narrativePlan: {
                questionToAnswer: question,
                openingSituation: '假设你坐在阅卷室里，系统可以给卷子打分，学生要求复核时由谁签字？',
                analysisSections: [
                  { heading: '分由谁打', readerGain: '看清评分研究的范围。' },
                  { heading: '出错找谁', readerGain: '看见投诉的实际去向。' },
                ],
                ending: { mode: 'actionable_heuristic', focus: '遇到自动决定时，先问谁能说明理由、谁来处理复核。' },
              },
            },
          }),
        };
      } else if (state.actor === 'draft') {
        abort.abort();
        return;
      } else {
        throw Error('Unexpected actor ' + state.actor);
      }
      yield { type: 'completed', finishReason: 'stop' };
    } catch (err) {
      providerError = err;
      abort.abort();
    }
  }
}
try {
  const service = new WritingApplicationService({
    storage,
    provider: new OfflineProvider(),
    factSearchConfiguration: () => ({
      parallelEnabled: false,
      tavilyEnabled: false,
      deepseekEnabled: true,
      researchSearchLimit: 10,
      authorizationMode: 'enabled_services',
      getDeepSeekKey: async () => 'offline-key',
    }),
  });
  const input = () => ({
    projectId,
    sessionId: storage.getRun(historicalRun).sessionId,
    model: 'offline',
    parameters: {},
    signal: abort.signal,
    expectedProjectRevision: storage.inspectProject(projectId).revision,
    expectedBriefVersionId: storage.inspectProject(projectId).currentBriefVersionId,
  });
  const first = await service.startDraft(input()).result;
  if (providerError) throw providerError;
  const approval = service.getCheckpointApproval(projectId, first.runId);
  assert.ok(
    approval,
    JSON.stringify([
      first,
      storage
        .listRunEvents(first.runId)
        .slice(-3)
        .map((e) => e.payload),
    ]).slice(0, 2000),
  );
  await service.approveStageCheckpoint({ projectId, runId: first.runId, operationId: 'offline-confirm', approval });
  await service.resumeDraft({
    ...input(),
    runId: first.runId,
    operationId: 'offline-continue',
    decision: 'resume',
    userInstruction: '认可当前阶段，继续下一步',
  }).result;
  if (providerError) throw providerError;
  const runEvents = storage.listRunEvents(first.runId);
  const assignment = runEvents.find(
    (e) => e.type === 'tool.completed' && e.payload.result.result.collaboration?.stage === 'research',
  );
  const evidenceId = storage.inspectProject(projectId).currentEvidenceVersionId;
  const version = storage.getArtifactVersion(evidenceId),
    ledger = JSON.parse(version.content);
  const elapsedMs = Date.parse(version.createdAt) - Date.parse(assignment.occurredAt);
  assert.ok(elapsedMs > 0 && elapsedMs <= (scenario === 'normal' ? 60_000 : 90_000), 'research save duration ' + elapsedMs);
  if (scenario === 'timeout') {
    assert.ok(elapsedMs > 87_000);
    assert.match(ledger.notes, /90 秒/);
    assert.match(ledger.notes, /尚未完成选材/);
  }
  const paired = runEvents.filter(
    (e) =>
      e.type === 'tool.completed' &&
      e.payload.result.toolName === 'submit_writing_stage' &&
      e.payload.result.result.stage === 'research',
  );
  assert.equal(paired.length, 1);
  const fromSearch = ledger.claims.filter((c) => c.verification_status === 'search_excerpt');
  const savedRows = runEvents
    .filter((e) => e.type === 'tool.completed' && e.payload.result.toolName === 'search_research_sources')
    .flatMap((e) => JSON.parse(e.payload.result.result.evidenceText));
  const identity = (url, quote) => JSON.stringify([new URL(url).href.split('#')[0], quote.trim()]);
  if (scenario === 'timeout') {
    assert.deepEqual(
      new Set(fromSearch.map((c) => identity(c.source_url, c.source_quote))),
      new Set(savedRows.filter((r) => r.excerpt?.trim()).map((r) => identity(r.url, r.excerpt))),
    );
  } else {
    assert.equal(ledger.claims.length, examples.length);
    assert.equal(fromSearch.length, examples.length);
  }
  assert.equal(runEvents.filter((e) => e.type === 'search.attempt_started').length, 4);
  assert.equal(
    runEvents.filter((e) => e.type === 'tool.requested' && ['read_fact_source', 'read_fact_record'].includes(e.payload.toolName))
      .length,
    0,
  );
  assert.equal(peakConcurrency, 4);
  assert.deepEqual([...lookups].sort(), [...queries].sort());
  const persisted = storage.listRequestSnapshots(first.runId);
  const requests = snapshots
    .filter((s) => ['research', 'outline', 'draft'].includes(s.actor))
    .map((s) => {
      const saved = persisted.find((r) => r.requestId === s.id);
      const state = stateOf(saved.request);
      const matched = examples.map((e) => {
        const row = ledger.claims.find((c) => c.source_quote.includes(e.text));
        assert.ok(row && row.verification_status === 'search_excerpt');
        assert.ok([...rows.values()].flat().some((r) => r.url === row.source_url && r.excerpt.includes(row.source_quote)));
        return (state.sourceReadings ?? []).some((r) => r.url === row.source_url && r.text.includes(e.text));
      });
      if (s.actor !== 'research') assert.deepEqual(matched, [true, true]);
      return { ...s, snapshotId: saved.snapshotId, characters: requestInputBreakdown(saved.request).totalCharacters, matched };
    });
  assert.deepEqual(
    requests.map((r) => r.actor),
    ['research', 'research', 'outline', 'draft'],
  );
  assert.equal(checksum(fixture), originalHash);
  mkdirSync(dirname(resolve(output)), { recursive: true });
  writeFileSync(
    output,
    JSON.stringify(
      {
        scenario,
        runId: first.runId,
        sourceSnapshotSha256: originalHash,
        elapsedMs,
        queries,
        peakConcurrency,
        internetRequests: 0,
        researchLedgerCount: paired.length,
        ledgerVersionId: evidenceId,
        ledgerClaimCount: ledger.claims.length,
        savedSearchRows: savedRows.length,
        ledgerSearchExcerpts: fromSearch.length,
        notes: ledger.notes,
        requests,
      },
      null,
      2,
    ),
  );
  console.log(scenario, elapsedMs, 'ms; saved ledger and both downstream request snapshots verified.');
} finally {
  globalThis.fetch = originalFetch;
  clearTimeout(guard);
  storage.close();
  if (dirname(workspacePath) === tmpdir()) rmSync(workspacePath, { recursive: true, force: true });
}
