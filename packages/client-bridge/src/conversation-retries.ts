import {
  authorTurnRetryOperation,
  intakeTurnRetryOperation,
  resolveConversationRetryLinks,
  type WritingProjectProjection,
} from '../../application/src/index.js'
import type { RunRecord } from '../../runtime/session/src/index.js'

export { authorTurnRetryOperation, intakeTurnRetryOperation }

/** Reconnect attempts using the operation recorded on both sides of an authorized
 * retry. Two independent turns can have exactly the same user text. */
export function conversationRetries(events: WritingProjectProjection['events'], runs: readonly RunRecord[]) {
  return resolveConversationRetryLinks(events, new Set(runs.map(run => run.id)))
}
