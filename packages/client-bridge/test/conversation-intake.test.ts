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
