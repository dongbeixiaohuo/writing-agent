import assert from 'node:assert/strict';
import test from 'node:test';
import { withoutGeneratedSourceNote, borrowedVoiceCues, closingActionCues, untracedSpeechCues, narrativePurposeCues, narrativeVoiceCues, storyOrderCues, articleProseFindings, articleSourceFormFindings, studyAttributionIssues, boundStudySources, assertStudyOutline } from '../src/article-prose-lint.js';
import { assertStudyHandoff } from '../src/workflow-tools.js';
import { finalLintMessages } from '../src/focused-review.js';

test('an outside narrator is a cue only for an overlapping first-person account outside quotation', () => {
  const original = '后来我在地铁站门口又转了三圈才走。';
  const cues = (text: string) => borrowedVoiceCues('# 一个周末\n\n' + text, [original]);
  assert.deepEqual(cues('我在地铁站门口又转了三圈。'), [{ wording: '我在地铁站门口又转了三圈', original }]);
  for (const text of ['她说：“我在地铁站门口又转了三圈。”', '我记得她说“在地铁站门口又转了三圈”。',
    '> 我在地铁站门口又转了三圈。', '我在想回家到底意味着什么。', '他在地铁站门口又转了三圈。']) {
    assert.deepEqual(cues(text), []);
  }
});

test('isolates the object of an action in the closing paragraph without treating quoted words as narration', () => {
  const body = '# 借阅记录\n\n旧报纸被搬上车。\n\n';
  assert.deepEqual(closingActionCues(body + '到了下一站。书架是否被借走，还得问管理员。'), ['书架是否被借走']);
  for (const s of ['旧报纸已经移走。', '这是被动选择。', '她问：“书架被借走了吗？”', '这条被子很旧。', '> 书架是否被借走。']) {
    assert.deepEqual(closingActionCues(body + s), []);
  }
});

test('checks a reversed pair of actions or a misplaced day within the same account only', () => {
  const first = '走到门口，我滑了一跤，摔坏了眼镜。';
  const second = '门卫喊：“地上有冰，小心脚下！”';
  const third = '他们借来工具，清理了门前的冰面。';
  const last = '我还想着第二天要不要出门。第二天，我们把工具还了回去。';
  const ref = {evidence_id: 'E042', text: first + second + third + last};
  const reversed = '门卫喊“地上有冰，小心脚下”，他滑了一跤，摔坏了眼镜。';
  const misplaced = '第二天，他们清理了门前的冰面。';
  const cues = storyOrderCues('# 门口\n\n' + reversed + '\n\n' + misplaced, [ref]);
  assert.deepEqual(cues.map(c => [c.evidence_id, c.article]), [['E042', reversed], ['E042', misplaced]]);
  assert.deepEqual(cues[0]?.sourceOrder, [first, second]);
  assert.deepEqual(cues[1]?.sourceOrder, [third, '第二天，我们把工具还了回去。']);
  assert.deepEqual(storyOrderCues('他滑了一跤，摔坏了眼镜，门卫喊“地上有冰，小心脚下”。', [ref]), []);
  assert.deepEqual(storyOrderCues(reversed, [{ ...ref, text: first }, { ...ref, text: second }]), []);
  assert.deepEqual(storyOrderCues(reversed, [{ ...ref, text: first + second + first }]), []);
  assert.deepEqual(storyOrderCues('# ' + reversed, [ref]), []);
});

test('following directions does not by itself establish understanding or a change of mind', () => {
  const check = (line: string) => narrativeVoiceCues('# 第一课\n\n' + line);
  const instruction = '师傅说“先别动”，他听懂了，收回手。';
  const reflection = '她终于明白了这封信的意思。';
  assert.deepEqual(check(instruction + '\n\n' + reflection), [instruction, reflection]);
  for (const line of ['她回忆：“他听懂了。”', '他说自己听懂了。', '我终于明白了。', '如果他明白了，会怎么做？', '她听见了铃声，停下脚步。']) {
    assert.deepEqual(check(line), []);
  }
});

test('a reported action does not itself reveal purpose, including a loaded follow-up question', () => {
  const cues = (paragraph: string) => narrativePurposeCues('# 到站\n\n' + paragraph);
  assert.deepEqual(cues('他专程来了，就为了送一把伞。\n\n我没明白。\n\n为什么非要专门跑一趟？'),
    ['他专程来了，就为了送一把伞。', '为什么非要专门跑一趟？']);
  for (const line of ['他并非特意过来的。', '她说：“我特地问过一声。”', '车站设有专门的窗口。', '比如，他也许只是为了省钱。']) {
    assert.deepEqual(cues(line), []);
  }
});

test('dialogue added around a real event is a cue, never a blanket ban on quoting or translating it', () => {
  const check = (line: string) => untracedSpeechCues('# 周末的电车\n\n' + line, ['司机只问了一次：“您在哪站下车？”']);
  assert.deepEqual(check('她把“下一班还有没有座”问了三遍。'), ['“下一班还有没有座”']);
  assert.deepEqual(check('他回答：“还有两站才到家。”'), ['“还有两站才到家。”']);
  assert.deepEqual(check('“到了请打个电话。”她叮嘱道。'), ['“到了请打个电话。”']);
  assert.deepEqual(check('司机问：“您在哪站下车？”'), []);
  assert.deepEqual(check('比如，乘客可能会问：“票价为什么涨了？”'), []);
  assert.deepEqual(check('她关心“最后一班车何时到”。'), []);
  assert.deepEqual(untracedSpeechCues('他回答：“还有两站才到家。”', ['Two stops from home.', '还有两站才到家']), []);
});

test('a narrator reporting missing material is different from a witness or a report about workplace records', () => {
  const inspect = (text: string) => articleSourceFormFindings('# 夜班\n\n' + text).map(r => r.rule);
  assert.deepEqual(inspect('材料里没有她后来的话。'), ['source_form']);
  assert.deepEqual(inspect('但稿内材料没有交代厂方何时回复。'), ['source_form']);
  assert.deepEqual(inspect('该报道未交代厂方何时回复。'), []);
  assert.deepEqual(inspect('手头材料中没有他们之后的回应。'), ['source_form']);
  assert.deepEqual(inspect('其研究摘录指出，参与者并未作答。'), ['source_form']);
  assert.deepEqual(inspect('记者说：“访谈摘录指出了她当时的困境。”'), []);
  assert.deepEqual(inspect('报销材料里没有她后来的签字。'), []);
  assert.deepEqual(inspect('她说：“材料里没有她后来的话。”'), []);
  assert.deepEqual(inspect('修路的材料里没有石灰。'), []);
});

const review = 'The rate dropped from 28.4% to 22.4% when endoscopists reverted to non-AI procedures. ' +
  'Over 30% of participants reversed their answers.';
const survey = 'The survey covered 173 students. Responses were correlated.';
const moments = [{ sourceUrl: 'https://example.org/r', quote: review.split('. Over')[0]! },
  { sourceUrl: 'https://example.org/r', quote: 'Over 30% of participants reversed their answers.' },
  { sourceUrl: 'https://example.org/s', quote: 'Responses were correlated.' }];
const ledger = JSON.stringify({ claims: [
  { evidence_id: 'E042', source_url: moments[0]!.sourceUrl, source_title: 'A medical review', titleZh: '医学中的能力流失综述', source_quote: review },
  { evidence_id: 'E123', source_url: moments[2]!.sourceUrl, source_title: 'Student survey', source_quote: survey },
] });
const single = '一个熟练的医师，过去靠自己的眼睛。用了几年 AI 辅助后，他重新独立操作，检出率从 28.4% 降到 22.4%。';
const group = '《医学中的能力流失综述》援引一项研究，恢复独立操作时，这些医师的检出率从28.4%降到22.4%。';
const second = '同一篇医学综述还提到一项限时实验，超过 30% 的参与者改了答案。';
const poll = '一项针对大学生的问卷研究，分析了 173 份有效样本。';

test('credits the work that relays a study without a generic material label or an invented medium', () => {
  const text = '《城市的夜晚》这份材料转述了一项调查。另一项被该材料转述的研究，涉及夜班司机。';
  const rewritten = '《城市的夜晚》援引了一项调查。同一篇文章还提到一项针对夜班司机的研究。';
  assert.equal(articleSourceFormFindings(text)[0]?.count, 2);
  for (const safe of [rewritten, '这份材料交给人事部。该材料在低温下不会变形。', '申请材料中提到两次获奖。', '“这份材料转述了一项调查。”他告诉我。']) {
    assert.deepEqual(articleSourceFormFindings(safe), []);
  }
});

test('recognizes an anonymous relay before or after the finding without banning discussion of documents', () => {
  const leak = '一份转述两家大学研究的材料写道，参与者觉得任务更轻松。材料汇总了多项研究，不能把它们当成同一项实验。';
  assert.equal(articleSourceFormFindings(leak)[0]?.count, 2);
  for (const text of ['《通勤观察》转述了一项调查。', '申请材料写道，他参加过两项研究。',
    '这份材料汇总了多项研究，供评审使用。', '他拿到一份转述两家大学研究的材料。']) {
    assert.deepEqual(articleSourceFormFindings(text), []);
  }
});

test('a study in a round-up cannot inherit the adjacent sample and escaped percentages stay bound', () => {
  const found = String.raw`Among drivers, the error rate fell from \(41\%\) to \(26\%\).`;
  const sourceUrl = 'https://example.org/mixed';
  const row = { evidence_id: 'E042', source_quote: 'The survey covered 173 students. ' + found,
    source_title: 'Road safety review', source_url: sourceUrl, use_boundary: '这里转述了多项研究，须分别归属。' };
  const mixed = boundStudySources([{ sourceUrl, quote: found }], JSON.stringify({ claims: [row] }));
  assert.deepEqual(mixed[0]?.figures, ['41%', '26%']);
  assert.deepEqual(mixed[0]?.groupRates, ['41%', '26%']);
  assert.deepEqual(studyAttributionIssues('另一项调查问了173名学生。', mixed), []);
  assert.throws(() => assertStudyHandoff('draft', '一名司机，失误率从41%降到26%。', mixed), /E042.*群体/u);
});

test('flags formulaic hedges even under budget without suppressing the actual condition', () => {
  const one = '这个结果不能直接推广到所有人和所有使用场景，但它指出了一个值得认真对待的方向：有些技能要靠自己练。';
  const two = '这不是说所有新人已经失去了练手机会，而是说，这种风险取决于工作怎样分配。';
  const text = [one, two].join('\n\n');
  assert.deepEqual(articleProseFindings(text), [{ rule: 'padded_qualification', count: 2, examples: [one, two] }]);
  const shortened = one.replace('指出了一个值得认真对待的方向', '指向一个方向');
  const request = finalLintMessages(shortened, 'body', false);
  assert.match(request.systemPrompt, /保留.*条件.*直接/u);
  assert.match(request.userMessage, /padded_qualification/u);
  assert.doesNotMatch(finalLintMessages('实验只测了这一个班。', 'body', false).systemPrompt, /padded_qualification/u);
  assert.deepEqual(articleSourceFormFindings(text), []);
  const padding = '这是对可能趋势的判断，不是所有公司已经发生的事实。';
  const scope = '一部分岗位可能改为远程办公。';
  assert.deepEqual(articleProseFindings(scope + padding), [{ rule: 'padded_qualification', count: 1, examples: [padding] }]);
  assert.deepEqual(articleSourceFormFindings(scope + padding), []);
  assert.deepEqual(articleProseFindings(scope + '“' + padding + '”'), []);
  assert.deepEqual(articleProseFindings('这项研究不能证明因果关系。能否独立处理订单，取决于有没有上岗资格。'), []);
});

test('point out detached scope boilerplate without weakening evidence or blocking delivery', () => {
  const lines = ['这18人代表不了所有员工，却说出了各自的难处。', '这些只是个案，却让人看到另一种选择。',
    '这些数字不能用来独立推算总体人群比例，却能解释为什么店铺关门更早了。',
    '报道给的是方案推出后的能力，尚不能说明已经见效。', '公告描述的是落地后的预期，不是已经见效的结果。', '这是他的经验，不是效果证明。'];
  const body = lines.join('\n\n');
  assert.deepEqual(articleProseFindings(body).find(f => f.rule === 'padded_qualification')?.examples, lines);
  assert.deepEqual(articleSourceFormFindings(body), []);
  const request = finalLintMessages(body, 'body', false);
  assert.match(request.userMessage, /这些只是个案/u);
  for (const sentence of [...lines.map(line => '他说：“' + line + '”'), '这些是个案记录，原件需要封存。', '这些数字不能用来计算单人剂量。',
    '调查只问了在场的员工。', '一张发票代表不了所有人的意见。', '她说的经验来自自己的车间。']) {
    assert.equal(articleProseFindings(sentence).some(f => f.rule === 'padded_qualification'), false);
  }
});

test('a space between a Latin name and a Chinese institutional suffix does not remove the credit', () => {
  const sources = boundStudySources(moments, ledger);
  for (const name of ['Alpha Research 学会', 'Alpha Research学会']) {
    assert.deepEqual(studyAttributionIssues('2026 年，' + name + '刊发的问卷研究分析了 173 份问卷。', sources), []);
  }
  assert.equal(studyAttributionIssues('2026 年，一项问卷研究分析了 173 份问卷。', sources)[0]?.kind, 'credit');
});

test('a clipped study bookmark can recover its own attribution, never a neighbouring study or an ambiguous match', () => {
  const sourceUrl = 'https://example.org/delivery';
  const quote = '自 2025 年初以来，次日送达的比例从 52% 升至 67%';
  const credit = 'River 的一项内部研究显示，';
  const body = '据本地报纸报道，' + credit + quote + '。';
  const bind = (text: string) => boundStudySources([{ sourceUrl, quote }], JSON.stringify({ claims: [{
    evidence_id: 'E042', source_url: sourceUrl, source_quote: text, source_title: '快递时效研究' }] }));
  const sources = bind('报道摘自交通周报。' + credit + quote + '。');
  assert.doesNotThrow(() => assertStudyHandoff('draft', body, sources));
  assert.throws(() => assertStudyHandoff('draft', body.replace('River', 'Metro'), sources), /E042.*出处/u);
  for (const text of [credit + '成绩提高了。' + quote, credit + '其他结果，另一项研究称，' + quote,
    credit + quote + '。另一家机构表示，' + quote]) {
    assert.throws(() => assertStudyHandoff('draft', body, bind(text)), /E042.*出处/u);
  }
});

test('a named employer can identify its own study without reciting a news headline', () => {
  const sourceUrl = 'https://example.org/office';
  for (const company of ['River', '青山物流']) {
    const quote = company + ' 的一项内部研究显示，次日送达的比例从 52% 升至 67%。';
    const text = '据本地报纸报道，' + quote;
    const sources = boundStudySources([{ sourceUrl, quote }], JSON.stringify({ claims: [{
      evidence_id: 'E042', source_url: sourceUrl, source_quote: quote, source_title: '快递时效研究' }] }));
    assert.doesNotThrow(() => assertStudyHandoff('draft', text, sources));
    for (const other of ['该公司', 'Metro', '江北物流']) {
      assert.throws(() => assertStudyHandoff('draft', text.replace(company, other), sources), /E042.*出处/u);
    }
  }
});

test('an imprint in a bound search result is not a journal name', () => {
  const sourceUrl = 'https://example.org/transit';
  const quote = 'The study covered 207 commuters. A survey covered 207 participants.';
  const bind = (header: string) => boundStudySources([{ sourceUrl, quote }], JSON.stringify({ claims: [{
    evidence_id: 'E042', source_url: sourceUrl, source_quote: header + '\n' + quote, source_title: 'Changing Trains',
    titleZh: '通勤者的换乘选择', verification_status: 'search_excerpt' }] }));
  const imprint = 'Publisher: Rail Society';
  const sources = bind(imprint);
  const wrong = '发表在《铁路学会学报》的一项研究分析了207份问卷。';
  const right = '《通勤者的换乘选择》分析了207份问卷。';
  assert.throws(() => assertStudyHandoff('draft', wrong, sources), /E042.*只标了出版机构/u);
  assert.doesNotThrow(() => assertStudyHandoff('draft', right, sources));
  assert.doesNotThrow(() => assertStudyHandoff('draft', wrong, bind(imprint + '\nJournal: Railway Review')));
  assert.doesNotThrow(() => assertStudyHandoff('draft', wrong.replace('207', '399'), sources));
});

test('ties numerical findings to the selected research, keeping the population and the first identifiable source', () => {
  const sources = boundStudySources(moments, ledger);
  assert.deepEqual(sources.map(s => s.evidence_id), ['E042', 'E123']);
  const bad = studyAttributionIssues([single, second, poll].join('\n\n'), sources);
  assert.ok(bad.some(i => i.kind === 'population' && i.evidence_id === 'E042'));
  assert.deepEqual(bad.filter(i => i.kind === 'credit').map(i => i.evidence_id), ['E042', 'E123']);
  assert.equal(bad.find(i => i.kind === 'credit')!.title, '医学中的能力流失综述');
  const good = [group, second, '2026 年，北川大学朴教授团队分析了 173 份大学生问卷。'].join('\n\n');
  assert.deepEqual(studyAttributionIssues(good, sources), []);
  assert.deepEqual(articleSourceFormFindings(good), []);
  const isolated = [group, '## 另一类任务', '限时实验里，超过 30% 的参与者改了答案。'].join('\n\n');
  assert.equal(studyAttributionIssues(isolated, sources)[0]?.kind, 'credit');
  assert.deepEqual(studyAttributionIssues(isolated.replace('限时实验', '这篇综述提到的限时实验'), sources), []);
  assert.deepEqual(studyAttributionIssues('《某刊》介绍了一个实验，检出率从28.4%降到22.4%。', sources), []);
  assert.deepEqual(studyAttributionIssues('北川大学的调查记录了 173 份有效问卷。', sources), []);
  assert.deepEqual(studyAttributionIssues('2026 年，Heudel 等人的医学综述提到，限时实验里超过 30% 的参与者改了答案。', sources), []);
  assert.deepEqual(studyAttributionIssues('Park 团队在 2026 年分析了 173 份有效问卷。', sources), []);
  assert.equal(studyAttributionIssues('2026 年，研究团队分析了 173 份有效问卷。', sources)[0]?.kind, 'credit');
  assert.equal(studyAttributionIssues('这支研究团队在 2026 年分析了 173 份有效问卷。', sources)[0]?.kind, 'credit');
  assert.equal(studyAttributionIssues('一所大学的调查记录了 173 份有效问卷。', sources)[0]?.kind, 'credit');
  assert.deepEqual(studyAttributionIssues('一位研究员介绍了实验。《医学中的能力流失综述》显示，参与者的检出率从28.4%降到22.4%。', sources), []);
  assert.deepEqual(studyAttributionIssues('这次促销从原价的 30% 起算。我卖了 173 份套餐。', sources), []);
  assert.deepEqual(boundStudySources([{ sourceUrl: moments[2]!.sourceUrl, quote: review }], ledger), []);
});

test('with legacy source keys the excerpt and its named source stay bound, and a percentage shared by two sources is ambiguous', () => {
  const rows = JSON.parse(ledger).claims;
  const duplicate = { ...rows[0], source_url: 'https://example.org/other', evidence_id: 'E006', source_quote: moments[1]!.quote };
  const linked = { ...rows[0], source_url: undefined, source_id: 'S042', source_title: undefined, titleZh: undefined };
  const saved = JSON.stringify({ claims: [linked, duplicate],
    sources: [{ source_id: 'S042', source_url: moments[0]!.sourceUrl, source_title: 'Medical review' }] });
  const sources = boundStudySources([...moments, { sourceUrl: duplicate.source_url, quote: duplicate.source_quote }], saved);
  assert.ok(studyAttributionIssues(single, sources).some(i => i.evidence_id === 'E042'));
  assert.deepEqual(studyAttributionIssues('一项实验里，超过30%的参与者暂时停下。', sources), []);
});

test('a new study cannot borrow the preceding result’s credit, even after paragraphs are merged', () => {
  const sources = boundStudySources(moments, ledger);
  for (const separator of ['\n\n', '']) {
    const missing = studyAttributionIssues(group + separator + poll, sources);
    assert.deepEqual(missing.map(issue => issue.evidence_id), ['E123']);
    assert.deepEqual(studyAttributionIssues(group + separator + '东海大学的调查分析了173份大学生问卷。', sources), []);
  }
  const linked = '东海大学的研究者发出调查问卷。\n\n研究团队收回了 173 份有效问卷。';
  assert.deepEqual(studyAttributionIssues(linked, sources), []);
  const reversed = '一项实验中，超过30%的参与者改了答案。北川大学的调查分析了173份问卷。';
  assert.deepEqual(studyAttributionIssues(reversed, sources).map(issue => issue.evidence_id), ['E042']);
});

test('a review reference needs a review earlier in the article, including after an edit to the first credit', () => {
  const first = '一篇讨论医师技能的医学综述记录了这组变化。';
  assert.deepEqual(articleSourceFormFindings(first + '\n\n## 另一种压力\n\n' + second), []);
  for (const before of ['', '他们参加了一项研究。', '## 医学综述\n\n> 另一篇综述也引用了它。']) {
    assert.ok(articleSourceFormFindings(before + '\n\n' + second).some(f => f.examples.includes('同一篇医学综述')));
  }
  assert.deepEqual(articleSourceFormFindings('她问：“同一篇医学综述还讲了什么？”\n\n同一篇文章可以读两遍。'), []);
});

test('checks the outline, draft and assembled revisions against the same bookmarks and allows linked repairs', () => {
  const sources = boundStudySources(moments, ledger);
  assert.throws(() => assertStudyOutline(single, sources), /openingSituation.*E042/u);
  assert.doesNotThrow(() => assertStudyOutline(group, sources));
  const draft = [group, second].join('\n\n');
  const clipped = draft.replace('《医学中的能力流失综述》援引', '');
  assert.throws(() => assertStudyHandoff('draft', clipped, sources), /E042/u);
  for (const stage of ['central_revision', 'language_review', 'review_publish'] as const) {
    assert.throws(() => assertStudyHandoff(stage, clipped, sources, draft), /E042/u);
    assert.throws(() => assertStudyHandoff(stage, second, sources, draft), /综述/u);
    const repaired = second.replace('同一篇医学综述还', '《医学中的能力流失综述》');
    assert.doesNotThrow(() => assertStudyHandoff(stage, repaired, sources, draft));
    assert.doesNotThrow(() => assertStudyHandoff(stage, '这节只讲自己的经历。', sources, draft));
  }
});

test('cutting a late English review credit cannot strand later references or erase the only title', () => {
  const sources = boundStudySources(moments, ledger);
  const late = '《A medical review》记录了上述变化。';
  const before = [single, late, second].join('\n\n');
  assert.deepEqual(articleSourceFormFindings(before), []);
  assert.throws(() => assertStudyHandoff('central_revision',
    before.replace(late, '上述内镜研究只说明这一点。'), sources, before), /同一篇医学综述/u);
  assert.throws(() => assertStudyHandoff('central_revision', single, sources, [single, late].join('\n\n')), /E042/u);
  assert.doesNotThrow(() => assertStudyHandoff('central_revision', [group, second].join('\n\n'), sources, before));
  assert.doesNotThrow(() => assertStudyHandoff('language_review', before + '\n\n时间到了。', sources, before));
});

test('follows an explicit relay to the same named review but never borrows a different source', () => {
  const sources = boundStudySources(moments, ledger);
  const next = '该文还转述了一项限时实验，超过 30% 的参与者改了答案。';
  const gap = '\n\n暂停以后，这些人怎么选择？\n\n## 时间紧，答案会变吗\n\n';
  assert.doesNotThrow(() => assertStudyHandoff('draft', group + gap + next, sources));
  assert.throws(() => assertStudyHandoff('draft', next, sources), /E042/u);
  assert.throws(() => assertStudyHandoff('draft', group + gap + '《另一份通勤调查》讨论过班车。\n\n' + next, sources), /E042/u);
  assert.throws(() => assertStudyHandoff('draft', group + gap + poll.replace('一项', '该文还转述了一项'), sources), /E123/u);
});

test('only trailing generated author notes are removed, including a soft line break before a bold label', () => {
  const article = '# 末班车\n\n车站的人还在等。';
  const note = '本文依据用户提供的访谈撰写。文中姓名均为化名。';
  const marked = '**核对说明：** ' + note;
  for (const tail of ['\n' + marked, '\r\n\r\n' + marked, '\n\n## 核查说明\n\n' + note]) {
    assert.equal(withoutGeneratedSourceNote(article + tail), article);
  }
  for (const tail of ['> ' + marked, '```\n' + marked + '\n```', marked + '\n\n下一站到了。',
    '**核对说明：** 记者查阅了当天的记录。', '## 核查说明\n\n当天未查询到车辆记录。', '资料来源：线路运营方']) {
    const body = article + '\n\n' + tail;
    assert.equal(withoutGeneratedSourceNote(body), body);
  }
  assert.equal(withoutGeneratedSourceNote(marked), marked);
});
