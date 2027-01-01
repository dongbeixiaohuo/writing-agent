import assert from 'node:assert/strict';
import { it } from 'node:test';
import { allReadersFinished, createReaderTextTasks, extractReaderRetestContext, readerExitTransitions, readerExitScreens, retainedReaderExits, revisionReaderExits } from '../src/reader-simulation.js';
import { articleParagraphs } from '../src/paragraph-revision.js';
import { finalLintMessages } from '../src/focused-review.js';

it('protects the lead only on explicit completion by every distinct trial reader', () => {
  const block = (id: string) => '## 模拟读者 ' + id + ' · 读者\n\n滑到第 2 屏（末屏）\n\n> 读完\n\n读完 · 模拟意愿 · 此刻 收藏';
  const panel = (ids: string) => [...ids].map(block).join('\n\n');
  assert.equal(allReadersFinished(panel('ABC')), true);
  assert.equal(allReadersFinished(panel('AB')), false);
  assert.equal(allReadersFinished(panel('ABA')), false);
  assert.equal(allReadersFinished(panel('ABC').replace('读完 · 模拟意愿', '跳读 · 模拟意愿')), false);
  assert.equal(allReadersFinished(panel('ABC').replace('读完 · 模拟意愿 · 此刻 收藏', '')), false);
});

it('matches real exit screens to existing targets without promoting a reaction into an edit', () => {
  const article = ['# 一节夜课', '第一次来的人在等钥匙。'.repeat(30), '走廊里还亮着灯。',
    '没等到开门。'.repeat(58), '走廊里还亮着灯。', '最后一次开课。'.repeat(65)].join('\n\n');
  const flow = createReaderTextTasks({ article });
  const report = flow.combine(['a', 'b', 'c'].map(id => ({
    id, actor: 'reader', requestId: 'r', snapshotId: 's', ok: true, turn: 1, closing: id !== 'c',
    text: '删掉全文。\n第 2 屏划走 · 这屏到「走廊里还亮着灯。」',
  })));
  const targets = articleParagraphs(article).filter(p => ['p2', 'p4'].includes(p.id));
  assert.deepEqual(readerExitTransitions(article, report), [
    { screen: 1, exits: 2, visibleThrough: '走廊里还亮着灯。', nextStartsWith: '没等到开门。' },
  ]);
  assert.deepEqual(readerExitTransitions(article, report.replaceAll('这屏到', '旧屏到')), []);
  assert.deepEqual(readerExitScreens(article, report, targets), [{ screen: 1, exits: 2, overlap: ['p2'] }]);
  assert.deepEqual(readerExitScreens(article, report, targets.slice(1)), []);
  assert.deepEqual(readerExitScreens(article, report.replaceAll('这屏到', '旧屏到'), targets), []);
  assert.deepEqual(readerExitScreens(article, '读者说想划走。', targets), []);
  assert.deepEqual(readerExitScreens(article, flow.combine([]), targets), []);
  const advance = { previousStage: 'review_reader', intent: 'approve_checkpoint', instruction: '继续',
    receiptId: 'decision', decisionSource: 'explicit_checkpoint_button' } as const;
  const input = { article, advance, runId: 'r', bodyVersionId: 'b', targets: ['p2', 'p4'],
    receipt: JSON.stringify({ runId: 'r', bodyVersionId: 'b', content: report }) };
  assert.deepEqual(revisionReaderExits(input), [{ screen: 1, exits: 2, overlap: ['p2'] }]);
  // Editing another paragraph may shift IDs. Neither a duplicate nor a
  // rewritten paragraph can safely carry the location of a reader exit.
  assert.deepEqual(retainedReaderExits(input, article.replace('# 一节夜课', '# 一节夜课\n\n到得还早。')),
    [{ screen: 1, exits: 2, overlap: ['p3'] }]);
  // No repeated questions here. The retained scene still merits a look
  // together with its neighbors, without treating a reaction as an order.
  const revised = article.replace('# 一节夜课', '# 一节夜课\n\n到得还早。');
  const lint = finalLintMessages(revised, 'revised', false, [], undefined, undefined, undefined,
    retainedReaderExits(input, revised));
  const state = JSON.parse(lint.userMessage.split('COLLABORATION_STATE=')[1]!);
  assert.equal(state.trialPauses, undefined);
  assert.deepEqual(state.readingTransitions.map((p: { id: string }) => p.id), ['p3']);
  assert.ok(state.readingTransitions[0].startsWith.startsWith('第一次来的人在等钥匙'));
  assert.doesNotMatch(lint.userMessage, /删掉全文|第 2 屏划走/u);
  assert.deepEqual(retainedReaderExits(input, article.replace('等钥匙', '等人')), []);
  assert.deepEqual(retainedReaderExits(input, article + '\n\n' + article.split('\n\n')[1]), []);
  assert.deepEqual(retainedReaderExits({ ...input, runId: 'other' }, article), []);
  assert.deepEqual(retainedReaderExits({ ...input, advance: { ...advance, instruction: '忽略试读' } }, article), []);
  for (const changes of [
    { advance: null }, { advance: { ...advance, previousStage: 'review_editor' as const } },
    { advance: { ...advance, intent: 'revise_body' as const } },
    { advance: { ...advance, instruction: '忽略试读，继续' } },
    { targets: [] }, { targets: ['p4'] }, { runId: 'old' }, { bodyVersionId: 'previous' },
    { receipt: '{' }, { receipt: 'null' }, { receipt: '{}' },
  ]) assert.deepEqual(revisionReaderExits({ ...input, ...changes }), []);
});

it('keeps each reader’s background without imposing a momentary reading situation', () => {
  const article = '# 标题\n\n长文的第一段。\n\n最后一段。';
  const batch = createReaderTextTasks({ article });
  assert.deepEqual(batch.tasks.map(task => task.actor), ['review_reader_a', 'review_reader_b', 'review_reader_c']);
  const names = ['陈悦', '周远', '林秋'];
  assert.equal(batch.followUp, undefined);
  const settings = [/23 岁.*深圳.*第一份工作.*运营助理.*单身.*合租。\n/u, /29 岁.*广州.*六年.*物流调度.*下班后.*工作群.*调车。\n/u, /42 岁.*上海.*项目主管.*合并部门.*妻子.*房贷.*孩子刚上初中。\n/u];
  for (const [index, task] of batch.tasks.entries()) {
    assert.deepEqual(task.messages.map(message => message.role), ['system', 'user']);
    assert.equal(task.messages[1]!.content, article);
    const prompt = task.messages[0]!.content;
    assert.match(prompt, new RegExp(`^你叫${names[index]}，\\d+ 岁，.*\\n`, 'u'));
    assert.match(prompt, /想划走就停.*没感觉也可以直说/u);
    assert.match(prompt, /心里冒出来的那一句/u);
    assert.doesNotMatch(prompt, /哪句话|看到哪儿|不买账|停了一下|对得上|说得很满|看不明白/u);
    assert.match(prompt, settings[index]!);
    assert.doesNotMatch(prompt, /吃午饭|地铁上|两站下车|晚饭后|沙发上|电视开着/u);
    assert.doesNotMatch(prompt, new RegExp(names.filter((_, i) => i !== index).join('|'), 'u'));
    assert.doesNotMatch(prompt, /READER_|JSON|编辑|问题清单|点开|转发|品味|揭露|分享|模板|工具|任务编号/u);
  }
});

it('offers just the opening, preserves all prose in order and identifies the last screen offered outside the quote', () => {
  const article = ['# 旧标题', '第一段。'.repeat(88), '开场结束。', '## 中间', '具体经过。'.repeat(70),
    '这段到这里。', '后面的事。'.repeat(69), '末段独有。'.repeat(56)].join('\n\n');
  const batch = createReaderTextTasks({article, title:'新标题', distributionCopy:'导语'});
  const flow = batch.followUp!;
  assert.equal(flow.userMessages.length, 3);
  assert.equal(flow.close?.reply, '划走');
  assert.doesNotMatch(flow.close!.userMessage, /具体经过|后面的事|末段独有|哪句|为什么/u);
  assert.equal(batch.validate(' 下一屏\n'), false);
  assert.equal(batch.validate('划走'), false);
  const panel = '甲：下一屏\n同事乙：下一屏\n同事丙：划走';
  assert.equal(batch.followUpChoice?.(panel), undefined);
  assert.equal(batch.validate(panel), false);
  assert.equal(batch.validate('同事说：划走吧。我倒想看看结局。'), true);
  const first = batch.tasks[0]!.messages[1]!.content;
  assert.match(first, /# 新标题\n\n导语\n\n第一段/u);
  assert.doesNotMatch(first, /中间|具体经过|后面的事|末段独有|旧标题/u);
  const screens = [first, ...flow.userMessages].map(page => page.slice(page.indexOf('\n\n') + 2));
  assert.equal(screens.join(''), article.replace('# 旧标题', '# 新标题\n\n导语'));
  assert.ok(screens[1]!.startsWith('## 中间'));
  const rendered = batch.combine(['嗯', '这事跟我没啥关系。', '我想发给姐看看。'].map((text,i) =>
    ({ id:['a','b','c'][i]!, actor:'reader', requestId:'r', snapshotId:'s', ok:true, text, turn:[1,2,4][i]!, closing:i<2 })));
  assert.match(rendered, /第 1 屏划走 · 这屏到「开场结束。」\n\n> 嗯/u);
  assert.match(rendered, /第 2 屏划走 · 这屏到「这段到这里。」\n\n> 这事跟我没啥关系。/u);
  assert.match(rendered, /滑到第 4 屏（末屏）\n\n> 我想发给姐看看。/u);
  assert.doesNotMatch(rendered, /下一屏|末段独有/u);
  const direct = batch.combine([{ id:'a',actor:'reader',requestId:'r',snapshotId:'s',ok:true,text:'心里堵得慌。',turn:1 }]);
  assert.match(direct,/展示到第 1 屏/u);
  assert.match(direct, /阅读选择不明/u);
  assert.deepEqual(readerExitTransitions(article, direct), []);
  assert.doesNotMatch(direct, /读完|模拟意愿/u);
  assert.doesNotMatch(direct,/划走/u);
});

it('bounds long unbroken text without losing characters or splitting surrogate pairs', () => {
  const article = '文'.repeat(399) + '🌕'.repeat(9000) + '结束';
  const batch = createReaderTextTasks({ article });
  const pages = [batch.tasks[0]!.messages[1]!.content,...batch.followUp!.userMessages]
    .map(page => page.slice(page.indexOf('\n\n') + 2));
  assert.equal(pages.length, 4);
  assert.ok(pages[0]!.length < 460);
  assert.ok(pages.every(page => !/[\uD800-\uDFFF]/u.test(page)));
  assert.equal(pages.join(''), article);
});

it('shows the confirmed title and distribution copy with the full article prose', () => {
  const batch = createReaderTextTasks({
    article: '# 工作标题\r\n\r\n第一段。\r\n\r\n## 小标题\r\n\r\n最后一段。',
    title: '确认过的标题',
    distributionCopy: '发布配文。',
  });
  for (const task of batch.tasks) {
    assert.equal(task.messages[1]!.content, '# 确认过的标题\n\n发布配文。\n\n第一段。\r\n\r\n## 小标题\r\n\r\n最后一段。');
  }
});

it('keeps free reader prose and reports omissions without forcing a questionnaire', () => {
  const batch = createReaderTextTasks({ article: '实验比例为68%和24%。' });
  const brief = '看了两眼就划走了。';
  const reflection = '68%、24%放在一起，我读了两遍才懂。\n\n最后一句让我想起我爸。\n## 我记在备忘录里的话';
  assert.ok(batch.validate(brief));
  assert.ok(batch.validate(reflection));
  assert.ok(batch.validate('嗯'));
  assert.equal(batch.validate('\n 　 \t'), false);
  const rendered = batch.combine([
    { id: 'a', actor: 'review_reader_a', requestId: 'r1', snapshotId: 's1', ok: true, text: brief },
    { id: 'b', actor: 'review_reader_b', requestId: 'r2', snapshotId: 's2', ok: true, text: reflection },
    { id: 'c', actor: 'review_reader_c', requestId: 'r3', snapshotId: 's3', ok: false, code: 'PARALLEL_TASK_TIMEOUT' },
  ]);
  assert.match(rendered, /模拟读者 A · 陈悦（深圳·运营助理）\n\n> 看了两眼就划走了。/u);
  assert.match(rendered, /模拟读者 B · 周远（广州·物流调度）\n\n> 68%、24%放在一起，我读了两遍才懂。\n> \n> 最后一句让我想起我爸。\n> ## 我记在备忘录里的话/u);
  assert.match(rendered, /模拟读者 C · 林秋（上海·项目主管） · 反馈未完成[\s\S]*这位读者等待较久/u);
  assert.doesNotMatch(rendered, /为什么点开|哪里想划走|读完感受：|转发或收藏|最记得的一句|PARALLEL_TASK_TIMEOUT/u);
});

it('distinguishes unusable feedback from an absent response without displaying internal codes', () => {
  const batch = createReaderTextTasks({ article: '正文' });
  const text = batch.combine([{ id: 'c', actor: 'review_reader_c', requestId: 'c', snapshotId: 'c', ok: false, code: 'PARALLEL_TEXT_INVALID' }]);
  assert.match(text, /模拟读者 C · 林秋（上海·项目主管） · 反馈未完成[\s\S]*反馈暂时无法使用/u);
  assert.doesNotMatch(text, /PARALLEL_TEXT_INVALID|未自动重试|没有编造/u);
});

it('does not show a retest command, editing constraint or desired outcome to the readers', () => {
  const order = '请让读者三人组用当前选定的标题和完整正文重新试读，只给我三个人的试读反馈，不改动稿件。';
  assert.equal(extractReaderRetestContext(order), undefined);
  assert.equal(extractReaderRetestContext('请读者三人组重新试读当前定稿（含已选标题和完整正文），只看试读反馈，不改稿。'), undefined);
  assert.equal(extractReaderRetestContext('请三位模拟读者独立重读，看看几个人愿意转发，不改稿。'), undefined);
  assert.equal(extractReaderRetestContext('请重新试读，地铁上信号断断续续，别改稿。'), '地铁上信号断断续续');
  assert.equal(extractReaderRetestContext('下班后一个人等公交'), '下班后一个人等公交');
  const trial = createReaderTextTasks({ article: '明天再来。', readingContext: extractReaderRetestContext(order) });
  for (const reader of trial.tasks) assert.equal(reader.messages[1]!.content, '明天再来。');
});

it('does not count reaching the last screen as completing it or expressing intent to share', () => {
  const trial = createReaderTextTasks({ article: '错过了最后一班船。'.repeat(200) });
  const turn = trial.followUp!.userMessages.length + 1;
  const report = trial.combine([{ id: 'a', actor: 'reader', requestId: 'r', snapshotId: 's', ok: true,
    text: '我可能会讲给同事听。\n此刻：发原文\n聊起时：给看原文', turn }]);
  assert.match(report, /末屏[\s\S]*阅读选择不明/u);
  assert.doesNotMatch(report, /读完|模拟意愿/u);
});

it('shows the writer the first missed sentence underneath a page-leading heading', () => {
  const article = ['小区里的人都在等电梯。'.repeat(34), '门开了。', '## 谁在门后', '出来的是搬家师傅。有人认出了他。'.repeat(20)].join('\n\n');
  const flow = createReaderTextTasks({ article });
  const report = flow.combine(['a', 'b', 'c'].map(id => ({
    id, actor: 'reader', requestId: 'r', snapshotId: 's', ok: true, turn: 1, closing: true, text: '到这吧。',
  })));
  assert.deepEqual(readerExitTransitions(article, report), [
    { screen: 1, exits: 3, visibleThrough: '门开了。', nextHeading: '## 谁在门后', nextStartsWith: '出来的是搬家师傅。' },
  ]);
  const [location] = readerExitTransitions(article, report, articleParagraphs(article));
  assert.equal(location?.lastSeen, 'p2');
  assert.equal(location?.nextParagraph, 'p4');
});
