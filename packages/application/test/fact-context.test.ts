import assert from 'node:assert/strict';
import test from 'node:test';
import { compactFactEvidence, factMaterialContext, factEvidenceCatalog, projectFactToolResult, createFactContextTools, factPreparation, factVerificationArtifacts, factSubmissionCoversPreparation, factSubmissionError, factRecordCatalog, factSourcePassages, normalizeFactVerification, FACT_CONTEXT_GUIDANCE } from '../src/fact-context.js';
import { defaultFactTitleContent } from '../src/publication-choice.js';
import { createResearchSourceContext } from '../src/research-source-context.js';
import type { RuntimeEvent } from '../../runtime/session/src/index.js';
import type { ModelMessage } from '../../runtime/llm/src/index.js';

test('fact check keeps search excerpts and refers consumed results to the matching saved catalogue', async () => {
  const rows = Array.from({ length: 5 }, (_, i) => ({ title: `来源${i + 1}`, url: `https://example.org/${i + 1}`,
    excerpt: `检索到的限定条件${i + 1}` }));
  const name = 'search_fact_sources', callId = 'original-search';
  const envelope = { ok: true, toolName: name, callId, result: { mode: 'external', evidenceText: JSON.stringify(rows),
    originals: rows.map(({ title, url }, index) => ({ title, url, resultNumber: index + 1 })) } };
  const message: ModelMessage = { role: 'tool', name, toolCallId: callId, content: JSON.stringify(envelope) };
  const provided = { versionId: 'evidence', evidenceIds: [], savedRecordIds: new Set([callId]) };
  const latest = JSON.parse(projectFactToolResult(message, { messages: [message], index: 0 }, provided)).result;
  assert.equal(latest.originals, undefined);
  assert.deepEqual(latest.sources.map((s: { resultNumber: number; url: string }) => [s.resultNumber, s.url]),
    rows.map(({ url }, i) => [i + 1, url]));
  const context = { messages: [message, { role: 'assistant', content: '继续核对' } as const], index: 0 };
  const old = JSON.parse(projectFactToolResult(message, context, provided));
  assert.equal(old.callId, callId);
  assert.equal(old.result.catalog, 'savedSourceRecords');
  assert.equal(old.result.excerpts[0].excerpt, rows[0]!.excerpt);
  assert.equal(old.result.excerpts[1].resultIndex, 1);
  assert.ok(!JSON.stringify(old).includes('https://'));
  assert.equal(JSON.parse(projectFactToolResult(message, context, { ...provided, savedRecordIds: new Set() })).result.sources.length, 5);
  const storage = { listRunEvents: () => [{ type: 'tool.completed', payload: { result: envelope } }] } as any;
  const read = createFactContextTools(storage, 'p').find(t => t.name === 'read_fact_record')!;
  const last: any = await read.execute({ callId, resultIndex: 4 } as never, { projectId: 'p', runId: 'r' } as any);
  assert.equal(last.text, rows[4]!.excerpt);
});

test('closing research counts settled original reads and uses the same saved result numbers as the reader', () => {
  const events: RuntimeEvent[] = [];
  const append = (type: string, operationId: string, payload: RuntimeEvent['payload']) => {
    const seq = events.length + 1;
    events.push({ id: String(seq), projectSeq: seq, projectId: 'p', runId: 'r', type, operationId, occurredAt: '', payload });
  };
  append('tool.requested', 'search', { actor: 'research', toolName: 'search_research_sources', callId: 'search' });
  append('tool.completed', 'search', { result: { ok: true, callId: 'search', toolName: 'search_research_sources',
    result: { mode: 'external', originals: [{ resultNumber: 7, url: 'https://example.org/a', title: '报道', excerpt: '已保存的搜索摘录。' }] } } });
  for (let i = 0; i < 12; i++) {
    append('tool.requested', 'read' + i, { actor: 'research', toolName: 'read_fact_source', callId: 'page' + i });
    append('tool.failed', 'read' + i, {});
  }
  append('tool.requested', 'cached', { actor: 'research', toolName: 'read_fact_record' });
  append('tool.completed', 'cached', {});
  append('tool.requested', 'supplement', { origin: 'outline_research_supplement', actor: 'research', toolName: 'read_fact_source' });
  append('tool.failed', 'supplement', {});
  append('run.resumed', 'continue', { preservePendingAssignment: true });
  const context = createResearchSourceContext(events, 'p', 'r', events.length, '报道');
  assert.equal(context.pageReadAttempts, 12);
  assert.equal(context.recoveredSources?.searches[0]?.originals[0]?.resultNumber, 7);
  assert.deepEqual(context.submissionExcerpts(), [{ kind: 'search_excerpt', callId: 'search', url: 'https://example.org/a',
    resultNumber: 7, text: '已保存的搜索摘录。', title: '报道' }]);
  for (let i = 1; i <= 20; i++) {
    const callId = 'search-' + i;
    append('tool.requested', callId, { actor: 'research', toolName: 'search_research_sources', callId });
    append('tool.completed', callId, { result: { ok: true, toolName: 'search_research_sources', callId,
      result: { mode: 'external', originals: [{ resultNumber: 3, url: 'https://example.org/' + i, excerpt: '原文'.repeat(300) }] } } });
  }
  const closing = createResearchSourceContext(events, 'p', 'r', events.length, '报道').submissionExcerpts();
  assert.equal(closing.length, 21);
  assert.equal(closing.at(-1)?.callId, 'search-20');
  assert.equal(closing.at(-1)?.resultNumber, 3);
  assert.ok(closing.every(entry => entry.text.length > 0));
  assert.ok(closing.reduce((sum, entry) => sum + entry.text.length, 0) <= 9600);
});

test('research projects a relevant late passage and verifies quotes against the original saved page', async () => {
  const originalQuote = 'The “survey” found 75% in the sample.';
  const text = 'Site navigation / '.repeat(300) + originalQuote + ' Related links.'.repeat(150);
  const url = 'https://example.com/report?edition=2#release';
  const saved = { ok: true, toolName: 'read_fact_source', callId: 'page-42',
    result: { requestedUrl: url, finalUrl: url, text, instructionAuthority: 'none' } };
  const event = (projectSeq: number, type: string, payload: RuntimeEvent['payload']): RuntimeEvent => ({
    id: String(projectSeq), projectSeq, projectId: 'p', runId: 'r', type, operationId: 'page', occurredAt: '', payload,
  });
  const events = [event(1, 'tool.requested', { actor: 'research', toolName: 'read_fact_source', callId: 'page-42' }),
    event(2, 'tool.completed', { result: saved })];
  const context = createResearchSourceContext(events, 'p', 'r', 0, 'survey sample 75%');
  const message = { role: 'tool', name: 'read_fact_source', toolCallId: 'page-42', content: JSON.stringify(saved) } as const;
  const preview = JSON.parse(context.projectToolResult(message, { messages: [message], index: 0 }));
  assert.ok(preview.passage.offset > 3000);
  assert.ok(preview.passage.text.includes(originalQuote));
  assert.equal(preview.passage.text, text.slice(preview.passage.offset, preview.passage.offset + preview.passage.text.length));
  assert.ok(preview.passage.text.length <= 1200);
  assert.equal(createResearchSourceContext(events, 'p', 'other-run', 4, '').recoveredSources, undefined);
  assert.equal(createResearchSourceContext(events, 'other-project', 'r', 4, '').recoveredSources, undefined);
  const resumed = createResearchSourceContext(events, 'p', 'r', 3, '').recoveredSources!;
  assert.equal(resumed.pages[0]!.callId, 'page-42');
  assert.ok(!JSON.stringify(resumed).includes(originalQuote), 'resumed pages are locators');
  const reader = createFactContextTools({ listRunEvents: () => events } as any, 'p').find(t => t.name === 'read_fact_record')!;
  const read = async (findText: string) => await reader.execute({ callId: 'page-42', findText } as never, { runId: 'r', projectId: 'p' } as never) as any;
  for (const [findText, kind] of [[originalQuote, 'exact'], [originalQuote.replace(/[“”]/gu, '"'), 'typographic']] as const) {
    const result = await read(findText);
    assert.equal(result.matchKind, kind);
    assert.equal(result.matchOffset, text.indexOf(originalQuote));
    assert.equal(result.text, text.slice(result.offset, result.nextOffset));
    assert.ok(result.text.includes(originalQuote));
  }
  assert.equal((await read('The “survey” found 95% in the sample.')).matched, false);
});

test('first verification receives exact relevant excerpts with the original local locators', () => {
  const quote = '调查走访了1200名受访者，其中68%表示未用完全年的假期。';
  const original = '网页导航。'.repeat(250) + quote + '另一页内容。'.repeat(200);
  const matched = { claimId: 'C001', articleQuote: '调查称68%没有用完全年的假期。',
    claimText: '抽样调查发现68%没有用完全年的假期', location: 'body' as const, matchedEvidenceIds: ['E001'] };
  const missing = { claimId: 'C002', articleQuote: '僧侣徒步横越雪山用了三年。',
    claimText: '僧侣徒步横越雪山用了三年', location: 'body' as const, matchedEvidenceIds: [] };
  const evidence = { id: 'e', kind: 'evidence', content: JSON.stringify({
    sources: [{ source_id: 'S01', source_url: 'https://example.test/survey' }],
    claims: [{ evidence_id: 'E001', source_id: 'S01', source_quote: quote }],
  }) };
  const saved = { id: 'event', projectId: 'project', projectSeq: 1, runId: 'active', operationId: 'read',
    occurredAt: '2026-11-22T00:00:00Z', type: 'tool.completed',
    payload: { result: { ok: true, toolName: 'read_fact_source', callId: 'saved-page',
      result: { finalUrl: 'https://example.test/survey', text: original, instructionAuthority: 'none' } } } };
  const storage = { listRunEvents: (runId: string) => runId === saved.runId ? [saved] : [] };
  const prepared = { preparationId: 'p', bodyVersionId: 'b', evidenceVersionId: 'e', titleVersionId: null,
    noFactualClaimsReason: '', claims: [matched, missing] };
  const selected = factSourcePassages(storage, 'active', evidence, prepared, []) as
    { claimIds: string[]; url: string; text: string; offset: number; readArguments: object; verificationStatus: string }[];
  assert.equal(selected.length, 1);
  assert.deepEqual(selected[0]!.claimIds, ['C001']);
  assert.equal(selected[0]!.text, original.slice(selected[0]!.offset, selected[0]!.offset + selected[0]!.text.length));
  assert.ok(selected[0]!.text.includes(quote));
  assert.ok(selected[0]!.text.length <= 550);
  assert.deepEqual(selected[0]!.readArguments, { callId: 'saved-page', offset: selected[0]!.offset });
  assert.equal(selected[0]!.verificationStatus, 'unverified_source_record');
  assert.deepEqual(factSourcePassages(storage, 'different-run', evidence, prepared, []), []);
});

test('incomplete submission names missing and mismatched claims without masking it as role permission', () => {
  const prepared: any = { claims: [{ claimId: 'C001', claimText: '2025年发布' }, { claimId: 'C002', claimText: '负责人是甲' }] };
  const error = factSubmissionError(prepared, { claims: [{ claimId: 'C001', claimText: '2024年发布' }] })!;
  assert.equal(error.code, 'FACT_SUBMISSION_INCOMPLETE');
  assert.deepEqual(error.details.missingClaimIds, ['C002']);
  assert.deepEqual(error.details.mismatchedClaimIds, ['C001']);
  assert.match(error.details.correction!, /不|保留/);
  assert.equal(factSubmissionError(prepared, { claims: prepared.claims }), null);
  assert.deepEqual(factSubmissionError(prepared, { claims: [...prepared.claims, prepared.claims[0]] })!.details.duplicateClaimIds, ['C001']);
  assert.equal(factSubmissionError(null, { claims: [] })!.code, 'FACT_PREPARATION_REQUIRED');
});

test('selected_full evidence replaces even latest read with a locator, but notes, unselected evidence and other versions stay full', () => {
  const claim = { evidence_id: 'E001', source_quote: '完整引句和限定'.repeat(500) };
  const call: any = { role: 'assistant', content: '', toolCalls: [{ id: 'read', name: 'read_fact_evidence', arguments: { evidenceIds: ['E001'] } }] };
  const result = { evidenceVersionId: 'v1', claims: [claim], sources: [] };
  const message = (data: any): any => ({ role: 'tool', name: 'read_fact_evidence', toolCallId: 'read', content: JSON.stringify({ ok: true, result: data }) });
  const project = (data: any, ids = ['E001'], versionId = 'v1') => {
    const m = message(data), original = m.content;
    const output = projectFactToolResult(m, { messages: [call, m], index: 1 }, { versionId, evidenceIds: ids });
    assert.equal(m.content, original, 'SQLite/raw history must not be rewritten');
    return output;
  };
  const projected = JSON.parse(project(result)).result;
  assert.equal(projected.requestProjection, 'read_receipt_not_source');
  assert.deepEqual(projected.evidenceIds, ['E001']);
  assert.match(project({ ...result, notes: '共同适用边界' }), /共同适用边界|完整引句/);
  assert.match(project(result, ['E002']), /完整引句/);
  assert.match(project(result, ['E001'], 'v2'), /完整引句/);
});

test('fact continuation retires consumed read pages, keeps the latest parallel batch and all failures', () => {
  const read = (id: string, name: string, result: any): any => ({ role: 'tool', name, toolCallId: id,
    content: JSON.stringify({ ok: true, toolName: name, result }) });
  const call = (id: string, name: string, args: any): any => ({ role: 'assistant', content: '',
    toolCalls: [{ id, name, arguments: args }] });
  const history: any[] = [
    { role: 'system', content: 'check' }, { role: 'user', content: 'bound claims and selected evidence' },
    call('article', 'read_fact_article', { offset: 0, maxChars: 4000 }),
    read('article', 'read_fact_article', { bodyVersionId: 'body', offset: 0, nextOffset: 4000, totalChars: 5000, text: 'OLD_ARTICLE'.repeat(400), truncated: true }),
    call('material', 'read_material', { materialId: 'source', offset: 4000, maxChars: 4000 }),
    read('material', 'read_material', { materialId: 'source', contentVersionId: 'source-v1', offset: 4000, nextOffset: 8000, totalChars: 9000, content: 'OLD_MATERIAL'.repeat(500) }),
    call('evidence', 'read_fact_evidence', { evidenceIds: ['E001'] }),
    read('evidence', 'read_fact_evidence', { evidenceVersionId: 'ledger', claims: [{ evidence_id: 'E001', source_quote: 'OLD_QUOTE'.repeat(400) }], sources: [] }),
    call('record', 'read_fact_record', { callId: 'search-record', resultIndex: 2, offset: 0, maxChars: 4000 }),
    read('record', 'read_fact_record', { callId: 'search-record', offset: 0, text: 'OLD_RECORD'.repeat(400) }),
    call('fail', 'read_fact_source', { url: 'https://example.test/denied' }),
    { role: 'tool', name: 'read_fact_source', toolCallId: 'fail', content: JSON.stringify({ ok: false, error: { code: 'WEB_HTTP_STATUS_REJECTED', details: { httpStatus: 403 } } }) },
    { role: 'assistant', content: '', toolCalls: [{ id: 'fresh-a', name: 'read_fact_article', arguments: { offset: 4000, maxChars: 1000 } },
      { id: 'fresh-b', name: 'read_material', arguments: { materialId: 'source', offset: 8000, maxChars: 1000 } }] },
    read('fresh-a', 'read_fact_article', { bodyVersionId: 'body-new', offset: 4000, nextOffset: 5000, text: 'FRESH_ARTICLE_限定', truncated: false }),
    read('fresh-b', 'read_material', { materialId: 'another-source', contentVersionId: 'source-v2', offset: 8000, nextOffset: 9000, content: 'FRESH_SOURCE_限定' }),
    { role: 'user', content: 'schema correction: claimType enum' },
  ];
  const original = JSON.stringify(history);
  const projected = history.map((message, index) => ({ ...message,
    content: projectFactToolResult(message, { messages: history, index } as any) }));
  for (const index of [3, 5, 7, 9]) {
    assert.ok(projected[index]!.content.length < 900, 'consumed pages must not accumulate in fact requests');
    const result = JSON.parse(projected[index]!.content).result;
    assert.equal(result.requestProjection, 'read_receipt_not_source');
    assert.equal(result.contentAvailableVia.tool, history[index]!.name);
    assert.equal(result.contentAvailableVia.arguments.offset, history[index - 1]!.toolCalls[0].arguments.offset);
  }
  assert.equal(JSON.parse(projected[5]!.content).result.contentVersionId, 'source-v1');
  assert.deepEqual(JSON.parse(projected[7]!.content).result.evidenceIds, ['E001']);
  assert.match(projected[13]!.content, /FRESH_ARTICLE_限定/);
  assert.match(projected[14]!.content, /FRESH_SOURCE_限定/);
  assert.equal(projected[11]!.content, history[11]!.content, 'source failure and HTTP status must remain visible');
  assert.equal(JSON.stringify(history), original, 'request projection must never mutate stored raw reads');
  assert.equal(projectFactToolResult(history[3]), history[3].content, 'without history, do not guess that a page was consumed');
});

test('fact continuation keeps all pages of an actively read source together instead of losing cross-page qualifiers', () => {
  const history: any[] = [{ role: 'system', content: 'check' }, { role: 'user', content: 'selected claims' }];
  for (const [i, resource] of ['other-source', 'source', 'source'].entries()) {
    const id = `read-${i}`;
    history.push({ role: 'assistant', content: '', toolCalls: [{ id, name: 'read_material', arguments: { materialId: resource, offset: i * 4000, maxChars: 4000 } }] },
      { role: 'tool', name: 'read_material', toolCallId: id, content: JSON.stringify({ ok: true, result: { materialId: resource, contentVersionId: `${resource}-v1`,
        offset: i * 4000, nextOffset: (i + 1) * 4000, content: i === 1 ? 'FIRST_PAGE_只适用这一人群' : 'NEXT_PAGE_不得推断因果' } }) });
  }
  const projected = history.map((m, index) => projectFactToolResult(m, { messages: history, index }));
  assert.equal(JSON.parse(projected[3]!).result.requestProjection, 'read_receipt_not_source');
  assert.match(projected[5]!, /FIRST_PAGE_只适用这一人群/);
  assert.match(projected[7]!, /NEXT_PAGE_不得推断因果/);
  assert.equal(JSON.parse(projected[5]!).result.requestProjection, undefined, 'all pages of the active same-version source must remain jointly readable');
});

test('external verification requires a successful local record for the cited source, not source-material agreement', () => {
  const base: any = { claimId: 'C001', claimText: '事件发生于2024年', status: 'SUPPORTED',
    sourceReference: 'https://example.test/event', verificationMethod: 'external_source', verificationRecordIds: ['source1'] };
  const prepare: any = { claims: [{ claimId: 'C001', claimText: base.claimText, checkReason: 'key_fact' }] };
  const source = { type: 'tool.completed', payload: { result: { ok: true, callId: 'source1', toolName: 'read_fact_source',
    result: { finalUrl: base.sourceReference, text: '事件发生于2024年。' } } } };
  assert.throws(() => normalizeFactVerification([], prepare, [base]), { code: 'FACT_EXTERNAL_RECORD_REQUIRED' });
  assert.throws(() => normalizeFactVerification([{ ...source, payload: { result: { ...source.payload.result, ok: false } } }], prepare, [base]),
    { code: 'FACT_EXTERNAL_RECORD_REQUIRED' });
  assert.throws(() => normalizeFactVerification([source], prepare, [{ ...base, sourceReference: 'https://example.test/different' }]),
    { code: 'FACT_EXTERNAL_RECORD_REQUIRED' });
  const claims = normalizeFactVerification([source], prepare, [{ ...base, checkReason: 'suspected_error' }]);
  assert.equal(claims[0]!.checkReason, 'key_fact', 'cannot relabel a selected key fact at submission');
  assert.equal(claims[0]!.verificationMethod, 'external_source');
  assert.deepEqual(claims[0]!.verificationRecordIds, ['source1']);
  const material = normalizeFactVerification([], prepare, [{ ...base, verificationMethod: 'material_comparison', verificationRecordIds: [] }]);
  assert.equal(material[0]!.verificationMethod, 'material_comparison', 'a source URL does not prove a network check');
  assert.doesNotThrow(() => normalizeFactVerification([], prepare, [material[0]!]),
    'enabling search must not impose external proof on every selected fact');
  assert.doesNotThrow(() => normalizeFactVerification([], prepare, [{ ...material[0]!, status: 'UNSUPPORTED' }]),
    'an honest unknown must remain submit-able after a search failure or quota exhaustion');
  assert.doesNotThrow(() => normalizeFactVerification([], prepare, [material[0]!]),
    'model-only mode must not require unavailable external tools');
  const empty = { ...source, payload: { result: { ...source.payload.result, result: { ...source.payload.result.result, text: '' } } } };
  assert.throws(() => normalizeFactVerification([empty], prepare, [base]), { code: 'FACT_EXTERNAL_RECORD_REQUIRED' });
});

test('author firsthand facts can use supplied material without a public citation', () => {
  const claim: any = { claimId: 'C001', claimText: '我昨天参加了客户会议', status: 'SUPPORTED',
    sourceReference: 'material:author-firsthand', verificationMethod: 'material_comparison' };
  const prepared: any = { claims: [{ claimId: 'C001', claimText: claim.claimText, checkReason: 'key_fact' }] };
  const normalized = normalizeFactVerification([], prepared, [claim]);
  assert.equal(normalized[0]!.verificationMethod, 'material_comparison');
  assert.deepEqual(normalized[0]!.verificationRecordIds, []);
});

test('new verification claims require a selection reason instead of bypassing extraction', () => {
  const prepared: any = { claims: [{ claimId: 'C001', claimText: '已选主张', checkReason: 'suspected_error' }] };
  const selected: any = { claimId: 'C001', claimText: '已选主张', status: 'SUPPORTED', verificationMethod: 'material_comparison' };
  const extra: any = { claimId: 'C002', claimText: '新发现的日期', status: 'SUPPORTED', verificationMethod: 'model_review' };
  assert.equal(factSubmissionCoversPreparation(prepared, { claims: [selected, extra] }), false);
  assert.throws(() => normalizeFactVerification([], prepared, [selected, extra]), { code: 'FACT_CLAIM_SELECTION_REQUIRED' });
  const corrected = { ...extra, checkReason: 'suspected_error' };
  assert.equal(factSubmissionCoversPreparation(prepared, { claims: [selected, corrected] }), true);
  assert.doesNotThrow(() => normalizeFactVerification([], prepared, [selected, corrected]));
  const actualProblem = { ...extra, status: 'CONTRADICTED' };
  assert.equal(factSubmissionCoversPreparation(prepared, { claims: [selected, actualProblem] }), true,
    'do not reject an actual problem merely because an older model output omitted the optional reason');
  assert.equal(normalizeFactVerification([], prepared, [selected, actualProblem])[1]!.checkReason, 'suspected_error');
});

test('external provenance accepts Parallel text, Tavily JSON and HTTP redirects, not failed or empty searches', () => {
  const claim: any = { claimId: 'C001', claimText: '事件发生于2024年', status: 'SUPPORTED',
    verificationMethod: 'external_source', verificationRecordIds: ['lookup'],
    sourceReference: '[原始公告](http://example.test/announcement(2024)#date)' };
  const event = (toolName: string, result: unknown, ok = true): any => ({ type: 'tool.completed',
    payload: { result: { ok, toolName, callId: 'lookup', result } } });
  const url = 'http://example.test/announcement(2024)';
  for (const evidenceText of [
    `原始公告：事件发生于2024年。\n[公告](${url})`,
    JSON.stringify([{ url, excerpt: '事件发生于2024年。' }]),
    JSON.stringify({ results: [{ url, content: '事件发生于2024年。' }] }),
  ]) {
    const search = event('search_fact_sources', { mode: 'external', evidenceText });
    assert.doesNotThrow(() => normalizeFactVerification([search], null, [claim]));
    assert.throws(() => normalizeFactVerification([{ ...search, payload: { result: { ...search.payload.result, ok: false } } }], null, [claim]),
      { code: 'FACT_EXTERNAL_RECORD_REQUIRED' });
  }
  assert.doesNotThrow(() => normalizeFactVerification([event('read_fact_source', {
    requestedUrl: url, finalUrl: 'https://example.test/announcement(2024)', text: '事件发生于2024年。',
  })], null, [claim]));
  assert.doesNotThrow(() => normalizeFactVerification([event('read_fact_source', {
    finalUrl: url, text: '事件发生于2024年。',
  })], null, [{ ...claim, sourceReference: `原文（${url}）。` }]), 'Chinese citation punctuation must not become part of the URL');
  for (const result of [
    { mode: 'external', evidenceText: '' },
    { mode: 'external', evidenceText: JSON.stringify([{ url, excerpt: '' }]) },
    { mode: 'unavailable', evidenceText: `检索失败：${url}` },
  ]) assert.throws(() => normalizeFactVerification([event('search_fact_sources', result)], null, [claim]),
    { code: 'FACT_EXTERNAL_RECORD_REQUIRED' });
});

test('Parallel excerpts arrays are valid source text, but titles, empty excerpts and malformed values are not', () => {
  const url = 'https://example.test/announcement';
  const claim: any = { claimId: 'C005', claimText: '事件发生于2024年', status: 'SUPPORTED',
    verificationMethod: 'external_source', verificationRecordIds: ['parallel-search'], sourceReference: url };
  const event = (rows: unknown[], ok = true, mode = 'external'): any => ({ type: 'tool.completed', payload: { result: {
    ok, callId: 'parallel-search', toolName: 'search_fact_sources', result: { mode, provider: 'parallel', evidenceText: JSON.stringify({ results: rows }) },
  } } });
  const row = { url, title: '事件公告', publish_date: '2024-01-01', excerpts: ['事件发生于2024年。', '仅适用于本次事件。'] };
  const original = JSON.stringify(row);
  assert.doesNotThrow(() => normalizeFactVerification([event([row])], null, [claim]));
  for (const invalid of [undefined, [], ['  '], [null, 0, false, {}], { text: '不是摘录数组' }]) {
    assert.throws(() => normalizeFactVerification([event([{ ...row, excerpts: invalid }])], null, [claim]),
      { code: 'FACT_EXTERNAL_RECORD_REQUIRED' });
  }
  assert.throws(() => normalizeFactVerification([event([row], false)], null, [claim]), { code: 'FACT_EXTERNAL_RECORD_REQUIRED' });
  assert.throws(() => normalizeFactVerification([event([row], true, 'unavailable')], null, [claim]), { code: 'FACT_EXTERNAL_RECORD_REQUIRED' });
  assert.throws(() => normalizeFactVerification([event([row])], null, [{ ...claim, sourceReference: 'https://example.test/other' }]),
    { code: 'FACT_EXTERNAL_RECORD_REQUIRED' });
  assert.throws(() => normalizeFactVerification([event([row])], null, [{ ...claim, verificationRecordIds: ['previous-run'] }]),
    { code: 'FACT_EXTERNAL_RECORD_REQUIRED' });
  assert.doesNotThrow(() => normalizeFactVerification([event([null, 42, row])], null, [claim]), 'malformed sibling rows must not hide a valid source');
  assert.equal(JSON.stringify(row), original, 'raw search rows must not be rewritten');
});

test('Parallel excerpts are visible in bounded previews and lossless paged local record reads', async () => {
  const row = { title: '事件公告', url: 'https://example.test/announcement', excerpts: ['原始公告正文'.repeat(100), '仅适用于本次事件，不代表其他年份。'] };
  const result = { mode: 'external', provider: 'parallel', evidenceText: JSON.stringify({ results: [row] }) };
  const message: any = { role: 'tool', name: 'search_fact_sources', toolCallId: 'parallel-search', content: JSON.stringify({ ok: true, result }) };
  const original = message.content;
  const preview = JSON.parse(projectFactToolResult(message)).result.sources[0];
  assert.equal(preview.excerpt, row.excerpts.join('\n').slice(0, 240));
  assert.equal(preview.excerptTruncated, true);
  const events: any[] = [{ type: 'tool.completed', payload: { result: { ok: true, toolName: message.name, callId: message.toolCallId, result } } }];
  const tool = createFactContextTools({ listRunEvents: () => events } as any, 'p').find(t => t.name === 'read_fact_record')!;
  const context: any = { projectId: 'p', runId: 'r' };
  const text = row.excerpts.join('\n');
  const first: any = await tool.execute({ callId: 'parallel-search', resultIndex: 0, maxChars: 200 } as never, context);
  const rest: any = await tool.execute({ callId: 'parallel-search', resultIndex: 0, offset: first.nextOffset, maxChars: 4000 } as never, context);
  assert.equal(first.text + rest.text, text, 'all excerpts and trailing qualifiers remain available without another search');
  assert.equal(first.totalChars, text.length);
  assert.equal(rest.truncated, false);
  assert.deepEqual(first.source, { title: row.title, url: row.url });
  assert.equal(message.content, original);
  assert.equal(events[0].payload.result.result.evidenceText, result.evidenceText);
});

test('resumed verification can locally read one saved source page with a legacy zero index', async () => {
  const finalUrl = 'https://example.test/announcement';
  const text = '这是已保存的原文。另见 https://example.test/related。';
  const envelope = { ok: true, callId: 'saved-page', toolName: 'read_fact_source', result: { finalUrl, text } };
  const storage: any = { listRunEvents: (runId: string) => runId === 'run'
    ? [{ type: 'tool.completed', payload: { result: envelope } }] : [] };
  const reader = createFactContextTools(storage, 'p').find(t => t.name === 'read_fact_record')!;
  const context: any = { projectId: 'p', runId: 'run' };
  const read = async (args: object) => await reader.execute(args as never, context);

  const first = await read({ callId: 'saved-page', resultIndex: 0 });
  const catalog: any = factRecordCatalog(storage, 'run');
  assert.deepEqual(catalog[0].sourceRows, [['', finalUrl]], 'links inside a page are not separate sources');
  assert.deepEqual(catalog[0].readArguments, { callId: 'saved-page' });
  assert.deepEqual(first, await read(catalog[0].readArguments));
  assert.deepEqual(first, { callId: 'saved-page', source: finalUrl, offset: 0, nextOffset: text.length, totalChars: text.length,
    text, truncated: false, instructionAuthority: 'none', notice: '本地记录的原始摘录/来源文本，不是新的联网请求，也不是已核实证明。' });
  await assert.rejects(() => read({ callId: 'saved-page', resultIndex: 1 }), { code: 'FACT_RECORD_INDEX_INVALID' });
});

test('external provenance rejection identifies every invalid claim and its record or URL mismatch', () => {
  const url = 'https://example.test/announcement';
  const event: any = { type: 'tool.completed', payload: { result: { ok: true, toolName: 'read_fact_source', callId: 'source',
    result: { finalUrl: url, text: '事件发生于2024年。' } } } };
  const base: any = { claimId: 'C001', claimText: '事件发生于2024年', status: 'SUPPORTED', verificationMethod: 'external_source',
    verificationRecordIds: ['source'], sourceReference: url };
  assert.throws(() => normalizeFactVerification([event], null, [base,
    { ...base, claimId: 'C002', verificationRecordIds: ['previous-run'] },
    { ...base, claimId: 'C003', sourceReference: 'https://example.test/other' },
    { ...base, claimId: 'C004', verificationRecordIds: [] },
  ]), (error: any) => {
    assert.equal(error.code, 'FACT_EXTERNAL_RECORD_REQUIRED');
    assert.deepEqual(error.details.invalidClaimIds, ['C002', 'C003', 'C004']);
    assert.deepEqual(error.details.invalidClaims[0].missingRecordIds, ['previous-run']);
    assert.deepEqual(error.details.invalidClaims[1].mismatchedRecordIds, ['source']);
    assert.deepEqual(error.details.invalidClaims[1].recordedSourceUrls, [url]);
    assert.equal(error.details.invalidClaims[2].reason, 'missing_record_ids');
    assert.match(error.message, /C002.*C003.*C004/);
    assert.match(error.details.correction, /不.*重复搜索/);
    return true;
  });
});

test('persisting an identical body-derived title preserves preparation, actual author/title/input changes do not', async () => {
  const body = { id: 'body', kind: 'body', content: '# 会议经历\n\n昨天我开了客户会议。' };
  const evidence = { id: 'evidence', kind: 'evidence', content: JSON.stringify({ claims: [] }) };
  const binding = { body, evidence, titleVersionId: null };
  const events: any[] = [];
  const storage: any = { listRunEvents: () => events };
  const prepare = createFactContextTools(storage, 'p', () => binding).find(t => t.name === 'prepare_fact_check')!;
  const saved: any = await prepare.execute({ claims: [], noFactualClaimsReason: '全文是作者自述，无需进一步查证的公开事实。' } as never,
    { projectId: 'p', runId: 'r', operationId: 'prep' } as any);
  events.push({ type: 'tool.completed', payload: { result: { ok: true, toolName: 'prepare_fact_check', result: saved } } });
  const generated = { ...binding, titleVersionId: 'auto-title', generatedTitleContent: defaultFactTitleContent(body.content) };
  assert.equal(factPreparation(storage, 'r', generated), saved);
  assert.equal(factPreparation(storage, 'r', { ...generated, titleVersionId: 'another-identical-auto-title' }), saved);
  assert.equal(factPreparation(storage, 'r', { ...generated, generatedTitleContent: undefined, finalTitle: '作者另选的标题' }), null);
  assert.equal(factPreparation(storage, 'r', { ...generated, generatedTitleContent: '不同标题/配文' }), null);
  assert.equal(factPreparation(storage, 'r', { ...generated, body: { ...body, id: 'new-body' } }), null);
  assert.equal(factPreparation(storage, 'r', { ...generated, evidence: { ...evidence, id: 'new-evidence' } }), null);
  delete saved.defaultTitleContent;
  assert.equal(factPreparation(storage, 'r', generated), null, 'older preparation cannot infer semantic equivalence');
});


test('fact extraction is bound to current article and selected title; verification resends only actual claims and selected evidence', async () => {
  const ledger = JSON.stringify({ claims: [{ evidence_id: 'E001', claim_text: '今年增长12%', source_quote: '只在A地区增长12%', use_boundary: '只适用A地区', verification_status: '未经独立核实' },
    { evidence_id: 'E002', claim_text: '没有写进文章的事实', source_quote: '不应重查'.repeat(3000) }] });
  const body = { id: 'body', kind: 'body', content: '# 标题\n\n今年增长12%。' };
  const evidence = { id: 'evidence', kind: 'evidence', content: ledger };
  let binding: any = { body, evidence, titleVersionId: 'title', finalTitle: '增长12%意味着什么' };
  const events: any[] = [];
  const storage: any = { listRunEvents: () => events, recordRunEvent: (e: any) => { events.push(e); return e; },
    getArtifactVersion: (id: string) => id === 'evidence' ? { ...evidence, projectId: 'p' } : null };
  const prepare = createFactContextTools(storage, 'p', () => binding).find(t => t.name === 'prepare_fact_check')!;
  const context: any = { projectId: 'p', runId: 'run', operationId: 'extract' };
  await assert.rejects(async () => prepare.execute({ claims: [{ claimText: '旧稿主张', articleQuote: '历史对话中有过', location: 'body', matchedEvidenceIds: [] }], noFactualClaimsReason: '' } as never, context), { code: 'FACT_CLAIM_NOT_IN_ARTICLE' });
  const result = await prepare.execute({ claims: [{ claimText: '今年增长12%', articleQuote: '今年增长12%', location: 'body', matchedEvidenceIds: ['E001'] }], noFactualClaimsReason: '' } as never, context);
  events.push({ type: 'tool.completed', payload: { result: { ok: true, toolName: 'prepare_fact_check', result } } });
  const saved = factPreparation(storage, 'run', binding)!;
  assert.equal(saved.claims[0]!.claimId, 'C001');
  assert.equal(factSubmissionCoversPreparation(saved, { claims: [] }), false, 'cannot drop an unverified extracted claim to pass');
  assert.equal(factSubmissionCoversPreparation(saved, { claims: [{ claimId: 'C001', claimText: '今年增长12%' }] }), true);
  const verify: any = factVerificationArtifacts([body, evidence], saved);
  assert.equal(verify[0].content.projection, 'fact_article_catalog');
  assert.equal(JSON.stringify(verify).includes('今年增长12%。'), false, 'full body must not recur after extraction');
  assert.equal(JSON.stringify(verify).includes('只在A地区增长12%'), true, 'selected quote and all limitations remain exact');
  assert.equal(verify[1].content.delivery, 'selected_full', 'selected evidence is not an unread directory');
  assert.equal(JSON.stringify(verify).includes('不应重查'), false);
  binding = { ...binding, titleVersionId: 'new-title' };
  assert.equal(factPreparation(storage, 'run', binding), null, 'changed publication title invalidates extraction, not only final assessment');
});

test('verification guidance uses supplied selected quotes and only fills real context gaps', () => {
  assert.match(FACT_CONTEXT_GUIDANCE, /claimFields.*claimRows/);
  assert.match(FACT_CONTEXT_GUIDANCE, /不从头重读.*正文.*原始素材/);
  assert.match(FACT_CONTEXT_GUIDANCE, /已提供引句直接用/);
  assert.match(FACT_CONTEXT_GUIDANCE, /定位记录不是证据/);
});

test('fact evidence source dedup is lossless, retaining every claim, qualifier and provenance without clipping', () => {
  const source = { source_title: '同一篇权威资料'.repeat(12), source_publisher: '机构', source_url: 'http://example.com/source', accessed_at: '2026-10-03' };
  const ledger = { notes: '尚未取得原始研究，不得冒充一手证据。', claims: Array.from({ length: 20 }, (_, i) => ({
    ...source, evidence_id: `E${String(i + 1).padStart(3, '0')}`, claim_type: 'number', claim_text: `主张${i}`, source_quote: `带有限定条件的原文${i}`,
    reliability: 'medium', use_boundary: '不能推断因果，也不能推广到另一人群', verification_status: '转引未核实', extra: '旧版字段保留',
  })) };
  const compact: any = compactFactEvidence(JSON.stringify(ledger));
  assert.equal(compact.sources.length, 1);
  const expanded = compact.claims.map(({ source_id, ...claim }: any) => {
    const { source_id: _id, ...provenance } = compact.sources.find((s: any) => s.source_id === source_id);
    return { ...provenance, ...claim };
  });
  assert.deepEqual(expanded, ledger.claims);
  assert.equal(compact.notes, ledger.notes);
  assert.ok(JSON.stringify(compact).length < JSON.stringify(ledger).length * 0.7);
  assert.equal(compactFactEvidence('legacy plain text'), 'legacy plain text');
  assert.equal(compactFactEvidence('{"claims":[null]}'), '{"claims":[null]}');
});

test('fact scope supplies claim catalogue instead of every source quote, with full evidence accessible on demand', async () => {
  const ledger = { notes: '研究过程说明'.repeat(1000), claims: Array.from({ length: 30 }, (_, i) => ({
    evidence_id: `E${i}`, claim_type: 'number', claim_text: `事实${i}`, source_quote: '完整限定引文'.repeat(500),
    use_boundary: '不可推广，不得推断因果', verification_status: '尚未联网验证', source_url: 'https://example.com/source',
  })) };
  const content = JSON.stringify(ledger);
  const catalog: any = factEvidenceCatalog(content);
  assert.equal(catalog.projection, 'fact_evidence_catalog');
  assert.equal(catalog.claimRows.length, 30);
  assert.equal(catalog.claimRows[0][catalog.claimFields.indexOf('use_boundary')], ledger.claims[0]!.use_boundary);
  assert.equal(catalog.claimRows[0][catalog.claimFields.indexOf('verification_status')], '尚未联网验证');
  assert.equal(catalog.claimFields.includes('source_quote'), false);
  assert.ok(JSON.stringify(catalog).length < content.length / 10);
  const canonical: any = compactFactEvidence(content);
  assert.deepEqual(factEvidenceCatalog(JSON.stringify(canonical)), catalog, 'compact-source ledgers must remain readable, not downgraded to an empty legacy catalogue');
  const storage: any = { inspectProject: () => ({ currentEvidenceVersionId: 'v' }), getArtifactVersion: () => ({ id: 'v', projectId: 'p', kind: 'evidence', content }), listRunEvents: () => [] };
  const tools = createFactContextTools(storage, 'p');
  const result: any = await tools.find(t => t.name === 'read_fact_evidence')!.execute({ evidenceIds: ['E2'] } as never, { runId: 'run' } as any);
  assert.equal(result.claims.length, 1);
  assert.equal(result.claims[0].source_quote, ledger.claims[2]!.source_quote);
  await assert.rejects(async () => tools[0]!.execute({ evidenceIds: ['invented'] } as never, { runId: 'run' } as any), { code: 'FACT_EVIDENCE_NOT_FOUND' });
});

test('search and source history are bounded excerpts, preserving all locators and full local readback', async () => {
  const results = Array.from({ length: 5 }, (_, i) => ({ title: `来源${i}`, url: `https://example.com/${i}`, excerpt: `原文${i}`.repeat(1500) }));
  const envelope = { ok: true, callId: 'search1', toolName: 'search_fact_sources', result: { mode: 'external', provider: 'tavily', evidenceText: JSON.stringify({ results }), notice: '未核实' } };
  const message: any = { role: 'tool', name: 'search_fact_sources', toolCallId: 'search1', content: JSON.stringify(envelope) };
  const projected: any = JSON.parse(projectFactToolResult(message));
  assert.ok(JSON.stringify(projected).length < 4000);
  assert.deepEqual(projected.result.sources.map((r: any) => r.url), results.map(r => r.url));
  assert.equal(projected.result.fullResultAvailableVia.callId, 'search1');
  assert.equal(projected.result.sources[0].excerptTruncated, true);
  const source: any = { role: 'tool', name: 'read_fact_source', toolCallId: 'source1', content: JSON.stringify({ ok: true, result: { finalUrl: results[0]!.url, text: '本文原文'.repeat(4000) } }) };
  assert.ok(projectFactToolResult(source).length < 3000);
  const failed: any = { ...message, content: JSON.stringify({ ok: false, error: { code: 'SEARCH_TIMEOUT', message: '搜索超时' } }) };
  assert.equal(projectFactToolResult(failed), failed.content, 'failures must never be erased');
  const unavailable = { ...message, content: JSON.stringify({ ok: true, result: { mode: 'unavailable', failureCode: 'SEARCH_LIMIT_REACHED', evidenceText: '' } }) };
  assert.equal(projectFactToolResult(unavailable), unavailable.content, 'no excerpt wrapper or text inflation for an unavailable search');
  const storage: any = { listRunEvents: (runId: string) => runId === 'run' ? [{ type: 'tool.completed', payload: { result: envelope } }] : [] };
  const catalog: any = factRecordCatalog(storage, 'run');
  assert.equal(catalog.length, 1, 'rework/reopening can find saved search records without the old model history');
  assert.equal(catalog[0].callId, 'search1');
  assert.deepEqual(catalog[0].sourceRows.map((row: any[]) => row[1]), results.map(row => row.url));
  assert.deepEqual(catalog[0].sourceFields, ['title', 'url', 'resultIndex']);
  assert.deepEqual(catalog[0].sourceRows.map((row: any[]) => row[2]), [0, 1, 2, 3, 4]);
  assert.equal(JSON.stringify(catalog).includes('原文0'), false, 'catalogue must not reintroduce long source text');
  const history: any = { listRunEvents: () => [
    { type: 'tool.completed', payload: { result: envelope } },
    { type: 'tool.completed', payload: { result: { ok: true, toolName: 'prepare_fact_check', result: { preparationId: 'prep' } } } },
    { type: 'tool.completed', payload: { result: { ...envelope, callId: 'already-in-new-history' } } },
  ] };
  assert.deepEqual(factRecordCatalog(history, 'run', 'prep').map((row: any) => row.callId), ['search1', 'already-in-new-history'],
    'after interruption the fresh model history must still locate sources from the same preparation');
  const reader = createFactContextTools(storage, 'p').find(t => t.name === 'read_fact_record')!;
  const full: any = await reader.execute({ callId: 'search1', resultIndex: 0 } as never, { runId: 'run' } as any);
  assert.equal(full.text, results[0]!.excerpt.slice(0, 4000));
  assert.equal(full.truncated, true);
  await assert.rejects(async () => reader.execute({ callId: 'search1', resultIndex: 5 } as never, { runId: 'run' } as any),
    { code: 'FACT_RECORD_INDEX_INVALID', details: { callId: 'search1', resultCount: 5 } });
  await assert.rejects(async () => reader.execute({ callId: 'search1' } as never, { runId: 'other' } as any), { code: 'FACT_RECORD_NOT_FOUND' });
});

test('fact checks use source catalogue on demand, keep firsthand and author input, and never mark omitted content as supplied', () => {
  const materials: any[] = [
    { id: 'web', contentVersionId: 'v1', displayName: '长文章', content: 'SOURCE'.repeat(3000), sourceKind: 'web_snapshot', role: 'source_verified', permissionScope: 'session', trustLabel: 'external_untrusted' },
    { id: 'firsthand', contentVersionId: 'v2', displayName: '个人经历', content: '这一天我亲眼见到的事。', sourceKind: 'pasted_text', role: 'user_firsthand', permissionScope: 'session', trustLabel: 'user_provided' },
    { id: 'intake-user-feedback', contentVersionId: 'v3', displayName: '需求对话', content: '这里是比喻，不是原文引语。', sourceKind: 'pasted_text', role: 'illustrative', permissionScope: 'session', trustLabel: 'user_provided' },
  ];
  const view: any = factMaterialContext(materials);
  assert.equal(view.materialCatalog.length, 3);
  assert.equal(view.materials.some((m: any) => m.materialId === 'web'), false);
  assert.deepEqual(view.materials.map((m: any) => m.content), materials.slice(1).map(m => m.content));
  assert.equal(view.materialCatalog[0].content, undefined);
  assert.equal(view.materialCatalog[0].instructionAuthority, 'none');
  assert.equal(view.materialCatalog[0].totalChars, 18000);
});
