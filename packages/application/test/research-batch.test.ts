import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { setImmediate as immediate } from 'node:timers/promises';
import { createToolPermissionGrant, ToolRegistry } from '../../runtime/tools/src/index.js';
import { openWorkspaceStorage } from '../../storage/src/index.js';
import type { ArtifactVersion } from '../../writing-core/src/index.js';
import { createFactSearchTools, RESEARCH_BATCH_SEARCH_ORIGIN, resolveSavedNumberedSearchResult } from '../src/fact-search.js';
import { executeResearchBatch } from '../src/research-batch.js';
import { focusResearchPassage, lightResearchPolicy, lightResearchTools, preferFieldReports } from '../src/light-research.js';
import { SELECTED_RESEARCH_EXCERPT_LIMIT } from '../src/research-readings.js';

it('retains the finding past the leading preview only in its own source, with no stitched quotation', () => {
  const prefix = '前'.repeat(SELECTED_RESEARCH_EXCERPT_LIMIT);
  const quote = '受访者说，邻居申请过，自己没有申请。';
  const row = { kind: 'search_excerpt' as const, id: 'Q2R3', text: prefix + quote + '后文', url: 'https://news.test/a#new' };
  const leads = [{ url: 'https://news.test/a#old', highlight: quote }];
  const result = focusResearchPassage(row, leads);
  assert.equal(result.id, 'Q2R3');
  assert.equal(result.text.length, SELECTED_RESEARCH_EXCERPT_LIMIT);
  assert.ok(result.text.includes(quote) && row.text.includes(result.text));
  assert.equal(result.topicQuote, quote);
  assert.equal(focusResearchPassage({ ...row, url: 'https://news.test/b' }, leads).text, prefix);
  assert.equal(focusResearchPassage({ ...row, coversReference: true }, leads).topicQuote, undefined);
  assert.equal(focusResearchPassage(row, [{ ...leads[0]!, highlight: '自己申请过' }]).text, prefix);
});
import { mergeResearchSupplement } from '../src/research-evidence.js';
import { researchReadings } from '../src/research-readings.js';

it('surfaces a field report beyond the preview without moving another query or changing receipt IDs', () => {
  const hits = ['发布最新进展。', '建议记者走访。', '复述昨天的通报。', '记者在站台看到调度员把交接单交给司机。']
    .map((text, i) => ({ id: 'Q1R' + (i + 1), group: 'one', text }));
  const rule = { id: 'Q2R1', group: 'two', text: '交班流程规定。' };
  const original = [hits[0]!, rule, ...hits.slice(1)];
  const ranked = preferFieldReports(original);
  assert.deepEqual(ranked, [hits[3], rule, hits[0], hits[1], hits[2]]);
  assert.equal(ranked[0], original[4]);
  assert.equal(original[0]!.id, 'Q1R1');
});

it('keeps the scene and a later scope clarification together only when following a public lead', () => {
  const rows = [
    '记者在大厅看到有人排队。',
    '现场画面显示窗口排起了长队。',
    '记者走访了服务站。',
    '希望尽快回应。老人是否无需再到场？',
    '中心回应，本次变更仅涉及首次申请，续办无需到场。',
  ].map((text, i) => ({ id: 'Q2R' + (i + 1), group: 'second', text }));
  const other = { id: 'Q1R1', group: 'first', text: '办理业务需要哪些材料？' };
  const input = [rows[0]!, other, ...rows.slice(1)];
  assert.deepEqual(preferFieldReports(input), input);
  const result = preferFieldReports(input, true);
  assert.deepEqual(result.map(r => r.id), ['Q2R1', 'Q1R1', 'Q2R5', 'Q2R2', 'Q2R3', 'Q2R4']);
  assert.equal(result[2], rows[4]);
  assert.equal(input[2], rows[1]);
});

it('gives a distinct follow-up the preview slot ahead of duplicate wire copy without losing its receipt', () => {
  const rows = ['已开通线上申请。', '已开通线上申请。', '申请流程见通告。', '两位住户提交后仍在等上门勘察。']
    .map((text, i) => ({ id: 'Q1R' + (i + 1), group: 'one', text }));
  const other = { id: 'Q2R1', group: 'two', text: rows[0]!.text };
  const ranked = preferFieldReports([rows[0]!, other, ...rows.slice(1)]);
  assert.deepEqual(ranked.map(x => x.id), ['Q1R1', 'Q2R1', 'Q1R3', 'Q1R4', 'Q1R2']);
  assert.equal(ranked.at(-1), rows[1]);
  const different = { ...rows[1]!, text: '未开通线上申请。' };
  assert.deepEqual(preferFieldReports([rows[0]!, different]), [rows[0], different]);
});

const run = { projectId: 'p', runId: 'r' };
const permissionGrant = createToolPermissionGrant({ ...run, permissions: ['network:https:read'] });
const quote = '来自本轮真实保存的测试摘录，可以按原字引用。';
const source = 'https://example.org/research';
const response = () => Response.json({ results: [{ url: source, title: '公开资料', content: quote }] });
type Storage = ReturnType<typeof openWorkspaceStorage>;

function fixture(toolCalls = 12) {
  const workspacePath = mkdtempSync(join(tmpdir(), 'writing-research-batch-'));
  let storage = openWorkspaceStorage({ workspacePath });
  storage.createProject({ projectId: 'p', operationId: 'create', name: '公开资料检索', mode: 'quick', actor: { kind: 'user', id: 'test' } });
  storage.createSession({ projectId: 'p', sessionId: 's', purpose: 'research' });
  storage.startRun({ ...run, sessionId: 's', planVersion: 'test', budget: { maxModelRequests: 8, maxToolCalls: toolCalls,
    maxRetriesPerRequest: 0, maxMajorRevisions: 0 } });
  return {
    get storage() { return storage; },
    restart() {
      storage.close();
      storage = openWorkspaceStorage({ workspacePath });
      storage.recoverProjectRuns(run.projectId);
      storage.resumeRun({ ...run, operationId: 'resume', decision: 'resume' });
    },
    close() { storage.close(); rmSync(workspacePath, { recursive: true, force: true }); },
  };
}

function makeSearch(storage: Storage, fetch: typeof globalThis.fetch, researchSearchLimit = 10) {
  return createFactSearchTools({ purpose: 'research', storage, fetch,
    configuration: () => ({ parallelEnabled: false, tavilyEnabled: true, authorizationMode: 'enabled_services', researchSearchLimit,
      getTavilyKey: async () => 'synthetic-key' }) });
}

function context(operationId = 'batch', abortSignal = new AbortController().signal) {
  return { ...run, operationId, abortSignal, expectedBodyVersionId: null, permissionGrant };
}

it('keeps valid selections when a gap is returned as a note with its own local id and boundary', async () => {
  const f = fixture();
  try {
    const search = makeSearch(f.storage, async () => assert.fail('Selection should not search again'));
    const registry = ToolRegistry.create(lightResearchTools(f.storage, search));
    const select = (args: any) => registry.execute({ id: 'save', name: 'select_research_materials', arguments: args,
      rawArguments: JSON.stringify(args) }, { ...context(), permissionGrant: createToolPermissionGrant({ ...run, permissions: ['workflow:submit'] }) });
    const selections = Array.from({ length: 6 }, (_, i) => ({ id: 'Q2R' + (i + 1), point: '货车当天已出发。', boundary: '到达时间未知。', claim_type: 'case_report' }));
    const note = { id: 'gap1', point: '没有送达时间。', boundary: '出发不能写成已送达。' };
    const result = await select({ selections, gaps: [note, '缺少收据。'] });
    assert.ok(result.ok, JSON.stringify(result));
    assert.deepEqual(result.result, { selections, gaps: ['没有送达时间。出发不能写成已送达。', '缺少收据。'] });
    const ordinary = await select({ selections, gaps: ['没有送达时间。出发不能写成已送达。', '缺少收据。'] });
    assert.ok(ordinary.ok);
    assert.deepEqual(ordinary.result, result.result);
    const otherPoint = { ...selections[0], point: '司机换了交接地点。', boundary: '没有收货签名。' };
    const duplicate = await select({ selections: [selections[0], otherPoint, otherPoint, ...selections.slice(1)], gaps: [] });
    assert.ok(duplicate.ok);
    assert.deepEqual(duplicate.result, { selections: [
      { ...selections[0], point: '货车当天已出发。\n司机换了交接地点。', boundary: '到达时间未知。\n没有收货签名。' },
      ...selections.slice(1),
    ], gaps: [] });
    assert.equal((await select({ selections: [{ ...selections[0], id: 42 }], gaps: [note] })).ok, false);
  } finally { f.close(); }
});

it('research rework searches only the bound gap and keeps both the old and supplementary source identities', async () => {
  const f = fixture();
  try {
    const gap = '纠错是否计入带教工时';
    const sent: string[] = [];
    const search = makeSearch(f.storage, async (_url, init) => {
      sent.push(JSON.parse(String(init?.body)).query);
      return response();
    });
    const events = f.storage.listRunEvents(run.runId);
    const policy = lightResearchPolicy({ storage: f.storage, events, assignment: events[0]!, expectedBodyVersionId: null,
      ready: true, unreadArtifacts: [], topic: '车间的技能传承', task: '补查一个工时问题。', directionFixed: true,
      materials: [], search, supplement: { base: { content: '{"claims":[]}' }, queries: [gap], reason: '没有工时记录' } });
    assert.equal(policy.localTool?.name, 'run_research_searches');
    const batch = policy.localTool!.arguments as { queries: string[]; deadlineAt: number };
    const receipts = await executeResearchBatch({ storage: f.storage, search, ...batch }, context());
    assert.deepEqual(sent, [gap]);
    assert.equal(receipts.searches[0]?.quotaCharged, true);
    const old = { evidence_id: 'E042', source_url: 'https://example.org/old', source_quote: 'The instructor checks the tool path.', claim_text: '旧案例。' };
    const base = { id: 'previous', content: JSON.stringify({ claims: [old], notes: '限原案例。' }) };
    const next = { ...old, source_url: source, source_quote: quote, claim_text: '本次所补工时材料。' };
    const supplement = JSON.stringify({ claims: [next, { ...old, evidence_id: 'E001', quoteZh: '带教员检查工具的运行轨迹。' }], notes: '仅限该记录。' });
    const merged = JSON.parse(mergeResearchSupplement(base, supplement));
    assert.deepEqual(merged.claims, [old, { ...next, evidence_id: 'E002' }]);
    assert.equal(merged.supplementNotes, '仅限该记录。');
    assert.equal(mergeResearchSupplement(base, supplement), JSON.stringify(merged));
  } finally { f.close(); }
});

it('keeps independent results and only the new anchored passage from mixed coverage of the reference', async () => {
  const f = fixture();
  try {
    const referenceUrl = 'https://mp.weixin.qq.com/s/fixture';
    const copied = '每个继承文明成果的普通人都持有一份原始股，新增财富可以按人平均分配。';
    const newQuote = '试点团队记录到四百位受访者中，有一百三十人曾拒绝额外工时。';
    const title = '全民分红为什么值得继续讨论';
    const author = '许某甲';
    assert.ok(f.storage.importMaterial({ projectId: 'p', operationId: 'main-reference', expectedProjectRevision: f.storage.inspectProject('p')!.revision,
      actor: { kind: 'user', id: 'test' }, materialId: 'author-web-fixture', displayName: title, sourceKind: 'web_snapshot', sourceReference: referenceUrl,
      role: 'source_verified', trustLabel: 'external_untrusted', permissionScope: 'project_only', sourceAuthor: author, content: copied }).ok);
    const record = (toolName: string, result: unknown) => f.storage.recordRunEvent({ ...run, operationId: toolName, type: 'tool.completed',
      payload: { result: { ok: true, toolName, result } } as any });
    const query = '公共分红试点 劳动参与 实际数据';
    const search = makeSearch(f.storage, async () => Response.json({ results: [
      { url: 'https://example.org/repost', title, content: copied },
      { url: 'https://example.org/report', title: author + '发文倡议全民分红，另有地方试点报告', content: `${copied}\n${newQuote}` },
      { url: source, title: '公共收入试点评估', content: quote },
    ] }));
    const assignment = f.storage.listRunEvents(run.runId)[0]!;
    const policy = (topic = '全民基本收入如何影响议价？') => lightResearchPolicy({ storage: f.storage, events: f.storage.listRunEvents(run.runId), assignment, expectedBodyVersionId: null,
      ready: true, unreadArtifacts: [], topic, audience: '做临时工的人', task: '', directionFixed: true,
      materials: f.storage.listMaterials('p'), search, sourceArticleUse: 'inspiration', reserveIndependentSearch: true });
    assert.equal(JSON.parse(policy().userMessage.split('COLLABORATION_STATE=')[1]!).audience, '做临时工的人');
    const queryContext = (topic: string) => JSON.parse(policy(topic).userMessage.split('COLLABORATION_STATE=')[1]!);
    const process = '夜间交接为什么会失灵，谁能决定重新派车？';
    assert.equal(queryContext('换个城市租房的第一个晚上').processQuestion, undefined);
    assert.match(queryContext(process).processQuestion, /原始调查.*规程/u);
    record('plan_research_queries', { queries: [query, '其他两地试点', '财政资金来源', '超出预留额度'] });
    assert.deepEqual(policy().localTool?.arguments.queries, [query, '其他两地试点', '财政资金来源']);
    record('run_research_searches', await executeResearchBatch({ storage: f.storage, search, queries: [query] }, context()));
    const selectionPrompt = JSON.parse(policy().userMessage.split('COLLABORATION_STATE=')[1]!);
    assert.equal(selectionPrompt.audience, '做临时工的人');
    assert.match(queryContext(process).processQuestion, /职责和触发条件/u);
    assert.equal(selectionPrompt.passages.find((p: any) => p.id === 'Q1R1').coversReference, true);
    assert.equal(selectionPrompt.passages.find((p: any) => p.id === 'Q1R2').coversReference, true);
    assert.equal(selectionPrompt.passages.find((p: any) => p.id === 'Q1R2').sourceHost, 'example.org');
    assert.match(policy().systemPrompt!, /每个 id 只选一次/u);
    assert.match(policy().systemPrompt!, /互相补足/u);
    const selection = (id: string, independentQuote?: string) => ({ id, point: '材料的要点', boundary: '限原摘录。',
      ...(independentQuote ? { independentQuote } : {}) });
    record('select_research_materials', { selections: [selection('Q1R1', copied), selection('Q1R2', newQuote), selection('Q1R3')], gaps: [] });
    const ledger = policy().localTool?.arguments.content as { claims: { source_url: string; source_quote: string }[] };
    assert.deepEqual(ledger.claims.map(row => [row.source_url, row.source_quote]), [['https://example.org/report', newQuote], [source, quote]]);
  } finally { f.close(); }
});

it('runs independent keywords concurrently, keeps the fast receipt at deadline, and does not resend the slow keyword', { timeout: 10_000 }, async t => {
  const f = fixture();
  try {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
    let confirmFastSave!: () => void;
    const fastSaved = new Promise<void>(resolve => { confirmFastSave = resolve; });
    const settle = f.storage.settleRuntimeOperation.bind(f.storage);
    t.mock.method(f.storage, 'settleRuntimeOperation', (input: Parameters<typeof settle>[0]) => {
      const receipt = settle(input);
      if (input.eventType === 'tool.completed') confirmFastSave();
      return receipt;
    });
    const requested: string[] = [];
    let finishFast!: () => void;
    let finishSlow!: () => void;
    const bothStarted = new Promise<void>(resolve => { finishFast = resolve; });
    const slow = new Promise<void>(resolve => { finishSlow = resolve; });
    const search = makeSearch(f.storage, async (_url, init) => {
      const { query } = JSON.parse(String(init?.body)) as { query: string };
      requested.push(query);
      if (requested.length === 2) finishFast();
      await (query === 'slow' ? slow : bothStarted);
      return response();
    });
    const batch = executeResearchBatch({ storage: f.storage, search, queries: ['public fact', ' ＰＵＢＬＩＣ　ＦＡＣＴ ', 'slow'],
      deadlineAt: Date.now() + 350 }, context());
    // Advance the deadline only after the fast result is durable. The speed of
    // the runner's SQLite writes has no bearing on the ordering under test.
    await fastSaved;
    t.mock.timers.tick(350);
    const result = await batch;
    assert.deepEqual(requested, ['public fact', 'slow'], 'the fast request waited for the slow request to start');
    const [fast, delayed] = result.searches;
    assert.equal(fast?.status, 'completed');
    assert.equal(delayed?.status, 'failed');
    assert.equal(delayed?.reason, 'SEARCH_BATCH_DEADLINE');
    assert.equal(delayed?.quotaCharged, true);
    finishSlow();
    await immediate();
    const events = f.storage.listRunEvents(run.runId);
    assert.equal(events.filter(event => event.type === 'tool.completed').length, 1);
    assert.equal(events.filter(event => event.type === 'tool.failed').length, 1);
    assert.equal(resolveSavedNumberedSearchResult(events, fast?.searchCallId, 1)?.excerpt, quote);
    const research: ArtifactVersion = { id: 'evidence-v1', artifactId: 'evidence', projectId: run.projectId, kind: 'evidence', logicalKey: 'main',
      content: JSON.stringify({ claims: [{ source_url: source, source_quote: quote, verification_status: 'search_excerpt' }] }),
      contentHash: 'fixture', actor: { kind: 'agent', id: 'writing-pack/researcher', runId: run.runId }, parentVersionIds: [],
      reason: 'workflow:research', requestSnapshotId: null, createdEventSeq: 100, operationId: 'ledger', createdAt: '2026-11-29' };
    assert.equal(researchReadings(f.storage, run.projectId, research)[0]?.text, quote);
    f.restart();
    const coldSearch = makeSearch(f.storage, async () => { throw new Error('should not send'); });
    const retried = await executeResearchBatch({ storage: f.storage, search: coldSearch,
      queries: ['PUBLIC FACT', 'slow'] }, context('retried'));
    assert.deepEqual(retried.searches.map(result => [result.status, result.searchCallId, result.quotaCharged]), [
      ['reused', fast?.searchCallId, false], ['skipped', delayed?.searchCallId, false],
    ]);
    assert.equal(coldSearch.budget(run.runId).used, 2);
  } finally { f.close(); }
});

it('preserves the configured search cap and two tool calls for the following local receipts', async () => {
  for (const [toolCalls, limit, reason] of [[6, 2, 'SEARCH_LIMIT_REACHED'], [4, 10, 'TOOL_BUDGET_EXHAUSTED']] as const) {
    const f = fixture(toolCalls);
    try {
      let sent = 0;
      const search = makeSearch(f.storage, async () => { sent++; return response(); }, limit);
      const result = await executeResearchBatch({ storage: f.storage, search, queries: ['one', 'two', 'three', 'four'] }, context());
      assert.equal(sent, 2);
      assert.deepEqual(result.searches.map(entry => entry.status), ['completed', 'completed', 'skipped', 'skipped']);
      assert.deepEqual(result.searches.slice(2).map(entry => entry.reason), [reason, reason]);
      assert.equal(f.storage.getRun(run.runId)?.usage.toolCalls, 2);
    } finally { f.close(); }
  }
});

it('caps a batch at four new keywords even with more available search quota', async () => {
  const f = fixture();
  try {
    let sent = 0;
    const search = makeSearch(f.storage, async () => { sent++; return response(); });
    const result = await executeResearchBatch({ storage: f.storage, search, queries: ['one', 'two', 'three', 'four', 'five'] }, context());
    assert.equal(sent, 4);
    assert.equal(result.searches[4]?.reason, 'SEARCH_BATCH_LIMIT_REACHED');
  } finally { f.close(); }
});

it('reuses a successful existing single-query tool receipt with its original binding', async () => {
  const f = fixture();
  try {
    const search = makeSearch(f.storage, async () => response());
    const registry = ToolRegistry.create(search.definitions);
    const call = { id: 'call_legacy', name: 'search_research_sources', arguments: { query: 'public fact' },
      rawArguments: '{"query":"public fact"}' };
    const request = { ...run, operationId: 'legacy' };
    f.storage.recordRunEvent({ ...request, type: 'tool.requested',
      payload: { actor: 'research', callId: call.id, toolName: call.name, arguments: call.arguments } });
    const result = await registry.execute(call, context(request.operationId));
    assert.equal(result.ok, true);
    f.storage.recordRunEvent({ ...request, type: 'tool.completed', payload: { result } });
    const batch = await executeResearchBatch({ storage: f.storage, queries: ['PUBLIC　FACT'],
      search: makeSearch(f.storage, async () => assert.fail('The old result should be reused')) }, context());
    assert.equal(batch.searches[0]?.status, 'reused');
    assert.equal(batch.searches[0]?.searchCallId, call.id);
    assert.equal(batch.searches[0]?.originals?.[0]?.excerpt, quote);
    assert.equal(f.storage.getRun(run.runId)?.usage.toolCalls, 0);
  } finally { f.close(); }
});

it('never resends a paid keyword recovered without a terminal receipt', async () => {
  const f = fixture();
  try {
    const input = { actor: 'research', origin: RESEARCH_BATCH_SEARCH_ORIGIN, requestId: 'batch',
      callId: 'call_crashed', toolName: 'search_research_sources', arguments: { query: 'paid keyword' } };
    f.storage.prepareRuntimeOperation({ ...run, operationId: 'paid', kind: 'tool_call', effect: 'read_only', input });
    f.storage.dispatchRuntimeOperation({ ...run, operationId: 'paid', eventType: 'tool.requested', eventPayload: input, budgetUse: { toolCalls: 1 } });
    f.storage.recordRunEvent({ ...run, operationId: 'paid', type: 'search.attempt_started',
      payload: { query: 'paid keyword', ordinal: 1, queryDispatched: true } });
    f.restart();
    let sent = 0;
    const search = makeSearch(f.storage, async () => { sent++; return response(); }, 1);
    const result = await executeResearchBatch({ storage: f.storage, search, queries: ['PAID KEYWORD', 'new'] }, context());
    assert.equal(result.searches[0]?.reason, 'SEARCH_OUTCOME_UNKNOWN');
    assert.equal(result.searches[0]?.searchCallId, 'call_crashed');
    assert.equal(result.searches[1]?.reason, 'SEARCH_LIMIT_REACHED');
    assert.equal(search.budget(run.runId).used, 1);
    assert.equal(sent, 0);
  } finally { f.close(); }
});

it('retains already saved evidence after a user stop and ignores late successes', async () => {
  const f = fixture();
  try {
    let releaseSlow!: () => void;
    const slow = new Promise<void>(resolve => { releaseSlow = resolve; });
    const search = makeSearch(f.storage, async (_url, init) => {
      if (JSON.parse(String(init?.body)).query === 'slow') await slow;
      return response();
    });
    const controller = new AbortController();
    const result = executeResearchBatch({ storage: f.storage, search, queries: ['fast', 'slow'] }, context('batch', controller.signal));
    const cancelled = assert.rejects(result, { code: 'ABORTED' });
    while (!f.storage.listRunEvents(run.runId).some(event => event.type === 'tool.completed')) await immediate();
    f.storage.cancelRun({ ...run, operationId: 'cancel', reason: 'manual stop' });
    controller.abort();
    await cancelled;
    const events = f.storage.listRunEvents(run.runId);
    releaseSlow();
    await immediate();
    assert.deepEqual(f.storage.listRunEvents(run.runId), events);
    assert.equal(events.filter(event => event.type === 'tool.completed').length, 1);
  } finally { f.close(); }
});

it('honors explicit per-keyword permission without prompting again after a denial', async () => {
  const f = fixture();
  try {
    const approvals: string[] = [];
    const sent: string[] = [];
    const makeManualSearch = () => createFactSearchTools({ purpose: 'research', storage: f.storage, fetch: async (_url, init) => {
      sent.push(JSON.parse(String(init?.body)).query);
      return response();
    }, configuration: () => ({ parallelEnabled: false, tavilyEnabled: true, getTavilyKey: async () => 'synthetic',
      authorizeQuery: async ({ query }) => { approvals.push(query); return query === 'approved'; } }) });
    const result = await executeResearchBatch({ storage: f.storage, search: makeManualSearch(),
      queries: ['approved', 'denied', 'unrequested'] }, context());
    assert.deepEqual(approvals, ['approved', 'denied']);
    assert.deepEqual(sent, ['approved']);
    assert.deepEqual(result.searches.map(item => item.status), ['completed', 'failed', 'failed']);
    f.restart();
    const retried = await executeResearchBatch({ storage: f.storage, search: makeManualSearch(),
      queries: ['another keyword'] }, context('retried'));
    assert.equal(retried.searches[0]?.reason, 'SEARCH_NOT_AUTHORIZED');
    assert.deepEqual(approvals, ['approved', 'denied']);
  } finally { f.close(); }
});

it('records approval interrupted by the batch deadline without retrying the dialog on resume', { timeout: 10_000 }, async t => {
  const f = fixture();
  try {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
    let showDialog!: () => void;
    const dialogShown = new Promise<void>(resolve => { showDialog = resolve; });
    let approvals = 0;
    const makeManualSearch = () => createFactSearchTools({ purpose: 'research', storage: f.storage,
      fetch: async () => assert.fail('no approved query'), configuration: () => ({
        parallelEnabled: false, tavilyEnabled: true, getTavilyKey: async () => 'synthetic',
        authorizeQuery: () => { approvals++; showDialog(); return new Promise(() => {}); },
      }) });
    const batch = executeResearchBatch({ storage: f.storage, search: makeManualSearch(),
      queries: ['first', 'second'], deadlineAt: Date.now() + 350 }, context());
    await dialogShown;
    t.mock.timers.tick(350);
    const result = await batch;
    assert.equal(result.searches[0]?.reason, 'SEARCH_APPROVAL_TIMEOUT');
    assert.equal(result.searches[0]?.quotaCharged, false);
    f.restart();
    const retried = await executeResearchBatch({ storage: f.storage, search: makeManualSearch(),
      queries: ['another keyword'] }, context('retried'));
    assert.equal(retried.searches[0]?.reason, 'SEARCH_APPROVAL_TIMEOUT');
    assert.equal(approvals, 1);
  } finally { f.close(); }
});
