import type { BridgeSnapshot, RunDiagnosticTraceStep, RunRecordView, WorkflowStageView, WritingWorkflowStageId } from '../../../client-bridge/src/protocol.ts'
import { WORKFLOW_STAGE_LABELS } from '../../../client-bridge/src/protocol.ts'
import { recordedActorStage } from '../../../client-bridge/src/stage-timing.ts'
import { recordedActorLabel } from '../../../client-bridge/src/tool-presentation.js'
import { matchingLiveTraceStep, traceActorName } from './RunTrace.tsx'
import { stageRoleCopy } from './interaction.ts'

export type LiveRunActivity = NonNullable<BridgeSnapshot['liveActivity']>
export type TaskWorkflowContext = Pick<BridgeSnapshot, 'brief' | 'conversationIntake' | 'deliveryWorkspace' | 'factCheckWorkspace'>

const EDITOR_FIRST = (Object.keys(WORKFLOW_STAGE_LABELS) as WritingWorkflowStageId[]).filter(id => id !== 'reader_revision')
const READER_FIRST = EDITOR_FIRST.flatMap<WritingWorkflowStageId>(id =>
  id === 'review_editor' ? ['review_reader', 'reader_revision', 'review_editor'] : id === 'review_reader' ? [] : [id])

export interface ActivityUsage {
  activeDurationMs: number | null
  modelRequests: number | null
  toolCalls: number | null
  reportedTokens: number | null
  missingTokenRequests: number
  roles: readonly string[]
}

export interface RunDetailsSlice {
  run: RunRecordView
  stepIds: readonly string[]
  live: LiveRunActivity | null
  legacy?: boolean
}

interface StageNote {
  id: string
  label: string
  occurredAt: string | null
  orderTime: number
}

interface TaskStageRow {
  id: WorkflowStageView['id'] | 'intake' | 'brief_confirmation' | 'illustration' | 'delivery'
  label: string
  status: WorkflowStageView['status'] | 'waiting'
  statusLabel?: string
  action: string
  detail?: string | undefined
  rework?: WorkflowStageView['rework']
  usage: ActivityUsage
  roles: readonly string[]
  current: LiveRunActivity | null
  slices: readonly RunDetailsSlice[]
  notes: readonly StageNote[]
  attempts: readonly { runId: string; status: WorkflowStageView['status']; detail: string; rework?: WorkflowStageView['rework']; start: string }[]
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

function isWorkflowRun(run: RunRecordView): boolean {
  if (run.stageAction || run.purpose === 'writing-pack:intake' || run.purpose === 'writing-pack:author-conversation') return false
  return run.purpose === 'writing-pack:draft' || run.purpose === 'writing-pack:fact-check' || run.stages.length > 0
}

function isFactCheckRun(run: RunRecordView): boolean {
  return run.purpose === 'writing-pack:fact-check' || run.displayInstruction === '重新核查当前稿件'
}

function mergeUsage(values: readonly ActivityUsage[]): ActivityUsage {
  const total = (key: 'activeDurationMs' | 'modelRequests' | 'toolCalls' | 'reportedTokens') =>
    values.reduce<number | null>((sum, value) => value[key] === null ? sum : (sum ?? 0) + value[key], null)
  return {
    roles: [...new Set(values.flatMap(value => value.roles))],
    activeDurationMs: total('activeDurationMs'),
    modelRequests: total('modelRequests'),
    toolCalls: total('toolCalls'),
    reportedTokens: total('reportedTokens'),
    missingTokenRequests: values.reduce((sum, value) => sum + value.missingTokenRequests, 0),
  }
}

function stageUsage(stage: WorkflowStageView): ActivityUsage {
  if (!stage.metrics) return { ...mergeUsage([]), activeDurationMs: stage.activeDurationMs ?? null }
  return { ...stage.metrics, activeDurationMs: stage.activeDurationMs ?? stage.metrics.activeDurationMs }
}

function totalUsage(run: RunRecordView): ActivityUsage {
  if (run.activityTotals) return run.activityTotals
  if (run.stages.some(stage => stage.metrics) || run.unassignedActivity) {
    return mergeUsage([...run.stages.map(stageUsage), ...(run.unassignedActivity ? [run.unassignedActivity] : [])])
  }
  return { ...mergeUsage(run.stages.map(stageUsage)), modelRequests: run.modelRequests, toolCalls: run.toolCalls, reportedTokens: run.totalTokens }
}

function runRoles(usage: ActivityUsage, live: LiveRunActivity | null): string[] {
  return [...new Set([...usage.roles, ...(live ? [live.actor] : [])].map(role => traceActorName(role) ?? '未记录角色'))]
}

function describeRun(run: RunRecordView, live: LiveRunActivity | null) {
  const trace = run.diagnostics?.trace ?? []
  const legacy = trace.length === 0 && ((run.diagnostics?.segments.length ?? 0) > 0 || (run.activity?.length ?? 0) > 0)
  const total = totalUsage(run)
  const workflow = isWorkflowRun(run)
  const actionStage = run.stageAction?.stage ?? null
  const matchedStep = live && (matchingLiveTraceStep(trace, live) ?? trace.findLast(step => step.kind === 'model' && step.requestId === live.requestId))
  const liveOwner = live && (matchedStep
    ? run.stages.find(stage => stage.metrics?.traceStepIds.includes(matchedStep.id))?.id
    : recordedActorStage(live.actor))
  const liveStage = live ? actionStage ?? (liveOwner && workflow && run.stages.some(stage => stage.id === liveOwner) ? liveOwner : null) : null
  const assigned = new Set(run.stages.flatMap(stage => stage.metrics?.traceStepIds ?? []))
  // Keep the live model visible alongside the tool it started when both belong to the same request.
  const liveModel = live && trace.findLast(step => step.kind === 'model' && step.requestId === live.requestId && !assigned.has(step.id))
  const unassignedIds = trace.filter(step => !workflow || (!assigned.has(step.id) && !(liveStage && step.id === liveModel?.id))).map(step => step.id)
  const extra: RunDetailsSlice = { run, stepIds: unassignedIds, live: liveStage ? null : live, legacy }
  const extraUsage = workflow ? run.unassignedActivity : total
  return { run, workflow, actionStage, live, liveStage, liveModel, trace, legacy, total, extra, extraUsage }
}

function titleReceiptTime(entry: ReturnType<typeof describeRun>, title: WorkflowStageView): string | null {
  const titleSteps = entry.trace.filter(step => title.metrics?.traceStepIds.includes(step.id))
  const receipt = titleSteps.findLast(step => step.status === 'completed' && step.technicalName === 'submit_publication_candidates') ?? titleSteps.at(-1)
  return receipt?.completedAt ?? receipt?.occurredAt ?? null
}

export function taskRunHistory(records: readonly RunRecordView[], activeRunId: string | null, live: LiveRunActivity | null,
  context?: Partial<TaskWorkflowContext>) {
  const newest = [...records].reverse().map(run => ({ run, time: runSortTime(run) }))
    .sort((left, right) => right.time - left.time)
    .map(({ run }) => describeRun(run, run.id === activeRunId && live?.runId === run.id ? live : null))
  const ordered = [...newest].sort((left, right) => Number(right.run.id === activeRunId) - Number(left.run.id === activeRunId))
  const chronological = [...newest].reverse()
  const workflows = ordered.filter(entry => entry.workflow)
  const current = workflows[0]?.run
  const baseline = workflows.find(entry => !isFactCheckRun(entry.run))?.run
  const total = mergeUsage(ordered.map(entry => entry.total))
  const planned = baseline?.stages.map(stage => stage.id)
  // A complete saved plan owns its order (including early titles). Only fill
  // gaps in partial history, without inventing a revision for older runs.
  const fallback = !planned?.length || planned.includes('reader_revision') ? READER_FIRST : EDITOR_FIRST
  const stageIds: WorkflowStageView['id'][] = planned && fallback.every(id => planned.includes(id)) ? [...planned] : [...fallback]
  if (!stageIds.includes('title')) stageIds.splice(stageIds.indexOf('fact_check'), 0, 'title')
  const writing = stageIds.map((id): TaskStageRow => {
    const stage = (id === 'fact_check' ? current : baseline)?.stages.find(stage => stage.id === id)
    const parts = chronological.map(entry => ({ ...entry, stages: entry.run.stages.filter(value => value.id === id) }))
    const usage = mergeUsage(parts.flatMap(entry => entry.actionStage === id ? [entry.total] : entry.stages.map(stageUsage)))
    const currentActivity = ordered.find(entry => entry.liveStage === id)?.live ?? null
    const slices = parts.flatMap((entry): RunDetailsSlice[] => {
      const includesAction = entry.actionStage === id
      const stepIds = includesAction ? entry.trace.map(step => step.id) : entry.stages.flatMap(value => value.metrics?.traceStepIds ?? [])
      const live = entry.liveStage === id ? entry.live : null
      if (live && entry.liveModel) stepIds.push(entry.liveModel.id)
      const legacy = includesAction && entry.legacy
      return stepIds.length > 0 || live || legacy ? [{ run: entry.run, stepIds, live, legacy }] : []
    })
    const notes = parts.flatMap((entry): StageNote[] => {
      if (entry.actionStage === id && entry.run.stageAction) {
        const occurredAt = entry.run.stageAction.occurredAt ?? entry.run.completedAt ?? entry.run.startedAt
        return [{ id: `${entry.run.id}:author`, label: entry.run.stageAction.label, occurredAt, orderTime: Date.parse(occurredAt) }]
      }
      const title = entry.stages.find(stage => stage.id === 'title')
      if (title) {
        const occurredAt = titleReceiptTime(entry, title)
        return [{ id: `${entry.run.id}:title`, label: `${title.label} · ${title.detail}`, occurredAt, orderTime: Date.parse(occurredAt ?? entry.run.startedAt) }]
      }
      return []
    }).sort((left, right) => left.orderTime - right.orderTime)
    const attempts = parts.flatMap(entry => {
      const stage = entry.stages.find(value => value.id === id)
      if (!stage || stage.detail === '沿用已保存成果' || (stage.status === 'pending' && !stage.metrics)) return []
      const start = entry.trace.find(step => stage.metrics?.traceStepIds.includes(step.id))?.occurredAt ?? entry.run.startedAt
      const status = stage.status !== 'completed' && entry.run.status === 'cancelled' ? 'failed' : stage.status
      return [{ runId: entry.run.id, status, detail: stage.detail, rework: stage.rework, start }]
    }).sort((left, right) => Date.parse(left.start) - Date.parse(right.start))
    const choiceSaved = id === 'title' && parts.some(entry => entry.actionStage === 'title' && entry.run.status === 'completed')
    const waitingForTitle = id === 'title' && current?.waitingFor === 'publication_selection'
    return {
      id, label: stage?.label ?? (id === 'title' ? '标题策划' : WORKFLOW_STAGE_LABELS[id]),
      status: currentActivity ? 'running' : waitingForTitle ? 'waiting' : choiceSaved ? 'completed' : stage?.status ?? 'pending',
      ...(waitingForTitle && !currentActivity ? { statusLabel: '候选已保存 · 待选标题' } : {}),
      action: stageRoleCopy(id).action, detail: stage?.detail, rework: stage?.rework, usage, roles: runRoles(usage, currentActivity), current: currentActivity, slices, notes, attempts,
    }
  })
  const intakeRuns = chronological.filter(entry => entry.run.purpose === 'writing-pack:intake')
  const isIllustration = (step: RunDiagnosticTraceStep) =>
    step.technicalName === 'propose_illustration_plan' || step.technicalName === 'confirm_illustration_plan'
  const illustrations = chronological.filter(entry => !entry.actionStage && entry.run.purpose === 'writing-pack:author-conversation' &&
    (entry.live?.actor === 'illustrator' || entry.trace.some(step => isIllustration(step) || step.actorLabel === recordedActorLabel('illustrator'))))
  const latestIllustration = illustrations.at(-1)
  const supplemental = (stage: Pick<TaskStageRow, 'id' | 'label' | 'action' | 'status'> &
    Partial<Pick<TaskStageRow, 'statusLabel' | 'detail'>>, entries: typeof chronological = []): TaskStageRow => {
    const usage = mergeUsage(entries.map(entry => entry.total))
    const current = entries.find(entry => entry.live)?.live ?? null
    return { ...stage, usage, roles: runRoles(usage, current), current, notes: [], attempts: [],
      slices: entries.map(entry => entry.extra).filter(slice => slice.stepIds.length > 0 || slice.live || slice.legacy) }
  }
  const latestIntake = intakeRuns.at(-1)?.run
  const intakeStatus = latestIntake === undefined ? 'pending'
    : latestIntake.status === 'running' || latestIntake.status === 'queued' ? 'running'
      : latestIntake.status === 'completed' ? 'completed' : 'failed'
  const phase = context?.conversationIntake?.phase
  const confirmation = context?.brief?.confirmationStatus
  const awaitingBrief = phase === 'proposal' || confirmation === 'tentative'
  const briefConfirmed = confirmation === 'confirmed' || phase === 'confirmed'
  const delivery = context?.deliveryWorkspace
  const factSnapshot = context?.factCheckWorkspace?.snapshot
  const exported = delivery?.formalExportEnabled && factSnapshot && delivery.exports.some(entry =>
    entry.mode === 'publication' && entry.state === 'completed' && entry.bodyVersionId === delivery.bodyVersionId && entry.factSnapshotId === factSnapshot.id)
  const stages: TaskStageRow[] = [
    supplemental({ id: 'intake', label: '需求交流', status: intakeStatus, action: '阅读你提供的材料，讨论选题和写法',
      ...(!latestIntake && (context?.brief || baseline) ? { statusLabel: '无交流记录' } : {}) }, intakeRuns),
    supplemental({ id: 'brief_confirmation', label: '方向确认', status: awaitingBrief ? 'waiting' : briefConfirmed ? 'completed' : 'pending',
      statusLabel: awaitingBrief ? '待你确认' : briefConfirmed ? '已确认' : '待形成简报',
      action: '确认简报后进入研究与证据' }),
    ...writing,
    supplemental({ id: 'illustration', label: '配图建议（可选）',
      status: latestIllustration?.live || latestIllustration?.run.status === 'running' ? 'running'
        : latestIllustration?.run.status === 'completed' && latestIllustration.trace.some(step => isIllustration(step) && step.status === 'completed') ? 'completed'
          : latestIllustration ? 'failed' : 'pending',
      ...(!illustrations.length ? { statusLabel: '按需发起' } : {}),
      action: '按你的需要整理配图位置和画面建议' }, illustrations),
    supplemental({ id: 'delivery', label: '稿件导出', status: exported ? 'completed' : 'pending',
      statusLabel: exported ? '已导出' : delivery?.formalExportEnabled ? '可正式导出' : '待核查通过',
      action: '从「稿件与版本」导出当前稿件' }),
  ]
  return {
    stages, total, current, awaitingBrief, briefConfirmed, intakeStatus,
    title: intakeRuns[0]?.run ?? baseline ?? current ?? chronological[0]?.run,
    other: ordered.filter(entry => !entry.actionStage && entry.run.purpose !== 'writing-pack:intake' && !illustrations.includes(entry)).flatMap(entry => {
      const workload = entry.extra
      if (entry.workflow && !workload.stepIds.length && !workload.live && !workload.legacy && !entry.extraUsage) return []
      return [{ ...workload, independent: !entry.workflow, usage: entry.extraUsage ?? mergeUsage([]), roles: runRoles(entry.extraUsage ?? mergeUsage([]), workload.live) }]
    }),
  }
}
