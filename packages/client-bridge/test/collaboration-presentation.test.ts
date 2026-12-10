import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readFileSync, readdirSync } from 'node:fs';
import ts from 'typescript';
import { TOOL_PRESENTATION, recordedActorLabel } from '../src/tool-presentation.js';
import { WritingApplicationService } from '../../application/src/index.js';
import { openWorkspaceStorage } from '../../storage/src/index.js';
import { createApplicationBridge } from '../src/application-bridge.js';
import { savePublicationCandidates } from '../../application/src/publication-choice.js';
import { ModelProviderBase, type ModelRequest, type ProviderStreamEvent } from '../../runtime/llm/src/index.js';

test('loop and provider-backoff pauses project a clear cause and a safe retry timestamp', async () => {
  for (const stopReason of ['TOOL_NO_PROGRESS', 'PROVIDER_RETRY_DEFERRED']) {
    const f = await fixture();
    try {
      const retryNotBefore = Date.UTC(2026, 9, 22, 14);
      f.storage.pauseRun({ projectId:'project', runId:'run', operationId:'wait', reason:stopReason,
        payload:{ retryNotBefore, actor:'fact_check', tool:'read_fact_source' } });
      const snapshot = await f.snapshot();
      const recovery = snapshot.recoverableRuns.find(r => r.runId === 'run')!;
      assert.equal(recovery.stopReason, stopReason);
      if (stopReason === 'PROVIDER_RETRY_DEFERRED') assert.equal(recovery.retryNotBefore, retryNotBefore);
      else assert.equal(recovery.retryNotBefore, undefined);
      const text = JSON.stringify(snapshot.timelineBySession);
      assert.match(text, stopReason === 'TOOL_NO_PROGRESS' ? /写作助手 Agent.*没能完成/ : /稍后.*重试/);
      assert.doesNotMatch(text, /需要你确认当前共创阶段/);
    } finally { f.close(); }
  }
});

test('body edits keep displayed title choices available with unchanged ordinals and a fresh-check explanation', async () => {
  const f = await fixture();
  try {
    const actor = { kind: 'user', id: 'test' } as const;
    f.storage.commitArtifactVersion({ projectId: 'project', operationId: 'body', expectedProjectRevision: f.storage.inspectProject('project')!.revision,
      kind: 'body', logicalKey: 'main', baseVersionId: null, content: '# 旧稿\n\n文章。', reason: 'test', actor });
    const oldBody = f.storage.inspectProject('project')!.latestBodyVersionId!;
    savePublicationCandidates(f.storage, 'project', 'choices', oldBody, ['慢一点', '窗边的安静'].map(title => ({ title, opening: null, distributionCopy: null, rationale: '观察' })));
    f.storage.commitArtifactVersion({ projectId: 'project', operationId: 'edit', expectedProjectRevision: f.storage.inspectProject('project')!.revision,
      kind: 'body', logicalKey: 'main', baseVersionId: oldBody, content: '# 新稿\n\n修改后的文章。', reason: 'test', actor });
    f.storage.pauseRun({ projectId: 'project', runId: 'run', operationId: 'wait', reason: 'WRITING_INPUT_REQUIRED',
      payload: { kind: 'publication_selection', nextStage: 'fact_check', reason: '请选择标题', questions: [] } });
    const request = (await f.snapshot()).recoverableRuns.find(r => r.runId === 'run')?.inputRequest;
    assert.deepEqual(request?.candidates?.map(c => c.title), ['慢一点', '窗边的安静']);
    assert.match(request?.reason ?? '', /正文已更新.*按当前稿件核查/u);
  } finally { f.close(); }
});

function declaredWritingTools(source: string): string[] {
  const names: string[] = [];
  const root = ts.createSourceFile('tools.ts', source, ts.ScriptTarget.Latest, true);
  const constants = new Map<string, ts.Expression>();
  const collect = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) constants.set(node.name.text, node.initializer);
    ts.forEachChild(node, collect);
  };
  collect(root);
  const resolveNames = (value: ts.Expression, depth = 0): string[] => {
    if (depth > 4) return [];
    if (ts.isStringLiteral(value)) return [value.text];
    if (ts.isConditionalExpression(value)) return [...resolveNames(value.whenTrue, depth + 1), ...resolveNames(value.whenFalse, depth + 1)];
    const binding = ts.isIdentifier(value) ? constants.get(value.text) : undefined;
    return binding ? resolveNames(binding, depth + 1) : [];
  };
  const visit = (node: ts.Node) => {
    if (ts.isObjectLiteralExpression(node)) {
      const fields = new Map(node.properties.filter(ts.isPropertyAssignment)
        .map(property => [property.name.getText().replace(/^['"]|['"]$/g, ''), property.initializer]));
      const name = fields.get('name');
      if (name && fields.has('inputSchema') && fields.has('permissions') && fields.has('effect')) names.push(...resolveNames(name));
    }
    ts.forEachChild(node, visit);
  };
  visit(root);
  return names;
}

test('tool inventory distinguishes registered definitions from upstream MCP calls and output references', () => {
  assert.deepEqual(declaredWritingTools(`
    const definition = { name: 'search_fact_sources', inputSchema: {}, permissions: [], effect: 'read_only', execute: async () => null };
    const request = { method: 'tools/call', params: { name: 'web_search', arguments: {} } };
    const preview = { name: 'submit_writing_stage', arguments: {}, contentArgument: 'content' };
  `), ['search_fact_sources']);
  assert.deepEqual(declaredWritingTools(`
    const toolName = research ? 'search_research_sources' : 'search_fact_sources';
    const definition = { name: toolName, inputSchema: {}, permissions: [], effect: 'read_only' };
  `), ['search_research_sources', 'search_fact_sources']);
});

test('every declared writing tool has display documentation, while caller names are a fixed allowlist', () => {
  const declared = new Set<string>();
  for (const base of ['packages/application/src', 'packages/runtime/tools/src']) {
    for (const file of readdirSync(base).filter(file => file.endsWith('.ts'))) {
      const source = readFileSync(join(base, file), 'utf8');
      for (const name of declaredWritingTools(source)) {
        declared.add(name);
        const info = TOOL_PRESENTATION[name];
        assert.ok(info?.description && info.label && info.category, `Missing display metadata for ${name}`);
      }
    }
  }
  for (const name of ['search_fact_sources', 'search_research_sources', 'read_fact_source', 'read_material', 'submit_writing_stage', 'interpret_author_reply']) assert.ok(declared.has(name), name);
  for (const role of ['intake', 'director', 'research', 'outline', 'draft', 'review_editor', 'review_publish', 'review_reader', 'central_revision', 'language_review', 'fact_check', 'title']) assert.ok(recordedActorLabel(role), role);
  assert.equal(recordedActorLabel('constructor'), null);
});

async function fixture(purpose = 'writing-pack:draft', provider?: ModelProviderBase) {
  const path = mkdtempSync(join(tmpdir(), 'wa-collaboration-view-'));
  const storage = openWorkspaceStorage({ workspacePath: path });
  const service = new WritingApplicationService({ storage, ...(provider ? { provider } : {}) });
  service.createProject({ operationId: 'create', projectId: 'project', name: '交互验收', mode: 'quick', actor: { kind: 'user', id: 'test' } });
  storage.createSession({ projectId: 'project', sessionId: 'session', purpose: 'writing-pack:draft' });
  storage.startRun({ projectId: 'project', sessionId: 'session', runId: 'run', purpose, planVersion: 'test', displayInstruction: '开始' });
  const bridge = createApplicationBridge({ service, workspaceId: 'test', model: { model: 'test', providerLabel: 'test', credentialReference: 'test', parameters: { temperature: 0, toolChoice: 'auto' } } });
  await bridge.selectSession('project', 'session');
  return {
    storage, service, bridge,
    event(type: Parameters<typeof storage.recordRunEvent>[0]['type'], operationId: string, payload: Record<string, unknown>) {
      storage.recordRunEvent({ projectId: 'project', runId: 'run', operationId, type, payload });
    },
    async snapshot() { await bridge.refresh(); return bridge.getSnapshot(); },
    close() { bridge.dispose(); storage.close(); rmSync(path, { recursive: true, force: true }); },
  };
}

test('permission-loop diagnostics survive later waits while main chat offers a plain retry', async () => {
  const f = await fixture();
  try {
    f.storage.pauseRun({ projectId: 'project', runId: 'run', operationId: 'permission-loop', reason: 'TOOL_FAILURE_LOOP',
      payload: { tool: 'read_artifact_version', validationCode: 'TOOL_PERMISSION_DENIED', attempts: 3 } });
    const snapshot = await f.snapshot();
    const recovery = snapshot.recoverableRuns.find(r => r.runId === 'run');
    assert.equal(recovery?.validationFailure?.code, 'TOOL_PERMISSION_DENIED');
    assert.match(recovery!.validationFailure!.explanation, /不是文章事实核查不通过/);
    f.storage.resumeRun({ projectId: 'project', runId: 'run', operationId: 'retry', decision: 'resume' });
    f.storage.pauseRun({ projectId: 'project', runId: 'run', operationId: 'checkpoint', reason: 'CO_CREATION_CHECKPOINT', payload: { stage: 'language_review', nextStage: 'fact_check' } });
    const later = await f.snapshot();
    const error = later.timelineBySession.session.find(item => item.kind === 'tool' && item.label === '这一步未能完成');
    assert.ok(error?.kind === 'tool');
    assert.match(error.detail, /已保存内容仍在/);
    assert.doesNotMatch(error.detail, /权限|TOOL_PERMISSION_DENIED|read_artifact_version/);
  } finally { f.close(); }
});

test('a paused question already covered by the reason is shown once, not twice', async () => {
  const f = await fixture();
  try {
    const reason = '只剩一处发布层面事项需要你确认：事实核查以完整正文、锁定标题与分发文案为核查范围，正文本身这一版不动，可以吗？';
    f.storage.pauseRun({ projectId: 'project', runId: 'run', operationId: 'need-input', reason: 'WRITING_INPUT_REQUIRED',
      payload: { reason, questions: ['事实核查以完整正文、锁定标题与分发文案为核查范围，正文本身这一版不动，可以吗？'] } });
    const snapshot = await f.snapshot();
    const pauseMessage = snapshot.timelineBySession.session.find(item => item.kind === 'message' && item.body.includes('需要补充信息，写作已暂停'));
    assert.ok(pauseMessage?.kind === 'message');
    assert.equal(/\d+\. /u.test(pauseMessage.body), false, 'the covered question must not be repeated as a numbered item');
    assert.ok(pauseMessage.body.includes('可以吗'));

    f.storage.resumeRun({ projectId: 'project', runId: 'run', operationId: 'r', decision: 'resume', displayInstruction: '继续' });
    f.storage.pauseRun({ projectId: 'project', runId: 'run', operationId: 'need-input-2', reason: 'WRITING_INPUT_REQUIRED',
      payload: { reason, questions: ['你那段加班经历具体发生在哪一年？'] } });
    const second = (await f.snapshot()).timelineBySession.session.filter(item => item.kind === 'message' && item.body.includes('需要补充信息，写作已暂停')).at(-1);
    assert.ok(second?.kind === 'message');
    assert.ok(second.body.includes('1. 你那段加班经历具体发生在哪一年？'), 'a genuinely different question still shows as a numbered item');
  } finally { f.close(); }
});

test('model failure gives an action in conversation and keeps upstream details in diagnostics', async () => {
  const f = await fixture();
  try {
    f.event('request.dispatch_attempted', 'model-1', { requestId: 'request-1', attemptIndex: 0, outputRecoveryAttempt: 0 });
    f.event('request.failed', 'model-1', {
      error: { code: 'INVALID_REQUEST', message: '模型服务拒绝了请求参数' },
      providerHttpStatus: 400,
      providerDetail: 'unknown parameter: include',
    });
    f.storage.finishRun({ projectId: 'project', runId: 'run', operationId: 'fail', status: 'failed', stopReason: 'INVALID_REQUEST' });
    const snapshot = await f.snapshot();
    const row = snapshot.timelineBySession.session.find(item => item.kind === 'tool' && item.audience === 'conversation');
    assert.ok(row?.kind === 'tool');
    assert.equal(row.label, '模型请求未被接受');
    assert.match(row.detail, /检查服务类型、API 地址和模型名称/u);
    assert.doesNotMatch(row.detail, /上游返回|unknown parameter|include/u);
    const requestRow = snapshot.timelineBySession.session.find(item => item.kind === 'tool' && item.label === '写作模型');
    assert.ok(requestRow?.kind === 'tool');
    assert.notEqual(requestRow.audience, 'conversation');
    assert.match(requestRow.detail, /上游返回：unknown parameter: include/u);
  } finally { f.close(); }
});

test('timeout diagnostics expose a safe local deadline and response timing, not a provider failure claim', async () => {
  const f = await fixture();
  try {
    f.event('request.dispatch_attempted', 'timeout-phase', {});
    f.event('request.outcome_unknown', 'timeout-phase', { error: { code: 'TIMEOUT' },
      transport: { phase: 'stream_idle', timeoutMs: 90000, elapsedMs: 110000, firstResponseMs: 20, lastActivityMs: 20000, privateField: 'SECRET' },
      stream: { headersMs: 15, firstContentMs: 20, lastContentMs: 20000, contentEvents: 8, privateField: 'SECRET' } });
    f.storage.finishRun({ projectId: 'project', runId: 'run', operationId: 'wait-phase', status: 'waiting_user', stopReason: 'UNKNOWN_EXTERNAL_OUTCOME' });
    const snapshot = await f.snapshot();
    const request = snapshot.runRecords[0]!.diagnostics!.segments[0]!.modelRequests[0]!;
    assert.equal(request.transport?.phase, 'stream_idle');
    assert.equal(request.stream?.firstContentMs, 20);
    assert.equal(snapshot.recoverableRuns[0]?.interruption?.timeoutPhase, 'stream_idle');
    assert.doesNotMatch(JSON.stringify(request), /SECRET/);
  } finally { f.close(); }
});

test('legacy checkpoint without a visible artifact still asks a readable question without inventing content', async () => {
  const f = await fixture();
  try {
    f.event('run.waiting_user', 'legacy-wait', { stopReason: 'CO_CREATION_CHECKPOINT', stage: 'outline', nextStage: 'draft' });
    const timeline = (await f.snapshot()).timelineBySession.session!;
    const question = timeline.find(item => item.kind === 'message' && item.body.includes('要按这份安排写初稿吗？'));
    assert.ok(question?.kind === 'message');
    assert.doesNotMatch(question.body, /已保存|本阶段成果/);
    assert.equal(timeline.filter(item => item.kind === 'tool' && item.audience === 'conversation' && item.label === '等待你的确认').length, 0);
  } finally { f.close(); }
});

test('a saved outline checkpoint reopens the narrative plan bound to its own version', async () => {
  const f = await fixture();
  try {
    const question = '用过 AI 之后，还能回到原来的判断标准吗？';
    const save = (operationId: string, kind: 'outline' | 'report', logicalKey: string, content: string) => {
      const saved = f.storage.commitArtifactVersion({ projectId: 'project', operationId,
        expectedProjectRevision: f.storage.inspectProject('project')!.revision, kind, logicalKey,
        baseVersionId: f.storage.listArtifactVersions('project', kind, logicalKey).at(-1)?.id ?? null, content,
        reason: kind === 'outline' ? 'workflow:outline' : logicalKey, actor: { kind: 'agent', id: 'outline', runId: 'run' } });
      assert.ok(saved.ok);
      return saved.result.versionId;
    };
    const id = save('result:artifact', 'outline', 'main', question + '\n\n');
    const report = (outlineVersionId: string, heading: string) => JSON.stringify({ schemaVersion: 'prewriting-v1', outlineVersionId,
      assessment: { decision: 'ready', promise: question, reason: '已选定', readerPayoff: '理解判断标准的变化。',
        queries: [], questions: [], readingRoute: { question, moments: [] },
        narrativePlan: { questionToAnswer: question, openingSituation: '从提交法庭文件写起。',
          analysisSections: [{ heading, readerGain: '看清谁核对过引文。' }], ending: { focus: '交付前回到原文核对。' } } } });
    save('result:prewriting', 'report', 'prewriting-assessment', report(id, '假判例进了法庭'));
    save('another:prewriting', 'report', 'prewriting-assessment', report('another-version', '另一次提纲'));
    f.event('tool.completed', 'result', { result: { ok: true, toolName: 'submit_writing_stage',
      result: { stage: 'outline', artifactVersionId: id } } });
    f.event('run.waiting_user', 'wait', { stopReason: 'CO_CREATION_CHECKPOINT', stage: 'outline', nextStage: 'draft' });
    const snapshot = await f.snapshot();
    const view = snapshot.materialProcessWorkspace.outline!;
    const card = snapshot.timelineBySession.session.find(item => item.kind === 'message' && item.stage === 'outline');
    assert.ok(card?.kind === 'message' && card.body.includes(view.content));
    assert.ok(view.content.startsWith(question + '\n\n**读者收获**　理解判断标准的变化。'));
    assert.match(view.content, /## 开头[\s\S]*假判例进了法庭[\s\S]*看清谁核对过引文[\s\S]*## 结尾/u);
    assert.doesNotMatch(view.content, /另一次提纲/u);
    assert.equal(f.storage.getArtifactVersion(id)?.content, question + '\n\n');
    const revised = save('edit:artifact', 'outline', 'main', '作者自己改过的提纲');
    save('edit:prewriting', 'report', 'prewriting-assessment', report(revised, '旧安排'));
    assert.equal((await f.snapshot()).materialProcessWorkspace.outline?.content, '作者自己改过的提纲');
  } finally { f.close(); }
});

test('intake diagnostics name the tool, explain its purpose and project only confirmed result states', async () => {
  const f = await fixture('writing-pack:intake');
  try {
    f.event('tool.requested', 'save', { toolName: 'respond_writing_intake' });
    f.event('tool.completed', 'save', { result: { ok: true, toolName: 'respond_writing_intake', result: { phase: 'proposal', reply: 'private reply', summary: 'private summary' } } });
    const group = (await f.snapshot()).runRecords[0]!.diagnostics!.segments[0]!.toolGroups[0]!;
    assert.equal(group.label, '保存需求交流');
    assert.match(group.description!, /待确认方案/u);
    assert.deepEqual(group.callers, [{ label: '需求澄清助手（按运行类型）', count: 1 }]);
    assert.deepEqual(group.outcomes, [{ label: '已保存待确认方案，尚未确认', count: 1 }]);
    assert.doesNotMatch(JSON.stringify(group), /private reply|private summary/u);
  } finally { f.close(); }
});

test('shared tools retain recorded actor counts; historical or invalid actors stay unknown', async () => {
  const f = await fixture();
  try {
    for (const [id, actor] of [['a', 'director'], ['b', 'researcher'], ['c', undefined], ['d', 'sk-secret-value']] as const) {
      f.event('tool.requested', id, { toolName: 'read_material', ...(actor ? { actor } : {}) });
      f.event('tool.completed', id, { result: { ok: true, toolName: 'read_material', result: {} } });
    }
    const group = (await f.snapshot()).runRecords[0]!.diagnostics!.segments[0]!.toolGroups[0]!;
    assert.deepEqual(group.callers, [{ label: '写作导演', count: 1 }, { label: '资料研究', count: 1 }, { label: '未记录调用者', count: 2 }]);
    assert.doesNotMatch(JSON.stringify(group), /sk-secret/u);
  } finally { f.close(); }
});

test('unknown tools are identified as unregistered and failed saves never claim a saved proposal', async () => {
  const f = await fixture('writing-pack:intake');
  try {
    f.event('tool.requested', 'save', { toolName: 'respond_writing_intake' });
    f.event('tool.failed', 'save', { result: { ok: false, error: { code: 'INTAKE_SOURCE_QUOTE_INVALID' }, result: { phase: 'confirmed' } } });
    f.event('tool.requested', 'future', { toolName: 'future_tool' });
    const groups = (await f.snapshot()).runRecords[0]!.diagnostics!.segments[0]!.toolGroups;
    assert.deepEqual(groups[0]!.outcomes, []);
    assert.equal(groups[1]!.label, '未登记的工具');
    assert.equal(groups[1]!.toolName, 'future_tool');
  } finally { f.close(); }
});

test('run records retain their own tool details and director reasoning for diagnostics', async () => {
  const f = await fixture();
  try {
    f.event('tool.requested', 'read-1', { toolName: 'read_material' });
    f.event('tool.completed', 'read-1', { result: { ok: true, toolName: 'read_material', result: {} } });
    f.event('tool.requested', 'decision', { toolName: 'director_decide' });
    f.event('tool.completed', 'decision', { result: { ok: true, toolName: 'director_decide', result: { collaboration: { stage: 'fact_check', status: 'dispatched', reason: '正文 abc123 及标题门禁 passed' } } } });
    const snapshot = await f.snapshot();
    assert.match(JSON.stringify(snapshot.runRecords[0]?.diagnostics), /读取参考材料/u);
    assert.match(JSON.stringify(snapshot.runRecords[0]?.diagnostics), /abc123/u);
    assert.equal(snapshot.runRecords[0]?.activity, undefined, 'new snapshots use bounded diagnostics rather than legacy timeline activity');
    const director = snapshot.timelineBySession.session.find(item => item.id.endsWith(':director'));
    assert.ok(director?.kind === 'message' && director.audience !== 'diagnostic');
    assert.equal(director.actorLabel, '写作导演');
    assert.match(director.body, /核查员查有据/u);
    assert.doesNotMatch(director.body, /abc123/u);
  } finally { f.close(); }
});

test('old research handoffs replay once in receipt order with saved evidence in the expandable card', async () => {
  const f = await fixture();
  try {
    const dispatch = (stage: string, op: string) => f.event('tool.completed', op, { result: { ok: true, toolName: 'director_decide',
      result: { collaboration: { stage, decisionId: stage, status: 'dispatched' } } } });
    dispatch('research', 'director-one');
    dispatch('research', 'duplicate');
    const saved = f.storage.commitArtifactVersion({ projectId: 'project', operationId: 'ledger',
      expectedProjectRevision: f.storage.inspectProject('project')!.revision, kind: 'evidence', logicalKey: 'main',
      baseVersionId: null, content: JSON.stringify({ claims: [{ evidence_id: 'E042', claim_text: '仅在证据详情展开后可见的要点' }] }),
      reason: 'workflow:research', actor: { kind: 'agent', id: 'research', runId: 'run' } });
    assert.ok(saved.ok);
    for (const op of ['saved', 'saved-again']) f.event('tool.completed', op, { result: { ok: true, toolName: 'submit_writing_stage',
      result: { stage: 'research', artifactVersionId: saved.result.versionId, evidenceIds: ['E042'] } } });
    dispatch('outline', 'director-two');
    const chat = (await f.snapshot()).timelineBySession.session.filter(row => row.kind === 'message' && row.role === 'assistant' && row.audience !== 'diagnostic');
    assert.deepEqual(chat.map(row => row.kind === 'message' && [row.actorLabel ?? row.stage, row.body]), [
      ['写作导演', '已将「研究与证据」交给资料员包打听。'], ['research', '资料台账已保存，共 1 条材料。'],
      ['写作导演', '已将「文章提纲」交给提纲师段小纲。'],
    ]);
    const card = chat[1];
    assert.ok(card?.kind === 'message');
    assert.equal(card.researchLedger?.versionId, saved.result.versionId);
    assert.deepEqual(card.researchLedger?.sources[0]?.claims, [
      { id: 'E042', point: '仅在证据详情展开后可见的要点', quote: '', boundary: '' },
    ]);
  } finally { f.close(); }
});

test('a recovered research checkpoint uses its saved ledger when the submission receipt is unavailable', async () => {
  const f = await fixture();
  try {
    const save = (name: string, baseVersionId: string | null) => f.storage.commitArtifactVersion({
      projectId: 'project', operationId: name, expectedProjectRevision: f.storage.inspectProject('project')!.revision,
      kind: 'evidence', logicalKey: 'main', baseVersionId, content: JSON.stringify({ claims: [], notes: name }),
      reason: 'workflow:research', actor: { kind: 'agent', id: 'research', runId: 'run' },
    });
    const bound = save('待确认的旧台账', null);
    assert.ok(bound.ok);
    f.storage.pauseRun({ projectId: 'project', runId: 'run', operationId: 'recovered-research-pause', reason: 'CO_CREATION_CHECKPOINT',
      payload: { stage: 'research', nextStage: 'outline', artifactVersionId: bound.result.versionId } });
    assert.ok(save('项目中的其他更新', bound.result.versionId).ok);
    const snapshot = await f.snapshot();
    const card = snapshot.timelineBySession.session.find(item => item.kind === 'message' && item.stage === 'research');
    assert.ok(card?.kind === 'message');
    assert.equal(card.researchLedger?.versionId, bound.result.versionId);
    assert.equal(card.researchLedger?.notes, '待确认的旧台账');
    assert.match(card.checkpointQuestion ?? '', /开始做提纲/u);
  } finally { f.close(); }
});

test('research cards turn saved HTML tables into readable text while retaining the exact evidence and URL', async () => {
  const f = await fixture();
  try {
    const url = 'https://intelligence.insightbridge.global/example';
    const title = '<table><tr><td>国家/地区</td><td>最新企业AI采用率</td></tr></table>';
    const quote = '<table>上行残留</td></tr><tr><td>中国</td><td>个人普及率42.8%</td></tr><tr><td>德国</td><td>企业采用率26%<';
    f.event('tool.completed', 'research', { result: { ok: true, toolName: 'director_decide',
      result: { collaboration: { stage: 'research', status: 'dispatched' } } } });
    f.event('tool.completed', 'search', { result: { ok: true, toolName: 'run_research_searches',
      result: { searches: [{ query: '企业 AI 采用率', status: 'completed', originals: [
        { title: '&lt;b&gt;企业 AI&lt;/b&gt;', url, excerpt: quote + 'script>alert(1)</script>' },
      ] }] } } });
    const content = JSON.stringify({ claims: [{ evidence_id: 'E006', source_title: title,
      source_publisher: 'intelligence.insightbridge.global', source_quote: quote, source_url: url,
      claim_text: '个人普及率和企业采用率口径不同。', use_boundary: '保留口径 a < b。' }] });
    const saved = f.storage.commitArtifactVersion({
      projectId: 'project', operationId: 'ledger', expectedProjectRevision: f.storage.inspectProject('project')!.revision,
      kind: 'evidence', logicalKey: 'main', baseVersionId: null, content,
      reason: 'workflow:research', actor: { kind: 'agent', id: 'research', runId: 'run' },
    });
    assert.ok(saved.ok);
    f.storage.pauseRun({ projectId: 'project', runId: 'run', operationId: 'research-pause', reason: 'CO_CREATION_CHECKPOINT',
      payload: { stage: 'research', nextStage: 'outline', artifactVersionId: saved.result.versionId } });

    const card = (await f.snapshot()).timelineBySession.session.find(item => item.kind === 'message' && item.stage === 'research');
    assert.ok(card?.kind === 'message');
    const plainQuote = '上行残留\n中国 ｜ 个人普及率42.8%\n德国 ｜ 企业采用率26%';
    assert.deepEqual(card.researchLedger?.sources, [{
      title: '国家/地区 ｜ 最新企业AI采用率', publisher: 'intelligence.insightbridge.global', url,
      claims: [{ id: 'E006', point: '个人普及率和企业采用率口径不同。', quote: plainQuote, boundary: '保留口径 a < b。' }],
    }]);
    assert.deepEqual(card.researchLedger?.searches?.[0]?.results, [{ title: '企业 AI', url, excerpt: plainQuote }]);
    assert.equal(f.storage.getArtifactVersion(saved.result.versionId)?.content, content);
  } finally { f.close(); }
});

test('English research cards keep a separate Chinese translation and can translate a saved legacy excerpt', async () => {
  const title = 'AI is changing the nature of economic goods';
  const quote = 'Rival goods are consumed by one person and cannot simultaneously be used by another.';
  const titleZh = '人工智能正在改变经济物品的性质';
  const quoteZh = '竞争性物品由一个人消费时，其他人无法同时使用。';
  const requests: ModelRequest[] = [];
  const provider = new class extends ModelProviderBase {
    constructor() { super('research-translation-test', '1', { protocol: 'mock', streaming: 'supported', tools: 'supported', usage: 'unknown' }); }
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      requests.push(request);
      yield { type: 'text_delta', delta: JSON.stringify({ translations: [{ id: 'E047', titleZh, quoteZh }] }) };
      yield { type: 'completed', finishReason: 'stop' };
    }
  }();
  const f = await fixture('writing-pack:draft', provider);
  try {
    const claim = { source_title: title, source_quote: quote, source_publisher: 'LSE Business Review', claim_text: '研究以竞争性物品举例。' };
    const content = JSON.stringify({ claims: [
      { evidence_id: 'E042', source_url: 'https://example.com/latest', ...claim, titleZh, quoteZh },
      { evidence_id: 'E047', source_url: 'https://example.com/archived', verification_status: 'search_excerpt', ...claim },
      { evidence_id: 'E049', ...claim },
    ] });
    const saved = f.storage.commitArtifactVersion({ projectId: 'project', operationId: 'ledger', expectedProjectRevision: f.storage.inspectProject('project')!.revision,
      kind: 'evidence', logicalKey: 'main', baseVersionId: null, content,
      reason: 'workflow:research', actor: { kind: 'agent', id: 'research', runId: 'run' } });
    assert.ok(saved.ok);
    const versionId = saved.result.versionId;
    f.storage.pauseRun({ projectId: 'project', runId: 'run', operationId: 'pause', reason: 'CO_CREATION_CHECKPOINT',
      payload: { stage: 'research', nextStage: 'outline', artifactVersionId: versionId } });
    const card = (await f.snapshot()).timelineBySession.session.find(item => item.kind === 'message' && item.stage === 'research');
    assert.ok(card?.kind === 'message');
    const [current, legacy] = card.researchLedger!.sources;
    assert.deepEqual([current!.title, current!.titleZh, current!.claims[0]!.quote, current!.claims[0]!.quoteZh], [title, titleZh, quote, quoteZh]);
    assert.equal(legacy!.claims[0]!.quoteZh, undefined);

    assert.deepEqual(await f.bridge.translateResearchLedger!({ versionId, evidenceId: 'E042' }), {});
    await assert.rejects(f.bridge.translateResearchLedger!({ versionId, evidenceId: 'E048' }), /RESEARCH_DISPLAY_TRANSLATION_INVALID/u);
    assert.equal(requests.length, 0);
    const input = { versionId };
    const translated = await Promise.all([f.bridge.translateResearchLedger!(input), f.bridge.translateResearchLedger!(input)]);
    assert.deepEqual(translated, [{ E047: { titleZh, quoteZh } }, { E047: { titleZh, quoteZh } }]);
    assert.equal(requests.length, 1);
    assert.deepEqual(JSON.parse(requests[0]!.messages[1]!.content), [{ id: 'E047', title, quote }]);
    assert.equal(requests[0]!.tools?.length ?? 0, 0);
    assert.equal(f.storage.getArtifactVersion(versionId)?.content, content);
  } finally { f.close(); }
});

test('only linked retries of the same message share an empty-reply count and one visible original', async () => {
  const f = await fixture('writing-pack:intake');
  const projectId = 'project', sessionId = 'session', purpose = 'writing-pack:intake';
  const start = (runId: string, operationId: string) => f.storage.startRun({
    projectId, sessionId, runId, operationId, planVersion: 'test', purpose, displayInstruction: '开始',
  });
  const interrupt = (runId: string, contentEvents: number) => {
    const requestId = runId + ':model';
    f.storage.recordRunEvent({ projectId, runId, operationId: requestId, type: 'request.prepared',
      payload: { requestId, provider: 'service-a', model: 'model-b' } });
    f.storage.recordRunEvent({ projectId, runId, operationId: requestId, type: 'request.outcome_unknown',
      payload: { requestId, error: { code: 'NETWORK_ERROR' }, stream: { contentEvents } } });
    f.storage.finishRun({ projectId, runId, operationId: runId + ':wait', status: 'waiting_user', stopReason: 'UNKNOWN_EXTERNAL_OUTCOME' });
  };
  try {
    let previous = 'run';
    interrupt(previous, 0);
    for (const id of ['second', 'third']) {
      f.service.cancelConversationTurn({ projectId, runId: previous, operationId: id + ':retire', reason: 'conversation_retry_authorized' });
      start(id, id + ':intake');
      interrupt(id, 0);
      previous = id;
    }
    const snapshot = await f.snapshot();
    assert.equal(snapshot.recoverableRuns.length, 1);
    const issue = snapshot.recoverableRuns[0]?.interruption;
    assert.equal(issue?.emptyReplies, 3);
    assert.equal(issue?.receivedText, false);
    assert.deepEqual(issue?.connectionTarget, { provider: 'service-a', model: 'model-b' });
    const messages = (s: typeof snapshot) => s.timelineBySession[sessionId]?.filter(i => i.kind === 'message' && i.role === 'user');
    assert.equal(messages(snapshot)?.length, 1);
    f.service.cancelConversationTurn({ projectId, runId: previous, operationId: 'manual-stop', reason: 'user_stop' });
    start('independent', 'new-message');
    interrupt('independent', 2);
    const next = await f.snapshot();
    assert.equal(messages(next)?.length, 2, 'deliberately sending identical text is a new turn');
    assert.equal(next.recoverableRuns[0]?.interruption?.receivedText, true);
    assert.equal(next.recoverableRuns[0]?.interruption?.emptyReplies, undefined);
  } finally { f.close(); }
});

test('recovery explains the current model interruption and an accepted reply without reusing old failures', async () => {
  const f = await fixture();
  try {
    f.storage.pauseRun({ projectId: 'project', runId: 'run', operationId: 'checkpoint', reason: 'WRITING_INPUT_REQUIRED', payload: {kind: 'publication_selection', reason: '选标题', questions: ['请选择']} });
    f.storage.resumeRun({ projectId: 'project', runId: 'run', operationId: 'ok', decision: 'resume', displayInstruction: 'ok' });
    f.event('request.dispatch_attempted', 'timeout', { actor: 'review_editor' });
    f.event('request.outcome_unknown', 'timeout', { error: { code: 'TIMEOUT', message: 'secret provider response' },
      transport: { phase: 'stream_idle', timeoutMs: 90000, elapsedMs: 95000 } });
    f.storage.finishRun({ projectId: 'project', runId: 'run', operationId: 'wait', status: 'waiting_user', stopReason: 'UNKNOWN_EXTERNAL_OUTCOME' });
    assert.equal((await f.snapshot()).recoverableRuns[0]?.inputRequest, undefined, 'old title choices are not the current recovery decision');
    assert.deepEqual((await f.snapshot()).recoverableRuns[0]?.interruption,
      { source: 'model', cause: 'timeout', replyAccepted: true, actorLabel: '编辑审校', timeoutPhase: 'stream_idle', timeoutMs: 90000 });
    f.storage.resumeRun({ projectId: 'project', runId: 'run', operationId: 'retry', decision: 'retry_unknown' });
    f.event('tool.requested', 'external', { toolName: 'external-write' });
    f.event('tool.outcome_unknown', 'external', { error: { code: 'TIMEOUT' } });
    f.storage.pauseRun({ projectId: 'project', runId: 'run', operationId: 'wait-tool', reason: 'UNKNOWN_EXTERNAL_OUTCOME' });
    assert.deepEqual((await f.snapshot()).recoverableRuns[0]?.interruption,
      { source: 'tool', cause: 'timeout', replyAccepted: false });
    f.storage.resumeRun({ projectId: 'project', runId: 'run', operationId: 'retry-tool', decision: 'retry_unknown' });
    f.storage.pauseRun({ projectId: 'project', runId: 'run', operationId: 'need-input', reason: 'WRITING_INPUT_REQUIRED' });
    assert.equal((await f.snapshot()).recoverableRuns[0]?.interruption, undefined);
  } finally { f.close(); }
});

test('run diagnostics preserve every model attempt and aggregate reads by known material without leaking tool bodies', async () => {
  const f = await fixture();
  try {
    f.event('request.dispatch_attempted', 'model-1', { requestId: 'request-1', attemptIndex: 0, outputRecoveryAttempt: 0 });
    f.event('request.failed', 'model-1', { error: { code: 'MODEL_OUTPUT_TRUNCATED', message: 'secret request body' } });
    f.event('request.dispatch_attempted', 'model-2', { requestId: 'request-2', attemptIndex: 1, outputRecoveryAttempt: 0 });
    f.event('request.completed', 'model-2', { usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 }, responseText: 'secret response body' });
    for (const operationId of ['read-1', 'read-2']) {
      f.event('tool.requested', operationId, { toolName: 'read_material', arguments: { materialId: 'missing-material', contentVersionId: 'version-1', offset: 0 } });
      f.event('tool.completed', operationId, { result: { ok: true, toolName: 'read_material', result: { materialId: 'missing-material', content: 'secret material body' } } });
    }
    f.event('tool.requested', 'decision', { toolName: 'director_decide', arguments: { stage: 'outline', action: 'dispatch', reason: '安排提纲' } });
    f.event('tool.completed', 'decision', { result: { ok: true, toolName: 'director_decide', result: { collaboration: { actor: 'planner', stage: 'outline', status: 'dispatched', reason: '请策划形成提纲' } } } });
    const diagnostics = (await f.snapshot()).runRecords[0]?.diagnostics;
    assert.ok(diagnostics);
    assert.equal(diagnostics.segments[0]?.modelRequests.length, 2);
    assert.equal(diagnostics.segments[0]?.modelRequests[0]?.errorCode, 'MODEL_OUTPUT_TRUNCATED');
    assert.deepEqual(diagnostics.segments[0]?.modelRequests[1]?.usage, { inputTokens: 12, outputTokens: 8, totalTokens: 20 });
    assert.match(diagnostics.trace?.[0]?.inputPreview ?? '', /本执行段第 1 次模型请求.*首次尝试/u);
    assert.match(diagnostics.trace?.[1]?.inputPreview ?? '', /本执行段第 2 次模型请求.*已重试 1 次/u);
    const reads = diagnostics.segments[0]?.toolGroups.find(group => group.toolName === 'read_material');
    assert.equal(reads?.count, 2);
    assert.equal(reads?.targets?.[0]?.id, 'missing-material');
    assert.equal(reads?.targets?.[0]?.count, 2);
    assert.match(JSON.stringify(diagnostics), /请策划形成提纲/u);
    assert.doesNotMatch(JSON.stringify(diagnostics), /secret (?:request|response|material) body/u);
    const assignment = diagnostics.trace?.find(step => step.technicalName === 'director_decide');
    assert.equal(assignment?.kind, 'agent');
    assert.match(assignment?.outputPreview ?? '', /交给选题策划/u);
  } finally { f.close(); }
});

test('run trace keeps chronological model and tool work with actor timing and allowlisted previews only', async () => {
  const f = await fixture();
  try {
    f.event('request.dispatch_attempted', 'model-director', { requestId: 'request-director', snapshotId: 'private-snapshot', attemptIndex: 0, outputRecoveryAttempt: 0 });
    f.event('request.completed', 'model-director', { requestId: 'request-director', finishReason: 'tool_calls',
      toolCallIds: ['call-search'], responseText: 'private model response',
      stream: { headersMs: 15, firstContentMs: 120, lastContentMs: 250, contentEvents: 3 } });
    f.event('tool.requested', 'search', { actor: 'director', requestId: 'request-director', toolName: 'search_fact_sources',
      arguments: { query: '公开事实问题', apiKey: 'top-secret', manuscript: 'private manuscript body' } });
    f.event('tool.completed', 'search', { requestId: 'request-director', result: { ok: true, toolName: 'search_fact_sources',
      result: { mode: 'external', provider: 'parallel', evidenceText: '[{"url":"https://public.example/article?token=secret","excerpt":"private search body"}]' } } });
    f.event('request.dispatch_attempted', 'model-fact', { requestId: 'request-fact', actor: 'fact_check', attemptIndex: 0, outputRecoveryAttempt: 0 });
    f.event('tool.requested', 'save', { requestId: 'request-fact', toolName: 'submit_fact_check',
      arguments: { stage: 'fact_check', report: 'private report body' } });

    const trace = (await f.snapshot()).runRecords[0]!.diagnostics!.trace!;
    assert.deepEqual(trace.map(step => step.kind), ['model', 'tool', 'model', 'tool']);
    assert.equal(trace[0]?.requestId, 'request-director');
    assert.equal(trace[0]?.actorLabel, '写作导演');
    assert.equal(trace[0]?.stream?.firstContentMs, 120);
    assert.equal(trace[1]?.technicalName, 'search_fact_sources');
    assert.match(trace[1]?.inputPreview ?? '', /公开事实问题/u);
    assert.match(trace[1]?.outputPreview ?? '', /Parallel.*public\.example/u);
    assert.equal(trace[2]?.actorLabel, '事实核查');
    assert.match(trace[2]?.inputPreview ?? '', /本执行段第 2 次模型请求.*首次尝试/u);
    assert.equal(trace[2]?.status, 'pending');
    assert.equal(trace[3]?.status, 'pending');
    assert.match(trace[3]?.label ?? '', /提交事实核查/u);
    assert.doesNotMatch(JSON.stringify(trace), /top-secret|token=secret|private (?:snapshot|model response|manuscript|search body|report body)/u);
  } finally { f.close(); }
});

test('run diagnostics distinguish material versions, attribute failed reads, identify artifact versions, and retain long director tasks', async () => {
  const f = await fixture();
  try {
    for (const [operationId, versionId, fail] of [['read-v1', 'version-1', false], ['read-v2', 'version-2', true]] as const) {
      f.event('tool.requested', operationId, { toolName: 'read_material', arguments: { materialId: 'material-1', contentVersionId: versionId } });
      f.event(fail ? 'tool.failed' : 'tool.completed', operationId, { result: fail
        ? { ok: false, toolName: 'read_material', error: { code: 'MATERIAL_READ_DENIED' } }
        : { ok: true, toolName: 'read_material', result: { content: 'private material body' } } });
    }
    f.event('tool.requested', 'artifact', { toolName: 'read_artifact_version', arguments: { versionId: 'artifact-version-1' } });
    f.event('tool.completed', 'artifact', { result: { ok: true, toolName: 'read_artifact_version', result: { content: 'private manuscript body' } } });
    const reason = `请策划梳理本次文章的结构。${'分清证据与观点，并明确每节目的。'.repeat(75)}`;
    f.event('tool.requested', 'director', { toolName: 'director_decide' });
    f.event('tool.completed', 'director', { result: { ok: true, toolName: 'director_decide', result: { collaboration: { actor: 'planner', stage: 'outline', status: 'dispatched', reason } } } });
    const groups = (await f.snapshot()).runRecords[0]!.diagnostics!.segments[0]!.toolGroups;
    const reads = groups.find(group => group.toolName === 'read_material')!;
    assert.equal(reads.targets?.length, 2);
    assert.deepEqual(reads.targets?.map(target => [target.id, target.versionId, target.failed, target.errorCodes]), [
      ['material-1', 'version-1', 0, []], ['material-1', 'version-2', 1, ['MATERIAL_READ_DENIED']],
    ]);
    assert.equal(groups.find(group => group.toolName === 'read_artifact_version')?.targets?.[0]?.id, 'artifact-version-1');
    assert.equal((await f.snapshot()).runRecords[0]!.diagnostics!.segments[0]!.decisions[0]?.reason, reason);
    assert.doesNotMatch(JSON.stringify(groups), /private (?:material|manuscript) body/u);
  } finally { f.close(); }
});

test('director diagnostics mark truncation and suppress credential-like task text', async () => {
  const f = await fixture();
  try {
    f.event('tool.requested', 'long-decision', { toolName: 'director_decide' });
    f.event('tool.completed', 'long-decision', { result: { ok: true, toolName: 'director_decide', result: {
      collaboration: { actor: 'planner', stage: 'outline', status: 'dispatched', reason: '任务'.repeat(1200) },
    } } });
    f.event('tool.requested', 'secret-decision', { toolName: 'director_decide' });
    f.event('tool.completed', 'secret-decision', { result: { ok: true, toolName: 'director_decide', result: {
      collaboration: { actor: 'planner', stage: 'draft', status: 'dispatched', reason: '请勿展示 api_key=top-secret' },
    } } });
    const decisions = (await f.snapshot()).runRecords[0]!.diagnostics!.segments[0]!.decisions;
    assert.match(decisions[0]?.reason ?? '', /（说明已截断）$/u);
    assert.ok((decisions[0]?.reason?.length ?? 0) <= 2010);
    assert.equal(decisions[1]?.reason, '任务说明含敏感信息，已隐藏');
    assert.doesNotMatch(JSON.stringify(decisions), /top-secret/u);
  } finally { f.close(); }
});

test('manuscript preview uses the locked publication title, not an old body heading', async () => {
  const f = await fixture();
  try {
    const commit = (kind: 'body' | 'title', content: string) => f.storage.commitArtifactVersion({ operationId: kind, projectId: 'project', expectedProjectRevision: f.storage.inspectProject('project')!.revision, kind, logicalKey: 'main', baseVersionId: null, content, reason: 'test', actor: { kind: 'user', id: 'test' } });
    assert.equal(commit('body', '# 旧工作标题\n\n正文不变。').ok, true);
    assert.equal(commit('title', '- 选择状态：已锁定\n- 最终标题：「功劳不是特权」\n').ok, true);
    const preview = (await f.snapshot()).previewDocument;
    assert.equal(preview.title, '功劳不是特权');
    assert.match(preview.body, /^# 功劳不是特权\n/u);
    assert.doesNotMatch(preview.body, /旧工作标题/u);
  } finally { f.close(); }
});

test('mixed invalid legacy title candidates are not silently renumbered for selection', async () => {
  const f = await fixture();
  try {
    const paragraph = '键盘被推到一边。同事路过看了一眼，没有停。';
    const body = f.storage.commitArtifactVersion({ operationId: 'body', projectId: 'project', expectedProjectRevision: f.storage.inspectProject('project')!.revision,
      kind: 'body', logicalKey: 'main', baseVersionId: null, content: paragraph + '\n\n后续正文。', reason: 'legacy', actor: { kind: 'user', id: 'test' } });
    assert.equal(body.ok, true); if (!body.ok) return;
    f.storage.commitArtifactVersion({ operationId: 'legacy-candidates', projectId: 'project', expectedProjectRevision: f.storage.inspectProject('project')!.revision,
      kind: 'report', logicalKey: 'author-publication-candidates', baseVersionId: null, reason: 'legacy', actor: { kind: 'user', id: 'test' },
      content: JSON.stringify({ bodyVersionId: body.result.versionId, candidates: [paragraph, '功劳不是通行证'].map(title => ({ title, opening: null, distributionCopy: null, rationale: '旧候选' })) }) });
    f.storage.pauseRun({ projectId: 'project', runId: 'run', operationId: 'wait-title', reason: 'WRITING_INPUT_REQUIRED', payload: {
      kind: 'publication_selection', reason: '等待选择标题', questions: ['请选择'], nextStage: 'fact_check',
    } });
    const request = (await f.snapshot()).recoverableRuns.find(run => run.runId === 'run')?.inputRequest;
    assert.equal(request?.kind, 'publication_selection');
    assert.equal((await f.snapshot()).runRecords.find(run => run.id === 'run')?.waitingFor, 'publication_selection');
    assert.deepEqual(request?.candidates, [], 'regenerate the invalid batch instead of presenting stored option 2 as displayed option 1');
  } finally { f.close(); }
});

test('title regeneration keeps each saved batch at its own turn and binds the outstanding decision to the newest batch', async () => {
  const f = await fixture();
  try {
    const projectId = 'project', sessionId = 'session';
    f.storage.commitArtifactVersion({ projectId, operationId: 'body', expectedProjectRevision: f.storage.inspectProject(projectId)!.revision,
      kind: 'body', logicalKey: 'main', baseVersionId: null, content: '# 现稿\n\n全文。', reason: 'test', actor: { kind: 'user', id: 'author' } });
    const bodyId = f.storage.inspectProject(projectId)!.latestBodyVersionId!;
    const save = (runId: string, title: string) => savePublicationCandidates(f.storage, projectId, 'batch-' + runId, bodyId,
      [{ title, opening: null, rationale: '选题依据', distributionCopy: null }], runId);
    const old = save('run', '旧标题');
    f.storage.pauseRun({ projectId, runId: 'run', operationId: 'wait-title', reason: 'WRITING_INPUT_REQUIRED',
      payload: { kind: 'publication_selection', questions: ['重复的旧候选清单'], reason: '选标题' } });
    f.storage.startRun({ projectId, sessionId, runId: 'rewrite', purpose: 'writing-pack:author-conversation',
      planVersion: 'test', displayInstruction: '请重拟标题' });
    const messages = async () => (await f.snapshot()).timelineBySession[sessionId]!.filter(item => item.kind === 'message').filter(item => !item.audience);
    const partial = await messages();
    assert.equal(partial.at(-2)?.publicationBatch?.versionId, old.id);
    assert.equal(partial.at(-1)?.body, '请重拟标题');
    const next = save('rewrite', '新标题');
    assert.equal((await messages()).at(-1)?.publicationBatch?.versionId, next.id, 'the saved batch is visible even before the reply receipt');
    f.storage.recordRunEvent({ projectId, runId: 'rewrite', type: 'tool.completed', operationId: 'reply',
      payload: { result: { ok: true, toolName: 'respond_author', result: { role: 'title', reply: '新标题的重点在这里。' } } } });
    const complete = await messages();
    assert.deepEqual(complete.slice(-3).map(item => [item.body, item.publicationBatch?.candidates[0]?.title]), [
      ['标题候选', '旧标题'], ['请重拟标题', undefined], ['新标题的重点在这里。', '新标题'] ]);
    assert.equal(complete.some(item => item.body.includes('重复的旧候选清单')), false);
    assert.equal((await f.snapshot()).recoverableRuns.find(run => run.runId === 'run')?.inputRequest?.candidateVersionId, next.id);
  } finally { f.close(); }
});

test('author run history projects its own persisted reply, not the reply from another turn', async () => {
  const f = await fixture();
  try {
    f.event('tool.completed', 'reply', { result: { ok: true, toolName: 'respond_author', result: { reply: '你想用哪一个标题？', artifactVersionId: 'reply-report' } } });
    assert.equal((await f.snapshot()).runRecords.find(run => run.id === 'run')?.replyPreview, '你想用哪一个标题？');
  } finally { f.close(); }
});

test('unchanged polish retains its own saved stage body and confirmation after the live preview ends', async () => {
  const f = await fixture();
  try {
    const body = f.storage.commitArtifactVersion({ operationId: 'same-body', projectId: 'project', expectedProjectRevision: f.storage.inspectProject('project')!.revision,
      kind: 'body', logicalKey: 'main', baseVersionId: null, content: '# 原稿\n\n这段文字无需再改。', reason: 'revision', actor: { kind: 'agent', id: 'writer', runId: 'run' } });
    assert.equal(body.ok, true); if (!body.ok) return;
    for (const stage of ['central_revision', 'language_review']) {
      f.event('tool.requested', stage, { toolName: 'submit_writing_stage', arguments: { stage }, previewId: `preview:${stage}` });
      f.event('tool.completed', stage, { result: { ok: true, toolName: 'submit_writing_stage', result: { stage, artifactVersionId: body.result.versionId } } });
    }
    f.storage.pauseRun({ projectId: 'project', runId: 'run', operationId: 'polish-wait', reason: 'CO_CREATION_CHECKPOINT', payload: { stage: 'language_review', nextStage: 'fact_check' } });
    const timeline = (await f.snapshot()).timelineBySession.session!;
    const polish = timeline.find(row => row.id === 'preview:language_review');
    assert.ok(polish?.kind === 'message', 'the saved polish must replace its live preview even when the artifact is unchanged');
    assert.equal(typeof polish.activeDurationMs, 'number', 'completed stage timing must survive the live preview in the conversation');
    assert.match(polish.body, /这段文字无需再改/);
    assert.match(polish.body, /认可吗/);
    assert.equal(timeline.filter(row => row.kind === 'message' && row.stage === 'language_review').length, 1);
    await f.bridge.refresh();
    assert.deepEqual(f.bridge.getSnapshot().timelineBySession.session, timeline);
  } finally { f.close(); }
});

test('director decisions and outline content are visible in the conversation without opening history', async () => {
  const f = await fixture();
  try {
    f.event('tool.completed', 'decision', { result: { ok: true, toolName: 'director_decide', result: { collaboration: { actor: 'planner', stage: 'outline', decisionId: 'decision', status: 'dispatched', inputVersionIds: [], reason: '材料充分，先请策划形成提纲供你确认。' } } } });
    const committed = f.storage.commitArtifactVersion({ operationId: 'outline', projectId: 'project', expectedProjectRevision: f.storage.inspectProject('project')!.revision, kind: 'outline', logicalKey: 'main', baseVersionId: null, content: '# 本次提纲\n\n1. 为什么\n2. 怎么做', reason: '提纲', requestSnapshotId: null, actor: { kind: 'agent', id: 'planner', runId: 'run' } });
    assert.equal(committed.ok, true);
    if (!committed.ok) return;
    f.event('tool.completed', 'outline', { result: { ok: true, toolName: 'submit_writing_stage', result: { stage: 'outline', artifactVersionId: committed.result.versionId } } });
    const text = JSON.stringify((await f.snapshot()).timelineBySession.session);
    assert.match(text, /写作导演/u);
    assert.match(text, /已将「文章提纲」交给提纲师段小纲/u);
    assert.match(text, /本次提纲/u);
  } finally { f.close(); }
});

for (const legacy of [false, true]) test(`model error classification uses the recorded code, not its wording (legacy=${legacy})`, async () => {
  const f = await fixture();
  try {
    const code = legacy ? 'MODEL_RESPONSE_INVALID' : 'MODEL_OUTPUT_TRUNCATED';
    f.event('request.dispatch_attempted', 'model', {});
    f.event('request.failed', 'model', { error: { code, message: legacy ? '模型在工具参数完成前达到输出上限' : 'Upstream output limit reached' } });
    f.storage.finishRun({ projectId: 'project', runId: 'run', operationId: 'fail', status: 'failed', stopReason: code, payload: { code } });
    const snapshot = await f.snapshot();
    const text = JSON.stringify(snapshot.timelineBySession.session);
    assert.match(text, legacy ? /回复格式没对上/u : /没有完整生成.*没有写入稿件/u);
    assert.doesNotMatch(text, /账户额度不足/u);
    assert.equal(snapshot.runRecords[0]?.stopReason, code);
  } finally { f.close(); }
});

for (const code of ['FUTURE_MODEL_ERROR', 'UNKNOWN_PROVIDER_ERROR']) test(`unclassified model failure does not assume a connection problem (${code})`, async () => {
  const f = await fixture();
  try {
    f.event('request.dispatch_attempted', 'unknown', {});
    f.event('request.failed', 'unknown', { error: { code, message: 'private upstream contents' } });
    f.storage.finishRun({ projectId: 'project', runId: 'run', operationId: 'fail', status: 'failed', stopReason: code });
    const text = JSON.stringify((await f.snapshot()).timelineBySession.session);
    assert.match(text, /具体原因.*确认/u);
    assert.doesNotMatch(text, /验证连接|private upstream contents/u);
  } finally { f.close(); }
});

test('checkpoint continuation rejects another active run before switching the selected conversation', async () => {
  const f = await fixture();
  try {
    f.storage.pauseRun({ projectId: 'project', runId: 'run', operationId: 'wait', reason: 'CO_CREATION_CHECKPOINT',
      payload: { stage: 'outline', reason: '提纲待确认' } });
    f.storage.createSession({ projectId: 'project', sessionId: 'other-session', purpose: 'writing-pack:draft' });
    f.storage.startRun({ projectId: 'project', sessionId: 'other-session', runId: 'other-active', purpose: 'writing-pack:draft', planVersion: 'test' });
    await f.bridge.selectSession('project', 'other-session');
    const before = f.storage.listRunEvents('run').length;
    await assert.rejects(f.bridge.resumeRun('run', 'resume', { feedback: '认可', operationId: 'continue' }), /RUN_ALREADY_ACTIVE/);
    assert.equal(f.bridge.getSnapshot().selectedSessionId, 'other-session');
    assert.equal(f.storage.getRun('run')?.status, 'waiting_user');
    assert.equal(f.storage.listRunEvents('run').length, before);
    assert.equal(f.storage.listRuns('project').length, 2);
  } finally { f.close(); }
});

test('bounded output recovery remains pending and visible instead of announcing terminal failure', async () => {
  const f = await fixture();
  try {
    f.event('request.dispatch_attempted', 'first', {});
    f.event('request.failed', 'first', { error: { code: 'MODEL_OUTPUT_TRUNCATED' }, recovery: { kind: 'output_truncation', attempt: 1 } });
    let row = (await f.snapshot()).timelineBySession.session.find(item => item.kind === 'tool' && item.label === '写作模型');
    assert.ok(row?.kind === 'tool'); assert.equal(row.state, 'pending'); assert.match(row.detail, /重新生成/u);
    f.event('request.dispatch_attempted', 'second', { outputRecoveryAttempt: 1 });
    row = (await f.snapshot()).timelineBySession.session.find(item => item.kind === 'tool' && item.label === '写作模型');
    assert.ok(row?.kind === 'tool'); assert.equal(row.state, 'pending'); assert.match(row.detail, /重新生成/u);
  } finally { f.close(); }
});

test('rework clears downstream stage completion instead of retaining a misleading checkmark', async () => {
  const f = await fixture();
  try {
    f.event('tool.requested', 'outline', { toolName: 'submit_writing_stage', arguments: { stage: 'outline' } });
    f.event('tool.completed', 'outline', { result: { ok: true, toolName: 'submit_writing_stage', result: { stage: 'outline' } } });
    f.event('tool.completed', 'rework', { result: { ok: true, toolName: 'director_decide', result: { collaboration: { actor: 'planner', stage: 'outline', decisionId: 'rework', status: 'rework', reason: '按用户新方向重做提纲', inputVersionIds: [], invalidatedStages: ['outline', 'draft', 'review_editor', 'review_reader', 'central_revision', 'language_review', 'fact_check'] } } } });
    const snapshot = await f.snapshot();
    assert.notEqual(snapshot.runRecords[0]?.stages.find(stage => stage.id === 'outline')?.status, 'completed');
  } finally { f.close(); }
});

test('publication review preserves a return for revision until the revised draft is reviewed', async () => {
  const f = await fixture();
  try {
    const submit = (id: string, stage: string, result: Record<string, unknown> = {}) => {
      f.event('tool.requested', id, { toolName: 'submit_writing_stage', arguments: { stage } });
      f.event('tool.completed', id, { result: { ok: true, toolName: 'submit_writing_stage', result: { stage, ...result } } });
    };
    submit('first-language', 'language_review');
    submit('first-publication', 'review_publish', { handoff: { kind: 'revision_required' } });
    f.event('tool.completed', 'return', { result: { ok: true, toolName: 'director_decide', result: {
      collaboration: { status: 'rework', stage: 'central_revision', invalidatedStages: ['central_revision', 'language_review', 'review_publish', 'fact_check'] },
    } } });
    f.event('request.dispatch_attempted', 'second-language', { actor: 'language_review', requestId: 'second-language' });
    const stages = (await f.snapshot()).runRecords[0]!.stages;
    const publication = stages.find(stage => stage.id === 'review_publish');
    assert.deepEqual([publication?.status, publication?.rework], ['pending', 'returned']);
    assert.equal(publication?.metrics?.toolCalls, 1);
    assert.deepEqual(stages.filter(stage => ['language_review', 'fact_check'].includes(stage.id)).map(stage => [stage.id, stage.status, stage.rework]),
      [['language_review', 'running', 'required'], ['fact_check', 'pending', undefined]]);
    submit('second-language-receipt', 'language_review');
    submit('second-publication', 'review_publish');
    const saved = (await f.snapshot()).runRecords[0]!.stages.find(stage => stage.id === 'review_publish');
    assert.deepEqual([saved?.status, saved?.rework], ['completed', undefined]);
    assert.equal(saved?.metrics?.toolCalls, 2);
  } finally { f.close(); }
});

test('historical completed runs without a passed gate never announce complete delivery', async () => {
  const f = await fixture();
  try {
    const body = f.storage.commitArtifactVersion({ operationId: 'body', projectId: 'project', expectedProjectRevision: f.storage.inspectProject('project')!.revision, kind: 'body', logicalKey: 'main', baseVersionId: null, content: '# 工作稿\n\n内容待核查。', reason: '测试旧运行', requestSnapshotId: null, actor: { kind: 'agent', id: 'writer', runId: 'run' } });
    assert.equal(body.ok, true);
    if (!body.ok) return;
    f.storage.finishRun({ projectId: 'project', runId: 'run', operationId: 'finish', status: 'completed', stopReason: null, payload: { artifactVersionId: body.result.versionId } });
    const text = JSON.stringify((await f.snapshot()).timelineBySession.session);
    assert.doesNotMatch(text, /完整(?:写作)?流程已完成/u);
    assert.match(text, /尚未.*交付/u);
  } finally { f.close(); }
});

test('a persisted blocked fact check is not a successfully completed stage', async () => {
  const f = await fixture();
  try {
    f.event('tool.requested', 'fact', { toolName: 'submit_fact_check', arguments: {} });
    f.event('tool.completed', 'fact', { result: { ok: true, toolName: 'submit_fact_check', result: { status: 'blocked', unresolvedClaims: [{ claimText: '无依据的数字', recommendedAction: '请提供出处' }] } } });
    f.storage.finishRun({ projectId: 'project', runId: 'run', operationId: 'wait', status: 'waiting_user', stopReason: 'WRITING_INPUT_REQUIRED' });
    const snapshot = await f.snapshot();
    assert.equal(snapshot.runRecords[0]?.stages.find(stage => stage.id === 'fact_check')?.status, 'failed');
    assert.match(snapshot.runRecords[0]?.stages.find(stage => stage.id === 'fact_check')?.detail ?? '', /待处理/u);
    const factRow = snapshot.timelineBySession.session.find(item => item.kind === 'tool' && item.label === '事实核查');
    assert.ok(factRow?.kind === 'tool');
    assert.equal(factRow.state, 'failure');
    assert.match(factRow.detail, /待处理/u);
  } finally { f.close(); }
});

test('explicit new conversation selection survives refresh without resuming the old session', async () => {
  const f = await fixture();
  try {
    await f.bridge.selectProject('project');
    assert.equal(f.bridge.getSnapshot().selectedSessionId, '');
    await f.bridge.refresh();
    assert.equal(f.bridge.getSnapshot().selectedSessionId, '');
  } finally { f.close(); }
});
