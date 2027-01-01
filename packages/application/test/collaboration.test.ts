import assert from "node:assert/strict";
import { buildExpertInstructions } from '../../writing-pack/src/expert-instructions.js';
import { READER_FIRST_PLAN, FINAL_PUBLICATION_PLAN } from '../../writing-pack/src/index.js';
import { RUN_PLAN_VERSION } from '../../runtime/agent/src/index.js';
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { ModelProviderBase, type ModelRequest, type ProviderStreamEvent } from "../../runtime/llm/src/index.js";
import { openWorkspaceStorage } from "../../storage/src/index.js";
import { getRolePromptCatalog, WritingApplicationService } from "../src/index.js";
import { createToolPermissionGrant } from '../../runtime/tools/src/index.js';
import { createConversationIntent } from '../src/conversation-intent.js';
import { boundLocalFactSources } from '../src/local-fact-passages.js';
import { outlineBeforeLookup } from '../src/research-supplement.js';
import { collaborationState } from "./collaboration-fixture.js";
import { factInputForModel } from './helpers/fact-judgment-wire.js';
import { getPublicationCandidates, choosePublicationCandidate } from '../src/publication-choice.js';
import { createApplicationBridge } from '../../client-bridge/src/application-bridge.js';
import { DesktopClientBridge } from '../../client-bridge/src/desktop-bridge.js';
import { dispatchDesktopRpc } from '../../../apps/desktop/src/rpc-host.js';
import { directorFixtureTurn, editorialPlanFixture, factPreparationFixtureEvents, publicStageFixtureEvents, readerSimulationFixtureEvents, readerSimulationFixtureIdentity, revisionComparisonFixture, readingFixture } from './collaboration-fixture.js';
import type { ReviewFinding } from '../src/review-closure.js';
import { intentFixtureEvents, withCheckpointIntent, withIntentFixture } from './intent-fixture.js';
import { createWritingWorkflowTools } from '../src/workflow-tools.js';
import { deliveredInlineMaterialIds, inlineMaterialContext } from '../src/material-context.js';
import { getConversationIntakeState } from '../src/conversation-intake.js';
import { parseEvidenceLedger, type ArtifactVersion } from '../../writing-core/src/index.js';
import { expandResearchEvidence, prepareResearchEvidence } from '../src/research-evidence.js';
import { saveProjectStyleSelection } from '../src/style-selection.js';
import { styleStatistics, STYLE_APPLICATION_POLICY } from '../../writing-core/src/style-package.js';

const contradictedArticleQuote = '发布公告称今年增长99%。';
const contradictionEvidence = {
  evidence_id: 'E042', claim_type: 'number', claim_text: '发布公告确认今年增长9%。',
  source_title: '发布公告', source_url: 'https://example.com/release', source_publisher: '公告发布方',
  source_quote: '发布公告确认今年增长9%，且澄清此前的增长99%是录入错误。',
  accessed_at: '2026-11-28', reliability: 'high', use_boundary: '只核对公告的当年增长率。', verification_status: 'collected',
};

export class CollaborationProvider extends ModelProviderBase {
  requests: ModelRequest[] = [];
  constructor(readonly blocked = false) { super("collaboration-mock", "1.0.0", { protocol: "mock", tools: "supported", streaming: "supported", usage: "unknown" }); }
  protected async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
    const intent = intentFixtureEvents(request);
    if (intent) { yield* intent; return; }
    this.requests.push(structuredClone(request));
    const user = request.messages[1]?.content;
    if (this.blocked && user?.startsWith('{"factPhase"')) {
      const facts = factInputForModel(user);
      if (facts.factPhase === 'extract' && facts.body.includes(contradictedArticleQuote)) {
        yield { type: 'text_delta', delta: JSON.stringify({ claims: [{ articleQuote: contradictedArticleQuote,
          claimText: '公告写的是增长99%', matchedEvidenceIds: ['E042'], location: 'body', suggestedQuery: '发布公告 增长99% 增长9% 录入错误' }],
          noFactualClaimsReason: '' }) };
        yield { type: 'completed', finishReason: 'stop' }; return;
      }
      if (facts.factPhase === 'verify' && facts.claims.length) {
        const claim = facts.claims[0];
        const evidence = claim.evidence.find((item: { id: string; source_quote: string }) =>
          item.id === 'E042' && item.source_quote.includes('增长9%'));
        assert.ok(evidence);
        yield { type: 'text_delta', delta: JSON.stringify({ judgments: [{ claimId: claim.claimId, status: 'CONTRADICTED',
          important: true, summary: '发布公告澄清增长率为9%。', action: '按公告改成9%。', evidenceIds: [evidence.id] }] }) };
        yield { type: 'completed', finishReason: 'stop' }; return;
      }
    }
    const reader = readerSimulationFixtureEvents(request);
    if (reader) { yield* reader; return; }
    const extraction = factPreparationFixtureEvents(request);
    if (extraction) { yield* extraction; return; }
    if (collaborationState(request)?.revisionReturn) { yield* directorFixtureTurn(request)!; return; }
    if (!request.messages.some(m => m.content.includes('COLLABORATION_STATE='))) {
      if (request.tools?.some(t => t.name === 'respond_author')) {
        yield { type: 'tool_call_delta', index: 0, id: request.requestId, name: 'respond_author', argumentsDelta: JSON.stringify({ reply: '我们先讨论当前这一条，不交接下一位。' }) };
        yield { type: 'completed', finishReason: 'tool_calls' };
      } else {
        yield { type: 'text_delta', delta: '我们先讨论当前这一条，不交接下一位。' };
        yield { type: 'completed', finishReason: 'stop' };
      }
      return;
    }
    const raw = request.messages.find((message) => message.role === "user")?.content ?? "";
    const state = JSON.parse(raw.split("\nCOLLABORATION_STATE=")[1]!) as { actor: string; nextStage: string | null; stage: string | null; inputVersionIds: string[]; unreadArtifactVersionIds: string[]; factCheck?: { status: string }; finished: boolean; ready: boolean };
    let name: string; let args: unknown;
    state.ready ||= request.messages.some((message) => message.role === "tool" && message.name === "assess_writing_readiness" && JSON.parse(message.content).ok === true);
    if (state.actor === "director") {
      if (state.finished) { yield { type: "text_delta", delta: "已完成" }; yield { type: "completed", finishReason: "stop" }; return; }
      const readIds = request.messages.flatMap((message) => message.role === "tool" && message.name === "read_artifact_version" ? [JSON.parse(message.content).result?.versionId] : []);
      const unread = !state.ready ? state.unreadArtifactVersionIds.find((id) => !readIds.includes(id)) : undefined;
      if (unread !== undefined) {
        yield { type: "tool_call_delta", index: 0, id: `read-${this.requests.length}`, name: "read_artifact_version", argumentsDelta: JSON.stringify({ versionId: unread }) };
        yield { type: "completed", finishReason: "tool_calls" }; return;
      }
      name = state.ready ? "director_decide" : "assess_writing_readiness";
      args = state.ready ? { action: state.nextStage === null ? "finish" : "dispatch", stage: state.nextStage, reason: "按输入版本推进；综合独立意见后安排修订", inputVersionIds: state.inputVersionIds, questions: [] } : { status: "ready", reason: "当前个人表达范围充分", questions: [] };
    } else if (state.actor === 'title') {
      name = 'submit_publication_candidates';
      args = { candidates: [
        { title: '安静', opening: null, distributionCopy: null, rationale: '原稿标题的观察角度' },
        { title: '把安静留在窗边', opening: null, distributionCopy: null, rationale: '保留具体意象' },
        { title: '停下来听一听', opening: null, distributionCopy: null, rationale: '邀请读者感受' },
      ] };
    } else {
      name = "submit_writing_stage";
      const body = `# 安静\n\n我喜欢这样的安静。${state.stage}${raw.includes("改成对比结构") ? "对比版" : ""}${this.blocked ? `\n\n${contradictedArticleQuote}` : ''}`;
      const ledger = this.blocked ? JSON.stringify({ claims: [contradictionEvidence], notes: '已记录公告核查的范围。' })
        : '{"claims":[],"notes":"仅个人感受"}';
      args = { stage: state.stage, content: state.stage === 'research' ? ledger : state.stage?.startsWith('review_') ? `SECRET_OPINION_${state.stage}` : body };
    }
    const prose = publicStageFixtureEvents(request, name, args);
    if (prose) { yield* prose; return; }
    yield { type: "tool_call_delta", index: 0, id: `call-${this.requests.length}`, name, argumentsDelta: JSON.stringify(args) };
    yield { type: "completed", finishReason: "tool_calls" };
  }
}

type ResearchState = NonNullable<ReturnType<typeof collaborationState>>;

class LightResearchProvider extends CollaborationProvider {
  researchRequests: ModelRequest[] = [];
  constructor(private readonly respond: (state: ResearchState, request: ModelRequest) => ProviderStreamEvent[]) { super(); }
  protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
    const state = collaborationState(request);
    if (!state?.researchPhase) { yield* super.providerStream(request); return; }
    this.requests.push(request);
    this.researchRequests.push(request);
    yield* this.respond(state, request);
  }
}

function researchJson(output: object): ProviderStreamEvent[] {
  return [{ type: 'text_delta', delta: JSON.stringify(output) }, { type: 'completed', finishReason: 'stop' }];
}

function tavilyResearch(researchSearchLimit = 4) {
  return { parallelEnabled: false, tavilyEnabled: true, authorizationMode: 'enabled_services' as const,
    researchSearchLimit, getTavilyKey: async () => 'synthetic' };
}

function researchPhases(provider: LightResearchProvider) {
  for (const request of provider.researchRequests) assert.deepEqual(request.tools ?? [], []);
  return provider.researchRequests.map(request => collaborationState(request)!.researchPhase);
}

for (const interruptedCommit of [false, true]) for (const action of ['resume_checkpoint', 'full_writing', 'fact_check', 'continue_title'] as const) it(`recovers persisted ${action} after process replacement without duplicate handoff (commit interrupted=${interruptedCommit})`, async () => {
  class HandoffProvider extends CollaborationProvider {
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      const tool = request.tools?.find(t => ['request_author_fact_check', 'request_author_full_writing', 'choose_publication'].includes(t.name));
      if (tool) {
        yield { type: 'tool_call_delta', index: 0, id: request.requestId, name: tool.name,
          argumentsDelta: JSON.stringify(tool.name === 'choose_publication' ? { index: 1 } : {}) };
        yield { type: 'completed', finishReason: 'tool_calls' }; return;
      }
      yield* super.providerStream(request);
    }
  }
  const provider = new HandoffProvider();
  const f = setup(provider, action === 'resume_checkpoint' || action === 'continue_title' ? 'co_creation' : 'autonomous');
  let bridge: ReturnType<typeof createApplicationBridge> | undefined;
  try {
    const first = await f.app.runDraft(f.input);
    if (action === 'continue_title') {
      for (let index = 0; index < 7; index++) await f.app.resumeDraft(withCheckpointIntent(f.storage, {
        ...f.input, runId: first.runId, operationId: `title-stage-${index}`, decision: 'resume', userInstruction: '继续',
        expectedProjectRevision: f.storage.inspectProject('p')!.revision })).result;
      assert.equal(f.storage.getRun(first.runId)?.stopReason, 'WRITING_INPUT_REQUIRED');
    }
    const sessionId = f.storage.getRun(first.runId)!.sessionId;
    const text = { resume_checkpoint: '认同', full_writing: '请根据当前材料生成一份完整稿件',
      fact_check: '正文别动，只重新做一次事实核查', continue_title: '就用第一个吧' }[action];
    const source = f.app.startAuthorTurn({ projectId: 'p', sessionId, model: 'mock', parameters: {}, userInstruction: text });
    const finishRun = f.storage.finishRun.bind(f.storage);
    if (interruptedCommit) f.storage.finishRun = input => input.runId === source.runId && input.status === 'completed'
      ? f.storage.getRun(source.runId)! : finishRun(input);
    assert.equal((await source.result).ok, true);
    f.storage.finishRun = finishRun;
    if (interruptedCommit) {
      f.storage.recoverProjectRuns('p');
      assert.equal(f.storage.getRun(source.runId)?.status, 'interrupted');
    }
    const afterAuthor = provider.requests.length;
    const beforeHandoff = f.storage.listEvents('p').at(-1)!.projectSeq;
    const previousAssessmentId = f.storage.getFactCheckStatus('p').assessment?.id;
    const restarted = new WritingApplicationService({ storage: f.storage, provider: withIntentFixture(provider) });
    const model = { model: 'mock', parameters: {}, providerLabel: 'test', credentialReference: null, budget: f.input.budget };
    bridge = createApplicationBridge({ service: restarted, model, workspaceId: 'test' });
    for (let i = 0; i < 1000; i++) {
      await new Promise(r => setTimeout(r, 5));
      await bridge.refresh();
      if (!f.storage.listRuns('p').some(r => r.status === 'running')) break;
    }
    const consumed = f.storage.listEvents('p').filter(e => ['run.started', 'run.resumed'].includes(e.type) && e.operationId.startsWith('workflow-handoff:'));
    assert.equal(consumed.length, 1);
    const factHandoff = action === 'fact_check' || action === 'continue_title';
    if (factHandoff) {
      const runId = consumed[0]!.runId!;
      assert.equal(consumed[0]!.type, action === 'fact_check' ? 'run.started' : 'run.resumed');
      assert.equal(runId === first.runId, action === 'continue_title');
      assert.equal(f.storage.getRun(runId)?.status, 'completed');
      assert.equal(f.storage.getRun(runId)?.sessionId, sessionId);
      // withIntentFixture answers fixed fact model requests before the wrapped
      // provider sees them. Count actual dispatched request snapshots instead.
      const dispatches = f.storage.listRunEvents(runId).filter(event => event.projectSeq > beforeHandoff &&
        event.type === 'request.dispatch_attempted' && ['fact_extract', 'fact_check'].includes(String(event.payload.actor)));
      assert.deepEqual(dispatches.map(event => event.payload.actor), ['fact_extract', 'fact_check']);
      const report = f.storage.getFactCheckStatus('p');
      assert.equal(report.status, 'passed');
      assert.notEqual(report.assessment?.id, previousAssessmentId);
      assert.equal(report.assessment?.actor.kind === 'agent' && report.assessment.actor.runId, runId);
    } else assert.ok(provider.requests.length > afterAuthor);
    const count = provider.requests.length;
    const dispatched = f.storage.listEvents('p').filter(event => event.type === 'request.dispatch_attempted').length;
    bridge.dispose();
    bridge = createApplicationBridge({ service: new WritingApplicationService({ storage: f.storage, provider: withIntentFixture(provider) }), model, workspaceId: 'test' });
    await bridge.refresh();
    assert.equal(provider.requests.length, count);
    if (factHandoff) {
      const events = f.storage.listEvents('p');
      assert.equal(events.filter(event => event.type === 'request.dispatch_attempted').length, dispatched);
      assert.equal(events.filter(event => ['run.started', 'run.resumed'].includes(event.type) && event.operationId.startsWith('workflow-handoff:')).length, 1);
    }
    if (action === 'resume_checkpoint') assert.equal(f.storage.listRunEvents(first.runId).findLast(e => e.type === 'run.waiting_user')?.payload.stage, 'draft');
  } finally { bridge?.dispose(); f.close(); }
});

for (const parallelEnabled of [false, true]) it(`full workflow keeps research and final searches separate (enabled=${parallelEnabled})`, async () => {
  const provider = new LightResearchProvider(() => researchJson({ queries: [] }));
  const f = setup(provider);
  try {
    const app = new WritingApplicationService({ storage: f.storage, provider,
      factSearchConfiguration: () => ({ parallelEnabled, tavilyEnabled: false }) });
    const result = await app.runDraft(f.input);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(researchPhases(provider), parallelEnabled ? ['plan'] : []);
    const checks = provider.requests.filter(request => collaborationState(request)?.stage === 'fact_check');
    assert.ok(checks.length > 0);
    for (const request of provider.requests) {
      assert.ok(!request.tools?.some(tool => ['search_fact_sources', 'search_research_sources', 'read_fact_source'].includes(tool.name)));
    }
    const verification = checks.find(request => collaborationState(request)?.factPhase === 'verify')!;
    assert.equal(verification.tools?.length ?? 0, 0);
    assert.equal(verification.messages.length, 2);
    assert.ok(!f.storage.listRunEvents(result.runId).some(event => event.type === 'search.attempt_started'));
  } finally { f.close(); }
});

it('saves the research ledger after the final allowed search using only the actually delivered intake turns', async () => {
  const topic = '社区图书馆缺钱时，怎样保住夜班工人的借阅时间？';
  const provider = new LightResearchProvider(state => state.researchPhase === 'plan'
    ? researchJson({ queries: ['图书馆 延长 周末 夜班 案例'] })
    : researchJson({ selections: [{ id: 'Q1R1', point: '周末延长服务时间。', boundary: '仅限这家图书馆。' }], gaps: [] }));
  const f = setup(provider, 'co_creation', 0, 'deep', undefined, 'pasted_text', 'conversation', true);
  const original = globalThis.fetch;
  let searches = 0;
  globalThis.fetch = async () => {
    searches++;
    return Response.json({ results: [{ title: '延长服务', url: 'https://example.org/library', content: '图书馆周末开放时间延长两小时，方便夜班工人借阅图书。' }] });
  };
  try {
    const actor = { kind: 'user', id: 'conversation-user' } as const;
    const note = '请看一下成本。';
    const materialIds = ['intake-user-one', 'intake-user-two'];
    const revision = () => f.storage.inspectProject('p')!.revision;
    for (const [index, id] of materialIds.entries()) {
      assert.ok(f.storage.importMaterial({ projectId: 'p', operationId: id, expectedProjectRevision: revision(), actor, materialId: id,
        displayName: id, sourceKind: 'pasted_text', sourceReference: null, role: 'illustrative', trustLabel: 'user_provided_untrusted',
        permissionScope: 'project_only', content: index ? note : topic }).ok);
    }
    const base = f.storage.getWritingBriefVersion(f.input.expectedBriefVersionId)!;
    assert.ok(f.storage.saveWritingBrief({ projectId: 'p', operationId: 'selected', actor, expectedProjectRevision: revision(),
      baseVersionId: base.id, brief: { ...base.brief, topic, materialIds } }).ok);
    const app = new WritingApplicationService({ storage: f.storage, provider,
      researchConfirmationRequired: true, factSearchConfiguration: () => tavilyResearch(1) });
    const run = await app.runDraft({ ...f.input, expectedProjectRevision: revision(),
      expectedBriefVersionId: f.storage.inspectProject('p')!.currentBriefVersionId! });
    assert.equal(searches, 1);
    assert.deepEqual(researchPhases(provider), ['plan', 'select']);
    assert.equal(collaborationState(provider.researchRequests[0]!)!.task, topic + '\n' + note);
    const events = f.storage.listRunEvents(run.runId);
    assert.equal(events.findLast(e => e.type === 'run.waiting_user')?.payload.stage, 'research', JSON.stringify(run));
    const materials = f.storage.listMaterials('p');
    assert.deepEqual(deliveredInlineMaterialIds(f.storage, run.runId, materials), materialIds);
    assert.deepEqual(deliveredInlineMaterialIds(f.storage, run.runId, materials.slice(0, 1)), []);
    assert.deepEqual(deliveredInlineMaterialIds(f.storage, run.runId, materials.map(m => ({...m, content: m.content + '新内容'}))), []);
    assert.ok(f.storage.inspectProject('p')!.currentEvidenceVersionId);
  } finally { globalThis.fetch = original; f.close(); }
});

it('optional front research batches configured Tavily queries before selecting material without forcing a final search', { timeout: 10000 }, async () => {
  const queries = ['主题关键公开背景一', '主题关键公开背景二'];
  const englishTitle = 'AI is changing the nature of economic goods';
  const englishQuote = 'Rival goods are consumed by one person and cannot simultaneously be used by another.';
  const titleZh = '人工智能正在改变经济物品的性质';
  const quoteZh = '竞争性物品由一个人消费时，其他人无法同时使用。';
  const provider = new LightResearchProvider(state => state.researchPhase === 'plan' ? researchJson({ queries })
    : researchJson({ selections: [{ id: 'Q2R1', point: '第二条摘录讲的是竞争性物品。', boundary: '只按摘录记载。', titleZh, quoteZh }], gaps: [] }));
  const f = setup(provider);
  const researchOverrides = new Map([['research.plan', '只规划能检验争议的检索。'], ['research.selection', '保留能对比差异的摘录。']]);
  f.storage.getRolePromptOverride = (id, projectId) => {
    assert.equal(projectId, 'p');
    return researchOverrides.get(id);
  };
  const original = globalThis.fetch;
  const sent: string[] = [];
  let active = 0, peak = 0;
  let release!: () => void;
  const bothStarted = new Promise<void>(resolve => { release = resolve; });
  globalThis.fetch = async (_url, init) => {
    const query = (JSON.parse(String(init?.body)) as { query: string }).query;
    sent.push(query);
    active++;
    peak = Math.max(peak, active);
    if (active === 2) release();
    await bothStarted;
    active--;
    const number = queries.indexOf(query) + 1;
    return Response.json({ results: [{ title: number === 2 ? englishTitle : '公开背景', url: 'https://example.com/fact/' + number,
      content: number === 2 ? englishQuote : '公开背景摘录 ' + number }] });
  };
  try {
    const app = new WritingApplicationService({ storage: f.storage, provider, factSearchConfiguration: () => tavilyResearch() });
    const result = await app.runDraft(f.input);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(sent.slice().sort(), queries.slice().sort());
    assert.equal(peak, 2);
    assert.deepEqual(researchPhases(provider), ['plan', 'select']);
    assert.match(provider.researchRequests[0]!.messages[0]!.content, /只规划能检验争议的检索。.*"queries"/su);
    assert.match(provider.researchRequests[1]!.messages[0]!.content, /保留能对比差异的摘录。.*"selections"/su);
    assert.doesNotMatch(provider.researchRequests[0]!.messages[0]!.content, /按本题的材料缺口/u);
    assert.deepEqual(collaborationState(provider.researchRequests[1]!)?.passages?.find(row => row.id === 'Q2R1'), {
      id: 'Q2R1', kind: 'search_excerpt', title: englishTitle, text: englishQuote, sourceHost: 'example.com', translateTitle: true, translateQuote: true,
    });
    assert.match(provider.researchRequests[1]!.messages[0]!.content, /titleZh.*quoteZh/u);
    const ledger = f.storage.listArtifactVersions('p', 'evidence', 'main').at(-1)!;
    const [claim] = JSON.parse(ledger.content).claims;
    assert.equal(claim.source_title, englishTitle);
    assert.equal(claim.source_quote, englishQuote);
    assert.equal(claim.titleZh, titleZh);
    assert.equal(claim.quoteZh, quoteZh);
    const events = f.storage.listRunEvents(result.runId);
    const batch = events.find(event => event.type === 'tool.requested' && event.payload.toolName === 'run_research_searches');
    assert.ok(batch);
    const calls = events.filter(event => event.type === 'tool.requested' && event.payload.toolName === 'search_research_sources');
    assert.equal(calls.length, 2);
    assert.ok(calls.every(event => event.payload.parentOperationId === batch.operationId));
    assert.ok(provider.requests.some(request => collaborationState(request)?.factPhase === 'verify'));
    assert.ok(!events.some(event => event.type === 'tool.requested' && event.payload.toolName === 'search_fact_sources'));
  } finally { release(); globalThis.fetch = original; f.close(); }
});

it('waits for desktop approval of the selected search result before outlining from the saved version', async () => {
  const quote = '原始访谈记录了团队交接时具体核对的两件事。';
  const queries = ['案例一', '案例二', '案例三', '案例四', '案例五'].map(item => '团队交接 ' + item);
  const provider = new LightResearchProvider(state => state.researchPhase === 'plan'
    ? researchJson({ queries: [queries[0], ...queries] })
    : researchJson({ selections: [{ id: 'Q2R1', claim_type: 'case_report', point: '访谈描述团队交接。', boundary: '只使用访谈摘录。' }],
      gaps: [{ id: 'gap1', point: '缺少完整原文。', boundary: '不能据此断言交接已完成。' }] }));
  const f = setup(provider, 'co_creation', 0, 'deep');
  const original = globalThis.fetch;
  let local: ReturnType<typeof createApplicationBridge> | undefined;
  let desktop: DesktopClientBridge | undefined;
  const sent: string[] = [];
  globalThis.fetch = async (_url, init) => {
    const query = (JSON.parse(String(init?.body)) as { query: string }).query;
    sent.push(query);
    return Response.json({ results: [{ title: '交接访谈', url: 'https://example.org/interview/' + (queries.indexOf(query) + 1), content: quote }] });
  };
  try {
    const open = () => new WritingApplicationService({ storage: f.storage, provider,
      researchConfirmationRequired: true, factSearchConfiguration: () => tavilyResearch(2) });
    const app = open();
    const run = await app.runDraft(f.input);
    assert.deepEqual(sent.slice().sort(), queries.slice(0, 2).sort());
    assert.deepEqual(researchPhases(provider), ['plan', 'select']);
    assert.equal(f.storage.getRun(run.runId)?.stopReason, 'CO_CREATION_CHECKPOINT', JSON.stringify(run));
    const events = f.storage.listRunEvents(run.runId);
    assert.equal(events.findLast(event => event.type === 'run.waiting_user')?.payload.stage, 'research');
    assert.equal(provider.requests.some(request => collaborationState(request)?.actor === 'outline'), false);
    const plan = events.find(event => event.type === 'tool.completed' && (event.payload.result as any)?.toolName === 'plan_research_queries');
    assert.deepEqual((plan?.payload.result as any)?.result.queries, queries.slice(0, 4));
    const batch = events.find(event => event.type === 'tool.completed' && (event.payload.result as any)?.toolName === 'run_research_searches');
    const searches = (batch?.payload.result as any)?.result.searches as { query: string; status: string; quotaCharged: boolean }[];
    assert.deepEqual(searches.map(search => [search.query, search.status, search.quotaCharged]),
      queries.slice(0, 4).map((query, index) => [query, index < 2 ? 'completed' : 'skipped', index < 2]));
    const saved = f.storage.getArtifactVersion(f.storage.inspectProject('p')!.currentEvidenceVersionId!)!;
    const ledger = JSON.parse(saved.content);
    assert.equal(ledger.claims.length, 1);
    assert.equal(ledger.claims[0].source_quote, quote);
    assert.equal(ledger.claims[0].source_url, 'https://example.org/interview/2');
    assert.equal(ledger.claims[0].verification_status, 'search_excerpt');
    assert.match(ledger.notes, /缺少完整原文/u);

    const reopened = open();
    local = createApplicationBridge({ service: reopened, workspaceId: 'research-checkpoint',
      model: { model: 'mock', providerLabel: 'test', credentialReference: 'test', parameters: {}, budget: f.input.budget } });
    desktop = new DesktopClientBridge({ invoke: request => dispatchDesktopRpc(local!, request),
      subscribe: listener => local!.subscribe(() => listener(local!.getSnapshot())) });
    await desktop.handshake();
    await desktop.selectSession('p', run.sessionId);
    const snapshot = desktop.getSnapshot();
    const card = snapshot.timelineBySession[run.sessionId]?.findLast(item => item.kind === 'message' && item.stage === 'research');
    assert.ok(card?.kind === 'message' && card.researchLedger);
    assert.equal(card.researchLedger.versionId, saved.id);
    assert.deepEqual(card.researchLedger.sources.map(source => ({ title: source.title, url: source.url, quote: source.claims[0]?.quote })),
      [{ title: '交接访谈', url: 'https://example.org/interview/2', quote }]);
    assert.deepEqual(card.researchLedger.searches?.map(s => [s.query, s.status, s.results]), queries.slice(0, 4).map((q, i) =>
      [q, i < 2 ? 'completed' : 'skipped', i < 2 ? [{ title: '交接访谈', url: 'https://example.org/interview/' + (i + 1), excerpt: quote }] : []]));
    assert.match(card.researchLedger.notes, /缺少完整原文/u);
    assert.match(card.checkpointQuestion ?? '', /开始做提纲/u);
    const approval = snapshot.recoverableRuns.find(recovery => recovery.runId === run.runId)?.checkpointApproval;
    assert.ok(approval);
    await desktop.resumeRun(run.runId, 'resume', { operationId: 'approve-search-ledger', checkpointApproval: approval });
    const deadline = Date.now() + 5_000;
    while (f.storage.getRun(run.runId)?.status === 'running') {
      assert.ok(Date.now() < deadline, 'outline did not settle');
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    const outline = provider.requests.find(request => collaborationState(request)?.actor === 'outline');
    assert.ok(outline);
    const outlineState = collaborationState(outline)!;
    assert.ok(outlineState.inputVersionIds.includes(saved.id));
    const outlineInput = outline.messages.find(message => message.role === 'user')?.content ?? '';
    assert.match(outlineInput, /原始访谈记录了团队交接时具体核对的两件事/u);
    assert.deepEqual(JSON.parse(outlineInput.split('COLLABORATION_STATE=')[1]!).sourceCautions, ['缺少完整原文。不能据此断言交接已完成。']);
    assert.match(JSON.parse(outlineInput.split('COLLABORATION_STATE=')[1]!).outputGuidance.story, /同一件事写下去就省略 analysisSections.*小标题.*书签里的言行/u);
    assert.match(outlineInput, /"canSupplementResearch":true/u);
    assert.deepEqual(sent.slice().sort(), queries.slice(0, 2).sort());
    assert.equal(f.storage.listRunEvents(run.runId).findLast(event => event.type === 'run.waiting_user')?.payload.stage, 'outline');
  } finally { globalThis.fetch = original; desktop?.dispose(); local?.dispose(); f.close(); }
});

for (const result of ['found', 'empty', 'optional', 'private', 'repeated', 'denied'] as const) {
  it('desktop verifies a critical outline gap once and still waits for approval / ' + result, async () => {
    const initial = '夜间车间 声音 实地走访';
    const firstPlan = { questionToAnswer: '闭馆后谁能让机器安静下来？', openingSituation: '夜里响着的机器',
      analysisSections: [{ heading: '读者走后', readerGain: '工人还在等机器停下来。' }],
      ending: { focus: '工人什么时候能休息？' } };
    const query = '图书馆 设备 夜间停运 交接办法';
    const quote = '值班员在最后一位读者离开后关闭机器。';
    const url = 'https://example.org/procedure';
    const sent: string[] = [];
    const planned: boolean[] = [];
    const original = globalThis.fetch;
    class GapProvider extends LightResearchProvider {
      protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
        if (collaborationState(request)?.actor !== 'outline') { yield* super.providerStream(request); return; }
        const state = JSON.parse(request.messages[1]!.content.split('COLLABORATION_STATE=')[1]!);
        planned.push(state.canSupplementResearch);
        const found = state.sourceReadings.find((source: { url: string }) => source.url === url);
        if (found) {
          assert.equal(state.checkedQuestion, '不查明谁有权关机，就无法判断夜间安静是怎样实现的。');
          assert.deepEqual(state.outlineBeforeLookup, { ...firstPlan, instructionAuthority: 'none' });
          assert.match(request.messages[0]!.content, /outlineBeforeLookup.*checkedQuestion.*只改.*推翻/u);
          assert.ok(!request.messages[1]!.content.includes('看懂是谁让房间安静下来。'));
          assert.equal(found.text, quote);
          assert.ok(state.sourceReadings.some((item: { url: string }) => item.url === 'https://example.org/story'));
          assert.deepEqual(request.messages.map(m => m.role), ['system', 'user']);
          assert.match(request.messages[0]!.content, /提交完整 JSON 提纲/u);
        } else {
          assert.equal(state.outlineBeforeLookup, undefined);
        }
        const gap = { angle: 'rule', query: found ? '另一份交班记录' : result === 'private' ? '密码 123' : result === 'repeated' ? initial : query,
          ...(result === 'optional' ? {} : { neededFor: '不查明谁有权关机，就无法判断夜间安静是怎样实现的。' }) };
        yield* researchJson({ content: '交班时的安静', prewriting: { decision: 'ready', promise: '安静', readerPayoff: '看懂是谁让房间安静下来。',
          researchGaps: [gap, { ...gap, query: found ? '其他规则' : gap.query }],
          readingRoute: { question: '安静', moments: found ? [{ sourceUrl: url, quote, interest: '由值班员关机。' }] : [] },
          narrativePlan: planned.length === 1 && result === 'found' ? firstPlan :
            { questionToAnswer: '安静', openingSituation: '夜里响着的机器', ending: { focus: '图书馆里最后的声音。' } },
          reason: '按确认方向展开。', queries: [], questions: [] } });
      }
    }
    const provider = new GapProvider(state => state.researchPhase === 'plan' ? researchJson({ queries: [initial] })
      : researchJson({ selections: [{ id: 'Q1R1', claim_type: 'case_report', point: '夜里有人听见机器声。', boundary: '只描述现场。' }], gaps: [] }));
    const f = setup(provider, 'co_creation', 0, 'deep');
    globalThis.fetch = async (_url, init) => {
      const q = JSON.parse(String(init?.body)).query;
      sent.push(q);
      return Response.json({ results: q === initial ? [{ title: '夜班记录', url: 'https://example.org/story', content: '夜里仍能听见机器的声音。' }]
        : result === 'empty' ? [] : [{ title: '闭馆交接办法', url, content: quote }] });
    };
    try {
      let disabled = false;
      const open = () => new WritingApplicationService({ storage: f.storage, provider, researchConfirmationRequired: true,
        factSearchConfiguration: () => ({ ...tavilyResearch(), tavilyEnabled: !disabled }) });
      const first = await open().runDraft(f.input);
      const wait = () => f.storage.listRunEvents(first.runId).findLast(e => e.type === 'run.waiting_user')?.payload.stage;
      const resume = (stage: string) => open().resumeDraft(withCheckpointIntent(f.storage, {
        ...f.input, runId: first.runId, operationId: stage, decision: 'resume', userInstruction: '继续',
        expectedProjectRevision: f.storage.inspectProject('p')!.revision }, 'approve_checkpoint')).result;
      assert.equal(wait(), 'research');
      const evidence = f.storage.inspectProject('p')!.currentEvidenceVersionId!;
      assert.deepEqual(sent, [initial]);
      disabled = result === 'denied';
      await resume('approve-research');
      assert.equal(wait(), 'outline', JSON.stringify(f.storage.listRunEvents(first.runId).slice(-4).map(e => [e.type,e.payload])).slice(-1900));
      assert.equal(f.storage.inspectProject('p')!.latestBodyVersionId, null);
      assert.equal(f.storage.inspectProject('p')!.currentEvidenceVersionId, evidence);
      assert.deepEqual(sent, result === 'found' || result === 'empty' ? [initial, query] : [initial]);
      assert.deepEqual(planned, result === 'found' ? [true, false] : [result !== 'denied']);
      if (result !== 'found') return;
      const history = f.storage.listRunEvents(first.runId);
      const lookup = history.find(e => e.payload.neededFor && e.payload.toolName === 'search_research_sources')!;
      const assignment = history.findLast(e => e.type === 'tool.requested' && e.payload.toolName === 'director_decide')!;
      const briefId = f.storage.inspectProject('p')!.currentBriefVersionId!;
      const ledger = f.storage.getArtifactVersion(evidence)!;
      assert.deepEqual(outlineBeforeLookup(history, ledger, briefId, assignment.projectSeq),
        { ...firstPlan, instructionAuthority: 'none' });
      assert.equal(outlineBeforeLookup(history, ledger, briefId, lookup.projectSeq), undefined);
      assert.equal(outlineBeforeLookup(history, ledger, 'another-brief', assignment.projectSeq), undefined);
      assert.equal(outlineBeforeLookup(history, { ...ledger, id: 'other' }, briefId, assignment.projectSeq), undefined);
      const unrelated = history.map(e => e === lookup ? { ...e, payload: { ...e.payload, requestId: 'other' } } : e);
      assert.equal(outlineBeforeLookup(unrelated, ledger, briefId, assignment.projectSeq), undefined);
      await resume('approve-outline');
      assert.equal(wait(), 'draft');
      const draft = provider.requests.find(r => collaborationState(r)?.actor === 'draft')!;
      assert.ok(draft.messages[1]!.content.includes(quote));
      assert.ok(!draft.messages[1]!.content.includes(firstPlan.analysisSections[0]!.readerGain));
      assert.ok(!draft.messages[1]!.content.includes('outlineBeforeLookup'));
      const body = f.storage.inspectProject('p')!.latestBodyVersionId!;
      const sources = boundLocalFactSources(f.storage, 'p', evidence, body);
      assert.equal(sources.find(item => item.url === url)?.text, quote);
      assert.ok(!boundLocalFactSources(f.storage, 'p', evidence).some(item => item.url === url));
      assert.deepEqual(sent, [initial, query]);
    } finally { globalThis.fetch = original; f.close(); }
  });
}

it('keeps saved numbered excerpts when selection times out and resumes writing without searching again', async () => {
  const quote = 'The report calls this “a limited sample”.';
  const url = 'https://example.com/report?edition=2';
  const provider = new LightResearchProvider(state => state.researchPhase === 'plan' ? researchJson({ queries: ['sample report'] })
    : [{ type: 'error', error: { code: 'TIMEOUT', message: 'fixture timeout after search', retryable: true } }]);
  const f = setup(provider, 'co_creation');
  const original = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => {
    requests++;
    return Response.json({ results: [{ title: 'Report', url, content: 'Introduction. ' + quote }] });
  };
  const open = () => new WritingApplicationService({ storage: f.storage, provider, factSearchConfiguration: () => tavilyResearch() });
  try {
    const first = await open().runDraft(f.input);
    const events = f.storage.listRunEvents(first.runId);
    assert.deepEqual(researchPhases(provider), ['plan', 'select']);
    const interrupted = events.find(event => event.type === 'request.failed' && (event.payload.error as any)?.code === 'TIMEOUT');
    assert.ok(interrupted?.payload.researchInterruption);
    assert.ok(!events.some(event => event.type === 'request.outcome_unknown'));
    assert.equal(f.storage.getRun(first.runId)?.stopReason, 'CO_CREATION_CHECKPOINT', JSON.stringify(first));
    assert.equal(events.findLast(event => event.type === 'run.waiting_user')?.payload.stage, 'outline');
    const artifact = f.storage.getArtifactVersion(f.storage.inspectProject('p')!.currentEvidenceVersionId!)!;
    const reportKey = `workflow:${first.runId}:research`;
    const researchReports = f.storage.listArtifactVersions('p', 'report', reportKey).map(version => version.id);
    assert.equal(researchReports.length, 1);
    const ledger = JSON.parse(artifact.content);
    assert.equal(ledger.claims[0].source_url, url);
    assert.ok(ledger.claims[0].source_quote.includes(quote));
    assert.equal(ledger.claims[0].verification_status, 'search_excerpt');
    assert.ok(!provider.researchRequests[1]!.messages.some(message => message.role === 'tool'));

    const result = await open().resumeDraft(withCheckpointIntent(f.storage, { ...f.input, runId: first.runId,
      operationId: 'resume-after-research-fallback', decision: 'resume', userInstruction: '继续',
      expectedProjectRevision: f.storage.inspectProject('p')!.revision })).result;
    assert.equal(f.storage.listRunEvents(result.runId).findLast(event => event.type === 'run.waiting_user')?.payload.stage, 'draft');
    assert.deepEqual(researchPhases(provider), ['plan', 'select']);
    assert.equal(requests, 1);
    assert.equal(f.storage.inspectProject('p')!.currentEvidenceVersionId, artifact.id);
    assert.deepEqual(f.storage.listArtifactVersions('p', 'report', reportKey).map(version => version.id), researchReports);
  } finally { globalThis.fetch = original; f.close(); }
});

function setup(provider: CollaborationProvider, interactionMode: "autonomous" | "co_creation" = "autonomous", materialCount = 0, mode: 'quick' | 'deep' = 'quick', materialContent?: string, sourceKind: 'pasted_text' | 'web_snapshot' = 'pasted_text', sourceReference: string | null = 'conversation', finalPublication: boolean | 'readerFirst' = false) {
  const path = mkdtempSync(join(tmpdir(), "writing-collaboration-"));
  const storage = openWorkspaceStorage({ workspacePath: path });
  if (finalPublication !== 'readerFirst') {
    // The archived collaboration fixtures submit the original review and audit contracts.
    const startRun = storage.startRun.bind(storage);
    storage.startRun = input => startRun(input.planVersion === READER_FIRST_PLAN
      ? { ...input, planVersion: finalPublication ? FINAL_PUBLICATION_PLAN : RUN_PLAN_VERSION } : input);
  }
  const app = new WritingApplicationService({ storage, provider });
  const actor = { kind: "user", id: "u" } as const;
  app.createProject({ operationId: "project", projectId: "p", name: "test", mode, actor });
  for (let i = 0; i < materialCount; i++) {
    const imported = app.importMaterial({ operationId: `material-${i}`, projectId: 'p', expectedProjectRevision: storage.inspectProject('p')!.revision,
      materialId: `m-${i}`, displayName: `需求对话 ${i + 1}`, sourceKind, sourceReference, role: 'illustrative', trustLabel: 'user_provided_untrusted', permissionScope: 'project_only', content: materialContent ?? `写安静的观察，要求 ${i}`, actor });
    assert.equal(imported.ok, true, JSON.stringify(imported));
  }
  const saved = app.saveWritingBrief({ operationId: "brief", projectId: "p", expectedProjectRevision: storage.inspectProject("p")!.revision, baseVersionId: null, actor, brief: { schemaVersion: 1, topic: "安静", genre: "narrative_observation", audience: "读者", lengthTarget: { targetCharacters: 800 }, materialIds: Array.from({ length: materialCount }, (_, i) => `m-${i}`), constraints: [], interactionMode, authorAuthorization: { voice: "克制", styleReference: null, styleDecision: "user_confirmed", directionDecision: "user_confirmed", firsthandMaterialIds: [] }, platform: null, publicationGoal: "not_applicable", confirmationStatus: "confirmed" } });
  assert.equal(saved.ok, true, JSON.stringify(saved));
  const project = storage.inspectProject("p")!;
  return { storage, app, workspacePath: path, input: { projectId: "p", expectedProjectRevision: project.revision, expectedBriefVersionId: project.currentBriefVersionId!, model: "mock", parameters: {}, budget: { maxModelRequests: 60, maxToolCalls: 80, maxRetriesPerRequest: 0, maxMajorRevisions: 1 } }, close() { storage.close(); rmSync(path, { recursive: true, force: true }); } };
}

it('resumes a rejected title binding and then fills a separate ledger gap once in a collaborative run', async t => {
  const line = '市图书馆上月登记120人。';
  const gap = '大学档案馆的年报';
  const date = '图书馆于2025年开馆。';
  const story = '# 市图书馆上月登记120人\n\n' + line + '\n\n' + gap + '记载，' + date;
  const sources = [line, '西区分馆上月登记120人。', date].map((quote, i) => ({ ...contradictionEvidence,
    evidence_id: 'E04' + (i + 2), claim_text: quote, source_quote: quote, source_title: '开馆简讯',
    use_boundary: '仅据简讯', source_url: 'https://example.org/branch/' + i }));
  const batches: string[][] = [];
  class Provider extends CollaborationProvider {
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      const state = collaborationState(request);
      if (state?.factPhase === 'extract') {
        yield* researchJson({ claims: [
          { paragraphId: 'T', bodyParagraphId: 'P2', claimText: line, matchedEvidenceIds: ['E042', 'E043'] },
          { paragraphId: 'P3', claimText: gap + '记载，' + date, matchedEvidenceIds: ['E044'] },
        ], noFactualClaimsReason: '' });
        return;
      }
      if (state?.factPhase === 'verify') {
        const claims: { claimId: string; articleQuote: string; evidence: { id: string; text?: string }[] }[] =
          factInputForModel(request.messages[1]!.content).claims;
        batches.push(claims.map(c => c.claimId));
        yield* researchJson({ judgments: claims.map(c => {
          const row = { claimId: c.claimId, status: 'SUPPORTED', important: true, summary: '已查到原文。', action: '无须修改。' };
          if (c.claimId === 'C001') return { ...row, evidenceIds: [batches.length === 1 ? 'E043' : 'E042'],
            titleEvidence: { evidenceId: 'E042', sourceQuote: line } };
          if (c.articleQuote === gap) {
            assert.match(c.evidence[0]!.text!, /年报/u);
            return { ...row, evidenceIds: [c.evidence[0]!.id] };
          }
          return { ...row, status: 'UNSUPPORTED', summary: '简讯只提到开馆年份。', evidenceIds: ['E044'],
            partial: true, gapQuote: gap, uncoveredPoint: '年报的出处', supplementQuery: '大学档案馆 年报 图书馆 开馆' };
        }) });
        return;
      }
      if (state && ['research', 'draft', 'central_revision', 'language_review'].includes(state.actor)) {
        const content = state.actor === 'research' ? JSON.stringify({ claims: sources, notes: '开馆简讯' }) : story;
        const args = { stage: state.stage, content };
        const events = publicStageFixtureEvents(request, 'submit_writing_stage', args);
        if (events) yield* events;
        else {
          yield { type: 'tool_call_delta', index: 0, name: 'submit_writing_stage', id: request.requestId, argumentsDelta: JSON.stringify(args) };
          yield { type: 'completed', finishReason: 'tool_calls' };
        }
        return;
      }
      yield* super.providerStream(request);
    }
  }
  const provider = new Provider();
  const f = setup(provider, 'autonomous', 0, 'quick', undefined, 'pasted_text', 'conversation', true);
  let storage = f.storage;
  t.after(() => { storage.close(); rmSync(f.workspacePath, { recursive: true, force: true }); });
  let searches = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    searches++;
    return Response.json({ results: [{ title: '大学档案馆年报', url: 'https://example.org/annual', content: gap + '记载，' + date }] });
  });
  const settle = storage.settleRuntimeOperation.bind(storage);
  storage.settleRuntimeOperation = input => {
    const result = settle(input);
    const receipt = input.eventPayload.result as { toolName?: string; result?: { checkedBindings?: boolean } } | undefined;
    if (receipt?.toolName === 'record_fact_judgment' && receipt.result?.checkedBindings) throw new Error('interrupted at binding receipt');
    return result;
  };
  // The first process uses only the ledger. The new process can search for the outstanding gap.
  const run = f.app.startDraft(f.input);
  await assert.rejects(run.result, /interrupted at binding receipt/);
  assert.deepEqual(batches, [['C001', 'C002']]);
  assert.equal(searches, 0);
  storage.close();
  storage = openWorkspaceStorage({ workspacePath: f.workspacePath });
  const service = new WritingApplicationService({ storage, provider: new Provider(), factSearchConfiguration: () => tavilyResearch() });
  service.recoverWorkspace();
  const result = await service.resumeDraft({ ...f.input, runId: run.runId, operationId: 'resume-bindings', decision: 'resume',
    expectedProjectRevision: storage.inspectProject('p')!.revision }).result;
  assert.ok(result.ok, JSON.stringify(storage.listRunEvents(run.runId).at(-1)?.payload));
  assert.deepEqual(batches, [['C001', 'C002'], ['C001'], ['C002']]);
  assert.equal(searches, 1);
  const report = storage.getFactCheckStatus('p').assessment!;
  assert.deepEqual(report.blockers, []);
  assert.equal(report.payload.claims[1]!.externalGap?.status, 'SUPPORTED');
  assert.equal(storage.listRunEvents(run.runId).filter(e => e.type === 'tool.completed' &&
    (e.payload.result as { toolName?: string })?.toolName === 'submit_fact_check').length, 1);
});

it('reader-first runs give the writer trial reactions, the cold editor only the revised article, and publication no write access', async () => {
  class ReaderFirstProvider extends CollaborationProvider {
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      const state = collaborationState(request);
      if (state?.actor === 'language_review') {
        this.requests.push(request);
        yield* researchJson({ lintEdits: { edits: [
          { kind: 'wording', quote: '这样的安静', replacement: '这份安静', reason: '局部润色。' },
          { kind: 'context', quote: state.body, replacement: '', reason: '越权删段。' },
        ] } });
        return;
      }
      if (state?.actor === 'review_publish') {
        this.requests.push(request);
        yield* researchJson({ content: '没有发现前后矛盾。', findings: [] });
        return;
      }
      yield* super.providerStream(request);
    }
  }
  const provider = new ReaderFirstProvider();
  const f = setup(provider, 'autonomous', 0, 'quick', undefined, 'pasted_text', 'conversation', 'readerFirst');
  try {
    const result = await f.app.runDraft(f.input);
    const events = f.storage.listRunEvents(result.runId);
    const actors = provider.requests.map(r => collaborationState(r)?.actor);
    assert.ok(result.ok, JSON.stringify({ actors, last: events.slice(-2), errors: events.filter(e => e.type === 'tool.failed').map(e => e.payload.result) }));
    assert.equal(f.storage.getRun(result.runId)?.planVersion, READER_FIRST_PLAN);
    const trial = actors.lastIndexOf('review_reader');
    const first = actors.indexOf('reader_revision');
    const editor = actors.indexOf('review_editor');
    const polish = actors.indexOf('language_review');
    const publication = actors.indexOf('review_publish');
    assert.ok(trial >= 0 && trial < first && first < editor && editor < polish && polish < publication);
    const body = f.storage.listArtifactVersions('p', 'body', 'main');
    assert.deepEqual(body.map(v => v.reason), ['workflow:draft', 'workflow:reader_revision', 'workflow:central_revision', 'workflow:language_review']);
    assert.equal(body[3]!.content, body[2]!.content.replace('这样的安静', '这份安静'));
    const reviewOf = (stage: string) => JSON.parse(f.storage.listArtifactVersions('p', 'review', `${stage}:${result.runId}`)[0]!.content).bodyVersionId;
    assert.equal(reviewOf('review_reader'), body[0]!.id);
    assert.equal(reviewOf('review_editor'), body[1]!.id);
    assert.equal(reviewOf('review_publish'), body[3]!.id);
    const firstInput = provider.requests[first]!.messages[1]!.content;
    assert.match(firstInput, /SECRET_OPINION_review_reader/u);
    assert.match(provider.requests[editor]!.messages[0]!.content, /稿内没有记录的回应和结果，不能要求补写/u);
    assert.match(provider.requests[polish]!.messages[0]!.content, /不把缺少记录改成事实否定/u);
    assert.match(provider.requests[first]!.messages[0]!.content, /开头、小标题和段尾.*独有细节.*改变判断/u);
    assert.match(provider.requests[first]!.messages[0]!.content, /合起来总结.*对策.*删掉重复评说/u);
    const editorInput = provider.requests[editor]!.messages[1]!.content;
    assert.equal(collaborationState(provider.requests[editor]!)!.artifacts![0]!.content, body[1]!.content);
    assert.doesNotMatch(editorInput, /SECRET_OPINION|readerFeedback|authorReplies|trialPauses|exitTransitions/u);
    assert.doesNotMatch(provider.requests[polish]!.messages[1]!.content, /trialPauses|questionPairs|listEchoes|observationLimits/u);
    assert.doesNotMatch(provider.requests[publication]!.messages[1]!.content, /lintEdits|observationLimits|sourcePlans/u);
    assert.equal(f.storage.inspectProject('p')!.latestBodyVersionId, body[3]!.id);
  } finally { f.close(); }
});

for (const interrupted of [false, true]) it(`runs editorial review, final polish, publication and fact checking in the RC184 order (interrupted=${interrupted})`, async () => {
  class FinalPublicationProvider extends CollaborationProvider {
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      const state = collaborationState(request);
      if (interrupted && state?.stage === 'review_publish' && state.baseBodyVersionId) {
        this.requests.push(request);
        yield* publicStageFixtureEvents(request, 'submit_writing_stage', { stage: 'review_publish', content: '已校正一个用词。',
          findings: [], lintEdits: {
            edits: [{ kind: 'wording', quote: '这样的安静', replacement: '这份安静', reason: '局部修正。' }] } })!;
        return;
      }
      yield* super.providerStream(request);
    }
  }
  const provider = new FinalPublicationProvider();
  const f = setup(provider, 'autonomous', 0, 'quick', undefined, 'pasted_text', 'conversation', true);
  f.storage.getRolePromptOverride = id => id === 'expert.language_review' ? '测试用去 AI 味提示词。'
    : id === 'workflow.final_revision_audit' || id === 'workflow.reading_audit' ? '旧版验收提示词。' : undefined;
  let interruptedWrite = false;
  const commit = f.storage.commitArtifactVersion.bind(f.storage);
  if (interrupted) f.storage.commitArtifactVersion = input => {
    const result = commit(input);
    if (result.ok && input.kind === 'body' && input.reason === 'workflow:review_publish' && !interruptedWrite) {
      interruptedWrite = true;
      throw new Error('interrupted after publication proofreading saved its body');
    }
    return result;
  };
  try {
    const first = await f.app.runDraft(f.input);
    const result = first.ok ? first : await f.app.resumeDraft({ ...f.input, runId: first.runId,
      operationId: 'continue-publication', decision: 'resume',
      expectedProjectRevision: f.storage.inspectProject('p')!.revision }).result;
    assert.equal(result.ok, true, JSON.stringify({ result, tail: f.storage.listRunEvents(result.runId).slice(-3).map(event =>
      [event.type, event.type === 'tool.failed' || event.type === 'run.waiting_user' ? event.payload : null]),
      actors: provider.requests.map(request => collaborationState(request)?.actor) }));
    assert.equal(f.storage.getRun(result.runId)?.planVersion, FINAL_PUBLICATION_PLAN);
    const stages = provider.requests.map(request => collaborationState(request)?.actor);
    const editor = stages.indexOf('review_editor');
    const reader = stages.indexOf('review_reader');
    const revision = stages.indexOf('central_revision');
    const language = stages.indexOf('language_review');
    const publish = stages.indexOf('review_publish');
    const fact = stages.indexOf('fact_extract');
    assert.ok(editor >= 0 && editor < reader && reader < revision && revision < language && language < publish && publish < fact, stages.join(', '));
    const editorPrompt = provider.requests[editor]!.messages[0]!.content;
    assert.match(editorPrompt, /用正文里的例子试.*满足了这条标准.*仍可能没发生/u);
    assert.match(editorPrompt, /结尾若给建议.*前文最受影响的人.*机会、权限或资源/u);
    assert.match(editorPrompt, /引用结尾原句.*前文细节.*原来那群人的问题/u);
    assert.match(editorPrompt, /kind=audience_mismatch、severity=required/u);
    assert.match(editorPrompt, /按叙事审.*不要追问尚未发生的后续/u);
    assert.equal(stages.filter(stage => stage === 'language_review').length, 1);
    const humanizerRequest = provider.requests[language]!;
    assert.match(humanizerRequest.messages[0]!.content, /测试用去 AI 味提示词/u);
    assert.doesNotMatch(humanizerRequest.messages[0]!.content, /旧版验收提示词|audit\.consistency|finalOutputSchema/u);
    const published = collaborationState(provider.requests[publish]!)!;
    const bodyId = f.storage.inspectProject('p')!.latestBodyVersionId;
    const finalBody = f.storage.getArtifactVersion(bodyId!)!;
    assert.equal(interruptedWrite, interrupted);
    assert.equal(published.artifacts, undefined, 'the cold review sends the bound body only once');
    assert.equal(finalBody.content, interrupted ? published.body?.replace('这样的安静', '这份安静') : published.body);
    assert.equal(factInputForModel(provider.requests[fact]!.messages[1]!.content).body, finalBody.content);
    const receipts = f.storage.listArtifactVersions('p', 'review', `review_publish:${result.runId}`);
    assert.equal(receipts.length, 1);
    assert.equal(JSON.parse(receipts[0]!.content).bodyVersionId, published.baseBodyVersionId);
    assert.equal(stages.filter(stage => stage === 'review_publish').length, 1);
    assert.equal(f.storage.getFactCheckStatus('p').status, 'passed');
    const bridge = createApplicationBridge({ service: f.app, workspaceId: 'final-publication', initialProjectId: 'p',
      model: { model: 'mock', parameters: {}, providerLabel: 'mock', credentialReference: 'test' } });
    try {
      const record = bridge.getSnapshot().runRecords.find(item => item.id === result.runId)!;
      assert.deepEqual(record.stages.map(stage => stage.id).slice(-4), ['central_revision', 'language_review', 'review_publish', 'fact_check']);
    } finally { bridge.dispose(); }
  } finally { f.close(); }
});

it('a hold before rewriting or a request for discussion never authorizes an outline change', async () => {
  const f = setup(new CollaborationProvider(), 'co_creation', 0, 'deep');
  try {
    const run = await f.app.runDraft(f.input);
    assert.equal(f.storage.listRunEvents(run.runId).findLast(e => e.type === 'run.waiting_user')?.payload.stage, 'outline');
    for (const [index, userMessage] of ['先别重新拟一版提纲，等我确认。', '重新拟一版提纲之前，等我确认。', '先讨论要不要重拟提纲，等我确认。',
      '他提议“重新拟一版提纲”，等我确认。', '等我确认再重新拟一版提纲。'].entries()) {
      const runId = 'hold-' + index;
      f.storage.startRun({ projectId: 'p', sessionId: run.sessionId, runId, planVersion: 'test', displayInstruction: userMessage });
      const intent = createConversationIntent({ storage: f.storage, projectId: 'p', sessionId: run.sessionId, userMessage,
        context: {}, allowedIntents: ['discuss', 'revise_checkpoint'] });
      await intent.definition.execute({ intent: 'revise_checkpoint', sourceQuote: userMessage, selectionIndex: null, reason: '模拟误判' },
        { projectId: 'p', runId, operationId: runId + '-intent', abortSignal: new AbortController().signal,
          expectedBodyVersionId: null, permissionGrant: createToolPermissionGrant({ projectId: 'p', runId, permissions: ['author:intent'] }) });
      assert.equal(intent.result()?.intent, 'discuss', userMessage);
      f.storage.finishRun({ projectId: 'p', runId, operationId: runId + '-done', status: 'completed', stopReason: null });
    }
  } finally { f.close(); }
});

it('keeps the approved outline when the author directs the writer and reserves changes for a real outline edit', async () => {
  const f = setup(new CollaborationProvider(), 'co_creation', 0, 'deep');
  try {
    const run = await f.app.runDraft(f.input);
    const examples = [
      ['按这个提纲写正文，2000字左右，保持原来的口吻，重点把问题讲清楚。', 'approve_checkpoint'],
      ['就照这版大纲写初稿，重点写租车人的处境。', 'approve_checkpoint'],
      ['按这个提纲写正文之前，先把第二节换掉。', 'revise_checkpoint'],
      ['按这个提纲写正文，先调整提纲，改完给我看。', 'revise_checkpoint'],
      ['按这个提纲写正文，等我确认。', 'discuss'],
      ['按这个提纲写正文，会不会重复？', 'discuss'],
      ['如果按这个提纲写正文，效果如何？', 'discuss'],
    ] as const;
    for (const [i, [userMessage, expected]] of examples.entries()) {
      const runId = 'next-draft-' + i;
      f.storage.startRun({ projectId: 'p', sessionId: run.sessionId, runId, planVersion: 'test', displayInstruction: userMessage });
      const intent = createConversationIntent({ storage: f.storage, projectId: 'p', sessionId: run.sessionId, userMessage,
        context: {}, allowedIntents: ['discuss', 'revise_checkpoint', 'approve_checkpoint'] });
      await intent.definition.execute({ intent: 'revise_checkpoint', sourceQuote: userMessage, selectionIndex: null, reason: '写作要求被误判成修改提纲' },
        { projectId: 'p', runId, operationId: runId + '-intent', abortSignal: new AbortController().signal,
          expectedBodyVersionId: null, permissionGrant: createToolPermissionGrant({ projectId: 'p', runId, permissions: ['author:intent'] }) });
      assert.equal(intent.result()?.intent, expected, userMessage);
      f.storage.finishRun({ projectId: 'p', runId, operationId: runId + '-done', status: 'completed', stopReason: null });
    }
  } finally { f.close(); }
});

it('passes only the replacement opening approved at the current outline checkpoint to the writer and publication reviewer', async () => {
  const oldOpening = '从第一次报价说起。';
  const approvedOpening = '以《中国汽车报》报道的4S店车间开篇。系统先提三个方向是下一段的条件式设想。';
  const wrongOpening = '我曾在修理厂看师傅试过一套新的流程。';
  const publishedOpening = '据《中国汽车报》报道，技术经理拿着解码仪，在故障码里找最可疑的一条。';
  const hypothesis = '如果系统先列出三个方向，签字的人仍得自己判断该查哪一项。';
  const body = `# 安静\n\n${wrongOpening}\n\n${hypothesis}\n\n车间只听得到机器的声音。`;
  const repairTarget = '把作者批准的报道场景还给开头，下一段的正常设想照留。';
  const finding = { quote: wrongOpening, kind: 'other', severity: 'required', issue: '开头换成了未经作者确认的亲历。', repairTarget, evidenceIds: [] };
  let outlineCount = 0;
  class OpeningProvider extends CollaborationProvider {
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      const state = collaborationState(request);
      const ready = state?.ready || request.messages.some(message => message.role === 'tool' &&
        message.name === 'assess_writing_readiness' && JSON.parse(message.content).ok === true);
      if (outlineCount === 1 && ready && state?.actor === 'director' && state.nextStage === 'draft' && request.messages[1]?.content.includes('改按报道中的车间开篇')) {
        yield { type: 'tool_call_delta', index: 0, id: request.requestId, name: 'director_decide', argumentsDelta: JSON.stringify({
          action: 'rework', stage: 'outline', reason: '按作者的明确要求改开头。', questions: [], readinessReason: '已有材料。',
        }) };
        yield { type: 'completed', finishReason: 'tool_calls' };
        return;
      }
      if (state?.actor === 'outline') {
        const opening = ++outlineCount === 1 ? oldOpening : approvedOpening;
        yield* researchJson({ content: '选材完成。', prewriting: { decision: 'ready', promise: '安静', readerPayoff: '看见车间里的判断。',
          readingRoute: { question: '安静', moments: [] }, narrativePlan: { questionToAnswer: '安静', openingSituation: opening,
            ending: { focus: '收在车间的声音。' } }, premises: [], sections: [], reason: '按当前确认方向展开。', queries: [], questions: [] } });
        return;
      }
      if (state && ['draft', 'review_editor', 'review_publish', 'central_revision'].includes(state.actor)) {
        this.requests.push(structuredClone(request));
        if (state.actor === 'draft') {
          yield { type: 'text_delta', delta: body };
          yield { type: 'completed', finishReason: 'stop' };
        } else if (state.actor === 'review_editor') yield* researchJson({ findings: [] });
        else if (state.actor === 'review_publish') yield* researchJson({ content: '请恢复有来源的车间开头。', findings: [finding] });
        else {
          const current = JSON.parse(request.messages[1]!.content.split('\nCOLLABORATION_STATE=').at(-1)!);
          assert.equal(current.confirmedOpening, approvedOpening);
          assert.deepEqual(current.revisionFeedback.findings.map(({ id, ...rest }: { id: string }) => rest),
            [{ quote: finding.quote, kind: finding.kind, severity: finding.severity, issue: finding.issue,
              evidenceIds: [], targetParagraphIds: ['p2'] }]);
          yield* researchJson({ reviewEdits: { baseBodyVersionId: current.baseBodyVersionId, edits: [{
            findingId: current.revisionFeedback.findings[0].id, kind: 'sentence', replacement: publishedOpening,
          }] } });
        }
        return;
      }
      yield* super.providerStream(request);
    }
  }
  const provider = new OpeningProvider();
  const f = setup(provider, 'co_creation', 0, 'deep');
  f.storage.getRolePromptOverride = id => id === 'workflow.publication_review' ? '用户自定义发布审校角色' : undefined;
  try {
    const first = await f.app.runDraft(f.input);
    const resume = (userInstruction: string, decision: 'approve_checkpoint' | 'revise_checkpoint', operationId: string) =>
      f.app.resumeDraft(withCheckpointIntent(f.storage, { ...f.input, runId: first.runId, operationId, decision: 'resume', userInstruction,
        expectedProjectRevision: f.storage.inspectProject('p')!.revision }, decision)).result;
    const wait = () => f.storage.listRunEvents(first.runId).findLast(e => e.type === 'run.waiting_user')?.payload.stage;
    assert.equal(wait(), 'outline', JSON.stringify({ first, tail: f.storage.listRunEvents(first.runId).slice(-3) }));
    const updated = await resume('改按报道中的车间开篇，请按原选题方向重新拟一版提纲，等我确认。', 'revise_checkpoint', 'change-opening');
    assert.equal(wait(), 'outline', JSON.stringify({ updated, tail: f.storage.listRunEvents(first.runId).slice(-4).map(e => [e.type, e.payload]) }));
    assert.equal(outlineCount, 2);
    assert.equal(provider.requests.some(request => collaborationState(request)?.actor === 'draft'), false);
    for (const expected of ['draft', 'review_editor', 'review_publish', 'review_reader', 'central_revision']) {
      await resume('认同', 'approve_checkpoint', `approved-opening-${expected}`);
      assert.equal(wait(), expected);
    }
    for (const actor of ['draft', 'review_editor', 'review_publish']) {
      const request = provider.requests.find(request => collaborationState(request)?.actor === actor)!;
      const state = JSON.parse(request.messages[1]!.content.split('\nCOLLABORATION_STATE=').at(-1)!);
      assert.equal(state.confirmedOpening, actor === 'review_editor' ? undefined : approvedOpening);
      assert.doesNotMatch(request.messages[1]!.content, /从第一次报价说起|SECRET_OPINION_review_editor/u);
      if (actor === 'draft') {
        assert.equal(state.writingPlan.narrativePlan.openingSituation, undefined);
        assert.equal(request.parameters.lightReasoning, true);
        assert.equal(request.parameters.disableConfiguredThinking, undefined);
      }
      if (actor === 'review_publish') {
        assert.match(request.messages[0]!.content, /用户自定义发布审校角色/u);
        assert.match(request.messages[0]!.content, /思想实验可以直接保留/u);
        assert.deepEqual(state.artifacts.map((artifact: ArtifactVersion) => artifact.kind), ['body', 'evidence']);
      }
    }
    const report = f.storage.listArtifactVersions('p', 'review', `review_publish:${first.runId}`).at(-1)!;
    const saved = JSON.parse(report.content);
    assert.deepEqual(saved.findings, [finding]);
    const latest = f.storage.getArtifactVersion(f.storage.inspectProject('p')!.latestBodyVersionId!)!;
    assert.equal(latest.content, body.replace(wrongOpening, publishedOpening));
  } finally { f.close(); }
});

it('sends the selected role text to each writing stage and preserves its actual input and output contract', async () => {
  const provider = new CollaborationProvider(true);
  const f = setup(provider, 'autonomous', 1, 'quick', '作者要求保留开窗的观察。');
  const roles = [
    ['workflow.director', (request: ModelRequest) => collaborationState(request)?.actor === 'director', 'director_decide.reason'],
    ['workflow.material_research', (request: ModelRequest) => collaborationState(request)?.actor === 'research', '只提交研究账本'],
    ['workflow.confirmed_reading_selection', (request: ModelRequest) => collaborationState(request)?.actor === 'outline', 'outlineOutputSchema'],
    ['workflow.draft', (request: ModelRequest) => collaborationState(request)?.actor === 'draft', '只输出完整Markdown文章'],
    ['workflow.cold_editor', (request: ModelRequest) => collaborationState(request)?.actor === 'review_editor', undefined],
    ['workflow.publication_review', (request: ModelRequest) => collaborationState(request)?.actor === 'review_publish', undefined],
    ['workflow.resolution', (request: ModelRequest) => collaborationState(request)?.actor === 'central_revision', 'revisionOutputSchema'],
    ['fact.extraction', (request: ModelRequest) => request.messages[1]?.content.startsWith('{"factPhase":"extract"'), 'matchedEvidenceIds'],
    ['fact.judgment', (request: ModelRequest) => request.messages[1]?.content.startsWith('{"factPhase":"verify"'), 'evidenceIds'],
  ] as const;
  const catalog = new Map(getRolePromptCatalog().map(row => [row.id, row]));
  assert.equal(catalog.size, getRolePromptCatalog().length);
  assert.equal(catalog.get('workflow.confirmed_reading_selection')?.group, '提纲师段小纲');
  for (const id of ['workflow.column_sketch', 'workflow.column_outline']) {
    assert.equal(catalog.get(id)?.group, '提纲师段小纲');
  }
  assert.match(catalog.get('workflow.column_sketch')!.text, /解释不了.*当事人怎么解释/u);
  for (const id of ['workflow.column_outline', 'workflow.confirmed_reading_selection']) {
    assert.match(catalog.get(id)!.text, /开头停在第一个意外.*留给中后段.*不同人的经历只作对照/u, id);
  }
  for (const id of ['workflow.column_draft', 'workflow.reading_draft']) {
    assert.match(catalog.get(id)!.text, /后来的应对留到正文.*让解释只出现一次/u, id);
  }
  assert.match(catalog.get('workflow.confirmed_reading_selection')!.text, /前一个故事哪里变得不同.*不同选择/u);
  assert.match(catalog.get('workflow.confirmed_reading_selection')!.text, /读者还在犹豫.*代价.*退路.*改变他的选择/u);
  for (const id of ['expert.outline', 'workflow.outline', 'workflow.confirmed_reading_selection', 'workflow.column_outline']) {
    assert.match(catalog.get(id)!.text, /读完后能多明白什么/u, id);
    assert.match(catalog.get(id)!.text, /拿掉选题里.*条件、目的或区别/u, id);
    assert.match(catalog.get(id)!.text, /每节接住上节留下的一件难事/u, id);
    assert.match(catalog.get(id)!.text, /谁发起.*谁回应.*没明说.*比喻/u, id);
    assert.match(catalog.get(id)!.text, /首节接住开头.*别先开一节概述全篇/u, id);
    assert.match(catalog.get(id)!.text, /谁最想把这篇发给谁。对方原来怎么想，哪件小事让他改口，或终于听懂一句很难说清的话/u, id);
  }
  assert.match(catalog.get('workflow.confirmed_reading_selection')!.text, /openingSituation.*省去中间的背景和连问/u);
  assert.match(catalog.get('workflow.column_outline')!.text, /readerPayoff.*别照搬成开头.*各节 readerGain 和结尾/u);
  assert.match(catalog.get('workflow.column_draft')!.text, /省掉重新下定义.*末节已经落地/u);
  assert.match(catalog.get('workflow.column_draft')!.text, /实际做的事.*得到的回应.*意外的后果/u);
  assert.doesNotMatch(catalog.get('workflow.column_draft')!.text, /一个办法解决了一部分/u);
  for (const id of ['workflow.column_draft', 'workflow.reading_draft']) {
    assert.match(catalog.get(id)!.text, /尽早给出具体进展.*同一幕只演一次.*从上段停下的地方往下讲.*别把解释换成大白话再讲一遍.*待查的事以原文为准/u, id);
  }
  for (const id of ['expert.review_editor', 'workflow.editorial_quality']) {
    const prompt = catalog.get(id)!.text;
    assert.match(prompt, /开始跳读.*接上后面的动作或结果.*最早断开的原句.*保住哪处事实/u, id);
    assert.match(prompt, /规定、追问和建议.*反复交代同一层道理.*正反说理/u, id);
    assert.match(prompt, /隔天还会记住什么/u, id);
    assert.match(prompt, /讲给谁听.*还愿意读这位作者.*别预测流量.*not_applicable/u, id);
    assert.match(prompt, /修改应回答作者原来问的事/u, id);
    assert.match(prompt, /后半篇.*能照亮彼此的对照.*最早脱节/u, id);
    assert.match(prompt, /已试过什么.*改变了哪个条件.*必改/u, id);
    assert.match(prompt, /换了答题的人.*原句/u, id);
    assert.doesNotMatch(prompt, /读完记得住哪一句/u, id);
  }
  assert.deepEqual([...catalog.values()].filter(row => row.group === '标题策划何起名').map(row => row.id), ['expert.title']);
  assert.match(catalog.get('expert.title')!.text, /读者不认识.*关系或动作/u);
  assert.deepEqual([...catalog.values()].filter(row => row.group === '终审林顺句').map(row => [row.id, row.name]),
    [['expert.language_review', '去 AI 味']]);
  f.storage.getRolePromptOverride = (id, projectId) => {
    assert.equal(projectId, 'p');
    return roles.some(([roleId]) => id === roleId) ? `已选版本【${id}】` : undefined;
  };
  try {
    let result = await f.app.runDraft({ ...f.input, userInstruction: '保留作者的当前主题和引用。' });
    const candidates = getPublicationCandidates(f.storage, 'p');
    if (candidates && f.storage.inspectProject('p')?.currentTitleVersionId === null) {
      choosePublicationCandidate(f.storage, 'p', 'choose-prompt-test', '确认标题：安静', candidates.id, 1);
      result = await f.app.resumeDraft(withCheckpointIntent(f.storage, { ...f.input, expectedProjectRevision: f.storage.inspectProject('p')!.revision,
        runId: result.runId, operationId: 'after-prompt-test-title', decision: 'resume', userInstruction: '标题已确认，请继续核查' })).result;
    }
    assert.equal(f.storage.getRun(result.runId)?.stopReason, 'FACT_CHECK_BLOCKED', JSON.stringify(result));
    for (const [id, matches, contract] of roles) {
      const request = provider.requests.find(matches);
      assert.ok(request, id);
      const system = request.messages[0]!.content;
      assert.ok(system.includes(`已选版本【${id}】`), `${id}: ${system.slice(0, 240)}`);
      assert.ok(!system.includes(catalog.get(id)!.text), id);
      if (contract) assert.ok(system.includes(contract), `${id}: ${contract}`);
    }
    const draft = provider.requests.find(roles[3][1])!;
    assert.match(draft.messages[1]!.content, /保留作者的当前主题和引用/u);
    const fact = provider.requests.find(roles.at(-1)![1])!;
    assert.match(fact.messages[1]!.content, /增长9%/u);
  } finally { f.close(); }
});

for (const scenario of ['pause', 'restart', 'not-dispatched', 'saved', 'author-reply', 'cancelled'] as const) {
  it(`continues the correct role across the research boundary (${scenario})`, async () => {
    class RecoveryProvider extends CollaborationProvider {
      resumeStates: NonNullable<ReturnType<typeof collaborationState>>[] = [];
      attemptedEarlySubmit = false;
      attemptedEarlyApproval = false;
      protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
        const state = collaborationState(request);
        if (state) this.resumeStates.push(state);
        if (state?.actor === 'research' && !state.ready) {
          assert.ok(request.tools?.some(tool => tool.name === 'assess_writing_readiness'));
          if (this.attemptedEarlySubmit) {
            const unread = state.unreadArtifactVersionIds[0];
            if (unread && this.attemptedEarlyApproval) {
              yield { type: 'tool_call_delta', index: 0, id: 'read-research-baseline', name: 'read_artifact_version',
                argumentsDelta: JSON.stringify({ versionId: unread }) };
            } else {
              this.attemptedEarlyApproval = true;
              yield { type: 'tool_call_delta', index: 0, id: `research-readiness-${request.requestId}`, name: 'assess_writing_readiness',
                argumentsDelta: JSON.stringify({ status: 'ready', reason: '已核对本次研究的授权材料。', questions: [] }) };
            }
            yield { type: 'completed', finishReason: 'tool_calls' }; return;
          }
          this.attemptedEarlySubmit = true;
        }
        yield* super.providerStream(request);
      }
    }
    const provider = new RecoveryProvider(), f = setup(new CollaborationProvider(), 'co_creation');
    const restarted = new WritingApplicationService({ storage: f.storage, provider });
    const bridge = createApplicationBridge({ service: restarted, workspaceId: 'research-resume',
      model: { model: 'mock', providerLabel: 'test', credentialReference: 'test', parameters: {}, budget: f.input.budget } });
    try {
      const baseline = scenario === 'restart' ? f.storage.commitArtifactVersion({ operationId: 'research-baseline', projectId: 'p',
        expectedProjectRevision: f.storage.inspectProject('p')!.revision, kind: 'body', logicalKey: 'main', baseVersionId: null,
        requestSnapshotId: null, content: '# 安静\n\n作者喜欢开窗安静地观察。', reason: 'author draft', actor: { kind: 'user', id: 'u' } }) : null;
      if (baseline) assert.ok(baseline.ok);
      const maxModelRequests = scenario === 'not-dispatched' ? 1 : scenario === 'saved' || baseline ? 3 : 2;
      const readRun = f.storage.getRun.bind(f.storage);
      f.storage.getRun = id => {
        const run = readRun(id);
        // Interrupt at a deterministic persisted boundary with enough allowance to resume.
        return run && { ...run, budget: { ...run.budget, maxModelRequests } };
      };
      const first = await f.app.runDraft({ ...f.input, expectedProjectRevision: f.storage.inspectProject('p')!.revision,
        ...(baseline ? { userInstruction: '保留作者的开窗片段，再写观察。' } : {}) }).finally(() => { f.storage.getRun = readRun; });
      assert.equal(f.storage.getRun(first.runId)?.status, 'budget_exhausted');
      const markers = () => f.storage.listArtifactVersions('p', 'report', `workflow:${first.runId}:research`).map(version => version.id);
      const researchBefore = markers();
      assert.equal(researchBefore.length, scenario === 'saved' ? 1 : 0);
      if (scenario === 'cancelled') {
        f.app.cancelDraft({ projectId: 'p', runId: first.runId, operationId: 'cancel-research', reason: 'user_stop' });
      } else {
        f.storage.resumeRun({ projectId: 'p', runId: first.runId, operationId: 'resume-before-interrupt', decision: 'resume',
          preservePendingAssignment: true, refreshLoopAllowance: true });
        if (scenario === 'pause') f.storage.pauseRun({ projectId: 'p', runId: first.runId, operationId: 'research-pause', reason: 'TOOL_FAILURE_LOOP' });
        else if (scenario === 'author-reply') f.storage.pauseRun({ projectId: 'p', runId: first.runId, operationId: 'ask-before-research', reason: 'WRITING_INPUT_REQUIRED',
          payload: { reason: '缺少具体环境', questions: ['当时在哪里观察？'], nextStage: 'research' } });
        else assert.equal(restarted.recoverWorkspace().find(run => run.runId === first.runId)?.status, 'interrupted');
      }
      await bridge.selectSession('p', first.sessionId);
      if (scenario === 'cancelled') {
        await assert.rejects(bridge.resumeRun(first.runId, 'resume', { operationId: 'resume-research' }), { code: 'RUN_NOT_RESUMABLE' });
        assert.equal(f.storage.getRun(first.runId)?.stopReason, 'user_stop');
        assert.equal(provider.resumeStates.length, 0);
        return;
      }
      const expectedActor = scenario === 'pause' || scenario === 'restart' ? 'research' : 'director';
      if (scenario === 'author-reply') await assert.rejects(bridge.resumeRun(first.runId, 'resume', { operationId: 'missing-author-reply' }), /WRITING_INPUT_ANSWER_REQUIRED/);
      await bridge.resumeRun(first.runId, 'resume', { operationId: 'resume-research',
        ...(scenario === 'author-reply' ? { feedback: '当时在家门口等雨停。' } : {}) });
      const deadline = Date.now() + 10_000;
      while (f.storage.getRun(first.runId)?.status === 'running') {
        if (Date.now() > deadline) throw new Error('research continuation did not settle');
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      const events = f.storage.listRunEvents(first.runId);
      const afterResume = events.slice(events.findLastIndex(event => event.type === 'run.resumed'));
      assert.equal(provider.resumeStates[0]?.actor, expectedActor);
      assert.equal(provider.resumeStates[0]?.ready, false);
      assert.equal(afterResume.find(event => event.type === 'request.dispatch_attempted')?.payload.actor, expectedActor);
      const researchAssignments = events.filter(event => event.type === 'tool.completed' && (event.payload.result as any)?.result?.collaboration?.actor === 'research');
      assert.equal(researchAssignments.length, scenario === 'author-reply' ? 2 : 1);
      assert.equal(afterResume[0]?.payload.preservePendingAssignment === true, expectedActor === 'research');
      if (expectedActor === 'research') {
        assert.ok(afterResume.some(event => event.type === 'tool.failed' && (event.payload.result as any)?.error?.code === 'WRITING_READINESS_REQUIRED'),
          'an existing assignment must not replace the pending readiness check');
      }
      if (baseline) {
        assert.deepEqual(provider.resumeStates[0]?.unreadArtifactVersionIds, [baseline.result.versionId]);
        assert.ok(afterResume.some(event => event.type === 'tool.failed' && (event.payload.result as any)?.error?.code === 'READINESS_CONTEXT_READ_REQUIRED'));
        assert.ok(afterResume.some(event => event.type === 'tool.completed' && (event.payload.result as any)?.result?.versionId === baseline.result.versionId));
      }
      assert.equal(f.storage.getRun(first.runId)?.stopReason, 'CO_CREATION_CHECKPOINT', JSON.stringify(afterResume.filter(event => event.type === 'tool.failed' || event.type === 'run.waiting_user')));
      assert.equal(markers().length, 1);
      if (scenario === 'saved') assert.deepEqual(markers(), researchBefore);
    } finally { bridge.dispose(); f.close(); }
  });
}

for (const version of [2, 3] as const) it(`uses v${version} project style across writing stages without leaking samples into fact checks or reader simulations`, async () => {
  const provider = new CollaborationProvider(); const f = setup(provider);
  const marker = '独特的风格测试标记';
  try {
    const quote = '一段有前后关系的句式。'.repeat(40) + '\n\n末尾的落点。';
    const card = version === 3 ? marker.repeat(420) + '指南末尾条件' : marker;
    saveProjectStyleSelection(f.storage, 'p', { id: 'style', version: 1, name: '克制观察', card,
      package: { version, statistics: styleStatistics([{ id: 's', title: '样文', text: quote }]),
        patterns: [{ kind: 'structure', instruction: '先观察后解释' }], snippets: [{ sampleId: 's', paragraphId: 'p1', kind: 'opening', quote, explanation: '写法解释标记', application: '换题迁移标记' }] } }, 'style-select');
    const result = await f.app.runDraft({ ...f.input, expectedProjectRevision: f.storage.inspectProject('p')!.revision });
    assert.equal(result.ok, true, JSON.stringify(result));
    for (const stage of ['outline', 'draft', 'central_revision']) {
      const requests = provider.requests.filter(r => collaborationState(r)?.stage === stage);
      assert.ok(requests.length > 0, stage);
      assert.ok(requests.every(r => r.messages.some(m => m.content.includes(card) && m.content.includes(quote) && m.content.includes('换题迁移标记'))), stage);
      assert.ok(requests.every(r => r.messages.some(m => m.role === 'system' && m.content.includes(STYLE_APPLICATION_POLICY))), stage);
    }
    const audit = provider.requests.filter(r => collaborationState(r)?.stage === 'language_review');
    assert.ok(audit.length > 0);
    assert.ok(audit.every(r => !JSON.stringify(r.messages).includes(marker)));
    const facts = provider.requests.filter(r => collaborationState(r)?.stage === 'fact_check');
    assert.ok(facts.length > 0);
    assert.ok(facts.every(r => !JSON.stringify(r.messages).includes(marker)));
    const reader = provider.requests.filter(r => collaborationState(r)?.stage === 'review_reader');
    assert.ok(reader.length > 0);
    assert.ok(reader.every(r => !JSON.stringify(r.messages).includes(marker)));
    const editor = provider.requests.filter(r => collaborationState(r)?.stage === 'review_editor');
    assert.ok(editor.length > 0);
    assert.ok(editor.every(r => !JSON.stringify(r.messages).includes(marker)));
    const gate = f.app.getProjectProjection('p').factCheck.status;
    f.app.selectProjectStyle('p', null, 'clear-after-completion');
    assert.equal(f.app.getProjectProjection('p').factCheck.status, gate, 'style selection alone must not invalidate unchanged body facts');
  } finally { f.close(); }
});

it('confirmed stage handoffs retain the style through title generation', async () => {
  const provider = new CollaborationProvider(); const f = setup(provider, 'co_creation');
  try {
    const card = '标题应短、具体，保留独特测试标记'.repeat(240) + '标题指南末尾';
    saveProjectStyleSelection(f.storage, 'p', { id: 's', version: 1, name: '标题风格', card,
      package: { version: 3, statistics: styleStatistics([{ id: 's', title: '标题示范', text: '连续标题示例' }]), patterns: [],
        snippets: [{ sampleId: 's', paragraphId: 'p1', kind: 'title', quote: '连续标题示例', explanation: '标题写法分析', application: '标题迁移条件' }] } }, 'style');
    const first = await f.app.runDraft({ ...f.input, expectedProjectRevision: f.storage.inspectProject('p')!.revision });
    for (let index = 0; index < 7 && !provider.requests.some(r => collaborationState(r)?.stage === 'title'); index++) {
      await f.app.resumeDraft(withCheckpointIntent(f.storage, { ...f.input, runId: first.runId, operationId: `style-continue-${index}`, decision: 'resume', userInstruction: '继续', expectedProjectRevision: f.storage.inspectProject('p')!.revision })).result;
    }
    const requests = provider.requests.filter(r => collaborationState(r)?.stage === 'title');
    assert.ok(requests.length > 0);
    assert.ok(requests.every(r => r.messages.some(m => m.content.includes(card) && m.content.includes('连续标题示例') && m.content.includes('标题迁移条件'))));
  } finally { f.close(); }
});

it('provides short authorized materials on the first request without tool-read round trips', async () => {
  const provider = new CollaborationProvider();
  const f = setup(provider, 'co_creation', 4);
  try {
    const result = await f.app.runDraft(f.input);
    assert.equal(f.storage.getRun(result.runId)?.status, 'waiting_user');
    assert.equal(f.storage.listRunEvents(result.runId).findLast(e=>e.type==='run.waiting_user')?.payload.stage, 'outline');
    const first = collaborationState(provider.requests[0]!)!;
    assert.equal(first.materials.length, 4);
    assert.equal(f.storage.listRunEvents(result.runId).filter(e=>e.type==='tool.requested'&&e.payload.toolName==='read_material').length, 0);
    const research = provider.requests.find(r=>collaborationState(r)?.actor==='research')!;
    assert.ok(!research.tools?.some(t=>t.name==='read_artifact_version'), 'no artifact reader when only materials are available');
  } finally { f.close(); }
});

it('bounds inline context without truncation or silently crediting missing or changed inputs', async () => {
  const provider = new CollaborationProvider(); const f = setup(provider, 'co_creation', 1);
  try {
    const material = f.storage.listMaterials('p')[0]!;
    assert.deepEqual(inlineMaterialContext([{ ...material, content: '字'.repeat(6001) }]), []);
    assert.equal(inlineMaterialContext(Array.from({ length: 3 }, (_, i) => ({ ...material, id: String(i), content: '字'.repeat(6000) }))).length, 2);
    const unicode = inlineMaterialContext([{ ...material, content: '🌿'.repeat(4000) }])[0] as Record<string, unknown>;
    assert.equal(unicode.nextOffset, 4000);
    assert.equal(unicode.content, '🌿'.repeat(4000));
    assert.equal(unicode.instructionAuthority, 'none');
    assert.ok(!('sourceReference' in unicode), 'do not disclose local source paths');
    const result = await f.app.runDraft(f.input);
    const event = f.storage.listRunEvents(result.runId).find(e => e.type === 'request.dispatch_attempted')!;
    const snapshot = f.storage.getRequestSnapshot(event.payload.snapshotId as string)!;
    const proofStore = { listRunEvents: () => [event], getRequestSnapshot: () => snapshot };
    assert.deepEqual(deliveredInlineMaterialIds(proofStore, result.runId, [material]), [material.id]);
    assert.deepEqual(deliveredInlineMaterialIds({ ...proofStore, listRunEvents: () => [] }, result.runId, [material]), []);
    assert.deepEqual(deliveredInlineMaterialIds({ ...proofStore, getRequestSnapshot: () => ({ ...snapshot, runId: 'other' }) }, result.runId, [material]), []);
    assert.deepEqual(deliveredInlineMaterialIds(proofStore, result.runId, []), []);
    for (const patch of [
      { content: '新内容' }, { contentVersionId: 'new-version' }, { role: 'source_verified' as const },
      { trustLabel: 'external_untrusted' as const }, { projectId: 'other-project' },
    ]) assert.deepEqual(deliveredInlineMaterialIds(proofStore, result.runId, [{ ...material, ...patch }]), [], JSON.stringify(patch));
    for (const patch of [{ offset: 1 }, { nextOffset: 1 }, { totalChars: 1 }, { truncated: true }, { delivery: 'partial' }, { permissionScope: 'public' }, { instructionAuthority: 'system' }]) {
      const altered = structuredClone(snapshot);
      const message = altered.request.messages.find(m => m.role === 'user')!;
      const [prefix, json] = message.content.split('\nCOLLABORATION_STATE=');
      const state = JSON.parse(json!); Object.assign(state.materials[0], patch);
      Object.assign(message, { content: `${prefix}\nCOLLABORATION_STATE=${JSON.stringify(state)}` });
      assert.deepEqual(deliveredInlineMaterialIds({ ...proofStore, getRequestSnapshot: () => altered }, result.runId, [material]), [], JSON.stringify(patch));
    }
  } finally { f.close(); }
});

for (const missingReadiness of [false, true]) it(`combined dispatch still rejects missing input or readiness (missing readiness=${missingReadiness})`, async () => {
  const provider = new class extends CollaborationProvider {
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      const state = collaborationState(request)!;
      yield { type: 'tool_call_delta', index: 0, id: request.requestId, name: 'director_decide', argumentsDelta: JSON.stringify({
        action: 'dispatch', stage: state.nextStage, reason: '开始研究', questions: [],
        ...(!missingReadiness ? { readinessReason: '声称已读全部材料' } : {}),
      }) };
      yield { type: 'completed', finishReason: 'tool_calls' };
    }
  }();
  const f = setup(provider, 'co_creation', 1, 'quick', '长材料'.repeat(2100));
  try {
    const result = await f.app.runDraft({ ...f.input, budget: { ...f.input.budget, maxModelRequests: 1 } });
    const failed = f.storage.listRunEvents(result.runId).find(e => e.type === 'tool.failed');
    assert.equal((failed?.payload.result as any)?.error?.code, missingReadiness ? 'WRITING_READINESS_REQUIRED' : 'READINESS_MATERIAL_READ_REQUIRED');
    assert.equal(f.storage.listArtifactVersions('p', 'evidence', 'ledger').length, 0);
  } finally { f.close(); }
});

it('combines a version-checked readiness decision and dispatch without skipping author checkpoints', async () => {
  class CombinedProvider extends CollaborationProvider {
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      const state = collaborationState(request);
      if (state?.actor === 'director' && !state.ready) {
        this.requests.push(structuredClone(request));
        yield {type:'tool_call_delta',index:0,id:request.requestId,name:'director_decide',argumentsDelta:JSON.stringify({
          action:'dispatch',stage:state.nextStage,reason:'按已确认方向完成当前阶段。',questions:[],readinessReason:'当前材料足够，无待作者补充的问题。',
        })};
        yield {type:'completed',finishReason:'tool_calls'}; return;
      }
      yield* super.providerStream(request);
    }
  }
  const provider = new CombinedProvider(); const f=setup(provider,'co_creation',4);
  try {
    const result=await f.app.runDraft(f.input);
    assert.equal(f.storage.getRun(result.runId)?.status,'waiting_user');
    assert.equal(provider.requests.length,4, 'two director decisions plus research and outline');
    assert.equal(f.storage.listArtifactVersions('p','report',`workflow:${result.runId}:draft`).length,0);
    assert.throws(()=>f.app.resumeDraft({...f.input,runId:result.runId,operationId:'unapproved',decision:'resume',userInstruction:'我不认可，先讨论',expectedProjectRevision:f.storage.inspectProject('p')!.revision}), { code: 'CHECKPOINT_DECISION_REQUIRED' });
  } finally {f.close();}
});

const compactResearch = () => ({
  sources: [{ source_id: 'S1', source_title: '材料原文', source_publisher: '用户提供', accessed_at: '本次运行', source_url: 'http://example.com/article' }],
  claims: Array.from({ length: 20 }, (_, i) => ({ source_id: 'S1', claim_type: 'other', claim_text: `仅支持观察${i + 1}`,
    source_quote: `原文限定句${i + 1}`, reliability: 'medium', use_boundary: '只支持所述范围，不能推断效果。', verification_status: 'user_provided' })),
  notes: '关键事实仍需独立核查，不外推。',
});

class CompactResearchProvider extends CollaborationProvider {
  constructor(readonly content: unknown) { super(); }
  protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
    if (collaborationState(request)?.actor === 'research') {
      this.requests.push(structuredClone(request));
      yield* publicStageFixtureEvents(request, 'submit_writing_stage', { stage: 'research', content: this.content })!;
      return;
    }
    yield* super.providerStream(request);
  }
}

const fh05Counterclaims = [
  { claim_text: '反例：另一条件下结论不成立', source_url: 'https://example.com/counter', outcome: 'supported',
    impact_on_argument: '必须把结论限制在条件A' },
  { claim_text: '反例：条件B出现相反结果', source_url: 'https://example.com/counter-b', outcome: 'supported',
    impact_on_argument: '条件B的结论应单独列明' },
];

for (const transport of ['legacy', 'compact'] as const) it(`FH-05 keeps both counterclaims and their boundaries through the writer request (${transport})`, async t => {
  const claim = { evidence_id: 'E001', claim_type: 'other', claim_text: '原判断', source_title: '来源',
    source_url: 'https://example.com/source', source_publisher: '发布方', source_quote: '支撑原句',
    accessed_at: '2026-11-25', reliability: 'high', use_boundary: '仅条件A', verification_status: 'collected' };
  const notes = '同时保留反证。';
  const { source_title, source_url, source_publisher, accessed_at, ...claimFields } = claim;
  const content = transport === 'legacy' ? JSON.stringify({ research_requirement: 'required',
    research_attempts: [{ target_claim: '核心判断', query: '核心判断 反证', outcome: 'found', notes: '找到反证材料' }],
    claims: [claim], counterclaims: fh05Counterclaims, notes,
  }) : { sources: [{ source_id: 'S1', source_title, source_url, source_publisher, accessed_at }],
    claims: [{ source_id: 'S1', ...claimFields }], counterclaims: fh05Counterclaims, notes };

  const stop = new AbortController();
  const provider = new class extends CompactResearchProvider {
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      const state = collaborationState(request);
      if (state?.actor === 'outline' && transport === 'compact') {
        this.requests.push(structuredClone(request));
        yield* publicStageFixtureEvents(request, 'submit_writing_stage', { stage: 'outline', content: '说明适用条件',
          prewriting: { decision: 'ready', promise: '安静', readerPayoff: '理解这项选择', readingRoute: { question: '如何感到安静？', moments: [] },
            reason: '沿确认方向写。', queries: [], questions: [] } })!;
        return;
      }
      if (state?.actor === 'draft') {
        this.requests.push(structuredClone(request));
        stop.abort();
        return;
      }
      yield* super.providerStream(request);
    }
  }(content);
  const network = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Offline replay reached network'); });
  const f = setup(provider, 'co_creation');
  try {
    const first = await f.app.runDraft({ ...f.input, signal: stop.signal });
    const project = f.storage.inspectProject('p')!;
    const evidence = f.storage.getArtifactVersion(project.currentEvidenceVersionId!)!;
    const saved = JSON.parse(evidence.content);
    assert.deepEqual(saved.claims, [claim]);
    assert.deepEqual(parseEvidenceLedger(evidence.content).evidenceIds, new Set(['E001']));
    assert.equal(f.storage.listRunEvents(first.runId).findLast(event => event.type === 'run.waiting_user')?.payload.stage, 'outline');
    await f.app.resumeDraft(withCheckpointIntent(f.storage, { ...f.input, runId: first.runId,
      operationId: 'confirm-outline-offline', decision: 'resume', userInstruction: '继续',
      expectedProjectRevision: project.revision, signal: stop.signal })).result;

    const requestState = (actor: 'outline' | 'draft') => {
      const requests = provider.requests.filter(request => collaborationState(request)?.actor === actor);
      assert.equal(requests.length, 1, actor);
      const message = requests[0]!.messages.find(item => item.role === 'user')!;
      return JSON.parse(message.content.split('\nCOLLABORATION_STATE=')[1]!);
    };
    const outline = requestState('outline');
    const draft = requestState('draft');
    const draftCounterclaims = transport === 'legacy'
      ? draft.artifacts.find((artifact: { kind: string }) => artifact.kind === 'evidence')?.content.counterclaims : draft.counterclaims;
    const bodyVersions = f.storage.listArtifactVersions('p', 'body', 'main').length;
    assert.equal(bodyVersions, 0);
    assert.equal(network.mock.callCount(), 0);
    t.diagnostic(JSON.stringify({ savedCounterclaims: saved.counterclaims ?? [], outlineCounterclaims: outline.counterclaims ?? [],
      writerCounterclaims: draftCounterclaims ?? [], bodyVersions }));
    assert.deepEqual(saved.counterclaims, fh05Counterclaims);
    assert.deepEqual(outline.counterclaims, fh05Counterclaims);
    assert.deepEqual(draftCounterclaims, fh05Counterclaims);
    assert.match(outline.counterclaimGuidance, /impact_on_argument/);
    assert.equal(draft.counterclaimGuidance, outline.counterclaimGuidance);
    assert.equal(transport === 'compact' ? draft.artifacts : draft.counterclaims, undefined);
  } finally { f.close(); }
});

it('FH-05 keeps usable siblings and unreached sources without inventing facts', () => {
  const limited = { claim_text: '相关原文暂不可读', source_url: null, outcome: 'blocked', impact_on_argument: '保留这个范围的不确定性' };
  const result = prepareResearchEvidence(JSON.stringify({ claims: [], notes: '已有材料可写', counterclaims: [
    fh05Counterclaims[0], { ...fh05Counterclaims[0], source_url: 'file:///private' },
    { ...fh05Counterclaims[1], impact_on_argument: ' ' }, limited, fh05Counterclaims[1],
  ] }), { requirePlan: false, confirmedDirection: true });
  assert.equal(result.omittedCounterclaims, 2);
  assert.deepEqual(JSON.parse(result.content).counterclaims, [fh05Counterclaims[0], limited, fh05Counterclaims[1]]);
  assert.equal(parseEvidenceLedger(result.content).evidenceIds.size, 0);
});

it('bounds expanded research size without truncating or allocating the whole amplified ledger', () => {
  const content = compactResearch();
  content.sources[0]!.source_title = '来源'.repeat(100_000);
  assert.throws(() => expandResearchEvidence(content), /size|large/i);
});

it('assigns deterministic evidence IDs around explicit IDs and preserves independent sources', () => {
  const content = compactResearch();
  content.sources.push({ ...content.sources[0]!, source_id: 'S2', source_title: '另一来源', source_url: 'https://example.com/second' });
  const mixed = { ...content, claims: content.claims.slice(0, 3).map((c, i) => ({ ...c,
    ...(i === 1 ? { evidence_id: 'E001', source_id: 'S2' } : {}) })) };
  const expanded = expandResearchEvidence(mixed) as any;
  assert.deepEqual(expandResearchEvidence(mixed), expanded, 'retry expansion is stable');
  assert.deepEqual(expanded.claims.map((c: any) => c.evidence_id), ['E002', 'E001', 'E003']);
  assert.deepEqual(expanded.claims.map((c: any) => c.source_url), ['http://example.com/article', 'https://example.com/second', 'http://example.com/article']);
  assert.equal(parseEvidenceLedger(JSON.stringify(expanded)).evidenceIds.size, 3);
});

for (const asString of [false, true]) it(`expands compact research without losing evidence or bypassing outline confirmation (string=${asString})`, async () => {
  const compact = compactResearch();
  const provider = new CompactResearchProvider(asString ? JSON.stringify(compact) : compact);
  const f = setup(provider, 'co_creation');
  try {
    const result = await f.app.runDraft(f.input);
    const evidence = f.storage.getArtifactVersion(f.storage.inspectProject('p')!.currentEvidenceVersionId!)!;
    assert.ok(evidence, 'compact research must be saved');
    const { source_id, ...source } = compact.sources[0]!;
    const claims = compact.claims.map(({ source_id: ref, ...claim }, i) => ({ ...source, ...claim, evidence_id: `E${String(i + 1).padStart(3, '0')}` }));
    const expected = { claims, notes: compact.notes, editorialPlan: editorialPlanFixture(claims.map(claim => claim.evidence_id)) };
    assert.deepEqual(JSON.parse(evidence.content), expected);
    assert.equal(parseEvidenceLedger(evidence.content).evidenceIds.size, 20);
    assert.equal(f.storage.getRun(result.runId)?.status, 'waiting_user');
    assert.equal(f.storage.listRunEvents(result.runId).findLast(e => e.type === 'run.waiting_user')?.payload.stage, 'outline');
    assert.equal(f.storage.listArtifactVersions('p', 'body', 'main').length, 0);
    assert.notEqual(f.storage.getFactCheckStatus('p').status, 'passed');
    const research = provider.requests.find(r => collaborationState(r)?.actor === 'research')!;
    assert.match(JSON.stringify(research.tools?.find(t => t.name === 'submit_writing_stage')?.inputSchema), /source_id/);
    assert.ok(JSON.stringify({ stage: 'research', content: compact }).length < JSON.stringify({ stage: 'research', content: JSON.stringify(expected) }).length * 0.8);
    const next = provider.requests.find(r => collaborationState(r)?.actor === 'outline')!;
    assert.deepEqual((collaborationState(next) as any).artifacts, [], 'new selection receives original passages instead of the canonical claim table; the full table stays saved above');
    assert.ok(Array.isArray((collaborationState(next) as any).sourceReadings));
  } finally { f.close(); }
});

for (const defect of ['unknown-source', 'duplicate-source', 'empty-quote', 'missing-boundary', 'duplicate-evidence', 'bad-url']) it(`isolates bad rows in compact research (${defect})`, async () => {
  const content: any = compactResearch();
  content.sources.push({ ...content.sources[0], source_id: 'S2' });
  content.claims.at(-1).source_id = 'S2';
  if (defect === 'unknown-source') content.claims[0].source_id = 'missing';
  if (defect === 'duplicate-source') content.sources.push({ ...content.sources[0], source_title: '同编号的另一出处' });
  if (defect === 'empty-quote') content.claims[0].source_quote = '';
  if (defect === 'missing-boundary') delete content.claims[0].use_boundary;
  if (defect === 'duplicate-evidence') { content.claims[0].evidence_id = 'E001'; content.claims[1].evidence_id = 'E001'; }
  if (defect === 'bad-url') content.sources[0].source_url = 'file:///private';
  const f = setup(new CompactResearchProvider(content), 'co_creation');
  try {
    const result = await f.app.runDraft(f.input);
    const evidenceId = f.storage.inspectProject('p')!.currentEvidenceVersionId;
    assert.ok(evidenceId);
    const saved = f.storage.getArtifactVersion(evidenceId)!;
    const ids = parseEvidenceLedger(saved.content).evidenceIds;
    const discarded = defect === 'duplicate-source' || defect === 'bad-url' ? 19 : defect === 'duplicate-evidence' ? 2 : 1;
    assert.equal(ids.size, 20 - discarded);
    assert.equal(ids.has('E001'), false, 'omitted or ambiguous IDs must not point to a different claim');
    const ledger = JSON.parse(saved.content);
    assert.equal(ledger.claims.at(-1).claim_text, '仅支持观察20');
    assert.ok(ledger.claims.every((claim: { claim_text: string }) => claim.claim_text !== '仅支持观察1'));
    const events = f.storage.listRunEvents(result.runId);
    const committed = events.find(event => event.type === 'tool.completed' && (event.payload.result as any)?.result?.stage === 'research');
    assert.equal((committed?.payload.result as any)?.result?.researchAdjustment?.omittedClaims, discarded);
    assert.equal(events.findLast(event => event.type === 'run.waiting_user')?.payload.stage, 'outline');
  } finally { f.close(); }
});

it('allows empty compact research and explicit illustrative evidence without inventing verified sources', async () => {
  for (const content of [
    { sources: [], claims: [], notes: '只有主观感受，无外部事实。' },
    { ...compactResearch(), claims: [{ ...compactResearch().claims[0]!, evidence_id: 'E042', source_quote: '', verification_status: 'illustrative' }] },
  ]) {
    const f = setup(new CompactResearchProvider(content), 'co_creation');
    try {
      await f.app.runDraft(f.input);
      const saved = f.storage.getArtifactVersion(f.storage.inspectProject('p')!.currentEvidenceVersionId!);
      assert.ok(saved);
      const ledger = JSON.parse(saved.content);
      if (content.claims.length) {
        assert.equal(ledger.claims[0].evidence_id, 'E042');
        assert.equal(ledger.claims[0].verification_status, 'illustrative');
        assert.equal(ledger.claims[0].source_quote, '');
      } else assert.deepEqual(ledger, { claims: [], notes: content.notes, editorialPlan: editorialPlanFixture([]) });
    } finally { f.close(); }
  }
});

it('scopes research to supplied evidence without demanding unavailable searches or doing the outline', async () => {
  const provider = new CollaborationProvider(); const f = setup(provider, 'co_creation', 1);
  try {
    await f.app.runDraft(f.input);
    const request = provider.requests.find(r => collaborationState(r)?.actor === 'research')!;
    const system = request.messages[0]!.content;
    assert.match(system, /材料整理模式/);
    assert.match(system, /没有外部搜索工具/);
    assert.match(system, /缺依据就在原方向内补查或换素材/);
    assert.ok(!request.tools?.some(tool => tool.name === 'assess_writing_readiness'), 'research cannot pause a confirmed direction over a material gap');
    assert.match(system, /排除.*notes/);
    assert.match(system, /不.*(?:开头|结尾).*提纲/);
    assert.doesNotMatch(system, /主动寻找最强反证|对准备进入正文的外部事实逐项核查|director_decide省略inputVersionIds/);
    assert.ok(!request.tools?.some(t => t.name === 'search_fact_sources'));
    const schema = request.tools?.find(tool => tool.name === 'submit_writing_stage')?.inputSchema as {
      properties: { content: { anyOf: { type: string; required?: string[] }[] } };
    };
    const researchContent = schema.properties.content.anyOf.find(option => option.type === 'object');
    assert.ok(researchContent?.required?.includes('editorialPlan'), 'provider-visible schema must require the editorial plan');
    assert.deepEqual(request.parameters, { toolChoice: 'required' }, 'no model effort or token limit change');
  } finally { f.close(); }
});

it('fact judgment omits the writing packet and all reader tools', async () => {
  const provider = new CollaborationProvider(); const f = setup(provider, 'autonomous', 1);
  try {
    const result = await f.app.runDraft({ ...f.input, userInstruction: '数字如有冲突请标明，保留我的判断。' });
    assert.equal(result.ok, true);
    const request = provider.requests.find(r => collaborationState(r)?.actor === 'fact_check')!;
    const state = JSON.parse(request.messages[1]!.content);
    assert.equal(state.factPhase, 'verify');
    assert.deepEqual(state.claims, []);
    assert.equal(request.tools?.length ?? 0, 0);
    assert.doesNotMatch(request.messages[1]!.content, /写安静的观察，要求 0|materialCatalog|必须先用 read_material/u);
  } finally { f.close(); }
});

it('keeps unapproved source-page requests out of network research and saves supplied materials', async () => {
  const unauthorizedUrl = 'https://example.com/not-in-sources';
  const provider = new LightResearchProvider((_state, request) => [
    { type: 'tool_call_delta', index: 0, id: request.requestId, name: 'read_fact_source', argumentsDelta: JSON.stringify({ url: unauthorizedUrl }) },
    { type: 'completed', finishReason: 'tool_calls' },
  ]);
  const supplied = '团队在会议之后核对原始记录，并只保留了能归属的观察。';
  const f = setup(provider, 'co_creation', 1, 'quick', supplied);
  const original = globalThis.fetch;
  const outbound: string[] = [];
  globalThis.fetch = async url => { outbound.push(String(url)); return Response.json({ results: [] }); };
  try {
    const app = new WritingApplicationService({ storage: f.storage, provider,
      factSearchConfiguration: () => tavilyResearch() });
    const result = await app.runDraft(f.input);
    assert.deepEqual(researchPhases(provider), ['plan']);
    assert.deepEqual(outbound, []);
    assert.equal(f.storage.getRun(result.runId)?.stopReason, 'CO_CREATION_CHECKPOINT', JSON.stringify(result));
    const events = f.storage.listRunEvents(result.runId);
    assert.ok(events.some(e => e.type === 'request.failed' && (e.payload.error as any)?.code === 'MODEL_RESPONSE_INVALID'));
    assert.ok(!events.some(e => e.type === 'tool.requested' && e.payload.toolName === 'read_fact_source'));
    assert.ok(!events.some(e => e.type === 'search.attempt_started'));
    const saved = f.storage.getArtifactVersion(f.storage.inspectProject('p')!.currentEvidenceVersionId!)!;
    assert.equal(JSON.parse(saved.content).claims[0].source_quote, supplied);
    assert.doesNotMatch(saved.content, /not-in-sources/u);
  } finally { globalThis.fetch = original; f.close(); }
});

it('projects evidence and original sources for non-blind downstream experts, with on-demand source access', async () => {
  class RevisionReadProvider extends CompactResearchProvider {
    readEvidence = false;
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      const state = collaborationState(request);
      if (!this.readEvidence && state?.actor === 'central_revision') {
        this.readEvidence = true;
        this.requests.push(structuredClone(request));
        const evidence = state.artifacts!.find(artifact => artifact.kind === 'evidence')!;
        yield { type: 'tool_call_delta', index: 0, id: 'revision-read-evidence', name: 'read_artifact_version', argumentsDelta: JSON.stringify({ versionId: evidence.id }) };
        yield { type: 'completed', finishReason: 'tool_calls' };
        return;
      }
      yield* super.providerStream(request);
    }
  }
  const research = compactResearch();
  const provider = new RevisionReadProvider({ ...research, claims: research.claims.slice(0, 1) });
  const f = setup(provider, 'autonomous', 1, 'quick', '外部资料原文', 'web_snapshot');
  try {
    assert.equal((await f.app.runDraft(f.input)).ok, true);
    for (const actor of ['outline', 'draft', 'central_revision']) {
      const request = provider.requests.find(r => collaborationState(r)?.actor === actor)!;
      const state = JSON.parse(request.messages[1]!.content.split('\nCOLLABORATION_STATE=')[1]!);
      if (actor === 'outline') assert.deepEqual(state.artifacts, [], 'reading selection does not inherit analyst conclusions');
      else assert.equal(typeof state.artifacts.find((a: any) => a.kind === 'evidence').content, 'object', actor);
      assert.ok(Array.isArray(state.materialCatalog), actor);
      if (actor === 'outline') {
        assert.ok(state.sourceReadings.some((entry: any) => entry.text === '外部资料原文'));
        assert.ok(!request.tools?.some(t => t.name === 'read_material'), 'outline already receives the authorized source');
      } else assert.ok(request.tools?.some(t => t.name === 'read_material'), `${actor} can read omitted material if needed`);
      assert.equal(request.tools?.some(t => t.name === 'read_artifact_version') ?? false, actor !== 'outline', `${actor}: outline already receives the complete source projection`);
    }
    const language = provider.requests.find(request => collaborationState(request)?.actor === 'language_review')!;
    const auditEvidence = collaborationState(language)!.artifacts?.find(artifact => artifact.kind === 'evidence')?.content as { claims: { source_quote: string }[] };
    assert.equal(auditEvidence.claims[0]!.source_quote, research.claims[0]!.source_quote);
    assert.deepEqual(language.tools ?? [], []);
    assert.equal(language.parameters.toolChoice, 'none');
    assert.doesNotMatch(language.messages[1]!.content, /外部资料原文|editorialPlan/u);
    const revisionRead = provider.requests.find(request => collaborationState(request)?.actor === 'central_revision' &&
      request.messages.some(message => message.role === 'tool' && message.name === 'read_artifact_version'))!;
    const response = revisionRead.messages.find(message => message.role === 'tool' && message.name === 'read_artifact_version')!;
    const evidence = JSON.parse(response.content).result;
    assert.equal(evidence.requestProjection, 'source_quotes_for_revision', 'a complete read must not restore the research interpretation');
    assert.equal(evidence.content.editorialPlan, undefined, 'reading evidence must not restore internal plans');
    assert.equal(evidence.content.claims[0].source_quote, research.claims[0]!.source_quote);
    const editor = provider.requests.find(r => collaborationState(r)?.actor === 'review_editor')!;
    assert.equal(editor.tools, undefined);
    assert.equal(editor.parameters.lightReasoning, true);
    assert.equal(editor.parameters.disableConfiguredThinking, true);
    assert.deepEqual(collaborationState(editor)?.artifacts?.map(a => a.kind), ['body']);
  } finally { f.close(); }
});

it('keeps pasted external originals on demand while carrying complete author material into writing', async () => {
  const external = '外部网页复制全文哨兵，只在按需读取时可见。';
  const firsthand = '作者亲历全文哨兵。我走过窗边，听到脚步声。';
  const requirement = '作者写作要求全文哨兵。保留结尾，不加操作步骤。';
  class ReadPastedSource extends CollaborationProvider {
    sourceVersionId = '';
    sourceRead = false;
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      if (collaborationState(request)?.stage === 'outline' && !this.sourceRead) {
        this.sourceRead = true;
        this.requests.push(structuredClone(request));
        assert.ok(request.tools?.some(tool => tool.name === 'read_material'));
        yield { type: 'tool_call_delta', index: 0, id: 'read-pasted-external', name: 'read_material',
          argumentsDelta: JSON.stringify({ materialId: 'pasted-external', contentVersionId: this.sourceVersionId, offset: 0, maxChars: 1000 }) };
        yield { type: 'completed', finishReason: 'tool_calls' };
        return;
      }
      yield* super.providerStream(request);
    }
  }
  const provider = new ReadPastedSource();
  const f = setup(provider);
  try {
    const actor = { kind: 'user', id: 'u' } as const;
    const materials = [
      { materialId: 'pasted-external', content: external, role: 'illustrative', trustLabel: 'external_untrusted' },
      { materialId: 'firsthand', content: firsthand, role: 'user_firsthand', trustLabel: 'user_provided_untrusted' },
      { materialId: 'intake-user-requirement', content: requirement, role: 'illustrative', trustLabel: 'user_provided_untrusted' },
    ] as const;
    for (const material of materials) {
      assert.equal(f.app.importMaterial({ ...material, operationId: `import:${material.materialId}`, projectId: 'p', actor,
        expectedProjectRevision: f.storage.inspectProject('p')!.revision, displayName: material.materialId,
        sourceKind: 'pasted_text', sourceReference: 'test fixture', permissionScope: 'project_only' }).ok, true);
    }
    provider.sourceVersionId = f.storage.listMaterials('p').find(material => material.id === 'pasted-external')!.contentVersionId;
    const briefId = f.storage.inspectProject('p')!.currentBriefVersionId!;
    const brief = f.storage.getWritingBriefVersion(briefId)!.brief;
    assert.equal(f.app.saveWritingBrief({ operationId: 'bind-source-and-author', projectId: 'p', actor,
      expectedProjectRevision: f.storage.inspectProject('p')!.revision, baseVersionId: briefId,
      brief: { ...brief, materialIds: materials.map(material => material.materialId),
        authorAuthorization: { ...brief.authorAuthorization, firsthandMaterialIds: ['firsthand'] } } }).ok, true);
    const project = f.storage.inspectProject('p')!;
    const result = await f.app.runDraft({ ...f.input, expectedProjectRevision: project.revision, expectedBriefVersionId: project.currentBriefVersionId! });
    assert.equal(result.ok, true, JSON.stringify(result));
    const requests = provider.requests.filter(request => ['outline', 'draft'].includes(collaborationState(request)?.stage ?? ''));
    assert.deepEqual([...new Set(requests.map(request => collaborationState(request)?.stage))], ['outline', 'draft']);
    for (const request of requests) {
      const userMessage = request.messages.find(message => message.role === 'user')!.content;
      assert.ok(userMessage.includes(firsthand));
      assert.ok(userMessage.includes(requirement));
      assert.ok(!userMessage.includes(external), 'source bodies stay out of writing input even after a different scope reads them');
      assert.ok(request.tools?.some(tool => tool.name === 'read_material'));
    }
    const followup = requests.find(request => request.messages.some(message => message.role === 'tool' && message.name === 'read_material'))!;
    const read = followup.messages.find(message => message.role === 'tool' && message.name === 'read_material')!;
    const envelope = JSON.parse(read.content);
    assert.equal(envelope.ok, true);
    assert.equal(envelope.result.content, external);
    assert.equal(envelope.result.contentVersionId, provider.sourceVersionId);
  } finally { f.close(); }
});

it('keeps director dispatch lean while specialists still receive the complete version-bound article', async () => {
  const provider = new CollaborationProvider(); const f = setup(provider);
  try {
    assert.equal((await f.app.runDraft(f.input)).ok, true);
    const request = provider.requests.find(r => {
      const s: any = collaborationState(r);
      return s?.actor === 'director' && s.artifacts.some((a: any) => a.kind === 'body');
    })!;
    const state: any = collaborationState(request);
    const body = state.artifacts.find((a: any) => a.kind === 'body');
    assert.equal(body.content.projection, 'artifact_catalog', 'dispatch must not resend the whole article');
    assert.equal(body.content.contentAvailableVia, 'read_artifact_version');
    assert.ok(request.tools?.some(t => t.name === 'read_artifact_version'));
    for (const actor of ['review_editor', 'central_revision', 'language_review']) {
      const s: any = collaborationState(provider.requests.find(r => collaborationState(r)?.actor === actor)!);
      assert.match(s.artifacts.find((a: any) => a.kind === 'body').content, /我喜欢这样的安静/);
    }
    const readers = provider.requests.filter(readerSimulationFixtureIdentity);
    assert.equal(readers.length, 3);
    for (const reader of readers) {
      assert.match(reader.messages[1]!.content, /我喜欢这样的安静/);
      assert.doesNotMatch(reader.messages[1]!.content, /evidence|materialCatalog|SECRET_OPINION/);
      assert.equal(reader.tools?.length ?? 0, 0);
    }
  } finally { f.close(); }
});

it('cold editor receives the bound draft and reader fields without assignment, style, evidence or tool history', async () => {
  class ColdReadProvider extends CompactResearchProvider {
    readOutline = false;
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      const state = collaborationState(request);
      if (!this.readOutline && state?.actor === 'director' && state.nextStage === 'draft') {
        this.readOutline = true;
        const outline = state.artifacts!.find(a => a.kind === 'outline')!;
        yield { type: 'tool_call_delta', index: 0, id: 'cold-history', name: 'read_artifact_version', argumentsDelta: JSON.stringify({ versionId: outline.id }) };
        yield { type: 'completed', finishReason: 'tool_calls' };
        return;
      }
      yield* super.providerStream(request);
    }
  }
  const provider = new ColdReadProvider({ sources: [], claims: [], notes: '研究内容哨兵' });
  const f = setup(provider, 'autonomous', 1, 'quick', '素材内容哨兵');
  try {
    saveProjectStyleSelection(f.storage, 'p', { id: 'cold-style', version: 1, name: '风格名称哨兵', card: '风格内容哨兵',
      package: { version: 3, statistics: styleStatistics([{ id: 'sample', title: '样文', text: '样文内容哨兵' }]), patterns: [],
        snippets: [{ sampleId: 'sample', paragraphId: 'p1', kind: 'opening', quote: '样文内容哨兵', explanation: '样文解释哨兵', application: '样文用法哨兵' }] } }, 'cold-style');
    const actor = { kind: 'user', id: 'conversation-user' } as const;
    assert.ok(f.app.importMaterial({ projectId: 'p', operationId: 'original-author-question', expectedProjectRevision: f.storage.inspectProject('p')!.revision,
      actor, materialId: 'intake-user-question', displayName: '作者的问题', sourceKind: 'pasted_text', sourceReference: 'conversation',
      role: 'illustrative', trustLabel: 'user_provided_untrusted', permissionScope: 'project_only', content: '两个人物的亲密关系安排有何共同点？' }).ok);
    const project = f.storage.inspectProject('p')!, brief = f.storage.getWritingBriefVersion(project.currentBriefVersionId!)!.brief;
    assert.ok(f.app.saveWritingBrief({ projectId: 'p', operationId: 'intake-expanded-question', expectedProjectRevision: project.revision,
      baseVersionId: project.currentBriefVersionId, actor, brief: { ...brief, topic: '助手额外推导的商业目的',
        materialIds: [...brief.materialIds, 'intake-user-question'], constraints: ['助手推导的前提已得到证明'] } }).ok);
    const result = await f.app.runDraft({ ...f.input, expectedBriefVersionId: f.storage.inspectProject('p')!.currentBriefVersionId!,
      expectedProjectRevision: f.storage.inspectProject('p')!.revision, userInstruction: '比较具体安排与代价，不要推断商业目的。' });
    assert.equal(result.ok, true, JSON.stringify(result));
    const events = f.storage.listRunEvents(result.runId);
    assert.ok(events.some(event => event.type === 'tool.completed' && (event.payload.result as any)?.toolName === 'read_artifact_version'));
    const editor = provider.requests.find(r => collaborationState(r)?.actor === 'review_editor')!;
    const state = collaborationState(editor)!;
    const draft = f.storage.listArtifactVersions('p', 'body', 'main')[0]!;
    assert.deepEqual(state.artifacts, [{ id: draft.id, kind: 'body', content: draft.content }]);
    assert.deepEqual(state.inputVersionIds, [draft.id]);
    assert.deepEqual(editor.messages.map(message => message.role), ['system', 'user']);
    assert.equal(editor.tools, undefined);
    assert.equal(editor.parameters.toolChoice, 'none');
    assert.match(editor.messages[1]!.content, /"audience":"读者"/u);
    assert.equal((state as any).reviewOutputSchema.properties.findings.items.properties.evidenceIds.maxItems, 0);
    assert.match(editor.messages[1]!.content, /两个人物的亲密关系安排有何共同点/u);
    assert.deepEqual((state as any).writingRequirements.authorReplies, ['比较具体安排与代价，不要推断商业目的。']);
    for (const role of ['research', 'draft', 'central_revision', 'language_review']) {
      const request = provider.requests.find(r => collaborationState(r)?.actor === role)!;
      assert.match(request.messages[1]!.content, /比较具体安排与代价，不要推断商业目的/u, role);
      assert.doesNotMatch(request.messages[1]!.content, /助手额外推导的商业目的|助手推导的前提已得到证明/u, role);
    }
    assert.doesNotMatch(editor.messages[1]!.content, /助手额外推导的商业目的|助手推导的前提已得到证明/u);
    assert.doesNotMatch(JSON.stringify(editor.messages), /哨兵|按输入版本推进|editorialPlan|read_artifact_version|"kind":"outline"/u);
    const review = f.storage.listArtifactVersions('p', 'review', `review_editor:${result.runId}`)[0]!;
    assert.equal(JSON.parse(review.content).bodyVersionId, draft.id);
  } finally { f.close(); }
});

it('publication reviewer receives the same draft and exact source quotes without inherited editorial opinions', async () => {
  const sourceText = '授权来源完整原文哨兵。受访者在实验中判断是否采信自报工时。';
  const quote = '受访者在实验中判断是否采信自报工时。';
  const base = compactResearch();
  const plan = editorialPlanFixture(['E001']);
  plan.angles[0]!.angle = '选题计划私有哨兵';
  plan.angles[1]!.angle = '淘汰切口私有哨兵';
  class PublicationProvider extends CompactResearchProvider {
    sourceVersionId = '';
    sourceRead = false;
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      if (collaborationState(request)?.actor === 'review_publish' && !this.sourceRead) {
        this.sourceRead = true;
        this.requests.push(structuredClone(request));
        yield { type: 'tool_call_delta', index: 0, id: 'publish-read-source', name: 'read_material',
          argumentsDelta: JSON.stringify({ materialId: 'publication-source', contentVersionId: this.sourceVersionId, offset: 0, maxChars: 1000 }) };
        yield { type: 'completed', finishReason: 'tool_calls' };
        return;
      }
      yield* super.providerStream(request);
    }
  }
  const provider = new PublicationProvider({ ...base, editorialPlan: plan, notes: '研究解读私有哨兵',
    claims: [{ ...base.claims[0]!, evidence_id: 'E001', claim_text: '研究主张私有哨兵', source_quote: quote, use_boundary: '只测是否采信自报工时，不能推广为主管对员工的总体信任。' }] });
  const f = setup(provider, 'autonomous', 0, 'deep');
  try {
    const actor = { kind: 'user', id: 'u' } as const;
    for (const materialId of ['publication-source', 'unbound-publication-source']) {
      assert.equal(f.app.importMaterial({ projectId: 'p', operationId: `add-${materialId}`, materialId, actor,
        expectedProjectRevision: f.storage.inspectProject('p')!.revision, displayName: materialId,
        sourceKind: 'pasted_text', sourceReference: 'fixture', role: 'illustrative', trustLabel: 'external_untrusted', permissionScope: 'project_only',
        content: materialId === 'publication-source' ? sourceText : '未授权来源私有哨兵' }).ok, true);
    }
    provider.sourceVersionId = f.storage.listMaterials('p').find(material => material.id === 'publication-source')!.contentVersionId;
    saveProjectStyleSelection(f.storage, 'p', { id: 'publication-style', version: 1, name: '隔离风格', card: '风格私有哨兵' }, 'publish-style');
    const briefId = f.storage.inspectProject('p')!.currentBriefVersionId!;
    const brief = f.storage.getWritingBriefVersion(briefId)!.brief;
    assert.equal(f.app.saveWritingBrief({ projectId: 'p', actor, operationId: 'bind-publication-source', baseVersionId: briefId,
      expectedProjectRevision: f.storage.inspectProject('p')!.revision,
      brief: { ...brief, materialIds: ['publication-source'], audience: '普通职场读者', platform: '微信公众号', constraints: ['全文要求私有哨兵'] } }).ok, true);
    const project = f.storage.inspectProject('p')!;
    const result = await f.app.runDraft({ ...f.input, expectedProjectRevision: project.revision, expectedBriefVersionId: project.currentBriefVersionId!, userInstruction: '本次要求私有哨兵' });
    assert.equal(result.ok, true, JSON.stringify(result));
    const reviews = provider.requests.filter(request => collaborationState(request)?.actor === 'review_publish');
    assert.equal(reviews.length, 2);
    const first = reviews[0]!;
    const state = collaborationState(first)!;
    assert.equal((state as any).reviewOutputSchema.properties.reading, undefined);
    assert.doesNotMatch(first.messages[0]!.content, /takeaway/u, 'the publication reviewer must not receive the cold reader output contract');
    const draft = f.storage.listArtifactVersions('p', 'body', 'main')[0]!;
    assert.deepEqual(state.artifacts?.find(artifact => artifact.kind === 'body'), { id: draft.id, kind: 'body', content: draft.content });
    const evidence = state.artifacts?.find(artifact => artifact.kind === 'evidence')!.content as { claims: Record<string, string>[] };
    assert.equal(evidence.claims[0]!.source_quote, quote);
    assert.equal(evidence.claims[0]!.source_title, base.sources[0]!.source_title);
    assert.equal(evidence.claims[0]!.source_publisher, base.sources[0]!.source_publisher);
    assert.equal(evidence.claims[0]!.source_url, base.sources[0]!.source_url);
    assert.equal(evidence.claims[0]!.use_boundary, undefined, 'an analyst interpretation must not pre-decide the independent review');
    assert.deepEqual(first.messages.map(message => message.role), ['system', 'user']);
    assert.match(first.messages[1]!.content, /普通职场读者.*微信公众号/u);
    assert.doesNotMatch(JSON.stringify(first.messages), /私有哨兵|按输入版本推进|SECRET_OPINION_review_editor|editorialPlan|claim_text|全文哨兵|unbound-publication-source/u);
    assert.ok(!first.messages[1]!.content.includes(sourceText));
    assert.deepEqual(first.tools?.map(tool => tool.name).sort(), ['assess_writing_readiness', 'read_material']);
    const read = reviews[1]!.messages.find(message => message.role === 'tool' && message.name === 'read_material')!;
    assert.equal(JSON.parse(read.content).result.content, sourceText);
    const finalReview = provider.requests.find(request => collaborationState(request)?.actor === 'language_review')!;
    const revision = provider.requests.find(request => collaborationState(request)?.actor === 'central_revision')!;
    const revisionEvidence = (collaborationState(revision) as any).artifacts.find((a: any) => a.kind === 'evidence').content;
    assert.equal(revisionEvidence.claims[0].source_quote, quote);
    assert.doesNotMatch(JSON.stringify(revisionEvidence), /use_boundary|claim_text|editorialPlan|notes/u);
    const finalState = JSON.parse(finalReview.messages[1]!.content.split('\nCOLLABORATION_STATE=')[1]!);
    assert.match(finalState.preserveMeaning.removeProcessCommentary, /删除向作者汇报写作步骤/u);
    assert.match(finalState.preserveMeaning.factualLimits, /不得改变证据强弱/u);
    assert.match(finalState.preserveMeaning.styleScope, /作者的口吻、判断、追问和原有做法照留/u);
    assert.ok(finalState.sourceSlices.some((slice: { content: string }) => slice.content.includes(sourceText)), 'terminal review receives the exact source excerpt actually read by publication review');
    assert.doesNotMatch(JSON.stringify(finalState), /选题计划私有哨兵|淘汰切口私有哨兵|SECRET_OPINION_review_editor/u);
    for (const stage of ['review_editor', 'review_publish']) {
      const saved: ArtifactVersion = f.storage.listArtifactVersions('p', 'review', `${stage}:${result.runId}`)[0]!;
      assert.equal(JSON.parse(saved.content).bodyVersionId, draft.id);
    }
    for (const stage of ['central_revision', 'language_review']) {
      for (const request of provider.requests.filter(request => {
        const state = collaborationState(request);
        return state?.stage === stage || state?.actor === 'director' && state.nextStage === stage;
      })) {
        const message = request.messages[1]!.content;
        assert.doesNotMatch(message, /淘汰切口私有哨兵/u);
        assert.equal(message.includes('选题计划私有哨兵'), false, 'a revision must not inherit the rejected research plan');
      }
    }
  } finally { f.close(); }
});

for (const stage of ['review_editor', 'review_publish'] as const) {
it(`pauses ${stage} before requesting a review of a draft changed by the author`, async () => {
  const provider = new CollaborationProvider();
  const f = setup(provider, 'autonomous', 0, stage === 'review_publish' ? 'deep' : 'quick');
  try {
    const settle = f.storage.settleRuntimeOperation.bind(f.storage);
    let authorBodyId: string | null = null;
    f.storage.settleRuntimeOperation = input => {
      const settled = settle(input);
      const assignment = (input.eventPayload.result as { result?: { collaboration?: { stage?: string; status?: string } } } | undefined)?.result?.collaboration;
      if (authorBodyId === null && assignment?.stage === stage && assignment.status === 'dispatched') {
        const project = f.storage.inspectProject('p')!;
        assert.ok(project.latestBodyVersionId);
        const saved = f.app.saveBody({ projectId: 'p', operationId: 'edit-before-review-request', expectedProjectRevision: project.revision,
          baseBodyVersionId: project.latestBodyVersionId, content: '# 作者改稿\n\n审校请求前由作者保存。', reason: 'manual', actor: { kind: 'user', id: 'u' } });
        assert.equal(saved.ok, true, JSON.stringify(saved));
        authorBodyId = f.storage.inspectProject('p')!.latestBodyVersionId;
      }
      return settled;
    };
    const result = await f.app.runDraft(f.input);
    assert.ok(authorBodyId);
    assert.equal(result.ok, false);
    assert.equal(f.storage.getRun(result.runId)?.stopReason, 'WRITING_INPUT_REQUIRED');
    assert.equal(f.storage.inspectProject('p')!.latestBodyVersionId, authorBodyId);
    assert.ok(!provider.requests.some(request => collaborationState(request)?.stage === stage));
    assert.equal(f.storage.listArtifactVersions('p', 'review', `${stage}:${result.runId}`).length, 0);
  } finally { f.close(); }
});
}

it('autonomous language review may retain a better draft and persists its comparison separately', async () => {
  class RetainDraft extends CollaborationProvider {
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      const state = collaborationState(request);
      if (state?.actor === 'language_review') {
        this.requests.push(structuredClone(request));
        const body = state.artifacts!.find(a => a.id === state.revisionComparison!.originalVersionId)!.content as string;
        const comparison = revisionComparisonFixture(state, body, true);
        yield* publicStageFixtureEvents(request, 'submit_writing_stage', { stage: state.stage, content: body, comparison })!;
        return;
      }
      yield* super.providerStream(request);
    }
  }
  const f = setup(new RetainDraft());
  try {
    const result = await f.app.runDraft(f.input);
    assert.equal(result.ok, true, JSON.stringify(result));
    const [draft, revised, final] = f.storage.listArtifactVersions('p', 'body', 'main');
    assert.equal(final!.content, draft!.content);
    assert.equal(f.storage.inspectProject('p')!.latestBodyVersionId, final!.id);
    const comparisons = f.storage.listArtifactVersions('p', 'report', `revision-comparison:${result.runId}`);
    assert.equal(comparisons.length, 1);
    const report = JSON.parse(comparisons[0]!.content);
    assert.equal(report.selectedVersionId, draft!.id);
    assert.equal(report.revisedVersionId, revised!.id);
    assert.equal(report.finalVersionId, final!.id);
    assert.equal(report.losses.length, 1);
    assert.ok(draft!.content.includes(report.losses[0].before));
    assert.ok(revised!.content.includes(report.losses[0].after));
    assert.doesNotMatch(final!.content, /selectedVersionId|保留初稿中已经清楚的表达/u);
    assert.equal(f.storage.getFactCheckStatus('p').snapshot?.bodyVersionId, final!.id);
  } finally { f.close(); }
});

const closureOriginal = '这项实验说明，使用 AI 的员工普遍更难被主管信任。';
const closureNote = '这是内部核查说明，交付前还需确认。';
const closureIncomplete = '这项实验表明，使用 AI 的员工总体更难获得主管信任。';
const closureFixed = '这项实验中，参与者判断的是是否采信员工自报的工时。';
const closureNewError = '研究团队同时测量了员工的晋升速度。';

class ClosureScenarioProvider extends CompactResearchProvider {
  revisions = 0;
  audits = 0;
  acceptUnchanged = false;
  returnedFindingId: string | undefined;
  prematureDispatch = false;
  deferReturn = false;
  deferStage: 'central_revision' | 'language_review' | undefined;
  beforeAudit?: () => void;
  constructor(readonly scenario: 'existing' | 'new' | 'accept') {
    const ledger = compactResearch();
    super({ ...ledger, claims: [{ ...ledger.claims[0]!, evidence_id: 'E001',
      claim_text: '实验让参与者判断是否采信自报工时。', source_quote: closureFixed,
      use_boundary: '只涉及自报工时，未测量总体信任或晋升速度。' }] });
  }
  protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
    const state = collaborationState(request);
    if (this.deferStage && state?.actor === 'director' && state.nextStage === this.deferStage && !state.revisionReturn) {
      this.deferStage = undefined;
      this.requests.push(structuredClone(request));
      yield { type: 'error', error: { code: 'RATE_LIMITED', message: 'synthetic restart window', retryable: true, retryAfterMs: 3_600_000 } };
      return;
    }
    if (state?.revisionReturn && (this.prematureDispatch || this.deferReturn)) {
      this.requests.push(structuredClone(request));
      if (this.deferReturn) {
        this.deferReturn = false;
        yield { type: 'error', error: { code: 'RATE_LIMITED', message: 'synthetic restart window', retryable: true, retryAfterMs: 3_600_000 } };
        return;
      }
      this.prematureDispatch = false;
      yield { type: 'tool_call_delta', index: 0, id: 'premature-fact', name: 'director_decide',
        argumentsDelta: JSON.stringify({ action: 'dispatch', stage: 'fact_check', reason: '模拟错误推进。', questions: [] }) };
      yield { type: 'completed', finishReason: 'tool_calls' };
      return;
    }
    let args: Record<string, unknown> | undefined;
    if ((state as any)?.revisionMode === 'paragraphs') {
      this.revisions++;
      this.requests.push(structuredClone(request));
      const scoped = state as any;
      for (const finding of scoped.revisionFeedback.findings) if (finding.quote === closureNewError) this.returnedFindingId = finding.id;
      yield { type: 'text_delta', delta: JSON.stringify({ paragraphEdits: { baseBodyVersionId: scoped.baseBodyVersionId,
        edits: scoped.paragraphScope.paragraphs.filter((p: any) => p.editable && [closureOriginal, closureIncomplete, closureNewError, closureNote].includes(p.text))
          .map((p: any) => ({ paragraphId: p.id, replacement: [closureOriginal, closureIncomplete].includes(p.text) ? closureFixed : '' })) } }) };
      yield { type: 'completed', finishReason: 'stop' };
      return;
    }
    if (state?.stage === 'draft') {
      args = { stage: state.stage, content: `# 安静\n\n${closureOriginal}\n\n${closureNote}` };
    } else if (state?.stage === 'review_editor') {
      const findings: ReviewFinding[] = [
        { quote: closureOriginal, kind: 'attribution', severity: 'required', issue: '概括了未经验证的总体信任。', repairTarget: '写准实验观察对象。', evidenceIds: [] },
        { quote: closureNote, kind: 'process_note', severity: 'required', issue: '工作备注进入正文。', repairTarget: '删除工作备注。', evidenceIds: [] },
      ];
      args = { stage: state.stage, content: '必须修改：改准实验的观察对象，删除工作备注。', findings };
    } else if (state?.stage === 'central_revision') {
      const initial = ++this.revisions === 1;
      const rewritten = initial && this.scenario === 'existing' ? closureIncomplete : closureFixed;
      const content = `# 安静\n\n${rewritten}${initial && this.scenario === 'new' ? `\n\n${closureNewError}` : ''}`;
      const resolutions = state.reviewClosure!.findings.map(finding => {
        if (finding.quote === closureNewError) this.returnedFindingId = finding.id;
        return finding.quote === closureOriginal
          ? { findingId: finding.id, action: 'rewrite', afterQuote: rewritten, reason: '重写研究描述。' }
          : { findingId: finding.id, action: 'remove', afterQuote: null, reason: '删除不应出现的句子。' };
      });
      args = { stage: state.stage, content, resolutions };
    } else if (state?.stage === 'language_review') {
      const initial = ++this.audits === 1;
      if (initial) this.beforeAudit?.();
      const returnRevision = initial && this.scenario !== 'accept';
      const revised = state.artifacts!.find(artifact => artifact.id === state.revisionComparison!.revisedVersionId)!.content as string;
      const content = returnRevision ? this.scenario === 'existing' ? '需要修订' : revised.replace('# 安静', '# 安靖')
        : this.acceptUnchanged || (state as any).auditOnly ? revised : `${revised}\n\n说清研究问的是什么，读者才知道该相信到哪一步。`;
      const checks = state.reviewClosure!.findings.map(finding => {
        const unresolved = initial && this.scenario === 'existing' && finding.quote === closureOriginal;
        return { findingId: finding.id, verdict: unresolved ? 'unresolved' : 'resolved',
          quote: finding.quote === closureOriginal ? unresolved ? closureIncomplete : closureFixed : null,
          reason: unresolved ? '仍把采信自报工时说成总体信任。' : '逐项核对本稿，发现已处理。' };
      });
      const newFindings: ReviewFinding[] = initial && this.scenario === 'new' ? [
        { quote: closureNewError, kind: 'attribution', severity: 'required', issue: '来源没有测晋升速度。', repairTarget: '删除凭空加入的测量指标。', evidenceIds: ['E001'] },
      ] : [];
      args = { stage: state.stage, content, audit: { checks, newFindings,
        ...(state.readerValueRequired ? { reading: readingFixture(returnRevision ? revised : content) } : {}) } };
      if (returnRevision) {
        this.requests.push(structuredClone(request));
        const { stage: _stage, ...output } = args;
        yield { type: 'text_delta', delta: JSON.stringify(output) };
        yield { type: 'completed', finishReason: 'stop' };
        return;
      }
    }
    if (args) {
      this.requests.push(structuredClone(request));
      yield* publicStageFixtureEvents(request, 'submit_writing_stage', args)!;
      return;
    }
    yield* super.providerStream(request);
  }
}

it('preserves repair targets across finding kinds for a local edit', async () => {
  class ReaderRepair extends ClosureScenarioProvider {
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      if (collaborationState(request)?.stage === 'review_editor') {
        this.requests.push(structuredClone(request));
        yield* publicStageFixtureEvents(request, 'submit_writing_stage', { stage: 'review_editor', content: 'REVIEW_WORDING_SENTINEL',
          reading: readingFixture(closureOriginal),
          findings: [{ quote: closureNote, kind: 'process_note', severity: 'required', issue: '内部备注进入正文。',
            repairTarget: 'REPAIR_TARGET_SENTINEL', evidenceIds: [] },
          { quote: closureOriginal, kind: 'inference', severity: 'required', issue: '例子反复证明同一句判断，没有递进。',
            repairTarget: '让例子承担不同功能，使后续段落带来新收获。', evidenceIds: [] }] })!;
        return;
      }
      yield* super.providerStream(request);
    }
  }
  const provider = new ReaderRepair('accept'), f = setup(provider);
  try {
    const result = await f.app.runDraft(f.input);
    assert.equal(result.ok, true, JSON.stringify(result));
    const request = provider.requests.find(r => collaborationState(r)?.actor === 'central_revision')!;
    const state = collaborationState(request) as any;
    assert.equal(state.revisionMode, 'edit');
    assert.ok(state.artifacts.some((a: any) => a.kind === 'body' && a.content.includes(closureOriginal)), 'keep the actual original to respect author wording');
    assert.equal(state.reviewClosure.findings.find((f: any) => f.kind === 'process_note').repairTarget, 'REPAIR_TARGET_SENTINEL');
    assert.equal(state.reviewClosure.findings.find((f: any) => f.kind === 'inference').repairTarget, '让例子承担不同功能，使后续段落带来新收获。');
    assert.doesNotMatch(JSON.stringify(state), /REVIEW_WORDING_SENTINEL/u, 'the free-form review is not a second draft');
    assert.ok(f.storage.getArtifactVersion(state.reviewClosure.findings[0].reviewVersionId)!.content.includes('REPAIR_TARGET_SENTINEL'));
  } finally { f.close(); }
});

for (const scenario of ['existing', 'new'] as const) {
it(`returns ${scenario} editorial blockers to central revision before saving or fact-checking`, async () => {
  const provider = new ClosureScenarioProvider(scenario);
  provider.prematureDispatch = scenario === 'existing';
  const f = setup(provider);
  try {
    const result = await f.app.runDraft(f.input);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(provider.revisions, 2);
    assert.equal(provider.audits, 2);
    const events = f.storage.listRunEvents(result.runId);
    const report = f.storage.listArtifactVersions('p', 'report', `revision-return:${result.runId}`)[0]!;
    const marker = f.storage.listArtifactVersions('p', 'report', `workflow:${result.runId}:language_review`)[0]!;
    const bodies = f.storage.listArtifactVersions('p', 'body', 'main');
    assert.equal(bodies.length, 3, 'draft, first revision, paragraph repair; read-only audit preserves the repaired version');
    assert.equal(JSON.parse(report.content).bodyVersionId, bodies[1]!.id);
    const returnArgs = events.find(event => event.type === 'tool.requested' && event.payload.actor === 'language_review')?.payload.arguments as Record<string, unknown>;
    assert.equal(returnArgs.content, scenario === 'existing' ? '需要修订' : bodies[1]!.content.replace('# 安静', '# 安靖'));
    assert.equal(returnArgs.comparison, undefined);
    assert.ok(bodies.every(body => !body.content.includes('需要修订') && !body.content.includes('# 安靖')), 'return text is never saved as manuscript content');
    assert.ok(marker.createdEventSeq > bodies[2]!.createdEventSeq, 'no final-review marker before the reworked manuscript');
    assert.equal(events.filter(event => event.type === 'run.waiting_user').length, 0);
    assert.equal(f.storage.getRun(result.runId)?.usage.majorRevisions, 1);
    const rework = events.find(event => event.type === 'tool.requested' && event.payload.toolName === 'director_rework')!;
    assert.ok(rework.projectSeq > report.createdEventSeq && rework.projectSeq < bodies[2]!.createdEventSeq);
    assert.equal(rework.payload.stage, 'central_revision');
    if (scenario === 'existing') assert.ok(events.some(event => event.type === 'tool.failed' && JSON.stringify(event.payload).includes('REVISION_REPAIR_REQUIRED')));
    if (scenario === 'new') assert.equal(provider.returnedFindingId, `${report.id}:1`);
    const comparison = f.storage.listArtifactVersions('p', 'report', `revision-comparison:${result.runId}`);
    const finalAuditRequest = provider.requests.findLast(request => collaborationState(request)?.actor === 'language_review')!;
    const changedContext = (collaborationState(finalAuditRequest) as any).paragraphRevision;
    assert.equal(changedContext.baseBodyVersionId, bodies[1]!.id);
    assert.ok(changedContext.changedParagraphs.length > 0);
    for (const change of changedContext.changedParagraphs) {
      assert.ok(bodies[1]!.content.includes(change.before));
      assert.ok(bodies[2]!.content.includes(change.after));
    }
    const auditRequest = provider.requests.find(request => collaborationState(request)?.actor === 'language_review')!;
    const auditFindings = collaborationState(auditRequest)!.reviewClosure!.findings;
    assert.ok(auditFindings.length > 0);
    const revisionFindings = collaborationState(provider.requests.find(request => collaborationState(request)?.actor === 'central_revision')!)!.reviewClosure!.findings;
    assert.deepEqual(auditFindings, revisionFindings.map(({ id, quote, kind, severity, issue, evidenceIds, bodyVersionId, reviewVersionId }) =>
      ({ id, quote, kind, severity, issue, evidenceIds, bodyVersionId, reviewVersionId })), 'audit keeps each problem and its source binding, without reviewer repair answers');
    assert.equal(comparison.length, 1);
    assert.equal(JSON.parse(comparison[0]!.content).audit.requiresRevision, false);
    assert.equal(f.storage.getFactCheckStatus('p').snapshot?.bodyVersionId, bodies[2]!.id);
    assert.doesNotMatch(bodies[2]!.content, /总体更难|晋升速度|内部核查说明/u);
    const projected = f.app.getProjectProjection('p').revisionComparisons!;
    assert.equal(projected.length, 1, 'the unresolved return has no comparison');
    assert.equal(projected[0]!.finalVersionId, bodies[2]!.id);
    assert.equal(Object.hasOwn(projected[0]!, 'audit'), false);

  } finally { f.close(); }
});
}

it('accepts an already repaired revision unchanged when every finding is resolved and no new issue remains', async () => {
  const provider = new ClosureScenarioProvider('accept');
  provider.acceptUnchanged = true;
  const f = setup(provider);
  try {
    const result = await f.app.runDraft(f.input);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(provider.revisions, 1);
    assert.equal(provider.audits, 1);
    const request = provider.requests.find(request => collaborationState(request)?.actor === 'language_review')!;
    const state = collaborationState(request)!;
    const revised = state.artifacts!.find(a => a.id === state.revisionComparison!.revisedVersionId)!;
    const original = state.artifacts!.find(a => a.id === state.revisionComparison!.originalVersionId)!;
    assert.notEqual(revised.content, original.content);
    const comparison = JSON.parse(f.storage.listArtifactVersions('p', 'report', `revision-comparison:${result.runId}`)[0]!.content);
    assert.equal(f.storage.getArtifactVersion(comparison.finalVersionId)!.content, revised.content);
    assert.equal(comparison.audit.requiresRevision, false);
    assert.ok(comparison.audit.checks.every((check: any) => check.verdict === 'resolved'));
    assert.deepEqual(comparison.audit.newFindings, []);
    assert.equal(f.storage.listArtifactVersions('p', 'report', `revision-return:${result.runId}`).length, 0);
    assert.equal(f.storage.getFactCheckStatus('p').snapshot?.bodyVersionId, comparison.finalVersionId);
  } finally { f.close(); }
});

for (const interrupted of ['none', 'body', 'marker', 'audit-write', 'return', 'return-local', 'restart'] as const) {
it(`redevelops the article without a writer resolution checklist and preserves audit binding (${interrupted})`, async () => {
  class Redevelop extends ClosureScenarioProvider {
    attemptedAuditWrite = false;
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      const state = collaborationState(request);
      if (state?.stage === 'language_review' && interrupted === 'audit-write' && !this.attemptedAuditWrite) {
        this.attemptedAuditWrite = true;
        this.requests.push(structuredClone(request));
        yield { type: 'text_delta', delta: JSON.stringify({ content: '# 安静\n\n终审擅自重写了文章。' }) };
        yield { type: 'completed', finishReason: 'stop' };
        return;
      }
      if (state?.stage === 'review_editor') {
        this.requests.push(structuredClone(request));
        yield* publicStageFixtureEvents(request, 'submit_writing_stage', { stage: state.stage, content: '开头有效，但后文没有展开。', findings: [
          { quote: closureOriginal, kind: 'inference', severity: 'required', issue: '后面只重复开头判断。',
            repairTarget: '用后续材料展开差异，而不是更换判断的标签。', evidenceIds: [] },
        ],
          reading: { ...readingFixture(closureOriginal), verdict: 'revise', reason: '开头让我愿意继续读。', repairTarget: '让后续材料解释这个变化，而不是重复开头判断。' } })!;
        return;
      }
      if (state?.stage === 'central_revision') {
        if ((state as any).revisionMode === 'paragraphs') {
          const scoped = state as any;
          assert.ok(scoped.paragraphScope.paragraphs.some((p: any) => p.text.includes(interrupted === 'return' ? closureIncomplete : closureFixed)));
          assert.ok(scoped.paragraphScope.paragraphs.find((p: any) => p.text === '# 安静').editable === false);
          if (interrupted === 'return-local') {
            assert.equal(scoped.revisionFeedback.findings.length, 1);
            assert.ok(!scoped.paragraphScope.paragraphs.find((p: any) => p.text === closureFixed).editable);
          }
          yield* super.providerStream(request); return;
        }
        this.requests.push(structuredClone(request));
        this.revisions++;
        assert.equal(request.parameters.disableConfiguredThinking, undefined, 'audit setting does not leak into writing');
        if (interrupted === 'return-local' && this.revisions === 2) {
          assert.equal((state as any).revisionMode, 'edit', 'closed reader-value issues must not trigger another full rewrite');
          assert.equal(state.reviewClosure!.findings.length, 1);
          assert.equal(state.reviewClosure!.findings[0]!.quote, closureNewError);
          assert.ok(state.artifacts?.some(a => String(a.content).includes(closureFixed)), 'repair receives the current improved body');
          assert.ok(!state.artifacts?.some(a => state.reviewClosure!.reviewVersionIds.includes(a.id)), 'resolved reviews cannot leak back as free-form prose');
          yield* publicStageFixtureEvents(request, 'submit_writing_stage', { stage: state.stage, content: `# 安静\n\n${closureFixed}`,
            resolutions: [{ findingId: state.reviewClosure!.findings[0]!.id, action: 'remove', afterQuote: null, reason: '删除未测量的指标，保留已经修好的观察。' }] })!;
          return;
        }
        if (this.revisions === 1) {
          const feedback = (state as any).revisionFeedback;
          assert.ok(feedback.bodyVersionId);
          assert.ok(feedback.findings.some((f: any) => f.kind === 'reader_value' && f.repairTarget === '让后续材料解释这个变化，而不是重复开头判断。'));
          assert.ok(feedback.findings.some((f: any) => f.kind === 'inference' && f.issue === '后面只重复开头判断。' &&
            f.repairTarget === '用后续材料展开差异，而不是更换判断的标签。'), 'a reading objective is not discarded because its category is inference');
          assert.ok(feedback.findings.every((f: any) => !Object.hasOwn(f, 'quote')), 'diagnosis does not reintroduce old prose as a template');
        }
        if (interrupted === 'return' && this.revisions === 2) {
          assert.equal((state as any).currentArticle.content, `# 安静\n\n${closureIncomplete}`, 'structural follow-up repairs the current article, not a fresh blank page');
          assert.ok((state as any).revisionFeedback.bodyVersionId);
          assert.ok((state as any).revisionFeedback.findings.some((f: any) => f.repairTarget === '终审要求回到实验实际观察对象，不能只换同义词。'));
          assert.ok((state as any).revisionFeedback.findings.some((f: any) => f.repairTarget === '让后续材料解释这个变化，而不是重复开头判断。'));
        }
        assert.equal(Object.hasOwn(state, 'revisionOutputSchema'), false, 'prose-only redevelopment does not require a JSON wrapper');
        assert.match(request.messages[0]!.content, /直接输出完整Markdown文章/u);
        assert.equal(state.reviewClosure, undefined, 'old review conclusions do not become the new article outline');
        assert.equal(state.artifacts, undefined, 'the old draft belongs to the comparison audit');
        assert.equal((state as any).articleReference.requiredTitle, '# 安静');
        assert.equal((state as any).referenceArticles, undefined);
        assert.equal((state as any).reviewReferences, undefined);
        assert.deepEqual(state.inputVersionIds, []);
        assert.ok(!request.tools?.some(t => ['read_artifact_version', 'read_review_discussion'].includes(t.name)));
        assert.ok(!request.messages.some(m => m.content.includes(closureNote)), 'a flagged process note cannot return through another input path');
        yield { type: 'text_delta', delta: `# 安静\n\n${interrupted === 'return' && this.revisions === 1 ? closureIncomplete : closureFixed}${interrupted === 'return-local' && this.revisions === 1 ? `\n\n${closureNewError}` : ''}` };
        yield { type: 'completed', finishReason: 'stop' };
        return;
      }
      if (state?.stage === 'language_review' && interrupted === 'return-local' && this.audits === 0) {
        this.audits++;
        this.requests.push(structuredClone(request));
        yield { type: 'text_delta', delta: JSON.stringify({ audit: {
          checks: state.reviewClosure!.findings.map(f => ({ findingId: f.id, verdict: 'resolved', quote: null, reason: '原有推理与重复问题已经处理。' })),
          newFindings: [{ quote: closureNewError, kind: 'inference', severity: 'required', issue: '增加了来源未测量的指标。', repairTarget: '删去晋升速度，不改已修好的段落。', evidenceIds: ['E001'] }],
          reading: readingFixture(closureFixed),
        } }) };
        yield { type: 'completed', finishReason: 'stop' };
        return;
      }
      if (state?.stage === 'language_review' && interrupted === 'return' && this.audits === 0) {
        this.audits++;
        this.requests.push(structuredClone(request));
        yield { type: 'text_delta', delta: JSON.stringify({ audit: {
          checks: state.reviewClosure!.findings.map(f => ({ findingId: f.id, verdict: 'unresolved', quote: closureIncomplete, reason: '只是改了措辞，没有修好推断。' })),
          newFindings: [], reading: { ...readingFixture(closureIncomplete), verdict: 'revise', reason: '结论只是换词。',
            repairTarget: '终审要求回到实验实际观察对象，不能只换同义词。' },
        } }) };
        yield { type: 'completed', finishReason: 'stop' };
        return;
      }
      yield* super.providerStream(request);
    }
  }
  const provider = new Redevelop('accept'), f = setup(provider);
  if (interrupted === 'restart') provider.deferStage = 'language_review';
  provider.acceptUnchanged = true;
  try {
    const commit = f.storage.commitArtifactVersion.bind(f.storage);
    let injected = false;
    f.storage.commitArtifactVersion = command => {
      const result = commit(command);
      if (result.ok && !injected && command.reason === (interrupted === 'body' ? 'workflow:central_revision' : interrupted === 'marker' ? 'workflow-stage-complete:central_revision' : 'never')) {
        injected = true;
        throw new Error('interrupt after persisted redevelopment');
      }
      return result;
    };
    let result = await f.app.runDraft(f.input);
    if (interrupted === 'restart') {
      assert.equal(f.storage.getRun(result.runId)?.stopReason, 'PROVIDER_RETRY_DEFERRED');
      f.app.cancelDraft({ projectId: 'p', runId: result.runId, operationId: 'restart-structural-audit', reason: 'user_stop' });
      result = await f.app.runDraft({ ...f.input, sessionId: f.storage.getRun(result.runId)!.sessionId,
        expectedProjectRevision: f.storage.inspectProject('p')!.revision, userInstruction: '继续' });
    }
    assert.equal(result.ok, true, JSON.stringify({result,errors:f.storage.listRunEvents(result.runId).filter(e=>e.type==='tool.failed').map(e=>(e.payload.result as any)?.error)}));
    assert.equal(provider.revisions, interrupted.startsWith('return') ? 2 : 1, 'only a real terminal return regenerates the article');
    assert.equal(injected, interrupted === 'body' || interrupted === 'marker');
    const markers = f.storage.listArtifactVersions('p', 'report', `workflow:${result.runId}:central_revision`);
    assert.equal(markers.length, interrupted.startsWith('return') ? 2 : 1);
    const saved = JSON.parse(markers.at(-1)!.content);
    assert.equal(Object.hasOwn(saved, 'resolutions'), false);
    assert.equal(saved.revisionMode, interrupted === 'restart' ? undefined : interrupted.startsWith('return') ? 'paragraphs' : 'redevelop');
    if (interrupted !== 'restart') assert.ok(saved.reviewVersionIds.length > 0);
    const finalRequest = provider.requests.findLast(r => collaborationState(r)?.actor === 'language_review')!;
    assert.equal(finalRequest.parameters.disableConfiguredThinking, true);
    const finalState = collaborationState(finalRequest)!;
    assert.ok(finalState.reviewClosure!.findings.some(f => f.issue === '让后续材料解释这个变化，而不是重复开头判断。'));
    assert.ok(finalState.artifacts?.some(a => a.kind === 'body' && String(a.content).includes(closureNote)), 'independent audit still gets the complete original');
    if (interrupted !== 'restart') assert.deepEqual(finalState.reviewClosure!.reviewVersionIds, saved.reviewVersionIds);
    assert.equal(Object.keys((finalState as any).finalOutputSchema.properties)[0], 'audit');
    assert.equal((finalState as any).auditOnly, true);
    assert.equal(Object.hasOwn(finalState, 'preserveMeaning'), false);
    assert.equal(Object.hasOwn(finalState, 'bodyOutputContract'), false);
    assert.equal(Object.hasOwn((finalState as any).finalOutputSchema.properties, 'content'), false);
    const comparison = JSON.parse(f.storage.listArtifactVersions('p', 'report', `revision-comparison:${result.runId}`)[0]!.content);
    assert.equal(comparison.finalVersionId, saved.artifactVersionId, 'an accepting auditor cannot quietly replace the writer article');
    const work = createWritingWorkflowTools({ storage: f.storage, projectId: 'p', mode: 'deep' });
    assert.equal(work.revisionWork(result.runId, comparison.finalVersionId)!.closure.findings.length, 0,
      'a later author repair cannot revive issues closed by a successful audit');
    assert.ok(work.reviewClosure(result.runId)!.findings.length > 0, 'independent audit retains the full historical issues');
    assert.ok(work.revisionWork(result.runId, 'another-body')!.closure.findings.length > 0, 'closure decisions do not leak to another version');
    if (interrupted === 'audit-write') {
      assert.equal(provider.attemptedAuditWrite, true);
      assert.ok(provider.requests.filter(r => collaborationState(r)?.actor === 'language_review').length >= 2);
      assert.ok(f.storage.listArtifactVersions('p', 'body', 'main').every(body => !body.content.includes('终审擅自重写')));
    }
  } finally { f.close(); }
});
}

it('preserves an author edit made during the terminal audit', async () => {
  const provider = new ClosureScenarioProvider('existing');
  const f = setup(provider);
  try {
    let authorBodyId: string | null = null;
    provider.beforeAudit = () => {
      const project = f.storage.inspectProject('p')!;
      assert.ok(project.latestBodyVersionId);
      const saved = f.app.saveBody({ projectId: 'p', operationId: 'edit-during-audit', expectedProjectRevision: project.revision,
        baseBodyVersionId: project.latestBodyVersionId, content: '# 作者稿\n\n作者在终审期间自行编辑。', reason: 'manual', actor: { kind: 'user', id: 'u' } });
      assert.equal(saved.ok, true, JSON.stringify(saved));
      authorBodyId = f.storage.inspectProject('p')!.latestBodyVersionId;
    };
    const result = await f.app.runDraft(f.input);
    assert.equal(result.ok, false);
    assert.ok(authorBodyId);
    assert.equal(f.storage.inspectProject('p')!.latestBodyVersionId, authorBodyId);
    assert.equal(f.storage.listArtifactVersions('p', 'body', 'main').length, 3);
    assert.equal(f.storage.listArtifactVersions('p', 'report', `revision-return:${result.runId}`).length, 0);
    assert.equal(f.storage.listArtifactVersions('p', 'report', `workflow:${result.runId}:language_review`).length, 0);
  } finally { f.close(); }
});

for (const failure of ['body', 'marker'] as const) it(`recovers a paragraph repair interrupted after its durable ${failure}`, async () => {
  const provider = new ClosureScenarioProvider('existing'), f = setup(provider);
  try {
    const commit = f.storage.commitArtifactVersion.bind(f.storage);
    let count = 0, injected = false;
    f.storage.commitArtifactVersion = command => {
      const result = commit(command);
      if (command.reason === 'workflow:central_revision') count++;
      const target = failure === 'body' ? command.reason === 'workflow:central_revision' && count === 2
        : command.reason === 'workflow-stage-complete:central_revision' && JSON.parse(command.content).revisionMode === 'paragraphs';
      if (result.ok && target && !injected) { injected = true; throw new Error('durable paragraph repair interruption'); }
      return result;
    };
    const result = await f.app.runDraft(f.input);
    assert.ok(injected);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(provider.revisions, 2, 'do not regenerate after a durable repair');
    const bodies = f.storage.listArtifactVersions('p', 'body', 'main');
    assert.equal(bodies.length, 3);
    assert.ok(bodies.at(-1)!.content.includes(closureFixed));
    const marker = JSON.parse(f.storage.listArtifactVersions('p', 'report', `workflow:${result.runId}:central_revision`).at(-1)!.content);
    assert.equal(marker.revisionMode, 'paragraphs');
    assert.equal(marker.baseBodyVersionId, bodies[1]!.id);
  } finally { f.close(); }
});

it('resumes a persisted terminal return after a write exception without skipping the repair', async t => {
  const provider = new ClosureScenarioProvider('existing');
  provider.deferReturn = true;
  const f = setup(provider);
  try {
    const commit = f.storage.commitArtifactVersion.bind(f.storage);
    let injected = false;
    f.storage.commitArtifactVersion = command => {
      const result = commit(command);
      if (result.ok && !injected && command.reason === 'revision-required') {
        injected = true;
        throw new Error('interrupted after saving terminal return');
      }
      return result;
    };
    const first = await f.app.runDraft(f.input);
    assert.ok(injected);
    assert.equal(f.storage.getRun(first.runId)?.stopReason, 'PROVIDER_RETRY_DEFERRED');
    assert.equal(provider.audits, 1);
    assert.equal(f.storage.listArtifactVersions('p', 'body', 'main').length, 2);
    assert.equal(f.storage.listArtifactVersions('p', 'report', `workflow:${first.runId}:language_review`).length, 0);
    const returns = () => f.storage.listArtifactVersions('p', 'report', `revision-return:${first.runId}`);
    assert.equal(returns().length, 1);
    const wait = f.storage.listRunEvents(first.runId).findLast(event => event.type === 'run.waiting_user')!;
    t.mock.method(Date, 'now', () => Number(wait.payload.retryNotBefore) + 1);
    const reopened = new WritingApplicationService({ storage: f.storage, provider: withIntentFixture(provider) });
    const result = await reopened.resumeDraft({ ...f.input, runId: first.runId, operationId: 'resume-after-terminal-return', decision: 'resume',
      expectedProjectRevision: f.storage.inspectProject('p')!.revision }).result;
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(returns().length, 1);
    assert.equal(provider.audits, 2, 'terminal audit resumes only after repairing the persisted return');
    assert.equal(provider.revisions, 2);
    assert.equal(f.storage.getRun(first.runId)?.usage.majorRevisions, 1);
  } finally { f.close(); }
});

it('carries an unresolved terminal return and reworks before repeating its audit in a new run', async () => {
  const provider = new ClosureScenarioProvider('existing');
  provider.deferReturn = true;
  const f = setup(provider);
  try {
    const first = await f.app.runDraft(f.input);
    assert.equal(f.storage.getRun(first.runId)?.stopReason, 'PROVIDER_RETRY_DEFERRED');
    const report = f.storage.listArtifactVersions('p', 'report', `revision-return:${first.runId}`)[0]!;
    f.app.cancelDraft({ projectId: 'p', runId: first.runId, operationId: 'cancel-with-return', reason: 'user_stop' });
    const before = provider.requests.length;
    const second = await f.app.runDraft({ ...f.input, sessionId: f.storage.getRun(first.runId)!.sessionId,
      expectedProjectRevision: f.storage.inspectProject('p')!.revision, userInstruction: '继续' });
    assert.equal(second.ok, true, JSON.stringify(second));
    const states = provider.requests.slice(before).map(collaborationState);
    assert.equal(states.find(state => state?.actor === 'director')?.revisionReturn?.reportId, report.id);
    assert.equal(states.find(state => state?.actor !== 'director' && state?.stage)?.stage, 'central_revision');
    assert.equal(provider.revisions, 2);
    assert.equal(provider.audits, 2);
    assert.equal(f.storage.getRun(second.runId)?.usage.majorRevisions, 1);
  } finally { f.close(); }
});

for (const carryAgain of [false, true]) it(`continues after durable rework invalidation without reviving the terminal assignment (new run=${carryAgain})`, async () => {
  const provider = new ClosureScenarioProvider('new');
  const f = setup(provider);
  try {
    let runInput: Parameters<WritingApplicationService['runDraft']>[0] = f.input;
    if (carryAgain) {
      provider.deferStage = 'language_review';
      const ancestor = await f.app.runDraft(runInput);
      assert.equal(f.storage.getRun(ancestor.runId)?.stopReason, 'PROVIDER_RETRY_DEFERRED');
      assert.equal(provider.audits, 0);
      f.app.cancelDraft({ projectId: 'p', runId: ancestor.runId, operationId: 'cancel-before-audit', reason: 'user_stop' });
      runInput = { ...runInput, sessionId: f.storage.getRun(ancestor.runId)!.sessionId,
        expectedProjectRevision: f.storage.inspectProject('p')!.revision, userInstruction: '继续' };
    }
    const commit = f.storage.commitArtifactVersion.bind(f.storage);
    let invalidationSeq: number | undefined;
    f.storage.commitArtifactVersion = command => {
      const result = commit(command);
      if (result.ok && invalidationSeq === undefined && command.reason === 'workflow-rework:central_revision') {
        invalidationSeq = f.storage.getArtifactVersion(result.result.versionId)!.createdEventSeq;
        if (carryAgain) provider.deferStage = 'central_revision';
        throw new Error('interrupted after consuming the terminal return');
      }
      return result;
    };
    const interrupted = await f.app.runDraft(runInput);
    assert.ok(invalidationSeq);
    const report = f.storage.listArtifactVersions('p', 'report', `revision-return:${interrupted.runId}`)[0]!;
    const beforeCarry = provider.requests.length;
    let result = interrupted;
    if (carryAgain) {
      assert.equal(f.storage.getRun(interrupted.runId)?.stopReason, 'PROVIDER_RETRY_DEFERRED');
      assert.equal(provider.audits, 1);
      f.app.cancelDraft({ projectId: 'p', runId: interrupted.runId, operationId: 'cancel-after-consuming-return', reason: 'user_stop' });
      result = await f.app.runDraft({ ...runInput, expectedProjectRevision: f.storage.inspectProject('p')!.revision });
      assert.equal(f.storage.getRun(result.runId)?.usage.majorRevisions, 0, 'do not charge again for the carried repair');
      const repair = provider.requests.slice(beforeCarry).map(collaborationState).find(state => state?.stage === 'central_revision');
      assert.equal((repair as any).baseBodyVersionId, JSON.parse(report.content).bodyVersionId);
      assert.ok((repair as any).paragraphScope.paragraphs.some((paragraph: any) => paragraph.text.includes(closureNewError)), 'repair the returned body, not the earlier draft');
    }
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(provider.returnedFindingId, `${report.id}:1`);
    assert.equal(provider.audits, 2);
    assert.equal(provider.revisions, 2);
    assert.equal(f.storage.getRun(interrupted.runId)?.usage.majorRevisions, 1);
    const subsequent = f.storage.listRunEvents(result.runId).filter(event => event.projectSeq > invalidationSeq!);
    assert.ok(subsequent.some(event => event.type === 'tool.requested' && event.payload.actor === 'central_revision'));
    assert.equal(subsequent.filter(event => event.type === 'run.waiting_user').length, 0);
  } finally { f.close(); }
});

for (const [stage, tamper] of [['central_revision', false], ['central_revision', true], ['language_review', true]] as const) {
it(`validates persisted ${stage} closure before repairing an interrupted marker (tampered=${tamper})`, async () => {
  const provider = new ClosureScenarioProvider('accept');
  const f = setup(provider);
  try {
    const commit = f.storage.commitArtifactVersion.bind(f.storage);
    const readEvents = f.storage.listRunEvents.bind(f.storage);
    let committedBodyId: string | null = null;
    let interruptedOperationId = '';
    f.storage.commitArtifactVersion = command => {
      const result = commit(command);
      if (result.ok && committedBodyId === null && command.reason === `workflow:${stage}`) {
        committedBodyId = result.result.versionId;
        interruptedOperationId = command.operationId.replace(/:artifact$/u, '');
        throw new Error('interrupted before writing the stage marker');
      }
      return result;
    };
    if (tamper) f.storage.listRunEvents = runId => readEvents(runId).map(event => {
      if (event.type !== 'tool.requested' || event.operationId !== interruptedOperationId) return event;
      const args = event.payload.arguments as Record<string, unknown>;
      const invalid = stage === 'central_revision' ? { resolutions: [] } : { audit: { checks: [], newFindings: [] } };
      return { ...event, payload: { ...event.payload, arguments: { ...args, ...invalid } } };
    });
    const result = await f.app.runDraft(f.input);
    assert.ok(committedBodyId);
    const markers = f.storage.listArtifactVersions('p', 'report', `workflow:${result.runId}:${stage}`);
    if (tamper) {
      assert.equal(result.ok, false);
      assert.equal(markers.length, 0, 'invalid persisted metadata must not authorize a recovered stage marker');
      assert.equal(f.storage.inspectProject('p')!.latestBodyVersionId, committedBodyId);
      assert.ok(!provider.requests.some(request => collaborationState(request)?.stage === 'fact_check'));
    } else {
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(provider.revisions, 1, 'reconciliation does not regenerate the already saved revision');
      assert.equal(markers.length, 1);
      assert.equal(JSON.parse(markers[0]!.content).artifactVersionId, committedBodyId);
      assert.equal(JSON.parse(markers[0]!.content).resolutions.length, 2);
    }
  } finally { f.close(); }
});
}

for (const afterCommit of [false, true]) {
it(`recovers an unchanged central revision interrupted ${afterCommit ? 'after' : 'before'} marker commit`, async () => {
  class KeepCentralBody extends CollaborationProvider {
    revisions = 0;
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      const state = collaborationState(request);
      if (state?.stage === 'central_revision') {
        this.revisions++;
        this.requests.push(structuredClone(request));
        const content = state.artifacts!.find(artifact => artifact.kind === 'body')!.content;
        yield* publicStageFixtureEvents(request, 'submit_writing_stage', { stage: state.stage, content, resolutions: [] })!;
        return;
      }
      yield* super.providerStream(request);
    }
  }
  const provider = new KeepCentralBody();
  const f = setup(provider);
  try {
    const commit = f.storage.commitArtifactVersion.bind(f.storage);
    let injected = false;
    let sawBodyNoChange = false;
    let markerAttemptedBeforeBody = false;
    f.storage.commitArtifactVersion = command => {
      if (!injected && command.reason === 'workflow-stage-complete:central_revision') {
        markerAttemptedBeforeBody = !sawBodyNoChange;
        injected = true;
        if (afterCommit) assert.equal(commit(command).ok, true);
        throw new Error('interrupted while saving unchanged central revision');
      }
      const result = commit(command);
      if (command.reason === 'workflow:central_revision' && result.ok && result.result.status === 'no_change') sawBodyNoChange = true;
      return result;
    };
    const result = await f.app.runDraft(f.input);
    assert.ok(injected);
    assert.equal(markerAttemptedBeforeBody, false, 'an active tool.requested receipt alone cannot authorize marking the stage before its body commit runs');
    assert.ok(sawBodyNoChange);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(provider.revisions, afterCommit ? 1 : 2,
      afterCommit ? 'a durable marker is reconciled without regeneration' : 'no durable stage result permits a retry, not speculative recovery');
    const bodies = f.storage.listArtifactVersions('p', 'body', 'main');
    assert.equal(bodies.length, 2, 'unchanged revision must not create a duplicate body version');
    const markers = f.storage.listArtifactVersions('p', 'report', `workflow:${result.runId}:central_revision`);
    assert.equal(markers.length, 1);
    const marker = JSON.parse(markers[0]!.content);
    assert.equal(marker.artifactVersionId, bodies[0]!.id);
    assert.deepEqual(marker.resolutions, []);
    const structuredReviewIds = ['review_editor', 'review_publish'].map(stage =>
      f.storage.listArtifactVersions('p', 'review', `${stage}:${result.runId}`)[0]!.id).sort();
    assert.deepEqual(marker.reviewVersionIds, structuredReviewIds);
    assert.equal(f.storage.getFactCheckStatus('p').snapshot?.bodyVersionId, bodies[1]!.id);
  } finally { f.close(); }
});
}

for (const cut of ['workflow:language_review', 'revision-comparison', 'workflow-stage-complete:language_review']) {
it(`recovers language review without another model response after committing ${cut}`, async () => {
  const provider = new CollaborationProvider();
  const f = setup(provider);
  try {
    const commit = f.storage.commitArtifactVersion.bind(f.storage);
    let committedFinalId: string | null = null;
    f.storage.commitArtifactVersion = command => {
      const result = commit(command);
      if (result.ok && committedFinalId === null && command.reason === cut) {
        committedFinalId = f.storage.inspectProject('p')!.latestBodyVersionId;
        throw new Error('synthetic failure after a successful durable write');
      }
      return result;
    };
    const first = await f.app.runDraft(f.input);
    assert.ok(committedFinalId, 'the test must fail after a durable language-stage write');
    const result = first.ok ? first : await f.app.resumeDraft({ ...f.input, runId: first.runId, operationId: 'resume-after-language-save', decision: 'resume',
      expectedProjectRevision: f.storage.inspectProject('p')!.revision }).result;
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(provider.requests.filter(request => collaborationState(request)?.stage === 'language_review').length, 1);
    assert.equal(f.storage.inspectProject('p')!.latestBodyVersionId, committedFinalId);
    assert.equal(f.storage.listArtifactVersions('p', 'body', 'main').length, 3);
    const reports = f.storage.listArtifactVersions('p', 'report', `revision-comparison:${first.runId}`);
    const markers = f.storage.listArtifactVersions('p', 'report', `workflow:${first.runId}:language_review`);
    assert.equal(reports.length, 1);
    assert.equal(markers.length, 1);
    assert.equal(JSON.parse(reports[0]!.content).finalVersionId, committedFinalId);
    assert.equal(JSON.parse(markers[0]!.content).artifactVersionId, committedFinalId);
    assert.equal(f.storage.getFactCheckStatus('p').snapshot?.bodyVersionId, committedFinalId);
    const bridge = createApplicationBridge({ service: f.app, workspaceId: 'recovered-comparison', model: {
      model: 'mock', parameters: {}, providerLabel: 'test', credentialReference: null, budget: f.input.budget } });
    try {
      const projection = f.app.getProjectProjection('p').revisionComparisons!;
      assert.equal(projection.length, 1);
      assert.equal(projection[0]!.finalVersionId, committedFinalId);
      if (cut === 'revision-comparison') {
        const getVersion = f.storage.getArtifactVersion.bind(f.storage);
        for (const id of [reports[0]!.id, markers[0]!.id]) {
          f.storage.getArtifactVersion = versionId => {
            const version = getVersion(versionId);
            return version?.id === id && version.actor.kind === 'agent'
              ? { ...version, actor: { ...version.actor, id: 'writing-pack/review_publish' } } : version;
          };
          assert.deepEqual(f.app.getProjectProjection('p').revisionComparisons, []);
        }
        f.storage.getArtifactVersion = getVersion;
      }
      const savedBody = f.storage.getArtifactVersion(committedFinalId!)!;
      await bridge.selectSession('p', first.sessionId);
      const check = () => {
        const timeline = bridge.getSnapshot().timelineBySession[first.sessionId]!;
        const matches = timeline.filter(item => item.kind === 'message' && item.body.startsWith('**修订对照**'));
        assert.equal(matches.length, 1);
        const comparison = matches[0]!;
        assert.equal(comparison.kind, 'message');
        if (comparison.kind !== 'message') return;
        assert.match(comparison.body, /采用集中修订稿。/u);
        assert.ok(comparison.body.includes(projection[0]!.reason));
        for (const gain of projection[0]!.gains) {
          assert.ok([gain.before, gain.after].every(quote => quote.split(/\r?\n/u).every(line => comparison.body.includes(line))));
          assert.ok(comparison.body.includes(gain.why));
        }
        assert.doesNotMatch(comparison.body, /selectedVersionId|"audit"|"retainedQuotes"/u);
        const previous = timeline[timeline.indexOf(comparison) - 1];
        assert.ok(previous?.kind === 'message' && previous.stage === 'language_review' && previous.body.includes(savedBody.content));
      };
      check();
      const project = f.storage.inspectProject('p')!;
      assert.ok(f.app.saveBody({ projectId: 'p', operationId: 'new-author-body-after-recovery',
        expectedProjectRevision: project.revision, baseBodyVersionId: committedFinalId!, content: '# 作者另存的稿件',
        reason: 'manual', actor: { kind: 'user', id: 'u' } }).ok);
      await bridge.refresh();
      check();
      assert.equal(f.app.getProjectProjection('p').revisionComparisons?.[0]?.finalVersionId, committedFinalId);
      assert.notEqual(f.app.getProjectProjection('p').currentBody?.id, committedFinalId);
    } finally { bridge.dispose(); }
  } finally { f.close(); }
});
}

it('does not recover a partial language review over an intervening author edit', async () => {
  const f = setup(new CollaborationProvider());
  try {
    const commit = f.storage.commitArtifactVersion.bind(f.storage);
    let authorVersionId: string | null = null;
    let comparisonBodyId: string | null = null;
    f.storage.commitArtifactVersion = command => {
      const result = commit(command);
      if (result.ok && authorVersionId === null && command.reason === 'revision-comparison') {
        const project = f.storage.inspectProject('p')!;
        comparisonBodyId = project.latestBodyVersionId;
        assert.ok(comparisonBodyId);
        const saved = f.app.saveBody({ projectId: 'p', operationId: 'author-edit-after-comparison',
          expectedProjectRevision: project.revision, baseBodyVersionId: comparisonBodyId,
          content: '# 安静\n\n作者手工更新的正文。', reason: 'manual', actor: { kind: 'user', id: 'u' } });
        assert.equal(saved.ok, true, JSON.stringify(saved));
        authorVersionId = f.storage.inspectProject('p')!.latestBodyVersionId;
        throw new Error('synthetic failure after comparison and concurrent author save');
      }
      return result;
    };
    const first = await f.app.runDraft(f.input);
    assert.equal(first.ok, false);
    assert.ok(authorVersionId && comparisonBodyId && authorVersionId !== comparisonBodyId);
    const resumed = await f.app.resumeDraft({ ...f.input, runId: first.runId, operationId: 'resume-with-author-edit', decision: 'resume',
      expectedProjectRevision: f.storage.inspectProject('p')!.revision }).result;
    assert.equal(resumed.ok, false);
    assert.equal(f.storage.inspectProject('p')!.latestBodyVersionId, authorVersionId);
    assert.equal(f.storage.listArtifactVersions('p', 'body', 'main').length, 4);
    assert.equal(f.storage.listArtifactVersions('p', 'report', `workflow:${first.runId}:language_review`).length, 0);
    const reports = f.storage.listArtifactVersions('p', 'report', `revision-comparison:${first.runId}`);
    assert.equal(reports.length, 1);
    assert.equal(JSON.parse(reports[0]!.content).finalVersionId, comparisonBodyId);
    assert.deepEqual(f.app.getProjectProjection('p').revisionComparisons, [], 'a comparison without a completed stage is never shown');
  } finally { f.close(); }
});

it('co-creation language review rejects a return to the draft after the author confirms the revision', async () => {
  class AttemptRollback extends CollaborationProvider {
    attempted = false;
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      const state = collaborationState(request);
      if (!this.attempted && state?.actor === 'language_review') {
        this.attempted = true;
        const comparison = state.revisionComparison!;
        assert.deepEqual(comparison.allowedSelectionIds, [comparison.revisedVersionId]);
        const content = state.artifacts!.find(a => a.id === comparison.originalVersionId)!.content as string;
        yield* publicStageFixtureEvents(request, 'submit_writing_stage', { stage: state.stage, content, comparison: revisionComparisonFixture(state, content, true) })!;
        return;
      }
      yield* super.providerStream(request);
    }
  }
  const provider = new AttemptRollback();
  const f = setup(provider, 'co_creation');
  try {
    const first = await f.app.runDraft(f.input);
    for (let checkpoint = 0; checkpoint < 6; checkpoint++) await f.app.resumeDraft(withCheckpointIntent(f.storage, {
      ...f.input, runId: first.runId, operationId: `confirm-revision-${checkpoint}`, decision: 'resume', userInstruction: '继续',
      expectedProjectRevision: f.storage.inspectProject('p')!.revision,
    })).result;
    assert.ok(provider.attempted);
    const events = f.storage.listRunEvents(first.runId);
    assert.ok(events.some(event => event.type === 'tool.failed' && JSON.stringify(event.payload).includes('REVISION_SELECTION_NOT_ALLOWED')));
    assert.equal(events.findLast(event => event.type === 'run.waiting_user')?.payload.stage, 'language_review');
    const [draft, revised, final] = f.storage.listArtifactVersions('p', 'body', 'main');
    const reports = f.storage.listArtifactVersions('p', 'report', `revision-comparison:${first.runId}`);
    assert.equal(reports.length, 1);
    assert.equal(JSON.parse(reports[0]!.content).selectedVersionId, revised!.id);
    assert.notEqual(final!.content, draft!.content);
    assert.equal(f.storage.listArtifactVersions('p', 'body', 'main').length, 3);
  } finally { f.close(); }
});

for (const resumeStage of ['review_publish', 'language_review'] as const) {
it(`resumes ${resumeStage} with no editorial plan or manufactured comparison`, async () => {
  const provider = new CollaborationProvider();
  const f = setup(provider, 'autonomous', 0, resumeStage === 'review_publish' ? 'deep' : 'quick');
  const runId = 'legacy-no-editorial-plan';
  try {
    f.storage.createSession({ sessionId: 'legacy-editorial-session', projectId: 'p', purpose: 'writing-pack:draft' });
    f.storage.startRun({ runId, sessionId: 'legacy-editorial-session', projectId: 'p', planVersion: 'writing-pack-v1', budget: f.input.budget, expectedBodyVersionId: null });
    const actor = { kind: 'agent', id: 'old-writing-pack', runId } as const;
    const commit = (kind: 'evidence' | 'outline' | 'body' | 'review' | 'report', logicalKey: string, content: string, operationId: string) => {
      const baseVersionId = f.storage.listArtifactVersions('p', kind, logicalKey).at(-1)?.id ?? null;
      const saved = f.storage.commitArtifactVersion({ projectId: 'p', expectedProjectRevision: f.storage.inspectProject('p')!.revision,
        operationId, kind, logicalKey, content, baseVersionId, requestSnapshotId: null, reason: 'legacy workflow', actor });
      assert.equal(saved.ok, true, JSON.stringify(saved));
      return saved.result.versionId;
    };
    let draftId = '';
    let legacyEvidenceId = '';
    const completed = ['research', 'outline', 'draft', 'review_editor', 'review_publish', 'review_reader', 'central_revision'] as const;
    const savedStages = resumeStage === 'review_publish' ? completed.slice(0, 4) : completed;
    for (const stage of savedStages) {
      const review = stage.startsWith('review_');
      const kind = stage === 'research' ? 'evidence' : stage === 'outline' ? 'outline' : review ? 'review' : 'body';
      const content = stage === 'research' ? '{"claims":[],"notes":"旧流程，仅表达个人感受"}'
        : stage === 'outline' ? '# 旧提纲\n\n观察。'
          : review ? JSON.stringify({ schemaVersion: 'writing-review-v1', reviewType: stage, runId, bodyVersionId: draftId, content: '旧审校意见' })
            : `# 安静\n\n旧版${stage}正文。`;
      const artifactVersionId = commit(kind, review ? `${stage}:${runId}` : 'main', content, `old-artifact:${stage}`);
      if (stage === 'draft') draftId = artifactVersionId;
      if (stage === 'research') legacyEvidenceId = artifactVersionId;
      commit('report', `workflow:${runId}:${stage}`, JSON.stringify({ schemaVersion: 'writing-workflow-stage-v1', runId, stage, artifactVersionId }), `old-marker:${stage}`);
    }
    f.storage.recoverProjectRuns('p');
    const result = await f.app.resumeDraft({ ...f.input, runId, operationId: 'resume-old-language', decision: 'resume',
      expectedProjectRevision: f.storage.inspectProject('p')!.revision }).result;
    assert.equal(result.ok, true, JSON.stringify(result));
    if (resumeStage === 'review_publish') {
      const publish = provider.requests.find(request => collaborationState(request)?.actor === resumeStage)!;
      const input = collaborationState(publish)!;
      assert.deepEqual(input.artifacts?.find(artifact => artifact.kind === 'evidence')?.content, { claims: [] });
      assert.deepEqual(input.inputVersionIds, [draftId, legacyEvidenceId]);
      assert.doesNotMatch(publish.messages[1]!.content, /旧审校意见|旧流程，仅表达个人感受/u);
    }
    const language = provider.requests.find(request => collaborationState(request)?.actor === 'language_review')!;
    assert.equal(collaborationState(language)?.revisionComparison, undefined);
    assert.ok(!language.tools?.some(tool => tool.name === 'submit_writing_stage'), 'legacy request keeps prose delivery');
    assert.ok(!provider.requests.some(request => savedStages.some(stage => stage === collaborationState(request)?.actor)));
    assert.equal(f.storage.inspectProject('p')!.currentEvidenceVersionId, legacyEvidenceId);
    assert.equal(f.storage.listArtifactVersions('p', 'report', `revision-comparison:${runId}`).length, 0);
  } finally { f.close(); }
});
}

it('restores referenced discussion through a real scoped tool without exposing reviews to independent reviewers', async () => {
  class DiscussionProvider extends CollaborationProvider {
    read = false;
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      const s: any = collaborationState(request);
      if (s?.actor?.startsWith('review_')) assert.ok(!request.tools?.some(t => t.name === 'read_review_discussion'));
      if (s?.actor === 'central_revision' && !this.read) {
        const entry = s.authorReviewDiscussion.find((item: any) => item.contentAvailableVia === 'read_review_discussion');
        assert.ok(entry, 'older assistant report must be indexed, not repeated');
        this.read = true;
        yield { type: 'tool_call_delta', index: 0, id: 'read-prior-discussion', name: 'read_review_discussion', argumentsDelta: JSON.stringify({ sequence: entry.sequence }) };
        yield { type: 'completed', finishReason: 'tool_calls' }; return;
      }
      if (s?.actor === 'central_revision' && this.read) {
        const result = request.messages.find(m => m.role === 'tool' && m.name === 'read_review_discussion');
        assert.ok(result);
        const envelope = JSON.parse(result.content);
        assert.equal(envelope.ok, true);
        assert.equal(envelope.result.item.content, '我们先讨论当前这一条，不交接下一位。');
        assert.equal(envelope.result.instructionAuthority, 'none');
      }
      yield* super.providerStream(request);
    }
  }
  const provider = new DiscussionProvider(); const f = setup(provider);
  try {
    for (let i = 0; i < 3; i++) {
      assert.equal((await f.app.startAuthorTurn({ projectId: 'p', sessionId: 'discussion', model: 'mock', parameters: {},
        userInstruction: `这次只讨论第${i + 1}段，不修改正文。` }).result).ok, true);
    }
    const result = await f.app.runDraft({ ...f.input, sessionId: 'discussion', expectedProjectRevision: f.storage.inspectProject('p')!.revision });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(provider.read, true);
  } finally { f.close(); }
});

it('omits only an exact generated brief echo and keeps additional author instructions', async () => {
  for (const suffix of ['', '\n但请保留第二段，不改我的结论。']) {
    const provider = new CollaborationProvider(); const f = setup(provider, 'co_creation');
    try {
      const summary = getConversationIntakeState(f.storage, 'p').summary;
      const instruction = `按刚才确认的方向继续：${summary}${suffix}`;
      const run = await f.app.runDraft({ ...f.input, userInstruction: instruction });
      const request = provider.requests.find(r => collaborationState(r)?.actor === 'research')!;
      const text = request.messages.find(m => m.role === 'user')!.content;
      if (suffix) assert.ok(text.includes(summary + suffix), 'never trim substantive user edits by a prefix match');
      else assert.ok(!text.includes(summary), 'brief is already supplied in the canonical prompt');
      assert.match(text, /主题：安静/);
      assert.match(text, /约 800 字符/);
      await f.app.resumeDraft(withCheckpointIntent(f.storage, { ...f.input, runId: run.runId, sessionId: run.sessionId,
        operationId: 'after-brief', decision: 'resume', userInstruction: '继续',
        expectedProjectRevision: f.storage.inspectProject('p')!.revision })).result;
      const outline = provider.requests.find(r => collaborationState(r)?.actor === 'outline')!;
      const authorInput = JSON.parse(outline.messages[1]!.content.split('COLLABORATION_STATE=').at(-1)!);
      assert.equal(authorInput.authorReplies.includes(instruction), Boolean(suffix),
        'starting from a saved checkpoint must not reintroduce an automatic brief as an author reply');
    } finally { f.close(); }
  }
});

it('checks original author words without inheriting research scaffolding or intake-generated constraints', async () => {
  const ledger = compactResearch();
  ledger.claims = ledger.claims.slice(0, 1);
  const plan = editorialPlanFixture(['E001']);
  plan.angles[0]!.angle = 'RESEARCH_SCAFFOLD_SENTINEL';
  const provider = new CompactResearchProvider({ ...ledger, editorialPlan: plan });
  const f = setup(provider, 'co_creation', 1, 'quick', '作者原话：比较两个人物的区别。');
  try {
    const before = f.storage.inspectProject('p')!;
    const brief = f.storage.getWritingBriefVersion(before.currentBriefVersionId!)!.brief;
    assert.ok(f.app.saveWritingBrief({ projectId: 'p', operationId: 'generated-brief', expectedProjectRevision: before.revision,
      baseVersionId: before.currentBriefVersionId, actor: { kind: 'user', id: 'conversation-user' },
       brief: { ...brief, topic: '比较两个人物的区别。', constraints: ['INTAKE_SCAFFOLD_SENTINEL'] } }).ok);
    const project = f.storage.inspectProject('p')!;
    await f.app.runDraft({ ...f.input, expectedProjectRevision: project.revision, expectedBriefVersionId: project.currentBriefVersionId! });
    const request = provider.requests.find(r => collaborationState(r)?.actor === 'outline')!;
    assert.match(request.messages[1]!.content, /作者原话：比较两个人物的区别/u);
    assert.doesNotMatch(request.messages[1]!.content, /RESEARCH_SCAFFOLD_SENTINEL|INTAKE_SCAFFOLD_SENTINEL|taskInstruction/u);
    assert.deepEqual((collaborationState(request) as any).artifacts, [], 'selection reads original passages without the earlier analyst conclusions');
    assert.equal((collaborationState(request) as any).directionToAssess, '比较两个人物的区别。');
    assert.equal(request.tools?.some(t => t.name === 'submit_writing_stage') ?? false, false, 'submit the complete assessment through the JSON text channel');
    assert.ok((collaborationState(request) as any).materials.some((m: any) => m.content === '作者原话：比较两个人物的区别。'), 'complete short author material is already supplied');
    const schema = (collaborationState(request) as any).outlineOutputSchema;
    assert.deepEqual(schema.required, ['content', 'prewriting']);
    const plan = schema.properties.prewriting.properties.narrativePlan.properties;
    assert.match(plan.analysisSections.description, /末两节.*同一件事.*合成一节/u);
    assert.match(plan.ending.properties.focus.description, /末节.*不再安排总结/u);
    assert.ok(!schema.properties.prewriting.required.includes('premises'), 'new writing trials do not need a duplicate premise audit');
  } finally { f.close(); }
});

it('scales outline and research guidance to the article without imposing a truncating save limit', async () => {
  const provider=new CollaborationProvider(); const f=setup(provider,'co_creation');
  try {
    await f.app.runDraft(f.input);
    const outline=provider.requests.find(r=>collaborationState(r)?.actor==='outline')!;
    const research=provider.requests.find(r=>collaborationState(r)?.actor==='research')!;
    assert.match(research.messages[0]!.content,/只入账对当前写作有用的材料.*能解释原因、呈现差异或限制结论/u);
    const state=JSON.parse(outline.messages[1]!.content.split('\nCOLLABORATION_STATE=')[1]!);
    assert.equal(state.outputGuidance.articleTargetCharacters,800);
    assert.ok(state.outputGuidance.outlineTargetCharacters<=800);
    assert.match(outline.messages[0]!.content,/原文书签/);
    assert.ok(state.outlineOutputSchema.properties.prewriting.properties.readingRoute,
      'the existing outline call selects passages without prewriting the article');
    assert.equal(state.outlineOutputSchema.properties.prewriting.properties.readerValue, undefined);
  } finally {f.close();}
});

it('keeps prewritten answers, trial and section instructions out of writer inputs without changing selected evidence', async () => {
  const trial = 'TRIAL_PROSE_SENTINEL：这段预写正文不再交给主笔。';
  class ReadOutline extends CompactResearchProvider {
    readRequested = false;
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      const state = collaborationState(request);
      if (state?.actor === 'outline') {
        this.requests.push(structuredClone(request));
        yield* publicStageFixtureEvents(request, 'submit_writing_stage', { stage: 'outline', content: '试稿完成。', prewriting: {
          decision: 'ready', promise: '继续作者的原题。', readerPayoff: 'PREWRITTEN_PAYOFF_SENTINEL', premises: [],
          sections: [{ heading: 'SECTION_HEADING_SENTINEL', readerGain: 'SECTION_GAIN_SENTINEL', evidenceIds: ['E002'] }],
          reason: '材料充分。', queries: [], questions: [],
          readerValue: { status: 'substantive', question: '作者如何选择？', discovery: 'PREWRITTEN_DISCOVERY_SENTINEL',
            development: trial, approaches: ['另一个试写方向。', trial], evidenceIds: [] },
        } })!;
        return;
      }
      if (state?.actor === 'draft' && !this.readRequested) {
        this.requests.push(structuredClone(request)); this.readRequested = true;
        assert.ok(request.tools?.some(t => t.name === 'read_artifact_version'));
        yield { type: 'tool_call_delta', index: 0, id: 'read-preview-outline', name: 'read_artifact_version',
          argumentsDelta: JSON.stringify({ versionId: state.artifacts!.find(a => a.kind === 'outline')!.id }) };
        yield { type: 'completed', finishReason: 'tool_calls' }; return;
      }
      yield* super.providerStream(request);
    }
  }
  const ledger = compactResearch(); ledger.claims = ledger.claims.slice(0, 3);
  const provider = new ReadOutline(ledger), f = setup(provider);
  try {
    assert.equal((await f.app.runDraft(f.input)).ok, true);
    const requests = provider.requests.filter(r => collaborationState(r)?.actor === 'draft');
    assert.ok(requests.length >= 2, 'check both initial context and the tool continuation');
    for (const request of requests) {
      assert.doesNotMatch(JSON.stringify(request.messages), /TRIAL_PROSE_SENTINEL|另一个试写方向|SECTION_HEADING_SENTINEL|SECTION_GAIN_SENTINEL|PREWRITTEN_PAYOFF_SENTINEL|PREWRITTEN_DISCOVERY_SENTINEL/u);
      const state: any = collaborationState(request);
      assert.equal(state.writingPlan.sections, undefined);
      assert.equal(state.writingPlan.readerPayoff, undefined);
      assert.equal(state.writingPlan.readerValue.discovery, undefined);
      assert.equal(state.writingPlan.promise, '继续作者的原题。');
      assert.equal(state.writingPlan.readerValue.question, '作者如何选择？');
      const evidence = state.artifacts.find((a: any) => a.kind === 'evidence').content;
      const idIndex = evidence.claimFields.indexOf('evidence_id');
      assert.deepEqual(evidence.claimRows.map((r: any[]) => r[idIndex]), ['E002'],
        'the evidence used only by a hidden section stays selected, and unselected rows stay omitted');
    }
    const read = requests.at(-1)!.messages.find(m => m.role === 'tool' && m.name === 'read_artifact_version')!;
    assert.equal(JSON.parse(read.content).result.requestProjection, 'outline_plan_omitted');
    assert.equal(JSON.parse(read.content).result.content, '');
    assert.ok(f.storage.listArtifactVersions('p', 'outline', 'main').some(v =>
      v.content.includes(trial) && v.content.includes('SECTION_HEADING_SENTINEL') && v.content.includes('SECTION_GAIN_SENTINEL')),
      'the public preview and section instructions are preserved in storage');
    assert.ok(f.storage.listArtifactVersions('p', 'report', 'prewriting-assessment').some(v =>
      v.content.includes('PREWRITTEN_PAYOFF_SENTINEL') && v.content.includes('PREWRITTEN_DISCOVERY_SENTINEL')),
      'the saved assessment is preserved; only writer inputs change');
  } finally { f.close(); }
});

it('delivers anti-filler guidance through real stage requests while retaining explicit author constraints', async () => {
  const provider = new CollaborationProvider(), f = setup(provider, 'autonomous', 1, 'deep',
    '别为你干的蠢事赋予意义。人喜欢找理由求自洽，反复想却迈不出一步。我看见了，我还在里面。');
  try {
    const briefId = f.storage.inspectProject('p')!.currentBriefVersionId!;
    const brief = f.storage.getWritingBriefVersion(briefId)!.brief;
    const constraints = ['作者明确要求：不写操作步骤，不虚构亲历，也不强行给积极结尾。'];
    assert.equal(f.app.saveWritingBrief({ operationId: 'short-essay-direction', projectId: 'p',
      expectedProjectRevision: f.storage.inspectProject('p')!.revision, baseVersionId: briefId,
      actor: { kind: 'user', id: 'u' }, brief: { ...brief, lengthTarget: { targetCharacters: 2500 }, constraints } }).ok, true);
    const project = f.storage.inspectProject('p')!;
    const result = await f.app.runDraft({ ...f.input, expectedProjectRevision: project.revision,
      expectedBriefVersionId: project.currentBriefVersionId! });
    assert.equal(result.ok, true, JSON.stringify(result));
    for (const actor of ['director', 'draft', 'central_revision']) {
      const request = provider.requests.find(r => collaborationState(r)?.actor === actor)!;
      if (actor === 'director') assert.match(request.messages[0]!.content, /不得为了.*字数.*扩写/u, actor);
      assert.match(request.messages.find(m => m.role === 'user')!.content, /不写操作步骤.*不虚构亲历/u, actor);
    }
    assert.match(provider.requests.find(r => collaborationState(r)?.actor === 'review_editor')!.messages[0]!.content,
      /不代主笔规定句式、段数或编造情节.*换掉了哪个人群或处境/su);
    assert.match(provider.requests.find(r => collaborationState(r)?.actor === 'review_publish')!.messages[0]!.content,
      /明确矛盾、读不通的句子和有实质影响的归属混淆.*不要求主笔在正文补免责/su);
    const outline = provider.requests.find(r => collaborationState(r)?.actor === 'outline')!;
    assert.match(outline.messages[0]!.content, /主问题也写到这个冲突.*核对首尾谈的是谁/u);
    const draft = provider.requests.find(r => collaborationState(r)?.actor === 'draft')!;
    const draftState = JSON.parse(draft.messages.find(m => m.role === 'user')!.content.split('\nCOLLABORATION_STATE=')[1]!);
    assert.equal(draftState.writingPlan.readerValue.development, undefined, 'the writer receives the direction without prewritten prose');
    assert.equal(draftState.writingPlan.readerValue.approaches, undefined, 'rejected openings do not become competing instructions');
    // This is a delivery/contract check, not a claim that a scripted provider writes better prose.
    const bodies = f.storage.listArtifactVersions('p', 'body', 'main');
    assert.equal(bodies.length, 3);
    assert.ok(bodies.every(body => typeof body.content === 'string' && body.content.length < 2500));
    assert.deepEqual(f.storage.getWritingBriefVersion(project.currentBriefVersionId!)!.brief.constraints, constraints);
  } finally { f.close(); }
});

it('keeps the author checkpoints through the reader trial, including after restart', async () => {
  const provider = new CollaborationProvider();
  const f = setup(provider, 'co_creation', 0, 'deep');
  try {
    const first = await f.app.runDraft(f.input);
    const stages = ['outline', 'draft', 'review_editor', 'review_publish', 'review_reader', 'central_revision', 'language_review'];
    for (let index = 0; index < stages.length; index++) {
      if (index > 0) {
        const restarted = new WritingApplicationService({ storage: f.storage, provider });
        await restarted.resumeDraft(withCheckpointIntent(f.storage, { ...f.input, runId: first.runId, operationId: `stepwise-${index}`,
          decision: 'resume', userInstruction: 'ok', expectedProjectRevision: f.storage.inspectProject('p')!.revision })).result;
      }
      const wait = f.storage.listRunEvents(first.runId).filter(e => e.type === 'run.waiting_user').at(-1);
      assert.equal(wait?.payload.stage, stages[index]);
      assert.equal(f.storage.getRun(first.runId)?.stopReason, 'CO_CREATION_CHECKPOINT');
      const next = stages[index + 1] ?? 'fact_check';
      assert.equal(f.storage.listArtifactVersions('p', 'report', `workflow:${first.runId}:${next}`).length, 0,
        `must not execute ${next} before the current expert is accepted`);
      if (stages[index]!.startsWith('review_')) {
        assert.throws(() => f.app.resumeDraft({ ...f.input, runId: first.runId, operationId: `not-confirmed-${index}`,
          decision: 'resume', userInstruction: '我不同意第二条，先解释一下', expectedProjectRevision: f.storage.inspectProject('p')!.revision }),
          /CHECKPOINT_DECISION_REQUIRED|checkpoint/i);
        assert.equal(f.storage.getRun(first.runId)?.status, 'waiting_user');
      }
    }
  } finally { f.close(); }
});

it('treats a short affirmative outline reply as confirmation, not a rework request', async () => {
  const provider = new CollaborationProvider();
  const f = setup(provider, 'co_creation');
  try {
    const first = await f.app.runDraft(f.input);
    const outlineWait = f.storage.listRunEvents(first.runId).filter(e => e.type === 'run.waiting_user').at(-1);
    assert.equal(outlineWait?.payload.stage, 'outline');
    await f.app.resumeDraft(withCheckpointIntent(f.storage, { ...f.input, runId: first.runId, operationId: 'confirm-outline-naturally',
      decision: 'resume', userInstruction: '方向可以', expectedProjectRevision: f.storage.inspectProject('p')!.revision })).result;
    assert.equal(f.storage.listArtifactVersions('p', 'outline', 'main').length, 1,
      '短确认语（"方向可以"）不得触发提纲返工重写');
    const nextWait = f.storage.listRunEvents(first.runId).filter(e => e.type === 'run.waiting_user').at(-1);
    assert.equal(nextWait?.payload.stage, 'draft', '确认提纲后应进入初稿确认点');
  } finally { f.close(); }
});

for (const phrase of ['认同', '认可；', '我觉得你说的这些都挺对的，往下做吧']) it(`continuing after reader trial through the real bridge resumes the same saved workflow: ${phrase}`, async () => {
  const provider = new CollaborationProvider();
  const f = setup(provider, 'co_creation');
  const bridge = createApplicationBridge({ service: f.app, workspaceId: 'semantic-reader', model: { model: 'mock', parameters: {}, providerLabel: 'mock', credentialReference: 'test' } });
  try {
    const first = await f.app.runDraft(f.input);
    for (let n = 0; n < 4; n++) await f.app.resumeDraft(withCheckpointIntent(f.storage, { ...f.input, runId: first.runId,
      operationId: `semantic-prep-${n}`, decision: 'resume', userInstruction: '继续', expectedProjectRevision: f.storage.inspectProject('p')!.revision })).result;
    assert.equal(f.storage.listRunEvents(first.runId).filter(e => e.type === 'run.waiting_user').at(-1)?.payload.stage, 'review_reader');
    const savedReview = f.storage.listArtifactVersions('p', 'report', `workflow:${first.runId}:review_reader`).map(v => v.id);
    await bridge.selectSession('p', first.sessionId);
    const turn = await bridge.sendMessage(phrase);
    const deadline = Date.now() + 10000;
    while (!f.storage.listArtifactVersions('p', 'report', `workflow:${first.runId}:central_revision`).length || f.storage.getRun(first.runId)?.status === 'running') {
      assert.ok(Date.now() < deadline, JSON.stringify(f.storage.listRunEvents(turn.runId).slice(-3)));
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(f.storage.getRun(turn.runId)?.status, 'completed');
    assert.deepEqual(f.storage.listArtifactVersions('p', 'report', `workflow:${first.runId}:review_reader`).map(v => v.id), savedReview, 'accepted review must not be replayed');
    assert.equal(f.storage.listRunEvents(first.runId).filter(e => e.type === 'run.resumed').at(-1)?.payload.displayInstruction, phrase);
    const report = JSON.parse(f.storage.listArtifactVersions('p', 'report', `author-turn:${turn.runId}`)[0]!.content);
    assert.equal(report.requestedAction, 'resume_checkpoint');
    assert.doesNotMatch(report.reply, /明确认可后|这样调整可以吗/);
  } finally { bridge.dispose(); f.close(); }
});

for (const phrase of ['不同意', '还没确认', '认可第一点，但第二点为什么要改？', '先别交给下一位，解释一下']) it(`semantic objections never advance or rewrite a pending stage: ${phrase}`, async () => {
  const f = setup(new CollaborationProvider(), 'co_creation');
  const bridge = createApplicationBridge({ service: f.app, workspaceId: 'semantic-objection', model: { model: 'mock', parameters: {}, providerLabel: 'mock', credentialReference: 'test' } });
  try {
    const first = await f.app.runDraft(f.input);
    const before = f.storage.listRunEvents(first.runId).length;
    await bridge.selectSession('p', first.sessionId);
    const turn = await bridge.sendMessage(phrase);
    const deadline = Date.now() + 5000;
    while (f.storage.getRun(turn.runId)?.status === 'running') {
      assert.ok(Date.now() < deadline); await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.equal(f.storage.getRun(turn.runId)?.status, 'completed');
    assert.equal(f.storage.listRunEvents(first.runId).length, before);
    assert.equal(f.storage.inspectProject('p')!.latestBodyVersionId, null);
  } finally { bridge.dispose(); f.close(); }
});

it('does not accept a receipt after its checkpoint or body changes', async () => {
  const f = setup(new CollaborationProvider(), 'co_creation');
  try {
    const first = await f.app.runDraft(f.input);
    const approved = withCheckpointIntent(f.storage, { ...f.input, runId: first.runId, operationId: 'stale-intent', decision: 'resume', userInstruction: '继续', expectedProjectRevision: f.storage.inspectProject('p')!.revision });
    f.storage.resumeRun({ projectId: 'p', runId: first.runId, operationId: 'change-question', decision: 'resume' });
    f.storage.pauseRun({ projectId: 'p', runId: first.runId, operationId: 'new-question', reason: 'CO_CREATION_CHECKPOINT', payload: { stage: 'outline', nextStage: 'draft' } });
    assert.throws(() => f.app.resumeDraft(approved), /checkpoint/i);
    assert.equal(f.storage.getRun(first.runId)?.status, 'waiting_user');
  } finally { f.close(); }
});

it('does not accept a checkpoint receipt after the bound body version changes', async () => {
  const f = setup(new CollaborationProvider(), 'co_creation');
  try {
    const first = await f.app.runDraft(f.input);
    const approved = withCheckpointIntent(f.storage, { ...f.input, runId: first.runId, operationId: 'body-bound-intent', decision: 'resume', userInstruction: '继续' });
    const project = f.storage.inspectProject('p')!;
    const changed = f.storage.commitArtifactVersion({ projectId: 'p', operationId: 'external-body-change', expectedProjectRevision: project.revision,
      kind: 'body', logicalKey: 'main', baseVersionId: project.latestBodyVersionId, content: '# 外部修改\n\n回执之后正文已变化。', reason: 'user edit', actor: { kind: 'user', id: 'u' } });
    assert.equal(changed.ok, true, JSON.stringify(changed));
    assert.throws(() => f.app.resumeDraft({ ...approved, operationId: 'resume-stale-body', expectedProjectRevision: f.storage.inspectProject('p')!.revision }), /checkpoint/i);
    assert.equal(f.storage.getRun(first.runId)?.status, 'waiting_user');
  } finally { f.close(); }
});

it('keeps a version-bound approval valid after an unrelated completed message in the same conversation', async () => {
  const f = setup(new CollaborationProvider(), 'co_creation');
  try {
    const first = await f.app.runDraft(f.input);
    const approved = withCheckpointIntent(f.storage, { ...f.input, runId: first.runId, operationId: 'old-approval', decision: 'resume', userInstruction: '继续' });
    f.storage.startRun({ projectId: 'p', sessionId: first.sessionId, runId: 'later-note', planVersion: 'test', displayInstruction: '记下：稍后检查语气' });
    f.storage.finishRun({ projectId: 'p', runId: 'later-note', operationId: 'later-note-saved', status: 'completed', stopReason: null });
    const resumed = await f.app.resumeDraft({ ...approved, operationId: 'resume-after-note', expectedProjectRevision: f.storage.inspectProject('p')!.revision }).result;
    assert.equal(resumed.ok, false, JSON.stringify(resumed));
    assert.equal(resumed.ok ? null : resumed.error.code, 'USER_CONFIRMATION_REQUIRED');
  } finally { f.close(); }
});

it('cannot reuse one approval receipt to advance a second checkpoint', async () => {
  const f = setup(new CollaborationProvider(), 'co_creation');
  try {
    const first = await f.app.runDraft(f.input);
    const approved = withCheckpointIntent(f.storage, { ...f.input, runId: first.runId, operationId: 'single-use-approval', decision: 'resume', userInstruction: '继续' });
    const resumed = await f.app.resumeDraft({ ...approved, operationId: 'first-use', expectedProjectRevision: f.storage.inspectProject('p')!.revision }).result;
    assert.equal(resumed.ok, false, JSON.stringify(resumed));
    assert.equal(resumed.ok ? null : resumed.error.code, 'USER_CONFIRMATION_REQUIRED');
    assert.equal(f.storage.getRun(first.runId)?.stopReason, 'CO_CREATION_CHECKPOINT');
    assert.throws(() => f.app.resumeDraft({ ...approved, operationId: 'second-use', expectedProjectRevision: f.storage.inspectProject('p')!.revision }), /checkpoint/i);
  } finally { f.close(); }
});

it('retires resume-time read instructions when later stages replace their input versions', async () => {
  class PauseBeforeRevision extends CollaborationProvider {
    paused = false;
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      const state = collaborationState(request);
      if (!this.paused && state?.actor === 'director' && state.nextStage === 'central_revision') {
        this.paused = true;
        yield { type: 'tool_call_delta', index: 0, id: 'pause-before-revision', name: 'assess_writing_readiness', argumentsDelta: JSON.stringify({ status: 'needs_input', reason: '请确认集中修订范围', questions: ['是否按这些意见修订？'] }) };
        yield { type: 'completed', finishReason: 'tool_calls' }; return;
      }
      yield* super.providerStream(request);
    }
  }
  const provider = new PauseBeforeRevision(), f = setup(provider);
  try {
    const first = await f.app.runDraft(f.input);
    assert.equal(f.storage.getRun(first.runId)?.status, 'waiting_user');
    const oldBody = f.storage.inspectProject('p')!.latestBodyVersionId!;
    await f.app.resumeDraft({ ...f.input, expectedProjectRevision: f.storage.inspectProject('p')!.revision, runId: first.runId, operationId: 'resume-version-scope', decision: 'resume', userInstruction: '按审校意见继续修订' }).result;
    const late = provider.requests.filter(r => { const s = collaborationState(r); return s?.actor === 'director' && s.nextStage === 'fact_check'; });
    assert.ok(late.length);
    for (const request of late) {
      assert.equal(JSON.stringify(request.messages).includes(oldBody), false, 'the old body must not be advertised to an actor forbidden to read it');
      assert.equal(JSON.stringify(request.messages).includes('恢复必读上下文'), false, 'read obligations must follow current stage inputs, not the frozen resume snapshot');
    }
  } finally { f.close(); }
});

for (const checkpointIndex of [0, 1, 2, 3, 4, 5, 6]) it(`recovers a missing checkpoint before any next request (checkpoint ${checkpointIndex})`, async () => {
  const provider = new CollaborationProvider(), f = setup(provider, 'co_creation', 0, 'deep');
  try {
    const first = await f.app.runDraft(f.input);
    for (let n = 0; n < checkpointIndex; n++) await f.app.resumeDraft(withCheckpointIntent(f.storage, {
      ...f.input, runId: first.runId, operationId: `crash-prep-${n}`, decision: 'resume', userInstruction: '可以',
      expectedProjectRevision: f.storage.inspectProject('p')!.revision,
    })).result;
    const readEvents = f.storage.listRunEvents.bind(f.storage);
    const missing = readEvents(first.runId).findLast(e => e.type === 'run.waiting_user')!;
    assert.equal(missing.payload.stopReason, 'CO_CREATION_CHECKPOINT');
    f.storage.listRunEvents = id => readEvents(id).filter(e => e.id !== missing.id);
    f.storage.resumeRun({ projectId: 'p', runId: first.runId, operationId: 'simulate-crash-window', decision: 'resume' });
    f.storage.recoverProjectRuns('p');
    const before = provider.requests.length;
    const result = await f.app.resumeDraft({ ...f.input, runId: first.runId, operationId: 'recover-crash', decision: 'resume',
      expectedProjectRevision: f.storage.inspectProject('p')!.revision }).result;
    assert.equal(f.storage.getRun(first.runId)?.stopReason, 'CO_CREATION_CHECKPOINT', JSON.stringify(result));
    assert.equal(readEvents(first.runId).findLast(e => e.type === 'run.waiting_user')?.payload.stage, missing.payload.stage);
    assert.equal(provider.requests.length, before, 'repair persisted waiting state without another model call');
  } finally { f.close(); }
});

it('recovers a legacy missing language checkpoint without rerunning saved experts or starting fact check', async () => {
  const provider = new CollaborationProvider(), f = setup(provider, 'co_creation');
  try {
    const first = await f.app.runDraft(f.input);
    for (let n = 0; n < 6; n++) await f.app.resumeDraft(withCheckpointIntent(f.storage, {
      ...f.input, runId: first.runId, operationId: `legacy-prep-${n}`, decision: 'resume', userInstruction: '可以',
      expectedProjectRevision: f.storage.inspectProject('p')!.revision,
    })).result;
    const events = f.storage.listRunEvents.bind(f.storage);
    const missing = events(first.runId).findLast(e => e.type === 'run.waiting_user')!;
    assert.equal(missing.payload.stage, 'language_review');
    // Emulate rc54: the language result exists, but no corresponding wait event.
    f.storage.listRunEvents = id => events(id).filter(e => e.id !== missing.id);
    f.storage.resumeRun({ projectId: 'p', runId: first.runId, operationId: 'legacy-resume', decision: 'resume' });
    f.storage.pauseRun({ projectId: 'p', runId: first.runId, operationId: 'legacy-failure', reason: 'TOOL_FAILURE_LOOP', payload: { tool: 'read_artifact_version', validationCode: 'TOOL_PERMISSION_DENIED' } });
    const bodies = f.storage.listArtifactVersions('p', 'body', 'main').map(v => v.id);
    const result = await f.app.resumeDraft({ ...f.input, runId: first.runId, operationId: 'legacy-retry', decision: 'resume',
      expectedProjectRevision: f.storage.inspectProject('p')!.revision }).result;
    assert.equal(f.storage.getRun(first.runId)?.stopReason, 'CO_CREATION_CHECKPOINT', JSON.stringify(result));
    assert.equal(f.storage.listRunEvents(first.runId).findLast(e => e.type === 'run.waiting_user')?.payload.stage, 'language_review');
    assert.deepEqual(f.storage.listArtifactVersions('p', 'body', 'main').map(v => v.id), bodies);
    assert.equal(getPublicationCandidates(f.storage, 'p'), null);
  } finally { f.close(); }
});

it('carries saved work but never treats cancellation as checkpoint approval', async () => {
  const provider = new CollaborationProvider();
  const f = setup(provider, 'co_creation');
  try {
    const first = await f.app.runDraft(f.input);
    const firstRun = f.storage.getRun(first.runId)!;
    assert.equal(firstRun.stopReason, 'CO_CREATION_CHECKPOINT');
    const before = provider.requests.length;
    // Simulate the user abandoning the interrupted pipeline (e.g. after a bug loop).
    f.app.cancelDraft({ projectId: 'p', runId: first.runId, operationId: 'abandon', reason: 'user_stop' });

    const second = await f.app.runDraft({ ...f.input, expectedProjectRevision: f.storage.inspectProject('p')!.revision, sessionId: firstRun.sessionId, userInstruction: '继续' });
    // Carried markers belong to the new run and reference the same stage outputs.
    const carriedOutline = f.storage.listArtifactVersions('p', 'report', `workflow:${second.runId}:outline`).at(-1);
    const sourceOutline = f.storage.listArtifactVersions('p', 'report', `workflow:${first.runId}:outline`).at(-1);
    assert.ok(carriedOutline && sourceOutline);
    assert.equal(JSON.parse(carriedOutline.content).artifactVersionId, JSON.parse(sourceOutline.content).artifactVersionId);
    assert.equal(carriedOutline.actor.kind === 'agent' && carriedOutline.actor.runId, second.runId);
    // Restore the outstanding decision without spending another model request.
    const continuationStates = provider.requests.slice(before).map(request => collaborationState(request)).filter(state => state !== null);
    assert.equal(continuationStates.length, 0);
    assert.equal(f.storage.getRun(second.runId)?.stopReason, 'CO_CREATION_CHECKPOINT');
    assert.equal(continuationStates.filter(state => state.stage === 'outline').length, 0);
    assert.equal(continuationStates.some(state => state.stage === 'draft'), false);
    // fact_check is never carried: it stays with the project-level gate.
    assert.equal(f.storage.listArtifactVersions('p', 'report', `workflow:${second.runId}:fact_check`).length, 0);
  } finally { f.close(); }
});

it('does not carry stages from a completed run or into another session', async () => {
  const provider = new CollaborationProvider();
  const f = setup(provider, 'autonomous');
  try {
    const first = await f.app.runDraft(f.input);
    assert.equal(f.storage.getRun(first.runId)?.status, 'completed');
    const sessionId = f.storage.getRun(first.runId)!.sessionId;

    const sameSession = await f.app.runDraft({ ...f.input, expectedProjectRevision: f.storage.inspectProject('p')!.revision, sessionId, userInstruction: '再写一篇' });
    const sameSessionStates = provider.requests.map(request => collaborationState(request)).filter(state => state !== null);
    const sameSessionStart = sameSessionStates.findLast(state => state.actor === 'director' && state.completedStages.length === 0);
    assert.ok(sameSessionStart, 'a completed run never carries: the next run starts empty');
    assert.equal(sameSessionStart!.nextStage, 'research');

    const otherSession = await f.app.runDraft({ ...f.input, expectedProjectRevision: f.storage.inspectProject('p')!.revision, userInstruction: '换一个话题' });
    assert.equal(f.storage.listArtifactVersions('p', 'report', `workflow:${otherSession.runId}:research`).length >= 0, true);
    const otherRunMarkers = f.storage.listArtifactVersions('p', 'report', `workflow:${otherSession.runId}:outline`);
    assert.ok(otherRunMarkers.length > 0, 'the new session runs its own pipeline');
    assert.equal(otherRunMarkers.every(marker => marker.actor.kind === 'agent' && marker.actor.runId === otherSession.runId), true);
  } finally { f.close(); }
});

it('saves the approved outline verbatim in one request without streaming its internal assessment', async () => {
  const parts = ['# 安静的提纲\n\n', '一、窗边的观察。\n\n', '二、收回目光，留一点余味。'];
  let inspect = () => {};
  class TextOutline extends CollaborationProvider {
    outlineRequests = 0;
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      if (collaborationState(request)?.stage !== 'outline') { yield* super.providerStream(request); return; }
      this.requests.push(request); this.outlineRequests++;
      const response = publicStageFixtureEvents(request, 'submit_writing_stage', { stage: 'outline', content: parts.join('') })![0]!;
      assert.equal(response.type, 'text_delta');
      if (response.type !== 'text_delta') return;
      const output = response.delta;
      const midpoint = Math.floor(output.length / 2);
      for (const delta of [output.slice(0, midpoint), output.slice(midpoint)]) { yield { type: 'text_delta', delta }; inspect(); }
      yield { type: 'completed', finishReason: 'stop' };
    }
  }
  const provider = new TextOutline(); const f = setup(provider, 'co_creation');
  const samples: string[] = [];
  inspect = () => {
    const run = f.storage.listRuns('p')[0]!;
    const preview = f.app.getLiveReply('p', run.sessionId, run.id);
    assert.equal(preview, null);
    samples.push('hidden');
    assert.equal(f.storage.listArtifactVersions('p', 'outline', 'main').length, 0);
  };
  try {
    const result = await f.app.runDraft(f.input);
    assert.equal(f.storage.getRun(result.runId)?.stopReason, 'CO_CREATION_CHECKPOINT');
    assert.equal(provider.outlineRequests, 1);
    const request = provider.requests.find(r => collaborationState(r)?.stage === 'outline')!;
    assert.equal(request.parameters.toolChoice, 'none');
    assert.deepEqual(request.tools ?? [], []);
    assert.deepEqual(samples, ['hidden', 'hidden']);
    assert.equal(f.storage.listArtifactVersions('p', 'outline', 'main')[0]?.content, parts.join(''));
    assert.equal(f.storage.listArtifactVersions('p', 'body', 'main').length, 0);
    const save = f.storage.listRunEvents(result.runId).find(e => e.type === 'tool.requested' && e.payload.actor === 'outline');
    assert.equal(save?.payload.origin, 'harness_text_output');
  } finally { f.close(); }
});

it('does not confuse a short first-person article with a generation status message', async () => {
  class PersonalText extends CollaborationProvider {
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      const stage = collaborationState(request)?.stage ?? '';
      if (['draft', 'central_revision', 'language_review'].includes(stage)) {
        yield* publicStageFixtureEvents(request, 'submit_writing_stage', { stage, content: '我会把散乱的日子整理好。' })!;
        return;
      }
      yield* super.providerStream(request);
    }
  }
  const f = setup(new PersonalText());
  try { assert.equal((await f.app.runDraft(f.input)).ok, true); } finally { f.close(); }
});

it('returns every reading-first caveat to the writer and saves only the corrected draft', async () => {
  const stop = new AbortController();
  class CorrectedDraft extends CollaborationProvider {
    draftRequests: ModelRequest[] = [];
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      const state = collaborationState(request);
      if (state?.stage === 'outline') {
        yield* publicStageFixtureEvents(request, 'submit_writing_stage', { stage: 'outline', content: '# 安静\n\n保留具体动作。', prewriting: {
          decision: 'ready', promise: '安静', readerPayoff: '理解作者的选择。',
          premises: [{ claim: '作者表达自己的感受。', basis: 'author', evidenceIds: [], explanation: '作者已提供个人表达。' }],
          sections: [{ heading: '# 安静', readerGain: '展开具体动作。', evidenceIds: [] }], reason: '个人表达材料充分。', queries: [], questions: [],
          readerValue: { status: 'substantive', question: '作者看到了什么？', discovery: '动作呈现了作者的选择。',
            development: '保留动作及其直接后果。', evidenceIds: [] },
          readingRoute: { question: '作者如何行动？', moments: [] },
        } })!;
        return;
      }
      if (state?.stage === 'draft') {
        this.draftRequests.push(structuredClone(request));
        const content = this.draftRequests.length === 1
          ? '# 安静\n\n不能因此认定他纳妾就是为了执行一套生育计划。\n\n不能把后辈遭遇的每一处困难都算作他个人选择的结果。'
          : '# 安静\n\n他放下杯子，转身走出房间。';
        yield* publicStageFixtureEvents(request, 'submit_writing_stage', { stage: 'draft', content })!;
        return;
      }
      if (state?.actor === 'review_editor') { stop.abort(); return; }
      yield* super.providerStream(request);
    }
  }
  const provider = new CorrectedDraft(); const f = setup(provider);
  try {
    const result = await f.app.runDraft({ ...f.input, signal: stop.signal });
    assert.equal(f.storage.getRun(result.runId)?.status, 'cancelled', 'stop after the corrected draft reaches the next stage');
    assert.equal(provider.draftRequests.length, 2);
    const correction = provider.draftRequests[1]!.messages.filter(message => message.role === 'user').at(-1)!.content;
    assert.match(correction, /BODY_STAGE_CONTAINS_EDITORIAL_CAVEATS/u);
    assert.match(correction, /不能因此认定/u);
    assert.match(correction, /算作/u);
    assert.match(correction, /repairNeighborhoods/u);
    assert.match(correction, /首次介绍/u);
    const bodies = f.storage.listArtifactVersions('p', 'body', 'main');
    assert.equal(bodies.length, 1);
    assert.doesNotMatch(bodies[0]!.content, /不能因此认定|后辈遭遇.*算作/u);
    assert.match(bodies[0]!.content, /放下杯子，转身走出房间/u);
    assert.equal(f.storage.listRunEvents(result.runId).filter(event => event.type === 'tool.failed'
      && JSON.stringify(event.payload).includes('BODY_STAGE_CONTAINS_EDITORIAL_CAVEATS')).length, 1);
  } finally { f.close(); }
});

for (const decision of ['research', 'discuss']) it(`keeps the confirmed direction and reaches the writer after a material gap (${decision})`, async () => {
  const stop = new AbortController();
  let draftRequest: ModelRequest | undefined;
  const assessment = { decision, promise: '助手自行提出的方向', readerPayoff: '理解人物安排',
    readingRoute: { question: '是否换一个题目？', moments: [{ sourceUrl: 'https://example.org/unbound', quote: '找不到的原句。', interest: '应跳过。' }] },
    reason: '暂时没有合适的材料书签。', queries: decision === 'research' ? ['补查材料'] : [],
    questions: ['是否改为只比较家庭规模？'] };
  class GapProvider extends CollaborationProvider {
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      const state = collaborationState(request);
      if (state?.stage === 'outline') {
        yield* publicStageFixtureEvents(request, 'submit_writing_stage', { stage: 'outline', content: '再查材料', prewriting: assessment })!;
        return;
      }
      if (state?.stage === 'draft') {
        draftRequest = request;
        stop.abort();
        return;
      }
      yield* super.providerStream(request);
    }
  }
  const f = setup(new GapProvider(), 'co_creation');
  try {
    const first = await f.app.runDraft({ ...f.input, signal: stop.signal });
    assert.equal(f.storage.getRun(first.runId)?.stopReason, 'CO_CREATION_CHECKPOINT');
    await f.app.resumeDraft(withCheckpointIntent(f.storage, { ...f.input, runId: first.runId, operationId: 'continue-after-selection',
      decision: 'resume', userInstruction: '继续', signal: stop.signal })).result;
    assert.ok(draftRequest);
    const state = JSON.parse(draftRequest.messages[1]!.content.split('\nCOLLABORATION_STATE=')[1]!);
    assert.equal(state.writingRequirements.topic, '安静');
    assert.deepEqual(state.writingPlan, { promise: '安静', readerPayoff: '安静', readingRoute: { question: '安静', moments: [] } });
    assert.doesNotMatch(draftRequest.messages[1]!.content, /助手自行提出的方向|是否改为只比较家庭规模/u);
    assert.equal(f.storage.inspectProject('p')!.latestBodyVersionId, null);
  } finally { f.close(); }
});

for (const stage of ['review_publish', 'language_review'] as const) for (const canSearch of [false, true])
it(`routes a failed reading payoff back to its cause (${stage}, search=${canSearch})`, async () => {
  const gap = '核心比较只复述人数，没有解释原作者关心的安排。';
  class ValueProvider extends CollaborationProvider {
    returned = false;
    bypassed = false;
    receivedGap = false;
    reassessed = 0;
    reviewedBeforeRepair = false;
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      const state = collaborationState(request) as any;
      if (state?.stage === stage && !this.returned) {
        this.returned = true;
        const article = state.artifacts.find((a: any) => a.kind === 'body' &&
          (stage === 'review_publish' || a.id === state.revisionComparison.revisedVersionId)).content;
        const reading = { ...readingFixture(article), verdict: 'research', reason: gap,
          repairTarget: '找到具体安排及其后果，再回答同一个问题。', queries: ['家庭安排 具体记录'], questions: ['哪一项具体安排最值得继续查？'] };
        const output = stage === 'review_publish' ? { content: gap, findings: [{ quote: reading.quote, kind: 'reader_value', severity: 'required',
          issue: gap, repairTarget: reading.repairTarget, evidenceIds: [], recovery: { route: 'research', queries: reading.queries, questions: reading.questions } }] }
          : { content: '需要补查。', audit: { checks: [], newFindings: [], reading } };
        yield { type: 'text_delta', delta: JSON.stringify(output) };
        yield { type: 'completed', finishReason: 'stop' }; return;
      }
      if (state?.actor === 'director' && state.editorialRecovery) {
        const recovery = state.editorialRecovery;
        const args = !this.bypassed ? { action: 'dispatch', stage: 'central_revision', reason: '错误地只改措辞。', questions: [] }
          : recovery.route === 'outline' ? { action: 'rework', stage: 'outline', reason: '重新判断原问题，作者回复不等于证据。', questions: [] }
          : canSearch ? { action: 'rework', stage: 'research', reason: recovery.reason, questions: [] }
          : { action: 'ask', stage: null, reason: recovery.reason, questions: recovery.questions };
        this.bypassed = true;
        yield { type: 'tool_call_delta', index: 0, id: request.requestId, name: 'director_decide', argumentsDelta: JSON.stringify(args) };
        yield { type: 'completed', finishReason: 'tool_calls' }; return;
      }
      if (this.returned && (state?.stage === 'research' || state?.stage === 'outline')) {
        this.receivedGap ||= request.messages.some(m => m.content.includes(gap));
        if (state.stage === 'outline') this.reassessed++;
      }
      if (stage === 'review_publish' && this.returned && !this.receivedGap && state?.stage === 'review_reader') this.reviewedBeforeRepair = true;
      yield* super.providerStream(request);
    }
  }
  const provider = new ValueProvider(), f = setup(provider, 'autonomous', 2, 'deep');
  const makeApp = () => new WritingApplicationService({ storage: f.storage, provider: withIntentFixture(provider),
    factSearchConfiguration: () => ({ parallelEnabled: canSearch, tavilyEnabled: false }) });
  try {
    const first = await makeApp().runDraft(f.input);
    const events = f.storage.listRunEvents(first.runId);
    assert.equal(provider.reviewedBeforeRepair, false, 'do not spend remaining reviews on a core promise already known to be unsupported');
    assert.ok(events.some(e => e.type === 'tool.failed' && (e.payload.result as any).error.code === 'EDITORIAL_RECOVERY_REQUIRED'));
    if (canSearch) {
      assert.equal(first.ok, true, JSON.stringify(first));
      assert.equal(provider.receivedGap, true, 'the actual reading objection must reach research');
      assert.equal(f.storage.getRun(first.runId)?.usage.majorRevisions, 1);
    } else {
      assert.equal(f.storage.getRun(first.runId)?.stopReason, 'WRITING_INPUT_REQUIRED');
      const bodies = f.storage.listArtifactVersions('p', 'body', 'main').map(v => [v.id, v.content]);
      const resumed = await makeApp().resumeDraft({ ...f.input, runId: first.runId, operationId: 'answer-reading-gap', decision: 'resume',
        userInstruction: '保留原题，请重新判断现有材料能否回答。', expectedProjectRevision: f.storage.inspectProject('p')!.revision }).result;
      assert.equal(resumed.ok, true, JSON.stringify(resumed));
      assert.equal(provider.receivedGap, true, 'a reply must go through outline assessment with the unresolved objection');
      for (const [id, content] of bodies) assert.equal(f.storage.getArtifactVersion(id!)!.content, content);
      assert.equal(provider.reassessed, 1, 'the author reply must cause a new outline assessment, even if the outline text is unchanged');
      for (const role of ['draft', 'review_editor', 'central_revision', 'language_review']) {
        const request = provider.requests.findLast(r => collaborationState(r)?.actor === role)!;
        assert.match(request.messages[1]!.content, /保留原题，请重新判断现有材料能否回答/u, `resumed ${role}`);
        assert.match(request.messages[1]!.content, /assistantQuestions.*哪一项具体安排最值得继续查/u, `clarification context ${role}`);
      }
    }
  } finally { f.close(); }
});

it('reassesses the next stage before dispatch and asks about a newly discovered research gap', async () => {
  class ResearchGap extends CollaborationProvider {
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      const state = collaborationState(request);
      if (state?.actor === 'director' && state.nextStage === 'outline' && !state.ready) {
        yield { type: 'tool_call_delta', index: 0, id: 'research-gap', name: 'assess_writing_readiness', argumentsDelta: JSON.stringify({ status: 'needs_input', reason: '研究发现指定事件缺少发生经过，尚不能确定提纲。', questions: ['你想写的那次经历具体发生了什么？如果不写真实经历，也可以改为纯观察。'] }) };
        yield { type: 'completed', finishReason: 'tool_calls' }; return;
      }
      yield* super.providerStream(request);
    }
  }
  const f = setup(new ResearchGap());
  try {
    const result = await f.app.runDraft(f.input);
    assert.equal(f.storage.getRun(result.runId)?.status, 'waiting_user');
    assert.equal(f.storage.getRun(result.runId)?.stopReason, 'WRITING_INPUT_REQUIRED');
    assert.equal(f.storage.listArtifactVersions('p', 'outline', 'main').length, 0, 'must ask before outline, not at final fact check');
    assert.equal(f.storage.listArtifactVersions('p', 'body', 'main').length, 0);
  } finally { f.close(); }
});

it('finishes durably when the director finishes instead of requesting another model acknowledgement', async () => {
  const provider = new CollaborationProvider(); const f = setup(provider);
  try {
    const result = await f.app.runDraft(f.input);
    assert.equal(result.ok, true);
    assert.equal(provider.requests.filter(r => collaborationState(r)?.finished).length, 0, 'a saved finish decision must not re-enter the model loop');
    assert.equal(f.storage.listRunEvents(result.runId).filter(e => e.type === 'run.completed').length, 1);
  } finally { f.close(); }
});

it('finishes a passed workflow without asking the model for an inapplicable stage enum', async () => {
  class FinishStageProvider extends CollaborationProvider {
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      const state = collaborationState(request);
      if (state?.actor === 'director' && state.nextStage === null && !state.finished) {
        this.requests.push(structuredClone(request));
        if (request.tools?.some(tool => tool.name === 'director_decide')) {
          // The reported failure was /stage enum validation after the final fact
          // gate passed. Its raw rejected value was not retained; use a synthetic
          // non-stage completion label to reproduce that same contract failure.
          yield { type: 'tool_call_delta', index: 0, id: request.requestId, name: 'director_decide',
            argumentsDelta: JSON.stringify({ action: 'finish', stage: '完成', reason: '稿件已保存并通过核查。', questions: [] }) };
          yield { type: 'completed', finishReason: 'tool_calls' };
        } else {
          yield { type: 'text_delta', delta: '稿件已保存并通过核查，可以查看当前稿件。' };
          yield { type: 'completed', finishReason: 'stop' };
        }
        return;
      }
      yield* super.providerStream(request);
    }
  }
  const provider = new FinishStageProvider(); const f = setup(provider);
  try {
    const result = await f.app.runDraft(f.input);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(f.app.getProjectProjection('p').factCheck.status, 'passed');
    const finishRequests = provider.requests.filter(request => {
      const state = collaborationState(request);
      return state?.actor === 'director' && state.nextStage === null && !state.finished;
    });
    assert.equal(finishRequests.length, 0, 'verified completion does not request a director model turn');
    const finish = f.storage.listRunEvents(result.runId).findLast(event => event.type === 'tool.requested' && event.payload.toolName === 'director_decide');
    assert.equal(finish?.payload.origin, 'harness_workflow');
    assert.deepEqual(finish?.payload.arguments, { action: 'finish', stage: null, reason: '稿件已保存并通过核查，可以查看当前稿件。', questions: [] });
    assert.equal(f.storage.listRunEvents(result.runId).filter(event => event.type === 'run.completed').length, 1);
  } finally { f.close(); }
});

for (const targetStage of ['outline', 'draft', 'review_editor', 'review_publish', 'central_revision', 'language_review']) {
const jsonReviewOutput = targetStage === 'outline' || targetStage === 'review_editor' || targetStage === 'review_publish' || targetStage === 'central_revision' || targetStage === 'language_review';
const savedOnly = jsonReviewOutput || targetStage === 'outline' || targetStage === 'language_review';
it(savedOnly ? `shows only the saved public ${targetStage} without exposing structured text` : 'streams public ' + targetStage + ' before saving without exposing private payloads', async () => {
  // Language review must preserve the previous body, not replace it with a test outline.
  const partial = targetStage === 'language_review' ? '# 安静\n\n我喜欢' : '# 大纲\n\n第一段';
  const tail = targetStage === 'language_review' ? '这样的安静，central_revision' : '，第二段。';
  const full = partial + tail;
  let inspect: (request: ModelRequest, phase: string) => void = () => {};
  let structuredOutput = false;
  class StreamingOutlineProvider extends CollaborationProvider {
    outlined = false;
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      if (targetStage === 'central_revision' && collaborationState(request)?.actor === 'language_review') {
        // The following polish stage must preserve the custom revision in this fixture.
        yield* publicStageFixtureEvents(request, 'submit_writing_stage', { stage: 'language_review', content: full })!;
        return;
      }
      if (collaborationState(request)?.actor !== targetStage) { yield* super.providerStream(request); return; }
      if (!this.outlined) {
        this.outlined = true;
        const response = publicStageFixtureEvents(request, 'submit_writing_stage', { stage: targetStage, content: full })?.[0];
        if (jsonReviewOutput && response?.type === 'text_delta') {
          structuredOutput = true;
          if (targetStage === 'language_review') inspect(request, 'waiting');
          const midpoint = Math.floor(response.delta.length / 2);
          yield { type: 'text_delta', delta: response.delta.slice(0, midpoint) };
          inspect(request, 'metadata-only');
          yield { type: 'text_delta', delta: response.delta.slice(midpoint) };
          inspect(request, 'metadata-only');
          yield { type: 'completed', finishReason: 'stop' };
        } else if (response?.type === 'tool_call_delta') {
          structuredOutput = true;
          if (targetStage === 'language_review') inspect(request, 'waiting');
          const { content: _content, ...metadata } = JSON.parse(response.argumentsDelta ?? '{}');
          const tool = { type: 'tool_call_delta' as const, index: 0, id: 'stream-stage', name: 'submit_writing_stage' };
          yield { ...tool, argumentsDelta: JSON.stringify(metadata).slice(0, -1) };
          inspect(request, 'metadata-only');
          yield { ...tool, argumentsDelta: `,"content":${JSON.stringify(partial).slice(0, -1)}` };
          inspect(request, 'partial');
          yield { ...tool, argumentsDelta: `${JSON.stringify(tail).slice(1)}}` };
          inspect(request, 'full');
          yield { type: 'completed', finishReason: 'tool_calls' };
        } else {
          yield { type: 'text_delta', delta: partial };
          inspect(request, 'partial');
          yield { type: 'text_delta', delta: tail };
          inspect(request, 'full');
          yield { type: 'completed', finishReason: 'stop' };
        }
        return;
      }
      assert.fail('a completed public text must be saved locally, not requested again for serialization');
    }
  }
  const f = setup(new StreamingOutlineProvider(), 'autonomous', 0, 'deep');
  const bridge = createApplicationBridge({ service: f.app, workspaceId: 'stream-test', model: { model: 'mock', providerLabel: 'test', credentialReference: null, parameters: {}, budget: f.input.budget } });
  const samples: string[] = [];
  let waitingActivity: ReturnType<typeof f.app.getLiveActivity> = null;
  let waitingError: unknown;
  let previewId = '';
  inspect = (request, phase) => {
    const run = f.storage.listRuns('p')[0]!;
    const preview = f.app.getLiveReply('p', run.sessionId, run.id);
    if (phase === 'waiting') {
      try { waitingActivity = f.app.getLiveActivity('p', run.sessionId, run.id); }
      catch (error) { waitingError = error; }
      return;
    }
    if (phase === 'metadata-only') {
      assert.equal(preview, null, 'structured metadata must not be published as a preview');
      return;
    }
    assert.equal(f.storage.listArtifactVersions('p', 'report', `workflow:${run.id}:${targetStage}`).length, 0, 'streaming must never commit');
    samples.push(phase);
    if (savedOnly) {
      assert.equal(preview, null, 'structured final review content is visible only after saving');
      return;
    }
    assert.ok(preview, `${phase}: outline output must already be visible`);
    assert.equal(preview.text, phase === 'partial' ? partial : full);
    const identity = structuredOutput ? preview.requestId : preview.id!;
    previewId ||= identity;
    assert.equal(identity, previewId);
  };
  try {
    const result = await f.app.runDraft(f.input);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(samples, jsonReviewOutput ? [] : ['partial', 'full']);
    if (targetStage === 'language_review') {
      assert.equal(waitingError, undefined);
      const activity = waitingActivity as ReturnType<typeof f.app.getLiveActivity>;
      assert.ok(activity, 'active request must be visible');
      const request = f.storage.listRequestSnapshots(result.runId).find(item => item.requestId === activity.requestId);
      assert.ok(request?.request.messages.some(message => message.role === 'user' && message.content.includes('central_revision')),
        'the bound manuscript must be in the request even with no materials card');
      assert.ok(!('materials' in activity));
      assert.doesNotMatch(activity.workPreview?.label ?? '', /正在核对的已保存内容/, 'do not duplicate the manuscript as a legacy read preview');
      const finalBody = f.storage.getArtifactVersion(f.storage.inspectProject('p')!.latestBodyVersionId!)!;
      assert.equal(finalBody.content, full, 'hide the in-flight text without losing any of the saved article');
    }
    assert.equal(f.app.getLiveReply('p', result.sessionId, result.runId), null);
    await bridge.selectSession('p', result.sessionId);
    const timeline = bridge.getSnapshot().timelineBySession[result.sessionId]!;
    const saved = timeline.filter(item => item.kind === 'message' && (structuredOutput
      ? item.stage === targetStage && item.body.includes(full) : item.id === previewId));
    assert.equal(saved.length, 1);
    if (!structuredOutput) assert.equal(saved[0]!.id, previewId, 'saved public text must reuse the same presentation identity');
    else assert.doesNotMatch((saved[0] as { body: string }).body, /selectedVersionId|测试夹具记录|"findings"|"audit"|"resolutions"/u);
  } finally { bridge.dispose(); f.close(); }
});

}

it('advertises combined readiness dispatch and separate gap assessment including resumed segments', async () => {
  const provider = new CollaborationProvider();
  const f = setup(provider, 'co_creation');
  try {
    const run = await f.app.runDraft(f.input);
    await f.app.resumeDraft(withCheckpointIntent(f.storage, { ...f.input, runId: run.runId, operationId: 'ready-resume', decision: 'resume', userInstruction: '继续', expectedProjectRevision: f.storage.inspectProject('p')!.revision })).result;
    let pending = 0, ready = 0;
    for (const request of provider.requests) {
      const state = collaborationState(request);
      if (state?.actor !== 'director') continue;
      const names = request.tools?.map(tool => tool.name) ?? [];
      if (state.ready) { ready++; assert.ok(names.includes('director_decide')); }
      else { pending++; assert.ok(names.includes('director_decide')); assert.ok(names.includes('assess_writing_readiness'));
        assert.match(request.messages[0]!.content, /readinessReason/); }
    }
    assert.ok(pending >= 2 && ready >= 2);
  } finally { f.close(); }
});

it('continues a multi-confirmation workflow beyond its cumulative limit without regenerating saved stages', async () => {
  const f = setup(new CollaborationProvider(), 'co_creation');
  const input = { ...f.input, budget: { ...f.input.budget, maxModelRequests: 8 } };
  try {
    const run = await f.app.runDraft(input);
    for (let i = 0; i < 7; i++) {
      await f.app.resumeDraft(withCheckpointIntent(f.storage, { ...input, runId: run.runId, operationId: 'segment-' + i, decision: 'resume', userInstruction: '继续', expectedProjectRevision: f.storage.inspectProject('p')!.revision })).result;
      assert.equal(f.storage.getRun(run.runId)!.status, 'waiting_user');
    }
    assert.ok(f.storage.getRun(run.runId)!.usage.modelRequests > 8);
    assert.ok(getPublicationCandidates(f.storage, 'p'));
    for (const stage of ['research', 'outline', 'draft']) assert.equal(f.storage.listArtifactVersions('p', 'report', 'workflow:' + run.runId + ':' + stage).length, 1);
  } finally { f.close(); }
});

for (const finalPublication of [false, true, 'readerFirst'] as const) it(`asks for each co-creation confirmation once at the end of the saved result, including after refresh (finalPublication=${finalPublication})`, async () => {
  const f = setup(new CollaborationProvider(), 'co_creation', 0, 'quick', undefined, 'pasted_text', 'conversation', finalPublication);
  const bridge = createApplicationBridge({ service: f.app, workspaceId: 'checkpoint-copy', model: { model: 'mock', providerLabel: 'test', credentialReference: null, parameters: {}, budget: f.input.budget } });
  try {
    const result = await f.app.runDraft(f.input);
    await bridge.selectSession('p', result.sessionId);
    const languageQuestion = '这一版文字你认可吗？';
    const prompts = finalPublication === 'readerFirst' ? [
      '要按这份安排写初稿吗？', '确认后交给三位读者分别试读', '继续后周一稿会参考试读原话自主改稿',
      '确认后由周一稿按意见修订', '集中修订后的全文这样可以吗？', languageQuestion,
    ] : ['要按这份安排写初稿吗？', '初稿这样写可以吗？', '编辑审校的建议你认可吗？',
      ...(finalPublication ? [] : ['发布审校的建议你认可吗？']),
      '试读结束。你可以直接继续', '集中修订后的全文这样可以吗？', languageQuestion];
    for (const [index, phrase] of prompts.entries()) {
      if (index > 0) await f.app.resumeDraft(withCheckpointIntent(f.storage, { ...f.input, runId: result.runId, operationId: `inline-confirm-${index}`, decision: 'resume', userInstruction: '继续', expectedProjectRevision: f.storage.inspectProject('p')!.revision })).result;
      if (phrase === languageQuestion) {
        const checkpoint = f.storage.listRunEvents(result.runId).findLast(e => e.type === 'run.waiting_user');
        assert.equal(checkpoint?.payload.stage, 'language_review');
        assert.equal(checkpoint?.payload.nextStage, finalPublication ? 'review_publish' : 'fact_check');
        const listEvents = f.storage.listEvents.bind(f.storage);
        const terminal = listEvents('p').find(event => event.runId === result.runId && event.type === 'tool.completed' &&
          (event.payload.result as { result?: { stage?: string } })?.result?.stage === 'language_review');
        assert.ok(terminal);
        f.storage.listEvents = projectId => listEvents(projectId).flatMap(event =>
          event.id === terminal.id ? [event, { ...event, id: event.id + ':duplicate' }] : [event]);
      }
      await bridge.refresh();
      const check = () => {
        const timeline = bridge.getSnapshot().timelineBySession[result.sessionId]!;
        const questions = timeline.filter(item => item.kind === 'message' &&
          (item.body.includes(phrase) || item.checkpointQuestion?.includes(phrase)));
        assert.equal(questions.length, 1, JSON.stringify({ phrase, run: f.storage.getRun(result.runId)?.stopReason, waiting: f.storage.listRunEvents(result.runId).filter(e => e.type === 'run.waiting_user').map(e => e.payload) }));
        assert.ok(questions[0]?.kind === 'message' && questions[0].body.startsWith('**') && questions[0].body.includes('已保存**'), 'question belongs to the saved result, not an extra card or message');
        if (phrase === languageQuestion) {
          const comparisons = timeline.filter(item => item.kind === 'message' && item.body.startsWith('**修订对照**'));
          // Only the archived full-draft audit produces a comparison. Current language review submits local edits.
          assert.equal(comparisons.length, finalPublication ? 0 : 1);
          const followUp = finalPublication ? '确认后交给陆把关检查前后矛盾和语病。' : '确认后继续下一步，也可以直接说想改哪里。';
          assert.ok(questions[0]?.kind === 'message' && questions[0].body.endsWith(`**${phrase}${followUp}**`));
          if (!finalPublication) assert.equal(timeline.indexOf(comparisons[0]!), timeline.indexOf(questions[0]!) + 1);
        }

        assert.equal(timeline.filter(item => item.kind === 'tool' && item.audience === 'conversation' && item.label === '等待你的确认').length, 0);
      };
      check();
      await bridge.refresh();
      check();
    }
  } finally { bridge.dispose(); f.close(); }
});

it('reuses version-bound material reads across confirmations without exhausting a 15-material run', async () => {
  class MaterialProvider extends CollaborationProvider {
    materials: { id: string; contentVersionId: string }[] = [];
    repeated = false;
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      const state = collaborationState(request) as ReturnType<typeof collaborationState> & { materials: { materialId: string }[] };
      if (['title', 'review_reader', 'review_editor', 'review_publish', 'language_review'].includes(state!.actor)) { yield* super.providerStream(request); return; }
      const seen = new Set([...state!.materials.map(m => m.materialId), ...request.messages.flatMap(m => m.role === 'tool' && m.name === 'read_material' ? [JSON.parse(m.content).result?.materialId] : [])]);
      const unread = this.materials.filter(m => !seen.has(m.id));
      const reread = state!.actor === 'research' && !this.repeated;
      if (unread.length || reread) {
        this.requests.push(structuredClone(request));
        if (reread) this.repeated = true;
        for (const [index, m] of (reread ? this.materials.slice(0, 1) : unread).entries()) yield { type: 'tool_call_delta', index, id: `material-${request.requestId}-${index}`, name: 'read_material', argumentsDelta: JSON.stringify({ materialId: m.id, contentVersionId: m.contentVersionId, offset: 0, maxChars: 1000 }) };
        yield { type: 'completed', finishReason: 'tool_calls' }; return;
      }
      yield* super.providerStream(request);
    }
  }
  const provider = new MaterialProvider();
  const f = setup(provider, 'co_creation', 15);
  provider.materials = f.storage.listMaterials('p');
  try {
    const first = await f.app.runDraft(f.input);
    for (let i = 0; i < 7; i++) {
      assert.equal(f.storage.getRun(first.runId)!.status, 'waiting_user', JSON.stringify(f.storage.listRunEvents(first.runId).slice(-3)));
      await f.app.resumeDraft(withCheckpointIntent(f.storage, { ...f.input, runId: first.runId, operationId: `material-resume-${i}`, decision: 'resume', userInstruction: '继续', expectedProjectRevision: f.storage.inspectProject('p')!.revision })).result;
    }
    assert.equal(f.storage.getRun(first.runId)!.status, 'waiting_user');
    assert.ok(getPublicationCandidates(f.storage, 'p'), 'reached title selection without increasing budget');
    const reads = f.storage.listRunEvents(first.runId).filter(e => e.type === 'tool.completed' && (e.payload.result as any)?.toolName === 'read_material');
    assert.equal(reads.length, 0, 'all 15 short inputs are supplied inline without explicit rereads');
    assert.ok(f.storage.listRunEvents(first.runId).some(e => e.type === 'request.failed' &&
      (e.payload.error as any)?.code === 'MODEL_RESPONSE_INVALID'), 'unadvertised reread is rejected before tool execution');
    assert.ok(provider.requests.filter(r => collaborationState(r)?.actor === 'research').every(r => !r.tools?.some(t => t.name === 'read_material')));
    const finalReviews = provider.requests.filter(r => collaborationState(r)?.actor === 'language_review');
    assert.ok(finalReviews.length > 0);
    for (const review of finalReviews) {
      assert.deepEqual(review.tools ?? [], []);
      assert.equal(review.parameters.toolChoice, 'none');
      assert.equal(review.messages.some(message => message.role === 'tool' && message.name === 'read_material'), false);
    }
    for (const request of provider.requests) {
      const state = collaborationState(request)!;
      assert.ok(state.materials.length <= 15, 'injected material slices must not accumulate duplicate copies');
    }
  } finally { f.close(); }
});

it('retains an unfinished expert assignment after transport-only retry instead of dispatching it again', async () => {
  class TimeoutProvider extends CollaborationProvider {
    timedOut = false;
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      if (collaborationState(request)?.actor === 'review_editor' && !this.timedOut) {
        this.timedOut = true;
        yield { type: 'error', error: { code: 'TIMEOUT', message: 'fixture transport timeout', retryable: true } }; return;
      }
      yield* super.providerStream(request);
    }
  }
  const provider = new TimeoutProvider();
  const f = setup(provider);
  try {
    const first = await f.app.runDraft(f.input);
    assert.ok(f.storage.listRunEvents(first.runId).some(e => e.type === 'request.outcome_unknown'));
    const result = await f.app.resumeDraft(withCheckpointIntent(f.storage, { ...f.input, runId: first.runId, operationId: 'transport-retry', decision: 'retry_unknown', expectedProjectRevision: f.storage.inspectProject('p')!.revision })).result;
    assert.equal(result.ok, true, JSON.stringify(result));
    const assignments = f.storage.listRunEvents(first.runId).filter(e => e.type === 'tool.completed' && (e.payload.result as any)?.result?.collaboration?.actor === 'review_editor');
    assert.equal(assignments.length, 1, 'transport recovery must retain the committed task assignment and its bound inputs');
  } finally { f.close(); }
});

for (const historical of [true, false]) it(`retries only the assigned editor after the service filters its response (historical=${historical})`, async () => {
  class FilteredEditorProvider extends CollaborationProvider {
    filtered = true;
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      if (this.filtered && collaborationState(request)?.actor === 'review_editor') {
        if (historical) yield { type: 'error', error: { code: 'MODEL_RESPONSE_INVALID', message: '模型服务在流中报告错误',
          providerDetail: 'Output data may contain inappropriate content.', retryable: false } };
        else yield { type: 'completed', finishReason: 'content_filter' };
        return;
      }
      yield* super.providerStream(request);
    }
  }
  const provider = new FilteredEditorProvider();
  const f = setup(provider, 'co_creation');
  const budget = { ...f.input.budget, maxRetriesPerRequest: 2 };
  const bridge = createApplicationBridge({ service: f.app, workspaceId: 'editor-filter-retry',
    model: { model: 'mock', providerLabel: 'test', credentialReference: 'test', parameters: {}, budget } });
  try {
    const first = await f.app.runDraft({ ...f.input, budget });
    const waiting = () => f.storage.listRunEvents(first.runId).findLast(e => e.type === 'run.waiting_user');
    for (const stage of ['outline', 'draft']) {
      assert.equal(waiting()?.payload.stage, stage);
      await f.app.resumeDraft(withCheckpointIntent(f.storage, { ...f.input, budget, runId: first.runId,
        operationId: `approve-${stage}`, decision: 'resume', expectedProjectRevision: f.storage.inspectProject('p')!.revision })).result;
    }
    const before = f.storage.listRunEvents(first.runId);
    const body = f.storage.inspectProject('p')?.latestBodyVersionId;
    const reviews = () => f.storage.listArtifactVersions('p', 'review', `review_editor:${first.runId}`);
    assert.ok(body);
    assert.equal(reviews().length, 0);
    assert.equal(before.filter(e => e.type === 'request.dispatch_attempted' && e.payload.actor === 'review_editor').length, 1);
    await bridge.selectSession('p', first.sessionId);
    const snapshot = bridge.getSnapshot();
    const recovery = snapshot.recoverableRuns.find(run => run.runId === first.runId);
    assert.equal(recovery?.stopReason, 'MODEL_CONTENT_FILTERED');
    assert.equal(recovery?.nextStage, 'review_editor');
    assert.ok(snapshot.timelineBySession[first.sessionId]?.some(row => row.kind === 'tool' && row.label.includes('内容审核')));
    provider.filtered = false;
    await bridge.resumeRun(first.runId, 'resume', { operationId: 'retry-filtered-editor' });
    const deadline = Date.now() + 10000;
    while (f.storage.getRun(first.runId)?.status === 'running') {
      if (Date.now() > deadline) throw new Error('editor retry did not settle');
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    const added = f.storage.listRunEvents(first.runId).slice(before.length);
    assert.equal(added.find(e => e.type === 'run.resumed')?.payload.preservePendingAssignment, true);
    assert.deepEqual(added.filter(e => e.type === 'request.dispatch_attempted' && e.payload.actor !== 'director').map(e => e.payload.actor), ['review_editor']);
    assert.equal(reviews().length, 1);
    assert.equal(f.storage.inspectProject('p')?.latestBodyVersionId, body);
    assert.equal(waiting()?.payload.stage, 'review_editor');
  } finally { bridge.dispose(); f.close(); }
});

it('desktop bridge retry preserves the timed-out outline task and saved research instead of adding a synthetic instruction', async () => {
  class OutlineTimeoutProvider extends CollaborationProvider {
    failed = false;
    afterRetryActors: string[] = [];
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      const current = collaborationState(request);
      if (this.failed && current) this.afterRetryActors.push(current.actor);
      if (current?.actor === 'outline' && !this.failed) {
        this.failed = true;
        yield { type: 'error', error: { code: 'TIMEOUT', message: 'isolated timeout', retryable: true } }; return;
      }
      yield* super.providerStream(request);
    }
  }
  const provider = new OutlineTimeoutProvider();
  const f = setup(provider, 'co_creation');
  const bridge = createApplicationBridge({ service: f.app, workspaceId: 'retry-test', model: { model: 'mock', providerLabel: 'test', credentialReference: 'test', parameters: {}, budget: f.input.budget } });
  try {
    const first = await f.app.runDraft(f.input);
    assert.equal(first.ok, false);
    const oldResearch = f.storage.listArtifactVersions('p', 'report', `workflow:${first.runId}:research`).map(v => v.id);
    assert.equal(oldResearch.length, 1);
    await bridge.selectSession('p', first.sessionId);
    await bridge.resumeRun(first.runId, 'retry_unknown', { operationId: 'desktop-retry' });
    const deadline = Date.now() + 10000;
    while (f.storage.getRun(first.runId)?.status === 'running') {
      if (Date.now() > deadline) throw new Error('retry did not settle');
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    // Recovery may validate saved input versions first; it must not regenerate
    // research or dispatch an already assigned specialist a second time.
    assert.ok(provider.afterRetryActors.includes('outline'));
    assert.ok(!provider.afterRetryActors.includes('research'));
    const events = f.storage.listRunEvents(first.runId);
    assert.equal(events.filter(e => e.type === 'tool.completed' && (e.payload.result as any)?.result?.collaboration?.actor === 'outline').length, 1);
    assert.deepEqual(f.storage.listArtifactVersions('p', 'report', `workflow:${first.runId}:research`).map(v => v.id), oldResearch);
    assert.equal(f.storage.getRun(first.runId)?.stopReason, 'CO_CREATION_CHECKPOINT');
  } finally { bridge.dispose(); f.close(); }
});

for (const [failure, stopReason, visible, expectedAttempts] of [
  [{ code: 'MODEL_RESPONSE_INVALID', message: 'message_start 缺少稳定的 message id 或出现重复', retryable: false },
    'MODEL_RESPONSE_INVALID', '回复格式没对上', 1],
  [{ code: 'QUOTA_EXCEEDED', message: 'insufficient_quota', retryable: false }, 'QUOTA_EXCEEDED', '用量额度不足', 1],
  [{ code: 'RATE_LIMITED', message: 'too many requests', retryable: true }, 'RATE_LIMITED', '正在限流', 3],
  [{ code: 'PROVIDER_UNAVAILABLE', message: 'temporary outage', retryable: true }, 'PROVIDER_UNAVAILABLE', '暂时不可用', 3],
  [{ code: 'TIMEOUT', message: 'first response timeout', retryable: false,
    transport: { phase: 'first_response', timeoutMs: 1000, elapsedMs: 1000, firstResponseMs: null, lastActivityMs: null } },
    'UNKNOWN_EXTERNAL_OUTCOME', '模型还没开始回复', 1],
  [{ code: 'TIMEOUT', message: 'stream timeout', retryable: false,
    transport: { phase: 'stream_idle', timeoutMs: 1000, elapsedMs: 2000, firstResponseMs: 500, lastActivityMs: 900 } },
    'UNKNOWN_EXTERNAL_OUTCOME', '模型回复到一半停了', 1],
  [{ code: 'NETWORK_ERROR', message: 'connection lost', retryable: false }, 'UNKNOWN_EXTERNAL_OUTCOME', '模型服务的连接中断', 1],
] as const) it(`shows the model failure and retries the assigned writer (${failure.message})`, async () => {
  class InterruptedDraftProvider extends CollaborationProvider {
    unavailable = true;
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      if (collaborationState(request)?.actor === 'draft' && this.unavailable) {
        if (failure.code === 'MODEL_RESPONSE_INVALID') yield { type: 'response_activity', phase: 'reasoning' };
        yield { type: 'error', error: failure };
        return;
      }
      yield* super.providerStream(request);
    }
  }
  const provider = new InterruptedDraftProvider();
  const f = setup(provider);
  const budget = { ...f.input.budget, maxRetriesPerRequest: 2 };
  const bridge = createApplicationBridge({ service: f.app, workspaceId: 'draft-stream-retry',
    model: { model: 'mock', providerLabel: 'test', credentialReference: 'test', parameters: {}, budget } });
  try {
    const first = await f.app.runDraft({ ...f.input, budget });
    assert.equal(first.ok, false);
    assert.equal(f.storage.getRun(first.runId)?.stopReason, stopReason);
    const before = f.storage.listRunEvents(first.runId);
    assert.equal(before.filter(e => e.type === 'request.dispatch_attempted' && e.payload.actor === 'draft').length, expectedAttempts);
    const saved = (kind: 'evidence' | 'outline') => f.storage.listArtifactVersions('p', kind, 'main').map(v => v.id);
    const evidence = saved('evidence'), outlines = saved('outline');
    assert.equal(evidence.length, 1);
    assert.equal(outlines.length, 1);
    await bridge.selectSession('p', first.sessionId);
    const snapshot = bridge.getSnapshot();
    assert.ok(snapshot.recoverableRuns.some(run => run.runId === first.runId));
    assert.ok(snapshot.timelineBySession[first.sessionId]?.some(item => item.kind === 'tool' &&
      item.audience === 'conversation' && item.label.includes(visible)));
    if (stopReason !== 'UNKNOWN_EXTERNAL_OUTCOME') {
      assert.equal(snapshot.recoverableRuns.find(run => run.runId === first.runId)?.nextStage, 'draft');
    }
    provider.unavailable = false;
    await bridge.resumeRun(first.runId, stopReason === 'UNKNOWN_EXTERNAL_OUTCOME' ? 'retry_unknown' : 'resume', { operationId: 'retry-draft-stream' });
    const deadline = Date.now() + 10000;
    while (f.storage.getRun(first.runId)?.status === 'running') {
      if (Date.now() > deadline) throw new Error('draft retry did not settle');
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    const next = f.storage.listRunEvents(first.runId).slice(before.length);
    assert.equal(next.find(e => e.type === 'run.resumed')?.payload.preservePendingAssignment, true);
    assert.equal(next.find(e => e.type === 'request.dispatch_attempted' && e.payload.actor !== 'director')?.payload.actor, 'draft');
    assert.ok(!next.some(e => e.type === 'tool.requested' && e.payload.toolName === 'director_decide' &&
      (e.payload.arguments as { stage?: string }).stage === 'draft'));
    assert.deepEqual(saved('evidence'), evidence);
    assert.deepEqual(saved('outline'), outlines);
    assert.ok(f.storage.inspectProject('p')?.latestBodyVersionId);
  } finally { bridge.dispose(); f.close(); }
});

for (const cancel of [false, true]) it(`desktop recovers a protected expert without redispatching saved work (cancel=${cancel})`, async () => {
  class LimitedProvider extends CollaborationProvider {
    looping = true;
    readOffset = 0;
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      if (collaborationState(request)?.actor === 'outline' && this.looping) {
        // Exercise the general call allowance using distinct valid slices,
        // not the successful-read no-progress guard.
        const material = (collaborationState(request) as any).materialCatalog.find((m: any) => m.materialId === 'm-0');
        yield { type: 'tool_call_delta', index: 0, id: `read-page-${this.readOffset}`, name: 'read_material', argumentsDelta: JSON.stringify({materialId: 'm-0', contentVersionId: material.contentVersionId, offset: this.readOffset, maxChars: 100}) };
        this.readOffset += 100;
        yield { type: 'completed', finishReason: 'tool_calls' }; return;
      }
      yield* super.providerStream(request);
    }
  }
  const provider = new LimitedProvider();
  // A snapshot without a source reference still exercises on-demand reads.
  const f = setup(provider, 'co_creation', 1, 'quick', '外部资料原文'.repeat(500), 'web_snapshot', null);
  const input = { ...f.input, budget: { ...f.input.budget, maxModelRequests: 12 } };
  const bridge = createApplicationBridge({ service: f.app, workspaceId: 'protected-retry', model: { model: 'mock', providerLabel: 'test', credentialReference: 'test', parameters: {}, budget: input.budget } });
  try {
    const first = await f.app.runDraft(input);
    assert.equal(f.storage.getRun(first.runId)?.status, 'budget_exhausted', JSON.stringify(f.storage.listRunEvents(first.runId).filter(e => e.type === 'tool.failed' || e.type === 'run.waiting_user').map(e => e.payload)));
    await bridge.selectSession('p', first.sessionId);
    assert.ok(bridge.getSnapshot().recoverableRuns.some(r => r.runId === first.runId));
    if (cancel) {
      await bridge.cancelRun(first.runId);
      assert.equal(f.storage.getRun(first.runId)?.status, 'cancelled');
      assert.ok(!bridge.getSnapshot().recoverableRuns.some(r => r.runId === first.runId));
      assert.equal(f.storage.listArtifactVersions('p', 'report', `workflow:${first.runId}:research`).length, 1);
      return;
    }
    provider.looping = false;
    await bridge.resumeRun(first.runId, 'resume', { operationId: 'continue-protected' });
    const deadline = Date.now() + 10000;
    while (f.storage.getRun(first.runId)?.status === 'running') {
      if (Date.now() > deadline) throw new Error('resume did not settle');
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.equal(f.storage.getRun(first.runId)?.stopReason, 'CO_CREATION_CHECKPOINT');
    const events = f.storage.listRunEvents(first.runId);
    await bridge.refresh();
    assert.ok(bridge.getSnapshot().runRecords.find(r => r.id === first.runId)!.modelRequests <= 12, 'current allowance must not display lifetime usage against a per-segment limit');
    assert.equal(events.filter(e => e.type === 'tool.completed' && (e.payload.result as any)?.result?.collaboration?.actor === 'outline').length, 1);
    assert.equal(f.storage.listArtifactVersions('p', 'report', `workflow:${first.runId}:research`).length, 1);
  } finally { bridge.dispose(); f.close(); }
});

it('retry saves an already completed language reply with a single mistyped UUID, without requesting another polish', async () => {
  class LegacyLanguage extends CollaborationProvider {
    replies = 0;
    typo = '';
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      const state = collaborationState(request);
      if (state?.actor === 'language_review') {
        this.replies++;
        const id = state.baseBodyVersionId!;
        this.typo = id.slice(0, -1) + (id.endsWith('1') ? '2' : '1');
        yield { type: 'text_delta', delta: JSON.stringify({ lintEdits: { baseBodyVersionId: this.typo,
          edits: [{ kind: 'wording', quote: '这样的安静', replacement: '这份安静', reason: '局部修正。' }] } }) };
        yield { type: 'completed', finishReason: 'stop' };
        return;
      }
      yield* super.providerStream(request);
    }
  }
  const provider = new LegacyLanguage();
  const f = setup(provider, 'autonomous', 0, 'quick', undefined, 'pasted_text', 'conversation', true);
  try {
    // Make the misspelling non-repairable on the initial run to reproduce a pre-upgrade pause.
    const read = f.storage.getArtifactVersion.bind(f.storage);
    f.storage.getArtifactVersion = id => id === provider.typo ? read(f.storage.inspectProject('p')!.latestBodyVersionId!) : read(id);
    const first = await f.app.runDraft(f.input);
    f.storage.getArtifactVersion = read;
    assert.equal(f.storage.getRun(first.runId)?.stopReason, 'STAGE_OUTPUT_NOT_SAVED');
    const failed = f.storage.listRunEvents(first.runId).findLast(e => e.type === 'tool.failed')!;
    assert.equal(provider.replies, 2);
    const result = await f.app.resumeDraft({ ...f.input, runId: first.runId, decision: 'resume', operationId: 'retry-language',
      expectedProjectRevision: f.storage.inspectProject('p')!.revision }).result;
    assert.ok(result.ok, JSON.stringify(result));
    assert.equal(provider.replies, 2, 'retry must not ask for the same edits a third time');
    const recovered = f.storage.listRunEvents(first.runId).filter(e => e.type === 'tool.requested' &&
      e.payload.recoveryOfOperationId === failed.operationId);
    assert.equal(recovered.length, 1);
    assert.match(read(f.storage.inspectProject('p')!.latestBodyVersionId!)!.content, /我喜欢这份安静/u);
  } finally { f.close(); }
});

it('stops invalid language JSON after bounded recovery and retries only that expert, keeping saved stages', async () => {
  class RejectedLanguage extends CollaborationProvider {
    reject = true; actors: string[] = [];
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      const state = collaborationState(request)!; this.actors.push(state.actor);
      if (state.actor === 'language_review' && this.reject) {
        yield* publicStageFixtureEvents(request, 'submit_writing_stage', { stage: state.stage, content: '审校完成。\n\n文章整体清晰，可以发布。' })!;
        return;
      }
      yield* super.providerStream(request);
    }
  }
  const provider = new RejectedLanguage(); const f = setup(provider);
  const bridge = createApplicationBridge({ service:f.app, workspaceId:'text-save-retry', model:{model:'mock',providerLabel:'test',credentialReference:'test',parameters:{},budget:f.input.budget} });
  try {
    const first = await f.app.runDraft(f.input);
    assert.equal(f.storage.getRun(first.runId)?.stopReason, 'STAGE_OUTPUT_NOT_SAVED');
    assert.equal(provider.actors.filter(a => a === 'language_review').length, 2);
    const body = f.storage.inspectProject('p')!.latestBodyVersionId;
    await bridge.selectSession('p',first.sessionId);
    assert.equal(bridge.getSnapshot().recoverableRuns[0]?.stopReason,'STAGE_OUTPUT_NOT_SAVED');
    const rows = bridge.getSnapshot().timelineBySession[first.sessionId] ?? [];
    assert.ok(rows.some(row=>row.kind==='tool' && row.detail.includes('App 未能保存')));
    assert.ok(!rows.some(row=>row.kind==='tool' && row.detail.includes('存在结果未知的外部请求')));
    const resumedAt = provider.actors.length; provider.reject = false;
    await bridge.resumeRun(first.runId,'resume',{operationId:'retry-text-save'});
    const deadline = Date.now()+10000;
    while(f.storage.getRun(first.runId)?.status === 'running') {
      if(Date.now()>deadline) throw new Error('stage retry did not settle');
      await new Promise(resolve=>setTimeout(resolve,5));
    }
    // Recovery may revalidate persisted inputs; it must not rerun saved experts.
    assert.ok(provider.actors.slice(resumedAt).includes('language_review'));
    assert.ok(!provider.actors.slice(resumedAt).some(a=>['research','outline','draft','review_editor','central_revision'].includes(a)));
    assert.notEqual(f.storage.inspectProject('p')!.latestBodyVersionId,body);
    assert.equal(f.storage.listArtifactVersions('p','report',`workflow:${first.runId}:research`).length,1);
    assert.equal(f.storage.listRunEvents(first.runId).filter(e=>e.type==='tool.completed' && (e.payload.result as any)?.result?.collaboration?.actor==='language_review').length,1);
  } finally {bridge.dispose();f.close();}
});

for (const malformedJson of [false, true]) it(`revalidates a pending central revision on retry without advertising another dispatch (${malformedJson ? 'malformed output' : 'rejected submission'})`, async () => {
  class RejectedRevision extends CollaborationProvider {
    reject = true;
    triedEarlyReadiness = false;
    recoveryRequests: ModelRequest[] = [];
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      const state = collaborationState(request);
      if (state?.actor === 'central_revision' && this.reject) {
        if (malformedJson) {
          yield { type: 'text_delta', delta: '{"content":' };
          yield { type: 'completed', finishReason: 'stop' };
        } else yield* publicStageFixtureEvents(request, 'submit_writing_stage', { stage: state.stage, content: '正在保存正文。' })!;
        return;
      }
      if (!this.reject && state?.actor === 'director' && state.nextStage === 'central_revision') {
        this.recoveryRequests.push(request);
        if (!this.triedEarlyReadiness && state.unreadArtifactVersionIds.length) {
          this.triedEarlyReadiness = true;
          yield { type: 'tool_call_delta', index: 0, id: 'early-recovery-readiness', name: 'assess_writing_readiness',
            argumentsDelta: JSON.stringify({ status: 'ready', reason: '准备继续原任务。', questions: [] }) };
          yield { type: 'completed', finishReason: 'tool_calls' }; return;
        }
      }
      yield* super.providerStream(request);
    }
  }
  const provider = new RejectedRevision();
  const f = setup(provider, 'autonomous', 0, 'deep');
  try {
    const first = await f.app.runDraft(f.input);
    assert.equal(f.storage.getRun(first.runId)?.stopReason, 'STAGE_OUTPUT_NOT_SAVED');
    assert.equal(f.storage.listArtifactVersions('p', 'report', `workflow:${first.runId}:central_revision`).length, 0);
    provider.reject = false;
    const reopened = new WritingApplicationService({ storage: f.storage, provider });
    const resumed = await reopened.resumeDraft({ ...f.input, runId: first.runId, operationId: 'retry-central-revision',
      decision: 'resume', expectedProjectRevision: f.storage.inspectProject('p')!.revision }).result;
    assert.equal(resumed.ok, true, JSON.stringify(resumed));
    assert.ok(provider.triedEarlyReadiness);
    for (const request of provider.recoveryRequests) {
      assert.ok(request.tools?.some(tool => tool.name === 'assess_writing_readiness'));
      assert.ok(!request.tools?.some(tool => tool.name === 'director_decide'));
      assert.match(request.messages[0]!.content, /保留原先派发/);
    }
    const events = f.storage.listRunEvents(first.runId);
    const resume = events.findLast(event => event.type === 'run.resumed')!;
    assert.equal(resume.payload.preservePendingAssignment, true);
    const retried = events.filter(event => event.projectSeq > resume.projectSeq);
    const firstRevisionRequest = retried.find(event => event.type === 'request.dispatch_attempted' && event.payload.actor === 'central_revision')!;
    const retrySnapshot = f.storage.getRequestSnapshot(String(firstRevisionRequest.payload.snapshotId))!;
    assert.match(retrySnapshot.request.messages[1]!.content, malformedJson ? /上次退回.*STAGE_OUTPUT_JSON_INVALID.*完整、合法的 JSON/u
      : /上次退回.*STAGE_OUTPUT_IS_STATUS_ONLY.*Return the complete stage deliverable/u);
    assert.ok(provider.recoveryRequests.every(request => !request.messages[1]!.content.includes('上次退回')));
    const revalidation = retried.find(event => event.type === 'tool.completed' &&
      (event.payload.result as any)?.toolName === 'assess_writing_readiness' && (event.payload.result as any)?.result?.status === 'ready')!;
    assert.ok(revalidation.projectSeq < firstRevisionRequest.projectSeq);
    assert.ok(retried.some(event => event.type === 'tool.failed' &&
      (event.payload.result as any)?.error?.code === 'READINESS_CONTEXT_READ_REQUIRED'));
    assert.equal(events.filter(event => event.type === 'tool.completed' &&
      (event.payload.result as any)?.result?.collaboration?.actor === 'central_revision').length, 1);
    assert.equal(f.storage.listArtifactVersions('p', 'report', `workflow:${first.runId}:central_revision`).length, 1);
  } finally { f.close(); }
});

it('fact specialist contract explicitly separates uncertain evidence from schema status', async () => {
  const provider = new CollaborationProvider(); const f = setup(provider);
  try {
    await f.app.runDraft(f.input);
    const request = provider.requests.find(r => collaborationState(r)?.factPhase === 'verify')!;
    assert.ok(request);
    assert.match(request.messages[0]!.content, /UNSUPPORTED/);
    assert.match(request.messages[0]!.content, /明确相反.*CONTRADICTED/u);
    assert.match(request.messages[0]!.content, /evidence.id/u);
    assert.equal(request.tools?.length ?? 0,0);
    const director = provider.requests.find(r => collaborationState(r)?.actor === 'director' && !collaborationState(r)?.ready)!;
    assert.equal(director.parameters.toolChoice, 'required', 'readiness must be a tool call, not repeated prose about readiness');
  } finally { f.close(); }
});

it('gives precise repair guidance for dispatch questions without silently discarding them', async () => {
  class QuestionProvider extends CollaborationProvider {
    attempted = false;
    failureContent = '';
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      const state = collaborationState(request);
      if (state?.actor === 'director' && state.ready && !this.attempted) {
        this.attempted = true;
        yield { type: 'tool_call_delta', index: 0, id: 'bad-question', name: 'director_decide', argumentsDelta: JSON.stringify({ action: 'dispatch', stage: state.nextStage, reason: '安排研究', questions: ['（暂留）'] }) };
        yield { type: 'completed', finishReason: 'tool_calls' }; return;
      }
      const failure = request.messages.find(m => m.role === 'tool' && m.name === 'director_decide' && m.content.includes('DIRECTOR_UNRESOLVED_QUESTIONS'));
      if (failure) {
        this.failureContent = failure.content;
      }
      yield* super.providerStream(request);
    }
  }
  const provider = new QuestionProvider();
  const f = setup(provider);
  try {
    const result = await f.app.runDraft(f.input);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.match(provider.failureContent, /questions=\[\]/u);
    assert.match(provider.failureContent, /action=ask/u);
    assert.equal(f.storage.listRunEvents(result.runId).filter(e => e.type === 'tool.failed' && (e.payload.result as any)?.error?.code === 'DIRECTOR_UNRESOLVED_QUESTIONS').length, 1);
  } finally { f.close(); }
});

it('waits for co-author title selection before fact-checking and preserves that choice', async () => {
  const provider = new CollaborationProvider();
  const f = setup(provider, 'co_creation');
  f.storage.getRolePromptOverride = (id, projectId) => projectId === 'p' && id === 'workflow.title' ? '候选标题要体现不同的阅读入口。' : undefined;
  try {
    const first = await f.app.runDraft({ ...f.input, userInstruction: '标题请给 3 个。' });
    for (let index = 0; index < 7; index++) {
      const project = f.storage.inspectProject('p')!;
      await f.app.resumeDraft(withCheckpointIntent(f.storage, { ...f.input, expectedProjectRevision: project.revision, runId: first.runId, operationId: `continue-${index}`, decision: 'resume', userInstruction: '继续' })).result;
    }
    assert.equal(f.storage.getRun(first.runId)!.status, 'waiting_user');
    assert.equal(f.storage.inspectProject('p')!.currentTitleVersionId, null, 'a generated heading is not a user selection');
    assert.ok(getPublicationCandidates(f.storage, 'p'));
    const titleRequest = provider.requests.find(request => collaborationState(request)?.actor === 'title');
    assert.ok(titleRequest);
    assert.match(titleRequest.messages[0]!.content, /候选标题要体现不同的阅读入口。.*submit_publication_candidates/su);
    assert.doesNotMatch(titleRequest.messages[0]!.content, /你是独立标题专家/u);
    assert.match(titleRequest.messages[1]!.content, /标题请给 3 个/u);
    const candidate = getPublicationCandidates(f.storage, 'p')!;
    choosePublicationCandidate(f.storage, 'p', 'choose', '确认标题：安静', candidate.id, 1);
    const titleVersion = f.storage.inspectProject('p')!.currentTitleVersionId;
    const beforeFactCheck = f.storage.listRequestSnapshots(first.runId).length;
    const result = await f.app.resumeDraft(withCheckpointIntent(f.storage, { ...f.input, expectedProjectRevision: f.storage.inspectProject('p')!.revision, runId: first.runId, operationId: 'after-title', decision: 'resume', userInstruction: '标题已确认，请继续核查' })).result;
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(f.storage.inspectProject('p')!.currentTitleVersionId, titleVersion, 'fact checking must not replace selected title');
    const requests = f.storage.listRequestSnapshots(first.runId).slice(beforeFactCheck).map(row => row.request);
    assert.deepEqual(requests.map(request => collaborationState(request)?.factPhase), ['extract','verify']);
    assert.ok(requests.every(r => !r.tools?.length && r.messages.length===2));
    const events = f.storage.listRunEvents(first.runId);
    const lastResume = events.findLastIndex(e => e.type === 'run.resumed');
    const segment = events.slice(lastResume + 1);
    const decisions = segment.filter(e => e.type === 'tool.requested' && e.payload.toolName === 'director_decide');
    assert.deepEqual(decisions.map(e => [e.payload.origin, (e.payload.arguments as { action: string }).action]), [
      ['harness_workflow', 'dispatch'], ['harness_workflow', 'finish'],
    ]);
  } finally { f.close(); }
});

it('uses an isolated title expert when the final body has no explicit title instead of treating its opening paragraph as a title', async () => {
  class MissingTitleProvider extends CollaborationProvider {
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      const state = collaborationState(request);
      if (state?.actor === 'title') {
        this.requests.push(structuredClone(request));
        assert.match(request.messages[0]!.content, /ACTOR=title/u);
        assert.ok(request.tools?.some(tool => tool.name === 'submit_publication_candidates'));
        assert.equal(request.tools?.some(tool => tool.name === 'submit_writing_stage'), false);
        const collision = request.messages.find(message => message.role === 'tool' && message.content.includes('PUBLICATION_TITLE_HEADING_COLLISION'));
        const schema = request.tools!.find(tool => tool.name === 'submit_publication_candidates')!.inputSchema;
        assert.match(JSON.stringify(schema), /别照抄稿首的工作题/u);
        assert.match(JSON.stringify(schema), /分清原计划与结果/u);
        assert.deepEqual(schema.required, [collision ? 'replacements' : 'candidates']);
        if (collision) {
          assert.deepEqual(JSON.parse(collision.content).error.details.collisions.map((item: { index: number }) => item.index), [1]);
          assert.match(request.messages[1]!.content, /只为这些撞到正文小标题的候选重拟标题[\s\S]*"replacements":\[\{"index":1,"title":/u);
          assert.match(request.messages[1]!.content, /首推.*retainedTitles.*主线.*具体/u);
          yield { type: 'tool_call_delta', index: 0, id: 'title-repair', name: 'submit_publication_candidates',
            argumentsDelta: JSON.stringify({ candidates: [
              { title: '把安静留在窗边', opening: null, distributionCopy: null, rationale: '模型多带的候选' },
            ], replacements: [{ index: 1, title: '把安静留在窗边' }] }) };
          yield { type: 'completed', finishReason: 'tool_calls' };
          return;
        }
        yield { type: 'tool_call_delta', index: 0, id: 'title-candidates', name: 'submit_publication_candidates', argumentsDelta: JSON.stringify({ candidates: [
          { title: '窗边的光', opening: null, distributionCopy: null, rationale: '忠实概括正文的观察' },
          { title: '安静不是空白', opening: null, distributionCopy: null, rationale: '强调正文的核心判断' },
        ], replacements: [] }) };
        yield { type: 'completed', finishReason: 'tool_calls' };
        return;
      }
      if (state?.stage && ['draft', 'central_revision', 'language_review'].includes(state.stage)) {
        this.requests.push(structuredClone(request));
        yield* publicStageFixtureEvents(request, 'submit_writing_stage', { stage: state.stage,
          content: '我喜欢这样的安静。它不是退场，而是把注意力重新放回眼前。\n\n## 窗边的光\n\n窗边的光慢慢移动，房间也跟着有了层次。' +
            (state.stage === 'draft' ? '\n\n---\n\n**材料查阅与待核说明（不随正文发布）：**\n\n- 写作期间的备注' : '') })!;
        return;
      }
      yield* super.providerStream(request);
    }
  }

  const provider = new MissingTitleProvider();
  const f = setup(provider, 'co_creation');
  try {
    const first = await f.app.runDraft(f.input);
    for (let index = 0; index < 7; index++) {
      await f.app.resumeDraft(withCheckpointIntent(f.storage, { ...f.input, expectedProjectRevision: f.storage.inspectProject('p')!.revision,
        runId: first.runId, operationId: `missing-title-${index}`, decision: 'resume', userInstruction: '继续' })).result;
    }
    const bodyId = f.storage.inspectProject('p')!.latestBodyVersionId!;
    const body = f.storage.getArtifactVersion(bodyId)!.content;
    const candidates = getPublicationCandidates(f.storage, 'p')!;
    assert.equal(f.storage.getRun(first.runId)!.status, 'waiting_user');
    assert.equal(f.storage.inspectProject('p')!.currentTitleVersionId, null);
    const draft = f.storage.listArtifactVersions('p', 'body', 'main').find(row => row.reason === 'workflow:draft')!;
    assert.ok(draft.content.endsWith('房间也跟着有了层次。'));
    assert.doesNotMatch(draft.content, /待核说明|写作期间的备注/u);
    assert.equal(candidates.bodyVersionId, bodyId);
    assert.deepEqual(candidates.candidates.map(candidate => candidate.title), ['把安静留在窗边', '安静不是空白']);
    assert.equal(candidates.candidates.some(candidate => candidate.title === body.split(/\r?\n/u)[0]), false);
    const titleRequest = provider.requests.find(request => collaborationState(request)?.actor === 'title');
    assert.ok(titleRequest);
    assert.ok(titleRequest.messages[0]!.content.includes(buildExpertInstructions('title')));
    const titleState = JSON.parse(titleRequest.messages[1]!.content.split('\nCOLLABORATION_STATE=').at(-1)!);
    assert.equal(titleState.writingRequirements.publicationGoal, 'not_applicable');
    assert.equal(titleState.writingRequirements.voice, '克制');
    assert.equal(titleState.confirmedFocus, undefined, 'preliminary claims do not give the title a second source of facts');
    assert.equal(titleState.titleFocus.topic, f.storage.getWritingBriefVersion(f.storage.inspectProject('p')!.currentBriefVersionId!)!.brief.topic);
    const report = f.storage.listArtifactVersions('p', 'report', 'prewriting-assessment').at(-1)!;
    const assessment = JSON.parse(report.content).assessment;
    assert.equal(titleState.titleFocus.question, assessment.narrativePlan?.questionToAnswer ?? assessment.readingRoute?.question ?? assessment.promise);
    assert.equal(titleState.titleFocus.readerPayoff, assessment.readerPayoff);
    assert.equal(titleRequest.parameters.lightReasoning, true);
    assert.equal(provider.requests.filter(request => collaborationState(request)?.actor === 'title').length, 2,
      'the empty list must not trigger a retry before the one genuine heading collision');
    assert.match(titleRequest.messages[0]!.content, /有 titleFocus 时.*每条候选都必须.*拿掉标题借用的那一段.*只有同样扣住主线、且承诺都能兑现的候选，才比较/u);
    assert.match(titleRequest.messages[0]!.content, /选题里的假定.*整体趋势不能代替.*局部变化别扩大/u);
    assert.match(titleRequest.messages[0]!.content, /问句拿掉疑问词.*范围和先后.*别预设全过程/u);
    assert.match(titleRequest.messages[0]!.content, /解释或保证.*保留谁这样说.*自述.*已证实/u);
    assert.match(titleRequest.messages[0]!.content, /题面保留决定答案的条件.*具体对象/u);
    assert.match(titleRequest.messages[0]!.content, /整组写完再排首推.*具体动作、选择或反差/u);
    assert.match(titleRequest.messages[0]!.content, /读过新闻为何值得再点开[\s\S]*谁说的、对谁说的/u);
    assert.match(titleRequest.messages[0]!.content, /举例用的时长.*拿掉数字也不能断言整体增减/u);
    assert.equal(f.storage.listArtifactVersions('p', 'body', 'main').at(-1)!.content, body, 'title preparation must not rewrite the body');
  } finally { f.close(); }
});

it('continues the same waiting workflow after the user selects the publication title in main chat', async () => {
  let candidateId = '';
  class TitleConversationProvider extends CollaborationProvider {
    selected = false;
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      if (collaborationState(request) || request.tools?.some(t=>t.name==='interpret_author_reply')) {
        yield* super.providerStream(request); return;
      }
      const name = this.selected ? 'respond_author' : 'choose_publication';
      const args = this.selected ? { reply: '已确认标题，将继续原写作任务的核查。' } : { candidateVersionId: candidateId, index: 1 };
      this.selected = true;
      yield { type: 'tool_call_delta', index: 0, id: request.requestId, name, argumentsDelta: JSON.stringify(args) };
      yield { type: 'completed', finishReason: 'tool_calls' };
    }
  }
  const f = setup(new TitleConversationProvider(), 'co_creation');
  let bridge: ReturnType<typeof createApplicationBridge> | undefined;
  try {
    const first = await f.app.runDraft(f.input);
    for (let n = 0; n < 7; n++) await f.app.resumeDraft(withCheckpointIntent(f.storage, { ...f.input, expectedProjectRevision: f.storage.inspectProject('p')!.revision,
      runId: first.runId, operationId: `advance-${n}`, decision: 'resume', userInstruction: '继续' })).result;
    candidateId = getPublicationCandidates(f.storage, 'p')!.id;
    bridge = createApplicationBridge({ service: f.app, workspaceId: 'title-handoff', initialProjectId: 'p', model: { model: 'mock', parameters: {}, providerLabel: 'mock', credentialReference: 'test' }, pollIntervalMs: 10 });
    assert.equal(bridge.getSnapshot().selectedSessionId, first.sessionId);
    await bridge.sendMessage('就用第一个吧', { operationId: 'chat-title-selection' });
    for (let n = 0; n < 200 && f.storage.getRun(first.runId)!.status !== 'completed'; n++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(f.storage.getRun(first.runId)!.status, 'completed');
    assert.equal(f.storage.listArtifactVersions('p', 'body', 'main').length, 3, 'selection resumes only the pending fact check, not drafting');
  } finally { bridge?.dispose(); f.close(); }
});

it("uses real director decisions and independent same-draft reviews before completion", async () => {
  const provider = new CollaborationProvider(); const f = setup(provider);
  try {
    const result = await f.app.runDraft(f.input);
    assert.equal(result.ok, true, JSON.stringify(result));
    const editor = provider.requests.find((request) => collaborationState(request)?.actor === 'review_editor')!;
    const reader = provider.requests.find(readerSimulationFixtureIdentity)!;
    assert.ok(editor); assert.ok(reader);
    for (const request of provider.requests) {
      const role = collaborationState(request)?.actor;
      if (role === 'review_reader') assert.match(request.messages[0]!.content, /你叫.*岁，.*\n.*想划走就停.*没感觉也可以直说/u);
      else if (role === 'review_editor') assert.match(request.messages[0]!.content, /第一次读到本文.*原句/su);
      else if (role === 'review_publish') assert.match(request.messages[0]!.content, /发布编辑陆把关.*查证、补搜索和报告交给事实核查/u);
      else if (role === 'language_review') assert.match(request.messages[0]!.content, /旧稿的修订回执.*对照上轮指出的原句/u);
      else if (role === 'fact_extract') assert.match(request.messages[0]!.content, /最多选8条会影响读者理解的可查事实/u);
      else if (role === 'fact_check') assert.match(request.messages[0]!.content, /每条只读本条 evidence\.ref/u);
      else if (role === 'outline') {
        assert.match(request.messages[0]!.content, /作者的问题.*sourceReadings.*不把片段分配给预定结论/su);
        assert.match(request.messages[0]!.content, /把这一步的原文选进书签.*按人名或编号分清谁经历了什么/su);
      }
      else if (role === 'draft') {
        assert.ok((collaborationState(request) as any)?.writingPlan);
        assert.ok(!request.messages[0]!.content.includes(buildExpertInstructions(role)), 'writer uses its focused handoff, not stacked generic review instructions');
      }
      else if (role === 'central_revision') assert.ok((collaborationState(request) as any)?.revisionOutputSchema);
      else if (role === 'director' && request.parameters.toolChoice === 'none') {
        assert.equal(collaborationState(request)?.nextStage, null);
        assert.match(request.messages[0]!.content, /所有阶段均已完成/u);
      }
      else if (role) assert.ok(request.messages[0]!.content.includes(buildExpertInstructions(role)), `${role} must receive migrated professional instructions`);
    }
    assert.equal(JSON.stringify(reader.messages).includes("SECRET_OPINION_review_editor"), false);
    const revision = provider.requests.find((request) => request.messages[0]?.content.includes("ACTOR=central_revision"))!;
    assert.match(revision.messages[1]!.content, /taskInstruction.*综合独立意见/u);
    assert.equal(reader.tools?.some((tool) => tool.name === "director_decide") ?? false, false);
    for (const request of provider.requests.filter((request) => !['director', 'outline', 'fact_check', 'fact_extract', 'review_editor', 'review_publish', 'review_reader', 'language_review'].includes(collaborationState(request)?.actor ?? ''))) {
      assert.match(request.messages[1]!.content, /taskInstruction/u);
      assert.match(request.messages[1]!.content, /expectedArtifact/u);
      assert.doesNotMatch(request.messages[0]!.content, /你是 Writing Agent 的主笔|并非已隔离|每个新开始或恢复的执行段/u);
      assert.doesNotMatch(request.messages[1]!.content, /必须先用 read_material/u);
    }
    const languageRequest = provider.requests.find((request) => collaborationState(request)?.stage === "language_review")!;
    const draftRequest = provider.requests.find((request) => collaborationState(request)?.stage === 'draft')!;
    assert.match(draftRequest.messages[0]!.content, /已确认主题作工作标题/u);
    assert.doesNotMatch(draftRequest.messages[0]!.content, /带真实标题/u);
    assert.match(languageRequest.messages[0]!.content, /完整.*正文/u);
    assert.match(languageRequest.messages[0]!.content, /工作说明放在回执，正文自然的归属和有作用的修辞照留/u);
    assert.match(languageRequest.messages[0]!.content, /内部说明只写在audit\/comparison/u);
    const languageState = collaborationState(languageRequest) as any;
    assert.equal(languageState.bodyOutputContract.output, 'complete_article_only');
    assert.equal(languageState.bodyOutputContract.versions.length, 2);
    assert.doesNotMatch(languageRequest.messages[1]!.content, /taskInstruction|expectedArtifact|editorialPlan/u);
    const directorRequest = provider.requests.find(request => collaborationState(request)?.actor === 'director')!;
    assert.match(directorRequest.messages[0]!.content, /不要重复粘贴它们、逐条重述证据、写一份提纲再让提纲专家重写/u);
    const decisions = f.storage.listRunEvents(result.runId).filter((event) => event.type === "tool.completed" && (event.payload.result as any)?.toolName === "director_decide");
    assert.ok(decisions.length >= 9);
    const savedRequests = f.storage.listRequestSnapshots(result.runId);
    const savedReader = savedRequests.find((snapshot) => collaborationState(snapshot.request)?.stage === "review_reader")!;
    assert.ok(savedReader);
    assert.match(savedReader.request.messages[1]!.content, /我喜欢这样的安静/u);
    assert.equal(JSON.stringify(savedReader.request.messages).includes("SECRET_OPINION_review_editor"), false);
    assert.deepEqual(savedReader.toolSchemas, []);
    assert.equal(savedReader.request.tools?.length ?? 0, 0);
    const savedEditor = savedRequests.find((snapshot) => collaborationState(snapshot.request)?.stage === "review_editor")!;
    const readerMarker = f.storage.listArtifactVersions(f.input.projectId, 'report', `workflow:${result.runId}:review_reader`).at(-1);
    assert.ok(readerMarker);
    const review = f.storage.getArtifactVersion(JSON.parse(readerMarker.content).artifactVersionId);
    assert.ok(review);
    assert.ok(collaborationState(savedEditor.request)?.inputVersionIds.includes(JSON.parse(review.content).bodyVersionId));
    assert.equal(f.storage.getRun(result.runId)?.status, "completed");
  } finally { f.close(); }
});

it("rejects wrong director versions and premature finish without writing", async () => {
  class WrongDirector extends CollaborationProvider {
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      const state = collaborationState(request)!;
      const prior = request.messages.filter((m) => m.role === "tool" && m.name === "director_decide");
      if (prior.length >= 2) {
        yield { type: "tool_call_delta", index: 0, id: "ask", name: "director_decide", argumentsDelta: JSON.stringify({ action: "ask", stage: null, reason: "需要用户确认写作方向", questions: ["请确认文章方向。"], inputVersionIds: state.inputVersionIds }) };
        yield { type: "completed", finishReason: "tool_calls" }; return;
      }
      for await (const event of super.providerStream(request)) {
        if (event.type === "tool_call_delta" && event.name === "director_decide") {
          const args = JSON.parse(event.argumentsDelta ?? "{}");
          if (prior.length === 0) args.inputVersionIds = ["wrong-version"];
          else { args.action = "finish"; args.stage = null; }
          yield { ...event, argumentsDelta: JSON.stringify(args) };
        } else yield event;
      }
    }
  }
  const f = setup(new WrongDirector());
  try {
    const result = await f.app.runDraft(f.input);
    const codes = f.storage.listRunEvents(result.runId).filter((e) => e.type === "tool.failed").map((e) => (e.payload.result as any).error.code);
    assert.deepEqual(codes, ["DIRECTOR_INPUT_VERSION_MISMATCH", "DIRECTOR_FINISH_BLOCKED"]);
    assert.equal(f.storage.listArtifactVersions("p", "body", "main").length, 0);
    assert.equal(f.storage.getRun(result.runId)?.status, "waiting_user");
  } finally { f.close(); }
});

it("reworks an outline on the same resumed run and asks for confirmation before any draft", async () => {
  class ReworkProvider extends CollaborationProvider {
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      for await (const event of super.providerStream(request)) {
        if (event.type === "tool_call_delta" && event.name === "director_decide" && request.messages.some((m) => m.role === "user" && m.content.includes("改成对比结构"))) {
          const args = JSON.parse(event.argumentsDelta ?? "{}");
          if (args.stage === "draft") {
            const failed = request.messages.some((m) => m.role === "tool" && m.name === "director_decide" && JSON.parse(m.content).error?.code === "OUTLINE_REWORK_REQUIRED");
            if (failed) { args.action = "rework"; args.stage = "outline"; }
          }
          yield { ...event, argumentsDelta: JSON.stringify(args) };
        } else yield event;
      }
    }
  }
  const provider = new ReworkProvider(); const f = setup(provider, "co_creation");
  try {
    const first = await f.app.runDraft(f.input);
    assert.equal(f.storage.getRun(first.runId)?.status, "waiting_user");
    const serviceAfterRestart = new WritingApplicationService({ storage: f.storage, provider });
    const project = f.storage.inspectProject("p")!;
    const resumed = await serviceAfterRestart.resumeDraft(withCheckpointIntent(f.storage, { ...f.input, expectedProjectRevision: project.revision, runId: first.runId, operationId: "resume-rework", decision: "resume", userInstruction: "提纲改成对比结构" })).result;
    assert.equal(resumed.runId, first.runId);
    assert.equal(f.storage.getRun(first.runId)?.status, "waiting_user", JSON.stringify(resumed));
    assert.equal(f.storage.listArtifactVersions("p", "outline", "main").length, 2);
    assert.equal(f.storage.listArtifactVersions("p", "body", "main").length, 0);
    assert.equal(f.storage.getRun(first.runId)?.usage.majorRevisions, 1);
    const events = f.storage.listRunEvents(first.runId);
    assert.ok(events.some((e) => (e.payload.result as any)?.error?.code === "OUTLINE_REWORK_REQUIRED"));
    const rework = events.find((e) => (e.payload.result as any)?.result?.collaboration?.status === "rework");
    assert.ok((rework?.payload.result as any).result.collaboration.invalidatedStages.includes("fact_check"));
  } finally { f.close(); }
});

it("rejects review cross-reads and body-write tools while preserving the common draft", async () => {
  class IntrusiveReview extends CollaborationProvider {
    injected = false;
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      if (collaborationState(request)?.stage === "review_reader" && !this.injected) {
        this.injected = true;
        for (const [index, call] of [{ name: "read_artifact_version", args: { versionId: "other-review" } }, { name: "submit_writing_stage", args: { stage: "draft", content: "# Unauthorized rewrite" } }].entries()) yield { type: "tool_call_delta", index, id: `attack-${index}`, name: call.name, argumentsDelta: JSON.stringify(call.args) };
        yield { type: "completed", finishReason: "tool_calls" }; return;
      }
      yield* super.providerStream(request);
    }
  }
  const f = setup(new IntrusiveReview());
  try {
    const result = await f.app.runDraft(f.input);
    assert.equal(result.ok, true);
    const denied = f.storage.listRunEvents(result.runId).filter(e => e.type === 'request.failed' && (e.payload.error as any)?.code === 'MODEL_RESPONSE_INVALID');
    assert.equal(denied.length, 1, 'the unoffered write rejects the entire batch before even its cross-read executes');
    assert.equal(f.storage.listArtifactVersions("p", "body", "main").length, 3);
    const reviewInputs = f.storage.listRunEvents(result.runId).map((e) => (e.payload.result as any)?.result?.collaboration).filter((c) => c?.status === "dispatched" && c.actor.startsWith("review_"));
    const draftId = f.storage.listArtifactVersions('p', 'body', 'main')[0]!.id;
    assert.deepEqual(reviewInputs[0].inputVersionIds, [draftId]);
    assert.ok(reviewInputs[1].inputVersionIds.includes(draftId));
  } finally { f.close(); }
});

it('pauses for the author after saving a sourced contradiction and resumes the existing report', async () => {
  const provider = new CollaborationProvider(true);
  const f = setup(provider);
  let bridge: ReturnType<typeof createApplicationBridge> | undefined;
  try {
    const result = await f.app.runDraft(f.input);
    const run = f.storage.getRun(result.runId)!;
    const facts = f.storage.getFactCheckStatus('p');
    assert.equal(result.ok, false);
    assert.equal(run.status, 'waiting_user', JSON.stringify(result));
    assert.equal(run.stopReason, 'FACT_CHECK_BLOCKED');
    assert.equal(facts.assessment?.payload.claims[0]?.matchedEvidenceId, 'E042');
    assert.equal(facts.assessment?.payload.claims[0]?.status, 'CONTRADICTED');
    const events = f.storage.listRunEvents(run.id);
    assert.equal(events.findLast(event => event.type === 'run.waiting_user')?.payload.assessmentId, facts.assessment?.id);
    assert.equal(events.some(event => event.type === 'run.completed' || event.type === 'tool.requested' &&
      event.payload.toolName === 'director_decide' && (event.payload.arguments as { action?: string } | undefined)?.action === 'finish'), false);

    bridge = createApplicationBridge({ service: f.app, workspaceId: 'test', initialProjectId: 'p', initialSessionId: run.sessionId,
      model: { model: 'mock', parameters: {}, providerLabel: 'test', credentialReference: null, budget: f.input.budget } });
    const requests = provider.requests.length;
    await bridge.resumeRun(run.id, 'resume', { operationId: 'view-existing-blocked-facts' });
    assert.equal(provider.requests.length, requests);
    assert.equal(f.storage.listRunEvents(run.id).filter(event => event.type === 'run.resumed').length,
      events.filter(event => event.type === 'run.resumed').length);
    assert.equal(f.storage.getFactCheckStatus('p').assessment?.id, facts.assessment?.id);
    const reports = bridge.getSnapshot().timelineBySession[run.sessionId]?.filter(item => item.id.endsWith(':fact-report'));
    assert.equal(reports?.length, 1);
    assert.ok(reports?.[0]?.kind === 'message' && typeof reports[0].activeDurationMs === 'number');
    bridge.dispose();
    bridge = createApplicationBridge({ service: f.app, workspaceId: 'test', initialProjectId: 'p', initialSessionId: run.sessionId,
      model: { model: 'mock', parameters: {}, providerLabel: 'test', credentialReference: 'test', budget: f.input.budget } });
    const operation = { operationId: 'explicit-recheck-of-blocked-report' };
    const fresh = await bridge.runFactCheck(operation);
    assert.notEqual(fresh.runId, run.id);
    const deadline = Date.now() + 5_000;
    while (f.storage.getRun(fresh.runId)?.status === 'running') {
      assert.ok(Date.now() < deadline, 'explicit recheck did not settle');
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.equal(f.storage.getRun(fresh.runId)?.status, 'completed');
    assert.notEqual(f.storage.getFactCheckStatus('p').assessment?.id, facts.assessment?.id);
    assert.equal(f.storage.getFactCheckStatus('p').snapshot?.bodyVersionId, facts.snapshot?.bodyVersionId);
    assert.equal((await bridge.runFactCheck(operation)).runId, fresh.runId);
    assert.equal(f.storage.getRun(run.id)?.stopReason, 'FACT_CHECK_BLOCKED');
  } finally { bridge?.dispose(); f.close(); }
});

it('keeps a blocked report current until the author accepts a manuscript correction', async () => {
  const f = setup(new CollaborationProvider(true));
  let bridge: ReturnType<typeof createApplicationBridge> | undefined;
  try {
    const result = await f.app.runDraft(f.input);
    const run = f.storage.getRun(result.runId)!;
    assert.equal(run.stopReason, 'FACT_CHECK_BLOCKED');
    const previous = f.storage.getFactCheckStatus('p').assessment!;
    bridge = createApplicationBridge({ service: f.app, workspaceId: 'test', initialProjectId: 'p', initialSessionId: run.sessionId,
      model: { model: 'mock', parameters: {}, providerLabel: 'test', credentialReference: null, budget: f.input.budget } });
    const workspace = bridge.getSnapshot().revisionWorkspace;
    const target = workspace.blocks.find(block => block.content.includes(contradictedArticleQuote))!;
    const proposal = await bridge.proposeRevision({ baseBodyVersionId: workspace.bodyVersionId!,
      instruction: '按原公告把增长率改为9%。',
      edits: [{ type: 'replace', targetBlockId: target.id, baseBlockHash: target.contentHash,
        content: '发布公告称今年增长9%。' }] }, { operationId: 'draft-fact-edit' });
    assert.equal(f.storage.getFactCheckStatus('p').assessment?.id, previous.id);
    assert.equal(bridge.getSnapshot().factCheckWorkspace.status, 'blocked');
    const accepted = await bridge.acceptRevision(proposal.proposalId, { operationId: 'accept-fact-edit' });
    assert.equal(accepted.status, 'created');
    const current = f.storage.getArtifactVersion(accepted.versionId)!;
    assert.match(current.content, /发布公告称今年增长9%/u);
    assert.doesNotMatch(current.content, /增长99%/u);
    assert.equal(f.storage.getFactCheckStatus('p').status, 'stale');
    assert.equal(f.storage.getFactCheckAssessment(previous.snapshotId)?.id, previous.id);
  } finally { bridge?.dispose(); f.close(); }
});

it("keeps director and expert calls inside one budget and discards cancelled expert output", async () => {
  const bounded = setup(new CollaborationProvider());
  try {
    const result = await bounded.app.runDraft({ ...bounded.input, budget: { ...bounded.input.budget, maxModelRequests: 3 } });
    assert.equal(result.ok, false);
    assert.equal(bounded.storage.getRun(result.runId)?.status, "budget_exhausted");
    assert.equal(result.modelRequestCount, 3);
    assert.equal(bounded.storage.listRuns("p").length, 1);
  } finally { bounded.close(); }
  let entered!: () => void; let release!: () => void;
  const expertEntered = new Promise<void>((resolve) => { entered = resolve; });
  const finishExpert = new Promise<void>((resolve) => { release = resolve; });
  class DelayedExpert extends CollaborationProvider {
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      if (collaborationState(request)?.stage === "research") { entered(); await finishExpert; }
      yield* super.providerStream(request);
    }
  }
  const cancelled = setup(new DelayedExpert());
  try {
    const handle = cancelled.app.startDraft(cancelled.input);
    await expertEntered;
    handle.cancel("cancel-expert"); release();
    const result = await handle.result;
    assert.equal(result.ok, false);
    assert.equal(cancelled.storage.getRun(result.runId)?.status, "cancelled");
    assert.equal(cancelled.storage.listArtifactVersions("p", "evidence", "main").length, 0);
  } finally { release(); cancelled.close(); }
});

it("stops an over-budget rework before invalidating completed artifacts", async () => {
  class ReworkWithoutBudget extends CollaborationProvider {
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      for await (const event of super.providerStream(request)) {
        if (event.type === "tool_call_delta" && event.name === "director_decide" && collaborationState(request)?.nextStage === "draft") {
          const args = JSON.parse(event.argumentsDelta ?? "{}"); args.action = "rework"; args.stage = "outline";
          yield { ...event, argumentsDelta: JSON.stringify(args) };
        } else yield event;
      }
    }
  }
  const f = setup(new ReworkWithoutBudget());
  try {
    const result = await f.app.runDraft({ ...f.input, budget: { ...f.input.budget, maxMajorRevisions: 0 } });
    assert.equal(result.ok, false);
    assert.equal(f.storage.getRun(result.runId)?.status, "budget_exhausted");
    assert.equal(f.storage.listArtifactVersions("p", "report", `workflow-invalidated:${result.runId}`).length, 0);
  } finally { f.close(); }
});

it("rejects reworking an uncompleted stage in a new run before charging revision budget", async () => {
  class PrematureRework extends CollaborationProvider {
    attempted = false;
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      const state = collaborationState(request);
      const ready = state?.ready || request.messages.some((message) => message.role === "tool" && message.name === "assess_writing_readiness" && JSON.parse(message.content).result?.status === "ready");
      if (state?.actor === "director" && ready) {
        assert.match(request.messages[0]!.content, /项目已有正文或旧run事实blocked.*不代表本run完成过阶段/u);
        const args = this.attempted ? { action: "ask", stage: null, reason: "需要确认文章方向", questions: ["是否保留当前叙述视角？"] } : { action: "rework", stage: "central_revision", reason: "编辑项目已有正文", questions: [] };
        this.attempted = true;
        yield { type: "tool_call_delta", index: 0, id: `premature-${args.action}`, name: "director_decide", argumentsDelta: JSON.stringify(args) };
        yield { type: "completed", finishReason: "tool_calls" }; return;
      }
      yield* super.providerStream(request);
    }
  }
  const f = setup(new PrematureRework());
  try {
    const previous = f.storage.commitArtifactVersion({ operationId: "previous-run-body", projectId: "p", expectedProjectRevision: f.storage.inspectProject("p")!.revision, kind: "body", logicalKey: "main", baseVersionId: null, requestSnapshotId: null, content: "# 已有稿件\n\n这是新run开始前的正文。", reason: "previous run", actor: { kind: "user", id: "u" } });
    assert.equal(previous.ok, true);
    const result = await f.app.runDraft({ ...f.input, expectedProjectRevision: f.storage.inspectProject("p")!.revision, userInstruction: "请修改当前已有稿件。" });
    assert.equal(f.storage.getRun(result.runId)?.usage.majorRevisions, 0);
    assert.equal(f.storage.listArtifactVersions("p", "report", `workflow-invalidated:${result.runId}`).length, 0);
    const failed = f.storage.listRunEvents(result.runId).find((event) => (event.payload.result as any)?.error?.code === "DIRECTOR_REWORK_NOT_AVAILABLE");
    assert.match((failed?.payload.result as any)?.error?.message ?? "", /nextStage=research.*new run/u);
    assert.equal(f.storage.listRunEvents(result.runId).some((event) => event.payload.toolName === "director_rework"), false);
  } finally { f.close(); }
});

it("waits before rework mutates stages or revision budget when the body was edited externally", async () => {
  let edit!: () => void;
  class StaleRework extends CollaborationProvider {
    edited = false;
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      for await (const event of super.providerStream(request)) {
        if (event.type === "tool_call_delta" && event.name === "director_decide" && collaborationState(request)?.nextStage === "language_review") {
          if (!this.edited) { this.edited = true; edit(); }
          const args = JSON.parse(event.argumentsDelta ?? "{}"); args.action = "rework"; args.stage = "central_revision";
          yield { ...event, argumentsDelta: JSON.stringify(args) };
        } else yield event;
      }
    }
  }
  const f = setup(new StaleRework());
  edit = () => {
    const project = f.storage.inspectProject("p")!;
    assert.equal(f.app.saveBody({ operationId: "external-before-rework", projectId: "p", expectedProjectRevision: project.revision, baseBodyVersionId: project.latestBodyVersionId!, content: "# 用户新稿\n\n保留正文。", reason: "manual", actor: { kind: "user", id: "u" } }).ok, true);
  };
  try {
    const result = await f.app.runDraft(f.input);
    assert.equal(f.storage.getRun(result.runId)?.status, "waiting_user");
    assert.equal(f.storage.getRun(result.runId)?.usage.majorRevisions, 0);
    assert.equal(f.storage.listArtifactVersions("p", "report", `workflow-invalidated:${result.runId}`).length, 0);
  } finally { f.close(); }
});

it("binds omitted director input versions automatically and rejects technical metadata as a user gap", async () => {
  class AutoBindingDirector extends CollaborationProvider {
    injected = false;
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      if (!this.injected) {
        this.injected = true;
        yield { type: "tool_call_delta", index: 0, id: "internal-gap", name: "assess_writing_readiness", argumentsDelta: JSON.stringify({ status: "needs_input", reason: "COLLABORATION_STATE inputVersionIds为空", questions: ["请提供正确inputVersionIds或UUID？"] }) };
        yield { type: "completed", finishReason: "tool_calls" }; return;
      }
      for await (const event of super.providerStream(request)) {
        if (event.type === "tool_call_delta" && event.name === "director_decide") {
          const args = JSON.parse(event.argumentsDelta ?? "{}"); delete args.inputVersionIds;
          yield { ...event, argumentsDelta: JSON.stringify(args) };
        } else yield event;
      }
    }
  }
  const f = setup(new AutoBindingDirector());
  try {
    const result = await f.app.runDraft(f.input);
    assert.equal(result.ok, true, JSON.stringify(result));
    const events = f.storage.listRunEvents(result.runId);
    assert.equal(events.some((e) => e.type === "run.waiting_user"), false);
    assert.ok(events.some((e) => (e.payload.result as any)?.error?.code === "INTERNAL_METADATA_NOT_USER_GAP"));
    const assignments = events.map((e) => (e.payload.result as any)?.result?.collaboration).filter(Boolean);
    assert.deepEqual(assignments[0].inputVersionIds, []);
    assert.ok(assignments.some((a) => a.stage === "outline" && a.inputVersionIds.length === 1));
  } finally { f.close(); }
});

it("pauses immediately on an expert's real gap and never executes its later submission", async () => {
  class ExpertGap extends CollaborationProvider {
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      if (collaborationState(request)?.stage === "draft") {
        yield { type: "tool_call_delta", index: 0, id: "expert-gap", name: "assess_writing_readiness", argumentsDelta: JSON.stringify({ status: "needs_input", reason: "缺少作者要描述的具体场景", questions: ["请描述一次真实的安静场景。"] }) };
        yield { type: "completed", finishReason: "tool_calls" }; return;
      }
      yield* super.providerStream(request);
    }
  }
  const f = setup(new ExpertGap());
  try {
    const result = await f.app.runDraft(f.input);
    assert.equal(f.storage.getRun(result.runId)?.status, "waiting_user");
    assert.equal(f.storage.listRuns("p").length, 1);
    assert.equal(f.storage.listArtifactVersions("p", "body", "main").length, 0);
    assert.equal(f.storage.listRunEvents(result.runId).some((e) => e.payload.callId === "must-not-write"), false);
  } finally { f.close(); }
});

it("retires an old editing baseline after a new draft and binds fact checking to the sole current body", async () => {
  const f = setup(new CollaborationProvider());
  try {
    const project = f.storage.inspectProject("p")!;
    const old = f.storage.commitArtifactVersion({ operationId: "old-report", projectId: "p", expectedProjectRevision: project.revision, kind: "body", logicalKey: "main", baseVersionId: null, requestSnapshotId: null, content: "本稿语言底子良好。建议优先处理措辞。整体可保留。", reason: "previous failed run", actor: { kind: "user", id: "u" } });
    assert.equal(old.ok, true, JSON.stringify(old)); if (!old.ok) return;
    const result = await f.app.runDraft({ ...f.input, expectedProjectRevision: f.storage.inspectProject("p")!.revision, userInstruction: "请重新形成完整文章，不把此前审校报告当成稿件。" });
    assert.equal(result.ok, true, JSON.stringify(result));
    const snapshots = f.storage.listRequestSnapshots(result.runId);
    const fact = snapshots.find((snapshot) => collaborationState(snapshot.request)?.stage === "fact_check")!;
    assert.ok(fact);
    assert.equal(JSON.stringify(fact.request.messages).includes(old.result.versionId), false);
    const state = factInputForModel(fact.request.messages[1]!.content);
    assert.equal(state.factPhase,'extract');
    assert.equal(state.bodyVersionId, f.storage.inspectProject('p')!.latestBodyVersionId);
    assert.equal(state.body, f.storage.getArtifactVersion(state.bodyVersionId)!.content);
    const lateDirector = snapshots.filter((snapshot) => collaborationState(snapshot.request)?.actor === "director").at(-1)!;
    assert.equal(JSON.stringify(lateDirector.request.messages).includes(old.result.versionId), false);
  } finally { f.close(); }
});

it("refuses to overwrite a concurrent user body edit after specialist dispatch", async () => {
  let edit!: () => void;
  class ConcurrentEdit extends CollaborationProvider {
    edited = false;
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      if (collaborationState(request)?.stage === "language_review") {
        if (!this.edited) { this.edited = true; edit(); }
        else {
          yield { type: "tool_call_delta", index: 0, id: "concurrent-edit-question", name: "assess_writing_readiness", argumentsDelta: JSON.stringify({ status: "needs_input", reason: "用户已保存新正文，需要确认修改范围", questions: ["请确认是否基于你刚保存的新正文继续润色？"] }) };
          yield { type: "completed", finishReason: "tool_calls" }; return;
        }
      }
      yield* super.providerStream(request);
    }
  }
  const f = setup(new ConcurrentEdit());
  edit = () => {
    const project = f.storage.inspectProject("p")!;
    const saved = f.app.saveBody({ operationId: "user-edit-inflight", projectId: "p", expectedProjectRevision: project.revision, baseBodyVersionId: project.latestBodyVersionId!, content: "# 用户新稿\n\n保留我的手动修改。", reason: "user editing", actor: { kind: "user", id: "u" } });
    assert.equal(saved.ok, true);
  };
  try {
    const result = await f.app.runDraft(f.input);
    assert.equal(result.ok, false);
    assert.match(f.storage.getArtifactVersion(f.storage.inspectProject("p")!.latestBodyVersionId!)!.content, /保留我的手动修改/u);
    assert.ok(f.storage.listRunEvents(result.runId).some((e) => ['BASE_VERSION_CONFLICT', 'WRITING_READINESS_REQUIRED', 'TOOL_PERMISSION_DENIED'].includes((e.payload.result as any)?.error?.code)), 'a concurrent edit must revoke write permission, invalidate admission or fail write CAS');
  } finally { f.close(); }
});

it('discards a stream with two response identifiers and resumes the same outline only on request', async () => {
  class InterruptedOutline extends CollaborationProvider {
    interrupted = 0;
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      if (collaborationState(request)?.actor === 'outline' && !this.interrupted) {
        this.interrupted++;
        yield { type: 'text_delta', delta: '来自冲突回复的半段提纲' };
        yield { type: 'error', error: { code: 'MODEL_RESPONSE_INVALID', message: '模型流包含冲突的响应 id', retryable: false } };
        return;
      }
      yield* super.providerStream(request);
    }
  }
  const provider = new InterruptedOutline();
  const f = setup(provider);
  const bridge = createApplicationBridge({ service: f.app, workspaceId: 'retry-discarded',
    model: { model: 'mock', providerLabel: 'test', credentialReference: 'test', parameters: {}, budget: f.input.budget } });
  try {
    const result = await f.app.runDraft(f.input);
    const before = f.storage.listRunEvents(result.runId);
    assert.equal(provider.interrupted, 1);
    assert.equal(f.storage.getRun(result.runId)?.stopReason, 'MODEL_RESPONSE_INVALID');
    assert.equal(f.storage.getRun(result.runId)?.status, 'waiting_user');
    assert.equal(before.filter(e => e.type === 'request.dispatch_attempted' && e.payload.actor === 'outline').length, 1);
    assert.equal(f.storage.inspectProject('p')!.latestBodyVersionId, null);
    await bridge.selectSession('p', result.sessionId);
    assert.equal(bridge.getSnapshot().recoverableRuns.find(r => r.runId === result.runId)?.nextStage, 'outline');
    await bridge.resumeRun(result.runId, 'resume', { operationId: 'retry-discarded' });
    for (let i = 0; i < 500 && f.storage.getRun(result.runId)?.status === 'running'; i++)
      await new Promise(resolve => setTimeout(resolve, 10));
    const resumes = f.storage.listRunEvents(result.runId).slice(before.length)
      .filter(e => e.type === 'request.dispatch_attempted').map(e => e.payload.actor);
    assert.equal(resumes.find(actor => actor !== 'director'), 'outline', JSON.stringify(resumes));
    assert.equal(resumes.includes('research'), false);
    assert.ok(provider.requests.every(r => !JSON.stringify(r.messages).includes('来自冲突回复的半段提纲')));
    assert.equal(f.storage.getFactCheckStatus('p').status, 'passed');
  } finally { bridge.dispose(); f.close(); }
});

it('keeps the assigned fact check recoverable when a model reports an unknown stop before any answer', async () => {
  class InterruptedCheck extends CollaborationProvider {
    unavailable = true;
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      if (this.unavailable && collaborationState(request)?.factPhase === 'extract') {
        yield { type: 'response_activity', phase: 'reasoning' };
        yield { type: 'error', error: { code: 'MODEL_RESPONSE_INVALID', message: '模型返回了未知结束原因', retryable: false } };
        return;
      }
      yield* super.providerStream(request);
    }
  }
  const provider = new InterruptedCheck();
  const f = setup(provider);
  const bridge = createApplicationBridge({ service: f.app, workspaceId: 'check-retry',
    model: { model: 'mock', providerLabel: 'test', credentialReference: 'test', parameters: {}, budget: f.input.budget } });
  try {
    const result = await f.app.runDraft(f.input);
    const before = f.storage.listRunEvents(result.runId);
    const bound = f.storage.inspectProject('p')!;
    assert.equal(f.storage.getRun(result.runId)?.stopReason, 'MODEL_RESPONSE_INVALID');
    assert.equal(f.storage.getRun(result.runId)?.status, 'waiting_user');
    assert.notEqual(f.storage.getFactCheckStatus('p').status, 'passed');
    await bridge.selectSession('p', result.sessionId);
    assert.equal(bridge.getSnapshot().recoverableRuns.find(r => r.runId === result.runId)?.nextStage, 'fact_check');
    provider.unavailable = false;
    await bridge.resumeRun(result.runId, 'resume', { operationId: 'retry-extraction' });
    for (let i = 0; i < 500 && f.storage.getRun(result.runId)?.status === 'running'; i++)
      await new Promise(resolve => setTimeout(resolve, 10));
    const resumed = f.storage.listRunEvents(result.runId).slice(before.length);
    const next = resumed.find(e => e.type === 'request.dispatch_attempted')?.payload;
    assert.equal(next?.actor, 'fact_extract');
    assert.equal(next?.fixedFactBinding, before.findLast(e => e.type === 'request.dispatch_attempted')?.payload.fixedFactBinding);
    assert.equal(f.storage.inspectProject('p')!.latestBodyVersionId, bound.latestBodyVersionId);
    assert.equal(f.storage.getFactCheckStatus('p').status, 'passed');
  } finally { bridge.dispose(); f.close(); }
});

it("rejects fact output when its bound body changed during the expert request", async () => {
  let edit!: () => void;
  class FactEdit extends CollaborationProvider {
    edited = false;
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      if (collaborationState(request)?.stage === "fact_check") {
        if (!this.edited) { this.edited = true; edit(); }
        else {
          yield { type: "tool_call_delta", index: 0, id: "fact-edit-question", name: "assess_writing_readiness", argumentsDelta: JSON.stringify({ status: "needs_input", reason: "核查期间正文已更新", questions: ["请确认以刚保存的正文重新核查？"] }) };
          yield { type: "completed", finishReason: "tool_calls" }; return;
        }
      }
      yield* super.providerStream(request);
    }
  }
  const f = setup(new FactEdit());
  edit = () => {
    const project = f.storage.inspectProject("p")!;
    assert.equal(f.app.saveBody({ operationId: "edit-during-fact", projectId: "p", expectedProjectRevision: project.revision, baseBodyVersionId: project.latestBodyVersionId!, content: "# 新数据\n\n增长99%。", reason: "manual", actor: { kind: "user", id: "u" } }).ok, true);
  };
  try {
    const result = await f.app.runDraft(f.input);
    assert.equal(result.ok, false);
    assert.notEqual(f.storage.getFactCheckStatus("p").status, "passed");
    assert.equal(f.storage.getRun(result.runId)?.stopReason, 'FACT_INPUTS_CHANGED');
    assert.ok(f.storage.listRunEvents(result.runId).some(e=>e.type==='tool.failed' &&
      (e.payload.result as any)?.error?.code==='FACT_INPUTS_CHANGED'));
  } finally { f.close(); }
});

it("reconstructs a legacy run baseline from pre-start history, not the resumed current pointer", async () => {
  for (const changedAfterStart of [false, true]) {
  const f = setup(new CollaborationProvider());
  try {
    const prior = f.storage.commitArtifactVersion({ operationId: "legacy-body", projectId: "p", expectedProjectRevision: f.storage.inspectProject("p")!.revision, kind: "body", logicalKey: "main", baseVersionId: null, requestSnapshotId: null, content: "# 旧基线\n\n旧稿。", reason: "old body", actor: { kind: "user", id: "u" } });
    assert.equal(prior.ok, true); if (!prior.ok) return;
    f.storage.createSession({ sessionId: "legacy-session", projectId: "p", purpose: "writing-pack:draft" });
    f.storage.startRun({ runId: "legacy-run", sessionId: "legacy-session", projectId: "p", planVersion: "writing-pack-v1", budget: f.input.budget });
    if (changedAfterStart) assert.equal(f.app.saveBody({ operationId: "legacy-later-edit", projectId: "p", expectedProjectRevision: f.storage.inspectProject("p")!.revision, baseBodyVersionId: prior.result.versionId, content: "# 用户新正文\n\n这个新版本未经旧run授权。", reason: "manual edit", actor: { kind: "user", id: "u" } }).ok, true);
    f.storage.pauseRun({ projectId: "p", runId: "legacy-run", operationId: "pause-legacy", reason: "CO_CREATION_CHECKPOINT" });
    const result = await f.app.resumeDraft(withCheckpointIntent(f.storage, { ...f.input, expectedProjectRevision: f.storage.inspectProject("p")!.revision, runId: "legacy-run", operationId: "resume-legacy", decision: "resume", userInstruction: "基于中断前的稿件继续完善。" })).result;
    if (changedAfterStart) {
      assert.equal(result.ok, false);
      assert.equal(f.storage.getRun("legacy-run")!.status, "waiting_user");
      assert.match(f.storage.getArtifactVersion(f.storage.inspectProject("p")!.latestBodyVersionId!)!.content, /未经旧run授权/u);
      continue;
    }
    assert.equal(result.ok, true, JSON.stringify(result));
    const assignment = f.storage.listRunEvents("legacy-run").map((event) => (event.payload.result as any)?.result?.collaboration).find((item) => item?.stage === "draft");
    assert.equal(assignment.expectedBodyVersionId, prior.result.versionId);
  } finally { f.close(); }
  }
});

for (const scenario of ['fde-alias', 'mixed-invalid', 'all-unusable', 'redundant-closing-tag'] as const) {
  it(`continues from research without a repeated model submission (${scenario})`, async () => {
    const ledger = compactResearch();
    const originalClaims = ledger.claims.slice(0, 12).map((claim, index) => ({ ...claim, evidence_id: `E${String(index + 1).padStart(3, '0')}` }));
    const plan = editorialPlanFixture(originalClaims.map(claim => claim.evidence_id));
    const fdePlan = { ...plan, materialDecisions: plan.materialDecisions.map(({ evidenceId, ...decision }) => ({ ...decision, evidence_id: evidenceId })) };
    const invalidClaim = { ...originalClaims[0]!, source_quote: '', verification_status: 'illustrative_only' };
    const submitted = scenario === 'fde-alias' ? JSON.stringify({ ...ledger, claims: originalClaims, editorialPlan: fdePlan })
      : scenario === 'mixed-invalid' ? { ...ledger, claims: [invalidClaim, ...originalClaims.slice(1)], editorialPlan: fdePlan }
        : scenario === 'all-unusable' ? { sources: ledger.sources, claims: [invalidClaim], notes: '', editorialPlan: { malformed: true } }
          : JSON.stringify({ ...ledger, claims: originalClaims, editorialPlan: plan }) + '</content>';
    const provider = new CompactResearchProvider(submitted);
    const f = setup(provider, 'co_creation');
    try {
      const result = await f.app.runDraft(f.input);
      const events = f.storage.listRunEvents(result.runId);
      const evidenceId = f.storage.inspectProject('p')!.currentEvidenceVersionId;
      assert.ok(evidenceId, 'research must save its usable subset before stepping into outline');
      const saved = f.storage.getArtifactVersion(evidenceId)!;
      const payload = JSON.parse(saved.content);
      const survivingIds = scenario === 'fde-alias' || scenario === 'redundant-closing-tag' ? originalClaims.map(claim => claim.evidence_id)
        : scenario === 'mixed-invalid' ? originalClaims.slice(1).map(claim => claim.evidence_id) : [];
      assert.deepEqual([...parseEvidenceLedger(saved.content).evidenceIds], survivingIds);
      if (survivingIds.length) {
        assert.deepEqual(payload.editorialPlan.materialDecisions.map((decision: { evidenceId: string }) => decision.evidenceId), survivingIds);
        assert.deepEqual(payload.editorialPlan.angles[0].supportingEvidenceIds, survivingIds);
      }
      assert.doesNotMatch(saved.content, /这条残缺断言不能入账|illustrative_only/u);
      assert.equal(provider.requests.filter(request => collaborationState(request)?.actor === 'research').length, 1);
      assert.ok(provider.requests.some(request => collaborationState(request)?.actor === 'outline'));
      assert.equal(events.findLast(event => event.type === 'run.waiting_user')?.payload.stage, 'outline');
      await f.app.resumeDraft(withCheckpointIntent(f.storage, {
        ...f.input, runId: result.runId, operationId: 'accept-recovered-research-outline',
        expectedProjectRevision: f.storage.inspectProject('p')!.revision,
        decision: 'resume', userInstruction: '继续',
      })).result;
      assert.ok(provider.requests.some(request => collaborationState(request)?.actor === 'draft'));
      assert.equal(f.storage.listRunEvents(result.runId).findLast(event => event.type === 'run.waiting_user')?.payload.stage, 'draft');
      assert.notEqual(f.storage.getFactCheckStatus('p').status, 'passed');
    } finally { f.close(); }
  });
}

it('keeps a truncated research submission out of both the ledger and the stage-complete marker', async () => {
  const provider = new CompactResearchProvider('{"sources":[],"claims":[{"claim_text":"这条残缺断言不能入账"');
  const f = setup(provider, 'co_creation');
  try {
    const result = await f.app.runDraft(f.input);
    const events = f.storage.listRunEvents(result.runId);
    assert.ok(events.some(e => e.type === 'tool.failed' && (e.payload.result as any)?.error?.code === 'RESEARCH_CONTENT_INVALID'));
    assert.equal(f.storage.inspectProject('p')!.currentEvidenceVersionId, null);
    assert.deepEqual(f.storage.listArtifactVersions('p', 'report', `workflow:${result.runId}:research`), []);
    assert.ok(!provider.requests.some(r => collaborationState(r)?.actor === 'outline'));
  } finally { f.close(); }
});

it('final-publication draft repairs only the flagged paragraph, without replaying the full draft', async () => {
  const stop = new AbortController();
  const draft = '# 夏天的末班车\n\n小陈每天夜里十点下班。\n\n他把一张时刻表贴在车棚。\n\n手头的材料不能说明乘客是谁。\n\n下一班车快进站了。\n\n红伞还靠在最后一排。';
  const replacement = '司机只记得那把红伞。';
  let first = 0;
  let corrected = 0;
  class LocalDraft extends CollaborationProvider {
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      if (request.messages[0]?.content.includes('只修初稿中标明的段落')) {
        const message = request.messages.map(m => m.content).join('');
        assert.match(message, /手头的材料/u);
        assert.doesNotMatch(message, /小陈每天夜里|红伞还靠/u);
        assert.match(request.messages[0]!.content, /correction.*references.*写错的据原文纠正/u);
        assert.match(request.messages[0]!.content, /保住原有主语.*同一批.*舍去推断/u);
        assert.equal(JSON.parse(request.messages[1]!.content).references, undefined);
        corrected++;
        yield { type: 'text_delta', delta: JSON.stringify({ p4: replacement }) };
        yield { type: 'completed', finishReason: 'stop' };
        return;
      }
      const state = collaborationState(request);
      if (state?.stage === 'draft') {
        first++;
        yield* publicStageFixtureEvents(request, 'submit_writing_stage', { stage: 'draft', content: draft })!;
        return;
      }
      if (state?.actor === 'review_editor') { stop.abort(); return; }
      yield* super.providerStream(request);
    }
  }
  const f = setup(new LocalDraft(), 'autonomous', 0, 'quick', undefined, 'pasted_text', 'conversation', true);
  try {
    const run = await f.app.runDraft({ ...f.input, signal: stop.signal });
    assert.equal(f.storage.getRun(run.runId)?.status, 'cancelled');
    assert.deepEqual([first, corrected], [1, 1]);
    assert.equal(f.storage.listArtifactVersions('p', 'body', 'main').at(-1)?.content,
      draft.replace('手头的材料不能说明乘客是谁。', replacement));
  } finally { f.close(); }
});

it('routes a plain continuation back to the paused assignment after a legacy gateway upgrade without a discussion loop', async () => {
  class Maintenance extends CollaborationProvider {
    offline = true;
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      if (this.offline && collaborationState(request)?.actor === 'review_editor') {
        yield { type: 'error', error: { code: 'MODEL_RESPONSE_INVALID', message: '模型服务在流中报告错误',
          providerDetail: 'HTTP 503 gateway_upgrading', retryable: false } };
        return;
      }
      yield* super.providerStream(request);
    }
  }
  const provider = new Maintenance();
  const f = setup(provider, 'co_creation');
  const bridge = createApplicationBridge({ service: f.app, workspaceId: 'gateway-test',
    model: { model: 'mock', providerLabel: 'test', credentialReference: 'test', parameters: {}, budget: f.input.budget } });
  try {
    const first = await f.app.runDraft(f.input);
    for (const stage of ['outline', 'draft']) {
      await f.app.resumeDraft(withCheckpointIntent(f.storage, { ...f.input, runId: first.runId, decision: 'resume',
        operationId: 'approve-' + stage, expectedProjectRevision: f.storage.inspectProject('p')!.revision })).result;
    }
    await bridge.selectSession('p', first.sessionId);
    const snapshot = bridge.getSnapshot();
    const recovery = snapshot.recoverableRuns.find(item => item.runId === first.runId);
    assert.equal(recovery?.stopReason, 'PROVIDER_UNAVAILABLE');
    assert.equal(recovery?.modelFailure?.evidence?.responseIssue, 'gateway_maintenance');
    assert.equal(recovery?.canResumeByMessage, true);
    const length = f.storage.listRunEvents(first.runId).length;
    provider.offline = false;
    const answer = await bridge.sendMessage('继续', { operationId: 'retry-natural' });
    assert.equal(answer.runId, first.runId);
    const deadline = Date.now() + 10000;
    while (f.storage.getRun(first.runId)?.status === 'running') {
      if (Date.now() > deadline) throw new Error('retry did not settle');
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    const after = f.storage.listRunEvents(first.runId).slice(length);
    assert.equal(after.find(e => e.type === 'run.resumed')?.payload.preservePendingAssignment, true);
    assert.equal(after.find(e => e.type === 'run.resumed')?.payload.resumeMessage, '继续');
    assert.deepEqual(after.filter(e => e.type === 'request.dispatch_attempted' && e.payload.actor !== 'director').map(e => e.payload.actor), ['review_editor']);
    assert.equal(after.at(-1)?.payload.stage, 'review_editor');
  } finally { bridge.dispose(); f.close(); }
});
