import assert from 'node:assert/strict';
import { it } from 'node:test';
import { createReaderTextTasks, parseReaderReactions, readTrialResponse, retestSummary, type ReaderObservation } from '../src/reader-simulation.js';

it('reports ranges without treating a missing response, a save or a conditional share as a send', () => {
  const observed = (status: ReaderObservation['status'], action: string, conversation: string): ReaderObservation[] =>
    ['a', 'b', 'c'].map(id => ({ id, screen: 2, status, actions: [action], conversation }));
  const all = observed('读完', '收藏', '给看原文');
  const none = observed('划走', '没动作', '自己讲就够');
  const incomplete = observed(null, '发原文', '自己讲就够');
  assert.equal(retestSummary([all]), '');
  const report = retestSummary([all, none, incomplete, [none[0]!]]);
  assert.match(report, /同稿同条件 2 轮，每轮读完 0～3 人，想马上发原文 0 人，聊到时愿给看原文 0～3 人/u);
  assert.match(report, /2 轮选择不全/u);
});

it('uses the exact original screen questions for independent trials and handles tagged sentence punctuation', () => {
  const article = '停一会儿再看。'.repeat(180);
  let seen: ReaderObservation[] = [];
  const independent = createReaderTextTasks({ article, standalone: true, observe: rows => { seen = rows; } });
  const regular = createReaderTextTasks({ article });
  assert.deepEqual(regular.tasks, independent.tasks);
  assert.deepEqual(regular.followUp, independent.followUp);
  const report = independent.combine([
    { id: 'a', actor: 'reader', requestId: 'r', snapshotId: 's', ok: true, turn: 1, closing: true,
      text: '够了。\n此刻：只说给人听。\n聊起时：自己讲就够。' },
    { id: 'b', actor: 'reader', requestId: 'r', snapshotId: 's', ok: true, turn: 1, closing: true,
      text: '她让我发原文。\n此刻：没动作、发原文。\n聊起时：给看原文。' },
  ]);
  assert.match(report, /第 1 屏划走[\s\S]*> 够了。[\s\S]*此刻 只说给人听 · 聊起时 · 自己讲就够/u);
  assert.deepEqual(seen[0]?.actions, ['只说给人听']);
  assert.equal(seen[0]?.status, '划走');
  assert.deepEqual(seen[1]?.actions, []);
});

it('accepts a separate last navigation command without guessing from a thought', () => {
  const batch = createReaderTextTasks({ article: '周日去山里徒步。'.repeat(250) });
  const choose = batch.followUpChoice!;
  assert.equal(choose('倒是他先背锅。下一屏。'), '下一屏');
  assert.equal(choose(' 下一屏 '), '下一屏');
  assert.equal(choose('有点绕\n划走！'), '划走');
  for (const thought of ['下一屏？', '没想划走。', '“下一屏”', '他说：下一屏', '划走。下一屏', '下一屏。划走', '还行。']) {
    assert.equal(choose(thought), undefined);
  }
  assert.equal(createReaderTextTasks({ article: '就一句话。' }).followUpChoice, undefined);
});

it('takes one tap from an ordered list, never credits unseen screens or treats buttons as feedback', () => {
  const batch = createReaderTextTasks({ article: '他在站台又等了一趟。'.repeat(210) });
  const queued = '下一屏\r\n\r\n下一屏\r\n\r\n划走';
  assert.equal(batch.followUpChoice!(queued), '下一屏');
  assert.equal(batch.followUpChoice!('下一屏\n下一屏'), '下一屏');
  assert.equal(batch.followUpChoice!('划走\n下一屏'), undefined);
  assert.equal(batch.followUpChoice!('下一屏\n划走\n下一屏'), undefined);
  assert.equal(batch.followUpChoice!('下一屏\n他说要划走'), undefined);
  assert.equal(batch.validate(queued), false);
  assert.equal(batch.validate('划走\n下一屏'), false);
  assert.equal(batch.validate('看到“划走”我就笑了。'), true);
  assert.equal(batch.validate('读完\n明天再试。\n此刻：没动作\n聊起时：自己讲就够'), true);
});

it('keeps an explicit exit followed by a thought without asking again or inferring a send', () => {
  const batch = createReaderTextTasks({ article: '周日去山里徒步。'.repeat(250) });
  const text = '划走。数字堆太多，来回都是同一个意思，看不动了。';
  assert.equal(batch.followUpChoice!(text), undefined);
  const output = batch.combine([{ id: 'a', actor: batch.tasks[0]!.actor, requestId: 'r', snapshotId: 's', turn: 1, ok: true, text }]);
  assert.match(output, /第 1 屏划走/u);
  assert.match(output, /> 数字堆太多，来回都是同一个意思，看不动了。/u);
  assert.doesNotMatch(output, /模拟意愿/u);
  for (const s of ['划走。下一屏', '划走？再等等', '“划走。”他说', '我没划走。还想看。']) {
    assert.equal(readTrialResponse(s, false, false).status, undefined);
  }
});

it('recognizes a punctuated last-screen status line without counting a question or an aside', () => {
  const reply = '读完。\n下回还会出门吗？\n此刻：没动作\n聊起时：自己讲就够';
  assert.deepEqual(readTrialResponse(reply, true, false), {
    status: '读完', actions: ['没动作'], conversation: '自己讲就够', reaction: '下回还会出门吗？',
  });
  assert.equal(readTrialResponse('中途停下。\n没看明白。', true, false).status, '中途停下');
  for (const s of ['读完？', '没读完。', '读完。才怪。', '“读完。”']) {
    assert.equal(readTrialResponse(s, true, false).status, undefined);
  }
  assert.equal(readTrialResponse(reply, false, false).status, undefined);
});

it('keeps the conditional use of an article distinct from an immediate send, even for early exits', () => {
  assert.deepEqual(readTrialResponse('等下得记住这个。\n此刻：收藏\n聊起时：给看原文', false, true),
    { status: '划走', reaction: '等下得记住这个。', actions: ['收藏'], conversation: '给看原文' });
  assert.deepEqual(readTrialResponse('读完\r\n嗯\r\n此刻: 没动作\r\n聊起时: 给看原文', true, false),
    { status: '读完', reaction: '嗯', actions: ['没动作'], conversation: '给看原文' });
  for (const text of ['聊起时：发原文', '此刻：发原文\n聊起时：不确定',
    '此刻：没动作\n此刻：发原文\n聊起时：给看原文', '聊起时：给看原文\n发原文',
    '只说给人听\n聊起时：不想聊', '此刻：发原文、没动作\n聊起时：说不准']) {
    const parsed = readTrialResponse('读完\n' + text, true, false);
    assert.deepEqual(parsed.actions, []);
    assert.equal(parsed.conversation, undefined);
    assert.equal(parsed.reaction, text);
  }
});

it('reports individual reactions without vote thresholds or carryover to the next screen', () => {
  const batch = createReaderTextTasks({ article: '周日去山里徒步。'.repeat(250) });
  const follow = batch.followUp!;
  for (const task of batch.tasks) assert.doesNotMatch(JSON.stringify(task.messages), /聊起时|给看原文/u);
  for (const screen of follow.userMessages.slice(0, -1)) assert.doesNotMatch(screen, /聊起时|给看原文/u);
  for (const end of [follow.close!.userMessage, follow.userMessages.at(-1)!]) assert.match(end, /此刻：.*\n聊起时：.*给看原文/u);
  for (const count of [0, 1, 2, 3]) {
    const report = batch.combine(batch.tasks.map(({ id, actor }, i) => ({
      id, actor, requestId: 'r', snapshotId: 's', ok: true, turn: 1, closing: true,
      text: '路太远。\n此刻：' + (i < count ? '发原文' : '没动作') + '\n聊起时：给看原文',
    })));
    assert.equal(parseReaderReactions(report).length, 3);
    assert.equal(report.match(/此刻 发原文/gu)?.length ?? 0, count);
    assert.equal(report.match(/聊起时 · 给看原文/gu)?.length, 3);
    assert.doesNotMatch(report, /达标|通过|退回|不合格|转发率|得分/u);
  }
});

it('distinguishes reaching the end, leaving on the last screen and explicitly finishing', () => {
  const article = '去邻村要过两座桥。'.repeat(120) + '直到第二天才有渡船。';
  const batch = createReaderTextTasks({ article });
  const follow = batch.followUp!;
  const last = follow.userMessages.length + 1;
  for (const task of batch.tasks) {
    assert.doesNotMatch(JSON.stringify(task.messages), /渡船|发原文|没动作/u);
  }
  assert.match(follow.userMessages.at(-1)!, /读完.*中途停下[\s\S]+渡船/u);
  assert.match(follow.close!.userMessage, /发原文.*只说给人听.*收藏.*没动作.*没想好/u);
  assert.doesNotMatch(follow.close!.userMessage, /渡船/u);
  const report = batch.combine(['读完\r\n赶不上了。\r\n收藏、发原文',
    '中途停下\n我会跟邻居说。\n只说给人听', '看到这突然想起我爸。'].map((text, i) =>
    ({ id: ['a', 'b', 'c'][i]!, actor: 'reader', requestId: 'r', snapshotId: 's', ok: true, text, turn: last })));
  const [a, b, c] = parseReaderReactions(report);
  assert.match(a!.block, /> 赶不上了。\n\n读完 · 模拟意愿 · 发原文、收藏/u);
  assert.match(b!.block, /末屏[\s\S]+中途停下 · 模拟意愿 · 只说给人听/u);
  assert.doesNotMatch(b!.block, /读完|发原文/u);
  assert.match(c!.block, /末屏[\s\S]+> 看到这突然想起我爸。/u);
  assert.doesNotMatch(c!.block, /读完|模拟意愿/u);
});

it('does not turn uncertainty, casual mentions or conflicting actions into a link share', () => {
  for (const text of ['她说要发原文', '不会发原文', '发原文、没动作', '发原文、没想好', '发原文、只说给人听', '发原文、待定']) {
    const result = readTrialResponse('读完\n' + text, true, false);
    assert.deepEqual(result.actions, []);
    assert.equal(result.reaction, text);
  }
  assert.deepEqual(readTrialResponse('下一回得早点出发。\n没想好', false, true),
    { status: '划走', actions: ['没想好'], reaction: '下一回得早点出发。' });
  assert.deepEqual(readTrialResponse('读完\n发原文', false, false),
    { status: undefined, actions: [], reaction: '读完\n发原文' });
  assert.deepEqual(readTrialResponse('读完\n没感觉。\n没动作', true, false),
    { status: '读完', actions: ['没动作'], reaction: '没感觉。' });
});

it('offers the same terminal choice for a single screen without adding another model turn', () => {
  const batch = createReaderTextTasks({ article: '短文' });
  assert.equal(batch.followUp, undefined);
  for (const task of batch.tasks) {
    assert.match(task.messages[0]!.content, /读完.*中途停下/u);
    assert.equal(task.messages[1]!.content, '短文');
  }
  assert.match(batch.combine([{ id: 'c', actor: 'reader', requestId: 'r', snapshotId: 's',
    ok: true, text: '中途停下\n刚那句没看懂。\n没想好' }]), /中途停下 · 模拟意愿 · 没想好/u);
});
