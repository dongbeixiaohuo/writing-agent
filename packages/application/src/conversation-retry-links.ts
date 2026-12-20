import { directionRetryOperation } from './conversation-intake.js';

export const AUTHOR_TURN_RETRY_PREFIX = 'author-turn-retry:';
export const INTAKE_TURN_RETRY_PREFIX = 'intake-turn-retry:';

export const authorTurnRetryOperation = (runId: string): string => AUTHOR_TURN_RETRY_PREFIX + runId;
export const intakeTurnRetryOperation = (runId: string): string => INTAKE_TURN_RETRY_PREFIX + runId;

export interface ConversationRetryLinks {
  /** Failed/interrupted runs superseded by a later authorized retry attempt. */
  readonly retired: Set<string>;
  /** Map from a superseded run ID to its direct authorized retry successor run ID. */
  readonly successors: Map<string, string>;
  /** The current attempt owns the visible instruction, including any edits made before retry. */
  readonly supersededStarts: Set<string>;
  /** Consecutive empty/no-content unknown-outcome retries per run ID. */
  readonly emptyReplies: Map<string, number>;
}

/**
 * Reconnect authorized retry attempts using the recorded operation IDs on both
 * sides of the retry. Two independent user turns with identical text are NEVER
 * merged because they do not share an authorized retry operation link.
 */
export interface RetryLinkEvent {
  readonly runId?: string | null | undefined;
  readonly type: string;
  readonly operationId: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

export function resolveConversationRetryLinks(
  events: readonly RetryLinkEvent[],
  runIds?: ReadonlySet<string>,
  startingOperationId?: string,
): ConversationRetryLinks {
  const pendingStarts = new Map<string, string>();
  const instructions = new Map<string, unknown>();
  const retired = new Set<string>();
  const successors = new Map<string, string>();
  const supersededStarts = new Set<string>();
  const emptyReplies = new Map<string, number>();

  for (const event of events) {
    const id = event.runId;
    if (!id || (runIds && !runIds.has(id))) continue;
    const p = event.payload;
    if (event.type === 'run.failed') {
      pendingStarts.set(directionRetryOperation(id), id);
      pendingStarts.set(authorTurnRetryOperation(id), id);
      pendingStarts.set(intakeTurnRetryOperation(id), id);
    } else if (event.type === 'run.cancelled' && event.operationId.endsWith(':retire')) {
      const suffix = p.stopReason === 'conversation_retry_authorized' ? 'intake'
        : p.stopReason === 'author_retry_authorized' ? 'author-retry' : null;
      if (suffix) pendingStarts.set(event.operationId.slice(0, -'retire'.length) + suffix, id);
    } else if (event.type === 'run.started') {
      instructions.set(id, p.displayInstruction);
      const parent = pendingStarts.get(event.operationId);
      if (parent && parent !== id) {
        retired.add(parent);
        if (typeof p.displayInstruction === 'string' && p.displayInstruction.trim()) supersededStarts.add(parent);
        if (typeof p.displayInstruction === 'string' && instructions.get(parent) === p.displayInstruction) {
          successors.set(parent, id);
          emptyReplies.set(id, emptyReplies.get(parent) ?? 0);
        }
      }
    } else if (event.type === 'request.outcome_unknown') {
      const stream = p.stream as { contentEvents?: number } | undefined;
      const code = (p.error as { code?: string } | undefined)?.code;
      const phase = (p.transport as { phase?: string } | undefined)?.phase;
      const empty = (code === 'NETWORK_ERROR' || code === 'TIMEOUT') &&
        (stream?.contentEvents === 0 || (!stream && phase === 'first_response'));
      emptyReplies.set(id, empty ? (emptyReplies.get(id) ?? 0) + 1 : 0);
    } else if (
      event.type === 'request.completed' ||
      event.type === 'request.failed' ||
      event.type === 'tool.outcome_unknown' ||
      (event.type === 'run.resumed' && p.decision !== 'retry_unknown')
    ) {
      emptyReplies.delete(id);
    }
  }
  // The retry's model context is built *before* run.started is appended.
  // Its current instruction already carries the latest (possibly edited) text.
  const replacing = startingOperationId && pendingStarts.get(startingOperationId);
  if (replacing) supersededStarts.add(replacing);
  return { retired, supersededStarts, emptyReplies, successors };
}
