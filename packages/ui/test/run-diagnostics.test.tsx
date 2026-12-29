import assert from 'node:assert/strict'
import test from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { RunActivityMetrics, RunDiagnosticsView, RunRecordView } from '../../client-bridge/src/protocol.ts'
import { WORKFLOW_STAGE_LABELS } from '../../client-bridge/src/protocol.ts'
import { RunDiagnostics } from '../src/shell/RunDiagnostics.tsx'
import { RunRecords } from '../src/shell/RunRecords.tsx'
import { RunTrace } from '../src/shell/RunTrace.tsx'
import { taskRunHistory } from '../src/shell/workflow-run-history.ts'

test('execution details expose grouped reads and each model attempt, with explicit unknown usage and real error codes', () => {
  const diagnostics: RunDiagnosticsView = { segments: [{
    id: 'segment-1', label: '执行段 1 · 恢复后', startedAt: '2026-09-22T00:00:00.000Z',
    modelRequests: [
      { id: 'request-1', status: 'failed', durationMs: 1200, errorCode: 'MODEL_OUTPUT_TRUNCATED', usage: null },
      { id: 'request-2', status: 'completed', durationMs: 2200, errorCode: null, usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 } },
    ],
    toolGroups: [{ toolName: 'read_material', label: '读取参考材料', count: 3, completed: 2, failed: 1, pending: 0,
      outcomeUnknown: 0, errorCodes: ['MATERIAL_NOT_FOUND'], targets: [
        { id: 'm-1', label: '行业案例', versionId: 'v-1', count: 3, completed: 2, failed: 1, pending: 0, outcomeUnknown: 0, errorCodes: ['MATERIAL_NOT_FOUND'] },
      ] }],
    decisions: [{ id: 'decision-1', actor: 'planner', stage: 'outline', status: 'dispatched', reason: '请策划形成提纲' }],
  }] }
  const html = renderToStaticMarkup(<RunDiagnostics diagnostics={diagnostics} />)
  assert.match(html, /执行段 1 · 恢复后/u)
  assert.match(html, /模型请求 1/u)
  assert.match(html, /模型请求 2/u)
  assert.match(html, /MODEL_OUTPUT_TRUNCATED/u)
  assert.match(html, /用量未报告/u)
  assert.match(html, /输入 12.*输出 8.*总计 20/u)
  assert.match(html, /行业案例.*m-1/u)
  assert.match(html, /MATERIAL_NOT_FOUND/u)
  assert.match(html, /请策划形成提纲/u)
  assert.match(html, /<details class="run-diagnostics-block run-diagnostics-models"><summary>/u)
  assert.match(html, /<details class="run-diagnostics-reason"><summary>/u)
  assert.match(html, /提纲师段小纲/u)
  assert.match(html, /已分派/u)
  assert.match(html, /<details class="run-diagnostics-identifiers"><summary>/u)
  assert.match(html.replace(/<[^>]+>/gu, ''), /执行段 1 · 恢复后\s*｜\s*2 次模型请求/u)
  assert.match(html, /工具名称：.*read_material/u)
  assert.match(html, /未记录调用者/u)
})

test('run trace presents chronological live work instead of repeated run summary cards', () => {
  const records = [{
    id: 'run-1', status: 'running' as const, displayInstruction: '开始', startedAt: '2026-10-02T07:13:53.000Z', completedAt: null,
    stopReason: null, modelRequests: 2, maxModelRequests: 24, toolCalls: 1, maxToolCalls: 32, totalTokens: null,
    stages: [], completedStages: 0, totalStages: 1, publicationReady: false,
    diagnostics: { segments: [], trace: [
      { id: 'request-1', segmentId: 'segment-1', occurredAt: '2026-10-02T07:13:53.000Z', completedAt: '2026-10-02T07:17:08.000Z',
        kind: 'model' as const, status: 'completed' as const, label: '模型响应', requestId: 'request-director', actorLabel: '写作导演',
        durationMs: 195000, inputPreview: '第 1 次模型请求', outputPreview: '返回 1 个工具调用', errorCode: null,
        stream: { headersMs: 12, firstReasoningMs: 120, lastReasoningMs: 190000, reasoningEvents: 37,
          firstContentMs: 194000, lastContentMs: 194900, contentEvents: 8 } },
      { id: 'tool-1', segmentId: 'segment-1', occurredAt: '2026-10-02T07:17:08.000Z', completedAt: '2026-10-02T07:17:08.040Z',
        kind: 'tool' as const, status: 'completed' as const, label: '读取参考材料', technicalName: 'read_material', actorLabel: '写作导演',
        durationMs: 40, inputPreview: '材料：需求说明', outputPreview: '已读取指定材料版本', errorCode: null },
      { id: 'request-2', segmentId: 'segment-1', occurredAt: '2026-10-02T07:17:09.000Z', completedAt: null,
        kind: 'model' as const, status: 'pending' as const, label: '等待模型响应', requestId: 'request-fact',
        durationMs: null, inputPreview: '第 2 次模型请求', errorCode: null },
    ] } satisfies RunDiagnosticsView,
  }]
  const html = renderToStaticMarkup(<RunTrace records={records} activeRunId="run-1" liveActivity={{
    runId: 'run-1', requestId: 'request-fact', actor: 'fact_check', phase: 'waiting', startedAt: Date.parse('2026-10-02T07:17:09.000Z'), lastActivityAt: null,
  }} now={Date.parse('2026-10-02T07:17:39.000Z')} />)
  assert.match(html, /写作导演托尼老师.*模型响应/u)
  assert.match(html, /3 分 15 秒/u)
  assert.match(html, /核查员查有据.*等待模型响应/u)
  assert.match(html, /已等待 30 秒/u)
  assert.match(html, /aria-current="step"/u)
  assert.match(html, /当前活动/u)
  assert.match(html, /读取参考材料/u)
  assert.match(html, /40 毫秒/u)
  assert.match(html, /开始返回内容.*3 分 14 秒/u)
  assert.doesNotMatch(html, /响应头|推理活动|有效内容事件|37 次/u)
  assert.doesNotMatch(html, /查看旧版分段统计|run-trace-legacy/u)
  assert.doesNotMatch(html, /模型请求 2\s*\/\s*24|工具调用 1\s*\/\s*32/u)
})

test('live trace shows activity and elapsed time without a stream-event count', () => {
  const startedAt = Date.parse('2026-10-02T07:17:09.000Z')
  const records = [{
    id: 'run-live', status: 'running' as const, displayInstruction: '核查事实', startedAt: new Date(startedAt).toISOString(), completedAt: null,
    stopReason: null, modelRequests: 1, maxModelRequests: 24, toolCalls: 1, maxToolCalls: 32, totalTokens: null,
    stages: [], completedStages: 0, totalStages: 1, publicationReady: false,
    diagnostics: { segments: [], trace: [{ id: 'request-live', segmentId: 'segment-live', occurredAt: new Date(startedAt).toISOString(),
      completedAt: null, kind: 'model' as const, status: 'pending' as const, label: '等待模型响应', requestId: 'request-live',
      durationMs: null, inputPreview: '第 1 次模型请求', errorCode: null }] } satisfies RunDiagnosticsView,
  }]
  const reasoning = renderToStaticMarkup(<RunTrace records={records} activeRunId="run-live" liveActivity={{
    runId: 'run-live', requestId: 'request-live', actor: 'fact_check', phase: 'receiving', startedAt, lastActivityAt: startedAt + 2000,
    lastEventKind: 'reasoning', receivedEvents: 3,
  }} now={startedAt + 4000} />)
  assert.match(reasoning, /模型正在处理.*已进行 4 秒/u)
  assert.doesNotMatch(reasoning, /正在接收结果|响应事件/u)

  const receiving = renderToStaticMarkup(<RunTrace records={records} activeRunId="run-live" liveActivity={{
    runId: 'run-live', requestId: 'request-live', actor: 'language_review', phase: 'receiving', startedAt, lastActivityAt: startedAt + 120000,
    lastEventKind: 'content', receivedEvents: 4707,
  }} now={startedAt + 120000} />)
  assert.match(receiving, /正在接收结果.*已进行 120 秒/u)
  assert.doesNotMatch(receiving, /4707|响应事件|正在返回可展示内容/u)

  const tool = renderToStaticMarkup(<RunTrace records={records} activeRunId="run-live" liveActivity={{
    runId: 'run-live', requestId: 'request-live', actor: 'fact_check', phase: 'receiving', startedAt, lastActivityAt: startedAt + 2000,
    lastEventKind: 'tool_arguments', receivedEvents: 5, activeTool: { name: 'search_fact_sources', startedAt: startedAt + 3000 },
  }} now={startedAt + 8000} />)
  assert.match(tool, /核查员查有据.*模型响应/u)
  assert.match(tool, /搜索事实来源.*进行中.*已进行 5 秒/u)
  assert.match(tool, /当前活动/u)
  assert.doesNotMatch(tool, /等待模型响应/u)
})

test('run trace globally interleaves resumed work with later runs and keeps lightweight context on every step', () => {
  const base = { stopReason: null, modelRequests: 1, maxModelRequests: 24, toolCalls: 1, maxToolCalls: 32, totalTokens: null,
    stages: [], completedStages: 0, totalStages: 1, publicationReady: false }
  const records = [{ ...base, id: 'run-a', status: 'completed' as const, displayInstruction: '长写作任务',
    startedAt: '2026-10-02T07:00:00.000Z', completedAt: '2026-10-02T07:30:01.000Z', diagnostics: { segments: [
      { id: 'segment-a1', label: '执行段 1', startedAt: '2026-10-02T07:00:00.000Z', modelRequests: [], toolGroups: [], decisions: [] },
      { id: 'segment-a2', label: '执行段 2 · 恢复后', startedAt: '2026-10-02T07:30:00.000Z', modelRequests: [], toolGroups: [], decisions: [] },
    ], trace: [
      { id: 'a-early', segmentId: 'segment-a1', occurredAt: '2026-10-02T07:00:01.000Z', completedAt: '2026-10-02T07:00:02.000Z', kind: 'model' as const, status: 'completed' as const,
        label: '模型响应', durationMs: 1000, outputPreview: 'A 早期步骤', errorCode: null },
      { id: 'a-resumed', segmentId: 'segment-a2', occurredAt: '2026-10-02T07:30:00.000Z', completedAt: '2026-10-02T07:30:01.000Z', kind: 'agent' as const, status: 'completed' as const,
        label: '导演调度', durationMs: 1000, outputPreview: 'A 恢复步骤', errorCode: null },
    ] } satisfies RunDiagnosticsView },
  { ...base, id: 'run-b', status: 'completed' as const, displayInstruction: '中间确认任务',
    startedAt: '2026-10-02T07:15:00.000Z', completedAt: '2026-10-02T07:15:02.000Z', diagnostics: { segments: [
      { id: 'segment-b1', label: '执行段 1', startedAt: '2026-10-02T07:15:00.000Z', modelRequests: [], toolGroups: [], decisions: [] },
    ], trace: [{ id: 'b-middle', segmentId: 'segment-b1', occurredAt: '2026-10-02T07:15:01.000Z', completedAt: '2026-10-02T07:15:02.000Z',
      kind: 'tool' as const, status: 'completed' as const, label: '保存作者交流', durationMs: 1000, outputPreview: 'B 中间步骤', errorCode: null }] } satisfies RunDiagnosticsView }]
  const html = renderToStaticMarkup(<RunTrace records={records} />)
  assert.ok(html.indexOf('A 早期步骤') < html.indexOf('B 中间步骤'))
  assert.ok(html.indexOf('B 中间步骤') < html.indexOf('A 恢复步骤'))
  assert.match(html, /长写作任务.*执行段 2 · 恢复后/u)
  assert.match(html, /中间确认任务.*执行段 1/u)
})

test('a dangling tool after a stopped run is not presented as model waiting or still running', () => {
  const records = [{ id: 'run-stopped', status: 'failed' as const, displayInstruction: '事实核查', startedAt: '2026-10-02T07:00:00.000Z',
    completedAt: '2026-10-02T07:00:10.000Z', stopReason: 'STOPPED', modelRequests: 1, maxModelRequests: 24, toolCalls: 1, maxToolCalls: 32,
    totalTokens: null, stages: [], completedStages: 0, totalStages: 1, publicationReady: false,
    diagnostics: { segments: [{ id: 'segment-stop', label: '执行段 1', startedAt: '2026-10-02T07:00:00.000Z', modelRequests: [], toolGroups: [], decisions: [] }],
      trace: [{ id: 'tool-stop', segmentId: 'segment-stop', occurredAt: '2026-10-02T07:00:05.000Z', completedAt: null, kind: 'tool' as const,
        status: 'pending' as const, label: '提交事实核查', technicalName: 'submit_fact_check', durationMs: null, errorCode: null }] } satisfies RunDiagnosticsView }]
  const html = renderToStaticMarkup(<RunTrace records={records} />)
  assert.match(html, /提交事实核查.*已停止等待/u)
  assert.match(html, /运行已结束，未记录工具完成结果/u)
  assert.doesNotMatch(html, /等待模型响应|进行中/u)
  assert.doesNotMatch(html, /aria-current="step"|当前活动/u)
})

const stageTimestamp = '2026-11-30T03:00:00.000Z'

function stageMetrics(roles: string[], traceStepIds: string[], overrides: Partial<RunActivityMetrics> = {}): RunActivityMetrics {
  return { roles, activeDurationMs: 9000, modelRequests: 1, toolCalls: 0, reportedTokens: 0, missingTokenRequests: 0, traceStepIds, ...overrides }
}

function stagedRun(): RunRecordView {
  return {
    id: 'staged-run', status: 'completed', displayInstruction: '按阶段写文章', startedAt: stageTimestamp, completedAt: stageTimestamp,
    stopReason: null, modelRequests: 12, maxModelRequests: 24, toolCalls: 6, maxToolCalls: 32, totalTokens: 999999,
    completedStages: 2, totalStages: 2, publicationReady: true,
    stages: [
      { id: 'review_reader', label: '读者试读', status: 'completed', detail: '已保存', metrics: stageMetrics(['review_reader_a', '模拟读者 B · 目标读者', 'review_reader_c'], ['reader'], { modelRequests: 2, toolCalls: 1, reportedTokens: 1200, missingTokenRequests: 1 }) },
      { id: 'title', label: '标题策划', status: 'completed', detail: '已保存', countsTowardsProgress: false, metrics: stageMetrics(['title'], ['title']) },
      { id: 'fact_check', label: '事实核查', status: 'completed', detail: '已保存', metrics: stageMetrics(['fact_extract', '核查员查有据'], ['fact']) },
    ],
    unassignedActivity: stageMetrics(['unknown'], ['unassigned'], { modelRequests: 1, reportedTokens: null, missingTokenRequests: 1 }),
    diagnostics: { segments: [], trace: [
      { id: 'reader', segmentId: 'seg', occurredAt: stageTimestamp, completedAt: stageTimestamp, kind: 'model', status: 'completed', label: '试读响应', actorLabel: '模拟读者 B · 目标读者', durationMs: 9000, inputPreview: '试读独有输入', outputPreview: '试读独有结果', errorCode: null },
      { id: 'title', segmentId: 'seg', occurredAt: stageTimestamp, completedAt: stageTimestamp, kind: 'model', status: 'completed', label: '标题响应', actorLabel: 'title', durationMs: 9000, inputPreview: '标题独有输入', outputPreview: '标题独有结果', errorCode: null },
      { id: 'fact', segmentId: 'seg', occurredAt: stageTimestamp, completedAt: stageTimestamp, kind: 'tool', status: 'failed', label: '核查失败', actorLabel: 'fact_checker', durationMs: 300, inputPreview: '核查独有输入', errorCode: 'TIMEOUT' },
      { id: 'unassigned', segmentId: 'seg', occurredAt: stageTimestamp, completedAt: stageTimestamp, kind: 'model', status: 'failed', label: '独立未归属响应', durationMs: 400, inputPreview: '未归属独有输入', errorCode: 'TIMEOUT' },
    ] },
  }
}

test('task history shows one canonical stage table and actual usage, with other work in usage details', () => {
  const record = stagedRun()
  const html = renderToStaticMarkup(<RunRecords records={[record]} />)
  assert.equal(html.match(/<table /gu)?.length, 1)
  assert.deepEqual([...html.matchAll(/data-stage-id="([^"]+)"/gu)].map(match => match[1]), [
    'intake', 'brief_confirmation', 'research', 'outline', 'draft', 'review_editor', 'review_reader', 'central_revision', 'language_review', 'review_publish', 'title', 'fact_check', 'illustration', 'delivery',
  ])
  assert.match(html, /aria-label="写作全流程"/u)
  assert.equal(html.match(/读者三人组/gu)?.length, 1)
  assert.match(html, /标题策划何起名/u)
  assert.match(html, /核查员查有据/u)
  assert.match(html, /读者三人组<\/td><td>9 秒<\/td><td>2<\/td><td>1<\/td><td>1,200<small[^>]*>缺报 1 次/u)
  assert.match(html, /data-stage-id="fact_check".*?<td>0<\/td><\/tr>/u)
  assert.match(html, /用量明细/u)
  assert.match(html, /aria-expanded="false"/u)
  assert.doesNotMatch(html, /步骤账本|独有输入|独有结果|999,999|未归入阶段的操作/u)
  const history = taskRunHistory([record], null, null)
  assert.deepEqual(history.other[0]?.stepIds, ['unassigned'])
  assert.equal(history.other[0]?.usage.reportedTokens, null)
})

test('reader-first history retains a separate writer stage between trial and cold review, including its usage', () => {
  const order = ['research', 'outline', 'draft', 'review_reader', 'reader_revision', 'review_editor', 'central_revision', 'language_review', 'review_publish', 'fact_check'] as const
  const run: RunRecordView = {
    ...stagedRun(), status: 'running', completedAt: null, publicationReady: false, completedStages: 4, totalStages: order.length,
    stages: order.map((id, index) => ({
      id, label: WORKFLOW_STAGE_LABELS[id], detail: WORKFLOW_STAGE_LABELS[id],
      status: index < 4 ? 'completed' : index === 4 ? 'running' : 'pending',
      ...(id === 'reader_revision' ? { metrics: stageMetrics(['reader_revision'], [], { reportedTokens: 4268 }) } : {}),
    })),
  }
  const expected = [...order.slice(0, -1), 'title', 'fact_check']
  for (const stages of [run.stages, run.stages.slice(0, 5)]) {
    const html = renderToStaticMarkup(<RunRecords records={[{ ...run, stages }]} activeRunId={run.id} />)
    assert.deepEqual([...html.matchAll(/data-stage-id="([^"]+)"/gu)].map(match => match[1]).slice(2, -2), expected)
    assert.match(html, /data-stage-id="reader_revision" data-stage-status="running"[^>]*>(?:(?!<\/tr>).)*4,268/u)
  }
})

test('the stage table follows the writing run plan while a late publication review is still pending', () => {
  const order = ['research', 'outline', 'draft', 'review_editor', 'review_reader', 'central_revision', 'language_review', 'review_publish', 'fact_check'] as const
  const run: RunRecordView = {
    ...stagedRun(), status: 'running', completedAt: null, publicationReady: false, completedStages: 5, totalStages: 9,
    stages: order.map((id, index) => ({
      id, label: WORKFLOW_STAGE_LABELS[id],
      status: index < 5 ? 'completed' : index === 5 ? 'running' : 'pending',
      detail: index < 5 ? '已保存' : index === 5 ? '正在处理' : '等待前序阶段',
    })),
  }
  const html = renderToStaticMarkup(<RunRecords records={[run]} activeRunId={run.id} />)
  assert.deepEqual([...html.matchAll(/data-stage-id="([^"]+)"/gu)].map(match => match[1]).slice(2, -2),
    [...order.slice(0, -1), 'title', 'fact_check'])
  assert.match(html, /data-stage-id="review_publish" data-stage-status="pending"/u)
  assert.match(html, /正在处理“集中修订”/u)

  const afterReturn: RunRecordView = {
    ...run,
    stages: run.stages.map(stage => stage.id === 'review_publish'
      ? { ...stage, rework: 'returned', metrics: stageMetrics(['review_publish'], [], { modelRequests: 2, toolCalls: 2 }) }
      : stage.id === 'language_review' ? { ...stage, status: 'running', rework: 'required' } : stage),
  }
  const afterReturnHtml = renderToStaticMarkup(<RunRecords records={[afterReturn]} activeRunId={run.id} />)
  assert.match(afterReturnHtml, /data-stage-id="language_review"[^>]*>(?:(?!<\/tr>).)*重新处理中/u)
  assert.match(afterReturnHtml, /data-stage-id="review_publish"[^>]*>(?:(?!<\/tr>).)*待复审 · 上轮已退回(?:(?!<\/tr>).)*发布编辑陆把关(?:(?!<\/tr>).)*<td>2<\/td><td>2<\/td>/u)
  assert.match(afterReturnHtml, /data-stage-id="fact_check"[^>]*>(?:(?!<\/tr>).)*未开始/u)
})

test('stage inspector only includes its recorded steps and retains the reader perspective', () => {
  const record = stagedRun()
  const html = renderToStaticMarkup(<RunTrace records={[record]} scope={{ stepIds: ['reader'], includeLive: false }} />)
  assert.match(html, /读者三人组 · B · 目标读者.*试读独有输入.*试读独有结果/u)
  assert.doesNotMatch(html, /标题独有输入|核查独有输入|未归属独有输入/u)
})

test('a separate discussion stays available in other usage details', () => {
  const independent: RunRecordView = { ...stagedRun(), id: 'discussion', status: 'running', purpose: 'writing-pack:author-conversation', displayInstruction: '讨论标题',
    stages: [], completedStages: 0, totalStages: 0, diagnostics: { segments: [], trace: [] }, unassignedActivity: stageMetrics(['author'], []), publicationReady: false }
  const live = { runId: 'discussion', requestId: 'r-live', actor: 'author', phase: 'waiting' as const, startedAt: Date.parse(stageTimestamp), lastActivityAt: null }
  const html = renderToStaticMarkup(<RunRecords records={[independent]} activeRunId="discussion" liveActivity={live} />)
  assert.equal((html.match(/<table /g) ?? []).length, 1)
  assert.match(html, /用量明细.*改稿与讨论.*等待模型响应/u)
  assert.doesNotMatch(html, /data-run-id="discussion"/u)
  assert.doesNotMatch(html, /已保存阶段|未归入阶段的操作|步骤账本/u)
  const steps = renderToStaticMarkup(<RunTrace records={[independent]} activeRunId="discussion" liveActivity={live} scope={{ stepIds: [], includeLive: true }} now={live.startedAt + 4000} />)
  assert.match(steps, /写作助手汤大姆.*等待模型响应.*当前活动.*已等待 4 秒/u)
})

test('intake usage is assigned before the pending brief and stays assigned after research starts', () => {
  const intake = (id: string, modelRequests: number, toolCalls: number, reportedTokens: number): RunRecordView => ({
    ...stagedRun(), id, purpose: 'writing-pack:intake', stages: [], publicationReady: false,
    activityTotals: stageMetrics(['intake'], [id], { modelRequests, toolCalls, reportedTokens }),
    diagnostics: { segments: [], trace: [{ ...stagedRun().diagnostics!.trace![0]!, id }] },
  })
  const records = [intake('read-link', 3, 2, 29892), intake('choose-direction', 3, 3, 16697)]
  const conversationIntake = { phase: 'proposal' as const, summary: '第三个方向', proposalVersionId: 'brief-1' }
  const html = renderToStaticMarkup(<RunRecords records={records} taskName="AI时代内容机会" workflowContext={{ conversationIntake }} />)
  assert.match(html, /写作简报待确认.*随后开始研究与证据/u)
  assert.match(html, /data-stage-id="intake"[^>]+data-stage-status="completed"[^>]*>.*?<td>6<\/td><td>5<\/td><td>46,589<\/td>/u)
  assert.match(html, /data-stage-id="brief_confirmation" data-stage-status="waiting"/u)
  assert.match(html, /data-stage-id="research" data-stage-status="pending"/u)
  assert.match(html, /会话累计用量.*46,589/u)
  assert.doesNotMatch(html, /其他用量明细/u)
  const research: RunRecordView = { ...stagedRun(), id: 'research', purpose: 'writing-pack:draft', status: 'running', stopReason: null,
    startedAt: '2026-11-30T08:00:00.000Z', completedAt: null, stages: [
      { id: 'research', label: '研究与证据', status: 'running', detail: '正在处理',
        metrics: stageMetrics(['research'], ['research-request'], { modelRequests: 1, toolCalls: 0, reportedTokens: 10 }) },
    ], unassignedActivity: undefined, diagnostics: { segments: [], trace: [] } }
  const started = taskRunHistory([...records, research], research.id, null, { conversationIntake: { ...conversationIntake, phase: 'confirmed' } })
  assert.deepEqual(started.stages.slice(0, 3).map(x => [x.id, x.status, x.usage.reportedTokens]),
    [['intake', 'completed', 46589], ['brief_confirmation', 'completed', null], ['research', 'running', 10]])
  assert.deepEqual(started.stages[0]!.slices.flatMap(x => x.stepIds), ['read-link', 'choose-direction'])
  assert.equal(started.total.reportedTokens, 46599)
})

test('title confirmation, optional illustration and current manuscript delivery have distinct states', () => {
  const original = stagedRun()
  const waiting: RunRecordView = { ...original, status: 'waiting_user', waitingFor: 'publication_selection', publicationReady: false }
  const pending = taskRunHistory([waiting], null, null)
  assert.equal(pending.stages.find(row => row.id === 'title')?.statusLabel, '候选已保存 · 待选标题')
  assert.equal(pending.stages.find(row => row.id === 'illustration')?.statusLabel, '按需发起')
  const illustration: RunRecordView = {
    ...original, id: 'illustration', purpose: 'writing-pack:author-conversation', stages: [], publicationReady: false,
    activityTotals: stageMetrics(['illustrator'], ['illustration-tool'], { reportedTokens: 25 }),
    diagnostics: { segments: [], trace: [{ ...original.diagnostics!.trace![2]!, id: 'illustration-tool',
      status: 'completed', technicalName: 'propose_illustration_plan' }] },
  }
  const publication = { id: 'export', operationId: 'publication', mode: 'publication' as const, format: 'html' as const,
    state: 'completed' as const, gateStatus: 'passed' as const, relativePath: '稿件.html', manifestRelativePath: null,
    contentHash: 'hash', createdAt: stageTimestamp, completedAt: stageTimestamp, bodyVersionId: 'body-2', factSnapshotId: 'check-1' }
  const context = {
    deliveryWorkspace: { bodyVersionId: 'body-2', projectRevision: 4, gateStatus: 'passed' as const,
      formalExportEnabled: true, exports: [publication], notice: '' },
    factCheckWorkspace: { status: 'passed' as const, assessment: null, invalidations: [], provenance: [], notice: '',
      snapshot: { id: 'check-2', bodyVersionId: 'body-2', bodyHash: 'hash', policyVersion: 'policy',
        titleVersionId: 'title-2', titleHash: 'hash', evidenceVersionId: 'evidence', evidenceHash: 'hash', distributionCopyHash: null } },
  }
  const ready = taskRunHistory([original, illustration], null, null, context)
  assert.equal(ready.stages.find(row => row.id === 'delivery')?.statusLabel, '可正式导出')
  assert.deepEqual(ready.stages.find(row => row.id === 'illustration')?.slices[0]?.stepIds, ['illustration-tool'])
  assert.equal(ready.other.some(row => row.run.id === illustration.id), false)
  const exported = taskRunHistory([original, illustration], null, null, {
    ...context, deliveryWorkspace: { ...context.deliveryWorkspace, exports: [{ ...publication, factSnapshotId: 'check-2' }] },
  })
  assert.equal(exported.stages.find(row => row.id === 'delivery')?.statusLabel, '已导出')
})

test('usage details prioritize the active run, then the latest completion or recorded activity', () => {
  const staged = stagedRun()
  const fullRun: RunRecordView = { ...staged, id: 'main', startedAt: '2026-11-30T03:00:00Z', completedAt: '2026-11-30T07:50:12Z' }
  const checkpoint: RunRecordView = { ...staged, id: 'checkpoint', startedAt: '2026-11-30T06:00:00Z', completedAt: '2026-11-30T06:05:00Z' }
  const unfinished: RunRecordView = { ...staged, id: 'ongoing', status: 'running', startedAt: '2026-11-30T02:00:00Z', completedAt: null }
  const resumed: RunRecordView = { ...staged, id: 'resumed', status: 'paused', startedAt: '2026-11-30T01:00:00Z', completedAt: null,
    diagnostics: { segments: [{ id: 'resumed-segment', label: '执行段 2 · 恢复后', startedAt: '2026-11-30T07:20:00Z', modelRequests: [], toolGroups: [], decisions: [] }] } }
  const history = taskRunHistory([resumed, unfinished, fullRun, checkpoint], 'ongoing', null)
  assert.deepEqual(history.other.map(record => record.run.id), ['ongoing', 'main', 'resumed', 'checkpoint'])
})

test('retries, title selection and author confirmation stay with their stages; a newer failed check controls delivery', () => {
  const original = { ...stagedRun(), completedAt: '2026-11-30T03:08:00.000Z' }
  const checkDate = '2026-11-30T03:12:00.000Z'
  const retry: RunRecordView = {
    ...original, id: 'fact-retry', purpose: 'writing-pack:fact-check', startedAt: checkDate, completedAt: checkDate, status: 'failed', publicationReady: false,
    stages: [{ id: 'fact_check', label: '事实核查', status: 'failed', detail: '核查问题待处理', metrics: stageMetrics(['fact_check'], ['fact-retry-step'], { reportedTokens: 450 }) }],
    unassignedActivity: stageMetrics(['unknown'], [], { activeDurationMs: null, modelRequests: 0 }),
    diagnostics: { segments: [], trace: [{ ...original.diagnostics!.trace![2]!, id: 'fact-retry-step', occurredAt: checkDate }] },
  }
  const confirmation: RunRecordView = {
    ...original, id: 'author-confirmation', purpose: 'writing-pack:author-conversation', stageAction: { stage: 'outline', label: '作者已确认提纲' },
    stages: [], diagnostics: { segments: [], trace: [] }, activityTotals: stageMetrics(['author'], [], { modelRequests: 0 }),
  }
  const title: RunRecordView = {
    ...confirmation, id: 'title-selection', completedAt: '2026-11-30T03:06:00.000Z',
    stageAction: { stage: 'title', label: '作者选定标题「实测标题」', occurredAt: '2026-11-30T03:04:00.000Z' },
    activityTotals: stageMetrics(['author'], ['author-title'], { reportedTokens: 220 }),
    diagnostics: { segments: [], trace: [{ ...original.diagnostics!.trace![1]!, id: 'author-title' }] },
  }
  const records = [original, confirmation, title, retry]
  const history = taskRunHistory(records, null, null)
  const fact = history.stages.find(stage => stage.id === 'fact_check')!
  assert.equal(fact.status, 'failed')
  assert.equal(history.current?.id, retry.id)
  assert.deepEqual([fact.usage.activeDurationMs, fact.usage.modelRequests, fact.usage.reportedTokens], [18000, 2, 450])
  assert.deepEqual(fact.slices.map(slice => [slice.run.id, slice.stepIds]), [[original.id, ['fact']], [retry.id, ['fact-retry-step']]])
  const titleStage = history.stages.find(stage => stage.id === 'title')!
  assert.deepEqual(titleStage.notes.map(note => note.label), ['标题策划 · 已保存', '作者选定标题「实测标题」'])
  assert.deepEqual(titleStage.notes.map(note => note.occurredAt), [stageTimestamp, '2026-11-30T03:04:00.000Z'])
  assert.deepEqual(new Set(titleStage.slices.flatMap(slice => slice.stepIds)), new Set(['title', 'author-title']))
  assert.equal(titleStage.usage.reportedTokens, 220)
  assert.equal(history.stages.find(stage => stage.id === 'language_review')?.usage.reportedTokens, null)
  assert.equal(history.stages.find(stage => stage.id === 'outline')?.notes[0]?.label, '作者已确认提纲')
  assert.ok(history.other.every(record => record.run.id !== confirmation.id && record.run.id !== title.id))
  const html = renderToStaticMarkup(<RunRecords records={records} />)
  assert.equal(html.match(/<table /gu)?.length, 1)
  assert.match(html, /data-stage-id="fact_check" data-stage-status="failed"/u)
  assert.doesNotMatch(html, /可正式导出/u)
})

test('a stage trace matches the original run and step identity when run-local IDs repeat', () => {
  const original = stagedRun()
  const other: RunRecordView = {
    ...original, id: 'other', diagnostics: { segments: [], trace: [{ ...original.diagnostics!.trace![0]!, inputPreview: '其他 run 的专属输入' }] },
  }
  const html = renderToStaticMarkup(<RunTrace records={[original, other]} scope={{ stepIdsByRun: new Map([[original.id, ['reader']]]), liveRunId: null }} />)
  assert.match(html, /试读独有输入/u)
  assert.doesNotMatch(html, /其他 run 的专属输入/u)
})

test('the current writing attempt owns stage states while earlier attempts keep costs and history', () => {
  const original = stagedRun()
  const first: RunRecordView = {
    ...original, id: 'first', purpose: 'writing-pack:draft', status: 'cancelled', stopReason: 'user_stop', displayInstruction: '继续', publicationReady: false,
    stages: [{ id: 'research', label: '研究与证据', detail: '已停止', status: 'failed', metrics: stageMetrics(['research'], ['first-research']) }, ...original.stages],
  }
  const secondTime = '2026-11-30T04:03:00.000Z'
  const second: RunRecordView = {
    ...first, id: 'second', startedAt: secondTime, completedAt: secondTime, status: 'completed', stopReason: null, publicationReady: true,
    stages: [
      { id: 'research', label: '研究与证据', detail: '已保存', status: 'completed', metrics: stageMetrics(['research'], ['second-research']) },
      { id: 'review_reader', label: '模拟读者', detail: '未执行', status: 'pending' },
      { id: 'fact_check', label: '事实核查', detail: '等待前序阶段', status: 'pending' },
    ],
  }
  const history = taskRunHistory([first, second], null, null)
  const research = history.stages.find(stage => stage.id === 'research')!
  assert.deepEqual(research.attempts.map(attempt => [attempt.runId, attempt.status, attempt.start]), [
    ['first', 'failed', stageTimestamp], ['second', 'completed', secondTime],
  ])
  assert.equal(research.usage.modelRequests, 2)
  assert.equal(history.stages.find(stage => stage.id === 'fact_check')?.status, 'pending')
  const html = renderToStaticMarkup(<RunRecords records={[first, second]} taskName="企业项目记录" />)
  assert.match(html, /<h3>企业项目记录<\/h3>/u)
  assert.match(html, /写作全流程/u)
  assert.match(html, /data-stage-id="review_reader" data-stage-status="skipped"/u)
  assert.doesNotMatch(html, /<h3>继续|全部 [0-9]+ 个阶段已保存/u)
})
