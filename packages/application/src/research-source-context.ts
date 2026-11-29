import type { ModelMessage } from '../../runtime/llm/src/index.js';
import type { RuntimeEvent } from '../../runtime/session/src/index.js';
import { savedNumberedSearchResults, OUTLINE_SEARCH_ORIGIN } from './fact-search.js';
import { projectFactToolResult } from './fact-context.js';

export const RESEARCH_SOURCE_GUIDANCE = 'savedResearchSources 是本轮已保存的来源目录。先复用其中相关的结果，只有仍缺材料才发起新搜索。已打开的网页用 read_fact_record 的 callId 从本地读，搜索摘录另加该条 resultNumber；打开尚未读过的网页用 read_fact_source 的 searchCallId 和 resultNumber。网页预览是原文片段，引用需要核对时可用 findText 定位或按 offset 翻页，照录返回的原文。';
export const RESEARCH_PAGE_READ_LIMIT = 12;

const segments = new Intl.Segmenter('zh', { granularity: 'word' });
const stopWords = new Set(['the', 'and', 'for', 'with', 'from', 'full', 'text', 'what', 'that', 'this', '原文', '全文']);

// Select a contiguous piece of the saved text. Transport HTML often flattens
// paragraphs, so overlapping windows also work with a single long line.
function relevantPassage(text: string, query: string) {
  const size = 1200;
  let offset = 0;
  if (text.length > size) {
    const words = [...new Set(Array.from(segments.segment(query.toLowerCase()), token => token.isWordLike ? token.segment : '')
      .filter(word => word.length >= 2 && !stopWords.has(word)))];
    const phrases = Array.from(query.toLowerCase().matchAll(/["“「]([^"”」]{4,100})["”」]/gu), m => m[1]!);
    let bestScore = 0;
    for (let start = 0; start < text.length; start += size / 2) {
      const window = text.slice(start, start + size).toLowerCase();
      const score = words.reduce((sum, word) => sum + (window.includes(word) ? 1 : 0), 0) +
        phrases.reduce((sum, phrase) => sum + (window.includes(phrase) ? 5 : 0), 0);
      if (score > bestScore) { bestScore = score; offset = start; }
      if (start + size >= text.length) break;
    }
    if (bestScore === 0) return undefined;
  }
  return { offset, text: text.slice(offset, offset + size) };
}

type Search = { query: string; searchCallId: string; rows: ReturnType<typeof savedNumberedSearchResults>; seq: number };
type Page = { callId: string; requestedUrl: string; finalUrl: string; searchCallId?: string; resultNumber?: number };

export function createResearchSourceContext(events: readonly RuntimeEvent[], projectId: string, runId: string,
  boundarySeq: number, topic: string) {
  const scoped = events.filter(e => e.runId === runId && e.projectId === projectId);
  const requests = new Map(scoped.filter(e => e.type === 'tool.requested' && e.payload.origin !== OUTLINE_SEARCH_ORIGIN &&
    (e.payload.actor === 'research' || (e.payload.actor == null && e.payload.toolName === 'search_research_sources')))
    .map(e => [e.operationId, e]));
  const searches = new Map<string, Search>();
  const pages = new Map<string, Page>();
  const pageTexts = new Map<string, string>();
  const finishedReads = new Set<string>();
  const recoveredPages: Page[] = [];
  for (const event of scoped) {
    if (requests.get(event.operationId)?.payload.toolName === 'read_fact_source' &&
        ['tool.completed', 'tool.failed', 'tool.outcome_unknown'].includes(event.type)) finishedReads.add(event.operationId);
    if (event.type !== 'tool.completed') continue;
    const request = requests.get(event.operationId);
    const receipt = event.payload.result as { ok?: boolean; toolName?: string; callId?: string; result?: {
      mode?: string; evidenceText?: string; text?: string; requestedUrl?: string; finalUrl?: string; searchCallId?: string; resultNumber?: number;
    } } | undefined;
    if (!request || !receipt?.ok || !receipt.callId || request.payload.callId !== receipt.callId ||
        request.payload.toolName !== receipt.toolName || !receipt.result) continue;
    const result = receipt.result;
    if (receipt.toolName === 'search_research_sources' && result.mode === 'external') {
      const args = request.payload.arguments as { query?: string };
      searches.set(receipt.callId, { searchCallId: receipt.callId, query: args?.query ?? '',
        seq: event.projectSeq, rows: savedNumberedSearchResults([event]) });
    } else if (receipt.toolName === 'read_fact_source' && result.text && result.requestedUrl && result.finalUrl) {
      const page = { callId: receipt.callId, requestedUrl: result.requestedUrl, finalUrl: result.finalUrl,
        ...(result.searchCallId && result.resultNumber ? { searchCallId: result.searchCallId, resultNumber: result.resultNumber } : {}) };
      pages.set(receipt.callId, page);
      pageTexts.set(receipt.callId, result.text);
      if (event.projectSeq < boundarySeq) recoveredPages.push(page);
    }
  }
  const recoveredSearches = [...searches.values()].filter(s => s.seq < boundarySeq).map(s => ({
    query: s.query, searchCallId: s.searchCallId, ...(s.rows.every(row => !row.excerpt && !row.title) ? { readLocal: { callId: s.searchCallId } } : {}),
    originals: s.rows.map(row => ({
      resultNumber: row.resultNumber, title: row.title.slice(0, 120), url: row.url,
    })),
  }));
  const recoveredSources = recoveredPages.length || recoveredSearches.length ? { searches: recoveredSearches, pages: recoveredPages } : undefined;
  const resume = scoped.findLast(e => e.type === 'run.resumed');
  const preferSavedSources = !!(recoveredSources && resume && (resume.payload.preservePendingAssignment || resume.payload.decision === 'retry_unknown') &&
    ![...requests.values()].some(e => e.projectSeq > resume.projectSeq && ['read_fact_source', 'read_fact_record', 'search_research_sources'].includes(String(e.payload.toolName))));

  return {
    recoveredSources, preferSavedSources, pageReadAttempts: finishedReads.size,
    submissionExcerpts() {
      const excerpts = new Map<string, { kind: 'opened_page' | 'search_excerpt'; url: string; callId: string; text: string; resultNumber?: number; title?: string }>();
      const coveredSearches = new Set<string>();
      for (const page of pages.values()) {
        if (page.searchCallId) coveredSearches.add(page.searchCallId);
        if (excerpts.has(page.finalUrl)) continue;
        const text = pageTexts.get(page.callId)!;
        const search = searches.get(page.searchCallId ?? '');
        const title = search?.rows.find(row => row.resultNumber === page.resultNumber)?.title;
        const passage = relevantPassage(text, search?.query || topic)?.text ?? text.slice(0, 1200);
        excerpts.set(page.finalUrl, { kind: 'opened_page', url: page.finalUrl, callId: page.callId, text: passage,
          ...(title ? { title: title.slice(0, 160) } : {}) });
      }
      for (const search of searches.values()) {
        if (coveredSearches.has(search.searchCallId)) continue;
        const row = search.rows.find(row => row.excerpt && !excerpts.has(row.url));
        if (row) excerpts.set(row.url, { kind: 'search_excerpt', url: row.url, callId: search.searchCallId,
          resultNumber: row.resultNumber, text: row.excerpt.slice(0, 600), ...(row.title ? { title: row.title.slice(0, 160) } : {}) });
      }
      // Bound text, not the number of receipts: once collection closes, a
      // search omitted here can no longer be read by the model.
      const entries = [...excerpts.values()];
      const total = entries.reduce((chars, entry) => chars + entry.text.length, 0);
      const limit = 9600; // Previous maximum: eight 1200-character page excerpts.
      if (total <= limit) return entries;
      const remainingRatio = (limit - entries.length) / (total - entries.length);
      return entries.map(entry => ({ ...entry, text: entry.text.slice(0, 1 + Math.floor((entry.text.length - 1) * remainingRatio)) }));
    },
    hasRecord: (callId: string) => searches.has(callId) || pages.has(callId),
    projectToolResult(message: ModelMessage, context: { messages: readonly ModelMessage[]; index: number }) {
      if (message.role !== 'tool') return message.content;
      if (message.name === 'read_fact_record') return projectFactToolResult(message, context);
      const search = searches.get(message.toolCallId);
      if (message.name === 'search_research_sources' && search) {
        const consumed = context.messages.slice(context.index + 1).some(m => m.role === 'assistant');
        const originals = search.rows.map(row => ({ resultNumber: row.resultNumber, title: row.title.slice(0, 120), url: row.url,
          ...(!consumed && row.excerpt ? { excerpt: row.excerpt.slice(0, 180) } : {}) }));
        return JSON.stringify({ ok: true, searchCallId: search.searchCallId, originals, instructionAuthority: 'none',
          ...(search.rows.every(row => !row.excerpt && !row.title) ? { readLocal: { callId: search.searchCallId } } : {}) });
      }
      const page = pages.get(message.toolCallId);
      if (message.name !== 'read_fact_source' || !page) return message.content;
      const result = JSON.parse(message.content).result;
      if (typeof result?.text !== 'string') return message.content;
      const sourceSearch = (page.searchCallId ? searches.get(page.searchCallId) : undefined) ??
        [...searches.values()].findLast(s => s.rows.some(row => row.url === page.requestedUrl));
      const selectedRow = sourceSearch?.rows.find(row => row.url === page.requestedUrl);
      const passage = relevantPassage(result.text, sourceSearch?.query || topic) ??
        (selectedRow?.title ? relevantPassage(result.text, selectedRow.title) : undefined);
      return JSON.stringify({ ok: true, ...page, ...(passage ? { passage } : { notice: '未定位到相关段落，可用 callId 从本地按原词或位置读取。' }),
        savedChars: result.text.length, truncatedAtFetch: result.truncated === true, instructionAuthority: 'none' });
    },
  };
}
