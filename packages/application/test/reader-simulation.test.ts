import assert from 'node:assert/strict';
import { it } from 'node:test';
import { createReaderTextTasks } from '../src/reader-simulation.js';

it('sends each reader only their own identity, an open invitation and the complete article', () => {
  const article = '# 标题\n\n长文的第一段。\n\n最后一段。';
  const batch = createReaderTextTasks({ article });
  assert.deepEqual(batch.tasks.map(task => task.actor), ['review_reader_a', 'review_reader_b', 'review_reader_c']);
  const names = ['陈悦', '周远', '林秋'];
  const readingHabits = [/和自己或同事的处境对得上的细节/u, /只有到站前几分钟/u, /见过的事是不是也这样/u];
  for (const [index, task] of batch.tasks.entries()) {
    assert.deepEqual(task.messages.map(message => message.role), ['system', 'user']);
    assert.equal(task.messages[1]!.content, article);
    const prompt = task.messages[0]!.content;
    assert.match(prompt, new RegExp(`^你叫${names[index]}，\\d+ 岁，.*\\n`, 'u'));
    assert.match(prompt, /想划走就停.*没感觉也可以直说/u);
    assert.match(prompt, /不想往下看、看不明白或不买账/u);
    assert.match(prompt, readingHabits[index]!);
    assert.doesNotMatch(prompt, new RegExp(names.filter((_, i) => i !== index).join('|'), 'u'));
    assert.doesNotMatch(prompt, /READER_|JSON|编辑|问题清单|点开|转发|模板|工具|任务编号/u);
  }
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
  assert.ok(batch.validate('还有些地方想起以前的经历。'.repeat(31)));
  assert.equal(batch.validate('\n 　 \t'), false);
  const rendered = batch.combine([
    { id: 'a', actor: 'review_reader_a', requestId: 'r1', snapshotId: 's1', ok: true, text: brief },
    { id: 'b', actor: 'review_reader_b', requestId: 'r2', snapshotId: 's2', ok: true, text: reflection },
    { id: 'c', actor: 'review_reader_c', requestId: 'r3', snapshotId: 's3', ok: false, code: 'PARALLEL_TASK_TIMEOUT' },
  ]);
  assert.match(rendered, /模拟读者 A · 陈悦（门店运营）\n\n> 看了两眼就划走了。/u);
  assert.match(rendered, /模拟读者 B · 周远（物流调度）\n\n> 68%、24%放在一起，我读了两遍才懂。\n> \n> 最后一句让我想起我爸。\n> ## 我记在备忘录里的话/u);
  assert.match(rendered, /模拟读者 C · 林秋（社区图书馆工作人员） · 反馈未完成[\s\S]*这位读者等待较久/u);
  assert.doesNotMatch(rendered, /为什么点开|哪里想划走|读完感受：|转发或收藏|最记得的一句|PARALLEL_TASK_TIMEOUT/u);
});

it('distinguishes unusable feedback from an absent response without displaying internal codes', () => {
  const batch = createReaderTextTasks({ article: '正文' });
  const text = batch.combine([{ id: 'c', actor: 'review_reader_c', requestId: 'c', snapshotId: 'c', ok: false, code: 'PARALLEL_TEXT_INVALID' }]);
  assert.match(text, /模拟读者 C · 林秋（社区图书馆工作人员） · 反馈未完成[\s\S]*反馈暂时无法使用/u);
  assert.doesNotMatch(text, /PARALLEL_TEXT_INVALID|未自动重试|没有编造/u);
});
