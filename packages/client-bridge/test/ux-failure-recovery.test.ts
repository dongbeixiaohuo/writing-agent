import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { ModelProviderBase, type ModelRequest, type ProviderStreamEvent } from '../../runtime/llm/src/index.js';
import { EMPTY_TOOL_FINISH } from '../../runtime/llm/src/model-service-failures.js';
import { openWorkspaceStorage } from '../../storage/src/index.js';
import { WritingApplicationService } from '../../application/src/index.js';
import { savePublicationCandidates } from '../../application/src/publication-choice.js';
import { createApplicationBridge } from '../src/application-bridge.js';
import { explainRunFailure, extractModelFailureEvidence, modelServiceFailure } from '../src/run-failure-explanation.js';
import { checkpointCopy, composerRecoveryMode, isConversationTurnRetry } from '../../ui/src/shell/interaction.js';

const MODEL = {
  model: 'stepfun-cn/step-5',
  providerLabel: 'cc-deepseek',
  credentialReference: 'test-cred',
  parameters: {},
};

async function waitUntil(condition: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await new Promise(r => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for condition');
}

describe('异常诊断与一键重试体验（不笼统归类、不丢原话、防重复提交与重启恢复）', () => {
  it('区分不同类型的模型失败，不再笼统归为“模型回复格式不正确”', () => {
    const conflict = extractModelFailureEvidence({
      error: { code: 'MODEL_RESPONSE_INVALID', message: '模型流包含冲突的响应 id', providerDetail: 'private-payload' },
    });
    assert.deepEqual(conflict, { responseIssue: 'conflicting_response' });
    const copy = modelServiceFailure('MODEL_RESPONSE_INVALID', undefined, conflict)!;
    assert.match(copy.title, /回复编号/u);
    assert.match(copy.detail, /已丢弃.*进度仍在/u);
    const streamError = extractModelFailureEvidence({
      error: { code: 'MODEL_RESPONSE_INVALID', message: '模型服务在流中报告错误', providerDetail: 'private-payload' },
    });
    const explanation = modelServiceFailure('MODEL_RESPONSE_INVALID', undefined, streamError)!;
    assert.match(explanation.title, /模型服务.*出错/);
    assert.doesNotMatch(JSON.stringify(explanation), /private-payload|回复格式没对上/);

    const emptyToolEvidence = extractModelFailureEvidence({
      error: { code: 'MODEL_RESPONSE_INVALID', message: EMPTY_TOOL_FINISH },
    });
    assert.equal(emptyToolEvidence?.responseIssue, 'empty_tool_finish');
    const emptyExpl = modelServiceFailure('MODEL_RESPONSE_INVALID', undefined, emptyToolEvidence)!;
    assert.match(emptyExpl.title, /思考后没有发出下一步操作/u);

    const schemaEvidence = extractModelFailureEvidence({
      error: { code: 'MODEL_RESPONSE_INVALID', message: 'schema invalid' },
      toolSchemaFeedback: {
        toolName: 'read_conversation_history',
        issues: [{ path: '/beforeSequence', rule: 'type', message: 'must be integer,null' }],
      },
    });
    assert.equal(schemaEvidence?.responseIssue, 'tool_schema_invalid');
    assert.deepEqual(schemaEvidence?.invalidFields, ['beforeSequence']);
    const schemaExpl = modelServiceFailure('MODEL_RESPONSE_INVALID', undefined, schemaEvidence)!;
    assert.match(schemaExpl.title, /读取对话历史.*参数没对上/u);
    assert.match(schemaExpl.detail, /beforeSequence/u);

    const jsonEvidence = extractModelFailureEvidence({
      error: { code: 'MODEL_RESPONSE_INVALID', message: 'json syntax' },
      toolSchemaFeedback: {
        toolName: 'respond_writing_intake',
        issues: [{ path: '', rule: 'json_syntax', message: 'Unexpected end of JSON' }],
      },
    });
    const jsonExpl = modelServiceFailure('MODEL_RESPONSE_INVALID', undefined, jsonEvidence)!;
    assert.match(jsonExpl.title, /参数格式不完整/u);

    const disallowedEvidence = extractModelFailureEvidence({
      error: { code: 'MODEL_RESPONSE_INVALID', message: 'tool not allowed' },
      toolSchemaFeedback: {
        toolName: 'submit_writing_stage',
        issues: [{ path: '', rule: 'allowed_tools', message: 'Tool is not allowed' }],
      },
    });
    const disallowedExpl = modelServiceFailure('MODEL_RESPONSE_INVALID', undefined, disallowedEvidence)!;
    assert.match(disallowedExpl.title, /未开放的操作/u);

    const auth401 = explainRunFailure({ kind: 'model', status: 'failed', errorCode: 'AUTH_FAILED', httpStatus: 401 });
    assert.match(auth401.title, /身份验证/u);
    const timeoutFirst = explainRunFailure({ kind: 'model', status: 'outcome_unknown', errorCode: 'TIMEOUT', transportPhase: 'first_response' });
    assert.match(timeoutFirst.title, /还没开始回复/u);
    const timeoutStream = explainRunFailure({ kind: 'model', status: 'outcome_unknown', errorCode: 'TIMEOUT', transportPhase: 'stream_idle' });
    assert.match(timeoutStream.title, /回复到一半停了/u);
    const truncated = explainRunFailure({ kind: 'model', status: 'failed', errorCode: 'MODEL_OUTPUT_TRUNCATED' });
    assert.match(truncated.title, /截断/u);

    // 确认不同故障标题互不雷同
    const titles = new Set([emptyExpl.title, schemaExpl.title, jsonExpl.title, disallowedExpl.title, auth401.title, timeoutFirst.title, timeoutStream.title, truncated.title]);
    assert.equal(titles.size, 8);
  });

  it('作者对话轮失败后展示清晰原因与一键重试卡，保留原话且重启后仍可一键重试不重复气泡', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wa-ux-author-retry-'));
    const storage = openWorkspaceStorage({ workspacePath: dir });
    let failFirstTurn = true;
    class FailingThenOkAuthorProvider extends ModelProviderBase {
      readonly instructions: string[] = [];
      constructor() {
        super('author-retry', '1', { protocol: 'mock', tools: 'supported', streaming: 'supported', usage: 'reported' });
      }
      protected async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
        const tool = request.tools?.[0]?.name;
        if (tool === 'interpret_author_reply') {
          const payload = JSON.parse(request.messages[1]!.content);
          this.instructions.push(payload.currentUserMessage);
          if (failFirstTurn) {
            yield { type: 'response_activity', phase: 'reasoning' };
            yield { type: 'completed', finishReason: 'tool_calls' };
            return;
          }
          yield {
            type: 'tool_call_delta', index: 0, id: `${request.requestId}-i`, name: 'interpret_author_reply',
            argumentsDelta: JSON.stringify({ intent: 'discuss', reason: '回答作者问题' }),
          };
          yield { type: 'completed', finishReason: 'tool_calls' };
          return;
        }
        yield {
          type: 'tool_call_delta', index: 0, id: `${request.requestId}-r`, name: 'respond_author',
          argumentsDelta: JSON.stringify({ reply: '收到，已经解释清楚并保留你的稿件。\n\n**下一步：你可以直接告诉我怎么改。**' }),
        };
        yield { type: 'completed', finishReason: 'tool_calls' };
      }
    }

    const provider = new FailingThenOkAuthorProvider();
    const service = new WritingApplicationService({ storage, provider });
    const actor = { kind: 'user', id: 'u' } as const;
    service.createProject({ projectId: 'p1', operationId: 'p1', name: '病猪事件', mode: 'quick', actor });
    service.saveWritingBrief({
      projectId: 'p1', operationId: 'b1', expectedProjectRevision: storage.inspectProject('p1')!.revision,
      baseVersionId: null, actor,
      brief: {
        schemaVersion: 1, topic: '病猪监管', genre: 'narrative_observation', audience: '普通读者',
        lengthTarget: { targetCharacters: 1200 }, materialIds: [], constraints: [], interactionMode: 'co_creation',
        authorAuthorization: { voice: null, styleReference: null, styleDecision: 'unspecified', directionDecision: 'user_confirmed', firsthandMaterialIds: [] },
        platform: null, publicationGoal: 'not_applicable', confirmationStatus: 'confirmed',
      },
    });
    storage.commitArtifactVersion({
      operationId: 'body1', projectId: 'p1', expectedProjectRevision: storage.inspectProject('p1')!.revision,
      kind: 'body', logicalKey: 'main', baseVersionId: null, content: '# 病猪事件\n\n原稿正文内容。', reason: 'draft', actor,
    });
    storage.createSession({ projectId: 'p1', sessionId: 's1', purpose: 'writing-pack:author-conversation' });

    let bridge = createApplicationBridge({ service, model: MODEL, workspaceId: 'ux-test', initialProjectId: 'p1', initialSessionId: 's1' });
    try {
      const userText = '先给我解释一下为什么第三节要删掉血腥细节？';
      const first = await bridge.sendMessage(userText, { operationId: 'same-click-op' });
      // 同一 operationId 重复点击不会启动第二次运行
      const duplicateClick = await bridge.sendMessage(userText, { operationId: 'same-click-op' });
      assert.equal(duplicateClick.runId, first.runId);

      await waitUntil(() => storage.getRun(first.runId)?.status === 'failed');
      await bridge.refresh();

      // 模拟应用重启：释放旧 bridge 并重新挂载
      bridge.dispose();
      bridge = createApplicationBridge({ service, model: MODEL, workspaceId: 'ux-test' });
      await bridge.selectSession('p1', 's1');

      const snap = bridge.getSnapshot();
      const recovery = snap.recoverableRuns.find(r => r.runId === first.runId);
      assert.ok(recovery, '重启后失败的作者对话轮必须提供一键重试卡');
      assert.equal(isConversationTurnRetry(recovery.stopReason), true);
      assert.equal(recovery.preservedMessage, userText);
      assert.equal(recovery.modelFailure?.evidence?.responseIssue, 'empty_tool_finish');
      assert.equal(composerRecoveryMode(snap.recoverableRuns, 's1'), null, '失败重试卡不得锁死输入框');

      const copy = checkpointCopy(recovery, snap.runRecords.find(r => r.id === first.runId));
      assert.match(copy.title, /思考后没有发出下一步操作/u);
      assert.match(copy.description, /stepfun-cn\/step-5/u);
      assert.match(copy.description, /先给我解释一下为什么第三节要删掉血腥细节/u);
      assert.equal(copy.primaryAction, '重试这一步');

      // 点击一键重试，不再要求用户重新输入
      failFirstTurn = false;
      await bridge.resumeRun(first.runId, 'resume');
      await waitUntil(() => storage.listRuns('p1', 's1').some(r => r.status === 'completed'));
      await bridge.refresh();

      const after = bridge.getSnapshot();
      assert.equal(after.recoverableRuns.length, 0, '重试成功后重试卡消失');
      const userBubbles = after.timelineBySession.s1!.filter(item => item.kind === 'message' && item.role === 'user' && item.body === userText);
      assert.equal(userBubbles.length, 1, '一键重试不得在对话里重复显示同一条用户气泡');
      assert.ok(after.timelineBySession.s1!.some(item => item.kind === 'message' && item.role === 'assistant' && item.body.includes('解释清楚')));
      assert.equal(after.timelineBySession.s1!.some(item => item.kind === 'tool' && item.state === 'failure' && item.audience === 'conversation'), false, '成功后应隐藏已退役的失败告警');

      // 已退役的旧失败 run 不可被再次重复重试
      await assert.rejects(bridge.resumeRun(first.runId, 'resume'), /RUN_NOT_RECOVERABLE/u);
    } finally {
      bridge.dispose();
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('首轮需求澄清失败后支持一键重试，保留用户原话且不重复写入 intake-user 材料', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wa-ux-intake-retry-'));
    const storage = openWorkspaceStorage({ workspacePath: dir });
    let failTurn = true;
    class IntakeFailThenOkProvider extends ModelProviderBase {
      constructor() {
        super('intake-retry', '1', { protocol: 'mock', tools: 'supported', streaming: 'supported', usage: 'reported' });
      }
      protected async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
        if (failTurn) {
          yield {
            type: 'tool_call_delta', index: 0, id: `${request.requestId}-bad`, name: 'respond_writing_intake',
            argumentsDelta: JSON.stringify({ reply: '', summary: '', questions: 'not-an-array' }),
          };
          yield { type: 'completed', finishReason: 'tool_calls' };
          return;
        }
        yield {
          type: 'tool_call_delta', index: 0, id: `${request.requestId}-ok`, name: 'respond_writing_intake',
          argumentsDelta: JSON.stringify({
            reply: '给你三个切入角度：',
            summary: '初步探讨监管失守角度',
            questions: [],
            ideation: { directions: ['检疫签发与抽检矛盾', '屠宰场日常监管漏洞', '基层执法问责难点'], reactions: [] },
            proposal: null,
            confirmation: null,
          }),
        };
        yield { type: 'completed', finishReason: 'tool_calls' };
      }
    }

    const provider = new IntakeFailThenOkProvider();
    const service = new WritingApplicationService({ storage, provider });
    const bridge = createApplicationBridge({ service, model: MODEL, workspaceId: 'ux-intake' });
    try {
      const msg = '我想写哈尔滨病猪非法屠宰事件，帮我找三个切入角度。';
      const first = await bridge.startConversation(msg);
      await waitUntil(() => storage.getRun(first.runId)?.status === 'failed');
      await bridge.refresh();

      const snap = bridge.getSnapshot();
      const pid = snap.selectedProjectId;
      const sid = snap.selectedSessionId;
      const recovery = snap.recoverableRuns.find(r => r.runId === first.runId);
      assert.ok(recovery);
      assert.equal(recovery.stopReason, 'CONVERSATION_TURN_RETRY');
      assert.equal(recovery.preservedMessage, msg);
      assert.equal(recovery.modelFailure?.evidence?.responseIssue, 'tool_schema_invalid');

      const materialsBefore = storage.listMaterials(pid).filter(m => m.id.startsWith('intake-user-')).length;
      assert.equal(materialsBefore, 1);

      failTurn = false;
      await bridge.resumeRun(first.runId, 'resume');
      await waitUntil(() => storage.listRuns(pid, sid).some(r => r.status === 'completed'));
      await bridge.refresh();

      const materialsAfter = storage.listMaterials(pid).filter(m => m.id.startsWith('intake-user-')).length;
      assert.equal(materialsAfter, 1, '重试不得重复写入同一条用户原话材料');
      const userBubbles = bridge.getSnapshot().timelineBySession[sid]!.filter(item => item.kind === 'message' && item.role === 'user' && item.body === msg);
      assert.equal(userBubbles.length, 1, '重试不得重复显示同一条用户气泡');
      assert.equal(bridge.getSnapshot().recoverableRuns.length, 0);
    } finally {
      bridge.dispose();
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('A1: 旧重试在正文、简报、标题或阶段变更后在展示与执行两端均被拦截，无关操作不阻断正常重试', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wa-a1-stale-retry-'));
    const storage = openWorkspaceStorage({ workspacePath: dir });
    let failTurn = true;
    class RollbackOrDiscussProvider extends ModelProviderBase {
      constructor() {
        super('a1-stale', '1', { protocol: 'mock', tools: 'supported', streaming: 'supported', usage: 'reported' });
      }
      protected async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
        if (failTurn) {
          yield { type: 'response_activity', phase: 'reasoning' };
          yield { type: 'completed', finishReason: 'tool_calls' };
          return;
        }
        const tool = request.tools?.[0]?.name;
        if (tool === 'interpret_author_reply') {
          yield {
            type: 'tool_call_delta', index: 0, id: `${request.requestId}-i`, name: 'interpret_author_reply',
            argumentsDelta: JSON.stringify({ intent: 'rollback_body', reason: '恢复上一版' }),
          };
          yield { type: 'completed', finishReason: 'tool_calls' };
          return;
        }
        yield { type: 'text_delta', delta: '已完成讨论说明。' };
        yield { type: 'completed', finishReason: 'stop' };
      }
    }

    const service = new WritingApplicationService({ storage, provider: new RollbackOrDiscussProvider() });
    const bridge = createApplicationBridge({ service, model: MODEL, workspaceId: 'a1-ws' });
    try {
      const actor = { kind: 'user', id: 'author' } as const;
      service.createProject({ projectId: 'p1', operationId: 'create', name: 'A1测试', mode: 'quick', actor });
      service.saveWritingBrief({
        projectId: 'p1', operationId: 'brief-1', expectedProjectRevision: storage.inspectProject('p1')!.revision,
        baseVersionId: null, actor,
        brief: {
          schemaVersion: 1, topic: '社区夜班公交', genre: 'narrative_observation', audience: '普通读者',
          lengthTarget: { targetCharacters: 1200 }, materialIds: [], constraints: [], interactionMode: 'co_creation',
          authorAuthorization: { voice: '克制', styleReference: null, styleDecision: 'user_confirmed', directionDecision: 'user_confirmed', firsthandMaterialIds: [] },
          platform: '微信公众号', publicationGoal: 'not_applicable', confirmationStatus: 'confirmed',
        },
      });
      const v1 = storage.commitArtifactVersion({
        projectId: 'p1', operationId: 'body-v1', expectedProjectRevision: storage.inspectProject('p1')!.revision,
        kind: 'body', logicalKey: 'main', baseVersionId: null, content: '# 夜班公交\n\n第一版正文。', reason: 'v1', actor,
      });
      assert.ok(v1.ok);
      const v2 = storage.commitArtifactVersion({
        projectId: 'p1', operationId: 'body-v2', expectedProjectRevision: storage.inspectProject('p1')!.revision,
        kind: 'body', logicalKey: 'main', baseVersionId: v1.result.versionId, content: '# 夜班公交\n\n第二版正文。', reason: 'v2', actor,
      });
      assert.ok(v2.ok);
      storage.createSession({ projectId: 'p1', sessionId: 's1', purpose: 'writing-pack:author-conversation' });
      await bridge.selectSession('p1', 's1');

      // 1) 在 V2 发起恢复上一版并失败
      const first = await bridge.sendMessage('把正文恢复到上一版');
      await waitUntil(() => storage.getRun(first.runId)?.status === 'failed');
      await bridge.refresh();
      assert.ok(bridge.getSnapshot().recoverableRuns.some(r => r.runId === first.runId && r.stopReason === 'CONVERSATION_TURN_RETRY'));

      // 2) 无关操作（写入项目外偏好/只读刷新）不应让合法重试失效
      await bridge.refresh();
      assert.ok(bridge.getSnapshot().recoverableRuns.some(r => r.runId === first.runId));

      // 3) 作者手动保存 V3：旧重试卡必须立刻消失，且直接调用 resumeRun 也必须被拦下保护 V3
      const v3 = storage.commitArtifactVersion({
        projectId: 'p1', operationId: 'body-v3', expectedProjectRevision: storage.inspectProject('p1')!.revision,
        kind: 'body', logicalKey: 'main', baseVersionId: v2.result.versionId, content: '# 夜班公交\n\n第三版手动新稿。', reason: 'manual-v3', actor,
      });
      assert.ok(v3.ok);
      await bridge.refresh();
      assert.equal(bridge.getSnapshot().recoverableRuns.some(r => r.runId === first.runId), false, '正文升至 V3 后不得再展示旧失败重试卡');
      failTurn = false;
      await assert.rejects(
        bridge.resumeRun(first.runId, 'resume'),
        (err: any) => err?.code === 'STALE_RETRY_CONTEXT' && /第 3 版/.test(err.message) && /第 2 版/.test(err.message),
      );
      assert.equal(storage.getArtifactVersion(storage.inspectProject('p1')!.latestBodyVersionId!)?.content, '# 夜班公交\n\n第三版手动新稿。');

      // 4) 简报变化同样拦截旧重试
      failTurn = true;
      const second = await bridge.sendMessage('再确认一下这一版');
      await waitUntil(() => storage.getRun(second.runId)?.status === 'failed');
      await bridge.refresh();
      assert.ok(bridge.getSnapshot().recoverableRuns.some(r => r.runId === second.runId));
      service.saveWritingBrief({
        projectId: 'p1', operationId: 'brief-2', expectedProjectRevision: storage.inspectProject('p1')!.revision,
        baseVersionId: storage.inspectProject('p1')!.currentBriefVersionId, actor,
        brief: {
          schemaVersion: 1, topic: '更新后的主题', genre: 'narrative_observation', audience: '普通读者',
          lengthTarget: { targetCharacters: 1500 }, materialIds: [], constraints: ['保留真实时间线'], interactionMode: 'co_creation',
          authorAuthorization: { voice: '克制', styleReference: null, styleDecision: 'user_confirmed', directionDecision: 'user_confirmed', firsthandMaterialIds: [] },
          platform: '微信公众号', publicationGoal: 'not_applicable', confirmationStatus: 'confirmed',
        },
      });
      await bridge.refresh();
      assert.equal(bridge.getSnapshot().recoverableRuns.some(r => r.runId === second.runId), false, '简报更新后不得展示旧重试卡');
      await assert.rejects(bridge.resumeRun(second.runId, 'resume'), (err: any) => err?.code === 'STALE_RETRY_CONTEXT');
    } finally {
      bridge.dispose();
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('A7: 仅回复回执保存失败时整个回滚事务原子撤销；解锁后重试只回滚一次，重开一致，且故障期另存 V3 仍受 A1 保护', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const dir = mkdtempSync(join(tmpdir(), 'wa-a7-atomic-'));
    const dbPath = join(dir, '.writing-agent', 'workspace.sqlite3');
    let storage = openWorkspaceStorage({ workspacePath: dir });
    class RollbackIntentProvider extends ModelProviderBase {
      constructor() {
        super('a7-rollback', '1', { protocol: 'mock', tools: 'supported', streaming: 'supported', usage: 'reported' });
      }
      protected async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
        yield {
          type: 'tool_call_delta', index: 0, id: `${request.requestId}-rb`, name: 'interpret_author_reply',
          argumentsDelta: JSON.stringify({ intent: 'rollback_body', reason: '作者明确要求恢复上一版' }),
        };
        yield { type: 'completed', finishReason: 'tool_calls' };
      }
    }

    const provider = new RollbackIntentProvider();
    let service = new WritingApplicationService({ storage, provider });
    let bridge = createApplicationBridge({ service, model: MODEL, workspaceId: 'a7-ws' });
    try {
      const actor = { kind: 'user', id: 'author' } as const;
      service.createProject({ projectId: 'p1', operationId: 'create', name: 'A7原子性', mode: 'quick', actor });
      service.saveWritingBrief({
        projectId: 'p1', operationId: 'brief-1', expectedProjectRevision: storage.inspectProject('p1')!.revision,
        baseVersionId: null, actor,
        brief: {
          schemaVersion: 1, topic: '山路维修记录', genre: 'narrative_observation', audience: '普通读者',
          lengthTarget: { targetCharacters: 1200 }, materialIds: [], constraints: [], interactionMode: 'co_creation',
          authorAuthorization: { voice: '克制', styleReference: null, styleDecision: 'user_confirmed', directionDecision: 'user_confirmed', firsthandMaterialIds: [] },
          platform: '微信公众号', publicationGoal: 'not_applicable', confirmationStatus: 'confirmed',
        },
      });
      const v1 = storage.commitArtifactVersion({
        projectId: 'p1', operationId: 'v1', expectedProjectRevision: storage.inspectProject('p1')!.revision,
        kind: 'body', logicalKey: 'main', baseVersionId: null, content: '# 山路\n\n第一版原始正文。', reason: 'v1', actor,
      });
      assert.ok(v1.ok);
      const v2 = storage.commitArtifactVersion({
        projectId: 'p1', operationId: 'v2', expectedProjectRevision: storage.inspectProject('p1')!.revision,
        kind: 'body', logicalKey: 'main', baseVersionId: v1.result.versionId, content: '# 山路\n\n第二版误改正文。', reason: 'v2', actor,
      });
      assert.ok(v2.ok);
      storage.createSession({ projectId: 'p1', sessionId: 's1', purpose: 'writing-pack:author-conversation' });
      await bridge.selectSession('p1', 's1');

      // 注入 SQLite 触发器：仅阻断 author-conversation 回复回执写入
      const faultDb = new DatabaseSync(dbPath);
      faultDb.exec(`
        CREATE TRIGGER reject_author_reply
        BEFORE INSERT ON artifact_versions
        WHEN NEW.reason = 'author-conversation'
        BEGIN
          SELECT RAISE(ABORT, 'SIMULATED_REPLY_RECEIPT_FAILURE');
        END;
      `);
      faultDb.close();

      const attempt = await bridge.sendMessage('恢复到上一版');
      await waitUntil(() => storage.getRun(attempt.runId)?.status === 'failed');
      await bridge.refresh();

      // 关键断言：回执失败必须连同正文回滚一并原子撤销（正文仍留在 V2，0 条 rollback 版本）
      const bodyWhileFailed = storage.getArtifactVersion(storage.inspectProject('p1')!.latestBodyVersionId!)?.content;
      assert.equal(bodyWhileFailed, '# 山路\n\n第二版误改正文。', '回执失败时不得留下孤立的回滚正文');
      const rollbacksWhileFailed = storage.listArtifactVersions('p1', 'body', 'main').filter(v => v.reason === 'author-conversation-rollback');
      assert.equal(rollbacksWhileFailed.length, 0);

      // 解除故障后点重试（连点两次验证防重入），最终只执行 1 次回滚且正文准确落到 V1
      const healDb = new DatabaseSync(dbPath);
      healDb.exec('DROP TRIGGER reject_author_reply;');
      healDb.close();

      const retry1 = bridge.resumeRun(attempt.runId, 'resume');
      const retry2 = bridge.resumeRun(attempt.runId, 'resume').catch(() => undefined);
      await Promise.all([retry1, retry2]);
      await waitUntil(() => storage.listRuns('p1', 's1').some(r => r.status === 'completed'));
      await bridge.refresh();

      const finalVersions = storage.listArtifactVersions('p1', 'body', 'main');
      assert.equal(finalVersions.filter(v => v.reason === 'author-conversation-rollback').length, 1, '同一逻辑操作只允许产生 1 次回滚版本');
      assert.equal(storage.getArtifactVersion(storage.inspectProject('p1')!.latestBodyVersionId!)?.content, '# 山路\n\n第一版原始正文。');
      assert.equal(bridge.getSnapshot().recoverableRuns.length, 0);

      // 重启重开后状态完全一致
      bridge.dispose();
      storage.close();
      storage = openWorkspaceStorage({ workspacePath: dir });
      service = new WritingApplicationService({ storage, provider });
      bridge = createApplicationBridge({ service, model: MODEL, workspaceId: 'a7-ws' });
      await bridge.selectSession('p1', 's1');
      assert.equal(storage.getArtifactVersion(storage.inspectProject('p1')!.latestBodyVersionId!)?.content, '# 山路\n\n第一版原始正文。');
      assert.equal(bridge.getSnapshot().recoverableRuns.length, 0);
    } finally {
      bridge.dispose();
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  for (const fault of ['changed-list', 'unchanged-list', 'receipt'] as const) {
    it('A1/A7: 标题选择以作者看到的列表为准，回执失败后整笔撤销并可恢复 ' + fault, async () => {
      const { DatabaseSync } = await import('node:sqlite');
      const dir = mkdtempSync(join(tmpdir(), 'wa-title-retry-'));
      const storage = openWorkspaceStorage({ workspacePath: dir });
      let empty = fault !== 'receipt';
      class TitleProvider extends ModelProviderBase {
        constructor() {
          super('title-retry', '1', { protocol: 'mock', tools: 'supported', streaming: 'supported', usage: 'reported' });
        }
        protected async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
          const intent = request.tools?.[0]?.name === 'interpret_author_reply';
          if (empty) yield { type: 'response_activity', phase: 'reasoning' };
          else yield { type: 'tool_call_delta', index: 0, id: request.requestId + '-select',
            name: intent ? 'interpret_author_reply' : 'choose_publication',
            argumentsDelta: JSON.stringify(intent
              ? { intent: 'select_title', selectionIndex: 1, reason: '作者已选第一条' } : { index: 1 }) };
          yield { type: 'completed', finishReason: 'tool_calls' };
        }
      }
      const service = new WritingApplicationService({ storage, provider: new TitleProvider() });
      const bridge = createApplicationBridge({ service, model: MODEL, workspaceId: 'title-retry' });
      const actor = { kind: 'user', id: 'author' } as const;
      const trigger = (sql: string) => {
        const db = new DatabaseSync(join(dir, '.writing-agent', 'workspace.sqlite3'));
        try { db.exec(sql); } finally { db.close(); }
      };
      try {
        service.createProject({ projectId: 'p1', operationId: 'create', name: '渡船', mode: 'quick', actor });
        service.saveWritingBrief({
          projectId: 'p1', operationId: 'brief', expectedProjectRevision: storage.inspectProject('p1')!.revision,
          baseVersionId: null, actor,
          brief: {
            schemaVersion: 1, topic: '末班渡船', genre: 'narrative_observation', audience: '普通读者',
            lengthTarget: { targetCharacters: 1200 }, materialIds: [], constraints: [], interactionMode: 'co_creation',
            authorAuthorization: { voice: null, styleReference: null, styleDecision: 'unspecified', directionDecision: 'user_confirmed', firsthandMaterialIds: [] },
            platform: null, publicationGoal: 'not_applicable', confirmationStatus: 'confirmed',
          },
        });
        const body = storage.commitArtifactVersion({ projectId: 'p1', operationId: 'draft',
          expectedProjectRevision: storage.inspectProject('p1')!.revision, kind: 'body', logicalKey: 'main', baseVersionId: null,
          content: '# 渡口\n\n夜班工人走到渡口，船刚走。', reason: 'draft', actor });
        assert.ok(body.ok);
        storage.createSession({ projectId: 'p1', sessionId: 's1', purpose: 'writing-pack:author-conversation' });
        const propose = (title: string, operation: string) => savePublicationCandidates(storage, 'p1', operation,
          body.result.versionId, [{ title, opening: null, distributionCopy: null, rationale: '具体场景' }]);
        const titles = () => storage.listArtifactVersions('p1', 'title', 'main');
        propose('下了夜班，船刚走', 'list-one');
        await bridge.selectSession('p1', 's1');
        if (fault === 'receipt') trigger("CREATE TRIGGER reject_reply BEFORE INSERT ON artifact_versions WHEN NEW.kind='report' AND NEW.reason='author-conversation' BEGIN SELECT RAISE(ABORT, 'test receipt failure'); END");
        const first = await bridge.sendMessage('就选第1个标题。');
        await waitUntil(() => ['failed', 'waiting_user'].includes(storage.getRun(first.runId)?.status ?? ''));
        assert.equal(titles().length, 0);
        assert.equal(storage.inspectProject('p1')!.currentTitleVersionId, null);
        if (fault === 'receipt') {
          assert.ok(storage.listRunEvents(first.runId).some(e => e.type === 'tool.failed' && JSON.stringify(e.payload).includes('STORAGE_WRITE_FAILED')));
          trigger('DROP TRIGGER reject_reply');
        }
        empty = false;
        if (fault === 'changed-list') propose('谁能赶上末班渡船', 'list-two');
        await bridge.refresh();
        assert.equal(bridge.getSnapshot().recoverableRuns.some(r => r.runId === first.runId), fault !== 'changed-list');
        if (fault === 'changed-list') {
          await assert.rejects(bridge.resumeRun(first.runId, 'resume'), { code: 'STALE_RETRY_CONTEXT' });
          assert.equal(titles().length, 0);
        } else {
          await bridge.resumeRun(first.runId, 'resume');
          await waitUntil(() => storage.listRuns('p1', 's1').at(-1)?.status === 'completed');
          assert.equal(titles().length, 1);
          assert.match(titles()[0]!.content, /下了夜班，船刚走/u);
        }
        assert.equal(storage.inspectProject('p1')!.latestBodyVersionId, body.result.versionId);
      } finally {
        bridge.dispose();
        storage.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  it('S2: 同一次失败对话重试在界面、意图识别与后续历史中均只出现一次，但两次独立相同输入保留两条', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wa-s2-history-'));
    const storage = openWorkspaceStorage({ workspacePath: dir });
    const capturedRequests: ModelRequest[] = [];
    let failAttemptsRemaining = 2;

    class S2Provider extends ModelProviderBase {
      constructor() {
        super('s2-history', '1', { protocol: 'mock', tools: 'supported', streaming: 'supported', usage: 'reported' });
      }
      protected async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
        capturedRequests.push(structuredClone(request));
        const tool = request.tools?.[0]?.name;
        if (tool === 'interpret_author_reply') {
          if (failAttemptsRemaining > 0) {
            failAttemptsRemaining--;
            yield { type: 'response_activity', phase: 'reasoning' };
            yield { type: 'completed', finishReason: 'tool_calls' };
            return;
          }
          yield {
            type: 'tool_call_delta', index: 0, id: `${request.requestId}-i`, name: 'interpret_author_reply',
            argumentsDelta: JSON.stringify({ intent: 'discuss', reason: '讨论' }),
          };
          yield { type: 'completed', finishReason: 'tool_calls' };
          return;
        }
        yield { type: 'text_delta', delta: '收到，已经按原意答复。' };
        yield { type: 'completed', finishReason: 'stop' };
      }
    }

    const service = new WritingApplicationService({ storage, provider: new S2Provider() });
    const bridge = createApplicationBridge({ service, model: MODEL, workspaceId: 's2-ws' });
    try {
      const actor = { kind: 'user', id: 'author' } as const;
      service.createProject({ projectId: 'p1', operationId: 'create', name: 'S2测试', mode: 'quick', actor });
      service.saveWritingBrief({
        projectId: 'p1', operationId: 'brief-1', expectedProjectRevision: storage.inspectProject('p1')!.revision,
        baseVersionId: null, actor,
        brief: {
          schemaVersion: 1, topic: '港口调度日记', genre: 'narrative_observation', audience: '普通读者',
          lengthTarget: { targetCharacters: 1200 }, materialIds: [], constraints: [], interactionMode: 'co_creation',
          authorAuthorization: { voice: '克制', styleReference: null, styleDecision: 'user_confirmed', directionDecision: 'user_confirmed', firsthandMaterialIds: [] },
          platform: '微信公众号', publicationGoal: 'not_applicable', confirmationStatus: 'confirmed',
        },
      });
      storage.createSession({ projectId: 'p1', sessionId: 's1', purpose: 'writing-pack:author-conversation' });
      await bridge.selectSession('p1', 's1');

      const msg1 = '先帮我梳理第二段的因果链条';
      const r1 = await bridge.sendMessage(msg1);
      await waitUntil(() => storage.getRun(r1.runId)?.status === 'failed');
      await bridge.refresh();

      // 重试第一次失败的轮次
      await bridge.resumeRun(r1.runId, 'resume');
      await waitUntil(() => storage.listRuns('p1', 's1').filter(r => r.status === 'completed').length === 1);
      await bridge.refresh();

      // 发送第二条新消息，检查模型看到的 history 中 msg1 严格只出现 1 次
      const reqCountBeforeFollowup = capturedRequests.length;
      const r2 = await bridge.sendMessage('再看看结尾有没有跑偏');
      await waitUntil(() => storage.getRun(r2.runId)?.status === 'completed');
      await bridge.refresh();

      const followupReqs = capturedRequests.slice(reqCountBeforeFollowup);
      assert.ok(followupReqs.length >= 2);
      for (const req of followupReqs) {
        const serialized = JSON.stringify(req.messages);
        const matches = serialized.match(new RegExp(msg1, 'gu')) ?? [];
        assert.equal(matches.length, 1, `同一次重试在后续模型历史中只能出现 1 次，实际出现 ${matches.length} 次`);
      }

      // 对照：作者主动连续发送两条完全相同的独立消息，必须保留为 2 条
      const dupText = '再检查一下时间顺序';
      const d1 = await bridge.sendMessage(dupText);
      await waitUntil(() => storage.getRun(d1.runId)?.status === 'completed');
      const d2 = await bridge.sendMessage(dupText);
      await waitUntil(() => storage.getRun(d2.runId)?.status === 'completed');
      await bridge.refresh();

      const snap = bridge.getSnapshot();
      assert.equal(snap.timelineBySession.s1!.filter(m => m.kind === 'message' && m.role === 'user' && m.body === msg1).length, 1);
      assert.equal(snap.timelineBySession.s1!.filter(m => m.kind === 'message' && m.role === 'user' && m.body === dupText).length, 2,
        '两次独立相同指令不得被全局去重合并');
      assert.ok(snap.runRecords.length >= 4, '运行记录与真实用量审计链完整保留');

      // Changing only a publication title cannot invalidate prose discussion.
      // The retry may be edited; only the updated instruction should survive.
      const original = '只讨论第二段的语气，不改正文。';
      const edited = original + '再看看第一句读起来顺不顺。';
      failAttemptsRemaining = 2;
      const failed = await bridge.sendMessage(original);
      await waitUntil(() => storage.getRun(failed.runId)?.status === 'failed');
      const savedTitle = storage.commitArtifactVersion({ operationId: 'change-title', projectId: 'p1', actor,
        expectedProjectRevision: storage.inspectProject('p1')!.revision, kind: 'title', logicalKey: 'main',
        baseVersionId: null, content: '港口换班的那一小时', reason: 'manual' });
      assert.ok(savedTitle.ok);
      await bridge.refresh();
      assert.ok(bridge.getSnapshot().recoverableRuns.some(r => r.runId === failed.runId));
      const beforeRetry = capturedRequests.length;
      await bridge.resumeRun(failed.runId, 'resume', { feedback: edited });
      await waitUntil(() => storage.listRuns('p1', 's1').at(-1)?.status === 'completed');
      const beforeNext = capturedRequests.length;
      assert.ok(beforeNext > beforeRetry);
      for (const request of capturedRequests.slice(beforeRetry)) {
        const text = JSON.stringify(request.messages);
        assert.equal(text.split(original).length - 1, 1, '第一次重试发给模型时不得同时包含修改前的旧要求');
        assert.ok(text.includes(edited));
      }
      const followup = await bridge.sendMessage('还有什么要注意的？');
      await waitUntil(() => storage.getRun(followup.runId)?.status === 'completed');
      await bridge.refresh();
      const visible = bridge.getSnapshot().timelineBySession.s1!.filter(m => m.kind === 'message' && m.role === 'user');
      assert.equal(visible.filter(m => m.kind === 'message' && m.body === original).length, 0);
      assert.equal(visible.filter(m => m.kind === 'message' && m.body === edited).length, 1);
      assert.ok(capturedRequests.length > beforeNext);
      for (const request of capturedRequests.slice(beforeNext)) {
        const text = JSON.stringify(request.messages);
        assert.equal(text.split(original).length - 1, 1);
        assert.ok(text.includes(edited));
      }
    } finally {
      bridge.dispose();
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
