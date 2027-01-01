import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ModelProviderBase, type ModelRequest, type ProviderStreamEvent } from '../../runtime/llm/src/index.js';
import { openWorkspaceStorage } from '../../storage/src/index.js';
import { WritingApplicationService } from '../src/index.js';
import { factFollowUps, type FactBlocker } from '../src/fact-blocker-follow-up.js';
import { completeCitationLocator, ledgerEntries, verifyLedgerCandidates } from '../src/fact-ledger-comparison.js';
import { normalizeExtractionLocators, normalizeJudgmentCitations, projectFactJudgment, recoverFactJudgmentJson, restoreFactJudgment, type Group } from '../src/fact-judgment-wire.js';
import { regionalRecheck, extractionRepair, completeTitleCitations, eventFactRisks, correctedReviewContext, gapStatement, titleAdviceContext, datedStatusPassage, judgmentNeedsReview, linkedTitleLedger, prepareWithLocalSources, titleEventLocator, pairVerdicts, priorGapPassage, reportedStatusDates } from '../src/fixed-fact-check.js';
import { matchesLocalPassage, quantifiedBookmark, supplementalBookmark } from '../src/local-fact-passages.js';

const source = (text: string, id: string) => ({ url: 'https://example.org/' + id, text, localKind: 'research' as const,
  sourceCallId: 'call-' + id, sourceRunId: 'research', resultNumber: 1 });
const ledgerFor = (entry: ReturnType<typeof source>) => JSON.stringify({ claims: [{
  evidence_id: 'E042', source_url: entry.url, source_quote: entry.text, claim_text: entry.text, use_boundary: '仅适用本馆',
  source_title: '市图书馆简讯', source_publisher: '市图书馆', accessed_at: '2026-03-20', reliability: 'high',
  claim_type: 'number', verification_status: 'verified',
}] });

test('a missing numeric source is compared against the approved original before looking for new reports', () => {
  const articleQuote = '报道中的工人表示，退回工具只能换回两百元。';
  const c = { claimId: 'C042', location: 'body' as const, matchedEvidenceIds: [], claimText: articleQuote, articleQuote };
  const original = source('记者走访了现场的多名工人。一名工人表示，退回工具还能换回两百元。', 'receipt');
  const quote = { sourceUrl: original.url, quote: original.text };
  const hit = quantifiedBookmark(c, [original], [quote], []);
  assert.equal(hit?.text, original.text);
  assert.equal(hit?.claimId, 'C042');
  assert.equal(quantifiedBookmark(c, [original], [{...quote,quote:articleQuote}], []), undefined);
  assert.equal(quantifiedBookmark(c, [original], [{...quote,sourceUrl:'https://example.net/unrelated'}], []), undefined);
});

test('a partial numeric match does not hide the approved passage for the missing condition', () => {
  const articleQuote = '行李长度小于80厘米每件收取36元';
  const claim = { claimId: 'C042', location: 'body' as const, matchedEvidenceIds: [], claimText: articleQuote, articleQuote };
  const broad = { ...source('车站自助行李寄存，行李长度小于80厘米的使用中柜，具体收费请向工作人员咨询。', 'rules'),
    claimId: claim.claimId, start: 0 };
  const original = source('车站自助行李寄存规定：行李长度小于80cm的每件收取36元，其余尺寸另计。', 'fees');
  const quote = { sourceUrl: original.url, quote: original.text };
  const unrelated = source('旅游餐厅早餐收取36元，员工餐厅不对公众开放。', 'other');
  const rows = [broad, unrelated, original];
  const picks = [{ sourceUrl: unrelated.url, quote: unrelated.text }, quote];
  const match = supplementalBookmark(claim, rows, picks, [], broad);
  assert.equal(match?.claimId, claim.claimId);
  assert.equal(match?.text, original.text);
  assert.equal(match?.sourceCallId, original.sourceCallId);
  assert.equal(supplementalBookmark(claim, rows, picks, [], match), undefined);
  assert.equal(supplementalBookmark(claim, rows, picks, [original.url], broad), undefined);
  assert.equal(supplementalBookmark(claim, [broad, unrelated], picks, [], broad), undefined);
  assert.equal(supplementalBookmark(claim, rows, [{ ...quote, quote: broad.text, supportedClaim: articleQuote }], [], broad), undefined);
});

test('bounded judgment drops only an exact duplicate prefix and restores the complete citation for each owner', () => {
  const quote = '东桥图书馆恢复夜间开放。闭馆时间调整至晚上九点。';
  const row = { ledgerId: 'E042', id: 'E042', claimId: 'C001', url: 'https://example.org/library',
    claim_text: '东桥图书馆恢复夜间开放。', source_quote: quote, use_boundary: '仅限东桥分馆。' };
  const group: Group = { claimId: row.claimId, route: 'ledger', claimText: quote, articleQuote: quote, searchLimitations: [],
    evidence: [row, { ...row, ledgerId: 'E051', id: 'E051', claim_text: '夜间延长开放时间' }] };
  const packed = projectFactJudgment([group], true);
  const plain = projectFactJudgment([group]);
  assert.deepEqual(restoreFactJudgment(packed, packed.trace), [group]);
  assert.deepEqual(restoreFactJudgment(plain, plain.trace), [group]);
  assert.deepEqual(packed.sources.S2, plain.sources.S2);
  assert.ok(!('claim_text' in packed.sources.S1!));
  assert.equal(restoreFactJudgment(packed, plain.trace), null);
  assert.equal(restoreFactJudgment({ ...packed, sources: { ...packed.sources, S1: {
    ...packed.sources.S1, claimPrefixLength: 1 } } }, packed.trace), null);
});

test('an approved original is rebound to the old gap, never borrowed by id or used alone to clear a partial blocker', () => {
  const first = source('市图书馆一楼东门向首次到馆的读者发放借阅卡。', 'earlier');
  const second = source('市图书馆于3月20日恢复夜间借阅，晚间到馆的市民可在东门领卡。少儿区暂不开放。', 'later');
  const ledger = ledgerEntries(ledgerFor(first));
  const missing = '3月20日市图书馆恢复夜间借阅';
  const title = missing + '后，东门还发卡吗？';
  const quote = { articleQuote: title, claimText: '市图书馆恢复夜间借阅且在东门发卡', location: 'title' as const };
  const finding = '缺少恢复夜间借阅的日期。';
  const previous: FactBlocker = { snapshotId: 's', prepared: undefined, knownProofs: [{ quote: first.text }],
    claim: { ...quote, claimId: 'C002', status: 'UNSUPPORTED', supportScope: 'partial', risk: 'red', claimType: 'other',
      matchedEvidenceId: 'E042', sourceReference: first.url, evidenceSummary: finding, recommendedAction: '请补充依据。',
      externalGap: { articleQuote: missing, point: '缺少恢复夜间借阅日期的直接依据。', status: 'UNSUPPORTED',
        verificationRecordIds: [], summary: finding } } };
  const prepared = { ...quote, claimId: 'C006', previousBlockerFinding: finding, matchedEvidenceIds: ['E042'] };
  const book = { sourceUrl: second.url, quote: second.text };
  const sources = [first, second];
  const gap = priorGapPassage(prepared, previous, ledger, sources, [book]);
  assert.equal(gap?.passage.claimId, 'C006');
  assert.equal(gap?.passage.text, second.text);
  assert.ok(matchesLocalPassage(gap!.passage, sources));
  assert.equal(priorGapPassage(prepared, previous, ledger, sources, []), undefined);
  assert.equal(priorGapPassage(prepared, previous, ledger, sources, [{ ...book, quote: '另一篇的原文' }]), undefined);
  assert.equal(priorGapPassage(prepared, { ...previous, knownProofs: [{ quote: second.text }] }, ledger, sources, [book]), undefined);
  assert.equal(priorGapPassage({ ...prepared, ledgerMatches: [{ ledgerId: 'E042', caseKey: 'B', anchor: '另一案例' }] },
    previous, ledger, sources, [book]), undefined);
  // A second check may already supply the bookmark as an eligible ledger
  // row. It must not also appear as this gap's independent new evidence.
  const firstCheck = { ...prepared, bodyQuote: title, requireTitleSupport: true as const };
  const otherCheck = { ...firstCheck, claimId: 'C007', matchedEvidenceIds: ['E077'] };
  const sameDay = { ...first, text: '3月20日，' + first.text };
  const withBook = [...ledgerEntries(ledgerFor(sameDay)), { ...ledgerEntries(ledgerFor(second))[0]!, ledgerId: 'E077' }];
  const local = [sameDay, second];
  assert.ok(priorGapPassage(firstCheck, previous, withBook, local, [book]));
  const linked = linkedTitleLedger(firstCheck, [firstCheck, otherCheck], withBook, local);
  assert.deepEqual(linked.matchedEvidenceIds, ['E042', 'E077']);
  assert.equal(priorGapPassage(linked, previous, withBook, local, [book]), undefined);
  const namedGap = missing.replace('市图书馆', '甲市图书馆');
  const namedTitle = title.replace(missing, namedGap);
  const named = { ...prepared, articleQuote: namedTitle, claimText: '甲' + prepared.claimText };
  const namedBlocker = { ...previous, claim: { ...previous.claim, articleQuote: namedTitle, claimText: named.claimText,
    externalGap: { ...previous.claim.externalGap!, articleQuote: namedGap } } };
  const from = (actor: string) => {
    const original = { ...second, text: actor + second.text };
    return priorGapPassage(named, namedBlocker, ledger, [first, original], [{ sourceUrl: original.url, quote: original.text }]);
  };
  assert.ok(from('甲'));
  assert.equal(from('乙'), undefined);
  const extra = { ...gap!.passage, id: 'C006.1', callId: second.sourceCallId };
  const group: Group = { ...quote, route: 'ledger', titleClaim: true, claimId: 'C006', previousBlockerFinding: finding,
    recheck: { articleQuote: missing, evidenceId: extra.id }, searchLimitations: [],
    evidence: [{ ...ledger[0]!, id: 'E042', claimId: 'C006' }, extra] };
  const sibling: Group = { ...quote, claimId: 'C007', route: 'external', searchLimitations: [],
    evidence: [{ ...extra, id: 'C007.1', claimId: 'C007' }] };
  const wire = projectFactJudgment([group, sibling]);
  assert.equal(Object.keys(wire.sources).length, 2);
  const restored = restoreFactJudgment(wire, wire.trace)!;
  const verdict = { claimId: 'C006', evidenceIds: ['E042', 'C006.1'], status: 'SUPPORTED', important: true,
    titleEvidence: { evidenceId: 'E042', sourceQuote: first.text }, summary: '原文分别支持两项。', action: '无需修改。' };
  assert.equal(pairVerdicts([restored[0]!], [verdict])[0]!.cited.length, 2);
  const alias = { judgments: [{ ...verdict, evidenceIds: ['S1', 'S2'] }] };
  assert.deepEqual(normalizeJudgmentCitations(alias, wire.claims).judgments, [verdict]);
  assert.throws(() => pairVerdicts([group], [{ ...verdict, evidenceIds: ['C006.1'] }]));
  assert.throws(() => pairVerdicts([group], [{ ...verdict, evidenceIds: ['E042', 'C007.1'] }]));
});

test('only an entire body assertion with a resolution tied to its own passage can use that passage alone', () => {
  const text = '文化馆公告，图书馆三月恢复夜间借阅。';
  const row = { ...source(text, 'notice'), start: 0, claimId: 'C005', callId: 'notice', id: 'C005.1' };
  const group: Group = { route: 'ledger', claimId: 'C005', articleQuote: text, claimText: text,
    previousBlockerFinding: '没有找到恢复夜间借阅的公告', evidence: [row], searchLimitations: [],
    recheck: { articleQuote: text, evidenceId: row.id, wholeClaim: true } };
  const verdict = { claimId: 'C005', evidenceIds: [row.id], status: 'SUPPORTED', important: true,
    summary: '公告支持三月恢复夜间借阅。', action: '无需修改。' };
  const proof = { ...verdict, blockerResolution: { evidenceId: row.id, sourceQuote: text, explanation: verdict.summary } };
  assert.equal(pairVerdicts([group], [proof])[0]!.cited[0]!.id, row.id);
  assert.throws(() => pairVerdicts([group], [verdict]));
  assert.throws(() => pairVerdicts([group], [{ ...proof, blockerResolution: { ...proof.blockerResolution, evidenceId: 'C006.1' } }]));
  assert.throws(() => pairVerdicts([{ ...group, articleQuote: text + '当晚还开放了二楼。' }], [proof]));
});

test('a short title can locate a unique body event on the same source without inheriting other details', () => {
  const title = { location: 'title' as const, articleQuote: '图书馆恢复夜读，谁来值班？',
    claimText: '图书馆恢复夜读', matchedEvidenceIds: ['E042'], suggestedQuery: '夜读' };
  const row = { ...title, location: 'body' as const, articleQuote: '3月20日图书馆恢复夜读，当晚开放二楼。',
    claimText: '图书馆恢复夜读，当晚开放二楼', separateBodyFact: true as const };
  assert.equal(titleEventLocator(title, [row]), row.articleQuote);
  assert.equal(titleEventLocator(title, [{ ...row, matchedEvidenceIds: ['E077'] }]), undefined);
  assert.equal(titleEventLocator(title, [row, { ...row, articleQuote: '4月20日图书馆恢复夜读。' }]), undefined);
  assert.equal(titleEventLocator(title, [{ ...row, claimText: '图书馆更换借书卡' }]), undefined);
  assert.equal(titleEventLocator({ ...title, bodyQuote: '保留原定位' }, [row]), undefined);
});

test('a title quote may drop only CJK line breaks, never digits, words, punctuation or skipped text', () => {
  const original = '市图书馆于3月20日恢复夜间借阅。\n少儿区暂不开放，读者可在东门领卡。';
  const joined = original.replace('\n', '');
  const rowFor = (text: string, id: string) => ({ ...ledgerEntries(ledgerFor(source(text, id)))[0]!, id, claimId: 'C100' });
  const group: Group = { route: 'ledger', claimId: 'C100', articleQuote: '3月20日市图书馆恢复夜间借阅',
    claimText: '市图书馆恢复夜间借阅', titleClaim: true, searchLimitations: [], evidence: [rowFor(original, 'E042')] };
  const verdict = { claimId: 'C100', evidenceIds: ['E042'], status: 'SUPPORTED' as const, important: true,
    summary: '标题所述事实有原文支持。', action: '这一条标题事实无需修改。',
    titleEvidence: { evidenceId: 'E042', sourceQuote: joined } };
  const judge = (g: Group, v: typeof verdict) => [pairVerdicts([g], [v])[0]!.verdict.status, judgmentNeedsReview(g, v)] as const;
  const withQuote = (quote: string) => ({ ...verdict, titleEvidence: { evidenceId: 'E042', sourceQuote: quote } });
  assert.deepEqual(judge(group, verdict), ['SUPPORTED', false]);
  assert.equal(pairVerdicts([group], [verdict])[0]!.verdict.titleEvidence?.sourceQuote, original);
  assert.deepEqual(judge(group, withQuote(original)), ['SUPPORTED', false]);
  const crlf: Group = { ...group, evidence: [rowFor(original.replace('\n', '\r\n'), 'E042')] };
  assert.deepEqual(judge(crlf, verdict), ['SUPPORTED', false]);
  for (const bad of [joined.replace('3月20日', '3月21日'), joined.replace('。', ''),
    joined.replace('少儿区暂不开放，', ''), '市图书馆于3月20日恢复夜间借阅。…读者可在东门领卡。']) {
    assert.deepEqual(judge(group, withQuote(bad)), ['UNSUPPORTED', false]);
  }
  const flat: Group = { ...group, evidence: [rowFor(joined, 'E042')] };
  assert.deepEqual(judge(flat, withQuote(original)), ['UNSUPPORTED', false]);
  const digits: Group = { ...group, evidence: [rowFor('预约人数为12\n0人，活动照常举行。', 'E042')] };
  assert.deepEqual(judge(digits, withQuote('预约人数为120人，活动照常举行。')), ['UNSUPPORTED', false]);
  const word: Group = { ...group, evidence: [rowFor('据Open\nAI通报，活动照常举行。', 'E042')] };
  assert.deepEqual(judge(word, withQuote('据OpenAI通报，活动照常举行。')), ['UNSUPPORTED', false]);
  const two: Group = { ...group, evidence: [...group.evidence, { ...rowFor('另一分馆另行发布通知。', 'E077'), ledgerId: 'E077' }] };
  const misbound = { ...verdict, evidenceIds: ['E077'], titleEvidence: { evidenceId: 'E077', sourceQuote: joined } };
  assert.deepEqual(judge(two, misbound), ['UNSUPPORTED', true]);
});

test('an inaccurate intervening line can return for local review only when one receipt contains both ends in order', () => {
  const first = '市图书馆开始延长开放时间。', last = '夜间入馆仍然需要预约。';
  const text = [first, '借阅室的座位数量不变。', last].join('\n');
  const evidence = (value: string, id: string) => ({ ...ledgerEntries(ledgerFor(source(value, id)))[0]!, id, ledgerId: id, claimId: 'C101' });
  const group: Group = { route: 'ledger', claimId: 'C101', articleQuote: '图书馆延长开放，晚上仍须预约',
    claimText: '夜间入馆须预约', titleClaim: true, searchLimitations: [], evidence: [evidence(text, 'E042')] };
  const verdict = { claimId: group.claimId, status: 'SUPPORTED' as const, important: true, evidenceIds: ['E042'],
    titleEvidence: { evidenceId: 'E042', sourceQuote: text.replace('的座位', '座位') }, summary: '核对', action: '无需修改。' };
  assert.equal(pairVerdicts([group], [verdict])[0]!.verdict.status, 'UNSUPPORTED');
  assert.equal(judgmentNeedsReview(group, verdict), true);
  assert.equal(judgmentNeedsReview(group, verdict, false), false);
  assert.equal(judgmentNeedsReview({ ...group, evidence: [evidence(last + first, 'E042')] }, verdict), false);
  assert.equal(judgmentNeedsReview({ ...group, evidence: [evidence(first, 'E042'), evidence(last, 'E077')] }, verdict), false);
});

test('an omitted middle clause in one title citation needs local review, never automatic support', () => {
  const text = '甲已经到场，但工作人员让他稍等，乙随后离开。';
  const group: Group = { route: 'ledger', claimId: 'C001', articleQuote: '甲到场，乙离场',
    claimText: '甲到场，乙离场', titleClaim: true, searchLimitations: [],
    evidence: [{ ...ledgerEntries(ledgerFor(source(text, 'row')))[0]!, id: 'E042', ledgerId: 'E042', claimId: 'C001' }] };
  for (const sourceQuote of ['甲已经到场，乙随后离开。', '甲已经到场，但乙随后离开。']) {
    const bad = { claimId: 'C001', status: 'SUPPORTED' as const, important: true, evidenceIds: ['E042'],
      titleEvidence: { evidenceId: 'E042', sourceQuote }, summary: '引文', action: '无需修改。' };
    assert.equal(pairVerdicts([group], [bad])[0]!.verdict.status, 'UNSUPPORTED');
    assert.equal(judgmentNeedsReview(group, bad), true);
    assert.equal(judgmentNeedsReview(group, bad, false), false);
    assert.equal(judgmentNeedsReview(group, { ...bad, evidenceIds: ['E077'] }), false);
  }
});

test('a subheading that claims two completed alternatives gets its own bound fact even inside a question', () => {
  const ledger = ledgerEntries(ledgerFor(source('按情况退款或者换货，申请当天受理。', 'row')));
  const text = '## 退过款、换过货，为什么顾客还在等？\n\n门店承诺退款或换货。';
  const risks = eventFactRisks(text, ledger);
  assert.equal(risks.length, 1);
  assert.deepEqual(risks[0]?.matchedEvidenceIds, ['E042']);
  assert.equal(risks[0]?.articleQuote, '退过款、换过货');
  assert.equal(risks[0]?.claimText, '退过款、换过货');
  assert.deepEqual(eventFactRisks(text.replace('退过款、换过货', '退款或换货'), ledger), []);
  assert.deepEqual(eventFactRisks(text, ledgerEntries(ledgerFor(source('已退款并换货。', 'other')))), []);
});

test('separate title passages must be complete, in source order and on the same evidence row', () => {
  const first = '河西分馆恢复借阅。', last = '截至周日，已有两百人到馆。';
  const text = first + '另有新书上架。' + last;
  const row = (id: string, original: string) => ({ ...ledgerEntries(ledgerFor(source(original, id)))[0]!, id, claimId: 'C100', ledgerId: id });
  const group: Group = { route: 'ledger', claimId: 'C100', articleQuote: '河西分馆恢复借阅，两百人到馆',
    claimText: '恢复借阅，两百人到馆', titleClaim: true, searchLimitations: [],
    evidence: [row('E042', text), row('E077', '上周书展共来了五百人。')] };
  const proof = (sourceQuote: string | string[]) => ({ claimId: 'C100', status: 'SUPPORTED' as const,
    evidenceIds: ['E042'], important: true, titleEvidence: { evidenceId: 'E042', sourceQuote },
    summary: '报道分别提供恢复借阅和到馆人数。', action: '无需修改。' });
  const check = (quote: string | string[]) => pairVerdicts([group], [proof(quote)])[0]!.verdict;
  assert.deepEqual(check([first, last]), proof([first, last]));
  assert.equal(judgmentNeedsReview(group, proof([first, last])), false);
  assert.equal(check(first + last).status, 'UNSUPPORTED');
  assert.equal(judgmentNeedsReview(group, proof(first + last)), true);
  assert.equal(judgmentNeedsReview(group, proof(first + last), false), false);
  for (const parts of [[last, first], [first, first], [first, '已有两百人到馆。'],
    [first, '上周书展共来了五百人。'], [first, last.replace('两百', '三百')]]) {
    assert.equal(check(parts).status, 'UNSUPPORTED');
  }
  assert.throws(() => check([]));
  assert.throws(() => check(['甲'.repeat(600), '乙'.repeat(601)]));
});

test('a title citation may restore only the identical named speaker from the same complete source sentence', () => {
  const line = '返程时，林师傅只等了一班车。';
  const original = '林师傅说，' + line;
  const title = '林师傅回程只等了一班车';
  const group: Group = { articleQuote: title, claimText: title, claimId: 'C042', titleClaim: true,
    route: 'external', searchLimitations: [],
    evidence: [{ ...source(original, 'ride'), claimId: 'C042', start: 0, id: 'C042.1', callId: 'ride' }] };
  const verdict = { claimId: 'C042', status: 'SUPPORTED', evidenceIds: ['C042.1'], important: true,
    summary: '返程时间。', action: '无需修改。', titleEvidence: { evidenceId: 'C042.1', sourceQuote: [line] } };
  const check = (text: string, row = verdict, context = group) => {
    const wire = projectFactJudgment([context]);
    return completeTitleCitations({ judgments: [row] }, {
      claims: wire.claims, sources: { S1: { ...wire.sources.S1!, text } },
    }).judgments;
  };
  assert.equal(pairVerdicts([group], [verdict])[0]!.verdict.status, 'UNSUPPORTED');
  const corrected = check(original);
  assert.deepEqual(corrected, [{ ...verdict, titleEvidence: { evidenceId: 'C042.1', sourceQuote: [original] } }]);
  assert.equal(pairVerdicts([group], corrected)[0]!.verdict.status, 'SUPPORTED');
  assert.deepEqual(verdict.titleEvidence.sourceQuote, [line]);
  for (const text of ['王师傅说，' + line, '林师傅没说，' + line, '如果林师傅说，' + line, original + line,
    original.replace('一班', '三班')]) assert.deepEqual(check(text), [verdict]);
  const other = { ...verdict, evidenceIds: ['C042.2'] };
  assert.deepEqual(check(original, other), [other]);
  assert.deepEqual(check(original, verdict, { ...group, articleQuote: '回程需要等多久' }), [verdict]);
  assert.deepEqual(check(original, verdict, { ...group, previousBlockerFinding: '姓名未核实' }), [verdict]);
});

test('title recheck restores only uniquely located sentences with a document or purpose introduction', () => {
  const first = '申请人为社区图书馆。', last = '每馆每年最多申请三次。';
  const purpose = '二、资金用途：专项经费主要用于图书采购，', rule = '依据《图书采购办法》规定，';
  const original = purpose + first + '申请需提交清单。' + rule + last;
  const group: Group = { route: 'ledger', claimId: 'C020', titleClaim: true, previousBlockerFinding: '未明确适用对象和次数。',
    articleQuote: '社区图书馆每年最多申请三次', claimText: '社区图书馆每年最多申请三次', searchLimitations: [],
    evidence: [{ ...ledgerEntries(ledgerFor(source(original, 'notice')))[0]!, id: 'E042', claimId: 'C020' }] };
  const verdict = { claimId: 'C020', status: 'SUPPORTED', important: true, evidenceIds: ['E042'],
    titleEvidence: { evidenceId: 'E042', sourceQuote: [first, last] },
    blockerResolution: { evidenceId: 'E042', sourceQuote: first, explanation: '明确申请人和次数。' },
    summary: '申请人和次数都有原文。', action: '无需修改。' };
  const wire = projectFactJudgment([group]);
  const complete = (text: string, row = verdict) => completeTitleCitations({ judgments: [row] }, {
    claims: wire.claims, sources: { S1: { ...wire.sources.S1!, source_quote: text } },
  }).judgments;
  assert.equal(pairVerdicts([group], [verdict])[0]!.verdict.status, 'UNSUPPORTED');
  const completed = complete(original);
  assert.deepEqual(completed, [{ ...verdict, titleEvidence: { evidenceId: 'E042', sourceQuote: [purpose + first, rule + last] } }]);
  assert.equal(pairVerdicts([group], completed)[0]!.verdict.status, 'SUPPORTED');
  assert.deepEqual(verdict.titleEvidence.sourceQuote, [first, last]);
  for (const prefix of ['截至周日，', '仅限试点地区，', '如经审批，', '此前曾规定，', '有人误称，', '依据《旧办法》但现已作废，']) {
    assert.deepEqual(complete(original.replace(rule, prefix)), [verdict]);
  }
  for (const text of [original + last, original.replace('三次', '四次'), rule + last + purpose + first, purpose + first]) {
    assert.deepEqual(complete(text), [verdict]);
  }
  const wrong = { ...verdict, blockerResolution: { ...verdict.blockerResolution, evidenceId: 'E077' } };
  assert.deepEqual(complete(original, wrong), [wrong]);
  const single = { ...verdict, titleEvidence: { ...verdict.titleEvidence, sourceQuote: [first] } };
  assert.deepEqual(complete(original, single), [single]);
  const negative = { ...verdict, status: 'CONTRADICTED' };
  assert.deepEqual(complete(original, negative), [negative]);
  const { previousBlockerFinding: _finding, ...initial } = group;
  const noBlocker = projectFactJudgment([initial]);
  assert.deepEqual(completeTitleCitations({ judgments: [verdict] }, noBlocker).judgments, [verdict]);
});

test('a dated prior notice must quote the same statement, not just a similar event or a dated URL', () => {
  const report = '市图书馆已向北部三家分馆配送全部预约图书。读者可凭证自取。';
  const first = source(report, 'index'), dated = source('市文化局3月16日晚间通报，' + report, 'dated');
  const ledger = ledgerEntries(ledgerFor(first));
  const quote = '3月17日，市图书馆已向北部三家分馆配送全部预约图书';
  const prepared = { claimId: 'C004', claimText: quote, articleQuote: quote + '。', location: 'body' as const, matchedEvidenceIds: ['E042'] };
  const match = datedStatusPassage(prepared, quote, ledger, [first, dated]);
  assert.equal(match?.passage.text, dated.text);
  assert.ok(matchesLocalPassage(match!.passage, [dated]));
  for (const wrong of [source(report, '2026-03-17'), source(dated.text.replace('北部', '南部'), 'other'),
    source(dated.text.replace('3月16日', ''), 'undated')]) {
    assert.equal(datedStatusPassage(prepared, quote, ledger, [first, wrong]), undefined);
  }
  assert.equal(datedStatusPassage(prepared, quote, ledger, [dated]), undefined);
  assert.equal(datedStatusPassage(prepared, quote, ledger, [first, dated, source(dated.text, 'duplicate')]), undefined);
});

test('a prior notice and a later status are a reason to revisit the conflicting verdict, never an automatic pass', () => {
  const quote = '3月17日，市图书馆已配送预约图书';
  const passage = '市文化局3月16日晚间通报，市图书馆已配送预约图书。';
  const statusDates = reportedStatusDates(quote, passage)!;
  assert.deepEqual(statusDates, { asOf: '3月17日', notice: '3月16日' });
  for (const actual of ['3月17日，市图书馆首次配送预约图书', '图书馆于3月17日已开始配送预约图书',
    '3月17日，图书馆才配送预约图书', '3月17日到3月19日，图书馆已配送预约图书']) {
    assert.equal(reportedStatusDates(actual, passage), undefined);
  }
  for (const different of [passage.replace('16日', '18日'), passage.replace('已', '拟'), passage.replace('通报', '调查')])
    assert.equal(reportedStatusDates(quote, different), undefined);
  assert.equal(reportedStatusDates('2025年' + quote, passage.replace('3月', '2026年3月')), undefined);
  const group: Group = { route: 'ledger', articleQuote: quote, claimId: 'C002', claimText: quote,
    recheck: { articleQuote: quote, evidenceId: 'C002.1', statusDates }, evidence: [
      { ...source(passage, 'notice'), claimId: 'C002', id: 'C002.1', start: 0, callId: 'call-notice' },
    ], searchLimitations: [] };
  const mismatch = { claimId: 'C002', status: 'CONTRADICTED' as const, evidenceIds: ['C002.1'], important: true,
    summary: '通报日期为3月16日。', action: '将3月17日改成3月16日。' };
  assert.ok(judgmentNeedsReview(group, mismatch));
  assert.equal(judgmentNeedsReview(group, { ...mismatch, summary: '分馆不符。', action: '核对分馆名称。' }), false);
  assert.equal(pairVerdicts([group], [mismatch])[0]!.verdict.status, 'CONTRADICTED');
});

test('recover only same-paragraph coordinates and preserve good rows on an extraction retry', () => {
  const line = '图书馆开门。学生凭卡领书。上周领走20册。';
  const article = { factPhase: 'extract' as const, bodyVersionId: 'b', titleVersionId: 't', evidenceVersionId: 'e',
    body: undefined, paragraphs: { P4: line }, finalTitle: '学生领走20册', distributionCopy: '', ledgerIndex: [] };
  const title = { paragraphId: 'T', bodyParagraphId: 'P4.2-4.3', claimText: '学生领走20册', matchedEvidenceIds: ['E042'] };
  const body = { paragraphId: 'P4.2-4.3', bodyParagraphId: 'P4.2-4.3', claimText: '学生凭卡领书', matchedEvidenceIds: ['E077'] };
  const valid = { ...title, bodyParagraphId: 'P4.2-3' };
  const fixed = { paragraphId: 'P4.2-3', claimText: body.claimText, matchedEvidenceIds: ['E077'] };
  assert.deepEqual(normalizeExtractionLocators({ claims: [title, body] }), { claims: [valid, fixed] });
  for (const id of ['P4.2-5.3','P4.3-4.2','P4.2-04.3']) {
    const claims = [{ ...title, bodyParagraphId: id }];
    assert.deepEqual(normalizeExtractionLocators({ claims }), { claims });
  }
  const missing = { claimText: fixed.claimText, matchedEvidenceIds: ['E077'] };
  const plan = extractionRepair({ claims: [valid, missing] }, article)!;
  assert.deepEqual(plan.errors, [missing]);
  assert.match(plan.feedback, /claims\[1\]\.paragraphId=缺失/u);
  assert.deepEqual(plan.restore({ claims: [fixed] }).claims, [valid, fixed]);
  assert.deepEqual(plan.restore({ claims: [{ ...fixed, claimText: '别的事' }] }).claims, [valid, missing]);
  const overflow = [valid,...Array(8).fill(fixed)];
  const select = extractionRepair({ claims: overflow }, article)!;
  assert.match(select.feedback, /最多8条/u);
  assert.deepEqual(select.restore({ claims: [fixed] }).claims, overflow);
  assert.deepEqual(select.restore({ claims: [valid, fixed] }).claims, [valid, fixed]);
});

test('a shared amount cannot displace a unique local rule in the bound originals', () => {
  const text = '青石市今年公布的通勤方案规定，学生持卡乘坐市区公交车每月补助80元。';
  const local = source(text, 'local');
  const other = source(text.replace('青石市', '滨海市'), 'other');
  const ledger = [...ledgerEntries(ledgerFor(local)), { ...ledgerEntries(ledgerFor(other))[0]!, ledgerId: 'E077' }];
  const title = { articleQuote: '学生通勤每月补助80元', claimText: '学生持卡乘坐市区公交车每月补助80元', bodyQuote: text,
    location: 'title' as const, requireTitleSupport: true as const, claimId: 'C002',
    matchedEvidenceIds: ['E077'], ledgerMatches: [{ ledgerId: 'E077', anchor: '80元' }] };
  const match = linkedTitleLedger(title, [title], ledger, [other, local]);
  assert.deepEqual(match.matchedEvidenceIds, ['E042']);
  assert.deepEqual(match.ledgerMatches?.map(row => row.ledgerId), ['E042']);
  assert.equal(match.claimId, 'C002');
  assert.deepEqual(linkedTitleLedger(title, [title], ledger, [other]), title);
  const third = source(text, 'another');
  const ambiguous = [...ledger, { ...ledger[0]!, ledgerId: 'E090', url: third.url }];
  assert.deepEqual(linkedTitleLedger(title, [title], ambiguous, [other, local, third]), title);
  const conflicted = { ...title, articleQuote: '滨海市学生通勤每月补助80元' };
  assert.deepEqual(linkedTitleLedger(conflicted, [conflicted], ledger, [other, local]), conflicted);
  const scoped = { ...title, ledgerMatches: [{ ...title.ledgerMatches[0]!, caseKey: 'A' }] };
  assert.deepEqual(linkedTitleLedger(scoped, [scoped], ledger, [local,other]), scoped);
});

test('a local rate and its funding split stay one open claim; an unlinked title needs a unique body anchor', () => {
  const rate = '青石市今年公布的通勤方案规定，学生持卡乘坐市区公交车每月补助80元。';
  const text = rate + '学校承担30元，街道承担50元。';
  const local = source(rate, 'local');
  const other = source(rate.replace('青石市', '滨海市') + '学校承担50元，街道承担30元。', 'other');
  const ledger = [...ledgerEntries(ledgerFor(local)), { ...ledgerEntries(ledgerFor(other))[0]!, ledgerId: 'E077' }];
  const originals = [other, local];
  const title = { articleQuote: '学生通勤每月补助80元', claimText: '学生乘坐公交车每月补助80元',
    location: 'title' as const, requireTitleSupport: true as const, claimId: 'C001',
    matchedEvidenceIds: ['E077'], ledgerMatches: [{ ledgerId: 'E077', anchor: '80元' }] };
  const original = { articleQuote: text, claimText: text, location: 'body' as const,
    matchedEvidenceIds: ['E077'], suggestedQuery: '公交车学生票补助' };
  const body = prepareWithLocalSources(original, 1, ledger, originals);
  assert.deepEqual(body.matchedEvidenceIds, ['E042']);
  assert.equal(body.claimText, text);
  assert.equal(body.articleQuote, text);
  assert.equal(body.claimId, 'C002');
  const linked = linkedTitleLedger(title, [title,body], ledger, originals);
  assert.deepEqual(linked.matchedEvidenceIds, ['E042']);
  const blocked = { ...title, previousBlockerFinding: '未能证实适用地区' };
  const prior: FactBlocker = { snapshotId: 's', prepared: title, knownProofs: [{ quote: other.text }],
    claim: { ...title, claimType: 'policy', matchedEvidenceId: 'E077', sourceReference: other.url,
      status: 'UNSUPPORTED', evidenceSummary: blocked.previousBlockerFinding, supportScope: 'partial',
      checkReason: 'key_fact', risk: 'red', recommendedAction: '查当地方案' } };
  const rerouted = regionalRecheck(blocked, [body], ledger, originals, prior);
  assert.deepEqual(rerouted?.matchedEvidenceIds, ['E042']);
  assert.equal(rerouted?.previousBlockerFinding, blocked.previousBlockerFinding);
  assert.equal(regionalRecheck(blocked, [body], ledger, originals), undefined);
  assert.equal(regionalRecheck(blocked, [body], ledger, originals, { ...prior, knownProofs: [{ quote: local.text }] }), undefined);
  assert.equal(linked.bodyQuote, undefined);
  assert.equal(linked.claimId, 'C001');
  const rival = { ...body, articleQuote: text.replace('青石市', '滨海市'), claimId: 'C003' };
  assert.deepEqual(linkedTitleLedger(title, [title,body,rival], ledger, originals), title);
  const unrelated = { ...title, articleQuote: '雨伞押金80元', claimText: '雨伞押金80元' };
  assert.deepEqual(linkedTitleLedger(unrelated, [unrelated,body], ledger, originals), unrelated);
  assert.deepEqual(linkedTitleLedger(title, [title], ledger, originals), title);
});

test('a title can recover its own requested source from an exact linked body finding, never a neighbouring case or verdict', () => {
  const text = '图书馆读者第一次借阅时需要重新设置密码，忘带证件的读者可到前台登记。';
  const original = source(text, 'library');
  const ledger = ledgerEntries(ledgerFor(original));
  const title = { articleQuote: '首次借阅，怎样重新设置密码', claimText: '读者第一次借阅需要重新设置密码', bodyQuote: text,
    location: 'title' as const, requireTitleSupport: true as const, claimId: 'C001', matchedEvidenceIds: [], candidateEvidenceIds: ['E042'], ledgerMatches: [] };
  const body = { articleQuote: text, claimText: text, location: 'body' as const, claimId: 'C002',
    matchedEvidenceIds: ['E042'], ledgerMatches: [{ ledgerId: 'E042', anchor: text }] };
  const link = (t: typeof title, b: typeof body, originals = [original]) => linkedTitleLedger(t, [t,b], ledger, originals);
  assert.deepEqual(link(title,body).matchedEvidenceIds, ['E042']);
  assert.deepEqual(link(title,{...body, articleQuote: '读者先登记。'}), title);
  assert.deepEqual(link(title,{...body, ledgerMatches: [{...body.ledgerMatches[0]!, ...{ caseKey: 'A' }}]}), title);
  assert.deepEqual(link({...title,candidateEvidenceIds:['E099']},body).matchedEvidenceIds, []);
  assert.deepEqual(link({...title,claimText:'图书馆涨价了',articleQuote:'借阅要涨价？'},body).matchedEvidenceIds, []);
  assert.deepEqual(link(title,body,[{...original,text:'相同网址，报道已更换。'}]),title);
  const second = source(text, 'second');
  const rows = [...ledger, { ...ledger[0]!, ledgerId: 'E077', url: second.url }];
  const two = { ...body, matchedEvidenceIds: ['E042', 'E077'] };
  const both = { ...title, candidateEvidenceIds: two.matchedEvidenceIds };
  const replay = (t: typeof title, b: typeof body, originals = [original, second]) =>
    linkedTitleLedger(t, [t, b], rows, originals);
  assert.deepEqual(replay(both, two).matchedEvidenceIds, ['E042', 'E077']);
  assert.deepEqual(replay(both, two, [second]).matchedEvidenceIds, ['E077']);
  assert.deepEqual(replay(title, two).matchedEvidenceIds, ['E042']);
  assert.deepEqual(replay(both, body).matchedEvidenceIds, ['E042']);
  assert.deepEqual(replay(both, { ...two, articleQuote: '隔壁分馆也在登记。' }), both);
  assert.deepEqual(replay(both, { ...two, ledgerMatches: body.ledgerMatches.map(m => ({ ...m, caseKey: 'B' })) }), both);
  assert.equal(replay(both, two).claimText, title.claimText);
  assert.equal(replay(both, two).requireTitleSupport, true);
});

test('a quoted subject in a shortened headline can locate a split body detail in the same original, not borrow its verdict', () => {
  const detail = '市内慢行桥最近一年已经维修过三次，夜间照明仍有时会熄灭。';
  const original = source('城市更新正在推进。' + detail, 'city');
  const ledger = ledgerEntries(ledgerFor(original)).map(row => ({ ...row, claim_text: '市区道路改造情况' }));
  const sentence = detail.replace('慢行桥', '“慢行桥”');
  const title = { articleQuote: '慢行桥修了再修，灯怎么还不亮', claimText: '慢行桥多次维修', bodyQuote: sentence,
    location: 'title' as const, requireTitleSupport: true as const, claimId: 'C001', matchedEvidenceIds: [], ledgerMatches: [] };
  const body = { articleQuote: sentence, claimText: sentence, location: 'body' as const, claimId: 'C002',
    matchedEvidenceIds: ['E042'], ledgerMatches: [{ ledgerId: 'E042', anchor: '慢行桥' }] };
  const probe = (t = title, b = body, receipts = [original]) => linkedTitleLedger(t, [t, b], ledger, receipts);
  assert.deepEqual(probe().matchedEvidenceIds, ['E042']);
  assert.equal(probe().requireTitleSupport, true);
  assert.deepEqual(probe(title, body, []), title);
  assert.deepEqual(probe(title, { ...body, articleQuote: '另一座“慢行桥”尚在建设中。' }), title);
  assert.deepEqual(probe({ ...title, articleQuote: '南码头修了再修，灯怎么还不亮' }).matchedEvidenceIds, []);
  assert.deepEqual(probe({ ...title, claimText: '夜间修路' }).matchedEvidenceIds, []);
  assert.deepEqual(probe({ ...title, articleQuote: '慢行桥被拆除', claimText: '慢行桥被拆除' }).matchedEvidenceIds, []);
  assert.deepEqual(probe({ ...title, articleQuote: '慢行桥被拆除', claimText: '慢行桥被拆除', ...{ suggestedQuery: detail } }).matchedEvidenceIds, []);
  assert.deepEqual(probe(Object.assign({}, title, { candidateEvidenceIds: ['E088'] })).matchedEvidenceIds, []);
  assert.deepEqual(probe(Object.assign({}, title, { previousBlockerFinding: '主体不明' })).matchedEvidenceIds, []);
});

test('a split amount still locates the bound original when the headline paraphrases the action', () => {
  const quote = '社区开设松风班，每学期核定材料费120元，全部留给学员购买工具。';
  const original = source(quote, 'workshop');
  const ledger = ledgerEntries(ledgerFor(original)).map(row => ({ ...row, claim_text: '街道社区活动' }));
  const bodyQuote = quote.replace('松风班', '“松风班”');
  const title = { articleQuote: '松风班收费了，钱花到哪儿', claimText: '松风班收费了', bodyQuote,
    suggestedQuery: '社区开设松风班，每学期核定材料费120元', location: 'title' as const, requireTitleSupport: true as const,
    claimId: 'C001', matchedEvidenceIds: [], ledgerMatches: [] };
  const body = { articleQuote: bodyQuote, claimText: bodyQuote, location: 'body' as const, claimId: 'C002',
    matchedEvidenceIds: ['E042'], ledgerMatches: [{ ledgerId: 'E042', anchor: '120元' }] };
  const probe = (t = title, b = body) => linkedTitleLedger(t, [t, b], ledger, [original]);
  assert.deepEqual(probe().matchedEvidenceIds, ['E042']);
  assert.deepEqual(probe({ ...title, suggestedQuery: '其他社区开设松风班，每学期核定材料费210元' }).matchedEvidenceIds, []);
  assert.deepEqual(probe(title, { ...body, ledgerMatches: [{...body.ledgerMatches[0]!, ...{caseKey: 'A'}}] }).matchedEvidenceIds, []);
});

test('a split source quotation can locate the original for a headline without inheriting a weaker body verdict', () => {
  const anchor = '逾期可交付20元或暂停借阅';
  const original = source('图书馆公告规定，' + anchor + '。', 'rules');
  const ledger = ledgerEntries(ledgerFor(original));
  const bodyQuote = '公告写明“' + anchor + '”。';
  const articleQuote = '交了钱也被停借，读者该怎么办';
  const title = { location: 'title' as const, claimId: 'C001', articleQuote, claimText: articleQuote, bodyQuote,
    requireTitleSupport: true as const, matchedEvidenceIds: [], ledgerMatches: [] };
  const body = { location: 'body' as const, articleQuote: bodyQuote, claimText: anchor, claimId: 'C002',
    matchedEvidenceIds: ['E042'], ledgerMatches: [{ ledgerId: 'E042', anchor }] };
  const raw = { ...title, claimText: '公告写明“' + anchor + '”。', suggestedQuery: '逾期办法' };
  const lookup = (linked = body, originals = [original], entries = ledger, extraction = [raw]) =>
    linkedTitleLedger(title, [title, linked], entries, originals, [], extraction);
  const found = lookup();
  assert.deepEqual(found.matchedEvidenceIds, ['E042']);
  assert.equal(found.claimText, articleQuote);
  assert.equal(found.requireTitleSupport, true);
  assert.equal(lookup(body, []), title);
  assert.equal(lookup(body, [original], ledger, []), title);
  assert.equal(lookup({ ...body, articleQuote: '不同原句' }), title);
  assert.equal(lookup({ ...body, ledgerMatches: [{ ledgerId: 'E042', anchor: '别的选项' }] }), title);
  assert.equal(lookup(body, [original], [...ledger, { ...ledger[0]!, ledgerId: 'E077' }]), title);
});

test('a split title can retrieve a unique original for its own linked sentence, including on recheck', () => {
  const action = '东桥图书馆取消临时预约后，仍有读者在门前排队等候入馆。';
  const original = source('东桥图书馆恢复夜间开放。' + action, 'investigation');
  const context = source('东桥图书馆恢复夜间开放。西区图书馆接受团体预约。', 'notice');
  const rows = [...ledgerEntries(ledgerFor(original)), { ...ledgerEntries(ledgerFor(context))[0]!, ledgerId: 'E077' }];
  const title = { articleQuote: '东桥图书馆恢复夜间开放，取消预约仍要排队', bodyQuote: '报道还说，' + action,
    claimText: '东桥图书馆恢复夜间开放后取消预约但读者仍在排队', claimId: 'C002', location: 'title' as const,
    requireTitleSupport: true as const, matchedEvidenceIds: ['E077'], ledgerMatches: [{ ledgerId: 'E077', anchor: '东桥图书馆' }] };
  const sibling = { ...title, claimId: 'C001', bodyQuote: '东桥图书馆恢复夜间开放。', claimText: '东桥图书馆恢复夜间开放',
    matchedEvidenceIds: ['E042'], ledgerMatches: [{ ledgerId: 'E042', anchor: '东桥图书馆' }] };
  const originals = [original, context];
  const link = (c: typeof title & { previousBlockerFinding?: string }, evidence = rows, receipts = originals) =>
    linkedTitleLedger(c, [sibling, c], evidence, receipts).matchedEvidenceIds;
  assert.deepEqual(link(title), ['E077', 'E042']);
  assert.deepEqual(link({ ...title, previousBlockerFinding: '未能确认排队' }), ['E077', 'E042']);
  // During recheck the carried claim and the new paraphrase are prepared
  // together. A newly linked receipt on the first must not depend on order.
  const sameSentence = { ...title, claimId: 'C003', claimText: '东桥图书馆恢复夜间开放后取消预约仍要排队',
    matchedEvidenceIds: [], ledgerMatches: [] };
  for (const batch of [[title, sameSentence], [sameSentence, title]]) {
    assert.deepEqual(linkedTitleLedger(sameSentence, batch, rows, originals).matchedEvidenceIds, ['E042', 'E077']);
  }
  assert.deepEqual(link(title, rows, [context]), ['E077']);
  assert.deepEqual(link({ ...title, bodyQuote: '另一家图书馆也恢复了夜间开放。' }), ['E077']);
  assert.deepEqual(link({ ...title, claimText: '共同发布了新书目录' }), ['E077']);
  const copy = source(original.text, 'copy');
  assert.deepEqual(link(title, [...rows, { ...rows[0]!, url: copy.url, ledgerId: 'E083' }], [...originals, copy]), ['E077']);
});

test('a shared headline sentence can locate two independently qualified sources but cannot rewrite a wrong citation', () => {
  const bodyQuote = '市图书馆共登记120人，其中45人在东区分馆。';
  const first = ledgerEntries(ledgerFor(source(bodyQuote, 'earlier')))[0]!;
  const second = { ...first, ledgerId: 'E077', source_quote: '东区分馆登记45人。', claim_text: '东区分馆登记45人。', url: 'https://example.org/other' };
  const claim = { articleQuote: bodyQuote, bodyQuote, claimText: bodyQuote, claimId: 'C001', location: 'title' as const,
    requireTitleSupport: true as const, matchedEvidenceIds: ['E077'], ledgerMatches: [{ ledgerId: 'E077', anchor: '东区' }] };
  const sibling = { ...claim, claimId: 'C002', matchedEvidenceIds: ['E042'], ledgerMatches: [{ ledgerId: 'E042', anchor: bodyQuote }] };
  const locate = (other: typeof sibling) => linkedTitleLedger(claim, [claim, other], [first, second], []).matchedEvidenceIds;
  assert.deepEqual(locate(sibling), ['E077', 'E042']);
  const { requireTitleSupport: _title, bodyQuote: _linked, ...detail } = sibling;
  const body = { ...detail, location: 'body' as const };
  const fromBody = (text: string) => linkedTitleLedger(claim, [claim, { ...body, articleQuote: text }], [first, second], []).matchedEvidenceIds;
  assert.deepEqual(fromBody(bodyQuote), ['E077', 'E042']);
  assert.deepEqual(fromBody('另一家图书馆也登记了120人。'), ['E077']);
  const empty = { ...claim, matchedEvidenceIds: [], ledgerMatches: [] };
  assert.deepEqual(linkedTitleLedger(empty, [empty, sibling], [first, second], []).matchedEvidenceIds, ['E042']);
  assert.deepEqual(linkedTitleLedger(empty, [empty, sibling], [{ ...first, claim_text: '篮球场照明', source_quote: '照明升级。' }], []).matchedEvidenceIds, []);
  assert.deepEqual(locate({ ...sibling, bodyQuote: '另一分馆收到预约图书。' }), ['E077']);
  assert.deepEqual(locate({ ...sibling, articleQuote: '另一条标题' }), ['E077']);
  const group: Group = { claimId: 'C001', articleQuote: bodyQuote, bodyQuote, claimText: bodyQuote,
    titleClaim: true, route: 'ledger', searchLimitations: [],
    evidence: [first, second].map(row => ({ ...row, claimId: 'C001', id: row.ledgerId })) };
  const mismatch = { claimId: 'C001', status: 'SUPPORTED' as const, evidenceIds: ['E077'], important: true,
    titleEvidence: { evidenceId: 'E077', sourceQuote: bodyQuote }, summary: '分馆收到新书。', action: '无需修改。' };
  assert.ok(judgmentNeedsReview(group, mismatch));
  assert.equal(pairVerdicts([group], [mismatch])[0]!.verdict.status, 'UNSUPPORTED');
  assert.equal(mismatch.titleEvidence.evidenceId, 'E077');
  const corrected = { ...mismatch, evidenceIds: ['E042'], titleEvidence: { evidenceId: 'E042', sourceQuote: bodyQuote } };
  assert.equal(judgmentNeedsReview(group, corrected), false);
  assert.equal(pairVerdicts([group], [corrected])[0]!.verdict.status, 'SUPPORTED');
});

test('only one redundant brace between judgment rows can be removed, never quotes, ids, or missing syntax', () => {
  const first = { claimId: 'C002', summary: '“}}, {” 引号"及转义符\\', evidenceIds: ['E042'],
    titleEvidence: { sourceQuote: '原句}，{', evidenceId: 'E042' } };
  const second = { claimId: 'C005', evidenceIds: [] };
  const valid = JSON.stringify({ judgments: [first, second] });
  const extra = valid.replace('},{"claimId"', '}},{"claimId"');
  assert.deepEqual(recoverFactJudgmentJson(extra), { judgments: [first, second] });
  for (const invalid of [valid, valid.slice(0, -1), extra + '解释', extra.slice(0, -1), extra.replace('}}},', '}}}},'),
    '{"other":[{}},{}]}', '{"judgments":[{"nested":[{}},{}]}]}', '{"judgments":[{}},{}],"judgments":[]}']) {
    assert.equal(recoverFactJudgmentJson(invalid), undefined);
  }
});

test('unlisted units only locate the exact numeric sentence in the original, never a substring or summary', () => {
  const article = '市图书馆春季增补盲文图书120册。';
  const using = (text: string) => verifyLedgerCandidates(article, article, ['E042'],
    ledgerEntries(ledgerFor(source(text, 'library'))).map(row => ({ ...row, claim_text: article })));
  assert.equal(using(article)[0]?.ledgerId, 'E042');
  for (const other of ['并非' + article, article.replace('120', '102'), article.replace('册', '箱'), article.replace('盲文', '医学')])
    assert.deepEqual(using(other), []);
});

test('same-version recheck retains overlooked amounts, revalidates E042 and clears the carry on resolution', async t => {
  const projectId = 'library-recheck';
  const workspacePath = mkdtempSync(join(tmpdir(), 'wa-fact-recheck-'));
  const storage = openWorkspaceStorage({ workspacePath });
  t.after(() => { storage.close(); rmSync(workspacePath, { recursive: true, force: true }); });
  const actor = { kind: 'user', id: 'offline' } as const;
  const articleQuote = '市图书馆上月采购图书120册，其中45册送往东区分馆。';
  const other = '馆方本月开放了3间新阅览室。';
  const ledger = source(articleQuote + other, 'library');
  storage.createProject({ operationId: 'new-project', projectId, name: projectId, actor, mode: 'quick' });
  const commit = (kind: 'body' | 'evidence', content: string) => {
    const result = storage.commitArtifactVersion({ projectId, operationId: 'seed-' + kind,
      expectedProjectRevision: storage.inspectProject(projectId)!.revision, kind, logicalKey: 'main', content,
      reason: 'test', actor, baseVersionId: null });
    assert.ok(result.ok);
    return storage.getArtifactVersion(result.result.versionId)!;
  };
  const body = commit('body', '# 读者来信\n\n' + articleQuote + '\n\n' + other);
  const evidence = commit('evidence', ledgerFor(ledger));
  storage.createSession({ projectId, sessionId: 'session', purpose: 'test' });
  let round = 0;
  const calls: string[] = [];
  class Provider extends ModelProviderBase {
    constructor() { super('local', 'test', { protocol: 'mock', streaming: 'supported', tools: 'supported', usage: 'unknown' }); }
    protected async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      const input = JSON.parse(request.messages[1]!.content);
      calls.push(input.factPhase);
      const quote = round === 1 ? articleQuote : other;
      let delta: string;
      if (input.factPhase === 'extract') {
        delta = JSON.stringify({ claims: [{ claimText: quote, articleQuote: quote, location: 'body',
          matchedEvidenceIds: ['E042'], suggestedQuery: '图书馆 采购 东区' }] });
      } else {
        assert.deepEqual(input.claims.map((g: Group) => g.articleQuote), round === 1 ? [articleQuote] : [articleQuote, other]);
        const judgments = input.claims.map((g: Group) => {
          assert.equal(g.previousBlockerFinding, undefined);
          assert.ok(g.evidence.some(e => e.id === 'E042'));
          return { claimId: g.claimId, status: round === 1 ? 'UNSUPPORTED' : 'SUPPORTED',
            summary: '测试原文回执。', action: '核对数字。', important: false, evidenceIds: ['S1'] };
        });
        const raw = JSON.stringify({ judgments }).replace('},{"claimId"', '}},{"claimId"');
        delta = round === 2 ? '```json\n' + raw + '\n```' : raw;
      }
      yield { type: 'text_delta', delta };
      yield { type: 'completed', finishReason: 'stop' };
    }
  }
  const service = new WritingApplicationService({ storage, provider: new Provider() });
  const run = async () => {
    const result = await service.runFactCheck({ projectId, sessionId: 'session', operationId: 'round-' + (++round),
      model: 'offline', parameters: {},
      expectedProjectRevision: storage.inspectProject(projectId)!.revision });
    assert.ok(result.ok, JSON.stringify(storage.listRunEvents(result.runId).slice(-2)));
    return storage.getFactCheckStatus(projectId).assessment!;
  };
  assert.equal((await run()).payload.claims[0]?.status, 'UNSUPPORTED');
  const binding = { body, evidence, titleVersionId: storage.inspectProject(projectId)!.currentTitleVersionId };
  const pending = (b = binding) => factFollowUps(storage, projectId, 'next-run', b).incomplete;
  assert.deepEqual(pending().map(c => c.matchedEvidenceIds), [['E042']]);
  assert.deepEqual(pending({ ...binding, body: { ...body, content: other } }), []);
  assert.deepEqual(pending({ ...binding, evidence: { ...evidence, id: 'changed' } }), []);
  const next = await run();
  assert.equal(next.payload.claims[0]?.articleQuote, articleQuote);
  assert.equal(next.payload.claims[0]?.matchedEvidenceId, 'E042');
  assert.equal(next.payload.claims[0]?.status, 'SUPPORTED');
  assert.deepEqual(pending(), []);
  assert.deepEqual(calls, ['extract', 'verify', 'extract', 'verify']);
  const saved = service.exportPublication({ operationId: 'formal-library-export', projectId,
    expectedProjectRevision: storage.inspectProject(projectId)!.revision, bodyVersionId: body.id,
    factSnapshotId: next.snapshotId, format: 'txt', actor });
  assert.ok(saved.ok, JSON.stringify(saved));
  assert.equal(saved.result.mode, 'publication');
  const text = readFileSync(join(workspacePath, saved.result.relativePath), 'utf8');
  assert.ok(text.includes(articleQuote) && text.includes(other));
});

test('a valid title quote can request correction of either id on ledger and external checks', () => {
  const text = '东区分馆当天收到45册图书。', other = '东区分馆本周继续开放。';
  const base = { articleQuote: text, claimId: 'C001', claimText: text, titleClaim: true as const, searchLimitations: [] };
  for (const route of ['ledger', 'external'] as const) {
    const [yes, no] = route === 'ledger' ? ['E042', 'E077'] as const : ['C001.1', 'C001.2'] as const;
    const group: Group = { ...base, route, evidence: [yes, no].map(id => {
      const original = source(id === yes ? text : other, id);
      const item = { id, claimId: base.claimId };
      return route === 'ledger' ? { ...ledgerEntries(ledgerFor(original))[0]!, ...item, ledgerId: id } :
        { ...item, ...original, start: 0, callId: original.sourceCallId };
    }) };
    for (const proof of [yes, no]) for (const listed of [yes, no]) {
      const row = { claimId: 'C001', status: 'SUPPORTED' as const, evidenceIds: [listed], important: true,
        titleEvidence: { evidenceId: proof, sourceQuote: text }, summary: '借阅数字。', action: '无。' };
      const valid = proof === yes && listed === yes;
      assert.equal(judgmentNeedsReview(group, row), !valid, [route, listed, proof].join('/'));
      assert.equal(pairVerdicts([group], [row])[0]!.verdict.status, valid ? 'SUPPORTED' : 'UNSUPPORTED');
      assert.equal(judgmentNeedsReview(group, { ...row, titleEvidence: { evidenceId: proof, sourceQuote: '别的事实' } }), false);
    }
  }
});

test('a response to a request is not proof of an incoming communication', () => {
  const check = (claim: string, original: string) => {
    const group: Group = { claimId: 'C007', titleClaim: true, route: 'ledger', searchLimitations: [],
      articleQuote: claim, claimText: claim,
      evidence: [{ ...ledgerEntries(ledgerFor(source(original, 'notice')))[0]!, id: 'E042', claimId: 'C007' }] };
    const verdict = { claimId: 'C007', status: 'SUPPORTED' as const, important: true, evidenceIds: ['E042'],
      titleEvidence: { evidenceId: 'E042', sourceQuote: original }, summary: '站长说的。', action: '无需修改。' };
    return pairVerdicts([group], [verdict])[0]!.verdict.status;
  };
  const account = '站长谈到志愿者：“打个电话就来。”';
  const claim = '暴雨后，站长为什么只等来志愿者的电话';
  assert.equal(check(claim, account), 'UNSUPPORTED');
  assert.equal(check('她收到了维修员的短信', '客户发一条短信就有人上门。'), 'UNSUPPORTED');
  assert.equal(check('打个电话就来，志愿者怎么做到的', account), 'SUPPORTED');
  assert.equal(check(claim, account + '那天站长只接到志愿者的电话。'), 'SUPPORTED');
});

test('a search separator after a closed sentence is not part of an ordered title quotation', () => {
  const first = '周老师说：“我们班没有调课。”';
  const next = '隔壁班周二改上体育。';
  const check = (original: string, sourceQuote: string[]) => {
    const group: Group = { claimId: 'C007', titleClaim: true, route: 'ledger', searchLimitations: [],
      articleQuote: '周老师的班没调课，隔壁班改上体育', claimText: '周老师的班没调课，隔壁班改上体育',
      evidence: [{ ...ledgerEntries(ledgerFor(source(original, 'notice')))[0]!, id: 'E042', claimId: 'C007' }] };
    const verdict = { claimId: 'C007', status: 'SUPPORTED' as const, important: true, evidenceIds: ['E042'],
      titleEvidence: { evidenceId: 'E042', sourceQuote }, summary: '两班分别有记录。', action: '无需修改。' };
    return { retry: judgmentNeedsReview(group, verdict), result: pairVerdicts([group], [verdict])[0]!.verdict };
  };
  const original = first + '...' + next;
  const valid = check(original, [first, next]);
  assert.equal(valid.retry, false);
  assert.equal(valid.result.status, 'SUPPORTED');
  assert.deepEqual(valid.result.titleEvidence?.sourceQuote, [first, next]);
  for (const parts of [[next, first], [first.slice(5), next], [first, next.replace('二', '三')], [first + next]]) {
    assert.equal(check(original, parts).result.status, 'UNSUPPORTED');
  }
  const unfinished = '周老师说我们班';
  assert.equal(check(unfinished + '...' + next, [unfinished, next]).result.status, 'UNSUPPORTED');
  assert.equal(check('有人误称，' + original, [first, next]).result.status, 'UNSUPPORTED');
});

test('a verbatim first sentence cannot authorize a corrupted title continuation', () => {
  const first = '东区分馆当天收到45册图书。';
  const text = first + '其中有两册外文书。';
  const row = source(text, 'E042');
  const group: Group = { articleQuote: '东区图书到馆，含外文书', claimId: 'C001', claimText: text, titleClaim: true,
    searchLimitations: [], route: 'ledger', evidence: [{ ...ledgerEntries(ledgerFor(row))[0]!, id: 'E042', claimId: 'C001', ledgerId: 'E042' }] };
  const bad = { claimId: group.claimId, status: 'SUPPORTED' as const, evidenceIds: ['E042'], important: true,
    titleEvidence: { evidenceId: 'E042', sourceQuote: first + '其中有两册外文刊。' }, summary: '来自清单。', action: '无。' };
  assert.equal(judgmentNeedsReview(group, bad), true);
  assert.equal(judgmentNeedsReview(group, bad, false), false, 'replay old receipts using the previous binding rule');
  assert.equal(pairVerdicts([group], [bad])[0]!.verdict.status, 'UNSUPPORTED');
  assert.equal(judgmentNeedsReview(group, { ...bad, status: 'CONTRADICTED' }), false);
  const corrected = { ...bad, titleEvidence: { evidenceId: 'E042', sourceQuote: text } };
  assert.equal(judgmentNeedsReview(group, corrected), false);
  assert.equal(pairVerdicts([group], [corrected])[0]!.verdict.status, 'SUPPORTED');
});

test('an unfamiliar counter can locate an exact sentence even if the label omits a period or a modifier', () => {
  const article = '市图书馆春季增补盲文图书120册。';
  const locate = (label: string, quote = article) => verifyLedgerCandidates(article, label, ['E042'],
    ledgerEntries(ledgerFor(source(quote, 'library'))));
  assert.equal(locate(article.slice(0, -1))[0]?.ledgerId, 'E042');
  assert.equal(locate('市图书馆增补盲文图书120册')[0]?.ledgerId, 'E042');
  for (const wrong of ['市图书馆增补盲文图书102册', '市图书馆增补盲文图书120箱', '市图书馆增补医学图书120册',
    '市图书馆未增补盲文图书120册', '市图书馆增补盲文图书20册', '120册']) assert.deepEqual(locate(wrong), []);
  const next = '“无障碍书箱”新增有声书85盒。';
  const row = ledgerEntries(ledgerFor(source(article + next, 'more')));
  assert.equal(verifyLedgerCandidates(next, next.slice(0, -1), ['E042'], row)[0]?.ledgerId, 'E042');
});

test('status dates use the event clause, not an adjacent date, a report day, a retraction or a range', () => {
  const state = (day: string) => day + '，市图书馆已配送预约图书。';
  const notice = (day: string) => '市文化局' + day + '晚间通报，市图书馆已配送预约图书。';
  for (const [later, earlier] of [['12月1日', '11月30日'], ['2026年1月2日', '2025年12月31日'],
    ['2024年3月1日', '2024年2月29日']] as const) {
    assert.deepEqual(reportedStatusDates(state(later), notice(earlier)), { asOf: later, notice: earlier });
  }
  const earlier = notice('3月16日');
  const later = state('3月17日');
  assert.deepEqual(reportedStatusDates('针对3月12日的预约，' + later, '针对3月12日的预约，' + earlier),
    { asOf: '3月17日', notice: '3月16日' });
  for (const text of [earlier + '次日因暴雨取消并全部撤回。', earlier + '随后宣布终止配送。', notice('2月31日'),
    notice('2025年2月29日'), notice('3月17日'), earlier.replace('已配送', '已计划配送'), earlier + notice('3月15日')]) {
    assert.equal(reportedStatusDates(later, text), undefined, text);
  }
  for (const text of ['3月17日，市文化局通报已配送预约图书。', '市文化局于3月17日发布公告称已配送预约图书。',
    '3月16日至3月17日，市图书馆已配送预约图书。', '3月17日，市图书馆已首次配送预约图书。']) {
    assert.equal(reportedStatusDates(text, earlier), undefined, text);
  }
  assert.equal(reportedStatusDates(state('1月2日'), notice('12月31日')), undefined);
});

test('only a proposed date correction warrants a second judgment, not numbers with dated context', () => {
  const g: Group = { route: 'ledger', claimId: 'C001', articleQuote: '2026年3月17日，图书馆已配送图书500册。',
    claimText: '图书馆已配送500册。', evidence: [], searchLimitations: [],
    recheck: { evidenceId: 'C001.1', articleQuote: '图书馆已配送', statusDates: { asOf: '2026年3月17日', notice: '2026年3月16日' } } };
  const shouldRecheck = (action: string, summary = '通报指出已配送。') => judgmentNeedsReview(g, {
    claimId: g.claimId, status: 'CONTRADICTED', important: true, evidenceIds: ['C001.1'], summary, action,
  });
  assert.equal(shouldRecheck('将“3月17日”改为“3月16日”。'), true);
  assert.equal(shouldRecheck('把3月17号订正为2026年3月16号。'), true);
  assert.equal(shouldRecheck('建议核实。', '原句写3月17日，通报是3月16日，日期不符。'), true);
  assert.equal(shouldRecheck('将500册改为120册。', '2026年3月16日通报确认截至2026年3月17日已配送，但数量为120册而非500册。'), false);
  assert.equal(shouldRecheck('将500册改成120册。', '3月16日通报，3月17日的数字有误。'), false);
  assert.equal(shouldRecheck('将3月17日改为2025年3月16日。'), false);
});

test('a date can be restored from the same original, never another actor or a later cancellation', () => {
  const statement = '已向北部三家分馆配送全部预约图书。';
  const quote = '3月17日，甲市图书馆已向北部三家分馆配送全部预约图书';
  const prepared = { claimId: 'C004', claimText: quote, articleQuote: quote + '。', location: 'body' as const, matchedEvidenceIds: ['E042'] };
  const first = source(statement, 'original');
  const ledger = ledgerEntries(ledgerFor(first));
  const original = source('甲市图书馆3月16日晚间通报，' + statement, 'original');
  assert.equal(datedStatusPassage(prepared, quote, ledger, [original])?.passage.text, original.text);
  const other = source('乙市图书馆3月16日晚间通报，' + statement, 'different');
  assert.equal(datedStatusPassage(prepared, quote, ledger, [first, other]), undefined);
  const withdrawn = source(original.text + '次日因暴雨已取消并全部撤回。', 'withdrawn');
  assert.equal(datedStatusPassage(prepared, quote, ledger, [first, withdrawn]), undefined);
});

test('legacy unresolved locators include the rest of the cited title only in the original unique sentence', () => {
  const partial = '市报《车站去哪了？';
  const full = partial+'记者走访东区》称，站点已经搬迁。';
  assert.equal(completeCitationLocator('周二开会。'+full+'下一次听证另行安排。', partial), full);
  assert.equal(completeCitationLocator(full+full, partial), partial);
  assert.equal(completeCitationLocator(partial+'\n记者走访东区》称，站点已经搬迁。', partial), partial);
  assert.equal(completeCitationLocator(partial+'尚未查明。', partial), partial);
});

test('a new byline resolves a wrongly targeted search only alongside the original interview', () => {
  const line = '记者宋晓走访市图书馆时，徐女士说她每周都来借书。';
  const quote = '徐女士说她每周都来借书。';
  const point = '摘录无法确认记者姓名为宋晓。';
  const credit = '本报讯（记者宋晓）';
  const gap = '记者宋晓走访市图书馆时';
  assert.equal(gapStatement(gap, point), gap);
  assert.equal(gapStatement(gap, '缺少证据证明采访发生在当天。'), gap);
  assert.equal(gapStatement(gap, '记者未到场。'), '记者未到场。');
  const priorReview = { originalQuotes: [quote], gapTarget: point };
  const b: FactBlocker = { prepared: undefined, snapshotId: 's', knownProofs: [{quote}], priorReview,
    claim: { articleQuote: line, claimText: line, claimId: 'C007', location: 'body', claimType: 'other',
      status: 'CONTRADICTED', risk: 'red', supportScope: 'partial', matchedEvidenceId: null, sourceReference: null,
      evidenceSummary: point, recommendedAction: '核对作者',
      externalGap: { articleQuote: gap, point, status: 'CONTRADICTED', verificationRecordIds: [], summary: point } } };
  const group: Group = { articleQuote: line, claimText: line, claimId: 'C001', route: 'external',
    evidence: [{ ...source(credit + quote, 'paper'), claimId: 'C001', start: 0, id: 'C001.1', callId: 'call-paper' }], searchLimitations: [] };
  assert.ok(correctedReviewContext(b, group, credit, line));
  assert.ok(!correctedReviewContext(b, group, '本报讯（记者张明）', line));
  assert.ok(!correctedReviewContext(b, { ...group, evidence: [] }, credit, line));
  assert.ok(!correctedReviewContext({ ...b, priorReview: { ...priorReview, gapTarget: gap } }, group, credit, line));
  assert.ok(!correctedReviewContext({ ...b, priorReview: { ...priorReview, originalQuotes: [credit + quote] } }, group, credit, line));
  assert.ok(!correctedReviewContext({ ...b, priorReview: { ...priorReview, originalQuotes: ['其他采访。'] } }, group, credit, line));
});

test('a prior sequencing error needs a new manuscript context, a specific explanation and proof of the event', () => {
  const event = '老桥封闭施工';
  const request = '先问哪些公交线路需要绕行';
  const title = event + '之后，' + request;
  const fact = '5月3日，老桥封闭施工。';
  const tip = '要先问清楚公交线路的变化。';
  const body = fact + '\n\n' + tip;
  const point = '是否已经先行询问公交线路如何绕行。';
  const explanation = '施工有公告佐证，询问公交线路是作者对乘客的建议。';
  const priorReview = { originalQuotes: [fact] };
  const b: FactBlocker = { prepared: undefined, snapshotId: 's', knownProofs: [{quote: fact}], priorReview,
    claim: { articleQuote: title, claimText: title, bodyQuote: fact, claimId: 'C001', location: 'title', claimType: 'other',
      status: 'UNSUPPORTED', risk: 'red', supportScope: 'partial', matchedEvidenceId: 'E042', sourceReference: null,
      evidenceSummary: point, recommendedAction: '确认进展',
      externalGap: { articleQuote: request, point, status: 'UNSUPPORTED', verificationRecordIds: [], summary: point } } };
  const group: Group = { articleQuote: title, bodyQuote: fact, adviceContext: tip, claimText: title, claimId: 'C001',
    titleClaim: true, route: 'external', searchLimitations: [],
    evidence: [{ ...source(fact, 'bridge'), claimId: 'C001', start: 0, id: 'C001.1', callId: 'call-bridge' }] };
  assert.ok(correctedReviewContext(b, group, fact, body, explanation));
  assert.ok(!correctedReviewContext(b, group, fact, body, '老桥封闭施工有据。'));
  assert.ok(!correctedReviewContext(b, group, fact, fact, explanation));
  assert.ok(!correctedReviewContext(b, group, fact, body + tip, explanation));
  assert.ok(!correctedReviewContext(b, { ...group, evidence: [] }, fact, body, explanation));
  assert.ok(!correctedReviewContext({ ...b, priorReview: { ...priorReview, adviceContext: tip } }, group, fact, body, explanation));
  const gap = b.claim.externalGap!;
  for (const changed of [{ point: '是否已经封闭老桥' }, { articleQuote: event }, { status: 'CONTRADICTED' as const }]) {
    assert.ok(!correctedReviewContext({ ...b, claim: { ...b.claim, externalGap: { ...gap, ...changed } } },
      group, fact, body, explanation));
  }
  for (const tail of ['先问了哪些公交线路需要绕行', '已先问哪些公交线路需要绕行',
    '交管部门要求先问哪些公交线路需要绕行', '先问哪些公交线路需要绕行再修路', '先问哪3条公交线路需要绕行']) {
    assert.equal(titleAdviceContext(event + '之后，' + tail, body), undefined);
  }
});

test('only a newly supplied explicit suggestion can disambiguate a script in a headline', () => {
  const title = '孩子换班后，先问“午休怎么过”';
  const tip = '我建议先问“午休怎么过”。';
  const fact = '班主任回忆，换班后很多学生不习惯新教室。';
  const body = fact + '\n\n' + tip;
  assert.equal(titleAdviceContext(title, body), tip);
  assert.equal(titleAdviceContext(title + '提高了成绩', body), undefined);
  assert.equal(titleAdviceContext('校长说“午休怎么过”', body), undefined);
  assert.equal(titleAdviceContext(title, fact), undefined);
  assert.equal(titleAdviceContext(title, tip + '\n' + tip), undefined);
  const point = '缺少证据证明家长问过“午休怎么过”。';
  const priorReview = { originalQuotes: [fact] };
  const b: FactBlocker = { prepared: undefined, snapshotId: 's', knownProofs: [{quote: fact}], priorReview,
    claim: { articleQuote: title, claimText: fact, bodyQuote: fact, claimId: 'C003', location: 'title', claimType: 'other',
      status: 'UNSUPPORTED', risk: 'red', supportScope: 'partial', matchedEvidenceId: 'E042', sourceReference: null,
      evidenceSummary: point, recommendedAction: '确认标题',
      externalGap: { articleQuote: title, point, status: 'UNSUPPORTED', verificationRecordIds: [], summary: point } } };
  const group: Group = { articleQuote: title, bodyQuote: fact, adviceContext: tip, claimText: fact, claimId: 'C001',
    titleClaim: true, route: 'external', searchLimitations: [],
    evidence: [{ ...source(fact, 'teacher'), claimId: 'C001', start: 0, id: 'C001.1', callId: 'call-teacher' }] };
  assert.ok(!correctedReviewContext(b, { ...group, evidence: [] }, fact, body));
  assert.ok(correctedReviewContext(b, group, fact, body));
  const withNote = (note: string) => ({ ...b, claim: { ...b.claim, externalGap: { ...b.claim.externalGap!, point: note } } });
  assert.ok(correctedReviewContext(withNote('缺少证据证明家长问过“怎么过”。'), group, fact, body));
  assert.ok(!correctedReviewContext(withNote('缺少证据证明家长问过“怎么去”。'), group, fact, body));
  assert.ok(!correctedReviewContext(withNote('缺少证据证明家长问过“过”。'), group, fact, body));
  assert.ok(!correctedReviewContext(withNote('缺少证据证明家长实际执行过。'), group, fact, body));
  assert.ok(!correctedReviewContext(b, group, '这个学校有食堂。', body));
  assert.ok(!correctedReviewContext(b, group, fact, fact));
  assert.ok(!correctedReviewContext({ ...b, priorReview: { ...priorReview, adviceContext: tip } }, group, fact, body));
  assert.ok(!correctedReviewContext({ ...b, claim: { ...b.claim, status: 'CONTRADICTED' } }, group, fact, body));
  assert.ok(!correctedReviewContext({ ...b, claim: { ...b.claim, claimText: tip } }, { ...group, claimText: tip }, fact, body));
});
test('a payment condition cannot prove the final burden or an advance payment', () => {
  const policy = '交通补助直接发给承运公司。是否能报销，要看乘客有没有买保险。';
  function check(articleQuote: string, source_quote: string, status = 'SUPPORTED', checkPayments = true) {
    const g: Group = { claimId: 'C001', articleQuote, claimText: articleQuote, route: 'ledger', searchLimitations: [],
      evidence: [{ id: 'E042', ledgerId: 'E042', claimId: 'C001', source_quote, claim_text: articleQuote,
        use_boundary: '票务补助', url: 'https://example.org/ticket' }] };
    return pairVerdicts([g], [{ claimId: 'C001', status, important: false, summary: '乘客没有拿到这项补助。',
      evidenceIds: ['E042'], action: '无需修改。' }], checkPayments)[0]!.verdict;
  }
  for (const claim of ['损失仍主要落在乘客身上。', '没有投保，返程成本自己承担。', '乘客报销的代价是先花钱。']) {
    assert.equal(check(claim, policy).status, 'UNSUPPORTED');
    assert.equal(check(claim, policy + claim).status, 'SUPPORTED');
    assert.equal(check(claim, policy, 'CONTRADICTED').status, 'CONTRADICTED');
  }
  const passengers = '乘客们表示，没有买行李保险，风险全由个人担着。';
  const reported = '他们表示，没有买行李保险，风险全由个人担着。';
  assert.equal(check(reported, passengers).status, 'SUPPORTED');
  assert.equal(check('他们表示没有买行李保险，风险全由个人担着。', passengers).status, 'SUPPORTED');
  assert.equal(check('另一个乘客表示没有买行李保险，风险全由个人担着。', passengers).status, 'UNSUPPORTED');
  assert.equal(check(reported, passengers, 'CONTRADICTED').status, 'CONTRADICTED');
  assert.equal(check(reported, policy).status, 'UNSUPPORTED');
  assert.equal(check(reported, '乘客没有表示，没有买行李保险，风险全由个人担着。').status, 'UNSUPPORTED');
  assert.equal(check(reported, '乘客们表示，如果没有买行李保险，风险全由个人担着。').status, 'UNSUPPORTED');
  assert.equal(check('他们表示，没有买行李保险，费用全由个人承担。', passengers).status, 'UNSUPPORTED');
  assert.equal(check('如果费用全部由乘客承担，谁还会坐车？', policy).status, 'SUPPORTED');
  assert.equal(check('乘客无需垫付。', policy + '所有乘客无需垫付。').status, 'SUPPORTED');
  assert.equal(check('乘客需要垫付。', policy + '所有乘客无需垫付。').status, 'UNSUPPORTED');
  assert.equal(check('损失仍主要落在乘客身上。', policy, 'SUPPORTED', false).status, 'SUPPORTED',
    'an archived receipt without the new check must retain its original verdict');
  assert.equal(check('交通补助直接发给承运公司。', policy).status, 'SUPPORTED');
  assert.equal(check('损失仍主要落在乘客身上。', policy + '公司承担全部设备采购费用。').status, 'UNSUPPORTED');
  assert.equal(check('损失仍主要落在乘客身上。', policy + '乘客最终自付了八成车费。').status, 'SUPPORTED');
});

test('a missing gap description keeps a cited attribution concern without creating partial support', () => {
  const articleQuote = '现场录像显示，乘客没有上车。';
  const g: Group = { claimId: 'C001', articleQuote, claimText: articleQuote, route: 'ledger', searchLimitations: [],
    evidence: [{ id: 'E042', ledgerId: 'E042', claimId: 'C001', source_quote: '乘务员说，乘客没有上车。',
      claim_text: articleQuote, use_boundary: '仅限受访者表述', url: 'https://example.org/bus' }] };
  const claim = { claimId: 'C001', status: 'UNSUPPORTED', important: true, summary: '这一描述来自乘务员，并未说明录像中能看到。',
    partial: true, gapQuote: '乘客没有上车', supplementQuery: '现场录像', evidenceIds: ['E042'], action: '请核对归属。' };
  const checked = pairVerdicts([g], [claim])[0]!;
  assert.equal(checked.verdict.status, 'UNSUPPORTED');
  assert.equal(checked.verdict.summary, claim.summary);
  assert.equal(checked.verdict.partial, undefined);
  assert.equal(checked.verdict.supplementQuery, undefined);
  assert.deepEqual(checked.verdict.evidenceIds, ['E042']);
  assert.equal(pairVerdicts([g], [{ ...claim, gapQuote: '乘客坐上了车' }])[0]!.cited.length, 0);
});
