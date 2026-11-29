import type { DomainEvent } from '../../writing-core/src/index.js';
import type { RunRecord } from '../../runtime/session/src/index.js';

export interface FactCheckHandoffInput {
  readonly projectId: string;
  readonly sessionId: string;
  readonly expectedProjectRevision: number;
  readonly operationId: string;
  readonly mode: 'continue' | 'recheck' | 'resume';
  readonly runId?: string;
  readonly titleConfirmed: boolean;
  readonly titleContinuation?: boolean;
  readonly retryUnknown?: boolean;
}

export type FactCheckHandoffResult = { kind: 'unrelated' } | {
  kind: 'needs_start'; sourceRunId: string;
} | {
  kind: 'target'; run: RunRecord; created: boolean; assessmentId?: string;
};

export interface FactCheckHandoffBinding {
  readonly bodyVersionId: string;
  readonly bodyHash: string;
  readonly evidenceVersionId: string;
  readonly evidenceHash: string;
  readonly titleVersionId: string | null;
  readonly titleHash: string | null;
  readonly distributionCopyHash: string | null;
}

export const FACT_CHECK_TRANSFER_REASON = 'current_body_fact_check_started';

export function factCheckHandoffPointers(events: readonly DomainEvent[]) {
  return events.flatMap(event => {
    const { factCheckHandoffKey: key, sourceRunId, sessionId, factCheckBinding: binding } = event.payload;
    const runId = event.type === 'run.started' && event.payload.purpose === 'writing-pack:fact-check' ? event.runId
      : event.type === 'fact.handoff_linked' ? event.payload.targetRunId : undefined;
    if (typeof key !== 'string' || typeof sourceRunId !== 'string' || typeof sessionId !== 'string' || typeof runId !== 'string' ||
        !binding || typeof binding !== 'object') return [];
    const assessmentId = event.type === 'fact.handoff_linked' && typeof event.payload.assessmentId === 'string' ? event.payload.assessmentId : undefined;
    return [{ key, sourceRunId, sessionId, binding, runId, assessmentId, operationId: event.operationId }];
  });
}

export function isPausedLegacyFactCheck(run: RunRecord, events: readonly DomainEvent[], input: FactCheckHandoffInput): boolean {
  if (!['interrupted', 'budget_exhausted', 'waiting_user'].includes(run.status) || run.stopReason === 'FACT_CHECK_BLOCKED') return false;
  const start = events.find(event => event.type === 'run.started');
  if (start?.payload.purpose !== 'writing-pack:draft') return false;
  if (start.payload.factCheckProtocol === 'fixed-v1' && !input.titleContinuation) return false;
  const lastStep = events.findLast(event => ['run.waiting_user', 'request.dispatch_attempted', 'tool.requested'].includes(event.type));
  if (run.status === 'waiting_user' && lastStep?.type === 'run.waiting_user') {
    if (lastStep.payload.kind === 'publication_selection') return input.titleConfirmed;
    if (run.stopReason === 'CO_CREATION_CHECKPOINT' || run.stopReason === 'WRITING_INPUT_REQUIRED') return false;
    if (lastStep.payload.stage === 'fact_check' || run.stopReason === 'FACT_SEARCH_DECISION_REQUIRED') return true;
  }
  const lastWork = events.findLast(event => ['request.dispatch_attempted', 'tool.requested'].includes(event.type));
  return ['fact_extract', 'fact_check'].includes(String(lastWork?.payload.actor));
}
