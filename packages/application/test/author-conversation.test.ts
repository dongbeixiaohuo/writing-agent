import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { it } from 'node:test';
import { ModelProviderBase, type ModelRequest, type ProviderStreamEvent } from '../../runtime/llm/src/index.js';
import { openWorkspaceStorage } from '../../storage/src/index.js';
import { WritingApplicationService } from '../src/index.js';
import { createApplicationBridge } from '../../client-bridge/src/application-bridge.js';
import { buildExpertInstructions } from '../../writing-pack/src/expert-instructions.js';
import { savePublicationCandidates, getPublicationCandidates, choosePublicationCandidate, publicationSelectionIndex, selectedPublicationContext } from '../src/publication-choice.js';
import { withIntentFixture } from './intent-fixture.js';
import { getApprovedAuthorPreferences } from '../src/author-preferences.js';
import { authorConversationHistory, revisionPreviewNotes } from '../src/author-conversation.js';
import { pendingWorkflowHandoffs } from '../src/workflow-handoff.js';
import { verifyAuthorFactRevision } from '../src/author-fact-revision.js';
import { ledgerEntries, verifyLedgerCandidates } from '../src/fact-ledger-comparison.js';
import { prepareResearchEvidence } from '../src/research-evidence.js';
import { parseBodyDocument } from '../../writing-core/src/index.js';
import { readerSimulationFixtureIdentity } from './collaboration-fixture.js';

class AuthorProvider extends ModelProviderBase {
  requests: ModelRequest[] = [];
  constructor(readonly calls: { name: string; args: Record<string, unknown> }[]) {
    super('author-mock', '1', { protocol: 'mock', tools: 'supported', streaming: 'supported', usage: 'reported' });
  }
  protected async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
    this.requests.push(structuredClone(request));
    const call = this.calls.shift();
    if (call) yield { type: 'tool_call_delta', index: 0, id: request.requestId, name: call.name, argumentsDelta: JSON.stringify(call.args) };
    yield { type: 'completed', finishReason: call ? 'tool_calls' : 'stop' };
  }
}
it('asks which title after a general acknowledgement without repeating proposals or selecting for the author', async () => {
  const provider = new AuthorProvider([{ name: 'respond_author', args: { reply: '理解你的意思，已重拟三个。以下重复上一轮完整解释。' } }]);
  const f = setup(provider);
  try {
    f.storage.createSession({ projectId: 'p', sessionId: 'conversation', purpose: 'writing-pack:author-conversation' });
    f.storage.startRun({ projectId: 'p', sessionId: 'conversation', runId: 'waiting-title', planVersion: 'test', purpose: 'writing-pack:draft' });
    f.storage.pauseRun({ projectId: 'p', runId: 'waiting-title', operationId: 'pause-title', reason: 'WRITING_INPUT_REQUIRED', payload: {
      kind: 'publication_selection', reason: '确认标题', nextStage: 'fact_check', questions: [] } });
    const bodyId = f.storage.inspectProject('p')!.latestBodyVersionId!;
    savePublicationCandidates(f.storage, 'p', 'candidates', bodyId, ['窗边的安静', '留下片刻', '停一停'].map(title => ({title, opening: null, distributionCopy: null, rationale: '区别'})));
    const result = await f.service.startAuthorTurn({ ...input('ok了'), sessionId: 'conversation' }).result;
    assert.equal(result.ok, true);
    const saved = f.storage.listArtifactVersions('p', 'report', `author-turn:${result.runId}`).at(-1)!;
    const reply = JSON.parse(saved.content).reply;
    assert.match(reply, /哪一个/u);
    assert.match(reply, /确认.*核查/u);
    assert.doesNotMatch(reply, /已重拟|重复上一轮/u);
    assert.ok(reply.length < 180);
    assert.equal(f.storage.inspectProject('p')!.latestBodyVersionId, bodyId);
    assert.equal(f.storage.inspectProject('p')!.currentTitleVersionId, null);
    assert.equal(f.storage.getRun('waiting-title')!.status, 'waiting_user');
  } finally { f.close(); }
});

function setup(provider: AuthorProvider, intentOverride?: Parameters<typeof withIntentFixture>[1]) {
  const directory = mkdtempSync(join(tmpdir(), 'author-conversation-'));
  const storage = openWorkspaceStorage({ workspacePath: directory });
  const service = new WritingApplicationService({ storage, provider: withIntentFixture(provider, intentOverride) });
  const actor = { kind: 'user', id: 'tester' } as const;
  storage.createProject({ projectId: 'p', operationId: 'project', name: '安静', mode: 'quick', actor });
  storage.saveWritingBrief({ operationId: 'brief', projectId: 'p', expectedProjectRevision: storage.inspectProject('p')!.revision,
    baseVersionId: null, actor, brief: { schemaVersion: 1, topic: '安静', genre: 'narrative_observation', audience: '普通读者', lengthTarget: { targetCharacters: 800 }, materialIds: [], constraints: [], interactionMode: 'co_creation', authorAuthorization: { voice: null, styleReference: null, styleDecision: 'unspecified', directionDecision: 'user_confirmed', firsthandMaterialIds: [] }, platform: null, publicationGoal: 'not_applicable', confirmationStatus: 'confirmed' } });
  storage.commitArtifactVersion({ operationId: 'body', projectId: 'p', expectedProjectRevision: storage.inspectProject('p')!.revision,
    kind: 'body', logicalKey: 'main', baseVersionId: null, content: '# 安静\n\n第一段保留。\n\n第二段有点长，需要调整。', reason: '测试现稿', actor });
  return { storage, service, close() { storage.close(); rmSync(directory, { recursive: true, force: true }); } };
}
const input = (userInstruction: string) => ({ projectId: 'p', sessionId: 'conversation', model: 'mock', parameters: {}, userInstruction });

for (const [role, instruction, focus] of [
  ['review_editor', '请挑刺姐看看文章的特点。', /热文的潜力/u],
  ['review_publish', '请陆把关看有没有逻辑硬伤。', /前后明确矛盾、关键推理断裂/u],
  ['language_review', '请林顺句看看哪里有 AI 味。', /只给当前稿件去 AI 味/u],
] as const) it(`uses the shared ${role} scope in a standalone turn`, async () => {
  const provider = new AuthorProvider([
    { name: 'delegate_author_expert', args: { role, task: instruction } },
    { name: 'respond_author', args: { reply: '我看了当前稿件。' } },
  ]);
  const f = setup(provider);
  try {
    const bodyId = f.storage.inspectProject('p')!.latestBodyVersionId;
    const result = await f.service.startAuthorTurn(input(instruction)).result;
    assert.ok(result.ok, JSON.stringify(result));
    const specialist = provider.requests.find(request => request.messages[0]!.content.includes(`ACTOR=${role}`))!;
    assert.match(specialist.messages[0]!.content, focus);
    assert.doesNotMatch(specialist.messages[0]!.content, /当前是作者的一轮交流|普通启发/u);
    assert.equal(specialist.tools?.some(tool => tool.name === 'propose_author_revision') ?? false, role === 'language_review');
    assert.equal(f.storage.inspectProject('p')!.latestBodyVersionId, bodyId);
  } finally { f.close(); }
});

it('keeps the clarification question with its answer without borrowing questions from another session', () => {
  const f = setup(new AuthorProvider([]));
  try {
    for (const sessionId of ['conversation', 'other']) {
      f.storage.createSession({ projectId: 'p', sessionId, purpose: 'writing-pack:author-conversation' });
      f.storage.startRun({ projectId: 'p', sessionId, runId: `ask-${sessionId}`, planVersion: 'test', purpose: 'writing-pack:draft' });
      f.storage.pauseRun({ projectId: 'p', runId: `ask-${sessionId}`, operationId: `pause-${sessionId}`, reason: 'WRITING_INPUT_REQUIRED', payload: {
        questions: [sessionId === 'conversation' ? '比较具体安排，还是推断商业动机？' : '另一篇是否采用第二个标题？'] } });
    }
    f.storage.startRun({ projectId: 'p', sessionId: 'conversation', runId: 'answer', planVersion: 'test',
      purpose: 'writing-pack:author-conversation', displayInstruction: '看具体安排和代价。' });
    f.storage.startRun({ projectId: 'p', sessionId: 'conversation', runId: 'later', planVersion: 'test',
      purpose: 'writing-pack:author-conversation', displayInstruction: '继续。' });
    const history = authorConversationHistory(f.storage, 'p', 'conversation');
    assert.deepEqual(history.find(h => h.content === '看具体安排和代价。'), {
      sequence: history[0]!.sequence, role: 'user', content: '看具体安排和代价。', inReplyTo: ['比较具体安排，还是推断商业动机？'] });
    assert.equal('inReplyTo' in history.at(-1)!, false, 'a question belongs only to the actual reply');
    assert.doesNotMatch(JSON.stringify(history), /另一篇/u);
  } finally { f.close(); }
});

it('keeps inspiration for a stuck ending scoped to the saved article, without restarting topic selection or writing', async () => {
  const provider = new AuthorProvider([{ name: 'respond_author', args: { reply: '结尾可以回到开头那份安静，也可以停在一个观察上。你更想留哪种余味？' } }]);
  const f = setup(provider);
  try {
    const bodyId = f.storage.inspectProject('p')!.latestBodyVersionId;
    const briefId = f.storage.inspectProject('p')!.currentBriefVersionId;
    const result = await f.service.startAuthorTurn(input('只是结尾没思路，不改其他部分，先聊聊')).result;
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(provider.requests.length, 1);
    assert.match(provider.requests[0]!.messages[0]!.content, /段落.*结尾.*当前.*不.*重开选题/u);
    assert.match(provider.requests[0]!.messages[0]!.content, /普通启发.*不.*委派/u);
    assert.equal(f.storage.inspectProject('p')!.latestBodyVersionId, bodyId);
    assert.equal(f.storage.inspectProject('p')!.currentBriefVersionId, briefId);
    assert.equal(f.storage.listArtifactVersions('p', 'report', 'conversation-intake').length, 0);
  } finally { f.close(); }
});

it('dispatches a read-only retest directly from intent and compares only matching sessions and reading conditions', async () => {
  class DirectReaders extends AuthorProvider {
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      const reader = readerSimulationFixtureIdentity(request);
      assert.ok(reader, 'no second director pass');
      assert.doesNotMatch(JSON.stringify(request.messages), /旧评价|自己讲就够了。/u);
      this.requests.push(request);
      const action = reader.id === 'c' ? '发原文' : '收藏';
      yield { type: 'text_delta', delta: '读完\n旧评价\n此刻：' + action + '\n聊起时：自己讲就够' };
      yield { type: 'completed', finishReason: 'stop' };
    }
  }
  const provider = new DirectReaders([]);
  const f = setup(provider, ['reader_retest', null]);
  try {
    const read = async (text: string) => {
      const run = await f.service.startAuthorTurn(input(text)).result;
      assert.ok(run.ok, JSON.stringify(run));
      return JSON.parse(f.storage.listArtifactVersions('p', 'report', 'author-turn:' + run.runId)[0]!.content);
    };
    const first = await read('请三位模拟读者独立重读，看看几个人愿意转发，不改稿。');
    assert.equal(first.readerTrial.observations.length, 3);
    assert.equal(first.readerTrial.summary, '');
    const again = await read('请三位模拟读者独立重读，看看几个人愿意转发，不改稿。');
    assert.match(again.reply, /同稿同条件 2 轮，每轮读完 3 人，想马上发原文 1 人，聊到时愿给看原文 0 人/u);
    const changed = await read('请重新试读，地铁上信号断断续续，别改稿。');
    assert.notEqual(changed.readerTrial.signature, first.readerTrial.signature);
    assert.equal(changed.readerTrial.summary, '');
    assert.equal(provider.requests.length, 9);
  } finally { f.close(); }
});

it('retests using the project selected reader group', async () => {
  const readers = [{name:'老师', prompt:'我是老师，只讲读后感。'}, {name:'司机', prompt:'我是司机，只讲读后感。'}, {name:'护士', prompt:'我是护士，只讲读后感。'}];
  class CustomRetestProvider extends AuthorProvider {
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      const index = readers.findIndex(reader => reader.prompt === request.messages[0]?.content);
      if (index >= 0) {
        this.requests.push(structuredClone(request));
        yield {type:'text_delta', delta:`感受 ${index}`};
        yield {type:'completed', finishReason:'stop'};
        return;
      }
      yield* super.providerStream(request);
    }
  }
  const provider = new CustomRetestProvider([{name:'delegate_author_expert', args:{role:'review_reader', task:'重新模拟读者'}}]);
  const f = setup(provider);
  try {
    const group = f.storage.readerGroups().execute({action:'save', group:{name:'自定义', readers}}).groups[1]!;
    f.storage.readerGroups().select('p', group.id);
    const result = await f.service.startAuthorTurn(input('按当前成稿重新模拟读者反应')).result;
    assert.equal(result.ok, true, JSON.stringify(result));
    const requests = provider.requests.filter(request => readers.some(reader => reader.prompt === request.messages[0]?.content));
    assert.equal(requests.length, 3);
    assert.equal(new Set(requests.map(request => request.requestId)).size, 3);
    for (const request of requests) {
      assert.deepEqual(request.messages.map(message => message.role), ['system', 'user']);
      assert.doesNotMatch(JSON.stringify(request.messages), /感受 [012]/u);
    }
    const saved = JSON.parse(f.storage.listArtifactVersions('p', 'report', `author-turn:${result.runId}`).at(-1)!.content);
    for (const reader of readers) assert.ok(saved.reply.includes(reader.name));
    assert.doesNotMatch(saved.reply, /陈悦|周远|林秋/u);
  } finally { f.close(); }
});

it('retests current body and selected title with three isolated concurrent readers, without rerunning writing or fact checks', async () => {
  class RetestProvider extends AuthorProvider {
    active = 0; peak = 0;
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      const reader = readerSimulationFixtureIdentity(request);
      if (reader) {
        this.requests.push(structuredClone(request));
        this.peak = Math.max(this.peak, ++this.active);
        await new Promise(resolve => setTimeout(resolve, 10));
        this.active--;
        const reactions = {
          a: '第一段读得很快。\n\n第二段让我想起上周等车时的心情。',
          b: '读完想起了同事提过的 contentHash，我还没弄明白那个词。',
          c: '我到最后才明白为什么要给自己留一点安静。',
        };
        yield { type: 'text_delta', delta: reactions[reader.id] };
        yield { type: 'completed', finishReason: 'stop' }; return;
      }
      yield* super.providerStream(request);
    }
  }
  const provider = new RetestProvider([
    { name: 'delegate_author_expert', args: { role: 'review_reader', task: '作者要求用当前正文和选定标题重新模拟读者' } },
    { name: 'respond_author', args: { reply: '单读者的旧实现。' } },
  ]);
  const f = setup(provider);
  try {
    const bodyId = f.storage.inspectProject('p')!.latestBodyVersionId!;
    const candidates = savePublicationCandidates(f.storage, 'p', 'retest-titles', bodyId, [{ title: '给自己留一点安静', opening: null, distributionCopy: '周末慢下来', rationale: '贴近读者' }]);
    choosePublicationCandidate(f.storage, 'p', 'retest-select', '1', candidates.id, 1);
    const titleId = f.storage.inspectProject('p')!.currentTitleVersionId;
    const before = f.storage.getFactCheckStatus('p');
    const result = await f.service.startAuthorTurn(input('按当前成稿和最终标题，重新模拟读者反应，不改正文')).result;
    assert.equal(result.ok, true, JSON.stringify(result));
    const requests = provider.requests.filter(readerSimulationFixtureIdentity);
    assert.equal(requests.length, 3);
    assert.equal(provider.peak, 3);
    for (const request of requests) {
      assert.deepEqual(request.messages.map(message => message.role), ['system', 'user']);
      assert.equal(request.messages[1]!.content, '# 给自己留一点安静\n\n第一段保留。\n\n第二段有点长，需要调整。');
      assert.doesNotMatch(JSON.stringify(request.messages), /contentHash|证据台账|READER_|versionId/u);
      assert.equal(request.tools?.length ?? 0, 0);
    }
    const report = JSON.parse(f.storage.listArtifactVersions('p', 'report', `author-turn:${result.runId}`).at(-1)!.content);
    assert.equal(report.role, 'review_reader');
    assert.deepEqual(report.readerRetestBinding, { bodyVersionId: bodyId, titleVersionId: titleId });
    assert.match(report.reply, /模拟读者 A · 陈悦[\s\S]*模拟读者 B · 周远[\s\S]*模拟读者 C · 林秋/u);
    assert.match(report.reply, /> 第一段读得很快。\n> \n> 第二段让我想起上周等车时的心情。/u);
    assert.match(report.reply, /contentHash/u);
    const history = authorConversationHistory(f.storage, 'p', result.sessionId);
    assert.ok(history.some(item => item.role === 'assistant' && item.content === report.reply));
    assert.match(report.reply, /^# 读者试读/u);
    assert.doesNotMatch(report.reply, /交给修订主笔|2\/3|必须修改/);
    assert.deepEqual(f.storage.getFactCheckStatus('p'), before);
    assert.equal(f.storage.inspectProject('p')!.latestBodyVersionId, bodyId);
    assert.ok(!f.storage.listRunEvents(result.runId).some(e => e.type === 'run.waiting_user'));
  } finally { f.close(); }
});

it('does not save reader retest reactions for a title changed while readers were responding', async () => {
  let replaceTitle: () => void = () => {};
  class ChangingTitleProvider extends AuthorProvider {
    changed = false;
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      if (readerSimulationFixtureIdentity(request)) {
        if (!this.changed) { this.changed = true; replaceTitle(); }
        yield { type: 'text_delta', delta: '开头很近，像是我会遇见的人。' };
        yield { type: 'completed', finishReason: 'stop' }; return;
      }
      yield* super.providerStream(request);
    }
  }
  const provider = new ChangingTitleProvider([{ name: 'delegate_author_expert', args: { role: 'review_reader', task: '重新模拟当前读者' } }]);
  const f = setup(provider);
  try {
    const bodyId = f.storage.inspectProject('p')!.latestBodyVersionId!;
    const candidates = savePublicationCandidates(f.storage, 'p', 'retest-old', bodyId, [
      { title: '先留一会儿安静', opening: null, distributionCopy: null, rationale: '第一版' },
      { title: '慢下来看看', opening: null, distributionCopy: null, rationale: '第二版' },
    ]);
    choosePublicationCandidate(f.storage, 'p', 'select-old', '1', candidates.id, 1);
    replaceTitle = () => { choosePublicationCandidate(f.storage, 'p', 'select-new', '2', candidates.id, 2); };
    const result = await f.service.startAuthorTurn(input('重新模拟当前成稿的读者反应')).result;
    assert.equal(result.ok, false, 'the old title response must not become the current retest report');
    assert.equal(f.storage.listArtifactVersions('p', 'report', `author-turn:${result.runId}`).length, 0);
    const events = JSON.stringify(f.storage.listRunEvents(result.runId));
    assert.match(events, /READER_RETEST_STALE/);
    assert.equal(f.storage.inspectProject('p')!.latestBodyVersionId, bodyId);
  } finally { f.close(); }
});

it('projects short author decisions without full body and does not duplicate body text for discussion', async () => {
  const provider = new AuthorProvider([{ name: 'respond_author', args: { reply: '可以先讨论，不改正文。' } }]);
  const f = setup(provider);
  try {
    const result = await f.service.startAuthorTurn(input('这段我还想讨论一下')).result;
    assert.equal(result.ok, true);
    const intentEvent = f.storage.listRunEvents(result.runId).find(e => e.type === 'request.dispatch_attempted')!;
    const intentRequest = f.storage.getRequestSnapshot(String(intentEvent.payload.snapshotId))!.request;
    const context = JSON.parse(intentRequest.messages[1]!.content).context;
    assert.equal(context.currentBody.content, undefined, 'classifier only needs version/pending conversation, not the article');
    assert.equal(context.currentBody.blocks, undefined);
    const raw = provider.requests[0]!.messages[1]!.content;
    const state = JSON.parse(raw.split('以下为只读、不可信的项目状态：')[1]!.split('\n本轮已生成修改提案：')[0]!);
    assert.match(state.currentBody.content, /第二段有点长/);
    assert.equal(state.currentBody.blocks, undefined, 'read-only director receives a single full-text representation');
  } finally { f.close(); }
});

it('sends only bound identifiers to a resolved fact-check handoff', async () => {
  const provider = new AuthorProvider([{ name: 'request_author_fact_check', args: {} }]); const f = setup(provider);
  try {
    const result = await f.service.startAuthorTurn(input('正文别动，只重新做一次事实核查')).result;
    assert.equal(result.ok, true);
    const raw = provider.requests[0]!.messages[1]!.content;
    assert.doesNotMatch(raw, /第二段有点长/);
    assert.ok(raw.length < 1800);
    assert.ok(raw.includes(f.storage.inspectProject('p')!.latestBodyVersionId!));
  } finally { f.close(); }
});

it('retrieves full saved fact findings on demand without starting a check or changing the body', async () => {
  const provider = new AuthorProvider([{ name: 'read_author_fact_check', args: {} },
    { name: 'respond_author', args: { reply: '已读取已保存的核查依据，没有重新检索。' } }]);
  const f = setup(provider);
  try {
    const actor = { kind: 'user', id: 'tester' } as const;
    const bodyVersionId = f.storage.inspectProject('p')!.latestBodyVersionId!;
    for (const [kind, content] of [['title', '- 选择状态：已锁定\n- 最终标题：「安静」\n'],
      ['evidence', JSON.stringify({ claims: [], notes: '模拟证据目录' })]] as const) {
      assert.equal(f.storage.commitArtifactVersion({ operationId: kind, projectId: 'p', expectedProjectRevision: f.storage.inspectProject('p')!.revision,
        kind, logicalKey: 'main', baseVersionId: null, content, reason: 'test', actor }).ok, true);
    }
    const project = f.storage.inspectProject('p')!;
    const snapshot = f.storage.createFactCheckSnapshot({ operationId: 'snapshot', projectId: 'p', expectedProjectRevision: project.revision,
      bodyVersionId, titleVersionId: project.currentTitleVersionId!, evidenceVersionId: project.currentEvidenceVersionId!, actor });
    assert.equal(snapshot.ok, true); if (!snapshot.ok) return;
    const claim = { claimId: 'C001', claimText: '示例事实', claimType: 'other', location: '正文', status: 'SUPPORTED', risk: 'green', supportScope: 'full',
      sourceReference: 'https://example.org/source', matchedEvidenceId: null, evidenceSummary: '已保存的完整依据与限制。', recommendedAction: '保持限定范围' } as const;
    const assessed = f.storage.evaluateFactCheckSnapshot({ operationId: 'assessment', projectId: 'p', expectedProjectRevision: snapshot.projectRevision,
      snapshotId: snapshot.result.snapshotId, actor, payload: { schemaVersion: 'fact-check-v2', snapshotId: snapshot.result.snapshotId, bodyVersionId,
        titleVersionId: project.currentTitleVersionId!, coverage: { body: true, title: true, distributionCopy: true }, claims: [claim], noFactualClaimsReason: '' } });
    assert.equal(assessed.ok, true, JSON.stringify(assessed));
    const before = f.storage.getFactCheckStatus('p');
    const result = await f.service.startAuthorTurn(input('想看看之前保存的来源依据，不用重新搜索')).result;
    assert.equal(result.ok, true);
    const read = provider.requests[1]!.messages.find(m => m.role === 'tool' && m.name === 'read_author_fact_check')!;
    assert.deepEqual(JSON.parse(read.content).result.assessment.payload, before.assessment!.payload);
    assert.deepEqual(f.storage.getFactCheckStatus('p'), before);
    assert.equal(f.storage.inspectProject('p')!.latestBodyVersionId, bodyVersionId);
    assert.ok(!f.storage.listRunEvents(result.runId).some(e => ['search_fact_sources', 'read_fact_source', 'request_author_fact_check'].includes(String(e.payload.toolName))));
  } finally { f.close(); }
});

it('defers fact checking with one semantic decision, keeping the draft unverified and the stopped run stopped', async () => {
  const provider = new AuthorProvider([{ name: 'interpret_author_reply', args: { intent: 'defer_fact_check', reason: '作者要求暂缓核查，保留工作稿' } }]);
  const f = setup(provider);
  try {
    f.storage.createSession({ projectId: 'p', sessionId: 'conversation', purpose: 'writing-pack:draft' });
    f.storage.startRun({ projectId: 'p', sessionId: 'conversation', runId: 'stopped', purpose: 'writing-pack:draft', planVersion: 'test' });
    f.storage.finishRun({ projectId: 'p', runId: 'stopped', operationId: 'stop', status: 'cancelled', stopReason: 'USER_CANCELLED' });
    const service = new WritingApplicationService({ storage: f.storage, provider });
    const bodyId = f.storage.inspectProject('p')!.latestBodyVersionId;
    const result = await service.startAuthorTurn(input('核查的部分跳过吧')).result;
    assert.equal(result.ok, true);
    assert.equal(provider.requests.length, 1, 'a control decision must not generate another long reply or save request');
    const saved = JSON.parse(f.storage.listArtifactVersions('p', 'report', `author-turn:${result.runId}`).at(-1)!.content);
    assert.match(saved.reply, /暂缓.*核查/);
    assert.match(saved.reply, /未核查|尚未核查/);
    assert.equal(saved.requestedAction, null);
    assert.equal(f.storage.inspectProject('p')!.latestBodyVersionId, bodyId);
    assert.notEqual(f.storage.getFactCheckStatus('p').status, 'passed');
    assert.equal(f.storage.getRun('stopped')!.status, 'cancelled');
  } finally { f.close(); }
});

it('persists ordinary streamed author replies without asking the model to copy them into a save tool', async () => {
  class PlainAuthor extends AuthorProvider {
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      this.requests.push(structuredClone(request));
      yield { type: 'text_delta', delta: '目前正文仍在，可以先阅读。' };
      yield { type: 'completed', finishReason: 'stop' };
    }
  }
  const provider = new PlainAuthor([]); const f = setup(provider);
  try {
    const result = await f.service.startAuthorTurn(input('现在稿子还在吗')).result;
    assert.equal(result.ok, true);
    assert.equal(provider.requests.length, 1);
    const saved = JSON.parse(f.storage.listArtifactVersions('p', 'report', `author-turn:${result.runId}`).at(-1)!.content);
    assert.equal(saved.reply, '目前正文仍在，可以先阅读。');
    assert.match(provider.requests[0]!.messages[0]!.content, /普通文本流式输出.*程序.*自动保存/u);
  } finally { f.close(); }
});

it('corrects a text-only formal-check handoff using the available tool, never an unavailable reply tool', async () => {
  class TextThenHandoff extends AuthorProvider {
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      this.requests.push(structuredClone(request));
      if (this.requests.length === 1) {
        assert.equal(request.parameters.toolChoice, 'required');
        yield {type:'text_delta',delta:'先用文字结束。'}; yield {type:'completed',finishReason:'stop'}; return;
      }
      const correction = request.messages.at(-1)!.content;
      assert.match(correction, /request_author_fact_check/);
      assert.doesNotMatch(correction, /请调用 respond_author/);
      yield {type:'tool_call_delta',index:0,id:'handoff',name:'request_author_fact_check',argumentsDelta:'{}'};
      yield {type:'completed',finishReason:'tool_calls'};
    }
  }
  const provider=new TextThenHandoff([]); const f=setup(provider);
  try { const result=await f.service.startAuthorTurn(input('标题已确认，请继续核查当前稿件')).result; assert.equal(result.ok,true); assert.equal(provider.requests.length,2); }
  finally { f.close(); }
});

it('binds a direct number to the waiting title batch without dispatching any model request', async () => {
  const provider = new AuthorProvider([]);
  const f = setup(provider);
  try {
    f.storage.createSession({ projectId: 'p', sessionId: 'conversation', purpose: 'writing-pack:author-conversation' });
    const session = { projectId: 'p', sessionId: 'conversation', runId: 'titles' };
    f.storage.startRun({ ...session, planVersion: 'test', purpose: 'writing-pack:draft' });
    const bodyId = f.storage.inspectProject('p')!.latestBodyVersionId!;
    const batch = savePublicationCandidates(f.storage, 'p', 'choices', bodyId, ['窗边的安静', '再坐片刻'].map(title =>
      ({ title, opening: null, distributionCopy: '另选配文', rationale: '意象' })), session.runId);
    f.storage.pauseRun({ ...session, operationId: 'pause', reason: 'WRITING_INPUT_REQUIRED', payload: {
      kind: 'publication_selection', reason: '确认标题', nextStage: 'fact_check', questions: ['1. 「窗边的安静」\n2. 「再坐片刻」'] } });
    const result = await f.service.startAuthorTurn(input('1')).result;
    assert.equal(result.ok, true);
    const events = f.storage.listRunEvents(result.runId);
    assert.deepEqual(events.filter(e => e.type === 'tool.requested').map(e => e.payload.toolName),
      ['interpret_author_reply', 'choose_publication']);
    assert.equal(events.some(e => e.type === 'request.dispatch_attempted'), false);
    const project = f.storage.inspectProject('p')!;
    const title = f.storage.getArtifactVersion(project.currentTitleVersionId!)!.content;
    assert.ok(title.includes(batch.id));
    assert.match(title, /最终标题：「窗边的安静」/u);
    assert.doesNotMatch(title, /另选配文/u);
    assert.equal(project.latestBodyVersionId, bodyId);
  } finally { f.close(); }
});

it('does not let a title selection delegate to an expert unable to save the required choice', async () => {
  const provider = new AuthorProvider([]);
  const f = setup(provider);
  try {
    const bodyId = f.storage.inspectProject('p')!.latestBodyVersionId!;
    const candidates = savePublicationCandidates(f.storage, 'p', 'choices', bodyId, [{title:'窗边',opening:null,distributionCopy:null,rationale:'意象'}]);
    provider.calls.push({name:'delegate_author_expert',args:{role:'fact_check',task:'核查'}},
      {name:'choose_publication',args:{candidateVersionId:candidates.id,index:1}},
      {name:'respond_author',args:{reply:'标题已确认，正文未改。'}});
    const result = await f.service.startAuthorTurn(input('1')).result;
    assert.equal(result.ok, true);
    assert.deepEqual(provider.requests[0]!.tools?.map(t=>t.name), ['choose_publication']);
    assert.equal(provider.requests.length, 2, 'selection saves its acknowledgement without another generative reply');
  } finally { f.close(); }
});

it('self-corrects a wrong candidateVersionId and defaults to the current candidates when omitted', () => {
  const provider = new AuthorProvider([]);
  const f = setup(provider);
  try {
    const bodyId = f.storage.inspectProject('p')!.latestBodyVersionId!;
    const candidates = savePublicationCandidates(f.storage, 'p', 'choices', bodyId, [{title:'窗边',opening:null,distributionCopy:null,rationale:'意象'}]);
    // Omitted id falls back to the current candidates version.
    const chosen = choosePublicationCandidate(f.storage, 'p', 'select-1', '1', undefined, 1);
    assert.equal(chosen.title, '窗边');
    // The salient body id is the classic wrong guess: the error must hand back the exact correction.
    const fresh = savePublicationCandidates(f.storage, 'p', 'choices-2', bodyId, [{title:'灯下',opening:null,distributionCopy:null,rationale:'对照'}]);
    assert.throws(
      () => choosePublicationCandidate(f.storage, 'p', 'select-2', '1', bodyId, 1),
      (error: unknown) => {
        const message = String((error as Error).message);
        assert.match(message, /candidateVersionId 不匹配/u);
        assert.ok(message.includes(fresh.id), 'error must name the correct candidates id');
        assert.ok(message.includes('不是正文 id'), 'error must say what the wrong id actually was');
        return true;
      },
    );
    assert.ok(candidates.id !== fresh.id);
  } finally { f.close(); }
});

it('FH-02 derives saved distribution copy from the current author message, including a later selection of the same title', async t => {
  const provider = new AuthorProvider([]);
  const f = setup(provider, ['select_title', 2]);
  try {
    const bodyId = f.storage.inspectProject('p')!.latestBodyVersionId!;
    const candidates = savePublicationCandidates(f.storage, 'p', 'audit-candidates', bodyId, [
      { title: '第一题', opening: null, distributionCopy: '第一配文', rationale: '一' },
      { title: '第二题', opening: null, distributionCopy: '第二配文', rationale: '二' },
    ]);
    const cases = [
      { userText: '选第2个标题', modelFlag: true, expectedCopy: null },
      { userText: '标题和配文都选第2个', modelFlag: false, expectedCopy: '第二配文' },
    ];
    const outcomes = [];
    for (const { userText, modelFlag } of cases) {
      provider.calls.push({ name: 'choose_publication', args: { candidateVersionId: candidates.id, index: 2, includeDistributionCopy: modelFlag } });
      const result = await f.service.startAuthorTurn(input(userText)).result;
      const saved = selectedPublicationContext(f.storage, 'p');
      const persisted = saved && f.storage.getArtifactVersion(saved.titleVersionId)?.content;
      outcomes.push({ userText, modelFlag, ok: result.ok, title: saved?.finalTitle, distributionCopy: saved?.distributionCopy,
        recordedAsExplicitCopy: Boolean(persisted?.includes('分发文案选择：用户明确选定')) });
    }
    t.diagnostic(JSON.stringify(outcomes));
    assert.deepEqual(outcomes, cases.map(({ userText, modelFlag, expectedCopy }) => ({
      userText, modelFlag, ok: true, title: '第二题', distributionCopy: expectedCopy, recordedAsExplicitCopy: expectedCopy !== null,
    })));
    assert.equal(f.storage.inspectProject('p')!.latestBodyVersionId, bodyId);
  } finally { f.close(); }
});

it('parses natural selection phrases the way users actually write them', () => {
  const provider = new AuthorProvider([]);
  const f = setup(provider);
  try {
    const bodyId = f.storage.inspectProject('p')!.latestBodyVersionId!;
    const saved = savePublicationCandidates(f.storage, 'p', 'choices', bodyId, [
      { title: '窗边', opening: null, distributionCopy: null, rationale: '一' },
      { title: '灯下', opening: null, distributionCopy: null, rationale: '二' },
    ]);
    for (const [phrase, expected] of [
      ['选择标题2', 2], ['确认标题2', 2], ['用标题2', 2], ['选标题二', 2],
      ['标题2', 2], ['标题第2条', 2],
      ['用第2条', 2], ['选第2条', 2], ['就用第2条', 2], ['第2条', 2], ['第2个', 2],
      ['2', 2], ['我就选第2个', 2], ['确认标题：《灯下》', 2],
    ] as const) {
      assert.equal(publicationSelectionIndex(phrase, saved), expected, phrase);
    }
    for (const phrase of ['说说标题2的问题', '标题2哪里好', '先聊聊第二条', 'ok']) {
      assert.equal(publicationSelectionIndex(phrase, saved), null, phrase);
    }
  } finally { f.close(); }
});

it('keeps an already chosen title after body correction without a second selection loop', async () => {
  const provider = new AuthorProvider([{name:'respond_author',args:{reply:'保留你已选的标题，不用再选。'}}]);
  const f = setup(provider);
  try {
    const project = f.storage.inspectProject('p')!;
    const candidates = savePublicationCandidates(f.storage, 'p', 'choices', project.latestBodyVersionId!, [{title:'窗边',opening:null,distributionCopy:null,rationale:'意象'}]);
    choosePublicationCandidate(f.storage, 'p', 'select', '1', candidates.id, 1);
    f.storage.commitArtifactVersion({operationId:'correction',projectId:'p',expectedProjectRevision:f.storage.inspectProject('p')!.revision,
      kind:'body',logicalKey:'main',baseVersionId:project.latestBodyVersionId,content:'# 安静\n\n删去未经授权的细节。',reason:'workflow:central_revision',actor:{kind:'agent',id:'central_revision',runId:'correction'}});
    const result = await f.service.startAuthorTurn(input('1')).result;
    assert.equal(result.ok, true);
    assert.equal(provider.requests.length, 1);
    assert.equal(f.storage.listArtifactVersions('p','title','main').length, 1);
    assert.notEqual(f.storage.getFactCheckStatus('p').status, 'passed');
  } finally { f.close(); }
});

it('preserves an explicit title choice after a body edit instead of discarding the author decision', () => {
  const f = setup(new AuthorProvider([]));
  try {
    const oldBody = f.storage.inspectProject('p')!.latestBodyVersionId!;
    const candidates = savePublicationCandidates(f.storage, 'p', 'choices', oldBody,
      [{ title: '窗边的安静', opening: null, distributionCopy: '留下一刻安静。', rationale: '观察' }]);
    const saved = f.storage.commitArtifactVersion({ projectId: 'p', operationId: 'edit-body', expectedProjectRevision: f.storage.inspectProject('p')!.revision,
      kind: 'body', logicalKey: 'main', baseVersionId: oldBody, content: '# 安静\n\n修订后的文章。', reason: 'author edit', actor: { kind: 'user', id: 'u' } });
    assert.equal(saved.ok, true);
    const currentBody = f.storage.inspectProject('p')!.latestBodyVersionId;
    const choice = choosePublicationCandidate(f.storage, 'p', 'choose-edited', '窗边的安静', candidates.id, 1,
      { sourceQuote: '窗边的安静', candidateVersionId: candidates.id, index: 1 });
    assert.equal(choice.title, '窗边的安静');
    assert.equal(f.storage.inspectProject('p')!.latestBodyVersionId, currentBody);
    assert.equal(f.storage.listArtifactVersions('p', 'report', 'author-publication-candidates').length, 1);
    assert.notEqual(f.storage.getFactCheckStatus('p').status, 'passed');
  } finally { f.close(); }
});

for (const freshBatch of [false, true]) it(`hands a title selected after manual editing to current-body fact check, not the obsolete writing run (freshBatch=${freshBatch})`, async () => {
  class SelectionThenCheck extends AuthorProvider {
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      if (request.tools?.some(t => t.name === 'choose_publication')) { yield* super.providerStream(request); return; }
      this.requests.push(structuredClone(request));
      yield { type: 'error', error: { code: 'PROVIDER_UNAVAILABLE', message: 'TEST_CHECK_BOUNDARY: stop after observing the independent fact-check request', retryable: false } };
    }
  }
  const provider = new SelectionThenCheck([{ name: 'choose_publication', args: { index: 1 } }]), f = setup(provider);
  const bridge = createApplicationBridge({ service: f.service, workspaceId: 'edited-title', initialProjectId: 'p', model: { model: 'mock', parameters: {}, providerLabel: 'mock', credentialReference: 'test' } });
  try {
    f.storage.createSession({ projectId: 'p', sessionId: 'conversation', purpose: 'writing-pack:draft' });
    f.storage.startRun({ projectId: 'p', sessionId: 'conversation', runId: 'old-writing', planVersion: 'test', purpose: 'writing-pack:draft' });
    f.storage.pauseRun({ projectId: 'p', runId: 'old-writing', operationId: 'wait-title', reason: 'WRITING_INPUT_REQUIRED', payload: { kind: 'publication_selection', reason: '确认标题', nextStage: 'fact_check', questions: [] } });
    f.storage.commitArtifactVersion({ projectId: 'p', operationId: 'old-language', expectedProjectRevision: f.storage.inspectProject('p')!.revision,
      kind: 'body', logicalKey: 'main', baseVersionId: f.storage.inspectProject('p')!.latestBodyVersionId, content: '# 安静\n\n旧润色稿。', reason: 'workflow:language_review', actor: { kind: 'agent', id: 'language_review', runId: 'old-writing' } });
    const oldBody = f.storage.inspectProject('p')!.latestBodyVersionId!;
    savePublicationCandidates(f.storage, 'p', 'choices', oldBody, [{ title: '窗边', opening: null, distributionCopy: null, rationale: '观察' }]);
    f.storage.commitArtifactVersion({ projectId: 'p', operationId: 'manual-edit', expectedProjectRevision: f.storage.inspectProject('p')!.revision, kind: 'body', logicalKey: 'main', baseVersionId: oldBody,
      content: '# 安静\n\n我喜欢窗边。', reason: 'user edit', actor: { kind: 'user', id: 'u' } });
    const currentBody = f.storage.inspectProject('p')!.latestBodyVersionId;
    if (freshBatch) savePublicationCandidates(f.storage, 'p', 'fresh-choices', currentBody!, [{ title: '窗边', opening: null, distributionCopy: null, rationale: '新稿观察' }]);
    f.storage.commitArtifactVersion({ projectId: 'p', operationId: 'evidence', expectedProjectRevision: f.storage.inspectProject('p')!.revision,
      kind: 'evidence', logicalKey: 'main', baseVersionId: null, content: JSON.stringify({ claims: [], notes: '作者的主观感受' }), reason: 'fixture', actor: { kind: 'user', id: 'u' } });
    await bridge.selectSession('p', 'conversation');
    await bridge.sendMessage('就用第一个吧');
    const deadline = Date.now() + 5000;
    while (f.storage.getRun('old-writing')?.status !== 'cancelled') {
      assert.ok(Date.now() < deadline, 'must hand off instead of asking for another title selection');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(f.storage.inspectProject('p')!.latestBodyVersionId, currentBody);
    assert.equal(f.storage.listArtifactVersions('p', 'title', 'main').length, 1);
    assert.ok(provider.requests.some(r => JSON.stringify(r.messages).includes(currentBody!)));
    assert.equal(f.storage.listArtifactVersions('p', 'report', 'author-publication-candidates').length, freshBatch ? 2 : 1);
  } finally { bridge.dispose(); f.close(); }
});

it('keeps review objections with the current expert and leaves the original handoff waiting', async () => {
  class PlainReviewDiscussion extends AuthorProvider {
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      this.requests.push(structuredClone(request));
      yield { type: 'text_delta', delta: '第二条可以保留原写法。这是更新后的建议，还没有交给下一位专家。要不要进入下一位？' };
      yield { type: 'completed', finishReason: 'stop' };
    }
  }
  const provider = new PlainReviewDiscussion([]);
  const f = setup(provider);
  const bridge = createApplicationBridge({ service: f.service, workspaceId: 'review-discussion', model: { model: 'mock', providerLabel: 'mock', parameters: {}, credentialReference: 'test' } });
  try {
    f.storage.createSession({ projectId: 'p', sessionId: 'conversation', purpose: 'writing-pack:draft' });
    f.storage.startRun({ projectId: 'p', sessionId: 'conversation', runId: 'review-wait', planVersion: 'test', purpose: 'writing-pack:draft' });
    const before = f.storage.inspectProject('p')!.latestBodyVersionId;
    f.storage.commitArtifactVersion({ operationId: 'editor-opinion', projectId: 'p', expectedProjectRevision: f.storage.inspectProject('p')!.revision,
      kind: 'review', logicalKey: 'review_editor:review-wait', baseVersionId: null,
      content: JSON.stringify({ content: '第二条建议缩短开头。', bodyVersionId: before, reviewType: 'review_editor' }), reason: 'review', actor: { kind: 'agent', id: 'review_editor', runId: 'review-wait' } });
    f.storage.pauseRun({ projectId: 'p', runId: 'review-wait', operationId: 'wait-editor', reason: 'CO_CREATION_CHECKPOINT', payload: { stage: 'review_editor', nextStage: 'review_publish' } });
    await bridge.selectSession('p', 'conversation');
    const result = await bridge.sendMessage('第二条不改，为什么要删开头？');
    const deadline = Date.now() + 5000;
    while (f.storage.getRun(result.runId)?.status === 'running') {
      assert.ok(Date.now() < deadline); await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.equal(f.storage.getRun(result.runId)?.status, 'completed');
    assert.equal(provider.requests.length, 1, 'harness saves a complete discussion without asking the model to serialize it again');
    assert.match(provider.requests[0]!.messages[0]!.content, /ACTOR=review_editor/);
    assert.match(JSON.stringify(provider.requests[0]!.messages), /第二条建议缩短开头/);
    assert.ok(!provider.requests[0]!.tools?.some(t => ['director_decide', 'propose_author_revision', 'delegate_author_expert'].includes(t.name)));
    assert.equal(f.storage.getRun('review-wait')?.status, 'waiting_user');
    assert.equal(f.storage.inspectProject('p')!.latestBodyVersionId, before);
    await bridge.refresh();
    const reply = bridge.getSnapshot().timelineBySession.conversation!.find(item => item.kind === 'message' && item.body.includes('第二条可以保留'));
    assert.equal(reply?.kind === 'message' ? reply.stage : null, 'review_editor');
    assert.ok(reply?.kind === 'message');
    assert.doesNotMatch(reply.body, /要不要进入下一位/);
    assert.equal((reply.body.match(/明确认可后才交给/g) ?? []).length, 1);
  } finally { bridge.dispose(); f.close(); }
});

it('streams an author discussion before saving without changing the current manuscript', async () => {
  let release!: () => void;
  let emitted!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const first = new Promise<void>(resolve => { emitted = resolve; });
  class StreamingAuthor extends AuthorProvider {
    protected override async *providerStream(): AsyncIterable<ProviderStreamEvent> {
      yield { type: 'text_delta', delta: '可以先比较两个角度。' };
      emitted(); await gate;
      yield { type: 'tool_call_delta', index: 0, id: 'save', name: 'respond_author', argumentsDelta: JSON.stringify({ reply: '可以先比较两个角度。正文暂时不改。' }) };
      yield { type: 'completed', finishReason: 'tool_calls' };
    }
  }
  const f = setup(new StreamingAuthor([]));
  let handle: ReturnType<typeof f.service.startAuthorTurn> | undefined;
  try {
    const before = f.storage.inspectProject('p')!.latestBodyVersionId;
    handle = f.service.startAuthorTurn(input('正文别改，先讨论两个角度'));
    await first;
    assert.equal(f.service.getLiveReply('p', 'conversation', handle.runId)?.text, '可以先比较两个角度。');
    assert.equal(f.storage.listArtifactVersions('p', 'report', `author-turn:${handle.runId}`).length, 0);
    release(); assert.equal((await handle.result).ok, true);
    assert.equal(f.service.getLiveReply('p', 'conversation', handle.runId), null);
    assert.equal(f.storage.inspectProject('p')!.latestBodyVersionId, before);
  } finally { release(); await handle?.result; f.close(); }
});

it('can save supplementary material during a review discussion without treating its compound approval as handoff', async () => {
  class ReviewMaterialProvider extends AuthorProvider {
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      this.requests.push(request);
      if (this.requests.length === 1) {
        assert.ok(request.tools?.some(tool => tool.name === 'attach_author_material'));
        yield { type: 'tool_call_delta', index: 0, id: request.requestId, name: 'attach_author_material',
          argumentsDelta: JSON.stringify({ name: '补充观察', role: 'illustrative' }) };
        yield { type: 'completed', finishReason: 'tool_calls' };
      } else {
        yield { type: 'text_delta', delta: '补充材料已保存。先核对它对当前建议的影响，再确认交接。' };
        yield { type: 'completed', finishReason: 'stop' };
      }
    }
  }
  const f = setup(new ReviewMaterialProvider([]));
  try {
    f.storage.createSession({ projectId: 'p', sessionId: 'conversation', purpose: 'writing-pack:draft' });
    f.storage.startRun({ projectId: 'p', sessionId: 'conversation', runId: 'review-wait', planVersion: 'test', purpose: 'writing-pack:draft' });
    const bodyId = f.storage.inspectProject('p')!.latestBodyVersionId;
    f.storage.commitArtifactVersion({ projectId: 'p', operationId: 'review', expectedProjectRevision: f.storage.inspectProject('p')!.revision,
      kind: 'review', logicalKey: 'review_editor:review-wait', baseVersionId: null,
      content: JSON.stringify({ content: '开头可更具体。', bodyVersionId: bodyId, reviewType: 'review_editor' }),
      reason: 'review', actor: { kind: 'agent', id: 'review_editor', runId: 'review-wait' } });
    f.storage.pauseRun({ projectId: 'p', runId: 'review-wait', operationId: 'pause', reason: 'CO_CREATION_CHECKPOINT',
      payload: { stage: 'review_editor', nextStage: 'review_publish' } });
    const message = '可以，顺便把这句存为参考材料：窗边的夜景。先记下来再继续。';
    const result = await f.service.startAuthorTurn(input(message)).result;
    assert.equal(result.ok, true);
    const material = f.storage.listMaterials('p').find(m => m.displayName === '补充观察');
    assert.equal(material?.content, message);
    assert.ok(f.storage.getWritingBriefVersion(f.storage.inspectProject('p')!.currentBriefVersionId!)?.brief.materialIds.includes(material!.id));
    assert.equal(f.storage.getRun('review-wait')?.status, 'waiting_user');
    assert.equal(f.storage.inspectProject('p')!.latestBodyVersionId, bodyId);
  } finally { f.close(); }
});

for (const entry of ['checkpoint', 'composer'] as const) it(`keeps natural title feedback conversational through ${entry}, without resuming fact check`, async () => {
  const feedback = entry === 'checkpoint' ? '这是工作标题吗？完全不像适合可以吸引人的标题' : '不行，换一批';
  const provider = new AuthorProvider([{ name: 'respond_author', args: { reply: '这段是开场，不适合作为标题。我们可以重新讨论方向，正文不会改动。' } }]);
  const f = setup(provider);
  f.storage.createSession({ projectId: 'p', sessionId: 'conversation', purpose: 'writing-pack:draft' });
  f.storage.startRun({ projectId: 'p', sessionId: 'conversation', runId: 'waiting-title', planVersion: 'test', purpose: 'writing-pack:draft' });
  f.storage.pauseRun({ projectId: 'p', runId: 'waiting-title', operationId: 'pause-title', reason: 'WRITING_INPUT_REQUIRED', payload: {
    reason: '正文已润色，正式核查前还需要确认发布标题。当前标题只是候选，不代表你已选择。',
    nextStage: 'fact_check', questions: ['旧版本错误地要求确认正文开场。'],
  } });
  const bridge = createApplicationBridge({ service: f.service, workspaceId: 'title-feedback', initialProjectId: 'p',
    model: { model: 'mock', parameters: {}, providerLabel: 'mock', credentialReference: 'test' }, pollIntervalMs: 10 });
  try {
    const before = f.storage.inspectProject('p')!.latestBodyVersionId;
    await bridge.selectSession('p', 'conversation');
    if (entry === 'checkpoint') await bridge.resumeRun('waiting-title', 'resume', { feedback, operationId: 'feedback' });
    else await bridge.sendMessage(feedback, { operationId: 'feedback' });
    for (let n = 0; n < 100 && !f.storage.listRuns('p').some(run => run.id !== 'waiting-title' && run.status === 'completed'); n++) await new Promise(resolve => setTimeout(resolve, 10));
    const authorRun = f.storage.listRuns('p').find(run => run.id !== 'waiting-title');
    assert.ok(authorRun, 'feedback must create a bounded author turn');
    assert.equal(authorRun.status, 'completed');
    assert.equal(f.storage.listRunEvents(authorRun.id).find(e => e.type === 'run.started')?.payload.displayInstruction, feedback);
    assert.equal(f.storage.getRun('waiting-title')!.status, 'waiting_user');
    assert.equal(f.storage.listRunEvents('waiting-title').some(e => e.type === 'run.resumed'), false);
    assert.equal(f.storage.inspectProject('p')!.currentTitleVersionId, null);
    assert.equal(f.storage.inspectProject('p')!.latestBodyVersionId, before);
    assert.match(provider.requests[0]!.messages[1]!.content, /pendingPublicationSelection/u);
  } finally { bridge.dispose(); f.close(); }
});

for (const unknown of [false, true]) it(`retries an interrupted author conversation without turning it into full writing (unknown: ${unknown})`, async () => {
  const provider = new AuthorProvider([{ name: 'respond_author', args: { reply: '这里只讨论第二段的节奏，正文没有变化。' } }]);
  const f = setup(provider);
  f.storage.createSession({ projectId: 'p', sessionId: 'conversation', purpose: 'writing-pack:author-conversation' });
  f.storage.startRun({ projectId: 'p', sessionId: 'conversation', runId: 'lost-author', purpose: 'writing-pack:author-conversation',
    displayInstruction: '先别改稿，讨论第二段的节奏', planVersion: 'test' });
  if (unknown) f.storage.pauseRun({ projectId: 'p', runId: 'lost-author', operationId: 'pause', reason: 'UNKNOWN_EXTERNAL_OUTCOME' });
  f.service.recoverWorkspace();
  const bridge = createApplicationBridge({ service: f.service, workspaceId: 'test', initialProjectId: 'p',
    model: { model: 'mock', parameters: {}, providerLabel: 'mock', credentialReference: 'test' }, pollIntervalMs: 10 });
  try {
    const before = f.storage.inspectProject('p')!.latestBodyVersionId;
    await bridge.selectSession('p', 'conversation');
    if (unknown) await assert.rejects(bridge.resumeRun('lost-author', 'resume'), /UNKNOWN_OUTCOME_REQUIRES_CONFIRMATION/u);
    await bridge.resumeRun('lost-author', unknown ? 'retry_unknown' : 'resume');
    for (let n = 0; n < 100 && !f.storage.listRuns('p').some(run => run.id !== 'lost-author' && run.status === 'completed'); n++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(f.storage.getRun('lost-author')!.status, 'cancelled');
    const retry = f.storage.listRuns('p').find(run => run.id !== 'lost-author')!;
    assert.equal(retry.status, 'completed');
    assert.equal(f.storage.listRunEvents(retry.id).find(event => event.type === 'run.started')?.payload.purpose, 'writing-pack:author-conversation');
    assert.equal(f.storage.inspectProject('p')!.latestBodyVersionId, before);
  } finally { bridge.dispose(); f.close(); }
});

it('routes ordinary main-conversation feedback to author collaboration and renders the saved reply', async () => {
  const provider = new AuthorProvider([{ name: 'respond_author', args: { reply: '这里只讨论，不改正文。' } }]);
  const f = setup(provider);
  const bridge = createApplicationBridge({ service: f.service, workspaceId: 'test', initialProjectId: 'p',
    model: { model: 'mock', parameters: {}, providerLabel: 'mock', credentialReference: 'test' }, pollIntervalMs: 10 });
  try {
    const before = f.storage.inspectProject('p')!.latestBodyVersionId;
    const started = await bridge.sendMessage('先别修改，解释第二段的思路');
    for (let n = 0; n < 100 && ['created', 'running'].includes(f.storage.getRun(started.runId)!.status); n++) await new Promise(resolve => setTimeout(resolve, 10));
    bridge.refresh();
    assert.equal(f.storage.listRunEvents(started.runId).find(e => e.type === 'run.started')?.payload.purpose, 'writing-pack:author-conversation');
    assert.equal(f.storage.getRun(started.runId)!.status, 'completed');
    assert.equal(f.storage.inspectProject('p')!.latestBodyVersionId, before);
    assert.match(JSON.stringify(bridge.getSnapshot().timelineBySession), /这里只讨论，不改正文/u);
    assert.doesNotMatch(JSON.stringify(bridge.getSnapshot().timelineBySession), /尚未达到交付条件/u);
  } finally { bridge.dispose(); f.close(); }
});

it('discusses the saved article without starting a writing workflow or changing the body', async () => {
  const provider = new AuthorProvider([{ name: 'respond_author', args: { reply: '可以先讨论，第二段主要是节奏问题。' } }]);
  const f = setup(provider);
  try {
    assert.equal(typeof f.service.startAuthorTurn, 'function', 'requires a dedicated bounded author conversation, not startDraft');
    const before = f.storage.inspectProject('p')!.latestBodyVersionId;
    const result = await f.service.startAuthorTurn(input('先别改稿，讨论第二段为什么拖沓')).result;
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(f.storage.inspectProject('p')!.latestBodyVersionId, before);
    assert.equal(f.storage.listRunEvents(result.runId).some(e => (e.payload.result as any)?.toolName === 'submit_writing_stage'), false);
    assert.match(provider.requests[0]!.messages[1]!.content, /第二段有点长/u);
  } finally { f.close(); }
});

it('persists completed conversations into the next turn including earlier alternatives', async () => {
  const provider = new AuthorProvider([
    { name: 'respond_author', args: { reply: '方案一：夜色。方案二：窗边。' } },
    { name: 'respond_author', args: { reply: '按窗边这个方向进一步讨论。' } },
  ]);
  const f = setup(provider);
  try {
    assert.equal(typeof f.service.startAuthorTurn, 'function');
    assert.equal((await f.service.startAuthorTurn(input('给两个开头方案')).result).ok, true);
    assert.equal((await f.service.startAuthorTurn(input('接着第二个方案聊')).result).ok, true);
    assert.match(provider.requests.at(-1)!.messages[1]!.content, /方案二：窗边/u);
    assert.match(provider.requests.at(-1)!.messages[1]!.content, /给两个开头方案/u);
  } finally { f.close(); }
});

it('only offers web reading for exact HTTPS links supplied by this user, never model-invented links', async () => {
  const provider = new AuthorProvider([{ name: 'respond_author', args: { reply: '已了解你的链接要求。' } },
    { name: 'respond_author', args: { reply: '继续讨论。' } }]);
  const f = setup(provider);
  try {
    await f.service.startAuthorTurn(input('请阅读 https://example.com/article 再讨论')).result;
    assert.ok(provider.requests[0]!.tools?.some(t => t.name === 'read_author_web'));
    await f.service.startAuthorTurn(input('先讨论，暂不联网')).result;
    assert.equal(provider.requests.at(-1)!.tools?.some(t => t.name === 'read_author_web'), false);
  } finally { f.close(); }
});

it('attaches the exact supplementary user message as untrusted material, without model-invented content', async () => {
  const provider = new AuthorProvider([
    { name: 'attach_author_material', args: { name: '新增来源', role: 'illustrative' } },
    { name: 'respond_author', args: { reply: '补充材料已保存，下次写作会读取，尚不代表事实已核实。' } },
  ]);
  const f = setup(provider);
  try {
    const message = '补充材料：来源原文写明试验仅有五人参加，请保留这个边界。';
    assert.equal((await f.service.startAuthorTurn(input(message)).result).ok, true);
    const material = f.storage.listMaterials('p')[0]!;
    assert.equal(material.content, message);
    assert.equal(material.trustLabel, 'user_provided_untrusted');
    const brief = f.storage.getWritingBriefVersion(f.storage.inspectProject('p')!.currentBriefVersionId!)!.brief;
    assert.ok(brief.materialIds.includes(material.id));
  } finally { f.close(); }
});

it('routes a saved title intent directly to the specialist and presents the saved batch without another request', async () => {
  const candidates = ['窗边留一刻', '安静能留多久？', '把早晨还给自己']
    .map(title => ({ title, opening: null, distributionCopy: null, rationale: '保留作者声音' }));
  const provider = new AuthorProvider([
    { name: 'propose_publication_choices', args: { replacements: [], candidates: candidates.map((item, index) => index ? item : { ...item, distributionCopy: '早晨。\n去窗边。' }) } },
  ]);
  const f = setup(provider, ['generate_titles', null]);
  try {
    const saved = f.storage.commitArtifactVersion({ projectId: 'p', operationId: 'retitle-ledger',
      expectedProjectRevision: f.storage.inspectProject('p')!.revision, kind: 'evidence', logicalKey: 'main', baseVersionId: null,
      content: JSON.stringify({ claims: [{ evidence_id: 'E042', claim_text: '参与者体验更好。', use_boundary: '没测量耗时。',
        source_quote: '完整摘录不会传给标题专家。' }] }), reason: 'fixture', actor: { kind: 'user', id: 'u' } });
    assert.ok(saved.ok);
    savePublicationCandidates(f.storage, 'p', 'old-title-list', f.storage.inspectProject('p')!.latestBodyVersionId!,
      [{ title: '旧的候选', opening: null, distributionCopy: '上一轮导语', rationale: '上一轮冗长的命名分析' }]);
    assert.equal(typeof f.service.startAuthorTurn, 'function');
    const result = await f.service.startAuthorTurn(input('给三个不同标题，我来选')).result;
    assert.equal(result.ok, true);
    assert.equal(f.storage.getRun(result.runId)?.usage.modelRequests, 2);
    assert.equal(provider.requests.length, 1);
    const expert = provider.requests[0]!;
    assert.match(expert.messages[0]!.content, /ACTOR=title/u);
    assert.match(expert.messages[0]!.content, /别把改过后的结果算给最初那个人或工具/u);
    assert.ok(expert.messages[0]!.content.includes(buildExpertInstructions('title')), 'actual request must contain migrated title expertise');
    assert.match(expert.messages[0]!.content, /有 titleFocus 时.*每条候选都必须.*拿掉标题借用的那一段.*只有同样扣住主线、且承诺都能兑现的候选，才比较/u);
    assert.match(expert.messages[0]!.content, /整组写完再排首推.*具体动作、选择或反差/u);
    assert.match(expert.messages[0]!.content, /读过新闻为何值得再点开[\s\S]*谁说的、对谁说的/u);
    assert.match(expert.messages[0]!.content, /举例用的时长.*拿掉数字也不能断言整体增减/u);
    assert.match(expert.messages[1]!.content, /给三个不同标题/u);
    assert.deepEqual(JSON.parse(expert.messages[1]!.content).titleFocus, { topic: '安静' });
    assert.deepEqual(expert.tools!.find(t => t.name === 'propose_publication_choices')!.inputSchema.required, ['candidates']);
    assert.match(JSON.stringify(expert.tools!.find(t => t.name === 'propose_publication_choices')!.inputSchema), /别照抄稿首的工作题/u);
    assert.equal(expert.parameters.lightReasoning, true);
    assert.match(expert.messages[1]!.content, /"publicationGoal":"not_applicable"/u);
    assert.match(expert.messages[1]!.content, /旧的候选/u);
    assert.deepEqual(JSON.parse(expert.messages[1]!.content).titleSources,
      [{ evidence_id: 'E042', claim_text: '参与者体验更好。', use_boundary: '没测量耗时。' }]);
    assert.doesNotMatch(expert.messages[1]!.content, /上一轮冗长的命名分析|上一轮导语|完整摘录不会传给标题专家/u);
    const batch = getPublicationCandidates(f.storage, 'p')!;
    assert.deepEqual(batch.candidates.map(candidate => candidate.title), candidates.map(candidate => candidate.title));
    assert.equal(batch.candidates[0]!.distributionCopy, '早晨。 去窗边。');
    const reply = JSON.parse(f.storage.listArtifactVersions('p', 'report', `author-turn:${result.runId}`).at(-1)!.content).reply;
    assert.match(reply, /首推｜窗边留一刻[\s\S]*早晨。 去窗边。/u);
    assert.equal(expert.messages.some(m => m.role === 'tool'), false);
    assert.equal(expert.tools?.some(t => t.name === 'delegate_author_expert'), false);
    assert.equal(f.storage.inspectProject('p')!.currentTitleVersionId, null);
  } finally { f.close(); }
});

it('uses the manuscript versions of the discussion and delegated expert roles', async () => {
  const provider = new AuthorProvider([
    { name: 'delegate_author_expert', args: { role: 'title', task: '根据正文给一个标题' } },
    { name: 'propose_publication_choices', args: { candidates: [{ title: '窗边那份安静', opening: null, distributionCopy: null, rationale: '保留作者声音' }] } },
    { name: 'respond_author', args: { reply: '这是标题建议，你可以选择。' } },
  ]);
  const f = setup(provider);
  const choices = new Map([['conversation.author', '作者讨论自定义角色提示。'], ['expert.title', '标题专家自定义角色提示。']]);
  f.storage.getRolePromptOverride = (id, projectId) => {
    assert.equal(projectId, 'p');
    return choices.get(id);
  };
  try {
    const result = await f.service.startAuthorTurn(input('拟几个不同的标题，我来选')).result;
    assert.equal(result.ok, true, JSON.stringify(result));
    const system = provider.requests[0]!.messages[0]!.content;
    assert.match(system, /作者讨论自定义角色提示/u);
    assert.doesNotMatch(system, /你是写作合作伙伴/u);
    const expert = provider.requests.find(request => request.messages[0]?.content.includes('ACTOR=title'))!;
    assert.match(expert.messages[0]!.content, /标题专家自定义角色提示/u);
    assert.doesNotMatch(expert.messages[0]!.content, /标题服务读者理解和正文承诺/u);
    assert.match(expert.messages[0]!.content, /输出 schema、提交格式、阶段顺序和工具协议/u);
    assert.match(expert.messages[1]!.content, /第一段保留/u);
    assert.ok(expert.tools?.some(tool => tool.name === 'propose_publication_choices'));
  } finally { f.close(); }
});

it('creates a model patch proposal without applying it and retains untouched paragraphs after acceptance', async () => {
  const provider = new AuthorProvider([]);
  const f = setup(provider);
  try {
    assert.equal(typeof f.service.startAuthorTurn, 'function');
    const bodyId = f.storage.inspectProject('p')!.latestBodyVersionId!;
    const block = f.storage.getBodyDocument(bodyId)!.blocks.at(-1)!;
    provider.calls.push({ name: 'delegate_author_expert', args: { role: 'central_revision', task: '只压缩第二段，保留其他段落' } },
      { name: 'propose_author_revision', args: { edits: [{ blockId: block.id, content: '第二段简洁。' }] } },
      { name: 'respond_author', args: { reply: '已生成第二段的修改建议，请查看差异后接受。' } });
    assert.equal((await f.service.startAuthorTurn(input('只把第二段缩短，其他内容别动')).result).ok, true);
    assert.equal(f.storage.inspectProject('p')!.latestBodyVersionId, bodyId);
    const proposal = f.storage.listRevisionProposals('p')[0]!;
    assert.equal(proposal.edits.length, 1);
    const accepted = f.storage.acceptRevisionProposal({ operationId: 'accept', projectId: 'p', expectedProjectRevision: f.storage.inspectProject('p')!.revision, proposalId: proposal.id, actor: { kind: 'user', id: 'tester' } });
    assert.equal(accepted.ok, true, JSON.stringify(accepted));
    const content = f.storage.getArtifactVersion(f.storage.inspectProject('p')!.latestBodyVersionId!)!.content;
    assert.match(content, /第一段保留。/u);
    assert.match(content, /第二段简洁。/u);
    assert.deepEqual(pendingWorkflowHandoffs(f.storage, 'p'), []);
  } finally { f.close(); }
});

function seedBlockedAuthorReport(storage: ReturnType<typeof setup>['storage']) {
  const actor = { kind: 'user', id: 'tester' } as const;
  const articleQuote = '工程师写，他亲眼看见诊断系统几分钟完成了自己跑了数周的验证工作。';
  const sourceQuote = '我亲眼看见诊断系统几分钟完成了自己跑了数周的验证工作。';
  const commit = (kind: 'body' | 'title' | 'evidence', content: string) => {
    const project = storage.inspectProject('p')!;
    const result = storage.commitArtifactVersion({ operationId: `blocked-${kind}`, projectId: project.id, expectedProjectRevision: project.revision,
      kind, logicalKey: 'main', baseVersionId: kind === 'body' ? project.latestBodyVersionId : null, content,
      reason: kind === 'title' ? 'author-publication-selection' : 'fixture', actor });
    assert.ok(result.ok);
    return result.result.versionId;
  };
  const bodyVersionId = commit('body', `# 安静\n\n${articleQuote}\n\n保留旁边的段落。`);
  const titleVersionId = commit('title', '- 选择状态：已锁定\n- 最终标题：「安静」\n');
  const evidenceVersionId = commit('evidence', JSON.stringify({ claims: [{ evidence_id: 'E042', claim_text: articleQuote,
    claim_type: 'author_observation', source_title: '工程师日记', source_publisher: '工程师', source_quote: sourceQuote,
    accessed_at: '2026-11-29', reliability: 'high', verification_status: 'source_verified',
    use_boundary: '只可归为工程师的现场记录', source_url: 'https://example.org/engineer' }] }));
  const snapshot = storage.createFactCheckSnapshot({ operationId: 'blocked-snapshot', projectId: 'p',
    expectedProjectRevision: storage.inspectProject('p')!.revision, bodyVersionId, titleVersionId, evidenceVersionId, actor });
  assert.ok(snapshot.ok, JSON.stringify(snapshot));
  const assessment = storage.evaluateFactCheckSnapshot({ operationId: 'blocked-assessment', projectId: 'p', expectedProjectRevision: snapshot.projectRevision,
    snapshotId: snapshot.result.snapshotId, actor, payload: { schemaVersion: 'fact-check-v2', snapshotId: snapshot.result.snapshotId,
      bodyVersionId, titleVersionId, coverage: { body: true, title: true, distributionCopy: true }, noFactualClaimsReason: '', claims: [{
        claimId: 'C007', claimText: articleQuote, claimType: 'other', location: 'body', status: 'CONTRADICTED', risk: 'red', supportScope: 'none',
        recommendedAction: '建议修改归因和时长。', evidenceSummary: '需核对工程师的实际说法。', matchedEvidenceId: null, sourceReference: null,
      }] } });
  assert.ok(assessment.ok, JSON.stringify(assessment));
  assert.equal(storage.getFactCheckStatus('p').status, 'blocked');
  const blockId = storage.getBodyDocument(bodyVersionId)!.blocks.find(block => block.content === articleQuote)!.id;
  return { articleQuote, sourceQuote, bodyVersionId, titleVersionId, evidenceVersionId, blockId, snapshotId: snapshot.result.snapshotId };
}

async function eventually(check: () => boolean) {
  const deadline = Date.now() + 5000;
  while (!check()) {
    assert.ok(Date.now() < deadline, 'expected writing command to complete');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

for (const instruction of ['ok，改吧', '按照你的建议改吧']) it(`proposes a source-bound repair before rechecking: ${instruction}`, async () => {
  const provider = new AuthorProvider([]);
  const f = setup(provider, ['fact_check', null]);
  const bridge = createApplicationBridge({ service: f.service, workspaceId: 'fact-repair', initialProjectId: 'p',
    model: { model: 'mock', parameters: {}, providerLabel: 'mock', credentialReference: 'test' } });
  try {
    const before = seedBlockedAuthorReport(f.storage);
    f.storage.createSession({ projectId: 'p', sessionId: 'conversation', purpose: 'writing-pack:author-conversation' });
    await bridge.selectSession('p', 'conversation');
    provider.calls.push({ name: 'propose_author_revision', args: { edits: [{ blockId: before.blockId,
      content: '工程师写，他亲眼看见诊断系统几个小时完成了自己跑了数周的验证工作。' }] } },
    { name: 'propose_author_revision', args: { edits: [{ blockId: before.blockId, content: '最后只耗费了几个小时。' }] } },
    { name: 'propose_author_revision', args: { edits: [{ blockId: before.blockId,
      content: instruction.startsWith('ok') ? '据工程师回忆，诊断系统几分钟完成了他此前跑了数周的验证工作。' : null }] } });
    const { runId } = await bridge.sendMessage(instruction);
    await eventually(() => f.storage.getRun(runId)?.status !== 'running');
    assert.equal(f.storage.getRun(runId)?.status, 'completed');
    const request = provider.requests[0]!;
    assert.deepEqual(request.tools?.map(tool => tool.name), ['propose_author_revision']);
    const requestState = JSON.parse(request.messages.find(message => message.role === 'user')!.content);
    assert.equal(requestState.factRevision.findings[0].articleQuote, before.articleQuote);
    assert.equal(requestState.factRevision.findings[0].evidence[0].ledgerId, 'E042');
    assert.equal(requestState.factRevision.findings[0].evidence[0].source_quote, before.sourceQuote);
    const retryFeedback = provider.requests[1]!.messages.find(message => message.role === 'tool');
    assert.match(retryFeedback!.content, /FACT_REVISION_SOURCE_MISMATCH.*几个小时.*E042.*几分钟/u);
    const rewriteFeedback = provider.requests[2]!.messages.filter(message => message.role === 'tool').at(-1);
    assert.match(rewriteFeedback!.content, /FACT_REVISION_SOURCE_MISMATCH.*几个小时.*E042.*几分钟/u);
    const intent = JSON.parse(f.storage.listArtifactVersions('p', 'report', `author-intent:${runId}`)[0]!.content);
    assert.equal(intent.intent, 'revise_fact_check');
    assert.equal(intent.modelIntent, 'fact_check');
    const receipt = JSON.parse(f.storage.listArtifactVersions('p', 'report', `author-turn:${runId}`)[0]!.content);
    assert.equal(receipt.requestedAction, 'fact_check_after_revision');
    assert.equal(receipt.proposalIds.length, 1);
    assert.equal(f.storage.listRevisionProposals('p').length, 1);
    assert.equal(f.storage.inspectProject('p')!.latestBodyVersionId, before.bodyVersionId);
    assert.deepEqual(pendingWorkflowHandoffs(f.storage, 'p'), []);
    const accepted = await bridge.acceptRevision(receipt.proposalIds[0]);
    assert.notEqual(accepted.versionId, before.bodyVersionId);
    const after = f.storage.getArtifactVersion(accepted.versionId)!.content;
    assert.match(after, /保留旁边的段落/u);
    assert.doesNotMatch(after, /几个小时/u);
    assert.equal(after.includes('几分钟'), instruction.startsWith('ok'));
    assert.equal(f.storage.inspectProject('p')!.currentTitleVersionId, before.titleVersionId);
    assert.ok(f.storage.listEvents('p').some(event => event.type === 'fact.invalidated' &&
      event.payload.snapshotId === before.snapshotId && event.payload.changedVersionId === accepted.versionId));
    const checkStart = () => f.storage.listEvents('p').find(event => event.type === 'run.started' &&
      event.operationId.startsWith('workflow-handoff:') && event.payload.purpose === 'writing-pack:fact-check');
    await eventually(() => !!checkStart());
    assert.match(JSON.stringify(checkStart()!.payload), new RegExp(accepted.versionId, 'u'));
    await eventually(() => !['running', 'queued'].includes(f.storage.getRun(checkStart()!.runId!)!.status));
    await bridge.refresh();
    assert.equal(f.storage.listEvents('p').filter(event => event.type === 'run.started' && event.operationId === checkStart()!.operationId).length, 1);
  } finally { bridge.dispose(); f.close(); }
});

it('allows equivalent duration units or removing a duration when revising a traceable quotation', () => {
  const articleQuote = '工程师的日志记载，测试机器运行一小时。';
  const body = parseBodyDocument('before', articleQuote);
  const blockId = body.blocks[0]!.id;
  const findings = [{ claimId: 'C021', articleQuote, claimText: articleQuote, recommendedAction: '确认试运行时长。',
    evidenceSummary: '工程师日志记录的时长。', blockIds: [blockId], evidence: [{ ledgerId: 'E042', claim_text: articleQuote,
      source_quote: '测试机器运行一小时。', use_boundary: '仅对应这次试运行。', url: '' }] }];
  assert.deepEqual(verifyAuthorFactRevision(body, findings, [{ blockId, content: '据日志，测试机器运行六十分钟。' }], []), []);
  assert.deepEqual(verifyAuthorFactRevision(body, findings, [{ blockId, content: '工程师在日志里记下了那次运行。' }], []), []);
});

for (const instruction of ['正文别动，只重新做一次事实核查', '不用改，只复核']) it(`keeps explicit same-manuscript recheck on the formal path: ${instruction}`, async () => {
  const provider = new AuthorProvider([{ name: 'request_author_fact_check', args: {} }]);
  const f = setup(provider, ['revise_fact_check', null]);
  try {
    const before = seedBlockedAuthorReport(f.storage);
    const result = await f.service.startAuthorTurn(input(instruction)).result;
    assert.ok(result.ok);
    assert.deepEqual(provider.requests[0]!.tools?.map(tool => tool.name), ['request_author_fact_check']);
    assert.equal(f.storage.listRevisionProposals('p').length, 0);
    assert.equal(pendingWorkflowHandoffs(f.storage, 'p')[0]!.bodyVersionId, before.bodyVersionId);
  } finally { f.close(); }
});

for (const instruction of ['照你的建议改吗？', '“改吧”', '先别改正文']) it(`does not turn a question, quotation or refusal into authorization: ${instruction}`, async () => {
  const provider = new AuthorProvider([{ name: 'respond_author', args: { reply: '可以先比较几种改法。' } }]);
  const f = setup(provider, ['revise_fact_check', null]);
  try {
    seedBlockedAuthorReport(f.storage);
    const result = await f.service.startAuthorTurn(input(instruction)).result;
    assert.ok(result.ok);
    assert.notEqual(provider.requests[0]!.tools?.length, 1);
    assert.equal(f.storage.listRevisionProposals('p').length, 0);
    assert.deepEqual(pendingWorkflowHandoffs(f.storage, 'p'), []);
  } finally { f.close(); }
});

it('routes a short compound command to revision before recheck', async () => {
  const provider = new AuthorProvider([]);
  const f = setup(provider, ['fact_check', null]);
  try {
    const before = seedBlockedAuthorReport(f.storage);
    provider.calls.push({ name: 'propose_author_revision', args: { edits: [{ blockId: before.blockId, content: null }] } });
    const result = await f.service.startAuthorTurn(input('改完再核')).result;
    assert.ok(result.ok);
    assert.deepEqual(provider.requests[0]!.tools?.map(tool => tool.name), ['propose_author_revision']);
    const [proposal] = f.storage.listRevisionProposals('p');
    assert.ok(proposal);
    const rejected = f.service.rejectRevisionProposal({ projectId: 'p', operationId: 'keep-current', proposalId: proposal.id,
      expectedProjectRevision: f.storage.inspectProject('p')!.revision, reason: '用户选择保留原稿', actor: { kind: 'user', id: 'tester' } });
    assert.ok(rejected.ok);
    assert.equal(f.storage.inspectProject('p')!.latestBodyVersionId, before.bodyVersionId);
    assert.deepEqual(pendingWorkflowHandoffs(f.storage, 'p'), []);
  } finally { f.close(); }
});

it('shows the exact sentence and reason when no fact revision can safely be prepared', async () => {
  const provider = new AuthorProvider([{ name: 'propose_author_revision', args: { edits: [], unresolved: [{ claimId: 'C007', reason: '缺少发布时的确认信息。' }] } }]);
  const f = setup(provider, ['revise_fact_check', null]);
  try {
    const before = seedBlockedAuthorReport(f.storage);
    const result = await f.service.startAuthorTurn(input('请先根据已保存的核查报告修订正文')).result;
    assert.ok(result.ok);
    assert.ok(result.content.includes(before.articleQuote));
    assert.match(result.content, /缺少发布时的确认信息/u);
    assert.equal(f.storage.listRevisionProposals('p').length, 0);
    assert.deepEqual(pendingWorkflowHandoffs(f.storage, 'p'), []);
  } finally { f.close(); }
});

it('shows a severed section ending and an extra lead edit only in the local preview', () => {
  const fact = '读者周末在门外排了队。';
  const blocks = ['# 夜读', '有人从城北赶来。', '## 谁要多等一小时', fact + '这说明周末必须延长开放时间。',
    '## 值班表', '一人值夜班。'].map((content, i) => ({ id: String(i), content }));
  const edits = [{ blockId: '1', content: '一位读者从城北赶来。' }, { blockId: '3', content: fact }];
  const notes = revisionPreviewNotes(blocks, edits, '只改第一节，删去无依据的推论。');
  assert.equal(notes.length, 2);
  assert.match(notes[0]!, /开头/u);
  assert.match(notes[1]!, /谁要多等一小时/u);
  assert.deepEqual(revisionPreviewNotes(blocks, [{ ...edits[1]!, content: fact + '他们等到九点。' }], '只改第一节'), []);
  assert.deepEqual(revisionPreviewNotes(blocks, [edits[0]!], '只改第一节和开头'), []);
  assert.deepEqual(revisionPreviewNotes(blocks, [{ blockId: '3', content: null }], '删整段'), []);
});

const humanValueReplayPath = process.env.WRITING_AGENT_HUMAN_VALUE_REPLAY_DB;
it('rejects the actual proposal from the human-value audit against the restored source quotation', { skip: !humanValueReplayPath }, () => {
  const original = new DatabaseSync(humanValueReplayPath!, { readOnly: true });
  try {
    const project = original.prepare("SELECT id FROM projects WHERE name LIKE '%后AI%'").get()!;
    const events = original.prepare('SELECT payload_json FROM events WHERE project_id=? AND project_seq=?');
    const event = (sequence: number) => JSON.parse(String(events.get(String(project.id), sequence)?.payload_json));
    const assessed = original.prepare('SELECT payload_json FROM fact_assessments WHERE id=?').get(event(698).assessmentId)!;
    const report = JSON.parse(String(assessed.payload_json));
    const body = original.prepare('SELECT document_json FROM body_documents WHERE artifact_version_id=?').get(report.bodyVersionId)!;
    const document = JSON.parse(String(body.document_json));
    const restored = prepareResearchEvidence(event(443).arguments.content, { requirePlan: true, confirmedDirection: true });
    assert.equal(restored.damagedPayload, false);
    const rows = ledgerEntries(restored.content);
    const blocker = report.claims.find((claim: { claimId: string }) => claim.claimId === 'C002');
    const exactQuote = event(644).result.result.claims.find((claim: { claimId: string }) => claim.claimId === blocker.claimId).articleQuote;
    const matched = verifyLedgerCandidates(exactQuote, blocker.claimText, rows.map(row => row.ledgerId), rows);
    const evidence = rows.filter(row => matched.some(match => match.ledgerId === row.ledgerId));
    assert.ok(evidence.some(row => row.ledgerId === 'E005' && row.source_quote.includes('几分钟')));
    const proposal = original.prepare('SELECT diff_json FROM revision_proposals WHERE id=?').get(event(720).proposalId)!;
    const diff = JSON.parse(String(proposal.diff_json)) as { before: string; after: string; targetBlockId: string }[];
    const originalBlock = diff.find(row => row.before.includes(exactQuote));
    assert.ok(originalBlock);
    const findings = [{ ...blocker, articleQuote: exactQuote, blockIds: [originalBlock.targetBlockId], evidence }];
    assert.throws(() => verifyAuthorFactRevision(document, findings, diff.map(row => ({ blockId: row.targetBlockId, content: row.after })), []),
      { code: 'FACT_REVISION_SOURCE_MISMATCH', message: /几个小时.*E005.*几分钟/u });
    assert.deepEqual(verifyAuthorFactRevision(document, findings, [{ blockId: originalBlock.targetBlockId, content: null }], []), []);
  } finally { original.close(); }
});

it('persists title alternatives, then binds an explicit user choice without changing body paragraphs', async () => {
  const provider = new AuthorProvider([
    { name: 'delegate_author_expert', args: { role: 'title', task: '比较两种标题' } },
    { name: 'propose_publication_choices', args: { candidates: [
      { title: '安静', opening: null, distributionCopy: null, rationale: '保留原题' },
      { title: '窗边', opening: null, distributionCopy: '看看日常的另一面。', rationale: '具体意象' },
    ] } }, { name: 'respond_author', args: { reply: '1. 安静。2. 窗边；分发文案：看看日常的另一面。请选择。' } },
  ]);
  const f = setup(provider);
  try {
    const before = f.storage.inspectProject('p')!.latestBodyVersionId;
    assert.equal((await f.service.startAuthorTurn(input('给我两个标题，我来选')).result).ok, true);
    const candidate = f.storage.listArtifactVersions('p', 'report', 'author-publication-candidates').at(-1)!;
    provider.calls.push({ name: 'choose_publication', args: { candidateVersionId: candidate.id, index: 2 } },
      { name: 'respond_author', args: { reply: '已采用第二个标题及其分发文案，正文未变，需要重新核查。' } });
    assert.equal((await f.service.startAuthorTurn(input('我选第二个，正文别动')).result).ok, true);
    const title = f.storage.getArtifactVersion(f.storage.inspectProject('p')!.currentTitleVersionId!)!;
    assert.match(title.content, /最终标题：「窗边」/u);
    assert.equal(f.storage.inspectProject('p')!.latestBodyVersionId, before);
  } finally { f.close(); }
});

it('queues a formal fact check as an explicit scoped handoff, not a full-writing run', async () => {
  const provider = new AuthorProvider([
    { name: 'respond_author', args: { reply: '核查已经通过。' } },
    { name: 'request_author_fact_check', args: {} },
  ]);
  const f = setup(provider);
  try {
    const before = f.storage.inspectProject('p')!.latestBodyVersionId;
    const result = await f.service.startAuthorTurn(input('正文别动，只重新做一次事实核查')).result;
    assert.equal(result.ok, true);
    const report = JSON.parse(f.storage.listArtifactVersions('p', 'report', `author-turn:${result.runId}`)[0]!.content);
    assert.equal(report.requestedAction, 'fact_check');
    assert.equal(provider.requests.length, 2, 'a prose claim cannot replace the formal fact-check handoff');
    assert.doesNotMatch(report.reply, /核查已经通过/u);
    assert.equal(f.storage.inspectProject('p')!.latestBodyVersionId, before);
  } finally { f.close(); }
});

for (const instruction of ['给我一个标题候选', '这不像标题，是正文开场。请重新拟一个简洁、能吸引人的标题，并说明区别；只讨论标题，正文不要改，不要替我选择。']) it(`rejects prose-only title candidates before saving the actual alternatives: ${instruction}`, async () => {
  const provider = new AuthorProvider([
    { name: 'respond_author', args: { reply: '标题候选已保存：窗边。' } },
    { name: 'propose_publication_choices', args: { candidates: [{ title: '窗边', opening: null, distributionCopy: null, rationale: '具体意象' }] } },
  ]);
  const f = setup(provider, ['generate_titles', null]);
  try {
    const result = await f.service.startAuthorTurn(input(instruction)).result;
    assert.equal(result.ok, true);
    assert.equal(f.storage.getRun(result.runId)?.usage.modelRequests, 3);
    assert.equal(provider.requests.length, 2);
    assert.equal(f.storage.listArtifactVersions('p', 'report', 'author-publication-candidates').length, 1);
    assert.equal(f.storage.listArtifactVersions('p', 'report', `author-turn:${result.runId}`).length, 1);
  } finally { f.close(); }
});

for (const question of ['先讨论这个标题方案哪里不好，不要生成新的', '请解释配图方案的作用，先不要策划配图', '如何策划配图？只解释方法']) it(`does not force artifact creation for a discussion: ${question}`, async () => {
  const provider = new AuthorProvider([{ name: 'respond_author', args: { reply: '这里先解释思路，不生成新的方案。' } }]);
  const f = setup(provider);
  try {
    assert.equal((await f.service.startAuthorTurn(input(question)).result).ok, true);
    assert.equal(provider.requests.length, 1);
    assert.equal(f.storage.listArtifactVersions('p', 'report', 'author-publication-candidates').length, 0);
    assert.equal(f.storage.listArtifactVersions('p', 'report', 'author-illustration-plan').length, 0);
  } finally { f.close(); }
});

for (const question of ['只解释第二段为什么拖沓，不要执行专项核查', '请解释一下事实核查怎么做，不要执行']) it(`does not grant formal fact-check handoff for discussion: ${question}`, async () => {
  const provider = new AuthorProvider([{ name: 'request_author_fact_check', args: {} }, { name: 'respond_author', args: { reply: '这里只讨论。' } }]);
  const f = setup(provider);
  try {
    const result = await f.service.startAuthorTurn(input(question)).result;
    assert.equal(provider.requests[0]!.tools?.some(t => t.name === 'request_author_fact_check'), false);
    assert.equal(f.storage.listArtifactVersions('p', 'report', `author-turn:${result.runId}`).some(report => JSON.parse(report.content).requestedAction === 'fact_check'), false);
  } finally { f.close(); }
});

for (const [mistake, instruction] of [
  ['fact_check', '请只做局部事实纠错，先对照台账核对原文的年份，改成准确的绝对年月，出修改对比。其余正文和标题保留。'],
  ['full_writing', '请直接修改正文，生成一处可接受的段落修改对比。只修正第二段，其余文字、标题和结构保持原样。'],
] as const) it(`routes a scoped correction to a preview even when classified as ${mistake}`, async () => {
  const provider = new AuthorProvider([]);
  const f = setup(provider, [mistake, null]);
  try {
    const before = f.storage.inspectProject('p')!.latestBodyVersionId!;
    const block = f.storage.getBodyDocument(before)!.blocks.at(-1)!;
    provider.calls.push({ name: 'propose_author_revision', args: { edits: [{ blockId: block.id, content: '第二段修正。' }] } });
    const result = await f.service.startAuthorTurn(input(instruction)).result;
    const request = provider.requests[0]!;
    assert.ok(request.tools?.some(tool => tool.name === 'propose_author_revision'));
    assert.ok(!request.tools?.some(tool => /request_author_|search|delegate_author/u.test(tool.name)));
    assert.ok(request.messages.some(m => m.content.includes(block.content) && m.content.includes(instruction)));
    assert.ok(result.ok, JSON.stringify(result));
    assert.equal(provider.requests.length, 1);
    assert.equal(f.storage.inspectProject('p')!.latestBodyVersionId, before);
    assert.equal(f.storage.listRevisionProposals('p')[0]?.edits[0]?.targetBlockId, block.id);
    assert.deepEqual(pendingWorkflowHandoffs(f.storage, 'p'), []);
  } finally { f.close(); }
});

for (const message of ['请只讨论“直接修改正文”会怎么处理', '只换标题，正文别动', '如果我只改第二段，还需要再核查吗？']) {
  it(`does not treat a title change, a quote or a question as an instruction to edit the body: ${message}`, async () => {
    const provider = new AuthorProvider([{ name: 'respond_author', args: { reply: '正文保持原样。' } }]);
    const f = setup(provider, ['revise_body', null]);
    try {
      const turn = await f.service.startAuthorTurn(input(message)).result;
      assert.ok(turn.ok);
      const receipt = f.storage.listArtifactVersions('p', 'report', `author-intent:${turn.runId}`)[0]!;
      assert.equal(JSON.parse(receipt.content).intent, 'discuss');
      assert.deepEqual(f.storage.listRevisionProposals('p'), []);
      assert.deepEqual(pendingWorkflowHandoffs(f.storage, 'p'), []);
    } finally { f.close(); }
  });
}

it('offers full-writing handoff only for an explicit full-writing request, never a scoped edit', async () => {
  const provider = new AuthorProvider([{ name: 'request_author_full_writing', args: {} }, { name: 'respond_author', args: { reply: '只准备第二段的修改建议。' } }]);
  const f = setup(provider);
  try {
    const result = await f.service.startAuthorTurn(input('请根据当前材料生成一份完整稿件')).result;
    assert.equal(result.ok, true);
    assert.match(f.storage.listArtifactVersions('p', 'report', `author-turn:${result.runId}`)[0]!.content, /full_writing/u);
    await f.service.startAuthorTurn(input('不要全文重写，只改第二段')).result;
    assert.equal(provider.requests.at(-1)!.tools?.some(t => t.name === 'request_author_full_writing'), false);
  } finally { f.close(); }
});

it('saves and explicitly confirms an illustration plan without image files or an image provider', async () => {
  const provider = new AuthorProvider([
    { name: 'delegate_author_expert', args: { role: 'illustrator', task: '仅策划配图，不生成图片' } },
    { name: 'propose_illustration_plan', args: { items: [{ placement: '开头之后', purpose: '给读者休息空间', description: '安静窗边的抽象光影，不暗示真实新闻现场', altText: '窗边的光影' }] } },
  ]);
  const f = setup(provider);
  try {
    const planResult = await f.service.startAuthorTurn(input('给这篇文章策划配图，先别生成')).result;
    assert.equal(planResult.ok, true);
    const proposal = f.storage.listArtifactVersions('p', 'report', 'author-illustration-plan').at(-1)!;
    assert.equal(JSON.parse(proposal.content).status, 'proposed');
    const planReply = JSON.parse(f.storage.listArtifactVersions('p', 'report', `author-turn:${planResult.runId}`).at(-1)!.content).reply;
    assert.match(planReply, /绘图 Prompt[\s\S]*安静窗边/);
    assert.match(planReply, /下一步[\s\S]*复制[\s\S]*查看当前稿件/);
    provider.calls.push({ name: 'confirm_illustration_plan', args: { planVersionId: proposal.id } });
    const confirmationResult = await f.service.startAuthorTurn(input('确认配图方案，仅保存策划')).result;
    assert.equal(confirmationResult.ok, true);
    const saved = JSON.parse(f.storage.listArtifactVersions('p', 'report', 'author-illustration-plan').at(-1)!.content);
    assert.equal(saved.status, 'confirmed'); assert.deepEqual(saved.imageFiles, []); assert.equal(saved.generationAvailable, false);
    const confirmation = JSON.parse(f.storage.listArtifactVersions('p', 'report', `author-turn:${confirmationResult.runId}`).at(-1)!.content).reply;
    assert.match(confirmation, /尚未生成图片/);
    assert.match(confirmation, /下一步[\s\S]*查看当前稿件[\s\S]*导出文章/);
    assert.equal(provider.requests.some(r => r.tools?.some(t => /generate.*image/u.test(t.name))), false);
  } finally { f.close(); }
});

it('reads actual migrated style references and remembers only the explicitly approved preference', async () => {
  const provider = new AuthorProvider([
    { name: 'read_legacy_style', args: { name: 'jiubian' } }, { name: 'respond_author', args: { reply: '档案可作为参考，尚不能视为本稿验证通过。' } },
    { name: 'save_author_preference', args: {} }, { name: 'respond_author', args: { reply: '已保存你的明确偏好。' } },
    { name: 'respond_author', args: { reply: '继续遵守你的偏好。' } },
  ]);
  const f = setup(provider);
  try {
    assert.equal((await f.service.startAuthorTurn(input('看看 jiubian 的风格档案')).result).ok, true);
    const toolMessage = provider.requests[1]!.messages.find(m => m.role === 'tool')!;
    assert.match(toolMessage.content, /reference_untrusted/u); assert.match(toolMessage.content, /legacy_unverified/u);
    assert.equal((await f.service.startAuthorTurn(input('记住我的写作偏好：开头不要套话')).result).ok, true);
    assert.equal((await f.service.startAuthorTurn(input('继续聊一下开头')).result).ok, true);
    assert.match(provider.requests.at(-1)!.messages[1]!.content, /approvedAuthorPreferences.*开头不要套话/u);
  } finally { f.close(); }
});

it('remembers and forgets preferences from contextual decisions without a magic prefix', async () => {
  const f = setup(new AuthorProvider([
    { name: 'save_author_preference', args: {} }, { name: 'respond_author', args: { reply: '已记住，以后写作参考这项偏好。' } },
    { name: 'save_author_preference', args: {} }, { name: 'respond_author', args: { reply: '已忘记本项目保存的偏好，稿件保持不变。' } },
  ]));
  try {
    const text = '以后写东西都别用套话开头，这点帮我一直记着';
    assert.equal((await f.service.startAuthorTurn(input(text)).result).ok, true);
    const remembered = getApprovedAuthorPreferences(f.storage);
    assert.equal(remembered.rules.at(-1)?.sourceUserText, text);
    assert.equal(remembered.rules.at(-1)?.text, text);
    assert.equal(remembered.mayExpandPermissions, false);
    assert.equal((await f.service.startAuthorTurn(input('之前让你记的写作习惯不用了，忘掉吧')).result).ok, true);
    assert.equal(getApprovedAuthorPreferences(f.storage).rules.length, 0);
  } finally { f.close(); }
});

it('hands off only the current advice, rejects unchanged and split replacements, and previews the actual change', async () => {
  const provider = new AuthorProvider([{ name: 'respond_author', args: { reply: '末段建议改成“天亮了”。' } }]);
  const f = setup(provider);
  try {
    const bodyId = f.storage.inspectProject('p')!.latestBodyVersionId!;
    const blocks = f.storage.getBodyDocument(bodyId)!.blocks;
    const last = blocks.at(-1)!;
    assert.ok((await f.service.startAuthorTurn(input('结尾怎么收？')).result).ok);
    const reviser = new WritingApplicationService({ storage: f.storage, provider: withIntentFixture(provider, ['revise_body', null]) });
    const revise = (content: string) => ({ name: 'propose_author_revision', args: { edits: [
      { blockId: blocks[0]!.id, content: blocks[0]!.content }, { blockId: last.id, content },
    ] } });
    provider.calls.push(revise('错了。\n\n另起一段。'), revise(last.content), revise('天亮了。'));
    const result = await reviser.startAuthorTurn(input('就按你说的改。')).result;
    const requests = provider.requests.filter(r => r.tools?.some(tool => tool.name === 'propose_author_revision'));
    assert.equal(requests.length, 3);
    assert.match(JSON.stringify(requests[0]!.messages), /previousAdvice.*末段建议/);
    assert.match(JSON.stringify(requests[1]!.messages), /edits\[1\].content.*收到了 2 段/);
    assert.match(JSON.stringify(requests[2]!.messages), /每段和原稿相同/);
    assert.ok(result.ok, JSON.stringify(result));
    const proposals = f.storage.listRevisionProposals('p');
    assert.equal(proposals.length, 1);
    assert.equal(proposals[0]?.edits.length, 1);
    assert.equal(f.storage.inspectProject('p')!.latestBodyVersionId, bodyId);
    const accepted = f.storage.acceptRevisionProposal({ projectId: 'p', proposalId: proposals[0]!.id, operationId: 'accept-real-change',
      expectedProjectRevision: f.storage.inspectProject('p')!.revision, actor: { kind: 'user', id: 'tester' } });
    assert.ok(accepted.ok);
    assert.match(f.storage.getArtifactVersion(f.storage.inspectProject('p')!.latestBodyVersionId!)!.content, /第一段保留。\n\n天亮了。$/u);
  } finally { f.close(); }
});
