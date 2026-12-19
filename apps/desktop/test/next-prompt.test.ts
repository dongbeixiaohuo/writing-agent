import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { setAuthorPreferenceFromUserText } from '../../../packages/application/src/author-preferences.js';
import { openWorkspaceStorage } from '../../../packages/storage/src/index.js';
import { CredentialBroker } from '../../../packages/runtime/credentials/src/index.js';
import { ModelProviderBase, type ModelRequest, type ProviderStreamEvent } from '../../../packages/runtime/llm/src/index.js';
import { DesktopApplicationHost } from '../src/application-host.js';
import { markDesktopProviderVerified, saveDesktopProviderProfile, saveModelGroups } from '../src/provider-profile.js';
import { nextPromptContext, readNextPrompt } from '../src/next-prompt.js';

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
  const state = { mode: 'normal' as 'normal' | 'stall' | 'fail' | 'empty' };
  class Probe extends ModelProviderBase {
    constructor() { super('test', 'probe', { protocol: 'mock', streaming: 'supported', tools: 'supported', usage: 'unknown' }); }
    protected async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      if (request.requestId.startsWith('desktop-next-prompt-')) {
        predictions.push(request);
        if (state.mode === 'stall') await new Promise<void>(resolve => request.signal!.addEventListener('abort', () => resolve(), { once: true }));
        if (state.mode === 'fail') throw new Error('simulated disconnect');
        yield { type: 'text_delta', delta: '{"suggestion":' };
        yield { type: 'text_delta', delta: JSON.stringify(state.mode === 'empty' ? null : hint) + '}' };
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
  assert.equal(request.tools, undefined);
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

test('empty and failed predictions do not retry or produce conversation errors', async t => {
  const app = await fixture(t);
  for (const mode of ['empty', 'fail'] as const) {
    app.state.mode = mode;
    const id = await app.turn();
    assert.equal(await app.host.nextPromptSuggestion(id, 'predict'), null);
    assert.equal(await app.host.nextPromptSuggestion(id, 'predict'), null);
    assert.equal(app.host.bridge.getSnapshot().lastError, null);
  }
  assert.equal(app.predictions.length, 2);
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
  for (const expected of ['生活随笔', '末班车来了', '他没上车', '线路晚十点停运', '核准末班时间', '看看这一版']) assert.ok(text.includes(expected));
  assert.doesNotMatch(text, /sample\.test|private|诊断数据|未公开的来源/);
  assert.ok(text.length < 3000);
});

test('only one concise author instruction may be offered, never an echo, list or assistant answer', () => {
  const read = (suggestion: unknown) => readNextPrompt(JSON.stringify({ suggestion }), ['保留开头，重写第二段。']);
  for (const bad of [null, ' ', '继续优化', '保留开头 重写第二段', '改开头\n改结尾', '我会继续写下去', '建议你看看下一段', '1. 改写 2. 修改', 'x'.repeat(73), ['甲', '乙']]) {
    assert.equal(read(bad), null);
  }
  assert.equal(readNextPrompt('{"suggestion":"改结尾","other":"内容"}', []), null);
  assert.equal(readNextPrompt('incomplete', []), null);
  assert.equal(read(hint), hint);
});
