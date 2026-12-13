import { createHash } from 'node:crypto';
import type { ArtifactVersion, MaterialRecord, StoragePort } from '../../writing-core/src/index.js';
import { resolveSavedNumberedSearchResult, savedNumberedSearchResults, searchDayHint } from './fact-search.js';
import { intakeSearchReceipts } from './intake-research.js';
import type { SessionStore } from '../../runtime/session/src/index.js';
import { coversInspirationReference, sourceArticleReferences, type SourceArticleMaterial } from './source-article-writing.js';

const MAX_FULL_READINGS = 4;
// Keep the planner and draft bookmark resolver in step with the research selector.
export const MAX_SELECTED_RESEARCH_SOURCES = 6;
const MAX_READING_CHARACTERS = 20_000;
// Also identifies the same timeout receipts in existing ledgers.
export const UNSELECTED_RESEARCH_BOUNDARY = '尚未经资料员选材，只作线索。';
export const SELECTED_RESEARCH_EXCERPT_LIMIT = 900;

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function sourceKey(url: string): string {
  try { const parsed = new URL(url); parsed.hash = ''; return parsed.href; } catch { return url; }
}

export interface ResearchReading {
  url: string;
  finalUrl: string;
  text: string;
  bodyHash: string;
  truncated: boolean;
  instructionAuthority: 'none';
  sourceType?: 'search_excerpt';
  sourceTitle?: string;
  publishedDate?: string;
  useBoundary?: string;
  candidateOnly?: true;
  supplementEvidence?: { kind: 'documented_rule' | 'calculation_example' | 'reported_context'; useBoundary: string };
}

const readingStatusPrefixes = [
  '仅为本轮搜索保存的报道摘录，未独立打开原文。按摘录写明报道/调查及受访样本，不推成总体统计；关键数字在终稿按需核实。',
  '本轮留存的搜索摘录，未独立打开原文。只使用摘录明确记载的公开入口、材料和适用范围，不补写界面路径或受理承诺。',
  '仅见搜索摘录，未核对网页全文。',
  '只反映所引材料的记载。',
];

export function writingSourceBoundary(value: string): string {
  let boundary = value.trim();
  for (const prefix of readingStatusPrefixes) {
    if (boundary.startsWith(prefix)) boundary = boundary.slice(prefix.length).trimStart();
  }
  return boundary;
}

export function writingSourceReading(reading: ResearchReading): ResearchReading {
  const { useBoundary, ...source } = reading;
  if (source.sourceType === 'search_excerpt' && !searchDayHint(source.publishedDate)) delete source.publishedDate;
  const boundary = writingSourceBoundary(useBoundary ?? '');
  return boundary ? { ...source, useBoundary: boundary } : source;
}

function readingLeads(ledgerContent: string) {
  let ledger: Record<string, unknown> | null;
  try { ledger = object(JSON.parse(ledgerContent)); } catch { return []; }
  if (!Array.isArray(ledger?.claims)) return [];
  return ledger.claims.map(object).flatMap(row => (row?.claim_type === 'case_report' || row?.claim_type === 'action_step') &&
    typeof row.source_url === 'string' && typeof row.source_quote === 'string' && row.source_quote.trim().length >= 12 &&
    typeof row.claim_text === 'string' && row.claim_text.trim() && typeof row.evidence_id === 'string' && row.evidence_id &&
    !String(row.use_boundary ?? '').trimEnd().endsWith(UNSELECTED_RESEARCH_BOUNDARY)
    ? [{ type: row.claim_type, url: row.source_url, quote: row.source_quote, status: row.verification_status,
      lead: { evidenceId: row.evidence_id, note: row.claim_text.trim().slice(0, 220) } }] : []);
}

/** A narrative brief may still be a discussion of a survey. Require a case
 * the selector actually chose and that the writer can read in this packet. */
export function hasReportedCase(readings: readonly ResearchReading[], ledgerContent: string): boolean {
  const cases = readingLeads(ledgerContent).filter(row => row.type === 'case_report');
  return readings.some(source => source.sourceType === 'search_excerpt' && !source.candidateOnly &&
    cases.some(row => (row.url === source.url || row.url === source.finalUrl) && source.text.includes(row.quote)));
}

// Commentary can depend on a reported event without becoming a narrative.
// Only use excerpts actually selected and backed by a saved receipt.
export function eventReports(readings: readonly ResearchReading[], ledgerContent: string) {
  const rows = readingLeads(ledgerContent).filter(row => row.status === 'search_excerpt');
  const reports = readings.flatMap(source => {
    if (source.candidateOnly || source.sourceType !== 'search_excerpt') return [];
    const row = rows.find(r => (r.url === source.url || r.url === source.finalUrl) && source.text.includes(r.quote));
    return row ? [{ source, type: row.type, ...row.lead }] : [];
  });
  return reports.some(r => r.type === 'case_report' && /(?:\d{1,2}月\d{1,2}[日号]|近日|当地时间|当天|日前|事发|现场|将于|发起联署|发表声明|记者获悉)/u.test(r.source.text + '\n' + r.note))
    ? reports.slice(0, MAX_SELECTED_RESEARCH_SOURCES) : [];
}

// Two bookmarks can refer to different slices of the same short receipt.
// Keep the context that distinguishes the date of a report from the event,
// and who spoke from who signed. Never enlarge an unrelated user source.
export function eventDraftReadings(selected: ResearchReading[], reports: ReturnType<typeof eventReports>) {
  const matched = selected.map(reading => reports.find(({ source }) =>
    source.url === reading.url && source.text.includes(reading.text))?.source ?? reading);
  return fitResearchReadings([...new Set([...matched, ...reports.map(r => r.source)])]);
}

const eventSentences = new Intl.Segmenter('zh', { granularity: 'sentence' });

// Give editors a couple of actual sentences for each selected event, not the
// entire ledger or the planner's interpretation. Include later lines even
// when the evidence index stopped halfway through a sentence.
export function eventReferences(reports: ReturnType<typeof eventReports>, body: string) {
  const family = new Set(body.match(/父亲|母亲|父母|妻子|丈夫|儿子|女儿|子女|兄弟|姐妹/gu) ?? []);
  return reports.flatMap(({ source, evidenceId, note }) => {
    const terms = [...new Set([...note.matchAll(/(?=([\p{L}\p{N}]{3}))/gu)].map(m => m[1]!))];
    const lines = [...eventSentences.segment(source.text)].flatMap(m => {
      const text = m.segment.trim();
      if (text.length < 9 || text.length > 340 || !/[。！？.!?][”」’"』]?$/.test(text)) return [];
      const score = Math.min(10, terms.filter(t => text.includes(t)).length) +
        Math.min(2, [...family].filter(role => text.includes(role)).length) * 9 +
        (/(?:要求|提出|呼吁|发起|回应|举行|抵达|取消|延期|呼籲|舉行|planned|announced|turned out|cancelled)/iu.test(text) ? 4 : 0) +
        Math.min(4, [...text.matchAll(/(?=([\p{L}\p{N}]{5}))/gu)].filter(p => body.includes(p[1]!)).length);
      return score ? [{ text, score, index: m.index }] : [];
    });
    const selected = lines.sort((a, b) => b.score - a.score).slice(0, 2).sort((a, b) => a.index - b.index);
    return selected.map(({ text }) => ({ evidence_id: evidenceId, text, publishedDate: searchDayHint(source.publishedDate) }));
  });
}

// Short comparisons only. A later paraphrase can be right when the first
// mention reverses two people. A date can modify a plan, not the act of planning.
export function storyReferences(ledger: ArtifactVersion | null, body: string,
  actions: readonly { earlier: string }[], titleSourceIds?: ReadonlySet<string>) {
  if (ledger?.kind !== 'evidence' || ledger.actor.kind !== 'agent' || ledger.actor.id !== 'writing-pack/researcher') return [];
  const lines = readingLeads(ledger.content).flatMap(row => row.type === 'case_report' &&
    row.status === 'search_excerpt' && row.quote.length <= SELECTED_RESEARCH_EXCERPT_LIMIT &&
    (!titleSourceIds || titleSourceIds.has(row.lead.evidenceId))
    ? (row.quote.match(/[^。！？\r\n]+[。！？]/gu) ?? []).filter(text => text.length <= 160)
      .map(text => ({ evidence_id: row.lead.evidenceId, text: text.trim() })) : []);
  if (!lines.length) return [];
  const references = new Map<string, typeof lines[number]>();
  for (const { earlier } of actions) {
    const phrases = [...earlier.matchAll(/(?=(\p{Script=Han}{6}))/gu)].map(m => m[1]!);
    const best = lines.map(line => ({ line, score: phrases.filter(word => line.text.includes(word)).length }))
      .sort((a, b) => b.score - a.score)[0];
    if (best?.score) references.set(best.line.text, best.line);
  }
  // Dates alone can crowd the human story out of the headline. Include
  // exchanges still present in this body, preserving the original subject.
  const exchange = /(?:给|替|帮|委托|交还|转交|受托|送去|收到|送来)/u;
  const dated: typeof lines = [];
  for (const line of lines) {
    const dates = new Set(line.text.match(/(?:\d{4}年)?\d{1,2}月(?:\d{1,2}日)?|\d{4}年|\d{1,2}日/gu));
    const confusingDate = dates.size > 1 && [...dates].some(date => body.includes(date));
    const interaction = titleSourceIds && exchange.test(line.text);
    if ((!confusingDate && !interaction) || references.has(line.text) ||
        ![...line.text.matchAll(/(?=([\p{L}\p{N}]{7}))/gu)].some(m => body.includes(m[1]!))) continue;
    if (interaction && references.size < 3) references.set(line.text, line);
    else if (confusingDate) dated.push(line);
  }
  for (const line of dated) {
    if (references.size >= 4) break;
    if (!references.has(line.text)) references.set(line.text, line);
  }
  return [...references.values()].slice(0, 4);
}

/** Index cases and possible actions separately. A proposed action is not an observed outcome. */
export function outlineSourceReadings(readings: readonly ResearchReading[], ledgerContent: string) {
  const leads = readingLeads(ledgerContent);
  return readings.map(writingSourceReading).map(source => {
    if (source.candidateOnly) return source;
    const visible = leads.filter(row => (row.url === source.url || row.url === source.finalUrl) && source.text.includes(row.quote));
    const caseLeads = visible.filter(row => row.type === 'case_report').slice(0, 2).map(row => row.lead);
    const actionLeads = visible.filter(row => row.type === 'action_step').slice(0, 2 - caseLeads.length).map(row => row.lead);
    return { ...source, ...(caseLeads.length ? { caseLeads } : {}), ...(actionLeads.length ? { actionLeads } : {}) };
  });
}

/** Keep the full-page cap. The last two places are for verified search receipts only. */
export function fitResearchReadings(readings: readonly ResearchReading[]): ResearchReading[] {
  const selected: ResearchReading[] = [];
  let remaining = MAX_READING_CHARACTERS;
  for (const reading of readings) {
    if (!remaining || selected.length === MAX_SELECTED_RESEARCH_SOURCES) break;
    if (selected.length >= MAX_FULL_READINGS && (reading.sourceType !== 'search_excerpt' || reading.candidateOnly)) continue;
    const text = reading.text.slice(0, remaining);
    selected.push(text === reading.text ? reading : { ...reading, text, truncated: true });
    remaining -= text.length;
  }
  return selected;
}

export function hasBonusCalculationDetails(text: string) {
  const payoff = '奖金|绩效工资|奖励(?:比例|基数|(?:的)?(?:分配)?方案)|奖池|13薪';
  const factor = '系数|权重|提成|奖励比例|达成率|乘以|计算公式|×';
  const link = '[^。！？；;\n]{0,110}';
  return /基数|奖池|奖金包|目标奖|年度总收益|毛利额|部门绩效|个人(?:绩效|综合系数)|考核等级/u.test(text) &&
    new RegExp(`(?:${payoff})${link}(?:${factor})|(?:${factor})${link}(?:${payoff})`, 'u').test(text);
}

/** Keep the selected quote verbatim with nearby source context. */
export function readingExcerpt(reading: ResearchReading, quote?: string, around = 350): ResearchReading {
  // A second cut inside a short selected passage can separate an action
  // from its date, witness or outcome. Multiple bookmarks then share one copy.
  if (quote && reading.sourceType === 'search_excerpt' && !reading.candidateOnly &&
    reading.text.length <= SELECTED_RESEARCH_EXCERPT_LIMIT) return reading;
  const index = quote ? reading.text.indexOf(quote) : 0;
  if (index < 0) return reading;
  const start = Math.max(0, index - around);
  const end = Math.min(reading.text.length, index + (quote?.length ?? around) + around);
  const text = reading.text.slice(start, end);
  return { ...reading, text, truncated: reading.truncated || text.length !== reading.text.length };
}

// Only for retrieving context. Do not rewrite the text, the evidence id or
// the quote used for verification when a heading drops a classifier.
const contextText = (text: string) => text.replace(/(\d)个(?=\p{Script=Han})/gu, '$1');

/** A narrative can refer to a later development without quoting it. Surface
 * a matching selected report as context, never as a new bookmark or proof. */
export function narrativeContext(bookmarked: ResearchReading[], available: readonly ResearchReading[], ledger: string,
  passages: readonly string[]): ResearchReading[] {
  if (!bookmarked.length || !passages.length) return bookmarked;
  const used = new Set(bookmarked.map(source => source.url));
  const cases = readingLeads(ledger).filter(row => row.type === 'case_report' && row.quote.length <= SELECTED_RESEARCH_EXCERPT_LIMIT);
  const pool = available.flatMap(source => {
    if (source.sourceType !== 'search_excerpt' || source.candidateOnly || used.has(source.url)) return [];
    const item = cases.find(row => (row.url === source.url || row.url === source.finalUrl) && source.text.includes(row.quote));
    if (!item) return [];
    used.add(source.url);
    return [source.text === item.quote ? source : { ...source, text: item.quote, truncated: true }];
  });
  const result = [...bookmarked];
  const visible = result.map(source => contextText(source.text));
  for (const passage of passages) {
    if (!pool.length || result.length >= Math.min(MAX_SELECTED_RESEARCH_SOURCES, bookmarked.length + 2)) break;
    const missing = [...contextText(passage).matchAll(/(?=([\p{L}\p{N}]{6}))/gu)].map(match => match[1]!)
      .filter(phrase => !visible.some(text => text.includes(phrase)));
    const best = pool.map((source, index) => {
      const text = contextText(source.text);
      return { index, text, score: missing.filter(phrase => text.includes(phrase)).length };
    }).sort((a, b) => b.score - a.score)[0];
    if (best?.score) {
      result.push(pool.splice(best.index, 1)[0]!);
      visible.push(best.text);
    }
  }
  return result;
}

/** Keep the passages the researcher actually read. A claim table is an index,
 * not a replacement for the people, sequence and detail in the source. */
export function researchReadings(storage: Pick<SessionStore, 'listRunEvents'> & Partial<Pick<StoragePort, 'getArtifactVersion'>>, projectId: string, research: ArtifactVersion | null,
  materials: readonly MaterialRecord[] = [], includeAuthorizedSnapshots = false, preferActionExcerpts = false,
  responseArticles: readonly SourceArticleMaterial[] = [], inspirationArticles: readonly SourceArticleMaterial[] = []) {
  const responseReadings = fitResearchReadings(responseArticles.filter(material => material.projectId === projectId).flatMap(material => {
    const source = sourceArticleReferences([material])[0]!;
    return material.content ? [{ url: source.url, finalUrl: source.url, text: material.content,
      bodyHash: material.hash, truncated: false, instructionAuthority: 'none' as const,
      ...(source.title ? { sourceTitle: source.title } : {}) }] : [];
  }));
  if (!research || research.projectId !== projectId || research.kind !== 'evidence' || research.actor.kind !== 'agent' ||
      research.actor.id !== 'writing-pack/researcher') return responseReadings;
  let ledger: Record<string, unknown> | null;
  try { ledger = object(JSON.parse(research.content)); } catch { return responseReadings; }
  const sourceRows = (Array.isArray(ledger?.sources) ? ledger.sources : []).map(object);
  const claims = (Array.isArray(ledger?.claims) ? ledger.claims : []).map(object);
  // Only a program-bound parent of this evidence version may supply older search receipts.
  // Same-run supplements already have those receipts in their event prefix.
  let version: ArtifactVersion = research;
  let baseId = ledger?.supplementBaseVersionId;
  const cutoffs = new Map([[research.actor.runId, research.createdEventSeq]]);
  let retainedIds: Set<unknown> | undefined;
  while (typeof baseId === 'string' && version.parentVersionIds.includes(baseId)) {
    const parent = storage.getArtifactVersion?.(baseId);
    if (!parent || parent.kind !== 'evidence' || parent.projectId !== projectId || parent.createdEventSeq >= version.createdEventSeq ||
        parent.actor.kind !== 'agent' || parent.actor.id !== 'writing-pack/researcher') break;
    const parentLedger = JSON.parse(parent.content);
    retainedIds ??= new Set(parentLedger.claims.map((row: { evidence_id: string }) => row.evidence_id));
    if (!cutoffs.has(parent.actor.runId)) cutoffs.set(parent.actor.runId, parent.createdEventSeq);
    version = parent;
    baseId = parentLedger.supplementBaseVersionId;
  }
  if (retainedIds) {
    // Place the newly selected evidence for this specific gap before background when fitting the packet.
    claims.sort((a, b) => Number(retainedIds.has(a?.evidence_id)) - Number(retainedIds.has(b?.evidence_id)));
  }
  const urls = new Set([...sourceRows, ...claims]
    .map(row => row?.source_url).filter((url): url is string => typeof url === 'string').map(sourceKey));
  const events = [...cutoffs].flatMap(([runId, before]) => storage.listRunEvents(runId)
    .filter(e => e.projectId === projectId && e.runId === runId && e.projectSeq < before));
  if (cutoffs.size > 1) events.sort((a, b) => a.projectSeq - b.projectSeq);
  const requests = new Map(events.filter(e => e.type === 'tool.requested' && e.payload.actor === 'research' &&
    e.payload.toolName === 'read_fact_source').map(e => [e.operationId, e]));
  const requestedUrls = new Map([...requests].map(([operationId, request]) => {
    const args = object(request.payload.arguments);
    const url = args?.searchCallId !== undefined || args?.resultNumber !== undefined
      ? resolveSavedNumberedSearchResult(events.filter(event => event.runId === request.runId && event.projectSeq < request.projectSeq), args.searchCallId, args.resultNumber)?.url
      : typeof args?.url === 'string' ? args.url : undefined;
    return [operationId, url];
  }));
  const searched = savedNumberedSearchResults(events).filter(source => source.searchTool === 'search_research_sources');
  for (const runId of cutoffs.keys()) {
    searched.push(...intakeSearchReceipts(storage, events.filter(e => e.runId === runId)));
  }
  const quotes = claims.flatMap(claim => {
    const url = claim?.source_url ?? sourceRows.find(row => row?.source_id === claim?.source_id)?.source_url;
    const quote = claim?.source_quote;
    const kind = claim?.claim_type;
    return typeof url === 'string' && typeof quote === 'string' && quote.trim().length >= 12 ? [{
      url, quote, boundary: typeof claim?.use_boundary === 'string' ? claim.use_boundary.trim() : '',
      action: kind === 'action_step' || kind === 'complaint_procedure', caseReport: kind === 'case_report',
      searchExcerpt: claim?.verification_status === 'search_excerpt',
    }] : [];
  });
  // A query may be absent from a ledger URL only when the saved excerpt
  // independently matches the ledger's exact quote at the same article path.
  const sameArticle = (left: string, right: string) => {
    if (sourceKey(left) === sourceKey(right)) return true;
    try {
      const a = new URL(left), b = new URL(right);
      return a.origin === b.origin && a.pathname === b.pathname && a.pathname !== '/' && (!a.search || !b.search);
    } catch { return false; }
  };
  const fromSearch = (url: string, quote: string) => {
    const matches = searched.filter(source => sameArticle(source.url, url) && source.excerpt.includes(quote));
    return matches.find(source => sourceKey(source.url) === sourceKey(url)) ??
      (new Set(matches.map(source => sourceKey(source.url))).size === 1 ? matches[0] : undefined);
  };
  let passages: ResearchReading[] = [];
  const seen = new Set<string>();
  let remaining = MAX_READING_CHARACTERS;
  for (const event of [...events].reverse()) {
    if (event.type !== 'tool.completed') continue;
    const request = requests.get(event.operationId), envelope = object(event.payload.result), result = object(envelope?.result);
    const url = requestedUrls.get(event.operationId);
    if (!request || envelope?.ok !== true || envelope.toolName !== 'read_fact_source' || envelope.runId !== event.runId || request.runId !== event.runId ||
        envelope.operationId !== event.operationId || envelope.callId !== event.payload.callId || request.payload.callId !== event.payload.callId ||
        request.payload.requestId !== event.payload.requestId || request.projectSeq >= event.projectSeq ||
        typeof url !== 'string' || seen.has(sourceKey(url)) || result?.requestedUrl !== url ||
        typeof result.finalUrl !== 'string' || typeof result.text !== 'string' || typeof result.bodyHash !== 'string' ||
        result.instructionAuthority !== 'none') continue;
    const pageText = result.text;
    if (!urls.has(sourceKey(url)) && !urls.has(sourceKey(result.finalUrl)) &&
        !quotes.some(item => fromSearch(item.url, item.quote)?.url === url && pageText.includes(item.quote))) continue;
    const text = pageText.slice(0, remaining);
    if (!text) continue;
    passages.push({ url, finalUrl: result.finalUrl, text, bodyHash: result.bodyHash,
      truncated: result.truncated === true || text.length !== result.text.length, instructionAuthority: 'none' });
    seen.add(sourceKey(url)); remaining -= text.length;
    if (!remaining || passages.length === MAX_FULL_READINGS) break;
  }
  passages.reverse();
  // For a confirmed direction, authorized snapshots remain usable even if
  // research left them out of the ledger. Other scopes use matched sources.
  const inspirationIds = new Set(inspirationArticles.map(material => material.id));
  const inspirationSnapshots: ResearchReading[] = [];
  for (const material of materials) {
    const url = material.sourceReference;
    if (material.projectId !== projectId || !url || (!includeAuthorizedSnapshots && !urls.has(sourceKey(url))) || seen.has(sourceKey(url)) ||
        !(material.sourceKind === 'web_snapshot' || material.role === 'source_verified') ||
        !remaining || passages.length === MAX_FULL_READINGS) continue;
    const text = material.content.slice(0, remaining);
    if (!text) continue;
    const reading: ResearchReading = { url, finalUrl: url, text, bodyHash: createHash('sha256').update(material.content).digest('hex'),
      truncated: text.length !== material.content.length, instructionAuthority: 'none' };
    if (inspirationIds.has(material.id)) {
      inspirationSnapshots.push(reading);
      continue;
    }
    passages.push(reading);
    seen.add(sourceKey(url)); remaining -= text.length;
  }
  const savedExcerpt = ({ url, quote, action, searchExcerpt, boundary }: typeof quotes[number], limit: number): ResearchReading | undefined => {
    const explicitlyBound = searchExcerpt && searched.find(source => source.url === url && source.excerpt.includes(quote));
    const source = explicitlyBound || fromSearch(url, quote);
    if (!source || passages.some(reading => sameArticle(reading.url, source.url))) return;
    if (!explicitlyBound && !events.some(event => {
      if (event.type !== 'tool.failed') return false;
      const request = requests.get(event.operationId);
      const url = requestedUrls.get(event.operationId);
      return request !== undefined && source.searchSeq < request.projectSeq && request.projectSeq < event.projectSeq &&
        typeof url === 'string' && sameArticle(url, source.url);
    })) return;
    // A recap can be retained for one independently sourced passage. Keep its other text out of the handoff.
    const retained = inspirationArticles.some(reference => coversInspirationReference(source.title, source.excerpt, reference))
      ? quote : source.excerpt;
    const text = retained.slice(0, Math.min(4000, limit));
    if (!text.includes(quote)) return;
    return { url: source.url, finalUrl: source.url, text, bodyHash: createHash('sha256').update(text).digest('hex'),
      truncated: true, instructionAuthority: 'none', sourceType: 'search_excerpt',
      ...(source.title ? { sourceTitle: source.title.slice(0, 200) } : {}),
      ...(source.publishedDate ? { publishedDate: source.publishedDate.slice(0, 100) } : {}),
      ...(boundary.endsWith(UNSELECTED_RESEARCH_BOUNDARY) ? { candidateOnly: true as const } : {}),
      useBoundary: [action && preferActionExcerpts
        ? '本轮留存的搜索摘录，未独立打开原文。只使用摘录明确记载的公开入口、材料和适用范围，不补写界面路径或受理承诺。'
        : '仅为本轮搜索保存的报道摘录，未独立打开原文。按摘录写明报道/调查及受访样本，不推成总体统计；关键数字在终稿按需核实。', boundary].filter(Boolean).join('\n') };
  };
  if (preferActionExcerpts) {
    // A source for the actual step can take one slot from previously read background.
    for (const entry of quotes.filter(entry => entry.action)) {
      const action = savedExcerpt(entry, 4000);
      if (!action) continue;
      const hasPracticalQuote = (reading: ResearchReading) => Number(quotes.some(item =>
        (item.action || item.caseReport) && sameArticle(item.url, reading.url) && reading.text.includes(item.quote)));
      passages.sort((left, right) => hasPracticalQuote(right) - hasPracticalQuote(left));
      passages = fitResearchReadings([action, ...passages]);
      remaining = MAX_READING_CHARACTERS - passages.reduce((total, reading) => total + reading.text.length, 0);
      break;
    }
  }
  for (const entry of quotes) {
    if (!remaining || passages.length === MAX_SELECTED_RESEARCH_SOURCES) break;
    if (passages.length >= MAX_FULL_READINGS && (!entry.searchExcerpt || entry.boundary.endsWith(UNSELECTED_RESEARCH_BOUNDARY))) continue;
    const excerpt = savedExcerpt(entry, remaining);
    if (!excerpt) continue;
    passages.push(excerpt);
    remaining -= excerpt.text.length;
  }
  if (!responseReadings.length) return inspirationSnapshots.length ? fitResearchReadings([...passages, ...inspirationSnapshots]) : passages;
  const responseUrls = new Set(responseReadings.map(reading => sourceKey(reading.url)));
  return fitResearchReadings([...responseReadings, ...passages.filter(reading => !responseUrls.has(sourceKey(reading.url)))]);
}
