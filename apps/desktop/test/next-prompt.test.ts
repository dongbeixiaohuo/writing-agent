import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { setAuthorPreferenceFromUserText } from '../../../packages/application/src/author-preferences.js';
import { NEXT_PROMPT } from '../../../packages/application/src/next-prompt-instruction.js';
import { openWorkspaceStorage } from '../../../packages/storage/src/index.js';
import { CredentialBroker } from '../../../packages/runtime/credentials/src/index.js';
import { ModelProviderBase, type ModelRequest, type ProviderStreamEvent } from '../../../packages/runtime/llm/src/index.js';
import { DesktopApplicationHost } from '../src/application-host.js';
import { markDesktopProviderVerified, saveDesktopProviderProfile, saveModelGroups } from '../src/provider-profile.js';
import { nextPromptContext, predictionStage, readNextPrompt } from '../src/next-prompt.js';

const hint = '把晚班那一段展开，先写最后一趟车上的人。';
const reply = '提纲里写了通勤的时间成本，晚班回家这一段还只有一句。';

async function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'wa-predict-'));
  const path = join(root, 'provider.json');
  const credentials = new CredentialBroker({ environment: {} });
  const { config } = await saveDesktopProviderProfile(path, credentials, {
    profileId: null, kind: 'openai_compatible', providerId: 'test', baseURL: 'https://example.test/v1',
    model: 'writer', models: ['writer', 'balanced', 'fast', 'unverified'], tools: 'supported', usage: 'unknown',
    apiKey: 'synthetic-test-key', persistence: 'session',
  });
  const profileId: string = JSON.parse(readFileSync(path, 'utf8')).activeProfileId;
  const selection = (model: string) => ({ profileId, model });
  for (const model of ['writer', 'balanced', 'fast']) markDesktopProviderVerified(path, profileId, { ...config, model });
  const groups = { writing: selection('writer'), planning: selection('balanced'), review: selection('fast') };
  saveModelGroups(path, groups);
  const predictions: ModelRequest[] = [];
  const state = { mode: 'normal' as 'normal' | 'stall' | 'fail' | 'empty' | 'malformed' | 'timeout', suggestion: hint, truncate: 0 };
  class Probe extends ModelProviderBase {
    constructor() { super('test', 'probe', { protocol: 'mock', streaming: 'supported', tools: 'supported', usage: 'unknown' }); }
    protected async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      if (request.requestId.startsWith('desktop-next-prompt-')) {
        predictions.push(request);
        if (state.truncate > 0) {
          state.truncate--;
          // Even valid-looking JSON is unsafe once the provider reports max_tokens.
          yield { type: 'text_delta', delta: '{"suggestion":"不要让这段残缺内容进入下一次请求。"}' };
          yield { type: 'usage', usage: { inputTokens: 1400, outputTokens: 4096, totalTokens: 5496, cacheReadTokens: null, reasoningTokens: null } };
          yield { type: 'completed', finishReason: 'max_tokens' };
          return;
        }
        if (state.mode === 'stall') await new Promise<void>(resolve => request.signal!.addEventListener('abort', () => resolve(), { once: true }));
        if (state.mode === 'fail') throw new Error('simulated disconnect');
        if (state.mode === 'timeout') {
          yield { type: 'error', error: { code: 'TIMEOUT', message: 'simulated timeout', retryable: true } };
          return;
        }
        yield { type: 'text_delta', delta: '{"suggestion":' };
        if (state.mode !== 'malformed') yield { type: 'text_delta', delta: JSON.stringify(state.mode === 'empty' ? null : state.suggestion) + '}' };
        yield { type: 'usage', usage: { inputTokens: 620, outputTokens: 94, totalTokens: 714, cacheReadTokens: 0, reasoningTokens: null } };
        yield { type: 'completed', finishReason: 'stop' };
        return;
      }
      yield { type: 'tool_call_delta', index: 0, id: request.requestId, name: 'respond_writing_intake',
        argumentsDelta: JSON.stringify({ reply, summary: '夜班通勤的代价', questions: [] }) };
      yield { type: 'completed', finishReason: 'tool_calls' };
    }
  }
  const open = () => new DesktopApplicationHost({ workspacePath: root, providerProfilePath: path, credentials, providerFactory: () => new Probe() });
  let host = open();
  t.after(() => { host.close(); rmSync(root, { force: true, recursive: true }); });
  return {
    get host() { return host; }, root, groups, selection, predictions, state,
    history() {
      const s = host.bridge.getSnapshot();
      return host.nextPromptHistory(s.selectedProjectId, s.selectedSessionId);
    },
    reopen() { host.close(); host = open(); },
    async turn(input = '写写夜班通勤，开头别讲大道理') {
      await host.bridge.startConversation(input);
      for (let i = 0; i < 100 && host.bridge.getSnapshot().activeRunId; i++) {
        await delay(10);
        await host.bridge.refresh();
      }
      const snapshot = host.bridge.getSnapshot();
      assert.equal(snapshot.runRecords.at(-1)?.status, 'completed');
      assert.ok(snapshot.nextPromptTurnId, 'a live completed intake must enable a suggestion');
      return snapshot.nextPromptTurnId;
    },
  };
}

test('live turn uses balanced model once, has no tools, history, draft or workflow side effects', async t => {
  const { host, predictions, turn, root } = await fixture(t);
  await turn('只在上一篇出现的内容');
  const previousId = host.bridge.getSnapshot().selectedProjectId;
  const storage = openWorkspaceStorage({ workspacePath: root });
  try {
    setAuthorPreferenceFromUserText(storage, previousId, 'remember', '记住我的写作偏好：先写看到的动作。');
  } finally { storage.close(); }
  const id = await turn();
  const before = host.bridge.getSnapshot();
  assert.equal(predictions.length, 0);
  assert.deepEqual((await host.providerStatus('summary')).nextPrompt, { enabled: true, selection: null });
  const ask = () => host.nextPromptSuggestion(id, 'predict');
  assert.deepEqual(await Promise.all([ask(), ask()]), [hint, hint]);
  assert.equal(await host.nextPromptSuggestion('not-this-turn', 'predict'), null);
  await host.bridge.refresh();
  assert.equal(host.bridge.getSnapshot().nextPromptTurnId, id);
  assert.equal(await ask(), hint);
  assert.equal(predictions.length, 1);
  const request = predictions[0]!;
  assert.equal(request.model, 'balanced');
  assert.deepEqual(request.parameters, { maxOutputTokens: 4096, disableConfiguredThinking: true, lightReasoning: true });
  assert.equal(request.tools, undefined);
  assert.equal(request.messages[0]!.content, NEXT_PROMPT.text);
  const context = JSON.stringify(request.messages);
  assert.match(context, /开头别讲大道理/);
  assert.match(context, /先写看到的动作/);
  assert.ok(!context.includes(previousId));
  assert.doesNotMatch(context, /记住我的写作偏好|sourceUserText|sourceProjectId/);
  assert.ok(context.includes(reply));
  assert.doesNotMatch(context, /上一篇出现|synthetic-test-key|example\.test|credentialRef|respond_writing_intake/);
  assert.deepEqual(host.bridge.getSnapshot().runRecords, before.runRecords);
  assert.deepEqual(host.bridge.getSnapshot().timelineBySession, before.timelineBySession);
  await host.bridge.selectProject(before.selectedProjectId);
  assert.equal(host.bridge.getSnapshot().nextPromptTurnId, undefined);
  assert.equal(await ask(), null);
});

test('independent override persists, toggle survives restart, follow mode tracks balanced reassignment', async t => {
  const app = await fixture(t);
  const custom = { enabled: true, selection: app.selection('fast') };
  await assert.rejects(app.host.configureNextPrompt({ ...custom, selection: app.selection('unverified') }), /MODEL_UNAVAILABLE/);
  await assert.rejects(app.host.configureNextPrompt({ enabled: false, selection: app.selection('unverified') }), /MODEL_UNAVAILABLE/);
  await assert.rejects(app.host.configureNextPrompt({ ...custom, enabled: 'true' }), /SETTINGS_INVALID/);
  await app.host.configureNextPrompt(custom);
  app.reopen();
  assert.deepEqual((await app.host.providerStatus()).nextPrompt, custom);
  assert.deepEqual((await app.host.providerStatus()).modelGroups, app.groups);
  await app.host.nextPromptSuggestion(await app.turn(), 'predict');
  assert.equal(app.predictions[0]?.model, 'fast');
  assert.equal(app.predictions[0]?.parameters.maxOutputTokens, 4096);
  await app.host.configureNextPrompt({ ...custom, enabled: false });
  app.reopen();
  const disabled = await app.turn();
  assert.equal(await app.host.nextPromptSuggestion(disabled, 'predict'), null);
  assert.equal(app.predictions.length, 1);
  await app.host.configureNextPrompt({ enabled: true, selection: null });
  assert.equal(await app.host.nextPromptSuggestion(disabled, 'predict'), null, 'enabling is not retroactive');
  await app.host.configureModelGroups({ ...app.groups, planning: app.selection('writer') });
  const next = await app.turn();
  assert.equal(await app.host.nextPromptSuggestion(next, 'predict'), hint);
  assert.equal(app.predictions.at(-1)?.model, 'writer');
  writeFileSync(join(app.root, 'next-prompt.json'), '{');
  app.reopen();
  assert.equal((await app.host.providerStatus()).nextPrompt?.enabled, false);
  assert.equal(app.host.bridge.getSnapshot().nextPromptTurnId, undefined);
  app.reopen();
  assert.equal((await app.host.providerStatus()).nextPrompt?.enabled, false);
});

test('a slow prediction cannot lock writing, leak across projects, or survive typing, disabling or close', async t => {
  const app = await fixture(t);
  app.state.mode = 'stall';
  for (const action of ['switch', 'dismiss', 'disable', 'close']) {
    const id = await app.turn();
    const prediction = app.host.nextPromptSuggestion(id, 'predict');
    await delay(15);
    const request = app.predictions.at(-1);
    assert.equal(request?.signal?.aborted, false);
    assert.equal(app.host.hasWorkBeforeRestart(), false);
    if (action === 'switch') await app.turn('下一篇稿子');
    if (action === 'dismiss') await app.host.nextPromptSuggestion(id, 'dismiss');
    if (action === 'disable') await app.host.configureNextPrompt({ enabled: false, selection: null });
    if (action === 'close') app.host.close();
    assert.equal(request.signal.aborted, true);
    assert.equal(await prediction, null);
    assert.equal(await app.host.nextPromptSuggestion(id, 'predict'), null);
    if (action === 'disable') await app.host.configureNextPrompt({ enabled: true, selection: null });
  }
});

test('only a provider-confirmed truncation gets one shorter attempt within the same turn', async t => {
  const app = await fixture(t);
  app.state.truncate = 1;
  const id = await app.turn();
  const predict = () => app.host.nextPromptSuggestion(id, 'predict');
  assert.deepEqual(await Promise.all([predict(), predict()]), [hint, hint]);
  assert.equal(await predict(), hint);
  assert.equal(app.predictions.length, 2);
  const first = app.predictions[0]!;
  const second = app.predictions[1]!;
  assert.notEqual(first.requestId, second.requestId);
  assert.equal(first.signal, second.signal);
  assert.equal(first.model, second.model);
  assert.equal(second.tools, undefined);
  assert.deepEqual(first.parameters, second.parameters);
  assert.equal(first.messages[0]!.content, second.messages[0]!.content);
  assert.ok(second.messages[1]!.content.length < first.messages[1]!.content.length);
  assert.match(second.messages[1]!.content, /开头别讲大道理/);
  assert.doesNotMatch(second.messages[1]!.content, /残缺内容/);
  const log = await app.history();
  assert.equal(log.length, 1);
  assert.equal(log[0]?.outcome, 'suggested');
  assert.equal(log[0]?.model, 'balanced');
  assert.deepEqual(log[0]?.attempts, [{ outputTokens: 4096, totalTokens: 5496 }, { outputTokens: 94, totalTokens: 714 }]);
  app.state.truncate = 3;
  const next = await app.turn();
  assert.equal(await app.host.nextPromptSuggestion(next, 'predict'), null);
  assert.equal(await app.host.nextPromptSuggestion(next, 'predict'), null);
  assert.equal(app.predictions.length, 4);
  assert.equal((await app.history())[0]?.outcome, 'truncated');
  assert.equal(app.host.bridge.getSnapshot().lastError, null);
});

test('a single 60 second deadline covers both attempts and a late reply cannot take over', async t => {
  const app = await fixture(t);
  const id = await app.turn();
  const deadline = new AbortController();
  const timeout = t.mock.method(AbortSignal, 'timeout', () => deadline.signal);
  app.state.mode = 'stall';
  app.state.truncate = 1;
  const prediction = app.host.nextPromptSuggestion(id, 'predict');
  for (let i = 0; i < 100 && app.predictions.length < 2; i++) await delay(5);
  assert.equal(app.predictions.length, 2);
  assert.equal(timeout.mock.callCount(), 1);
  assert.deepEqual(timeout.mock.calls[0]?.arguments, [60_000]);
  assert.equal(app.host.hasWorkBeforeRestart(), false);
  deadline.abort(new DOMException('time up', 'TimeoutError'));
  assert.equal(await prediction, null);
  assert.equal(await app.host.nextPromptSuggestion(id, 'predict'), null);
  const [record] = await app.history();
  assert.equal(record?.outcome, 'timeout');
  assert.equal(record?.attempts.length, 2);
  assert.equal(record?.attempts[1]?.outputTokens, null);
  assert.equal(app.predictions.length, 2);
  assert.equal(app.host.bridge.getSnapshot().lastError, null);
});

test('empty and failed predictions do not retry or produce conversation errors', async t => {
  const app = await fixture(t);
  for (const [mode, expected] of [['empty', 'empty'], ['fail', 'failed'], ['malformed', 'invalid'], ['timeout', 'timeout']] as const) {
    app.state.mode = mode;
    const id = await app.turn();
    assert.equal(await app.host.nextPromptSuggestion(id, 'predict'), null);
    assert.equal(await app.host.nextPromptSuggestion(id, 'predict'), null);
    assert.equal(app.host.bridge.getSnapshot().lastError, null);
    const [record] = await app.history();
    assert.equal(record?.outcome, expected);
    assert.equal(record?.attempts.length, 1);
  }
  assert.equal(app.predictions.length, 4);
});

test('prediction history is local, session-specific and excludes the text, prompts and provider details', async t => {
  const app = await fixture(t);
  const id = await app.turn();
  const { selectedProjectId: project, selectedSessionId: session, projects } = app.host.bridge.getSnapshot();
  app.state.suggestion = '继续下一步';
  assert.equal(await app.host.nextPromptSuggestion(id, 'predict'), null);
  const records = await app.history();
  assert.equal(records[0]?.outcome, 'filtered');
  assert.equal(records[0]?.stage, '需求交流');
  assert.equal(app.predictions.length, 1);
  assert.deepEqual(await app.host.nextPromptHistory(project, 'another-session'), []);
  const directory = join(app.root, '.writing-agent', 'logs', 'next-prompt');
  const path = join(directory, readdirSync(directory)[0]!);
  assert.doesNotMatch(readFileSync(path, 'utf8'), /继续下一步|夜班|通勤|synthetic-test-key|example\.test|指令|下一句话/);
  appendFileSync(path, '{broken line\n');
  app.reopen();
  await app.host.bridge.selectProject(project);
  assert.deepEqual(await app.history(), [], 'a project without a selected session cannot read the session log');
  await app.host.bridge.selectSession(project, session);
  assert.deepEqual(await app.history(), records);
  const next = await app.turn();
  assert.deepEqual(await app.host.nextPromptHistory(project, session), []);
  assert.deepEqual(await app.history(), []);
  app.state.mode = 'stall';
  app.state.truncate = 1;
  const active = app.host.nextPromptSuggestion(next, 'predict');
  for (let i = 0; i < 100 && app.predictions.length < 3; i++) await delay(5);
  await app.host.nextPromptSuggestion(next, 'dismiss');
  assert.equal(await active, null);
  const [cancelled] = await app.history();
  assert.equal(cancelled?.outcome, 'cancelled');
  assert.equal(cancelled?.attempts.length, 2);
  await app.host.deleteProject(project, projects.find(p => p.id === project)!.name);
  assert.equal(existsSync(path), false);
  assert.deepEqual(await app.history(), [cancelled]);
});

test('context samples the saved manuscript, style and open issues without diagnostic text or raw sources', async t => {
  const app = await fixture(t);
  await app.turn();
  const snapshot = app.host.bridge.getSnapshot();
  const context = nextPromptContext({
    ...snapshot, projectStyle: { name: '生活随笔', version: 1, id: 'style' },
    previewDocument: { id: 'v2', version: 2, status: 'draft', title: '夜班', body: '末班车来了。' + '等'.repeat(100_000) + '他没上车。' },
    factCheckWorkspace: { ...snapshot.factCheckWorkspace, status: 'blocked', assessment: {
      status: 'blocked', reportHash: 'hash', claimsHash: 'hash', blockers: ['C001'], claims: [{
        claimId: 'C001', claimText: '线路晚十点停运', recommendedAction: '核准末班时间', status: 'CONTRADICTED', location: '开头',
        risk: 'red', supportScope: 'none', evidenceId: null, evidenceSummary: '未公开的来源', sourceReference: null,
      }],
    } },
    timelineBySession: { [snapshot.selectedSessionId]: [
      ...(snapshot.timelineBySession[snapshot.selectedSessionId] ?? []),
      { id: 'm1', kind: 'message', role: 'user', createdAt: '', body: '看看这一版，参考 https://sample.test/?key=private' },
      { id: 'm2', kind: 'message', role: 'assistant', createdAt: '', body: '已核查。' },
      { id: 'm3', kind: 'message', role: 'assistant', createdAt: '', audience: 'diagnostic', body: '诊断数据' },
    ] },
  }, ['用具体场景开头', '不要介绍背景', '保留口语', '避免排比', '不需要带入的第五条']);
  assert.deepEqual(context?.preferences.approved, ['用具体场景开头', '不要介绍背景', '保留口语', '避免排比']);
  const text = JSON.stringify(context);
  for (const expected of ['生活随笔', '末班车来了', '他没上车', '线路晚十点停运', '开头', '看看这一版']) assert.ok(text.includes(expected));
  assert.doesNotMatch(text, /sample\.test|private|诊断数据|未公开的来源|核准末班时间/);
  assert.ok(text.length < 3000);
});

test('only one concise author instruction may be offered, never an echo, list or assistant answer', () => {
  const read = (suggestion: unknown) => readNextPrompt(JSON.stringify({ suggestion }), ['保留开头，重写第二段。']);
  for (const bad of [null, ' ', '继续优化', '保留开头 重写第二段', '改开头\n改结尾', '我会继续写下去', '建议你看看下一段', '1. 改写 2. 修改', 'x'.repeat(241), ['甲', '乙']]) {
    assert.equal(read(bad), null);
  }
  assert.equal(readNextPrompt('{"suggestion":"改结尾","other":"内容"}', []), null);
  assert.equal(readNextPrompt('incomplete', []), null);
  assert.equal(read(hint), hint);
  for (const length of [73, 239, 240]) assert.equal(read('写'.repeat(length)), '写'.repeat(length));
  assert.equal(read('写'.repeat(239) + '🚌'), '写'.repeat(239) + '🚌');
  assert.equal(read('写'.repeat(240) + '🚌'), null);
});

test('a continue button does not silence an edit, and a director receipt cannot hide a completed check', async t => {
  const app = await fixture(t);
  await app.turn();
  const s = app.host.bridge.getSnapshot();
  const sessionId = s.selectedSessionId;
  const checkpoint = nextPromptContext({ ...s, recoverableRuns: [{
    runId: 'review', sessionId, status: 'waiting_user', stopReason: 'CO_CREATION_CHECKPOINT',
    checkpointStage: 'review_editor', nextStage: 'review_reader',
  }] })!;
  assert.match(checkpoint.latestResult.availableAction!, /继续下一步/);
  assert.equal(readNextPrompt(JSON.stringify({ suggestion: checkpoint.latestResult.availableAction }), []), null);
  assert.equal(readNextPrompt(JSON.stringify({ suggestion: hint }), checkpoint.recentAuthorRequests), hint);

  const messages = [
    { id: 'm1', kind: 'message', role: 'user', createdAt: '', body: '请继续核查当前稿件。' },
    { id: 'm2:fact-report', kind: 'message', role: 'assistant', stage: 'fact_check', createdAt: '',
      body: '本次核查完成。\n详细记录和原始出处' },
    { id: 'm3:director', kind: 'message', role: 'assistant', createdAt: '', body: '本轮写作已完成。' },
  ] as const;
  const completed = { ...s, timelineBySession: { [sessionId]: messages } };
  const context = nextPromptContext(completed)!;
  assert.equal(predictionStage(completed), '事实核查');
  assert.equal(context.latestResult.stage, 'fact_check');
  assert.equal(context.latestResult.reply, '本次核查完成。');
  assert.equal(context.allowSourceFollowUp, false);
  const following = nextPromptContext({ ...s, timelineBySession: { [sessionId]: [
    ...messages, { ...messages[0], id: 'new', body: '只改最后一句。' }, { ...messages[2], id: 'm4:director' },
  ] } })!;
  assert.notEqual(following.latestResult.stage, 'fact_check');
});

test('全知之眼 uses the active workspace set at prediction time, even for a session opened before switching', async t => {
  const app = await fixture(t);
  const api = app.host.bridge.rolePrompts!;
  const book = (await api.listSets()).groups.find(group => group.group === NEXT_PROMPT.group)!;
  assert.equal(book.group, '指令预测全知之眼');
  assert.equal(book.sets[0]!.values[NEXT_PROMPT.id], NEXT_PROMPT.text);
  const edited = '请沿用作者的口气。\n' + NEXT_PROMPT.text;
  await api.saveSet({ group: book.group, name: '日常', id: book.defaultId, values: { [NEXT_PROMPT.id]: edited } });
  const id = await app.turn();
  const other = '多留意开头还有没有可以写活的动作。';
  const newId = await api.saveSet({ group: book.group, name: '人物', values: { [NEXT_PROMPT.id]: other } });
  await api.setDefaultSet({ group: book.group, id: newId });
  app.state.suggestion = '按'.repeat(239) + '写';
  assert.equal(await app.host.nextPromptSuggestion(id, 'predict'), app.state.suggestion);
  assert.equal(app.predictions[0]!.messages[0]!.content, other);
  assert.match(JSON.parse(app.predictions[0]!.messages[1]!.content).output, /240 个字符.*"suggestion"/);
  app.reopen();
  const library = app.host.bridge.rolePrompts!;
  assert.equal((await library.listSets()).groups.find(group => group.group === book.group)!.defaultId, newId);
  await library.setDefaultSet({ group: book.group, id: book.defaultId });
  await app.host.nextPromptSuggestion(await app.turn(), 'predict');
  assert.equal(app.predictions[1]!.messages[0]!.content, edited);
});

test('checkpoint boilerplate, past lookups and missing-source notes are not new writing requests', async t => {
  const app = await fixture(t);
  await app.turn();
  const s = app.host.bridge.getSnapshot();
  const messages = [
    { kind: 'message', role: 'user', id: '1', createdAt: '', body: '先补查原始出处，再写清谁负责验收、结果何时公开。' },
    { kind: 'message', role: 'user', id: '2', createdAt: '', body: '### 写作方向\n自动生成的方案' },
    { kind: 'message', role: 'user', id: '3', createdAt: '', body: '认可当前阶段，继续下一步' },
  ] as const;
  const context = nextPromptContext({ ...s, timelineBySession: { [s.selectedSessionId]: [...messages,
    { kind: 'message', role: 'assistant', id: '4', createdAt: '', body: '研究已保存', stage: 'research',
      checkpointQuestion: '还有哪一处需要补查？', researchLedger: { versionId: '1', notes: '未找到原始验收表',
        sources: [{ title: '表格', publisher: '', url: null, claims: [{ id: 'E042', point: '居民在门口等了一下午', quote: '原始引用', boundary: '使用条件' }] }] } },
  ] } })!;
  assert.equal(context.allowSourceFollowUp, false);
  assert.match(JSON.stringify(context), /谁负责验收、结果何时公开/);
  assert.match(JSON.stringify(context), /居民在门口等了一下午/);
  assert.doesNotMatch(JSON.stringify(context), /补查|原始引用|验收表|认可当前阶段|自动生成的方案/);
  const outline = nextPromptContext({ ...s, timelineBySession: { [s.selectedSessionId]: [...messages,
    { kind: 'message', role: 'assistant', id: '5', createdAt: '', stage: 'outline',
      body: '## 开头\n从排队写起。\n## 选用的原文片段\n这里的证据仍待核实。' },
  ] } })!;
  assert.equal(outline.latestResult.reply, '## 开头 从排队写起。');
  const draft = nextPromptContext({ ...s, revisionWorkspace: { ...s.revisionWorkspace, bodyVersionId: 'v2',
    proposals: ['v2', 'v1'].map(id => ({ id, baseBodyVersionId: id, instruction: '修改' + id, status: 'proposed' as const,
      conflictCode: null, diff: [], createdAt: '' })) }, timelineBySession: { [s.selectedSessionId]: [
    { kind: 'message', role: 'user', id: 'm1', createdAt: '', body: '按提纲写，标明两个案例的出处。' },
    { kind: 'message', role: 'assistant', id: 'm2', createdAt: '', stage: 'draft', body: '初稿已保存。' },
  ] } })!;
  assert.equal(draft.allowSourceFollowUp, false);
  assert.equal(draft.latestResult.pendingRevision, '修改v2');
});

test('source requests need explicit current author intent, while concrete writing suggestions stay available', async t => {
  const app = await fixture(t);
  await app.turn();
  const s = app.host.bridge.getSnapshot();
  const suggest = (user: string, suggestion: string) => {
    const input = nextPromptContext({ ...s, timelineBySession: { [s.selectedSessionId]: [
      { kind: 'message', role: 'user', id: 'm1', createdAt: '', body: user },
      { kind: 'message', role: 'assistant', id: 'm2', createdAt: '', body: '这段你想从哪里接着写？' },
    ] } })!;
    return readNextPrompt(JSON.stringify({ suggestion }), input.recentAuthorRequests, input.allowSourceFollowUp);
  };
  const direction = '写清楚谁来验收，什么时候公开，别写成新闻通稿。';
  for (const suggestion of ['再补查验收主体。', '先把验收责任查清楚再写。', '把三个例子的出处逐一标注。', '把这处标为待补出处。', '先核对参考信息，再写初稿。',
    '先写清楚这项安排还没查到。', '仍没查到名单，先把这句补进提纲。', '把每个案例都加上出处。']) {
    assert.equal(suggest(direction, suggestion), null, suggestion);
  }
  const followUp = '查一下官方公布的原始链接。';
  assert.equal(suggest('帮我查一下这段话的出处。', followUp), followUp);
  assert.equal(suggest('不用再补查出处了，照目前的写。', followUp), null);
  for (const s of ['结尾再追问一句，谁在验收单上签字？', '别再查了，从等车那个人写起。', '把开头那串来源说明删掉，直接写他为什么下不了班。']) {
    assert.equal(suggest(direction, s), s);
  }
});
