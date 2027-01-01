import assert from 'node:assert/strict';
import { it } from 'node:test';
import { titleDurationExample, additionalTitlePassage, boundLocalFactSources, precedingStudy, translatedStudyPassage, attributionContext, bilingualLedgerAnchor, bookmarkedFactPassage, bookmarkedGapPassage, localFactPassage, matchesLocalFactFocus, matchesLocalPassage, quoteAttribution } from '../src/local-fact-passages.js';
import { ledgerEntries } from '../src/fact-ledger-comparison.js';
import { projectFactJudgment } from '../src/fact-judgment-wire.js';
import { bookmarkedEventPassage, linkedTitleLedger, linkedTitlePassage, linkedTitleSentence, prepareWithLocalSources, quotedReadingClaims, quotedStatusInTitle } from '../src/fixed-fact-check.js';

type Claim = Parameters<typeof localFactPassage>[0];
type Source = Parameters<typeof localFactPassage>[1][number];

it('finds the original of a translated bookmark past the ledger cut, never treating the translation or a sibling passage as evidence', () => {
  const url = 'https://example.org/interviews';
  const quote = 'Identifying and responding to misconduct can expose lawyers to psychological and economic risks.';
  const row = source(url, 'Background. '.repeat(95) + quote);
  const passage = { sourceUrl: url, quote, quoteZh: '律师识别不当行为并作出回应，可能承受心理和经济风险。' };
  const point = claim('律师在识别和回应不当行为时，可能承受心理和经济风险。');
  assert.equal(localFactPassage(point, [row], [url]), undefined);
  const lookup = (bookmarks = [passage], entries = [row], item = point) =>
    bookmarkedFactPassage(item, entries, [url], bookmarks);
  const result = lookup()!;
  assert.ok(result.start > 900);
  assert.equal(result.text, quote);
  assert.ok(matchesLocalPassage(result, [row]));
  assert.equal(lookup([{ ...passage, quote: 'An invented translation with a better conclusion.' }]), undefined);
  assert.equal(lookup([{ ...passage, sourceUrl: url + '/other' }]), undefined);
  assert.equal(lookup([passage], [{ ...row, url: url + '/other' }]), undefined);
  assert.equal(lookup([passage], [row], claim('律师在该单位的实际收入翻了一番。')), undefined);
  assert.equal(lookup([passage], [row], { ...point, articleQuote: '原文只讨论公司内部规定。' }), undefined);
  assert.equal(lookup([passage], [row], { ...point, location: 'title' }), undefined);
  assert.equal(lookup([passage], [{ ...row, text: row.text + ' ' + quote }]), undefined);
  assert.equal(bookmarkedFactPassage(point, [row], [], [passage]), undefined);
});

it('uses the original title source beyond a translated study label, scoped to the selected ledger entry', () => {
  const title = '自动标注与独立选择怎样影响图像辨识的结果';
  const url = 'https://example.org/image-study';
  const quote = 'Image choices and assisted annotation in a field experiment.';
  const rec = source(url, 'Lead.\n' + quote + '\nParticipants were asked to label six images.');
  const point = { ...claim('《' + title + '》里，参与者标记了六张图像。'), candidateEvidenceIds: ['E042'] };
  const entry = { evidence_id: 'E042', source_url: url, titleZh: title.replace('与', '和'), source_quote: quote };
  const raw = JSON.stringify({ claims: [entry] });
  const rows = ledgerEntries(raw, true);
  assert.equal(ledgerEntries(raw)[0]?.titleZh, undefined);
  const window = translatedStudyPassage(point, [rec], rows)!;
  assert.ok(matchesLocalPassage(window, [rec]));
  assert.ok(window.text.includes('six images') && !window.text.includes('图像'));
  assert.equal(translatedStudyPassage(point, [rec], [{ ...rows[0]!, titleZh: title + '修订版' }]), undefined);
  assert.equal(translatedStudyPassage({ ...point, candidateEvidenceIds: ['E043'] }, [rec], rows), undefined);
  assert.equal(translatedStudyPassage(point, [{ ...rec, url: url + '-new' }], rows), undefined);
  assert.equal(translatedStudyPassage(point, [rec, { ...rec, resultNumber: 2 }], rows), undefined);
  const follow = claim('研究指出，参与者标注了六张图像，每张图像独立分类。');
  const bookmarks = [{ sourceUrl: url, quote: 'Participants were asked to label six images.', quoteZh: '参与者标注了六张图像，每张图像独立分类。' }];
  const preceding = precedingStudy(point.articleQuote + follow.articleQuote, follow.articleQuote);
  assert.equal(preceding, point.articleQuote);
  assert.equal(translatedStudyPassage(follow, [rec], rows, preceding, bookmarks)?.text, bookmarks[0]?.quote);
  assert.equal(translatedStudyPassage(follow, [rec], rows, preceding, []), undefined);
  assert.equal(translatedStudyPassage(follow, [rec], rows, preceding + '《另一个报告》', bookmarks), undefined);
  assert.equal(precedingStudy(point.articleQuote + '\n\n' + follow.articleQuote, follow.articleQuote), undefined);
  assert.equal(precedingStudy(point.articleQuote + '另一组做了实验。' + follow.articleQuote, follow.articleQuote), undefined);
  assert.equal(precedingStudy(point.articleQuote + follow.articleQuote.repeat(2), follow.articleQuote), undefined);
  assert.equal(translatedStudyPassage(point, [rec], ledgerEntries(JSON.stringify({ claims: [{ ...entry, evidenceId: 'E043' }] }), true)), undefined);
});

it('keeps a supplied article first opened by the writer, excluding later, unrelated or replaced material', () => {
  const projectId = 'p';
  const ledger = { id: 'ledger', projectId, kind: 'evidence', content: '{}', createdEventSeq: 7,
    actor: { kind: 'agent', id: 'writing-pack/researcher', runId: 'workflow' } };
  const body = { id: 'body', projectId, kind: 'body', createdEventSeq: 10 };
  const read = (projectSeq: number, runId = 'workflow') => ({ projectId, runId, projectSeq, type: 'tool.completed',
    payload: { result: { ok: true, toolName: 'read_material', result: { materialId: 'm', contentVersionId: 'v1' } } } });
  const material = { id: 'm', projectId, role: 'source_verified', sourceReference: 'https://example.org/essay',
    contentVersionId: 'v1', displayName: '独自赶夜车', sourceAuthor: '程晓', content: '车站还有三盏灯。' };
  const replay = (event = read(8), m = material, v = body) => boundLocalFactSources({
    getArtifactVersion: (id: string) => id === 'ledger' ? ledger : v,
    getMaterial: () => m, listRunEvents: () => [event], inspectProject: () => null,
  } as unknown as Parameters<typeof boundLocalFactSources>[0], projectId, ledger.id, body.id);
  assert.equal(replay()[0]?.text, material.content);
  assert.ok(replay()[0]?.sourceLabel?.includes(material.sourceAuthor));
  // A later research ledger can also be bound to an earlier manuscript.
  assert.equal(replay(read(6), material, { ...body, createdEventSeq: 5 })[0]?.text, material.content);
  assert.deepEqual(replay(read(11)), []);
  assert.deepEqual(replay(read(8, 'other')), []);
  assert.deepEqual(replay(read(8), { ...material, contentVersionId: 'v2' }), []);
  assert.deepEqual(replay(read(8), { ...material, role: 'illustrative' }), []);
  assert.deepEqual(replay(read(8), material, { ...body, projectId: 'other' }), []);
});
it('opens only the authorized outline search receipt between its ledger and the checked body', () => {
  const projectId = 'p', runId = 'story', operationId = 'outline-research-supplement:story:1';
  const evidence = { id: 'evidence', kind: 'evidence', actor: { kind: 'agent', id: 'writing-pack/researcher', runId },
    projectId, content: '{}', createdEventSeq: 7 };
  const body = { projectId, kind: 'body', createdEventSeq: 13 };
  const request = { projectId, runId, operationId, projectSeq: 8, type: 'tool.requested', payload: {
    actor: 'outline', toolName: 'search_research_sources', origin: 'outline_research_supplement',
    neededFor: '谁能关停设备？', researchVersionId: evidence.id, briefVersionId: 'approved', callId: operationId } };
  const passage = '末班值班员确认清场后关机。';
  const receipt = { projectId, runId, operationId, projectSeq: 11, type: 'tool.completed', payload: {
    result: { ok: true, toolName: 'search_research_sources', callId: operationId, result: { mode: 'external',
      originals: [{ resultNumber: 3, url: 'https://example.org/rules', title: '夜班操作规程', excerpt: passage }] } } } };
  const lookup = (events: unknown[], brief = 'approved') => boundLocalFactSources({
    getArtifactVersion: (id: string) => id === evidence.id ? evidence : body,
    inspectProject: () => ({ currentBriefVersionId: brief }), listRunEvents: () => events,
  } as unknown as Parameters<typeof boundLocalFactSources>[0], projectId, evidence.id, 'body');
  assert.deepEqual(lookup([request, receipt]).map(s => [s.sourceCallId, s.resultNumber, s.text]), [[operationId, 3, passage]]);
  assert.deepEqual(lookup([request, receipt], 'replaced'), []);
  for (const events of [[receipt], [request, receipt, receipt], [request, { ...receipt, projectSeq: 14 }],
    [request, { ...receipt, runId: 'other' }], [request, { ...receipt, projectId: 'other' }],
    [{ ...request, payload: { ...request.payload, researchVersionId: 'unrelated' } }, receipt]]) {
    assert.deepEqual(lookup(events), []);
  }
});

it('recovers a short headline detail via the same documented person and scene, without using the planner’s interpretation', () => {
  const url = 'https://example.org/feature';
  const quote = '九月的一天，张海燕趁午休时去了老校舍，提到已经递交辞呈的事。';
  const point: Claim = { ...claim('张海燕递了辞呈'), location: 'title', requireTitleSupport: true,
    bodyQuote: '张海燕趁午休时回到老校舍，见了以前的同事。' };
  const row = source(url, '事情的经过。' + quote);
  const lookup = (item = point, raw = quote, bookUrl = url, src = row) =>
    bookmarkedFactPassage(item, [src], [url], [{ sourceUrl: bookUrl, quote: raw, supportedClaim: '辞职已获准' }]);
  const found = lookup()!;
  assert.equal(found.text, quote);
  assert.ok(matchesLocalPassage(found, [row]));
  assert.equal(lookup({ ...point, bodyQuote: '张海燕参赛了。' }), undefined);
  assert.equal(lookup({ ...point, claimText: '张海燕换了岗位' }), undefined);
  const { bodyQuote: _body, ...withoutBody } = point;
  assert.equal(lookup(withoutBody), undefined);
  assert.equal(lookup(point, quote, url + '/other'), undefined);
  assert.equal(lookup(point, quote.replace('递交', '收下')), undefined);
  assert.equal(lookup(point, quote, url, source(url, quote + quote)), undefined);
});

it('locates PDF line breaks while preserving literal punctuation and original offsets', () => {
  const url = 'https://example.org/onboarding.pdf';
  const raw = 'Provide a channel (e.g. chat) for newcomers.\r\n  Train mentors in code review.';
  const row = source(url, 'Header\n' + raw);
  const mark = { sourceUrl: url, quote: raw.replace(/\s+/gu, ' '), quoteZh: '新人可以使用沟通渠道。', supportedClaim: '新人入职时给导师培训，提供提问渠道。' };
  const point = claim('新人入职时给导师培训，提供提问渠道。');
  const window = bookmarkedFactPassage(point, [row], [url], [mark]);
  assert.equal(window?.text, raw);
  assert.equal(window?.start, 'Header\n'.length);
  assert.equal(bookmarkedFactPassage(point, [row], [url], [{ ...mark, quote: mark.quote.replace('e.g.', 'e g ') }]), undefined);
  assert.equal(bookmarkedFactPassage(point, [row], [url], [{ ...mark, quoteZh: '高铁票价降低。' }]), undefined);
  assert.equal(bookmarkedFactPassage(point, [{ ...row, text: raw + '\n' + mark.quote }], [url], [mark]), undefined);
});

const claim = (claimText: string, suggestedQuery = '', articleQuote = claimText): Claim => ({
  claimId: 'C001', claimText, articleQuote, suggestedQuery, location: 'body', matchedEvidenceIds: [], checkReason: 'key_fact',
});
const source = (url: string, text: string, sourceLabel?: string, localKind: Source['localKind'] = 'research'): Source => ({
  url, text, ...(sourceLabel ? { sourceLabel } : {}), ...(localKind ? { localKind } : {}), sourceCallId: url, resultNumber: 1, sourceRunId: 'source-test',
});

it('treats a named outlet reporting a number as a byline only on its selected source', () => {
  const detail = '港口今年的集装箱运输量增长了百分之五，远洋航线每周增加三班。';
  const point = claim('据《城市新闻》转述的数据，' + detail);
  const selected = source('https://example.org/shipping', detail, '码头加开夜班');
  const other = source('https://example.com/other', detail, '货运数据');
  const window = localFactPassage(point, [other, selected], [selected.url]);
  assert.equal(window?.url, selected.url);
  assert.equal(window?.text, detail);
  assert.equal(localFactPassage(point, [other], [selected.url]), undefined);
  assert.equal(localFactPassage(point, [selected]), undefined);
  for (const title of ['《港口年鉴》记录了', '《城市新闻》报道《内河年鉴》提到', '《城市新闻》这本书写到'])
    assert.equal(localFactPassage(claim(title + detail), [selected], [selected.url]), undefined);
});

it('keeps the separately credited explanation alongside the named rule, using its own research receipt', () => {
  const rule = '《借阅管理办法》规定借书证可在全市通用。';
  const detail = '滨江市图书馆的说明区分了馆际预约服务和读者自行到馆办理的临时借阅手续。';
  const point = { articleQuote: rule + detail, location: 'body' as const,
    claimText: '《借阅管理办法》规定借书证全市通用；滨江市图书馆说明馆际预约服务与到馆办理的临时借阅手续有区别。',
    matchedEvidenceIds: ['E041', 'E042'], suggestedQuery: '' };
  const records = [rule, '来源：滨江市图书馆读者服务部\n馆际预约服务可线上申请。临时借阅手续需要读者自行到馆办理。'];
  const prepare = (input = point, lines = records, saved = lines) => {
    const rows = lines.map((text, i) => ({ evidence_id: 'E04' + (i + 1), source_url: 'https://example.org/' + i,
      claim_text: i ? '当地发布借阅说明' : rule, source_quote: text, use_boundary: '按原文' }));
    const ledger = ledgerEntries(JSON.stringify({ claims: rows }));
    const prepared = prepareWithLocalSources(input, 0, ledger, saved.map((text, i) => source(rows[i]!.source_url, text)));
    const evidence = prepared.matchedEvidenceIds.map(id => ({
      ...ledger.find(row => row.ledgerId === id)!, id, claimId: prepared.claimId,
    }));
    const { articleQuote, claimText, claimId } = prepared;
    const wire = projectFactJudgment([{ articleQuote, claimText, claimId, evidence, route: 'ledger', searchLimitations: [] }]);
    return wire.claims[0]!.evidence.map(item => {
      const delivered = wire.sources[item.ref]!;
      assert.ok('source_quote' in delivered);
      assert.equal(delivered.source_quote, ledger.find(row => row.ledgerId === item.id)!.source_quote);
      return item.id;
    });
  };
  assert.deepEqual(prepare(), ['E041', 'E042']);
  assert.deepEqual(prepare(point, records, records.slice(0, 1)), ['E041']);
  assert.deepEqual(prepare(point, [rule, '来源：滨江市图书馆\n今天闭馆。']), ['E041']);
  assert.deepEqual(prepare(point, [rule, records[1]!.replace('滨江市', '江北市')]), ['E041']);
  assert.deepEqual(prepare(point, [rule, records[1]!.replace('图书馆', '档案馆')]), ['E041']);
  assert.deepEqual(prepare({ ...point, claimText: rule }), ['E041']);
  assert.deepEqual(prepare({ ...point, matchedEvidenceIds: ['E041'] }), ['E041']);
});

it('binds both actions when a headline hands a dated sequence back to the body', () => {
  const early = '3月13日，滨江市公共图书馆开始对外征集延时开放意见';
  const late = '3月20日，市区文化活动中心公布延长开放方案';
  const text = early + '；' + late + '。';
  const rows = [late, '3月13日，滨江市公共图书馆闭馆清点藏书。', early, early.replace('3月13日', '4月13日')].map((s, i) => ({
    evidence_id: 'E04' + i, source_url: 'https://example.org/' + i, claim_text: s, source_quote: s, use_boundary: '按报道'
  }));
  const ledger = ledgerEntries(JSON.stringify({ claims: rows }));
  const point = { articleQuote: text, claimText: text, location: 'body' as const, separateBodyFact: true as const,
    suggestedQuery: text, matchedEvidenceIds: ['E040'] };
  const receipts = rows.map(r => source(r.source_url, r.source_quote));
  assert.deepEqual(prepareWithLocalSources(point, 0, ledger, receipts).matchedEvidenceIds, ['E040', 'E042']);
  assert.deepEqual(prepareWithLocalSources(point, 0, ledger, receipts.slice(0, 2)).matchedEvidenceIds, ['E040']);
});

it('matches an unsigned excerpt to a uniquely credited approved copy without transplanting credits', () => {
  const text = '交通服务中心发布的统计表显示，六月夜间公交线路累计运送乘客三万余人次。';
  const other = '城北车站原定今天开放临时窗口。';
  const anonymous = source('https://example.org/reprint', text);
  const signed = source('https://example.org/report', '# 夜班公交\n江城日报江城7月9日电 ' + other + '\n' + text);
  const point = claim('据江城日报报道，' + text);
  const mark = { sourceUrl: anonymous.url, quote: text };
  const marks = [mark, { sourceUrl: signed.url, quote: other }];
  const lookup = (copy = signed, approved = marks, used: string[] = [], extra: Source[] = []) =>
    bookmarkedGapPassage(point, [anonymous, copy, ...extra], [mark], used, approved);
  const matched = lookup()!;
  assert.equal(matched.url, signed.url);
  assert.ok(matched.text.startsWith('江城日报'));
  assert.ok(matchesLocalPassage(matched, [signed]));
  assert.equal(lookup(signed, [mark])?.url, anonymous.url);
  assert.equal(lookup(signed, marks, [signed.url])?.url, anonymous.url);
  assert.equal(lookup({ ...signed, text: signed.text.replace('三万', '四万') })?.url, anonymous.url);
  assert.equal(lookup({ ...signed, text: signed.text.replace('江城日报', '晨报') })?.url, anonymous.url);
  const duplicate = { ...signed, url: signed.url + '/more' };
  assert.equal(lookup(signed, [...marks, { sourceUrl: duplicate.url, quote: other }], [], [duplicate])?.url, anonymous.url);
});

it('keeps a reported status distinct from a disabled system and supplies the approved attributed passage', () => {
  const related = '服务中心核对了申请人的预约记录，照常为申请人办理现场手续，并出具一张纸质回执。';
  const quote = '预约核验显示未生效，服务中心照常为申请人办理现场手续，并出具一张纸质回执。';
  const text = '据江城日报相关报道，' + quote.replace('核验显示', '核验系统显示');
  const point = { articleQuote: text, claimText: text.replace('系统显示未生效', '系统并未生效'),
    location: 'body' as const, suggestedQuery: '预约核验系统并未生效', matchedEvidenceIds: ['E042'] };
  const url = 'https://example.org/desk';
  const ledger = ledgerEntries(JSON.stringify({ claims: [{ evidence_id: 'E042', source_url: url,
    claim_text: related, source_quote: related, use_boundary: '仅供核对现场手续' }] }));
  const reports = [source(url, related), source(url + '/original', '江城日报记者报道。' + quote)];
  const books = [{ sourceUrl: url + '/original', quote }];
  const prepared = prepareWithLocalSources(point, 0, ledger, reports, books);
  assert.equal(prepared.claimText, text);
  assert.deepEqual(prepared.matchedEvidenceIds, ['E042']);
  assert.ok(prepared.recheck);
  assert.ok(prepared.recheck.passage.text.includes(quote));
  assert.ok(prepared.recheck.passage.text.includes('江城日报记者'));
  assert.equal(prepared.recheck.passage.url, books[0]!.sourceUrl);
  assert.equal(prepareWithLocalSources(point, 0, ledger, reports, []).recheck, undefined);
  assert.equal(prepareWithLocalSources(point, 0, ledger, reports.slice(0, 1), books).recheck, undefined);
  const reply = '市民服务中心在答复市民提问时解释，' + quote;
  assert.ok(prepareWithLocalSources({ ...point, articleQuote: reply, claimText: reply }, 0, ledger,
    [reports[0]!, source(books[0]!.sourceUrl, reply)], books).recheck?.passage.text.includes(quote));
});

it('does not use the earlier announcement as evidence of a later dated action', () => {
  const oldUrl = 'https://example.org/earlier';
  const url = 'https://example.org/decision';
  const old = '3月13日，市公共图书馆和市区文化活动中心决定讨论周末延长开放时间。';
  const text = '3月20日，市公共图书馆和市区文化活动中心决定周末延长开放时间，市民可借阅至晚上九点。';
  const receipts = [source(oldUrl, old), source(url, text)];
  const books = [{ sourceUrl: url, quote: text }];
  const ledger = ledgerEntries(JSON.stringify({ claims: [{ evidence_id: 'E042', source_url: oldUrl,
    claim_text: old, source_quote: old, use_boundary: '仅涉及首次提议' }] }));
  const article = { articleQuote: text, claimText: text, location: 'body' as const,
    suggestedQuery: '市公共图书馆 周末延长开放时间', matchedEvidenceIds: ['E042'] };
  const before = prepareWithLocalSources(article, 0, ledger, receipts);
  assert.deepEqual(before.matchedEvidenceIds, ['E042']);
  const selected = prepareWithLocalSources(article, 0, ledger, receipts, books);
  assert.deepEqual(selected.matchedEvidenceIds, []);
  assert.equal(bookmarkedEventPassage(selected, ledger, receipts, books)?.text, text);
  assert.deepEqual(prepareWithLocalSources(article, 0, ledger, receipts, [{ sourceUrl: url, quote: old }]), before);
  assert.equal(bookmarkedEventPassage({ ...selected, previousBlockerFinding: '曾经查到相反的日期' }, ledger, receipts, books), undefined);
  const differentDay = { ...selected, articleQuote: text.replace('20日', '23日') };
  assert.equal(bookmarkedEventPassage(differentDay, ledger, receipts, books), undefined);
  for (const [written, reported] of [['2月20日', '12月20日'], ['2026年3月20日', '2025年3月20日']] as const) {
    const datedClaim = { ...selected, articleQuote: text.replace('3月20日', written) };
    const actual = text.replace('3月20日', reported);
    assert.equal(bookmarkedEventPassage(datedClaim, ledger, [source(url, actual)], [{ sourceUrl: url, quote: actual }]), undefined);
  }
});

it('reattaches a headline only to one unmistakable sentence within the same paragraph', () => {
  const title = '周末延长开放时间，谁来值夜班？';
  const detail = '市公共图书馆和市区文化活动中心决定周末延长开放时间';
  const first = '傍晚，路灯亮了。';
  const second = '市公共图书馆和市区文化活动中心决定周末延长开放时间，市民可借阅至晚上九点。';
  const text = first + second;
  assert.equal(linkedTitleSentence(title, detail, text, first), second);
  assert.equal(linkedTitleSentence(title, detail, text + second, first), first);
  assert.equal(linkedTitleSentence(title, detail, text, second), second);
  assert.equal(linkedTitleSentence(title, '那天路灯突然坏了', text, first), first);
  const point = { ...claim(detail, '', title), location: 'title' as const, requireTitleSupport: true as const, bodyQuote: second };
  const rows = [source('https://example.org/open', second)];
  assert.equal(linkedTitlePassage(point, rows)?.text, second);
  assert.equal(linkedTitlePassage({ ...point, bodyQuote: first }, rows), undefined);
  assert.equal(linkedTitlePassage({ ...point, articleQuote: '会堂费用涨了多少' }, rows), undefined);
});

it('uses a saved, newly bookmarked source for a later event, never a note, old receipt or different day', () => {
  const older = 'https://example.org/notice';
  const url = 'https://example.org/update';
  const quote = '市图书馆于3月20日恢复夜间借阅，晚间到馆的市民可在东门领卡。少儿区暂不开放。';
  const entry = source(url, quote);
  const old = source(older, '市图书馆发布通知，3月15日将组织人员勘查阅览区现场。');
  const locate = (day: number, excerpt: string, used = [older]) => {
    const point = claim('市图书馆恢复夜间借阅的日期', '市图书馆 恢复 夜间借阅', '3月' + day + '日市图书馆恢复夜间借阅。');
    return bookmarkedGapPassage(point, [old, entry], [{ sourceUrl: url, quote: excerpt, supportedClaim: '已经发出五百张借书证' }], used);
  };
  const found = locate(20, quote);
  assert.equal(found?.text, quote);
  assert.equal(found?.url, url);
  assert.ok(matchesLocalPassage(found!, [entry]));
  assert.equal(locate(20, quote, [older, url]), undefined);
  assert.equal(locate(20, '已经发出五百张借书证'), undefined);
  assert.equal(locate(15, quote), undefined);
});

it('keeps an observable status in a recommendation linked to the exact body clause without inventing an outcome', () => {
  const title = '先找回那张“已签收”的回执';
  const phrase = '系统里显示“已签收”的回执';
  const body = '去查交接表：' + phrase + '，到底是谁确认的？';
  const ledger = ledgerEntries(JSON.stringify({ claims: [{ evidence_id: 'E042', source_url: 'https://example.org/local',
    source_quote: '记者现场看到，电子回执上的状态显示“已签收”。' }] }));
  const check = (s: string) => quotedStatusInTitle(title, s, ledger);
  const record = check(body.replace('到底是谁确认的？', '工作人员还在核对。'));
  assert.equal(record?.bodyQuote, phrase);
  assert.equal(record?.claimText, phrase);
  assert.deepEqual(record?.matchedEvidenceIds, ['E042']);
  assert.equal(record?.articleQuote, title);
  assert.equal(check('如果系统显示“已签收”的回执，收件人可以联系快递员。'), undefined);
  assert.equal(check('仓库里有一张“已签收”的回执。'), undefined);
  assert.equal(check('系统显示“已签收”的发票。'), undefined);
  assert.equal(check('回执并未显示“已签收”。'), undefined);
});

it('adds a saved reported action omitted by the short index, keeping the selected source and never assigning a verdict', () => {
  const outlet = 'https://city.example.org/news';
  const original = 'https://press.example.org/local';
  const excerpt = '公交站正在改造。记者现场看到，走廊尽头增设了供夜班乘客使用的临时检票窗口。';
  const detail = '走廊尽头增设了供夜班乘客使用的临时检票窗口';
  const dispatch = '本报讯，车站开放临时检票窗口，供夜班乘客使用。';
  const articleQuote = '城建网转载报道称，' + detail + '，当天已经售票。';
  const point = { articleQuote, claimText: articleQuote, suggestedQuery: '夜班乘客 临时检票窗口',
    location: 'body' as const, matchedEvidenceIds: ['E003'] };
  const first = { evidence_id: 'E003', claim_text: '夜班乘客使用临时检票窗口', source_quote: dispatch, source_url: original };
  const second = { claim_text: '车站设施改造开工。', source_quote: excerpt, source_url: outlet };
  const receipts = [source(original, dispatch), source(outlet, excerpt)];
  const prepare = (other: object, saved = receipts) => prepareWithLocalSources(point, 0, ledgerEntries(JSON.stringify({
    claims: [first, { ...second, ...other }],
  })), saved);
  for (const id of [{ evidence_id: 'E042' }, { evidenceId: 'E042' }]) {
    const result = prepare(id);
    assert.deepEqual(result.matchedEvidenceIds, ['E003', 'E042']);
    assert.equal('status' in result, false);
    assert.deepEqual(prepare(id, receipts.slice(0, 1)).matchedEvidenceIds, ['E003']);
    assert.deepEqual(prepare(id, [receipts[0]!, source(outlet, '车站正在改造。')]).matchedEvidenceIds, ['E003']);
    assert.deepEqual(prepare(id, [receipts[0]!, source(outlet, excerpt, '', 'material')]).matchedEvidenceIds, ['E003']);
  }
  assert.deepEqual(prepare({evidence_id: 'E042', evidenceId: 'E043'}).matchedEvidenceIds, ['E003']);
  const different = '记者现场看到，车站的另一头正在翻新日班售票厅。';
  assert.deepEqual(prepare({evidence_id: 'E042', source_quote: different}, [receipts[0]!, source(outlet, different)]).matchedEvidenceIds, ['E003']);
});

it('binds the assertion inside a multi-clause report, not the next observation about the same system', () => {
  const articleQuote = '云河日报援引调查称，在“西山”系统里，枫林车站今年二月到六月没有登记任何包裹；另一份统计显示，货车站新设了供夜班乘客使用的临时检票窗口。';
  const claimText = '枫林车站在“西山”系统二月到六月没有登记任何包裹';
  const right = '根据公告，枫林车站在“西山”系统里，今年二月到六月没有登记任何包裹。';
  const other = '记者当天在“西山”系统查到，另一份统计显示，货车站新设了供夜班乘客使用的临时检票窗口。';
  const input = { articleQuote, claimText, suggestedQuery: '枫林车站 西山 系统 登记', location: 'body' as const, matchedEvidenceIds: [] };
  const prepare = (...texts: string[]) => {
    const saved = texts.map((text, i) => source('https://example.org/' + i, text));
    const rows = saved.map((s, i) => ({ evidence_id: ['E042', 'E023'][i], source_url: s.url, source_quote: s.text, claim_text: '夜班的交接。' }));
    return prepareWithLocalSources(input, 0, ledgerEntries(JSON.stringify({ claims: rows })), saved).matchedEvidenceIds;
  };
  assert.deepEqual(prepare(right, other), ['E042']);
  assert.deepEqual(prepare(other, right), ['E023']);
  assert.deepEqual(prepare(other), []);
  assert.deepEqual(prepare(right, right), []);
});

it('resolves a translated title quotation to one saved source, with context and the speaker', () => {
  const url = 'https://example.org/interview';
  const quote = '總工程師陳曉華說：「現在不用再轉車了。」她特別提到車站周邊已有多種交通接駁方式。';
  const row = source(url, '周三的听证会上有五位发言人。' + quote);
  const point: Claim = { ...claim('陈晓华说“现在不用再转车了”'), location: 'title',
    requireTitleSupport: true, bodyQuote: '工程师的说法引起了讨论。' };
  const mark = { sourceUrl: url, quote, quoteZh: '工程师陈晓华说：“现在不用再转车了。”' };
  const got = additionalTitlePassage(point, [row], [mark])!;
  assert.equal(got.text, row.text);
  assert.ok(matchesLocalPassage(got, [row]));
  assert.equal(additionalTitlePassage(point, [row], [mark], got), undefined);
  assert.equal(additionalTitlePassage(point, [row], [{ ...mark, quoteZh: '刘小木说“现在不用再转车了”。' }]), undefined);
  assert.equal(additionalTitlePassage(point, [row], [{ ...mark, quote: quote+'呀' }]), undefined);
  assert.equal(additionalTitlePassage(point, [source(url, quote+quote)], [mark]), undefined);
  assert.equal(additionalTitlePassage(point, [row,source(url+'2',quote)], [mark,{ ...mark, sourceUrl:url+'2' }]), undefined);
});

it('recovers a whole event behind a title only from a receipt tied to a saved bookmark', () => {
  const url = 'https://example.org/event';
  const quote = '陈晓华原先计划前往协助救援，已经买好火车票，还约了同事到车站接她。';
  const row = source(url, '陈晓华的救援计划在山区公路塌方后取消。攀西山区公路发生大面积塌方。'+quote);
  const point: Claim = { ...claim('陈晓华在山区公路塌方后取消救援计划'), location: 'title',
    requireTitleSupport: true, bodyQuote: '攀西山区公路发生大面积塌方。' };
  const mark = { sourceUrl: url, quote };
  const got = additionalTitlePassage(point, [row], [mark])!;
  assert.ok(got.text.includes('救援计划'));
  assert.ok(matchesLocalPassage(got, [row]));
  assert.equal(additionalTitlePassage(point, [row], [{ ...mark, sourceUrl: url+'2' }]), undefined);
  assert.equal(additionalTitlePassage({ ...point, bodyQuote: '陈晓华到车站去了。' }, [row], [mark]), undefined);
});

it('resolves a pronoun only alongside its unique manuscript sentence in the same paragraph', () => {
  const q = '她说：“那年水很大。”';
  const lead = '作坊被淹了。厂长站在大门口。';
  assert.equal(attributionContext('不相关的一句。' + lead + q, q), lead);
  assert.equal(attributionContext(lead + '\n\n' + q, q), undefined);
  assert.equal(attributionContext(lead + q + '另一处。' + q, q), undefined);
  assert.equal(attributionContext(lead + q, '厂长站在大门口。'), undefined);
});

it('keeps the speaker and the adjacent account when a translated bookmark starts mid-answer', () => {
  const url = 'https://example.org/cooperative';
  const quote = 'The missing permits stopped construction for two months.';
  const first = 'P3: "The flood closed our workshop."';
  const last = 'P19: "We had a different problem. ' + quote + '"';
  const row = source(url, 'Preface. '.repeat(110) + '\n' + first + '\n' + last + '\nP25: "A separate conversation."');
  const quoteZh = '缺少许可证导致工程停工两个月。';
  const point = claim('受访者说，' + quoteZh, '', '她说：“' + quoteZh + '”');
  const w = bookmarkedFactPassage(point, [row], [url], [{sourceUrl: url, quote, quoteZh}])!;
  assert.equal(w.text, first + '\n' + last);
  assert.ok(w.start > 900 && w.text.length <= 1200 && matchesLocalPassage(w, [row]));
  assert.equal(matchesLocalPassage({...w, text: w.text.replace('P19', 'P3')}, [row]), false);
  assert.deepEqual(quoteAttribution(w.text, 'The flood closed our workshop.', quote), { contextSpeaker: 'P3', quoteSpeaker: 'P19' });
  assert.deepEqual(quoteAttribution(w.text, 'We had a different problem.', quote), { contextSpeaker: 'P19', quoteSpeaker: 'P19' });
  const ledger = [{ ledgerId: 'E042', url, source_quote: first, use_boundary: '', claim_text: '工坊的处境' }];
  const [attributed] = quotedReadingClaims('厂长说作坊淹了。' + point.articleQuote, [{sourceUrl: url, quote, quoteZh}], ledger);
  assert.equal(attributed?.articleQuote, point.articleQuote);
  assert.deepEqual(attributed?.matchedEvidenceIds, ['E042']);
  assert.deepEqual(quotedReadingClaims(point.articleQuote, [{sourceUrl: url + '/other', quote, quoteZh}], ledger), []);
  assert.deepEqual(quotedReadingClaims(quoteZh, [{sourceUrl: url, quote, quoteZh}], ledger), []);
});

it('does not assign a repeated answer or the interviewer’s unlabelled note to either speaker', () => {
  const text = '受访者甲：“今年雨水很多。机器不会动了。”\n两人曾在同一家工厂工作。\n受访者乙：“今年雨水很多。后来我们转厂了。”';
  assert.deepEqual(quoteAttribution(text, '今年雨水很多', '后来我们转厂了'), { contextSpeaker: undefined, quoteSpeaker: '受访者乙' });
  assert.deepEqual(quoteAttribution(text, '同一家工厂工作', '机器不会动了'), { contextSpeaker: undefined, quoteSpeaker: '受访者甲' });
  assert.deepEqual(quoteAttribution(text, '后来我们转厂了', '后来我们转厂了'), {});
});

it('keeps Chinese interview labels on a directly located quote without copying a long transcript', () => {
  const quote = '实习生借来设备以后，才把第一批样品交给合作社。';
  const row = source('https://example.org/interview', '受访者甲：“' + '旧事。'.repeat(460) +
    '”\n受访者乙：“厂里有人愿意帮忙。' + quote + '”\n受访者丙：“后来我没有再去过。”');
  const w = localFactPassage(claim(quote), [row])!;
  assert.match(w.text, /^受访者乙：/u);
  assert.ok(w.text.includes(quote) && w.text.length <= 1200 && matchesLocalPassage(w, [row]));
});

it('uses the material named by the writer and ignores matching text attributed to another piece', () => {
  const point = claim('《后 AI 时代最重要的问题》的作者称，自己让 AI 帮忙总结，连那句自嘲也由 AI 写成。');
  const original = '我嫌查资料、顺逻辑太慢，转头还是点开对话框让它帮我总结。\n\n哎，就连上面最后这条自嘲，也是它自己写的。';
  const right = source('https://mp.weixin.qq.com/s/example-a', original, '后 AI 时代最重要的问题', 'material');
  const wrong = source('https://mp.weixin.qq.com/s/example-b', original, '别的文章', 'material');
  const selected = localFactPassage(point, [wrong, right]);
  assert.ok(selected);
  assert.equal(selected.url, right.url);
  assert.match(selected.text, /帮我总结[\s\S]+自嘲/u);
  assert.ok(matchesLocalPassage(selected, [right]));
  assert.equal(localFactPassage(point, [wrong]), undefined);
});

it('uses clustered original-language terms to locate the two ILO statements in the named report', () => {
  const point = claim('ILO 2025 年更新认为职业由多项任务组成，任务被自动化未必导致岗位被自动化。',
    'ILO occupational exposure index generative AI tasks automation jobs displacement reinstatement');
  const generic = source('https://www.ilo.org/paper', 'The report analyses the 2025 occupational exposure index for generative AI, automation and job displacement.');
  const brief = source('https://www.ilo.org/brief', 'This policy brief summarizes the generative AI occupational exposure index (May, 2025).\n' +
    'Central to this work is the insight that jobs are a “bundle of tasks”. As such, task automation might, or might not lead to job automation, depending on the importance of a particular task.');
  const selected = localFactPassage(point, [generic, brief]);
  assert.ok(selected);
  assert.equal(selected.url, brief.url);
  assert.match(selected.text, /bundle of tasks[\s\S]+might not lead to job automation/u);
  assert.equal(matchesLocalFactFocus(point, selected), true);
  assert.equal(localFactPassage(point, [generic]), undefined);
  const wrongIssuer = { ...brief, url: 'https://www.ilo.org.example.com/brief' };
  assert.equal(localFactPassage(point, [wrongIssuer]), undefined);
  const ledger = { ledgerId: 'E042', claim_text: '职业由多项任务组成，任务被自动化未必导致岗位被自动化。',
    source_quote: brief.text, url: brief.url, use_boundary: '按文中任务暴露口径。' };
  assert.ok(bilingualLedgerAnchor(point, ledger));
  assert.equal(bilingualLedgerAnchor(point, { ...ledger, url: wrongIssuer.url }), undefined);
});

it('can locate a bound foreign dispatch by its named outlet and a shared translated detail', () => {
  const point = { articleQuote: '城市通讯社的报道里，大家带着帐篷和毛毯。',
    claimText: '现场的居民带着帐篷和毛毯。', suggestedQuery: '现场 帐篷 毛毯 城市通讯社' };
  const row = { ledgerId: 'E042', claim_text: '城市通讯社报道，当地居民带来帐篷和毛毯。',
    source_quote: 'Local residents brought tents and blankets to the shelter on Monday.',
    url: 'https://example.org/dispatch', use_boundary: '仅限现场所见。' };
  assert.ok(bilingualLedgerAnchor(point, row, true));
  assert.equal(bilingualLedgerAnchor(point, row), undefined);
  assert.equal(bilingualLedgerAnchor(point, { ...row, claim_text: '另一家通讯社报道，当地居民带来帐篷和毛毯。' }, true), undefined);
  assert.equal(bilingualLedgerAnchor(point, { ...row, claim_text: '城市通讯社报道，当地居民带来帐篷和食物。' }, true), undefined);
  assert.equal(bilingualLedgerAnchor({ ...point, claimText: '现场的居民都已转移。' }, row, true), undefined);
});

it('finds a saved traditional Chinese source using both the shared detail and the simplified index', () => {
  const point = { articleQuote: '建议增加周末夜市摊位和广场照明，附近居民也能来购物。',
    claimText: '当地建议增加周末夜市摊位和广场照明。', suggestedQuery: '周末 夜市 摊位 照明' };
  const row = { ledgerId: 'E042', claim_text: '增加夜市摊位，改善广场照明，调整周末开放安排。',
    source_quote: '當地代表在會上建議增設週末夜市攤位，改善廣場燈光。另有代表提出不同意見。',
    url: 'https://example.org/brief', use_boundary: '仅为建议。' };
  assert.ok(bilingualLedgerAnchor(point, row, true));
  assert.equal(bilingualLedgerAnchor(point, row), undefined);
  assert.equal(bilingualLedgerAnchor(point, { ...row, source_quote: '另一份會議紀錄只提及山區交通問題。' }, true), undefined);
  assert.equal(bilingualLedgerAnchor(point, { ...row, claim_text: '周末夜市举办花车巡游。' }, true), undefined);
});

it('keeps the OECD labour share and capital share passages together and checks attribution', () => {
  const point = claim('OECD 提出，技术进步即使不减少岗位总数，也可能因资本取得的产出份额更高而压低劳动收入份额。',
    'OECD technological progress labour income share capital output share');
  const heading = 'Technological progress could drive down the labour share even if it does not lead to aggregate job losses';
  const mechanism = 'Higher labour productivity can affect wages, but automation can still depress the aggregate labour share as capital accounts for a higher share of aggregate output.';
  const decoy = source('https://www.oecd.org/related', `${heading}\nThis paper instead discusses the mobility of ageing workers across occupations.`);
  const right = source('https://www.oecd.org/financing', `${heading}\nA paragraph explains the substitution effect.\n${mechanism}`);
  const misattributed = { ...right, url: 'https://www.nber.org/financing' };
  const selected = localFactPassage(point, [decoy, misattributed, right]);
  assert.ok(selected);
  assert.equal(selected.url, right.url);
  assert.ok(selected.text.includes(heading) && selected.text.includes(mechanism));
  assert.equal(localFactPassage(point, [decoy, misattributed]), undefined);
});

it('finds a new issuer without configured aliases and excludes same-topic or misattributed sources', () => {
  const point = claim('ESA 报告称火星雷达回波可由干燥黏土解释。', 'ESA Mars radar echoes dry clay ice interpretation');
  const exact = source('https://www.esa.int/release', 'Mars radar echoes can be explained by dry clay and do not establish ice.');
  const broad = source('https://www.esa.int/other', 'This report examines radar echoes and other observations from the Mars probes.');
  const attributedToAnotherOrganization = { ...exact, url: 'https://www.other.org/release' };
  assert.equal(localFactPassage(point, [broad, attributedToAnotherOrganization, exact])?.url, exact.url);
  assert.equal(localFactPassage(point, [broad, attributedToAnotherOrganization]), undefined);
  const unrelated = claim('新西兰卫生部门的文章描述了手术护理记录。', point.suggestedQuery);
  assert.equal(localFactPassage(unrelated, [exact]), undefined);
});

it('keeps the originally reported NBER threshold when the draft or lookup suggests another number', () => {
  const point = claim('NBER 丹麦研究在头两年内没有测到员工和工作场所层面的收入或工作时长出现超过 20% 的变化。',
    'NBER Denmark earnings and recorded hours first two years 20 percent');
  const right = source('https://www.nber.org/paper', 'We estimate precise null effects on earnings and recorded hours at both the worker and workplace levels, ruling out effects larger than 2% two years after the launch of ChatGPT.');
  const wrong = source('https://www.nber.org/other', 'This working paper examines whether generative AI affects the incidence of unemployment.');
  assert.equal(localFactPassage(point, [wrong, right])?.text, right.text);
  assert.equal(localFactPassage(point, [wrong]), undefined);
});

it('uses the bound original for translated fund and experiment claims instead of generic UBI coverage', () => {
  const background = source('https://example.org/ubi', '全民基本收入为居民提供保障。一份报告讨论居民资格、年度收入、劳动供给、失业者和选择工作的意愿。');
  const alaska = source('https://www.investopedia.com/fund', 'Alaska residents earn an annual dividend from the Alaska Permanent Fund. The fund generates income from the oil and mining sector. Fund revenues are invested in stocks, bonds and private equity.');
  const spanish = source('https://www.degruyterbrill.com/experiment', 'We conducted an experiment in Spain with unemployed job seekers. They received an initial endowment as a participation fee or no initial endowment. In the FEE treatment, they yielded the highest earnings.');
  const topics = [
    [claim('据Investopedia报道，阿拉斯加基金用石油等收入投资股票与债券。', 'Alaska Permanent Fund oil mining stocks bonds'), alaska],
    [claim('参与费组的当场收益最高。', 'Spain UBI participation fee experiment immediate earnings result'), spanish],
  ] as const;
  for (const [point, correct] of topics) {
    const window = localFactPassage(point, [background, alaska, spanish], [correct.url]);
    assert.equal(window?.url, correct.url);
    assert.ok(window && matchesLocalPassage(window, [correct]));
  }
  const unsupported = claim('这项实验发现失业者申请了失业保险。', 'Spain UBI experiment unemployment insurance applications deadlines');
  assert.equal(localFactPassage(unsupported, [background, spanish], [spanish.url]), undefined);
});

it('uses the same speaker and duration in the article and a literal bookmark to locate a title example', () => {
  const url = 'https://example.org/profiles';
  const quote = '“三个月的高原训练让我重新学会分配体力。”夏云说，她在第一次比赛后才懂得调整节奏。';
  const mark = { sourceUrl: url, quote };
  const title: Claim = { ...claim('训练三个月后比赛仍有难处', '训练 夏云', '训练三个月后比赛还难在哪'),
    requireTitleSupport: true, location: 'title', bodyQuote: '训练三个月后，她仍要重新适应比赛。' };
  const body = '夏云谈起了3个月的高原训练，体能是她首先提到的困难。';
  const row = source(url, '这些队员在比赛后接受采访。' + quote);
  const lookup = (text = body, rows = [row], marks = [mark]) => titleDurationExample(title, rows, marks, text);
  const match = lookup()!;
  assert.equal(match.text, quote);
  assert.ok(matchesLocalPassage(match, [row]));
  assert.equal(lookup(body.replace('夏云', '李然')), undefined);
  assert.equal(lookup(body.replace('3个月', '4个月')), undefined);
  assert.equal(lookup(body.replace('高原训练', '游轮假期')), undefined);
  assert.equal(lookup(body, [source(url, quote + quote)]), undefined);
  assert.equal(lookup(body, [source(url, quote.replace('夏云', '李然'))]), undefined);
  assert.equal(lookup(body, [row, source(url+'b', quote)], [mark, { ...mark, sourceUrl: url+'b' }]), undefined);
  assert.equal(lookup(body, [row], [{ ...mark, sourceUrl: url+'b' }]), undefined);
  assert.equal(titleDurationExample({ ...title, bodyQuote: '一次训练以后' }, [row], [mark], body), undefined);
});

it('locates a record and its itemized fields only on receipts naming the same service', () => {
  const rows = ['登记人员后来复查了“江岸通”的维修档案。', '「江岸通」能看到检修时间、工单编号和完工记录。',
    '「北门通」列出检修时间、工单编号和进度。'].map((s, i) => ({
    evidence_id: 'E04' + (i + 1), source_url: 'https://example.org/archive/' + i, claim_text: '档案简讯', source_quote: s,
    use_boundary: '仅限该服务'
  }));
  const receipts = rows.map(r => source(r.source_url, r.source_quote));
  const ledger = ledgerEntries(JSON.stringify({ claims: rows }));
  const title = { articleQuote: '维修档案查得到，为什么还得修？', claimText: '维修档案查得到',
    bodyQuote: '“检修时间、工单编号”都有记录，维修档案查得到。', location: 'title' as const, matchedEvidenceIds: ['E041'], suggestedQuery: '查档' };
  const locate = (input: typeof title, src = receipts) => prepareWithLocalSources(input, 0, ledger, src).matchedEvidenceIds;
  assert.deepEqual(locate(title), ['E041', 'E042']);
  assert.deepEqual(locate({ ...title, matchedEvidenceIds: rows.map(r => r.evidence_id) }), ['E041', 'E042']);
  assert.ok(!locate(title, [receipts[0]!, receipts[2]!]).includes('E042'));
  assert.ok(!locate({ ...title, bodyQuote: '“检修时间、工单编号”都能看到。' }).includes('E042'));
  assert.ok(!locate({ ...title, bodyQuote: '维修档案查得到。另一处也有“检修时间、工单编号”。' }).includes('E042'));
  assert.ok(!locate({ ...title, claimText: '为什么还得修？' }).includes('E042'));
});

it('looks outside the short index for a dated event with a reason before the action', () => {
  const event = '市交通局、市教育局、城东区公交集团联合调整夜班车时刻表';
  const text = '3月21日，' + event + '，起因是周末自习室延长开放。';
  const rows = ['3月21日，市交通局研究夜班车路线。', '3月21日，针对周末自习室延长开放一事，' + event + '。',
    '3月22日，针对周末自习室延长开放一事，' + event + '。'].map((s, i) => ({
      evidence_id: 'E04' + (i + 1), source_url: 'https://example.org/notice/' + i, claim_text: s, source_quote: s, use_boundary: '据公告'
    }));
  const ledger = ledgerEntries(JSON.stringify({ claims: rows }));
  const receipts = rows.map(r => source(r.source_url, r.source_quote));
  const point = { articleQuote: text, claimText: text, location: 'body' as const, suggestedQuery: text, matchedEvidenceIds: ['E041'] };
  const ids = prepareWithLocalSources(point, 0, ledger, receipts).matchedEvidenceIds;
  assert.ok(ids.includes('E042'));
  assert.ok(!ids.includes('E043'));
  assert.ok(!prepareWithLocalSources(point, 0, ledger, [receipts[0]!]).matchedEvidenceIds.includes('E042'));
});

it('recovers a relevant later sentence only in the same saved result as a headline bookmark', () => {
  const url = 'https://example.org/library';
  const quote = '城市新闻记者拍到，文化馆的闭馆检查现场有排长队的读者，还有一些等待接孩子的家长。';
  const detail = '在闭馆检查现场，排长队的读者仍在借阅图书，管理员同意等他们离开再关门。';
  const copy = quote + '\n' + '图书馆自去年起开始试行新版服务时间。'.repeat(27) + '\n' + detail;
  const title = '闭馆时，排长队的读者怎么还在借阅？';
  const point = { ...claim(title, '城市新闻 文化馆 闭馆检查 排长队的读者'), location: 'title' as const, checkReason: 'key_fact' as const,
    candidateEvidenceIds: ['E041'], requireTitleSupport: true as const,
    bodyQuote: '记者在闭馆检查现场看到排长队的读者还在借阅图书。' };
  const mark = { sourceUrl: url, quote };
  const locate = (text: string, receipt = text, marks = [mark]) => {
    const row = { ledgerId: 'E042', url, claim_text: '图书馆闭馆检查', source_quote: text, use_boundary: '只作线索' };
    return linkedTitleLedger(point, [point], [row], [source(url, receipt)], marks).matchedEvidenceIds;
  };
  assert.ok(additionalTitlePassage(point, [source(url, copy)], [mark])?.text.includes(quote));
  assert.deepEqual(locate(copy), ['E042']);
  assert.deepEqual(locate(copy, copy, []), []);
  assert.deepEqual(locate(copy, quote), []);
  assert.deepEqual(locate(copy.replace(detail, '闭馆检查过后，工作人员去餐厅吃饭。')), []);
});
