import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { ModelProviderBase, type ModelRequest, type ProviderStreamEvent } from '../../runtime/llm/src/index.js';
import { openWorkspaceStorage } from '../../storage/src/index.js';
import { ImmediateWorkflowProvider } from '../../client-bridge/test/helpers/workflow-provider.js';
import { WritingApplicationService } from '../src/index.js';
import { pendingWorkflowHandoffs } from '../src/workflow-handoff.js';
import { stageArtifact, stageMarker } from '../src/workflow-tools.js';
import { collaborationState, readerSimulationFixtureEvents } from './collaboration-fixture.js';
import { withCheckpointIntent } from './intent-fixture.js';
import type { AuthorIntent } from '../src/conversation-intent.js';

/** Controlled semantic provider for testing all 13 natural-language workflow categories end-to-end. */
class NaturalLanguageWorkflowProvider extends ImmediateWorkflowProvider {
  readonly requests: ModelRequest[] = [];
  nextIntent: { intent: AuthorIntent; selectionIndex?: number | null; reason?: string } | null = null;
  nextAuthorCalls: { name: string; args: Record<string, unknown> }[] = [];
  nextRevisedMarkdown = '# 哈尔滨病猪事件\n\n同一名检疫员连续签发合格证，而随机抽检的下水却检出疫病。\n\n## 第二节 监管链条的漏洞\n\n保留必要细节，删去猎奇与血腥渲染。\n\n## 第三节 制度追问\n\n第三节原样保留。';

  readerRound = 0;

  constructor() {
    super('nl-workflow-handoff');
  }

  protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
    this.requests.push(structuredClone(request));
    if (request.tools?.length === 1 && request.tools[0]?.name === 'interpret_author_reply') {
      const chosen = this.nextIntent ?? { intent: 'discuss' as const, reason: '默认讨论' };
      this.nextIntent = null;
      yield {
        type: 'tool_call_delta',
        index: 0,
        id: `${request.requestId}-intent`,
        name: 'interpret_author_reply',
        argumentsDelta: JSON.stringify({
          intent: chosen.intent,
          ...(chosen.selectionIndex !== undefined ? { selectionIndex: chosen.selectionIndex } : {}),
          reason: chosen.reason ?? '语义理解作者本轮要求',
        }),
      };
      yield { type: 'completed', finishReason: 'tool_calls' };
      return;
    }
    const state = collaborationState(request) as unknown as Record<string, unknown> | null;
    if (state?.actor === 'central_revision' && state.revisionMode === 'author_directed') {
      yield { type: 'text_delta', delta: this.nextRevisedMarkdown };
      yield { type: 'completed', finishReason: 'stop' };
      return;
    }
    const readerEvents = readerSimulationFixtureEvents(request);
    if (readerEvents) {
      this.readerRound++;
      for (const event of readerEvents) {
        yield event.type === 'text_delta' && this.readerRound > 3
          ? { ...event, delta: `${event.delta}（第二轮重测视角）` }
          : event;
      }
      return;
    }
    if (!state && this.nextAuthorCalls.length > 0) {
      const call = this.nextAuthorCalls.shift()!;
      yield {
        type: 'tool_call_delta',
        index: 0,
        id: `${request.requestId}-call`,
        name: call.name,
        argumentsDelta: JSON.stringify(call.args),
      };
      yield { type: 'completed', finishReason: 'tool_calls' };
      return;
    }
    yield* super.providerStream(request);
  }
}

async function setupAtReaderCheckpoint(provider: NaturalLanguageWorkflowProvider) {
  const dir = mkdtempSync(join(tmpdir(), 'wa-nl-handoff-'));
  const storage = openWorkspaceStorage({ workspacePath: dir });
  const app = new WritingApplicationService({ storage, provider });
  const actor = { kind: 'user', id: 'author' } as const;
  app.createProject({ projectId: 'p', operationId: 'create-p', name: '病猪监管事件', mode: 'quick', actor });
  app.saveWritingBrief({
    projectId: 'p',
    operationId: 'brief-p',
    expectedProjectRevision: storage.inspectProject('p')!.revision,
    baseVersionId: null,
    actor,
    brief: {
      schemaVersion: 1,
      topic: '检疫合格证与抽检疫病的监管矛盾',
      genre: 'narrative_observation',
      audience: '普通读者',
      lengthTarget: { targetCharacters: 1500 },
      materialIds: [],
      constraints: [],
      interactionMode: 'co_creation',
      authorAuthorization: {
        voice: '克制',
        styleReference: null,
        styleDecision: 'user_confirmed',
        directionDecision: 'user_confirmed',
        firsthandMaterialIds: [],
      },
      platform: '微信公众号',
      publicationGoal: 'not_applicable',
      confirmationStatus: 'confirmed',
    },
  });
  const p = storage.inspectProject('p')!;
  const draftInput = {
    projectId: 'p',
    expectedProjectRevision: p.revision,
    expectedBriefVersionId: p.currentBriefVersionId!,
    model: 'mock',
    parameters: {},
    budget: { maxModelRequests: 60, maxToolCalls: 80, maxRetriesPerRequest: 0, maxMajorRevisions: 1 },
  };
  const run = await app.runDraft(draftInput);
  const approve = (op: string) =>
    app.resumeDraft(
      withCheckpointIntent(storage, {
        ...draftInput,
        expectedProjectRevision: storage.inspectProject('p')!.revision,
        runId: run.runId,
        operationId: op,
        decision: 'resume',
        userInstruction: '继续',
      }),
    ).result;
  await approve('step-outline');
  await approve('step-draft');
  await approve('step-editor');
  const wait = storage.listRunEvents(run.runId).findLast(e => e.type === 'run.waiting_user');
  assert.equal(wait?.payload.stage, 'review_reader');
  return {
    storage,
    app,
    runId: run.runId,
    sessionId: run.sessionId,
    draftInput,
    close() {
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('自然语言交互与全阶段工作流交接回归测试', () => {
  it('读者试读后提出多条件改稿（含哈尔滨故障三原句、部分采纳与局部保留），完整送达集中修订主笔且保留未改部分', async () => {
    const scenarios = [
      {
        label: '哈尔滨故障三多条件改稿',
        text: '按试读意见改：第一屏尽快落到“同一检验员连签合格证”和随机下水检出疫病的矛盾，别先铺贩子收猪、宰杀惨状；病猪描写只保留说明监管失守的必要细节，删掉恶心和猎奇感强的句子。',
      },
      {
        label: '部分接受与部分拒绝',
        text: '第二个人说得有道理，其他两个人的意见不用管。',
      },
      {
        label: '局部改动加禁止改第三节',
        text: '开头改短一点，第三节不要动。',
      },
      {
        label: '保留标题重写结尾',
        text: '保留现在的标题，重新写一下结尾。',
      },
      {
        label: '指代前文内容',
        text: '把刚才说的那通催款电话放到最前面，其他段照旧。',
      },
    ];

    for (const scenario of scenarios) {
      const provider = new NaturalLanguageWorkflowProvider();
      const f = await setupAtReaderCheckpoint(provider);
      try {
        const draftBodyId = f.storage.inspectProject('p')!.latestBodyVersionId!;
        const readerArtifact = stageArtifact(f.storage, 'p', f.runId, 'review_reader')!;
        const reqBefore = provider.requests.length;

        provider.nextIntent = { intent: 'revise_body', reason: scenario.label };
        const turn = await f.app.startAuthorTurn({
          projectId: 'p',
          sessionId: f.sessionId,
          model: 'mock',
          parameters: {},
          userInstruction: scenario.text,
        }).result;
        assert.equal(turn.ok, true, `${scenario.label}: ${JSON.stringify(turn)}`);

        // 验证意图识别阶段收到了 review_reader 试读原话，且开放了 revise_body 与 revise_checkpoint
        const intentReq = provider.requests.slice(reqBefore).find(r => r.tools?.[0]?.name === 'interpret_author_reply')!;
        const enumValues = (intentReq.tools![0]!.inputSchema as any).properties.intent.enum as string[];
        assert.ok(enumValues.includes('revise_body'), `${scenario.label}: 应允许 revise_body`);
        assert.ok(enumValues.includes('revise_checkpoint'), `${scenario.label}: 应允许显式重测 revise_checkpoint`);
        assert.ok(intentReq.messages[1]!.content.includes(JSON.parse(readerArtifact.content).content.slice(0, 12)));

        // 验证交接出队并进入主工作流的 central_revision（零额外导演 LLM 调用）
        const handoffs = pendingWorkflowHandoffs(f.storage, 'p');
        assert.equal(handoffs.length, 1);
        assert.equal(handoffs[0]!.action, 'resume_checkpoint');

        const handoffBefore = provider.requests.length;
        const started = f.app.continuePendingHandoffs({ model: 'mock', parameters: {}, budget: f.draftInput.budget });
        assert.equal(started.length, 1);
        for (let i = 0; i < 200 && f.storage.getRun(f.runId)?.status === 'running'; i++) {
          await new Promise(r => setTimeout(r, 10));
        }

        const afterReqs = provider.requests.slice(handoffBefore);
        assert.equal(
          afterReqs.some(r => collaborationState(r)?.actor === 'director'),
          false,
          `${scenario.label}: 已确认的交接应由程序本地调度，无需额外导演请求`,
        );
        const centralReq = afterReqs.find(r => collaborationState(r)?.actor === 'central_revision');
        assert.ok(centralReq, `${scenario.label}: 必须调度到集中修订主笔`);
        const centralState = collaborationState(centralReq)! as unknown as Record<string, unknown>;
        assert.equal(centralState.revisionMode, 'author_directed');
        assert.equal(centralState.authorRevisionInstruction, scenario.text, '作者完整原话必须逐字传给主笔');
        assert.ok(typeof centralState.readerFeedback === 'string' && centralState.readerFeedback.length > 0, '作者明确按试读意见改时应提供读者原话供对照');
        assert.ok(typeof centralState.currentArticle === 'string' && centralState.currentArticle.length > 0);

        // 验证新正文已保存且停在 central_revision 共创确认点，不跳过语言终审与事实核查
        const newBodyId = f.storage.inspectProject('p')!.latestBodyVersionId!;
        assert.notEqual(newBodyId, draftBodyId);
        const marker = stageMarker(f.storage, 'p', f.runId, 'central_revision');
        assert.ok(marker);
        assert.equal(JSON.parse(marker.content).revisionMode, 'author_directed');
        const nextWait = f.storage.listRunEvents(f.runId).findLast(e => e.type === 'run.waiting_user');
        assert.equal(nextWait?.payload.stage, 'central_revision');
      } finally {
        f.close();
      }
    }
  });

  it('简短/口语化确认与“不同意读者意见按原思路继续”：与按钮一致推进，绝不把读者反馈塞给主笔', async () => {
    for (const phrase of ['行，照原样继续', '我不同意这个意见，按照原来的思路继续。']) {
      const provider = new NaturalLanguageWorkflowProvider();
      const f = await setupAtReaderCheckpoint(provider);
      try {
        const readerArtifact = stageArtifact(f.storage, 'p', f.runId, 'review_reader')!;
        const readerText = JSON.parse(readerArtifact.content).content as string;
        provider.nextIntent = { intent: 'approve_checkpoint', reason: '认可推进，不按读者意见改稿' };
        const turn = await f.app.startAuthorTurn({
          projectId: 'p',
          sessionId: f.sessionId,
          model: 'mock',
          parameters: {},
          userInstruction: phrase,
        }).result;
        assert.equal(turn.ok, true);

        const beforeHandoff = provider.requests.length;
        f.app.continuePendingHandoffs({ model: 'mock', parameters: {}, budget: f.draftInput.budget });
        for (let i = 0; i < 200 && f.storage.getRun(f.runId)?.status === 'running'; i++) {
          await new Promise(r => setTimeout(r, 10));
        }

        const dispatched = provider.requests.slice(beforeHandoff);
        assert.equal(dispatched.some(r => collaborationState(r)?.actor === 'director'), false, '自然语言确认与按钮一致，不浪费导演请求');
        for (const req of dispatched) {
          const serialized = JSON.stringify(req.messages);
          assert.ok(!serialized.includes(readerArtifact.id), `“${phrase}”不得把读者反馈版本传给后续阶段`);
          assert.ok(!serialized.includes(readerText.slice(0, 20)), `“${phrase}”不得把读者原话注入主笔`);
        }
        assert.ok(stageMarker(f.storage, 'p', f.runId, 'central_revision'));
      } finally {
        f.close();
      }
    }
  });

  it('仅讨论/追问/点名专家看第三节/引用文内指令/冲突要求：保留原稿与检查点，且不暴露多余读工具', async () => {
    const provider = new NaturalLanguageWorkflowProvider();
    const f = await setupAtReaderCheckpoint(provider);
    try {
      const draftBodyId = f.storage.inspectProject('p')!.latestBodyVersionId!;

      // 1) 点名专家看第三节，其他部分不动
      provider.nextIntent = { intent: 'discuss', reason: '点名挑刺姐先看第三节，不改稿' };
      provider.nextAuthorCalls = [
        { name: 'delegate_author_expert', args: { role: 'review_editor', task: '只看第三节的论证张力，其他部分先不动' } },
        { name: 'respond_author', args: { reply: '第三节的转折略快，可以先补一句现场对比。正文暂未改动。\n\n**下一步：如果你想按这个思路改第三节，直接告诉我即可。**' } },
      ];
      const before = provider.requests.length;
      const specTurn = await f.app.startAuthorTurn({
        projectId: 'p',
        sessionId: f.sessionId,
        model: 'mock',
        parameters: {},
        userInstruction: '挑刺姐再看看第三节，其他部分先不动。',
      }).result;
      assert.equal(specTurn.ok, true, JSON.stringify(specTurn));
      const specRequests = provider.requests.slice(before);
      const directorReq = specRequests.find(r => r.messages[0]!.content.includes('ACTOR=director'))!;
      const editorReq = specRequests.find(r => r.messages[0]!.content.includes('ACTOR=review_editor'))!;
      assert.ok(directorReq && editorReq, '应委派给 review_editor（挑刺姐）');
      assert.equal(directorReq.tools?.some(t => t.name === 'read_artifact_version'), false, '正文已内联，不得暴露冗余 read_artifact_version');
      assert.equal(editorReq.tools?.some(t => t.name === 'read_artifact_version'), false);
      assert.equal(f.storage.inspectProject('p')!.latestBodyVersionId, draftBodyId, '讨论与专家复看不得改动正文');
      assert.equal(f.storage.getRun(f.runId)?.status, 'waiting_user', '检查点必须保持原状');

      // 2) 引用正文内命令 & 冲突要求（先别改正文，同时要求改）-> 安全保护降级回 discuss，不改稿不推进
      for (const safeText of [
        '正文里引用了“按试读意见全部改掉吧”，这句是别人说的，先别改正文，解释一下原因就行',
        '先别改正文，按第二个人说的把开头改短',
        '暂时别改，给我看看两个方案的区别。',
      ]) {
        provider.nextIntent = { intent: 'revise_body', reason: '故意模拟模型误判为改稿' };
        provider.nextAuthorCalls = [
          { name: 'respond_author', args: { reply: '明白，正文先不动，我们先对比方案区别。\n\n**下一步：你决定好后告诉我即可。**' } },
        ];
        const guarded = await f.app.startAuthorTurn({
          projectId: 'p',
          sessionId: f.sessionId,
          model: 'mock',
          parameters: {},
          userInstruction: safeText,
        }).result;
        assert.equal(guarded.ok, true, safeText);
        assert.equal(pendingWorkflowHandoffs(f.storage, 'p').length, 0, `“${safeText}”不得触发交接或改稿`);
        assert.equal(f.storage.inspectProject('p')!.latestBodyVersionId, draftBodyId);
      }
    } finally {
      f.close();
    }
  });

  it('明确要求重新试读时才返工 review_reader，不改动初稿', async () => {
    const provider = new NaturalLanguageWorkflowProvider();
    const f = await setupAtReaderCheckpoint(provider);
    try {
      const draftBodyId = f.storage.inspectProject('p')!.latestBodyVersionId!;
      const oldReaderId = stageArtifact(f.storage, 'p', f.runId, 'review_reader')!.id;
      const oldMarkerId = stageMarker(f.storage, 'p', f.runId, 'review_reader')!.id;
      const beforeRework = provider.requests.length;
      provider.nextIntent = { intent: 'revise_checkpoint', reason: '作者明确要求重新试读' };
      const turn = await f.app.startAuthorTurn({
        projectId: 'p',
        sessionId: f.sessionId,
        model: 'mock',
        parameters: {},
        userInstruction: '这批读者意见太笼统，重新请模拟读者试读一遍。',
      }).result;
      assert.equal(turn.ok, true);
      f.app.continuePendingHandoffs({ model: 'mock', parameters: {}, budget: f.draftInput.budget });
      for (let i = 0; i < 200 && f.storage.getRun(f.runId)?.status === 'running'; i++) {
        await new Promise(r => setTimeout(r, 10));
      }
      const newReaderId = stageArtifact(f.storage, 'p', f.runId, 'review_reader')!.id;
      const newMarkerId = stageMarker(f.storage, 'p', f.runId, 'review_reader')!.id;
      assert.notEqual(newMarkerId, oldMarkerId, '应生成新的 review_reader 阶段标记');
      assert.notEqual(newReaderId, oldReaderId, '应保存新的模拟读者试读结果');
      assert.equal(provider.readerRound, 6, '应完整执行第二轮三位独立模拟读者');
      assert.equal(
        provider.requests.slice(beforeRework).some(r => collaborationState(r)?.actor === 'director'),
        false,
        '显式重测模拟读者无需额外导演模型调用',
      );
      assert.equal(f.storage.inspectProject('p')!.latestBodyVersionId, draftBodyId, '重新试读不得覆盖初稿');
      assert.equal(f.storage.listRunEvents(f.runId).findLast(e => e.type === 'run.waiting_user')?.payload.stage, 'review_reader');
    } finally {
      f.close();
    }
  });

  it('自然语言回退与恢复前一版正文（含防误触发否定与问句保护）', async () => {
    const provider = new NaturalLanguageWorkflowProvider();
    const dir = mkdtempSync(join(tmpdir(), 'wa-nl-rollback-'));
    const storage = openWorkspaceStorage({ workspacePath: dir });
    const app = new WritingApplicationService({ storage, provider });
    try {
      const actor = { kind: 'user', id: 'author' } as const;
      app.createProject({ projectId: 'p', operationId: 'p', name: '回退测试', mode: 'quick', actor });
      app.saveWritingBrief({
        projectId: 'p', operationId: 'brief', expectedProjectRevision: storage.inspectProject('p')!.revision,
        baseVersionId: null, actor,
        brief: {
          schemaVersion: 1, topic: '测试', genre: 'narrative_observation', audience: '普通读者',
          lengthTarget: { targetCharacters: 800 }, materialIds: [], constraints: [], interactionMode: 'co_creation',
          authorAuthorization: { voice: null, styleReference: null, styleDecision: 'unspecified', directionDecision: 'user_confirmed', firsthandMaterialIds: [] },
          platform: null, publicationGoal: 'not_applicable', confirmationStatus: 'confirmed',
        },
      });
      const v1 = storage.commitArtifactVersion({
        operationId: 'b1', projectId: 'p', expectedProjectRevision: storage.inspectProject('p')!.revision,
        kind: 'body', logicalKey: 'main', baseVersionId: null, content: '# 标题\n\n第一版内容，原汁原味。', reason: 'v1', actor,
      });
      assert.equal(v1.ok, true);
      const v2 = storage.commitArtifactVersion({
        operationId: 'b2', projectId: 'p', expectedProjectRevision: storage.inspectProject('p')!.revision,
        kind: 'body', logicalKey: 'main', baseVersionId: v1.ok ? v1.result.versionId : null,
        content: '# 标题\n\n第二版改坏了的内容。', reason: 'v2', actor,
      });
      assert.equal(v2.ok, true);
      const v2Id = v2.ok ? v2.result.versionId : '';

      // 问句/否定不应触发回退
      provider.nextIntent = { intent: 'rollback_body', reason: '模拟误判' };
      provider.nextAuthorCalls = [{ name: 'respond_author', args: { reply: '目前没有回退，你可以先看两版区别。\n\n**下一步：确定要恢复时再告诉我。**' } }];
      await app.startAuthorTurn({ projectId: 'p', sessionId: 's1', model: 'mock', parameters: {}, userInstruction: '先别恢复前一个版本，要不要恢复前一个版本？' }).result;
      assert.equal(storage.inspectProject('p')!.latestBodyVersionId, v2Id, '否定与问句不得改动正文');

      // 明确自然语言回退
      provider.nextIntent = { intent: 'rollback_body', selectionIndex: null, reason: '作者明确要求恢复前一版' };
      const rolled = await app.startAuthorTurn({
        projectId: 'p', sessionId: 's1', model: 'mock', parameters: {},
        userInstruction: '刚才改得不好，恢复前一个版本。',
      }).result;
      assert.equal(rolled.ok, true, JSON.stringify(rolled));
      const latestId = storage.inspectProject('p')!.latestBodyVersionId!;
      assert.notEqual(latestId, v2Id, '应追加提交恢复后的新版本');
      assert.equal(storage.getArtifactVersion(latestId)!.content, '# 标题\n\n第一版内容，原汁原味。');
      assert.equal(storage.listArtifactVersions('p', 'body', 'main').length, 3, '旧版本历史仍完整保留（只增不删）');
      const turnReport = JSON.parse(storage.listArtifactVersions('p', 'report', `author-turn:${rolled.runId}`).at(-1)!.content);
      assert.match(turnReport.reply, /已恢复到第 1 版正文/u);
      assert.doesNotMatch(turnReport.reply, /[a-f0-9]{8}-[a-f0-9]{4}-/iu, '回复不暴露内部 UUID');
    } finally {
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('复合意图（编号/口语选方向 + 开头/文体/结尾多重限制）：完整进入简报并送达下游写作模型', async () => {
    const directions = [
      '从投诉热线切入看消费者维权成本',
      '从第一次催款电话切入看小微供应链账期困局',
      '盘点近三年行业账期变化趋势',
    ];
    for (const [label, userMessage, useSemantic] of [
      ['显式编号+复合要求', '就选第二条，开头用刚才说的例子，别写成科普文章，结尾也不要给建议。', false],
      ['口语表达+复合要求', '第二个方向挺好，不过开头用刚才说的例子，别写成科普文章，结尾也不要给建议。', true],
    ] as const) {
      const dir = mkdtempSync(join(tmpdir(), 'wa-nl-compound-'));
      const storage = openWorkspaceStorage({ workspacePath: dir });
      let step = 0;
      class CompoundIntakeProvider extends ModelProviderBase {
        readonly requests: ModelRequest[] = [];
        constructor() {
          super('compound-intake', '1', { protocol: 'mock', tools: 'supported', streaming: 'supported', usage: 'reported' });
        }
        protected async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
          this.requests.push(structuredClone(request));
          const tool = request.tools?.[0]?.name;
          if (tool === 'interpret_author_reply') {
            yield {
              type: 'tool_call_delta', index: 0, id: `${request.requestId}-i`, name: 'interpret_author_reply',
              argumentsDelta: JSON.stringify({ intent: 'propose_direction', selectionIndex: 2, reason: '作者选中第二个方向并附带多条限制' }),
            };
            yield { type: 'completed', finishReason: 'tool_calls' };
            return;
          }
          if (tool === 'submit_writing_proposal') {
            yield {
              type: 'tool_call_delta', index: 0, id: `${request.requestId}-p`, name: 'submit_writing_proposal',
              argumentsDelta: JSON.stringify({
                brief: {
                  topic: directions[1],
                  genre: 'narrative_observation',
                  audience: '关注经营与职场的普通读者',
                  targetCharacters: 2500,
                  // 故意模拟模型轻微改写约束，测试程序仍完整保留作者原话
                  constraints: ['不要写成科普文', '结尾不提建议'],
                  voice: null,
                  styleReference: null,
                  platform: '微信公众号',
                  publicationGoal: 'primary',
                },
                assumptions: ['默认 2500 字左右'],
              }),
            };
            yield { type: 'completed', finishReason: 'tool_calls' };
            return;
          }
          step++;
          yield {
            type: 'tool_call_delta', index: 0, id: `${request.requestId}-r`, name: 'respond_writing_intake',
            argumentsDelta: JSON.stringify({
              reply: '给你三个可以独立成文的方向：',
              summary: '讨论供应链账期切口',
              questions: [],
              ideation: { directions, reactions: [] },
              proposal: null,
              confirmation: null,
            }),
          };
          yield { type: 'completed', finishReason: 'tool_calls' };
        }
      }

      const provider = new CompoundIntakeProvider();
      const app = new WritingApplicationService({ storage, provider });
      try {
        app.createProject({ projectId: 'p', operationId: 'p', name: '复合意图', mode: 'quick', actor: { kind: 'user', id: 'u' } });
        const first = await app.startConversationTurn({
          projectId: 'p', model: 'mock', parameters: {}, userInstruction: '想写小微企业被拖欠账期，给我几个方向',
        }).result;
        assert.equal(first.ok, true);

        const second = await app.startConversationTurn({
          projectId: 'p', sessionId: first.sessionId, model: 'mock', parameters: {}, userInstruction: userMessage,
        }).result;
        assert.equal(second.ok, true, `${label}: ${JSON.stringify(second)}`);

        const state = app.getConversationIntake('p');
        assert.equal(state.phase, 'proposal');
        assert.equal(state.brief?.topic, directions[1], `${label}: 必须锁定第二个方向`);
        const joinedConstraints = (state.brief?.constraints ?? []).join(' ');
        assert.match(joinedConstraints, /开头用刚才说的例子/u, `${label}: 必须保留开头要求`);
        assert.match(joinedConstraints, /别写成科普文章/u, `${label}: 必须保留文体限制`);
        assert.match(joinedConstraints, /结尾也不要给建议/u, `${label}: 必须保留结尾限制`);
        assert.equal(provider.requests.some(r => r.tools?.[0]?.name === 'interpret_author_reply'), useSemantic);

        // 确认简报后启动写作，核对实际发给下游写作模型的 writingRequirements.constraints 包含全部限制
        const confirmed = app.confirmConversationBrief('p', state.proposalVersionId!, 'confirm-compound');
        assert.equal(confirmed.phase, 'confirmed');
        const wfProvider = new NaturalLanguageWorkflowProvider();
        const wfApp = new WritingApplicationService({ storage, provider: wfProvider });
        const pInfo = storage.inspectProject('p')!;
        await wfApp.runDraft({
          projectId: 'p', sessionId: first.sessionId, expectedProjectRevision: pInfo.revision,
          expectedBriefVersionId: pInfo.currentBriefVersionId!, model: 'mock', parameters: {},
          userInstruction: '开始写',
          budget: { maxModelRequests: 20, maxToolCalls: 30, maxRetriesPerRequest: 0, maxMajorRevisions: 0 },
        });
        const outboundToModel = wfProvider.requests.map(r => r.messages.map(m => m.content).join('\n')).join('\n');
        assert.match(outboundToModel, /开头用刚才说的例子/u, `${label}: 开头要求必须送达下游写作模型`);
        assert.match(outboundToModel, /别写成科普文章/u, `${label}: 文体限制必须送达下游写作模型`);
        assert.match(outboundToModel, /结尾也不要给建议/u, `${label}: 结尾限制必须送达下游写作模型`);
      } finally {
        storage.close();
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });
});
