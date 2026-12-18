import assert from 'node:assert/strict';
import { it } from 'node:test';
import { additionalTitlePassage, boundLocalFactSources, precedingStudy, translatedStudyPassage, attributionContext, bilingualLedgerAnchor, bookmarkedFactPassage, localFactPassage, matchesLocalFactFocus, matchesLocalPassage, quoteAttribution } from '../src/local-fact-passages.js';
import { ledgerEntries } from '../src/fact-ledger-comparison.js';
import { quotedReadingClaims } from '../src/fixed-fact-check.js';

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
    getMaterial: () => m, listRunEvents: () => [event],
  } as unknown as Parameters<typeof boundLocalFactSources>[0], projectId, ledger.id, body.id);
  assert.equal(replay()[0]?.text, material.content);
  assert.ok(replay()[0]?.sourceLabel?.includes(material.sourceAuthor));
  assert.deepEqual(replay(read(11)), []);
  assert.deepEqual(replay(read(8, 'other')), []);
  assert.deepEqual(replay(read(8), { ...material, contentVersionId: 'v2' }), []);
  assert.deepEqual(replay(read(8), { ...material, role: 'illustrative' }), []);
  assert.deepEqual(replay(read(8), material, { ...body, projectId: 'other' }), []);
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
