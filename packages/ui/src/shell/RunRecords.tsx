import React, { useEffect, useId, useState } from 'react'
import type { BridgeSnapshot, RunRecordView } from '../../../client-bridge/src/protocol.ts'
import type { DesktopHostConfiguration } from '../../../client-bridge/src/desktop-bridge.ts'
import type { NextPromptOutcome, NextPromptRecord } from '../../../client-bridge/src/model-groups.ts'
import { nextPromptSettled } from './useNextPrompt.ts'
import { RunDiagnostics } from './RunDiagnostics.tsx'
import { liveTraceLabel, RunTrace, traceActorName, traceDuration, type RunTraceProps } from './RunTrace.tsx'
import { runDisplayStatus, runProgressSummary, runStopReasonLabel } from './run-records.ts'
import { taskRunHistory, type ActivityUsage, type RunDetailsSlice, type TaskWorkflowContext } from './workflow-run-history.ts'

type RunRecordProps = Pick<RunTraceProps, 'activeRunId' | 'liveActivity' | 'loadDetail' | 'analyzeFailure' | 'openFailureSettings'
  | 'verifyModel' | 'continueFromConversation' | 'openSavedReply' | 'recoveryRunId'>
type TaskHistory = ReturnType<typeof taskRunHistory>
type StageRow = TaskHistory['stages'][number]
type OtherRun = TaskHistory['other'][number]

const STAGE_STATUS: Readonly<Record<StageRow['status'], string>> = {
  pending: '未开始', running: '进行中', completed: '已保存', failed: '已停止', waiting: '待你确认',
}

function stageStatus(id: StageRow['id'], { status, rework }: Pick<StageRow, 'status' | 'rework'>): string {
  if (rework && status === 'pending') {
    const label = id.startsWith('review_') || id === 'language_review' ? '待复审' : '待重新处理'
    return rework === 'returned' ? `${label} · 上轮已退回` : label
  }
  if (rework && status === 'running') return '重新处理中'
  return STAGE_STATUS[status]
}

function runKind(run: RunRecordView): string {
  switch (run.purpose) {
    case 'writing-pack:intake': return '需求交流'
    case 'writing-pack:author-conversation': return '改稿与讨论'
    case 'writing-pack:fact-check': return '专项事实核查'
    default: return run.stages.length > 0 ? '写作流程' : '专项处理'
  }
}

function instruction(run: RunRecordView): string {
  if (run.displayInstruction.startsWith('按刚才确认的方向继续：')) return '按已确认的写作方向继续'
  return run.displayInstruction || runKind(run)
}

function displayTime(value: string): string {
  const date = new Date(value)
  return Number.isNaN(date.valueOf()) ? '时间未记录' : date.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })
}

function count(value: number | null): string {
  return value === null ? '—' : value.toLocaleString('zh-CN')
}

function ReportedTokens({ usage }: { usage: ActivityUsage }) {
  return <>{usage.reportedTokens === null && usage.missingTokenRequests > 0 ? '未报告' : count(usage.reportedTokens)}
    {usage.missingTokenRequests > 0 && <small className="run-stage-missing">缺报 {usage.missingTokenRequests} 次</small>}
  </>
}

function UsageSummary({ usage }: { usage: ActivityUsage }) {
  return <span className="run-usage-metrics">
    <span>用时 {usage.activeDurationMs === null ? '—' : traceDuration(usage.activeDurationMs)}</span>
    <span>模型 {count(usage.modelRequests)} 次</span>
    <span>工具 {count(usage.toolCalls)} 次</span>
    <span>已报告 Token <ReportedTokens usage={usage} /></span>
  </span>
}

function LegacyActivity({ run }: { run: RunRecordView }) {
  if (run.diagnostics?.segments.length) return <RunDiagnostics diagnostics={run.diagnostics} />
  if (!run.activity?.length) return null
  return <ol className="run-stage-legacy">{run.activity.map(item => <li key={item.id}>
    {item.kind === 'tool' ? <><strong>{item.label}</strong> · {item.detail}</> : <><strong>{traceActorName(item.actorLabel) ?? (item.role === 'user' ? '你' : '参与角色未记录')}</strong><p>{item.body}</p></>}
  </li>)}</ol>
}

function RecordedSteps({ slices, traceProps }: { slices: readonly RunDetailsSlice[]; traceProps: RunRecordProps }) {
  const traced = slices.filter(slice => slice.stepIds.length > 0 || slice.live)
  return <>
    {traced.length > 0 && <RunTrace {...traceProps} records={traced.map(slice => slice.run)} scope={{
      stepIdsByRun: new Map(traced.map(slice => [slice.run.id, slice.stepIds])),
      liveRunId: traced.find(slice => slice.live)?.run.id ?? null,
    }} />}
    {slices.filter(slice => slice.legacy).map(slice => <LegacyActivity key={slice.run.id} run={slice.run} />)}
  </>
}

function WritingStageRow({ row, expanded, toggle, traceProps }: { row: StageRow; expanded: boolean; toggle: () => void; traceProps: RunRecordProps }) {
  const panelId = useId()
  const skipped = row.detail === '未执行' && !row.current
  const status = skipped ? '未执行' : row.statusLabel ?? stageStatus(row.id, row)
  const duration = row.usage.activeDurationMs === null ? '—' : traceDuration(row.usage.activeDurationMs)
  return <>
    <tr className="run-stage" data-stage-id={row.id} data-stage-status={skipped ? 'skipped' : row.status}>
      <th scope="row">
        <button type="button" className="run-stage-toggle" aria-expanded={expanded} aria-controls={panelId} onClick={toggle}>
          <span aria-hidden="true">{expanded ? '▾' : '▸'}</span>{row.label}
        </button>
        <span className="run-stage-state">{status}</span>
        {row.current && <span className="run-stage-live">{liveTraceLabel(row.current)}</span>}
      </th>
      <td className="run-stage-roles">{row.roles.join('、') || '—'}</td>
      <td>{duration}</td>
      <td>{count(row.usage.modelRequests)}</td>
      <td>{count(row.usage.toolCalls)}</td>
      <td><ReportedTokens usage={row.usage} /></td>
    </tr>
    <tr id={panelId} hidden={!expanded} className="run-stage-detail-row"><td colSpan={6}>
      {expanded && <div className="run-stage-content">
        <p className="run-stage-note">{row.action}。{row.detail && row.detail !== status ? ` ${row.detail}` : ''}</p>
        {row.attempts.length > 1 && <ol className="run-stage-notes" aria-label="阶段执行记录">{row.attempts.map(attempt => {
          const label = stageStatus(row.id, attempt)
          return <li key={attempt.runId}><time dateTime={attempt.start}>{displayTime(attempt.start)}</time>
            <span>{label}{attempt.detail !== label ? ` · ${attempt.detail}` : ''}</span></li>
        })}</ol>}
        {row.notes.length > 0 && <ul className="run-stage-notes">{row.notes.map(note => <li key={note.id}>
          <span>{note.label}</span>{note.occurredAt && <time dateTime={note.occurredAt}>{displayTime(note.occurredAt)}</time>}
        </li>)}</ul>}
        <RecordedSteps slices={row.slices} traceProps={traceProps} />
      </div>}
    </td></tr>
  </>
}

function OtherRecord({ record, traceProps }: { record: OtherRun; traceProps: RunRecordProps }) {
  const [expanded, setExpanded] = useState(false)
  const panelId = useId()
  const { run } = record
  const inspectable = record.stepIds.length > 0 || record.live || record.legacy
  return <article className="run-record-other" data-run-id={run.id}>
    <div className="run-record-other-heading">
      <div><strong>{record.independent ? runKind(run) : '未归入阶段的操作'}</strong><span>{instruction(run)}</span></div>
      <time dateTime={run.startedAt} title="开始时间">{displayTime(run.startedAt)}</time>
    </div>
    {record.independent && <p className="run-record-other-status"><span className="run-record-status" data-run-status={run.status}>{runDisplayStatus(run)}</span>{runProgressSummary(run)}</p>}
    <UsageSummary usage={record.usage} />
    {record.roles.length > 0 && <p className="run-stage-roles">{record.roles.join('、')}</p>}
    {record.live && <p className="run-stage-live">{liveTraceLabel(record.live)}</p>}
    {inspectable && <button type="button" className="run-stage-toggle" aria-controls={panelId} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      <span aria-hidden="true">{expanded ? '▾' : '▸'}</span>{expanded ? '收起' : '查看'}执行步骤
    </button>}
    <div id={panelId} hidden={!expanded} className="run-stage-content">{expanded && <RecordedSteps slices={[record]} traceProps={traceProps} />}</div>
  </article>
}

function AggregateUsage({ history, traceProps }: { history: TaskHistory; traceProps: RunRecordProps }) {
  const [expanded, setExpanded] = useState(false)
  const panelId = useId()
  const currentOther = history.other.find(record => record.live)
  return <section className="run-usage" aria-label="会话累计用量">
    <div className="run-usage-heading">
      <strong>会话累计用量</strong><UsageSummary usage={history.total} />
      {history.other.length > 0 && <button type="button" className="run-stage-toggle" aria-controls={panelId} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        <span aria-hidden="true">{expanded ? '▾' : '▸'}</span>其他用量明细
      </button>}
    </div>
    {currentOther?.live && <p className="run-stage-live">{runKind(currentOther.run)} · {liveTraceLabel(currentOther.live)}</p>}
    <div id={panelId} hidden={!expanded} className="run-record-other-list">
      {expanded && history.other.map(record => <OtherRecord key={record.run.id} record={record} traceProps={traceProps} />)}
    </div>
  </section>
}

const predictionStatus: Record<NextPromptOutcome, string> = {
  suggested: '已生成建议', empty: '模型主动留空', filtered: '建议未通过显示检查', invalid: '模型回复格式不符合要求',
  truncated: '达到输出上限，回复被截断', timeout: '等待回复超时', cancelled: '已取消预测',
  failed: '预测请求失败', unavailable: '预测模型不可用', skipped: '本轮无需预测',
}

function PredictionHistory({ projectId, sessionId, load }: {
  projectId: string; sessionId: string; load: NonNullable<DesktopHostConfiguration['nextPromptHistory']>
}) {
  const [records, setRecords] = useState<readonly NextPromptRecord[]>([])
  useEffect(() => {
    let revision = 0
    const refresh = () => {
      const request = ++revision
      void load(projectId, sessionId).then(rows => {
        if (request === revision) setRecords(rows)
      }).catch(() => { /* Optional diagnostics never block writing history. */ })
    }
    window.addEventListener(nextPromptSettled, refresh)
    refresh()
    return () => { revision++; window.removeEventListener(nextPromptSettled, refresh) }
  }, [projectId, sessionId, load])

  const latest = records[0]
  if (!latest) return null
  return <details className="run-usage run-predictions">
    <summary><strong>全知之眼 · 指令预测</strong>最近一次 · {latest.stage} · {predictionStatus[latest.outcome]}</summary>
    <p>按时间从新到旧排列。预测用量单列，不计入上方写作用量。这里只记录结果和用量，不保存建议原文。</p>
    {records.map(({ startedAt, elapsedMs, stage, model, outcome, attempts }, index) => <article className="run-record-other" key={startedAt + index}>
      <div className="run-record-other-heading">
        <div><strong>{stage}</strong>{predictionStatus[outcome]}</div>
        <time dateTime={startedAt}>{displayTime(startedAt)}</time>
      </div>
      <div className="run-usage-metrics">
        {model && <span>{model}</span>}<span>用时 {traceDuration(elapsedMs)}</span>
        {attempts.length === 2 && <span>首次截断，已精简上下文重试 1 次</span>}
      </div>
      {attempts.map(({ outputTokens, totalTokens }, i) => <div className="run-usage-metrics" key={i}>
        {attempts.length > 1 && <span>{i ? '重试' : '首次'}</span>}
        <span>{totalTokens === null ? '未报告总用量' : '合计 ' + count(totalTokens) + ' Token'}</span>
        {outputTokens !== null && <span>输出 {count(outputTokens)} Token</span>}
      </div>)}
    </article>)}
  </details>
}

export function RunRecords({ records, taskName, workflowContext, loadPredictions, ...traceProps }: RunRecordProps & Pick<RunTraceProps, 'records'> & {
  taskName?: string | undefined
  workflowContext?: Partial<TaskWorkflowContext & Pick<BridgeSnapshot, 'selectedProjectId' | 'selectedSessionId'>>
  loadPredictions?: DesktopHostConfiguration['nextPromptHistory']
}) {
  const [expandedStage, setExpandedStage] = useState<string | null>(null)
  if (records.length === 0 && !workflowContext?.brief) return <div className="run-records-empty"><strong>还没有运行记录</strong><span>提交写作指令后，这里会显示各环节的进度、用量和结果。</span></div>
  const history = taskRunHistory(records, traceProps.activeRunId ?? null, traceProps.liveActivity ?? null, workflowContext)
  const { current, title, stages } = history
  const preparationStatus = history.awaitingBrief ? '写作简报待确认' : history.briefConfirmed ? '写作简报已确认'
    : history.intakeStatus === 'running' ? '正在整理需求' : '需求交流'
  const progress = current ? runProgressSummary(current, { includeStageCounts: false })
    : history.awaitingBrief ? '回到「对话」确认方向，随后开始研究与证据'
      : history.briefConfirmed ? '等待启动研究与证据' : null
  const explainedWait = current?.status === 'waiting_user' && (current.waitingFor === 'publication_selection' || current.stopReason === 'CO_CREATION_CHECKPOINT' || current.stopReason === 'WRITING_INPUT_REQUIRED')
  const stop = current?.stopReason && current.status !== 'completed' && !explainedWait ? runStopReasonLabel(current.stopReason) : null
  return <div className="run-records"><h2>运行记录</h2>
    <section className="run-record">
      {title && <header className="run-record-heading">
        <h3>{taskName?.trim() || runKind(title)}</h3><time dateTime={title.startedAt} title="开始时间">{displayTime(title.startedAt)}</time>
      </header>}
      <div className="run-record-progress">
        <div><span className="run-record-status" data-run-status={current?.status}>{current ? runDisplayStatus(current) : preparationStatus}</span>{progress && <strong>{progress}</strong>}</div>
        <span>写作全流程</span>
      </div>
      {stop && stop !== progress && <p className="run-record-stop">{stop}</p>}
      <table className="run-stage-table" aria-label="写作全流程">
        <colgroup><col className="run-stage-column" /><col className="run-role-column" /><col className="run-time-column" /><col className="run-count-column" /><col className="run-count-column" /><col className="run-token-column" /></colgroup>
        <thead><tr><th scope="col">阶段</th><th scope="col">角色</th><th scope="col">用时</th><th scope="col">模型</th><th scope="col">工具</th><th scope="col">已报告 Token</th></tr></thead>
        <tbody>{stages.map(row => <WritingStageRow key={row.id} row={row} traceProps={traceProps} expanded={expandedStage === row.id}
          toggle={() => setExpandedStage(previous => previous === row.id ? null : row.id)} />)}</tbody>
      </table>
      <AggregateUsage history={history} traceProps={traceProps} />
      {loadPredictions && workflowContext?.selectedProjectId && workflowContext.selectedSessionId &&
        <PredictionHistory projectId={workflowContext.selectedProjectId} sessionId={workflowContext.selectedSessionId} load={loadPredictions} />}
    </section>
  </div>
}
