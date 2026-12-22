import assert from 'node:assert/strict';
import { it } from 'node:test';
import { ledgerEntries } from '../src/fact-ledger-comparison.js';
import { draftStudyBookmarks, readingExcerpt, writingSourceReading, type ResearchReading } from '../src/research-readings.js';
import { reportCorrections, reportHeader } from '../src/report-attribution.js';
import { dateReportSummary, reportTime } from '../src/report-time.js';

it('keeps a period in progress distinct from elapsed time, even without a dateline', () => {
  const url = 'https://example.org/field';
  const dispatch = '许岚是海港维修站的技术员，这是她在青石码头检修吊车的第二个月。';
  const intro = '许岚在海港维修站工作。她去青石码头检修吊车，住宿由班组安排。';
  const check = (body: string, text = dispatch, receipt = text) => reportCorrections(body,
    ledgerEntries(JSON.stringify({ claims: [{ evidence_id: 'E042', source_url: url, source_quote: text }] })),
    [{ url, localKind: 'research', text: receipt }], '2026-12-19');
  for (const phrase of ['她已在那里干了两个月。', '她已经满2个月了。', '她在那里已经干满了两个月。']) {
    const item = check(intro + phrase)[0];
    assert.equal(item?.articleQuote, phrase);
    assert.equal(item?.status, 'UNSUPPORTED');
    assert.equal(item?.matchedEvidenceId, 'E042');
    assert.equal(item?.risk, 'red');
    assert.match(item!.recommendedAction, /第二个月/u);
  }
  for (const phrase of ['她在那里进入第二个月。', '她在那里还没满两个月。', '她干了不到两个月。', '如果她干满了两个月。', '她只在那里干了两周。',
    '她快满两个月了。', '她干满两个月后才能参加考试。', '她准备再干两个月。', '另外，林师傅已在那里干了两个月。', '她的同事已在那里干了两个月。']) {
    assert.deepEqual(check(intro + phrase), [], phrase);
  }
  const asserted = intro + '她已在那里干了两个月。';
  const reprise = '回到许岚工作的码头。受访时，她已经在那里干了两个月。';
  assert.equal(check(asserted + '\n\n' + reprise).length, 2);
  assert.deepEqual(check(reprise), []);
  assert.deepEqual(check(asserted, dispatch, '没有绑定的原报道。'), []);
  assert.deepEqual(check(asserted, dispatch.replace('的第二个月', '满两个月的日子')), []);
  assert.deepEqual(check(asserted, dispatch + '后来许岚在青石码头检修吊车已经满两个月。'), []);
  assert.deepEqual(check(asserted, dispatch, dispatch + '后来她已在那里干了两个月。'), []);
  assert.equal(check(asserted, dispatch, dispatch + '林师傅已在青石码头检修吊车两个月。').length, 1);
  assert.deepEqual(check(intro + '他已经满两个月了。'), []);
  assert.deepEqual(check(intro + '她在那里没干满两个月。'), []);
  assert.deepEqual(check(intro + '她在那里住了两个月。'), []);
  assert.deepEqual(check(intro + '另一位技师也来了。她已在那里干了两个月。'), []);
  assert.deepEqual(check(intro + '林女士也来到这里实习。她已在那里干了两个月。'), []);
  assert.deepEqual(check(intro + '她已经在隔壁学校实习了两个月。'), []);
  assert.deepEqual(check('另一家工厂需要检修货架。她已在那里干了两个月。'), []);
  assert.deepEqual(check(intro + '\n\n她已在那里干了两个月。'), []);
  const other = '陈敏到边境站实习进入第3周，学习换轨。';
  assert.equal(check('陈敏到边境站实习已满三周。', other).length, 1);
  assert.deepEqual(check('张丹到边境站实习已满三周。', other), []);
  assert.deepEqual(check('陈敏在另一家公司兼职已满三周。', other), []);
  assert.deepEqual(check('陈敏到边境站实习已满三周。', other.replace('进入第3周', '已满三周')), []);
  assert.equal(check('陈敏已到边境站实习三个星期。', '这是陈敏到边境站实习的第三周。').length, 1);
  assert.deepEqual(check('陈敏到边境站实习已满三周。', '陈敏到边境站实习的第三周已经结束。'), []);
  assert.deepEqual(check('陈敏到边境站实习还差两天才满三周。', other), []);
  assert.deepEqual(check('陈敏到边境站实习满三周以后才有资格申请。', other), []);
  assert.equal(check('中山隧道维修已持续十二天。', '中山隧道维修进入了第12天。').length, 1);
});

const line = '发稿时间：2024-09-07 06:00:00 来源： 远山日报';
const action = '为了赶上最后一辆班车，值班员把交接本放在了站台。';
const content = ['最后一班车的交接本（走基层）', line, '站台上的交接调查。'.repeat(100), action, '今年3月起，每周五下班后的固定行程是去车站值班。'].join('\n');
const url = 'https://mirror.example/2026/11/16/1';
const source = { localKind: 'research', url, text: content };
const row = { evidence_id: 'E042', source_url: url, source_quote: content.slice(0, 300) };
const rows = ledgerEntries(JSON.stringify({ claims: [row] }));
const sourceQuote = '《海滨晚报》记者在《最后一班车的交接本》中写到，等车的人变多了。';
const next = '《海滨晚报》的报道中，' + action;
const date = '今年3月起，每周五下班后的固定行程是去车站值班。';
const body = [sourceQuote, next, date].join('\n\n');

it('keeps the verbatim origin and dateline with clipped and merged bookmarks from a reprint', () => {
  const reading: ResearchReading = { ...source, finalUrl: url, bodyHash: 'hash', sourceTitle: '一项公交调查',
    sourceType: 'search_excerpt', instructionAuthority: 'none', truncated: false };
  const moments = [action, date].map(quote => ({ quote, sourceUrl: url }));
  const excerpts = moments.map(({ quote }) => readingExcerpt(reading, quote, 20));
  const cards = draftStudyBookmarks(moments, excerpts, [], [reading])!;
  assert.equal(cards.length, 2);
  assert.ok(cards.every(card => card.citationHeader === line));
  assert.equal(cards[1]!.text, undefined);
  assert.ok(cards[0]!.text?.includes(action));
  assert.equal(readingExcerpt(reading, content.slice(0, 12)).citationHeader, undefined);
  const withAuthor = readingExcerpt({ ...reading, text: content.replace(line, line + '\n作者：路平') }, action);
  assert.ok(withAuthor.citationHeader?.includes('远山日报') && withAuthor.citationHeader.includes('作者：路平'));
  assert.equal(reportHeader('他在2021年参加比赛。来源：远山日报'), undefined);
});

it('detects wrong attributions by the named report or the unique action, and resolves relative years at the source', () => {
  const findings = reportCorrections(body, rows, [source], '2026-01-01');
  assert.deepEqual(findings.map(f => f.articleQuote), [sourceQuote, next, date]);
  assert.ok(findings.every(f => f.matchedEvidenceId === 'E042' && f.status === 'CONTRADICTED' && f.risk === 'red'));
  assert.match(findings[0]!.recommendedAction, /远山日报/u);
  assert.match(findings[2]!.recommendedAction, /2024年3月/u);
  const fixed = body.replaceAll('海滨晚报', '远山日报').replace('今年3月', '2024年3月');
  assert.deepEqual(reportCorrections(fixed, rows, [source], '2026-01-01'), []);
  assert.deepEqual(reportCorrections(date, rows, [source], '2024-01-01'), []);
});

it('does not infer a publisher or a year from the host, retrieval date, a different story, a relay or a dated quotation', () => {
  for (const fragment of ['《海滨晚报》转引《远山日报》的报道，' + action, '今年3月起，隔壁的车站改了营业时间。',
    '2024年9月的报道写道：“' + date + '”', '《海滨晚报》报道，第二天又来了一位游客。',
    '《海滨晚报》报道，《另一日报》记者写下了这一幕，' + action]) {
    assert.deepEqual(reportCorrections(fragment, rows, [source], '2026-01-01'), []);
  }
  for (const other of [{ ...source, url: url + 'x' }, { ...source, localKind: 'material' },
    { ...source, text: content.replace(line, '') }]) assert.deepEqual(reportCorrections(body, rows, [other], '2026-01-01'), []);
  const second = { ...source, url: url + 'x', text: content.replace('远山日报', '其他日报') };
  const more = ledgerEntries(JSON.stringify({ claims: [row, { evidenceId: 'E099', source_quote: second.text, source_url: second.url }] }));
  assert.deepEqual(reportCorrections(next, more, [source, second], '2026-01-01'), []);
  assert.deepEqual(reportCorrections(body, ledgerEntries(JSON.stringify({ claims: [{ ...row, evidenceId: 'E011' }] })), [source], '2026-01-01'), []);
});

const dispatch = '城市里的修理铺\n' + line + '\n' +
  '去年2月起，乔春晓每周三下班后都要先接孩子回家、吃晚饭、去修车。\n' +
  '门口的小摊开了又关。'.repeat(105) +
  '8月10日，滨河社区夏季维修站开门，工具很快借空，手锯3分钟借完，电钻4分钟借完，螺丝刀5分钟借完。';
const captured = { ...source, text: dispatch };
const ledger = ledgerEntries(JSON.stringify({ claims: [{ ...row, source_quote: dispatch.slice(0, 900) }] }));
const event = '滨河社区夏季维修站开门后，工具很快借空。手锯3分钟、电钻4分钟、螺丝刀5分钟。';
const attribution = '这是2024年8月10日《远山日报》报道中的情形。';
const reordered = '乔春晓的行程更具体：去年2月起，每周三下班后，她先接孩子回家、吃晚饭，再去修车。';

it('anchors summaries and bookmarks to the printed date and keeps quoted evidence verbatim', () => {
  const raw = '去年2月起，乔春晓每周三下班后都要先接孩子回家、吃晚饭、去修车。';
  const reading: ResearchReading = { ...captured, sourceType: 'search_excerpt', finalUrl: url, bodyHash: 'hash',
    instructionAuthority: 'none', publishedDate: '2030-11-12', truncated: false };
  const excerpt = writingSourceReading(readingExcerpt(reading, raw, 6));
  assert.equal(excerpt.publishedDate, '2024-09-07');
  assert.deepEqual(excerpt.relativeYears, { 去年: 2023 });
  assert.ok(excerpt.text.includes(raw));
  assert.equal(reading.text, dispatch);
  assert.equal(dateReportSummary(reordered.replace('去年', '2030年'), dispatch), reordered.replace('去年', '2023年'));
  assert.equal(dateReportSummary(reordered, dispatch.replace(line, '')), reordered);
  assert.equal(dateReportSummary(reordered.replace('乔春晓', '田晓华'), dispatch), reordered.replace('乔春晓', '田晓华'));
  assert.deepEqual(reportTime('发布时间：2020年2月29日\n前年停运，今年恢复，明年扩建。'),
    { publishedDate: '2020-02-29', relativeYears: { 前年: 2018, 今年: 2020, 明年: 2021 } });
});

it('separates a dateline from the event in a clipped continuation and resolves the year after paraphrasing', () => {
  const prose = [event + attribution, reordered].join('\n\n');
  const issues = reportCorrections(prose, ledger, [captured], '2026-11-01');
  assert.deepEqual(issues.map(c => c.articleQuote), [attribution, reordered]);
  assert.match(issues[0]!.recommendedAction, /2024年9月7日/u);
  assert.match(issues[1]!.recommendedAction, /2023年2月/u);
  assert.deepEqual(issues.map(c => c.matchedEvidenceId), ['E042', 'E042']);
  assert.deepEqual(reportCorrections(prose.replace('8月10日', '9月7日').replace('去年', '2023年'), ledger, [captured], '2026-11-01'), []);
  assert.equal(reportCorrections(reordered.replace('去年', '2026年'), ledger, [captured], '2026-11-01').length, 1);
});

it('does not turn an event date, a direct quote, another person or an ambiguous dateline into a correction', () => {
  for (const prose of ['据《远山日报》报道，2024年8月10日，' + event, '乔春晓当时说：“去年2月起，每周三下班后都要先接孩子回家、吃晚饭、去修车。”',
    reordered.replace('乔春晓', '田晓华'), '2024年8月10日《远山日报》报道了另一件事。', '新闻说的是邻村。' + attribution]) {
    assert.deepEqual(reportCorrections(prose, ledger, [captured], '2026-11-01'), [], prose);
  }
  assert.equal(reportHeader('发布时间：2023-02-29 来源：远山日报')?.year, undefined);
  const ambiguous = { ...captured, text: dispatch + '\n今年2月起，乔春晓每周三下班后都要先接孩子回家、吃晚饭、去修车。' };
  assert.deepEqual(reportCorrections(reordered, ledger, [ambiguous], '2026-11-01'), []);
});

it('pairs a dated byline with its adjacent outlet without treating a meeting time as the publication date', () => {
  const stamp = '时间： 2024-04-29 10:20 作者：林晓';
  const credit = '新闻来源：远山日报';
  const news = (head: string) => reportHeader(['码头换班', head, credit, '今年二月起，夜班提前。'].join('\n'));
  assert.equal(news(stamp)?.outlet, '远山日报');
  assert.equal(news(stamp)?.date, '2024-04-29');
  for (const head of ['时间：2024-04-29 10:20', '会议时间：2024-04-29 10:20 作者：林晓', stamp + '\n来自网友', '活动于2024年举行。'])
    assert.equal(news(head)?.date, undefined);
  assert.equal(news('原文发布时间：2023-12-30 来源：北港日报\n' + stamp)?.outlet, '北港日报');
});

it('uses the issue of the original newspaper ahead of the mirror and reads common mastheads', () => {
  for (const head of [
    '转载平台\n发稿时间：2025-01-03 来源：转发网站\n本报记者 张 某 《北港日报》（2023年12月30日 第 07 版）',
    '转载平台\n发稿时间：2025-01-03 来源：转发网站\n原文发布时间：2023-12-30 来源：北港日报',
    '## 港口的冬天 发布时间：2023-12-30 信息来源：北港日报',
    '# 港口的冬天 2023-12-30 来源：北港日报',
    '# 港口的冬天\n2023-12-30 14:00 来源: 北港日报 北海 举报',
    '港口的冬天\n原文发布时间：2023-12-30 来源：北港日报',
  ]) {
    const original = head + '\n去年3月试点，今年投入使用，明年增设第二条航线。';
    assert.equal(reportHeader(original)?.outlet, '北港日报', head);
    assert.deepEqual(reportTime(original), {
      publishedDate: '2023-12-30', relativeYears: { 去年: 2022, 今年: 2023, 明年: 2024 },
    }, head);
  }
  assert.equal(reportTime('轮渡开通\n2024年3月1日\n去年启动建设。'), undefined);
  assert.equal(reportTime('转载时间：2025-01-03 来源：转发网站\n去年启动建设。'), undefined);
});

it('keeps the signed footer on a clipped excerpt without attributing the mirror’s date to it', () => {
  const ending = '记者：秦宁、黄明\n来源： 北港日报';
  const text = '轮渡恢复通航\n' + action + '船靠岸了。'.repeat(200) + '\n' + ending;
  const clipped = readingExcerpt({ ...source, sourceType: 'search_excerpt', finalUrl: url, bodyHash: 'fixture',
    instructionAuthority: 'none', text, truncated: false }, action, 4);
  assert.equal(clipped.citationHeader, ending);
  assert.equal(reportHeader(text)?.outlet, '北港日报');
  assert.equal(reportTime(text), undefined);
});

it('corrects the report date of a named work without confusing its event date or another person', () => {
  const dated = '据2024年8月10日《城市里的修理铺》报道，' + event;
  const issues = reportCorrections(dated, ledger, [captured], '2026-11-01');
  assert.equal(issues.length, 1);
  assert.match(issues[0]!.recommendedAction, /2024年9月7日/u);
  assert.deepEqual(reportCorrections('据《城市里的修理铺》报道，2024年8月10日，' + event,
    ledger, [captured], '2026-11-01'), []);
  const original = line + '\n金小峰去年2月起每个周末都在码头负责轮渡售票和旅客登记。';
  const different = '陈大田去年2月起每个周末都在码头负责轮渡售票和旅客登记。';
  assert.equal(dateReportSummary(different, original), different);
});
