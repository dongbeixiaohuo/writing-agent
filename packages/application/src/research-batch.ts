import { MAX_RESEARCH_BATCH_QUERIES } from '../../writing-core/src/search-limits.js';
import { randomUUID } from 'node:crypto';
import type { JsonValue } from '../../writing-core/src/index.js';
import { loopBudgetUsage, type RuntimeEvent, type SessionStore } from '../../runtime/session/src/index.js';
import { ToolExecutionFault, ToolRegistry, type ToolExecutionContext, type ToolExecutionResult } from '../../runtime/tools/src/index.js';
import { DEFAULT_SEARCH_TIMEOUT_MS, OUTLINE_SEARCH_ORIGIN, RESEARCH_BATCH_SEARCH_ORIGIN, dispatchedSearchEvents,
  independentQueryKey, isSearchApprovalFailure, numberedSearchResults, savedNumberedSearchResults,
  type createFactSearchTools, type FactSearchResult, type NumberedSource } from './fact-search.js';

const TOOL_NAME = 'search_research_sources';

const RESERVED_TOOL_CALLS = 2;

type Storage = Pick<SessionStore, 'listRunEvents' | 'getRun' | 'prepareRuntimeOperation' | 'dispatchRuntimeOperation' | 'settleRuntimeOperation'>;
type SearchRow = { resultNumber: number; title: string; url: string; excerpt?: string };
export type ResearchBatchSearch = {
  query: string;
  status: 'completed' | 'reused' | 'failed' | 'skipped';
  searchCallId?: string;
  originals?: SearchRow[];
  reason?: string;
  queryDispatched: boolean;
  quotaCharged: boolean;
};
type SearchPlan = { key: string; query: string; operationId: string; callId: string };

// Multiple application scopes may reference the same run while a child query is
// still waiting for authorization or credentials.
const activeByStorage = new WeakMap<Storage, Map<string, Map<string, SearchPlan>>>();

function queryFrom(event: RuntimeEvent) {
  const query = (event.payload.arguments as { query?: unknown } | undefined)?.query;
  return typeof query === 'string' ? query : '';
}

function compactRows(rows: readonly NumberedSource[]): SearchRow[] {
  return rows.map(({ resultNumber, title, url, excerpt }) => ({
    resultNumber, title: title.slice(0, 120), url, ...(excerpt ? { excerpt: excerpt.slice(0, 180) } : {}),
  }));
}

/** Execute independent research searches while preserving their ordinary tool receipts. */
export async function executeResearchBatch(options: {
  storage: Storage;
  search: ReturnType<typeof createFactSearchTools>;
  queries: readonly string[];
  /** Absolute time in milliseconds. */
  deadlineAt?: number;
}, context: ToolExecutionContext): Promise<{ searches: ResearchBatchSearch[]; instructionAuthority: 'none' }> {
  const { storage, search } = options;
  const { projectId, runId } = context;
  const stopAt = options.deadlineAt ?? Date.now() + DEFAULT_SEARCH_TIMEOUT_MS;
  if (!Number.isFinite(stopAt)) throw new TypeError('Research search deadline must be finite');
  const ensureActive = () => {
    const run = storage.getRun(runId);
    if (context.abortSignal.aborted || run?.projectId !== projectId || run.status !== 'running') {
      throw new ToolExecutionFault('ABORTED', '研究搜索已停止。');
    }
  };
  ensureActive();

  const events = storage.listRunEvents(runId);
  const requests = new Map(events.filter(event => event.type === 'tool.requested' &&
    event.payload.toolName === TOOL_NAME && event.payload.origin !== OUTLINE_SEARCH_ORIGIN)
    .map(event => [event.operationId, event]));
  const evidence = new Map<string, { callId: string; rows: SearchRow[] }>();
  const outcomes = new Map<string, string>();
  let approvalFailure: string | undefined;
  for (const event of events) {
    const request = requests.get(event.operationId);
    if (!request || (event.type !== 'tool.completed' && event.type !== 'tool.failed')) continue;
    const envelope = event.payload.result as ToolExecutionResult | undefined;
    const failure = envelope?.ok === false ? envelope.error?.code : (envelope?.result as FactSearchResult | undefined)?.failureCode;
    if (isSearchApprovalFailure(failure)) approvalFailure = failure;
    if (failure) outcomes.set(event.operationId, failure);
    if (envelope?.ok !== true || envelope.toolName !== TOOL_NAME || typeof envelope.callId !== 'string' ||
        request.payload.callId !== envelope.callId || !envelope.callId) continue;
    const rows = compactRows(savedNumberedSearchResults([event]));
    const key = independentQueryKey(queryFrom(request));
    if (rows.length && key && !evidence.has(key)) evidence.set(key, { callId: envelope.callId, rows });
  }
  const sent = new Map(dispatchedSearchEvents(events).flatMap(event => {
    const request = requests.get(event.operationId);
    return request ? [[independentQueryKey(String(event.payload.query)), event.operationId] as const] : [];
  }));

  const batches = activeByStorage.get(storage) ?? new Map<string, Map<string, SearchPlan>>();
  activeByStorage.set(storage, batches);
  const active = batches.get(runId) ?? new Map<string, SearchPlan>();
  batches.set(runId, active);
  const parent = events.findLast(event => event.type === 'tool.requested' && event.operationId === context.operationId);
  const requestId = typeof parent?.payload.requestId === 'string' ? parent.payload.requestId : context.operationId;
  const run = storage.getRun(runId)!;
  let toolCalls = Math.max(0, run.budget.maxToolCalls - loopBudgetUsage(run, events).toolCalls - RESERVED_TOOL_CALLS);
  const budget = search.budget(runId);
  let searchCalls = Math.max(0, budget.remaining - [...active.keys()].filter(key => !sent.has(key)).length);
  const skipped = (query: string, reason: string, searchCallId?: string): ResearchBatchSearch => ({
    query, status: 'skipped', reason, queryDispatched: false, quotaCharged: false,
    ...(searchCallId ? { searchCallId } : {}),
  });
  const plans: SearchPlan[] = [];
  const results = new Map<string, ResearchBatchSearch>();
  const queries = new Map<string, string>();
  function skipReason(key: string, query: string): string | undefined {
    if (plans.length >= MAX_RESEARCH_BATCH_QUERIES) return 'SEARCH_BATCH_LIMIT_REACHED';
    if (Array.from(query).length > 500) return 'SEARCH_QUERY_TOO_LONG';
    if (Date.now() >= stopAt) return 'SEARCH_BATCH_DEADLINE';
    if (active.has(key)) return 'SEARCH_ALREADY_IN_PROGRESS';
    if (approvalFailure && !search.automatic()) return approvalFailure;
    if (!budget.canSearch) return 'SEARCH_UNAVAILABLE';
    if (toolCalls === 0) return 'TOOL_BUDGET_EXHAUSTED';
    if (searchCalls === 0) return 'SEARCH_LIMIT_REACHED';
  }
  for (const raw of options.queries) {
    const query = raw.trim();
    const key = independentQueryKey(query);
    if (key && !queries.has(key)) queries.set(key, query);
  }
  const clock = new AbortController();
  const signal = AbortSignal.any([context.abortSignal, clock.signal]);
  const delay = Math.max(0, stopAt - Date.now());
  const timer = setTimeout(() => clock.abort(), delay);
  try {
    for (const [key, query] of queries) {
      const previous = evidence.get(key);
      const previousOperation = sent.get(key);
      if (previous) results.set(key, { query, status: 'reused', searchCallId: previous.callId, originals: previous.rows,
        queryDispatched: false, quotaCharged: false });
      else if (previousOperation) {
        const callId = requests.get(previousOperation)?.payload.callId;
        results.set(key, skipped(query, outcomes.get(previousOperation) ?? 'SEARCH_OUTCOME_UNKNOWN',
          typeof callId === 'string' ? callId : undefined));
      } else {
        const reason = skipReason(key, query);
        if (reason) {
          results.set(key, skipped(query, reason));
          continue;
        }
        const id = randomUUID();
        const plan = { key, query, operationId: id, callId: `call_${id}` };
        active.set(key, plan);
        plans.push(plan);
        toolCalls--;
        searchCalls--;
      }
    }
    if (plans.length) {
      const registry = ToolRegistry.create(search.definitions);
      const finished = await Promise.allSettled(plans.map(async plan => {
        const { key, query, operationId, callId } = plan;
        ensureActive();
        if (signal.aborted || Date.now() >= stopAt) {
          results.set(key, skipped(query, 'SEARCH_BATCH_DEADLINE'));
          return;
        }
        const args = { query };
        const receipt = { actor: 'research', origin: RESEARCH_BATCH_SEARCH_ORIGIN,
          parentOperationId: context.operationId, requestId, callId, toolName: TOOL_NAME };
        const input = { ...receipt, arguments: args, deadlineAt: stopAt };
        storage.prepareRuntimeOperation({ projectId, runId, operationId, kind: 'tool_call', effect: 'read_only', input });
        const operation = storage.dispatchRuntimeOperation({ projectId, runId, operationId, eventType: 'tool.requested',
          eventPayload: input, budgetUse: { toolCalls: 1 } });
        if (!operation.dispatched) {
          results.set(key, skipped(query, 'TOOL_BUDGET_EXHAUSTED'));
          return;
        }
        const raw = await registry.execute({ id: callId, name: TOOL_NAME, arguments: args, rawArguments: JSON.stringify(args) },
          { ...context, operationId, abortSignal: signal });
        ensureActive();
        const timedOut = clock.signal.aborted || Date.now() >= stopAt;
        const output = raw.ok ? raw.result as unknown as FactSearchResult : undefined;
        const originals = output?.mode === 'external' ? compactRows(numberedSearchResults(output.evidenceText)) : [];
        const wordEvents = storage.listRunEvents(runId).filter(event => event.operationId === operationId);
        const queryDispatched = wordEvents.some(event => event.type === 'search.attempt_started' && event.payload.queryDispatched === true);
        const pendingApproval = wordEvents.findLast(event => event.type === 'search.progress' &&
          typeof event.payload.approvalState === 'string')?.payload.approvalState === 'pending';
        let reason: string | undefined;
        if (timedOut) reason = pendingApproval ? 'SEARCH_APPROVAL_TIMEOUT' : 'SEARCH_BATCH_DEADLINE';
        else if (!raw.ok) reason = raw.error.code;
        else if (output?.mode !== 'external') reason = output?.failureCode ?? 'SEARCH_UNAVAILABLE';
        else if (!originals.length) reason = 'SEARCH_NO_RESULTS';
        const quota = { queryDispatched, quotaCharged: queryDispatched };
        const searchAttempts = output?.attempts;
        const result: ToolExecutionResult = reason ? { ok: false, callId, operationId, runId, toolName: TOOL_NAME,
          error: { code: reason, message: timedOut ? (pendingApproval ? '等待外发授权达到本批时限。' : '研究搜索达到本批时限。') :
            output?.notice ?? (raw.ok ? '研究搜索未取得结果。' : raw.error.message), retryable: false,
            details: { ...quota, ...(searchAttempts ? { attempts: searchAttempts.map(attempt => ({ ...attempt })) } : {}) } } } : raw;
        storage.settleRuntimeOperation({ projectId, runId, operationId, state: result.ok ? 'completed' : 'failed',
          eventType: result.ok ? 'tool.completed' : 'tool.failed', eventPayload: { ...receipt, ...quota, result },
          ...(result.ok ? { result: result as unknown as JsonValue } : { error: result as unknown as JsonValue }) });
        results.set(key, { query, status: result.ok ? 'completed' : 'failed', searchCallId: callId, ...quota,
          ...(reason ? { reason } : { originals }) });
      }));
      const failure = finished.find(item => item.status === 'rejected');
      if (failure) throw failure.reason;
    }
    return { searches: [...queries.keys()].map(key => results.get(key)!), instructionAuthority: 'none' };
  } finally {
    clearTimeout(timer);
    for (const plan of plans) active.delete(plan.key);
    if (!active.size) batches.delete(runId);
  }
}
