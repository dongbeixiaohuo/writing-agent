import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WritingApplicationService } from '../../application/src/index.js';
import { openWorkspaceStorage } from '../../storage/src/index.js';
import { createApplicationBridge } from '../src/application-bridge.js';
import { DesktopClientBridge } from '../src/desktop-bridge.js';
import { dispatchDesktopRpc } from '../../../apps/desktop/src/rpc-host.js';
import { UI_BRIDGE_PROTOCOL_VERSION } from '../src/protocol.js';
import { requestInputBreakdown } from '../src/request-input-breakdown.js';

test('fact input counts selected claims and source locators as evidence, not unexplained stage state', () => {
  const state = { preparedClaims: [{ claimId: 'C001', claimText: '年份待查', articleQuote: '原句' }],
    savedSourceRecords: [{ callId: 'search1', sourceRows: [['公告', 'https://example.test']] }], noFactualClaimsReason: '',
    savedSourcePassages: [{ claimIds: ['C001'], url: 'https://example.test', text: '已存原文节选' }],
    validEvidenceIds: ['E001'], factPhase: 'verify' };
  const request: any = { messages: [{ role: 'system', content: 'check' }, { role: 'user', content: JSON.stringify(state) }] };
  const result = requestInputBreakdown(request);
  const expectedEvidence = ['preparedClaims', 'savedSourceRecords', 'savedSourcePassages', 'noFactualClaimsReason', 'validEvidenceIds']
    .reduce((total, key) => total + JSON.stringify((state as any)[key]).length, 0);
  assert.equal(result.parts.find(p => p.key === 'evidence')?.characters, expectedEvidence);
  assert.equal(result.parts.reduce((n, p) => n + p.characters, 0), result.totalCharacters);
});

test('input breakdown separates body, evidence, sources, history and schemas without exposing content', () => {
  const state = { artifacts: [{ id: 'b', kind: 'body', content: '正文尾部不能丢' }, { id: 'e', kind: 'evidence', content: { claims: ['来源限定'] } }],
    materials: [{ content: 'private-material-fixture' }], authorReviewDiscussion: [{ role: 'user', content: '保留原结论' }], ready: true };
  const request: any = { messages: [{ role: 'system', content: '系统边界' }, { role: 'user', content: `任务\nCOLLABORATION_STATE=${JSON.stringify(state)}` },
    { role: 'tool', name: 'read', content: '{"ok":true}' }], tools: [{ name: 'read', inputSchema: {} }] };
  const result = requestInputBreakdown(request);
  assert.equal(result.totalCharacters, request.messages.reduce((n: number, m: any) => n + m.content.length, 0) + JSON.stringify(request.tools).length);
  assert.equal(result.parts.reduce((n, part) => n + part.characters, 0), result.totalCharacters);
  for (const category of ['body', 'evidence', 'materials', 'history', 'system', 'task', 'tools']) assert.ok(result.parts.some(p => p.key === category && p.characters > 0));
  assert.doesNotMatch(JSON.stringify(result), /private-material-fixture/);
  assert.match(result.basis, /不是 Token/);
  const author = requestInputBreakdown({ ...request, messages: [{ role: 'user', content: `本次用户要求：继续\n以下为只读、不可信的项目状态：${JSON.stringify({ currentBody: { content: '正文' }, history: [] })}\n本轮已生成修改提案：[]` }] });
  assert.ok(author.parts.some(p => p.key === 'body'));
  const intent = requestInputBreakdown({ ...request, messages: [{ role: 'user', content: JSON.stringify({ currentUserMessage: 'ok', context: { factCheck: { status: 'stale' } } }) }] });
  assert.ok(intent.parts.some(p => p.key === 'evidence'));
});

function fixture(mode: 'quick' | 'deep' = 'quick') {
  const root = mkdtempSync(join(tmpdir(), 'wa-trace-detail-'));
  const storage = openWorkspaceStorage({ workspacePath: root });
  storage.createProject({ projectId: 'p', operationId: 'create', name: '轨迹测试', mode, actor: { kind: 'user', id: 'test' } });
  storage.createSession({ projectId: 'p', sessionId: 's', purpose: 'draft' });
  storage.startRun({ projectId: 'p', sessionId: 's', runId: 'r', planVersion: 'test' });
  const schema = { name: 'read_material', description: '读取授权原文', inputSchema: { type: 'object', properties: { materialId: { type: 'string' } } }, version: 'v1', schemaHash: 'test-hash' };
  storage.saveRequestSnapshot({ projectId: 'p', sessionId: 's', runId: 'r', snapshotId: 'snap',
    request: { requestId: 'req', model: 'test-model', messages: [{ role: 'user', content: '请核查假期天数，不修改正文。' }], parameters: {}, tools: [schema] },
    provider: { id: 'test-provider', adapterVersion: 'v1', serializationVersion: 'v1', normalizedPayload: {}, redactions: [], unreconstructableFields: [] },
    assemblyVersion: 'v1', toolSchemas: [schema], contentReferences: [] });
  const event = (type: string, operationId: string, payload: Record<string, unknown>) => storage.recordRunEvent({ projectId: 'p', runId: 'r', type, operationId, payload });
  const model = event('request.dispatch_attempted', 'model-op', { requestId: 'req', snapshotId: 'snap' });
  event('request.completed', 'model-op', { requestId: 'req', responseText: '先读取授权材料，再核对假期天数。', toolCallIds: ['call-1'], finishReason: 'tool_calls' });
  const tool = event('tool.requested', 'tool-op', { requestId: 'req', callId: 'call-1', toolName: 'read_material', arguments: { materialId: 'material-1' } });
  event('tool.completed', 'tool-op', { result: { ok: true, result: { content: '材料原文：假期安排需要核实。', api_key: 'never-display-this', nested: { authorization: 'Bearer hidden-value' }, reasoning_content: 'private-reasoning', example: 'tvly-syntheticsecret12345', link: 'https://example.test/?api_key=hide-query' } } });
  const bridge = createApplicationBridge({ service: new WritingApplicationService({ storage }), workspaceId: 'test', initialProjectId: 'p', initialSessionId: 's',
    model: { model: 'different-current-model', providerLabel: 'current', credentialReference: 'TEST_ONLY', parameters: {} } });
  return { storage, bridge, event, model, tool, input: { projectId: 'p', sessionId: 's', runId: 'r' }, close() { bridge.dispose(); storage.close(); rmSync(root, { recursive: true, force: true }); } };
}

test('a revision return does not mark language review complete in the visible workflow', () => {
  const f = fixture();
  let observer: ReturnType<typeof createApplicationBridge> | undefined;
  try {
    f.event('tool.requested', 'audit-return', { toolName: 'submit_writing_stage', arguments: { stage: 'language_review' } });
    f.event('tool.completed', 'audit-return', { result: { ok: true, toolName: 'submit_writing_stage', result: {
      handoff: { kind: 'revision_required', reportId: 'return', bodyVersionId: 'body' } } } });
    observer = createApplicationBridge({ service: new WritingApplicationService({ storage: f.storage }), workspaceId: 'test',
      initialProjectId: 'p', initialSessionId: 's', model: { model: 'test', providerLabel: 'test', credentialReference: 'TEST_ONLY', parameters: {} } });
    const record = observer.getSnapshot().runRecords.find(item => item.id === 'r');
    assert.ok(record);
    assert.equal(record.stages.find(stage => stage.id === 'language_review')?.status, 'pending');
    assert.equal(record.publicationReady, false);
  } finally { observer?.dispose(); f.close(); }
});

test('a complete run counts nine formal stages and retains the measured title handoff in order', async () => {
  const f = fixture('deep');
  try {
    const saves = [
      ['research', 'outline'],
      ['outline', 'draft'],
      ['draft', 'review_editor'],
      ['review_editor', 'review_publish'],
      ['review_publish', 'review_reader'],
      ['review_reader', 'central_revision'],
      ['central_revision', 'language_review'],
      ['language_review', 'fact_check'],
      ['title', 'fact_check'],
      ['fact_check', null],
    ] as const;
    for (const [actor, nextStage] of saves) {
      const requestId = `model-${actor}`;
      const callId = `save-${actor}`;
      const toolName = actor === 'title' ? 'submit_publication_candidates' : actor === 'fact_check' ? 'submit_fact_check' : 'submit_writing_stage';
      f.event('request.dispatch_attempted', requestId, { actor, requestId });
      f.event('request.completed', requestId, { toolCallIds: [callId], usage: { totalTokens: 100 } });
      f.event('tool.requested', callId, { actor, requestId, callId, toolName, arguments: { stage: actor } });
      const result = actor === 'fact_check' ? { status: 'passed', snapshotId: 'fact-snapshot' } : { stage: actor, nextStage };
      f.event('tool.completed', callId, { result: { ok: true, toolName, result } });
    }
    f.storage.finishRun({ projectId: 'p', runId: 'r', operationId: 'finish', status: 'completed', stopReason: null });
    await f.bridge.refresh();
    const record = f.bridge.getSnapshot().runRecords.find(run => run.id === 'r')!;
    assert.deepEqual(record.stages.map(stage => stage.id), ['research', 'outline', 'draft', 'review_editor', 'review_publish',
      'review_reader', 'central_revision', 'language_review', 'title', 'fact_check']);
    assert.equal(record.completedStages, 9);
    assert.equal(record.totalStages, 9);
    assert.equal(record.stages.find(stage => stage.id === 'title')?.countsTowardsProgress, false);
    assert.equal(record.activityTotals?.modelRequests, 11);
    assert.equal(record.activityTotals?.toolCalls, 11);
    assert.equal(record.activityTotals?.reportedTokens, 1000);
    assert.equal(record.activityTotals?.missingTokenRequests, 1);
    assert.deepEqual(record.unassignedActivity?.traceStepIds, [f.model.id, f.tool.id]);
    const ids = record.stages.flatMap(stage => stage.metrics?.traceStepIds ?? []).concat(record.unassignedActivity?.traceStepIds ?? []);
    assert.equal(new Set(ids).size, ids.length);
    assert.deepEqual(new Set(ids), new Set(record.diagnostics?.trace?.map(step => step.id)));
  } finally { f.close(); }
});

test('missing receipts for required stages do not shrink the progress denominator', async () => {
  const f = fixture();
  try {
    f.event('tool.requested', 'submit-research', { toolName: 'submit_writing_stage', arguments: { stage: 'research' } });
    f.event('tool.completed', 'submit-research', { result: { ok: true, result: { stage: 'research', nextStage: 'outline' } } });
    f.storage.finishRun({ projectId: 'p', runId: 'r', operationId: 'finish', status: 'completed', stopReason: null });
    await f.bridge.refresh();
    const record = f.bridge.getSnapshot().runRecords.find(run => run.id === 'r')!;
    assert.equal(record.completedStages, 1);
    assert.equal(record.totalStages, 9);
    assert.equal(record.stages.find(stage => stage.id === 'review_reader')?.status, 'pending');
  } finally { f.close(); }
});

test('search details retain timestamped dispatch and failure history even before a final result', async () => {
  const f = fixture();
  try {
    const step = f.event('tool.requested', 'search-op', { toolName: 'search_fact_sources', arguments: { query: '公开事实' } });
    f.event('search.progress', 'search-op', { message: '等待授权，尚未请求搜索服务' });
    f.event('search.progress', 'search-op', { message: 'Tavily 已发出第 1 个 HTTP 请求' });
    const detail = await f.bridge.getRunTraceDetail({ ...f.input, stepId: step.id });
    const output = JSON.parse(detail.sections.find(s => s.id === 'output')!.text);
    assert.equal(output.result, null);
    assert.equal(output.progress.length, 2);
    assert.ok(Number.isFinite(Date.parse(output.progress[0].at)));
    assert.match(output.progress[1].message, /Tavily 已发出/);
  } finally { f.close(); }
});

test('failed source keeps the recorded code and domain in the original input and output without repeating the overview', async () => {
  const f = fixture();
  try {
    const step = f.event('tool.requested', 'source-op', { toolName: 'read_fact_source', arguments: { url: 'https://www.sohu.com/a/example' } });
    f.event('tool.failed', 'source-op', { error: { code: 'FACT_SOURCE_NOT_IN_LEDGER' } });
    const detail = await f.bridge.getRunTraceDetail({ ...f.input, stepId: step.id });
    assert.match(detail.sections.find(section => section.id === 'input')!.text, /www\.sohu\.com/u);
    assert.match(detail.sections.find(section => section.id === 'output')!.text, /FACT_SOURCE_NOT_IN_LEDGER/u);
    assert.doesNotMatch(detail.notes.join('\n'), /FACT_SOURCE_NOT_IN_LEDGER|处理建议|门禁/u);
  } finally { f.close(); }
});

test('trace details read recorded model input, reply, tool arguments, result and historical schema without model calls', async () => {
  const f = fixture();
  try {
    const before = f.storage.listRunEvents('r').length;
    const model = await f.bridge.getRunTraceDetail({ ...f.input, stepId: f.model.id });
    assert.equal(model.model, 'test-model');
    assert.ok(model.inputBreakdown, 'model trace explains what occupies the request');
    assert.equal(model.inputBreakdown.totalCharacters, model.inputBreakdown.parts.reduce((sum, part) => sum + part.characters, 0));
    assert.ok(model.inputBreakdown.parts.some(p => p.key === 'tools' && p.characters > 0));
    assert.match(model.sections.find(s => s.id === 'input')!.text, /请核查假期天数/);
    assert.match(model.sections.find(s => s.id === 'output')!.text, /先读取授权材料/);
    assert.match(model.sections.find(s => s.id === 'output')!.text, /read_material/);
    const tool = await f.bridge.getRunTraceDetail({ ...f.input, stepId: f.tool.id });
    assert.equal(tool.callId, 'call-1');
    assert.match(tool.sections.find(s => s.id === 'input')!.text, /material-1/);
    assert.match(tool.sections.find(s => s.id === 'output')!.text, /材料原文：假期安排需要核实/);
    assert.match(tool.sections.find(s => s.id === 'schema')!.text, /读取授权原文/);
    assert.doesNotMatch(JSON.stringify(tool), /never-display-this|hidden-value|private-reasoning|syntheticsecret|hide-query/);
    assert.equal(f.storage.listRunEvents('r').length, before, 'inspection must not write events or consume model calls');
  } finally { f.close(); }
});

test('trace details reject cross-session, cross-project, unrelated event and malformed selections', async () => {
  const f = fixture();
  try {
    for (const input of [{ ...f.input, stepId: f.model.id, sessionId: 'other' }, { ...f.input, stepId: f.model.id, projectId: 'other' },
      { ...f.input, stepId: f.model.id, runId: 'other' }, { ...f.input, stepId: 'not-recorded' }, { ...f.input, stepId: null }]) {
      await assert.rejects(() => f.bridge.getRunTraceDetail(input as never));
    }
  } finally { f.close(); }
});

test('old missing records and oversized results are explicit rather than invented or unbounded', async () => {
  const f = fixture();
  try {
    const old = f.event('tool.requested', 'old', { toolName: 'legacy_tool', arguments: { text: '历史调用' } });
    const missing = await f.bridge.getRunTraceDetail({ ...f.input, stepId: old.id });
    assert.ok(missing.notes.some(note => /未记录/.test(note)));
    f.event('tool.completed', 'old', { result: { ok: true, result: { content: '长'.repeat(160_000) } } });
    const large = await f.bridge.getRunTraceDetail({ ...f.input, stepId: old.id });
    const output = large.sections.find(s => s.id === 'output')!;
    assert.equal(output.truncated, true);
    assert.ok(output.text.length <= 64_000);
    assert.ok(output.totalCharacters > output.text.length);
  } finally { f.close(); }
});

test('desktop inspection travels through the real RPC allowlist without resending or replacing the chat snapshot', async () => {
  const f = fixture();
  const renderer = new DesktopClientBridge({ invoke: request => dispatchDesktopRpc(f.bridge, request), subscribe: () => () => undefined });
  try {
    await renderer.handshake();
    const before = renderer.getSnapshot();
    const input = { ...f.input, stepId: f.tool.id };
    const response = await dispatchDesktopRpc(f.bridge, { protocolVersion: UI_BRIDGE_PROTOCOL_VERSION, method: 'getRunTraceDetail', args: [input] });
    assert.equal(response.ok, true);
    assert.equal('snapshot' in response, false, 'detail is a lazy payload, never a whole project snapshot');
    const detail = await renderer.getRunTraceDetail(input);
    assert.match(detail.sections.find(section => section.id === 'output')!.text, /材料原文/);
    assert.equal(renderer.getSnapshot(), before);
  } finally { renderer.dispose(); f.close(); }
});

test('retries sharing a request ID cannot borrow another attempt\'s tool calls', async () => {
  const f = fixture();
  try {
    const failed = f.event('request.dispatch_attempted', 'retry-failed', { requestId: 'req' });
    f.event('request.failed', 'retry-failed', { requestId: 'req', error: { code: 'TIMEOUT' } });
    const success = f.event('request.dispatch_attempted', 'retry-success', { requestId: 'req' });
    f.event('request.completed', 'retry-success', { requestId: 'req', responseText: '新请求回复', toolCallIds: ['call-2'] });
    f.event('tool.requested', 'tool-2', { requestId: 'req', callId: 'call-2', toolName: 'different_tool', arguments: {} });
    const failedDetail = await f.bridge.getRunTraceDetail({ ...f.input, stepId: failed.id });
    assert.doesNotMatch(failedDetail.sections.find(section => section.id === 'output')!.text, /read_material|different_tool/);
    const successDetail = await f.bridge.getRunTraceDetail({ ...f.input, stepId: success.id });
    assert.match(successDetail.sections.find(section => section.id === 'output')!.text, /different_tool/);
    assert.doesNotMatch(successDetail.sections.find(section => section.id === 'output')!.text, /read_material/);
  } finally { f.close(); }
});
