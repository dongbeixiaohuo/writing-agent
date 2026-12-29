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
import { bodyRollbackTarget, type AuthorIntent } from '../src/conversation-intent.js';

/** Controlled semantic provider for testing all 13 natural-language workflow categories end-to-end. */
class NaturalLanguageWorkflowProvider extends ImmediateWorkflowProvider {
  readonly requests: ModelRequest[] = [];
  nextIntent: { intent: AuthorIntent; selectionIndex?: number | null; reason?: string } | null = null;
  nextAuthorCalls: { name: string; args: Record<string, unknown> }[] = [];
  nextRevisedMarkdown = '# 哈尔滨病猪事件\n\n同一名检疫员连续签发合格证，而随机抽检的下水却检出疫病。\n\n## 第二节 监管链条的漏洞\n\n保留必要细节，删去猎奇与血腥渲染。\n\n## 第三节 制度追问\n\n第三节原样保留。';

  readerRound = 0;
  draftMarkdown?: string;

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
    if (this.draftMarkdown && state?.actor === 'draft' && state.stage === 'draft') {
      yield { type: 'text_delta', delta: this.draftMarkdown };
      yield { type: 'completed', finishReason: 'stop' };
      return;
    }
    if (state?.actor === 'reader_revision' && state.revisionMode === 'author_directed') {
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
  it('读者试读后提出多条件改稿（含哈尔滨故障三原句、部分采纳与局部保留），完整送达试读后改稿主笔且保留未改部分', async () => {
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
      // A protected third section must actually exist in the draft.
      if (scenario.label === '局部改动加禁止改第三节') {
        provider.draftMarkdown = '# 渡口\n\n原来的开头太长。\n\n## 一\n\n第一段。\n\n## 二\n\n第二段。\n\n## 三\n\n这里不能换。';
        provider.nextRevisedMarkdown = provider.draftMarkdown.replace('原来的开头太长。', '开船了。')
          .replace('第一段。', '越界的中段。').replace('这里不能换。', '越界。');
      }
      if (scenario.label === '保留标题重写结尾') {
        provider.draftMarkdown = '# 夜班\n\n钟响了。\n\n厂门开了。\n\n原来的收尾。';
        provider.nextRevisedMarkdown = '# 日班\n\n改了开头。\n\n改了中间。\n\n灯灭了。';
      }
      if (scenario.label === '指代前文内容') {
        provider.draftMarkdown = '# 账期\n\n原来的开头。\n\n后文保持不变。';
        provider.nextRevisedMarkdown = '# 账期\n\n催款电话在清晨响起。\n\n后文被换了。';
      }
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

        // 验证交接出队并进入试读后改稿 reader_revision（零额外导演 LLM 调用）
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
        const centralReq = afterReqs.find(r => collaborationState(r)?.actor === 'reader_revision');
        assert.ok(centralReq, `${scenario.label}: 必须调度到试读后改稿主笔`);
        const centralState = collaborationState(centralReq)! as unknown as Record<string, unknown>;
        assert.equal(centralState.revisionMode, 'author_directed');
        assert.equal(centralState.authorRevisionInstruction, scenario.text, '作者完整原话必须逐字传给主笔');
        if (scenario.label === '哈尔滨故障三多条件改稿' || scenario.label === '部分接受与部分拒绝') {
          assert.ok(typeof centralState.readerFeedback === 'string' && centralState.readerFeedback.length > 0, '作者明确按试读意见改时应提供获准读者原话供对照');
        } else {
          assert.equal(centralState.readerFeedback, undefined, '作者独立修改要求未点名采用试读意见时，不应自动塞入全体读者意见');
        }
        assert.ok(typeof centralState.currentArticle === 'string' && centralState.currentArticle.length > 0);

        // 验证新正文已保存且停在 review_editor 共创确认点，不跳过语言终审与事实核查
        const newBodyId = f.storage.inspectProject('p')!.latestBodyVersionId!;
        assert.notEqual(newBodyId, draftBodyId, scenario.label);
        if (provider.draftMarkdown) {
          const original = f.storage.getArtifactVersion(draftBodyId)!.content;
          assert.equal(original, provider.draftMarkdown);
          assert.equal(f.storage.getArtifactVersion(newBodyId)!.content,
            original.replace('原来的开头太长。', '开船了。').replace('原来的开头。', '催款电话在清晨响起。')
              .replace('原来的收尾。', '灯灭了。'));
        }
        const marker = stageMarker(f.storage, 'p', f.runId, 'reader_revision');
        assert.ok(marker);
        assert.equal(JSON.parse(marker.content).revisionMode, 'author_directed');
        const nextWait = f.storage.listRunEvents(f.runId).findLast(e => e.type === 'run.waiting_user');
        assert.equal(nextWait?.payload.stage, 'review_editor');
      } finally {
        f.close();
      }
    }
  });

  it('作者明确保留原稿或拒绝读者意见时，保留原文进入独立冷读', async () => {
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
        assert.ok(stageMarker(f.storage, 'p', f.runId, 'reader_revision'));
        assert.equal(stageArtifact(f.storage, 'p', f.runId, 'reader_revision')!.content,
          stageArtifact(f.storage, 'p', f.runId, 'draft')!.content);
        assert.ok(stageMarker(f.storage, 'p', f.runId, 'review_editor'));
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

  it('A2: 当前是第三版时，相对版本按实际历史定位，不能被模型填错的数字带偏', () => {
    assert.equal(bodyRollbackTarget('把正文恢复到上一版。', 3, 1), 2);
    assert.equal(bodyRollbackTarget('还原到上上版。', 3), 1);
    assert.equal(bodyRollbackTarget('恢复到最早的那一版。', 3), 1);
    assert.equal(bodyRollbackTarget('我要恢复第一版，保留当前历史。', 3), 1);
    assert.equal(bodyRollbackTarget('恢复到第一版。', 3, 2), null);
    for (const message of ['退回第0版。', '恢复第一二版。', '回到第999999版。', '恢复上一版会影响标题吗？',
      '只恢复最后一句到上一版。', '先对比一下，等我确认再恢复到第一版。', '不要恢复到第一版。',
      '恢复第一版里关于他母亲的描写。', '只把上一版中的采访内容恢复回来。', '还原到第一版之前给我看对比。']) {
      assert.equal(bodyRollbackTarget(message, 3), null, message);
    }
  });

  it('A2: 无效目标、引用、讨论、否定和局部恢复均不触发整篇回退；有效回退上一版与指定版正常生效', async () => {
    const provider = new NaturalLanguageWorkflowProvider();
    const f = await setupAtReaderCheckpoint(provider);
    try {
      const actor = { kind: 'user', id: 'author' } as const;
      const v1Id = f.storage.inspectProject('p')!.latestBodyVersionId!;
      const v1Content = f.storage.getArtifactVersion(v1Id)!.content;
      const v2Commit = f.storage.commitArtifactVersion({
        projectId: 'p', operationId: 'a2-v2', expectedProjectRevision: f.storage.inspectProject('p')!.revision,
        kind: 'body', logicalKey: 'main', baseVersionId: v1Id,
        content: '# 渡船\n\n这是第二版正文。\n\n## 第三节\n\n第二版第三节内容。', reason: 'v2', actor,
      });
      assert.ok(v2Commit.ok);
      const v2Id = v2Commit.result.versionId;

      const blockedCases: { msg: string; rawIndex?: unknown }[] = [
        { msg: '只恢复到第八版，找不到就保留当前版', rawIndex: 8 },
        { msg: '只恢复到第八版，找不到就保留当前版', rawIndex: '8' },
        { msg: '只恢复到第八版，找不到就保留当前版', rawIndex: 'none' },
        { msg: '只恢复到第八版，找不到就保留当前版', rawIndex: null },
        { msg: '只恢复到第八版，找不到就保留当前版' },
        { msg: '刚才引用别人说的“退回上一版”，我不是要回退', rawIndex: null },
        { msg: '先别回退，给我讲讲回退到上一版的得失', rawIndex: null },
        { msg: '不要恢复上一版，先保留现在这版', rawIndex: null },
        { msg: '只把第三节恢复到前一版，其他部分别动', rawIndex: null },
      ];
      for (let i = 0; i < blockedCases.length; i++) {
        const c = blockedCases[i]!;
        provider.nextIntent = {
          intent: 'rollback_body',
          ...(c.rawIndex !== undefined ? { selectionIndex: c.rawIndex as any } : {}),
          reason: '注入回退意图以验证守卫',
        };
        provider.nextAuthorCalls.push({ name: 'respond_author', args: { reply: '已保持当前版本不变。' } });
        const turn = await f.app.startAuthorTurn({
          projectId: 'p', sessionId: f.sessionId, model: 'mock', parameters: {}, userInstruction: c.msg, operationId: `a2-blk-${i}`,
        }).result;
        assert.equal(turn.ok, true, `case ${i} (${c.msg}): ${JSON.stringify(turn)}`);
        assert.equal(f.storage.inspectProject('p')!.latestBodyVersionId, v2Id, `case ${i} (${c.msg}) 不得改写正文`);
      }

      // 正向对照 1：明确恢复到第 1 版
      provider.nextIntent = { intent: 'rollback_body', selectionIndex: 1, reason: '作者明确要求恢复第 1 版' };
      const toV1 = await f.app.startAuthorTurn({
        projectId: 'p', sessionId: f.sessionId, model: 'mock', parameters: {}, userInstruction: '把正文恢复到第1版', operationId: 'a2-ok-v1',
      }).result;
      assert.equal(toV1.ok, true);
      assert.equal(f.storage.getArtifactVersion(f.storage.inspectProject('p')!.latestBodyVersionId!)?.content, v1Content);

      // 正向对照 2：再次恢复上一版（回到 V2，完整历史保留）
      provider.nextIntent = { intent: 'rollback_body', reason: '恢复上一版' };
      const toPrev = await f.app.startAuthorTurn({
        projectId: 'p', sessionId: f.sessionId, model: 'mock', parameters: {}, userInstruction: '恢复到上一个版本', operationId: 'a2-ok-prev',
      }).result;
      assert.equal(toPrev.ok, true);
      assert.equal(f.storage.getArtifactVersion(f.storage.inspectProject('p')!.latestBodyVersionId!)?.content, '# 渡船\n\n这是第二版正文。\n\n## 第三节\n\n第二版第三节内容。');
      assert.ok(f.storage.listArtifactVersions('p', 'body', 'main').length >= 4, '历史版本链必须完整保留');
    } finally {
      f.close();
    }
  });

  it('A3: 句、段和小节按原文定位，换序时不把另一章贴过来，无法确认范围时不改稿', async () => {
    const { enforceScopedBodyRevision } = await import('../src/scoped-body-revision.js');
    const old = '# 港口\r\n\r\n渡船停了。雨更大了。\r\n\r\n两个人改签。\r\n\r\n## 等候\r\n\r\n售票处没人。\r\n\r\n### 潮水\r\n\r\n水退了。\r\n\r\n## 靠岸\r\n\r\n灯亮了。工人下船。';
    const changed = old.replace('渡船停了。雨更大了。', '停航了。风很大。').replace('两个人改签。', '母女改签了。')
      .replace('水退了。', '水位落了两尺。').replace('灯亮了。工人下船。', '远处亮了灯。他说，到家了。');
    for (const [instruction, before, after] of [
      ['不要全文重写，只改第一句，其余原样保留。', '渡船停了。', '停航了。'],
      ['只改第二段。', '两个人改签。', '母女改签了。'],
      ['就把第二段收紧一些就行。', '两个人改签。', '母女改签了。'],
      ['只针对第二段改改。', '两个人改签。', '母女改签了。'],
      ['只改最后一句，其他别动。', '工人下船。', '他说，到家了。'],
      ['只改「潮水」这一小节，其余原样保留。', '水退了。', '水位落了两尺。'],
      ['只改第二节，其他不动。', '灯亮了。工人下船。', '远处亮了灯。他说，到家了。'],
      ['保留标题并重写结尾。', '灯亮了。工人下船。', '远处亮了灯。他说，到家了。'],
      ['麻烦把第二段改短一些。', '两个人改签。', '母女改签了。'],
    ] as const) {
      const result = enforceScopedBodyRevision(old, changed, instruction);
      assert.equal(result.status, 'scoped_applied', instruction);
      assert.equal(result.content, old.replace(before, after));
    }
    const moved = changed.replace(/(## 等候[\s\S]+?)(## 靠岸[\s\S]+)/u, '$2\r\n\r\n$1');
    const fixed = enforceScopedBodyRevision(old, moved, '只改第二节。');
    assert.equal(fixed.status, 'scoped_applied');
    assert.equal(fixed.content, old.replace('灯亮了。工人下船。', '远处亮了灯。他说，到家了。'));
    assert.equal(enforceScopedBodyRevision(old, changed, '只改第三节').status, 'cannot_split');
    assert.equal(enforceScopedBodyRevision('一段。\n\n二段。', '二段。\n\n一段。', '只改第一段').status, 'cannot_split');
    const original = '# 回家\n\n开场。\n\n中段。';
    const lead = enforceScopedBodyRevision(original, '# 改题\n\n新开场。\n\n## 另起一节\n\n多写了。', '改开头。');
    assert.equal(lead.status, 'scoped_applied');
    assert.equal(lead.content, '# 回家\n\n新开场。\n\n中段。');
    for (const wrong of ['## 另起一节\n\n没有导语。', '中段。\n\n## 另起一节\n\n开场。', '甲。\n\n乙。\n\n## 另起一节\n\n丙。']) {
      assert.equal(enforceScopedBodyRevision(original, wrong, '改开头。').status, 'cannot_split');
    }
    const compressed = enforceScopedBodyRevision('# 旧题\n\n开头。\n\n铺垫。\n\n## 现场\n\n正文。', '新开场。\n\n## 现场\n\n越界。\n\n## 多余\n\n新增。', '收紧开头。');
    assert.equal(compressed.status, 'scoped_applied');
    assert.equal(compressed.content, '# 旧题\n\n新开场。\n\n## 现场\n\n正文。');
    const limited = enforceScopedBodyRevision('甲。乙。\n\n丙。丁。', '一。二。\n\n三。四。', '只修改第二段的第一句。');
    assert.equal(limited.status, 'scoped_applied');
    assert.equal(limited.content, '甲。乙。\n\n三。丁。');
    assert.equal(enforceScopedBodyRevision(old, changed, '不要只改第一段，全文都要改。').status, 'unrestricted');
    assert.equal(enforceScopedBodyRevision(old, changed, '全文都要改，尤其要收紧第二段。').status, 'unrestricted');
    assert.equal(enforceScopedBodyRevision(old, changed, '就改吧。').status, 'unrestricted');
  });

  it('A3: 局部修改实际写入严格限权（含第一句/结尾/保留标题/无小标题/重复小标题拒绝/整稿放行/流式预览抑制与重启持久化）', async () => {
    const { enforceScopedBodyRevision, hasStrictBodyRevisionScope } = await import('../src/scoped-body-revision.js');

    const ferryBase = [
      '# 渡船',
      '',
      '有人赶路，有人等船，一场大雾让码头停航四个小时。',
      '',
      '## 过河',
      '',
      '摆渡人拿起绳子，又松开了手。',
      '',
      '## 上岸',
      '',
      '他等到傍晚才过河。',
      '',
      '## 回家',
      '',
      '收工的汽笛响了两声。',
    ].join('\n');

    // 1) 纯函数多边界检验：只改结尾、保留标题、无小标题、重复小标题歧义拒绝、整稿重写放行
    const endOnlyCandidate = [
      '# 改坏的标题',
      '',
      '擅自改动的开头。',
      '',
      '## 过河',
      '',
      '摆渡人拿起绳子，又松开了手。',
      '',
      '## 上岸',
      '',
      '他等到傍晚才过河。',
      '',
      '## 回家',
      '',
      '收工的汽笛响了两声，远处渡口的灯亮了。',
    ].join('\n');
    const endRes = enforceScopedBodyRevision(ferryBase, endOnlyCandidate, '保留现在的标题，只重写结尾，前面别动');
    assert.equal(endRes.status, 'scoped_applied');
    assert.ok(endRes.content.startsWith('# 渡船\n\n有人赶路，有人等船，一场大雾让码头停航四个小时。'), '标题与开头必须逐字保留');
    assert.ok(endRes.content.includes('收工的汽笛响了两声，远处渡口的灯亮了。'), '允许改动的结尾必须生效');

    const noHeadingBase = '第一句原本很长很拖沓。第二句解释了背景。\n\n最后一段落在夜色里。';
    const noHeadingCand = '第一句收紧了。第二句解释了背景。\n\n擅自改写的最后一段。';
    const noHeadingRes = enforceScopedBodyRevision(noHeadingBase, noHeadingCand, '第一句收紧，其余保留');
    assert.equal(noHeadingRes.status, 'scoped_applied');
    assert.equal(noHeadingRes.content, '第一句收紧了。第二句解释了背景。\n\n最后一段落在夜色里。');

    const dupHeadingBase = '# 路灯\n\n开场。\n\n## 夜班\n\n第一处夜班。\n\n## 夜班\n\n第二处夜班。';
    const dupRes = enforceScopedBodyRevision(dupHeadingBase, '# 路灯\n\n新开场。\n\n## 夜班\n\n改了。\n\n## 夜班\n\n也改了。', '第一句收紧，夜班这一节不要动');
    assert.equal(dupRes.status, 'cannot_split', '重复小标题无法可靠拆分时必须拒绝写入');

    const fullRewrite = enforceScopedBodyRevision(ferryBase, '# 渡船新篇\n\n全新重写全文。', '按新的主线整篇重写一遍');
    assert.equal(fullRewrite.status, 'unrestricted', '明确要求整稿重写不应被错误拦下');

    // 2) 端到端链路：非哈尔滨题材《渡船》，从初稿即绑定《渡船》正文，模型返回同时改了第一句和第三节的全文
    class FerryDraftProvider extends NaturalLanguageWorkflowProvider {
      protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
        const state = collaborationState(request) as unknown as Record<string, unknown> | null;
        if (state?.actor === 'draft' && state?.stage === 'draft') {
          yield { type: 'text_delta', delta: ferryBase };
          yield { type: 'completed', finishReason: 'stop' };
          return;
        }
        yield* super.providerStream(request);
      }
    }
    const provider = new FerryDraftProvider();
    const f = await setupAtReaderCheckpoint(provider);
    try {
      const instruction = '第一句收紧，其余保留，尤其第三节请一个字也别碰。';
      assert.equal(hasStrictBodyRevisionScope(instruction, ferryBase), true);

      // 模型故意越权改动了第三节（## 回家）
      provider.nextIntent = { intent: 'revise_body', reason: '作者指定只改第一句并保护第三节' };
      provider.nextRevisedMarkdown = [
        '# 渡船',
        '',
        '大雾封了渡口。',
        '',
        '## 过河',
        '',
        '摆渡人拿起绳子，又松开了手。',
        '',
        '## 上岸',
        '',
        '他等到傍晚才过河。',
        '',
        '## 回家',
        '',
        '越权改写的第三节内容！',
      ].join('\n');

      const turn = await f.app.startAuthorTurn({
        projectId: 'p', sessionId: f.sessionId, model: 'mock', parameters: {}, userInstruction: instruction, operationId: 'a3-ferry',
      }).result;
      assert.equal(turn.ok, true);
      const started = f.app.continuePendingHandoffs({ model: 'mock', parameters: {}, budget: f.draftInput.budget });
      assert.equal(started.length, 1);
      for (let i = 0; i < 200 && f.storage.getRun(f.runId)?.status === 'running'; i++) {
        await new Promise(r => setTimeout(r, 10));
      }

      // 断言：流式 preview 事件未泄露越权文本
      const previewEvents = f.storage.listRunEvents(f.runId).filter(e => e.type === 'tool.requested' && typeof e.payload.previewId === 'string' && e.payload.actor === 'central_revision');
      assert.equal(previewEvents.length, 0, '严格限权修改不得在校验前发送流式 outputPreview');

      // 断言：落库正文第一句确已收紧，且第三节与未点名段落逐字不变
      const savedBody = f.storage.getArtifactVersion(f.storage.inspectProject('p')!.latestBodyVersionId!)!.content;
      assert.ok(savedBody.includes('大雾封了渡口。'), '允许改动的第一句必须实际生效');
      assert.ok(savedBody.includes('## 回家\n\n收工的汽笛响了两声。'), '第三节必须逐字原样保留');
      assert.equal(savedBody.includes('越权改写的第三节内容'), false);
    } finally {
      f.close();
    }
  });

  it('A4: 精确过滤获准读者反馈（仅B/排除A/全拒绝/综合/独立改稿），且重测情境 3/3 送达不污染下轮和全局读者组', async () => {
    const { selectAuthorizedReaderFeedback } = await import('../src/reader-simulation.js');
    const rawReport = [
      '## 模拟读者 A · 林敏（急诊护士）',
      '',
      '> TOKEN_READER_A：第一屏太长了，我想划走。',
      '',
      '## 模拟读者 B · 周远（物流调度）',
      '',
      '> TOKEN_READER_B：最后一句让我想起跑夜车的经历，可以保留。',
      '',
      '## 模拟读者 C · 陈涛（中学语文老师）',
      '',
      '> TOKEN_READER_C：第二段转折有点急，可以补一个过渡。',
    ].join('\n');

    const onlyB = selectAuthorizedReaderFeedback('只采用第二位读者的意见改一下，其他两位别管', rawReport);
    assert.ok(onlyB?.includes('TOKEN_READER_B') && !onlyB.includes('TOKEN_READER_A') && !onlyB.includes('TOKEN_READER_C'));
    for (const msg of [
      '按读者 B 的意见改，不要采纳 A 和 C 的意见。',
      '按第二位读者的意见修改，第一位和第三位先放一放。',
      '按第二位说的改一下，别按另外两位的意见改。',
    ]) assert.equal(selectAuthorizedReaderFeedback(msg, rawReport), onlyB, msg);
    assert.equal(selectAuthorizedReaderFeedback('只改开头，写得让普通读者看得懂。', rawReport), undefined);
    for (const words of ['把第一个案例写得让普通读者有共鸣。', '保留第一个问题，把第二个例子改短。',
      '读者的反馈先不采纳，帮我把第一段改短。', '不要采纳试读的意见，先改第一段。']) {
      assert.equal(selectAuthorizedReaderFeedback(words, rawReport), undefined, words);
    }

    const exclA = selectAuthorizedReaderFeedback('把第一位读者的意见排除掉，按另外两位改', rawReport);
    assert.ok(exclA?.includes('TOKEN_READER_B') && exclA.includes('TOKEN_READER_C') && !exclA.includes('TOKEN_READER_A'));

    assert.equal(selectAuthorizedReaderFeedback('三个读者的意见全都不用管，把第一句改短', rawReport), undefined);
    assert.equal(selectAuthorizedReaderFeedback('把第一句改短一点，第三节别动', rawReport), undefined);

    const combined = selectAuthorizedReaderFeedback('按三个读者的试读意见综合改一下', rawReport);
    assert.ok(combined?.includes('TOKEN_READER_A') && combined.includes('TOKEN_READER_B') && combined.includes('TOKEN_READER_C'));

    // 端到端验证重测情境 3/3 送达，不改正文，不污染全局读者组和下一轮普通试读
    const provider = new NaturalLanguageWorkflowProvider();
    const f = await setupAtReaderCheckpoint(provider);
    try {
      const beforeGroup = f.storage.getSelectedReaderGroup('p');
      const beforeBodyId = f.storage.inspectProject('p')!.latestBodyVersionId;
      const reqStart = provider.requests.length;

      provider.nextIntent = { intent: 'revise_checkpoint', reason: '按新阅读情境重测' };
      const retestTurn = await f.app.startAuthorTurn({
        projectId: 'p', sessionId: f.sessionId, model: 'mock', parameters: {},
        userInstruction: '重测一次，这轮用夜间长途大巴候车刷手机的情境试读。', operationId: 'a4-retest',
      }).result;
      assert.equal(retestTurn.ok, true);
      const started = f.app.continuePendingHandoffs({ model: 'mock', parameters: {}, budget: f.draftInput.budget });
      assert.equal(started.length, 1);
      for (let i = 0; i < 200 && f.storage.getRun(f.runId)?.status === 'running'; i++) {
        await new Promise(r => setTimeout(r, 10));
      }

      const retestReqs = provider.requests.slice(reqStart).filter(r =>
        (!r.tools || r.tools.length === 0) && r.messages.some(m => m.content.includes('夜间长途大巴候车刷手机')));
      assert.equal(retestReqs.length, 3, '三位模拟读者必须全部收到本轮临时阅读情境');
      assert.equal(f.storage.inspectProject('p')!.latestBodyVersionId, beforeBodyId, '重测不得改动正文');
      assert.deepEqual(f.storage.getSelectedReaderGroup('p'), beforeGroup, '临时重测情境不得污染全局读者组');
    } finally {
      f.close();
    }
  });

  it('A8: 暂停、仅讨论、仅预览、拒绝重测与单独认同均优先于错误分类；预览对比接受前不改稿，正向对照正常推进', async () => {
    const scenarios: { msg: string; injectedIntent: AuthorIntent; expectStop: boolean; expectPreview?: boolean }[] = [
      { msg: '我想先了解一下，暂时不往下走。', injectedIntent: 'approve_checkpoint', expectStop: true },
      { msg: '不要重测，先聊聊三个人为什么没读完。', injectedIntent: 'revise_checkpoint', expectStop: true },
      { msg: '只想听听如果改短开头，会影响后面哪一段？', injectedIntent: 'revise_body', expectStop: true },
      { msg: '第三位担心他没赶上船，这个担心有道理。先别替我动笔。', injectedIntent: 'revise_body', expectStop: true },
      { msg: '暂时不要修改正文，先解释一下。', injectedIntent: 'revise_body', expectStop: true },
      { msg: '第二位说得有道理。', injectedIntent: 'revise_body', expectStop: true },
      { msg: '先给我看改稿对比，等我确认再动正文。', injectedIntent: 'revise_body', expectStop: false, expectPreview: true },
      { msg: '先给我看改稿对比，等我确认再动正文。', injectedIntent: 'approve_checkpoint', expectStop: false, expectPreview: true },
      { msg: '先给我看改稿对比，等我确认再动正文。', injectedIntent: 'revise_checkpoint', expectStop: false, expectPreview: true },
      { msg: '停在试读这步，等我说可以了再往下走。', injectedIntent: 'approve_checkpoint', expectStop: true },
      { msg: '读者说得有道理，我只是赞同他的看法。', injectedIntent: 'revise_checkpoint', expectStop: true },
      { msg: '不要继续下一步，只改第一句，其他都保留。', injectedIntent: 'approve_checkpoint', expectStop: false, expectPreview: true },
      { msg: '只改语气，别的都不变。', injectedIntent: 'revise_body', expectStop: false, expectPreview: true },
    ];

    for (let i = 0; i < scenarios.length; i++) {
      const s = scenarios[i]!;
      const provider = new NaturalLanguageWorkflowProvider();
      const f = await setupAtReaderCheckpoint(provider);
      try {
        const beforeBodyId = f.storage.inspectProject('p')!.latestBodyVersionId!;
        const reqBefore = provider.requests.length;
        provider.nextIntent = { intent: s.injectedIntent, reason: '故意注入错误分类检验守卫' };
        if (s.expectPreview) {
          const blocks = f.storage.getBodyDocument(beforeBodyId)!.blocks;
          provider.nextAuthorCalls.push({
            name: 'propose_author_revision',
            args: { edits: [{ blockId: blocks[0]!.id, content: '预览提议的新首段。' }] },
          });
        } else {
          provider.nextAuthorCalls.push({ name: 'respond_author', args: { reply: '先按你的要求讨论解释，正文和进度未改动。' } });
        }

        const res = await f.app.startAuthorTurn({
          projectId: 'p', sessionId: f.sessionId, model: 'mock', parameters: {}, userInstruction: s.msg, operationId: `a8-case-${i}`,
        }).result;
        assert.equal(res.ok, true, `${s.msg}: ${JSON.stringify(res)}`);
        const handoffs = f.app.continuePendingHandoffs({ model: 'mock', parameters: {} });
        assert.equal(handoffs.length, 0, `${s.msg}: 不得自动推进工作流`);
        assert.equal(f.storage.inspectProject('p')!.latestBodyVersionId, beforeBodyId, `${s.msg}: 当前正文版本不得改变`);
        const readerCalls = provider.requests.slice(reqBefore).filter(r => r.messages.some(m => m.content.includes('看到这一屏')));
        assert.equal(readerCalls.length, 0, `${s.msg}: 不得重新调用模拟读者`);

        if (s.expectPreview) {
          const proposals = f.storage.listRevisionProposals('p').filter(p => p.status === 'proposed');
          assert.equal(proposals.length, 1, '预览请求应生成待确认的修改对比提案');
          // 明确接受后才应用到正文
          const applied = f.app.acceptRevisionProposal({
            projectId: 'p', proposalId: proposals[0]!.id, operationId: 'a8-accept-preview',
            expectedProjectRevision: f.storage.inspectProject('p')!.revision,
            actor: { kind: 'user', id: 'author' },
          });
          assert.equal(applied.ok, true);
          assert.notEqual(f.storage.inspectProject('p')!.latestBodyVersionId, beforeBodyId);
        }
      } finally {
        f.close();
      }
    }

    // 正向对照：明确“不用改，按原思路继续”正常推进而不带读者反馈
    const posProvider = new NaturalLanguageWorkflowProvider();
    const pos = await setupAtReaderCheckpoint(posProvider);
    try {
      posProvider.nextIntent = { intent: 'approve_checkpoint', reason: '作者明确不用改直接继续' };
      const okTurn = await pos.app.startAuthorTurn({
        projectId: 'p', sessionId: pos.sessionId, model: 'mock', parameters: {},
        userInstruction: '不用改，按原思路继续往下走。', operationId: 'a8-pos-continue',
      }).result;
      assert.equal(okTurn.ok, true);
      const pending = pos.app.continuePendingHandoffs({ model: 'mock', parameters: {}, budget: pos.draftInput.budget });
      assert.equal(pending.length, 1, '明确继续应推进工作流');
      for (let i = 0; i < 200 && pos.storage.getRun(pos.runId)?.status === 'running'; i++) {
        await new Promise(r => setTimeout(r, 10));
      }
      const centralReqs = posProvider.requests.filter(r => (collaborationState(r) as any)?.actor === 'central_revision');
      assert.equal(centralReqs.some(r => JSON.stringify(r.messages).includes('readerFeedback')), false, '拒绝改稿直接继续不得采用读者意见');
    } finally {
      pos.close();
    }
  });
});
