import type { WritingWorkflowStageId } from './protocol.js'

interface TimingEvent {
  runId?: string
  operationId: string
  type: string
  occurredAt: string
  payload: Readonly<Record<string, unknown>>
}

type TimedStage = WritingWorkflowStageId | 'title'
type ActiveInterval = [start: number, end: number]

const STAGES = new Set<TimedStage>(['research', 'outline', 'draft', 'review_editor', 'review_publish', 'review_reader', 'reader_revision', 'central_revision', 'language_review', 'fact_check', 'title'])
const LEGACY_ACTOR_STAGES: Readonly<Record<string, TimedStage>> = {
  researcher: 'research', planner: 'outline', writer: 'draft', editor: 'review_editor',
  publisher: 'review_publish', reader: 'review_reader', review_reader_a: 'review_reader',
  review_reader_b: 'review_reader', review_reader_c: 'review_reader', language_reviewer: 'language_review',
  fact_checker: 'fact_check', fact_extract: 'fact_check',
}

export function recordedWorkflowStage(value: unknown): TimedStage | undefined {
  return typeof value === 'string' && STAGES.has(value as TimedStage) ? value as TimedStage : undefined
}

export function recordedActorStage(actor: unknown): TimedStage | undefined {
  return recordedWorkflowStage(actor) ?? (typeof actor === 'string' && Object.hasOwn(LEGACY_ACTOR_STAGES, actor) ? LEGACY_ACTOR_STAGES[actor] : undefined)
}

/** Close activity at its first result or interruption, excluding the time spent waiting to resume. */
export function recordedOperationIntervals(events: readonly TimingEvent[], runId: string): ReadonlyMap<string, ActiveInterval> {
  const pending = new Map<string, number>()
  const intervals = new Map<string, ActiveInterval>()
  const close = (id: string, end: number) => {
    const start = pending.get(id)
    if (start !== undefined && Number.isFinite(end) && end >= start) intervals.set(id, [start, end])
    pending.delete(id)
  }
  for (const event of events) {
    if (event.runId !== runId) continue
    const time = Date.parse(event.occurredAt)
    if (event.type === 'request.dispatch_attempted' || event.type === 'tool.requested') {
      if (Number.isFinite(time) && !pending.has(event.operationId) && !intervals.has(event.operationId)) pending.set(event.operationId, time)
    } else if (/^(request|tool)\.(completed|failed|outcome_unknown)$/u.test(event.type)) {
      close(event.operationId, time)
      if (event.type === 'tool.completed' && typeof event.payload.recoveryOfOperationId === 'string') {
        // A receipt reconstructed later cannot establish when the original work stopped.
        pending.delete(event.payload.recoveryOfOperationId)
      }
    } else if (/^run\.(paused|waiting_user|failed|interrupted|cancelled|completed|budget_exhausted)$/u.test(event.type)) {
      for (const id of pending.keys()) close(id, time)
    } else if (event.type === 'run.resumed') {
      // Legacy unterminated operations have no reliable end; never include the wait.
      pending.clear()
    }
  }
  return intervals
}

export function activeDurationMs(intervals: ActiveInterval[]): number | null {
  if (intervals.length === 0) return null
  intervals.sort((a, b) => a[0] - b[0])
  let total = 0
  let end = -Infinity
  for (const [start, finish] of intervals) {
    total += Math.max(0, finish - Math.max(start, end))
    end = Math.max(end, finish)
  }
  return total
}

/** Union expert activity intervals for the saved-stage conversation badges. */
export function stageActiveDurations(events: readonly TimingEvent[], runId: string): Map<TimedStage, number> {
  const intervals = recordedOperationIntervals(events, runId)
  const byStage = new Map<TimedStage, ActiveInterval[]>()
  for (const event of events) {
    if (event.runId !== runId || (event.type !== 'request.dispatch_attempted' && event.type !== 'tool.requested')) continue
    const interval = intervals.get(event.operationId)
    if (!interval) continue
    const args = event.payload.arguments as Record<string, unknown> | undefined
    const stage = recordedActorStage(event.payload.actor) ??
      (event.payload.toolName === 'submit_fact_check' ? 'fact_check'
        : event.payload.toolName === 'submit_publication_candidates' ? 'title'
        : event.payload.toolName === 'submit_writing_stage' ? recordedWorkflowStage(args?.stage) : undefined)
    if (!stage) continue
    const current = byStage.get(stage) ?? []
    current.push(interval)
    byStage.set(stage, current)
  }
  const result = new Map<TimedStage, number>()
  for (const [stage, list] of byStage) result.set(stage, activeDurationMs(list)!)
  return result
}
