import type { DomainEvent } from '../../writing-core/src/index.js'
import type { RunActivityMetrics, WorkflowStageView, WritingWorkflowStageId } from './protocol.js'
import { activeDurationMs, recordedActorStage, recordedOperationIntervals, recordedWorkflowStage } from './stage-timing.js'
import { recordedActorLabel } from './tool-presentation.js'

type Stage = WorkflowStageView['id']
type Activity = {
  event: DomainEvent
  segment: number
  order: number
  kind: 'model' | 'tool'
  actor: unknown
  stage: Stage | undefined
  workflowWork: boolean
  counted: boolean
  settled: boolean
  reportedTokens: number | null
  returnedCallIds: readonly unknown[] | undefined
  model: Activity | undefined
  tools: Activity[]
}

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function only<T>(values: readonly (T | undefined)[]): T | undefined {
  const distinct = new Set(values.filter(value => value !== undefined))
  return distinct.size === 1 ? distinct.values().next().value : undefined
}

export function submittedStage(payload: DomainEvent['payload']): Stage | undefined {
  if (payload.toolName === 'submit_fact_check') return 'fact_check'
  if (payload.toolName === 'submit_publication_candidates') return 'title'
  if (payload.toolName === 'submit_writing_stage') return recordedWorkflowStage(object(payload.arguments)?.stage)
  return undefined
}

function directorStage(operation: Activity, receipt: DomainEvent | undefined): Stage | undefined {
  const { payload } = operation.event
  if (payload.toolName === 'director_rework') return recordedWorkflowStage(payload.stage)
  if (payload.toolName !== 'director_decide') return undefined
  const envelope = object(receipt?.payload.result)
  const result = envelope?.ok === true ? object(envelope.result) : undefined
  const decision = object(result?.collaboration)
  // A requested fact-check can resolve to a title assignment for the same draft.
  if (decision) return recordedWorkflowStage(decision.stage)
  const wait = object(result?.awaitingUserInput)
  if (wait?.kind === 'publication_selection') return 'title'
  return recordedWorkflowStage(object(payload.arguments)?.stage)
}

function aggregate(operations: readonly Activity[], intervals: ReturnType<typeof recordedOperationIntervals>): RunActivityMetrics {
  const roles = new Set<string>()
  const activeIntervals = []
  const traceStepIds = []
  let modelRequests = 0
  let toolCalls = 0
  let reportedTokens: number | null = null
  let missingTokenRequests = 0
  for (const operation of operations) {
    traceStepIds.push(operation.event.id)
    const role = recordedActorLabel(operation.actor)
    if (role) roles.add(role)
    const interval = intervals.get(operation.event.operationId)
    if (interval) activeIntervals.push(interval)
    if (operation.kind === 'model') {
      modelRequests++
      if (operation.reportedTokens !== null) reportedTokens = (reportedTokens ?? 0) + operation.reportedTokens
      else if (operation.settled) missingTokenRequests++
    } else if (operation.counted) {
      toolCalls++
    }
  }
  return { roles: [...roles], activeDurationMs: activeDurationMs(activeIntervals), modelRequests, toolCalls, reportedTokens, missingTokenRequests, traceStepIds }
}

/** Reconstruct ownership from persisted operation identities, assignments and tool receipts. */
export function runStageActivity(events: readonly DomainEvent[], runId: string, formalStages: readonly WritingWorkflowStageId[], includeTitle = formalStages.length > 1) {
  const operations = new Map<string, Activity>()
  const receipts = new Map<string, DomainEvent>()
  const modelsByRequest = new Map<string, Activity[]>()
  let segment = 0
  const openModels = new Set<Activity>()
  for (const [order, event] of events.entries()) {
    if (event.runId !== runId) continue
    const { payload, type, operationId } = event
    if (type === 'run.started' || type === 'run.resumed') segment++
    if (/^run\.(resumed|paused|waiting_user|failed|interrupted|cancelled|completed|budget_exhausted)$/u.test(type)) {
      for (const model of openModels) model.settled = true
      openModels.clear()
    }
    if (type === 'request.dispatch_attempted' || type === 'tool.requested') {
      if (operations.has(operationId)) continue
      const kind = type === 'request.dispatch_attempted' ? 'model' : 'tool'
      const toolName = payload.toolName
      const actor = payload.actor ?? (toolName === 'director_decide' || toolName === 'director_rework' ? 'director' : undefined)
      const stage = recordedActorStage(actor) ?? submittedStage(payload) ?? recordedWorkflowStage(payload.stage)
        ?? (typeof payload.fixedFactBinding === 'string' || payload.fixedFactSearch === true ? 'fact_check' : undefined)
      // A stored fact receipt can be reconstructed without running another tool or charging its budget.
      const counted = toolName !== 'director_rework' && !(toolName === 'submit_fact_check' &&
        typeof payload.recoveryOfOperationId === 'string' && payload.requestId === undefined)
      const operation: Activity = { event, segment, order, kind, actor, stage, workflowWork: stage !== undefined && actor !== 'director',
        counted, settled: false, reportedTokens: null, returnedCallIds: undefined, model: undefined, tools: [] }
      operations.set(operationId, operation)
      if (kind === 'model') {
        openModels.add(operation)
        if (typeof payload.requestId === 'string') {
          const requests = modelsByRequest.get(payload.requestId) ?? []
          requests.push(operation)
          modelsByRequest.set(payload.requestId, requests)
        }
      }
      continue
    }
    if (type === 'tool.completed') receipts.set(operationId, event)
    const operation = operations.get(operationId)
    if (operation?.kind !== 'model' || !/^request\.(completed|failed|outcome_unknown)$/u.test(type)) continue
    operation.settled = true
    openModels.delete(operation)
    if (type === 'request.completed') operation.returnedCallIds = Array.isArray(payload.toolCallIds) ? payload.toolCallIds : []
    const total = object(payload.usage)?.totalTokens
    if (typeof total === 'number' && Number.isSafeInteger(total) && total >= 0) operation.reportedTokens = total
  }

  for (const operation of operations.values()) {
    if (operation.kind !== 'tool') continue
    const { payload } = operation.event
    operation.stage = directorStage(operation, receipts.get(operation.event.operationId)) ?? operation.stage
    if (typeof payload.requestId !== 'string') continue
    const candidates = (modelsByRequest.get(payload.requestId) ?? []).filter(request =>
      request.segment === operation.segment && request.order < operation.order && request.returnedCallIds !== undefined)
    const exact = typeof payload.callId === 'string'
      ? only(candidates.filter(request => request.returnedCallIds?.includes(payload.callId))) : undefined
    const legacy = candidates.length === 1 && (candidates[0]?.returnedCallIds?.length === 0 || payload.callId === undefined)
      ? candidates[0] : undefined
    operation.model = exact ?? legacy
    operation.model?.tools.push(operation)
  }

  for (const operation of operations.values()) {
    if (operation.kind !== 'model') continue
    operation.actor ??= only(operation.tools.map(tool => tool.actor))
    const actorStage = recordedActorStage(operation.actor)
    operation.stage ??= actorStage ?? only(operation.tools.map(tool => tool.stage))
    operation.workflowWork ||= actorStage !== undefined
  }

  const allowed = new Set<Stage>(formalStages)
  if (includeTitle) allowed.add('title')
  const intervals = recordedOperationIntervals(events, runId)
  const byStage = new Map<Stage, Activity[]>()
  const unassigned: Activity[] = []
  const stageWorkOrder = new Map<Stage, number>()
  for (const operation of operations.values()) {
    const { payload } = operation.event
    const parent = typeof payload.parentOperationId === 'string' ? operations.get(payload.parentOperationId) : undefined
    const recovered = typeof payload.recoveryOfOperationId === 'string' ? operations.get(payload.recoveryOfOperationId) : undefined
    const stage = operation.stage ?? operation.model?.stage ?? parent?.stage ?? recovered?.stage
    operation.stage = stage
    operation.actor ??= operation.model?.actor ?? parent?.actor ?? recovered?.actor
    if (!stage || !allowed.has(stage)) {
      unassigned.push(operation)
      continue
    }
    const items = byStage.get(stage) ?? []
    items.push(operation)
    byStage.set(stage, items)
    if (operation.workflowWork && !stageWorkOrder.has(stage)) stageWorkOrder.set(stage, operation.order)
  }
  return {
    stages: new Map([...byStage].map(([stage, items]) => [stage, aggregate(items, intervals)])),
    total: aggregate([...operations.values()], intervals),
    unassigned: aggregate(unassigned, intervals),
    stageWorkOrder,
    firstTitleOrder: byStage.get('title')?.[0]?.order,
  }
}
