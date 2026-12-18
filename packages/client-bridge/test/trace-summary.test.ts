import assert from 'node:assert/strict'
import test from 'node:test'
import type { WritingProjectProjection } from '../../application/src/index.js'
import type { RunRecord } from '../../runtime/session/src/index.js'
import { runDiagnostics } from '../src/run-diagnostics.js'
import { explainRunFailure } from '../src/run-failure-explanation.js'
import { recordedActorLabel } from '../src/tool-presentation.js'

const run = {
  id: 'run', sessionId: 'session', projectId: 'project', status: 'completed', planVersion: 'test',
  budget: {}, usage: {}, lastCommittedEventSeq: 3, stopReason: null,
  createdAt: '2026-10-03T00:00:00.000Z', startedAt: '2026-10-03T00:00:00.000Z', completedAt: '2026-10-03T00:00:03.000Z',
} as unknown as RunRecord

function projection(events: Array<{ type: string; operationId: string; payload: Record<string, unknown> }>): WritingProjectProjection {
  return {
    materials: [],
    events: events.map((event, index) => ({
      id: `event-${index}`, runId: 'run', occurredAt: `2026-10-03T00:00:0${index}.000Z`, ...event,
    })),
  } as unknown as WritingProjectProjection
}

test('final review return describes repair work without claiming the article was saved', () => {
  const step = runDiagnostics(projection([
    { type: 'tool.requested', operationId: 'audit', payload: { toolName: 'submit_writing_stage', arguments: { stage: 'language_review' } } },
    { type: 'tool.completed', operationId: 'audit', payload: { result: { ok: true, toolName: 'submit_writing_stage',
      result: { handoff: { kind: 'revision_required', bodyVersionId: 'body', reportId: 'report' } } } } },
  ]), run).trace!.find(item => item.kind === 'tool')!;
  assert.match(step.outputPreview!, /终审 Agent.*交回主笔.*当前稿件已保留/u);
  assert.doesNotMatch(step.outputPreview!, /已保存|已完成|body|report/u);
});

test('DeepSeek and same-run source-cache diagnostics identify service and avoided network work', () => {
  const steps = runDiagnostics(projection([
    {type:'tool.requested',operationId:'s',payload:{toolName:'search_fact_sources',arguments:{query:'公开事实'}}},
    {type:'tool.completed',operationId:'s',payload:{result:{ok:true,result:{mode:'external',provider:'deepseek',
      evidenceText:JSON.stringify([{url:'https://example.com/fact',excerpt:'公开事实'}]),
      attempts:[{provider:'deepseek',status:'completed',httpRequests:1,elapsedMs:50}]}}}},
    {type:'tool.requested',operationId:'read',payload:{toolName:'read_fact_source',arguments:{url:'https://example.com/fact'}}},
    {type:'tool.completed',operationId:'read',payload:{result:{ok:true,result:{finalUrl:'https://example.com/fact',cacheHit:true}}}},
  ]),run).trace!.filter(s=>s.kind==='tool');
  assert.match(steps[0]!.outputPreview!, /DeepSeek.*1 个 HTTP 请求/);
  assert.match(steps[1]!.outputPreview!, /复用本轮缓存.*无新网络请求/);
});

test('explains attribution and template repairs without telling authors to start over', () => {
  for (const [errorCode, expected] of [['PUBLICATION_TITLE_TEMPLATE', /对比句/u],
    ['BODY_STAGE_CONTAINS_EDITORIAL_CAVEATS', /资料引用/u]] as const) {
    const explanation = explainRunFailure({ kind: 'tool', status: 'failed', errorCode });
    assert.match(explanation.detail, expected);
    assert.match(explanation.remediation, /重试这一步/u);
  }
});

test('parallel reader requests have distinct ordinary persona labels and preserve their individual failures', () => {
  assert.equal(recordedActorLabel('review_reader_a'), '模拟读者 A');
  assert.equal(recordedActorLabel('review_reader_b'), '模拟读者 B');
  assert.equal(recordedActorLabel('review_reader_c'), '模拟读者 C');
  const step = runDiagnostics(projection([
    { type:'request.dispatch_attempted', operationId:'reader-c', payload:{actor:'review_reader_c', requestId:'c'} },
    { type:'request.failed', operationId:'reader-c', payload:{actor:'review_reader_c', error:{code:'PARALLEL_TASK_TIMEOUT'}} },
  ]), run).trace!.find(s=>s.kind==='model')!;
  assert.equal(step.errorCode, 'PARALLEL_TASK_TIMEOUT');
  assert.match(explainRunFailure(step).detail, /其他.*读者|其他.*反应/);
})

test('source HTTP failures retain structured status through the trace and UI explanation, including public HTTP hosts', () => {
  for (const [httpStatus, title] of [[403, '网站拒绝访问'], [404, '页面不存在'],
    [429, '网站限制请求频率'], [503, '网站服务异常']] as const) {
    const step = runDiagnostics(projection([
      { type: 'run.started', operationId: 'start', payload: {} },
      { type: 'tool.requested', operationId: 'read', payload: { toolName: 'read_fact_source', arguments: { url: 'http://example.com/article' } } },
      { type: 'tool.failed', operationId: 'read', payload: { result: { ok: false, toolName: 'read_fact_source', error: { code: 'WEB_HTTP_STATUS_REJECTED', details: { httpStatus } } } } },
    ]), run).trace!.find(s => s.kind === 'tool')!;
    assert.equal(step.httpStatus, httpStatus);
    assert.match(step.inputPreview!, /example.com/);
    assert.equal(explainRunFailure(step).title, title);
    assert.doesNotMatch(explainRunFailure(step).title + explainRunFailure(step).detail, /HTTP|状态码/);
    assert.match(explainRunFailure(step).detail, /网站有回应.*没拿到网页正文/);
  }
});

test('source timeout trace clearly separates a webpage timeout from model and search service failure', () => {
  const step = runDiagnostics(projection([
    { type:'tool.requested', operationId:'source', payload:{ toolName:'read_fact_source', arguments:{ url:'https://public.example/article' } } },
    { type:'tool.failed', operationId:'source', payload:{ result:{ ok:false, toolName:'read_fact_source', error:{ code:'FACT_SOURCE_TIMEOUT', message:'来源原文读取等待30秒后超时。', details:{ timeoutMs:30000, timeoutPhase:'transport' } } } } },
  ]), run).trace!.find(s => s.kind === 'tool')!;
  const explanation = explainRunFailure(step);
  assert.match(explanation.title, /等网页打开时超时了/);
  assert.match(explanation.detail, /没能读到网页正文/);
  assert.match(explanation.remediation, /先用已有摘录/);
  assert.match(step.outputPreview!, /30秒/);
});

test('search trace exposes the current provider before completion and fallback attempts afterwards', () => {
  const events = [
    { type: 'run.started', operationId: 'start', payload: {} },
    { type: 'tool.requested', operationId: 'search', payload: { toolName: 'search_fact_sources', arguments: { query: '公开事实' } } },
    { type: 'search.progress', operationId: 'search', payload: { message: 'Tavily 已发出第 1 个 HTTP 请求；本轮检索 1/6。' } },
  ];
  const pending = runDiagnostics(projection(events), run).trace!.find(s => s.kind === 'tool')!;
  assert.equal(pending.status, 'pending');
  assert.match(pending.outputPreview!, /Tavily 已发出/);
  const failedOver = runDiagnostics(projection([...events, { type: 'search.progress', operationId: 'search',
    payload: { message: 'Parallel 未成功：SEARCH_REQUEST_TIMEOUT。' },
  }]), run).trace!.find(step => step.kind === 'tool')!;
  assert.match(failedOver.outputPreview!, /Parallel.*等搜索结果时超时了/u);
  assert.doesNotMatch(failedOver.outputPreview!, /SEARCH_REQUEST_TIMEOUT/u);
  const done = runDiagnostics(projection([...events, { type: 'tool.completed', operationId: 'search', payload: { result: { ok: true, result: {
    mode: 'external', provider: 'tavily', evidenceText: '公开来源 https://example.com', attempts: [
      { provider: 'parallel', status: 'failed', elapsedMs: 8000, httpRequests: 1, errorCode: 'SEARCH_REQUEST_TIMEOUT' },
      { provider: 'tavily', status: 'completed', elapsedMs: 2000, httpRequests: 1 },
    ],
  } } } }]), run).trace!.find(s => s.kind === 'tool')!;
  assert.match(done.outputPreview!, /Parallel.*等搜索结果时超时了/);
  assert.doesNotMatch(done.outputPreview!, /SEARCH_REQUEST_TIMEOUT/u);
  assert.match(done.outputPreview!, /Tavily/);
});

test('front research searches show their purpose, query and provider rather than an unknown tool', () => {
  const events = [
    { type: 'tool.requested', operationId: 'research-search', payload: { toolName: 'search_research_sources', arguments: { query: '公开背景缺口' } } },
    { type: 'search.progress', operationId: 'research-search', payload: { message: 'Tavily 已发出查询' } },
  ];
  const pending = runDiagnostics(projection(events), run).trace!.find(s => s.kind === 'tool')!;
  assert.equal(pending.label, '补查研究资料');
  assert.match(pending.inputPreview!, /公开背景缺口/);
  assert.match(pending.outputPreview!, /Tavily/);
  const done = runDiagnostics(projection([...events, { type: 'tool.completed', operationId: 'research-search', payload: { result: {
    ok: true, result: { mode: 'external', provider: 'tavily', evidenceText: '公开摘录 https://example.com/background' },
  } } }]), run).trace!.find(s => s.kind === 'tool')!;
  assert.match(done.outputPreview!, /Tavily.*搜索已返回/);
});

test('new source and reader version guards name the repair instead of suggesting a model outage', () => {
  const source = explainRunFailure({ kind: 'tool', status: 'failed', technicalName: 'submit_writing_proposal', errorCode: 'INTAKE_SOURCE_READ_REQUIRED' });
  assert.match(source.title, /链接.*还没读完/);
  assert.match(source.remediation, /先读这些链接/);
  const reader = explainRunFailure({ kind: 'tool', status: 'failed', technicalName: 'respond_author', errorCode: 'READER_RETEST_STALE' });
  assert.match(reader.title, /试读.*稿件改了/);
  assert.match(reader.remediation, /当前稿件.*试读/);
  assert.doesNotMatch(reader.remediation + source.remediation, /账户|模型配置/);
});

test('optional research failures explain the external cause and never offer a nonexistent recovery prompt', () => {
  for (const code of ['SEARCH_REQUEST_TIMEOUT', 'SEARCH_LIMIT_REACHED', 'SEARCH_UNAVAILABLE']) {
    const step = runDiagnostics(projection([
      { type: 'tool.requested', operationId: 'research', payload: { toolName: 'search_research_sources', arguments: { query: '公开背景' } } },
      { type: 'tool.failed', operationId: 'research', payload: { error: { code } } },
    ]), run).trace!.find(s => s.kind === 'tool')!;
    const explanation = explainRunFailure(step);
    assert.match(explanation.title, /找资料|搜索/);
    assert.match(explanation.remediation, /沿原题继续/);
    assert.doesNotMatch(explanation.remediation, /重试|追加|当前.*提示/);
  }
});

test('model trace shows a bounded assistant reply without private reasoning', () => {
  const visible = `已根据材料归纳三个核心观点：${'论点、证据与结论形成完整闭环。'.repeat(20)}`
  const result = runDiagnostics(projection([
    { type: 'run.started', operationId: 'start', payload: { purpose: 'writing-pack:draft' } },
    { type: 'request.dispatch_attempted', operationId: 'model', payload: { requestId: 'request-1' } },
    { type: 'request.completed', operationId: 'model', payload: {
      finishReason: 'stop', responseText: `<think>private chain of thought api_key=do-not-show</think>${visible}`,
    } },
  ]), run)

  const summary = result.trace?.find(step => step.kind === 'model')?.outputPreview ?? ''
  assert.match(summary, /^已根据材料归纳三个核心观点/u)
  assert.ok(summary.length <= 181, `summary length was ${summary.length}`)
  assert.doesNotMatch(summary, /private|api_key|do-not-show|chain of thought|<think>/iu)
})

test('model trace keeps reasoning activity separate from effective content and preserves missing legacy timing', () => {
  const current = runDiagnostics(projection([
    { type: 'run.started', operationId: 'start', payload: {} },
    { type: 'request.dispatch_attempted', operationId: 'current', payload: { requestId: 'request-current' } },
    { type: 'request.completed', operationId: 'current', payload: { stream: {
      headersMs: 25, firstReasoningMs: 1000, lastReasoningMs: 340000, reasoningEvents: 42,
      firstContentMs: 344500, lastContentMs: 344900, contentEvents: 3,
    } } },
  ]), run).trace?.find(step => step.kind === 'model')
  assert.deepEqual(current?.stream, {
    headersMs: 25, firstReasoningMs: 1000, lastReasoningMs: 340000, reasoningEvents: 42,
    firstContentMs: 344500, lastContentMs: 344900, contentEvents: 3,
  })

  const legacy = runDiagnostics(projection([
    { type: 'run.started', operationId: 'start', payload: {} },
    { type: 'request.dispatch_attempted', operationId: 'legacy', payload: { requestId: 'request-legacy' } },
    { type: 'request.completed', operationId: 'legacy', payload: { stream: {
      headersMs: 20, firstContentMs: 500, lastContentMs: 900, contentEvents: 2,
    } } },
  ]), run).trace?.find(step => step.kind === 'model')
  assert.equal(Object.hasOwn(legacy?.stream ?? {}, 'reasoningEvents'), false)
  assert.equal(Object.hasOwn(legacy?.stream ?? {}, 'firstReasoningMs'), false)
  assert.equal(Object.hasOwn(legacy?.stream ?? {}, 'lastReasoningMs'), false)
})

test('model trace hides standalone search credentials in response summaries', () => {
  const result = runDiagnostics(projection([
    { type: 'run.started', operationId: 'start', payload: { purpose: 'writing-pack:draft' } },
    { type: 'request.dispatch_attempted', operationId: 'model', payload: { requestId: 'request-secret' } },
    { type: 'request.completed', operationId: 'model', payload: {
      requestId: 'request-secret', finishReason: 'stop', responseText: '搜索返回了凭据 tvly-SYNTHETIC12345DO_NOT_EXPOSE，请继续。',
    } },
  ]), run)

  assert.doesNotMatch(JSON.stringify(result.trace), /tvly-|SYNTHETIC12345DO_NOT_EXPOSE/u)
})

test('model trace resolves tool call ids to persisted tool names by request id', () => {
  const result = runDiagnostics(projection([
    { type: 'run.started', operationId: 'start', payload: { purpose: 'writing-pack:draft' } },
    { type: 'request.dispatch_attempted', operationId: 'model', payload: { requestId: 'request-1' } },
    { type: 'request.completed', operationId: 'model', payload: {
      requestId: 'request-1', finishReason: 'tool_calls', toolCallIds: ['call-1', 'call-2'], responseText: '',
    } },
    { type: 'tool.requested', operationId: 'search', payload: {
      requestId: 'request-1', toolName: 'search_fact_sources', arguments: { query: '企业 AI 落地案例' },
    } },
    { type: 'tool.requested', operationId: 'read', payload: {
      requestId: 'request-1', toolName: 'read_fact_source', arguments: { url: 'https://example.com/report' },
    } },
  ]), run)

  const summary = result.trace?.find(step => step.kind === 'model')?.outputPreview ?? ''
  assert.match(summary, /调用工具：search_fact_sources、read_fact_source/u)
  assert.doesNotMatch(summary, /call-1|call-2/u)
})

test('model tool-name summary stays bounded when one response requests many tools', () => {
  const names = Array.from({ length: 20 }, (_, index) => `tool_${index}_${'x'.repeat(20)}`)
  const events: Array<{ type: string; operationId: string; payload: Record<string, unknown> }> = [
    { type: 'run.started', operationId: 'start', payload: { purpose: 'writing-pack:draft' } },
    { type: 'request.dispatch_attempted', operationId: 'model', payload: { requestId: 'request-many' } },
    { type: 'request.completed', operationId: 'model', payload: {
      requestId: 'request-many', finishReason: 'tool_calls', toolCallIds: names.map((_, index) => `call-${index}`), responseText: '',
    } },
    ...names.map((toolName, index) => ({
      type: 'tool.requested', operationId: `tool-${index}`, payload: { requestId: 'request-many', toolName, arguments: {} },
    })),
  ]
  const summary = runDiagnostics(projection(events), run).trace?.find(step => step.kind === 'model')?.outputPreview ?? ''
  assert.match(summary, /^调用工具：tool_0_/u)
  assert.ok(summary.length <= 190, `summary length was ${summary.length}`)
})

test('retried requests sharing a request id do not attach later tools to the failed attempt', () => {
  const result = runDiagnostics(projection([
    { type: 'run.started', operationId: 'start', payload: { purpose: 'writing-pack:draft' } },
    { type: 'request.dispatch_attempted', operationId: 'first', payload: { requestId: 'request-reused' } },
    { type: 'request.failed', operationId: 'first', payload: { error: { code: 'MODEL_OUTPUT_TRUNCATED' } } },
    { type: 'request.dispatch_attempted', operationId: 'second', payload: { requestId: 'request-reused' } },
    { type: 'request.completed', operationId: 'second', payload: {
      requestId: 'request-reused', finishReason: 'tool_calls', toolCallIds: ['call-success'], responseText: '',
    } },
    { type: 'tool.requested', operationId: 'search', payload: {
      requestId: 'request-reused', callId: 'call-success', actor: 'director',
      toolName: 'search_fact_sources', arguments: { query: '重试成功后的查询' },
    } },
  ]), run)

  const models = (result.trace ?? []).filter(step => step.kind === 'model')
  const failed = models.find(step => step.status === 'failed')
  const completed = models.find(step => step.status === 'completed')
  assert.doesNotMatch(failed?.outputPreview ?? '', /search_fact_sources/u)
  assert.equal(failed?.actorLabel, undefined)
  assert.match(completed?.outputPreview ?? '', /调用工具：search_fact_sources/u)
  assert.equal(completed?.actorLabel, '写作导演')
})

test('failure summaries identify the recorded failing layer without guessing an external cause', () => {
  const result = runDiagnostics(projection([
    { type: 'run.started', operationId: 'start', payload: { purpose: 'writing-pack:fact_check' } },
    { type: 'request.dispatch_attempted', operationId: 'model', payload: { requestId: 'request-timeout' } },
    { type: 'request.failed', operationId: 'model', payload: {
      error: { code: 'TIMEOUT' }, transport: { phase: 'first_response', timeoutMs: 30_000, elapsedMs: 30_001 },
    } },
    { type: 'tool.requested', operationId: 'search', payload: { toolName: 'search_fact_sources', arguments: { query: '公开事实' } } },
    { type: 'tool.failed', operationId: 'search', payload: { error: { code: 'SEARCH_HTTP_429' } } },
    { type: 'tool.requested', operationId: 'source', payload: { toolName: 'read_fact_source', arguments: { url: 'https://example.com/report' } } },
    { type: 'tool.failed', operationId: 'source', payload: { error: { code: 'FACT_SOURCE_NOT_IN_LEDGER' } } },
    { type: 'tool.requested', operationId: 'gate', payload: { toolName: 'submit_fact_check', arguments: {} } },
    { type: 'tool.failed', operationId: 'gate', payload: { error: { code: 'FACT_CHECK_EVIDENCE_REFERENCE_INVALID' } } },
  ]), run).trace ?? []

  const model = result.find(step => step.kind === 'model')!
  assert.match(model.outputPreview ?? '', /模型还没开始回复/u)
  assert.doesNotMatch(model.outputPreview ?? '', /搜索服务/u)
  assert.match(result.find(step => step.technicalName === 'search_fact_sources')?.outputPreview ?? '', /搜索服务暂时限制了请求/u)
  const source = result.find(step => step.technicalName === 'read_fact_source')?.outputPreview ?? ''
  assert.match(source, /不在本轮搜索结果或已保存的核查资料/u)
  assert.match(source, /没有向该网站发请求/u)
  assert.doesNotMatch(source, /模型编造|网站宕机|搜索服务失败/u)
  assert.match(result.find(step => step.technicalName === 'submit_fact_check')?.outputPreview ?? '', /这次核查结果没能保存/u)
})

test('model output format failure is distinguished from transport silence', () => {
  const invalid = explainRunFailure({ kind: 'model', status: 'failed', errorCode: 'MODEL_RESPONSE_INVALID' });
  assert.match(invalid.title, /格式/);
  assert.doesNotMatch(invalid.title + invalid.detail, /未.*响应|等待时限|超时/u);
  const timeout = explainRunFailure({ kind: 'model', status: 'failed', errorCode: 'TIMEOUT', transportPhase: 'first_response' });
  assert.match(timeout.title, /模型还没开始回复/u);
  const gate = explainRunFailure({ kind: 'tool', status: 'failed', technicalName: 'submit_writing_stage', errorCode: 'STAGE_OUTPUT_INVALID' });
  assert.match(gate.title + gate.detail, /没能保存.*已保存的上一版内容/u);
  assert.doesNotMatch(gate.title + gate.detail, /模型未响应/u);
});

test('fact provenance refusals explain missing evidence rather than implying a model or search outage', () => {
  const context = { kind: 'tool', status: 'failed', technicalName: 'submit_fact_check' } as const;
  const external = explainRunFailure({ ...context, errorCode: 'FACT_EXTERNAL_RECORD_REQUIRED' });
  assert.match(external.title, /查证依据不完整/u);
  assert.match(external.remediation, /先用已经找到的材料核对/u);
  assert.doesNotMatch(external.title, /无响应|超时/u);
  assert.match(external.detail, /保存的来源里找不到/u);
  assert.doesNotMatch(external.detail, /模型声称/u, 'a parser compatibility fault must not be attributed to the model');
  const selection = explainRunFailure({ ...context, errorCode: 'FACT_CLAIM_SELECTION_REQUIRED' });
  assert.match(selection.title, /没说清为什么要查/u);
  assert.match(selection.remediation, /继续用已有的稿件和材料/u);
  const legacy = explainRunFailure({ ...context, errorCode: 'FACT_KEY_EXTERNAL_CHECK_REQUIRED' });
  assert.match(legacy.detail, /旧版.*取消/u);
  assert.match(legacy.remediation, /无需.*公开证明/u);
});

test('fact provenance trace exposes the offending claim IDs in the recorded failure message', () => {
  const trace = runDiagnostics(projection([
    { type: 'run.started', operationId: 'start', payload: {} },
    { type: 'tool.requested', operationId: 'submit', payload: { toolName: 'submit_fact_check', arguments: {} } },
    { type: 'tool.failed', operationId: 'submit', payload: { result: { ok: false, toolName: 'submit_fact_check', error: {
      code: 'FACT_EXTERNAL_RECORD_REQUIRED', message: 'C005：成功记录中的来源URL未与提交对应。请修正本次提交，不需要重复搜索。',
      details: { invalidClaimIds: ['C005'] },
    } } } },
  ]), run).trace ?? [];
  const failed = trace.find(step => step.status === 'failed')!;
  assert.match(failed.outputPreview!, /C005.*来源URL/u);
  assert.doesNotMatch(failed.outputPreview!, /模型声称/u);
});

test('checkpoint rework gate explains the decision conflict and a usable recovery action', () => {
  const trace = runDiagnostics(projection([
    { type:'run.started', operationId:'start', payload:{} },
    { type:'tool.requested', operationId:'gate', payload:{toolName:'director_decide',arguments:{action:'dispatch',stage:'language_review'}} },
    { type:'tool.failed', operationId:'gate', payload:{error:{code:'CHECKPOINT_REWORK_REQUIRED'}} },
  ]), run).trace ?? [];
  const failed = trace.find(step => step.status === 'failed');
  assert.match(failed?.outputPreview ?? '', /当前这一步还需要修改/u);
  assert.match(failed?.outputPreview ?? '', /上一条回复理解成了「先改这一步」/u);
});

test('known source policy and search precondition codes keep their precise recorded boundary', () => {
  const failure = (operationId: string, toolName: string, code: string) => [
    { type: 'tool.requested', operationId, payload: { toolName, arguments: {} } },
    { type: 'tool.failed', operationId, payload: { error: { code } } },
  ]
  const trace = runDiagnostics(projection([
    { type: 'run.started', operationId: 'start', payload: { purpose: 'writing-pack:fact_check' } },
    ...failure('private', 'read_fact_source', 'NETWORK_PRIVATE_TARGET_DENIED'),
    ...failure('credentials', 'read_fact_source', 'NETWORK_CREDENTIALS_DENIED'),
    ...failure('dns', 'read_fact_source', 'NETWORK_TARGET_UNRESOLVED'),
    ...failure('http', 'read_fact_source', 'WEB_HTTP_STATUS_REJECTED'),
    ...failure('limit', 'search_fact_sources', 'SEARCH_LIMIT_REACHED'),
    ...failure('disabled', 'search_fact_sources', 'FACT_SEARCH_DISABLED'),
  ]), run).trace ?? []
  const output = (id: string) => trace.find(step => step.id === `event-${id}`)?.outputPreview ?? ''
  const requestedIndexes = { private: 1, credentials: 3, dns: 5, http: 7, limit: 9, disabled: 11 }

  assert.match(output(String(requestedIndexes.private)), /内网地址.*没有向这个地址发出请求/u)
  assert.match(output(String(requestedIndexes.credentials)), /登录信息.*没有向这个地址发出请求/u)
  assert.match(output(String(requestedIndexes.dns)), /没有找到这个网站的地址/u)
  assert.match(output(String(requestedIndexes.http)), /旧记录只保存了网站没有成功返回/u)
  assert.match(output(String(requestedIndexes.limit)), /搜索次数已经用完/u)
  assert.doesNotMatch(output(String(requestedIndexes.limit)), /搜索服务请求失败/u)
  assert.match(output(String(requestedIndexes.disabled)), /外部事实搜索已关闭/u)
  assert.doesNotMatch(output(String(requestedIndexes.disabled)), /搜索服务请求失败/u)
})

test('article trace distinguishes a WeChat verification page from model or search failures', () => {
  const trace = runDiagnostics(projection([
    { type: 'run.started', operationId: 'start', payload: {} },
    { type: 'tool.requested', operationId: 'web', payload: { toolName: 'read_author_web', arguments: { url: 'https://mp.weixin.qq.com/s/example' } } },
    { type: 'tool.failed', operationId: 'web', payload: { error: { code: 'WEB_ARTICLE_ACCESS_RESTRICTED' } } },
    { type: 'tool.requested', operationId: 'read', payload: { toolName: 'read_author_web', arguments: { url: 'https://mp.weixin.qq.com/s/normal' } } },
    { type: 'tool.completed', operationId: 'read', payload: { result: { ok: true, toolName: 'read_author_web', result: {
      title: '测试公众号文章', sourceUrl: 'https://mp.weixin.qq.com/s/normal', totalChars: 3200,
    } } } },
  ]), run).trace ?? [];
  assert.match(trace.find(step => step.status === 'failed')?.inputPreview ?? '', /mp.weixin.qq.com/u);
  const failure = trace.find(step => step.status === 'failed')?.outputPreview ?? '';
  assert.match(failure, /微信.*验证|验证.*微信/u);
  assert.doesNotMatch(failure, /搜索服务请求失败|模型请求未成功/u);
  assert.match(trace.find(step => step.status === 'completed')?.outputPreview ?? '', /测试公众号文章.*3200/u);
});

test('tool trace summarizes persisted inputs, replies, evidence, sources, and failures safely', () => {
  const result = runDiagnostics(projection([
    { type: 'run.started', operationId: 'start', payload: { purpose: 'writing-pack:draft' } },
    { type: 'tool.requested', operationId: 'search', payload: {
      toolName: 'search_fact_sources', arguments: { query: '中小企业 AI 落地成功率' },
    } },
    { type: 'tool.completed', operationId: 'search', payload: { result: {
      ok: true, toolName: 'search_fact_sources', result: {
        mode: 'external', provider: 'parallel',
        evidenceText: '[{"url":"https://research.example/report","excerpt":"样本调查显示，先改造流程再接入模型的项目成功率更高。"}]',
      },
    } } },
    { type: 'tool.requested', operationId: 'reply', payload: {
      toolName: 'respond_author', arguments: { summary: '已完成资料核对，建议先确认文章角度。' },
    } },
    { type: 'tool.completed', operationId: 'reply', payload: { result: {
      ok: true, toolName: 'respond_author', result: { reply: '我已完成资料核对，接下来可以一起确认提纲。', artifactVersionId: 'reply-1' },
    } } },
    { type: 'tool.requested', operationId: 'failed', payload: {
      toolName: 'read_fact_source', arguments: { url: 'https://blocked.example/report' },
    } },
    { type: 'tool.failed', operationId: 'failed', payload: {
      error: { code: 'SOURCE_BLOCKED', message: '来源站点拒绝了本次读取' },
    } },
    { type: 'tool.requested', operationId: 'content', payload: {
      toolName: 'summarize_source', arguments: { instruction: '只提取可验证的结论' },
    } },
    { type: 'tool.completed', operationId: 'content', payload: { result: {
      ok: true, toolName: 'summarize_source', result: { content: '可验证结论：该报告的样本量为 120 家企业。' },
    } } },
    { type: 'tool.requested', operationId: 'secret', payload: {
      toolName: 'respond_author', arguments: { instruction: 'api_key=do-not-show C:\\Users\\Dante\\secret.txt' },
    } },
  ]), run)

  const trace = result.trace ?? []
  const search = trace.find(step => step.technicalName === 'search_fact_sources')
  assert.match(search?.inputPreview ?? '', /中小企业 AI 落地成功率/u)
  assert.match(search?.outputPreview ?? '', /research\.example.*先改造流程再接入模型/u)
  const reply = trace.find(step => step.technicalName === 'respond_author' && step.status === 'completed')
  assert.match(reply?.inputPreview ?? '', /已完成资料核对/u)
  assert.match(reply?.outputPreview ?? '', /接下来可以一起确认提纲/u)
  const failed = trace.find(step => step.status === 'failed')
  assert.match(failed?.outputPreview ?? '', /SOURCE_BLOCKED.*来源站点拒绝了本次读取/u)
  const content = trace.find(step => step.technicalName === 'summarize_source')
  assert.match(content?.inputPreview ?? '', /只提取可验证的结论/u)
  assert.match(content?.outputPreview ?? '', /样本量为 120 家企业/u)
  assert.doesNotMatch(JSON.stringify(trace), /do-not-show|Dante|secret\.txt/u)
})

test('local fact record read failures do not imply a failed online search', () => {
  for (const errorCode of ['FACT_RECORD_NOT_FOUND', 'FACT_RECORD_INDEX_INVALID']) {
    const failure = explainRunFailure({ kind: 'tool', status: 'failed', technicalName: 'read_fact_record', errorCode });
    assert.match(failure.title, /没找到要重新查看的那条资料/u);
    assert.match(failure.detail, /没有重新联网搜索/u);
    assert.match(failure.remediation, /回到对话重试核查/u);
  }
});

test('recorded failures have plain next steps and unknown outcomes never claim the operation failed', () => {
  const cases = [
    ['agent', 'director_decide', 'DIRECTOR_INPUT_VERSION_MISMATCH', /没能接上当前工作/u],
    ['tool', 'respond_author', 'AUTHOR_OUTPUT_REQUIRED', /还没做完/u],
    ['tool', 'respond_writing_intake', 'INTAKE_DIRECTION_OPTIONS_REQUIRED', /完整的方向列表/u],
    ['tool', 'submit_writing_stage', 'BODY_STAGE_CONTAINS_PROCESS_NOTES', /正文没有保存/u],
    ['tool', 'prepare_fact_check', 'FACT_CLAIM_NOT_IN_ARTICLE', /核查没有对上当前稿件/u],
    ['model', undefined, 'AUTH_FAILED', /没有通过账号验证/u],
    ['model', undefined, 'PROVIDER_UNAVAILABLE', /模型服务暂时不可用/u],
  ] as const;
  for (const [kind, technicalName, errorCode, expected] of cases) {
    const explanation = explainRunFailure({ kind, status: 'failed', technicalName, errorCode });
    assert.match(explanation.title, expected);
    assert.ok(explanation.detail && explanation.remediation);
    assert.ok(!Object.values(explanation).join(' ').includes(errorCode));
  }
  const unknown = explainRunFailure({ kind: 'tool', status: 'outcome_unknown', technicalName: 'submit_fact_check', errorCode: 'TIMEOUT' });
  assert.match(unknown.title, /还不知道.*有没有完成/u);
  assert.match(unknown.remediation, /先.*确认.*再决定是否重试/u);
  const fallback = explainRunFailure({ kind: 'tool', status: 'failed', errorCode: 'FUTURE_UNKNOWN_ERROR' });
  assert.match(fallback.detail, /没有更具体的原因/u);
  assert.doesNotMatch(Object.values(fallback).join(' '), /FUTURE_UNKNOWN_ERROR|网站|模型/u);
});
