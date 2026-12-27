import type { RuntimeEvent, SessionStore } from '../../runtime/session/src/index.js';
import type { ArtifactVersion, StoragePort } from '../../writing-core/src/index.js';
import { savedNumberedSearchResults } from './fact-search.js';
import { discoveryToolName, type Finding } from './intake-discovery.js';

type Store = Pick<SessionStore, 'listRunEvents'> & Partial<Pick<StoragePort, 'listArtifactVersions' | 'getArtifactVersion'>>;
type Turn = { materialId: string; contentVersionId: string };

// Preserve receipt order among the first hits. A second outlet carrying
// the same headline is still available if there is room in the preview.
export function distinctHeadlinesFirst<T extends { title: string }>(rows: readonly T[]): T[] {
  const seen = new Set<string>();
  const first: T[] = [], rest: T[] = [];
  for (const row of rows) {
    const title = row.title.split('__')[0]!.trim().replace(/\s+/gu, ' ');
    (title && seen.has(title) ? rest : first).push(row);
    if (title) seen.add(title);
  }
  return [...first, ...rest];
}

// Rank whole sentences from one source. The first topical mention can be
// unrelated to the comparison the author actually chose.
export function intakeTopicMatcher(topic: string) {
  const phrases = [...new Set([...topic.matchAll(/(?=([\p{L}\d]{3}))/gu)].map(m => m[1]!))];
  const numbers = (text: string) => new Set(text.match(/\d+(?:\.\d+)?/gu));
  const selected = numbers(topic);
  const matches = (text: string) => phrases.filter(term => text.includes(term)).length;
  const highlight = (quotes: readonly string[]) => quotes.map(quote => ({
    quote, overlap: matches(quote), figures: [...numbers(quote)].filter(n => selected.has(n)).length,
  })).filter(q => q.overlap).sort((a, b) => b.figures - a.figures || b.overlap - a.overlap)[0]?.quote;
  return { matches, highlight };
}

export function writingDate(now = new Date()) {
  return new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
}

function intakeTurn(report: ArtifactVersion, start: RuntimeEvent) {
  if (report.projectId !== start.projectId || report.kind !== 'report' || report.logicalKey !== 'conversation-intake' ||
      report.actor.kind !== 'agent' || report.actor.id !== 'conversation-intake' || report.createdEventSeq >= start.projectSeq) return;
  try {
    const { sessionId, sourceTurns } = JSON.parse(report.content);
    if (typeof sessionId !== 'string' || !sessionId || sessionId !== start.payload.sessionId || !Array.isArray(sourceTurns)) return;
    const turn = sourceTurns.at(-1);
    if (typeof turn?.materialId === 'string' && turn.materialId.startsWith('intake-user-') && typeof turn.contentVersionId === 'string')
      return { runId: report.actor.runId, materialId: turn.materialId, contentVersionId: turn.contentVersionId };
  } catch { return; }
}

// Bind the exact intake reports at planning time. Subsequent conversations,
// other sessions and the assistant's paraphrase never supply evidence.
export function intakeReportIds(storage: Store, events: readonly RuntimeEvent[], authorized: readonly Turn[]) {
  const start = events.find(e => e.type === 'run.started');
  if (!start || !authorized.some(turn => turn.materialId.startsWith('intake-user-'))) return [];
  const reports = storage.listArtifactVersions?.(start.projectId, 'report', 'conversation-intake') ?? [];
  return reports.filter(report => {
    const turn = intakeTurn(report, start);
    return turn && authorized.some(item => item.materialId === turn.materialId && item.contentVersionId === turn.contentVersionId);
  }).sort((a, b) => b.createdEventSeq - a.createdEventSeq).slice(0, 4).map(report => report.id);
}

export function intakeSearchReceipts(storage: Store, events: readonly RuntimeEvent[], previewIds?: readonly string[]) {
  const start = events.find(e => e.type === 'run.started');
  if (!start) return [];
  const ids = previewIds ?? events.flatMap(event => {
    const receipt = event.payload.result as { ok?: boolean; toolName?: string; result?: { intakeReportIds?: string[] } } | undefined;
    return event.type === 'tool.completed' && event.projectId === start.projectId && event.runId === start.runId &&
      receipt?.ok && receipt.toolName === 'plan_research_queries' && Array.isArray(receipt.result?.intakeReportIds)
      ? receipt.result.intakeReportIds : [];
  });
  const seen = new Set<string>();
  return [...new Set(ids)].slice(0, 4).flatMap(id => {
    const report = typeof id === 'string' ? storage.getArtifactVersion?.(id) : null;
    const turn = report && intakeTurn(report, start);
    if (!turn || !report) return [];
    const saved = storage.listRunEvents(turn.runId).filter(e => e.runId === turn.runId && e.projectId === start.projectId &&
      e.projectSeq < report.createdEventSeq);
    if (!saved.some(e => e.type === 'run.started' && e.payload.purpose === 'writing-pack:intake' &&
        e.payload.sessionId === start.payload.sessionId)) return [];
    return saved.flatMap(event => {
      if (event.type !== 'tool.completed' || seen.has(event.id)) return [];
      const result = event.payload.result as { callId?: string; toolName?: string; operationId?: string; runId?: string } | undefined;
      if (result?.toolName !== 'search_research_sources' || result.runId !== turn.runId ||
          result.operationId !== event.operationId || !result.callId || result.callId !== event.payload.callId ||
          !saved.some(r => r.type === 'tool.requested' && r.projectSeq < event.projectSeq && r.operationId === event.operationId &&
            r.payload.actor === 'research' && r.payload.toolName === result.toolName &&
            r.payload.requestId === event.payload.requestId && r.payload.callId === result.callId)) return [];
      seen.add(event.id);
      const highlighted = saved.flatMap(e => {
        if (e.type !== 'tool.completed' || e.projectSeq <= event.projectSeq) return [];
        const item = e.payload.result as { toolName?: string; ok?: boolean; result?: { searchCallId?: string; findings?: Finding[] } } | undefined;
        return item?.ok && item.toolName === discoveryToolName && item.result && item.result.searchCallId === result.callId &&
          Array.isArray(item.result.findings) ? item.result.findings : [];
      });
      return savedNumberedSearchResults([event]).filter(row => row.excerpt.trim()).map(row => {
        const quotes = highlighted.filter(f => f?.resultNumber === row.resultNumber && typeof f.quote === 'string' &&
          f.quote && row.excerpt.includes(f.quote)).map(f => f.quote);
        return { ...row, quotes, sourceRunId: turn.runId, accessedAt: event.occurredAt.slice(0, 10) };
      });
    });
  });
}
