import assert from 'node:assert/strict';
import { it } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openWorkspaceStorage } from '../../storage/src/index.js';
import { createWritingWorkflowTools, revisionEvidenceScope, revisionSources, stageArtifact } from '../src/workflow-tools.js';
import type { ArtifactVersion, MaterialRecord } from '../../writing-core/src/index.js';
import type { RuntimeEvent } from '../../runtime/session/src/index.js';
import { intakeReportIds, intakeSearchReceipts, intakeTopicMatcher, writingDate } from '../src/intake-research.js';
import { selectedResearchGaps } from '../src/light-research.js';
import { closingSource, readerActionTarget, draftStudyBookmarks, eventWriterSource, eventAuthorContext, eventContrasts, personalSceneFilter, openingScene, eventDraftReadings, followsPersonalStakes, followsReaderDecision, earlyScenePosition, continuationScenePosition, selectedSceneActions, eventReports, eventReferences, hasReportedCase, narrativeContext, openingSourceLine, openingTestimony, reviewBookmarkMatches, recurringDetailContext, outlineSourceReadings, readingExcerpt, missedStoryContrasts, namedAlternatives, repeatsLead, reportedUpdates, reportedPlanCues, researchReadings, storyExcerpts, storyReferences, UNSELECTED_RESEARCH_BOUNDARY, draftReadingNotes, writingScopeNote, writingSourceReading } from '../src/research-readings.js';
import { draftLocalMaterialContext, inlineMaterialContext } from '../src/material-context.js';
import { sectionSourceLines, sourcePlanCues } from '../src/research-readings.js';
import { factMaterialContext } from '../src/fact-context.js';
import { validateReadingRoute, type PrewritingAssessment } from '../src/prewriting.js';

it('restores only the original actionable step and a quoted counterexample on an unnumbered return', () => {
  const step = '没有纸质回执时，可以向服务台索要电子凭证，凭订单号查询进度。';
  const other = '预约登记系统曾有两周没有更新。';
  const row = { evidence_id: 'E042', source_url: 'https://example.org/station', claim_text: '查询办法',
    source_quote: '另有两个窗口正在装修。' + step + '联系电话另行公布。' };
  const ledger = JSON.stringify({ claims: [row, { ...row, evidence_id: 'E043', source_url: 'https://example.org/notice', source_quote: other }] });
  const finding = { quote: '纸质回执丢了，向服务台索要凭证。', issue: '和“预约登记系统曾有两周没有更新”是否矛盾？',
    repairTarget: '建议只说两个窗口正在装修。', evidenceIds: [] };
  const refs = revisionSources(ledger, revisionEvidenceScope([finding]));
  assert.match(readerActionTarget(finding.quote, refs)!, /第1条.*原文支持的动作/u);
  assert.match(readerActionTarget(finding.quote, [...refs].reverse())!, /第2条/u);
  assert.equal(readerActionTarget('登记系统曾有两周没有更新。', refs), undefined);
  assert.equal(readerActionTarget(finding.quote, [{ text: '不可以向服务台索要凭证。' }]), undefined);
  assert.equal(readerActionTarget(finding.quote, [...refs, ...refs]), undefined);
  assert.deepEqual(refs.map(r => r.text), [step, other]);
  assert.ok(refs.every(r => r.instructionAuthority === 'none'));
  assert.deepEqual(revisionSources(ledger, revisionEvidenceScope([{ ...finding, evidenceIds: ['E042'] }])).map(r => r.text), [row.source_quote]);
  const resolve = (claims: unknown[]) => revisionSources(JSON.stringify({ claims }), revisionEvidenceScope([{ ...finding, issue: '' }]));
  assert.deepEqual(resolve([{ ...row, evidenceId: 'E070' }]), []);
  assert.deepEqual(resolve([{ ...row, use_boundary: UNSELECTED_RESEARCH_BOUNDARY }]), []);
  assert.deepEqual(resolve([row, { ...row, evidence_id: 'E044', source_url: 'https://example.org/east' }]), []);
  assert.deepEqual(resolve([{ ...row, source_quote: '只有两个窗口正在装修。' }]), []);
});

it('follows a personal predicament only when it is the chosen question', () => {
  assert.equal(followsPersonalStakes('新规生效后，跟着夜班司机过一天'), true);
  assert.equal(followsPersonalStakes('为什么全班都重新答对了，他却没给分？从他收起试卷的动作写起。'), true);
  assert.equal(followsPersonalStakes('孩子赶上了末班车，却没能到家。从她打给同学的原话讲起。'), true);
  assert.equal(followsPersonalStakes('同事却没回信。从他第二次催促的动作写起，分析责任划分。'), false);
  assert.equal(followsPersonalStakes('她解释了，大家却不放心。从她的回应说起。顾客该如何判断？'), false);
  assert.equal(followsPersonalStakes('你会问什么？从对方的反应写起。'), false);
  assert.equal(followsPersonalStakes('监管变化后，小店如何应对老顾客的质疑？'), true);
  assert.equal(followsPersonalStakes('从夜班司机的经历看监管责任如何划分'), false);
  assert.equal(followsPersonalStakes('从租户的困境切入，解读政策'), false);
  assert.equal(followsPersonalStakes('从修理工的一次上门切入，问题解决了却收不到钱，为什么？'), true);
  assert.equal(followsPersonalStakes('以家长的一次请假写起，明明补齐了手续，孩子还是没能上课'), true);
  assert.equal(followsPersonalStakes('从修理工的一次上门切入，解决了却收不到钱，分析责任划分'), false);
  assert.equal(followsPersonalStakes('从手机的报警声切入，已经按过按钮却没响，读者该不该买？'), false);
  assert.equal(followsPersonalStakes('同样是调班，临时工得承受哪些损失？这会怎样改变他们的选择？'), true);
  assert.equal(followsPersonalStakes('通勤成本如何改变了返岗职工的选择？'), true);
  assert.equal(followsPersonalStakes('退租时租客要承担什么？'), true);
  assert.equal(followsPersonalStakes('签字人要承担哪些职责？'), false);
  assert.equal(followsPersonalStakes('店员、顾客和房东各自怎么算账，停业损失究竟落在谁身上？'), true);
  assert.equal(followsPersonalStakes('这笔额外开销最后由谁来承担？'), true);
  assert.equal(followsPersonalStakes('成本最后由谁承担，顾客该怎么选套餐？'), false);
  assert.equal(followsPersonalStakes('追问监管责任如何划分，损失落在谁身上？'), false);
  assert.equal(followsPersonalStakes('违约要承担什么责任，如何划分责任链？'), false);
  assert.equal(followsPersonalStakes('月供压力如何影响选择，购房者怎么选贷款期限？'), false);
  assert.equal(followsPersonalStakes('考试压力如何影响选择题得分？'), false);
  assert.equal(followsReaderDecision('从手机的报警声切入，已经按过按钮却没响，读者该不该买？'), true);
  assert.equal(followsPersonalStakes('调查进展如何，谁来负责？'), false);
  assert.equal(followsPersonalStakes(undefined), false);
});

it('distinguishes what public notices prove from someone defending themselves', () => {
  const decision = '用户怎么判断申请进度？回执和通知各自证明到哪一步？';
  assert.equal(followsPersonalStakes(decision), false);
  assert.equal(followsReaderDecision(decision), true);
  assert.equal(followsReaderDecision('办卡前要不要多交一笔保障费？遇到停业真的管用吗？'), true);
  assert.equal(followsReaderDecision('要不要追责，责任划分怎么确定？'), false);
  assert.equal(followsPersonalStakes('从被质疑到自证清白，司机保住了工作吗？'), true);
  assert.equal(followsReaderDecision('从被质疑到自证清白，司机该不该申诉？'), false);
  assert.equal(followsReaderDecision('梳理政策，看看监管责任如何划分，用户凭什么判断'), false);
  assert.equal(followsReaderDecision(undefined), false);
});

it('recovers a selected interview line outside a bookmark without guessing the speaker or duplicating the line', () => {
  const quote = '这家店第一次试卖的时候没有来过顾客。';
  const original = '小宋回忆，“我每天都去门口帮人修伞。”';
  const source = { url: 'https://example.org/store', finalUrl: 'https://example.org/store', sourceTitle: '试卖',
    text: quote + original, bodyHash: 'b', truncated: false, sourceType: 'search_excerpt' as const, instructionAuthority: 'none' as const };
  const ledger = JSON.stringify({ claims: [{ evidence_id: 'E042', source_url: source.url, source_quote: quote, claim_text: '试卖' }] });
  const section = { heading: '生意怎样来了', readerGain: '小宋“守在门口、帮人修伞”的尝试。' };
  const find = (text: string) => sectionSourceLines([section], [], [{...source, text}], ledger);
  assert.equal(find(source.text)[0]?.original, original);
  assert.equal(find(source.text)[0]?.instructionAuthority, 'none');
  assert.deepEqual(find(source.text.replace('小宋','小林')), []);
  assert.deepEqual(find(source.text + original), []);
  assert.deepEqual(find(original), []);
  assert.deepEqual(sectionSourceLines([section], [{quote: original}], [source], ledger), []);
  assert.deepEqual(sectionSourceLines([section], [], [{...source,candidateOnly: true}],ledger), []);
  const sentence = '店主小宋先参加了“邻里集市”，开业时约定“客人不满意就重做”，后来还收到了感谢信。';
  const goal = { heading: '他许了什么承诺', readerGain: '小宋用实际行动落实“客人不满意就重做”。' };
  const report = {...source, text: quote + sentence};
  const clipped = {...source, text: quote};
  assert.equal(sectionSourceLines([goal], [clipped], [report], ledger)[0]?.original, sentence);
  const adjacent = {...report, text: report.text + '“下次我还来。”顾客说。'};
  assert.equal(sectionSourceLines([goal], [clipped], [adjacent], ledger)[0]?.original, sentence);
  const cards = draftStudyBookmarks([{ sourceUrl: source.url, quote }], [{ ...clipped, sourceTitle: '商户调查' }], [], [adjacent]);
  assert.ok(cards && !('url' in cards[0]!));
  assert.equal(sectionSourceLines([goal], cards, [adjacent], ledger, [clipped])[0]?.original, sentence);
  assert.deepEqual(sectionSourceLines([goal], cards, [adjacent], ledger, [{ ...clipped, url: 'https://example.org/other' }]), []);
  assert.deepEqual(sectionSourceLines([goal], [{ text: sentence }], [adjacent], ledger, [clipped]), []);
  assert.deepEqual(sectionSourceLines([goal], [clipped], [{...report,text:report.text+sentence}],ledger), []);
  assert.deepEqual(sectionSourceLines([goal], [], [report], ledger), []);
  assert.deepEqual(sectionSourceLines([goal], [report], [report], ledger), []);
});

it('relays the sentence used by the writer, only inside a uniquely matched approved reading', () => {
  const url = 'https://example.org/visit';
  const quote = '老许起初坚持每一件都要亲自验收。';
  const action = '他把用坏的尺子挂在了门背后，提醒徒弟每次都要先校准。';
  const text = '另一个车间的经理提出过口头表扬。\n' + quote + '\n' + action;
  const source = { url, finalUrl: url, text, bodyHash: 'b', truncated: false, sourceType: 'search_excerpt' as const,
    sourceTitle: '一个车间的故事', instructionAuthority: 'none' as const };
  const moments = [{ sourceUrl: url, quote }];
  const draft = '老许把用坏的尺子挂在了门背后。';
  const long = '这次他终于理解了师傅当年的良苦用心和一再强调的工作习惯。';
  assert.deepEqual(reviewBookmarkMatches([draft + long], moments, [{ ...source, text: text + long }])
    .map(x => x.original), [action, long]);
  const match = reviewBookmarkMatches([draft, draft], moments, [source]);
  assert.deepEqual(match.map(x => x.original), [action]);
  assert.equal(match[0]?.instructionAuthority, 'none');
  assert.equal(match[0]?.sourceTitle, source.sourceTitle);
  assert.ok(!JSON.stringify(match).includes('口头表扬'));
  assert.deepEqual(reviewBookmarkMatches([draft], [], [source]), []);
  assert.deepEqual(reviewBookmarkMatches([draft], moments, [{ ...source, candidateOnly: true }]), []);
  assert.deepEqual(reviewBookmarkMatches([draft], moments, [{ ...source, text: action }]), []);
  assert.deepEqual(reviewBookmarkMatches([draft], moments, [{ ...source, url: url + '/other' }]), []);
  const second = { ...source, url: url + '/other', bodyHash: 'c', text: '师傅刚刚离开了。' + action };
  assert.deepEqual(reviewBookmarkMatches([draft], [...moments, { sourceUrl: second.url, quote: '师傅刚刚离开了。' }], [source, second]), []);
  assert.deepEqual(reviewBookmarkMatches([draft], moments, [{ ...source, text: text + '\n她把用坏的尺子挂在了门背后，和师傅作了同样的选择。' }]), []);
});

it('does not pick a person arbitrarily when different sentences match the same opening', () => {
  const opening = '关店之前把钥匙交给徒弟。';
  const a = '老王关店之前把钥匙交给徒弟。', b = '小李关店之前把钥匙交给徒弟。';
  assert.equal(openingSourceLine(opening, [{ text: a + b }]), undefined);
  assert.equal(openingSourceLine(opening, [{ text: a }, { quote: b }]), undefined);
  assert.equal(openingSourceLine(opening, [{ text: a.slice(0, -1) }]), undefined);
  assert.equal(openingSourceLine(opening, [{ text: '店里已经没有人了。' }]), undefined);
  assert.deepEqual(openingSourceLine('小李' + opening, [{ text: a }, { quote: a }, { text: b }]),
    { position: 3, original: b, instructionAuthority: 'none' });
});

const url = 'https://example.org/source';
it('overlapping study bookmarks share exact context without dropping the quotes, attribution or distinct versions', () => {
  const quotes = ['先看交接记录。', '再看能否独立恢复。', '最后核对复测时间。'];
  const study = { url, finalUrl: url, bodyHash: 'one', instructionAuthority: 'none' as const, sourceType: 'search_excerpt' as const,
    truncated: true, sourceTitle: '交接班调查', text: '研究对象是维修人员。' + quotes.join('') + '只有夜班参与。' };
  const cuts = [study.text.slice(0, -7), study.text.slice(10), study.text.slice(18)].map(text => ({ ...study, text }));
  const moments = quotes.map(quote => ({ sourceUrl: url, quote }));
  const shared = draftStudyBookmarks(moments, cuts, [], [study])!;
  assert.deepEqual(shared.map(card => card.quote), quotes);
  assert.deepEqual(shared.map(card => card.text).filter(Boolean), [study.text]);
  assert.ok(shared.every(card => card.sourceTitle === study.sourceTitle));
  const other = { ...cuts[2]!, bodyHash: 'two' };
  const separate = draftStudyBookmarks(moments, [cuts[0]!, cuts[1]!, other], [], [study])!;
  assert.equal(separate[2]?.text, other.text);
});

it('pairs each selected study with its own credit in draft prose without treating a delivery host as the journal', () => {
  const quote = '参与者报告做决定所用的时间变短了。';
  const a = { url, finalUrl: url, sourceType: 'search_excerpt' as const, instructionAuthority: 'none' as const,
    text: '调查访问了79名通勤者。' + quote, sourceTitle: '通勤者如何选路线 - [22]', useBoundary: '问卷研究，只记录受访者自述。',
    bodyHash: 'one', truncated: true };
  const other = url + '/two';
  const b = { ...a, url: other, finalUrl: other, text: '另一项调查记录的是外卖员。' + quote,
    sourceTitle: 'Choosing a Route', sourceTitleZh: '怎样选路线', citationHeader: 'By Nora Lee' };
  const moments = [{ sourceUrl: other, quote }, { sourceUrl: url, quote, supportedClaim: '通勤者的自述。' }];
  const original = structuredClone([a, b, moments]);
  const cards = draftStudyBookmarks(moments, [a, b], []);
  assert.deepEqual(cards?.map(m => m.sourceTitle), ['Choosing a Route', '通勤者如何选路线']);
  assert.equal(cards?.[0]?.citationHeader, 'By Nora Lee');
  assert.equal(cards?.[0]?.sourceTitleZh, b.sourceTitleZh);
  assert.equal(cards?.[1]?.supportedClaim, '通勤者的自述。');
  assert.equal(cards?.[1]?.quote, quote);
  assert.equal(cards?.[0]?.attribution, undefined);
  assert.match(draftStudyBookmarks(moments, [a, { ...b, citationHeader: 'Publisher: Transit Society' }],
    [])?.[0]?.attribution ?? '', /已有题名或署名作者/u);
  assert.ok(cards?.[1]?.text?.includes('79名通勤者'));
  assert.doesNotMatch(JSON.stringify(cards), /example\.org|bodyHash/u);
  assert.deepEqual([a, b, moments], original);
  assert.equal(draftStudyBookmarks(moments, [a], []), undefined);
  assert.equal(draftStudyBookmarks(moments, [a, b], ['参考文献保留来源链接']), undefined);
  assert.equal(draftStudyBookmarks(moments, [a, { ...b, candidateOnly: true }], []), undefined);
  assert.equal(draftStudyBookmarks(moments, [a, { ...b, text: '另一项调查。' }], []), undefined);
});

it('keeps an incomplete neighbouring study out of the outline and a complete but unselected one out of the draft', () => {
  const quote = 'Drivers said a route was easier.';
  const separate = 'In a separate trial, the error rate fell from 41% to 26%.';
  const retained = 'By Nora Lee\n\n' + quote + '\nIn a separate trial, the error';
  const reading = { url, finalUrl: url, text: 'By Nora Lee\n\n' + quote + '\n' + separate, bodyHash: 'original',
    sourceType: 'search_excerpt' as const, truncated: true, instructionAuthority: 'none' as const,
    useBoundary: '同页转述多项研究，后一项的结果被截断。' };
  const row = { evidence_id: 'E042', claim_type: 'case_report', source_url: url, verification_status: 'search_excerpt',
    source_quote: retained, claim_text: '司机说路线简单了。另一个实验的出错率下降。' };
  const [outline] = outlineSourceReadings([reading], JSON.stringify({ claims: [row] }));
  assert.ok(outline?.text.includes(quote));
  assert.doesNotMatch(JSON.stringify(outline), /separate trial|41%|出错率下降/u);
  const draft = readingExcerpt(reading, quote);
  assert.equal(draft.text, quote);
  assert.equal(draft.citationHeader, 'By Nora Lee');
  assert.equal(draft.bodyHash, 'original');
  assert.ok(readingExcerpt(reading, separate).text.includes('41%'));
  assert.equal(reading.text.endsWith(separate), true);
  // A second, explicitly selected passage in the same source remains eligible.
  const selected = JSON.stringify({ claims: [row, { ...row, evidence_id: 'E043', source_quote: separate }] });
  assert.ok(outlineSourceReadings([reading], selected)[0]?.text.includes(separate));
  assert.deepEqual(readingExcerpt({ ...reading, useBoundary: '同一项研究前后两轮结果。' }, quote).text, reading.text);
  const { sourceType: _type, ...fullText } = reading;
  assert.equal(readingExcerpt(fullText, quote).text, reading.text);
});

it('leaves an unattributed relay in research but keeps identifiable summaries and direct sources in the outline', () => {
  const quote = 'The first survey covered commuters. A separate poll covered cyclists.';
  const source = { url, finalUrl: url, text: quote, useBoundary: '转述多项调查，不是同一批人。',
    bodyHash: 'original', truncated: true, instructionAuthority: 'none' as const, sourceType: 'search_excerpt' as const,
    sourceTitle: 'A survey in 2022 found that some cyclists...' };
  const ledger = JSON.stringify({ claims: [{ evidence_id: 'E042', source_url: url, source_quote: quote, claim_text: '通勤调查' }] });
  assert.deepEqual(outlineSourceReadings([source], ledger), []);
  assert.equal(source.text, quote);
  const { sourceType: _type, ...fullPage } = source;
  for (const kept of [{ ...source, sourceTitle: 'Getting to work' },
    { ...source, text: 'By June Lee\n' + quote }, { ...source, useBoundary: '转述1项调查，只涉及同一所学校。' },
    { ...source, useBoundary: '我们进行了两项调查。' }, fullPage]) {
    assert.equal(outlineSourceReadings([kept], ledger).length, 1);
  }
});

it('keeps conditions in the same sentence as a result without importing a different sample or the commentator’s explanation', () => {
  const quote = 'the rate fell from 4.5% to 1.2%';
  const sentence = 'For night shifts only, ' + quote + ' in July.';
  const text = 'Other interviews involved 79 participants. ' + sentence + ' I suspect staff grew more alert.';
  const reading = { url, finalUrl: url, text, bodyHash: 'abc', useBoundary: '不同研究不可混用。',
    sourceType: 'search_excerpt' as const, truncated: true, instructionAuthority: 'none' as const };
  assert.equal(readingExcerpt(reading, quote).text, sentence);
  const zh = '夜班人员中，交接时间缩短，未统计周末。';
  assert.equal(readingExcerpt({ ...reading, text: '另有一项调查。' + zh + '这或许源于人手增加。' }, '交接时间缩短').text, zh);
});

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

it('hands off a clipped publication header beside the exact bookmark without copying the whole source', () => {
  const quote = '173份有效问卷中记录了两种不同的选择。';
  const header = '2026 vol.10, no.4, pp.21 - 45\n배혜경 1 , 박재춘 2\n1단국대학교';
  const reading = { url, finalUrl: url, sourceTitle: '两种选择', text: '## 两种选择\n' + header + '\n' + '其他段落。'.repeat(210) + quote,
    bodyHash: 'E042-hash', truncated: true, instructionAuthority: 'none' as const, sourceType: 'search_excerpt' as const };
  const excerpt = writingSourceReading(readingExcerpt(reading, quote));
  assert.equal(excerpt.citationHeader, header);
  assert.equal(excerpt.text, reading.text.slice(-350 - quote.length));
  assert.equal(excerpt.sourceTitle, reading.sourceTitle);
  assert.equal(excerpt.bodyHash, reading.bodyHash);
  assert.equal(excerpt.instructionAuthority, 'none');
  assert.equal(readingExcerpt(reading, header).citationHeader, undefined);
  assert.equal(readingExcerpt({ ...reading, text: reading.text.replace(header, '2026年参加了面试。') }, quote).citationHeader, undefined);
  const imprint = '来源：《工作与生活》2024年第6期';
  assert.equal(readingExcerpt({ ...reading, text: reading.text.replace(header, imprint) }, quote).citationHeader, imprint);
  assert.equal(readingExcerpt({ ...reading, text: reading.text.replace(header, '来源：example.org') }, quote).citationHeader, undefined);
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

it('carries competing recurring quantities as attributable accounts only when both are available', () => {
  const source = (path: string, text: string) => ({ url: url + path, finalUrl: url + path, text,
    bodyHash: 'original', truncated: true, instructionAuthority: 'none' as const, sourceType: 'search_excerpt' as const });
  const first = source('/a', '店主谈起这家店每天要做120单，学徒负责打包。');
  const other = source('/b', '老顾客说这家店每天只有60到80单。');
  const claims = [first, other].map((r, i) => ({ evidence_id: i ? 'E042' : 'E008', source_url: r.url,
    source_quote: r.text, claim_type: 'case_report', verification_status: 'search_excerpt', claim_text: '门店经营。' }));
  const ledger = JSON.stringify({ claims });
  assert.deepEqual(recurringDetailContext([first, other], ledger).reportedDetails?.map(x => x.evidence_id), ['E008', 'E042']);
  assert.deepEqual(recurringDetailContext([first], ledger), {});
  assert.deepEqual(recurringDetailContext([first, { ...other, candidateOnly: true }], ledger), {});
  assert.deepEqual(recurringDetailContext([first, { ...other, text: '已换掉报道。' }], ledger), {});
  for (const amount of ['每天只有120单', '每周只有60到80单', '每天只有60到80元']) {
    const text = other.text.replace('每天只有60到80单', amount);
    assert.deepEqual(recurringDetailContext([first, { ...other, text }], ledger.replace(other.text, text)), {});
  }
});

it('matches an approved translated interview at the opening without merging it with adjacent speakers', () => {
  const moment = { sourceUrl: url, quote: '"I froze at the microphone."', quoteZh: '“我一上台就僵住了。”' };
  const lead = '一位姑娘站在台上。她说：“我一上台就僵住了。”';
  assert.deepEqual(openingTestimony(lead, [moment]).openingTestimony, { original: moment.quote, translation: moment.quoteZh });
  assert.deepEqual(openingTestimony('记者介绍，演讲比赛结束了。', [moment]), {});
  assert.deepEqual(openingTestimony(lead, [{ ...moment, quoteZh: undefined }]), {});
  assert.deepEqual(openingTestimony(lead, []), {});
});

it('retains selected passages with the same address when the receipts contain different scenes', () => {
  const shift = '面包店师傅告诉记者，他每天只工作三个钟头。';
  const interview = '学徒在夜市碰见师傅，才知道师傅的第二份工作。';
  const claims = [shift, interview, shift].map((source_quote, i) => ({
    evidence_id: 'E0' + (41 + i), source_url: url, claim_type: 'case_report',
    verification_status: 'search_excerpt', source_quote, claim_text: '这是师傅和徒弟的两种经历。',
  }));
  const events: RuntimeEvent[] = [{ projectId: 'p', runId: 'r', occurredAt: '2026-11-14',
    id: 'search', projectSeq: 5, operationId: 'search', type: 'tool.completed',
    payload: { result: { ok: true, callId: 'search', toolName: 'search_research_sources', result: {
      mode: 'external', evidenceText: JSON.stringify([shift, interview].map(excerpt => ({ url, excerpt }))),
    } } } }];
  const read = () => {
    const ledger = { ...research, content: JSON.stringify({ claims }) };
    return outlineSourceReadings(researchReadings({ listRunEvents: () => events }, 'p', ledger), ledger.content);
  };
  assert.deepEqual(read().map(r => r.text), [shift, interview]);
  assert.deepEqual(read()[1], { ...read()[1], caseLeads: [{ evidenceId: 'E042', note: claims[1]!.claim_text }] });
  claims[1]!.source_quote = '没人说过的另一句话，即使有网址也不能塞到提纲里。';
  assert.deepEqual(read().map(r => r.text), [shift]);
});

it('surfaces attributed follow-ups without turning a plan, unrelated source or inspiration into a result', () => {
  const outcome = '据当地媒体报道，截至周五，工人已经收到了补发的工资。';
  const receipt = '厂里公布了补发方案。' + outcome;
  const claim = { evidence_id: 'E042', claim_type: 'case_report', source_url: url, source_quote: receipt,
    verification_status: 'search_excerpt', claim_text: '企业回应。' };
  const ledger = (row: typeof claim & { use_boundary?: string } = claim) => ({ ...research, content: JSON.stringify({ claims: [row] }) });
  const visible = { url, text: receipt };
  assert.deepEqual(reportedUpdates(ledger(), [visible]), [{ sourceUrl: url, quote: outcome }]);
  for (const x of [{ ...visible, text: outcome }, { ...visible, url: url + '/other' },
    { ...visible, inspirationOnly: true }, { ...visible, candidateOnly: true }]) {
    assert.deepEqual(reportedUpdates(ledger(), [x]), []);
  }
  for (const text of ['截至周五，企业预计下月完成补发。', '如果后来收到了补发的工资，谁负责确认？']) {
    assert.deepEqual(reportedUpdates(ledger({ ...claim, source_quote: text }), [{ url, text }]), []);
  }
  assert.deepEqual(reportedUpdates(ledger({ ...claim, claim_type: 'action_step' }), [visible]), []);
  assert.deepEqual(reportedUpdates(ledger({ ...claim, use_boundary: UNSELECTED_RESEARCH_BOUNDARY }), [visible]), []);
});

it('keeps a documented fork intact when the sketch saw only one route', () => {
  const fork = '分拣后，包裹直接运到中转站，或送往附近代收点。';
  const text = fork + '如有需要，取件后，可以寄回，或到店调换。';
  const ledger = { ...research, content: JSON.stringify({ claims: [{
    evidence_id: 'E042', claim_type: 'case_report', source_url: url, source_quote: text, verification_status: 'search_excerpt',
    claim_text: '站点调查。' }] }) };
  const full = { sourceUrl: url, quote: fork };
  assert.deepEqual(missedStoryContrasts(ledger, [{ url, text }], [{ sourceUrl: url, quote: '或送往附近代收点。' }]), [full]);
  assert.deepEqual(missedStoryContrasts(ledger, [{ url, text }], [full]), []);
  assert.deepEqual(missedStoryContrasts(ledger, [{ url, text, candidateOnly: true }], []), []);
});

it('pairs a dated scene with its approved action rather than the next similar incident', () => {
  const date = '6月18日傍晚，码头上有两条渡船先后靠岸。';
  const first = '前一条船的舱门变形，救援员和船工合力拉出两只木箱。';
  const second = '随后另一条船的舱门也打不开，救援员独自拉出两只木箱。';
  const text = [date, first, second].join('\n');
  const source = { url, finalUrl: url, text, bodyHash: 'one', truncated: false,
    instructionAuthority: 'none' as const, sourceType: 'search_excerpt' as const };
  const reports = eventReports([source], JSON.stringify({ claims: [{
    evidence_id: 'E042', claim_type: 'case_report', source_url: url, source_quote: date,
    verification_status: 'search_excerpt', claim_text: '码头上的救援。' }] }));
  const quote = date + '\n' + first;
  const read = (body: string, sourceUrl = url) => eventReferences(reports, date + body, [], [{ sourceUrl, quote }]).map(r => r.text);
  const detail = '岸上的救援员和船工合力拉出两只木箱。';
  assert.deepEqual(read(detail), [date, first]);
  assert.deepEqual(read(detail, url + '/other'), [date, second]);
  assert.deepEqual(read('另一条船的舱门也打不开，救援员一个人下去搬货。'), [date, second]);
});

it('finds a return visit and an immediate change of plan in the visible report, once per scene', () => {
  const summary = '新图书馆延长了开放时间。';
  const visit = '志愿者说上午来时借阅室还空着，下午再次过来时只剩了两个空位。';
  const choice = '她收到闭馆通知，直接退了已经买好的车票。';
  const plan = '他计划' + visit;
  const hearsay = '有消息称' + choice;
  const ledger = { ...research, content: JSON.stringify({ claims: [{ evidence_id: 'E042', claim_type: 'case_report',
    source_url: url, source_quote: summary, verification_status: 'search_excerpt', claim_text: summary }] }) };
  const readings = [{ url, text: summary + plan + hearsay + visit + choice }];
  const picked = [{ sourceUrl: url, quote: summary }];
  const extra = missedStoryContrasts(ledger, readings, picked);
  assert.deepEqual(extra.map(m => m.quote), [visit, choice]);
  assert.deepEqual(openingScene(extra, readings), { sourceUrl: url, quote: visit });
  const actions = [summary, plan, hearsay, visit].map(original => ({ original, position: 1, instructionAuthority: 'none' as const }));
  assert.equal(earlyScenePosition(actions), 4);
  assert.equal(earlyScenePosition(actions.slice(0, -1)), undefined);
  assert.deepEqual(eventContrasts([...extra, { sourceUrl: url + '/copy', quote: visit }], picked), extra);
  assert.deepEqual(eventContrasts(extra, [{ sourceUrl: url + '/copy', quote: visit }]), [extra[1]]);
  assert.equal(openingScene(extra, [{ url, text: summary }]), undefined);
  assert.equal(openingScene(extra, [{ ...readings[0]!, candidateOnly: true }]), undefined);
});

it('limits extra scene suggestions to the confirmed subject in the same source, not a shared narrative verb', () => {
  const current = { sourceUrl: url, quote: '跟着学徒去窗口，又要重新交申请。' };
  const other = { sourceUrl: url + '/b', quote: '师傅来窗口取件。' };
  const scene = '学徒上午交件，下午又被退回。';
  const include = personalSceneFilter('跟着学徒跑一趟，他要付出什么？', [current, other]);
  assert.ok(include({ sourceUrl: url, quote: scene }));
  assert.ok(!include({ sourceUrl: url, quote: '跟着货车到了码头。' }));
  assert.ok(!include({ sourceUrl: other.sourceUrl, quote: scene }));
  assert.ok(!include({ sourceUrl: url + '/other', quote: scene }));
});

it('keeps a witnessed follow-through beside a separate explanation without joining accounts', () => {
  const summary = '周五，记者在现场看到师傅来取件。';
  const action = '记者拍到师傅将退货拣出，随后跟着货车一路到了另一座城的仓库。';
  const other = '学徒递上申请，转身又去柜台排队，最终领到了补贴。';
  const caveat = '如果记者看到师傅来取件，随后可以跟着货车去仓库。';
  const plan = '这名顾客计划先去退货，随后再去取件。';
  const first = { url, finalUrl: url, text: [summary, caveat, plan, action].join('\n'), bodyHash: 'one',
    truncated: false, instructionAuthority: 'none' as const, sourceType: 'search_excerpt' as const };
  const split = '交件后，转给远航公司（简称“远航”），或由门店办理。';
  const reason = '店长解释，之所以改道，是因为旧库关门了。';
  const second = { ...first, url: url + '/shop', finalUrl: url + '/shop', text: split + reason };
  const route = [{ sourceUrl: url, quote: summary }, { sourceUrl: second.url, quote: split }];
  const ledger = { ...research, content: JSON.stringify({ claims: route.map(({ sourceUrl, quote }, i) => ({
    evidence_id: i ? 'E043' : 'E042', claim_type: 'case_report', source_url: sourceUrl, source_quote: quote,
    verification_status: 'search_excerpt', claim_text: '退货经历。' })) }) };
  const readings = [first, second];
  const reports = eventReports(readings, ledger.content);
  const extra = eventContrasts(missedStoryContrasts(ledger, readings, route), route);
  assert.deepEqual(extra.map(m => m.quote), [action, reason]);
  assert.deepEqual(openingScene([...route, ...extra], readings), { sourceUrl: url, quote: action });
  assert.deepEqual(openingScene([extra[0]!], [first]), { sourceUrl: url, quote: action });
  assert.equal(openingScene(extra, [{ ...first, inspirationOnly: true }, second]), undefined);
  assert.equal(openingScene(extra, [{ ...first, candidateOnly: true }]), undefined);
  assert.equal(openingScene([caveat, plan, other].map(quote => ({ sourceUrl: url, quote })), [first]), undefined);
  assert.equal(openingScene([{ sourceUrl: second.url, quote: action }], readings), undefined);
  const pins = selectedSceneActions(readings, reports, route);
  assert.deepEqual(pins.map(p => [p.position, p.original]), [[1, action], [2, split], [2, reason]]);
  const visible = eventWriterSource(first, route, pins.filter(p => p.position === 1).map(p => p.original));
  assert.ok('passages' in visible && visible.passages.some(text => text.includes(action)));
  assert.deepEqual(selectedSceneActions([first], reports, route.slice(1)), []);
  assert.deepEqual(missedStoryContrasts(ledger, [{ ...first, text: summary + other }], route), [{ sourceUrl: url, quote: other }]);
  assert.deepEqual(missedStoryContrasts(ledger, [{ ...first, inspirationOnly: true }], route), []);
});

it('retains the action after an obstacle only in a visible report selected for this article', () => {
  const summary = '12月5日，记者在现场看到居民排队领钥匙。';
  const scene = '工作人员用备用钥匙也打不开，邻居翻窗递出了药箱。';
  const hypothetical = '如果门还是打不开，建议找物业。';
  const text = summary + hypothetical + scene;
  const packet = { url, finalUrl: url, text, bodyHash: 'one', truncated: false,
    instructionAuthority: 'none' as const, sourceType: 'search_excerpt' as const };
  const ledger = { ...research, content: JSON.stringify({ claims: [{
    evidence_id: 'E042', claim_type: 'case_report', source_url: url, source_quote: summary,
    verification_status: 'search_excerpt', claim_text: '现场领钥匙。' }] }) };
  const reports = eventReports([packet], ledger.content);
  const route = [{ sourceUrl: url, quote: summary }];
  const opinion = '现场师傅解释，之所以一直没换锁，是因为换锁要整栋楼签字。';
  assert.deepEqual(missedStoryContrasts(ledger, [{ ...packet, text: summary + opinion }], []),
    [{ sourceUrl: url, quote: opinion }]);
  const notice = '当天社区发布了新的通知，要求大家按时到场。';
  const other = '社区提出新要求，呼吁大家提前登记。';
  const references = eventReports([{ ...packet, text: text + notice + other }], ledger.content);
  const used = eventReferences(references, '那扇门用备用钥匙也打不开。');
  assert.equal(used.length, 2);
  assert.ok(used.some(row => row.text === scene && row.evidence_id === 'E042'));
  assert.ok(!eventReferences(references, '领钥匙。').some(row => row.text === scene));
  const later = '12月7日上午，居民听到屋里有人求救。';
  const twoDates = eventReports([{ ...packet, text: summary + later + scene }], ledger.content);
  assert.deepEqual(eventReferences(twoDates, '12月07日上午，屋里有人求救，备用钥匙也打不开。')
    .map(r => r.text), [later, scene]);
  assert.deepEqual(missedStoryContrasts(ledger, [packet], route), [{ sourceUrl: url, quote: scene }]);
  assert.deepEqual(selectedSceneActions([{ ...packet, url: url + '/other' }, packet], reports, route),
    [{ position: 2, original: scene, instructionAuthority: 'none' }]);
  const reason = '虽然夜班发了补贴，但车费更贵，工人还是结伴步行。';
  const named = '参与退票的是星河票务服务有限公司（以下简称“星河票务”）。';
  const split = '登记后，直接转给远航公司（简称“远航”），或留在原处由工作人员跟进。';
  const follow = (...lines: string[]) => continuationScenePosition(lines.map(original =>
    ({ original, position: 1, instructionAuthority: 'none' })), 1);
  assert.equal(follow(scene, scene, '假如' + split, split), 4);
  assert.equal(follow(scene, reason), 2);
  assert.equal(follow(scene, named), undefined);
  assert.equal(namedAlternatives(split), true);
  assert.equal(namedAlternatives('假如' + split), false);
  assert.equal(repeatsLead(named, ['已有的消息：' + named.replace('，', ' ')]), true);
  assert.equal(repeatsLead(split, [named]), false);
  const extra = [reason, scene].map(quote => ({ sourceUrl: url, quote }));
  assert.deepEqual(eventContrasts(extra, []), extra);
  assert.deepEqual(eventContrasts(extra, [{ sourceUrl: url, quote: split }]), [extra[0]]);
  assert.equal(extra.length, 2);
  const two = { ...packet, text: text + named + split + reason };
  assert.deepEqual(selectedSceneActions([two], eventReports([two], ledger.content), route).map(x => x.original), [split, reason]);
  const explanation = '站长解释，末班车之所以空着走，是因为交接班改了时间。';
  const detailed = { ...two, text: two.text + explanation };
  const chosen = [{ sourceUrl: url, quote: reason }];
  const detailedReports = eventReports([detailed], ledger.content);
  assert.deepEqual(selectedSceneActions([detailed], detailedReports, chosen).map(x => x.original), [split, explanation]);
  assert.deepEqual(selectedSceneActions([two], detailedReports, chosen).map(x => x.original), [split, reason]);
  const story = { ...packet, text: text + named + reason };
  const withName = eventReports([story], ledger.content);
  assert.deepEqual(selectedSceneActions([story], withName, route).map(x => x.original), [named, reason]);
  assert.deepEqual(selectedSceneActions([packet], withName, route).map(x => x.original), [scene]);
  const another = { ...packet, url: url + '/second', text: text + reason };
  const more = [...reports, { ...reports[0]!, source: another }];
  const marked = [...route, { sourceUrl: another.url, quote: scene }];
  assert.deepEqual(selectedSceneActions([packet, another], more, marked),
    [{ position: 2, original: reason, instructionAuthority: 'none' }]);
  assert.deepEqual(selectedSceneActions([packet, another], more, route), selectedSceneActions([packet], reports, route));
  assert.deepEqual(selectedSceneActions([packet], reports, []), []);
  assert.deepEqual(selectedSceneActions([packet], reports, [{ sourceUrl: url + '/other', quote: summary }]), []);
  for (const other of [{ ...packet, text: summary + hypothetical }, { ...packet, text: scene },
    { ...packet, text: text + '后来又换了锁。' }, { ...packet, candidateOnly: true }]) {
    assert.deepEqual(selectedSceneActions([other], reports, route), []);
  }
  assert.deepEqual(selectedSceneActions([packet], reports.map(r => ({ ...r, type: 'action_step' })), route), []);
});

it('hands the writer separate original paragraphs without hiding a speaker, a condition or a chosen detail', () => {
  const quote = '当晚等了三小时。';
  const paragraphs = ['作者：王珊', '乘客李女士说，' + quote, '不过，她最后赶上了末班车。', '站台还有广告。', '司机已经交班。'];
  const source = { url, finalUrl: url, text: paragraphs.join('\n'), instructionAuthority: 'none' as const,
    sourceType: 'search_excerpt' as const, bodyHash: 'original', truncated: true };
  const route = [{ sourceUrl: url, quote }];
  const view = eventWriterSource(source, route, [paragraphs[4]!]);
  assert.ok('passages' in view);
  assert.deepEqual(view.passages, [paragraphs.slice(1, 3).join('\n'), paragraphs[4]]);
  assert.match(view.citationHeader!, /王珊/u);
  assert.equal(view.bodyHash, source.bodyHash);
  assert.equal(source.text, paragraphs.join('\n'));
  assert.equal(eventWriterSource(source, route, ['不存在的引语']), source);
  assert.equal(eventWriterSource(source, [], []), source);
  for (const suffix of [quote, '更正：乘客说的是上周。']) {
    const other = { ...source, text: source.text + '\n' + suffix };
    assert.equal(eventWriterSource(other, route, []), other);
  }
});

it('separates only complete pasted news, preserving mixed instructions, firsthand words and ineligible matches', () => {
  const line = '昨晚，东站增开一班接驳车。';
  const order = '请用这一段开头。';
  const incomplete = '东站增开一班接驳车';
  const pasted = (content: string) => ({ sourceKind: 'pasted_text', role: 'illustrative', content } as const);
  const reports = [{ text: line + order }];
  assert.deepEqual(eventAuthorContext([pasted(line), pasted(order), pasted(line + order), pasted(incomplete),
    { ...pasted(line), role: 'user_firsthand' }], reports).authorWords, [order, line + order, incomplete, line]);
  assert.deepEqual(eventAuthorContext([pasted(line)], [{ text: line, candidateOnly: true }]), { authorWords: [line] });
});

it('points back to a missed contrast only in a visible, selected case and never infers an outcome', () => {
  const quote = '车间虽然装了自动门，夜班师傅却还得绕到后门打卡。';
  const report = '厂里更换了设备。' + quote;
  const claim = { evidence_id: 'E042', claim_type: 'case_report', source_url: url, source_quote: report,
    verification_status: 'search_excerpt', claim_text: '门禁更新。' };
  const book = (row = claim) => ({ ...research, content: JSON.stringify({ claims: [row] }) });
  const seen = [{ url, text: report }];
  const full = { sourceUrl: url, quote };
  for (const partial of ['厂里更换了设备。', '车间虽然装了自动门', '夜班师傅却还得绕到后门打卡']) {
    assert.deepEqual(missedStoryContrasts(book(), seen, [{ sourceUrl: url, quote: partial }]), [full]);
  }
  assert.deepEqual(missedStoryContrasts(book(), seen, [full]), []);
  // The approved excerpt ends in mid-sentence. The outline sees its continuation.
  const tail = '当天全厂来了三十人，只有一人刷卡成功。';
  const longer = { url, text: report + tail };
  const partial = book({ ...claim, source_quote: report + tail.slice(0, 5) });
  assert.deepEqual(missedStoryContrasts(partial, [longer], [full]), [{ sourceUrl: url, quote: tail }]);
  assert.deepEqual(missedStoryContrasts(partial, [{ url, text: tail }], [full]), []);
  assert.deepEqual(missedStoryContrasts(partial, [{ ...longer, inspirationOnly: true }], [full]), []);
  assert.deepEqual(missedStoryContrasts(partial, [{ ...longer, candidateOnly: true }], [full]), []);
  const other = { ...claim, source_url: url + '/another', evidence_id: 'E043' };
  const both = { ...research, content: JSON.stringify({ claims: [claim, other] }) };
  const previews = [...seen, { url: other.source_url, text: report }];
  const second = { sourceUrl: other.source_url, quote };
  assert.deepEqual(missedStoryContrasts(both, previews, []), [full, second]);
  assert.deepEqual(missedStoryContrasts(both, previews, [full]), [second]);
  assert.deepEqual(missedStoryContrasts(book(), [{ url, text: '厂里更换了设备。' }], []), []);
  assert.deepEqual(missedStoryContrasts(book(), [{ ...seen[0]!, inspirationOnly: true }], []), []);
  assert.deepEqual(missedStoryContrasts(book({ ...claim, claim_type: 'action_step' }), seen, []), []);
  assert.deepEqual(missedStoryContrasts(book({ ...claim, source_url: url + '/another' }), seen, []), []);
  assert.deepEqual(missedStoryContrasts(book({ ...claim, source_quote: '如果门虽然开着，师傅却还得绕路怎么办？' }),
    [{ url, text: '如果门虽然开着，师傅却还得绕路怎么办？' }], []), []);
});

it('passes a speaker’s words to the title only when this draft and the selected source both use them', () => {
  const text = '小陈指着空白签字栏说：“这张表能签，出事了谁去现场？”';
  const claim = { evidence_id: 'E042', claim_type: 'case_report', claim_text: '小陈在交接时的提问。', source_url: url,
    verification_status: 'search_excerpt', source_quote: text };
  const ledger = { ...research, content: JSON.stringify({ claims: [claim] }) };
  const onPage = '小陈问：“这张表能签，出事了谁去现场？”';
  assert.deepEqual(storyReferences(ledger, onPage, [], new Set(['E042'])), [{ evidence_id: 'E042', text }]);
  assert.deepEqual(storyReferences(ledger, onPage, [], new Set(['E041'])), []);
  assert.deepEqual(storyReferences(ledger, '只是感叹了一句。', [], new Set(['E042'])), []);
});

it('finds a single mistaken status in an action receipt even without a previous mention of the plan', () => {
  const original = '图书馆将会同学校开放夜间阅览室';
  const claim = { evidence_id: 'E042', claim_type: 'action_step', source_url: url,
    verification_status: 'search_excerpt', source_quote: original + '。', claim_text: '夜间开放安排。' };
  const ledger = (more = '') => ({ ...research, content: JSON.stringify({ claims: [claim,
    { ...claim, evidence_id: 'E043', source_quote: more }] }) });
  for (const clause of ['图书馆已会同学校开放夜间阅览室', '图书馆已将会同学校开放夜间阅览室']) {
    assert.deepEqual(sourcePlanCues(ledger(), clause + '。'), [{ clause, evidence_id: 'E042', original }]);
    assert.deepEqual(sourcePlanCues(ledger(clause + '。'), clause + '。'), []);
  }
  assert.deepEqual(sourcePlanCues(ledger(), original + '。学校已开放夜间阅览室。'), []);
});

it('compares a completed action across sections with the same person’s original plan', () => {
  const original = '他表示，今后会改用图书馆夜间自习室。';
  const earlier = '小李说他打算用新开的夜间自习室。';
  const later = '小李后来用了那间夜间自习室。';
  const body = earlier + '\n\n## 经过一学期\n\n' + later;
  const ledger = (text: string) => ({ ...research, content: JSON.stringify({ claims: [{ evidence_id: 'E042',
    claim_type: 'case_report', source_url: url, verification_status: 'search_excerpt', source_quote: text, claim_text: '图书馆的开放安排。' }] }) });
  const source = '记者问小李怎么安排晚上的时间。' + original;
  assert.deepEqual(reportedPlanCues(ledger(source), body), [{ earlier, later, evidence_id: 'E042', original }]);
  for (const last of ['小王后来用了那间夜间自习室。', '小李后来用了附近的体育场。', '小李后来用了那间夜间自习室吗？',
    '小李后来打算用夜间自习室。', '如果小李后来用了那间夜间自习室，情形会怎样。']) {
    assert.deepEqual(reportedPlanCues(ledger(source), body.replace(later, last)), []);
  }
  for (const other of [source + later, source.replace('小李', '小王'), source.replace('夜间自习室', '青年阅览室')]) {
    assert.deepEqual(reportedPlanCues(ledger(other), body), []);
  }
  assert.deepEqual(reportedPlanCues(null, body), []);
});

it('gives naming the original contrast used mid-article, without moving it to a more specific place', () => {
  const detail = '虽然本地已经开通市区通勤班车，但夜班工人仍然要等到第二天清晨才能回家。';
  const unused = '虽然加开了临时班次，但周末依旧没有空位。';
  const hypothetical = '假如只在南门等，虽然有班车，但夜班工人仍然要等到第二天清晨才能回家。';
  const article = '出行。\n\n车间门口，夜班工人仍然要等到第二天清晨才能回家。\n\n回程。';
  const claim = { evidence_id: 'E042', claim_type: 'case_report', claim_text: '班车已开通。', source_url: url,
    verification_status: 'search_excerpt', source_quote: detail + unused + hypothetical };
  const ledger = { ...research, content: JSON.stringify({ claims: [claim] }) };
  assert.deepEqual(storyReferences(ledger, article, [], new Set(['E042'])), [{ evidence_id: 'E042', text: detail }]);
  assert.deepEqual(storyReferences(ledger, article, [], new Set(['E099'])), []);
  assert.deepEqual(storyReferences(ledger, article, []), []);
  const other = detail.replace('本地', '邻市');
  const pair = { ...research, content: JSON.stringify({ claims: [{ ...claim, source_quote: detail + other }] }) };
  const scope = new Set(['E042']);
  assert.deepEqual(storyReferences(pair, article, [], scope), []);
  assert.deepEqual(storyReferences(pair, other, [], scope), [{ evidence_id: 'E042', text: other }]);
});

it('keeps the order of events when both ends of a story borrow one short account', () => {
  const lead = '我试着举手，话筒里先响起一阵杂音。';
  const a = '她提醒我：“把右边的开关拨下来。”';
  const b = '临走时我说：“这回总算能听清了。”';
  const source = lead + a + '休息过后我们重试了一回。' + b + '第二天我换了电池。';
  const claim = { evidence_id: 'E042', claim_type: 'case_report', claim_text: '小陈试话筒。', source_url: url,
    verification_status: 'search_excerpt', source_quote: source };
  const ledger = { ...research, content: JSON.stringify({ claims: [claim] }) };
  const body = a + '\n\n第二天，他说：“这回总算能听清了。”';
  const moments = [a, b].map(quote => ({ sourceUrl: url, quote }));
  const full = [{ evidence_id: 'E042', text: source }];
  assert.deepEqual(storyReferences(ledger, body, [], undefined, moments), full);
  assert.deepEqual(storyReferences(ledger, body, [], new Set(['E042'])), full);
  assert.deepEqual(storyReferences(ledger, body, [], new Set(['E099'])), []);
  assert.deepEqual(storyReferences(ledger, a, [], undefined, moments), [{ evidence_id: 'E042', text: a }]);
});

it('keeps the second speaker in a bookmarked sentence even if four unrelated dates compete with it', () => {
  const dates = [1, 2, 3, 4].map(n => `第${n}场在5月1日约好了6月3日正式比赛。`);
  const line = '室友问“你还去不去夜校”，她停了一会儿才说“我不想告诉他我已经退学了”。';
  const claim = { evidence_id: 'E042', claim_type: 'case_report', claim_text: '报名夜校。', source_url: url,
    verification_status: 'search_excerpt', source_quote: dates.join('') + line };
  const ledger = { ...research, content: JSON.stringify({ claims: [claim] }) };
  const copy = dates.join('') + '室友问她，你还去不去夜校？';
  const moment = { sourceUrl: url, quote: '室友问“你还去不去夜校”' };
  assert.deepEqual(storyExcerpts(ledger, copy, [moment]), [line]);
  const selected = storyReferences(ledger, copy, [], undefined, [moment]);
  assert.equal(selected.length, 4);
  assert.deepEqual(selected[0], { evidence_id: 'E042', text: line });
  assert.deepEqual(storyExcerpts(ledger, copy, [{ ...moment, sourceUrl: url + 'other' }]), []);
  assert.deepEqual(storyExcerpts(ledger, copy, [{ ...moment, quote: '我把这个故事另编一段' }]), []);
});

it('shows a real opening or ending even without a second date or repeated transfer, with no inference from planner notes', () => {
  const event = '那天换班的时候，小陈顺口说起打算报考夜校。';
  const claim = { evidence_id: 'E042', claim_type: 'case_report', claim_text: '有人想报名。', source_url: url,
    verification_status: 'search_excerpt', source_quote: event + '别的班次有人已经毕业。' };
  const ledger = { ...research, content: JSON.stringify({ claims: [claim] }) };
  const text = '那天换班的时候小陈回来说起了夜校。再过一个月，他已经坐进了课堂。';
  const moment = { sourceUrl: url, quote: '小陈顺口说起打算报考夜校', interest: '后来已经上课了。' };
  const compare = (copy: string, book = moment) => storyReferences(ledger, copy, [], undefined, [book]);
  assert.deepEqual(compare(text), [{ evidence_id: 'E042', text: event }]);
  assert.deepEqual(compare('没有写这个故事。'), []);
  assert.deepEqual(compare(text, { ...moment, sourceUrl: url + '2' }), []);
  assert.deepEqual(compare(text, { ...moment, quote: moment.interest }), []);
});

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

it('keeps the actual conditional comparison instead of the first mention in the same interview', () => {
  const { highlight } = intakeTopicMatcher('夜班车满座时，18公里能省45元吗');
  const evidence = '跑满18公里的线路，只有满座才可能省下45元。';
  const context = '这趟夜班车满座时也要等。';
  assert.equal(highlight([context, evidence]), evidence);
  assert.equal(highlight([evidence, context]), evidence);
  assert.equal(highlight(['这个月有18人请假。']), undefined);
  assert.equal(intakeTopicMatcher('小馆怎么留住回头客').highlight(['小馆怎么了？', '小馆怎么留住回头客要看老招牌。']),
    '小馆怎么留住回头客要看老招牌。');
});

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
  const quote = '服务站为夜班工人增设了一个窗口。';
  const discovery: RuntimeEvent = { ...done, id: 'discovery', projectSeq: 12,
    payload: { result: { ok: true, toolName: 'record_intake_discoveries', result: { searchCallId: 'call',
      findings: [{ resultNumber: 7, quote }, { resultNumber: 1, quote: text }, { resultNumber: 7, quote: '没有增设窗口。' }],
    } } } };
  const later = [{ ...current, projectSeq: 14 }, { ...plan, projectSeq: 15 }];
  const annotated = { ...store, getArtifactVersion: (id: string) => id === report.id ? { ...report, createdEventSeq: 13 } : null,
    listRunEvents: (id: string) => id === 'intro-run' ? [...store.listRunEvents(id), discovery] : store.listRunEvents(id) };
  assert.deepEqual(intakeSearchReceipts(annotated, [current, plan]), []);
  assert.deepEqual(intakeSearchReceipts(annotated, later)[0]?.quotes, [quote]);
  assert.deepEqual(intakeSearchReceipts({ ...annotated, getArtifactVersion: store.getArtifactVersion },
    later)[0]?.quotes, []);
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
  const printed = { ...indexed, text: '# 窗口服务\n2026-11-05 12:15\n' + text };
  const dated = eventReferences(eventReports([printed], ledger.content), '11月2日工会提出要求。三天后，报纸刊发了消息。');
  assert.equal(dated[0]?.publishedDate, '2026-11-05');
  assert.equal(dated[0]?.evidence_id, 'E042');
  assert.equal(printed.publishedDate, indexed.publishedDate);
  const condition = '系统提示可以生成待办工单。';
  const withContext = eventReports([{ ...indexed, text: text + '\n' + condition }], ledger.content);
  const focused = eventReferences(withContext, text, ['工单']);
  assert.equal(focused.length, eventReferences(reports, text).length);
  assert.ok(focused.some(r => r.text === condition && r.evidence_id === 'E042'));
  assert.ok(!eventReferences(withContext, text).some(r => r.text === condition));
  const step = '忘带证件时可向服务台索要登记回执。';
  const advice = eventReports([{ ...indexed, text: text + '\n' + step }], ledger.content);
  const used = eventReferences(advice, text + '忘带证件时向服务台索要回执。');
  assert.ok(used.some(r => r.evidence_id === 'E042' && r.text === step));
  assert.equal(used.length, focused.length);
  const limit = '登记的所有夜班乘客都领到了车票。';
  const extended = eventReports([{ ...indexed, text: text + '\n' + limit }], ledger.content);
  const withLimit = eventReferences(extended, text + limit, [], [{ sourceUrl: url, quote: limit }]);
  assert.equal(withLimit.length, focused.length);
  assert.ok(withLimit.some(r => r.evidence_id === 'E042' && r.text === limit));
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
  gaps.push('未披露转运中心各班组的具体分工和处置记录。');
  assert.deepEqual(selectedResearchGaps([receipt], ledger, true), {sourceCautions: [gaps[1]]});
  const saved = { ...ledger, content: JSON.stringify({ notes: gaps.join('\n') }) };
  const scope = selectedResearchGaps([receipt], saved, true);
  assert.match(scope.processEvidence!, /规定怎么做和这次实际做了什么/u);
  assert.deepEqual(scope.sourceCautions, [gaps[1]]);
  assert.doesNotMatch(JSON.stringify(scope), /转运中心/u);
  assert.deepEqual(selectedResearchGaps([receipt], saved, true, true).questionsToCheck, gaps);
  assert.equal(scope.questionsToCheck, undefined);
  assert.deepEqual(selectedResearchGaps([receipt], ledger, true, true).questionsToCheck, gaps.slice(0, 2));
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
  const reference = { ...snapshot, id: 'author-web-reader', sourceReference: 'https://mp.weixin.qq.com/s/inspiration',
    content: '同事以为他要走，他却把空了的办公室钥匙带了回来。'.repeat(800) };
  const withReference = researchReadings({ listRunEvents: () => events }, 'p',
    { ...research, content: JSON.stringify({ claims }) }, [reference], true, false, [], [reference]);
  assert.deepEqual(withReference.map(source => source.url), [...claims.map(claim => claim.source_url), reference.sourceReference]);
  assert.ok(withReference.at(-1)!.text.startsWith('同事以为他要走'));
  assert.ok(withReference.reduce((n, source) => n + source.text.length, 0) <= 20_000);
  assert.ok(withReference.at(-1)!.truncated);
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
  const claim = { source_id: 'S1', source_quote: quote, verification_status: 'search_excerpt', use_boundary: '限该次实验任务。', titleZh: '' };
  const get = (sourceUrl: string, overrides: Partial<typeof claim> = {}, rows = events) =>
    researchReadings({ listRunEvents: () => rows }, 'p', { ...research,
      content: JSON.stringify({ sources: [{ source_id: 'S1', source_url: sourceUrl }], claims: [{ ...claim, ...overrides }] }) });
  const [reading] = get(original);
  assert.equal(reading?.url, original);
  assert.equal(reading?.text, quote);
  assert.equal(reading?.sourceType, 'search_excerpt');
  assert.equal(get(original, { titleZh: '实验任务中的判断' })[0]?.sourceTitleZh, '实验任务中的判断');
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

it('keeps event context without putting unchosen reference documents back into a confirmed story', () => {
  const article = { url: 'https://example.com/read', finalUrl: 'https://example.com/read', text: '周三，夜班车停运。乘客改乘轮渡。',
    bodyHash: 'read', truncated: false, instructionAuthority: 'none' as const, sourceType: 'search_excerpt' as const };
  const manual = { ...article, url: 'https://example.com/rules', finalUrl: 'https://example.com/redirect', sourceTitle: '邻市客运管理办法', text: '经营单位应当按月报送车辆调度表。' };
  const change = { ...article, url: 'https://example.com/later', finalUrl: 'https://example.com/later', sourceTitle: '末班车提前的通知', text: '码头负责接驳，当晚起已增开临时班次。' };
  const follow = { ...article, url: 'https://example.com/next', finalUrl: 'https://example.com/next', text: '第二天早晨，第一辆车恢复通行。' };
  const reports = [article, manual, change, follow].map((source, i) => ({
    source, type: i === 1 || i === 2 ? 'action_step' : 'case_report', evidenceId: 'E04' + i, note: source.text,
  }));
  const pick = { ...article, text: '乘客改乘轮渡。' };
  assert.deepEqual(eventDraftReadings([pick], reports, { authorSources: [] }), [article, change, follow]);
  assert.deepEqual(eventDraftReadings([pick, manual], reports, { authorSources: [] }), [article, manual, change, follow]);
  assert.deepEqual(eventDraftReadings([pick], reports, { authorSources: [manual.url] }), [article, manual, change, follow]);
  assert.deepEqual(eventDraftReadings([pick], reports, { authorSources: [manual.finalUrl] }), [article, manual, change, follow]);
  const mixed = { ...manual, text: manual.text + '司机补交申请后，窗口次日已经受理。' };
  const mixedReports = reports.map(row => row.source === manual ? { ...row, source: mixed } : row);
  assert.deepEqual(eventDraftReadings([pick], mixedReports, { authorSources: [] }), [article, mixed, change, follow]);
  assert.deepEqual(eventDraftReadings([], reports), [article, manual, change, follow]);
  assert.equal(reports[1]?.source, manual);
});

it('leaves specific uncertainty, applicability, quotes and outcomes intact', () => {
  for (const note of ['样本仅覆盖已到店顾客，不能证明销售额上升。', '尚未证实服务已经送达。',
    '试用仅限 2024 年秋季，不能推及所有校区，尤其是走读生。', '“不能推及所有人”是他说的原话。',
    '他只说自己试图送达，没有说成功。', '匿名受访者表示：“这是个人经历，不能代表所有同事。”']) {
    assert.equal(writingScopeNote(note), note);
  }
});

it('retains the binding for repeated source conditions while separating them from narrative text', () => {
  const limit = '仅限受访对象。时间先后不能证明因果。';
  const entries = [{ quote: '等车时一直握着伞。', useBoundary: limit }, { quote: '第三班车。' },
    { quote: '她没上车。', useBoundary: limit }, { quote: '他说要送去。', useBoundary: '没有送达记录。' }];
  const view = draftReadingNotes(entries);
  assert.deepEqual(view.notes, [{ positions: [1, 3], limit }, { positions: [4], limit: '没有送达记录。' }]);
  assert.deepEqual(view.readings, entries.map(({ quote }) => ({ quote })));
  assert.equal(entries[0]?.useBoundary, limit);
});

it('reserves only a uniquely sourced closing detail, with the reporter’s own attribution intact', () => {
  const quote = '返程时只剩两张空座';
  const focus = '收在他的原话：“' + quote + '。”';
  const url = 'https://example.org/journey';
  const line = '据当地电台转述，一位司机说' + quote + '。';
  const bookmarks = [{ sourceUrl: url, quote: line }];
  const readings = [{ url: url + '/other', text: line }, { url, passages: ['车到了。', line] }];
  assert.deepEqual(closingSource(focus, readings, bookmarks), { position: 2, original: line, instructionAuthority: 'none', reportedOnly: true });
  const direct = '售票员说：“' + quote + '。”';
  assert.equal(closingSource(focus, [{ url, text: direct }], [{ sourceUrl: url, quote: direct }])?.reportedOnly, false);
  assert.equal(closingSource(focus, readings.slice(0, 1), bookmarks), undefined);
  assert.equal(closingSource(focus, [{ url, text: line, candidateOnly: true }], bookmarks), undefined);
  assert.equal(closingSource(focus, [{ url, passages: ['返程时只剩', '两张空座。'] }], bookmarks), undefined);
  assert.equal(closingSource(focus, [{ url, text: line + '售票员也说' + quote + '。' }], bookmarks), undefined);
  assert.equal(closingSource('这是“原话”吗？' + focus, readings, bookmarks), undefined);
});
