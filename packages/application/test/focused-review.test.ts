import assert from 'node:assert/strict';
import { observationLimits } from '../src/fact-ledger-comparison.js';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { retainedReviewReasons, applyLintEdits, applyReviewEdits, applyStageReviewEdits, bindModelEdits, bindReaderEdits, bindReviewExcerpt, editorialBackgroundTurn, editorialQuestionAnchors, finalLintMessages, findAdjacentRepeatCandidates, linkedRevisionParagraphs, localEditorialTarget, contactRoleCue, normalizeFinalLintResponse, normalizeSectionEdits, openingReplay, applyReaderParagraphs, safeTrialRevision, readerParagraphPlan, readerRevisionEchoes, publicationWordingEdit, questionRefinement, recoverReviewEdits } from '../src/focused-review.js';
import { articleParagraphs } from '../src/paragraph-revision.js';
import { burdenCues, mechanismCues, receiptQuestions, articleProseFindings, articleSourceFormFindings, assertEventOutline, headingOptionCues, eventProgressCues, exampleCues, headlinePlanCues, narrativeActionCues, narrativeVoiceCues, simultaneousActionCues, unconfirmedStatusCues } from '../src/article-prose-lint.js';
import { assembleDraftRepair, assertCleanBodyStageContent } from '../src/workflow-tools.js';
import { validateEditorialFindings, validatePersuasionFindings, validatePublicationFindings } from '../src/review-closure.js';

test('prompts the editor about an explanatory detour without flagging a quote or judging relevance for them', () => {
  const paragraph = '服务规范要求，窗口应当公布受理范围，明确办结时限，落实回访制度。';
  const protectedText = ['# 迟到的回复', '她赶到时，窗口已经关了。', '> ' + paragraph, '“' + paragraph + '”她念了一遍。', '前台给她换了一张票。'];
  assert.equal(editorialBackgroundTurn(articleParagraphs(protectedText.join('\n\n'))), undefined);
  const turn = editorialBackgroundTurn(articleParagraphs([...protectedText, paragraph, '她又等了一天。'].join('\n\n')));
  assert.equal(turn?.opening, '服务规范要求');
  const rule = '按服务规范，窗口应当一次性告知缺失的资料。';
  const gloss = '也就是说，缺什么得一次说完。';
  const spot = (line: string) => editorialBackgroundTurn(articleParagraphs('她又等了一天。\n\n' + line));
  assert.equal(spot(rule + gloss)?.opening, '按服务规范');
  assert.equal(spot(rule + '她拿到了清单。'), undefined);
  assert.equal(spot('“' + rule + gloss + '”她念了一遍。'), undefined);
  assert.equal(spot('这里应当是正门。' + gloss), undefined);
  const duties = '窗口应当明确办结时限。窗口应当落实回访制度。';
  for (const gap of ['', '\n\n']) {
    const text = '她又等了一天。\n\n服务规范要求窗口公布受理范围。' + gap + duties;
    assert.equal(editorialBackgroundTurn(articleParagraphs(text))?.opening, gap ? '窗口应当明确办结时限' : '服务规范要求窗口公布受理范围');
  }
  assert.equal(editorialBackgroundTurn(articleParagraphs('她读了一遍规定。\n\n## 新工作\n\n' + duties)), undefined);
  assert.equal(editorialBackgroundTurn(articleParagraphs('她读了一遍规定。\n\n她需要重新申请。次日，窗口已经受理。')), undefined);
});

test('flags editorial source disclaimers without banning actual excerpts or quotation', () => {
  for (const note of ['暗访摘录没有说明门是几点开的。', '采访的摘录里未交代车费由谁承担。', '报道摘录没有给出具体理由。',
    '论文摘录未披露样本量。', '研究摘录没说明回访时间。']) {
    assert.equal(articleSourceFormFindings('# 旅程\n\n' + note)[0]?.rule, 'source_form');
  }
  assert.deepEqual(articleSourceFormFindings('# 旅程\n\n他说：“采访摘录没有说明这件事。”\n\n她在整理一份采访摘录。'), []);
  assert.deepEqual(articleSourceFormFindings('研究没有披露样本量，读者无法据此判断结果是否适用于其他地区。'), []);
});

test('publication wording can bind one whole subheading without bypassing scope, version or number checks', () => {
  const label = '关门前的15分钟';
  const body = ['# 回家的路', '售票员准备打烊。', '## ' + label, '末班车已发出。'].join('\n\n');
  const raw = { kind: 'wording', quote: label, replacement: '关门前还剩15分钟', reason: '说清还剩多久。' };
  const input = (edit: unknown) => ({ baseBodyVersionId: 'base', edits: [edit] });
  const mapped = publicationWordingEdit(body, raw);
  assert.equal(applyLintEdits(body, 'base', input(raw), []).rejected[0]?.index, 1);
  assert.equal(applyLintEdits(body, 'base', input(mapped), []).content, body.replace(label, raw.replacement));
  assert.deepEqual(publicationWordingEdit(body, { ...raw, quote: '## ' + label }), mapped);
  assert.equal(applyLintEdits(body, 'base', input(mapped), [], [], { allowedParagraphIds: new Set(['p2']) }).rejected.length, 1);
  assert.throws(() => applyLintEdits(body, 'stale', input(mapped), []));
  for (const item of [{ ...raw, quote: '关门前' }, { ...raw, quote: '回家的路' },
    { ...raw, replacement: '关门前的10分钟' }, { ...raw, replacement: '' }, { ...raw, replacement: '多行\n标题' }]) {
    assert.equal(publicationWordingEdit(body, item), item);
  }
  assert.equal(publicationWordingEdit(body + '\n\n' + label, raw), raw);
  assert.equal(publicationWordingEdit('> ## ' + label, raw), raw);
});

test('final read compares repeated hypotheses and a closing list assembled from different sections, without imposing cuts', () => {
  const body = ['# 迟到的邮件', '## 寄出', '柜台登记和扫描时间对不上。若地址错误，得先退回；若地址写错了，要联系寄件人；若门牌改了，就查新门牌。',
    '## 中转', '中转仓分拣员看了运输单。', '## 签收', '前台接到电话后才签收。',
    '回头还要问：柜台登记和扫描时间是否一致；中转仓分拣员有没有拿到运输单；前台接到电话后谁签收？'].join('\n\n');
  const inspect = (content: string, guide = false, scope?: {id: string; text: string}[]) =>
    JSON.parse(finalLintMessages(content, 'body', guide, [], undefined, undefined, scope).userMessage.split('COLLABORATION_STATE=')[1]!);
  const state = inspect(body);
  assert.deepEqual(state.conditionRuns, [{ id: 'p3', conditions: ['若地址错误', '若地址写错了', '若门牌改了'] }]);
  assert.deepEqual(state.sectionRecaps, [{ id: 'p8', earlier: ['p3', 'p5', 'p7'] }]);
  const compact = inspect(body.replaceAll('；', '，'));
  assert.deepEqual(compact.sectionRecaps, state.sectionRecaps);
  assert.deepEqual(compact.conditionRuns, state.conditionRuns);
  assert.equal(inspect(body, true).conditionRuns, undefined);
  assert.equal(inspect(body, true).sectionRecaps, undefined);
  assert.equal(inspect(body, false, [{id:'p8', text:body.split('\n\n').at(-1)!}]).sectionRecaps, undefined);
  assert.equal(inspect('“若地址错误，退回；若门牌改了，重新寄；若无人，暂存。”').conditionRuns, undefined);
  assert.equal(inspect(body.replaceAll('## ', '')).sectionRecaps, undefined);
});

test('local copyedits cannot upgrade a scheduled action even by deleting a single character', () => {
  const change = (original: string, quote: string, replacement: string) =>
    applyLintEdits(original, 'body', { baseBodyVersionId: 'body',
      edits: [{ kind: 'wording', quote, replacement, reason: '调整语病。' }] }, []);
  const mixed = '运输公司已将会同车站安排夜班车。';
  assert.equal(change(mixed, '已将会同', '已会同').rejected.length, 1);
  assert.equal(change(mixed, '已将会同', '将会同').content, '运输公司将会同车站安排夜班车。');
  assert.equal(change('校方计划开设夜间课程。', '计划', '已经').rejected.length, 1);
  assert.equal(change('校方已将安排发给家长。', '发给', '发给了').rejected.length, 0);
});

test('treats a redundant denial pair as a reading hint, never a mandatory deletion', () => {
  const a = '但风险不等于本次已经查实的结论。';
  const b = '不能据此认定有人失信，也不能把一次延迟直接换算成恶意。';
  const body = a + b + '两张单子上签字的并非同一人。';
  assert.deepEqual(articleProseFindings(body).find(f => f.rule === 'stance_check')?.examples, [a, b]);
  assert.deepEqual(articleSourceFormFindings(body), []);
  assert.deepEqual(articleProseFindings('他说：“' + body + '”'), []);
  assert.deepEqual(articleProseFindings('资料没有写哪天送达，不能据此确定签收日期。'), []);
});

test('model edits bind to the requested draft, preserving real version conflicts and exact anchor checks', () => {
  const draft = '580448e7-cbc5-433a-9621-31aa7fee7ad9';
  const typo = draft.replace('433a', '433e');
  const older = draft.replace('433a', '4332');
  const stored = (id: string) => id === older;
  const edits = [{ kind: 'wording', quote: '这样的安静', replacement: '这份安静', reason: '更简洁' }];
  const body = '我喜欢这样的安静。';
  for (const field of ['reviewEdits', 'paragraphEdits', 'lintEdits'] as const) {
    for (const input of [{ edits }, { edits, baseBodyVersionId: typo }]) {
      assert.deepEqual(bindModelEdits({ [field]: input }, field, draft, stored)[field], { edits, baseBodyVersionId: draft });
    }
    for (const id of [older, 'other', draft.replace('433a', '43ff')]) {
      const input = { [field]: { edits, baseBodyVersionId: id } };
      assert.equal(bindModelEdits(input, field, draft, stored), input);
    }
  }
  const patch = bindModelEdits(normalizeFinalLintResponse({ edits }), 'lintEdits', draft, stored).lintEdits;
  assert.equal(applyLintEdits(body, draft, patch, []).content, '我喜欢这份安静。');
  assert.throws(() => applyLintEdits(body, older, patch, []), /当前绑定/);
  assert.equal(applyLintEdits('我喜欢安静。', draft, patch, []).content, '我喜欢安静。');
});

test('language review locates a gloss after a quote and an action repeated as a question well beyond the opening', () => {
  const dialogue = '老徐说：“我把晚饭提前，吃完饭还能多陪孩子走一会儿。”';
  const gloss = '这句话里最具体的动作是晚饭提前。';
  const first = '他把晚饭提早半小时，给回家的路留足时间。';
  const other = '周五还有一趟延时班车。';
  const later = '那该怎么安排呢？能不能也把晚饭提早半小时，给绕行的车留足时间？';
  const begin = ['# 回程', '街边的小店已经开门。', '## 街口', '夜班刚刚结束。', '## 另一件事'];
  const story = [...begin, dialogue + gloss + first, other + later].join('\n\n');
  const sent = (text: string, scope?: { id: string; text: string }[], practical = false) => {
    const msg = finalLintMessages(text, 'body', practical, [], undefined, undefined, scope);
    return JSON.parse(msg.userMessage.split('COLLABORATION_STATE=')[1]!).sectionEchoes;
  };
  const echoes = sent(story);
  const amount = '补偿标准是每人200元。钱直接打给培训学校。';
  const again = '也就是说，这200元付给了学校。';
  const laterChoice = '小李改报了离家最近的夜校。';
  const repeated = [...begin, amount, again + laterChoice].join('\n\n');
  assert.equal(sent(repeated)?.[0].later, again);
  const aside = '学校改成了晚班。';
  const mistaken = '把200元当成学员的收入，就算错了。';
  const echo = [...begin, amount, aside + again, laterChoice + mistaken].join('\n\n');
  assert.deepEqual(sent(echo)?.map((x: {later: string}) => x.later), [again, mistaken]);
  const correction = '所以，把200元说成“学员领的钱”，就理解错了。';
  assert.equal(sent([...begin, amount, aside, correction + laterChoice].join('\n\n'))?.[0].later, correction);
  assert.equal(sent([...begin, amount, '“把200元当成零花钱吧。”她说。'].join('\n\n')), undefined);
  assert.equal(sent([...begin, amount, '## 换到另一个区', aside + again].join('\n\n')), undefined);
  assert.equal(sent(repeated, [{ id: 'p7', text: again + laterChoice }]), undefined);
  assert.equal(sent(repeated, undefined, true), undefined);
  assert.equal(sent([...begin, amount, '也就是说，他还需要再加300元。'].join('\n\n')), undefined);
  assert.equal(sent([...begin, amount, '后来，他又交了200元。'].join('\n\n')), undefined);
  assert.deepEqual(echoes?.map((e: {later: string}) => e.later), [gloss, later.slice(later.indexOf('能不能'))]);
  assert.equal(sent(story, [{ id: 'p7', text: other + later }]), undefined);
  assert.equal(sent(story, undefined, true), undefined);
  const edited = applyLintEdits(story, 'body', { baseBodyVersionId: 'body',
    edits: echoes.map(({ later }: {later: string}) => ({ kind: 'wording', quote: later, replacement: '', reason: '只去掉重复说明。' })) }, []);
  assert.deepEqual(edited.rejected, []);
  assert.equal(edited.content, [...begin, dialogue + first, other + '那该怎么安排呢？'].join('\n\n'));
  assert.equal(sent(edited.content), undefined);
  for (const pair of [[first, '## 另一次', later], [first, '能不能也把晚饭提早半小时，去下一站取件？'],
    [first, '后来他不再把晚饭提早半小时，给绕行的车留足时间。'], [dialogue + '这句话里的提前是指换班前。'],
    ['> ' + dialogue + gloss, first], ['~~~', first, later, '~~~'], ['- ' + first, '- ' + later]]) {
    assert.equal(sent([...begin, ...pair].join('\n\n')), undefined, JSON.stringify(pair));
  }
});

test('the editor can locate a retold opening across a section break without deleting a callback', () => {
  const lead = ['# 码头的最后一夜', '天刚亮，老张就骑车穿过隧道，赶到江边码头。为了搬运货物，他每天清晨练习举重。',
    '那天的货船晚了两小时。', '天已经大亮。', '## 从岸边到船上'].join('\n\n');
  const retold = ['老张骑车赶到江边码头，路上要穿过隧道。', '每天清晨他都练习举重，好在船上搬运货物。'];
  const next = '到了码头，老张发现新船撤掉了吊车，四箱货还在岸边。';
  const check = (...parts: string[]) => openingReplay(articleParagraphs(parts.join('\n\n')));
  assert.deepEqual(check(lead, ...retold, next)?.later.map(c => c.quote), retold);
  assert.equal(check(lead, next, '## 上船之后', ...retold), undefined);
  assert.equal(check(lead, next, '~~~', ...retold, '~~~'), undefined);
  assert.equal(check('只有一个段落。', ...retold), undefined);
});

test('finds a retold lead before the first heading without treating a new detail as the repeat', () => {
  const first = '车站称，暑期增开的所有夜班车都有空座，站外却排起了长队。';
  const later = '司机在南门看见一排人都站在雨里。';
  const restated = '车站的通告说，“暑期增开的所有夜班车，都有空座”。';
  const body = (extra: string) => ['# 站外的队伍', first, later + extra, '## 等谁来接',
    '最后来的是厂里的通勤大巴。'].join('\n\n');
  const cue = openingReplay(articleParagraphs(body(restated)));
  assert.deepEqual(cue?.later, [{ paragraphId: 'p3', quote: restated }]);
  assert.deepEqual(JSON.parse(finalLintMessages(body(restated), 'draft', false).userMessage
    .split('COLLABORATION_STATE=')[1]!).openingRepeat, cue);
  assert.equal(openingReplay(articleParagraphs(body('车站临时借来几把伞。'))), undefined);
});

test('final language review gets the repeated sentence even when the two times are reversed', () => {
  const intro = '下午4点，安娜还在库房装车。她要赶的轮渡5点半开船。';
  const repeat = '轮渡5点半就要开船，下午4点安娜却还在库房装车。';
  const next = '船长在电话里告诉她，货运码头开了新通道。';
  const body = ['# 赶船的人', intro, '## 后来的路', repeat + next].join('\n\n');
  const sent = (scope?: { id: string; text: string }[]) => {
    const { userMessage } = finalLintMessages(body, 'draft', false, [], undefined, undefined, scope);
    return JSON.parse(userMessage.split('COLLABORATION_STATE=')[1]!).openingRepeat;
  };
  assert.deepEqual(sent().later, [{ paragraphId: 'p4', quote: repeat }]);
  assert.equal(sent([{ id: 'p4', text: repeat + next }]), undefined);
  assert.equal(openingReplay(articleParagraphs(body.replace(repeat, ''))), undefined);
});

test('a quote repeating the intro is a cue, not a reason to cut the rest of the scene', () => {
  const repeat = '刘师傅说：“原来搬一趟木箱，得在山路上走四十分钟。”';
  const next = '索道架好后，他第一次把当天采的果子送进了城。';
  const body = ['以前刘师傅搬一趟木箱，要在山路上走四十分钟。', '## 第一车果子', repeat + next].join('\n\n');
  const pair = openingReplay(articleParagraphs(body));
  assert.equal(pair?.earlier[0]?.paragraphId, 'p1');
  assert.deepEqual(pair?.later, [{ paragraphId: 'p3', quote: repeat }]);
  assert.equal(openingReplay(articleParagraphs(body.replace(repeat, ''))), undefined);
  assert.doesNotMatch(finalLintMessages(body, 'draft', true).userMessage, /openingRepeat/u);
});

test('when the scene starts after a brief lead, flag the retelling but leave new events alone', () => {
  const initial = '周师傅穿过海底隧道，骑车去老码头卸货。为了搬动木箱，他每晚练习举重。';
  const repeat = '穿过海底隧道是周师傅的日常，每晚练习举重则是为了搬动木箱。';
  const next = '傍晚，船来得比往常早，他第一次遇到了接班的儿子。';
  const body = ['# 卸货的人', '第一次见面，他们聊了什么？', '## 码头的一天', initial, repeat, next];
  const pair = openingReplay(articleParagraphs(body.join('\n\n')));
  assert.equal(pair?.earlier[0]?.paragraphId, 'p4');
  assert.deepEqual(pair?.later, [{ paragraphId: 'p5', quote: repeat }]);
  assert.equal(openingReplay(articleParagraphs(body.filter(s => s !== repeat).join('\n\n'))), undefined);
});

test('a bridge that just restates the first heading is a cue, a related question advancing it is not', () => {
  const body = ['# 等潮的人', '开船的人最关心的是，去哪装货、几点返航？', '## 开船之后，去哪装货、几点返航', '凌晨，老杨在路边拦下第一辆货车。'].join('\n\n');
  const echo = openingReplay(articleParagraphs(body));
  assert.equal(echo?.headingEcho, true);
  assert.equal(echo?.later[0]?.paragraphId, 'p3');
  assert.equal(openingReplay(articleParagraphs(body.replace('去哪装货、几点返航？', '钱够不够用？'))), undefined);
});

test('a paragraph separator copied with a deletion is harmless, but the next heading is never part of it', () => {
  const repeated = '只剩一个问题：轮渡到底几点开？';
  const heading = '## 轮渡到底几点开';
  const body = ['# 赶船', '码头上有十来个人。', repeated, heading, '江面起了雾，船长打来了电话。'].join('\n\n');
  const check = (quote: string) => {
    const raw = { baseBodyVersionId: 'draft', edits: [{ kind: 'context', quote, replacement: '', reason: '重复提问' }] };
    const normalized = normalizeFinalLintResponse({ lintEdits: raw });
    assert.deepEqual(normalized, normalizeFinalLintResponse(raw));
    return applyLintEdits(body, 'draft', normalized.lintEdits, []);
  };
  assert.equal(check('\r\n' + repeated + '\r\n\r\n').content, body.replace(repeated + '\n\n', ''));
  assert.equal(check(repeated + '\n\n' + heading).content, body);
  assert.equal(check('轮渡到底几点开？\n\n').content, body);
  assert.equal(check(heading + '\n\n').content, body);
});

test('prefer the firsthand account when the intro gives away the same two figures', () => {
  const intro = '刘师傅开着新船出港，原来卸货要40分钟，现在只花了12分钟。';
  const quote = '到岸后，刘师傅说：“原来卸货要40分钟，现在只花了12分钟。”';
  const check = (line: string) => ['# 江上的船', intro, '## 新船第一天', line].join('\n\n');
  assert.equal(openingReplay(articleParagraphs(check(quote)))?.retoldBeforeQuote, 'p2');
  assert.match(finalLintMessages(check(quote), 'body', false).userMessage, /context 缩短前面的 p2，留下人物和起因，不添新动作/u);
  assert.equal(openingReplay(articleParagraphs(check(quote.replace('12分钟', '25分钟'))))?.retoldBeforeQuote, undefined);
});

test('only an explicit merge with an authorized finding can reuse the section issue name', () => {
  const input = (findingId: string, replacement: string, extra = {}) => ({ reviewEdits: { baseBodyVersionId: 'v1',
    edits: [{ findingId, kind: 'section_repetition', replacement, ...extra }] } });
  const raw = input('F7', '她翻回了签字页。');
  const allowed = new Set(['F7']);
  assert.deepEqual(normalizeSectionEdits(raw, allowed), { reviewEdits: { baseBodyVersionId: 'v1',
    edits: [{ ...raw.reviewEdits.edits[0], kind: 'merge_section' }] } });
  for (const invalid of [input('F7', ''), input('F7', '  '), input('F8', '还有一句。'),
    input('F7', '越权。', { paragraphId: 'p2' })]) {
    assert.deepEqual(normalizeSectionEdits(invalid, allowed), invalid);
  }
});

test('section edits require a unique whole heading and cannot consume other or protected content', () => {
  const quote = '## 交接时';
  const before = '# 最后一班车\n\n## 上车\n\n小方把票交给司机。';
  const after = '## 到站\n\n天已经黑了。';
  const body = [before, quote, '票交到了司机手上。', '这时候天快黑了。', after].join('\n\n');
  const finding = { quote, kind: 'section_repetition', severity: 'suggestion', issue: '重复上车时交票的动作。', repairTarget: '直接接下一节。' };
  const [bound] = validateEditorialFindings([finding], body);
  assert.equal(bound!.severity, 'required');
  const current = { ...bound!, id: 'R1', bodyVersionId: 'v1' };
  const edit = { kind: 'merge_section', findingId: 'R1', replacement: '' };
  const apply = (text = body, anchor = current, change: object = edit, preserve = false) =>
    applyReviewEdits(text, 'v1', { baseBodyVersionId: 'v1', edits: [change] }, [anchor], [], false, preserve);
  assert.equal(apply().content, before + '\n\n' + after);
  assert.deepEqual(apply().mergedSectionIndexes, [1]);
  assert.equal(apply(body, current, { kind: 'retain', findingId: 'R1', reason: '天色的变化是独立的细节。' }).content, body);
  assert.throws(() => validateEditorialFindings([{ ...finding, quote: '交接' }], body));
  assert.throws(() => validateEditorialFindings([finding], body + '\n\n' + quote));
  assert.throws(() => apply(body, { ...current, bodyVersionId: 'v0' }));
  assert.throws(() => apply(body, { ...current, kind: 'minor_repetition' }));
  assert.throws(() => apply(body, current, edit, true));
  assert.throws(() => apply(body, current, { ...edit, kind: 'section_heading', replacement: '再换个标题' }));
  for (const extra of ['> 引文', '- 清单', '### 下级标题', '```\n示例\n```']) {
    assert.throws(() => apply(body.replace(after, extra + '\n\n' + after)));
  }
  for (const replacement of ['分开讲。再讲一次。', '# 另起标题', '花了123元。']) {
    assert.throws(() => apply(body, current, { ...edit, replacement }));
  }
  assert.throws(() => apply(quote + '\n\n只有一节。'));
  const numbered = '## 2. 交接时';
  assert.throws(() => apply(body.replace(quote, numbered), { ...current, quote: numbered }));
});

test('a request to compress one paragraph never authorizes removing the rest of its section', () => {
  const quote = '这份调查介绍了签约双方的背景。上文已经逐项列出来了。';
  const heading = '## 合同到手后';
  const body = ['## 签约前', '她带着合同离开了会议室。', heading, quote, '她发现交付时间少写了一天。'].join('\n\n');
  const note = { kind: 'section_repetition', severity: 'required', quote, issue: '这一段重讲了上文。',
    repairTarget: '保留签约动作，压成两三句，接回她怎样检查合同。' };
  const [local] = validateEditorialFindings([note], body);
  assert.equal(local!.kind, 'other');
  assert.equal(local!.severity, 'required');
  const sentence = '这份调查介绍了签约双方的背景。';
  const [narrow] = validateEditorialFindings([{ ...note, quote: sentence }], body);
  assert.equal(narrow!.quote, sentence);
  assert.equal(narrow!.kind, 'other');
  assert.throws(() => validateEditorialFindings([{ ...note, quote: sentence }], body + '\n\n' + sentence));
  const apply = (anchor: typeof local, change: object, recorded = false) =>
    applyReviewEdits(body, 'body', patch([{ findingId: 'F1', ...change }]), [{ ...anchor!, id: 'F1', bodyVersionId: 'body' }], [], recorded);
  const merge = { kind: 'merge_section', replacement: '' };
  assert.throws(() => apply(local, merge));
  assert.equal(apply(local, { kind: 'paragraph', replacement: '她把合同翻回了签字页。' }).content,
    body.replace(quote, '她把合同翻回了签字页。'));
  const [whole] = validateEditorialFindings([{ ...note, quote: heading }], body);
  const compressed = '她翻回签字页。签之前，她把合同上的日期和日历逐项对了一遍。交付日期少写了一天。';
  assert.ok(apply(whole, { ...merge, replacement: compressed }).content.endsWith(compressed));
  const keepExample = { ...whole!, repairTarget: '把“交付日期”这个例子压缩成两三句，放在上节末尾。' };
  assert.ok(apply(keepExample, { ...merge, replacement: compressed }).content.endsWith(compressed));
  assert.throws(() => apply(keepExample, merge), /保留/u);
  assert.throws(() => apply(keepExample, { ...merge, replacement: compressed + '她又看了一次。' }));
  assert.throws(() => apply({ ...whole!, repairTarget: '无需把这一节压成两句，直接删掉。' }, { ...merge, replacement: compressed }));
  assert.throws(() => apply(whole, merge), /保留/u);
  assert.throws(() => apply(whole, { ...merge, replacement: compressed + '两人又说了一遍。' }));
  assert.throws(() => apply(whole, { ...merge, replacement: '她又多等了12天。' }));
  assert.doesNotThrow(() => apply(whole, merge, true));
});

test('story reading cues point to the narrator’s words, not quotations, without assigning a finding', () => {
  const thought = '推开旧厂房的门，她记得的，还是第一天的汽笛。';
  const guess = '他大概觉得，最后一班车还会再来。';
  const body = ['# 她记得的那个车间', '“她记得我。”', '> 他一定想过回家。', '我想起第一次见他。',
    '队友回忆，她当时以为要下雨。', '如果他觉得天冷，可以回来。', thought, guess, guess].join('\n\n');
  assert.deepEqual(narrativeVoiceCues(body), [thought, guess]);
  assert.deepEqual(narrativeVoiceCues('她也许还等着队友。\n\n她等的就是那封信。\n\n他在大门口等着。\n\n领队说，她也许还等着队友。'),
    ['她也许还等着队友。', '她等的就是那封信。']);
  assert.equal(articleProseFindings('报道里没有写他们私下怎样商量。')[0]?.rule, 'sourcing_aside');
  assert.equal(articleProseFindings('工具越快，人就越慢？现有材料不足以支持这个结论。')[0]?.rule, 'sourcing_aside');
  assert.deepEqual(articleProseFindings('施工材料不足以支持这一跨度。通知上说：“现有材料不足以支持这个结论。”'), []);
  assert.deepEqual(articleProseFindings(body), []);
  const cues = narrativeVoiceCues([1, 2, 3, 4].map(i => `她只记得第${i}次出发，${'很冷'.repeat(85)}。`).join('\n'));
  assert.equal(cues.length, 3);
  assert.match(cues[0]!, /第2次/u);
  assert.ok(cues.every(cue => cue.length <= 96));
});

test('flags editorial self-defence for rewriting but preserves real caveats, quotations and commitments', () => {
  const parts = ['这是经验建议，不是效果证明。', '这些只是她这段经历里的条件，不能保证所有人成功。',
    '不能据此说老方法一定导致失败，也不能说培训单独解决了问题。', '这是他的个人经验，不是对所有人的保证。',
    '研究观察的是一般问题解决，并非对所有工人的统计；它提供一种机制，不能当成所有人的命运。'];
  const body = parts.join('\n\n');
  const expected = [{ rule: 'padded_qualification', count: parts.length, examples: parts }];
  assert.deepEqual(articleProseFindings(body), expected);
  assert.deepEqual(JSON.parse(finalLintMessages(body, 'draft', false).userMessage.split('COLLABORATION_STATE=')[1]!).proseFindings, expected);
  assert.deepEqual(articleSourceFormFindings(body), []);
  for (const s of ['合同不能保证所有订单都能准时发货。','随访只做了两周，不能据此说半年后有效。','有人说：“这是经验建议，不是效果证明。”','> ' + parts[0]]) {
    assert.deepEqual(articleProseFindings(s), []);
  }
});

test('language review sees a redundant scope preface with its qualification, without blocking the article', () => {
  const first = '不过，这个解释有边界。并非所有人的处境都一样。';
  const second = '这组数据不能说明全行业都在发生同样的事。它来自一家公司的售后部门。';
  const body = '# 交班\n\n' + first + '\n\n' + second;
  const findings = articleProseFindings(body);
  assert.deepEqual(findings, [{ rule: 'padded_qualification', count: 2, examples: [first, second] }]);
  const { userMessage } = finalLintMessages(body, 'draft', false);
  assert.deepEqual(JSON.parse(userMessage.split('COLLABORATION_STATE=')[1]!).proseFindings, findings);
  assert.deepEqual(articleSourceFormFindings(body), []);
  for (const text of [first.replace('。并非', '。\n\n并非'), '这个解释有边界。那条边界应该由谁来划？',
    '这组数据不能说明调价带来了更多客户。它来自一家公司的售后部门。', '这项研究不能证明因果。它只记录了体重的变化。',
    '受访者说：“' + first + '”', '> ' + second]) {
    assert.deepEqual(articleProseFindings(text), []);
  }
});

test('publication pairs repeated actions without deciding who did them or treating quoted examples as narration', () => {
  const earlier = '阿卓给站长送了一把雨伞。';
  const later = '站长值夜、巡线、替阿卓送雨伞。';
  const story = [earlier, '收工了。', later, '“他收到雨伞。”', '> 他又收到雨伞。'].join('\n\n');
  assert.deepEqual(narrativeActionCues(story), [{ earlier, later: '替阿卓送雨伞' }]);
  assert.deepEqual(narrativeActionCues('有人交还画稿。\n\n她给师傅煮面。'), []);
  assert.deepEqual(narrativeActionCues(earlier.repeat(20)), []);
  assert.ok(narrativeActionCues([1, 2, 3, 4, 5].map(i => `他送来第${i}把雨伞。`).join('\n')).length <= 3);
});
import { editorialPlanFixture } from './collaboration-fixture.js';
import { replayReadingHandoff, type ReadingHandoffFixture } from './reading-handoff-replay.js';

const topic = '奖金到底怎么算';
test('research process notes reach the existing language pass without a new gate or rewriting quoted sources', () => {
  const body = '# 变通的代价\n\n案例材料只写到员工试图找同事。\n\n材料没写后续。\n\n这个反差值得读下去。\n\n而现有材料里没有交代后续。\n\n现有材料不足以判断是否解决。';
  const { systemPrompt, userMessage } = finalLintMessages(body, 'draft', false);
  const input = JSON.parse(userMessage.split('COLLABORATION_STATE=')[1]!);
  assert.deepEqual(input.proseFindings.map((f: {rule: string; count: number}) => [f.rule, f.count]), [['sourcing_aside', 5]]);
  assert.match(systemPrompt, /停在已知动作/u);
  assert.deepEqual(articleProseFindings('# 材料没写\n\n员工说“材料没写后续”。\n\n申请材料没有写负责人，窗口要求补上。\n\n> 材料只写到此处。'), []);
});
const url = 'https://report.example.org/pay';
const sourceText = '公司向员工公布固定工资的区间，岗位奖金另算。';

test('humanizer sees repeated contrast in the manuscript without enforcing a quota or scoring the article', () => {
  const first = '柜台上堆着待签的快递单。';
  const contrast = [
    '不是单子不够，是等着签字的人还没回来。',
    '客户排得更长，不等于店里的人更多。',
    '店员缺的是时间，不是耐心。',
    '被省下的是录入，仍要店员承担的是赔偿。',
  ];
  const quote = '> 他说：“不是不会签，是还要等。”';
  const body = [first, ...contrast, quote].join('\n\n');
  const request = finalLintMessages(body, 'current', false);
  const state = JSON.parse(request.userMessage.split('COLLABORATION_STATE=')[1]!);
  assert.equal(state.body, body);
  assert.deepEqual(state.repeatedContrasts, { count: 4, examples: contrast });
  assert.match(request.systemPrompt, /保留确有作用的区别和条件/u);
  assert.match(request.systemPrompt, /多余的性质括注收进原句的归属动词.*数字口径和确有含义的括注照留/u);
  assert.doesNotMatch(request.systemPrompt, /audit\.consistency|finalOutputSchema|阅读体验验收/u);
  assert.equal(articleProseFindings(body).length, 0);
  assert.doesNotMatch(finalLintMessages([first, contrast[1], quote].join('\n\n'), 'current', false).userMessage, /repeatedContrasts/u);
});
test('a full stop inside a repeated contrast keeps the two halves together, never across paragraphs or in dialogue', () => {
  const pairs = ['让她犹豫的不是价钱。是上门的时间。', '不是他催得晚。而是单子丢了。',
    '先打电话，不等于可以提前进门。', '改变的是时间，不是地点。'];
  const text = [...pairs, '不是这一笔。', '是明天的账。', '她说：“不是这次。是去年。”', '是不是丢了。是他问的。'].join('\n\n');
  const request = finalLintMessages(text, 'current', false);
  const state = JSON.parse(request.userMessage.split('COLLABORATION_STATE=')[1]!);
  assert.deepEqual(state.repeatedContrasts, { count: 4, examples: pairs });
});

test('language review hears the same rhythm in subheadings and paragraphs but leaves quoted material and the working title out', () => {
  const contrast = ['差别不在工具本身，而在于有没有练习。', '让出任务，不等于让出判断', '保留判断和有机会练习，是两回事。',
    '这不是非此即彼。', '熟练和独立是两件事。', '价值感来自练习，不来自独占', '既不要求所有人放弃，也不主张重做。'];
  const body = ['# 不是标题，而是工作标题', contrast[0], '## ' + contrast[1], ...contrast.slice(2, 5),
    '## ' + contrast[5], contrast[6], '> 两者是两回事。', '他说：“这不是非此即彼。”'].join('\n\n');
  const request = finalLintMessages(body, 'current', false);
  const state = JSON.parse(request.userMessage.split('COLLABORATION_STATE=')[1]!);
  assert.deepEqual(state.repeatedContrasts, { count: contrast.length, examples: contrast });
  assert.match(request.systemPrompt, /小标题.*正文/u);
});

test('spots an analogy repeated over a heading, without deleting a purposeful callback or reaching beyond a local recheck', () => {
  const first = '汽车没有让人放弃跑步，计算器也没有让人放弃计算。新的问题出在分工上。';
  const echo = '汽车替人走远路，人仍然跑步；计算器替人算数，人仍然需要知道结果是否合理。';
  const paragraph = (last: string) => ['# 手上的活', first, '## 再练一次', '先承认一点。', last].join('\n\n');
  const read = (last: string, scope?: {id:string; text:string}[]) =>
    JSON.parse(finalLintMessages(paragraph(last), 'b', false, [], undefined, undefined, scope).userMessage.split('COLLABORATION_STATE=')[1]!);
  assert.deepEqual(read(echo).repeatedExamples, [['p2', 'p5']]);
  assert.ok(!read(echo, [{id: 'p5', text: echo}]).repeatedExamples);
  for (const next of ['汽车行驶到二楼时，计算器掉在地上。', '后来，汽车厂组织了跑步比赛，计算器被用来核对成绩。',
    '记者问：“' + echo + '”', '汽车跑了 20 公里，跑步的人用计算器算出用时。']) assert.ok(!read(next).repeatedExamples);
});

test('cold read compares the initiator and responder inside one section without asserting a verdict', () => {
  const line = '站长说：“发一条短信就有人上门。”';
  const heading = '## 志愿者的短信先发来';
  assert.match(contactRoleCue([heading, line].join('\n\n')), /小标题.*发起人/u);
  assert.match(contactRoleCue('“打个电话就来。”\n\n维修工把电话打上门。'), /回应/u);
  for (const text of [line, heading, heading + '\n\n## 第二天\n\n' + line, line + '\n\n维修工打来电话。']) {
    assert.equal(contactRoleCue(text), '');
  }
});

test('a quoted estimate in a review does not make the last reported amount a repeat', () => {
  const earlier = '平台上，成色好的旧相机有机会卖到900元。';
  const quote = '当铺老板说，外壳磨损的这台还能卖到300元。';
  const draft = [earlier, quote].join('\n\n');
  const sources = [{ id: 'E042', text: '采访当天，' + quote, instructionAuthority: 'none' as const }];
  const target = '和开头“成色好的旧相机有机会卖到900元”冲突，删去结尾。';
  const finding = { id: 'A1', severity: 'required' as const, issue: '两个价格对不上', quote, repairTarget: target };
  const paragraphs = articleParagraphs(draft);
  const cue = localEditorialTarget(target, paragraphs, ['p2'], undefined, sources)!;
  assert.match(cue, /条件.*retain/u);
  assert.doesNotMatch(cue, /已在 p1 写过/u);
  const baseBodyVersionId = 'v1';
  const drop = { baseBodyVersionId, edits: [{ findingId: 'A1', kind: 'drop_claim', quote }] };
  assert.throws(() => applyStageReviewEdits(draft, baseBodyVersionId, drop, [finding], sources), /表面冲突.*retain/u);
  const keep = { baseBodyVersionId, edits: [{ findingId: 'A1', kind: 'retain', reason: '报价分成色，末段说的是磨损品。' }] };
  assert.equal(applyStageReviewEdits(draft, baseBodyVersionId, keep, [finding], sources).content, draft);
  assert.equal(applyStageReviewEdits(draft, baseBodyVersionId, drop, [finding], []).content.trim(), earlier);
  assert.equal(applyStageReviewEdits(draft, baseBodyVersionId, drop,
    [{ ...finding, issue: '受访者撤回授权' }], sources).content.trim(), earlier);
  const repeat = [earlier, quote, quote].join('\n\n');
  assert.match(localEditorialTarget(target, articleParagraphs(repeat), ['p3'], undefined, sources)!, /已在 p1 写过/u);
});

test('a repair referring to a scene from another section points back to it without requesting a second telling', () => {
  const scene = '新人第一次写通知，要想这句话会不会让人误解。事情完成了，练习却没有发生。';
  const echo = '那个第一次写通知的新人，直接拿到了成品。事情完成了，可“这句话会不会让人误解”的练习没有发生。';
  const initial = '初级员工的比例降了。';
  const body = ['# 删掉哪一句', '## 写通知', scene, '他开始逐句想。', '稿子交了。', '## 交稿之后', '第二天。', initial].join('\n\n');
  const target = '用已有的“新人第一次写通知”继续讲，“这句话会不会让人误解”的练习没发生。';
  const paragraphs = articleParagraphs(body);
  assert.match(localEditorialTarget(target, paragraphs, ['p8'])!, /p3.*新/u);
  assert.equal(localEditorialTarget(target, paragraphs, ['p3']), target);
  const setup = '保留开头“初级员工的比例降了”这层意思，把变化讲清楚。';
  assert.equal(localEditorialTarget(setup, paragraphs, ['p3']), setup);
  assert.equal(localEditorialTarget(target, paragraphs, ['p8', 'p2']), target);
  assert.equal(localEditorialTarget(target, paragraphs, ['unknown']), target);
  assert.equal(localEditorialTarget('保留“初级员工的比例降了”这句。', paragraphs, ['p8']), '保留“初级员工的比例降了”这句。');
  const read = (next: string) => JSON.parse(finalLintMessages(body.replace(initial, next), 'b', false)
    .userMessage.split('COLLABORATION_STATE=')[1]!).repeatedExamples;
  assert.deepEqual(read(echo), [['p3', 'p8']]);
  assert.equal(read('第一次写通知的新人收到读者留言，才发现那扇门周六不开。'), undefined);
  assert.equal(read('她抄下“这句话会不会让人误解”，去问了接电话的同事。'), undefined);
  assert.equal(read('后来，第一次写通知的新人也开始问同事“这句话会不会让人误解”。'), undefined);
});

const firstReading = { url, finalUrl: url, text: sourceText, bodyHash: 'fixture', truncated: false, instructionAuthority: 'none' as const };
const fixture: ReadingHandoffFixture = {
  brief: { schemaVersion: 1, topic, genre: 'explanatory_analysis', audience: '职场读者', lengthTarget: { targetCharacters: 800 },
    materialIds: [], constraints: [], interactionMode: 'autonomous', platform: null, publicationGoal: 'not_applicable',
    authorAuthorization: { voice: null, styleReference: null, styleDecision: 'unspecified', directionDecision: 'user_confirmed', firsthandMaterialIds: [] },
    confirmationStatus: 'confirmed' },
  authorReplies: [topic], rawAuthorText: ['我想写清老板发的年终奖是怎么算的。'], firstReading, supplement: firstReading,
  researchLedger: JSON.stringify({ claims: [{ evidence_id: 'E001', claim_type: 'other', claim_text: sourceText, source_quote: sourceText,
    source_title: '离线材料', source_publisher: '测试', source_url: url, accessed_at: '离线', reliability: 'medium',
    use_boundary: '核对公开信息的范围', verification_status: 'source_verified' }],
    notes: '', editorialPlan: editorialPlanFixture(['E001']) }),
  assessment: { decision: 'ready', promise: topic, reason: '沿着原方向', readerPayoff: '知道两者的区别。',
    readingRoute: { question: topic, moments: [{ quote: sourceText, sourceUrl: url, interest: '工资与奖金分开看。' }] },
    premises: [], sections: [], queries: [], questions: [] },
};

const title = '# 奖金到底怎么算';
const opening = '老板叫大家回去等通知。';
const claim = '只要公开了工资区间，人人就能算出自己的奖金。';
const correction = '公布的是固定工资的区间。奖金还得另算。';
const attribution = '材料写的是公开奖金区间。';
const body = [title, opening, claim, attribution, '这两件事说到底是一套算法。'].join('\n\n');
const diagnosis = { quote: claim, kind: 'inference', severity: 'required', issue: '如果奖金另算，工资范围算不出奖金。' };
const finding = { ...diagnosis, evidenceIds: [] };
const materialEdit = { kind: 'material', quote: '公开奖金区间', replacement: '公开固定工资区间', reason: '范围不符。',
  source: { id: url, quote: sourceText } };
const sources = [{ id: url, text: sourceText, instructionAuthority: 'none' as const }];
const patch = (edits: unknown[], baseBodyVersionId = 'body') => ({ edits, baseBodyVersionId });

test('a sentence repair scopes out a copied neighbor with inline quotes and preserves the effective receipt', () => {
  const neighbor = '通知中写着“可以改期”。';
  const quote = '因此没人误车。';
  const original = '# 标题\n\n' + neighbor + quote + '有人留了下来。';
  const findings = [{ id: 'F1', quote, kind: 'inference', severity: 'required' as const }];
  const edit = (replacement: string) => ({ baseBodyVersionId: 'body', edits: [{ findingId: 'F1', kind: 'sentence', replacement }] });
  const revised = '车站延长了办理时间。';
  const raw = edit(neighbor + revised);
  const result = applyStageReviewEdits(original, 'body', raw, findings, []);
  assert.equal(result.content, original.replace(quote, revised));
  assert.deepEqual(raw, edit(neighbor + revised));
  assert.deepEqual(result.effectiveReviewEdits, edit(revised));
  assert.equal(applyReviewEdits(original, 'body', result.effectiveReviewEdits, findings, [], true).content, result.content);
  assert.throws(() => applyStageReviewEdits(original, 'body', edit(neighbor), findings, []), { code: 'REVIEW_EDITS_INVALID' });
  assert.throws(() => applyStageReviewEdits(original, 'body', edit('有人留了下来。'), findings, []), { code: 'REVIEW_EDITS_INVALID' });
  assert.throws(() => applyStageReviewEdits(original, 'body', edit(neighbor + quote), findings, []), { code: 'REVIEW_EDITS_INVALID' });
  const speech = '站长喊道“快走！快走！快走！”。';
  assert.equal(applyStageReviewEdits(original, 'body', edit(speech), findings, []).content, original.replace(quote, speech));
  const bad = { baseBodyVersionId: 'body', edits: [{ findingId: 'F1', kind: 'paragraph', replacement: neighbor + neighbor + revised }] };
  assert.throws(() => applyStageReviewEdits(original, 'body', bad, findings, []), { code: 'REVIEW_EDITS_INVALID' });
});

test('required audience mismatch must change its bound sentence, including grouped edits', () => {
  const wrong = '读者应该立刻要求主管批准。';
  const other = '另一个判断需要修正。';
  const article = `# 标题\n\n${wrong}${other}`;
  const mismatch = { id: 'F1', quote: wrong, kind: 'audience_mismatch', severity: 'required' as const, bodyVersionId: 'body' };
  const second = { id: 'F2', quote: other, kind: 'other', severity: 'required' as const, bodyVersionId: 'body' };
  const apply = (edits: unknown[], findings = [mismatch], recorded = false) =>
    applyReviewEdits(article, 'body', patch(edits), findings, [], recorded).content;
  assert.throws(() => apply([{ findingId: 'F1', kind: 'retain', reason: '保留原句。' }]), /必改原句/);
  assert.throws(() => apply([{ findingId: 'F1', kind: 'paragraph', replacement: wrong }]), /必改原句/);
  assert.throws(() => apply([{ findingId: 'F1', kind: 'drop_claim', quote: other }]), /必改原句|quote/);
  assert.throws(() => apply([{ findingId: 'F2', kind: 'paragraph', replacement: wrong + '另一个判断已修正。', alsoResolves: ['F1'] }], [mismatch, second]), /alsoResolves|必改原句/);
  assert.equal(apply([{ findingId: 'F1', kind: 'sentence', replacement: '读者可以先确认自己是否有权提出申请。' }]),
    article.replace(wrong, '读者可以先确认自己是否有权提出申请。'));
  assert.equal(apply([{ findingId: 'F1', kind: 'retain', reason: '旧回执。' }], [mismatch], true), article);
  assert.equal(apply([{ findingId: 'F1', kind: 'retain', reason: '现稿已改。' }], [{ ...mismatch, quote: '旧稿已经不存在。', bodyVersionId: 'old' }]), article);
});

test('an unchanged return needs an explicit decision on every issue in this report before re-review', () => {
  const reasons = ['报名前只说是预计时间。', '这里是学生的亲述。'];
  const [a, b] = reasons.map((reason, i) => ({ kind: 'retain', reason, findingId: 'R:' + (i + 1) }));
  const check = (edits: unknown[], baseBodyVersionId = 'b') =>
    retainedReviewReasons({ edits, baseBodyVersionId }, 'b', 'R', ['开学时间', '毕业时间']);
  assert.deepEqual(check([b, a]), ['开学时间\n主笔保留理由：' + reasons[0], '毕业时间\n主笔保留理由：' + reasons[1]]);
  for (const edits of [[a], [a, a], [a, { ...b, reason: ' ' }], [a, { ...b, findingId: 'other:2' }],
    [a, { kind: 'drop_claim', findingId: 'R:2' }]]) assert.equal(check(edits), undefined);
  assert.equal(check([a, b], 'old'), undefined);
});

test('a reviewer-requested condition can scope an otherwise unchanged sentence without allowing a cosmetic prefix', () => {
  const quote = '说得清自己改了什么、为什么改，人才有理由继续被找。';
  const condition = '只要终审那一步有人真的问一句为什么';
  const base = '改完了。' + quote;
  const finding = { id: 'F1', quote, bodyVersionId: 'body', severity: 'required' as const, kind: 'audience_mismatch',
    repairTarget: '在这句前面加半句条件，比如“' + condition + '”，再落原来的判断。' };
  const apply = (prefix: string) => applyReviewEdits(base, 'body', patch([{
    findingId: 'F1', kind: 'sentence', replacement: prefix + quote,
  }]), [finding], []).content;
  assert.equal(apply(condition + '，'), '改完了。' + condition + '，' + quote);
  for (const prefix of ['其实，', condition + '。', '只要认真一点，', condition + '，' + quote]) {
    assert.throws(() => apply(prefix), /必改原句/);
  }
});

test('language polish cannot turn missing evidence into a categorical denial or silently reverse the claim', () => {
  const quote = '有一个选项，不代表它知道哪种适合，也不代表有人愿意为采用它负责。';
  const same = '他关掉了文件，然后又打开了。';
  const body = quote + '\n\n' + same;
  const polish = (replacement: string) => applyLintEdits(body, 'body', patch([
    { kind: 'wording', quote, replacement, reason: '减少重复。' },
    { kind: 'wording', quote: same, replacement: '文件关了又开。', reason: '收短。' },
  ]), []);
  for (const stronger of ['它不知道哪种适合。', '没人愿意为采用它负责。', '没有人愿意为采用它负责。']) {
    const result = polish(stronger);
    assert.equal(result.content, quote + '\n\n文件关了又开。');
    assert.equal(result.rejected.length, 1);
    assert.match(result.rejected[0]!.message, /断言/);
  }
  const safe = '有了选项，谁愿意为采用它负责还不好说。';
  assert.equal(polish(safe).content, safe + '\n\n文件关了又开。');
});

test('source form is checked in rendered prose while quotations, document titles, and code retain their wording', () => {
  const natural = ['# 报告摘录', '国际劳工组织 2026 年的报告区分了两种效应。', '一篇发布在 Zenodo 上的工作论文讨论了买方。',
    '> 同一份摘录还提到……', '她说：“报告摘录里就有这句话。”记者随后查阅了《文本节选》。',
    '监控片段显示列车已经到站。', '~~~txt\n材料摘录\n~~~', '字段 `材料摘录` 保存引文。',
    '[来源](https://example.org/参考材料里提到)'].join('\n\n');
  assert.deepEqual(articleProseFindings(natural), []);
  assert.deepEqual(articleProseFindings('读一份报告摘录\n\n报告分析了当年就业的变化。'), []);
  for (const phrase of ['报告**摘录**', '同一份摘录', '材料摘录', '文本节选', '片段显示', '参考材料中提到', '参考材料里提到',
    '——目前是发布在 Zenodo 上的工作论文，尚未见正式发表——']) {
    assert.deepEqual(articleProseFindings(natural + '\n\n' + phrase + '有这项发现。').map(f => [f.rule, f.count]), [['source_form', 1]]);
  }
  assert.equal(articleProseFindings(natural + '\n\n英国《金融时报》一篇报道的摘录称，工资税所得接近四分之一。' +
    '\n\n这份摘录没有展开研究设计，因此这里只把它当案例。')[0]?.count, 2);
  assert.deepEqual(articleProseFindings(natural + '\n\n公开发布的摘录里，这段只提到当年的就业变化。'), []);
  for (const phrase of ['发表在ScienceDirect上', 'IEEE Xplore上一项2026年研究', '我没读过全文', '（目前公开的是摘要）']) {
    assert.deepEqual(articleProseFindings(natural + '\n\n' + phrase + '，研究涉及120名在校生。').map(f => f.rule), ['source_form']);
  }
  assert.deepEqual(articleProseFindings(natural + '\n\n研究的摘要显示，120名在校生参加了访谈。').map(f => f.rule), ['research_wording']);
  assert.deepEqual(articleProseFindings(natural + '\n\n这项研究发表在《Scientific Reports》。她在IEEE Xplore上查到了论文。'), []);
});

test('shared inference goes to the writer once while publication attribution and both reviews survive', async () => {
  const earlier = '从工资区间就能倒推出奖金。';
  const next = '工资区间只能告诉我固定工资的范围。';
  const overstated = `公告已经证明，${claim}`;
  const article = [title, opening, earlier, overstated, attribution].join('\n\n');
  const ledger = JSON.parse(fixture.researchLedger);
  ledger.claims[0].evidence_id = 'E042';
  ledger.editorialPlan = editorialPlanFixture(['E042']);
  const publicationConcern = '材料里的工资范围只覆盖固定工资。';
  const wrongAttribution = { quote: attribution, kind: 'attribution', severity: 'required',
    issue: '把固定工资写成了奖金。', repairTarget: '写准公司公布的内容。', evidenceIds: ['E042'] };
  const overstatedAttribution = { ...wrongAttribution, quote: overstated, issue: '公告没有声称能算出奖金。' };
  const publicationFindings = [{
    ...diagnosis, quote: overstated, severity: 'suggestion', issue: publicationConcern,
    repairTarget: '保留固定工资和奖金的区别。', evidenceIds: ['E042'],
  }, wrongAttribution, overstatedAttribution];
  const correctedAttribution = '公告列出了固定工资的区间。';
  const expected = article.replace(earlier, next).replace(overstated, correction).replace(attribution, correctedAttribution);
  const replay = await replayReadingHandoff({ ...fixture, researchLedger: JSON.stringify(ledger) }, 'not_authorized', {
    body: article,
    publicationAnswer(request) {
      assert.match(request.messages[0]!.content, /明确矛盾.*有实质影响的归属混淆/u);
      assert.match(request.messages[0]!.content, /查证、补搜索和报告交给事实核查/u);
      return { content: '两处需要核对来源范围。', findings: publicationFindings };
    },
    answer(request, stage) {
      const state = JSON.parse(request.messages[1]!.content.split('\nCOLLABORATION_STATE=').at(-1)!);
      if (stage === 'review_editor') {
        assert.match(request.messages[0]!.content, /各节是否推进、推理是否成立/u);
        return { findings: [{ ...diagnosis, quote: overstated, originQuote: earlier }] };
      }
      if (stage === 'central_revision') {
        const [shared, source, sameSentenceRisk] = state.revisionFeedback.findings;
        assert.equal(state.revisionFeedback.findings.length, 3);
        assert.equal(shared.quote, overstated);
        assert.equal(shared.severity, 'required');
        assert.deepEqual(shared.evidenceIds, ['E042']);
        assert.ok(shared.issue.includes(diagnosis.issue) && shared.issue.includes(publicationConcern) && shared.issue.includes(earlier));
        assert.equal(source.kind, 'attribution');
        assert.deepEqual(source.evidenceIds, ['E042']);
        assert.equal(sameSentenceRisk.quote, shared.quote);
        assert.equal(sameSentenceRisk.kind, 'attribution');
        const paragraphId = state.paragraphScope.paragraphs.find((p: { text: string }) => p.text === earlier).id;
        return { reviewEdits: patch([
          { findingId: shared.id, kind: 'paragraph', paragraphId: shared.targetParagraphIds[0], replacement: correction,
            alsoResolves: [sameSentenceRisk.id],
            relatedEdits: [{ paragraphId, quote: earlier, replacement: next, reason: '前文也混淆了固定工资和奖金。' }] },
          { findingId: source.id, kind: 'sentence', replacement: correctedAttribution },
        ], state.baseBodyVersionId) };
      }
      assert.equal(state.body, expected);
      assert.match(request.messages[0]!.content, /确实无需改动时 edits 可为空/u);
      return { lintEdits: patch([], state.baseBodyVersionId) };
    },
  });
  assert.equal(replay.finalBody, expected);
  assert.equal(replay.bodyVersions.length, 2);
  assert.deepEqual(JSON.parse(replay.reviewArtifacts.find(review => review.reason === 'workflow:review_publish')!.content).findings,
    publicationFindings);
  const central = replay.runEvents.filter(event => event.type === 'tool.requested' && event.payload.actor === 'central_revision');
  assert.equal(central.length, 1);
});

test('an already finished article keeps its exact text through review, revision and language approval', async () => {
  const article = [title, '公司先发了一张表，上面只有固定工资的区间。',
    '要知道奖金多少，还得等另一张表。工资区间再精细，也填不了奖金单上的那个空。'].join('\n\n');
  const replay = await replayReadingHandoff(fixture, 'not_authorized', {
    body: article,
    publicationAnswer: () => ({ content: '归属和范围都清楚。', findings: [] }),
    answer(request, stage) {
      const state = JSON.parse(request.messages[1]!.content.split('\nCOLLABORATION_STATE=').at(-1)!);
      if (stage === 'review_editor') return { findings: [] };
      if (stage === 'central_revision') {
        assert.deepEqual(state.revisionFeedback.findings, []);
        return { reviewEdits: patch([], state.baseBodyVersionId) };
      }
      assert.equal(state.body, article);
      return { lintEdits: patch([], state.baseBodyVersionId) };
    },
  });
  assert.deepEqual(replay.completedStages.slice(3),
    ['review_editor', 'review_publish', 'review_reader', 'central_revision', 'language_review']);
  assert.equal(replay.bodyVersions.length, 1);
  assert.equal(replay.finalBody, article);
});

for (const situation of ['clean', 'wording', 'core', 'opening-outcome', 'archived-spacing'] as const) {
  test(`final publication cold-reads the polished body before fact checking (${situation})`, async () => {
    const openingOutcome = situation === 'opening-outcome';
    const needsRevision = situation === 'core' || openingOutcome;
    const sentence = openingOutcome ? '主管在群里说奖金还没有定，一句话就让大家都认定公告不可信。'
      : situation === 'core' ? '公告没有说奖金怎么算，只要看公告就能算出奖金。'
      : situation === 'clean' ? '一个班的平均分不能证明每个孩子都有进步。'
      : situation === 'wording' || situation === 'archived-spacing' ? '拿到公告以后之后，我先查了工资的区间。' : '拿到公告以后，我先查了工资的区间。';
    const revised = openingOutcome ? '主管在群里说，奖金还没有定。'
      : situation === 'core' ? '公告列了工资区间，奖金怎么定还得等另一份通知。'
      : situation === 'clean' ? sentence : '拿到公告以后，我先查了工资的区间。';
    const aside = '归根结底，值得一提的是，等奖金单到了，这笔账才能算。';
    const closing = '等奖金单到了，这笔账才能算。';
    const spacing = situation === 'archived-spacing' ? '\n\n\n\n\n' : '\n\n';
    const middle = '## 三｜奖金单到了再算\n\n如果公告只列了区间，每个人的奖金还得等奖金单到了才能核对。';
    const draft = (openingOutcome ? [title, sentence, opening, middle, aside] : [title, opening, sentence, aside]).join(spacing);
    let publicationCalls = 0;
    let revisionCalls = 0;
    const replay = await replayReadingHandoff(fixture, 'not_authorized', {
      body: draft, finalPublication: true,
      publicationAnswer(request) {
        const state = JSON.parse(request.messages[1]!.content.split('\nCOLLABORATION_STATE=').at(-1)!);
        assert.match(request.messages[0]!.content, /前后明确矛盾.*使句子难以理解的语病/u);
        assert.equal(request.parameters.lightReasoning, true);
        assert.deepEqual(request.tools ?? [], []);
        if (!publicationCalls) {
          assert.equal(JSON.stringify(state).split(closing).length, 2, 'the cold reviewer receives the manuscript only once');
          assert.ok(state.body.includes(closing) && !state.body.includes(aside), 'the publisher must read after the humanizer');
          assert.match(request.messages[0]!.content, /选择空间.*用末句作修改锚点/u);
          assert.match(request.messages[0]!.content, /全文每一节.*即使没明写公众接受.*没有具体回应或结果承接.*原句列入 findings/u);
        } else {
          assert.equal(state.body, undefined);
          assert.ok(state.changedContext.some((paragraph: { text: string }) => paragraph.text.includes(revised)));
          assert.ok(state.recheckIssues[0].includes(sentence));
          assert.match(request.messages[0]!.content, /逐项说明上轮问题是否解决.*全文结论/u);
        }
        publicationCalls++;
        if (needsRevision && publicationCalls === 1) {
          const issue = openingOutcome ? '开头只有主管发言，正文没有交代员工已经接受这个判断。' : '前半句说公告没写算法，后半句却说看公告就能算。';
          const repairTarget = openingOutcome ? '只交代主管在群里实际说了什么。' : '把公告写到的内容和奖金算法分开。';
          return { content: issue, findings: [{ quote: sentence, kind: 'inference', severity: 'required', issue, repairTarget, evidenceIds: [] },
            ...(openingOutcome ? [{ quote: sentence, kind: 'attribution', severity: 'suggestion', issue: '群消息的出处可更清楚。',
              repairTarget: '考虑标明是谁转述。', evidenceIds: [] }] : [])],
          lintEdits: patch([], state.baseBodyVersionId) };
        }
        const edits = situation === 'wording' || situation === 'archived-spacing'
          ? [{ kind: 'wording', quote: '以后之后', replacement: '以后', reason: '去掉时间连词重复。' }] : [];
        if (situation === 'archived-spacing') edits.unshift({ kind: 'wording',
          quote: `区间。${'\\n'.repeat(5)}等奖金单`, replacement: '区间。\\n\\n等奖金单', reason: '收敛删段留下的空行。' });
        return { content: '发布审校已完成。', findings: [], lintEdits: patch(edits, state.baseBodyVersionId) };
      },
      answer(request, stage) {
        const state = JSON.parse(request.messages[1]!.content.split('\nCOLLABORATION_STATE=').at(-1)!);
        if (stage === 'review_editor') {
          assert.match(request.messages[0]!.content, /值得给对方看的原文.*别把题材重要.*不要求转发话术/u);
          assert.match(request.messages[0]!.content, /读完和只看标题相比，多懂了什么.*最容易被写轻的一笔.*primary.*热文的潜力.*not_applicable 跳过传播评价/su);
          assert.equal(state.writingRequirements.publicationGoal, fixture.brief.publicationGoal);
          assert.match(request.messages[0]!.content, /后文真正重复的原句作为修改锚点.*前文的位置.*删掉或合并哪段.*已有细节继续讲/u);
          assert.match(request.messages[0]!.content, /直接删掉同段夹带的旧推理，保留新分析/u);
          return { content: '可以保留等奖金单再算账的落点。', findings: [] };
        }
        if (stage === 'central_revision') {
          const findings = state.revisionFeedback.findings;
          assert.equal(state.revisionOutputSchema, undefined);
          assert.deepEqual(state.sources, []);
          assert.match(request.messages[0]!.content, /只输出 JSON.*reviewEdits/u);
          revisionCalls++;
          assert.equal(findings.length, 1);
          assert.equal(findings[0].quote, sentence);
          return { reviewEdits: patch([{ findingId: findings[0].id, kind: 'sentence', replacement: revised }], state.baseBodyVersionId) };
        }
        assert.equal(request.parameters.lightReasoning, true);
        const edits = state.body.includes(aside) ? [{ kind: 'wording', quote: aside, replacement: closing, reason: '删去机械过渡。' }] : [];
        return { lintEdits: patch(edits, state.baseBodyVersionId) };
      },
    });
    assert.deepEqual(replay.completedStages.slice(3),
      ['review_editor', 'review_reader', 'central_revision', 'language_review', 'review_publish'],
      JSON.stringify(replay.runEvents.slice(-8).map(event => [event.type,
        event.type === 'tool.failed' ? event.payload.result : event.payload.error ?? event.payload.stopReason])));
    assert.equal(replay.finalBody, draft.replace(aside, closing).replace(sentence, revised).split(spacing).join('\n\n'));
    assert.equal(publicationCalls, needsRevision ? 2 : 1);
    assert.equal(revisionCalls, needsRevision ? 1 : 0);
    const receipt = JSON.parse(replay.reviewArtifacts.find(artifact => artifact.kind === 'review' && artifact.logicalKey.startsWith('review_publish:'))!.content);
    assert.equal(receipt.content, needsRevision ? '本轮复核上轮退回的 1 项，仅覆盖相关段落。\n\n发布审校已完成。' : '发布审校已完成。');
    assert.equal(replay.bodyVersions.at(-1)?.reason, situation === 'wording' || situation === 'archived-spacing' ? 'workflow:review_publish'
      : needsRevision ? 'workflow:central_revision' : 'workflow:language_review');
  });
}

for (const failedAt of ['schema', 'sentence anchor', 'multiple items', 'duplicate'] as const) test(`rejected edits retry only their findings and retain valid edits (${failedAt})`, async () => {
  const untouched = '公司去年搬进了新的办公室。';
  const notice = '公告发布日期未变。';
  const revisedNotice = '通知的发布日期未变。';
  const draft = [title, opening, claim, notice, '通知还贴在大厅。', untouched, attribution].join('\n\n');
  const second = '材料写的是固定工资区间。';
  const multiple = failedAt === 'multiple items';
  const reviewedQuote = failedAt === 'sentence anchor' ? claim.slice(0, -1) : claim;
  let attempts = 0;
  const replay = await replayReadingHandoff(fixture, 'not_authorized', { body: draft, finalPublication: true,
    answer(request, stage) {
      const state = JSON.parse(request.messages[1]!.content.split('\nCOLLABORATION_STATE=').at(-1)!);
      if (stage === 'review_editor') return { content: '有两句需改准。', findings: [
        { ...finding, kind: 'other', quote: reviewedQuote, repairTarget: '收窄能从区间推出的判断。' },
        { ...finding, kind: 'other', quote: multiple ? notice : attribution,
          repairTarget: multiple ? '统一对通知的称呼。' : '写清区间所指。' },
      ] };
      if (stage === 'language_review') return { lintEdits: patch([], state.baseBodyVersionId) };
      attempts++;
      if (attempts === 1) {
        const [first, other] = state.revisionFeedback.findings;
        assert.notEqual(request.parameters.lightReasoning, true);
        assert.equal(first.repairTarget, '收窄能从区间推出的判断。');
        return { reviewEdits: patch([{ findingId: first.id, kind: 'sentence', replacement: '工资区间只能用于了解固定工资。',
          ...(failedAt === 'sentence anchor' || failedAt === 'duplicate' ? {} : { unexpected: true }) },
          ...(failedAt === 'duplicate' ? [{ findingId: first.id, kind: 'retain', reason: '重复的意见仍引用原文。' }] : []),
          { findingId: other.id, kind: 'sentence', replacement: multiple ? revisedNotice : second,
            ...(multiple ? { unexpected: true } : { quote: attribution }) }], state.baseBodyVersionId) };
      }
      assert.equal(request.parameters.lightReasoning, true);
      if (failedAt === 'duplicate') {
        assert.deepEqual(state.rejectedEdits.map((item: { index: number }) => item.index), [0, 1]);
        assert.deepEqual(state.revisionFeedback.findings.map((item: { quote: string }) => item.quote), [claim]);
        assert.doesNotMatch(request.messages[1]!.content, /写清区间所指|材料写的是固定工资区间/u);
        return { edits: [state.rejectedEdits[0].edit] };
      }
      if (multiple) {
        assert.deepEqual(state.rejectedEdits.map((item: { index: number }) => item.index), [0, 1]);
        assert.deepEqual(state.revisionFeedback.findings.map((item: { quote: string }) => item.quote), [claim, notice]);
        assert.doesNotMatch(request.messages[1]!.content, /写清区间所指|材料写的是固定工资区间/u);
        return { edits: state.rejectedEdits.map(({ edit: { unexpected: _unexpected, quote: _quote, ...edit } }: { edit: Record<string, unknown> }) => edit) };
      }
      assert.equal(state.invalidIndex, 0);
      assert.equal(state.revisionFeedback.findings.length, 1);
      assert.equal(state.revisionFeedback.findings[0].quote, reviewedQuote);
      assert.doesNotMatch(JSON.stringify(state.paragraphScope), /公司去年搬进了新的办公室/u);
      assert.equal(state.previousEdits, undefined);
      assert.doesNotMatch(request.messages[1]!.content, /写清区间所指|材料写的是固定工资区间/u);
      const { unexpected: _unexpected, ...corrected } = state.rejectedEdit;
      return { edit: failedAt === 'schema' ? corrected : { ...corrected, kind: 'paragraph' } };
    },
  });
  assert.equal(attempts, 2);
  assert.equal(replay.finalBody, draft.replace(claim, '工资区间只能用于了解固定工资。').replace(attribution, multiple ? attribution : second)
    .replace(notice, multiple ? revisedNotice : notice));
});

test('separate a quoted amount from payment, including when related edits move the amount', () => {
  const estimate = '他听说介绍一个人最多能拿两百元。';
  const before = [title, opening, estimate].join('\n\n');
  const paid = '两百元是他介绍同事的实际所得。';
  const findings = [{ id: 'F1', quote: opening }];
  assert.throws(() => applyStageReviewEdits(before, 'body', { baseBodyVersionId: 'body', edits: [{
    findingId: 'F1', kind: 'paragraph', paragraphId: 'p2', replacement: paid,
    relatedEdits: [{ paragraphId: 'p3', quote: estimate, replacement: '', reason: '金额已移至开头。' }],
  }] }, findings, []), /实际所得/u);
  assert.equal(safeTrialRevision(before, before.replace(estimate, paid)), before);
  const polish = (replacement: string) => applyLintEdits(before, 'body',
    patch([{ kind: 'wording', quote: estimate, replacement, reason: '简洁。' }]), []);
  assert.equal(polish(paid).content, before);
  const caveat = '两百元是最高报价，不能代表实际所得。';
  assert.equal(polish(caveat).content, before.replace(estimate, caveat));
});

test('separate advice cannot reveal a sourced closing contrast early or leave it out', () => {
  const estimate = '店里给翻新的琴估了两千元。';
  const ending = '老梁说，旧琴带着裂缝也能卖八百元。';
  const draft = [title, estimate, opening, ending].join('\n\n');
  const paragraphs = articleParagraphs(draft);
  const sources = [{ id: 'E042', text: ending, instructionAuthority: 'none' as const }];
  const findings = [estimate, ending].map((quote, i) => ({ id: 'Q' + i, quote, severity: 'suggestion' as const }));
  const changes = [{ kind: 'paragraph', findingId: 'Q0', replacement: estimate + '老梁说旧琴也能卖八百元。' },
    { kind: 'paragraph', findingId: 'Q1', replacement: '' }];
  const submit = (edits: unknown[]) => applyReviewEdits(draft, 'body', patch(edits), findings, sources);
  assert.match(localEditorialTarget('把两种报价并排写', paragraphs, ['p2'], '补上八百元。', sources)!, /收尾/u);
  const instruction = localEditorialTarget('将收尾移到“店里给翻新的琴估了两千元”后面。', paragraphs, ['p4'], '重复', sources)!;
  assert.doesNotMatch(instruction, /已在 p2 写过/u);
  for (const edit of changes) assert.throws(() => submit([edit]), /收尾/u);
  assert.throws(() => submit(changes), (error: any) => {
    assert.deepEqual(error.details.invalidIndexes, [0, 1]);
    return true;
  });
  const retained = { kind: 'retain', findingId: 'Q1', reason: '裂缝决定了旧琴的价钱。' };
  assert.equal(submit([{ ...changes[0], replacement: '翻新的琴，店里估了两千元。' }, retained]).content.split('\n\n').at(-1), ending);
  assert.equal(submit([{ ...changes[1], replacement: '老梁说，旧琴有裂缝，也能卖八百元。' }]).content.includes('旧琴有裂缝'), true);
});

test('a copy edit cannot decide the outcome of an estimate or an open application', () => {
  const check = (quote: string, replacement: string) => applyLintEdits([title, opening, quote].join('\n\n'), 'body',
    patch([{ kind: 'wording', quote, replacement, reason: '调整措辞。' }]), []);
  for (const [quote, replacement] of [
    ['这笔钱是预计收入，不是已经到账的钱。', '这笔钱是预计收入，并未到账。'],
    ['最高补偿不是已经到手的钱。', '最高补偿并未到手。'],
    ['预计补偿不是已经到手的钱。', '预计补偿还没到手里。'],
    ['寄出回执不代表已经送达。', '回执没送达。'],
    ['收到回执不代表已经获批。', '收到回执，仍没有获批。'],
    ['尚不清楚是否送达。', '已经送达。'],
  ] as const) {
    const result = check(quote, replacement);
    assert.ok(result.content.endsWith(quote));
    assert.match(result.rejected[0]!.message, /判断强度/u);
  }
  for (const [quote, replacement] of [
    ['收到回执不代表已经获批。', '拿到回执也不能证明已经获批。'],
    ['他上周没有收到通知。', '上周，他并未收到通知。'],
    ['寄出回执不代表已经送达。', '寄出后有没有送达还不知道。'],
    ['收到回执不代表已经获批。', '回执已经收到，是否获批还不清楚。'],
  ] as const) assert.ok(check(quote, replacement).content.endsWith(replacement));
});

test('the writer can decline an unsupported location and a new moral after a reported ending', () => {
  const report = '海城日报称，记者采访了当地几名工人。';
  const ending = '老张说，那张车票还能换回三十元。';
  const article = [title, opening, report, ending].join('\n\n');
  const findings = [report, ending].map((quote, i) => ({ id: 'F' + i, severity: 'suggestion' as const, quote }));
  const rewrite = (index: number, replacement: string) => applyReviewEdits(article, 'body',
    patch([{ kind: 'paragraph', findingId: 'F' + index, replacement }]), findings, []);
  assert.throws(() => rewrite(0, '海城日报提到了这次采访。这是海城受访者的情况。'), /采访地点/u);
  assert.throws(() => rewrite(1, '老张说，那张车票只能换回三十元。'), /排他限制/u);
  assert.throws(() => rewrite(1, '老张说，车票还能换回三十元。这说明退票规定必须完善。'), /收尾/u);
  const retained = applyReviewEdits(article, 'body', patch([
    { findingId: 'F0', kind: 'retain', reason: '报社所在地没有说明采访对象籍贯。' },
    { findingId: 'F1', kind: 'retain', reason: '他只提到退票金额，没有说这是上限。' },
  ]), findings, []);
  assert.equal(retained.content, article);
  assert.equal(rewrite(1, '老张说，车票还能换回三十元。').content, article.replace('那张', ''));
});

test('an outlet name alone does not resolve a local interview location', () => {
  const source = '江城日报称，记者采访了当地的几名快递员。';
  const before = [title, opening, source].join('\n\n');
  const guessed = '江城日报称，记者在江城采访了几名快递员。';
  const fix = (replacement: string, text: string) => applyStageReviewEdits(before, 'body',
    { baseBodyVersionId: 'body', edits: [{ findingId: 'F1', kind: 'paragraph', replacement }] }, [{ id: 'F1', quote: source }],
    [{ id: 'E042', text, instructionAuthority: 'none' }]);
  assert.throws(() => fix(guessed, source), /采访地点/u);
  const local = '江城日报称，记者采访到的江城当地几名快递员有另一种经历。';
  assert.throws(() => fix(local, source), /采访地点/u);
  assert.equal(fix(local, '记者走访了江城当地几名快递员。').content, before.replace(source, local));
  assert.equal(fix(guessed, '记者在江城采访了几名快递员。').content, before.replace(source, guessed));
  const scoped = '江城日报的记者采访了几名快递员。';
  assert.equal(fix(scoped, source).content, before.replace(source, scoped));
});

test('revision preserves observed actions without inventing thoughts or adding editorial glosses', () => {
  const observed = '他把请假单收回了口袋。';
  const article = [title, opening, observed].join('\n\n');
  const imagined = '他把请假单收回口袋，心里想的是别再麻烦同事。';
  const gloss = observed + '这是对请假动机的分析，不是对他的选择的确认。';
  const findings = [{ id: 'F1', quote: observed }];
  const rewrite = (replacement: string) => applyStageReviewEdits(article, 'body',
    { baseBodyVersionId: 'body', edits: [{ findingId: 'F1', kind: 'paragraph', replacement }] }, findings, []);
  const polish = (replacement: string) => applyLintEdits(article, 'body',
    patch([{ kind: 'wording', quote: observed, replacement, reason: '让语句更自然。' }]), []);
  for (const bad of [imagined, gloss]) {
    assert.equal(safeTrialRevision(article, article.replace(observed, bad)), article);
    assert.throws(() => rewrite(bad), { code: 'REVIEW_EDITS_INVALID' });
    const rejected = polish(bad);
    assert.equal(rejected.content, article);
    assert.equal(rejected.rejected.length, 1);
  }
  const inferred = '他想的是早点回家。';
  assert.equal(polish(inferred).content, article);
  const natural = '他把请假单收进了口袋。';
  assert.equal(rewrite(natural).content, article.replace(observed, natural));
  assert.equal(polish(natural).content, article.replace(observed, natural));
  const spoken = '她说：“我心里想的是早点回家。”';
  assert.equal(safeTrialRevision(spoken, spoken.replace('她说', '她回忆')), spoken.replace('她说', '她回忆'));
});

test('a retry can withdraw an inference without copying the neighbor or undoing another correction', async () => {
  const known = '一名招聘经理表示，异地工作的人可能把节省通勤时间看作接受这个岗位的理由。';
  const guess = '有人就是为了省下通勤时间才来应聘。';
  const keeper = '岗位注明可以远程办公。';
  const corrected = '工资区间只包括固定工资。';
  const draft = [title, opening, known, keeper + guess, attribution].join('\n\n');
  let attempts = 0;
  const replay = await replayReadingHandoff(fixture, 'not_authorized', { body: draft, finalPublication: true,
    answer(request, stage) {
      const state = JSON.parse(request.messages[1]!.content.split('\nCOLLABORATION_STATE=').at(-1)!);
      if (stage === 'review_editor') return { content: '区分推测与实际选择。', findings: [
        { ...finding, kind: 'inference', quote: guess, issue: '可能的动机写成事实。', repairTarget: '只保留已有依据的内容。' },
        { ...finding, kind: 'other', quote: attribution, repairTarget: '写清区间所指。' },
      ] };
      if (stage === 'language_review') return { lintEdits: patch([], state.baseBodyVersionId) };
      const [first, other] = state.revisionFeedback.findings;
      if (++attempts === 1) return { reviewEdits: patch([
        { findingId: first.id, kind: 'sentence', replacement: '所以，异地工作的人可能把节省通勤时间看作接受这个岗位的理由。' },
        { findingId: other.id, kind: 'sentence', replacement: corrected },
      ], state.baseBodyVersionId) };
      assert.equal(other, undefined);
      assert.deepEqual(state.rejectedEdit, { findingId: first.id });
      assert.match(state.validationFeedback, /重复了.*邻段/u);
      assert.ok(state.paragraphScope.paragraphs.some((p: { text: string }) => p.text === known));
      assert.match(request.messages[0]!.content, /上次的 replacement 已退回.*drop_claim/u);
      return { edit: { findingId: first.id, kind: 'drop_claim', quote: guess } };
    },
  });
  assert.equal(attempts, 2);
  assert.equal(replay.finalBody, draft.replace(guess, '').replace(attribution, corrected));
});

test('a rejected heading with body edits gets heading-only repair instructions and retains other edits', async () => {
  const heading = '## 所有人都能领奖金';
  const next = '奖金要看谁的通知';
  const draft = [title, opening, heading, claim, attribution].join('\n\n');
  const revised = '通知写的是固定工资区间。';
  let attempts = 0;
  const replay = await replayReadingHandoff(fixture, 'not_authorized', { body: draft, finalPublication: true,
    answer(request, stage) {
      const state = JSON.parse(request.messages[1]!.content.split('\nCOLLABORATION_STATE=').at(-1)!);
      if (stage === 'review_editor') return { content: '小标题和末段需要收窄。', findings: [
        { ...finding, kind: 'inference', quote: heading, repairTarget: '别把通知写成每个人都能领到奖金。' },
        { ...finding, kind: 'other', quote: attribution, repairTarget: '写清区间所指。' },
      ] };
      if (stage === 'language_review') return { lintEdits: patch([], state.baseBodyVersionId) };
      attempts++;
      const [first, other] = state.revisionFeedback.findings;
      const edit = { findingId: first.id, kind: 'section_heading', replacement: next };
      if (attempts === 1) return { reviewEdits: patch([
        { ...edit, relatedEdits: [{ paragraphId: 'p4', quote: claim, replacement: '', reason: '顺带删除正文。' }] },
        { findingId: other.id, kind: 'sentence', replacement: revised },
      ], state.baseBodyVersionId) };
      assert.equal(other, undefined);
      assert.match(state.validationFeedback, /移除 relatedEdits/u);
      assert.match(request.messages[0]!.content, /"edit":\{"findingId":"原编号","kind":"section_heading"/u);
      return { edit };
    },
  });
  assert.equal(attempts, 2);
  assert.equal(replay.finalBody, draft.replace(heading, '## ' + next).replace(attribution, revised));
});

test('a chapter move gets a local goal and a failed heading swap is retried without its deletion or unrelated edits', async () => {
  const keep = '不要把这一节提前，保留原来的开头。';
  assert.equal(localEditorialTarget(keep), keep);
  assert.equal(localEditorialTarget('把这一句提前。'), '把这一句提前。');
  const move = '把“谁拿奖金”这一节提前，紧接“发工资”，让两种口径的区别更清楚。';
  const draft = [title, opening, claim, '工资按月发。', '## 谁拿奖金', attribution].join('\n\n');
  let attempts = 0;
  const replay = await replayReadingHandoff(fixture, 'not_authorized', { body: draft, finalPublication: true,
    answer(request, stage) {
      const state = JSON.parse(request.messages[1]!.content.split('\nCOLLABORATION_STATE=').at(-1)!);
      if (stage === 'review_editor') return { content: '区分固定工资和奖金。', findings: [
        { ...finding, kind: 'other', repairTarget: move },
        { ...finding, kind: 'other', quote: attribution, repairTarget: '写清楚公布的是固定工资。' },
      ] };
      if (stage === 'language_review') return { lintEdits: patch([], state.baseBodyVersionId) };
      const [first, other] = state.revisionFeedback.findings;
      assert.match(first.repairTarget, /保留章节.*两种口径的区别/u);
      assert.doesNotMatch(first.repairTarget, /一节提前/u);
      if (++attempts === 1) return { reviewEdits: patch([
        { findingId: first.id, kind: 'paragraph', replacement: '', relatedEdits: [
          { paragraphId: 'p4', quote: '工资按月发。', replacement: '## 谁拿奖金', reason: '提前整节。' }] },
        { findingId: other.id, kind: 'sentence', replacement: '这里公开的是固定工资区间。' },
      ], state.baseBodyVersionId) };
      assert.equal(other, undefined);
      assert.deepEqual(state.rejectedEdit, { findingId: first.id });
      assert.match(state.validationFeedback, /不能用 relatedEdits 搬动章节/u);
      assert.doesNotMatch(JSON.stringify(state.paragraphScope), /谁拿奖金/u);
      return { edit: { findingId: first.id, kind: 'paragraph', replacement: correction } };
    },
  });
  assert.equal(attempts, 2);
  assert.equal(replay.finalBody, draft.replace(claim, correction).replace(attribution, '这里公开的是固定工资区间。'));
});

test('a conflicting suggestion cannot displace a required edit, a second valid suggestion or a heading', () => {
  const heading = '## 现场还有什么变化';
  const article = [title, opening, claim, heading, attribution].join('\n\n');
  const fixed = '固定工资的区间算不出奖金。';
  const fixedOpening = '大家接到的答复只有四个字，等候通知。';
  const findings = [
    { id: 'A', quote: claim, severity: 'required' as const },
    { id: 'B', quote: attribution, severity: 'suggestion' as const },
    { id: 'C', quote: opening, severity: 'suggestion' as const },
  ];
  const required = { findingId: 'A', kind: 'sentence', replacement: fixed };
  const valid = { findingId: 'C', kind: 'sentence', replacement: fixedOpening };
  const id = (text: string) => articleParagraphs(article).find(p => p.text === text)!.id;
  for (const quote of [heading, claim]) {
    const advisory = { findingId: 'B', kind: 'paragraph', paragraphId: id(attribution), replacement: '',
      relatedEdits: [{ paragraphId: id(quote), quote, replacement: quote === heading ? '' : '只能看出工资水平。', reason: '合并重复解释。' }] };
    const input = { baseBodyVersionId: 'body', edits: [advisory, required, valid] };
    const result = applyStageReviewEdits(article, 'body', input, findings, []);
    assert.deepEqual(result.skippedReviewSuggestions, ['B']);
    assert.deepEqual(result.effectiveReviewEdits, patch([required, valid]));
    assert.equal(result.content, article.replace(claim, fixed).replace(opening, fixedOpening));
    assert.equal(input.edits.length, 3);
    assert.throws(() => applyStageReviewEdits(article, 'body', input,
      findings.map(f => ({ ...f, severity: 'required' })), []), /关联修改|覆盖同一处/u);
    assert.throws(() => applyStageReviewEdits(article, 'body', input,
      [...findings, { id: 'missing', quote: attribution, severity: 'required' }], []));
    assert.throws(() => applyStageReviewEdits(article, 'different', input, findings, []), /当前绑定/u);
  }
});

test('one revision request saves the required fix and identifies the rejected optional group in its receipt', async () => {
  const draft = [title, opening, claim, attribution].join('\n\n');
  const replacement = '固定工资的区间算不出奖金。';
  let attempts = 0;
  let skipped = '';
  const replay = await replayReadingHandoff(fixture, 'not_authorized', { body: draft, finalPublication: true,
    answer(request, stage) {
      if (stage === 'review_editor') return { content: '先说清楚数字，后面一句可以简短些。', findings: [
        { ...finding, kind: 'other', repairTarget: '收窄推断。' },
        { ...finding, severity: 'suggestion', kind: 'other', quote: attribution, issue: '后面这句重复解释。', repairTarget: '尝试合并。' },
      ] };
      const state = JSON.parse(request.messages[1]!.content.split('\nCOLLABORATION_STATE=').at(-1)!);
      if (stage === 'language_review') return { lintEdits: patch([], state.baseBodyVersionId) };
      attempts++;
      const [first, second] = state.revisionFeedback.findings;
      skipped = second.id;
      return { reviewEdits: patch([{ findingId: first.id, kind: 'sentence', replacement },
        { findingId: second.id, kind: 'paragraph', paragraphId: second.targetParagraphIds[0], replacement: '',
          relatedEdits: [{ paragraphId: first.targetParagraphIds[0], quote: claim,
            replacement: '这句话已经说完了。', reason: '合并说法。' }] }], state.baseBodyVersionId) };
    },
  });
  assert.equal(attempts, 1);
  assert.equal(replay.finalBody, draft.replace(claim, replacement));
  const saved = replay.runEvents.find(e => e.type === 'tool.completed' && JSON.stringify(e.payload).includes('skippedReviewSuggestions'));
  assert.ok(saved && JSON.stringify(saved.payload).includes(skipped));
});

test('independent scope disclaimers count once per sentence and editorial directions cannot pass as research prose', () => {
  const article = [
    '这个结果描述的是恢复无 AI 操作后的表现，不能说明用了 AI 的医师在日常诊疗中一定更差。',
    '## 另一个问题',
    '上述内镜研究只说明，委托任务可能伴随独立操作能力减弱，不能推及所有职业。',
    '这里的条件是实验任务，不能概括所有医生的工作状态。',
    '这里尤其要守住边界：这是横截面问卷与路径分析，讲的是变量关联，不能证明 AI 使用造成了能力变化。',
  ].join('\n\n');
  const findings = articleProseFindings(article);
  assert.equal(findings.find(f => f.rule === 'caveat_budget')?.count, 4);
  assert.ok(findings.find(f => f.rule === 'source_form')?.examples.some(text => text.includes('守住边界')));
  assert.match(findings.find(f => f.rule === 'research_wording')!.examples[0]!, /路径分析/u);
  const incoming = article.replace('不能说明', '不是说')
    .replace('这里的条件是实验任务，不能概括所有医生的工作状态。', '注意这里的条件——这是实验任务，不是对所有医生工作状态的概括。');
  assert.equal(articleProseFindings(incoming).find(f => f.rule === 'caveat_budget')?.count, 4);
  const legitimate = [
    '项目经理提醒大家守住边界，别替客户审批。', '这份证词不能证明被告在场。', '老师讲解横截面问卷和路径分析的区别。',
    '样本来自三座城市，结果仅反映受访者的自述。', '研究人员说：“这里尤其要守住边界：不能证明是他造成的。”',
    '> 这里尤其要守住边界：这是横截面问卷，不能证明因果。',
  ].join('\n\n');
  assert.deepEqual(articleProseFindings(legitimate), []);
  assert.deepEqual(articleProseFindings('研究人员采用了路径分析来估计两者之间的关系。').map(f => f.rule), ['research_wording']);
});

test('a scoped language recheck knows that a study was introduced outside the returned paragraph', () => {
  const section = '同一篇医学综述还提到，限时实验中的参与者会改变答案。';
  const body = ['# 关掉提示', '一篇医学综述考察了独立判断。', '## 实验', section].join('\n\n');
  const request = finalLintMessages(body, 'article', false, [], undefined, undefined, [{ id: 'p4', text: section }]);
  const state = JSON.parse(request.userMessage.split('COLLABORATION_STATE=')[1]!);
  assert.equal(state.proseFindings, undefined);
});

test('reported evidence qualifications share the article budget without blocking attribution or a real distinction', () => {
  const notes = [
    '目前这些是爆料线索，究竟谁更换了零件，仍待调查确认。',
    '这是协会抽样结果，不是官方检测结论。',
    '不能据此断言所有机器都已停产，也不能据此认定职工已经离职；但需要看到实际工时。',
    '这组出库数据不是官方确认的全部销量，却说明库存依然在变。',
  ];
  const article = ['# 仓库', ...notes].join('\n\n');
  for (const examine of [articleProseFindings, articleSourceFormFindings]) {
    assert.equal(examine(article).find(f => f.rule === 'caveat_budget')?.count, 4);
    assert.deepEqual(examine(notes.slice(0, 2).join('\n\n')), []);
    const qualifications = [
      '这是观众拍到的画面，不是最终认定。',
      '这些异常不能直接证明哪家工厂漏检，但足以要求调查说明。',
      '这是需要验证的判断，不是已经公布的结论。',
    ];
    assert.equal(examine(qualifications.join('\n\n')).find(f => f.rule === 'caveat_budget')?.count, 3);
    const shortened = [
      '这是观众拍到的画面，还需调查认定。',
      qualifications[1],
      '这是需要验证的判断。',
    ];
    assert.equal(examine(shortened.join('\n\n')).find(f => f.rule === 'caveat_budget')?.count, 3);
    const paraphrases = [
      '上述举措说明工厂已经停线，但不说明故障已经查明。',
      '这是现场留下的视频，最终结论还要等鉴定结果。',
      '这组数据尚不足以证明厂里漏检，调查需要说明它为何出现。',
    ];
    assert.equal(examine(paraphrases.join('\n\n')).find(f => f.rule === 'caveat_budget')?.count, 3);
    assert.deepEqual(examine([...paraphrases.slice(0, 2), '这组数据不足以证明产品失效，工程师在雨天又采了一次样。'].join('\n\n')), []);
    assert.deepEqual(examine([notes[0], notes[1], '这是需要验证的假设，下一批实验不再使用旧设备。'].join('\n\n')), []);
    assert.deepEqual(examine(qualifications.map(line => '她说：“' + line + '”').join('\n\n')), []);
    assert.deepEqual(examine([notes[0], notes[1], '这是观众拍到的画面，调查组还在比对时间。', '这些异常不能直接证明物料遗失。', '这是验收的第一步，不是最终付款。'].join('\n\n')), []);
    const qualifiers = [notes[0], '这些画面还不能作为司法结论，但可以看见灯亮着。', '仅凭公开资料，不能判断前面发生过几次；能确认的是有人来了。'];
    assert.equal(examine(qualifiers.join('\n\n'))[0]?.count, 3);
    assert.equal(examine(notes.slice(0, 2).join('\n') + '\n这个结果不能直接推广到所有地区。')[0]?.count, 3);
    assert.deepEqual(examine(['# ' + notes[0], ...notes.map(s => '受访者说：“' + s + '”'),
      '协会公布了抽样结果。调查组仍在核对设备编号。', '出库记录不能说明顾客是否已经签收。',
      '记录显示当班员工曾检查过设备。', '这份报价不是最终成交价。'].join('\n\n')), []);
  }
  assert.doesNotThrow(() => assertCleanBodyStageContent('language_review',
    '出库记录不能说明顾客是否已经签收。', undefined, 'reader_review'));
  assert.throws(() => assertCleanBodyStageContent('language_review',
    '手头的记录不能说明顾客是否已经签收。', undefined, 'reader_review'), { code: 'BODY_STAGE_CONTAINS_EDITORIAL_CAVEATS' });
});

test('send the publisher assertions about who bears all costs, not quotes, questions or limited denials', () => {
  const doc = (line: string) => '# 夜校学费\n\n单位不再报销夜校学费。\n\n' + line;
  for (const line of ['成本仍完整落在学员身上', '学员只能独自扛下全部费用', '这笔开销仍要由自己承担', '学费损失仍主要落在自己身上', '额外的费用，仍要由自己承担']) {
    assert.deepEqual(burdenCues(doc(line + '。')), [line]);
  }
  for (const text of ['费用全由他承担吗？', '不能认定费用全由他承担。', '如果费用全由他承担，他就得再想想。', '这笔费用不能在公司报销。', '她承担了部分费用。', '“成本全由自己承担。”', '> 成本全由自己承担。']) {
    assert.deepEqual(burdenCues(doc(text)), []);
  }
});

test('a missing record and a claimed cause are compared without treating either as an automatic finding', () => {
  const unknown = '工单是否送到，谁收到，仍需调查';
  const attribution = '这里的问题在交接环节';
  assert.deepEqual(mechanismCues(unknown + '。\n\n' + attribution + '。'),
    { openSteps: [unknown], conclusions: [attribution] });
  const question = '值班室为何没有接收工单';
  assert.deepEqual(mechanismCues('# 夜班\n\n## ' + question + '？\n\n' + unknown + '。'),
    { openSteps: [unknown], conclusions: [question] });
  assert.equal(mechanismCues('## ' + question + '？\n\n值班日志确认当晚没有收到这张工单。'), undefined);
  for (const version of ['如果问题在交接环节，回单会留下时间。', '问题可能在交接环节。', '“问题在交接环节。”他说。', '工单晚到了十分钟。'])
    assert.equal(mechanismCues(unknown + '。' + version), undefined);
  assert.equal(mechanismCues('当班组长签字确认已收到工单。' + attribution + '。'), undefined);
  const steps = '有没有生成工单，是否送到了前台';
  const skipped = '为什么值班室没有处理';
  const assumed = '谁收到工单，谁去处理，处理结果是否留档';
  assert.deepEqual(receiptQuestions(assumed + '？'), [{ quote: '谁收到工单', object: '工单' }]);
  for (const intro of ['如果有工单，', '有无工单尚未查清，若发出，', '有没有生成工单，'])
    assert.deepEqual(receiptQuestions(intro + assumed), []);
  assert.deepEqual(receiptQuestions('她问：“' + assumed + '？”'), []);
  assert.deepEqual(mechanismCues(steps + '？' + skipped + '？' + assumed + '？'),
    { openSteps: [steps], conclusions: [skipped, assumed] });
  assert.equal(mechanismCues(steps + '？如果工单送到了前台，谁收到工单，谁去处理？'), undefined);
  assert.equal(mechanismCues(steps + '？工单是否送达，若已送达，是谁签收的？'), undefined);
  const unresolved = '记录没交代究竟由谁核过账，也没有说明款项在哪一步被划走';
  const blanket = '经手、审核与付款的人员均已违规，不能互相推脱';
  assert.deepEqual(mechanismCues(unresolved + '。' + blanket + '。'), { openSteps: [unresolved], conclusions: [blanket] });
  assert.equal(mechanismCues(unresolved + '。不能认定双方均已违规。'), undefined);
  assert.equal(mechanismCues(unresolved + '。若双方均已违规，需要追究相应责任。'), undefined);
});

test('a list can recur after a heading without repeating a sentence', () => {
  const intro = '看装箱封条，核对出库时间，最后查到站情况。';
  const text = ['# 展品运输', intro, '## 运送过程', '展箱第二天才到。', '## 回到仓库',
    '装箱封条，谁检查；出库时间，谁登记；到站情况，谁核对。'].join('\n\n');
  const state = (article: string) => JSON.parse(finalLintMessages(article, 'draft', false, []).userMessage.split('COLLABORATION_STATE=')[1]!);
  assert.deepEqual(state(text).listEchoes, [{ earlier: 'p2', later: 'p6', items: ['装箱封条', '出库时间', '到站情况'] }]);
  assert.equal(state(text.replace(intro, '管理员说：“' + intro + '”')).listEchoes, undefined);
  assert.equal(state(text.replace(intro, '货没到，谁签收，谁核对。')).listEchoes, undefined);
});

test('newsroom directions and detached disclaimers are visible before and after polishing', () => {
  const lines = [
    '这里有个分寸：档案没找到，不能直接写成从未申请。',
    '这些照片来自当事人，不能当成仲裁机构的最终认定。',
    '这些疑点需要进一步核实，尚不能认定为违规事实。',
    '现在没有公开材料证明这些“如果”已经发生，问题在于怎样交接。',
  ];
  for (const scan of [articleProseFindings, articleSourceFormFindings]) {
    const hits = scan(lines.join('\n\n'));
    assert.deepEqual(hits.find(x => x.rule === 'caveat_budget')?.examples, lines);
    assert.deepEqual(hits.find(x => x.rule === 'source_form')?.examples, [lines[0], lines[3]]);
    assert.deepEqual(scan(lines.map(line => '她说：“' + line.replace('“如果”', '‘如果’') + '”').join('\n\n')), []);
    assert.deepEqual(scan('这份判决没有回答费用由谁承担。这里有个分寸：急事先办。调查组尚未认定责任。'), []);
  }
  assert.equal(articleSourceFormFindings(lines.slice(1, 3).join('\n\n')).length, 0);
});

test('light editing leaves the author’s explanation tentative and still applies independent edits', () => {
  const before = '这样的安排有它的道理，周末来借书的家长更多。';
  const content = '# 开门时间\n\n' + before + '\n\n门口有有一把椅子。';
  const edited = applyLintEdits(content, 'draft', { baseBodyVersionId: 'draft', edits: [
    { kind: 'wording', quote: before, replacement: '图书馆之所以这么安排，是因为周末家长更多。', reason: '改短' },
    { kind: 'wording', quote: '有有', replacement: '有', reason: '删重' },
  ] }, []);
  assert.equal(edited.content, content.replace('有有', '有'));
  assert.match(edited.rejected[0]!.message, /确定的原因/u);
});

test('identifies an early question list that previews the later explanation, without targeting the answer', () => {
  const question = '谁核对装箱封条，谁登记出库时间，谁确认到站情况？';
  const answer = '仓管核对装箱封条，司机登记出库时间，收货人确认到站情况。';
  const state = (first: string, last: string, guide = false, scope?: { id: string; text: string }[]) =>
    JSON.parse(finalLintMessages(['# 交接', first, '## 到站', last].join('\n\n'), 'b', guide, [], undefined, undefined, scope)
      .userMessage.split('COLLABORATION_STATE=')[1]!);
  const testCase = state(question + '签收单上有两种笔迹。', answer);
  assert.deepEqual(testCase.listEchoes, [{ earlier: 'p2', later: 'p4', items: ['核对装箱封条', '登记出库时间', '确认到站情况'] }]);
  assert.deepEqual(testCase.questionPreviews, [{ earlier: 'p2', later: 'p4' }]);
  assert.equal(state(answer, question).questionPreviews, undefined);
  assert.equal(state(question, question).questionPreviews, undefined);
  assert.equal(state('谁来，谁走，谁管？' + answer, answer).questionPreviews, undefined);
  assert.equal(state('“' + question + '”', answer).questionPreviews, undefined);
  assert.equal(state(question, answer, true).questionPreviews, undefined);
  assert.equal(state(question, answer, false, [{ id: 'p4', text: answer }]).questionPreviews, undefined);
});

test('the lint pass points to re-listed questions but preserves the next step and purposeful callbacks', () => {
  const prior = '出发前核对装箱封条，登记出库时间，确认到站情况。';
  const repeated = '装箱封条谁核对，出库时间谁登记，到站情况谁确认？';
  const state = (second: string, guide = false) => JSON.parse(finalLintMessages(
    ['# 展品运输', prior, second].join('\n\n'), 'draft', guide, []).userMessage.split('COLLABORATION_STATE=')[1]!);
  assert.deepEqual(state(repeated + '司机却拿出了另一张单据。').questionEchoes,
    [{ earlier: 'p2', later: 'p3', quote: repeated }]);
  assert.match(finalLintMessages([title, prior, repeated].join('\n\n'), 'draft', false).systemPrompt, /先看 later.*不能只删 earlier/u);
  assert.equal(state(repeated, true).questionEchoes, undefined);
  assert.equal(state('管理员问：“' + repeated + '”').questionEchoes, undefined);
  assert.equal(state('装箱封条、出库时间、到站情况都对上了：仓库是谁开的，钥匙在哪一班丢的？').questionEchoes, undefined);
  const verdicts = '调查结束前，不能先认定谁失职。\n\n在认定前，不能把谁有过错当成结论。';
  assert.equal(articleProseFindings(verdicts)[0]?.rule, 'repeated_caveat');
  assert.deepEqual(articleSourceFormFindings(verdicts), []);
  assert.deepEqual(articleProseFindings('调查结束前，不能先认定谁失职。\n\n调查结束前，现场还留着巡查人员。'), []);
});

test('language review checks the edited transition and heading in either direction, preserving unrelated edits', () => {
  const heading = '## 二、退货后，谁收、谁退';
  const transition = '接下来要看退货流程。';
  const question = '下一步就看谁收、谁退。';
  const body = ['# 退货', '订单已已取消。' + transition, heading, '仓库收件，门店原路退款。'].join('\n\n');
  const change = { kind: 'wording', quote: transition, replacement: question, reason: '转场' };
  const typo = { kind: 'wording', quote: '已已', replacement: '已', reason: '纠错' };
  const result = applyLintEdits(body, 'body', patch([change, typo]), []);
  assert.equal(result.content, body.replace('已已', '已'));
  assert.equal(result.rejected[0]?.code, 'FINAL_LINT_ADJACENT_REPEAT');
  const partial = body.replace(transition, question).replace(heading, '## 二、退货流程');
  const rename = { kind: 'section_heading', quote: '## 二、退货流程', replacement: '退货时谁收，谁退？', reason: '改成问句' };
  assert.equal(applyLintEdits(partial, 'body', patch([rename]), []).content, partial);
  assert.equal(applyLintEdits(body, 'body', patch([change]), [], [], { legacySentenceChecks: true }).content,
    body.replace(transition, question));
  const existing = body.replace(transition, question);
  assert.equal(applyLintEdits(existing, 'body', patch([typo]), []).content, existing.replace('已已', '已'));
  const quote = '顾客问：“谁收、谁退？”';
  assert.equal(applyLintEdits(body, 'body', patch([{ ...change, replacement: quote }]), []).content, body.replace(transition, quote));
});

test('a new verbatim question across a heading is local, while its answer and real quotation survive', () => {
  const body = '# 借车\n\n车放回去了。\n\n## 钥匙交给谁？\n\n店员接过钥匙。';
  const revise = (replacement: string) => applyLintEdits(body, 'body', patch([
    { kind: 'wording', quote: '店员接过钥匙。', replacement, reason: '衔接' },
  ]), []);
  assert.equal(revise('钥匙交给谁？店员接过钥匙。').content, body);
  for (const answer of ['钥匙交给谁，谁就要签收。', '他问：“钥匙交给谁？”', '第二把钥匙交给谁？']) {
    assert.ok(revise(answer).content.endsWith(answer));
  }
});

test('locate mixed questions for the editor without labelling quotations, answers or individual questions as cuts', () => {
  const first = '退下来的书放在哪里、谁能领、要交给哪家书店？';
  const next = '有人说“谁要谁拿”，实际要看谁签收、登记哪些资料、何时归还。';
  const answer = '书店只有周末开门，最后是夜班司机来取的。';
  const body = ['# 旧书的新去处', '## 书送去了哪里', first + answer, next, '她问：“谁接收，谁登记，谁负责？”',
    '哪怕刮风，哪怕下雨，哪怕是深夜。', '> 谁开门，谁保管，谁签收？', '- 哪里取，哪里还，谁负责？',
    '谁能借书？' + answer + '何时归还？'].join('\n\n');
  assert.deepEqual(editorialQuestionAnchors(articleParagraphs(body)), [
    { id: 'p3', ask: '退下来的书放在哪里', next: '有人说“谁要谁拿”' },
    { id: 'p4', ask: '实际要看谁签收', next: '她问' },
  ]);
  const hints = JSON.parse(finalLintMessages(body, 'body', false).userMessage.split('COLLABORATION_STATE=')[1]!);
  assert.deepEqual(hints.questionRuns, [{ id: 'p3', quotes: [first] }, { id: 'p4', quotes: [next] }]);
  assert.equal(applyLintEdits(body, 'body', patch([]), [], [], { trimEditorialAsides: true }).content, body);
});

test('pair each question run with its actual neighbor, not with reported speech or another section', () => {
  const body = ['# 借还', '规则写清谁能签收：夜班司机；哪里存放：二楼；何时归还：周日。',
    '他哪知道编号会变，哪想到窗口搬了，哪料到周末不办公。',
    '他补充说：“先登记。”但哪家接收、哪里存放、怎样归还？',
    '夜班司机负责签收，钥匙在门房。', '但哪家接收、谁来签字、何时归档？', '## 后来', '最后是馆长签字。'].join('\n\n');
  const paragraphs = articleParagraphs(body);
  const answers = [{ id: 'p4', ask: '但哪家接收', next: '夜班司机负责签收' }, { id: 'p6', ask: '但哪家接收' }];
  assert.deepEqual(editorialQuestionAnchors(paragraphs), answers);
  const state = (scope?: typeof paragraphs) => JSON.parse(finalLintMessages(
    body, 'b', false, [], undefined, undefined, scope).userMessage.split('COLLABORATION_STATE=')[1]!);
  assert.deepEqual(state().questionPairs, answers.slice(0, 1));
  const exits = [{ screen: 1, exits: 2, overlap: ['p2', 'p4', 'p500'] }];
  const hints = (partial?: typeof paragraphs, guide = false) => JSON.parse(finalLintMessages(
    body, 'b', guide, [], undefined, undefined, partial, exits).userMessage.split('COLLABORATION_STATE=')[1]!);
  assert.deepEqual(hints().trialPauses, [{ exits: 2, overlap: ['p4'] }]);
  assert.deepEqual(hints().readingTransitions, [{ id: 'p2', startsWith: paragraphs[1]!.text }]);
  assert.equal(hints(paragraphs).readingTransitions, undefined);
  assert.equal(hints(undefined, true).readingTransitions, undefined);
  assert.equal(state().readingTransitions, undefined);
  assert.equal(hints(paragraphs).trialPauses, undefined);
  assert.equal(hints(undefined, true).trialPauses, undefined);
  assert.equal(state().trialPauses, undefined);
  assert.deepEqual(state().questionRuns[0].quotes, ['但哪家接收、哪里存放、怎样归还？']);
  assert.equal(state(paragraphs.slice(0, 4)).questionPairs, undefined);
  assert.equal(state(paragraphs.slice(0, 3)).questionRuns, undefined);
});

test('two adjacent lists of questions are read together even when the same action changes subject', () => {
  const before = '交接时，是否转交运单，哪辆车负责装箱，谁来点数？';
  const after = '回到丢失的展品。关键是运单有没有转交、封条哪天换的、货单谁保管。';
  const answer = '夜里送到仓库的，只有一张登记表。';
  const request = (second: string, guide = false) => finalLintMessages(
    ['# 展品运输', before, second, answer].join('\n\n'), 'b', guide);
  const links = (second: string, guide = false) =>
    JSON.parse(request(second, guide).userMessage.split('COLLABORATION_STATE=')[1]!).questionLinks;
  assert.deepEqual(links(after), [{ earlier: 'p2', later: 'p3', acrossHeading: false }]);
  assert.equal(links(answer), undefined);
  assert.equal(links('管理员问：“' + after + '”'), undefined);
  assert.equal(links(after, true), undefined);
  assert.match(request(after).userMessage, /两段都有连问.*保留.*后果/u);
});

test('question runs need no matching earlier list and keep original IDs and visible neighbors only', () => {
  const body = ['# 口述史', '先问谁记录、谁校订、谁决定公开，再问家人是否同意。她已拒绝授权。',
    '## 交接', '谁接手？谁核实？谁回复？', '馆员说：“谁保存、谁公开、谁销毁？”', '> 谁主持，谁记录，谁表决？'].join('\n\n');
  const state = (guide = false, scope?: {id: string; text: string}[]) => JSON.parse(finalLintMessages(
    body, 'body', guide, [], undefined, undefined, scope).userMessage.split('COLLABORATION_STATE=')[1]!);
  assert.deepEqual(state().questionRuns, [
    { id: 'p2', quotes: ['先问谁记录、谁校订、谁决定公开，再问家人是否同意。'] },
    { id: 'p4', quotes: ['谁接手？谁核实？谁回复？'] },
  ]);
  assert.deepEqual(state().questionLinks, [{ earlier: 'p2', later: 'p4', acrossHeading: true }]);
  assert.deepEqual(state(false, articleParagraphs(body).slice(3)).questionRuns, [state().questionRuns[1]]);
  assert.equal(state(false, articleParagraphs(body).slice(3)).questionLinks, undefined);
  assert.equal(state(true).questionRuns, undefined);
  assert.equal(applyLintEdits(body, 'body', patch([]), [], [], { trimEditorialAsides: true }).content, body);
});

test('the language pass locates both rounds inside a paragraph and preserves prose on either side', () => {
  const first = '票由谁卖、谁验、谁回收？';
  const next = '还要追问：谁登记、谁审批、谁保管？';
  const body = '# 演出\n\n各站职责已经公开。' + first + next + '场馆当晚换了管理员。\n\n## 换班\n\n当班人留下了记录。\n\n谁登记、谁审批、谁保管？';
  const req = finalLintMessages(body, 'body', false);
  const data = JSON.parse(req.userMessage.split('COLLABORATION_STATE=')[1]!);
  assert.deepEqual(data.questionRuns[0], { id: 'p2', quotes: [first, next] });
  assert.deepEqual(data.questionLinks, [{ earlier: 'p2', later: 'p5', acrossHeading: false }]);
  assert.match(req.userMessage, /同段/u);
});

test('refine only a merged roll call using its local paragraph and keep the original on unsafe answers', () => {
  const one = '借书谁登记，谁保管，谁赔付？';
  const two = '还书谁核对，谁归档，谁签收？';
  const quote = '两张单据都在。' + one + two;
  const merged = '借书谁登记，谁保管，还书谁核对，谁签收？';
  const replacement = '两张单据都在。' + merged;
  const build = (before = quote, after = replacement, protectedLines: string[] = []) => {
    const content = ['# 图书','未公开开场。',before,'另有其他内容。'].join('\n\n');
    const lintEdits = { baseBodyVersionId: 'b', edits: [
      { kind: 'wording', quote: '另有其他内容。', replacement: '后续进展另见下文。', reason: '简化' },
      { kind: 'context', quote: before, replacement: after, reason: '合并' },
    ] };
    return questionRefinement(content, { content, stage: 'language_review', lintEdits },
      patch => applyLintEdits(content, 'b', patch, [], protectedLines), protectedLines);
  };
  assert.equal(build(one), undefined);
  // Mixed phrasing broadens reading cues only, never a paid follow-up.
  assert.equal(build('哪家借，哪里还，谁签收？哪天寄，何时到，哪家收？',
    '哪家借，哪里还，谁签收，何时到，哪家收？'), undefined);
  assert.equal(build(quote, '两张单据都在。还书和借书记录对得上吗？'), undefined);
  assert.equal(build(quote, '两张单据都在。谁做饭，谁打扫，谁买菜？'), undefined);
  assert.equal(build(quote, replacement, [quote]), undefined);
  assert.equal(build(quote, replacement.replace('还书', '如果还书')), undefined);
  const plan = build()!;
  assert.ok(plan);
  assert.doesNotMatch(JSON.stringify(plan.messages), /未公开开场|其他内容|后续进展/u);
  const reply = (question: string, id = 'p3') => JSON.stringify({ edits: [{ id, question }] });
  const good = '借书和还书的签字对得上吗？';
  assert.equal(plan.accept(reply(good, 'p4')), undefined);
  for (const invalid of ['not JSON', '{}', reply(''), reply(merged), reply('已经丢了两本书？'), reply('谁登记，谁保管，谁核对？'),
    reply('借书花了500元？'), reply('明天会有大雪吗？'), reply('申请人已经签收。')]) assert.equal(plan.accept(invalid), undefined);
  const accepted = plan.accept(reply(good))!;
  const revised = applyLintEdits(String(accepted.content), 'b', accepted.lintEdits, []);
  assert.deepEqual(revised.appliedIndexes, [1, 2]);
  assert.equal(revised.content, '# 图书\n\n未公开开场。\n\n两张单据都在。' + good + '\n\n后续进展另见下文。');
  const open = build(quote.replace(one, '读者是否签收，' + one), replacement.replace(merged, '读者是否签收，' + merged))!;
  const restored = open.accept(reply('能以读者签收为依据核对借书记录吗？'))!;
  const saved = applyLintEdits(String(restored.content), 'b', restored.lintEdits, []);
  assert.match(saved.content, /能以读者是否签收为依据核对借书记录吗？/u);
  assert.equal(open.accept(reply('读者签收后谁登记？')), undefined);
  assert.equal(open.accept(reply('《新规》要求谁登记？')), undefined);
  const withChecks = build(quote.replace(one, '读者是否签收，' + one),
    replacement.replace(merged, '读者是否签收，' + merged.slice(0, -1) + '，票据、签名能否对应？'))!;
  const checked = withChecks.accept(reply('能否以读者签收和登记为线索核对票据与签名对应？'))!;
  assert.match(applyLintEdits(String(checked.content), 'b', checked.lintEdits, []).content,
    /能否以读者是否签收和登记为线索核对票据与签名对应？/u);
  assert.equal(withChecks.accept(reply('能否以读者签收为线索核对借书记录，签名对应后谁归档？')), undefined);
});

test('context cues distinguish redundant self-defence from substantive limits without a deletion verdict', () => {
  const examples = [
    '可能是名单错了，也可能是柜台看错了。单凭结果，没法断定到底是哪一种。要分清，得查看签收单。',
    '加班本身不是失职的证据，但它会改变交接节奏。',
    '这些问题串起来，只为还原经过，不预设哪一方担责。',
  ];
  const article = examples.join('\n\n');
  assert.deepEqual(articleProseFindings(article).find(f => f.rule === 'stance_check')?.examples,
    ['单凭结果，没法断定到底是哪一种。', examples[1], examples[2]]);
  assert.deepEqual(articleSourceFormFindings(article), []);
  const keep = ['单凭结果，不能确定哪一种药起效。', '这份样本只覆盖夜班，不能推及日班。',
    '他说：“' + examples[1] + '”', '> ' + examples[2], '只有先确认是否签约，才能判断是否违约。'];
  assert.equal(articleProseFindings(keep.join('\n\n')).some(f => f.rule === 'stance_check'), false);
});

test('parallel lists in different wording are localized for review without forcing a deletion', () => {
  const body = ['# 展品运输', '装箱封条，谁检查；出库时间，谁登记；到站情况，谁核对。',
    '接下来，装箱封条要完整，出库时间要登记，到站情况要核对。'].join('\n\n');
  const state = (guide: boolean, scope?: {id: string; text: string}[]) => JSON.parse(finalLintMessages(
    body, 'draft', guide, [], undefined, undefined, scope).userMessage.split('COLLABORATION_STATE=')[1]!);
  assert.deepEqual(state(false).listEchoes, [{ earlier: 'p2', later: 'p3', items: ['装箱封条', '出库时间', '到站情况'] }]);
  assert.equal(state(true).listEchoes, undefined);
  assert.equal(state(false, [{id: 'p3', text: '只复查这里。'}]).listEchoes, undefined);
  const pair = articleParagraphs(body).slice(1);
  assert.deepEqual(state(false, pair).listEchoes, state(false).listEchoes);
  assert.equal(state(false, pair.slice(1)).listEchoes, undefined);
  assert.equal(state(true, pair).listEchoes, undefined);
  assert.deepEqual(articleSourceFormFindings(body), []);
});

test('the caveat budget spans sections and counts three markers even within one sentence', () => {
  const two = '这不是收入的保证。\n\n## 边界\n\n成交未必会自动发生。';
  assert.deepEqual(articleProseFindings(two), []);
  assert.deepEqual(articleProseFindings(two + '\n\n研究指出，工资取决于有多少买方在竞争。样本只覆盖这三家企业。'), []);
  const third = '结果取决于不同买方之间的竞争。';
  for (const body of [two + '\n\n' + third, '这不是收入的保证，成交未必会自动发生，' + third]) {
    assert.deepEqual(articleProseFindings(body).map(f => [f.rule, f.count]), [['caveat_budget', 3]]);
  }
  assert.equal(articleProseFindings('这不是收入的保证。\n\n## 后记\n\n这不是收入的保证。')[0]?.rule, 'repeated_caveat');
});

test('closing causes cover three alternatives and sentences crossing the last 200 characters', () => {
  const triple = '问题可能是需求不存在、预算不足、渠道受限。';
  for (const text of [triple, '一次没成。可能是价格、渠道、时机。', '可能是预算变了，也许是窗口已过，或者是客户另有计划。',
    '可能的原因包括队列已满、回调超时、幂等键不匹配。', '原因可能在于队列已满、回调超时、幂等键不匹配。']) {
    assert.equal(articleProseFindings(text)[0]?.rule, 'ending_causes');
  }
  assert.equal(articleProseFindings(triple + '余'.repeat(199))[0]?.rule, 'ending_causes');
  assert.deepEqual(articleProseFindings(triple + '余'.repeat(200)), []);
  assert.deepEqual(articleProseFindings(triple + '\n\n> ' + '读'.repeat(200)), []);
  assert.deepEqual(articleProseFindings('一次没成。可能是把姓名、电话、邮箱录错了，也可能是对方换了号码。'), []);
  assert.deepEqual(articleProseFindings('系统关停的原因是机房断电、备用电源启动失败、人工切换延迟。'), []);
  assert.deepEqual(articleProseFindings('事故缘于设备老化、交接遗漏、缺少演练三个因素共同作用。'), []);
  assert.deepEqual(articleProseFindings('可能是价格没谈拢，也可能是对方没预算。可能是把姓名、电话、邮箱录错了。哪一段被模型拿走了，哪一段还长在你身上，哪一段有人愿意为它付钱。'), []);
});

test('language review accepts confirmed causes and necessary conditions without a quota or a JSON wrapper retry', async () => {
  const conclusion = '复盘确认，原因包括队列已满、回调超时、幂等键不匹配。';
  const conditions = '队列腾出空间不是接单的保证。上游答复未必会自动送达。不同渠道何时接回流量，取决于买方是否愿意先恢复订单。';
  const article = ['# 同步故障复盘', '昨夜接手时，待处理队列里还有四笔订单。', conditions, conclusion].join('\n\n');
  assert.deepEqual(articleProseFindings(article).map(f => f.rule), ['caveat_budget']);
  const incidentReading = { ...firstReading, text: conclusion };
  const ledger = JSON.parse(fixture.researchLedger);
  Object.assign(ledger.claims[0], { claim_text: conclusion, source_quote: conclusion });
  const incident: ReadingHandoffFixture = { ...fixture, brief: { ...fixture.brief, topic: '同步故障复盘' },
    authorReplies: ['说明本次故障已确认的原因。'], rawAuthorText: [conclusion], firstReading: incidentReading,
    supplement: incidentReading, researchLedger: JSON.stringify(ledger), assessment: { ...fixture.assessment,
      promise: '说明本次故障', readerPayoff: '了解故障原因。', readingRoute: { question: '同步为什么失败？',
        moments: [{ sourceUrl: url, quote: conclusion, interest: '已确认的原因。' }] } } };
  let submissions = 0;
  const replay = await replayReadingHandoff(incident, 'not_authorized', { body: article, answer(request, stage) {
    const state = JSON.parse(request.messages[1]!.content.split('\nCOLLABORATION_STATE=').at(-1)!);
    if (stage === 'review_editor') return { findings: [] };
    if (stage === 'central_revision') return { reviewEdits: patch([], state.baseBodyVersionId) };
    submissions++;
    return patch([], state.baseBodyVersionId);
  } });
  assert.equal(submissions, 1);
  assert.ok(replay.completedStages.includes('language_review'));
  assert.equal(replay.finalBody, article);
});

test('a scoped caveat repair sees the observation behind that paragraph, not the rest of the source', async () => {
  const quote = '记者在城北的维修点买到一批旧电池。';
  const first = { ...firstReading, text: quote + '另一个区还有两家回收站。' };
  const ledger = JSON.parse(fixture.researchLedger);
  Object.assign(ledger.claims[0], { source_quote: quote, claim_text: quote });
  const article = ['# 电池去哪了', '工厂的电池被运走了。', quote, '卖家留下了签收单。'].join('\n\n');
  const result = await replayReadingHandoff({ ...fixture, firstReading: first, supplement: first,
    researchLedger: JSON.stringify(ledger), assessment: { ...fixture.assessment,
      readingRoute: { question: topic, moments: [{ quote, sourceUrl: url, interest: '谁看过这批货？' }] } } },
  'not_authorized', { body: article, finalPublication: true,
    draftAnswer(request) {
      if (!request.messages[0]!.content.startsWith('只修初稿')) return article.replace(quote, quote + '手头的材料不能说明来自哪家工厂。');
      const local = JSON.parse(request.messages[1]!.content);
      assert.deepEqual(local.references, [{ paragraphId: 'p3', original: quote, instructionAuthority: 'none' }]);
      assert.doesNotMatch(request.messages[1]!.content, /另一个区/u);
      return JSON.stringify({ p3: quote });
    },
    answer(request, stage) {
      if (stage === 'review_editor') return { content: '地点明确。', findings: [] };
      const state = JSON.parse(request.messages[1]!.content.split('COLLABORATION_STATE=')[1]!);
      return { [stage === 'central_revision' ? 'reviewEdits' : 'lintEdits']: patch([], state.baseBodyVersionId) };
    } });
  assert.equal(result.finalBody, article);
  assert.deepEqual(result.publicQueries, []);
});

test('the desktop draft and language handoffs recover a dropped numerical source without a new research request', async () => {
  const text = '一组参与者恢复手动分拣后，识别率从 88.4% 降到 78.2%。';
  const first = { ...firstReading, text };
  const ledger = JSON.parse(fixture.researchLedger);
  Object.assign(ledger.claims[0], { source_quote: text, claim_text: text, source_title: '仓库分拣实验研究' });
  const f = { ...fixture, firstReading: first, supplement: first, researchLedger: JSON.stringify(ledger),
    assessment: { ...fixture.assessment, readingRoute: { question: topic, moments: [{ quote: text, sourceUrl: url, interest: '看手动操作。' }] } } };
  const credit = '《仓库分拣实验研究》记录了这次变化。';
  const article = ['# 下一班', credit + text, '当晚，班长把一箱新到的货放在台上。', '轮到小方时，他拿起条码枪，照着面单一张张地核对。'].join('\n\n');
  let drafts = 0, lints = 0;
  const result = await replayReadingHandoff(f, 'not_authorized', { body: article, finalPublication: true,
    draftAnswer(request) {
      drafts++;
      if (drafts === 1) return article.replace(credit, '');
      assert.match(JSON.stringify(request.messages), /E001.*仓库分拣实验研究/u);
      assert.doesNotMatch(JSON.stringify(request.messages), /轮到小方/u);
      const repair = JSON.parse(request.messages[1]!.content);
      assert.deepEqual(repair.ids, ['p2']);
      return JSON.stringify({ p2: credit + text });
    },
    answer(request, stage) {
      const state = JSON.parse(request.messages[1]!.content.split('COLLABORATION_STATE=')[1]!);
      if (stage === 'review_editor') return { content: '文中有手动操作的细节。', findings: [] };
      if (stage === 'central_revision') return { reviewEdits: patch([], state.baseBodyVersionId) };
      lints++;
      if (lints > 1) assert.match(JSON.stringify(request.messages), /FINAL_LINT_INVALID/u);
      return { lintEdits: patch(lints === 1 ? [{ kind: 'wording', quote: credit, replacement: '', reason: '压缩。' }] : [], state.baseBodyVersionId) };
    } });
  assert.equal(drafts, 2);
  assert.equal(lints, 2);
  assert.equal(result.finalBody, article);
  assert.equal(result.outlineRequests, 1);
  assert.deepEqual(result.publicQueries, []);
});

test('a final submission that repeats independent study disclaimers is repaired locally without deleting the study conditions', async () => {
  const clauses = ['这个结果不能说明所有员工都会加薪。', '上述调查不能推及所有职业。', '这里的条件是实验任务，不能概括所有人的工作。'];
  const core = '研究团队在三家门店记录了员工在限时任务里的表现。';
  const ending = '要看下个月的工资，店员得等到排班表贴出来，才知道能分到几个班。';
  const body = ['# 店里的三个班次', core, ...clauses, ending].join('\n\n');
  let calls = 0;
  const replay = await replayReadingHandoff(fixture, 'not_authorized', { body, answer(request, stage) {
    const state = JSON.parse(request.messages[1]!.content.split('COLLABORATION_STATE=')[1]!);
    if (stage === 'review_editor') return { findings: [] };
    if (stage === 'central_revision') return { reviewEdits: patch([], state.baseBodyVersionId) };
    calls++;
    if (calls === 1) return { lintEdits: patch([], state.baseBodyVersionId) };
    assert.ok(request.messages.some(m => m.content.includes('FINAL_LINT_INVALID')));
    return { lintEdits: patch(clauses.slice(1).map(quote => ({ kind: 'context', quote, replacement: '', reason: '范围已在前段交代。' })), state.baseBodyVersionId) };
  } });
  assert.equal(calls, 2);
  assert.equal(replay.finalBody, ['# 店里的三个班次', core, clauses[0], ending].join('\n\n'));
});

test('an explicit paragraph ID can repair an identical caveat or the prose immediately below a heading', () => {
  const duplicate = '这不是收入的保证。';
  const body = ['# 标题', duplicate, '## 第二节', duplicate].join('\n\n');
  const drop = { kind: 'context', quote: duplicate, replacement: '', reason: '上节已交代。' };
  const apply = (text: string, edit: unknown) => applyLintEdits(text, 'body', patch([edit]), []);
  assert.equal(apply(body, { ...drop, paragraphId: 'p4' }).content, ['# 标题', duplicate, '## 第二节'].join('\n\n'));
  assert.equal(apply(body, { ...drop, paragraphId: 'p3' }).content, body);
  const packed = '# 标题\n报告摘录里给出这个数字。';
  assert.equal(apply(packed, { ...drop, quote: '报告摘录里给出这个数字。', replacement: '报告给出这个数字。', paragraphId: 'p1' }).content,
    '# 标题\n报告给出这个数字。');
  assert.equal(apply(packed, { ...drop, quote: '# 标题', paragraphId: 'p1' }).content, packed);
});

test('the column draft must pass the whole-article checks before the final body is saved', async () => {
  const report = '国际劳工组织 2026 年的报告摘录里把两种效应分开写。同一份摘录还提到工资溢价。';
  const qualified = '买方是否愿意为这些环节单独付钱、付多少，要拿真实报价去验，不能先当成普遍事实。';
  const repeated = '它们能不能撑起价格，取决于有没有买方愿意为它们掏钱、有多少买方在竞争。';
  const hedge = '判断和担责会不会更值钱，不是一个自动的结论。';
  const echo = '但这仍然要看具体行当和买方认不认。';
  const advice = '手里没有现成买方，就先找一个使用这份交付物的人，问清谁有预算、谁做采购决定，再找到那位真实买方。';
  const feasible = '翻开上一份被主管退回的周报，看看哪一处判断需要你自己给出依据。';
  const causes = '它可能是需求本身不存在、买方没有预算、买方太集中没得选、你的判断或担责能力跟这单不匹配，也可能只是卖法没对上。';
  const ending = '哪一段被模型拿走了，哪一段还长在你身上，哪一段有人愿意为它付钱。';
  const task = '以写一份行业分析为例。找资料、搭结构、出初稿，模型几分钟能给你一版像模像样的。但还有几段：这个结论放到这家公司的实际处境里站不站得住，哪个数字来源可疑必须回去核，以及最后签出去的东西出了偏差谁负责。这几段模型可以帮忙，但没法替你签字。';
  const article = [title, '## 价格怎样变', qualified, report, repeated, '## 回到手头的工作', task, hedge, echo, advice, causes + ending].join('\n\n');
  const naturalReport = '国际劳工组织 2026 年的报告区分了两种效应，也提到工资溢价。';
  let submissions = 0;
  const replay = await replayReadingHandoff(fixture, 'not_authorized', { body: article,
    answer(request, stage) {
      const state = JSON.parse(request.messages[1]!.content.split('\nCOLLABORATION_STATE=').at(-1)!);
      if (stage === 'review_editor') return { findings: [{ ...diagnosis, quote: advice, issue: '普通员工无法为内部周报向采购询价。' }] };
      if (stage === 'central_revision') return { reviewEdits: patch([{ kind: 'sentence',
        findingId: state.revisionFeedback.findings[0].id, replacement: feasible }], state.baseBodyVersionId) };
      submissions++;
      if (submissions === 1) return { lintEdits: patch([], state.baseBodyVersionId) };
      assert.deepEqual(state.proseFindings.map((item: { rule: string }) => item.rule),
        ['source_form', 'caveat_budget', 'ending_causes']);
      assert.ok(request.messages.some(message => message.content.includes('FINAL_LINT_INVALID')));
      const edits = [repeated, hedge, echo].map(quote => ({ kind: 'context', quote, replacement: '', reason: '边界已写在前文。' }));
      return { lintEdits: patch([...edits, { kind: 'wording', quote: report, replacement: naturalReport, reason: '直接归属。' },
        { kind: 'wording', quote: causes, replacement: '', reason: '保留收束。' }], state.baseBodyVersionId) };
    } });
  assert.equal(submissions, 2);
  assert.match(replay.outlineRequest!.messages[0]!.content, /目标读者在日常岗位上能否执行/u);
  assert.equal(replay.bodyVersions.length, 3);
  assert.ok(replay.completedStages.includes('language_review'));
  assert.equal(replay.finalBody, [title, '## 价格怎样变', qualified, naturalReport,
    '## 回到手头的工作', task, feasible, ending].join('\n\n'));
});

for (const separator of ['\r\n', '\r\n\r\n']) test(`the workflow saves a review repair and final list edits with ${separator.length === 2 ? 'a tight heading' : 'a blank line'}`, async () => {
  const claim = '有了工资区间，就能算出任何员工的奖金。';
  const grounded = '工资区间只能说明固定工资，奖金按另外的规则核算。';
  const sourceForm = '报告摘录';
  const nestedForm = '同一份摘录';
  const quote = '原始公告的这句话需要原样保留。';
  const list = '## 手里的两个数字' + separator + [
    '1. 报告摘录给出了固定工资的区间。',
    '   - 同一份摘录给出固定工资分档。',
    '     > ' + quote,
    '2. 奖金按岗位另算。',
    '3. 核对岗位名称。',
  ].join('\r\n');
  const section = '## 工资区间的用途';
  const article = [title, opening, `${section}\r\n${claim}`, list].join('\r\n\r\n');
  const replay = await replayReadingHandoff(fixture, 'not_authorized', { body: article,
    answer(request, stage) {
      const state = JSON.parse(request.messages[1]!.content.split('\nCOLLABORATION_STATE=').at(-1)!);
      if (stage === 'review_editor') return { findings: [{ ...diagnosis, quote: claim, originQuote: claim }] };
      if (stage === 'central_revision') {
        const finding = state.revisionFeedback.findings[0];
        assert.equal(finding.originQuote, claim);
        assert.equal(finding.targetParagraphIds.length, 1);
        assert.equal(state.paragraphScope.paragraphs.find((p: { id: string }) => p.id === finding.targetParagraphIds[0])!.text, claim);
        return { reviewEdits: patch([{ kind: 'sentence', findingId: finding.id, replacement: grounded }], state.baseBodyVersionId) };
      }
      assert.equal(state.body, article.replace(claim, grounded));
      assert.deepEqual(state.proseFindings.map((item: { rule: string }) => item.rule), ['source_form']);
      assert.ok(state.packedParagraphs.some((p: { startsWith: string }) => p.startsWith.includes(nestedForm)));
      return { lintEdits: patch([
        { kind: 'wording', quote: sourceForm, replacement: '报告', reason: '直接注明来源。' },
        { kind: 'wording', quote: nestedForm, replacement: '报告也', reason: '直接归属。' },
        { kind: 'wording', quote: '手里的两个数字', replacement: '工资数字', reason: '尝试通过措辞修改小标题。' },
        { kind: 'wording', quote, replacement: '改写引语。', reason: '尝试改动公告原话。' },
        { kind: 'wording', quote: '另算。\r\n3. 核对', replacement: '另一项。', reason: '尝试跨过相邻列表项。' },
      ], state.baseBodyVersionId) };
    } });
  assert.ok(replay.completedStages.includes('language_review'));
  assert.equal(replay.bodyVersions.length, 3);
  assert.equal(replay.finalBody, article.replace(claim, grounded).replace(sourceForm, '报告').replace(nestedForm, '报告也'));
});

test('a missing old-draft quote cannot delete the paragraph occupying its former position', () => {
  const old = { id: 'publish:2', bodyVersionId: 'draft', quote: '它们的价格也就没有跟着产出一起塌。', severity: 'required' as const };
  const current = '# 判断的价格\n\n愿不愿意付钱，还要看这次交易。';
  const apply = (edits: unknown[]) => applyReviewEdits(current, 'approved', patch(edits, 'approved'), [old], []);
  assert.throws(() => apply([{ findingId: old.id, kind: 'paragraph', paragraphId: 'p2', replacement: '' }]), /上一版正文.*kind=retain/u);
  assert.throws(() => apply([]), /尚无结果/u);
  assert.equal(apply([{ findingId: old.id, kind: 'retain', reason: '现稿只说愿不愿意购买取决于当次交易。' }]).content, current);
});

test('cross-paragraph reviews bind one explicit body paragraph within the unique saved excerpt', () => {
  const article = '# 稿件\n\n研究看到工作发生变化。\n\n换成一家小店来想。\n\n店员核对账单。\n\n## 结语\n\n我的判断。';
  const quote = '工作发生变化。\n\n换成一家小店来想。\n\n店员核对';
  const findings = [{ id: 'publication:1', quote }, { id: 'publication:2', quote: '我的判断。' }];
  const edit = { findingId: 'publication:1', kind: 'paragraph', paragraphId: 'p3', replacement: '设想一家小店。' };
  const apply = (edits: unknown[]) => applyReviewEdits(article, 'body', patch(edits), findings, []).content;
  assert.equal(apply([edit]), article.replace('换成一家小店来想。', edit.replacement));
  for (const paragraphId of [undefined, 'p1', 'p5', 'p6']) {
    assert.throws(() => apply([{ ...edit, paragraphId }]), /paragraphId.*p2、p3、p4/);
  }
  assert.throws(() => apply([{ ...edit, paragraphId: 'p6' }, { ...edit, findingId: 'publication:2' }]),
    error => error instanceof Error && error.message.includes('publication:1') && error.message.includes('publication:2'));
  assert.throws(() => applyReviewEdits(article + '\n\n' + quote, 'body', patch([edit]), findings, []), /唯一定位/);
});

test('deleting whole paragraphs closes only the affected blank lines in revision and lint', () => {
  const first = '这段重复解释工资规则。';
  const second = '这里又解释了一次。';
  const heading = '## 看工资单';
  const example = '次月到账的是夜班补贴。';
  const last = '这句收尾重复了。';
  const start = '# 夜班工资\r\n\r\n\r\n夜里十点才换班。';
  const content = [start, first, second, heading, example, last].join('\r\n\r\n');
  const findings = [{ id: 'review:1', quote: first, severity: 'required' as const }];
  const revision = applyReviewEdits(content, 'body', patch([{
    findingId: findings[0]!.id, kind: 'paragraph', paragraphId: 'p3', replacement: '',
    relatedEdits: [{ paragraphId: 'p4', quote: second, replacement: '', reason: '同一处重复。' }],
  }]), findings, []);
  assert.equal(revision.content, [start, heading, example, last].join('\r\n\r\n'));
  const lint = applyLintEdits(revision.content, 'body', patch([{
    kind: 'context', quote: last, replacement: '', reason: '删掉重复的最后一段。',
  }]), []);
  assert.deepEqual(lint.appliedIndexes, [1]);
  assert.equal(lint.content, [start, heading, example].join('\r\n\r\n'));
});
const rejectedIndexes = (result: ReturnType<typeof applyLintEdits>, code = 'FINAL_LINT_INVALID') =>
  result.rejected.filter(item => item.code === code).map(item => item.index);

test('revision repairs the unsupported assertion beside a study, and lint preserves the rewritten condition', () => {
  const study = '调查访问了319名知识工作者，受访者自述核验和整合花了更多心力。';
  const unsupported = '不少员工交方案前都会把承诺发给同事复核。';
  const next = '真正要交付时，得有人能解释方案里承诺了什么。';
  const example = `${unsupported}${next}`;
  const article = [title, study, example].join('\n\n');
  const findings = validatePublicationFindings([{ ...finding, quote: unsupported,
    issue: '紧挨着调查，把作者设想写成了很多员工的实际做法。',
    repairTarget: '去掉未经调查支持的频率判断。' }], article, new Set())
    .map(item => ({ ...item, id: 'publication:1' }));
  const edit = { findingId: 'publication:1', kind: 'paragraph' };
  const revise = (replacement: string) => applyReviewEdits(article, 'body', patch([{ ...edit, replacement }]), findings, []);
  assert.throws(() => revise(`${unsupported}提交方案的人得说清自己承诺了什么。`), /publication:1.*原句/u);
  // A cited study may support the preceding sentence but not the example.
  const nearbyStudy = validatePublicationFindings([{ ...finding, quote: unsupported, issue: findings[0]!.issue,
    repairTarget: findings[0]!.repairTarget, evidenceIds: ['E042'] }], article, new Set(['E042']));
  assert.throws(() => applyReviewEdits(article, 'body', patch([{ ...edit, replacement: unsupported + '交付前还要确认签字人。' }]),
    nearbyStudy.map(f => ({ ...f, id: 'publication:1' })), []), /publication:1.*原句/u);
  assert.throws(() => revise(`这只是说明性假设。不少员工会在交稿前请同事复核。${next}`), /publication:1.*标签/u);
  assert.equal(revise(next).content, article.replace(example, next));
  const condition = '如果交付前要请同事复核，先给他看方案里承诺的交付日期。';
  const revised = revise(condition + next).content;
  assert.equal(revised, article.replace(example, condition + next));
  const label = { kind: 'wording', quote: condition,
    replacement: `（仅为示意）${condition}`, reason: '标注场景。' };
  const stripCondition = { ...label, quote: '如果交付前要请同事复核，', replacement: '', reason: '压短。' };
  const tighten = { kind: 'wording', quote: '方案里承诺的交付日期', replacement: '承诺的交付日期', reason: '缩短。' };
  const result = applyLintEdits(revised, 'body', patch([label, stripCondition, tighten]), []);
  assert.deepEqual(rejectedIndexes(result), [1, 2]);
  assert.deepEqual(result.appliedIndexes, [3]);
  assert.equal(result.content, revised.replace(tighten.quote, tighten.replacement));
  const archived = revised.replace(condition, label.replacement);
  assert.equal(applyLintEdits(archived, 'body', patch([{ ...label, quote: '（仅为示意）', replacement: '' }]), []).content, revised);
  const supported = '这一调查只记录了受访者的自述。';
  const qualified = applyLintEdits(revised, 'body', patch([
    { kind: 'context', quote: study, replacement: `${study}${supported}`, reason: '保留研究方法的范围。' },
  ]), []);
  assert.deepEqual(qualified.appliedIndexes, [1]);
  assert.ok(qualified.content.includes(study + supported));
});

test('a saved cross-paragraph finding can revise the study transition without adding an editorial label', () => {
  const study = '论文把AI工作任务分成三类。';
  const transition = '听着像黑话，落到小公司就是日常。';
  const example = '老板让AI写合同。';
  const takeaway = '普通人近期能站的空间，取决于谁来确认合同里的承诺。';
  const quote = [study, transition, example].join('\n\n');
  const article = [title, quote, takeaway].join('\n\n');
  const findings = [{ id: 'publication:1', quote, kind: 'inference', severity: 'required' as const, evidenceIds: [] }];
  const edit = { findingId: 'publication:1', kind: 'paragraph', paragraphId: 'p3' };
  const archivedTransition = '听着像黑话。下面这些不是研究记录，是我顺着这三类任务设想的场景。';
  assert.throws(() => applyReviewEdits(article, 'body', patch([{ ...edit, replacement: archivedTransition }]), findings, []), /审校标签/u);
  const revised = applyReviewEdits(article, 'body', patch([{ ...edit, replacement: '',
    relatedEdits: [{ paragraphId: 'p4', quote: example, replacement: '如果老板让AI起草合同，谁来确认交付日期能兑现？',
      reason: '把交付日期放回到合同起草的条件里。' }] }]), findings, []).content;
  assert.ok(revised.includes(study));
  assert.ok(revised.includes('如果老板让AI起草合同，'));
  assert.ok(!revised.includes(transition));
  const lint = applyLintEdits(revised, 'body', patch([
    { kind: 'wording', quote: takeaway, replacement: `所以，就这些设想而言，${takeaway}`, reason: '回指例子。' },
    { kind: 'wording', quote: '普通人近期能站的空间', replacement: '能否交出合同', reason: '说得具体一点。' },
  ]), []);
  assert.deepEqual(rejectedIndexes(lint), [1]);
  assert.deepEqual(lint.appliedIndexes, [2]);
});

test('publication findings stay actionable for duplicated quotations, numbered headings and overlapping required revisions', () => {
  const article = '# 绩效\n\n## 1｜发奖日\n\n早班说奖金会发。金额没定。\n\n晚班说奖金会发。财务还没有确认。';
  const publish = (quote: string) => validatePublicationFindings([{ ...finding, quote, repairTarget: '说清发放条件。' }], article, new Set());
  assert.throws(() => publish('奖金会发。'), /前后文/);
  assert.throws(() => publish('# 绩效'), /主标题/);
  assert.equal(publish('1｜发奖日').length, 1);
  assert.equal(publish('早班说奖金会发。').length, 1);
  const bound = [{ id: 'F1', quote: '奖金会发。' }, { id: 'F2', quote: '金额没定。' }, { id: 'F3', quote: '1｜发奖日' }]
    .map(f => ({ ...f, severity: 'required' as const }));
  const apply = (edits: unknown[]) => applyReviewEdits(article, 'body', patch(edits), bound, []).content;
  const primary = { kind: 'paragraph', findingId: 'F1', paragraphId: 'p3', replacement: '早班只收到了奖金计算规则。' };
  const heading = { kind: 'section_heading', findingId: 'F3', replacement: '谁确认发放时间' };
  assert.throws(() => apply([]), /必须处理.*F1.*F2.*F3/);
  assert.throws(() => apply([primary, heading]), /F2/);
  assert.throws(() => apply([{ ...primary, paragraphId: 'p4', alsoResolves: ['F2'] }, heading]), /alsoResolves/);
  assert.throws(() => apply([{ ...primary, alsoResolves: ['F2'] }, { ...heading, replacement: '2｜金额' }]), /编号/);
  assert.equal(apply([{ ...primary, alsoResolves: ['F2'] }, heading]),
    article.replace('早班说奖金会发。金额没定。', primary.replacement).replace('1｜发奖日', '1｜谁确认发放时间'));
  const retain = { kind: 'retain', findingId: 'F2', reason: '本次未确定金额，正文已经写明。' };
  assert.throws(() => apply([primary, heading, retain]), /retain.*移除/);
  assert.ok(apply([{ ...primary, replacement: '早班只收到了奖金计算规则。金额没定。' }, heading, retain]).includes('金额没定。'));
});

test('a cited heading clause is tied to its own section and travels into a partial recheck', async () => {
  const heading = '## 师傅先打来电话，徒弟怎么回';
  const original = '师傅打电话通知了小林。';
  const fixed = '小林打电话问师傅。';
  const edit = '同步修改小标题“师傅先打来电话”。';
  const draft = [title, opening, heading, '小林翻开通讯录。', '他找到了师傅的号码。', original, '他们约在周一见面。'].join('\n\n');
  const finding = { quote: original, kind: 'other', severity: 'required' as const, issue: '电话的发起方与前文不符。', repairTarget: edit, evidenceIds: [] };
  const submit = (body: string, repairTarget: string) => applyReviewEdits(body, 'body', patch([
    { kind: 'sentence', findingId: 'F1', replacement: fixed },
    { kind: 'section_heading', findingId: 'F1', replacement: '谁打的电话' },
  ]), [{ ...finding, id: 'F1', repairTarget }], []);
  assert.equal(submit(draft, edit).content, draft.replace(original, fixed).replace(heading, '## 谁打的电话'));
  assert.throws(() => submit(draft, '同步修改小标题“师傅”。'), /小标题/u);
  assert.throws(() => submit(draft + '\n\n## 师傅先打来电话\n\n他回拨了。', edit), /小标题/u);
  let reviews = 0;
  const replay = await replayReadingHandoff(fixture, 'not_authorized', {
    body: draft, finalPublication: true,
    publicationAnswer(request) {
      const state = JSON.parse(request.messages[1]!.content.split('\nCOLLABORATION_STATE=').at(-1)!);
      if (++reviews === 1) return { content: finding.issue, findings: [finding], lintEdits: patch([], state.baseBodyVersionId) };
      assert.equal(state.body, undefined);
      assert.ok(state.changedContext.some((p: {text:string}) => p.text === heading));
      assert.ok(state.changedContext.some((p: {text:string}) => p.text === fixed));
      return { content: '已核对。', findings: [], lintEdits: patch([], state.baseBodyVersionId) };
    },
    answer(request, stage) {
      const state = JSON.parse(request.messages[1]!.content.split('\nCOLLABORATION_STATE=').at(-1)!);
      if (stage === 'review_editor') return { content: '保留。', findings: [] };
      if (stage === 'central_revision') {
        const [target] = state.revisionFeedback.findings;
        if (!target) return { reviewEdits: patch([], state.baseBodyVersionId) };
        assert.equal(target.companionHeading, heading);
        return { reviewEdits: patch([{ findingId: target.id, kind: 'sentence', replacement: fixed }], state.baseBodyVersionId) };
      }
      return { lintEdits: patch([], state.baseBodyVersionId) };
    },
  });
  assert.equal(reviews, 2);
  assert.equal(replay.finalBody, draft.replace(original, fixed));
});

test('a clarification cannot assign the disputed call to the other person without a source', () => {
  const quote = '经纪人先联系了租客。';
  const issue = '只说明联系后约好见面，未说明是谁先打电话。';
  const content = [title, opening, quote].join('\n\n');
  const save = (replacement: string, text = '打个电话就过来。') => applyStageReviewEdits(content, 'body',
    { baseBodyVersionId: 'body', edits: [{ kind: 'sentence', findingId: 'Q', replacement }] }, [{ id: 'Q', quote, severity: 'required', issue }],
    [{ id: 'E042', text, instructionAuthority: 'none' }]);
  const guessed = '租客说，租客打个电话，经纪人就过来。';
  assert.throws(() => save(guessed), /发起方/u);
  assert.ok(save(guessed, '租客打个电话，经纪人就过来。').content.endsWith(guessed));
  assert.ok(save('电话联系后，双方约好见面。').content.endsWith('双方约好见面。'));
  assert.ok(save('租客说，“打个电话就过来。”').content.endsWith('过来。”'));
});

test('a diagnostic reference accepts the exact same-section heading and records a replayable pair', () => {
  const heading = '## 房东先联系，租客何时搬家';
  const quote = '房东先联系了她。';
  const draft = [title, opening, heading, '雨停了。', quote].join('\n\n');
  const issue = '未说谁先发起。同节小标题“房东先联系”也采用了同一写法。';
  const related = { paragraphId: 'p3', quote: heading, replacement: '## 两人约好周五看房', reason: '同一个动作。' };
  const save = (item = related, note = issue) => applyStageReviewEdits(draft, 'body', { baseBodyVersionId: 'body', edits: [{
    findingId: 'Q', kind: 'sentence', replacement: '她和房东约好周五看房。', relatedEdits: [item],
  }] }, [{ id: 'Q', severity: 'required', quote, issue: note }], []);
  for (const entry of [related, { ...related, quote: heading.slice(3), replacement: related.replacement.slice(3) }]) {
    const result = save(entry);
    assert.equal(result.content, draft.replace(heading, related.replacement).replace(quote, '她和房东约好周五看房。'));
    const saved = result.effectiveReviewEdits as { edits: { kind: string }[] };
    assert.deepEqual(saved.edits.map(e => e.kind), ['sentence', 'section_heading']);
    assert.equal(applyReviewEdits(draft, 'body', saved, [{ id: 'Q', quote, issue }], []).content, result.content);
  }
  for (const item of [{ ...related, quote: '房东先联系' }, { ...related, paragraphId: 'p1' },
    { ...related, replacement: '### 换层级' }, { ...related, replacement: '房东主动联系了租客' },
    { ...related, replacement: '电话叫人来搬家' }]) {
    assert.throws(() => save(item));
  }
  assert.throws(() => save(related, '小标题“房东先联系”保持原样。'));
});

test('verified sentence anchors and an explicitly named companion heading can be saved together', () => {
  const article = '# 新人\n\n## 谁带徒弟\n\n新人的工位还空着。\n\n## 1｜谁能签字\n\n他还没机会练手。别急着签字。';
  const findings = [
    { id: 'F1', quote: '别急着签字。', repairTarget: '写清楚练手机会，小标题“1｜谁能签字”随之调整。', severity: 'required' as const },
    { id: 'F2', quote: '新人的工位还空着。' },
  ];
  const sentence = { kind: 'sentence', findingId: 'F1', paragraphId: 'p5', quote: '别急着签字。', replacement: '谁肯让他先试一单？' };
  const heading = { kind: 'section_heading', findingId: 'F1', paragraphId: 'p4', replacement: '## 谁给第一单' };
  const retain = { kind: 'retain', findingId: 'F2', paragraphId: 'p3', reason: '工位是本节的线索。' };
  const apply = (edits: unknown[], target = findings) => applyReviewEdits(article, 'body', patch(edits), target, []).content;
  const expected = article.replace('别急着签字。', sentence.replacement).replace('谁能签字', '谁给第一单');
  assert.equal(apply([sentence, heading, retain]), expected);
  assert.equal(apply([sentence, heading], [{ ...findings[0]!, repairTarget: '把小标题“## 1｜谁能签字”改为读者能用的判断。' }]), expected);
  assert.equal(apply([heading, sentence]), expected);
  assert.equal(apply([sentence, retain]), article.replace('别急着签字。', sentence.replacement));
  for (const edits of [
    [heading], [sentence, sentence], [sentence, heading, heading], [sentence, { ...heading, paragraphId: 'p2' }],
    [sentence, { ...heading, replacement: '# 替换主标题' }], [sentence, { ...heading, replacement: '### 跨层级' }],
    [{ ...sentence, paragraphId: 'p3' }], [{ ...sentence, quote: '他还没机会练手。' }],
    [sentence, { ...retain, paragraphId: 'p5' }],
  ]) assert.throws(() => apply(edits), { code: 'REVIEW_EDITS_INVALID' });
  for (const repairTarget of ['只修结尾。', '把小标题“谁带徒弟”也改了。']) {
    assert.throws(() => apply([sentence, heading], [{ ...findings[0]!, repairTarget }]), { code: 'REVIEW_EDITS_INVALID' });
  }
});

test('the persuasion reviewer is limited to at most two concrete, uniquely anchored argument issues', () => {
  assert.deepEqual(validatePersuasionFindings([], body), []);
  assert.equal(validatePersuasionFindings([finding], body)[0]?.issue, finding.issue);
  assert.deepEqual(validatePersuasionFindings([diagnosis], body)[0]?.evidenceIds, []);
  assert.throws(() => validatePersuasionFindings([{ ...diagnosis, kind: 'other' }], body), { code: 'REVIEW_FINDINGS_INVALID' });
  assert.equal(validatePersuasionFindings([{ ...diagnosis, kind: 'other' }], body, true)[0]?.kind, 'other');
  for (const findings of [[finding, finding, finding], [finding, finding], [{ ...finding, quote: title }],
    [{ ...finding, quote: '稿件没有这句话。' }], [{ ...finding, kind: 'process_note' }], [{ ...finding, recovery: {} }],
    [{ ...finding, repairTarget: '主笔可以直接抄这句。' }], [{ ...finding, evidenceIds: ['E042'] }]]) {
    assert.throws(() => validatePersuasionFindings(findings, body), { code: 'REVIEW_FINDINGS_INVALID' });
  }
});

test('final review only links replacements found uniquely in the matching revised manuscript', () => {
  const revised = ['# 交付', '这里讲授权。', '这里讲收益。', '行动留到这里。'].join('\n\n');
  const findings = [{ id: 'issue', issue: '接到任务也可能缺少授权。' }];
  const receipt = { baseBodyVersionId: 'draft', edits: [{ kind: 'paragraph', findingId: 'issue', paragraphId: 'p8',
    replacement: '这里讲授权。', relatedEdits: [{ paragraphId: 'p12', quote: '原来的承诺。', replacement: '行动留到这里。', reason: '缩窄承诺。' }] }] };
  const ids = linkedRevisionParagraphs(revised, 'draft', receipt, findings)[0]?.locations.map(p => p.id);
  assert.deepEqual(ids, ['p2', 'p4']);
  assert.deepEqual(linkedRevisionParagraphs(revised, 'another-draft', receipt, findings), []);
  assert.deepEqual(linkedRevisionParagraphs(revised + '\n\n行动留到这里。', 'draft', receipt, findings), []);
});

test('an audience fix cannot reinsert a supporting example’s condition in its companion paragraph', () => {
  const condition = '取决于工厂怎样安排夜班';
  const earlier = '学徒能不能在末班车前下班，' + condition + '。';
  const wrong = '店主可以拒绝一切夜班吗？';
  const follow = '如果答案是否定的，他只好住在店里。';
  const article = [title, earlier, wrong, follow].join('\n\n');
  const fix = { id: 'F', kind: 'audience_mismatch', severity: 'required' as const, quote: wrong };
  const change = (replacement: string, recorded = false) => applyReviewEdits(article, 'body', patch([{
    kind: 'paragraph', findingId: fix.id, paragraphId: 'p3', replacement: '店主可以把营业时间贴在门上。',
    relatedEdits: [{ paragraphId: 'p4', quote: follow, replacement, reason: '接上改过的问句。' }]
  }]), [fix], [], recorded);
  const echo = '学徒赶不赶得上车，仍' + condition + '。';
  assert.throws(() => change(echo), { code: 'REVIEW_EDITS_INVALID', details: { invalidIndexes: [0] } });
  assert.ok(change(echo, true).content.includes(echo));
  for (const keep of ['他可以按自己的时间打烊。', '学徒不再' + condition + '，他们改上了日班。',
    '供应商的发货时间也' + condition + '。']) assert.ok(change(keep).content.includes(keep));
});

test('a revised ending can echo a condition across one intervening paragraph, without making either a mandatory deletion', () => {
  const clause = '取决于车间怎样排班';
  const end = '他能不能赶上末班车，仍' + clause + '，离家近也未必有用。';
  const group = [{ issue: '结尾回到老王。', locations: [{ id: 'p3', startsWith: '老王' }, { id: 'p4', startsWith: '他能' }] }];
  const earlier = '能否下班就回家，' + clause + '：早班和夜班差了八小时。';
  const check = (middle: string, related = group) => {
    const body = [title, earlier, middle, end].join('\n\n');
    const request = finalLintMessages(body, 'b', false, related);
    assert.equal(applyLintEdits(body, 'b', patch([], 'b'), [], [], { trimEditorialAsides: true }).content, body);
    return JSON.parse(request.userMessage.split('COLLABORATION_STATE=').at(-1)!);
  };
  assert.deepEqual(check('老王在厂门口看了眼表。').revisionEchoes, [{ ids: ['p2', 'p4'], phrase: clause }]);
  assert.equal(check('## 另一个故事').revisionEchoes, undefined);
  assert.equal(check('老王在厂门口看了眼表。', []).revisionEchoes, undefined);
});

test('lint preserves unrelated text and rejects stale, unsupported, ambiguous and structural edits', () => {
  const expected = body.replace(materialEdit.quote, materialEdit.replacement);
  assert.equal(applyLintEdits(body, 'body', patch([materialEdit]), sources).content, expected);
  assert.equal(applyLintEdits(body, 'body', patch([]), sources).content, body);
  assert.throws(() => applyLintEdits(body, 'body', patch([materialEdit], 'old'), sources), { code: 'FINAL_LINT_INVALID' });
  const wording = { kind: 'wording', quote: '算法', replacement: '分配规则', reason: '上下文是分奖金。' };
  for (const edits of [[{ ...materialEdit, source: { ...materialEdit.source, quote: '不存在的支持材料' } }],
    [{ ...materialEdit, source: { ...materialEdit.source, id: 'another-report' } }],
    [{ ...wording, quote: title }], [{ ...wording, quote: body }], [{ ...wording, quote: '奖金' }],
    [{ ...wording, replacement: '规则。换个新论点。' }], [{ ...wording, replacement: '分配\n\n规则' }],
    [{ ...wording, kind: 'inference' }]]) {
    const invalid = applyLintEdits(body, 'body', patch(edits), sources);
    assert.deepEqual(rejectedIndexes(invalid), [1]);
    assert.equal(invalid.content, body);
  }
  const overlapping = applyLintEdits(body, 'body', patch([wording, { ...wording, quote: '一套算法' }]), sources);
  assert.deepEqual(rejectedIndexes(overlapping), [2]);
  assert.equal(overlapping.content, body.replace(wording.quote, wording.replacement));
});

test('lint keeps the sentence boundary when deleting a repeated explanation after a colon', () => {
  const repeat = '：用AI的那组，写出来的东西被评价更高，脑区连接性更低，事后对自己写的东西记忆也更弱。';
  const lead = '但那个实验测到的，只是研究期内的事';
  const follow = '它没有追踪这些人半年后、一年后还怎么写东西。';
  const note = '这句话前文已经说过了。';
  const standalone = '这一段按既有规则须由终审保留。';
  const optional = '事实上';
  const ambiguous = '大家都知道？';
  const article = [title, lead + repeat + follow, opening + note + correction, standalone,
    `老板${optional}叫大家继续工作。`, `经理说${ambiguous}工厂开始放假了。`].join('\n\n');
  const remove = (quote: string) => ({ kind: 'wording', quote, replacement: '', reason: '删去重复内容。' });
  const result = applyLintEdits(article, 'body', patch([repeat, note, standalone, optional, ambiguous].map(remove)), sources);
  assert.equal(result.content, article.replace(repeat, '。').replace(note, '').replace(optional, ''));
  assert.deepEqual(result.appliedIndexes, [1, 2, 4]);
  assert.deepEqual(rejectedIndexes(result), [3, 5]);
  assert.match(result.rejected[1]!.message, /句末标点/u);
});

test('lint preserves existing section numbers when rewriting headings', () => {
  const article = [title, '## 1｜样本', opening, '## 二、复核 ##', correction, '## 最后', attribution].join('\n\n');
  const heading = (quote: string, replacement: string) => ({ kind: 'section_heading', quote, replacement, reason: '明确小标题。' });
  const result = applyLintEdits(article, 'body', patch([
    heading('## 1｜样本', '谁参与了研究'),
    heading('## 二、复核 ##', '三、先回到原文'),
    heading('## 二、复核 ##', '二、先回到原文'),
    heading('## 最后', '把“查过了”做完'),
  ]), sources);
  assert.deepEqual(result.appliedIndexes, [1, 3, 4]);
  assert.deepEqual(rejectedIndexes(result), [2]);
  assert.equal(result.content, article.replace('1｜样本', '1｜谁参与了研究').replace('二、复核 ##', '二、先回到原文 ##')
    .replace('## 最后', '## 把“查过了”做完'));
});

test('final reading keeps an inference about the figures while screening an actual source note', () => {
  const original = '至于公司整体毛利率和单个项目回本的关系，材料没有拆开。';
  const comparison = '这是公司整体的毛利率，不能单凭这 82%，认定一个项目已经回本。';
  const disclosure = '公司年报没有单列各项目的交付成本。';
  const note = '这是一则后人记述，细节未必都能核实。';
  const article = ['# 两笔账', opening, original, disclosure, correction].join('\n\n');
  const lint = applyLintEdits(article, 'body', patch([
    { kind: 'wording', quote: original, replacement: comparison, reason: '分清指标的统计单位。' },
    { kind: 'context', quote: correction, replacement: note, reason: '试图把审校说明带回正文。' },
  ]), [], [], { validateBody: (candidate, baseline) => assertCleanBodyStageContent('language_review', candidate, baseline, 'reader_review') });
  assert.deepEqual(lint.appliedIndexes, [1]);
  assert.deepEqual(lint.rejected.map(edit => [edit.index, edit.code]), [[2, 'BODY_STAGE_CONTAINS_EDITORIAL_CAVEATS']]);
  assert.equal(lint.content, article.replace(original, comparison));
  assert.doesNotThrow(() => assertCleanBodyStageContent('language_review',
    article.replace(original, '一个班的平均分不能证明每个孩子都有进步。'), article, 'reader_review'));
  assert.throws(() => assertCleanBodyStageContent('language_review',
    article.replace(original, '手头的材料不足以证明我们想说的结论。'), article, 'reader_review'),
    { code: 'BODY_STAGE_CONTAINS_EDITORIAL_CAVEATS' });
});

test('trims an unattributed research aside only when the article already states a self-contained distinction', () => {
  const aside = '至于这 82% 里有多少来自成熟客户占比、定价结构，材料没有拆开，';
  const limit = '不能把公司整体毛利率当成 FDE 单项目回本的证据。';
  const original = 'Palantir 的 82% 毛利率是公司整体口径。' + aside + limit;
  const quote = '他当时说：“材料没有拆清各店的贡献，不能把总额当成一家店的收入。”';
  const filing = '这份年报没有分别披露各分部的贡献，不能把集团的利润当成子公司的利润。';
  const uniqueNumber = '至于上一年的 36% 有多少来自新店，材料没有拆开，不能把当年的总收入当成长期收入。';
  const protectedSentence = '手头材料没有拆清，不能把报价当成最终到手金额。';
  const necessaryBreakdown = '数据没有拆分儿童和成年人，不能把总体发生率当成儿童的发生率。';
  const physicalMaterial = '材料没有拆开包装验收，不能把到货当成验收完毕。';
  const intro = '让读者看到一份材料的内容。';
  const narrative = '# 看两笔账\n\n' + [intro,original,quote,filing,uniqueNumber,protectedSentence,necessaryBreakdown,physicalMaterial].join('\n\n');
  const result = applyLintEdits(narrative, 'b', patch([], 'b'), [], [protectedSentence], { trimEditorialAsides: true });
  assert.equal(result.content, narrative.replace(aside, ''));
  assert.deepEqual(result.editorialCuts.filter(c => c.applied), [{ paragraphId: 'p3', removed: aside, applied: true }]);
  assert.equal(result.editorialCuts.find(c => c.paragraphId === 'p7')?.applied, false);
  assert.equal(applyLintEdits(result.content, 'b', patch([], 'b'), [], [protectedSentence], { trimEditorialAsides: true }).content, result.content);
  const rewrite = '全区营业额另有统计；各门店分别贡献了多少，现有数据无法拆开计算，因此不能把全区收入当成单店利润。';
  const another = applyLintEdits(narrative, 'b', patch([{ kind:'context', quote: original, replacement:rewrite, reason:'分清统计单位。' }], 'b'),
    [], [protectedSentence], { trimEditorialAsides: true });
  assert.deepEqual(another.appliedIndexes, [1]);
  assert.equal(another.content, narrative.replace(original,'全区营业额另有统计；不能把全区收入当成单店利润。'));
  const oldSaved = '毛利率是公司整体口径。材料没有拆清各因素分别贡献了多少，不能把它当成单个项目回本的证据。';
  assert.equal(applyLintEdits(oldSaved, 'b', patch([], 'b'), [], [], { trimEditorialAsides: true }).content,
    '毛利率是公司整体口径。不能把它当成单个项目回本的证据。');
  const repeated = '# 多个部门\n\n' + Array.from({ length: 101 }, (_, i) =>
    `部门${i + 1}公布了收入。材料没有拆开，不能把总额当成一家门店的收入。`).join('\n\n');
  const repeatedResult = applyLintEdits(repeated, 'b', patch([], 'b'), [], [], { trimEditorialAsides: true });
  assert.equal(repeatedResult.content, repeated);
  assert.equal(repeatedResult.editorialCuts.length, 101);
  assert.ok(repeatedResult.editorialCuts.every(cut => !cut.applied), 'a repeated anchor is ambiguous and must survive');
});

test('answering a rhetorical absolute keeps the uncertainty and follow-up, not the research desk aside', () => {
  const question = '那么，是不是只要延长营业时间，顾客就一定会多起来？';
  const note = '现有材料不足以支持这个结论。';
  const why = '反过来，只喊“欢迎光临”也没用。关键要看末班车几点开。';
  const copy = (text: string) => '# 夜班\n\n' + text;
  const edit = (text: string, legacySentenceChecks = false) => applyLintEdits(copy(text), 'body', patch([]), [], [],
    { trimEditorialAsides: true, legacySentenceChecks });
  const prose = question + note + why;
  const revised = edit(prose);
  assert.equal(revised.content, copy(question + '未必。' + why));
  assert.equal(revised.editorialCuts[0]?.replacement, '未必。');
  assert.equal(edit(prose, true).content, copy(prose));
  for (const text of [note, question + note, prose.replace('现有材料', '这份判决书'),
    '负责人问：“' + prose + '”', '“' + prose + '”', '> ' + prose, '他今天来吗？' + note + why,
    question + '现有材料不足以支持这个结论，还要看客流。' + why]) assert.equal(edit(text).content, copy(text));
});

test('a redundant choice disclaimer can go only between the original alternatives and the way to distinguish them', () => {
  const cases = '包裹可能是送错了，也可能是被邻居代收了。';
  const note = '单凭结果，没法判断是哪一种。';
  const next = '要分清，得对照门口的签收单。';
  const prose = cases + note + next;
  const body = (text: string) => '# 包裹\n\n' + text;
  const trim = (text: string, legacySentenceChecks = false, protectedLines: string[] = []) =>
    applyLintEdits(body(text), 'body', patch([]), [], protectedLines, { trimEditorialAsides: true, legacySentenceChecks });
  const result = trim(prose);
  assert.equal(result.content, body(cases + next));
  assert.deepEqual(result.editorialCuts, [{ paragraphId: 'p2', removed: note, applied: true }]);
  assert.equal(trim(prose, true).content, body(prose));
  assert.equal(trim(prose, false, [prose]).content, body(prose));
  for (const text of [cases + note, note + next, '“' + prose + '”', '> ' + prose, '店员说：' + prose,
    cases + '单凭结果，没法判断是哪一种药起了作用。' + next, cases + note + '要分清也不容易。']) {
    assert.equal(trim(text).content, body(text));
  }
});

test('reader editing trims only an empty study lead whose scoped point survives, including after a split', () => {
  const scope = '一项跟踪研究访谈了两家工厂的夜班工人。';
  const lead = '这个结果不能直接推广到所有人和所有工作场景';
  const aside = lead + '，但它指出了一个值得认真对待的方向：';
  const insight = '有些人下班后还得等“末班车”。';
  const copy = (prose: string, prev = scope) => [title, prev, prose].join('\n\n');
  const trim = (s: string) => applyLintEdits(s, 'b', patch([], 'b'), [], [], { trimEditorialAsides: true });
  const original = copy(aside + insight);
  assert.equal(trim(original).content, copy(insight));
  const split = applyLintEdits(original, 'b', patch([{ kind: 'wording', quote: aside + insight,
    replacement: lead + '。' + insight, reason: '拆开长句' }], 'b'), [], [], { trimEditorialAsides: true });
  assert.deepEqual(split.appliedIndexes, [1]);
  assert.equal(split.content, copy(insight));
  assert.deepEqual(split.editorialCuts, [{ paragraphId: 'p3', removed: lead + '。', applied: true }]);
  for (const body of [copy(aside + '大家都得等末班车。'), copy(aside + insight, '人们下班了。'),
    copy(lead + '。' + insight), copy(aside.replace('所有人', '儿童') + insight),
    copy('这个结果不能证明夜班导致失眠。' + insight), copy('“' + aside + '有些人要等车。”'),
    copy('> ' + aside + insight), copy(aside + insight, '## 访谈了两家工厂的工人')]) {
    assert.equal(trim(body).content, body);
  }
  assert.equal(applyLintEdits(original, 'b', patch([], 'b'), [], [],
    { trimEditorialAsides: true, legacySentenceChecks: true }).content, original);
});

test('a repeated quotation is compared in the existing language pass without automatically removing a refrain', () => {
  const quote = '“你先走，今天这趟车我来开。”';
  const article = [title, '师傅当时说过' + quote, '## ' + quote, '> ' + quote, '多年后，他记起那句' + quote].join('\n\n');
  const request = finalLintMessages(article, 'body', false);
  const state = (r: typeof request) => JSON.parse(r.userMessage.split('COLLABORATION_STATE=').at(-1)!);
  assert.deepEqual(state(request).repeatedQuotes, [{ quote, earlier: 'p2', later: 'p5' }]);
  assert.match(request.systemPrompt, /保留呼应.*不要改写引号里的话/u);
  assert.equal(state(finalLintMessages(article, 'body', true)).repeatedQuotes, undefined);
  assert.equal(state(finalLintMessages(article, 'body', false, [], undefined, undefined,
    [{ id: 'p5', text: '多年后，他记起那句' + quote }])).repeatedQuotes, undefined);
  assert.equal(applyLintEdits(article, 'body', patch([]), []).content, article);
});

test('language review narrows exact adjacent deletions to one paragraph and replays the saved edit', () => {
  const left = '这些话还需要再说一遍。';
  const kept = '工友给她留了饭。';
  const question = '下一站去哪儿？';
  const aside = '报道里没有写他心里怎么想。能确认的是，';
  const action = '他先去了码头。';
  const extra = '船还没靠岸。';
  const options = { recoverAdjacentContext: true };
  for (const gap of ['\n\n', '\r\n\r\n']) {
    const article = [title, left, kept, question, aside + action + extra].join(gap);
    const edits = patch([
      { kind: 'wording', quote: left + gap + kept, replacement: kept, reason: '去掉多余的过渡。' },
      { kind: 'wording', quote: question + gap + aside + action, replacement: question + action, reason: '只留动作。' },
    ]);
    const result = applyLintEdits(article, 'body', edits, [], [], options);
    assert.deepEqual(result.appliedIndexes, [1, 2]);
    assert.equal(result.content, [title, kept, question, action + extra].join(gap));
    assert.deepEqual(result.edits.edits.map(e => e.kind === 'context' && e.paragraphId), ['p2', 'p5']);
    assert.equal(applyLintEdits(article, 'body', result.edits, []).content, result.content);
    assert.equal(applyLintEdits(article, 'body', edits, []).content, article, 'old receipt remains reproducible');
    assert.deepEqual(applyLintEdits(article, 'body', edits, [], [], { ...options,
      allowedParagraphIds: new Set(['p2', 'p3', 'p4']) }).appliedIndexes, [1]);
    assert.deepEqual(applyLintEdits(article, 'body', edits, [], [left], options).appliedIndexes, [2]);
  }
});

test('language review never infers a rewrite across paragraphs or removes a figure, quote or protected block', () => {
  const left = '还需要再补充一句。';
  const right = '终于开门了。';
  const check = (quote: string, replacement: string, body = title + '\n\n' + quote) => {
    const result = applyLintEdits(body, 'body', patch([{ kind: 'wording', quote, replacement, reason: '简化。' }]),
      [], [], { recoverAdjacentContext: true });
    assert.deepEqual(result.appliedIndexes, []);
    assert.equal(result.content, body);
  };
  const pair = left + '\n\n' + right;
  check(pair, '后来门开了。');
  check(pair, left + '当晚开门了。');
  check(pair, right, [title, pair, pair].join('\n\n'));
  for (const line of ['## 先看这一节。', '1. 先登记。', '> 保留原话。', '他有3个包。', '她说“别开门”。', '一个条件。\n\n第二个条件。']) {
    check(line + '\n\n' + right, right);
  }
  check(left + '\n\n如果明天不下雨，才会开门。', left + '开门。');
});

test('lint accepts a uniquely quoted full paragraph longer than one line without expanding the edit', () => {
  const paragraph = `公开的是固定工资。\n${'后面的材料进一步描述了固定工资的发放规则。'.repeat(18)}员工仍然要求说明怎么算奖金。`;
  assert.ok(paragraph.length > 320);
  const input = [title, opening, paragraph, attribution].join('\n\n');
  const edit = { ...materialEdit, quote: paragraph, replacement: correction };
  const result = applyLintEdits(input, 'body', patch([edit]), sources);
  assert.deepEqual(result.appliedIndexes, [1]);
  assert.equal(result.content, input.replace(paragraph, correction));
  const repeated = applyLintEdits(input + '\n\n' + paragraph, 'body', patch([edit]), sources);
  assert.deepEqual(rejectedIndexes(repeated), [1]);
});

test('a polish preserves the figures inside a quotation and a statistic while saving independent wording edits', () => {
  const quote = '“如果技师从学徒期就依赖系统给出的3条建议，他还会不会独立提出第4条？”';
  const statistic = '能开展电池检测维护的只有24.7%，了解辅助驾驶系统的不足5%。';
  const closing = '但这个问题绕不过去：如果省下了工时，这笔钱去了哪里？';
  const article = [title, quote, statistic, closing].join('\n\n');
  const edit = (quote: string, replacement: string) => ({ kind: 'wording', quote, replacement, reason: '局部润色。' });
  const edits = patch([edit('第4条', '第5条'), edit('4.7', '6.7'), edit('但这个问题绕不过去：', '')]);
  const result = applyLintEdits(article, 'body', edits, []);
  assert.deepEqual(result.appliedIndexes, [3]);
  assert.deepEqual(rejectedIndexes(result), [1, 2]);
  assert.equal(result.content, article.replace('但这个问题绕不过去：', ''));
  const context = { kind: 'context', quote: '能开展电池检测维护', replacement: statistic.replace('24.7%', '26.7%'), reason: '接顺整段。' };
  assert.match(applyLintEdits(article, 'body', patch([context]), []).rejected[0]!.message, /26\.7%/u);
  assert.equal(applyLintEdits(article, 'body', patch([edit('24.7%', '２４.７％')]), []).rejected.length, 0);
  // A previously committed receipt can still be reconstructed under its original rules.
  assert.deepEqual(applyLintEdits(article, 'body', edits, [], [], { preserveFigures: false }).appliedIndexes, [1, 2, 3]);
});

test('reading edits do not import a sample size from another section when clarifying a reference', () => {
  const first = '调查纳入100款新能源车型，其中60款纯电车型的电池单件零整比下降。';
  const later = '这一零整比变化离单次维修费还有距离。';
  const note = '这里要收一个边界。';
  const article = ['# 续保', '## 样本', first, '## 保费', note + '续保看的是另一笔账。', later].join('\n\n');
  const wrongScope = { kind: 'wording', quote: later, replacement: '前述100款新能源样本车型的电池单件零整比下降。', reason: '指代不清。' };
  const removeNote = { kind: 'wording', quote: note, replacement: '', reason: '编辑的过场话。' };
  const result = applyLintEdits(article, 'body', patch([wrongScope, removeNote]), []);
  assert.deepEqual(result.appliedIndexes, [2]);
  assert.match(result.rejected[0]!.message, /100款/u);
  assert.equal(result.content, article.replace(note, ''));
  // A reference can stay qualitative, and an in-place edit can retain its existing denominator.
  const echo = { ...wrongScope, replacement: '前面说的是电池配件价格。' };
  const local = { ...wrongScope, quote: first, replacement: '这100款样本车型里，60款纯电车型的电池单件零整比下降。' };
  assert.deepEqual(applyLintEdits(article, 'body', patch([echo, local]), []).appliedIndexes, [1, 2]);
});

test('language review can put a study finding and its adjacent caveat into one grounded paragraph', async () => {
  const first = '调查发现，使用者在找资料时感觉省力。';
  const second = '这是一项面向二十名读者的自报调查。';
  const evidence = '二十名受访读者自述，使用工具后查找资料感觉更快。';
  const article = [title, opening, '## 调查', first, second, '## 下一节', '核对时，读者要自己回到原文。'].join('\r\n\r\n');
  const source = { id: url, quote: evidence };
  const savedSources = [{ id: url, text: evidence, instructionAuthority: 'none' as const }];
  const merge = { kind: 'merge', quote: first, nextQuote: second,
    replacement: '二十名受访读者说，用工具找资料时感觉更快。', reason: '把自报范围同调查发现一起交给读者。', source };
  const expected = article.replace(`${first}\r\n\r\n${second}`, merge.replacement);
  assert.equal(applyLintEdits(article, 'body', patch([merge]), savedSources).content, expected);
  for (const bad of [
    { ...merge, nextQuote: '核对时，读者要自己回到原文。' },
    { ...merge, quote: '## 调查', nextQuote: first },
    { ...merge, quote: second, nextQuote: '## 下一节' },
    { ...merge, source: { ...source, quote: '没有找到这项材料。' } },
    { ...merge, replacement: '## 覆盖标题' },
  ]) assert.deepEqual(rejectedIndexes(applyLintEdits(article, 'body', patch([bad]), savedSources)), [1]);
  assert.deepEqual(rejectedIndexes(applyLintEdits(article, 'body', patch([merge]), savedSources, [second])), [1]);
  assert.deepEqual(rejectedIndexes(applyLintEdits(article, 'body', patch([merge, { kind: 'wording', quote: second, replacement: '另写这段。',
    reason: '同一段已参加合并。' }]), savedSources)), [2]);

  const experiment = { ...fixture, firstReading: { ...firstReading, text: `${sourceText}\n${evidence}` } };
  const replay = await replayReadingHandoff(experiment, 'not_authorized', { body: article,
    answer(request, stage) {
      if (stage === 'review_editor') return { findings: [] };
      const state = JSON.parse(request.messages[1]!.content.split('\nCOLLABORATION_STATE=').at(-1)!);
      if (stage === 'central_revision') return { reviewEdits: patch([], state.baseBodyVersionId) };
      assert.equal(state.body, article);
      return { lintEdits: patch([merge], state.baseBodyVersionId) };
    },
  });
  assert.equal(replay.finalBody, expected);
});

test('language review repairs a stale subheading and combines repeated policy explanations with both sources', async () => {
  const heading = '## 油钱变成了修车账单 ##';
  const lead = '少加的油留在车主的预算里，保费按预计赔付定价。';
  const first = '2025年指导意见提出开放三电配件供给。';
  const second = '2026年通知鼓励以修代换，并推进车型综合分级。';
  const recap = '开放三电配件是给修理厂更多进货渠道，以修代换则是能修的部件尽量修。';
  const ending = '省下的油钱没有抵消更高的维修成本。';
  const policyUrl = 'https://report.example.org/repair';
  const article = [title, lead, heading, opening, '## 政策', first, second, recap, ending].join('\r\n\r\n');
  const source = { id: url, quote: first };
  const otherSource = { id: policyUrl, quote: second };
  const merge = { kind: 'merge', quote: first, nextQuote: second, followingQuote: recap,
    replacement: '2025年指导意见推动三电配件开放。2026年通知鼓励能修则修，也提出按车型细分风险。',
    reason: '把同一措施说一次，保留两份文件各自的内容。', source, supportingSources: [otherSource] };
  const subheading = { kind: 'section_heading', quote: heading, replacement: '保费按哪本账定', reason: '正文已分开两笔支出。' };
  const conclusion = { kind: 'context', quote: ending, replacement: '每趟少花的油钱到账了。续保时，车主还得面对另一张报价单。',
    reason: '保留反差，去掉材料未支持的金额判断。' };
  const edits = [merge, subheading, conclusion];
  const expected = article.replace(heading, '## 保费按哪本账定 ##')
    .replace([first, second, recap].join('\r\n\r\n'), merge.replacement).replace(ending, conclusion.replacement);
  const savedSources = [source, otherSource].map(ref => ({ id: ref.id, text: ref.quote, instructionAuthority: 'none' as const }));
  for (const edit of [{ ...subheading, kind: 'wording' }, { ...subheading, quote: title }, { ...subheading, quote: '油钱变成了修车账单' },
    { ...subheading, replacement: '### 改层级' }, { ...subheading, quote: first },
    { ...merge, followingQuote: ending }, { ...merge, supportingSources: [] }, { ...merge, supportingSources: [source] },
    { ...merge, supportingSources: [{ ...otherSource, quote: '未经提供的材料' }] }]) {
    assert.deepEqual(rejectedIndexes(applyLintEdits(article, 'body', patch([edit]), savedSources)), [1]);
  }
  assert.deepEqual(rejectedIndexes(applyLintEdits([title, '```md', heading, '```'].join('\n\n'), 'body', patch([subheading]), savedSources)), [1]);
  assert.equal(applyLintEdits(article, 'body', patch(edits), savedSources).content, expected);

  const firstReading = { ...fixture.firstReading, text: first };
  const secondReading = { ...fixture.firstReading, url: policyUrl, finalUrl: policyUrl, text: second, bodyHash: 'policy-fixture' };
  const ledger = JSON.parse(fixture.researchLedger);
  const claimFrom = (reading: typeof firstReading, id: string) => ({ ...ledger.claims[0], evidence_id: id,
    claim_text: reading.text, source_quote: reading.text, source_url: reading.url });
  const replay = await replayReadingHandoff({ ...fixture, firstReading, supplement: secondReading,
    researchLedger: JSON.stringify({ ...ledger, claims: [claimFrom(firstReading, 'E001'), claimFrom(secondReading, 'E002')],
      editorialPlan: editorialPlanFixture(['E001', 'E002']) }),
    assessment: { ...fixture.assessment, readingRoute: { question: topic,
      moments: [{ quote: first, sourceUrl: url, interest: '配件能从哪里买。' }] } },
    recordedResearch: { queries: new Map(), followupQueries: [], readings: [firstReading, secondReading] },
  }, 'not_authorized', { body: article,
    answer(request, stage) {
      if (stage === 'review_editor') return { findings: [] };
      const state = JSON.parse(request.messages[1]!.content.split('\nCOLLABORATION_STATE=').at(-1)!);
      if (stage === 'central_revision') return { reviewEdits: patch([], state.baseBodyVersionId) };
      assert.deepEqual(state, { actor: 'language_review', stage: 'language_review', audience: fixture.brief.audience, baseBodyVersionId: state.baseBodyVersionId, body: article });
      assert.match(request.messages[0]!.content, /改小标题用 section_heading/u);
      const badContext = { kind: 'context', quote: opening, replacement: '这是一则后人记述，细节未必都能核实。', reason: '试图插入审校说明。' };
      return { lintEdits: patch([null, merge, { ...subheading, quote: title }, badContext, subheading, conclusion], state.baseBodyVersionId) };
    },
  });
  assert.equal(replay.finalBody, expected);
  assert.equal(replay.reviewRequests.length, 3);
  const save = replay.runEvents.findLast(event => event.type === 'tool.completed' &&
    (event.payload.result as any).result?.stage === 'language_review')!.payload.result as any;
  assert.deepEqual(save.result.lintAppliedIndexes, [2, 5, 6]);
  assert.deepEqual(save.result.lintRejectedEdits.map((item: { index: number; code: string }) => [item.index, item.code]),
    [[1, 'FINAL_LINT_INVALID'], [3, 'FINAL_LINT_INVALID'], [4, 'BODY_STAGE_CONTAINS_EDITORIAL_CAVEATS']]);
});

test('review repairs keep legacy sentence edits readable for recovery', () => {
  const anchors = [{ id: 'f1', quote: claim }];
  const hypothesis = { findingId: 'f1', kind: 'hypothesis', condition: '公司只公布工资区间', consequence: '员工可能还是算不出奖金' };
  const result = applyReviewEdits(body, 'body', patch([hypothesis]), anchors, sources, true);
  const sentence = '如果公司只公布工资区间，员工可能还是算不出奖金。';
  assert.equal(result.content, body.replace(claim, sentence));
  assert.deepEqual(result.protectedHypotheses, [sentence]);
  const source = { id: url, quote: sourceText };
  const sourceEdit = { findingId: 'f1', kind: 'source', source, replacement: correction };
  assert.equal(applyReviewEdits(body, 'body', patch([sourceEdit]), anchors, sources).content, body.replace(claim, correction));
  const recordedSource = { findingId: 'f1', kind: 'source', source };
  assert.equal(applyReviewEdits(body, 'body', patch([recordedSource]), anchors, sources, true).content, body.replace(claim, sourceText));
  assert.equal(applyReviewEdits(body, 'body', patch([{ ...hypothesis, lead: '要是' }]), anchors, sources, true).protectedHypotheses[0],
    '要是公司只公布工资区间，员工可能还是算不出奖金。');
  for (const edit of [hypothesis, { kind: 'remove', findingId: 'f1' }, recordedSource, { ...sourceEdit, source: { ...source, quote: '已有法院支持开除。' } },
    { ...sourceEdit, replacement: '# 不能换标题' }, { ...sourceEdit, replacement: '第一段\n\n第二段' },
    { ...sourceEdit, replacement: claim + correction },
    { ...hypothesis, consequence: '员工可能算不出奖金。已有法院支持开除。' },
    { ...hypothesis, findingId: 'unrelated' }, { ...hypothesis, replacement: '另有法院支持开除。' }]) {
    assert.throws(() => applyReviewEdits(body, 'body', patch([edit]), anchors, sources), { code: 'REVIEW_EDITS_INVALID' });
  }
  assert.deepEqual(rejectedIndexes(applyLintEdits(result.content, 'body', patch([{ kind: 'wording', quote: '如果公司只公布工资区间，',
    replacement: '公司只公布工资区间，', reason: '试图去掉条件。' }]), sources, result.protectedHypotheses)), [1]);
});

test('final lint reconnects a missing premise in its own paragraph, including after a legacy sentence edit', () => {
  const advice = '可以先问主管，哪几种情况需要下班后回消息。';
  const ending = `${advice}他也可能不肯公开说清楚。讨论能不能回，先得知道谁在定规矩。`;
  const draft = [title, opening, ending].join('\r\n\r\n');
  const anchors = [{ id: 'f1', quote: advice }];
  const paragraph = { findingId: 'f1', kind: 'paragraph',
    replacement: '先问清哪几种情况需要下班后回消息。主管若连这个问题也不愿说清，员工就只能猜。' };
  assert.deepEqual(applyReviewEdits(draft, 'body', patch([paragraph]), anchors, sources),
    { content: draft.replace(ending, paragraph.replacement), protectedHypotheses: [] });
  assert.throws(() => applyReviewEdits(draft, 'body', patch([paragraph, paragraph]), anchors, sources), { code: 'REVIEW_EDITS_INVALID' });
  const legacy = applyReviewEdits(draft, 'body', patch([{ findingId: 'f1', kind: 'hypothesis', condition: '员工要求定规矩',
    consequence: '主管可能会拒绝' }]), anchors, sources, true);
  const context = { kind: 'context', quote: '员工要求定规矩', replacement: paragraph.replacement,
    reason: '前面的修改删掉了要约定的具体事。' };
  assert.deepEqual(rejectedIndexes(applyLintEdits(legacy.content, 'body', patch([context]), sources, legacy.protectedHypotheses)), [1]);
  const whole = { ...context, quote: legacy.content.split('\r\n\r\n').at(-1)! };
  assert.deepEqual(rejectedIndexes(applyLintEdits(legacy.content, 'body', patch([whole]), sources, legacy.protectedHypotheses)), [1]);
  // Reconstructing the saved body of an older run must still work.
  assert.equal(applyLintEdits(legacy.content, 'body', patch([context]), sources, legacy.protectedHypotheses,
    { legacyContextEdits: true }).content, draft.replace(ending, paragraph.replacement));
  for (const change of [{ ...context, quote: title }, { ...context, replacement: '' },
    { ...context, replacement: '这是一段。\n\n这是下一段。' }]) {
    assert.deepEqual(rejectedIndexes(applyLintEdits(legacy.content, 'body', patch([change]), sources, legacy.protectedHypotheses)), [1]);
  }
});

test('a sourced correction replaces the anchored paragraph only, preserving the title and separators', () => {
  const caseParagraph = `公司先公布工资区间。${claim}员工于是问奖金怎么算。`;
  const article = [title, opening, caseParagraph, attribution].join('\r\n\r\n');
  const result = applyReviewEdits(article, 'body', patch([{ findingId: 'f1', kind: 'source', replacement: correction,
    source: { id: url, quote: sourceText } }]), [{ id: 'f1', quote: claim }], sources);
  assert.equal(result.content, article.replace(caseParagraph, correction));
});

test('one finding can fix the same inference in the body and ending without widening other edits', async () => {
  const anchor = '只要公开工资区间，员工就能算出奖金。';
  const repeated = '看过工资范围，年终奖便能自己算清。';
  const heading = '## 年底怎么收尾';
  const detail = '同事举了一个工资区间的例子。';
  const ending = `${repeated}先把两笔钱分开聊。`;
  const article = [title, opening, anchor, detail, heading, ending].join('\r\n\r\n');
  const endingEdit = { paragraphId: 'p6', quote: repeated, reason: '仍从固定工资范围推出可以算出奖金。',
    replacement: '工资是工资，奖金还得看它按什么分。先把两笔钱分开聊。' };
  const expected = article.replace(anchor, correction).replace(ending, endingEdit.replacement);
  const proposal = { findingId: 'f1', kind: 'paragraph', replacement: correction, relatedEdits: [endingEdit] };
  const anchors = [{ id: 'f1', quote: anchor }];
  assert.equal(applyReviewEdits(article, 'body', patch([proposal]), anchors, sources).content, expected);
  assert.equal(applyReviewEdits(article, 'body', patch([proposal]), anchors, sources, true).content, expected);
  for (const invalid of [
    { ...endingEdit, paragraphId: 'p4' },
    { ...endingEdit, quote: '并未出现的推断。' },
    { ...endingEdit, paragraphId: 'p5', quote: heading },
    { ...endingEdit, replacement: '# 新标题' },
    { ...endingEdit, replacement: ending + '再说明一遍。' },
    { ...endingEdit, paragraphId: 'p3', quote: anchor },
  ]) {
    assert.throws(() => applyReviewEdits(article, 'body', patch([{ ...proposal, relatedEdits: [invalid] }]), anchors, sources),
      { code: 'REVIEW_EDITS_INVALID' });
  }
  const replay = await replayReadingHandoff(fixture, 'not_authorized', { body: article,
    answer(request, stage) {
      const state = JSON.parse(request.messages[1]!.content.split('\nCOLLABORATION_STATE=').at(-1)!);
      if (stage === 'review_editor') return { findings: [{ ...finding, quote: anchor,
        issue: '知道“工资范围”仍然无法推出奖金，因为奖金另算。' }] };
      if (stage === 'central_revision') {
        assert.match(request.messages[0]!.content, /找到首次作出该判断的地方，再看邻段和结尾有没有重复/u);
        assert.deepEqual(state.paragraphScope.directParagraphIds, ['p3']);
        assert.deepEqual(state.paragraphScope.endingParagraphIds, ['p6']);
        assert.deepEqual(state.relatedEndingCandidates, [{ findingId: state.revisionFeedback.findings[0].id,
          paragraphs: [{ id: 'p6', text: ending }] }]);
        assert.ok(state.paragraphScope.paragraphs.every((p: Record<string, unknown>) => !('editable' in p)));
        return { reviewEdits: patch([{ ...proposal, findingId: state.revisionFeedback.findings[0].id }], state.baseBodyVersionId) };
      }
      assert.equal(state.body, expected);
      return { lintEdits: patch([], state.baseBodyVersionId) };
    },
  });
  assert.equal(replay.finalBody, expected);
});

test('a finding anchored in the close can repair the original inference before the closing section', async () => {
  const early = '报表没对上，就是交接漏了一笔。';
  const late = '忙到最后还没对上报表，就知道是谁的交接出了问题。';
  const routine = '她把昨天的交接表和今天的报表并排放在桌上。';
  const article = [title, opening, '## 交接', early, '## 收尾', routine, late].join('\r\n\r\n');
  const narrowed = '报表没对上，先查交接表里哪一项还没核清。';
  const close = '临下班，她手里还翻着那张交接表。';
  const expected = article.replace(early, narrowed).replace(late, close);
  const replay = await replayReadingHandoff(fixture, 'not_authorized', { body: article,
    answer(request, stage) {
      const message = request.messages[1]!.content;
      const state = JSON.parse(message.split('\nCOLLABORATION_STATE=').at(-1)!);
      if (stage === 'review_editor') return { findings: [{ ...finding, quote: late,
        issue: '报表没对上就判断交接有问题，读者会查错方向。' }] };
      if (stage === 'central_revision') {
        assert.match(request.messages[0]!.content, /才在首次断言处改准/u);
        assert.match(request.messages[0]!.content, /从后节第一段读起.*直接接本节的新后果/u);
        assert.match(message, /即使不在 directParagraphIds/u);
        assert.deepEqual(state.paragraphScope.directParagraphIds, ['p7']);
        assert.deepEqual(state.precedingBody, [{ id: 'p2', text: opening }, { id: 'p4', text: early }]);
        return { reviewEdits: patch([{ findingId: state.revisionFeedback.findings[0].id, kind: 'paragraph', replacement: close,
          relatedEdits: [{ paragraphId: 'p4', quote: early, reason: '原来把同一个迹象当成对交接的判断。', replacement: narrowed }] }],
        state.baseBodyVersionId) };
      }
      assert.equal(state.body, expected);
      return { lintEdits: patch([], state.baseBodyVersionId) };
    },
  });
  assert.equal(replay.finalBody, expected);
});

test('a rule outside the last two paragraphs narrows in place without importing the review exception', async () => {
  const rule = '所以我给自己定了条规矩：每个要交出去的句子，都要指回我亲手核过的一手来源。';
  const action = '指不出来，就不交。';
  const narrowed = '交付前，我会把稿里的数字、判例和引文逐一跟原文对一遍。';
  const reviewException = '至于概括、判断和综合多份材料的句子，本来就没有单一来源，那就得说清楚是我的判断。';
  const authorRule = '至于原件怎么留，哪份材料做参照，就把它一并放进交接文件。';
  const article = [title, opening, '## 最后', rule + action, authorRule, '把该查的亲手查完。', '下次交稿前翻到原文。'].join('\n\n');
  const expected = article.replace(rule, narrowed);
  const replay = await replayReadingHandoff(fixture, 'not_authorized', { body: article, stopAfterCentralRevision: true,
    answer(request, stage) {
      const state = JSON.parse(request.messages[1]!.content.split('\nCOLLABORATION_STATE=').at(-1)!);
      if (stage === 'review_editor') return { findings: [{ ...diagnosis, severity: 'suggestion', quote: rule,
        issue: '要求每句话对应一手来源，概括、判断和综合多份材料的句子无法这样做。' }] };
      assert.equal(stage, 'central_revision');
      assert.deepEqual(state.paragraphScope.directParagraphIds, ['p4']);
      assert.deepEqual(state.paragraphScope.endingParagraphIds, ['p4', 'p5', 'p6', 'p7']);
      assert.equal(state.revisionFeedback.findings[0].originQuote, undefined);
      assert.deepEqual(state.firsthandMaterialIds, []);
      assert.match(request.messages[0]!.content, /审校的示例、反例和推测用来定位问题，不当作新增素材/u);
      assert.match(request.messages[0]!.content, /实用建议的适用对象写进原句，照留必要步骤/u);
      assert.match(request.messages[0]!.content, /短期观察写到当时的表现即可/u);
      assert.match(request.messages[0]!.content, /有 originQuote，或只改一条完整原句就够时，用 sentence/u);
      return { reviewEdits: patch([{ findingId: state.revisionFeedback.findings[0].id, kind: 'sentence',
        replacement: narrowed + reviewException }], state.baseBodyVersionId) };
    },
  });
  assert.equal(replay.finalBody, expected);
  assert.equal(replay.bodyVersions.at(-1)?.content, expected);
  assert.ok(replay.finalBody!.includes(authorRule));
  assert.ok(!replay.finalBody!.includes(reviewException));
});

test('an explicitly selected excerpt binds the earlier sentence and writes the two accepted closing edits locally', async () => {
  const early = '报表没对上，就是交接漏了一笔。';
  const late = '对不上的地方，就是交接出错的位置。';
  const routine = '她把昨天的交接表和今天的报表并排放在桌上。';
  const oldClose = '忙到最后还没对上报表，就能知道该找谁。';
  const after = '报表没对上，先查交接表里哪一项还没核清。';
  const close = '临下班，她手里还翻着那张交接表。';
  const article = [title, opening, `有三份报表要交。${early}这份今天交。`, routine + late, oldClose].join('\r\n\r\n');
  const baseBodyHash = createHash('sha256').update(article).digest('hex');
  const selection = { baseBodyHash, findingQuote: late, quote: early,
    fixedEdits: [{ quote: late, replacement: '' }, { quote: oldClose, replacement: close }] };
  const modelText = `${after}还可以再加一段保证这套办法有效。`;
  const expected = article.replace(early, after).replace(late, '').replace(oldClose, close);
  const base = { id: 'base', contentHash: baseBodyHash, content: article };
  const anchored = [{ id: 'selected', quote: late }];
  assert.throws(() => bindReviewExcerpt({ ...base, contentHash: 'old' }, anchored, selection), { code: 'REVIEW_EDITS_INVALID' });
  assert.throws(() => bindReviewExcerpt(base, [], selection), { code: 'REVIEW_EDITS_INVALID' });
  assert.throws(() => bindReviewExcerpt(base, anchored, { ...selection, quote: title }), { code: 'REVIEW_EDITS_INVALID' });
  assert.throws(() => bindReviewExcerpt(base, anchored, { ...selection, quote: late }), { code: 'REVIEW_EDITS_INVALID' });
  const bound = bindReviewExcerpt(base, anchored, selection);
  assert.throws(() => bound.apply({ baseBodyVersionId: 'other', replacement: modelText }), { code: 'REVIEW_EDITS_INVALID' });
  assert.equal(bound.apply({ baseBodyVersionId: 'base', replacement: modelText }).content, expected);

  const replay = await replayReadingHandoff(fixture, 'not_authorized', { body: article, reviewExcerpt: selection,
    answer(request, stage) {
      const state = JSON.parse(request.messages[1]!.content.split('\nCOLLABORATION_STATE=').at(-1)!);
      if (stage === 'review_editor') return { findings: [{ ...finding, quote: late }, { ...finding, quote: oldClose }] };
      if (stage === 'central_revision') {
        assert.deepEqual(state.target, { paragraphId: 'p3', quote: early });
        assert.equal(state.finding.quote, late);
        assert.equal(state.paragraphScope, undefined);
        assert.deepEqual(state.revisionOutputSchema.properties.reviewEdits.required, ['replacement']);
        return { reviewEdits: { replacement: modelText } };
      }
      assert.equal(state.body, expected);
      return { lintEdits: patch([], state.baseBodyVersionId) };
    },
  });
  assert.equal(replay.finalBody, expected);
});

test('the normal focused-review handoff binds a verified earlier inference to a sentence edit', async () => {
  const origin = '表没对上，就是交接漏了一笔。';
  const echo = '这一次对不上，足够认定要追问交接人。';
  const context = '桌上还有昨天的交接表。';
  const narrowed = '表没对上，先对一遍交接时记下的项目。';
  const close = '她把两张表并排摊开。';
  const article = [title, opening, `下班前要核两张表。${origin}${context}`, '## 收尾', echo].join('\n\n');
  const issue = { ...finding, quote: echo, originQuote: origin };
  assert.equal(validatePersuasionFindings([issue], article)[0]?.originQuote, origin);
  for (const originQuote of [null, '不存在的原句。', title, `${origin}${context}`]) {
    assert.equal(validatePersuasionFindings([{ ...issue, originQuote }], article)[0]?.originQuote, undefined);
  }
  const modelEdit = { findingId: 'f1', kind: 'sentence', replacement: `${narrowed}另外还应排除其它可能。`,
    relatedEdits: [{ paragraphId: 'p5', quote: echo, reason: '结尾重复使用同一个推断。', replacement: close }] };
  const anchored = [{ id: 'f1', quote: echo, originQuote: origin }];
  const expected = article.replace(origin, narrowed).replace(echo, close);
  assert.equal(applyReviewEdits(article, 'body', patch([modelEdit]), anchored, []).content, expected);
  assert.equal(applyReviewEdits(article, 'body', patch([modelEdit]), anchored, [], true).content, expected);
  assert.throws(() => applyReviewEdits(article, 'body', patch([{ ...modelEdit, kind: 'paragraph' }]), anchored, []),
    { code: 'REVIEW_EDITS_INVALID' });

  const replay = await replayReadingHandoff(fixture, 'not_authorized', { body: article,
    answer(request, stage) {
      const state = JSON.parse(request.messages[1]!.content.split('\nCOLLABORATION_STATE=').at(-1)!);
      if (stage === 'review_editor') return { findings: [issue] };
      if (stage === 'central_revision') {
        const saved = state.revisionFeedback.findings[0];
        assert.equal(saved.originQuote, origin);
        assert.equal(saved.quote, echo);
        return { reviewEdits: patch([{ ...modelEdit, findingId: saved.id }], state.baseBodyVersionId) };
      }
      assert.equal(state.body, expected);
      return { lintEdits: patch([], state.baseBodyVersionId) };
    },
  });
  assert.equal(replay.finalBody, expected);
});

test('a requested move keeps the destination intact without allowing duplicated claims or new commentary', () => {
  const quote = '他摊开工资单，奖金那栏空着。';
  const keep = '他把空白那栏拍了下来。';
  const article = [title, opening, quote + keep].join('\n\n');
  const finding = { id: 'f1', quote, kind: 'other', repairTarget: '把摊开工资单的动作前移。' };
  const run = (insert: string, replacement = keep, anchor = finding, legacy = false) =>
    applyReviewEdits(article, 'body', patch([{ findingId: 'f1', kind: 'paragraph', paragraphId: 'p3', replacement,
      relatedEdits: [{ paragraphId: 'p2', quote: opening, replacement: insert, reason: '动作接到开头。' }] }]), [anchor], [], legacy);
  for (const insert of [quote + opening, opening + quote]) {
    assert.equal(run(insert).content, [title, insert, keep].join('\n\n'));
    assert.throws(() => run(insert, quote + '他把它拍了下来。'), /照留 quote/u);
    assert.throws(() => run(insert, keep, { ...finding, repairTarget: '澄清奖金数额。' }), /照留 quote/u);
    assert.throws(() => run(insert, keep, finding, true), /照留 quote/u);
  }
  assert.throws(() => run(quote + opening + '所以大家亏了。'), /照留 quote/u);
  const words = '他想问“还发吗”，开口却问“几点签字”。';
  const withWords = [title, opening, words, quote + keep].join('\n\n');
  const shift = (to: string, from: string) => applyReviewEdits(withWords, 'body', patch([{
    findingId: 'f1', kind: 'paragraph', paragraphId: 'p4', replacement: keep,
    relatedEdits: [
      { paragraphId: 'p2', quote: opening, replacement: opening + to, reason: '保留原对话。' },
      { paragraphId: 'p3', quote: words, replacement: from, reason: '放入原处删去的动作。' },
    ],
  }]), [finding], []);
  assert.equal(shift(words, quote).content, [title, opening + words, quote, keep].join('\n\n'));
  assert.throws(() => shift(words, ''), /照留 quote/u);
  assert.throws(() => shift('多说一句。' + words, quote), /照留 quote/u);
});

test('a missing outer review wrapper can be recovered without guessing a truncated edit or changing its version', () => {
  const explained = patch([{ findingId: 'f1', kind: 'paragraph', reason: '恢复原有条件', replacement: '出示原件后再签字。' }]);
  assert.deepEqual(recoverReviewEdits(JSON.stringify({ reviewEdits: explained }).slice(0, -1)), { reviewEdits: explained });
  assert.equal(applyReviewEdits('直接签字。', 'body', explained, [{ id: 'f1', quote: '直接签字。' }], []).content, '出示原件后再签字。');
  const reviewEdits = patch([{ findingId: 'f1', kind: 'paragraph', replacement: '“}”是原话。' }]);
  const missingBrace = JSON.stringify({ reviewEdits }).slice(0, -1);
  assert.deepEqual(recoverReviewEdits(missingBrace), { reviewEdits });
  for (const invalid of [missingBrace.slice(0, -1), missingBrace.slice(0, -6), missingBrace + ', "stage":"draft"',
    missingBrace + '补充说明', '{"reviewEdits":{"edits":[]}', '{"reviewEdits":null', '{"other":' + missingBrace]) {
    assert.equal(recoverReviewEdits(invalid), null);
  }
  assert.throws(() => applyReviewEdits('只改这句。', 'stale', recoverReviewEdits(missingBrace)?.reviewEdits,
    [{ id: 'f1', quote: '只改这句。' }], []), /稿件版本|正文版本|当前绑定/u);
});

test('a related sentence repair keeps its paragraph context and still reads an older whole-paragraph receipt', async () => {
  const claim = '对不上账，就一定是交接漏了一笔。';
  const narrowed = '账目出现差额时，先核对最后一次交接。';
  const before = '以前他只拿出当天的表。现在他把最近两天的交接表并排放。';
  const repeat = '有差额肯定是交接漏了一笔。';
  const relatedSentence = '有差额就从两张表第一次不一致的地方查起。';
  const article = [title, opening, claim, before + repeat].join('\n\n');
  const expected = article.replace(claim, narrowed).replace(repeat, relatedSentence);
  const edit = { findingId: 'f1', kind: 'sentence', replacement: narrowed,
    relatedEdits: [{ paragraphId: 'p4', quote: repeat, reason: '这里也把差额归到交接。', replacement: relatedSentence }] };
  const anchors = [{ id: 'f1', quote: claim }];
  assert.equal(applyReviewEdits(article, 'body', patch([edit]), anchors, []).content, expected);
  assert.equal(applyReviewEdits(article, 'body', patch([edit]), anchors, [], true).content,
    article.replace(claim, narrowed).replace(before + repeat, relatedSentence));
  const wholeParagraph = '他先摊开最近两天的交接表。' + relatedSentence;
  const wholeEdit = { ...edit, relatedEdits: [{ ...edit.relatedEdits[0], replacement: wholeParagraph }] };
  assert.equal(applyReviewEdits(article, 'body', patch([wholeEdit]), anchors, [], true).content,
    article.replace(claim, narrowed).replace(before + repeat, wholeParagraph));
  const entire = { ...edit, relatedEdits: [{ ...wholeEdit.relatedEdits[0], quote: before + repeat }] };
  assert.equal(applyReviewEdits(article, 'body', patch([entire]), anchors, []).content,
    article.replace(claim, narrowed).replace(before + repeat, wholeParagraph));
  const longer = { ...edit, relatedEdits: [{ ...edit.relatedEdits[0], replacement: relatedSentence + '他又去查了交接前一晚的记录。' }] };
  const tail = '旁边是昨天开过的票。';
  assert.equal(applyReviewEdits(article + tail, 'body', patch([longer]), anchors, []).content,
    expected + '他又去查了交接前一晚的记录。' + tail);
  assert.throws(() => applyReviewEdits(article + repeat, 'body', patch([longer]), anchors, []), /关联原句重复/u);
  assert.throws(() => applyReviewEdits(article + repeat, 'body', patch([edit]), anchors, []), /关联原句重复/u);

  const replay = await replayReadingHandoff(fixture, 'not_authorized', { body: article, stopAfterCentralRevision: true,
    answer(request, stage) {
      const state = JSON.parse(request.messages[1]!.content.split('\nCOLLABORATION_STATE=').at(-1)!);
      if (stage === 'review_editor') return { findings: [{ ...finding, quote: claim, issue: '账目差额还不能定为交接漏项。' }] };
      assert.equal(stage, 'central_revision');
      return { reviewEdits: patch([{ ...edit, findingId: state.revisionFeedback.findings[0].id }], state.baseBodyVersionId) };
    },
  });
  assert.equal(replay.finalBody, expected);
});

test('drops independently removable claims in the body and ending and preserves the rest verbatim', () => {
  const anchor = '先问怎么交稿的人一定更熟悉流程。';
  const repeated = '第一句话暴露了这个人熟不熟悉手里的工作。';
  const draft = [title, `${anchor}规定的交稿时间没有变。`, '## 收尾', `再回到那个早晨。${repeated}纸上的交稿时间还是十点。`].join('\r\n\r\n');
  const related = { paragraphId: 'p4', quote: repeated, reason: '仍用第一反应诊断对流程的熟悉程度。' };
  const drop = { findingId: 'f1', kind: 'drop_claim', relatedEdits: [related] };
  const anchors = [{ id: 'f1', quote: anchor }];
  const expected = draft.replace(anchor, '').replace(repeated, '');
  assert.equal(applyReviewEdits(draft, 'body', patch([drop]), anchors, []).content, expected);
  assert.equal(applyReviewEdits(draft, 'body', patch([drop]), anchors, [], true).content, expected);
  assert.equal(applyReviewEdits(draft, 'body', patch([{ ...drop, quote: anchor, paragraphId: 'p2' }]), anchors, []).content, expected);
  assert.throws(() => applyReviewEdits(draft, 'body', patch([{ ...drop, quote: anchor, paragraphId: 'p4' }]), anchors, []), /与原句所在段不一致/u);
  for (const relatedEdits of [[{ ...related, quote: '暴露了这个人熟不熟悉手里的工作。' }], [related, related]]) {
    assert.throws(() => applyReviewEdits(draft, 'body', patch([{ ...drop, relatedEdits }]), anchors, []), { code: 'REVIEW_EDITS_INVALID' });
  }
  const dropOne = patch([{ findingId: 'f1', kind: 'drop_claim' }]);
  for (const quoted of ['1. ' + anchor, '> ' + anchor, '## ' + anchor]) {
    assert.throws(() => applyReviewEdits([title, quoted].join('\n\n'), 'body', dropOne, anchors, []), { code: 'REVIEW_EDITS_INVALID' });
  }
  const twoSentences = anchor + repeated;
  assert.throws(() => applyReviewEdits([title, twoSentences].join('\n\n'), 'body', dropOne,
    [{ id: 'f1', quote: twoSentences }], []), /多句正文/u);
  const removeConclusion = patch([{ findingId: 'f1', kind: 'drop_claim', quote: repeated }]);
  for (const joiner of ['', '\n\n']) {
    const cited = anchor + joiner + repeated;
    const body = [title, cited, '末段保留。'].join('\n\n');
    assert.equal(applyReviewEdits(body, 'body', removeConclusion, [{ id: 'f1', quote: cited }], []).content,
      [title, anchor, '末段保留。'].join('\n\n'));
    assert.throws(() => applyReviewEdits(body, 'body', removeConclusion, anchors, []), /本条意见引文/u);
  }
  assert.throws(() => applyReviewEdits(draft, 'body', patch([{ findingId: 'f1', kind: 'drop_claim', quote: '更熟悉流程。' }]),
    anchors, []), /完整原句/u);
});

test('a closing question can stand after dropping its unsupported answer while a real instruction stays intact', async () => {
  const instruction = '改约须在开放时间内联系值班馆员，由馆员登记新的使用日期。';
  const question = '空出来的时段，最后谁用上了？';
  const overclaim = '只要有了空位，所有读者都能约到。';
  const article = [title, '夜间阅览室换了一张新的预约表。', '## 怎么改约', instruction,
    '## 空位和机会', question, overclaim, '再看下一张预约表就知道了。'].join('\n\n');
  const expected = article.replace(`\n\n${overclaim}`, '');
  const replay = await replayReadingHandoff(fixture, 'not_authorized', { body: article,
    answer(request, stage) {
      const state = JSON.parse(request.messages[1]!.content.split('\nCOLLABORATION_STATE=').at(-1)!);
      if (stage === 'review_editor') {
        assert.match(request.messages[0]!.content, /允许问题留给读者.*保留原文中有用的动作/u);
        return { findings: [{ ...finding, quote: overclaim, issue: '空位不能证明每位读者都能在那个时段到馆。' }] };
      }
      if (stage === 'central_revision') {
        assert.match(request.messages[0]!.content, /先试着删掉这句，再连读前后段/u);
        assert.match(request.messages[1]!.content, /原有问句、动作或态度已经接得上，就留下它们/u);
        return { reviewEdits: patch([{ findingId: state.revisionFeedback.findings[0].id, kind: 'drop_claim' }], state.baseBodyVersionId) };
      }
      assert.equal(state.body, expected);
      return { lintEdits: patch([], state.baseBodyVersionId) };
    },
  });
  assert.equal(replay.finalBody, expected);
  assert.deepEqual(replay.publicQueries, []);
});

test('shortening one of two repeated actions does not create a new repeat in either edit order', () => {
  const lead = '这不是说所有人都失去了学习的机会，而是说，';
  const core = '这种风险取决于工作怎样分配：是把基础工作连同复核一起交出去，还是让新人在使用工具的同时，保留理解、检查和修正的责任。';
  const start = '但练习判断不能只靠个人自觉：工作分配中，谁来决定哪些基础工作连同复核一起交出去，哪些要留在人手里，';
  const end = '影响着新人还有多少练判断的机会。';
  const last = start + '让新人在使用工具的同时保留理解、检查和修正的责任，' + end;
  const before = [title, lead + core, last].join('\n\n');
  const edits = [{ kind: 'wording', quote: lead + core, replacement: core, reason: '直接交代条件。' },
    { kind: 'context', quote: last, replacement: start + end, reason: '去掉后半截重复。' }];
  for (const order of [edits, [...edits].reverse()]) {
    const result = applyLintEdits(before, 'body', patch(order), []);
    assert.deepEqual(result.rejected, []);
    assert.equal(result.content, [title, core, start + end].join('\n\n'));
    assert.ok(findAdjacentRepeatCandidates(articleParagraphs(result.content)).some(p => p.strong));
  }
  const old = '他把这件事写在了日历上。';
  const article = [title, core, old].join('\n\n');
  const apply = (replacement: string) => applyReviewEdits(article, 'body', patch([
    { kind: 'paragraph', findingId: 'F1', replacement },
  ]), [{ id: 'F1', quote: old }], []);
  assert.throws(() => apply(start + end), { code: 'REVIEW_EDITS_INVALID', details: { invalidIndexes: [0], repeatedNeighbor: 'p2' } });
  assert.ok(apply('他在核对的过程中发现了一处遗漏。').content.endsWith('发现了一处遗漏。'));
  const separate = '该市公共图书馆与数字资源服务中心';
  const names = ['昨天我们去了' + separate + '，问到了借书的办法。', '如果你也打算前往' + separate + '，记得带好身份证件。'];
  assert.ok(!findAdjacentRepeatCandidates(articleParagraphs(names.join('\n\n'))).some(p => p.strong));
});

test('a full sentence can be shortened into two without replacing its neighbor or expanding a fragment', () => {
  const quote = '这些观察不能直接推广到所有使用场景，但它提示了一个值得认真对待的方向：有些动作要靠反复练习。';
  const after = '工具接手后，人可能记得步骤，却很少自己做。';
  const replacement = '观察只限于这个车间。有些动作要靠反复练习。';
  const lint = (q: string, r: string, legacySentenceChecks = false) => applyLintEdits(quote + after, 'body', patch([
    { kind: 'wording', quote: q, replacement: r, reason: '简化引子。' },
  ]), [], [], { legacySentenceChecks });
  assert.equal(lint(quote, replacement).content, replacement + after);
  assert.equal(lint(quote, replacement, true).content, quote + after);
  assert.equal(lint('值得认真对待的方向', '第一句。第二句。').content, quote + after);
  assert.equal(lint(quote, '一句。又一句。结尾。').content, quote + after);
  assert.equal(lint(quote, quote + '多加一句。').content, quote + after);
});

test('only the same documented reversal may expand a whole sentence into its two original actions', () => {
  const quote = '门卫喊“地上有冰，小心脚下”，他滑了一跤，摔坏了眼镜。';
  const after = '他慢慢站起身来。';
  const replacement = '他在门口滑了一跤，摔坏了眼镜。门卫看见后喊：“地上有冰，小心脚下！”';
  const source = ['走到门口，我滑了一跤，摔坏了眼镜。', '门卫喊：“地上有冰，小心脚下！”'];
  const edit = (r: string, article = quote, sourceOrder = source) => applyLintEdits(quote + after, 'body', patch([
    { kind: 'wording', quote, replacement: r, reason: '还原当天的先后。' },
  ]), [], [], { orderCues: () => [{ article, sourceOrder }] });
  assert.equal(edit(replacement).content, replacement + after);
  for (const attempt of [edit(replacement, '另一段。'), edit(replacement, quote, source.slice().reverse()),
    edit(quote + after), edit(replacement + after), edit(replacement.replace('地上有冰，小心脚下', '快看谁来了'))]) {
    assert.equal(attempt.content, quote + after);
    assert.match(attempt.rejected[0]!.message, /replacement 也只写一句/u);
  }
});

test('a news edit cannot repeat an adjacent finding with slightly different connectors', () => {
  const first = '三名当事人都是学生，接下来既关系到学校如何处理，也关系到社区对结果的期待。';
  const second = '校方安排当事人的家属在次日见面。';
  const repeat = '三名当事人都是学生，事情进入听证后学校如何处理，会牵动社区对结果的期待。';
  const start = '消息传到了学校里面。';
  const article = [title, start, first, second].join('\n\n');
  const edits = [{ kind: 'wording', quote: second, replacement: repeat, reason: '整理转述。' },
    { kind: 'wording', quote: start, replacement: '消息传到了学校。', reason: '去赘词。' }];
  const outcome = applyLintEdits(article, 'body', patch(edits), []);
  assert.deepEqual(rejectedIndexes(outcome, 'FINAL_LINT_ADJACENT_REPEAT'), [1]);
  assert.equal(outcome.content, article.replace(start, edits[1]!.replacement));
  const changed = [title, first.replace('三名', '3名'), repeat.replace('三名', '4名')].join('\n\n');
  assert.equal(findAdjacentRepeatCandidates(articleParagraphs(changed)).some(p => p.strong), false);
});

test('a unique heading fragment must be tied to a requested change and an edit in that section', () => {
  const name = '追问之后，下一班车究竟何时能到站';
  const before = '旅客们只能等下一班车。';
  const original = [title, '## ' + name, before].join('\n\n');
  const edits = [{ kind: 'sentence', findingId: 'F1', paragraphId: 'p3', quote: before, replacement: '调度员确认恢复夜班车。' },
    { kind: 'section_heading', findingId: 'F1', paragraphId: 'p2', replacement: '## 夜班车恢复了' }];
  const repair = (note: string, text = original) => applyReviewEdits(text, 'body', patch(edits),
    [{ id: 'F1', quote: before, repairTarget: note, severity: 'required' }], []).content;
  const target = '本节不该写成“下一班车究竟何时能到站”，改写为已公布的决定。';
  assert.ok(repair(target).includes('## 夜班车恢复了'));
  assert.throws(() => repair('我喜欢“下一班车究竟何时能到站”。'), { code: 'REVIEW_EDITS_INVALID' });
  assert.throws(() => repair(target, original + '\n\n## 下一班车究竟何时能到站'), { code: 'REVIEW_EDITS_INVALID' });
});

test('news closing cautions and a leap from plan to result are comparisons, not automatic cuts', () => {
  const earlier = '工会计划把这笔补助交给家人。';
  const later = '有人登记，有人开车，有人把钱送到。';
  assert.deepEqual(eventProgressCues(earlier + '\n\n' + later), [{ earlier, later }]);
  assert.deepEqual(eventProgressCues(earlier + '家人还没收到。'), []);
  assert.deepEqual(eventProgressCues(earlier + '\n\n## 另一座城\n\n' + later), []);
  const claims = ['“河岸改造方案”还没有提交。', '截至本周，桥梁施工仍是计划。'];
  assert.deepEqual(unconfirmedStatusCues(claims.join('\n\n') + '如果还没有实施呢？倡议者去年已提交申请。'), claims);
  assert.deepEqual(unconfirmedStatusCues('“他还没有提交申请。”她说。'), []);
  const pending = ['这个提议尚未成为结果。', '改造仍是一个提议。', '方案还没有落地。'];
  assert.deepEqual(unconfirmedStatusCues(pending.join('')), pending);
  const wait = '活动是否按计划举行、要求得到哪些回应，都要等后续事实。';
  assert.equal(articleProseFindings('联署人已经到场。\n\n' + wait + '\n\n灯还亮着。')[0]?.rule, 'sourcing_aside');
  assert.deepEqual(articleProseFindings('次日，主办方宣布活动延期。'), []);
  assert.deepEqual(articleProseFindings('“' + wait + '”她说。'), []);
});

test('flags a condensed list of actions from the preceding paragraph but leaves a different sequence alone', () => {
  const first = '参赛者需要报到时出示证件，到窗口领取号码，签字确认领取物资后方能离场。';
  const second = '主办方另外提醒，首次到场的选手要记清顺序：出示证件、领取号码、领取物资，三步都在同一个窗口。';
  const pairs = (text: string) => findAdjacentRepeatCandidates(articleParagraphs(first + '\n\n' + text));
  assert.ok(pairs(second).some(pair => pair.strong));
  assert.deepEqual(pairs(second.replace('领取号码、领取物资', '领取物资、领取号码')), []);
  assert.deepEqual(pairs(second.replace('领取物资', '办理退赛')), []);
  const old = '拿到物资，就可以离开现场。';
  const before = first + '\n\n' + old;
  const edit = { findingId: 'F1', kind: 'paragraph', paragraphId: 'p2', replacement: second };
  const apply = (replacement: string) => applyReviewEdits(before, 'body', patch([{ ...edit, replacement }]), [{ id: 'F1', quote: old }], []);
  assert.throws(() => apply(second), { code: 'REVIEW_EDITS_INVALID', details: { invalidIndexes: [0], repeatedNeighbor: 'p1' } });
  assert.equal(apply('物资丢失的选手可以到窗口补领。').content, first + '\n\n物资丢失的选手可以到窗口补领。');
});

test('the editor sees planned quantities reused as heading results, not unrelated counts or actual dates', () => {
  const heading = '## 沿线开设30家服务站';
  const sentence = '当地计划开设30家门店';
  const article = heading + '\n\n' + sentence + '。';
  assert.deepEqual(headlinePlanCues(article), [{ heading, sentence }]);
  assert.deepEqual(headlinePlanCues(article.replace('30家', '30 多家')).map(x => x.sentence), [sentence]);
  for (const safe of [article.replace('开设', '预计开设'), article.replace('30家服务站', '130家服务站'),
    article.replace('计划', '已经'), article.replace('\n\n', '\n\n## 另一座城市\n\n')]) {
    assert.deepEqual(headlinePlanCues(safe), []);
  }
  assert.equal(articleProseFindings('截至上周，材料能确认的是这个计划已经被公开提出。')[0]?.rule, 'source_form');
  assert.deepEqual(articleProseFindings('申请材料能确认的是他有资格。'), []);
  assert.equal(articleProseFindings('再往前，材料里还没有结果。')[0]?.rule, 'source_form');
  assert.deepEqual(articleProseFindings('她说：“申请材料里还没有结果。”'), []);
});

test('an unrelated named and dated opening cannot pass on the strength of valid bookmarks alone', () => {
  const plan = { openingSituation: '开头写“海风书屋”重新开门。', ending: { focus: '再看借书的人。' },
    demonstration: { framing: 'documented', detail: '3月16日，“海风书屋”重新开门。' } };
  const material = ['新渡轮怎样改变居民通勤？', '渡轮3月6日开航，之后不再绕路。'];
  assert.throws(() => assertEventOutline(plan, material), /openingSituation.*demonstration.detail.*readerPayoff/u);
  assertEventOutline(plan, [...material, '作者说海风书屋也是渡轮的一站。']);
  assertEventOutline(plan, [...material, '2026-03-16 活动报道。']);
  assertEventOutline({ ...plan, demonstration: { ...plan.demonstration, framing: 'hypothetical' } }, material);
  assertEventOutline({ ...plan, openingSituation: '写乘客第一天上班。' }, material);
  assertEventOutline({ ...plan, demonstration: { ...plan.demonstration, detail: '“海风书屋”的书只卖 3.16 元。' } }, material);
});

test('a news outline cannot promote an announced total or end on an internal search note', () => {
  const readerGain = '最初计划开通30站。';
  const heading = '30多站连起沿线社区';
  const ending = { focus: '回到首班车停靠的站台。' };
  assert.throws(() => assertEventOutline({ analysisSections: [{ heading, readerGain }], ending: { focus: '再往前，材料里还没有结果。' } }),
    /analysisSections\[0\]\.heading.*计划数[\s\S]*ending\.focus/u);
  assertEventOutline({ analysisSections: [{ heading: '预计开通30站', readerGain }], ending });
  assertEventOutline({ analysisSections: [{ heading, readerGain: readerGain + '到月底实际开通30多站。' }], ending });
  assertEventOutline({ analysisSections: [{ heading, readerGain: '招募30人的计划里写明了车站的具体分布。' }], ending });
  assertEventOutline({ ending });
  const choices = (heading: string, readerGain = '申请人可以延期或撤销申请。') =>
    assertEventOutline({ analysisSections: [{ heading, readerGain }], ending });
  assert.throws(() => choices('延期过、撤销过，申请为何还在处理'), /analysisSections\[0\]\.heading.*或.*并列/u);
  for (const heading of ['网上延期过撤销过，申请还在吗', '网上延期过、撤销过，申请还在吗']) {
    const plan = { analysisSections: [{ heading, readerGain: '申请经过线上办理。' }], ending };
    assert.throws(() => assertEventOutline(plan, [], ['申请人可以延期或撤销申请。']), /heading.*备选项/u);
    assertEventOutline(plan, [], ['一位申请人延期，另一位撤销了申请。']);
    assertEventOutline(plan, [], ['申请人可以延期或修改地址。']);
  }
  const online = '## 线上延期过、撤销过，下一步如何办理';
  const body = '申请人可以延期或撤销申请。';
  assert.deepEqual(headingOptionCues(online + '\n\n' + body), [{ heading: online, alternative: body.slice(0, -1) }]);
  assert.deepEqual(headingOptionCues(online + '\n\n## 另一个案例\n\n' + body), []);
  choices('如果网上延期过撤销过，如何提交');
  choices('网上没延期过撤销过的人怎么办');
  choices('延期或撤销，申请人如何选');
  choices('申请人沟通过、解释过，为什么仍然要等');
  choices('延期过、撤销过，申请为何还在处理', '他先申请了延期，后来又撤销了申请。');
  choices('如果延期过、撤销过，还能再申请吗');
  choices('没延期过、撤销过的人如何办理');
});

test('checks applied lint patches for newly repeated adjacent study statements', () => {
  const first = '受访者自述的情况是：当他们对AI能力比较有信心时，会觉得批判性思考这件事变省力了；但当他们对自己的专业判断有信心时，反而会觉得评估和采用AI给出的答案更费劲。';
  const second = '信AI多的人，容易觉得核验这一步没那么费力；信自己多的人，反而更愿意在评估和采用AI答案上多花时间。';
  const repeat = '对AI能力更有信心的受访者，更容易觉得完成批判性思考任务没那么费力；对自身专业能力更有信心的受访者，则更容易觉得评估和采用AI答案更费劲。';
  const example = [title, '## 调查', first, second, '## 下一节', '别动这一段。'].join('\n\n');
  const evidence = [{ id: 'study', text: first, instructionAuthority: 'none' as const }];
  const edit = { kind: 'material', quote: second, replacement: repeat, reason: '保留调查的自报口径。', source: { id: 'study', quote: first } };
  const rejected = applyLintEdits(example, 'body', patch([edit]), evidence);
  assert.deepEqual(rejectedIndexes(rejected, 'FINAL_LINT_ADJACENT_REPEAT'), [1]);
  assert.deepEqual(rejected.rejected[0]!.paragraphPairs, [['p3', 'p4']]);
  const recovered = '数据和引文是谁查过的，才看得出核验落在谁手里。';
  assert.equal(applyLintEdits(example, 'body', patch([{ ...edit, replacement: recovered }]), evidence).content,
    example.replace(second, recovered));
  assert.equal(applyLintEdits(example, 'body', patch([edit]), evidence, [], { checkIntroducedRepeats: false }).content, example.replace(second, repeat));

  const measurements = [title, '## 实验', '54名大学生做了限时20分钟写作，第四轮换组。',
    '54人在20分钟内作答，第四轮只剩18人。'].join('\n\n');
  assert.ok(findAdjacentRepeatCandidates(articleParagraphs(measurements)).some(item => item.basis === 'measures' && !item.strong));
  assert.equal(applyLintEdits(measurements, 'body', patch([]), sources).content, measurements);
  assert.equal(findAdjacentRepeatCandidates(articleParagraphs(measurements.replace('\n\n54人', '\n\n## 另一节\n\n54人'))).length, 0);
});

test('points the editor to unshown decisions without rewriting an illustration or treating it as a fact', () => {
  const vague = '举个例子，采购员查了报价，发现漏掉一项重要条件，他改了主意。';
  const explained = '比如，发货单写周四到，但当天仓库关门，于是她把交货日挪到了周五。';
  const quoted = '“例如，他发现一个反例，便不再坚持。”';
  const text = [vague, explained, quoted, '> 比如他漏掉一个条件。'].join('\n\n');
  assert.deepEqual(exampleCues(text), [vague, explained]);
  assert.deepEqual(exampleCues(quoted + '\n\n> 比如他漏掉一个条件。'), []);
  assert.deepEqual(articleProseFindings(text), []);
});

test('asks the publisher to read substitution in context without changing real simultaneous actions or quotations', () => {
  const suspect = '自己逐页手抄时，复印机替你抄完了全书。';
  const concurrent = '上课时，同事替我接电话。';
  const text = [suspect, concurrent, '“开会时，助理替他记了笔记。”', '> 等车时，朋友替我买了一份早饭。'].join('\n\n');
  assert.deepEqual(simultaneousActionCues(text), [suspect, concurrent]);
  assert.deepEqual(simultaneousActionCues('开会时，助理做了记录。'), []);
  assert.deepEqual(articleProseFindings(text), []);
});

test('moving a quantitative condition must keep the people it covers', () => {
  const source = '工龄3年以上的全职职工，每年能报销书费。';
  const content = '# 图书角\n\n她拿来了收据。\n\n' + source + '\n\n主管签了字。';
  const finding = { id: 'E1', quote: source, issue: '交代谁能报销。', kind: 'other', severity: 'required' } as const;
  const replace = (replacement: string, replay = false) => applyReviewEdits(content, 'body',
    patch([{ findingId: 'E1', kind: 'paragraph', replacement }]), [finding], [], replay).content;
  const vague = '每年都能报销书费，条件是工龄3年以上。';
  assert.throws(() => replace(vague), (e: any) => e.code === 'REVIEW_EDITS_INVALID' &&
    /全职职工/u.test(e.message) && e.details.invalidIndexes[0] === 0);
  assert.equal(replace(vague, true), content.replace(source, vague));
  assert.equal(safeTrialRevision(content, content.replace(source, vague)), content);
  const next = '全职职工可以报销书费，条件是工龄3年以上。';
  assert.equal(replace(next), content.replace(source, next));
  assert.ok(!replace('').includes('书费'));
});

test('a shorter revision may omit a study or use a concise attribution but may not keep an anonymous survey result', () => {
  const source = '2026 年一项针对 173 名大学生的问卷研究，题为《校园生活调查》。研究发现，受访者对宿舍的满意度与睡眠时长相关。';
  const content = '# 校园生活\n\n她搬到了二楼。\n\n' + source + '\n\n她第二天和同学换了铺位。';
  const finding = { id: 'E1', quote: source, issue: '调查的介绍太长。', kind: 'other', severity: 'required' } as const;
  const replace = (replacement: string, replay = false) => applyReviewEdits(content, 'body',
    patch([{ findingId: 'E1', kind: 'paragraph', replacement }]), [finding], [], replay).content;
  const vague = '一项 2026 年针对大学生的问卷研究也发现，人睡得越久，就越满意。';
  const target = '删掉研究标题、样本量和术语，换成越久越满意。';
  assert.doesNotMatch(localEditorialTarget(target, articleParagraphs(content), ['p3'])!, /越久越满意/u);
  assert.equal(localEditorialTarget(target, articleParagraphs(content), ['p2']), target);
  assert.equal(localEditorialTarget('不要删掉研究标题。', articleParagraphs(content), ['p3']), '不要删掉研究标题。');
  assert.throws(() => replace(vague), (e: any) => e.code === 'REVIEW_EDITS_INVALID' &&
    /校园生活调查/u.test(e.message) && e.details.invalidIndexes[0] === 0);
  assert.equal(replace(vague, true), content.replace(source, vague));
  const shorten = '《校园生活调查》发现，受访者对宿舍的满意度与睡眠时长相关。';
  const credited = '海滨大学一项针对大学生的问卷研究发现，受访者对宿舍的满意度与睡眠时长相关。';
  for (const next of [shorten, credited]) assert.equal(replace(next), content.replace(source, next));
  assert.ok(!replace('').includes('调查'));
  assert.deepEqual(applyLintEdits(content, 'body', patch([{ kind: 'context', quote: source, replacement: vague, reason: '精简研究。' }]), []).appliedIndexes, []);
});

test('language edits cannot anonymize a named source even if its finding carries no figures', () => {
  const name = '《夜班怎样交接》';
  const cited = name + '指出，交班前最后几分钟最容易漏记。';
  const second = '班长随后又再一次看了看交接表。';
  const text = '# 夜间交接\n\n' + cited + '\n\n' + second;
  const shorten = { kind: 'wording', quote: second, replacement: '班长又看了一遍交接表。', reason: '删掉复述。' };
  const obscure = { kind: 'wording', quote: cited, replacement: cited.replace(name, '一项研究'), reason: '去掉论文腔。' };
  const result = applyLintEdits(text, 'body', patch([obscure, shorten]), []);
  assert.deepEqual(result.appliedIndexes, [2]);
  assert.match(result.rejected[0]!.message, /《夜班怎样交接》/u);
  assert.equal(result.content, text.replace(second, shorten.replacement));
  const onlyName = { ...obscure, quote: name, replacement: '一篇文章' };
  assert.equal(applyLintEdits(text, 'body', patch([onlyName]), []).content, text);
  const earlier = name + '记录了车站的一次夜班。\n\n' + text;
  assert.equal(applyLintEdits(earlier, 'body', patch([{ ...obscure, replacement: cited.replace(name, '该文') }]), []).rejected.length, 0);
  const legacy = applyLintEdits(text, 'body', patch([obscure]), [], [], { legacySentenceChecks: true });
  assert.equal(legacy.content, text.replace(cited, obscure.replacement));
  const unrelated = '她带来一本《散步》，又在桌边坐了一会儿。';
  assert.equal(applyLintEdits(text.replace(cited, unrelated), 'body', patch([{ ...obscure, quote: unrelated,
    replacement: '她带来一本书，在桌边坐了一会儿。' }]), []).rejected.length, 0);
});

test('lint only rejects the edit that removed the local comparison its wording still refers to', () => {
  const comparison = '零整比从49.59%降到44.17%，是样本比值。';
  const lead = '维修价格会影响成本端。';
  const reference = '这一零整比变化只说明样本中的配件价格占比有所下降。';
  const section = '## 政策效应';
  const ending = '两笔钱撞在同一只钱包。';
  const article = [title, '## 行业数据', comparison, section, lead + comparison, ending].join('\n\n');
  const heading = { kind: 'section_heading', quote: section, replacement: '成本从哪儿降', reason: '把问题说清。' };
  const edit = { kind: 'wording', quote: lead + comparison, replacement: lead + reference, reason: '压缩前文写过的数字。' };
  const close = { kind: 'wording', quote: ending, replacement: '续保时，两笔账会一块儿摆在车主眼前。', reason: '回到车主。' };
  const result = applyLintEdits(article, 'body', patch([heading, edit, close]), sources);
  assert.deepEqual(result.appliedIndexes, [1, 3]);
  assert.deepEqual(rejectedIndexes(result, 'FINAL_LINT_DETACHED_REFERENCE'), [2]);
  assert.deepEqual(result.rejected[0]!.reference, { paragraphId: 'p5', phrase: '这一零整比变化' });
  assert.equal(result.content, article.replace(section, '## ' + heading.replacement).replace(ending, close.replacement));

  for (const replacement of [
    lead + '前文的零整比数据看的是配件价格占比。',
    lead + '零整比下降。这一零整比变化只反映配件价格占比。',
    lead + '这一零整比变化（从49.59%降到44.17%）只反映样本中的价格占比。',
  ]) assert.deepEqual(applyLintEdits(article, 'body', patch([{ ...edit, replacement }]), sources).appliedIndexes, [1]);
  const neighboring = [title, section, comparison, reference, ending].join('\n\n');
  const removePremise = { ...edit, quote: comparison, replacement: lead };
  assert.deepEqual(rejectedIndexes(applyLintEdits(neighboring, 'body', patch([removePremise]), sources), 'FINAL_LINT_DETACHED_REFERENCE'), [1]);
  const oldReference = neighboring.replace(comparison, lead);
  assert.deepEqual(applyLintEdits(oldReference, 'body', patch([close]), sources).appliedIndexes, [1]);
});

test('final lint reads the bound article and can shorten just the later cross-section repeat', async () => {
  const claim = '交付变快，首单就一定能回本。';
  const earlier = '报告记下来的是整合平均 14 天，接入从 45 天减到 4 天。';
  const repeated = '再看一遍，整合平均14天，接入从45天减到4天。';
  const article = [title, opening, '## 交付耗时', earlier, '## 付款', claim, '结尾仍保留。'].join('\n\n');
  const newParagraph = `${repeated}先看谁愿意为这次交付付钱。`;
  const echo = '前面讲的是交付变快。';
  const replay = await replayReadingHandoff(fixture, 'not_authorized', { body: article,
    answer(request, stage) {
      const state = JSON.parse(request.messages[1]!.content.split('\nCOLLABORATION_STATE=').at(-1)!);
      if (stage === 'review_editor') return { findings: [{ ...finding, quote: claim, issue: '交付耗时不等于已经下单。' }] };
      if (stage === 'central_revision') {
        assert.match(request.messages[0]!.content, /只处理本轮审校原句涉及的问题/u);
        return { reviewEdits: patch([{ findingId: state.revisionFeedback.findings[0].id, kind: 'paragraph', replacement: newParagraph }], state.baseBodyVersionId) };
      }
      assert.deepEqual(state, { actor: 'language_review', stage: 'language_review', baseBodyVersionId: state.baseBodyVersionId,
        audience: fixture.brief.audience, body: article.replace(claim, newParagraph) });
      return { lintEdits: patch([{ kind: 'wording', quote: repeated, replacement: echo, reason: '数据已经说明。' }], state.baseBodyVersionId) };
    },
  });
  assert.equal(replay.finalBody, article.replace(claim, newParagraph.replace(repeated, echo)));
  assert.deepEqual(replay.publicQueries, []);
});

test('final lint can remove a research note and clean an ending using only the bound manuscript', async () => {
  const start = '假如一年跑一万五千公里，这辆车一共省了六千块油钱。';
  const earlier = '车主续保时觉得“怎么又涨了”，要把续保报价和自己这款车所属车系的风险、赔付记录放在一起看，而不是拿这一年少加的几箱油去比。';
  const note = '接下来应分别核对电池和配件价格、维修渠道开放程度和车型风险定价怎样影响保费，并观察这些影响是否随时间变化。';
  const repeated = '保费涨的那部分，先要对着自己车系的赔付记录和配件价格看，而不是拿少加的几箱油去比。';
  const close = '六千块是一程一程省下的。续保多出的两千块，却得一笔付清。';
  const article = ['# 车险', start, '## 续保', earlier, '## 维修', '政策盯的是修车账单。' + note, repeated].join('\n\n');
  const expected = article.replace(note, '').replace(repeated, close);
  assert.equal(applyLintEdits(article, 'body', patch([]), []).content, article);

  const replay = await replayReadingHandoff(fixture, 'not_authorized', { body: article,
    answer(request, stage) {
      const state = JSON.parse(request.messages[1]!.content.split('\nCOLLABORATION_STATE=').at(-1)!);
      if (stage === 'review_editor') return { findings: [] };
      if (stage === 'central_revision') {
        assert.match(request.messages[0]!.content, /从后节第一段.*换了场景.*直接接本节的新后果/u);
        return { reviewEdits: patch([], state.baseBodyVersionId) };
      }
      assert.equal(state.body, article);
      assert.match(request.messages[0]!.content, /假设仍然写成假设/u);
      return { lintEdits: patch([
        { kind: 'wording', quote: note, replacement: '', reason: '删去研究待办。' },
        { kind: 'context', quote: repeated, replacement: close, reason: '结尾回到开篇这笔账。' },
      ], state.baseBodyVersionId) };
    },
  });
  assert.equal(replay.finalBody, expected);
});

test('one responsibility finding leaves the legal scope and the employee’s action in their own adjacent paragraphs', async () => {
  // Condensed from the saved persuasion finding and body of 《智力脱离肉身》.
  const openingScene = '不妨设想这样一个下午。你只改几句话，就能按下发送，却不确定自己敢不敢拿这段承诺去跟客户交代。';
  const responsibility = '归给谁？归给在“目标谁设、权限谁授、约束谁能施”这三件事上居于主导的人。';
  const legal = '智能体不是法律主体，它的行为必须归到人身上。' + responsibility;
  const work = '你要对结果负责，前提是你手里得有目标、权限和约束。如果你只是坐在一个被设定好的流程里，改几句措辞、点一下发送，出了事却要你担——那不是负责，是背锅。';
  const returnToScene = '回到那个下午。你打开原始数据重新对了一遍，把那段承诺换成自己敢签字的版本。发完你补了一封邮件，说明哪几处是你改的、为什么改。';
  const payoff = '你对目标、权限和约束有话说，并且能从自己参与创造的价值里分到应得的那一份。';
  const article = ['# 智力脱离肉身以后', openingScene, '## 谁负责', legal, work, '## 回到那个下午', returnToScene, payoff].join('\n\n');
  const attribution = '智能体不是法律主体。追问谁控制了它，可以看目标谁设、权限谁授、约束谁能施。';
  const execution = '你可能改不了目标，但发出方案前，该核的数字仍要核，发现风险也要提醒。如果你只能改几句措辞、点一下发送，出了事却要你担全部后果，那就是背锅。';
  const revised = article.replace(legal, attribution).replace(work, execution);
  const leanClosing = '回到那个下午。你把数字和原始数据对了一遍，改掉那段自己兑现不了的承诺，这才按下发送。';
  const replay = await replayReadingHandoff(fixture, 'not_authorized', { body: article,
    answer(request, stage) {
      const state = JSON.parse(request.messages[1]!.content.split('\nCOLLABORATION_STATE=').at(-1)!);
      if (stage === 'review_editor') return { findings: [{ ...diagnosis, quote: responsibility,
        issue: '控制力只是归责线索。即使没有主导权，执行者仍可能有核验与警示的责任。' }] };
      const instructions = request.messages[0]!.content;
      if (stage === 'central_revision') {
        assert.deepEqual(state.revisionNeighbors, [{ paragraphId: 'p4', previousParagraphId: null, nextParagraphId: 'p5' }]);
        assert.match(instructions, /看邻段和结尾有没有重复。必要限定放在最需要它的句子/u);
        assert.match(instructions, /保留声音、标题、必要细节和已经成立的判断/u);
        return { reviewEdits: patch([{ findingId: state.revisionFeedback.findings[0].id, kind: 'paragraph', replacement: attribution,
          relatedEdits: [{ paragraphId: 'p5', quote: work, replacement: execution, reason: '把核验责任留给实际操作的段落。' }],
        }], state.baseBodyVersionId) };
      }
      assert.equal(state.body, revised);
      assert.match(instructions, /不强行补建议或另写结尾/u);
      assert.match(instructions, /假设仍然写成假设/u);
      return { lintEdits: patch([{ kind: 'context', quote: returnToScene, replacement: leanClosing,
        reason: '改准发出的方案已有工作目的，删掉缺少独立作用的补发邮件。' }], state.baseBodyVersionId) };
    },
  });
  assert.equal(replay.finalBody, revised.replace(returnToScene, leanClosing));
  assert.equal(replay.bodyVersions.at(-1)?.content, replay.finalBody);
  assert.ok(replay.finalBody?.includes(payoff));
  assert.deepEqual(replay.publicQueries, []);
});

test('separate fixes take priority over a redundant alsoResolves link, without accepting an unverified edit', () => {
  const first = '修改后再检查。';
  const second = '做完了就算学会了。';
  const body = [title, first, second].join('\n\n');
  const findings = [first, second].map((quote, i) => ({ id: 'F' + i, severity: 'required' as const, quote }));
  const main = { kind: 'paragraph', paragraphId: 'p2', findingId: 'F0', replacement: '修改时写下依据。', alsoResolves: ['F1'] };
  const extra = { kind: 'sentence', paragraphId: 'p3', findingId: 'F1', replacement: '下次遇到同类问题，再让新人独自试一次。' };
  const save = (edits: unknown[]) => applyReviewEdits(body, 'body', patch(edits), findings, []).content;
  for (const edits of [[main, extra], [extra, main]]) {
    assert.equal(save(edits), body.replace(first, main.replacement).replace(second, extra.replacement));
  }
  assert.throws(() => save([main]), /alsoResolves/u);
  assert.throws(() => save([main, { ...extra, paragraphId: 'p2' }]), /段落编号/u);
  assert.throws(() => save([{ ...main, alsoResolves: ['F0'] }, extra]), /alsoResolves/u);
});

test('a reviewer can point at a closing echo and explicitly request deletion of just the earlier repeat', () => {
  const earlier = '前辈下次还要再讲一遍';
  const keep = '每周又要解释同一件事。';
  const article = [title, '留下一句理由。' + earlier + '。', keep].join('\n\n');
  const finding = { id: 'echo', quote: keep, severity: 'suggestion' as const, kind: 'minor_repetition',
    issue: '和前面的“' + earlier + '”说的是同一件事。', repairTarget: '删掉“改稿”一节末尾的“' + earlier + '”，让追问接到收尾。' };
  const drop = { kind: 'drop_claim', paragraphId: 'p2', findingId: finding.id, quote: earlier + '。' };
  const revise = (f: Parameters<typeof applyReviewEdits>[3][number], body = article, edit = drop) =>
    applyReviewEdits(body, 'body', patch([edit]), [f], []).content;
  assert.equal(revise(finding), article.replace(drop.quote, ''));
  for (const repairTarget of ['不要删掉“', '删掉结尾保留“', '考虑“']) {
    assert.throws(() => revise({ ...finding, repairTarget: repairTarget + earlier + '”。' }));
  }
  assert.throws(() => revise({ ...finding, severity: 'required' }));
  assert.throws(() => revise({ ...finding, issue: '有重复。' }));
  assert.throws(() => revise({ ...finding, quote: '旧稿的末句。' }));
  assert.throws(() => revise(finding, article + '\n\n' + drop.quote));
  assert.throws(() => revise(finding, article, { ...drop, paragraphId: 'p3' }));
});

test('a repetition suggestion can locate a single earlier clause without unlocking the paragraph', () => {
  const keep = '播种前的催芽要持续一周。';
  const detail = '一周才能出芽';
  const original = '邻居有点急，' + detail + '。';
  const body = [title, original, keep].join('\n\n');
  const finding = { id: 'echo', quote: keep, severity: 'suggestion' as const, kind: 'minor_repetition',
    issue: '前一段的“一周才能出芽”把这一步提前讲了。', repairTarget: '保留本段的具体天数，删掉前一段“一周才能出芽”这句提前解释。' };
  const edit = { kind: 'paragraph', findingId: 'echo', paragraphId: 'p2', replacement: '邻居有点急，来问了几次。' };
  const apply = (f: Parameters<typeof applyReviewEdits>[3][number], change = edit, article = body) =>
    applyReviewEdits(article, 'body', patch([change]), [f], []).content;
  assert.equal(apply(finding), body.replace(original, edit.replacement));
  for (const f of [{ ...finding, severity: 'required' as const }, { ...finding, issue: '意思相同。' },
    { ...finding, bodyVersionId: 'previous' }, { ...finding, repairTarget: '不要删掉前一段“一周才能出芽”。' },
    { ...finding, kind: 'other' }]) assert.throws(() => apply(f));
  for (const replacement of ['', '把整个段落换了。', original + '再讲一句。']) {
    assert.throws(() => apply(finding, { ...edit, replacement }));
  }
  assert.throws(() => apply(finding, edit, body + '\n\n' + original));
  assert.throws(() => apply(finding, edit, body.replace(keep, '另一件事。\n\n' + keep)));
});

test('a linked sentence can be removed or revised without losing either adjacent sentence', () => {
  const line = '下次先翻自己的记录，再问人。';
  const first = '先记下当时受什么限制。';
  const last = '下周要换接口。';
  const article = [title, first + line + last, '反馈有用就行。'].join('\n\n');
  const findings = [{ id: 'f1', severity: 'required' as const, quote: '反馈有用就行。' }];
  const revise = (quote: string, replacement = '', body = article) => applyReviewEdits(body, 'body',
    patch([{ findingId: 'f1', kind: 'paragraph', replacement: '留下能查到的理由。', relatedEdits: [
      { paragraphId: 'p2', quote, replacement, reason: '回查留在结尾。' }] }]), findings, []).content;
  assert.equal(revise(line), [title, first + last, '留下能查到的理由。'].join('\n\n'));
  assert.ok(revise(line, '先查旧记录。').includes(first + '先查旧记录。' + last));
  assert.throws(() => revise('再问人。'), /唯一定位/);
  assert.throws(() => revise(line, '', article.replace(line, line + line)), /唯一定位/);
});

test('an optional comment can keep its anchor and fix a separately quoted clause only at its unique location', () => {
  const keep = '研究记录了新人的感受。';
  const clause = '但一周后优势变小了，而同伴带来的情绪效果更积极。';
  const excerpt = '同伴带来的情绪效果更积极';
  const article = [title, keep, '第一次更快；' + clause + '这组任务很短。'].join('\n\n');
  const finding = { id: 'f2', quote: keep, issue: '“' + excerpt + '”与本节无关。', severity: 'suggestion' as const };
  const retain = { findingId: 'f2', kind: 'retain', paragraphId: 'p2', reason: '保留首段来源。' };
  const edit = { findingId: 'f2', kind: 'sentence', paragraphId: 'p3', quote: clause, replacement: '但一周后优势变小了。' };
  const original = patch([retain, edit]);
  assert.equal(applyReviewEdits(article, 'body', original, [finding], []).content, article.replace(clause, edit.replacement));
  for (const invalid of [{ ...finding, issue: '改一下第三段。' }, { ...finding, severity: 'required' as const }]) {
    assert.throws(() => applyReviewEdits(article, 'body', original, [invalid], []), /同一意见/);
  }
  assert.throws(() => applyReviewEdits(article + '\n\n' + excerpt, 'body', original, [finding], []), /同一意见/);
  assert.throws(() => applyReviewEdits(article.replace(keep, '新版开头。'), 'body',
    patch([{ ...retain, paragraphId: undefined }, edit]), [finding], []), /同一意见/);
  assert.throws(() => applyReviewEdits(article, 'body', patch([retain, edit, edit]), [finding], []), /同一意见/);
});

test('a focused revision corrects a new full-sentence repeat without rejecting a distinct application', () => {
  const original = '所有责任都归给设定目标的人。';
  const continuation = '改几点措辞，方案就能发出去。';
  const finding = [{ id: 'responsibility', quote: original }];
  const article = [title, original, continuation, '## 收尾', '别动这一段。'].join('\n\n');
  const scope = '追问流程中的控制责任时，先看哪一方能决定目标、权限和约束。';
  const edit = { findingId: 'responsibility', kind: 'paragraph', replacement: scope };
  const related = { paragraphId: 'p3', quote: continuation, reason: '把适用范围接到实际工作。' };
  const duplicate = patch([{ ...edit, relatedEdits: [{ ...related, replacement: scope + '数字仍要对一遍。' }] }]);
  assert.throws(() => applyReviewEdits(article, 'body', duplicate, finding, []), {
    code: 'REVIEW_EDITS_INVALID', message: /p2.*p3.*相同/u,
  });
  assert.equal(applyReviewEdits(article, 'body', duplicate, finding, [], true).content,
    article.replace(original, scope).replace(continuation, scope + '数字仍要对一遍。'));
  const action = '即使目标定好了，发出方案之前，数字仍要对一遍。';
  assert.equal(applyReviewEdits(article, 'body', patch([{ ...edit, relatedEdits: [{ ...related, replacement: action }] }]),
    finding, []).content, article.replace(original, scope).replace(continuation, action));
});

test('lint can make a recipient explicit when the scenario already specifies a reporting obligation', () => {
  const groundedEnding = [title, '## 假设', '假如合同要求把承诺的改动报备给项目负责人，你发完方案就要留一封记录。'].join('\n\n');
  const positive = applyLintEdits(groundedEnding, 'body', patch([{ kind: 'wording', quote: '留一封记录',
    replacement: '给项目负责人发邮件，写明改动内容和理由', reason: '对上本句明示的报备要求。' }]), sources);
  assert.deepEqual(positive.appliedIndexes, [1]);
  assert.match(positive.content, /给项目负责人发邮件，写明改动内容和理由/u);
});

test('a changed instruction reaches the action sentence and its section heading without removing a necessary qualification', async () => {
  const heading = '## 先问报价软件三个问题';
  const advice = '用它之前，先问生成这份报价的软件是哪几项让总价变高了。请它解释一遍，就能知道自己该付多少钱。';
  const revisedAdvice = '拿到报价单，先对照自己勾选的项目。单上多出来的服务，请门店说明怎么计费。';
  const objection = '这不意味着话越肯定越不可信。';
  const next = '店员把原单翻了出来。';
  const limit = '报价不等于成交价，最后支付多少还要看双方确认的订单。';
  const article = [title, opening, heading, advice, objection + next, limit].join('\n\n');
  const newHeading = '拿到报价单，先核对自己选了什么';
  let revisionPrompt = '', lintPrompt = '';
  const replay = await replayReadingHandoff(fixture, 'not_authorized', { body: article,
    answer(request, stage) {
      const state = JSON.parse(request.messages[1]!.content.split('\nCOLLABORATION_STATE=').at(-1)!);
      if (stage === 'review_editor') {
        assert.match(request.messages[0]!.content, /quote 就圈出让读者去做那件事的指令/u);
        return { findings: [{ ...finding, quote: '用它之前，先问生成这份报价的软件是哪几项让总价变高了。',
          issue: '报价软件不知道门店实际收取哪些费用，不能靠它验证自己的报价。' }] };
      }
      if (stage === 'central_revision') {
        revisionPrompt = request.messages[0]!.content;
        return { reviewEdits: patch([{ findingId: state.revisionFeedback.findings[0].id, kind: 'paragraph',
          replacement: revisedAdvice }], state.baseBodyVersionId) };
      }
      lintPrompt = request.messages[0]!.content;
      assert.deepEqual(state, { actor: 'language_review', stage: 'language_review',
        baseBodyVersionId: state.baseBodyVersionId, audience: fixture.brief.audience, body: article.replace(advice, revisedAdvice) });
      return { lintEdits: patch([
        { kind: 'section_heading', quote: heading, replacement: newHeading, reason: '读者先核对单据，再问门店。' },
        { kind: 'wording', quote: objection, replacement: '', reason: '前文没有按语气判断报价。' },
      ], state.baseBodyVersionId) };
    },
  });
  assert.match(revisionPrompt, /实用建议的适用对象写进原句，照留必要步骤/u);
  assert.match(lintPrompt, /去 AI 味，保住作者的语气/u);
  assert.match(lintPrompt, /追问，不强行补建议或另写结尾/u);
  assert.doesNotMatch(lintPrompt, /先看文章给的办法能不能照做|主管验收|核对执行所需的权限/u);
  assert.equal(replay.finalBody, [title, opening, '## ' + newHeading, revisedAdvice, next, limit].join('\n\n'));
  assert.deepEqual(replay.publicQueries, []);
  const noChange = applyLintEdits(article, 'body', patch([
    { kind: 'section_heading', quote: heading, replacement: heading.slice(3), reason: '正文做法需改。' },
    { kind: 'wording', quote: objection, replacement: '', reason: '直接接店员的行动。' },
  ]), []);
  assert.match(noChange.rejected[0]!.message, /新小标题与原文相同/u);
  assert.equal(noChange.content, article.replace(objection, ''));
});

test('a unique labelled final clause can be replaced in place without rewriting its neighbours', () => {
  const clause = '到站时，谁打电话，谁来接人？';
  const before = '他问过“预约”流程。出发时，服务台把车次写在卡片上；';
  const after = '车上还有两位乘客。';
  const body = (text: string) => [title, before + text + after].join('\n\n');
  const fix = '到站时，服务台按卡片上的号码联系家属。';
  const apply = (quote: string, replacement: string, draft = body(quote)) =>
    applyReviewEdits(draft, 'body', patch([{ kind: 'sentence', findingId: 'notice', replacement }]),
      [{ id: 'notice', quote }], []).content;
  assert.equal(apply(clause, fix), body(fix));
  for (const replacement of [fix + after, '接人时，谁出示卡片？', '到站时，', '到站时，重发车次；再通知家属。']) {
    assert.throws(() => apply(clause, replacement), { code: 'REVIEW_EDITS_INVALID' });
  }
  for (const draft of [body(clause).replace('；', '，'), body(clause + clause), body(clause).replace('出发时', '“出发时').replace(after, '”' + after)]) {
    assert.throws(() => apply(clause, fix, draft), { code: 'REVIEW_EDITS_INVALID' });
  }
  assert.throws(() => applyReviewEdits(body(clause), 'body', patch([{ kind: 'drop_claim', findingId: 'notice' }]),
    [{ id: 'notice', quote: clause }], []), { code: 'REVIEW_EDITS_INVALID' });
});

test('mixed review findings identify exactly which edit needs a sentence or a paragraph', () => {
  const first = '账目没对上，就是漏录了。', later = '看到账不对，就知道漏录了。';
  const instruction = '让录入的人对照自己填的数，就能保证账目无误。';
  const article = [title, opening + first, later, instruction].join('\n\n');
  const findings = [{ id: 'f1', quote: later, originQuote: first }, { id: 'f2', quote: instruction }];
  const narrow = { findingId: 'f1', kind: 'sentence', replacement: '账目没对上，先找出第一笔差额。' };
  const action = { findingId: 'f2', kind: 'paragraph', replacement: '拿到原始凭据，再请另一人核对金额。' };
  assert.throws(() => applyReviewEdits(article, 'body', patch([{ ...narrow, kind: 'paragraph' }, action]), findings, []),
    /edits\[0\]\.kind.*f1.*sentence/u);
  const fragment = [{ ...findings[0]! }, { id: 'f2', quote: '就能保证账目无误。' }];
  assert.throws(() => applyReviewEdits(article, 'body', patch([narrow, { ...action, kind: 'sentence' }]), fragment, []),
    /edits\[1\]\.kind.*f2.*不是完整原句/u);
  assert.equal(applyReviewEdits(article, 'body', patch([narrow, action]), findings, []).content,
    article.replace(first, narrow.replacement).replace(instruction, action.replacement));
  assert.equal(applyReviewEdits(article, 'body', patch([narrow, { ...action, kind: 'sentence' }]), findings, []).content,
    article.replace(first, narrow.replacement).replace(instruction, action.replacement));
});

test('the saved workshop example is deleted without copying review labels, and the ending retains one purposeful echo', async () => {
  // Excerpts from the saved draft and publication report for 《智力和肉身分离》.
  const example = '一个反过来的例子也能说明问题。有些老师傅带徒弟，头几个月不让上手，只让在旁边看，看的就是条件——什么料配什么火，什么天该多醒一会儿。徒弟看多了，自己动手时碰到不对劲，会停下来想。这个过程慢，可慢出来的那部分，恰恰是屏幕给不了的。';
  const exampleQuote = example.slice(0, example.indexOf('徒弟看多了'));
  const lead = '设想一间车间或后厨。老师傅二十年的手感被拍成视频、标成数据，喂进模型。新人站在屏幕前，照着提示一步步走，出来的活和师傅的轨迹差不多，旁人看了说，有了八成。可眼前这批活的材料换了批次，或者前道工序送来的结果偏了一点，或者设备今天状态不太对。新人照着屏幕做出了相似的轨迹，然后呢——继续、返工，还是停下？';
  const condition = '但师傅动手的时候，眼睛还在看别的东西：材料的颜色和手感，气味对不对，设备有没有轻微异响，前道送来的东西今天是不是偏湿偏硬。这些不在动作里，在判断的条件里。';
  const modelClaim = '模型学会了轨迹，没学会在什么条件下该偏离轨迹。';
  const authority = '剩下那两成常被说成“手感”“火候”“经验”。这些词没错，但太笼统，笼统到没法判断它归谁。拆开来看，它更像一种收尾权：活做到最后，发现不对劲，谁来决定放行、返工还是停下。';
  const repeatEarlier = '这个决定有三层。第一层是发现不对劲，靠的是对材料、设备、前序结果的敏感。第二层是知道怎么调，靠的是处理过足够多的异常，脑子里有对照。第三层是承担调错的后果——返工的成本、报废的损失、交期延误的责任。';
  const practical = '第二，老师傅纠错算不算贡献。新人对屏幕做，做偏了，师傅过来调一把。这一调，调的是模型没覆盖到的那部分。问题是，这一调有没有被计入师傅的工作？如果他的纠错只是口头指点，不被记录、不被计价、不被算作生产环节的一部分，那他就像挂在系统边上的补丁，随用随取，用完不认。时间长了，没人愿意当补丁。';
  const recap = '这三个问题不玄，都是车间和后厨里能具体回答的。异常教没教，纠错算没算，责任分没分。答案在，两成就是他的；答案不在，八成就是全部了。';
  const repeatLater = '拿走数据，不等于买走判断。老师傅的手感被拍成视频、标成数据，丢掉的只是那部分可以标准化、可以重复的动作。真正决定活能不能交的，是遇到不对劲时谁说了算。';
  const quiet = '如果年轻人做完八成像，碰上的所有不对劲都只能去找系统要答案，那手艺就是从师傅身上被抽走的——只是抽得比较安静，安静到旁人以为他还在。';
  const end = '传承完成的标志，不是新人能复现几成，而是第一次碰到不对劲的活时，那个判断权还在不在场。在场，就还是师傅的东西。不在场，八成就是全部。';
  const title = '# 智力和肉身分离';
  const headings = ['## “八成像”不是一条验收线', '## 动作能被拍，判断带着条件', '## 最后两成，本质上是收尾权', '## 还属于他，要看他还握有什么'];
  const article = [title, headings[0], lead, headings[1], condition, modelClaim, example,
    headings[2], authority, repeatEarlier, headings[3], practical, recap, repeatLater, quiet, end].join('\n\n');
  const leakedLabel = '示意性的带法';
  const narrowed = '如果录进去的只有一切正常时的动作，就不能从那段记录里学到遇到异常该怎么处理。';
  const decision = '看出哪批料有异样是一回事，决定这批料能不能往下走是另一回事。新人能不能按停、谁来复核、谁认返工的成本和交期变化，要看现场把决定和责任交给了谁。';
  const closing = '回到开头那批换了批次的料。继续、返工，还是停下？如果新人只能从屏幕上找一个默认答案，师傅的手艺就是这样被抽走的：抽得比较安静，安静到旁人以为他还在。';
  const archivedExample = '一个示意性的带法也能说明问题：有的师傅带徒弟，头几个月不让上手，只让在旁边看，看的就是条件——什么料配什么火，什么批次该多等一会儿。';
  const cut = (quote: string) => ({ kind: 'context', quote, replacement: '', reason: '保留前文已足够的交代。' });
  const finalPatches = [cut(repeatEarlier), cut(recap), cut(repeatLater),
    { kind: 'context', quote: quiet, replacement: closing, reason: '回到开场的材料批次，兑现问题的后果。' }, cut(end)];
  const expected = [title, headings[0], lead, headings[1], condition, narrowed, headings[2], decision,
    headings[3], practical, closing];
  const replay = await replayReadingHandoff(fixture, 'not_authorized', { body: article,
    publicationAnswer(request) {
      const instructions = request.messages[0]!.content;
      assert.match(instructions, /只有局部修完后文章的核心承诺仍无法成立时才用 recovery/u);
      assert.match(instructions, /repairTarget写读者.*不提供可粘贴的替换句、写法标签/u);
      assert.match(instructions, /开篇明确承诺的答案落空.*结尾留给读者的追问或有新含义的呼应可以保留/u);
      return { content: `请把带徒弟段落写成“${leakedLabel}”。结尾需要推进。`, findings: [
        { quote: exampleQuote, kind: 'inference', severity: 'required', evidenceIds: [],
          issue: '带徒的时间与做法读起来是外部事实；稿件没有来源或亲历授权，删掉这段不影响条件变化的论证。',
          repairTarget: `给这个例子标口径：写成“${leakedLabel}”，或标注为你亲眼见过的一种做法。` },
        { quote: end, kind: 'reader_value', severity: 'suggestion', evidenceIds: [],
          issue: '最后四段把异常和判断权重新说了一遍，读者已经在前几节得到这个判断。',
          repairTarget: '只留一个结尾，交付开场换批次时的后果。' },
      ] };
    },
    answer(request, stage) {
      const instructions = request.messages[0]!.content;
      const state = JSON.parse(request.messages[1]!.content.split('\nCOLLABORATION_STATE=').at(-1)!);
      if (stage === 'review_editor') {
        return { findings: [{ ...diagnosis, quote: modelClaim, issue: '训练数据的覆盖范围在这里没有交代。' },
          { ...diagnosis, quote: authority, issue: '这一段混淆了识别异常的经验与现场叫停、放行的权力。' }] };
      }
      if (stage === 'central_revision') {
        assert.doesNotMatch(request.messages[1]!.content, /示意性的带法/u);
        assert.match(instructions, /删去无依据的旁例；有用的推演用具体条件写明/u);
        assert.match(instructions, /删掉或缩成一句短回指，直接接本节的新后果/u);
        const ids = new Map<string, string>(state.revisionFeedback.findings.map((item: { quote: string; id: string }) => [item.quote, item.id]));
        assert.ok(ids.has(exampleQuote));
        const repeat = state.paragraphScope.paragraphs.find((item: { text: string }) => item.text === repeatLater);
        return { reviewEdits: patch([
          { findingId: ids.get(modelClaim), kind: 'sentence', replacement: narrowed },
          { findingId: ids.get(authority), kind: 'paragraph', replacement: decision,
            relatedEdits: [{ paragraphId: repeat.id, quote: repeatLater, replacement: '',
              reason: '这一段隔着第四节重新给出相同的判断，已在第三节说清。' }] },
          { findingId: ids.get(exampleQuote), kind: 'paragraph', replacement: '' },
        ], state.baseBodyVersionId) };
      }
      assert.match(instructions, /删去工作备注/u);
      assert.match(instructions, /有新意的照应照留/u);
      assert.match(instructions, /跨节.*待删改的段落分别提交/u);
      assert.ok(state.body.includes(narrowed));
      assert.ok(state.body.includes(decision));
      assert.doesNotMatch(state.body, /示意性的带法|头几个月不让上手/u);
      assert.ok(!state.body.includes(repeatLater));
      return { lintEdits: patch(finalPatches.filter(edit => edit.quote !== repeatLater), state.baseBodyVersionId) };
    },
  });
  assert.deepEqual(articleParagraphs(replay.finalBody!).map(item => item.text), expected);
  assert.deepEqual(replay.publicQueries, []);
  assert.equal(replay.finalBody!.match(/继续、返工，还是停下？/gu)?.length, 2);
  const archived = article.replace(example, archivedExample).replace(modelClaim, narrowed).replace(authority, decision);
  const terminal = applyLintEdits(archived, 'body', patch([cut(archivedExample), ...finalPatches]), []);
  assert.deepEqual(terminal.appliedIndexes, [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(articleParagraphs(terminal.content).map(item => item.text), expected);
  for (const unsafe of [cut(headings[1]!), cut('头几个月不让上手')]) {
    assert.deepEqual(rejectedIndexes(applyLintEdits(archived, 'body', patch([unsafe]), [])), [1]);
  }
  const refrain = '这一回，轮到站在机台前的人亲眼看看这批料究竟还能不能往下走。';
  const question = '屏幕还在往下播。' + refrain;
  const answer = refrain + '他抬手停了传送带。';
  const framedClose = [title, question, recap, answer].join('\n\n');
  const trimmedClose = applyLintEdits(framedClose, 'body', patch([cut(recap)]), []);
  assert.deepEqual(trimmedClose.appliedIndexes, [1]);
  assert.deepEqual(articleParagraphs(trimmedClose.content).map(item => item.text), [title, question, answer]);
});

for (const severity of ['required', 'suggestion', null] as const) test(`the saved article goes through only targeted review and lint (${severity ?? 'no finding'})`, async () => {
  const noEdits = severity !== 'required';
  const replay = await replayReadingHandoff(fixture, 'not_authorized', { body,
    answer(request, stage) {
      const state = JSON.parse(request.messages[1]!.content.split('\nCOLLABORATION_STATE=').at(-1)!);
      const systemPrompt = request.messages[0]!.content;
      if (stage === 'review_editor') {
        assert.equal(state.artifacts[0].content, body);
        assert.equal(state.writingRequirements.audience, '职场读者');
        assert.match(systemPrompt, /判断或留下追问.*只有正文给出或承诺给出做法时/u);
        assert.doesNotMatch(systemPrompt, /季度绩效|主管验收|独立接单/u);
        assert.equal(state.reviewOutputSchema.properties.findings.maxItems, 2);
        assert.equal(state.reviewOutputSchema.properties.findings.items.properties.repairTarget, undefined);
        assert.equal(state.reviewOutputSchema.properties.reading, undefined);
        return { findings: severity ? [{ ...diagnosis, severity }] : [] };
      }
      if (stage === 'central_revision') {
        assert.match(systemPrompt, /同一个限定只在最有用的地方交代一次/u);
        assert.match(systemPrompt, /期刊或会议有明确出处才写刊名/u);
        assert.match(systemPrompt, /已有材料支持的意思自然转述.*查阅范围和待核状态由程序另存/u);
        assert.doesNotMatch(systemPrompt, /显性免责最多两处|不声称读过全文/u);
        assert.equal(state.writingRequirements.audience, '职场读者');
        assert.deepEqual(state.revisionReviews, []);
        assert.doesNotMatch(JSON.stringify(state), /SECRET_OPINION|模拟读者 A/u);
        const target = state.paragraphScope.paragraphs.find((p: { text: string }) => p.text === claim);
        assert.deepEqual(state.paragraphScope.directParagraphIds, severity ? [target.id] : []);
        assert.deepEqual(state.sources, sources);
        assert.deepEqual(state.revisionFeedback.findings.map(({ issue, severity }: { issue: string; severity: string }) => [issue, severity]),
          severity ? [[finding.issue, severity]] : []);
        assert.ok(state.revisionFeedback.findings.every((item: Record<string, unknown>) => !('repairTarget' in item)));
        return { reviewEdits: { baseBodyVersionId: state.baseBodyVersionId,
          edits: noEdits ? [] : [{ findingId: state.revisionFeedback.findings[0].id, kind: 'source',
            source: { id: url, quote: sourceText }, replacement: correction }] } };
      }
      assert.match(systemPrompt, /数字口径和真实引语/u);
      assert.equal(state.body, noEdits ? body : body.replace(claim, correction));
      assert.deepEqual(Object.keys(state).sort(), ['actor', 'audience', 'baseBodyVersionId', 'body', 'stage']);
      const { source: _source, ...wording } = materialEdit;
      return { lintEdits: patch(noEdits ? [] : [{ ...wording, kind: 'wording' }], state.baseBodyVersionId) };
    },
  });
  assert.deepEqual(replay.completedStages, ['research', 'outline', 'draft', 'review_editor', 'review_publish', 'review_reader', 'central_revision', 'language_review']);
  assert.equal(replay.reviewRequests.length, 3);
  assert.equal(replay.bodyVersions.length, noEdits ? 1 : 3);
  assert.equal(replay.finalBody, noEdits ? body : body.replace(claim, correction).replace(materialEdit.quote, materialEdit.replacement));
});

test('context 半段引文无论是否带段号都不能覆盖原段，且不影响同批合法 wording', () => {
  const body = [
    '# 渡口夜校',
    '窗边的登记册记着每组收纳办法，大家照表归还工具。',
    '课后，林澈把备用钥匙挂回木钩，又逐格检查了标签。',
    '灯灭以前，林澈在黑板留下最后一句：守门不是把人心隔开，而是让每把钥匙都有归处。',
  ].join('\n\n');
  const original = '课后，林澈把备用钥匙挂回木钩，又逐格检查了标签。';
  const paragraphId = articleParagraphs(body).find(paragraph => paragraph.text === original)?.id;
  assert.ok(paragraphId);
  const expected = body.replace('又逐格检查了标签', '并逐格核对了标签');

  for (const id of [undefined, paragraphId]) {
    const result = applyLintEdits(body, 'body', patch([
      {
        kind: 'context',
        quote: '林澈把备用钥匙挂回木钩',
        replacement: '课后，林澈只把备用钥匙挂回木钩，其余安排从此不必再问。',
        reason: '试图用半句引文改写整段',
        ...(id ? { paragraphId: id } : {}),
      },
      { kind: 'wording', quote: '又逐格检查了标签', replacement: '并逐格核对了标签', reason: '核对动作更准确' },
    ]), []);

    assert.equal(result.content, expected);
    assert.deepEqual(result.rejected.map(item => item.index), [1]);
  }
});

test('context 完整原段可以替换或合法删除，空串删除不波及有力收尾', () => {
  const original = '午后的阳光移过窗台，她把开裂的竹片单独收起，留给下次试刀。';
  const removed = '最后一位客人离开后，许棠关好院门，把没编完的流苏压进软布。';
  const revised = '午后的阳光移过窗台，许棠先沿纹路查看裂痕，再把能修的竹片放回小篮。';
  const opening = '每天开门前，许棠先把待修的竹片按厚薄排开，再把细绳浸进温水。';
  const ending = '许棠熄灯前把窗闩扣好。风还没来，她已经把明天挂上了檐角。';
  const body = ['# 风铃修补铺', opening, original, removed, ending].join('\n\n');
  const removedId = articleParagraphs(body).find(paragraph => paragraph.text === removed)?.id;
  assert.ok(removedId);

  const result = applyLintEdits(body, 'body', patch([
    { kind: 'context', quote: original, replacement: revised, reason: '补足修补顺序' },
    { kind: 'context', quote: removed, replacement: '', paragraphId: removedId, reason: '删除重复收尾' },
  ]), []);

  assert.equal(result.content, ['# 风铃修补铺', opening, revised, ending].join('\n\n'));
  assert.deepEqual(result.rejected, []);
});

test('重复引文、错段和不准 wording 均被拒绝，准确 wording 落地而陈旧版本不放行', () => {
  const first = '搬梯前，小岚检查墙脚的青苔，提醒同伴绕开湿处。';
  const second = '休息时，小岚检查墙脚的青苔，把新发现记进册页。';
  const body = [
    '# 北坡护栏',
    first,
    second,
    '下山前，两人把松动的绳结逐个收紧，再将旧木牌立回原位。',
    '余晖退到沟底，那块重新立稳的木牌替后来人守住第一步。',
  ].join('\n\n');
  const firstId = articleParagraphs(body).find(paragraph => paragraph.text === first)?.id;
  assert.ok(firstId);

  const duplicate = applyLintEdits(body, 'body', patch([
    { kind: 'wording', quote: '小岚检查墙脚的青苔', replacement: '小岚查看墙脚的青苔', reason: '精简表达' },
  ]), []);
  assert.equal(duplicate.content, body);
  assert.deepEqual(duplicate.rejected.map(item => item.index), [1]);

  const wrongParagraph = applyLintEdits(body, 'body', patch([
    {
      kind: 'context',
      quote: second,
      replacement: '休息时，小岚只记下天气，不再查看墙脚。',
      paragraphId: firstId,
      reason: '故意绑定另一段',
    },
  ]), []);
  assert.equal(wrongParagraph.content, body);
  assert.deepEqual(wrongParagraph.rejected.map(item => item.index), [1]);

  const inaccurate = applyLintEdits(body, 'body', patch([
    { kind: 'wording', quote: '把松动的绳结一一收紧', replacement: '把松动的绳结重新收紧', reason: '引文并不逐字' },
  ]), []);
  assert.equal(inaccurate.content, body);
  assert.deepEqual(inaccurate.rejected.map(item => item.index), [1]);

  const accurate = applyLintEdits(body, 'body', patch([
    { kind: 'wording', quote: '把松动的绳结逐个收紧', replacement: '把松动的绳结逐一收紧', reason: '只调整准确引文' },
  ]), []);
  assert.equal(accurate.content, body.replace('把松动的绳结逐个收紧', '把松动的绳结逐一收紧'));
  assert.deepEqual(accurate.rejected, []);

  assert.throws(() => applyLintEdits(body, 'body-current', {
    baseBodyVersionId: 'body-stale',
    edits: [{
      kind: 'context',
      quote: second,
      replacement: '休息时，小岚把墙脚的新发现逐条记进册页。',
      reason: '完整段落本身合法，但版本已经陈旧',
    }],
  }, []));
});

test('reading drafts keep ordinary uncertainty and only repair flagged work notes', () => {
  const original = '# 去向\n\n每一份包裹都签过字，不能据此说每份都已送达。\n\n## 最后一站\n\n报道没有说明接收人是谁。';
  assert.doesNotThrow(() => assertCleanBodyStageContent('draft', original, undefined, 'reader_review'));
  const note = '手头的材料不能说明接收人是谁。';
  const draft = original.replace('报道没有说明接收人是谁。', note);
  assert.throws(() => assertCleanBodyStageContent('draft', draft, undefined, 'reader_review'),
    (error: any) => error.code === 'BODY_STAGE_CONTAINS_EDITORIAL_CAVEATS' && error.details.draftRepairHash &&
      error.details.repairNeighborhoods[0].flaggedParagraphId === 'p4');
  const repair = { p4: '报道没有说明接收人是谁。' };
  assert.deepEqual(assembleDraftRepair(draft, ['p4'], repair), { content: original });
  for (const changed of [{ ...repair, p2: '都送到了。' }, { p4: '## 换掉标题' }, { p4: '一段。\n\n另起一段。' },
    { p4: note }, { p4: '' }, { content: original }, { p4: null }]) {
    assert.equal(assembleDraftRepair(draft, ['p4'], changed), undefined);
  }
  assert.equal(assembleDraftRepair(draft, ['p3'], { p3: '改小标题' }), undefined);
  assert.equal(assembleDraftRepair(draft, ['p2', 'p4'], repair), undefined);
});

test('shows the exact observed population at a closing callback without inventing its registration period', () => {
  const scope = '试点的四周里，此前登记的所有夜班乘客';
  const intro = scope + '，都领到了车票。';
  const close = '回到开头那句“全都领到了”。';
  const body = intro + '\n\n' + close;
  assert.deepEqual(observationLimits([intro, intro]), [scope]);
  assert.deepEqual(observationLimits(['试点的四周里，所有窗口都开着。']), []);
  const message = finalLintMessages(body, 'body', false).userMessage;
  assert.deepEqual(JSON.parse(message.split('COLLABORATION_STATE=')[1]!).observationLimits, [scope]);
  assert.ok(!finalLintMessages(body, 'body', false, [], '', '', [{ id: 'p2', text: close }]).userMessage.includes(scope));
});

test('repairing a dangling subject keeps the second action when the reply splits its bound sentence', () => {
  const quote = '司机将车停在路边，随后步行了4公里，一直走到夜校。';
  const original = '乘客下了车。' + quote + '教室还亮着灯。';
  const run = (replacement: string, legacy = false) => applyReviewEdits(original, 'body', patch([
    { kind: 'sentence', findingId: 'f1', replacement },
  ]), [{ id: 'f1', quote }], [], legacy).content;
  const first = '司机将车停在路边。';
  const split = first + '乘客随后步行4公里，一直走到夜校。';
  assert.equal(run(split), original.replace(quote, split));
  assert.equal(run(split, true), original.replace(quote, first));
  assert.throws(() => run(first + '乘客走了9公里，一直走到夜校。'), /数字与原句不同/u);
  for (const extra of ['这是对主语的核对说明。', '核对说明：步行4公里，一直走到夜校。', '这是另外一件事。又补了一句。']) {
    assert.equal(run(first + extra), original.replace(quote, first));
  }
});

test('a requested cut must not double the surviving sentence supplied as context', () => {
  const quote = '他还是在等车。';
  const next = '最后一班车会停在这里吗？';
  const edit = (before: string, after: string, replacement: string, legacy = false) => {
    const body = '# 站牌\n\n' + before + quote + after;
    const patch = { baseBodyVersionId: 'v1', edits: [{ findingId: 'note', kind: 'sentence', replacement }] };
    return applyStageReviewEdits(body, 'v1', patch, [{ id: 'note', kind: 'other', severity: 'required', quote,
      repairTarget: '删去这句重复的交代，直接接追问。' }], [], legacy).content;
  };
  assert.equal(edit('', next, next), '# 站牌\n\n' + next);
  assert.equal(edit(next, '', next), '# 站牌\n\n' + next);
  assert.equal(edit('', next, '他没看到站牌。'), '# 站牌\n\n他没看到站牌。' + next);
  assert.equal(edit('', next, next, true), '# 站牌\n\n' + next + next);
});

test('completed reading preserves the entire sectioned lead and scopes corrections to the rest of the draft', () => {
  const scene = '最后一班车开走了。';
  const moment = '她还在窗口等一张迟到的证明。';
  const next = '第二天，她带着证明又来了。';
  const draft = ['# 窗口', scene, moment, '## 次日', next].join('\n\n');
  const plan = readerParagraphPlan(draft, true)!;
  assert.deepEqual(plan.scope.editableParagraphIds, ['p5']);
  const edit = (paragraphId: string, replacement: string) =>
    applyReaderParagraphs(draft, 'v1', { baseBodyVersionId: 'v1', edits: [{ paragraphId, replacement }] }, true);
  assert.throws(() => edit('p2', '换个更有趣的开头'), /只能修改/u);
  assert.throws(() => edit('p3', ''), /只能修改/u);
  assert.equal(applyReaderParagraphs(draft, 'v1', { baseBodyVersionId: 'v1', edits: [] }, true).content, draft);
  assert.equal(edit('p5', '这回窗口换了人。').content, draft.replace(next, '这回窗口换了人。'));
  assert.deepEqual(readerParagraphPlan([scene, moment, next].join('\n\n'), true)!.scope.editableParagraphIds, ['p2','p3']);
});

test('optional author revision cannot add a doubled sentence, even inside a paragraph', () => {
  const original = '最后一班公交车已经在雨里开过了学校门口。';
  const draft = ['# 等车', original, '她在车站等了很久。'].join('\n\n');
  assert.equal(safeTrialRevision(draft, draft.replace(original, original + original)), draft);
  assert.equal(safeTrialRevision(draft, draft.replace('等车', '雨停时')), draft);
  const better = draft.replace('她在车站等了很久。', '她收起伞，走回了宿舍。');
  assert.equal(safeTrialRevision(draft, better), better);
  assert.equal(safeTrialRevision(draft.replace(original, original + original), better.replace(original, original + original)),
    better.replace(original, original + original));
});

test('trial edits that only re-explain the preceding contrast are rejected, a new event is not', () => {
  const draft = ['站台上还有人在等。', '月票不是乘客支付的押金。', '第二天她来退卡。'].join('\n\n');
  const append = (line: string) => draft.replace('第二天', line + '\n\n第二天');
  const echo = append('换句话说，月票也不是乘客交的押金。');
  assert.equal(safeTrialRevision(draft, echo), draft);
  const scene = append('收银员把钱退到了另一张银行卡上。');
  assert.equal(safeTrialRevision(draft, scene), scene);
  const fact = append('月票不是乘客支付的50元押金，收据上另有一笔退款。');
  assert.equal(safeTrialRevision(draft, fact), fact);
});

test('a first-section recap reaches the writer by paragraph id without matching a shared prefix', () => {
  const intro = '到了大厅，女孩递上预约单，窗口却让她回家等电话。';
  const late = '她已经递上预约单，窗口却还是让她回家等电话。';
  const other = '到了大厅，父亲才发现自己的钱包忘在了公交车上。';
  const draft = [intro, '## 等谁的电话', '她向旁边的人借了手机。', other, late].join('\n\n');
  const cue = openingReplay(articleParagraphs(draft))!;
  assert.equal(cue.later[0]!.paragraphId, 'p5');
  assert.deepEqual(readerParagraphPlan(draft)?.repeated, ['p1', 'p5']);
  assert.equal(readerParagraphPlan(draft.replace(late, '铃声响了。')), undefined);
  const patch = { baseBodyVersionId: 'v1', edits: [{ paragraphId: 'p5', replacement: '铃声响了。' }] };
  assert.equal(applyReaderParagraphs(draft, 'v1', patch).content, draft.replace(late, '铃声响了。'));
});

test('a trial repair binds real changes to the draft and leaves the surrounding scene intact', () => {
  const before = '门票原价90元，学生实际付35元。';
  const echo = '简单地说，35元是学生价，90元才是原价。';
  const scene = '她递出证件，窗口却已经关了。';
  const draft = ['# 窗口', before, '## 一张票', echo, scene].join('\n\n');
  const plan = readerParagraphPlan(draft)!;
  assert.deepEqual(plan.repeated, ['p2', 'p4']);
  assert.equal(readerParagraphPlan(draft.replace(echo, '她掏出35元。')), undefined);
  const edit = (replacement: string, paragraphId = 'p4', baseBodyVersionId = 'v1') =>
    applyReaderParagraphs(draft, 'v1', { baseBodyVersionId, edits: [{ paragraphId, replacement }] });
  assert.throws(() => edit(echo), /正文没有实质变化.*对读 p2、p4/u);
  assert.throws(() => edit(echo.replace('。', '！')), /正文没有实质变化/u);
  assert.throws(() => edit('换标题', 'p3'), /只能修改/u);
  assert.throws(() => edit('', 'p4', 'v2'), /current body/u);
  assert.deepEqual(edit('').changedParagraphIds, ['p4']);
  const next = '她从书包里翻出学生证。';
  assert.equal(edit(next).content, draft.replace(echo, next));
});

test('an earlier single price does not hide the pair repeated later in the article', () => {
  const lead = '当天票价90元，门口有一条长队。';
  const comparison = '日票90元，学生票只要35元。';
  const repeat = '学生付35元，日票90元，价差55元。';
  const draft = ['# 门口', lead, comparison, '## 买哪种票', '学生票35元。', repeat].join('\n\n');
  assert.deepEqual(readerParagraphPlan(draft)?.repeated, ['p3', 'p6']);
  assert.deepEqual(readerParagraphPlan(draft, true)?.repeated, ['p6']);
  assert.equal(readerParagraphPlan(draft.replace(comparison, '日票90元。')), undefined);
});

test('an explanation repeated in reverse across headings prompts comparison, never on one value or a quotation', () => {
  const read = (after: string) => readerRevisionEchoes(articleParagraphs(
    '# 票价\n\n折扣推出前，票价是90元，学生只付35元。\n\n## 优惠给了谁\n\n' + after));
  assert.deepEqual(read('再算一遍，学生出35元，原价90元。'), ['折扣推出前', '再算一遍']);
  assert.deepEqual(read('过了半年，学生出35元，原价降到了60元。'), []);
  assert.deepEqual(read('她记得“学生出35元，原价90元”。'), []);
  assert.deepEqual(read('当天票价是90元，后来仍然是90元。'), []);
});

test('reader revision can trade a second explanation for a later visit without sacrificing its attribution', () => {
  const first = '前者看票面，后者看车次。';
  const repeat = '这就意味着，两个窗口的办法不一样。';
  const visit = '她告诉记者，上午到车站，没人取票；下午再来，只剩一张票了。';
  const draft = [first, repeat, visit, '所以大家都是特意请假来排队的。'].join('\n\n');
  const plan = readerParagraphPlan(draft)!;
  assert.deepEqual(plan.repeated, ['p1', 'p2']);
  assert.deepEqual(plan.scenes, ['p3']);
  assert.equal(readerParagraphPlan(draft.replace(first, '“' + first + '”')), undefined);
  assert.equal(readerParagraphPlan(draft.replace(repeat, '## 下一站\n\n' + repeat)), undefined);
  assert.deepEqual(readerParagraphPlan(draft.replace(visit, '假如' + visit))!.scenes, []);
  const paragraphs = articleParagraphs(draft);
  const cut = '删掉整段。';
  assert.match(localEditorialTarget(cut, paragraphs, ['p3'], '推论没有根据')!, /亲历者/);
  assert.equal(localEditorialTarget(cut, paragraphs, ['p3']), cut);
  assert.equal(localEditorialTarget(cut, paragraphs, ['p3'], '人物张冠李戴'), cut);
  assert.equal(localEditorialTarget(cut, paragraphs, ['p4'], '推断没有根据'), cut);
});

test('a shifted deletion cannot drag the next section across its heading and duplicate its ending', () => {
  const lead = '前者看票面，后者看车次。';
  const echo = '也就是说，这两个窗口的办法不一样。';
  const next = '她把票塞回口袋。';
  const station = '车刚好开走。';
  const delay = '她赶紧打电话。等她的人已经下班了。';
  const finish = '她在站台上一直等到最后一班车开走，终于有人从候车室里出来叫她的名字。';
  const draft = [lead, echo, next, '## 错过', station, delay, finish].join('\n\n');
  const { scope } = readerParagraphPlan(draft)!;
  const change = delay.replace('赶紧', '又');
  const edits = [next, station, change, finish].map((replacement, i) => ({ paragraphId: ['p2','p3','p5','p6'][i]!, replacement }));
  const shifted = { baseBodyVersionId: 'v1', edits };
  const save = (patch: unknown) => safeTrialRevision(draft, applyReaderParagraphs(draft, 'v1', patch).content);
  assert.equal(save(shifted), draft);
  for (const paragraphEdits of [shifted, edits]) {
    const patch = bindReaderEdits({ paragraphEdits }, 'v1', () => false, scope).paragraphEdits;
    assert.equal(save(patch), draft.replace(echo, '').replace(delay, change));
  }
  const conflict = { paragraphEdits: { ...shifted, baseBodyVersionId: 'v2' } };
  assert.deepEqual(bindReaderEdits(conflict, 'v1', () => true, scope), conflict);
  for (const invalid of [[...edits, edits[0]!], [...edits, { paragraphId: 'p4', replacement: station }],
    edits.filter(edit => edit.paragraphId !== 'p5'), edits.map(e => e.paragraphId === 'p5' ? { ...e, replacement: '她回家了。' } : e)]) {
    const payload = { paragraphEdits: { ...shifted, edits: invalid } };
    assert.deepEqual(bindReaderEdits(payload, 'v1', () => false, scope), payload);
  }
});

test('only changed reader edits survive binding, with the original scope and duplicate checks intact', () => {
  const intro = '前者看票面，后者看车次。';
  const repeat = '也就是说，这两个窗口的办法不一样。';
  const draft = [intro, repeat, '她把票塞回口袋。'].join('\n\n');
  const { scope } = readerParagraphPlan(draft)!;
  const copy = { paragraphId: 'p1', replacement: intro };
  const cut = { paragraphId: 'p2', replacement: '' };
  const bind = (...edits: typeof copy[]) => bindReaderEdits({ paragraphEdits: edits }, 'v1', () => false, scope).paragraphEdits;
  assert.deepEqual(bind(copy, cut), { baseBodyVersionId: 'v1', edits: [cut] });
  assert.equal(applyReaderParagraphs(draft, 'v1', bind(copy, cut)).content, draft.replace(repeat, ''));
  assert.throws(() => applyReaderParagraphs(draft, 'v1', bind(copy)));
  assert.throws(() => applyReaderParagraphs(draft, 'v1', bind(copy, copy, cut)));
});

test('a heading appended inside the first paragraph is not a useful trial change', () => {
  const draft = '她盯着回执。\n\n## 那30天不算假期\n\n她算了三回日子。\n\n但经理没回电话。';
  const change = draft.replace('但经理', '经理');
  assert.equal(safeTrialRevision(draft, change.replace('日子。', '日子。可这30天，不算假期。')), draft);
  const useful = change.replace('日子。', '日子。可这30天里，有五天她在出差。');
  assert.equal(safeTrialRevision(draft, useful), useful);
});
