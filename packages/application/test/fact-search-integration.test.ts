import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { factCheckCompletionSummary } from '../../client-bridge/src/fact-summary.js';
import { ModelProviderBase, type ModelError, type ModelRequest, type ProviderStreamEvent } from '../../runtime/llm/src/index.js';
import { openWorkspaceStorage } from '../../storage/src/index.js';
import { normalizeExtractionLocators, normalizeJudgmentCitations, projectFactJudgment, restoreFactJudgment, type Group } from '../src/fact-judgment-wire.js';
import { fixedFactSearchReceipts, type FactSearchConfiguration } from '../src/fact-search.js';
import { WritingApplicationService } from '../src/index.js';
import { attachQuoteCredit } from '../src/fixed-fact-check.js';
import { ownReflection, personalReview } from '../src/fact-narrative-scope.js';
import { dispatchedFactGroups, factInputForModel } from './helpers/fact-judgment-wire.js';

const projectId = 'project-1';
const actor = { kind: 'user', id: 'fact-search-integration' } as const;
const query = '示例项目 原始发布公告 年份';
const articleQuote = '示例项目在2025年发布。';
const sourceURL = 'https://example.test/announcement';
const source = ({ supporting = true, url = sourceURL } = {}) => ({ url, title: '发布公告', content: supporting ? articleQuote : '示例项目于2024年正式发布。' });
const publicClaim = { articleQuote, claimText: '示例项目在2025年发布', suggestedQuery: query, location: 'body' };
type VerificationClaim = {
  claimId: string;
  articleQuote: string;
  evidence: { id: string; text: string; url: string; resultNumber: number; ledgerId?: string }[];
  searchLimitations: string[];
};
type VerificationInput = { factPhase: 'verify'; claims: VerificationClaim[] };
type TestStorage = ReturnType<typeof openWorkspaceStorage>;

test('canonicalizes same-paragraph sentence ranges and keeps independent facts on their own rows', () => {
  const title = { paragraphId: 'T', bodyParagraphId: 'P9.2-P9.4', claimText: '场馆重开后，谁值夜班', matchedEvidenceIds: ['E042'] };
  const body = { paragraphId: 'P9.2-P9.3', separateBodyFact: true, matchedEvidenceIds: ['E042'] };
  const invalid = [{ paragraphId: 'P9.3-P10.4' }, { paragraphId: 'T', separateBodyFact: true },
    { paragraphId: 'D', bodyParagraphId: 'P1', separateBodyFact: true }, { paragraphId: 'P4.2-P4.1' }];
  const input = { claims: [{ ...title, separateBodyFact: true }, body, ...invalid], noFactualClaimsReason: '' };
  const normalized = normalizeExtractionLocators(input);
  assert.deepEqual(normalized, { claims: [{ ...title, bodyParagraphId: 'P9.2-4' }, { ...body, paragraphId: 'P9.2-3' }, ...invalid], noFactualClaimsReason: '' });
  assert.deepEqual(normalizeExtractionLocators(normalized), normalized);
  assert.equal(input.claims[0]?.separateBodyFact, true);
});

test('binds a source label to the cited claim only, including proof fields, and persists canonical ids', () => {
  const claims = [
    { claimId: 'C001', evidence: [{ id: 'E009', ref: 'S1' }] },
    { claimId: 'C002', evidence: [{ id: 'E042', ref: 'S2' }, { id: 'C002.4', ref: 'S4' }] },
  ];
  const entry = { claimId: 'C002', evidenceIds: ['S4', 'E042'],
    titleEvidence: { evidenceId: 'S4', sourceQuote: '看板显示暂缓。' },
    blockerResolution: { evidenceId: 'S2', sourceQuote: '原始通报。', explanation: '原句' } };
  const input = { judgments: [entry] };
  const canonical = { judgments: [{ ...entry, evidenceIds: ['C002.4', 'E042'],
    titleEvidence: { ...entry.titleEvidence, evidenceId: 'C002.4' },
    blockerResolution: { ...entry.blockerResolution, evidenceId: 'E042' } }] };
  assert.deepEqual(normalizeJudgmentCitations(input, claims), canonical);
  assert.deepEqual(normalizeJudgmentCitations(canonical, claims), canonical);
  assert.deepEqual(entry.evidenceIds, ['S4', 'E042']);
  const ambiguous = [{ claimId: 'C002', evidence: [...claims[1]!.evidence, { id: 'C002.5', ref: 'S4' }] }];
  const other = { judgments: [{ claimId: 'C002', evidenceIds: ['S1', 'S4', 'E009'] }] };
  assert.deepEqual(normalizeJudgmentCitations(other, ambiguous), other);
  const conflict = { judgments: [{ ...entry, evidenceIds: ['E042'] }] };
  const [resolved] = normalizeJudgmentCitations(conflict, claims).judgments as typeof conflict.judgments;
  assert.deepEqual(resolved!.evidenceIds, ['E042']);
  assert.equal(resolved!.titleEvidence.evidenceId, 'C002.4');
});

test('sends one shared passage and restores each claim’s exact source from the dispatch', () => {
  const makeGroup = (claimId: string, sourceCallId: string, url: string): Group => ({
    claimId, articleQuote, claimText: '项目发布时间', route: 'external', searchLimitations: [],
    evidence: [{ id: `${claimId}.1`, claimId, text: '公告称项目于2025年发布。', url, sourceLabel: '原始公告',
      useBoundary: '只适用于该项目', localKind: 'material', start: 16, resultNumber: 2,
      sourceCallId, sourceRunId: 'historical-run', callId: 'imported-call' }],
  });
  const claims = [makeGroup('C001', 'old-call-1', 'https://test.example/document-a'), makeGroup('C002', 'old-call-2', 'https://test.example/document-b')];
  const packed = projectFactJudgment(claims);
  const wire = JSON.parse(JSON.stringify({ claims: packed.claims, sources: packed.sources }));
  const trace = JSON.parse(JSON.stringify(packed.trace));
  assert.deepEqual(wire.claims.map((group: { evidence: unknown[] }) => group.evidence), [[{ id: 'C001.1', ref: 'S1' }], [{ id: 'C002.1', ref: 'S1' }]]);
  assert.deepEqual(wire.sources, { S1: { text: '公告称项目于2025年发布。', sourceLabel: '原始公告', useBoundary: '只适用于该项目', localKind: 'material' } });
  assert.doesNotMatch(JSON.stringify(wire), /sourceCallId|resultNumber|test\.example|historical-run/);
  assert.deepEqual(restoreFactJudgment(wire, trace), claims);
  assert.deepEqual(restoreFactJudgment({ claims }, undefined), claims);
  assert.equal(restoreFactJudgment(wire, undefined), null);
  wire.sources.S1.text = '公告称项目于2024年发布。';
  assert.equal(restoreFactJudgment(wire, trace), null);
});

function verdict(claim: VerificationClaim, status: 'SUPPORTED' | 'UNSUPPORTED' | 'CONTRADICTED' = 'UNSUPPORTED', evidenceIds: string[] = []) {
  return { claimId: claim.claimId, status, important: true, summary: '按收到的材料判断。', action: '核对原始发布日期。', evidenceIds };
}

class FixedFactProvider extends ModelProviderBase {
  readonly requests: ModelRequest[] = [];
  readonly verification: VerificationInput[] = [];

  constructor(private readonly options: {
    claims?: (typeof publicClaim & { matchedEvidenceIds?: string[] })[];
    judge?: (input: VerificationInput, attempt: number) => unknown[];
    failure?: (attempt: number) => ModelError | undefined;
    id?: string;
    traceStorage?: TestStorage;
  } = {}) {
    super(options.id ?? 'fixed-fact-integration', '1.0.0', { protocol: 'mock', streaming: 'supported', tools: 'supported', usage: 'unknown' });
  }

  protected async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
    this.requests.push(structuredClone(request));
    assert.deepEqual(request.tools ?? [], []);
    assert.deepEqual(request.messages.map(message => message.role), ['system', 'user']);
    assert.ok(request.messages.reduce((length, message) => length + message.content.length, 0) <= 20_000);
    const input = factInputForModel(request.messages[1]!.content);
    if (input.factPhase === 'verify') {
      const storage = this.options.traceStorage;
      if (storage) {
        const run = storage.listRuns(projectId)[0]!;
        input.claims = dispatchedFactGroups(storage.listRunEvents(run.id), request.requestId, request.messages[1]!.content);
      }
      this.verification.push(input);
      const failure = this.options.failure?.(this.verification.length);
      if (failure) { yield { type: 'error', error: failure }; return; }
    }
    const claims = this.options.claims ?? [publicClaim];
    const output = input.factPhase === 'extract'
      ? { claims, noFactualClaimsReason: claims.length ? '' : '正文是作者亲身经历和感受，未增加需查证的公开事实。' }
      : { judgments: this.options.judge?.(input, this.verification.length) ?? (input as VerificationInput).claims.map(claim => verdict(claim)) };
    yield { type: 'text_delta', delta: JSON.stringify(output) };
    yield { type: 'completed', finishReason: 'stop' };
  }
}

function fixture(t: TestContext, body = `# 示例发布\n\n${articleQuote}`, ledger: object = { claims: [], notes: '尚未收集外部材料。' }) {
  const workspacePath = mkdtempSync(join(tmpdir(), 'wa-fixed-fact-integration-'));
  let storage = openWorkspaceStorage({ workspacePath });
  t.after(() => { try { storage.close(); } finally { rmSync(workspacePath, { recursive: true, force: true }); } });
  const bootstrap = new WritingApplicationService({ storage });
  assert.equal(bootstrap.createProject({ operationId: 'create-project', projectId, name: '事实搜索集成', mode: 'quick', actor }).ok, true);
  const commit = (kind: 'body' | 'evidence', content: string) => {
    const result = storage.commitArtifactVersion({ operationId: `seed-${kind}`, projectId,
      expectedProjectRevision: storage.inspectProject(projectId)!.revision, kind, logicalKey: 'main', baseVersionId: null, content, reason: 'fixture', actor });
    assert.ok(result.ok);
    return result.result.versionId;
  };
  const bodyVersionId = commit('body', body), evidenceVersionId = commit('evidence', JSON.stringify(ledger));
  return { bodyVersionId, evidenceVersionId, get storage() { return storage; },
    input: () => ({ projectId, expectedProjectRevision: storage.inspectProject(projectId)!.revision, model: 'fixture-model', parameters: {} }),
    reopen: () => { storage.close(); storage = openWorkspaceStorage({ workspacePath }); return storage; } };
}

function fetchStub(t: TestContext, replacement: typeof fetch) {
  const original = globalThis.fetch;
  globalThis.fetch = replacement;
  t.after(() => { globalThis.fetch = original; });
}

function tavily(overrides: Partial<FactSearchConfiguration> = {}): FactSearchConfiguration {
  return { parallelEnabled: false, tavilyEnabled: true, authorizationMode: 'enabled_services', getTavilyKey: async () => 'fixture-key', ...overrides };
}

function toolRequests(storage: TestStorage, runId: string) {
  return storage.listRunEvents(runId).filter(event => event.type === 'tool.requested').map(event => event.payload.toolName);
}

function failures(storage: TestStorage, runId: string) {
  return storage.listRunEvents(runId).filter(event => ['tool.failed', 'request.failed', 'run.waiting_user'].includes(event.type))
    .map(event => event.payload);
}

test('authorized Parallel MCP excerpts reach claim-level judgment without opening original pages and can block one material error', async t => {
  const { storage, input } = fixture(t, `# 发布事件\n\n${articleQuote}Brett是一名编程20多年的程序员。`, {
    claims: [], notes: '作者二手材料把年份写成2025，未经独立核实。',
  });
  const requests: string[] = [], approvals: string[] = [];
  fetchStub(t, async (url, init) => {
    assert.equal(String(url), 'https://search.parallel.ai/mcp');
    const body = JSON.parse(String(init?.body));
    requests.push(body.method);
    if (body.method === 'initialize') return Response.json({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2024-11-05' } });
    if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
    assert.deepEqual(body.params.arguments.search_queries, [query]);
    const evidence = { results: [{ url: 'https://example.test/index', excerpts: [] },
      { url: sourceURL, title: '发布公告', excerpts: ['示例项目于2024年正式发布。'] }] };
    const payload = { jsonrpc: '2.0', id: 2, result: { content: [{ type: 'text', text: JSON.stringify(evidence) }] } };
    return new Response(`event: message\ndata: ${JSON.stringify(payload)}\n\n`, { headers: { 'Content-Type': 'text/event-stream' } });
  });
  const provider = new FixedFactProvider({ traceStorage: storage, judge: ({ claims }) => {
    assert.equal(claims.length, 1);
    const [claim] = claims;
    assert.equal(claim!.articleQuote, articleQuote);
    const original = claim!.evidence.find(item => item.url === sourceURL);
    assert.ok(original);
    assert.equal(original.resultNumber, 2);
    assert.match(original.text, /2024年/);
    return [{ ...verdict(claim!, 'CONTRADICTED', [original.id]), claimType: 'quotation_or_interpretation' }];
  } });
  const service = new WritingApplicationService({ storage, provider, factSearchConfiguration: () => ({ parallelEnabled: true, tavilyEnabled: false,
    authorizeQuery: async ({ query, providers }) => { assert.deepEqual(providers, ['parallel']); approvals.push(query); return true; } }) });
  const result = await service.runFactCheck(input());
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.publicationReady, false);
  assert.deepEqual(approvals, [query]);
  assert.deepEqual(requests, ['initialize', 'notifications/initialized', 'tools/call']);
  assert.equal(provider.requests.length, 2);
  assert.deepEqual(toolRequests(storage, result.runId), ['prepare_fact_check', 'search_fact_sources', 'record_fact_judgment', 'submit_fact_check']);
  const events = storage.listRunEvents(result.runId);
  const receipts = fixedFactSearchReceipts(events);
  assert.equal(receipts.get(query)?.state, 'completed');
  const saved = storage.getFactCheckStatus(projectId).assessment!;
  assert.equal(saved.status, 'blocked');
  assert.equal(saved.payload.claims[0]!.claimType, 'other');
  assert.equal(saved.payload.claims[0]!.verificationMethod, 'external_source');
  assert.deepEqual(saved.payload.claims[0]!.verificationRecordIds, [receipts.get(query)!.callId]);
  assert.match(JSON.stringify(events.find(event => event.type === 'tool.requested' && event.payload.toolName === 'record_fact_judgment')?.payload), /quotation_or_interpretation/);
});

test('matching ledger source is reused and verification receives only the claim and selected evidence', async t => {
  const unusedBody = '这是明确的作者感受。';
  const unusedEvidence = '未入正文的长原文';
  const metadata = { claim_type: 'date', source_title: '资料', source_publisher: '登记机构', accessed_at: '2026-11-28',
    reliability: 'high', use_boundary: '仅支持所引信息', verification_status: '待核实' };
  const { storage, input, bodyVersionId, evidenceVersionId } = fixture(t, `# 一个事实\n\n${articleQuote}\n\n${unusedBody.repeat(600)}`, { claims: [
    { ...metadata, evidence_id: 'E042', claim_text: publicClaim.claimText, source_quote: articleQuote, source_url: sourceURL },
    { ...metadata, evidence_id: 'E043', claim_text: '与本文无关的材料', source_quote: unusedEvidence.repeat(4000) },
  ] });
  let networkCalls = 0;
  fetchStub(t, async () => { networkCalls++; throw new Error('unexpected egress'); });
  const provider = new FixedFactProvider({ traceStorage: storage, claims: [{...publicClaim,matchedEvidenceIds:['E042']}], judge: ({ claims }) => {
    assert.equal(claims.length, 1);
    assert.deepEqual(claims[0]!.evidence.map(item => item.ledgerId), ['E042']);
    return [verdict(claims[0]!, 'SUPPORTED', [claims[0]!.evidence[0]!.id])];
  } });
  const app = new WritingApplicationService({ storage, provider, factSearchConfiguration: tavily });
  const result = await app.runFactCheck(input());
  assert.equal(result.ok, true, JSON.stringify({ result, failures: failures(storage, result.runId) }));
  assert.equal(result.publicationReady, true);
  assert.equal(networkCalls, 0);
  assert.equal(provider.requests.length, 2);
  const extract = factInputForModel(provider.requests[0]!.messages[1]!.content);
  assert.equal(extract.bodyVersionId, bodyVersionId);
  assert.equal(extract.evidenceVersionId, evidenceVersionId);
  assert.ok(extract.body.includes(unusedBody));
  assert.ok(!JSON.stringify(extract).includes(unusedEvidence));
  const verify = JSON.stringify(provider.verification[0]);
  assert.ok(!verify.includes(unusedBody) && !verify.includes(unusedEvidence));
  const saved = storage.getFactCheckStatus(projectId).assessment!.payload.claims[0]!;
  assert.equal(saved.verificationMethod, 'material_comparison');
  assert.equal(saved.matchedEvidenceId, 'E042');
  assert.deepEqual(saved.verificationRecordIds, []);
});

function bindResearch(storage: TestStorage, evidenceVersionId: string, local: string) {
  const version = storage.getArtifactVersion.bind(storage);
  storage.getArtifactVersion = id => {
    const row = version(id);
    return row && id === evidenceVersionId ? { ...row, actor: { kind: 'agent', id: 'writing-pack/researcher', runId: 'research' } } : row;
  };
  const events = storage.listRunEvents.bind(storage);
  storage.listRunEvents = runId => runId !== 'research' ? events(runId) : [{
    id: 'saved', projectId, projectSeq: 1, runId, operationId: 'search', type: 'tool.completed', occurredAt: '',
    payload: { result: { ok: true, callId: 'local-only', toolName: 'search_research_sources',
      result: { mode: 'external', evidenceText: JSON.stringify([{ url: 'https://example.org/registration', excerpt: local }]) } } },
  }];
}

test('an explicit contradiction blocks even when the model calls it unimportant', async t => {
  const { storage, input } = fixture(t);
  fetchStub(t, async () => Response.json({ results: [source({ supporting: false })] }));
  const provider = new FixedFactProvider({ judge: ({ claims: [claim] }) => [
    { ...verdict(claim!, 'CONTRADICTED', [claim!.evidence[0]!.id]), important: false },
  ] });
  const result = await new WritingApplicationService({ storage, provider, factSearchConfiguration: tavily }).runFactCheck(input());
  assert.equal(result.ok, true, JSON.stringify(failures(storage, result.runId)));
  assert.equal(result.publicationReady, false);
  assert.deepEqual(storage.getFactCheckStatus(projectId).assessment?.blockers, ['C001']);
  assert.equal(storage.getFactCheckStatus(projectId).assessment?.payload.claims[0]?.risk, 'red');
});

for (const [support, adjacent] of [['SUPPORTED', false], ['UNSUPPORTED', false], ['UNSUPPORTED', true]] as const) {
  test('an omitted correction must be checked on the saved version: ' + support + (adjacent ? ' with adjoining edit' : ''), async t => {
    const paragraph = articleQuote + (adjacent ? '新版本也同步上线。' : '');
    const { storage, bodyVersionId, input } = fixture(t, paragraph);
    fetchStub(t, async () => Response.json({ results: [source({ supporting: false })] }));
    const run = (provider: FixedFactProvider) =>
      new WritingApplicationService({ storage, provider, factSearchConfiguration: tavily }).runFactCheck(input());
    const first = await run(new FixedFactProvider({ judge: ({ claims: [claim] }) => [
      verdict(claim!, 'CONTRADICTED', [claim!.evidence[0]!.id]),
    ] }));
    assert.equal(first.publicationReady, false);
    const target = storage.getBodyDocument(bodyVersionId)!.blocks.find(b => b.content === paragraph)!;
    const content = articleQuote.replace('2025', '2024');
    const proposed = storage.proposeRevision({
      ...input(), operationId: 'fix-year', proposalId: 'date-fix', baseBodyVersionId: bodyVersionId,
      instruction: '修正错误日期', constraints: [], actor,
      edits: [{ type: 'replace', targetBlockId: target.id, baseBlockHash: target.contentHash,
        content: content + (adjacent ? '新版本稍后上线。' : '') }],
    });
    assert.ok(proposed.ok, JSON.stringify(proposed));
    const applied = storage.acceptRevisionProposal({ ...input(), operationId: 'accept-date', proposalId: 'date-fix', actor });
    assert.ok(applied.ok);
    assert.equal(storage.getFactCheckStatus(projectId).status, 'stale');
    const verifier = new FixedFactProvider({ claims: [], judge: ({ claims }) => claims.map(c =>
      verdict(c, support, support === 'SUPPORTED' ? [c.evidence[0]!.id] : [])) });
    const checked = await run(verifier);
    assert.ok(checked.ok, JSON.stringify(failures(storage, checked.runId)));
    assert.equal(verifier.verification[0]?.claims[0]?.articleQuote, content);
    assert.equal(checked.publicationReady, support === 'SUPPORTED');
    assert.equal(storage.getFactCheckStatus(projectId).snapshot?.bodyVersionId, applied.result.versionId);
  });
}

test('a retry keeps the bound dateline and its clipped continuation, even without an extracted id', async t => {
  const paragraph = '北港轮渡开始售票，成人票3分钟、儿童票4分钟、团体票5分钟售罄。这是2024年8月10日《海港日报》报道中的情形。';
  const header = '渡口的夏天\n发稿时间：2024-09-07 06:00:00 来源：海港日报\n';
  const receipt = header + '码头候船室有了新座椅。'.repeat(125) + '8月10日，北港轮渡开始售票，成人票3分钟售罄，儿童票4分钟售罄，团体票5分钟售罄。';
  const { storage, input, evidenceVersionId } = fixture(t, paragraph + '\n\n' + articleQuote, { claims: [{
    evidence_id: 'E042', claim_type: 'date', claim_text: '码头换上了新座椅', source_quote: receipt.slice(0, 900),
    source_title: '渡口的夏天', source_publisher: '转载网站', accessed_at: '2026-11-28', reliability: 'high',
    verification_status: '待核实', use_boundary: '码头报道', source_url: 'https://example.org/registration',
  }] });
  bindResearch(storage, evidenceVersionId, receipt);
  const provider = new FixedFactProvider({ claims: [{ ...publicClaim, articleQuote: paragraph, claimText: paragraph,
    matchedEvidenceIds: [] }, publicClaim], judge: ({ claims: [claim, sibling] }, round) =>
    [verdict(claim!, 'SUPPORTED', [round === 1 ? 'C002.1' : 'E042']), ...(sibling ? [verdict(sibling)] : [])] });
  const result = await new WritingApplicationService({ storage, provider }).runFactCheck(input());
  assert.equal(result.ok, true, JSON.stringify(failures(storage, result.runId)));
  assert.equal(provider.verification.length, 2);
  for (const request of provider.verification) {
    assert.equal(request.claims[0]!.evidence[0]?.id, 'E042');
    assert.match(JSON.stringify(request.claims[0]!.evidence), /2024-09-07/u);
    assert.match(JSON.stringify(request.claims[0]!.evidence), /团体票5分钟售罄/u);
  }
  const saved = storage.getFactCheckStatus(projectId).assessment!;
  assert.deepEqual(saved.blockers, ['C001']);
  assert.equal(saved.payload.claims[0]!.matchedEvidenceId, 'E042');
  assert.match(saved.payload.claims[0]!.recommendedAction, /2024年9月7日/u);
});

for (const omitted of [true, false]) test('a report of ongoing work does not certify a completed duration, omitted=' + omitted, async t => {
  const quote = '林女士在北山档案馆整理档案已满两个月。';
  const receipt = '本报记者看到，林女士在北山档案馆整理档案进入第二个月，每天完成三箱。';
  const { storage, input, evidenceVersionId } = fixture(t, '# 整理旧资料\n\n' + quote, { claims: [{
    evidence_id: 'E042', claim_type: 'other', claim_text: '档案整理进度', source_quote: receipt,
    source_title: '整理档案', source_publisher: '报社', accessed_at: '2026-11-28', reliability: 'high',
    verification_status: '待核实', use_boundary: '采访', source_url: 'https://example.org/registration',
  }] });
  bindResearch(storage, evidenceVersionId, receipt);
  const provider = new FixedFactProvider({ claims: omitted ? [] : [
    { ...publicClaim, articleQuote: quote, claimText: quote, matchedEvidenceIds: ['E042'] },
  ], judge: ({ claims }) => claims.map(c => verdict(c, 'SUPPORTED', c.evidence.map(e => e.id))) });
  const result = await new WritingApplicationService({ storage, provider }).runFactCheck(input());
  assert.ok(result.ok, JSON.stringify(failures(storage, result.runId)));
  assert.equal(result.publicationReady, false);
  const saved = storage.getFactCheckStatus(projectId).assessment!;
  assert.deepEqual(saved.blockers, ['C001']);
  assert.equal(saved.payload.claims.length, 1);
  const claim = saved.payload.claims[0]!;
  assert.equal(claim.matchedEvidenceId, 'E042');
  assert.equal(claim.articleQuote, quote);
  assert.equal(claim.status, 'UNSUPPORTED');
  assert.match(claim.evidenceSummary, /第二个月/u);
});

test('a group observation is checked against the named individual and preserves the speaker in the proposed correction', async t => {
  const detail = '出发前，叶宁把车钥匙交给前台。';
  const receipt = '叶宁说今年第一次来。记者在门口看到，车钥匙大多交给前台。';
  const { storage, input, evidenceVersionId } = fixture(t, '# 办理入住\n\n' + detail + '她说今年第一次来。', { claims: [{
    evidence_id: 'E042', claim_type: 'other', claim_text: '登记方式', source_quote: receipt,
    source_title: '到店登记', source_publisher: '报社', accessed_at: '2026-11-28', reliability: 'high',
    verification_status: '待核实', use_boundary: '现场', source_url: 'https://example.org/hotel',
  }] });
  bindResearch(storage, evidenceVersionId, receipt);
  const provider = new FixedFactProvider({ claims: [],
    judge: ({ claims }) => claims.map(c => verdict(c, 'SUPPORTED', c.evidence.map(e => e.id))) });
  const result = await new WritingApplicationService({ storage, provider }).runFactCheck(input());
  assert.ok(result.ok);
  assert.equal(result.publicationReady, false);
  assert.equal(provider.verification[0]!.claims[0]!.articleQuote, detail);
  const saved = storage.getFactCheckStatus(projectId).assessment!;
  assert.deepEqual(saved.blockers, ['C001']);
  const claim = saved.payload.claims[0]!;
  assert.equal(claim.matchedEvidenceId, 'E042');
  assert.equal(claim.status, 'UNSUPPORTED');
  assert.match(claim.evidenceSummary, /车钥匙大多交给前台.*叶宁/u);
  assert.match(claim.recommendedAction, /代词.*人名/u);
});

for (const extraction of ['missed', 'partial'] as const) test('a ' + extraction + ' recap cannot borrow a successful reservation from a different event', async t => {
  const lead = '记者走访了多家售票点。林女士成功买到了“周末音乐会”的票。';
  const recap = '林女士在买到票之后又退掉了门票';
  const body = '# 一次出行\n\n好几位观众改了行程；' + recap + '；另一位带着家人来了。';
  const receipt = lead + '当天场馆排起了长队。'.repeat(150) + '林女士本来还想预订“夏季舞剧”，但行程冲突，最终作罢。';
  const { storage, input, evidenceVersionId } = fixture(t, body, { claims: [{
    evidence_id: 'E042', claim_type: 'other', claim_text: '观众购票', source_quote: lead,
    source_title: '剧场开放购票', source_publisher: '剧场', accessed_at: '2026-11-28', reliability: 'high',
    verification_status: '待核实', use_boundary: '采访', source_url: 'https://example.org/registration',
  }] });
  bindResearch(storage, evidenceVersionId, receipt);
  // Even with a mistaken "verified" from the judge, no cited sentence says
  // she obtained the second ticket. Re-read the saved assessment, not a mock.
  const firstStep = '林女士在买到票之后';
  const provider = new FixedFactProvider({ claims: extraction === 'missed' ? [] : [
    { ...publicClaim, articleQuote: firstStep, claimText: firstStep, matchedEvidenceIds: ['E042'] },
  ],
    judge: ({ claims }) => claims.map(c => verdict(c, 'SUPPORTED', c.evidence.map(e => e.id))) });
  const result = await new WritingApplicationService({ storage, provider }).runFactCheck(input());
  assert.ok(result.ok, JSON.stringify({ result, failures: failures(storage, result.runId), steps: toolRequests(storage, result.runId) }));
  assert.equal(result.publicationReady, false);
  assert.equal(provider.verification[0]!.claims.length, 1);
  const sent = provider.verification[0]!.claims[0]!;
  assert.equal(sent.articleQuote, recap);
  assert.match(JSON.stringify(sent.evidence), /周末音乐会.*夏季舞剧/u);
  const saved = storage.getFactCheckStatus(projectId).assessment!;
  assert.deepEqual(saved.blockers, ['C001']);
  const claim = saved.payload.claims[0]!;
  assert.equal(claim.matchedEvidenceId, 'E042');
  assert.equal(claim.status, 'UNSUPPORTED');
  assert.match(claim.evidenceSummary, /夏季舞剧/u);
  assert.deepEqual(claim.verificationRecordIds, ['local-only']);
});

test('citing only a later passage still points to the original ledger entry and its search receipt', async t => {
  const text = '城市书房开始试行夜间借阅，每人可以外借图书12册。';
  const lead = '发稿时间：2024-10-28 08:30 来源：港城晚报\n图书馆这次还开辟了亲子共读区。';
  const receipt = lead + '工作人员正在整理图书。'.repeat(110) + text;
  const { storage, input, evidenceVersionId } = fixture(t, text, { claims: [{
    evidence_id: 'E042', claim_type: 'number', claim_text: '图书馆新增共读区', source_quote: lead,
    source_title: '借书更方便了', source_publisher: '转载网站', accessed_at: '2026-11-28', reliability: 'high',
    verification_status: '待核实', use_boundary: '本市图书馆', source_url: 'https://example.org/registration',
  }] });
  bindResearch(storage, evidenceVersionId, receipt);
  const provider = new FixedFactProvider({ claims: [{ ...publicClaim, articleQuote: text, claimText: text,
    matchedEvidenceIds: [] }], judge: ({ claims: [claim] }) => [verdict(claim!, 'SUPPORTED', ['C001.1'])] });
  const result = await new WritingApplicationService({ storage, provider }).runFactCheck(input());
  assert.ok(result.ok, JSON.stringify(failures(storage, result.runId)));
  const saved = storage.getFactCheckStatus(projectId).assessment!.payload.claims[0]!;
  assert.equal(saved.matchedEvidenceId, 'E042');
  assert.deepEqual(saved.ledgerComparison?.evidenceIds, ['E042']);
  assert.deepEqual(saved.verificationRecordIds, ['local-only']);
});

test('a previous external blocker gets one fresh search despite a local hit, with no automatic clearance', async t => {
  const { storage, input, evidenceVersionId } = fixture(t);
  const prior = '示例项目原始发布公告说明，示例项目在2024年发布。';
  bindResearch(storage, evidenceVersionId, prior);
  const sent: string[] = [];
  fetchStub(t, async (_, init) => {
    sent.push(JSON.parse(String(init!.body)).query);
    return Response.json({ results: [source()] });
  });
  const provider = new FixedFactProvider({ judge: ({ claims: [claim] }, round) => {
    const [item] = claim!.evidence;
    return [verdict(claim!, round === 1 ? 'CONTRADICTED' : 'SUPPORTED', [item!.id])];
  } });
  const app = new WritingApplicationService({ storage, provider, factSearchConfiguration: tavily });
  assert.ok((await app.runFactCheck(input())).ok);
  assert.equal(provider.verification[0]!.claims[0]!.evidence[0]?.text, prior);
  assert.deepEqual(sent, []);
  assert.ok((await app.runFactCheck(input())).ok);
  assert.deepEqual(sent, [query]);
  assert.equal(provider.verification[1]!.claims[0]!.evidence[0]?.text, articleQuote);
  // A fresh match without a specific explanation cannot resolve the previous finding.
  assert.equal(storage.getFactCheckStatus(projectId).assessment!.payload.claims[0]!.priorBlocker?.status, 'unresolved');
});

test('a mixed local batch delivers the fallback search once and accepts the last funded judgment after a row repair', async t => {
  const local = '登记处公布了2022年的申请数据。';
  const { storage, input, evidenceVersionId } = fixture(t, [local, articleQuote].join('\n\n'), { claims: [{
    evidence_id: 'E042', claim_type: 'date', claim_text: local, source_quote: local, source_title: '登记年报',
    source_url: 'https://example.org/registration', source_publisher: '登记处', accessed_at: '2026-11-28',
    verification_status: 'search_excerpt', reliability: 'high', use_boundary: '只记录受理申请的年份。',
  }] });
  bindResearch(storage, evidenceVersionId, local);
  const sent: string[] = [];
  fetchStub(t, async (_, init) => {
    sent.push(JSON.parse(String(init!.body)).query);
    return Response.json({ results: [source()] });
  });
  const provider = new FixedFactProvider({ claims: [
    { ...publicClaim, articleQuote: local, claimText: local, matchedEvidenceIds: ['E042'] }, publicClaim,
  ], judge: ({ claims }, round) => {
    if (round === 1) {
      assert.equal(claims[1]!.evidence.length, 0);
      return [verdict(claims[0]!, 'SUPPORTED', ['E042']), verdict(claims[1]!, 'SUPPORTED', ['E042'])];
    }
    assert.deepEqual(claims.map(c => c.claimId), ['C002']);
    if (round === 2) return [verdict(claims[0]!)]; // no supplemental word, use the extraction's original query
    assert.equal(claims[0]!.evidence[0]!.text, articleQuote);
    return [verdict(claims[0]!, 'SUPPORTED', [claims[0]!.evidence[0]!.id])];
  } });
  const app = new WritingApplicationService({ storage, provider, factSearchConfiguration: tavily });
  const result = await app.runFactCheck(input());
  assert.equal(result.ok, true, JSON.stringify(failures(storage, result.runId)));
  assert.deepEqual(sent, [query]);
  assert.equal(provider.requests.length, 4);
  assert.deepEqual(failures(storage, result.runId), []);
  assert.deepEqual(storage.getFactCheckStatus(projectId).assessment!.payload.claims.map(c => c.status), ['SUPPORTED', 'SUPPORTED']);
  assert.equal(toolRequests(storage, result.runId).filter(name => name === 'submit_fact_check').length, 1);
});

test('an oversized use boundary is reported without claiming a comparison or sending its fact to search', async t => {
  const { storage, input } = fixture(t, articleQuote, { claims: [
    { evidence_id: 'E042', claim_type: 'date', claim_text: publicClaim.claimText, source_quote: articleQuote,
      source_title: '公告', source_publisher: '登记机构', accessed_at: '2026-11-28', reliability: 'high',
      verification_status: '待核实', use_boundary: '仅适用于本期间。'.repeat(4000), source_url: sourceURL },
  ] });
  const provider = new FixedFactProvider({ claims: [{ ...publicClaim, matchedEvidenceIds: ['E042'] }] });
  const app = new WritingApplicationService({ storage, provider, factSearchConfiguration: tavily });
  fetchStub(t, async () => { throw new Error('unexpected search'); });
  const result = await app.runFactCheck(input());
  assert.equal(result.ok, true, JSON.stringify(failures(storage, result.runId)));
  assert.deepEqual(toolRequests(storage, result.runId), ['prepare_fact_check', 'record_fact_judgment', 'submit_fact_check']);
  assert.equal(provider.requests.length, 2);
  assert.deepEqual(provider.verification[0]!.claims[0]!.evidence, []);
  const [saved] = storage.getFactCheckStatus(projectId).assessment!.payload.claims;
  assert.equal(saved?.status, 'UNSUPPORTED');
  assert.equal(saved.ledgerComparison, undefined);
  assert.deepEqual(saved.verificationRecordIds, []);
  assert.match(saved.evidenceSummary, /E042.*超出输入上限/);
});

test('a gap judgment can identify the cited PDF while using only the newly retrieved cover as proof', async t => {
  const pdf = 'https://example.test/research.pdf?lang=en';
  const gap = '示例大学的博士论文';
  const quote = gap + '记载，' + articleQuote;
  const { storage, input } = fixture(t, quote, { claims: [
    { evidence_id: 'E042', claim_type: 'date', claim_text: articleQuote, source_quote: articleQuote,
      source_title: '项目史', source_publisher: '档案室', accessed_at: '2026-11-28', reliability: 'high',
      verification_status: '待核实', use_boundary: '只记载发布时间。', source_url: pdf + '#page=6' },
  ] });
  fetchStub(t, async () => Response.json({ results: [
    { url: pdf + '#page=1', title: 'Project history', content: 'Example University. Dissertation submitted for the degree of Doctor of Philosophy.' },
  ] }));
  const provider = new FixedFactProvider({ claims: [
    { ...publicClaim, articleQuote: quote, claimText: quote, matchedEvidenceIds: ['E042'] },
  ], judge: ({ claims }, round) => {
    const current = claims[0]!;
    if (round === 1) return [{ ...verdict(current, 'UNSUPPORTED', ['E042']), partial: true,
      summary: '台账只记载发布年份。', gapQuote: gap, uncoveredPoint: '是否为示例大学的博士论文',
      supplementQuery: 'Example University dissertation project history' }];
    assert.equal(current.articleQuote, gap);
    assert.match(current.evidence[0]!.text, /Doctor of Philosophy/u);
    assert.deepEqual(current.evidence.map(e => e.id), ['C001.1']);
    return [verdict(current, 'SUPPORTED', ['C001.1'])];
  } });
  const result = await new WritingApplicationService({ storage, provider, factSearchConfiguration: tavily }).runFactCheck(input());
  assert.equal(result.ok, true, JSON.stringify(failures(storage, result.runId)));
  assert.equal(provider.verification.length, 2);
  const wire = JSON.parse(provider.requests.at(-1)!.messages[1]!.content);
  assert.deepEqual(wire.claims[0].sameDocument, { evidenceId: 'C001.1', priorLedgerId: 'E042', priorQuote: articleQuote });
  assert.equal(storage.getFactCheckStatus(projectId).assessment!.payload.claims[0]!.externalGap?.status, 'SUPPORTED');
});

test('an excerpt obtained for a sibling in the first round can settle a ledger gap without sending another word', async t => {
  const datedQuote = articleQuote + '附件于3月1日提交。';
  const otherQuote = '法务另交了一份附件。';
  const filingQuery = 'Example filing March 1 affidavit';
  const ids = ['E042', 'E051', 'E063'];
  const { storage, input } = fixture(t, [datedQuote, otherQuote].join('\n'), { claims: ids.map(evidence_id => ({
      evidence_id, claim_type: 'date', claim_text: articleQuote, source_quote: articleQuote,
      source_title: '项目公告', source_publisher: '登记机构', accessed_at: '2026-11-28', reliability: 'high',
      verification_status: '待核实', use_boundary: '只记录项目发布年份。', source_url: sourceURL + '/' + evidence_id,
  })) });
  const sent: string[] = [];
  fetchStub(t, async (_url, init) => {
    sent.push(JSON.parse(String(init?.body)).query);
    return Response.json({ results: [{ url: 'https://example.test/filing', title: 'Example filing',
      content: 'On March 1, 2025, Example filed its affidavit and attachment.' }] });
  });
  const provider = new FixedFactProvider({ claims: [
    { ...publicClaim, articleQuote: datedQuote, claimText: datedQuote, matchedEvidenceIds: ids },
    { ...publicClaim, articleQuote: otherQuote, claimText: otherQuote, suggestedQuery: filingQuery },
  ], judge: ({ claims }, round) => {
    if (round === 1) {
      assert.deepEqual(claims[0]!.evidence.map(row => row.id), ids);
      return [
        { ...verdict(claims[0]!, 'UNSUPPORTED', ids), partial: true, summary: '台账只记载发布年份。',
          uncoveredPoint: '附件是否于3月1日提交', gapQuote: '3月1日提交', supplementQuery: filingQuery },
        verdict(claims[1]!, 'SUPPORTED', [claims[1]!.evidence[0]!.id]),
      ];
    }
    assert.deepEqual(claims.map(claim => claim.articleQuote), ['3月1日提交']);
    assert.match(claims[0]!.evidence[0]!.text, /March 1/);
    return [verdict(claims[0]!, 'SUPPORTED', [claims[0]!.evidence[0]!.id])];
  } });
  const app = new WritingApplicationService({ storage, provider, factSearchConfiguration: tavily });
  const result = await app.runFactCheck(input());
  assert.equal(result.ok, true, JSON.stringify(failures(storage, result.runId)));
  assert.deepEqual(sent, [filingQuery]);
  assert.equal(provider.verification.length, 2);
  const wire = JSON.parse(provider.requests.at(-1)!.messages[1]!.content);
  assert.deepEqual(wire.claims[0].priorSources, ids.map(ledgerId => ({ ledgerId, quote: articleQuote, useBoundary: '只记录项目发布年份。' })));
  assert.ok(wire.claims[0].evidence.every((r: { id: string }) => !ids.includes(r.id)));
  const events = storage.listRunEvents(result.runId);
  assert.equal(events.filter(event => event.type === 'search.attempt_started').length, 1);
  const [mixed, external] = storage.getFactCheckStatus(projectId).assessment!.payload.claims;
  assert.equal(mixed!.externalGap?.status, 'SUPPORTED');
  assert.deepEqual(mixed!.ledgerComparison?.evidenceIds, ids);
  for (const id of ids) assert.ok(mixed!.sourceReference?.includes(sourceURL + '/' + id));
  assert.ok(mixed!.sourceReference?.includes('example.test/filing'));
  const receipt = events.find(e => e.type === 'tool.requested' && e.payload.toolName === 'import_fact_source_rows');
  assert.ok(receipt);
  assert.deepEqual(mixed!.verificationRecordIds, [receipt.payload.callId]);
  assert.notDeepEqual(mixed!.verificationRecordIds, external!.verificationRecordIds);
});

test('disabled search makes no requests or tools available and explains that the assessment was not verified online', async t => {
  const { storage, input } = fixture(t);
  let networkCalls = 0;
  fetchStub(t, async () => { networkCalls++; throw new Error('unexpected egress'); });
  const provider = new FixedFactProvider();
  const app = new WritingApplicationService({ storage, provider });
  const result = await app.runFactCheck({ ...input(), budget: { maxModelRequests: 2, maxToolCalls: 3, maxRetriesPerRequest: 0, maxMajorRevisions: 0 } });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(networkCalls, 0);
  assert.equal(provider.requests.length, 2);
  assert.deepEqual(provider.verification[0]?.claims[0]?.evidence, []);
  assert.deepEqual(toolRequests(storage, result.runId), ['prepare_fact_check', 'record_fact_judgment', 'submit_fact_check']);
  const saved = storage.getFactCheckStatus(projectId).assessment!;
  assert.equal(saved.status, 'passed');
  assert.equal(saved.payload.claims[0]!.status, 'UNSUPPORTED');
  assert.match(factCheckCompletionSummary(saved), /仅模型复核，未联网验证/);
});

test('firsthand-only article does not send a word and repeats with the same derived title', async t => {
  const { storage, input } = fixture(t, '# 客户会议\n\n昨天我参加了客户会议。');
  let networkCalls = 0;
  fetchStub(t, async () => { networkCalls++; throw new Error('unexpected egress'); });
  const provider = new FixedFactProvider({ claims: [] });
  const app = new WritingApplicationService({ storage, provider, factSearchConfiguration: tavily });
  const first = await app.runFactCheck(input());
  assert.equal(first.ok, true, JSON.stringify(first));
  const titleVersionId = storage.inspectProject(projectId)!.currentTitleVersionId;
  const second = await app.runFactCheck(input());
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(second.publicationReady, true);
  assert.equal(provider.requests.length, 4);
  assert.deepEqual(provider.verification.map(group => group.claims), [[], []]);
  assert.equal(networkCalls, 0);
  assert.ok(titleVersionId);
  assert.equal(storage.inspectProject(projectId)!.currentTitleVersionId, titleVersionId);
  assert.equal(storage.listArtifactVersions(projectId, 'title', 'main').length, 1);
  assert.deepEqual(storage.getFactCheckStatus(projectId).assessment!.payload.claims, []);
});

test('a personal recollection cannot discharge an external claim or contradict an established finding', () => {
  const title = '离开家以后，我才读懂小时候的自己';
  const history = (text: string, status: 'UNSUPPORTED' | 'CONTRADICTED' = 'UNSUPPORTED') => ({
    blockers: [{ snapshotId: 'saved', prepared: undefined, knownProofs: [], claim: {
      location: 'title', claimId: 'C002', claimType: 'other', checkReason: 'key_fact', risk: 'red',
      status, supportScope: 'none', articleQuote: text, claimText: text, matchedEvidenceId: null,
      sourceReference: null, evidenceSummary: '待查', recommendedAction: '复核',
    } }], incomplete: [],
  } satisfies Parameters<typeof personalReview>[0]);
  const body = { P1: '回望那段日子，我终于理解了自己。' };
  const originals = ['我在《搬家记》里写过，那时的我很害怕离别。'];
  assert.equal(personalReview(history(title), body, title, originals).T, title);
  assert.equal(personalReview(history(title), body, title, []).T, undefined);
  assert.equal(personalReview(history(title, 'CONTRADICTED'), body, title, originals).T, undefined);
  for (const mixed of ['我终于明白，公司曾因造假被处罚', '回忆我被学校开除那年', '我才知道，90%的人和我一样']) {
    assert.equal(personalReview(history(mixed), body, mixed, originals).T, undefined);
  }
  assert.ok(ownReflection('我以前在《搬家记》里写过，那时我很怕分开。', originals));
  assert.ok(!ownReflection('我以前在《搬家记》里写过，公司违法。', originals));
  assert.ok(!ownReflection('我曾在《新家》里写过，那时我很怕分开。', originals));
  assert.ok(!ownReflection('我曾在《搬家记》里写过，那时我很怕分开。', ['我买了《搬家记》。']));
});

test('a separate quote credit stays with the original speaker and is judged again from saved pages', async t => {
  const line = '“沿河散步时，我第一次注意到桥下的飞鸟。”', credit = '——叶平';
  const span = line + '\n\n' + credit;
  const rows = [line, credit].map(text => ({ articleQuote: text, claimText: text, suggestedQuery: '叶平 沿河散步 飞鸟',
    matchedEvidenceIds: [], location: 'body' as const }));
  assert.deepEqual(attachQuoteCredit(rows, line + '\n\n另一幕。\n\n' + credit), rows);
  assert.deepEqual(attachQuoteCredit(rows, span + '\n\n' + line), rows);
  assert.deepEqual(attachQuoteCredit(rows, span).map(c => c.articleQuote), [span]);
  const { storage, input } = fixture(t, '# 桥下\n\n' + span);
  const sessionId = 'recheck-quote';
  storage.createSession({ projectId, sessionId, purpose: 'test' });
  let searches = 0;
  fetchStub(t, async () => {
    searches++;
    return Response.json({ results: [{ url: sourceURL, title: '散步访谈', content: '叶平写道：' + line }] });
  });
  const provider = new FixedFactProvider({ claims: rows, judge: ({ claims }) =>
    claims.map(c => verdict(c, 'SUPPORTED', [c.evidence[0]!.id])) });
  const app = new WritingApplicationService({ storage, provider, factSearchConfiguration: tavily });
  for (let n = 0; n < 3; n++) {
    const res = await app.runFactCheck({ ...input(), sessionId });
    assert.ok(res.ok && res.publicationReady, JSON.stringify(failures(storage, res.runId)));
    assert.deepEqual(provider.verification[n]!.claims.map(c => c.articleQuote), [span]);
    assert.equal(searches, 1);
  }
});

test('six word cap applies even when configured higher and each excess word has a zero-charge receipt', async t => {
  const claims = Array.from({ length: 8 }, (_, index) => ({
    articleQuote: `样例事项的编号是第${index + 100}号。`, claimText: `事项编号 ${index + 100}`, suggestedQuery: `公开公告核对 ${index + 100}`, location: 'body',
  }));
  const { storage, input } = fixture(t, '# 样例目录\n\n' + claims.map(claim => claim.articleQuote).join('\n'));
  const sent: string[] = [];
  fetchStub(t, async (_url, init) => { sent.push(JSON.parse(String(init?.body)).query); return Response.json({ results: [] }); });
  const provider = new FixedFactProvider({ claims });
  const app = new WritingApplicationService({ storage, provider, factSearchConfiguration: () => tavily({ searchLimit: 12 }) });
  const result = await app.runFactCheck(input());
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(sent, claims.slice(0, 6).map(claim => claim.suggestedQuery));
  const receipts = [...fixedFactSearchReceipts(storage.listRunEvents(result.runId)).values()];
  assert.equal(receipts.length, 8);
  assert.equal(receipts.filter(receipt => receipt.quotaCharged).length, 6);
  assert.equal(receipts.filter(receipt => receipt.reason === 'SEARCH_LIMIT_REACHED' && !receipt.quotaCharged).length, 2);
  assert.equal(provider.requests.length, 2);
  assert.equal(storage.getFactCheckStatus(projectId).assessment!.payload.claims.length, 8);
});

for (const partial of [false, true]) test(`one supplemental word adds evidence before a focused second judgment (prior partial=${partial})`, async t => {
  const { storage, input } = fixture(t);
  const supplementalQuery = '发布年份 原始纸质档案';
  const sent: string[] = [];
  fetchStub(t, async (_url, init) => {
    sent.push(JSON.parse(String(init?.body)).query);
    const first = partial ? Array.from({length:4}, (_,index)=>({url:`https://example.test/partial/${index}`, title:'原公告', content:`示例项目在2025年宣布准备发布；资料编号 ${index}。`})) : [];
    return Response.json({ results: sent.length === 1 ? first : [source()] });
  });
  const provider = new FixedFactProvider({ traceStorage: storage, judge: ({ claims }, attempt) => {
    const [claim] = claims;
    if (attempt === 1) {
      assert.equal(claim!.evidence.length, partial ? 4 : 0);
      const cited=partial ? [claim!.evidence[3]!.id] : [];
      return [{ ...verdict(claim!, 'UNSUPPORTED', cited), supplementQuery: supplementalQuery,
        ...(partial ? { partial: true, gapQuote: '在2025年发布', uncoveredPoint: '项目的实际发布年份' } : {}) }];
    }
    const matching = claim!.evidence.find(item => item.url === sourceURL);
    assert.ok(matching);
    if (partial) assert.ok(claim!.evidence.some(item=>item.url==='https://example.test/partial/3'));
    return [verdict(claim!, 'SUPPORTED', [matching.id])];
  } });
  const app = new WritingApplicationService({ storage, provider, factSearchConfiguration: () => tavily({ searchLimit: 2 }) });
  const result = await app.runFactCheck({ ...input(), budget: { maxModelRequests: 3, maxToolCalls: 6, maxRetriesPerRequest: 0, maxMajorRevisions: 0 } });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(sent, [query, supplementalQuery]);
  assert.equal(provider.requests.length, 3);
  assert.equal(storage.getFactCheckStatus(projectId).assessment!.payload.claims[0]!.status, 'SUPPORTED');
  assert.equal(toolRequests(storage, result.runId).filter(name => name === 'submit_fact_check').length, 1);
});

for (const boundary of ['TOOL_BUDGET_EXHAUSTED', 'MODEL_BUDGET_EXHAUSTED'] as const) {
  test(`optional supplement preserves the first judgment and final submission when the ${boundary === 'TOOL_BUDGET_EXHAUSTED' ? 'tool' : 'model'} allowance is spent`, async t => {
    const { storage, input } = fixture(t);
    const supplementalQuery = '发布年份 原始纸质档案';
    const sent: string[] = [];
    fetchStub(t, async (_url, init) => { sent.push(JSON.parse(String(init?.body)).query); return Response.json({ results: [] }); });
    const provider = new FixedFactProvider({ judge: ({ claims }) => [{ ...verdict(claims[0]!), supplementQuery: supplementalQuery }] });
    const app = new WritingApplicationService({ storage, provider, factSearchConfiguration: () => tavily({ searchLimit: 2 }) });
    const result = await app.runFactCheck({ ...input(), budget: { maxModelRequests: boundary === 'TOOL_BUDGET_EXHAUSTED' ? 3 : 2,
      maxToolCalls: boundary === 'TOOL_BUDGET_EXHAUSTED' ? 4 : 8, maxRetriesPerRequest: 0, maxMajorRevisions: 0 } });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(sent, [query]);
    const skipped = fixedFactSearchReceipts(storage.listRunEvents(result.runId)).get(supplementalQuery);
    assert.equal(skipped?.state, 'skipped');
    assert.equal(skipped?.reason, boundary);
    assert.equal(skipped?.quotaCharged, false);
    assert.equal(provider.requests.length, 2);
    assert.equal(storage.getFactCheckStatus(projectId).assessment!.payload.claims[0]!.status, 'UNSUPPORTED');
    assert.equal(toolRequests(storage, result.runId).filter(name => name === 'submit_fact_check').length, 1);
  });
}

for (const retryOnce of [false, true]) {
  test(`network batch leaves the model and submission allowance for judgment ${retryOnce ? 'with one safe provider retry' : 'at its exact limit'}`, async t => {
    const { storage, input } = fixture(t);
    let searches = 0;
    fetchStub(t, async () => { searches++; return Response.json({ results: [source()] }); });
    const provider = new FixedFactProvider({ failure: attempt => retryOnce && attempt === 1
      ? { code: 'RATE_LIMITED', message: 'offline retry fixture', retryable: true } : undefined });
    const app = new WritingApplicationService({ storage, provider, factSearchConfiguration: tavily });
    const result = await app.runFactCheck({ ...input(), budget: { maxModelRequests: retryOnce ? 3 : 2, maxToolCalls: 5,
      maxRetriesPerRequest: retryOnce ? 1 : 0, maxMajorRevisions: 0 } });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(searches, 1);
    assert.equal(provider.requests.length, retryOnce ? 3 : 2);
    const events = storage.listRunEvents(result.runId);
    assert.equal(events.filter(event => event.type === 'request.failed').length, retryOnce ? 1 : 0);
    assert.equal(toolRequests(storage, result.runId).filter(name => name === 'submit_fact_check').length, 1);
  });
}

test('cold resume preserves successful search and preparation under the same run and rejects the wrong conversation', async t => {
  const scenario = fixture(t);
  let searches = 0;
  fetchStub(t, async () => { searches++; return Response.json({ results: [source()] }); });
  const firstProvider = new FixedFactProvider({ failure: () => ({ code: 'RATE_LIMITED', message: 'retry later', retryable: true, retryAfterMs: 120_000 }) });
  const original = new WritingApplicationService({ storage: scenario.storage, provider: firstProvider, factSearchConfiguration: tavily });
  const initial = await original.runFactCheck({ ...scenario.input(), budget: { maxModelRequests: 4, maxToolCalls: 5, maxRetriesPerRequest: 1, maxMajorRevisions: 0 } });
  assert.equal(initial.ok, false);
  assert.equal(scenario.storage.getRun(initial.runId)?.stopReason, 'PROVIDER_RETRY_DEFERRED');
  assert.equal(searches, 1);
  const storage = scenario.reopen();
  const provider = new FixedFactProvider({ traceStorage: storage, id: 'replacement-after-restart', judge: ({ claims: [claim] }) => {
    const original = claim!.evidence.find(item => item.url === sourceURL);
    assert.ok(original);
    return [verdict(claim!, 'SUPPORTED', [original.id])];
  } });
  const rebuilt = new WritingApplicationService({ storage, provider, factSearchConfiguration: tavily });
  const resume = { ...scenario.input(), operationId: 'resume-facts', runId: initial.runId, decision: 'resume' as const };
  assert.throws(() => rebuilt.resumeFactCheck({ ...resume, sessionId: 'another-conversation' }), { code: 'RUN_SCOPE_INVALID' });
  assert.equal(storage.listRunEvents(initial.runId).filter(event => event.type === 'run.resumed').length, 0);
  const completed = await rebuilt.resumeFactCheck(resume).result;
  assert.equal(completed.ok, true, JSON.stringify(completed));
  assert.equal(completed.runId, initial.runId);
  assert.equal(searches, 1);
  assert.equal(provider.requests.length, 1);
  assert.equal(provider.verification.length, 1);
  assert.equal(storage.listRuns(projectId).length, 1);
  assert.equal(toolRequests(storage, initial.runId).filter(name => name === 'prepare_fact_check').length, 1);
  assert.throws(() => rebuilt.resumeFactCheck({ ...resume, ...scenario.input(), operationId: 'resume-completed-facts' }), { code: 'RUN_NOT_RESUMABLE' });
});

test('ignores a redundant self-link on a body fact without changing distinct links or claim ids', () => {
  const body = { paragraphId: 'P5.2-4', claimText: '车站夜间开放。', matchedEvidenceIds: ['E042'], separateBodyFact: true };
  const title = { paragraphId: 'T', bodyParagraphId: 'P5.2-4', matchedEvidenceIds: ['E042'] };
  const conflict = { ...body, bodyParagraphId: 'P5.3' };
  const duplicate = { ...body, bodyParagraphId: 'P5.2-P5.4' };
  const input = { claims: [title, duplicate, conflict] };
  assert.deepEqual(normalizeExtractionLocators(input), { claims: [title, body, conflict] });
  assert.equal(duplicate.bodyParagraphId, 'P5.2-P5.4');
});
