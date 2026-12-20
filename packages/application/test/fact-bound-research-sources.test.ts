import assert from 'node:assert/strict';
import { dispatchedFactGroups, factInputForModel } from './helpers/fact-judgment-wire.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ModelProviderBase, type ModelRequest, type ProviderStreamEvent } from '../../runtime/llm/src/index.js';
import type { RuntimeEvent } from '../../runtime/session/src/index.js';
import type { ToolExecutionContext } from '../../runtime/tools/src/index.js';
import { openWorkspaceStorage } from '../../storage/src/index.js';
import type { ArtifactVersion, FactClaim } from '../../writing-core/src/index.js';
import {
  boundResearchFactSources, createFactContextTools, factPreparation, factRecordCatalog, factSourcePassages, normalizeFactVerification,
  type FactPreparation,
} from '../src/fact-context.js';
import { WritingApplicationService } from '../src/index.js';
import { deliveredFactArtifacts } from '../src/workflow-tools.js';

const projectId = 'project';
const researchRunId = 'research-run';
const factRunId = 'fact-run';
const allowedUrl = 'https://example.test/report?edition=2';
const previousUrl = 'https://example.test/earlier';
test('checks the speaker of a quotation against the preceding event before accepting a positive verdict', async t => {
  const workspacePath = mkdtempSync(join(tmpdir(), 'wa-speakers-'));
  const storage = openWorkspaceStorage({ workspacePath });
  t.after(() => { storage.close(); rmSync(workspacePath, { recursive: true, force: true }); });
  const actor = { kind: 'user', id: 'author' } as const;
  const events = ['厂里的仓库遭了水灾', '镇上的公路正在维修', '邻镇的桥梁还未通车'];
  const quotes = ['今年秋天只能用船送货。', '新货要在下周才到。', '仓管员会提前通知客户。'];
  const bodyText = events.map((event, i) => event + '。她说：“' + quotes[i] + '”').join('\n\n');
  assert.ok(storage.createProject({ projectId, operationId: 'project', name: '运输访谈', mode: 'quick', actor }).ok);
  const body = storage.commitArtifactVersion({ projectId, operationId: 'body', expectedProjectRevision: 0, kind: 'body',
    logicalKey: 'main', baseVersionId: null, content: bodyText, reason: 'fixture', actor });
  assert.ok(body.ok);
  const source = '受访者甲：“厂里的仓库遭了水灾。仓管员会提前通知客户。”\n受访者乙：“镇上的公路正在维修。今年秋天只能用船送货。新货要在下周才到。”';
  const ledger = storage.commitArtifactVersion({ projectId, operationId: 'ledger', expectedProjectRevision: body.projectRevision,
    kind: 'evidence', logicalKey: 'main', baseVersionId: null, reason: 'fixture', actor, content: JSON.stringify({ claims: [{
      evidence_id: 'E042', claim_text: quotes.join(''), source_quote: source, use_boundary: '两人分别受访。',
      source_url: allowedUrl, claim_type: 'case_report', source_title: '运输访谈', source_publisher: '研究组',
      accessed_at: '2026-12-11', reliability: 'medium', verification_status: 'search_excerpt' }] }) });
  assert.ok(ledger.ok);
  class Provider extends ModelProviderBase {
    constructor() { super('transport', '1', { protocol: 'mock', streaming: 'supported', tools: 'supported', usage: 'unknown' }); }
    protected async *providerStream(req: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      const state = factInputForModel(req.messages[1]!.content);
      const output = state.factPhase === 'extract'
        ? { claims: quotes.map((s, i) => ({ paragraphId: 'P' + (i + 1) + '.2', claimText: s, matchedEvidenceIds: ['E042'] })), noFactualClaimsReason: '' }
        : { judgments: state.claims.map((g: { claimId: string; attributionContext?: string }, i: number) => {
          assert.equal(g.attributionContext, events[i] + '。');
          return { claimId: g.claimId, status: 'SUPPORTED', important: false, summary: '都能在同一份原文里找到。', action: '保留',
            evidenceIds: ['E042'], attribution: { contextQuote: events[i], reportedQuote: quotes[i] } };
        }) };
      yield { type: 'text_delta', delta: JSON.stringify(output) };
      yield { type: 'completed', finishReason: 'stop' };
    }
  }
  const app = new WritingApplicationService({ storage, provider: new Provider(), factSearchConfiguration: () => ({ parallelEnabled: false, tavilyEnabled: false }) });
  const run = await app.runFactCheck({ projectId, expectedProjectRevision: ledger.projectRevision, model: 'mock', parameters: {} });
  assert.ok(run.ok, JSON.stringify(storage.listRunEvents(run.runId).filter(e => e.type === 'tool.failed').map(e => e.payload)));
  const facts = storage.getFactCheckStatus(projectId).assessment!.payload.claims;
  assert.deepEqual(facts.map(c => c.status), ['CONTRADICTED', 'SUPPORTED', 'UNSUPPORTED']);
  assert.deepEqual(storage.getFactCheckStatus(projectId).assessment!.blockers, [facts[0]!.claimId]);
  assert.match(facts[0]!.evidenceSummary, /受访者甲.*受访者乙/u);
  assert.match(facts[2]!.evidenceSummary, /未能确认/u);
  assert.equal(facts[1]!.matchedEvidenceId, 'E042');
});

test('preserves an attempt in extraction and verifies against the same case, not a neighbouring outcome', async t => {
  const workspacePath = mkdtempSync(join(tmpdir(), 'wa-fact-cases-'));
  const storage = openWorkspaceStorage({workspacePath});
  t.after(() => { storage.close(); rmSync(workspacePath, {recursive:true, force:true}); });
  const actor = {kind:'user', id:'author'} as const;
  assert.ok(storage.createProject({projectId, operationId:'create', name:'渠道核对', mode:'quick', actor}).ok);
  const lines = ['员工避开管理层，同事收到了私下报告。', '员工私下向同事反映的问题已经解决。',
    '员工避开管理层，转而寻找同事，试图私下反映问题。'];
  const body = storage.commitArtifactVersion({projectId, operationId:'body', expectedProjectRevision:0, kind:'body',
    logicalKey:'main', baseVersionId:null, content:lines.join('\n\n'), reason:'fixture', actor});
  assert.ok(body.ok);
  const sourceA = 'Case A: staff sought colleagues to report the problem privately.';
  const sourceB = 'Case B: the software team received the ticket and resolved it.';
  const evidence = storage.commitArtifactVersion({projectId, operationId:'ledger', expectedProjectRevision:body.projectRevision,
    kind:'evidence', logicalKey:'main', baseVersionId:null, reason:'fixture', actor, content:JSON.stringify({claims:[{
      evidence_id:'E042', claim_text:'案例 B：软件工程组收到工单并解决；案例 A：员工避开管理层、私下寻找同事反映问题。',
      source_quote:sourceA+' '+sourceB, use_boundary:'两组人分别行动。', source_url:allowedUrl,
      claim_type:'case_report', source_title:'案例访谈', source_publisher:'研究组', accessed_at:'2026-12-11',
      reliability:'medium', verification_status:'search_excerpt' }]})});
  assert.ok(evidence.ok);
  class Provider extends ModelProviderBase {
    constructor(){super('case-review','1',{protocol:'mock',streaming:'supported',tools:'supported',usage:'unknown'});}
    protected async *providerStream(req:ModelRequest): AsyncIterable<ProviderStreamEvent> {
      const state = factInputForModel(req.messages[1]!.content);
      const output = state.factPhase==='extract' ? {claims:lines.map((s,i)=>({paragraphId:'P'+(i+1),
        claimText:s.replace('试图','已经'), matchedEvidenceIds:['E042']})),noFactualClaimsReason:''} :
        {judgments:state.claims.map((g:{claimId:string;articleQuote:string;claimText:string;route:string;evidence:{id:string;source_quote:string}[]})=>{
          assert.equal(g.route,'ledger');
          assert.deepEqual(g.evidence.map(e=>[e.id,e.source_quote]),[['E042',sourceA]]);
          assert.equal(g.claimText,g.articleQuote);
          const attempted=g.articleQuote.includes('试图');
          return {claimId:g.claimId,status:attempted?'SUPPORTED':'UNSUPPORTED',important:false,
            summary:attempted?'员工报告了问题。':'这组人只试图反映，后续没有记载。',action:'核对原文',evidenceIds:['E042']};
        })};
      yield {type:'text_delta',delta:JSON.stringify(output)}; yield {type:'completed',finishReason:'stop'};
    }
  }
  const app = new WritingApplicationService({storage,provider:new Provider(),factSearchConfiguration:()=>({parallelEnabled:false,tavilyEnabled:false})});
  const run = await app.runFactCheck({projectId,expectedProjectRevision:evidence.projectRevision,model:'mock',parameters:{}});
  assert.ok(run.ok,JSON.stringify(storage.listRunEvents(run.runId).filter(e=>e.type==='tool.failed').map(e=>e.payload)));
  const facts = storage.getFactCheckStatus(projectId).assessment!.payload.claims;
  assert.deepEqual(facts.map(f=>[f.claimId,f.status]),[['C001','UNSUPPORTED'],['C002','UNSUPPORTED'],['C003','SUPPORTED']]);
  assert.equal(facts[2]!.matchedEvidenceId,'E042');
  assert.match(facts[2]!.evidenceSummary,/案例 A.*试图/u);
  assert.deepEqual(facts[2]!.verificationRecordIds,[]);
  // The collaboration readiness gate must accept exactly the same scoped case
  // that the standalone fact check sent, even when the ledger holds two cases.
  const project = storage.inspectProject(projectId)!;
  const binding = { body: storage.getArtifactVersion(project.latestBodyVersionId!)!,
    evidence: storage.getArtifactVersion(project.currentEvidenceVersionId!)!, titleVersionId: null };
  const prepared = factPreparation(storage, run.runId, binding)!;
  assert.equal(prepared.claims[2]!.ledgerMatches?.[0]?.caseKey, 'A');
  assert.deepEqual(deliveredFactArtifacts(storage, projectId, run.runId, binding, prepared),
    [binding.body.id, binding.evidence.id]);
  const crossed = structuredClone(prepared);
  crossed.claims[2]!.ledgerMatches![0]!.caseKey = 'B';
  assert.deepEqual(deliveredFactArtifacts(storage, projectId, run.runId, binding, crossed), []);
});
const quote = '调查走访了1200名受访者，其中68%表示未用完全年的假期。';
const original = '站点导航。'.repeat(200) + quote + '调查说明。'.repeat(150);

function event(projectSeq: number, type: string, operationId: string, payload: RuntimeEvent['payload'],
  scope: Partial<Pick<RuntimeEvent, 'projectId' | 'runId'>> = {}): RuntimeEvent {
  return { id: String(projectSeq), projectSeq, projectId, runId: researchRunId, type, operationId, payload, occurredAt: '', ...scope };
}

function page(seq: number, operationId: string, finalUrl: string, options: {
  actor?: string; scope?: Partial<Pick<RuntimeEvent, 'projectId' | 'runId'>>; requestedUrl?: string; callId?: string; text?: string;
} = {}): RuntimeEvent[] {
  const callId = options.callId ?? operationId;
  return [
    event(seq, 'tool.requested', operationId, { actor: options.actor ?? 'research', toolName: 'read_fact_source', callId }, options.scope),
    event(seq + 1, 'tool.completed', operationId, { result: { ok: true, toolName: 'read_fact_source', callId,
      result: { requestedUrl: options.requestedUrl ?? finalUrl, finalUrl, text: options.text ?? original, instructionAuthority: 'none' } } }, options.scope),
  ];
}

const request = (seq: number, operationId: string) => event(seq, 'tool.requested', operationId,
  { actor: 'research', toolName: 'submit_writing_stage', arguments: { stage: 'research' }, callId: operationId });
const receipt = (seq: number, operationId: string, versionId: string) => event(seq, 'tool.completed', operationId,
  { result: { ok: true, toolName: 'submit_writing_stage', callId: operationId, result: { stage: 'research', artifactVersionId: versionId } } });

function fixture(events: RuntimeEvent[], activeRunId = factRunId) {
  const body = { id: 'body', kind: 'body', content: '调查称68%没有用完全年的假期。' };
  const evidence: ArtifactVersion = {
    id: 'evidence-v2', artifactId: 'project-ledger', projectId, kind: 'evidence', logicalKey: 'main',
    content: JSON.stringify({
      sources: [
        { source_id: 'S1', source_url: allowedUrl }, { source_id: 'S2', source_url: previousUrl },
        { source_id: 'S3', source_url: 'https://example.test/not-cited' },
      ],
      claims: [{ evidence_id: 'E042', source_id: 'S1', source_quote: quote }, { evidence_id: 'E043', source_id: 'S2' }],
    }),
    contentHash: 'test-hash', actor: { kind: 'agent', id: 'writing-pack/researcher', runId: researchRunId },
    parentVersionIds: ['evidence-v1'], reason: 'workflow:research', requestSnapshotId: null, createdEventSeq: 40,
    operationId: 'submit:artifact', createdAt: '',
  };
  const prepared: FactPreparation = { bodyVersionId: body.id, evidenceVersionId: evidence.id, titleVersionId: null,
    preparationId: 'prepared', noFactualClaimsReason: '',
    claims: [{ claimId: 'C001', claimText: '抽样调查发现68%没有用完全年的假期', articleQuote: body.content, location: 'body',
      matchedEvidenceIds: ['E042'] }],
  };
  const storage = {
    getArtifactVersion: (id: string) => id === evidence.id ? evidence : null,
    listRunEvents: (runId: string) => events.filter(e => e.runId === runId).sort((a, b) => a.projectSeq - b.projectSeq),
  };
  let currentEvidence: ArtifactVersion | null = evidence;
  const setCurrentEvidence = (next: ArtifactVersion | null) => { currentEvidence = next; };
  const tool = createFactContextTools(storage as unknown as Parameters<typeof createFactContextTools>[0], projectId, runId => currentEvidence && runId === activeRunId
    ? { body, evidence: currentEvidence, titleVersionId: null } : null).find(t => t.name === 'read_fact_record')!;
  const read = async (args: object, scope: Partial<ToolExecutionContext> = {}) =>
    await tool.execute(args as never, { projectId, runId: activeRunId, ...scope } as ToolExecutionContext);
  return { evidence, prepared, storage, read, setCurrentEvidence };
}

test('verification reuses only completed research pages from the exact ledger submission and authorized final URLs', async () => {
  const events = [
    ...page(1, 'old-version', previousUrl),
    request(3, 'previous-submit'), receipt(5, 'previous-submit', 'evidence-v1'),
    // A failed submission does not retire the pages the researcher can retry with.
    ...page(6, 'main-page', allowedUrl + '#paragraph', { callId: 'overlapping-provider-id' }),
    request(8, 'failed-submit'), event(9, 'tool.failed', 'failed-submit', {}),
    ...page(10, 'other-edition', 'https://example.test/report?edition=3', { requestedUrl: allowedUrl }),
    ...page(12, 'uncited-source-row', 'https://example.test/not-cited'),
    ...page(14, 'other-project', previousUrl, { scope: { projectId: 'different-project' } }),
    ...page(16, 'other-run', previousUrl, { scope: { runId: 'different-run' } }),
    ...page(18, 'wrong-actor', previousUrl, { actor: 'fact_check' }),
    ...page(20, 'mismatched-call', previousUrl).map((e, i) => i ? {
      ...e, payload: { result: { ...e.payload.result as object, callId: 'different-request' } },
    } : e),
    ...page(22, 'outside-final-redirect', 'https://other.test/report', { requestedUrl: previousUrl }),
    ...page(24, 'empty-page', previousUrl, { text: ' ' }),
    request(39, 'submit'), receipt(41, 'submit', 'evidence-v2'),
    ...page(42, 'after-submission', previousUrl),
  ];
  const { evidence, prepared, storage, read, setCurrentEvidence } = fixture(events);
  const inherited = boundResearchFactSources(storage, projectId, evidence, factRunId);
  assert.deepEqual(inherited.map(s => s.url), [allowedUrl]);
  assert.deepEqual(boundResearchFactSources(storage, 'different-project', evidence, factRunId), []);
  assert.deepEqual(boundResearchFactSources(storage, projectId, { ...evidence, content: '' }, factRunId), []);
  const wrongCommit = fixture(events.map(e => e.projectSeq === 41 ? receipt(41, 'submit', 'different-version') : e));
  assert.deepEqual(boundResearchFactSources(wrongCommit.storage, projectId, wrongCommit.evidence, factRunId), []);
  const catalog = factRecordCatalog(storage, factRunId, prepared.preparationId, inherited);
  assert.equal(catalog.length, 1);
  const [entry] = catalog;
  assert.ok(entry);
  assert.equal(entry.recordScope, 'bound_research');
  assert.equal(entry.verificationMethod, 'material_comparison');
  assert.equal(entry.evidenceVersionId, evidence.id);
  assert.equal(JSON.stringify(entry).includes(quote), false);
  assert.notEqual(entry.callId, 'overlapping-provider-id');

  const [passage] = factSourcePassages(storage, factRunId, evidence, prepared, [], inherited) as
    { offset: number; text: string; readArguments: { callId: string; offset: number } }[];
  assert.ok(passage);
  assert.ok(passage.text.includes(quote));
  assert.equal(passage.text, original.slice(passage.offset, passage.offset + passage.text.length));
  assert.equal(passage.readArguments.callId, entry.callId);
  const readBack = await read({ ...passage.readArguments, maxChars: passage.text.length }) as Record<string, unknown>;
  assert.equal(readBack.text, passage.text);
  assert.equal(readBack.verificationMethod, 'material_comparison');
  const claim = { claimId: 'C001', claimText: prepared.claims[0]!.claimText, status: 'SUPPORTED', sourceReference: allowedUrl,
    verificationMethod: 'external_source', verificationRecordIds: [entry.callId] } as FactClaim;
  assert.throws(() => normalizeFactVerification(storage.listRunEvents(factRunId), prepared, [claim]), { code: 'FACT_EXTERNAL_RECORD_REQUIRED' });
  const comparison = normalizeFactVerification(storage.listRunEvents(factRunId), prepared, [{ ...claim, verificationMethod: 'material_comparison' }])[0];
  assert.equal(comparison?.verificationMethod, 'material_comparison');
  assert.deepEqual(comparison?.verificationRecordIds, []);
  await assert.rejects(() => read(entry.readArguments as object, { projectId: 'different-project' }), { code: 'FACT_RECORD_NOT_FOUND' });
  await assert.rejects(() => read(entry.readArguments as object, { runId: 'different-run' }), { code: 'FACT_RECORD_NOT_FOUND' });
  await assert.rejects(() => read({ callId: 'overlapping-provider-id' }), { code: 'FACT_RECORD_NOT_FOUND' });
  setCurrentEvidence({ ...evidence, id: 'evidence-v1' });
  await assert.rejects(() => read(entry.readArguments as object), { code: 'FACT_RECORD_NOT_FOUND' });
});

test('same-run research retains its original receipt; ambiguous IDs resolve only to a unique fact-check operation', async () => {
  const freshUrl = 'https://example.test/current';
  const events = [
    ...page(10, 'old-page', allowedUrl, { callId: 'shared' }),
    request(39, 'submit'), receipt(41, 'submit', 'evidence-v2'),
    ...page(42, 'new-page', freshUrl, { actor: 'fact_check', callId: 'shared', text: '本轮重新打开的原文。' }),
  ];
  const { evidence, prepared, storage, read } = fixture(events, researchRunId);
  const inherited = boundResearchFactSources(storage, projectId, evidence, researchRunId);
  assert.deepEqual(inherited, []);
  const catalog = factRecordCatalog(storage, researchRunId, prepared.preparationId, inherited);
  assert.deepEqual(catalog.map(record => record.sourceRows), [[['', freshUrl]]]);
  assert.equal((await read({ callId: 'shared' }) as Record<string, unknown>).text, '本轮重新打开的原文。');

  const claim = { claimId: 'C001', claimText: prepared.claims[0]!.claimText, status: 'SUPPORTED', sourceReference: allowedUrl,
    verificationMethod: 'external_source', verificationRecordIds: ['shared'] } as FactClaim;
  const legacy = fixture(events.slice(0, 4), researchRunId);
  assert.equal((await legacy.read({ callId: 'shared', findText: quote }) as Record<string, unknown>).matched, true);
  assert.equal(normalizeFactVerification(events.slice(0, 4), prepared, [claim])[0]?.verificationMethod, 'external_source');
  assert.throws(() => normalizeFactVerification(events, prepared, [claim]), { code: 'FACT_EXTERNAL_RECORD_REQUIRED' });
  const freshClaim = { ...claim, sourceReference: freshUrl };
  assert.equal(normalizeFactVerification(events, prepared, [freshClaim])[0]?.verificationMethod, 'external_source');

  const ambiguousEvents = [...events, ...page(44, 'other-new-page', allowedUrl, { actor: 'fact_check', callId: 'shared' })];
  const ambiguous = fixture(ambiguousEvents, researchRunId);
  assert.deepEqual(factRecordCatalog(ambiguous.storage, researchRunId), []);
  await assert.rejects(() => ambiguous.read({ callId: 'shared' }), { code: 'FACT_RECORD_NOT_FOUND' });
  assert.throws(() => normalizeFactVerification(ambiguousEvents, prepared, [freshClaim]), { code: 'FACT_EXTERNAL_RECORD_REQUIRED' });
});

test('standalone fact check sends the exact bound ledger quote with external search disabled', async () => {
  const workspacePath = mkdtempSync(join(tmpdir(), 'wa-bound-research-'));
  const storage = openWorkspaceStorage({ workspacePath });
  const author = { kind: 'user', id: 'author' } as const;
  const researcher = { kind: 'agent', id: 'writing-pack/researcher', runId: researchRunId } as const;
  let requests = 0;
  const claimText = '调查称68%没有用完全年的假期';
  class Provider extends ModelProviderBase {
    constructor() { super('bound-research', '1', { protocol: 'mock', streaming: 'supported', tools: 'supported', usage: 'unknown' }); }
    protected async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      requests++;
      assert.deepEqual(request.tools ?? [], []);
      assert.deepEqual(request.messages.map(message => message.role), ['system', 'user']);
      const state = factInputForModel(request.messages[1]!.content);
      let output: object;
      if (state.factPhase === 'extract') {
        output = { claims: [{ claimText, articleQuote: claimText, location: 'body', matchedEvidenceIds: ['E042'], suggestedQuery: '调查 68% 休假 样本人数' }], noFactualClaimsReason: '' };
      } else {
        assert.equal(state.factPhase, 'verify');
        assert.match(request.messages[0]!.content, /官方摘要或已存片段明确支持转述时即可使用，逐字引语仍须有原句/u);
        assert.equal(state.claims.length, 1);
        const [claim] = state.claims;
        assert.equal(claim.articleQuote, claimText);
        assert.equal(claim.evidence.length, 1);
        const [passage] = claim.evidence;
        assert.equal(passage.id, 'E042');
        const run = storage.listRuns(projectId).find(row => row.id !== researchRunId)!;
        const [delivered] = dispatchedFactGroups(storage.listRunEvents(run.id), request.requestId, request.messages[1]!.content);
        assert.equal(delivered!.evidence[0]!.url, allowedUrl);
        assert.ok(!request.messages[1]!.content.includes(allowedUrl));
        assert.equal(passage.source_quote, quote);
        assert.doesNotMatch(JSON.stringify(state), /站点导航|调查说明/);
        output = { judgments: [{ claimId: claim.claimId, status: 'SUPPORTED', important: true, summary: quote,
          action: '无需修改', evidenceIds: [passage.id] }] };
      }
      yield { type: 'text_delta', delta: JSON.stringify(output) };
      yield { type: 'completed', finishReason: 'stop' };
    }
  }
  try {
    assert.equal(storage.createProject({ projectId, operationId: 'create', name: '研究来源复用', mode: 'quick', actor: author }).ok, true);
    const body = storage.commitArtifactVersion({ operationId: 'save-body', projectId, expectedProjectRevision: 0,
      kind: 'body', logicalKey: 'main', baseVersionId: null, content: `# 调查数据\n\n${claimText}。`, reason: 'fixture', actor: author });
    assert.ok(body.ok);
    storage.createSession({ projectId, sessionId: 'research-session', purpose: 'writing-pack:draft' });
    storage.startRun({ projectId, sessionId: 'research-session', runId: researchRunId, planVersion: 'test' });
    for (const entry of [...page(1, 'research-page', allowedUrl), request(3, 'submit')]) {
      storage.recordRunEvent({ projectId, runId: researchRunId, operationId: entry.operationId,
        type: entry.type as 'tool.requested' | 'tool.completed', payload: entry.payload });
    }
    const evidence = storage.commitArtifactVersion({ operationId: 'submit:artifact', projectId, expectedProjectRevision: body.projectRevision,
      kind: 'evidence', logicalKey: 'main', baseVersionId: null, content: JSON.stringify({ claims: [
        { evidence_id: 'E042', claim_type: 'number', claim_text: claimText, source_quote: quote, source_title: '样本调查',
          source_publisher: '示例机构', source_url: allowedUrl, accessed_at: '2026-11-28', reliability: 'high',
          use_boundary: '只说明该次调查样本', verification_status: '待核实' },
      ], notes: '测试研究台账' }), reason: 'workflow:research', actor: researcher });
    assert.ok(evidence.ok);
    const saved = receipt(4, 'submit', evidence.result.versionId);
    storage.recordRunEvent({ projectId, runId: researchRunId, operationId: saved.operationId, type: 'tool.completed', payload: saved.payload });
    storage.finishRun({ projectId, runId: researchRunId, operationId: 'research-done', status: 'completed', stopReason: null });

    const app = new WritingApplicationService({ storage, provider: new Provider(),
      factSearchConfiguration: () => ({ parallelEnabled: false, tavilyEnabled: false }) });
    const result = await app.runFactCheck({ projectId, expectedProjectRevision: evidence.projectRevision, model: 'mock', parameters: {},
      budget: { maxModelRequests: 4, maxToolCalls: 4, maxRetriesPerRequest: 0, maxMajorRevisions: 0 } });
    assert.equal(result.ok, true, JSON.stringify({ result, errors: storage.listRunEvents(result.runId)
      .filter(e => ['tool.failed', 'request.failed', 'request.outcome_unknown', 'run.failed', 'run.waiting_user'].includes(e.type)).map(e => e.payload) }));
    assert.equal(result.publicationReady, true);
    assert.equal(requests, 2);
    assert.deepEqual(storage.listRunEvents(result.runId).filter(event => event.type === 'tool.requested').map(event => event.payload.toolName),
      ['prepare_fact_check', 'record_fact_judgment', 'submit_fact_check']);
    const persisted = storage.getFactCheckStatus(projectId).assessment?.payload.claims[0];
    assert.equal(persisted?.matchedEvidenceId, 'E042');
    assert.equal(persisted?.verificationMethod, 'material_comparison');
    assert.deepEqual(persisted?.verificationRecordIds, []);
  } finally {
    storage.close();
    rmSync(workspacePath, { recursive: true, force: true });
  }
});

test('S3: E042 standard, alias, conflicting-claim and conflicting-plan roundtrip across research tool, SQLite reopen, outline and fact-check', async () => {
  const { ImmediateWorkflowProvider } = await import('../../client-bridge/test/helpers/workflow-provider.js');
  const { collaborationTurn } = await import('../../client-bridge/test/helpers/collaboration-turn.js');
  const { collaborationState, editorialPlanFixture } = await import('./collaboration-fixture.js');
  const { withCheckpointIntent } = await import('./intent-fixture.js');
  const { stageArtifact } = await import('../src/workflow-tools.js');
  const { savePublicationCandidates, choosePublicationCandidate } = await import('../src/publication-choice.js');
  const { factEvidenceCatalog } = await import('../src/fact-context.js');

  for (const variant of ['standard', 'alias', 'conflicting-claim', 'conflicting-plan'] as const) {
    const source = {
      source_id: 'S1',
      source_title: '社区夜间渡轮班次调整公告',
      source_publisher: '港口客运站',
      accessed_at: '2026-12-19',
      source_url: 'https://example.test/ferry-schedule',
    };
    const baseClaim = {
      source_id: 'S1',
      claim_type: 'other',
      claim_text: '末班渡轮比原定时刻延后十五分钟发船',
      source_quote: '末班渡轮延后十五分钟发船',
      reliability: 'high',
      use_boundary: '仅限冬季航期',
      verification_status: 'verified_external',
    };
    const selectedId = variant === 'conflicting-claim' ? 'E043' : 'E042';
    const plan: any = editorialPlanFixture([selectedId]);
    const claims: any[] = [{ ...baseClaim, evidence_id: 'E042' }];
    if (variant === 'alias') {
      delete claims[0].evidence_id;
      claims[0].evidenceId = 'E042';
      delete plan.materialDecisions[0].evidenceId;
      plan.materialDecisions[0].evidence_id = 'E042';
    }
    if (variant === 'conflicting-claim') {
      Object.assign(claims[0], {
        evidenceId: 'E099',
        claim_text: '冲突编号主张不得分配给其他条目',
        source_quote: '冲突编号对应原句',
      });
      claims.push({ ...baseClaim, evidence_id: 'E043' });
    }
    if (variant === 'conflicting-plan') {
      claims.push({
        ...baseClaim,
        evidence_id: 'E043',
        claim_text: '另一条早班航线提前十分钟发船',
        source_quote: '另一条早班航线提前十分钟发船',
      });
      plan.materialDecisions[0].evidence_id = 'E099';
      plan.materialDecisions.push({ evidenceId: 'E043', decision: 'use', reason: '采用无冲突条目 E043' });
      plan.angles[0].supportingEvidenceIds.push('E043');
    }
    const researchContent = JSON.stringify({ sources: [source], claims, notes: '', editorialPlan: plan });
    const outlineRequests: string[] = [];

    class S3WorkflowProvider extends ImmediateWorkflowProvider {
      protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
        const state = collaborationState(request);
        if (state?.actor === 'outline') outlineRequests.push(JSON.stringify(request));
        if (state?.stage === 'research' && state?.actor !== 'director') {
          const events = collaborationTurn(request, { research: researchContent });
          assert.ok(events, `${variant}: research turn must emit events`);
          yield* events;
          return;
        }
        yield* super.providerStream(request);
      }
    }

    const dir = mkdtempSync(join(tmpdir(), `wa-s3-${variant}-`));
    let storage = openWorkspaceStorage({ workspacePath: dir });
    const provider = new S3WorkflowProvider();
    let app = new WritingApplicationService({ storage, provider, researchConfirmationRequired: true });
    try {
      const actor = { kind: 'user', id: 'author' } as const;
      app.createProject({ projectId: 'p', operationId: 'create', name: `S3-${variant}`, mode: 'quick', actor });
      assert.ok(app.importMaterial({
        operationId: 'mat-1',
        projectId: 'p',
        expectedProjectRevision: storage.inspectProject('p')!.revision,
        materialId: 'm1',
        displayName: '渡轮班次公告',
        sourceKind: 'web_snapshot',
        sourceReference: source.source_url,
        role: 'illustrative',
        trustLabel: 'user_provided_untrusted',
        permissionScope: 'project_only',
        content: '港口客运站宣布冬季末班渡轮延后十五分钟发船，另一条早班航线提前十分钟发船。',
        actor,
      }).ok);
      app.saveWritingBrief({
        projectId: 'p',
        operationId: 'brief',
        expectedProjectRevision: storage.inspectProject('p')!.revision,
        baseVersionId: null,
        actor,
        brief: {
          schemaVersion: 1,
          topic: '冬季末班渡轮还能赶上吗',
          genre: 'narrative_observation',
          audience: '普通读者',
          lengthTarget: { targetCharacters: 1200 },
          materialIds: ['m1'],
          constraints: [],
          interactionMode: 'co_creation',
          authorAuthorization: {
            voice: '克制',
            styleReference: null,
            styleDecision: 'user_confirmed',
            directionDecision: 'user_confirmed',
            firsthandMaterialIds: [],
          },
          platform: '微信公众号',
          publicationGoal: 'not_applicable',
          confirmationStatus: 'confirmed',
        },
      });
      const p = storage.inspectProject('p')!;
      const draftInput = {
        projectId: 'p',
        expectedProjectRevision: p.revision,
        expectedBriefVersionId: p.currentBriefVersionId!,
        model: 'mock',
        parameters: {},
        budget: { maxModelRequests: 60, maxToolCalls: 80, maxRetriesPerRequest: 0, maxMajorRevisions: 1 },
      };
      const run = await app.runDraft(draftInput);
      const evidence = stageArtifact(storage, 'p', run.runId, 'research');
      assert.ok(evidence, `${variant}: 研究台账必须成功保存`);

      // 关闭 SQLite 后重新打开，验证持久化读写一致与标准存储字段拼写
      storage.close();
      storage = openWorkspaceStorage({ workspacePath: dir });
      app = new WritingApplicationService({ storage, provider, researchConfirmationRequired: true });
      const reopened = storage.getArtifactVersion(evidence.id);
      assert.ok(reopened && reopened.content === evidence.content, `${variant}: 重开后证据台账内容必须逐字一致`);
      const persistedLedger = JSON.parse(reopened.content) as {
        claims: { evidence_id: string; evidenceId?: string; source_quote: string }[];
        editorialPlan?: { materialDecisions: { evidenceId: string; evidence_id?: string; decision: string }[] };
      };
      const expectedId = variant.startsWith('conflicting') ? 'E043' : 'E042';
      // 断言存储使用规范字段名：claims[].evidence_id 与 editorialPlan.materialDecisions[].evidenceId
      assert.ok(persistedLedger.claims.every(c => typeof c.evidence_id === 'string' && c.evidenceId === undefined),
        `${variant}: 主张存储必须统一为 claims[].evidence_id`);
      assert.ok(persistedLedger.editorialPlan?.materialDecisions.every(d => typeof d.evidenceId === 'string' && d.evidence_id === undefined),
        `${variant}: 选材表存储必须统一为 editorialPlan.materialDecisions[].evidenceId`);
      assert.ok(persistedLedger.claims.some(c => c.evidence_id === expectedId), `${variant}: 应保留 ${expectedId}`);
      if (variant === 'conflicting-claim') {
        assert.equal(persistedLedger.claims.some(c => c.evidence_id === 'E042' || c.evidence_id === 'E099'), false,
          '冲突主张必须隔离，E042/E099 均不得分配给其他条目');
      }
      if (variant === 'conflicting-plan') {
        assert.equal(persistedLedger.editorialPlan?.materialDecisions.some(d => d.evidenceId === 'E042' && d.decision === 'use'), false,
          '冲突选材决策不得误标为 use');
        assert.ok(persistedLedger.editorialPlan?.materialDecisions.some(d => d.evidenceId === 'E043' && d.decision === 'use'),
          '同批正常选材 E043 必须保留');
      }

      const catalog = factEvidenceCatalog(reopened.content) as { claimRows?: unknown[][] };
      assert.ok(catalog.claimRows?.some(row => row[0] === expectedId), `${variant}: 核查目录应包含 ${expectedId}`);

      // 确认资料进入提纲，断言提纲请求真实回读到对应编号和原文
      await app.resumeDraft(withCheckpointIntent(storage, {
        ...draftInput,
        expectedProjectRevision: storage.inspectProject('p')!.revision,
        runId: run.runId,
        operationId: 'step-outline',
        decision: 'resume',
        userInstruction: '继续',
      })).result;
      assert.ok(outlineRequests.length > 0, `${variant}: 应进入提纲请求`);
      assert.ok(outlineRequests.some(req => req.includes('末班渡轮延后十五分钟发船')),
        `${variant}: 提纲请求应回读对应的研究原文`);
      assert.equal(outlineRequests.some(req => req.includes('冲突编号主张不得分配给其他条目')), false,
        `${variant}: 冲突隔离条目不得泄露到提纲`);

      // 再次关闭重开并运行独立事实核查，断言核查请求与最终落库结果完整关联到 expectedId
      const bodyText = variant === 'conflicting-plan' ? '另一条早班航线提前十分钟发船。' : '港口客运站宣布冬季末班渡轮延后十五分钟发船。';
      const commit = storage.commitArtifactVersion({
        operationId: 'sample-body',
        projectId: 'p',
        expectedProjectRevision: storage.inspectProject('p')!.revision,
        kind: 'body',
        logicalKey: 'main',
        baseVersionId: null,
        content: bodyText,
        reason: 's3-fact-check-input',
        actor,
      });
      assert.ok(commit.ok);
      const cand = savePublicationCandidates(storage, 'p', 'cand-s3', commit.result.versionId,
        [{ title: '冬季末班渡轮时刻观察', rationale: '切合正文', opening: null, distributionCopy: null }], undefined, '拟标题');
      choosePublicationCandidate(storage, 'p', 'choose-s3', '选第一个', cand.id, 1);

      storage.close();
      storage = openWorkspaceStorage({ workspacePath: dir });
      const verifyRequests: string[] = [];
      class S3FactProvider extends ModelProviderBase {
        constructor() { super('s3-fact', '1', { protocol: 'mock', streaming: 'supported', tools: 'supported', usage: 'unknown' }); }
        protected async *providerStream(req: ModelRequest): AsyncIterable<ProviderStreamEvent> {
          const state = factInputForModel(req.messages[1]!.content);
          if (state.factPhase === 'verify') verifyRequests.push(JSON.stringify(req.messages));
          const output = state.factPhase === 'extract'
            ? { claims: [{ paragraphId: 'P1.1', claimText: bodyText, matchedEvidenceIds: [expectedId] }], noFactualClaimsReason: '' }
            : { judgments: state.claims.map((g: { claimId: string }) => ({
              claimId: g.claimId, status: 'SUPPORTED', important: false, summary: '与港口公告原文一致', action: '保留', evidenceIds: [expectedId],
            })) };
          yield { type: 'text_delta', delta: JSON.stringify(output) };
          yield { type: 'completed', finishReason: 'stop' };
        }
      }
      app = new WritingApplicationService({ storage, provider: new S3FactProvider(), factSearchConfiguration: () => ({ parallelEnabled: false, tavilyEnabled: false }) });
      const chk = await app.runFactCheck({ projectId: 'p', expectedProjectRevision: storage.inspectProject('p')!.revision, model: 'mock', parameters: {} });
      assert.equal(chk.ok, true, `${variant}: 核查应成功，verify=${verifyRequests.join(' | ')} err=${JSON.stringify(storage.listRunEvents(chk.runId).filter(e => e.type === 'tool.failed').map(e => e.payload))}`);
      assert.ok(verifyRequests.some(m => m.includes(expectedId) && !m.includes('冲突编号主张不得分配给其他条目')),
        `${variant}: 核查请求应回读 ${expectedId} 且不含被隔离的冲突主张`);
      const matchedIds = storage.getFactCheckStatus('p').assessment?.payload.claims.map(c => c.matchedEvidenceId) ?? [];
      assert.ok(matchedIds.includes(expectedId), `${variant}: 最终落库核查结果应关联 ${expectedId}，实际=${JSON.stringify(matchedIds)}`);
    } finally {
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('S3: link-only research ledger without saved source excerpt must never impersonate a read source in fact verification', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wa-s3-link-only-'));
  const storage = openWorkspaceStorage({ workspacePath: dir });
  try {
    const actor = { kind: 'user', id: 'author' } as const;
    storage.createProject({ projectId: 'p', operationId: 'create', name: '仅链接检验', mode: 'quick', actor });
    const body = storage.commitArtifactVersion({
      projectId: 'p', operationId: 'body', expectedProjectRevision: 0, kind: 'body', logicalKey: 'main',
      baseVersionId: null, content: '# 测试\n\n某港口去年客流量增长 30%。', reason: 'fixture', actor,
    });
    assert.ok(body.ok);
    const ledger = storage.commitArtifactVersion({
      projectId: 'p', operationId: 'ledger', expectedProjectRevision: body.projectRevision, kind: 'evidence', logicalKey: 'main',
      baseVersionId: null, reason: 'fixture', actor,
      content: JSON.stringify({
        claims: [{
          evidence_id: 'E042',
          claim_type: 'number',
          claim_text: '某港口去年客流量增长 30%',
          source_quote: '',
          source_url: 'https://example.test/unread-page',
          source_title: '未读网页',
          source_publisher: '示例站',
          accessed_at: '2026-12-19',
          reliability: 'high',
          use_boundary: '仅有链接',
          verification_status: 'search_excerpt',
        }],
      }),
    });
    assert.ok(ledger.ok);
    const savedLedger = storage.getArtifactVersion(ledger.result.versionId)!;
    const bound = boundResearchFactSources(storage, 'p', savedLedger, 'fact-run');
    assert.equal(bound.length, 0, '仅有链接而无已读全文记录时，不得冒充已绑定的已读研究来源');
  } finally {
    storage.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
