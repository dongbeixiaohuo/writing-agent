import React, { useId, useState } from 'react'
import type { RunActivityMetrics, RunDiagnosticTraceStep, RunRecordView, WorkflowStageView } from '../../../client-bridge/src/protocol.ts'
import { recordedActorStage } from '../../../client-bridge/src/stage-timing.ts'
import { CheckIcon, ToolIcon } from './Icons.tsx'
import { stageRoleCopy } from './interaction.ts'
import { RunDiagnostics } from './RunDiagnostics.tsx'
import { liveTraceLabel, matchingLiveTraceStep, RunTrace, traceActorName, traceDuration, type RunTraceProps } from './RunTrace.tsx'
import { runDisplayStatus, runProgressSummary, runSavedStageLabel, runStopReasonLabel } from './run-records.ts'

type RunRecordProps = Pick<RunTraceProps, 'activeRunId' | 'liveActivity' | 'loadDetail' | 'analyzeFailure' | 'openFailureSettings'>
type LiveActivity = NonNullable<RunTraceProps['liveActivity']>

interface StageRow {
  id: string
  label: string
  detail?: string
  action?: string
  status: WorkflowStageView['status']
  durationMs: number | null
  metrics: RunActivityMetrics | undefined
  traceStepIds: readonly string[]
  legacy?: boolean
}

function runKind(run: RunRecordView): string {
  if (run.purpose === 'writing-pack:intake') return '需求交流'
  if (run.purpose === 'writing-pack:author-conversation') return '改稿与讨论'
  if (run.purpose === 'writing-pack:fact-check') return '专项事实核查'
  if (run.totalStages > 1) return `写作流程 · ${run.totalStages} 个阶段`
  return '专项处理'
}

function standaloneStatus(run: RunRecordView): StageRow['status'] {
  switch (run.status) {
    case 'running': return 'running'
    case 'queued': return 'pending'
    case 'completed': return 'completed'
    default: return 'failed'
  }
}

function unassignedStatus(run: RunRecordView, steps: readonly RunDiagnosticTraceStep[], live: boolean): StageRow['status'] {
  const latest = steps.at(-1)
  if (live || (run.status === 'running' && latest?.status === 'pending')) return 'running'
  if (!latest) return 'pending'
  return latest.status === 'completed' ? 'completed' : 'failed'
}

function stageRows(run: RunRecordView, live: LiveActivity | null) {
  const trace = run.diagnostics?.trace ?? []
  const rows: StageRow[] = run.stages.map(stage => ({
    id: stage.id, label: stage.label, status: stage.status, detail: stage.detail,
    action: stageRoleCopy(stage.id).action,
    metrics: stage.metrics, durationMs: stage.activeDurationMs ?? stage.metrics?.activeDurationMs ?? null, traceStepIds: stage.metrics?.traceStepIds ?? [],
  }))
  const activeTrace = live && (matchingLiveTraceStep(trace, live) ?? trace.findLast(step => step.kind === 'model' && step.requestId === live.requestId))
  const activeStage = activeTrace
    ? rows.find(row => row.traceStepIds.includes(activeTrace.id))
    : rows.find(row => row.id === recordedActorStage(live?.actor))
  const needsLiveRow = live !== null && !activeStage
  const legacy = trace.length === 0 && ((run.diagnostics?.segments.length ?? 0) > 0 || (run.activity?.length ?? 0) > 0)
  const assigned = new Set(rows.flatMap(row => row.traceStepIds))
  const unassigned = trace.filter(step => !assigned.has(step.id))
  const otherId = rows.length === 0 ? 'standalone' : 'unassigned'
  if (rows.length === 0 || unassigned.length > 0 || run.unassignedActivity || needsLiveRow || legacy) {
    const standalone = rows.length === 0
    const metrics = standalone ? run.activityTotals ?? run.unassignedActivity : run.unassignedActivity
    rows.push({ id: otherId, label: standalone ? runKind(run) : '未归入阶段的操作',
      status: standalone ? standaloneStatus(run) : unassignedStatus(run, unassigned, needsLiveRow),
      metrics, traceStepIds: unassigned.map(step => step.id), legacy, durationMs: metrics?.activeDurationMs ?? null,
    })
  }
  return { rows, liveRowId: activeStage ? activeStage.id : needsLiveRow ? otherId : null }
}

const STAGE_STATUS: Readonly<Record<StageRow['status'], string>> = {
  pending: '未开始', running: '进行中', completed: '已完成', failed: '已停止',
}

function StageMetrics({ row, live }: { row: StageRow; live: LiveActivity | null }) {
  const { metrics, durationMs } = row
  const roles = [...new Set([...(metrics?.roles ?? []), ...(live ? [live.actor] : [])].map(role => traceActorName(role) ?? '未记录角色'))]
  const usage = metrics?.reportedTokens
  const missing = metrics?.missingTokenRequests ?? 0
  const usageText = usage != null ? usage.toLocaleString('zh-CN') : missing > 0 ? '未报告' : '—'
  return <>
    <p className="run-stage-roles">{roles.join('、') || (row.status === 'pending' ? '尚无参与记录' : '参与角色未记录')} · {row.detail ?? STAGE_STATUS[row.status]}</p>
    <div className="run-stage-metrics">
      <span>用时 {durationMs === null ? '未记录' : traceDuration(durationMs)}</span>
      <span>模型 {metrics === undefined ? '未记录' : `${metrics.modelRequests} 次`}</span>
      <span>工具 {metrics === undefined ? '未记录' : `${metrics.toolCalls} 次`}</span>
      <span>已报告 Token {usageText}</span>
      {missing > 0 && <span className="run-stage-missing">缺报 {missing} 次</span>}
    </div>
  </>
}

function LegacyActivity({ run }: { run: RunRecordView }) {
  if (run.diagnostics?.segments.length) return <RunDiagnostics diagnostics={run.diagnostics} />
  if (!run.activity?.length) return null
  return <ol className="run-stage-legacy">{run.activity.map(item => <li key={item.id}>
    {item.kind === 'tool' ? <><strong>{item.label}</strong> · {item.detail}</> : <><strong>{traceActorName(item.actorLabel) ?? (item.role === 'user' ? '你' : '参与角色未记录')}</strong><p>{item.body}</p></>}
  </li>)}</ol>
}

function RunStageRow({ row, run, live, expanded, toggle, traceProps }: {
  row: StageRow; run: RunRecordView; live: LiveActivity | null; expanded: boolean; toggle: () => void; traceProps: RunRecordProps
}) {
  const panelId = useId()
  const inspectable = row.traceStepIds.length > 0 || live !== null || row.legacy === true
  return <li className="run-stage" data-stage-id={row.id} data-stage-status={row.status}>
    <div className="run-stage-summary">
      <span className="run-stage-icon">{row.status === 'completed' ? <CheckIcon /> : <ToolIcon />}</span>
      <div>
        <h4>{row.label}</h4>
        <StageMetrics row={row} live={live} />
        {live && <p className="run-stage-live">{liveTraceLabel(live)}</p>}
        {row.action && <p className="run-stage-action">{row.action}</p>}
        {inspectable && <button type="button" className="run-stage-toggle" aria-expanded={expanded} aria-controls={panelId} onClick={toggle}>
          {expanded ? '收起' : '查看'}执行步骤<span className="run-trace-visually-hidden"> · {row.label}</span>
        </button>}
      </div>
    </div>
    <div id={panelId} hidden={!expanded || !inspectable} className="run-stage-content">
      {expanded && inspectable && <>
        {(row.traceStepIds.length > 0 || live !== null) && <RunTrace {...traceProps} records={[run]} scope={{ stepIds: row.traceStepIds, includeLive: live !== null }} />}
        {row.legacy && <LegacyActivity run={run} />}
      </>}
    </div>
  </li>
}

function RunRecord({ run, traceProps }: { run: RunRecordView; traceProps: RunRecordProps }) {
  const [expandedStage, setExpandedStage] = useState<string | null>(null)
  const live = traceProps.activeRunId === run.id && traceProps.liveActivity?.runId === run.id ? traceProps.liveActivity : null
  const { rows, liveRowId } = stageRows(run, live)
  const progress = runProgressSummary(run)
  const stop = run.stopReason !== null && run.status !== 'completed' && run.waitingFor !== 'publication_selection' ? runStopReasonLabel(run.stopReason) : null
  const startedAt = new Date(run.startedAt)
  const date = Number.isNaN(startedAt.valueOf()) ? '时间未记录' : startedAt.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })
  return <article className="run-record" data-run-id={run.id}>
    <header className="run-record-heading">
      <div><span>{runKind(run)}</span><h3>{run.displayInstruction.startsWith('按刚才确认的方向继续：') ? '按已确认的写作方向继续' : run.displayInstruction || runKind(run)}</h3></div>
      <time dateTime={run.startedAt} title="开始时间">{date}</time>
    </header>
    <div className="run-record-progress">
      <div><span className="run-record-status" data-run-status={run.status}>{runDisplayStatus(run)}</span><strong>{progress}</strong></div>
      {run.totalStages > 0 && <span>{runSavedStageLabel(run)}</span>}
    </div>
    {run.totalStages > 0 && <progress className="run-record-track" aria-label="阶段保存进度" value={run.completedStages} max={run.totalStages} />}
    {stop && stop !== progress && <p className="run-record-stop">{stop}</p>}
    <ol className="run-stage-list" aria-label="运行阶段">{rows.map(row => <RunStageRow key={row.id} row={row} run={run} traceProps={traceProps}
      live={row.id === liveRowId ? live : null} expanded={expandedStage === row.id} toggle={() => setExpandedStage(previous => previous === row.id ? null : row.id)} />)}</ol>
  </article>
}

function runSortTime(run: RunRecordView): number {
  const completion = Date.parse(run.completedAt ?? '')
  if (Number.isFinite(completion)) return completion
  let latest = Date.parse(run.startedAt)
  const include = (value: string | null) => {
    const timestamp = Date.parse(value ?? '')
    if (Number.isFinite(timestamp) && (!Number.isFinite(latest) || timestamp > latest)) latest = timestamp
  }
  for (const segment of run.diagnostics?.segments ?? []) include(segment.startedAt)
  for (const step of run.diagnostics?.trace ?? []) {
    include(step.occurredAt)
    include(step.completedAt)
  }
  for (const event of run.activity ?? []) if (event.kind === 'message') include(event.createdAt)
  return Number.isFinite(latest) ? latest : 0
}

export function RunRecords({ records, ...traceProps }: RunRecordProps & Pick<RunTraceProps, 'records'>) {
  if (records.length === 0) return <div className="run-records-empty"><strong>还没有运行记录</strong><span>提交写作指令后，这里会显示每个阶段的进度、用量和结果。</span></div>
  const orderedRuns = [...records].reverse().map(run => ({ run, time: runSortTime(run), active: run.id === traceProps.activeRunId }))
    .sort((left, right) => Number(right.active) - Number(left.active) || right.time - left.time)
  return <div className="run-records"><h2>运行记录</h2>
    {orderedRuns.map(({ run }) => <RunRecord key={run.id} run={run} traceProps={traceProps} />)}
  </div>
}
