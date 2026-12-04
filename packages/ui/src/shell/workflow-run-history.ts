import type { BridgeSnapshot, RunRecordView, WorkflowStageView, WritingWorkflowStageId } from '../../../client-bridge/src/protocol.ts'
import { WORKFLOW_STAGE_LABELS } from '../../../client-bridge/src/protocol.ts'
import { recordedActorStage } from '../../../client-bridge/src/stage-timing.ts'
import { matchingLiveTraceStep, traceActorName } from './RunTrace.tsx'

export type LiveRunActivity = NonNullable<BridgeSnapshot['liveActivity']>

const STAGE_IDS = Object.keys(WORKFLOW_STAGE_LABELS) as WritingWorkflowStageId[]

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

function hostStage(stage: WorkflowStageView['id']): WritingWorkflowStageId {
  return stage === 'title' ? 'language_review' : stage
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
  const actionStage = run.stageAction ? hostStage(run.stageAction.stage) : null
  const matchedStep = live && (matchingLiveTraceStep(trace, live) ?? trace.findLast(step => step.kind === 'model' && step.requestId === live.requestId))
  const liveOwner = live && (matchedStep
    ? run.stages.find(stage => stage.metrics?.traceStepIds.includes(matchedStep.id))?.id
    : recordedActorStage(live.actor))
  const liveStage = live ? actionStage ?? (liveOwner && workflow && run.stages.some(stage => stage.id === liveOwner) ? hostStage(liveOwner) : null) : null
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

export function taskRunHistory(records: readonly RunRecordView[], activeRunId: string | null, live: LiveRunActivity | null) {
  const newest = [...records].reverse().map(run => ({ run, time: runSortTime(run) }))
    .sort((left, right) => right.time - left.time)
    .map(({ run }) => describeRun(run, run.id === activeRunId && live?.runId === run.id ? live : null))
  const ordered = [...newest].sort((left, right) => Number(right.run.id === activeRunId) - Number(left.run.id === activeRunId))
  const chronological = [...newest].reverse()
  const workflows = ordered.filter(entry => entry.workflow)
  const current = workflows[0]?.run
  const baseline = workflows.find(entry => !isFactCheckRun(entry.run))?.run
  const total = mergeUsage(ordered.map(entry => entry.total))
  const plannedStageIds = baseline?.stages.flatMap(({ id }) => id === 'title' ? [] : [id])
  // Incomplete historical records still need all nine rows.
  const stageIds = plannedStageIds?.length === STAGE_IDS.length ? plannedStageIds : STAGE_IDS
  const stages = stageIds.map(id => {
    const stage = (id === 'fact_check' ? current : baseline)?.stages.find(stage => stage.id === id)
    const parts = chronological.map(entry => ({ ...entry, stages: entry.run.stages.filter(value => hostStage(value.id) === id) }))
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
    return {
      id, label: stage?.label ?? WORKFLOW_STAGE_LABELS[id], status: currentActivity ? 'running' as const : stage?.status ?? 'pending' as const,
      detail: stage?.detail, rework: stage?.rework, usage, roles: runRoles(usage, currentActivity), current: currentActivity, slices, notes, attempts,
    }
  })
  return {
    stages, total, current,
    title: baseline ?? current,
    other: ordered.filter(entry => !entry.actionStage).flatMap(entry => {
      const workload = entry.extra
      if (entry.workflow && !workload.stepIds.length && !workload.live && !workload.legacy && !entry.extraUsage) return []
      return [{ ...workload, independent: !entry.workflow, usage: entry.extraUsage ?? mergeUsage([]), roles: runRoles(entry.extraUsage ?? mergeUsage([]), workload.live) }]
    }),
  }
}
