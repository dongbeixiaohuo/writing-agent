import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { ModelProviderBase, type ModelRequest, type ProviderStreamEvent } from '../../runtime/llm/src/index.js';
import { EMPTY_TOOL_FINISH } from '../../runtime/llm/src/model-service-failures.js';
import { openWorkspaceStorage } from '../../storage/src/index.js';
import { WritingApplicationService } from '../../application/src/index.js';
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
});
