import { directionRetryOperation, type WritingProjectProjection } from '../../application/src/index.js'
import type { RunRecord } from '../../runtime/session/src/index.js'

const AUTHOR_TURN_RETRY_PREFIX = 'author-turn-retry:'
const INTAKE_TURN_RETRY_PREFIX = 'intake-turn-retry:'

export const authorTurnRetryOperation = (runId: string) => AUTHOR_TURN_RETRY_PREFIX + runId
export const intakeTurnRetryOperation = (runId: string) => INTAKE_TURN_RETRY_PREFIX + runId

/** Reconnect attempts using the operation recorded on both sides of an authorized
 * retry. Two independent turns can have exactly the same user text. */
export function conversationRetries(events: WritingProjectProjection['events'], runs: readonly RunRecord[]) {
  const runIds = new Set(runs.map(run => run.id))
  const pendingStarts = new Map<string, string>()
  const instructions = new Map<string, unknown>()
  const retired = new Set<string>()
  const successors = new Map<string, string>()
  const repeatedStarts = new Set<string>()
  const emptyReplies = new Map<string, number>()
  for (const event of events) {
    const id = event.runId
    if (!id || !runIds.has(id)) continue
    const p = event.payload
    if (event.type === 'run.failed') {
      pendingStarts.set(directionRetryOperation(id), id)
      pendingStarts.set(authorTurnRetryOperation(id), id)
      pendingStarts.set(intakeTurnRetryOperation(id), id)
    } else if (event.type === 'run.cancelled' && event.operationId.endsWith(':retire')) {
      const suffix = p.stopReason === 'conversation_retry_authorized' ? 'intake'
        : p.stopReason === 'author_retry_authorized' ? 'author-retry' : null
      if (suffix) pendingStarts.set(event.operationId.slice(0, -'retire'.length) + suffix, id)
    } else if (event.type === 'run.started') {
      instructions.set(id, p.displayInstruction)
      const parent = pendingStarts.get(event.operationId)
      if (parent) {
        retired.add(parent)
        if (typeof p.displayInstruction === 'string' && instructions.get(parent) === p.displayInstruction) {
          successors.set(parent, id)
          repeatedStarts.add(id)
          emptyReplies.set(id, emptyReplies.get(parent) ?? 0)
        }
      }
    } else if (event.type === 'request.outcome_unknown') {
      const stream = p.stream as { contentEvents?: number } | undefined
      const code = (p.error as { code?: string } | undefined)?.code
      const phase = (p.transport as { phase?: string } | undefined)?.phase
      const empty = (code === 'NETWORK_ERROR' || code === 'TIMEOUT') && (stream?.contentEvents === 0 || (!stream && phase === 'first_response'))
      emptyReplies.set(id, empty ? (emptyReplies.get(id) ?? 0) + 1 : 0)
    } else if (event.type === 'request.completed' || event.type === 'request.failed' ||
      event.type === 'tool.outcome_unknown' || (event.type === 'run.resumed' && p.decision !== 'retry_unknown')) {
      emptyReplies.delete(id)
    }
  }
  return { retired, repeatedStarts, emptyReplies, successors }
}
