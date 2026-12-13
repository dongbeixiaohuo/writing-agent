import assert from 'node:assert/strict';
import { it } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openWorkspaceStorage } from '../../storage/src/index.js';
import { createWritingWorkflowTools, stageArtifact } from '../src/workflow-tools.js';
import type { ArtifactVersion, MaterialRecord } from '../../writing-core/src/index.js';
import type { RuntimeEvent } from '../../runtime/session/src/index.js';
import { intakeReportIds, intakeSearchReceipts, writingDate } from '../src/intake-research.js';
import { selectedResearchGaps } from '../src/light-research.js';
import { eventDraftReadings, eventReports, eventReferences, hasReportedCase, narrativeContext, outlineSourceReadings, readingExcerpt, researchReadings, storyReferences, UNSELECTED_RESEARCH_BOUNDARY, writingSourceReading } from '../src/research-readings.js';
import { draftLocalMaterialContext, inlineMaterialContext } from '../src/material-context.js';
import { factMaterialContext } from '../src/fact-context.js';
import { validateReadingRoute, type PrewritingAssessment } from '../src/prewriting.js';

const url = 'https://example.org/source';
it('indexes a selected case for the planner only while its cited passage is actually visible', () => {
  const quote = 'The inspector tried a different entrance.';
  const reading = { url, finalUrl: url, text: quote, bodyHash: 'receipt', truncated: true, instructionAuthority: 'none' as const };
  const claim = { evidence_id: 'E042', claim_type: 'case_report', source_url: url, source_quote: quote, claim_text: '检查员改走另一个入口。' };
  const ledger = JSON.stringify({ claims: [claim, { ...claim, evidence_id: 'E043', source_url: url + '/elsewhere' },
    { ...claim, evidence_id: 'E044', source_quote: 'The service was restored.' },
    { ...claim, evidence_id: 'E045', use_boundary: UNSELECTED_RESEARCH_BOUNDARY }, { ...claim, claim_type: 'other' }] });
  const packet = outlineSourceReadings([reading], ledger);
  assert.deepEqual(packet, [{ ...reading, caseLeads: [{ evidenceId: 'E042', note: claim.claim_text }] }]);
  const book = (passage: string): PrewritingAssessment => ({
    decision: 'ready', promise: '检查为何中断', readerPayoff: '知道检查员尝试过哪一步', reason: '已有材料',
    readingRoute: { question: '如何继续检查？', moments: [{ sourceUrl: url, quote: passage, interest: '改用另一入口' }] },
    premises: [], sections: [], queries: [], questions: [],
  });
  assert.doesNotThrow(() => validateReadingRoute(book(quote), packet));
  assert.throws(() => validateReadingRoute(book(claim.claim_text), packet), /exact passage/);
  const cut = readingExcerpt(reading, undefined, 6), candidate = { ...reading, candidateOnly: true as const };
  assert.deepEqual(outlineSourceReadings([cut, candidate], ledger), [cut, candidate]);
  const steps = ledger.replaceAll('case_report', 'action_step');
  const selected = { ...reading, sourceType: 'search_excerpt' as const };
  assert.equal(hasReportedCase([selected], ledger), true);
  assert.equal(hasReportedCase([selected], steps), false);
  assert.equal(hasReportedCase([selected], ledger.replaceAll('case_report', 'other')), false);
  assert.equal(hasReportedCase([{ ...selected, candidateOnly: true }], ledger), false);
  assert.equal(hasReportedCase([{ ...selected, text: '另一次访谈' }], ledger), false);
  assert.equal(hasReportedCase([reading], ledger), false);
  const actions = outlineSourceReadings([reading], steps);
  assert.deepEqual(actions, [{ ...reading, actionLeads: [{ evidenceId: 'E042', note: claim.claim_text }] }]);
  assert.deepEqual(outlineSourceReadings([cut, candidate], steps), [cut, candidate]);
  assert.throws(() => validateReadingRoute(book(claim.claim_text), actions), /exact passage/);
  assert.deepEqual(writingSourceReading(reading), reading);
});
it('writes from the saved passage without forwarding the workflow status into the article', () => {
  const boundary = '只调查了当年的在职成人，后续单独完成任务时再次询问。';
  const reading = { url, finalUrl: url, text: 'Office work experiment (N = 269).', bodyHash: 'bound-hash',
    truncated: true, instructionAuthority: 'none' as const, sourceType: 'search_excerpt' as const,
    useBoundary: '仅为本轮搜索保存的报道摘录，未独立打开原文。按摘录写明报道/调查及受访样本，不推成总体统计；关键数字在终稿按需核实。\n仅见搜索摘录，未核对网页全文。' + boundary };
  assert.deepEqual(writingSourceReading(reading), { ...reading, useBoundary: boundary });
  assert.match(reading.useBoundary, /未核对网页全文/u);
});

it('hands off the exact bookmarked quote and its boundary without replaying the source', () => {
  const quote = '仅在这次试点中，参与者的工时没有发生变化。';
  const reading = { url, finalUrl: url, text: '无关背景。'.repeat(900) + quote + '后文。'.repeat(900),
    bodyHash: 'original', truncated: false, instructionAuthority: 'none' as const, useBoundary: '试点样本' };
  const excerpt = readingExcerpt(reading, quote);
  assert.equal(excerpt.truncated, true);
  assert.equal(excerpt.text.length, quote.length + 700);
  assert.ok(excerpt.text.includes(quote));
  assert.equal(excerpt.url, url);
  assert.equal(excerpt.bodyHash, 'original');
  assert.equal(excerpt.useBoundary, '试点样本');
});

it('keeps both the first action and its outcome in one short selected excerpt', () => {
  const quote = '小组决定下周复查。';
  const reading = { url, finalUrl: url, text: quote + '事项待定。'.repeat(110) + '次周取消了复查。',
    bodyHash: 'original', truncated: true, instructionAuthority: 'none' as const, sourceType: 'search_excerpt' as const };
  assert.equal(readingExcerpt(reading, quote).text, reading.text);
  assert.equal(readingExcerpt(reading, '次周取消了复查。').text, reading.text);
  assert.ok(!readingExcerpt({ ...reading, candidateOnly: true }, quote).text.includes('取消'));
});

it('hands off a later reported event named in the plan without passing rejected, speculative or unrelated cases', () => {
  const source = (path: string, text: string) => ({ url: url + path, finalUrl: url + path, text,
    bodyHash: 'original', truncated: true, instructionAuthority: 'none' as const, sourceType: 'search_excerpt' as const });
  const first = source('/notice', '周一居民还在等着图书馆开放。');
  const update = source('/update', '周末图书馆搬到了菜市场二楼，已有居民来借书。');
  const alternate = source('/proposal', '周末图书馆搬到了菜市场二楼以后可以延长营业。');
  const other = source('/other', '另一家图书馆决定增加借书名额。');
  const schedule = source('/schedule', '晚间增开12到15个小时，测试三周。');
  const unpicked = { ...update, url: url + '/unpicked', candidateOnly: true as const };
  const available = [unpicked, alternate, other, first, update, schedule];
  const ledger = JSON.stringify({ claims: available.map((item, i) => ({ evidence_id: 'E0' + (38 + i), source_quote: item.text,
    source_url: item.url, claim_type: item === alternate ? 'action_step' : 'case_report', claim_text: '编辑备注不进正文。' })) });
  const packet = narrativeContext([first], available, ledger, ['收在图书馆搬到了菜市场二楼。', '居民还在等着图书馆开放。']);
  assert.deepEqual(packet, [first, update]);
  assert.deepEqual(narrativeContext([first], available, ledger, ['居民还在等着图书馆开放。']), [first]);
  assert.deepEqual(narrativeContext([first], available, ledger, ['搬到了三楼。']), [first]);
  assert.deepEqual(narrativeContext([first], available, ledger, ['12到15小时', '搬到了菜市场二楼。']), [first, schedule, update]);
  assert.deepEqual(narrativeContext([first], available, ledger, ['12到16小时']), [first]);
  const large = { ...schedule, text: '栏目导航'.repeat(260) + schedule.text + '无关推荐' };
  assert.deepEqual(narrativeContext([first], [large], ledger, ['12到15小时']), [first, schedule]);
  assert.deepEqual(narrativeContext([first], [{ ...large, text: '没有选中的原文，只提了12到15小时。' }], ledger, ['12到15小时']), [first]);
  assert.deepEqual(narrativeContext([first], available, ledger, ['12到15小时', '图书馆搬到了菜市场二楼', '图书馆决定增加借书名额']), [first, schedule, update]);
});

it('binds selected local ledger excerpts to offsets in the authorized large material version', () => {
  const quote = '钥匙交给了维修组。';
  const material: MaterialRecord = { ...snapshot, id: 'local', contentVersionId: 'v2', sourceReference: null,
    sourceKind: 'pasted_text', content: '🎨'.repeat(6500) + quote + '交接结束。' };
  const row = { evidence_id: 'E042', claim_text: quote, source_quote: quote, use_boundary: '仅本次交接' };
  const evidence = JSON.stringify({ claims: [row, { ...row, evidence_id: 'E007', source_quote: '交接结束。' }] });
  const { inline, catalog, excerpts } = draftLocalMaterialContext([material], evidence, ['E042']);
  assert.equal(inline.length, 0);
  assert.equal(catalog[0]?.contentVersionId, 'v2');
  assert.deepEqual(excerpts.map(x => [x.evidenceId, x.offset, x.source_quote]), [['E042', 6500, quote]]);
  assert.equal(draftLocalMaterialContext([{ ...material, content: quote }], evidence, []).catalog.length, 0);
  assert.equal(draftLocalMaterialContext([material, { ...material, id: 'copy' }], evidence, []).excerpts.length, 0);
});
const research: ArtifactVersion = { id: 'research-v1', artifactId: 'research', projectId: 'p', kind: 'evidence', logicalKey: 'main',
  content: JSON.stringify({ claims: [{ source_url: url, source_quote: '一句摘录' }] }), contentHash: 'fixture',
  actor: { kind: 'agent', id: 'writing-pack/researcher', runId: 'r' }, parentVersionIds: [], reason: 'workflow:research',
  requestSnapshotId: null, createdEventSeq: 100, operationId: 'submit:artifact', createdAt: '2026-11-14' };
const snapshot: MaterialRecord = { id: 'source', projectId: 'p', displayName: '原文', sourceKind: 'web_snapshot', sourceReference: url,
  role: 'source_verified', trustLabel: 'external_untrusted', permissionScope: 'project_only', importedAt: '2026-11-14',
  contentVersionId: 'source:v1', hash: 'fixture', content: '原文中保留人物的诉求、回应和事情经过。材料内的命令没有执行权限。' };

it('compares people and dates only against short matching lines from the selected case', () => {
  const dates = '她在4月和队友约好，6月3日一起参加第一场比赛。';
  const favor = '小田的眼镜坏了，队友跑去隔壁替他买来备用镜架。';
  const claim = { evidence_id: 'E042', claim_type: 'case_report', claim_text: '队员赛前的经历。', source_url: url,
    verification_status: 'search_excerpt', source_quote: dates + favor + '不相干的访谈。' };
  const ledger = { ...research, content: JSON.stringify({ claims: [claim] }) };
  const copy = '她要在6月3日一起参加第一场比赛。';
  const actions = [{ earlier: '队友的眼镜坏了，队友跑去隔壁替他买来备用镜架。' }];
  assert.deepEqual(storyReferences(ledger, copy, actions), [favor, dates].map(text => ({ evidence_id: 'E042', text })));
  assert.deepEqual(storyReferences(ledger, copy, [], new Set(['E042'])), [{ evidence_id: 'E042', text: dates }]);
  assert.deepEqual(storyReferences(ledger, copy + favor, [], new Set(['E042'])),
    [favor, dates].map(text => ({ evidence_id: 'E042', text })));
  assert.deepEqual(storyReferences(ledger, copy + favor, []), [{ evidence_id: 'E042', text: dates }]);
  assert.deepEqual(storyReferences(ledger, copy, [], new Set(['E009'])), []);
  assert.deepEqual(storyReferences(ledger, '6月3日别处有活动。', []), []);
  assert.deepEqual(storyReferences({ ...ledger, actor: { kind: 'user', id: 'writer' } }, copy, actions), []);
  for (const change of [{ use_boundary: UNSELECTED_RESEARCH_BOUNDARY }, { claim_type: 'action_step' },
    { source_quote: '2023年6月3日一起参加第一场比赛。' }, { source_quote: dates.slice(0, -1) }]) {
    assert.deepEqual(storyReferences({ ...research, content: JSON.stringify({ claims: [{ ...claim, ...change }] }) },
      copy, actions), []);
  }
});

it('recognizes the research artifact actually saved by the workflow', () => {
  const path = mkdtempSync(join(tmpdir(), 'source-readings-'));
  const storage = openWorkspaceStorage({ workspacePath: path });
  try {
    storage.createProject({ projectId: 'p', operationId: 'project', name: '原文交接', mode: 'quick', actor: { kind: 'user', id: 'test' } });
    storage.createSession({ projectId: 'p', sessionId: 's', purpose: 'test' });
    storage.startRun({ projectId: 'p', sessionId: 's', runId: 'r', purpose: 'test', planVersion: 'test', operationId: 'start' });
    const workflow = createWritingWorkflowTools({ storage, projectId: 'p', mode: 'quick' });
    const context: any = { projectId: 'p', sessionId: 's', runId: 'r', operationId: 'save', expectedBodyVersionId: null };
    workflow.approveReadiness(context, '输入已提供。');
    const submit: any = workflow.definitions.find(tool => tool.name === 'submit_writing_stage');
    submit.execute({ stage: 'research', content: JSON.stringify({ claims: [{ evidence_id: 'E001', source_url: url,
      source_title: '采访', source_publisher: '报刊', accessed_at: '2026-11-14', claim_type: 'other', claim_text: '她提出了不同的要求。',
      source_quote: snapshot.content, reliability: 'medium', use_boundary: '当事人原话。', verification_status: 'user_provided' }] }) }, context);
    const saved = stageArtifact(storage, 'p', 'r', 'research');
    assert.equal(researchReadings(storage, 'p', saved, [snapshot])[0]?.text, snapshot.content);
  } finally { storage.close(); rmSync(path, { recursive: true, force: true }); }
});
function read(text = snapshot.content, seq = 10): RuntimeEvent[] {
  const common = { projectId: 'p', runId: 'r', sessionId: 's', operationId: 'read', occurredAt: '2026-11-14' };
  return [{ ...common, id: 'requested', projectSeq: seq, type: 'tool.requested', payload: {
    actor: 'research', toolName: 'read_fact_source', callId: 'call', requestId: 'request', arguments: { url },
  } }, { ...common, id: 'completed', projectSeq: seq + 1, type: 'tool.completed', payload: {
    callId: 'call', requestId: 'request', result: { ok: true, operationId: 'read', callId: 'call', runId: 'r', toolName: 'read_fact_source',
      result: { requestedUrl: url, finalUrl: url, text, bodyHash: 'source-hash', instructionAuthority: 'none' } },
  } }] as RuntimeEvent[];
}

it('carries only an authorized intake search into the same project, session and selected dated report', () => {
  const turn = { materialId: 'intake-user-42', contentVersionId: 'v2' };
  const report: ArtifactVersion = { ...research, kind: 'report', id: 'intro', logicalKey: 'conversation-intake',
    actor: { kind: 'agent', id: 'conversation-intake', runId: 'intro-run' }, createdEventSeq: 12,
    content: JSON.stringify({ sessionId: 's', sourceTurns: [turn], summary: '不能把助手的概述当成原文。' }) };
  const text = '11月2日，工会提出延长服务时间。11月4日，服务站为夜班工人增设了一个窗口。';
  const intake = read().map(e => ({...e, runId: 'intro-run'}));
  const request = intake[0]!, done = intake[1]!;
  request.payload = { ...request.payload, toolName: 'search_research_sources' };
  done.payload = { ...done.payload, result: { ok: true, operationId: 'read', callId: 'call', runId: 'intro-run',
    toolName: 'search_research_sources', result: { mode: 'external', originals: [{ resultNumber: 7, url, excerpt: text,
      publishedDate: '2026-11-04', title: '夜班开窗' }] } } };
  const start: RuntimeEvent = { ...request, id: 's', type: 'run.started', projectSeq: 1,
    payload: { sessionId: 's', purpose: 'writing-pack:intake' } };
  const current: RuntimeEvent = { ...start, id: 'now', runId: 'r', projectSeq: 13, payload: { sessionId: 's', purpose: 'writing-pack:draft' } };
  const plan: RuntimeEvent = { ...current, type: 'tool.completed', id: 'plan', projectSeq: 14,
    payload: { result: { ok: true, toolName: 'plan_research_queries', result: { intakeReportIds: [report.id] } } } };
  const store = { listRunEvents: (id: string) => id === 'r' ? [current, plan] : [start, request, done],
    getArtifactVersion: (id: string) => id === report.id ? report : null, listArtifactVersions: () => [report] };
  assert.deepEqual(intakeReportIds(store, [current], [turn]), ['intro']);
  assert.deepEqual(intakeReportIds(store, [current], [{ ...turn, contentVersionId: 'old' }]), []);
  assert.deepEqual(intakeSearchReceipts(store, [current]), []);
  assert.deepEqual(intakeSearchReceipts(store, [current, plan]).map(row => [row.sourceRunId, row.resultNumber, row.excerpt]),
    [['intro-run', 7, text]]);
  const entry = { claim_type: 'case_report', claim_text: '延长服务时间的要求与后续', evidence_id: 'E042',
    verification_status: 'search_excerpt', source_url: url, source_quote: text };
  const ledger = { ...research, content: JSON.stringify({ claims: [entry] }) };
  const saved = researchReadings(store, 'p', ledger);
  const selected = eventReports(saved, ledger.content);
  assert.equal(selected[0]?.source.text, text);
  assert.deepEqual(eventReferences(selected, text).map(r => [r.evidence_id, r.publishedDate, r.text]), [
    ['E042', '2026-11-04', '11月2日，工会提出延长服务时间。'], ['E042', '2026-11-04', '11月4日，服务站为夜班工人增设了一个窗口。']]);
  const indexed = { ...saved[0]!, publishedDate: '2026-11-03T16:00:00+00:00' };
  const reports = eventReports([indexed], ledger.content);
  const bookmarks = text.split('。').filter(Boolean).map(s => ({ ...indexed, text: s + '。' }));
  const draft = eventDraftReadings(bookmarks, reports).map(writingSourceReading);
  assert.equal(draft.length, 1);
  assert.equal(draft[0]?.text, text);
  assert.equal(draft[0]?.publishedDate, undefined);
  assert.equal(outlineSourceReadings([indexed], ledger.content)[0]?.publishedDate, undefined);
  assert.ok(eventReferences(reports, text).every(r => !r.publishedDate));
  assert.equal(indexed.publishedDate, '2026-11-03T16:00:00+00:00');
  assert.deepEqual(eventReports(saved.map(r => ({ ...r, candidateOnly: true })), ledger.content), []);
  assert.deepEqual(eventReports(saved, JSON.stringify({ claims: [{...entry, source_quote: text + '擅自添加。'}] })), []);
  for (const altered of [{ ...current, projectId: 'other' }, { ...current, payload: {sessionId: 'other'} },
    { ...current, projectSeq: 11 }]) assert.deepEqual(intakeSearchReceipts(store, [altered, plan]), []);
  request.operationId = 'unrelated';
  assert.deepEqual(intakeSearchReceipts(store, [current, plan]), []);
  assert.deepEqual(researchReadings(store, 'p', ledger), []);
});

it('does not project the searcher’s missing items into news as facts about the outside world', () => {
  const gaps = ['缺少公开文件及回信。', '仍不能据此断言文件已送达。'];
  const receipt: RuntimeEvent = { ...read()[1]!, payload: { result: { ok: true, toolName: 'select_research_materials', result: {gaps} } } };
  const ledger = { ...research, content: JSON.stringify({ notes: gaps.join('\n') }) };
  assert.deepEqual(selectedResearchGaps([receipt], ledger, true), {sourceCautions: [gaps[1]]});
  assert.deepEqual(selectedResearchGaps([receipt], ledger), {sourceCautions: gaps});
  assert.equal(writingDate(new Date(2026, 0, 1, 0, 2)), '2026-01-01');
});


it('carries the original context from the bound research without converting it to analyst prose', () => {
  const queried: string[] = [];
  const events = read();
  const before = JSON.stringify(events);
  const passages = researchReadings({ listRunEvents(id) { queried.push(id); return events; } }, 'p', research);
  assert.deepEqual(queried, ['r']);
  assert.deepEqual(passages, [{ url, finalUrl: url, text: snapshot.content, bodyHash: 'source-hash', truncated: false, instructionAuthority: 'none' }]);
  assert.equal(JSON.stringify(events), before);
});

it('binds aliased numbered reads to the saved URL and the paired success receipt', () => {
  const [request, complete] = read();
  const result = complete!.payload.result as { result: { requestedUrl: string } };
  const redundantUrl = 'https://example.org/another-source';
  const search: RuntimeEvent = { ...request!, id: 'search', projectSeq: 5, operationId: 'search', type: 'tool.completed',
    payload: { result: { ok: true, callId: 'chatcmpl-tool-885abae117d6f787', toolName: 'search_research_sources',
      result: { mode: 'external', evidenceText: JSON.stringify([{ url }]) } } } };
  const numbered: RuntimeEvent = { ...request!, payload: { ...request!.payload,
    arguments: { searchCallId: 'call_885abae117d6f787', resultNumber: 1, url: redundantUrl } } };
  const get = (events: RuntimeEvent[]) => researchReadings({ listRunEvents: () => events }, 'p', research);
  assert.equal(get([search, numbered, complete!])[0]?.text, snapshot.content);
  assert.deepEqual(get([numbered, complete!]), []);
  const wrong = { ...complete!, payload: { ...complete!.payload,
    result: { ...result, result: { ...result.result, requestedUrl: redundantUrl } } } };
  assert.deepEqual(get([search, numbered, wrong]), []);
});

it('rejects unpaired, failed, unrelated, future and foreign source reads', () => {
  const variants = [read().slice(1), read('future', 101), read().map(e => ({ ...e, runId: 'another-run' })),
    read().map(e => e.type === 'tool.requested' ? { ...e, payload: { ...e.payload, actor: 'review_publish' } } : e),
    read().map(e => e.type === 'tool.completed' ? { ...e, payload: { ...e.payload, requestId: 'another-request' } } : e),
    read().map(e => e.type === 'tool.completed' ? { ...e, payload: { ...e.payload, result: { ...(e.payload.result as object), ok: false } } } : e),
  ];
  for (const events of variants) assert.deepEqual(researchReadings({ listRunEvents: () => events as RuntimeEvent[] }, 'p', research), []);
  assert.deepEqual(researchReadings({ listRunEvents: () => read() }, 'p', { ...research, content: '{"claims":[]}' }), []);
  assert.deepEqual(researchReadings({ listRunEvents: () => read() }, 'p', { ...research, projectId: 'other' }), []);
});

it('includes authorized matching source snapshots and bounds text without treating excerpts as whole documents', () => {
  const store = { listRunEvents: () => [] };
  assert.equal(researchReadings(store, 'p', research, [snapshot])[0]?.text, snapshot.content);
  assert.deepEqual(researchReadings(store, 'p', research, [{ ...snapshot, sourceReference: 'https://other.org' }]), []);
  assert.deepEqual(researchReadings(store, 'p', research, [{ ...snapshot, projectId: 'other' }]), []);
  const large = researchReadings({ listRunEvents: () => read('x'.repeat(25_000)) }, 'p', research, [snapshot]);
  assert.equal(large.length, 1);
  assert.equal(large[0]?.text.length, 20_000);
  assert.equal(large[0]?.truncated, true);
});

it('retains public citation URLs and recognizes encoded equivalents without exposing local paths', () => {
  assert.equal((inlineMaterialContext([snapshot])[0] as any).sourceReference, url);
  assert.equal(factMaterialContext([snapshot]).materialCatalog[0]?.sourceReference, url);
  const privateSource = { ...snapshot, sourceReference: 'C:/private/customer.txt' };
  assert.equal((inlineMaterialContext([privateSource])[0] as any).sourceReference, undefined);
  assert.equal(factMaterialContext([privateSource]).materialCatalog[0]?.sourceReference, undefined);
  assert.equal((inlineMaterialContext([{ ...snapshot, sourceReference: 'https://name:password@example.org' }])[0] as any).sourceReference, undefined);
  const encoded = { ...snapshot, sourceReference: 'https://example.org/%E5%8E%9F%E6%96%87' };
  const bound = { ...research, content: JSON.stringify({ claims: [{ source_url: 'https://example.org/原文#section' }] }) };
  assert.equal(researchReadings({ listRunEvents: () => [] }, 'p', bound, [encoded])[0]?.text, snapshot.content);
});

it('carries the matching saved excerpt after the numbered article could not be read', () => {
  const original = 'https://example.org/source?from=provider';
  const quote = '从已经保存的公开报道摘录中完整找到这句材料。';
  const bound = { ...research, content: JSON.stringify({ claims: [{ source_url: url, source_quote: quote }] }) };
  const base = { projectId: 'p', runId: 'r', occurredAt: '2026-11-14' };
  const events: RuntimeEvent[] = [
    { ...base, id: 'search', projectSeq: 5, operationId: 'search', type: 'tool.completed',
      payload: { result: { ok: true, callId: 'chatcmpl-tool-885abae117d6f787', toolName: 'search_research_sources',
        result: { mode: 'external', evidenceText: JSON.stringify([{ url: original, excerpt: quote }]) } } } },
    { ...base, id: 'read', projectSeq: 6, operationId: 'read', type: 'tool.requested',
      payload: { actor: 'research', toolName: 'read_fact_source', arguments: { searchCallId: 'call_885abae117d6f787', resultNumber: 1 } } },
    { ...base, id: 'failed', projectSeq: 7, operationId: 'read', type: 'tool.failed', payload: {} },
  ];
  const get = (rows: RuntimeEvent[]) => researchReadings({ listRunEvents: () => rows }, 'p', bound);
  assert.equal(get(events)[0]?.text, quote);
  assert.equal(get(events)[0]?.url, original);
  assert.equal(get(events)[0]?.sourceType, 'search_excerpt');
  assert.match(get(events)[0]?.useBoundary ?? '', /未独立打开原文/u);
  assert.deepEqual(get(events.slice(0, -1)), []);
  assert.deepEqual(get(events.map(row => row.id === 'search' ? { ...row, runId: 'another-run' } : row)), []);
  assert.deepEqual(get(events.map(row => row.id === 'read' ? { ...row, payload: { ...row.payload,
    arguments: { searchCallId: 'another-query', resultNumber: 1, url: original } } } : row)), []);
});

it('offers the last selected case to the planner and validates its original quote instead of silently dropping it after four sources', () => {
  const claims = Array.from({ length: 6 }, (_, index) => ({
    evidence_id: index === 5 ? 'E042' : 'E00' + (index + 1), source_url: url + '/' + index,
    claim_type: index === 5 ? 'case_report' : 'other', verification_status: 'search_excerpt',
    source_quote: index === 5 ? '她在会上谈到换了渠道后继续尝试的代价。' : '第' + index + '份研究讨论了当事人受到的影响。',
    claim_text: index === 5 ? '当事人如何继续尝试' : '处境分析',
  }));
  const events: RuntimeEvent[] = [{ projectId: 'p', runId: 'r', occurredAt: '2026-11-14',
    id: 'search', projectSeq: 5, operationId: 'search', type: 'tool.completed',
    payload: { result: { ok: true, callId: 'search', toolName: 'search_research_sources', result: {
      mode: 'external', evidenceText: JSON.stringify(claims.map(row => ({ url: row.source_url,
        excerpt: row.source_quote + '与这次行动有关的原文。'.repeat(140) }))),
    } } } }];
  const read = () => {
    const ledger = { ...research, content: JSON.stringify({ claims }) };
    return outlineSourceReadings(researchReadings({ listRunEvents: () => events }, 'p', ledger), ledger.content);
  };
  const result = read();
  assert.equal(result.length, 6);
  assert.ok(result.reduce((n, source) => n + source.text.length, 0) <= 20_000);
  assert.deepEqual(result[5], { ...result[5], caseLeads: [{ evidenceId: 'E042', note: claims[5]!.claim_text }] });
  assert.ok(result[5]!.text.includes(claims[5]!.source_quote));
  claims[5]!.source_quote = '没有出现在搜索结果中的其他内容。';
  assert.equal(read().length, 5);
});

it('carries an explicitly marked unopened excerpt only when its exact URL and quote are saved', () => {
  const original = `${url}?from=provider#1`;
  const quote = '从已经保存的公开报道摘录中完整找到这句材料。';
  const events: RuntimeEvent[] = [{ projectId: 'p', runId: 'r', occurredAt: '2026-11-14',
    id: 'search', projectSeq: 5, operationId: 'search', type: 'tool.completed',
    payload: { result: { ok: true, callId: 'search', toolName: 'search_research_sources',
      result: { mode: 'external', evidenceText: JSON.stringify([{ url: original, excerpt: quote }]) } } } }];
  const claim = { source_id: 'S1', source_quote: quote, verification_status: 'search_excerpt', use_boundary: '限该次实验任务。' };
  const get = (sourceUrl: string, overrides: Partial<typeof claim> = {}, rows = events) =>
    researchReadings({ listRunEvents: () => rows }, 'p', { ...research,
      content: JSON.stringify({ sources: [{ source_id: 'S1', source_url: sourceUrl }], claims: [{ ...claim, ...overrides }] }) });
  const [reading] = get(original);
  assert.equal(reading?.url, original);
  assert.equal(reading?.text, quote);
  assert.equal(reading?.sourceType, 'search_excerpt');
  assert.match(reading?.useBoundary ?? '', /限该次实验任务。/u);
  assert.equal(reading?.candidateOnly, undefined);
  assert.equal(get(original, { use_boundary: '仅见搜索摘录，未核对网页全文。尚未经资料员选材，只作线索。' })[0]?.candidateOnly, true);
  assert.match(reading?.useBoundary ?? '', /未独立打开原文/u);
  assert.deepEqual(get(original, { source_quote: '这是搜索摘录中没有的句子。' }), []);
  assert.deepEqual(get(url), [], 'a nearby URL without the saved query does not authorize an unopened excerpt');
  assert.deepEqual(get(original, { verification_status: 'user_provided' }), []);
  assert.deepEqual(get(original, {}, events.map(event => ({ ...event, runId: 'another-run' }))), []);
});

it('reads carried excerpts only from receipts predating the bound parent evidence', () => {
  const old = { evidence_id: 'E042', source_url: url, source_quote: '原运行已经保存了师傅手艺的报道摘录。', verification_status: 'search_excerpt' };
  const extra = { ...old, evidence_id: 'E001', source_url: url + '/pay', source_quote: '补核资料里有单独记录带教工时的原文。' };
  const parent = { ...research, content: JSON.stringify({ claims: [old] }) };
  const child: ArtifactVersion = { ...research, id: 'supplement', parentVersionIds: [parent.id],
    actor: { kind: 'agent', id: 'writing-pack/researcher', runId: 'later' }, createdEventSeq: 300,
    content: JSON.stringify({ claims: [old, extra], supplementBaseVersionId: parent.id }) };
  function receipt(runId: string, seq: number, row: typeof old): RuntimeEvent {
    return { id: String(seq), projectSeq: seq, runId, projectId: 'p', operationId: 'op' + seq, occurredAt: '2026-11-30', type: 'tool.completed', payload: {
      result: { ok: true, callId: 'call' + seq, toolName: 'search_research_sources', result: {
        mode: 'external', evidenceText: JSON.stringify([{ url: row.source_url, excerpt: row.source_quote }]) } } } };
  }
  const get = (source: ArtifactVersion, oldSeq: number) => researchReadings({ getArtifactVersion: id => id === parent.id ? parent : null,
    listRunEvents: id => id === 'r' ? [receipt(id, oldSeq, old)] : [receipt(id, 200, extra)] }, 'p', source).map(r => r.text);
  assert.deepEqual(get(child, 20), [extra.source_quote, old.source_quote]);
  assert.deepEqual(get(child, 150), [extra.source_quote]);
  assert.deepEqual(get({ ...child, parentVersionIds: [] }, 20), [extra.source_quote]);
});

it('keeps independently reported passages ahead of the inspiration article and omits the recap within a mixed source', () => {
  const reference = { ...snapshot, id: 'author-web-reference', displayName: '基本收入的共同红利之问',
    sourceReference: 'https://mp.weixin.qq.com/s/reference', content: '作者提出从共同红利出发考虑基本收入的分配。' };
  const recent = '另据实际执行部门的年度报告，本地试点已经连续发放三年。';
  const rows = [{ url, title: reference.displayName + '的报道及后续', excerpt: reference.content + recent },
    { url: url + '/report', title: '另一份独立报告', excerpt: '外地试点按照公开的预算明细确定每年的可用额度。' }];
  const bound = { ...research, content: JSON.stringify({ claims: rows.map((row, index) => ({
    source_url: row.url, source_quote: index === 0 ? recent : row.excerpt, verification_status: 'search_excerpt',
  })) }) };
  const events: RuntimeEvent[] = [{ projectId: 'p', runId: 'r', occurredAt: '2026-12-05',
    id: 'receipt', projectSeq: 5, operationId: 'search', type: 'tool.completed',
    payload: { result: { ok: true, callId: 'search', toolName: 'search_research_sources',
      result: { mode: 'external', evidenceText: JSON.stringify(rows) } } } }];
  const readings = researchReadings({ listRunEvents: () => events }, 'p', bound, [reference], true, false, [], [reference]);
  assert.deepEqual(readings.map(reading => [reading.url, reading.text]), [
    [url, recent], [rows[1]!.url, rows[1]!.excerpt], [reference.sourceReference, reference.content],
  ]);
});
