import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { buildSync } from 'esbuild';

import { type ModelRequest, type ProviderStreamEvent } from '../../runtime/llm/src/index.js';
import { openWorkspaceStorage } from '../../storage/src/index.js';
import { WritingApplicationService } from '../../application/src/index.js';
import { createApplicationBridge } from '../../client-bridge/src/application-bridge.js';
import { ImmediateWorkflowProvider } from '../../client-bridge/test/helpers/workflow-provider.js';
import { collaborationState, readerSimulationFixtureEvents } from '../../application/test/collaboration-fixture.js';
import { withCheckpointIntent } from '../../application/test/intent-fixture.js';
import { checkpointCopy, resolveVisibleSessionRecoveries } from '../src/shell/interaction.js';

const MODEL = {
  model: 'stepfun-cn/step-5',
  providerLabel: 'cc-deepseek',
  credentialReference: 'test-cred',
  parameters: {},
};

async function waitUntil(condition: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await new Promise(r => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for condition');
}

function buildShellRenderer() {
  const root = mkdtempSync(join(tmpdir(), 'wa-a6-shell-'));
  const outfile = join(root, 'shell-renderer.cjs');
  buildSync({
    stdin: {
      contents: `
        import React from 'react';
        import { renderToStaticMarkup } from 'react-dom/server';
        import { WritingAgentShell } from './packages/ui/src/shell/WritingAgentShell.tsx';
        export function renderShell(bridge) {
          return renderToStaticMarkup(React.createElement(WritingAgentShell, {
            bridge,
            extensions: { extensionIds: [], listLaunchers: () => [], getPanel: () => undefined },
          }));
        }
      `,
      resolveDir: resolve('.'),
      loader: 'tsx',
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile,
    jsx: 'automatic',
    loader: { '.css': 'empty' },
    logLevel: 'silent',
  });
  const mod = createRequire(import.meta.url)(outfile) as { renderShell: (bridge: unknown) => string };
  return {
    renderShell: mod.renderShell,
    cleanup() { rmSync(root, { recursive: true, force: true }); },
  };
}

class A6WorkflowProvider extends ImmediateWorkflowProvider {
  readonly requests: ModelRequest[] = [];
  failAuthorTurn = false;
  revisedMarkdown = '# 渡船\n\n大雾封了渡口，第一屏直接落到停航矛盾。\n\n## 过河\n\n摆渡人拿起绳子，又松开了手。';

  constructor() {
    super('a6-workflow');
  }

  protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
    this.requests.push(structuredClone(request));
    if (request.tools?.length === 1 && request.tools[0]?.name === 'interpret_author_reply') {
      if (this.failAuthorTurn) {
        yield { type: 'response_activity', phase: 'reasoning' };
        yield { type: 'completed', finishReason: 'tool_calls' };
        return;
      }
      const userMsg = request.messages.find(m => m.role === 'user')?.content ?? '';
      const intent = userMsg.includes('按试读意见改') ? 'revise_body' : 'approve_checkpoint';
      yield {
        type: 'tool_call_delta',
        index: 0,
        id: `${request.requestId}-intent`,
        name: 'interpret_author_reply',
        argumentsDelta: JSON.stringify({ intent, reason: '语义解析作者要求' }),
      };
      yield { type: 'completed', finishReason: 'tool_calls' };
      return;
    }
    const state = collaborationState(request) as unknown as Record<string, unknown> | null;
    if (state?.actor === 'reader_revision' && state.revisionMode === 'author_directed') {
      yield { type: 'text_delta', delta: this.revisedMarkdown };
      yield { type: 'completed', finishReason: 'stop' };
      return;
    }
    const readerEvents = readerSimulationFixtureEvents(request);
    if (readerEvents) {
      yield* readerEvents;
      return;
    }
    yield* super.providerStream(request);
  }
}

async function setupFailedRevisionAtReaderCheckpoint(provider: A6WorkflowProvider) {
  const dir = mkdtempSync(join(tmpdir(), 'wa-a6-db-'));
  const storage = openWorkspaceStorage({ workspacePath: dir });
  const service = new WritingApplicationService({ storage, provider });
  const actor = { kind: 'user', id: 'author' } as const;
  service.createProject({ projectId: 'p', operationId: 'create-p', name: '渡船停航', mode: 'quick', actor });
  service.saveWritingBrief({
    projectId: 'p',
    operationId: 'brief-p',
    expectedProjectRevision: storage.inspectProject('p')!.revision,
    baseVersionId: null,
    actor,
    brief: {
      schemaVersion: 1,
      topic: '大雾停航的渡口',
      genre: 'narrative_observation',
      audience: '普通读者',
      lengthTarget: { targetCharacters: 1200 },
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
    model: MODEL.model,
    parameters: {},
    budget: { maxModelRequests: 60, maxToolCalls: 80, maxRetriesPerRequest: 0, maxMajorRevisions: 1 },
  };
  const draftRun = await service.runDraft(draftInput);
  const approve = (op: string) =>
    service.resumeDraft(
      withCheckpointIntent(storage, {
        ...draftInput,
        expectedProjectRevision: storage.inspectProject('p')!.revision,
        runId: draftRun.runId,
        operationId: op,
        decision: 'resume',
        userInstruction: '继续',
      }),
    ).result;
  await approve('step-outline');
  await approve('step-draft');

  const wait = storage.listRunEvents(draftRun.runId).findLast(e => e.type === 'run.waiting_user');
  assert.equal(wait?.payload.stage, 'review_reader');
  const originalBodyId = storage.inspectProject('p')!.latestBodyVersionId!;
  const originalBodyContent = storage.getArtifactVersion(originalBodyId)!.content;

  const bridge = createApplicationBridge({ service, model: MODEL, workspaceId: 'a6-test' });
  await bridge.selectSession('p', draftRun.sessionId);

  return {
    dir,
    storage,
    service,
    bridge,
    draftRunId: draftRun.runId,
    sessionId: draftRun.sessionId,
    originalBodyId,
    originalBodyContent,
    close() {
      bridge.dispose();
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('A6: 正常试读结束显示继续下一步；改稿失败后隐藏矛盾按钮并区分「按刚才的要求重试」与「跳过本次修改，按原稿继续」', async () => {
  const renderer = buildShellRenderer();
  const providerRetry = new A6WorkflowProvider();
  const cloneRetry = await setupFailedRevisionAtReaderCheckpoint(providerRetry);

  try {
    // 1) 正常试读完成（尚未发生失败）：界面直接提供「继续下一步」
    const normalHtml = renderer.renderShell(cloneRetry.bridge);
    assert.match(normalHtml, />继续下一步</u, '正常试读完成时应直接展示「继续下一步」按钮');
    assert.doesNotMatch(normalHtml, /按刚才的要求重试/u);
    assert.doesNotMatch(normalHtml, /跳过本次修改，按原稿继续/u);

    // 2) 触发试读后修改失败
    const instruction = '按试读意见改：第一屏直接落到停航矛盾，保留后面的过河段落。';
    providerRetry.failAuthorTurn = true;
    const failed = await cloneRetry.bridge.sendMessage(instruction);
    await waitUntil(() => cloneRetry.storage.getRun(failed.runId)?.status === 'failed');
    await cloneRetry.bridge.refresh();

    const snapFailed = cloneRetry.bridge.getSnapshot();
    const visible = resolveVisibleSessionRecoveries(
      snapFailed.recoverableRuns.filter(r => r.sessionId === cloneRetry.sessionId),
    );
    assert.equal(visible.length, 1, '失败恢复卡与待确认节点必须合并为一个无冲突的决策入口');
    assert.equal(visible[0]!.recovery.stopReason, 'CONVERSATION_TURN_RETRY');
    assert.equal(visible[0]!.skipCheckpoint?.runId, cloneRetry.draftRunId);
    const copy = checkpointCopy(visible[0]!.recovery, undefined, undefined, { coexistingCheckpoint: visible[0]!.skipCheckpoint });
    assert.equal(copy.primaryAction, '按刚才的要求重试');

    const failedHtml = renderer.renderShell(cloneRetry.bridge);
    assert.match(failedHtml, /按刚才的要求重试/u, '失败卡主按钮必须是「按刚才的要求重试」');
    assert.match(failedHtml, /跳过本次修改，按原稿继续/u, '失败卡次要按钮必须是「跳过本次修改，按原稿继续」');
    assert.doesNotMatch(failedHtml, />继续下一步</u, '存在未完成改稿失败卡时不得并列展示互相矛盾的「继续下一步」');
    assert.ok(failedHtml.includes('第一屏直接落到停航矛盾'), '失败卡应保留作者原话片段');

    // 3) 分支 A：点击「按刚才的要求重试」（含防双击校验） -> 走 author_directed reader_revision
    providerRetry.failAuthorTurn = false;
    const reqBeforeRetry = providerRetry.requests.length;
    const click1 = cloneRetry.bridge.resumeRun(visible[0]!.recovery.runId, 'resume');
    const click2 = cloneRetry.bridge.resumeRun(visible[0]!.recovery.runId, 'resume').catch(() => undefined);
    await Promise.all([click1, click2]);
    await waitUntil(() => {
      const waitEvent = cloneRetry.storage.listRunEvents(cloneRetry.draftRunId).findLast(e => e.type === 'run.waiting_user');
      return waitEvent?.payload.stage === 'review_editor';
    });
    await cloneRetry.bridge.refresh();

    const centralReqs = providerRetry.requests.slice(reqBeforeRetry).filter(r => (collaborationState(r) as any)?.actor === 'reader_revision');
    assert.equal(centralReqs.length, 1, '重试应直接走 1 次 author_directed 试读后改稿');
    assert.equal((collaborationState(centralReqs[0]!) as any)?.revisionMode, 'author_directed');
    assert.ok(JSON.stringify(centralReqs[0]!.messages).includes(instruction), '主笔请求必须携带作者完整原话');
    const revisedBody = cloneRetry.storage.getArtifactVersion(cloneRetry.storage.inspectProject('p')!.latestBodyVersionId!)!.content;
    assert.ok(revisedBody.includes('大雾封了渡口'), '重试后应保存新稿');
    assert.equal(revisedBody, cloneRetry.originalBodyContent.replace('快速项目已成功生成初稿。', '大雾封了渡口，第一屏直接落到停航矛盾。'),
      '仅改第一屏，不能捎带模型擅自替换的标题或多写的章节');

    const afterRetrySnap = cloneRetry.bridge.getSnapshot();
    assert.equal(afterRetrySnap.recoverableRuns.some(r => r.stopReason === 'CONVERSATION_TURN_RETRY'), false, '重试成功后失败卡必须消失');
    assert.equal(afterRetrySnap.timelineBySession[cloneRetry.sessionId]!.filter(m => m.kind === 'message' && m.role === 'user' && m.body === instruction).length, 1, '重试后不得出现重复用户气泡');
    const afterRetryHtml = renderer.renderShell(cloneRetry.bridge);
    assert.doesNotMatch(afterRetryHtml, /按刚才的要求重试/u);
    assert.doesNotMatch(afterRetryHtml, /跳过本次修改，按原稿继续/u);

    // 重启恢复核对
    const retryDir = cloneRetry.dir;
    cloneRetry.bridge.dispose();
    cloneRetry.storage.close();
    const reopenedStorage = openWorkspaceStorage({ workspacePath: retryDir });
    const reopenedBridge = createApplicationBridge({
      service: new WritingApplicationService({ storage: reopenedStorage, provider: providerRetry }),
      model: MODEL,
      workspaceId: 'a6-test',
    });
    try {
      await reopenedBridge.selectSession('p', cloneRetry.sessionId);
      const reopenedSnap = reopenedBridge.getSnapshot();
      assert.equal(reopenedSnap.recoverableRuns.some(r => r.stopReason === 'CONVERSATION_TURN_RETRY'), false);
      assert.equal(reopenedStorage.getArtifactVersion(reopenedStorage.inspectProject('p')!.latestBodyVersionId!)!.content, revisedBody);
    } finally {
      reopenedBridge.dispose();
      reopenedStorage.close();
      rmSync(retryDir, { recursive: true, force: true });
    }
  } finally {
    // 清理（cloneRetry.dir 可能已在重启步骤删除）
    try { cloneRetry.close(); } catch { /* already closed */ }
  }

  // 4) 分支 B：独立副本点击「跳过本次修改，按原稿继续」 -> 不采用失败指令，原稿推进，旧失败卡退役
  const providerSkip = new A6WorkflowProvider();
  const cloneSkip = await setupFailedRevisionAtReaderCheckpoint(providerSkip);
  try {
    const failedInstruction = '按试读意见改：整篇重写第一屏并换掉开头。';
    providerSkip.failAuthorTurn = true;
    const failed = await cloneSkip.bridge.sendMessage(failedInstruction);
    await waitUntil(() => cloneSkip.storage.getRun(failed.runId)?.status === 'failed');
    await cloneSkip.bridge.refresh();

    // A failed retry must not leave its predecessor in the next model request.
    await cloneSkip.bridge.resumeRun(failed.runId, 'resume');
    await waitUntil(() => {
      const newest = cloneSkip.storage.listRuns('p', cloneSkip.sessionId).at(-1);
      return newest?.id !== failed.runId && newest?.status === 'failed';
    });
    await cloneSkip.bridge.refresh();
    const snapFailed = cloneSkip.bridge.getSnapshot();
    const visible = resolveVisibleSessionRecoveries(
      snapFailed.recoverableRuns.filter(r => r.sessionId === cloneSkip.sessionId),
    );
    assert.equal(visible.length, 1);
    const skipTarget = visible[0]!.skipCheckpoint!;
    assert.ok(skipTarget.checkpointApproval, '待确认节点应绑定防重入的 checkpointApproval');

    providerSkip.failAuthorTurn = false;
    const reqBeforeSkip = providerSkip.requests.length;
    // 点击「跳过本次修改，按原稿继续」（含双击幂等检验）
    const s1 = cloneSkip.bridge.resumeRun(skipTarget.runId, 'resume', { checkpointApproval: skipTarget.checkpointApproval });
    const s2 = cloneSkip.bridge.resumeRun(skipTarget.runId, 'resume', { checkpointApproval: skipTarget.checkpointApproval }).catch(() => undefined);
    await Promise.all([s1, s2]);
    await waitUntil(() => {
      const waitEvent = cloneSkip.storage.listRunEvents(cloneSkip.draftRunId).findLast(e => e.type === 'run.waiting_user');
      return waitEvent?.payload.stage === 'review_editor' || cloneSkip.storage.getRun(cloneSkip.draftRunId)?.status === 'completed';
    });
    await cloneSkip.bridge.refresh();

    const postSkipReqs = providerSkip.requests.slice(reqBeforeSkip);
    assert.equal(postSkipReqs.some(r => collaborationState(r)?.actor === 'reader_revision'), false);
    assert.equal(cloneSkip.storage.getArtifactVersion(cloneSkip.storage.inspectProject('p')!.latestBodyVersionId!)!.content,
      cloneSkip.originalBodyContent, '跳过修改应将原稿直接交给编辑，不再自动改稿');
    assert.equal(
      postSkipReqs.some(r => (collaborationState(r) as any)?.revisionMode === 'author_directed'),
      false,
      '跳过本次修改不得走 author_directed 改稿路径',
    );
    assert.equal(
      postSkipReqs.some(r => JSON.stringify(r.messages).includes(failedInstruction)),
      false,
      '跳过本次修改不得把失败的修改指令带入后续修订请求',
    );
    const afterSkipSnap = cloneSkip.bridge.getSnapshot();
    const { authorConversationHistory } = await import('../../application/src/author-conversation.js');
    assert.equal(afterSkipSnap.timelineBySession[cloneSkip.sessionId]!.filter(m => m.kind === 'message' &&
      m.role === 'user' && m.body === failedInstruction).length, 1, '作者可以在界面回看原话，重试不重复显示');
    assert.equal(authorConversationHistory(cloneSkip.storage, 'p', cloneSkip.sessionId)
      .some(item => item.content.includes(failedInstruction)), false, '跳过的整条重试链都不进入下一轮模型历史');
    assert.equal(afterSkipSnap.recoverableRuns.some(r => r.stopReason === 'CONVERSATION_TURN_RETRY'), false, '跳过继续后旧失败卡必须退役');
    const afterSkipHtml = renderer.renderShell(cloneSkip.bridge);
    assert.doesNotMatch(afterSkipHtml, /按刚才的要求重试/u);
    assert.doesNotMatch(afterSkipHtml, /跳过本次修改，按原稿继续/u);

    // 重启核对：旧失败卡不复活
    const skipDir = cloneSkip.dir;
    cloneSkip.bridge.dispose();
    cloneSkip.storage.close();
    const reopenedStorage = openWorkspaceStorage({ workspacePath: skipDir });
    const reopenedBridge = createApplicationBridge({
      service: new WritingApplicationService({ storage: reopenedStorage, provider: providerSkip }),
      model: MODEL,
      workspaceId: 'a6-test',
    });
    try {
      await reopenedBridge.selectSession('p', cloneSkip.sessionId);
      assert.equal(reopenedBridge.getSnapshot().recoverableRuns.some(r => r.stopReason === 'CONVERSATION_TURN_RETRY'), false);
    } finally {
      reopenedBridge.dispose();
      reopenedStorage.close();
      rmSync(skipDir, { recursive: true, force: true });
    }
  } finally {
    try { cloneSkip.close(); } catch { /* already closed */ }
    renderer.cleanup();
  }
});
