import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import type { ModelRequest, ProviderStreamEvent } from '../../runtime/llm/src/index.js';
import { openWorkspaceStorage } from '../../storage/src/index.js';
import { ImmediateWorkflowProvider } from '../../client-bridge/test/helpers/workflow-provider.js';
import { createApplicationBridge } from '../../client-bridge/src/application-bridge.js';
import { DEFAULT_READER_GROUP } from '../../writing-core/src/reader-group.js';
import type { RolePromptUsageRecord } from '../../writing-core/src/role-prompts.js';
import { WritingApplicationService } from '../src/index.js';
import { collaborationState, readerSimulationFixtureEvents, readerSimulationFixtureIdentity } from './collaboration-fixture.js';
import { withCheckpointIntent, withIntentFixture } from './intent-fixture.js';

const plainReactions = {
  a: '刚看两句就划走了，早高峰真没心情看这个。',
  b: '看完了，没什么感觉。',
  c: '第二部分的68%、24%读着有点绕，我停下来想了想。\n\n最后一句我倒挺喜欢。',
};

class ReadersProvider extends ImmediateWorkflowProvider {
  requests: ModelRequest[] = [];
  active = 0; peak = 0; aborted = 0;
  failed = false;
  readonly ready: Promise<void>;
  readonly gate: Promise<void>;
  release!: () => void;
  private markReady!: () => void;
  constructor(readonly failure: 'none' | 'c' | 'all' = 'none', readonly hold = false) {
    super('parallel-readers-test');
    this.ready = new Promise(resolve => { this.markReady = resolve; });
    this.gate = new Promise(resolve => { this.release = resolve; });
  }
  protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
    this.requests.push(structuredClone(request));
    const customIndex = customReaders.findIndex(reader => reader.prompt === request.messages[0]?.content);
    const reaction = customIndex >= 0 ? [{ type:'text_delta' as const, delta:`自定义感受 ${customIndex}` }, { type:'completed' as const, finishReason:'stop' as const }] : readerSimulationFixtureEvents(request);
    if (!reaction) { yield* super.providerStream(request); return; }
    const readerId = readerSimulationFixtureIdentity(request)?.id;
    this.active++; this.peak = Math.max(this.peak, this.active);
    if (this.active === 3) { this.markReady(); if (!this.hold) this.release(); }
    let abort!: () => void;
    const cancelled = new Promise<void>(resolve => {
      abort = () => { this.aborted++; resolve(); };
      request.signal!.addEventListener('abort', abort, { once:true });
    });
    try {
      await Promise.race([this.gate, cancelled]);
      if (this.failure === 'all' || this.failure === 'c' && readerId === 'c') {
        this.failed = true;
        yield { type:'error', error:{ code:'NETWORK_ERROR', message:'test unavailable', retryable:true } };
      } else {
        for (const event of reaction) yield event.type === 'text_delta' && readerId
          ? { ...event, delta: plainReactions[readerId] } : event;
      }
    } finally { request.signal!.removeEventListener('abort', abort); this.active--; }
  }
}

function setup(provider: ReadersProvider) {
  const path = mkdtempSync(join(tmpdir(), 'writing-parallel-workflow-'));
  const storage = openWorkspaceStorage({ workspacePath:path });
  const app = new WritingApplicationService({ storage, provider:withIntentFixture(provider) });
  const actor = { kind:'user', id:'u' } as const;
  app.createProject({ projectId:'p', operationId:'p', name:'并行读者', mode:'quick', actor });
  const saved = app.saveWritingBrief({ projectId:'p', operationId:'brief', expectedProjectRevision:storage.inspectProject('p')!.revision,
    baseVersionId:null, actor, brief:{ schemaVersion:1, topic:'安静', genre:'narrative_observation', audience:'普通上班族',
      lengthTarget:{targetCharacters:800}, materialIds:[], constraints:[], interactionMode:'co_creation',
      authorAuthorization:{voice:'克制', styleReference:null, styleDecision:'user_confirmed', directionDecision:'user_confirmed', firsthandMaterialIds:[]},
      platform:'微信公众号', publicationGoal:'not_applicable', confirmationStatus:'confirmed' } });
  assert.equal(saved.ok, true, JSON.stringify(saved));
  const p = storage.inspectProject('p')!;
  const input = { projectId:'p', expectedProjectRevision:p.revision, expectedBriefVersionId:p.currentBriefVersionId!, model:'mock', parameters:{},
    budget:{maxModelRequests:60, maxToolCalls:80, maxRetriesPerRequest:0, maxMajorRevisions:1} };
  const resume = (runId:string, id:string, service = app) => service.resumeDraft(withCheckpointIntent(storage, {
    ...input, expectedProjectRevision:storage.inspectProject('p')!.revision, runId, operationId:id, decision:'resume', userInstruction:'继续' }));
  return { storage, app, input, resume, close() { storage.close(); rmSync(path, {recursive:true, force:true}); } };
}
async function reachReader(f: ReturnType<typeof setup>) {
  const first = await f.app.runDraft(f.input);
  assert.equal(f.storage.getRun(first.runId)?.stopReason, 'CO_CREATION_CHECKPOINT');
  await f.resume(first.runId, 'approve-outline').result;
  assert.equal(f.storage.listRunEvents(first.runId).findLast(e => e.type === 'run.waiting_user')?.payload.stage, 'draft');
  return { first, handle:f.resume(first.runId, 'approve-draft') };
}
const report = (f:ReturnType<typeof setup>, runId:string) => f.storage.listArtifactVersions('p', 'report', `workflow:${runId}:review_reader`);

const customReaders = [
  { name:'小王（教师）', prompt:'你是小王，一位教师。请直接谈感受。' },
  { name:'小李（司机）', prompt:'你是小李，一位司机。请直接谈感受。' },
  { name:'小张（护士）', prompt:'你是小张，一位护士。请直接谈感受。' },
];
function selectCustom(f: ReturnType<typeof setup>) {
  const group = f.storage.readerGroups().execute({action:'save', group:{name:'自定义', readers:customReaders}}).groups[1]!;
  f.storage.readerGroups().select('p', group.id);
}

for (const selection of ['custom', 'explicit default', 'implicit default'] as const) it(`dispatches the edited reader prompts to three isolated requests (${selection})`, {timeout:15000}, async () => {
  const provider = new ReadersProvider(), f = setup(provider);
  try {
    if (selection === 'custom') selectCustom(f);
    else {
      f.app.readerLibrary({ action: 'save', group: { ...DEFAULT_READER_GROUP, readers: customReaders } });
      if (selection === 'explicit default') f.app.readerLibrary({ action: 'select', projectId: 'p', groupId: DEFAULT_READER_GROUP.id });
    }
    const {first, handle} = await reachReader(f);
    await handle.result;
    const requests = provider.requests.filter(request => customReaders.some(reader => reader.prompt === request.messages[0]?.content));
    assert.equal(requests.length, 3);
    assert.equal(new Set(requests.map(request => request.requestId)).size, 3);
    const usage = f.app.rolePromptLibrary({ action:'usage', projectId:'p', sessionId:first.sessionId, group:'读者三人组' });
    assert.ok(usage && typeof usage === 'object' && 'records' in usage);
    for (const [index, reader] of customReaders.entries()) {
      const sent = requests.find(request => request.messages[0]?.content === reader.prompt);
      const use: RolePromptUsageRecord | undefined = usage.records.find(row => row.requestId === sent?.requestId);
      assert.equal(use?.instruction, reader.prompt);
      assert.equal(use?.roleId, `reader.${index}`);
      assert.equal(use?.setName, selection === 'custom' ? '自定义' : DEFAULT_READER_GROUP.name);
    }
    for (const request of requests) {
      assert.deepEqual(request.messages.map(message => message.role), ['system', 'user']);
      assert.doesNotMatch(JSON.stringify(request.messages), /自定义感受/u);
    }
    const marker = JSON.parse(report(f, first.runId)[0]!.content);
    const content = JSON.parse(f.storage.getArtifactVersion(marker.artifactVersionId)!.content).content;
    for (const reader of customReaders) assert.ok(content.includes(reader.name));
    assert.doesNotMatch(content, /陈悦|周远|林秋/u);
  } finally { provider.release(); f.close(); }
});

for (const failure of ['none', 'c'] as const) it(`real workflow saves one isolated parallel reader stage and one checkpoint (failure=${failure})`, {timeout:15000}, async () => {
  const provider = new ReadersProvider(failure, true), f = setup(provider);
  try {
    const { first, handle } = await reachReader(f);
    await provider.ready;
    const activity = f.app.getLiveActivity('p', first.sessionId, first.runId)!;
    assert.equal(activity.actor, 'review_reader');
    assert.match(activity.workPreview!.text, /已完成 0 \/ 3/);
    assert.equal(f.app.getLiveReply('p', first.sessionId, first.runId), null, 'individual responses wait for the merged report');
    provider.release();
    const result = await handle.result;
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.error.code, 'USER_CONFIRMATION_REQUIRED', JSON.stringify(result));
    assert.equal(provider.peak, 3);
    const children = provider.requests.filter(readerSimulationFixtureIdentity);
    assert.equal(children.length, 3);
    assert.equal(new Set(children.map(request => readerSimulationFixtureIdentity(request)!.name)).size, 3);
    const body = f.storage.getArtifactVersion(f.storage.inspectProject('p')!.latestBodyVersionId!)!;
    for (const request of children) {
      assert.deepEqual(request.messages.map(message => message.role), ['system', 'user']);
      assert.equal(request.tools?.length ?? 0, 0);
      assert.equal(request.messages[1]!.content, body.content);
      assert.doesNotMatch(JSON.stringify(request.messages), /SECRET_OPINION|COLLABORATION_STATE|证据台账|结构清楚|READER_|bodyVersionId|微信公众号/u);
    }
    const saved = report(f, first.runId);
    assert.equal(saved.length, 1);
    const marker = JSON.parse(saved[0]!.content);
    const artifact = f.storage.getArtifactVersion(marker.artifactVersionId)!;
    const recordedReview = JSON.parse(artifact.content);
    assert.match(recordedReview.content, /模拟读者 A · 陈悦.*模拟读者 B · 周远.*模拟读者 C · 林秋/su);
    assert.ok(recordedReview.content.includes(plainReactions.a));
    assert.ok(recordedReview.content.includes(plainReactions.b));
    assert.equal(recordedReview.runId, first.runId);
    assert.equal(recordedReview.bodyVersionId, body.id);
    const requestsById = new Map(children.map(request => [request.requestId, request]));
    const snapshots = f.storage.listRequestSnapshots(first.runId).filter(snapshot => requestsById.has(snapshot.request.requestId));
    assert.equal(snapshots.length, 3);
    for (const snapshot of snapshots) {
      assert.deepEqual(snapshot.request.messages, requestsById.get(snapshot.request.requestId)!.messages);
      assert.deepEqual(snapshot.toolSchemas, []);
    }
    const childEvents = f.storage.listRunEvents(first.runId).filter(event =>
      ['request.completed', 'request.failed'].includes(event.type) && requestsById.has(String(event.payload.requestId)));
    assert.equal(childEvents.length, 3);
    for (const event of childEvents) {
      if (event.type === 'request.completed') {
        const original = String(event.payload.responseText);
        assert.ok(recordedReview.content.includes(original.split('\n').map(line => `> ${line}`).join('\n')));
      }
    }
    assert.doesNotMatch(artifact.content, /必须修改|可选优化|建议保留|2\/3|多数读者/);
    if (failure === 'c') assert.match(artifact.content, /反馈未完成/);
    else {
      assert.match(artifact.content, /模拟读者 C[\s\S]*68%、24%/);
      assert.doesNotMatch(artifact.content, /未返回|反馈未完成/);
    }
    const waits = f.storage.listRunEvents(first.runId).filter(e => e.type === 'run.waiting_user' && e.payload.stage === 'review_reader');
    assert.equal(waits.length, 1);
    assert.equal(f.storage.getRun(first.runId)?.stopReason, 'CO_CREATION_CHECKPOINT');
    assert.equal(f.app.getLiveActivity('p', first.sessionId, first.runId), null);
    const bridge = createApplicationBridge({service:f.app, workspaceId:'reader-display', model:{model:'mock', parameters:{}, providerLabel:'test', credentialReference:null}});
    try {
      await bridge.selectSession('p', first.sessionId);
      const message = bridge.getSnapshot().timelineBySession[first.sessionId]?.find(item => item.kind === 'message' && item.stage === 'review_reader');
      assert.ok(message?.kind === 'message');
      assert.equal(message.body, `**读者试读 · 已保存**\n\n${recordedReview.content}`);
      assert.doesNotMatch(message.body, /导演解读|交给修订主笔/u);
      assert.match(message.checkpointQuestion ?? '', /继续后周一稿会参考试读原话自主改稿/u);
    } finally { bridge.dispose(); }
    assert.equal(f.storage.inspectProject('p')!.latestBodyVersionId, body.id);
    assert.equal(f.storage.listArtifactVersions('p', 'report', `workflow:${first.runId}:central_revision`).length, 0);
    const restarted = new WritingApplicationService({storage:f.storage, provider:withIntentFixture(provider)});
    if (failure === 'none') {
      restarted.readerLibrary({ action: 'save', group: { ...DEFAULT_READER_GROUP, readers: customReaders } });
      assert.deepEqual(f.storage.listRequestSnapshots(first.runId).filter(snapshot => requestsById.has(snapshot.request.requestId)), snapshots);
      assert.equal(f.storage.getArtifactVersion(artifact.id)!.content, artifact.content);
    }
    const requestCount = provider.requests.length;
    await f.resume(first.runId, 'continue-after-trial', restarted).result;
    assert.equal(provider.requests.filter(readerSimulationFixtureIdentity).length, 3);
    assert.equal(report(f, first.runId).length, 1);
    const afterTrial = provider.requests.slice(requestCount);
    const writer = afterTrial.find(request => collaborationState(request)?.actor === 'reader_revision');
    assert.ok(writer);
    assert.equal((collaborationState(writer) as any).readerFeedback, recordedReview.content);
    const cold = afterTrial.find(request => collaborationState(request)?.actor === 'review_editor');
    assert.ok(cold);
    const revised = f.storage.inspectProject('p')!.latestBodyVersionId;
    assert.equal(collaborationState(cold)?.artifacts?.[0]?.id, revised);
    await f.resume(first.runId, 'approve-editor', restarted).result;
    const revisionRequests = f.storage.listRunEvents(first.runId).filter(e => e.type === 'tool.completed')
      .map(e => (e.payload.result as any)?.result?.collaboration).filter(state => state?.stage === 'central_revision');
    assert.ok(revisionRequests.length > 0);
    assert.ok(revisionRequests.every(state => !state.inputVersionIds.includes(artifact.id)));
    for (const request of provider.requests.slice(requestCount)) {
      if (collaborationState(request)?.actor === 'reader_revision') continue;
      const messages = JSON.stringify(request.messages);
      for (const reaction of Object.values(plainReactions)) assert.ok(!messages.includes(reaction.split('\n')[0]!));
      assert.doesNotMatch(messages, /导演解读（非读者原话）/u);
      assert.ok(!messages.includes(artifact.id));
    }
    const events = f.storage.listRunEvents(first.runId);
    const revision = events.find(e => e.type === 'tool.completed' &&
      (e.payload.result as any)?.result?.collaboration?.stage === 'central_revision');
    assert.doesNotMatch((revision?.payload.result as any)?.result?.collaboration?.reason ?? '', /导演解读（非读者原话）/u);
    const succeeded = (stage: string) => events.find(e => e.type === 'tool.completed' &&
      (e.payload.result as any)?.ok === true && (e.payload.result as any)?.result?.stage === stage);
    const readerReceipt = succeeded('review_reader');
    const editorReceipt = succeeded('review_editor');
    assert.ok(editorReceipt && readerReceipt && revision);
    const writerReceipt = succeeded('reader_revision');
    assert.ok(writerReceipt && readerReceipt.projectSeq < writerReceipt.projectSeq &&
      writerReceipt.projectSeq < editorReceipt.projectSeq && editorReceipt.projectSeq < revision.projectSeq);
    assert.equal(succeeded('review_publish'), undefined);
  } finally { provider.release(); f.close(); }
});

it('keeps a completed trial draft when the writer only appends a second explanation', async () => {
  const scene = '小女孩在售票厅排了很久，终于走到玻璃窗前。';
  const price = '月票不是乘客支付的押金。';
  const body = ['# 窗口', scene, '## 退卡', price, '收银员让她带上旧卡再来。'].join('\n\n');
  class Trial extends ReadersProvider {
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      const state = collaborationState(request);
      const replacement = price + '\n\n换句话说，月票也不是乘客交的押金。';
      const delta = readerSimulationFixtureIdentity(request) ? '读完\n这下又要跑一趟了。\n没动作'
        : state?.actor === 'draft' ? body
        : state?.actor === 'reader_revision' ? JSON.stringify({ paragraphEdits: { edits: [{ paragraphId: 'p4', replacement }] } }) : null;
      if (delta === null) { yield* super.providerStream(request); return; }
      this.requests.push(structuredClone(request));
      yield { type: 'text_delta', delta };
      yield { type: 'completed', finishReason: 'stop' };
    }
  }
  const provider = new Trial();
  const f = setup(provider);
  try {
    const { first, handle } = await reachReader(f);
    await handle.result;
    await f.resume(first.runId, 'trial-completed').result;
    const states = provider.requests.map(r => collaborationState(r));
    const writers = states.filter(s => s?.actor === 'reader_revision');
    assert.equal(writers.length, 1);
    const writer = writers[0];
    assert.ok(writer && 'paragraphs' in writer && Array.isArray(writer.paragraphs));
    const paragraphs = writer.paragraphs;
    assert.equal(paragraphs.find(p => p.text === scene)?.editable, false);
    assert.equal(paragraphs.find(p => p.text === price)?.editable, true);
    const saved = f.storage.getArtifactVersion(f.storage.inspectProject('p')!.latestBodyVersionId!)!;
    assert.equal(saved.content, body);
    assert.equal(states.find(s => s?.actor === 'review_editor')?.artifacts?.[0]?.id, saved.id);
  } finally { provider.release(); f.close(); }
});

it('gives the writer a comparison after everyone finishes without pretending a reader left', async () => {
  const lead = '票上印着90元，学生只付35元。';
  const echo = '换句话说，学生付35元，原本门票要90元。';
  const body = ['# 一张票', lead, '## 谁买得了', echo, '她掏出学生证，窗口只收本市学校的证件。'].join('\n\n');
  class Trial extends ReadersProvider {
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      const state = collaborationState(request);
      const delta = readerSimulationFixtureIdentity(request) ? '读完\n原来还要本地的证件。\n没动作'
        : state?.actor === 'draft' ? body
        : state?.actor === 'reader_revision' ? JSON.stringify({ paragraphEdits: { edits: [] } }) : null;
      if (delta === null) { yield* super.providerStream(request); return; }
      this.requests.push(structuredClone(request));
      yield { type: 'text_delta', delta };
      yield { type: 'completed', finishReason: 'stop' };
    }
  }
  const provider = new Trial();
  const f = setup(provider);
  try {
    const { first, handle } = await reachReader(f);
    await handle.result;
    await f.resume(first.runId, 'trial-revisit').result;
    const writer = provider.requests.map(r => collaborationState(r)).find(s => s?.actor === 'reader_revision') as any;
    assert.equal(writer.exitTransitions, undefined);
    assert.deepEqual(writer.compareParagraphs, ['p4']);
    assert.match(writer.revisionFocus[0], /开头.*p4/u);
    assert.equal(writer.paragraphs.find((p: {id: string}) => p.id === 'p2').editable, false);
    assert.equal(f.storage.getArtifactVersion(f.storage.inspectProject('p')!.latestBodyVersionId!)!.content, body);
  } finally { provider.release(); f.close(); }
});

it('a real exit plus repeated figures sends bound paragraph edits, not an outline to copy', async () => {
  const echo = '换句话说，学生付35元，原本门票要90元。';
  const lead = '票上印着90元，学生只付35元。';
  const scene = '她把学生证放上柜台，工作人员从玻璃窗的小孔里推回来一张纸条。她接到纸条，转身走回门口。';
  const body = ['# 一张票', lead, '## 谁买得了', echo, scene,
    ...Array.from({ length: 12 }, (_, i) => '第' + (i + 1) + '个窗口旁边排着长队，大厅里的人不停地挪动脚步，等着叫到自己的号码。')].join('\n\n');
  const replacement = '轮到她时，窗口却要原价。';
  class Trial extends ReadersProvider {
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      const state = collaborationState(request);
      const delta = readerSimulationFixtureIdentity(request) ? '划走。刚才说过票价了。'
        : state?.actor === 'draft' ? body
        : state?.actor === 'reader_revision' ? JSON.stringify({ paragraphEdits: { edits: [{ paragraphId: 'p4', replacement }] } }) : null;
      if (delta === null) { yield* super.providerStream(request); return; }
      this.requests.push(structuredClone(request));
      yield { type: 'text_delta', delta };
      yield { type: 'completed', finishReason: 'stop' };
    }
  }
  const provider = new Trial();
  const f = setup(provider);
  try {
    const { first, handle } = await reachReader(f);
    await handle.result;
    await f.resume(first.runId, 'trial-repair').result;
    const find = (role: string) => provider.requests.map(r => collaborationState(r)).find(s => s?.actor === role);
    const writer = find('reader_revision') as any;
    assert.deepEqual(writer?.compareParagraphs, ['p2', 'p4']);
    const revision = provider.requests.find(r => collaborationState(r)?.actor === 'reader_revision')!;
    assert.match(revision.messages[0]!.content, /谁发起.*谁回应/u);
    const exit = writer.exitTransitions[0];
    assert.ok(writer.revisionFocus[0].includes(exit.lastSeen));
    assert.ok(writer.revisionFocus[0].includes(exit.nextParagraph));
    assert.match(writer.revisionFocus[0], /试删|压缩重复/u);
    assert.ok(writer.revisionFocus[0].includes(writer.compareParagraphs.join('、')));
    assert.match(writer.revisionFocus[0], /没改的段号不出现在 edits/u);
    assert.ok(writer.paragraphs.some((p: {id:string, text:string}) =>
      p.id === exit.lastSeen && p.text.endsWith(exit.visibleThrough.replace(/^…/u, ''))));
    assert.ok(writer.paragraphs.some((p: {id:string, text:string}) =>
      p.id === exit.nextParagraph && p.text.startsWith(exit.nextStartsWith)));
    assert.deepEqual(writer.sceneParagraphs, ['p5']);
    assert.equal(writer.paragraphs.find((p: {id:string}) => p.id === 'p4').text, echo);
    assert.equal(writer.currentArticle, undefined);
    assert.equal(writer.confirmedOpening, undefined);
    const saved = f.storage.getArtifactVersion(f.storage.inspectProject('p')!.latestBodyVersionId!)!;
    assert.equal(saved.reason, 'workflow:reader_revision');
    assert.equal(saved.content, body.replace(echo, replacement));
    assert.equal(find('review_editor')?.artifacts?.[0]?.id, saved.id);
  } finally { provider.release(); f.close(); }
});

it('application stop propagates to all reader requests without a saved reaction or checkpoint', {timeout:15000}, async () => {
  const provider = new ReadersProvider('none', true), f = setup(provider);
  try {
    const {first, handle} = await reachReader(f); await provider.ready;
    f.app.cancelDraft({projectId:'p', runId:first.runId, operationId:'stop-readers'});
    await handle.result;
    assert.equal(provider.aborted, 3);
    assert.equal(report(f, first.runId).length, 0);
    assert.equal(f.storage.getRun(first.runId)?.status, 'cancelled');
    assert.equal(f.storage.listRunEvents(first.runId).filter(e=>e.type==='run.waiting_user' && e.payload.stage==='review_reader').length, 0);
  } finally { provider.release(); f.close(); }
});

it('a manual edit during reading cannot save a reader review bound to the obsolete body', {timeout:15000}, async () => {
  const provider = new ReadersProvider('none', true), f = setup(provider);
  try {
    const {first, handle} = await reachReader(f); await provider.ready;
    const p = f.storage.inspectProject('p')!;
    const saved = f.app.saveBody({projectId:'p', operationId:'manual', expectedProjectRevision:p.revision,
      baseBodyVersionId:p.latestBodyVersionId!, content:'# 新稿\n\n保留作者新版本。', reason:'manual', actor:{kind:'user', id:'u'} });
    assert.equal(saved.ok, true, JSON.stringify(saved));
    provider.release();
    const result = await handle.result;
    assert.equal(result.ok, false);
    assert.equal(report(f, first.runId).length, 0);
    assert.equal(provider.requests.filter(readerSimulationFixtureIdentity).length, 3, 'save rejection must not rerun all readers');
    assert.match(f.storage.getArtifactVersion(f.storage.inspectProject('p')!.latestBodyVersionId!)!.content, /保留作者新版本/);
  } finally { provider.release(); f.close(); }
});

it('all missing readers fail without an empty report; explicit retry resumes only the reader assignment', {timeout:15000}, async () => {
  const provider = new ReadersProvider('all'), f = setup(provider);
  try {
    const {first, handle} = await reachReader(f);
    const result = await handle.result;
    assert.equal(result.ok, false);
    assert.equal(f.storage.getRun(first.runId)?.stopReason, 'PARALLEL_TEXT_ALL_FAILED');
    assert.equal(report(f, first.runId).length, 0);
    assert.equal(f.storage.listArtifactVersions('p', 'report', `workflow:${first.runId}:central_revision`).length, 0);
    const bridge = createApplicationBridge({service:f.app, workspaceId:'reader-retry', model:{model:'mock', parameters:{}, providerLabel:'test', credentialReference:null}});
    try {
      await bridge.selectSession('p', first.sessionId);
      assert.equal(bridge.getSnapshot().recoverableRuns.find(r=>r.runId===first.runId)?.stopReason, 'PARALLEL_TEXT_ALL_FAILED');
      assert.match(JSON.stringify(bridge.getSnapshot().timelineBySession[first.sessionId]), /模拟读者 Agent 暂时没能完成反馈/);
    } finally { bridge.dispose(); }
    const before = f.storage.listArtifactVersions('p', 'report', `workflow:${first.runId}:review_editor`).map(a=>a.id);
    const publicationBefore = f.storage.listArtifactVersions('p', 'report', `workflow:${first.runId}:review_publish`).map(a=>a.id);
    assert.equal(publicationBefore.length, 0);
    const retry = await f.app.resumeDraft({...f.input, expectedProjectRevision:f.storage.inspectProject('p')!.revision,
      runId:first.runId, operationId:'explicit-retry', decision:'resume'}).result;
    assert.equal(retry.ok, false);
    assert.equal(provider.requests.filter(readerSimulationFixtureIdentity).length, 6);
    assert.deepEqual(f.storage.listArtifactVersions('p', 'report', `workflow:${first.runId}:review_editor`).map(a=>a.id), before);
    assert.deepEqual(f.storage.listArtifactVersions('p', 'report', `workflow:${first.runId}:review_publish`).map(a=>a.id), publicationBefore);
  } finally { f.close(); }
});
