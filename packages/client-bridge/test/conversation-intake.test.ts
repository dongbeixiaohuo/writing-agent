import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WritingApplicationService } from '../../application/src/index.js';
import { openWorkspaceStorage } from '../../storage/src/index.js';
import type { ModelRequest, ProviderStreamEvent } from '../../runtime/llm/src/index.js';
import { createApplicationBridge } from '../src/application-bridge.js';
import { ImmediateWorkflowProvider } from './helpers/workflow-provider.js';
import { intentFixtureEvents } from '../../application/test/intent-fixture.js';

const proposal = {
  reply: '可以写成关于夜跑的个人观察。建议面向初学者、约 1200 字，不编造经历；你觉得这个方向怎样？',
  summary: '夜跑的个人观察；建议面向初学者、约 1200 字。不编造经历。', questions: [],
  proposal: {
    brief: { topic: '夜跑的个人观察', genre: 'practical_experience', audience: '初学者',
      targetCharacters: 1200, constraints: ['不编造经历'], voice: null, styleReference: null, platform: null, publicationGoal: 'not_applicable' },
    assumptions: ['读者与篇幅为建议值'], sourceQuotes: [],
  },
};

class ConversationalProvider extends ImmediateWorkflowProvider {
  next: Record<string, unknown> = { reply: '可以一起想想。你想从个人感受聊起，还是先找一个观察角度？', summary: '夜跑，角度还未确定', questions: ['你想从个人感受聊起，还是先找一个观察角度？'] };
  readonly requests: ModelRequest[] = [];
  protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
    const intent = intentFixtureEvents(request);
    if (intent) { yield* intent; return; }
    this.requests.push(request);
    if (request.tools?.some(tool => tool.name === 'respond_writing_intake')) {
      if (request.messages.some(message => message.role === 'tool')) {
        yield { type: 'text_delta', delta: '这轮交流已保存。' };
        yield { type: 'completed', finishReason: 'stop' };
        return;
      }
      yield { type: 'tool_call_delta', index: 0, id: `intake-${request.requestId}`, name: 'respond_writing_intake', argumentsDelta: JSON.stringify(this.next) };
      yield { type: 'completed', finishReason: 'tool_calls' };
    } else yield* super.providerStream(request);
  }
}

async function settled(check: () => boolean): Promise<void> {
  const end = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() >= end) throw new Error('condition timed out');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

const model = { model: 'synthetic', providerLabel: 'test', credentialReference: 'TEST_ONLY', parameters: {} };

for (const retry of [true, false]) test(`failed direction choice can be ${retry ? 'retried once without duplicating the author message' : 'superseded by a new choice'}`, async () => {
  const directions = ['为什么要绕远路', '夜班结束后的街道', '谁在陪你跑'];
  const message = '我想写你说的夜班那条。';
  class SelectionProvider extends ConversationalProvider {
    invalid = true;
    attempts = 0;
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      const name = request.tools?.[0]?.name;
      if (name !== 'interpret_author_reply' && name !== 'submit_writing_proposal') {
        yield* super.providerStream(request); return;
      }
      if (name === 'interpret_author_reply') this.attempts++;
      const args = name === 'interpret_author_reply'
        ? { intent: 'propose_direction', selectionIndex: this.invalid ? { id: 2 } : '2', reason: '选了夜班那条' }
        : { brief: proposal.proposal.brief, assumptions: [] };
      yield { type: 'tool_call_delta', index: 0, id: request.requestId, name, argumentsDelta: JSON.stringify(args) };
      yield { type: 'completed', finishReason: 'tool_calls' };
    }
  }
  const provider = new SelectionProvider();
  provider.next = { ...provider.next, ideation: { directions, reactions: [] } };
  const workspacePath = mkdtempSync(join(tmpdir(), 'wa-direction-retry-'));
  const storage = openWorkspaceStorage({ workspacePath });
  const service = new WritingApplicationService({ storage, provider });
  let bridge = createApplicationBridge({ service, model, workspaceId: 'test' });
  try {
    const first = await bridge.startConversation('写夜跑，给几个方向');
    await settled(() => storage.getRun(first.runId)?.status === 'completed');
    await bridge.refresh();
    const { selectedProjectId: pid, selectedSessionId: sid } = bridge.getSnapshot();
    const failed = await bridge.sendMessage(message);
    await settled(() => storage.getRun(failed.runId)?.status === 'failed');
    bridge.dispose();
    bridge = createApplicationBridge({ service, model, workspaceId: 'test' });
    await bridge.selectSession(pid, sid);
    assert.deepEqual(bridge.getSnapshot().recoverableRuns.map(r => [r.runId, r.stopReason]), [[failed.runId, 'INTAKE_SELECTION_INVALID']]);
    const timeline = () => bridge.getSnapshot().timelineBySession[sid]!;
    const alerts = () => timeline().filter(m => m.kind === 'tool' && m.audience === 'conversation' && m.state === 'failure');
    assert.deepEqual(alerts(), []);
    assert.equal(service.getConversationIntake(pid).brief, null);
    const earlier = provider.attempts;
    provider.invalid = false;
    if (retry) await bridge.resumeRun(failed.runId, 'resume');
    else await bridge.sendMessage('就写第３条，开头从一双鞋写起。');
    await settled(() => storage.listRuns(pid).filter(r => r.status === 'completed').length === 2);
    await bridge.refresh();
    const state = service.getConversationIntake(pid);
    assert.equal(state.phase, 'proposal');
    assert.equal(state.brief?.topic, directions[retry ? 1 : 2]);
    assert.deepEqual(state.brief?.constraints, retry ? [] : ['开头从一双鞋写起。']);
    assert.equal(provider.attempts - earlier, retry ? 1 : 0);
    assert.equal(state.sourceTurns.filter(turn => turn.quote === message).length, 1);
    assert.equal(timeline().filter(m => m.kind === 'message' && m.role === 'user' && m.body === message).length, 1);
    assert.deepEqual(alerts(), []);
    assert.equal(bridge.getSnapshot().recoverableRuns.length, 0);
    assert.equal(storage.getRun(failed.runId)?.status, 'failed');
    await assert.rejects(bridge.resumeRun(failed.runId, 'resume'), /RUN_NOT_RECOVERABLE/u);
    assert.equal(storage.listRuns(pid).length, 3);
  } finally { bridge.dispose(); storage.close(); rmSync(workspacePath, { recursive: true, force: true }); }
});

test('missing proposal after a saved selection can resume from that choice after reopening, without replaying intake', async () => {
  const directions = ['绕远的桥', '夜班结束后的街道', '一起跑步的朋友'];
  const text = '就按刚才你说的夜班那条。';
  const issues: string[] = [];
  class MissingProposal extends ConversationalProvider {
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      const tool = request.tools?.[0]?.name;
      if (tool === 'respond_writing_intake') { yield* super.providerStream(request); return; }
      issues.push(tool ?? 'json');
      if (tool === 'interpret_author_reply') {
        yield { type: 'tool_call_delta', index: 0, id: request.requestId, name: tool,
          argumentsDelta: JSON.stringify({ intent: 'propose_direction', selectionIndex: '2', reason: '选了夜班' }) };
      } else if (!tool) {
        const body = issues.length === 3 ? { brief: {}, assumptions: [], confirmation: true }
          : { brief: proposal.proposal.brief, assumptions: [] };
        yield { type: 'text_delta', delta: JSON.stringify(body) };
      }
      yield { type: 'completed', finishReason: tool ? 'tool_calls' : 'stop' };
    }
  }
  const provider = new MissingProposal();
  provider.next = { ...provider.next, ideation: { directions, reactions: [] } };
  const workspacePath = mkdtempSync(join(tmpdir(), 'wa-missing-proposal-'));
  const storage = openWorkspaceStorage({ workspacePath });
  const service = new WritingApplicationService({ storage, provider });
  let bridge = createApplicationBridge({ service, model, workspaceId: 'test' });
  try {
    const first = await bridge.startConversation('给我几个写夜跑的方向');
    await settled(() => storage.getRun(first.runId)?.status === 'completed');
    await bridge.refresh();
    const { selectedProjectId: pid, selectedSessionId: sid } = bridge.getSnapshot();
    const failed = await bridge.sendMessage(text);
    await settled(() => storage.getRun(failed.runId)?.status === 'failed');
    bridge.dispose();
    bridge = createApplicationBridge({ service, model, workspaceId: 'test' });
    await bridge.selectSession(pid, sid);
    assert.deepEqual(issues, ['interpret_author_reply', 'submit_writing_proposal', 'json']);
    assert.equal(service.getConversationIntake(pid).brief, null);
    assert.deepEqual(bridge.getSnapshot().recoverableRuns.map(r => [r.runId, r.stopReason]),
      [[failed.runId, 'INTAKE_PROPOSAL_MISSING']]);
    const visible = () => bridge.getSnapshot().timelineBySession[sid]!.filter(m => m.audience === 'conversation');
    assert.ok(!visible().some(m => m.kind === 'tool' && m.state === 'failure'));
    await bridge.resumeRun(failed.runId, 'resume');
    await settled(() => storage.listRuns(pid).filter(r => r.status === 'completed').length === 2);
    await bridge.refresh();
    assert.deepEqual(issues.slice(3), ['json']);
    const state = service.getConversationIntake(pid);
    assert.equal(state.phase, 'proposal');
    assert.equal(state.brief?.topic, directions[1]);
    assert.equal(state.sourceTurns.length, 2);
    assert.equal(state.sourceTurns.at(-1)?.quote, text);
    const timeline = bridge.getSnapshot().timelineBySession[sid]!;
    assert.equal(timeline.filter(m => m.kind === 'message' && m.role === 'user' && m.body === text).length, 1);
    assert.ok(!visible().some(m => m.kind === 'tool' && m.state === 'failure'));
    assert.equal(bridge.getSnapshot().recoverableRuns.length, 0);
    await assert.rejects(bridge.resumeRun(failed.runId, 'resume'), /RUN_NOT_RECOVERABLE/u);
    assert.equal(storage.listRuns(pid).length, 3);
  } finally { bridge.dispose(); storage.close(); rmSync(workspacePath, { recursive: true, force: true }); }
});

for (const recovery of ['adjust', 'clarify', 'retry'] as const) test(`invalid nested proposal after a change of plan: ${recovery}`, async () => {
  const directions = ['绕远的桥｜谁选择了绕路', '夜班结束后的街道', '一起跑步的朋友'];
  const amendment = '开头那座桥保留，接着写夜班工人为什么要绕远路。';
  const attempts: string[] = [];
  class RevisionProvider extends ConversationalProvider {
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      const name = request.tools?.[0]?.name;
      const input = request.messages[1]!.content;
      if (name === 'respond_writing_intake' && !input.includes(amendment)) {
        yield* super.providerStream(request);
        return;
      }
      const revised = { brief: { ...proposal.proposal.brief, topic: directions[0], constraints: [] }, assumptions: [] };
      attempts.push(name ?? 'json');
      if (!name) {
        const answer = recovery === 'retry' && attempts.length === 4
          ? { confirmation: { proposalVersionId: 'stale' } }
          : recovery === 'clarify' ? { reply: '先聊聊要跟着谁过桥。', summary: '开头还没定', questions: [] } : revised;
        yield { type: 'text_delta', delta: JSON.stringify(answer) };
        yield { type: 'completed', finishReason: 'stop' };
        return;
      }
      const args = name === 'interpret_author_reply' ? { intent: 'revise_direction', reason: '想改开头' }
        : name === 'submit_writing_proposal' ? revised
        : { reply: '调整一下开头。', summary: '调整开头', questions: [], proposal: '非对象', confirmation: '' };
      yield { type: 'tool_call_delta', index: 0, id: request.requestId, name, argumentsDelta: JSON.stringify(args) };
      yield { type: 'completed', finishReason: 'tool_calls' };
    }
  }
  const provider = new RevisionProvider();
  provider.next = { ...provider.next, ideation: { directions, reactions: [] } };
  const workspacePath = mkdtempSync(join(tmpdir(), 'wa-revise-proposal-'));
  const storage = openWorkspaceStorage({ workspacePath });
  const service = new WritingApplicationService({ storage, provider });
  const bridge = createApplicationBridge({ service, model, workspaceId: 'test' });
  try {
    const first = await bridge.startConversation('几个写夜跑的方向');
    await settled(() => storage.getRun(first.runId)?.status === 'completed');
    await bridge.refresh();
    const { selectedProjectId: pid, selectedSessionId: sid } = bridge.getSnapshot();
    const chosen = await bridge.sendMessage('先写第一条');
    await settled(() => storage.getRun(chosen.runId)?.status === 'completed');
    await bridge.refresh();
    const old = service.getConversationIntake(pid).proposalVersionId!;
    assert.ok(old);
    const changed = await bridge.sendMessage(amendment);
    await settled(() => ['completed', 'failed'].includes(storage.getRun(changed.runId)?.status ?? ''));
    await bridge.refresh();
    assert.deepEqual(attempts, ['submit_writing_proposal', 'interpret_author_reply', 'respond_writing_intake', 'json']);
    assert.throws(() => service.confirmConversationBrief(pid, old, 'old-confirm'), { code: 'INTAKE_PROPOSAL_CONFLICT' });
    if (recovery === 'retry') {
      assert.deepEqual(bridge.getSnapshot().recoverableRuns.map(r => r.stopReason), ['INTAKE_REVISION_NOT_SAVED']);
      assert.equal(service.getConversationIntake(pid).proposalVersionId, null);
      assert.equal(bridge.getSnapshot().brief, null);
      await bridge.resumeRun(changed.runId, 'resume');
      await settled(() => storage.listRuns(pid).filter(r => r.status === 'completed').length === 3);
      await bridge.refresh();
      assert.deepEqual(attempts.slice(4), ['json']);
      await assert.rejects(bridge.resumeRun(changed.runId, 'resume'), /RUN_NOT_RECOVERABLE/u);
    }
    const state = service.getConversationIntake(pid);
    assert.equal(state.phase, recovery === 'clarify' ? 'collecting' : 'proposal');
    assert.notEqual(state.proposalVersionId, old);
    if (recovery === 'clarify') {
      assert.equal(state.brief, null);
      assert.equal(state.invalidatedProposalVersionId, old);
      assert.equal(bridge.getSnapshot().brief, null);
    } else {
      assert.equal(state.brief?.topic, directions[0]);
      assert.deepEqual(state.brief?.constraints, [amendment]);
      assert.equal(state.brief?.confirmationStatus, 'tentative');
      assert.equal(bridge.getSnapshot().brief?.versionId, state.proposalVersionId);
    }
    assert.equal(state.sourceTurns.length, 3);
    assert.equal(bridge.getSnapshot().timelineBySession[sid]!.filter(m => m.kind === 'message' && m.role === 'user' && m.body === amendment).length, 1);
    assert.equal(bridge.getSnapshot().recoverableRuns.length, 0);
    assert.equal(storage.inspectProject(pid)!.latestBodyVersionId, null);
  } finally { bridge.dispose(); storage.close(); rmSync(workspacePath, { recursive: true, force: true }); }
});

test('intake shows the public sources once, before the assistant reply, including after reopening', async t => {
  const workspacePath = mkdtempSync(join(tmpdir(), 'wa-intake-sources-'));
  const storage = openWorkspaceStorage({ workspacePath });
  const provider = new ConversationalProvider();
  provider.next = { reply: '报道中提到市民自发前来纪念。', summary: '讨论市民纪念活动', questions: [] };
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ results: [
    { title: '<b>网页上的原始标题</b>', url: 'https://example.org/news(12)', content: '纪念活动现场' },
    { title: '同一条', url: 'https://example.org/news(12)#1', content: '重复' },
    { title: '非法地址', url: 'javascript:alert(1)', content: '无效' },
  ] }));
  const service = new WritingApplicationService({ storage, provider, factSearchConfiguration: () => ({
    parallelEnabled: false, tavilyEnabled: true, authorizationMode: 'enabled_services', getTavilyKey: async () => 'fixture-key',
  }) });
  let bridge = createApplicationBridge({ service, model, workspaceId: 'test' });
  try {
    const run = await bridge.startConversation('写一篇悼念叶青禾的文章');
    await settled(() => storage.getRun(run.runId)?.status === 'completed');
    await bridge.refresh();
    const { selectedSessionId } = bridge.getSnapshot();
    const check = () => {
      const messages = bridge.getSnapshot().timelineBySession[selectedSessionId]!
        .flatMap(item => item.kind === 'message' && item.audience !== 'diagnostic' ? [item] : []);
      assert.equal(messages.length, 3);
      assert.equal(messages[1]!.actorLabel, '资料研究');
      assert.match(messages[1]!.body, /\[example\.org\]\(https:\/\/example\.org\/news%2812%29\)/u);
      assert.doesNotMatch(messages[1]!.body, /javascript|<b>|#1|已核实/u);
      assert.equal(messages[2]!.body, provider.next.reply);
      assert.equal(fetch.mock.callCount(), 1);
    };
    check();
    bridge.dispose();
    bridge = createApplicationBridge({ service: new WritingApplicationService({ storage }), model, workspaceId: 'test' });
    check();
  } finally { bridge.dispose(); storage.close(); rmSync(workspacePath, { recursive: true, force: true }); }
});

test('saved intake questions show under their own reply after reopening the conversation', async () => {
  const url = 'https://mp.weixin.qq.com/s/Cx4glqRTxpIbUv6MiAA-9w';
  const firstReply = '我建议从创作门槛与分发入口的区别切入。\n\n两个问题想先确认一下，见下方。';
  const questions = ['这篇要借原文的议题独立写，还是明确回应原文？', '读者是普通上班族，还是靠内容和设计吃饭的人？'];
  const nextQuestion = '你最想让上班族带走哪个判断？';
  const provider = new ConversationalProvider();
  provider.next = { reply: firstReply, summary: '讨论可独立成文的切口', questions };
  const workspacePath = mkdtempSync(join(tmpdir(), 'wa-intake-visible-questions-'));
  const storage = openWorkspaceStorage({ workspacePath });
  const service = new WritingApplicationService({ storage, provider });
  let bridge = createApplicationBridge({ service, model, workspaceId: 'test' });
  try {
    const first = await bridge.startConversation(url);
    await settled(() => storage.getRun(first.runId)?.status === 'completed');
    await bridge.refresh();
    const { selectedProjectId, selectedSessionId } = bridge.getSnapshot();
    const replies = () => bridge.getSnapshot().timelineBySession[selectedSessionId]!
      .flatMap(item => item.kind === 'message' && item.role === 'assistant' && item.audience !== 'diagnostic' ? [item.body] : []);
    assert.deepEqual(service.getConversationIntake(selectedProjectId).questions, questions);
    assert.deepEqual(replies(), [`${firstReply}\n\n- ${questions[0]}\n- ${questions[1]}`]);

    // The next turn repeats one question in its spoken reply. Render it once
    // and keep the two previous questions attached to the original message.
    await settled(() => bridge.getSnapshot().connection === 'ready');
    provider.next = { reply: nextQuestion, summary: '读者已选普通上班族', questions: [nextQuestion] };
    await bridge.sendMessage('围绕这个议题独立写，读者是普通上班族，再聊一下角度。');
    await settled(() => storage.listRuns(selectedProjectId).filter(run => run.status === 'completed').length === 2);
    const followup = provider.requests.at(-1)!;
    for (const question of questions) assert.ok(followup.messages.some(message => message.content.includes(question)));
    bridge.dispose();
    bridge = createApplicationBridge({ service: new WritingApplicationService({ storage }), model, workspaceId: 'test' });
    await bridge.selectSession(selectedProjectId, selectedSessionId);
    assert.deepEqual(replies(), [`${firstReply}\n\n- ${questions[0]}\n- ${questions[1]}`, nextQuestion]);
  } finally { bridge.dispose(); storage.close(); rmSync(workspacePath, { recursive: true, force: true }); }
});

test('a durable confirmation survives bridge replacement and starts writing exactly once', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wa-durable-handoff-'));
  const storage = openWorkspaceStorage({ workspacePath: root });
  const provider = new ConversationalProvider();
  const service = new WritingApplicationService({ storage, provider });
  let bridge = createApplicationBridge({ service, model, workspaceId: 'test' });
  try {
    provider.next = proposal;
    await bridge.startConversation('写夜跑');
    await settled(() => bridge.getSnapshot().conversationIntake?.phase === 'proposal');
    const snapshot = bridge.getSnapshot();
    // Crash window: confirmation committed, but its volatile callback never ran.
    service.confirmConversationBrief(snapshot.selectedProjectId, snapshot.conversationIntake!.proposalVersionId!, 'approve-offline');
    service.createProject({ projectId: 'other-view', operationId: 'create-other', name: '另一个项目', mode: 'quick', actor: { kind: 'user', id: 'test' } });
    bridge.dispose();
    const unconfigured = new WritingApplicationService({ storage });
    assert.deepEqual(unconfigured.continuePendingHandoffs(model), []);
    assert.equal(unconfigured.getHandoffError(snapshot.selectedProjectId, snapshot.selectedSessionId!), null,
      'starting without a provider must not permanently consume the saved confirmation');
    bridge = createApplicationBridge({ service: new WritingApplicationService({ storage, provider }), model, workspaceId: 'test', initialProjectId: 'other-view' });
    await bridge.refresh();
    await settled(() => storage.listRuns(snapshot.selectedProjectId).some(r => r.stopReason === 'CO_CREATION_CHECKPOINT'));
    await bridge.refresh(); await bridge.refresh();
    const drafts = service.getProjectProjection(snapshot.selectedProjectId).runs.filter(r => service.getProjectProjection(snapshot.selectedProjectId).events.some(e => e.runId === r.id && e.type === 'run.started' && e.payload.purpose === 'writing-pack:draft'));
    assert.equal(drafts.length, 1);
    assert.equal(drafts[0]!.sessionId, snapshot.selectedSessionId);
    assert.equal(bridge.getSnapshot().selectedProjectId, 'other-view', 'background handoff must not change the viewed conversation');
  } finally { bridge.dispose(); storage.close(); rmSync(root, { recursive: true, force: true }); }
});

test('a legacy chat-only direction is repaired into a visible proposal, then approval reaches the first writing checkpoint', async () => {
  class RecoveryProvider extends ConversationalProvider {
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      if (request.tools?.[0]?.name === 'interpret_author_reply') {
        const allowed = (request.tools[0].inputSchema as any).properties.intent.enum;
        yield* intentFixtureEvents(request, [allowed.includes('propose_direction') ? 'propose_direction' : 'confirm_direction', null])!;
      } else if (request.tools?.[0]?.name === 'submit_writing_proposal') {
        const { sourceQuotes: _legacy, ...fields } = proposal.proposal;
        yield { type: 'tool_call_delta', index: 0, id: request.requestId, name: 'submit_writing_proposal', argumentsDelta: JSON.stringify(fields) };
        yield { type: 'completed', finishReason: 'tool_calls' };
      } else yield* super.providerStream(request);
    }
  }
  const root = mkdtempSync(join(tmpdir(), 'wa-intake-repair-'));
  const storage = openWorkspaceStorage({ workspacePath: root });
  const provider = new RecoveryProvider();
  const service = new WritingApplicationService({ storage, provider });
  const bridge = createApplicationBridge({ service, model, workspaceId: 'test' });
  try {
    await bridge.startConversation('聊聊夜跑');
    await settled(() => bridge.getSnapshot().connection === 'ready');
    await bridge.sendMessage('按前面聊的方向整理吧');
    await settled(() => bridge.getSnapshot().conversationIntake?.phase === 'proposal');
    const { selectedProjectId, selectedSessionId } = bridge.getSnapshot();
    assert.match(JSON.stringify(bridge.getSnapshot().timelineBySession[selectedSessionId]), /写作方向/);
    await bridge.sendMessage('我觉得挺好，就这么办');
    await settled(() => service.getProjectProjection(selectedProjectId).runs.some(r => r.stopReason === 'CO_CREATION_CHECKPOINT'));
    assert.equal(service.getConversationIntake(selectedProjectId).phase, 'confirmed');
    assert.equal(service.getProjectProjection(selectedProjectId).sessions.length, 1);
  } finally { bridge.dispose(); storage.close(); rmSync(root, { recursive: true, force: true }); }
});

for (const mode of ['tool', 'text'] as const) test(`desktop snapshot exposes a partial ${mode} reply before model completion, then only the saved reply`, async () => {
  let release!: () => void;
  let emitted!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const first = new Promise<void>(resolve => { emitted = resolve; });
  class StreamingProvider extends ConversationalProvider {
    protected override async *providerStream(): AsyncIterable<ProviderStreamEvent> {
      if (mode === 'text') yield { type: 'text_delta', delta: '我们先从一个' };
      else yield { type: 'tool_call_delta', index: 0, id: 'live', name: 'respond_writing_intake', argumentsDelta: '{"reply":"我们先从一个' };
      emitted(); await gate;
      if (mode === 'text') {
        yield { type: 'text_delta', delta: '小问题聊起。' };
        yield { type: 'tool_call_delta', index: 0, id: 'live', name: 'respond_writing_intake', argumentsDelta: '{"reply":"我们先从一个小问题聊起。","summary":"待明确方向","questions":[]}' };
      } else yield { type: 'tool_call_delta', index: 0, id: 'live', argumentsDelta: '小问题聊起。","summary":"待明确方向","questions":[]}' };
      yield { type: 'completed', finishReason: 'tool_calls' };
    }
  }
  const workspacePath = mkdtempSync(join(tmpdir(), 'wa-live-chat-'));
  const storage = openWorkspaceStorage({ workspacePath });
  const service = new WritingApplicationService({ storage, provider: new StreamingProvider() });
  const bridge = createApplicationBridge({ service, model, workspaceId: 'live-test' });
  try {
    await bridge.startConversation('不知道写什么');
    await first; await bridge.refresh();
    const partial = bridge.getSnapshot();
    assert.equal(partial.liveReply?.text, '我们先从一个');
    assert.notEqual(partial.activeRunId, null);
    assert.ok(!JSON.stringify(partial.timelineBySession).includes('我们先从一个'));
    release();
    await settled(() => storage.getRun(partial.activeRunId!)?.status === 'completed');
    await bridge.refresh();
    assert.equal(bridge.getSnapshot().liveReply, null);
    assert.ok(JSON.stringify(bridge.getSnapshot().timelineBySession).includes('我们先从一个小问题聊起。'));
  } finally { release(); bridge.dispose(); storage.close(); rmSync(workspacePath, { recursive: true, force: true }); }
});

for (const mode of ['text', 'tool'] as const) for (const outcome of ['cancel', 'error'] as const) test(`partial ${mode} reply is discarded after ${outcome}, never committed as a saved response`, async () => {
  let release!: () => void;
  let emitted!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const first = new Promise<void>(resolve => { emitted = resolve; });
  class FailingProvider extends ConversationalProvider {
    protected override async *providerStream(): AsyncIterable<ProviderStreamEvent> {
      if (mode === 'text') yield { type: 'text_delta', delta: '尚未保存的半截' };
      else yield { type: 'tool_call_delta', index: 0, id: 'partial', name: 'respond_writing_intake', argumentsDelta: '{"reply":"尚未保存的半截' };
      emitted(); await gate;
      yield { type: 'error', error: { code: 'AUTH_FAILED', message: 'fixture', retryable: false } };
    }
  }
  const workspacePath = mkdtempSync(join(tmpdir(), 'wa-live-stop-'));
  const storage = openWorkspaceStorage({ workspacePath });
  const service = new WritingApplicationService({ storage, provider: new FailingProvider() });
  const bridge = createApplicationBridge({ service, model, workspaceId: 'live-stop' });
  try {
    await bridge.startConversation('想聊聊'); await first; await bridge.refresh();
    const runId = bridge.getSnapshot().activeRunId!;
    assert.equal(bridge.getSnapshot().liveReply?.text, '尚未保存的半截');
    if (outcome === 'cancel') await bridge.cancelRun(runId);
    release(); await settled(() => ['failed', 'cancelled'].includes(storage.getRun(runId)!.status));
    await bridge.refresh();
    assert.equal(bridge.getSnapshot().liveReply, null);
    assert.ok(!JSON.stringify(bridge.getSnapshot().timelineBySession).includes('尚未保存的半截'));
  } finally { release(); bridge.dispose(); storage.close(); rmSync(workspacePath, { recursive: true, force: true }); }
});

test('preserves the intake rejection cause in diagnostics and explains how to continue at a historical stop', async () => {
  const workspacePath = mkdtempSync(join(tmpdir(), 'wa-chat-rejection-'));
  const storage = openWorkspaceStorage({ workspacePath });
  const service = new WritingApplicationService({ storage });
  service.createProject({ projectId: 'project', operationId: 'create', name: '测试', mode: 'quick', actor: { kind: 'user', id: 'test' } });
  storage.createSession({ projectId: 'project', sessionId: 'session', purpose: 'writing-pack:intake' });
  storage.startRun({ projectId: 'project', sessionId: 'session', runId: 'run', purpose: 'writing-pack:intake', planVersion: 'old', displayInstruction: '1000字，具体案例切入' });
  storage.recordRunEvent({ projectId: 'project', runId: 'run', operationId: 'tool', type: 'tool.requested', payload: { toolName: 'respond_writing_intake' } });
  storage.recordRunEvent({ projectId: 'project', runId: 'run', operationId: 'tool', type: 'tool.failed', payload: {
    result: { ok: false, toolName: 'respond_writing_intake', error: { code: 'INTAKE_SOURCE_QUOTE_INVALID', message: 'private data must not leak' } },
  } });
  storage.finishRun({ projectId: 'project', runId: 'run', operationId: 'stop', status: 'budget_exhausted', stopReason: 'BUDGET_EXHAUSTED' });
  const bridge = createApplicationBridge({ service, model, workspaceId: 'test' });
  try {
    await bridge.selectSession('project', 'session');
    const items = bridge.getSnapshot().timelineBySession.session;
    assert.ok(items.some(item => item.kind === 'tool' && item.label === '整理本轮回复' && /原话.*不一致/u.test(item.detail)));
    const stop = items.find(item => item.kind === 'tool' && item.label === '写作暂时暂停');
    assert.ok(stop?.kind === 'tool');
    assert.match(stop.detail, /没有保存成功.*可以重试/u);
    assert.doesNotMatch(JSON.stringify(items), /使用写作工具|写作工具执行失败|private data/u);
    assert.equal(storage.getRun('run')!.status, 'budget_exhausted');
  } finally { bridge.dispose(); storage.close(); rmSync(workspacePath, { recursive: true, force: true }); }
});

for (const savedReply of [false, true]) test(`historical intake protection explains saved state without rewriting the run (saved: ${savedReply})`, async () => {
  const workspacePath = mkdtempSync(join(tmpdir(), 'wa-chat-protection-'));
  const storage = openWorkspaceStorage({ workspacePath });
  const service = new WritingApplicationService({ storage });
  service.createProject({ projectId: 'project', operationId: 'create', name: '测试', mode: 'quick', actor: { kind: 'user', id: 'test' } });
  storage.createSession({ projectId: 'project', sessionId: 'session', purpose: 'writing-pack:intake' });
  storage.startRun({ projectId: 'project', sessionId: 'session', runId: 'run', purpose: 'writing-pack:intake', planVersion: 'old', displayInstruction: '想聊聊夜跑' });
  if (savedReply) storage.recordRunEvent({ projectId: 'project', runId: 'run', operationId: 'reply', type: 'tool.completed',
    payload: { result: { ok: true, toolName: 'respond_writing_intake', result: { reply: '你想从什么角度聊起？' } } } });
  storage.finishRun({ projectId: 'project', runId: 'run', operationId: 'stop', status: 'budget_exhausted', stopReason: 'BUDGET_EXHAUSTED' });
  const bridge = createApplicationBridge({ service, model, workspaceId: 'test' });
  try {
    await bridge.selectSession('project', 'session');
    const items = bridge.getSnapshot().timelineBySession.session;
    const stop = items.find(item => item.kind === 'tool' && item.label === '写作暂时暂停');
    assert.ok(stop?.kind === 'tool');
    assert.doesNotMatch(stop.detail, /预算|账户额度|缩小任务/u);
    if (savedReply) {
      assert.match(stop.detail, /回复已保存.*继续对话/u);
      assert.ok(items.some(item => item.kind === 'message' && item.body === '你想从什么角度聊起？'));
    } else assert.match(stop.detail, /回复没有保存成功.*消息仍保留.*可以重试/u);
    assert.equal(storage.getRun('run')?.status, 'budget_exhausted');
    assert.ok(bridge.getSnapshot().recoverableRuns.some(run => run.runId === 'run'), 'intake protection must expose a scoped retry, even without a brief');
  } finally { bridge.dispose(); storage.close(); rmSync(workspacePath, { recursive: true, force: true }); }
});

test('one idea creates a conversation without a brief; replies and unknown information survive reload', async () => {
  const workspacePath = mkdtempSync(join(tmpdir(), 'wa-chat-bridge-'));
  const storage = openWorkspaceStorage({ workspacePath });
  const provider = new ConversationalProvider();
  const service = new WritingApplicationService({ storage, provider });
  let bridge = createApplicationBridge({ service, model, workspaceId: 'test' });
  try {
    const result = await bridge.startConversation('我想写夜跑，但是没想好怎么写', { operationId: 'first' });
    const first = bridge.getSnapshot();
    assert.ok(first.selectedProjectId);
    assert.ok(first.selectedSessionId);
    assert.equal(first.brief, null);
    assert.equal(first.previewDocument.id, null);
    assert.equal(first.timelineBySession[first.selectedSessionId]?.some(item => item.kind === 'message' && item.body === '我想写夜跑，但是没想好怎么写'), true);
    await settled(() => storage.getRun(result.runId)?.status === 'completed');
    await bridge.refresh();
    assert.equal(bridge.getSnapshot().runRecords[0]?.purpose, 'writing-pack:intake');
    assert.equal(bridge.getSnapshot().runRecords[0]?.totalStages, 0);
    const items = bridge.getSnapshot().timelineBySession[first.selectedSessionId]!;
    assert.ok(items.some(item => item.kind === 'message' && item.role === 'assistant' && item.body.includes('一起想想')));
    assert.ok(!JSON.stringify(items).includes('交付待处理'));
    assert.equal(service.listProjects().length, 1);
    assert.deepEqual(await bridge.startConversation('我想写夜跑，但是没想好怎么写', { operationId: 'first' }), result);
    assert.equal(service.listProjects().length, 1);
    bridge.dispose();
    bridge = createApplicationBridge({ service: new WritingApplicationService({ storage, provider }), model, workspaceId: 'test' });
    const requestsBeforeReplay = provider.requests.length;
    assert.deepEqual(await bridge.startConversation('我想写夜跑，但是没想好怎么写', { operationId: 'first' }), result);
    assert.deepEqual(bridge.getSnapshot().projects[0]?.initialConversation, { sessionId: first.selectedSessionId, runId: result.runId });
    await assert.rejects(bridge.startConversation('换一条首句', { operationId: 'first' }), /IDEMPOTENCY_KEY_REUSED/);
    assert.equal(storage.listRuns(first.selectedProjectId).length, 1);
    assert.equal(provider.requests.length, requestsBeforeReplay);
    assert.equal(bridge.getSnapshot().conversationIntake?.phase, 'collecting');
    assert.equal(bridge.getSnapshot().brief, null);
    provider.next = proposal;
    await bridge.sendMessage('我更想写个人观察，你帮我建议读者和篇幅', { operationId: 'second' });
    await settled(() => bridge.getSnapshot().conversationIntake?.phase === 'proposal');
    assert.equal(bridge.getSnapshot().selectedSessionId, first.selectedSessionId);
    assert.equal(bridge.getSnapshot().brief?.confirmationStatus, 'tentative');
    assert.equal(service.getProjectProjection(first.selectedProjectId).currentBody, null);
    assert.equal(storage.listMaterials(first.selectedProjectId).length, 2);
  } finally { bridge.dispose(); storage.close(); rmSync(workspacePath, { recursive: true, force: true }); }
});

test('inline confirmation is version bound and hands off to writing in the same conversation', async () => {
  const workspacePath = mkdtempSync(join(tmpdir(), 'wa-chat-confirm-'));
  const storage = openWorkspaceStorage({ workspacePath });
  const provider = new ConversationalProvider(); provider.next = proposal;
  const service = new WritingApplicationService({ storage, provider });
  const bridge = createApplicationBridge({ service, model, workspaceId: 'test' });
  try {
    await bridge.startConversation('想写夜跑观察，先帮我想方向', { operationId: 'first' });
    await settled(() => bridge.getSnapshot().conversationIntake?.phase === 'proposal' && bridge.getSnapshot().connection === 'ready');
    const snapshot = bridge.getSnapshot();
    const version = snapshot.conversationIntake!.proposalVersionId!;
    await assert.rejects(bridge.confirmConversation('outdated', { operationId: 'wrong' }), /INTAKE_PROPOSAL_CONFLICT|proposal/iu);
    assert.equal(service.getProjectProjection(snapshot.selectedProjectId).runs.length, 1);
    const run = await bridge.confirmConversation(version, { operationId: 'confirm' });
    await settled(() => storage.getRun(run.runId)?.status === 'waiting_user');
    await bridge.refresh();
    assert.equal(bridge.getSnapshot().selectedSessionId, snapshot.selectedSessionId);
    assert.equal(bridge.getSnapshot().brief?.confirmationStatus, 'confirmed');
    assert.equal(bridge.getSnapshot().conversationIntake?.phase, 'confirmed');
    assert.equal(bridge.getSnapshot().recoverableRuns.at(-1)?.stopReason, 'CO_CREATION_CHECKPOINT');
    assert.equal(bridge.getSnapshot().runRecords.at(-1)?.purpose, 'writing-pack:draft');
    assert.equal(service.getProjectProjection(snapshot.selectedProjectId).sessions.length, 1);
  } finally { bridge.dispose(); storage.close(); rmSync(workspacePath, { recursive: true, force: true }); }
});

for (const includeConfirmation of [true, false]) test(`a natural short confirmation starts writing once in the same session (model supplies confirmation: ${includeConfirmation})`, async () => {
  const workspacePath = mkdtempSync(join(tmpdir(), 'wa-chat-natural-'));
  const storage = openWorkspaceStorage({ workspacePath });
  const provider = new ConversationalProvider(); provider.next = proposal;
  const service = new WritingApplicationService({ storage, provider });
  const bridge = createApplicationBridge({ service, model, workspaceId: 'test' });
  try {
    await bridge.startConversation('想写夜跑观察，先帮我想方向', { operationId: 'first' });
    await settled(() => bridge.getSnapshot().conversationIntake?.phase === 'proposal' && bridge.getSnapshot().connection === 'ready');
    const { selectedProjectId, selectedSessionId, conversationIntake } = bridge.getSnapshot();
    provider.next = { reply: '好的，我们按已确认的方向开始研究，并一起确认提纲。', summary: '已确认当前方向', questions: [],
      ...(includeConfirmation ? { confirmation: { proposalVersionId: conversationIntake!.proposalVersionId, sourceQuote: '好的' } } : {}) };
    await bridge.sendMessage('好的', { operationId: 'yes' });
    await settled(() => service.getProjectProjection(selectedProjectId).runs.some(run => run.status === 'waiting_user'));
    await bridge.refresh();
    assert.equal(bridge.getSnapshot().selectedSessionId, selectedSessionId);
    const runs = service.getProjectProjection(selectedProjectId).runs;
    assert.equal(runs.length, 3); // two intake turns and one writing run
    assert.equal(runs.filter(run => run.status === 'waiting_user').length, 1);
    assert.equal(service.getProjectProjection(selectedProjectId).sessions.length, 1);
    assert.equal(bridge.getSnapshot().lastError, null);
  } finally { bridge.dispose(); storage.close(); rmSync(workspacePath, { recursive: true, force: true }); }
});

for (const unknown of [false, true]) test(`intake recovery without a brief preserves the conversation (unknown outcome: ${unknown})`, async () => {
  const workspacePath = mkdtempSync(join(tmpdir(), 'wa-chat-interrupted-'));
  const storage = openWorkspaceStorage({ workspacePath });
  const service = new WritingApplicationService({ storage, provider: new ConversationalProvider() });
  service.createProject({ projectId: 'interrupted-project', operationId: 'project', name: '聊聊夜跑', mode: 'deep', actor: { kind: 'user', id: 'test' } });
  storage.createSession({ projectId: 'interrupted-project', sessionId: 'conversation', purpose: 'writing-pack:intake' });
  storage.startRun({ projectId: 'interrupted-project', sessionId: 'conversation', runId: 'lost-run', purpose: 'writing-pack:intake',
    displayInstruction: '我想写夜跑，但是没想好怎么写', planVersion: 'test' });
  if (unknown) storage.pauseRun({ projectId: 'interrupted-project', runId: 'lost-run', operationId: 'pause', reason: 'UNKNOWN_EXTERNAL_OUTCOME' });
  service.recoverWorkspace();
  const bridge = createApplicationBridge({ service, model, workspaceId: 'test' });
  try {
    assert.equal(bridge.getSnapshot().brief, null);
    assert.equal(bridge.getSnapshot().recoverableRuns[0]?.runId, 'lost-run');
    if (unknown) {
      await assert.rejects(bridge.resumeRun('lost-run', 'resume', { operationId: 'not-authorized' }), /UNKNOWN_OUTCOME_REQUIRES_CONFIRMATION/u);
      assert.equal(service.getProjectProjection('interrupted-project').runs.length, 1);
    }
    await bridge.resumeRun('lost-run', unknown ? 'retry_unknown' : 'resume', { operationId: 'retry' });
    await settled(() => service.getProjectProjection('interrupted-project').runs.some(run => run.id !== 'lost-run' && run.status === 'completed'));
    await bridge.refresh();
    assert.equal(bridge.getSnapshot().brief, null);
    assert.equal(bridge.getSnapshot().selectedSessionId, 'conversation');
    assert.equal(bridge.getSnapshot().recoverableRuns.length, 0);
    assert.equal(storage.getRun('lost-run')?.status, 'cancelled');
    assert.equal(service.getProjectProjection('interrupted-project').sessions.length, 1);
  } finally { bridge.dispose(); storage.close(); rmSync(workspacePath, { recursive: true, force: true }); }
});
