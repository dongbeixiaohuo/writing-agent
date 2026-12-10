import { load } from 'cheerio'
import { RESEARCH_BATCH_SEARCH_ORIGIN, savedNumberedSearchResults } from '../../application/src/fact-search.js'
import type { ArtifactVersion, DomainEvent } from '../../writing-core/src/index.js'
import type { ResearchLedgerView } from './protocol.js'
import { isSearchProvider, searchProviderName } from '../../writing-core/src/search-providers.js'
import { explainRunFailure } from './run-failure-explanation.js'

type Search = NonNullable<ResearchLedgerView['searches']>[number]
type Result = Search['results'][number]

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

export function searchReceiptDetails(value: unknown) {
  const envelope = record(value)
  const result = envelope?.ok === true ? record(envelope.result) : undefined
  const error = record(envelope?.error)
  const attempts = result?.attempts ?? record(error?.details)?.attempts
  const failureCode = result?.mode === 'unavailable' && typeof result.failureCode === 'string' ? result.failureCode : undefined
  const serviceResults = Array.isArray(attempts) ? attempts.slice(0, 8).flatMap(value => {
    const attempt = record(value)
    if (!isSearchProvider(attempt?.provider)) return []
    const label = searchProviderName(attempt.provider)
    if (attempt.status === 'completed') return [`${label} 返回了结果`]
    if (attempt.status !== 'failed') return []
    const code = typeof attempt.errorCode === 'string' ? attempt.errorCode : null
    const reason = explainRunFailure({ kind: 'tool', status: 'failed', technicalName: 'search_research_sources', errorCode: code })
    return [`${label} · ${reason.title}`]
  }) : []
  return { failureCode, serviceResults }
}

export function sourceWebAddress(raw: unknown): string | null {
  if (typeof raw !== 'string' || !URL.canParse(raw)) return null
  const url = new URL(raw)
  return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? raw : null
}

// Search providers can return HTML fragments in both titles and excerpts.
// Format only the view; saved excerpts still anchor evidence and replay.
export function researchSourceDisplayText(value: string): string {
  const markup = value.replace(/(?:&lt;|&#60;|&#x3c;)(\/?[a-z][\w:-]*(?:\s[^<>&]*?)?\/?)(?:&gt;|&#62;|&#x3e;)/giu, '<$1>')
  if (!/<\/?[a-z][\w:-]*(?:\s[^<>]*|\/)?>|<!--/iu.test(markup)) return value

  // Fragment parsing keeps cells and surrounding excerpt text in source order,
  // even when the search service starts or stops partway through a table.
  const complete = markup
    .replace(/<(?:\/?[a-z][\w:-]*(?:\s[^<>]*)?)?$/iu, '')
    .replace(/<tr\b/giu, '\n$&')
  const $ = load(complete, { xml: { xmlMode: false } }, false)
  $('script, style, template, iframe, object, embed, noscript, svg, math').remove()
  $('br').replaceWith('\n')
  $('td, th').filter((_, cell) => $(cell).next().is('td, th')).append(' ｜ ')
  $('tr, table, p, div, li, blockquote, h1, h2, h3, h4, h5, h6').append('\n')
  return $.root().text().split(/\r?\n/u).map(line => line.replace(/[\t\u00a0 ]+/gu, ' ').trim()).filter(Boolean).join('\n')
}

function sourceResult(value: unknown): Result[] {
  const row = record(value)
  const url = sourceWebAddress(row?.url)
  if (!row || !url) return []
  const title = typeof row.title === 'string' ? researchSourceDisplayText(row.title) : ''
  return [{ title: title || new URL(url).hostname, url,
    excerpt: typeof row.excerpt === 'string' ? researchSourceDisplayText(row.excerpt).slice(0, 180) : '' }]
}

/** A later supplement or another run must never change what the author sees for a saved ledger. */
export function researchSearchesForLedger(events: readonly DomainEvent[], ledger: Pick<ArtifactVersion, 'actor' | 'projectId' | 'createdEventSeq'>): Search[] {
  const runId = ledger.actor.kind === 'agent' && ledger.actor.runId
  if (!runId) return []
  const history = events.filter(e => e.runId === runId && e.projectId === ledger.projectId && e.projectSeq < ledger.createdEventSeq)
  const dispatchedStage = (e: DomainEvent) => {
    const envelope = record(e.payload.result)
    const handoff = record(record(envelope?.result)?.collaboration)
    return e.type === 'tool.completed' && envelope?.ok === true && envelope.toolName === 'director_decide' && handoff?.status === 'dispatched' ? handoff.stage : undefined
  }
  const start = history.findLastIndex(e => dispatchedStage(e) !== undefined)
  if (start < 0 || dispatchedStage(history[start]!) !== 'research') return []
  const segment = history.slice(start + 1)
  const searches = new Map<string, Search>()
  const queries = new Map<string, string>()
  for (const event of segment) {
    const envelope = record(event.payload.result)
    const payload = record(envelope?.result)
    // The parent receipt includes cache hits and queries that never went out.
    if (event.type === 'tool.completed' && envelope?.ok === true && envelope.toolName === 'run_research_searches' && Array.isArray(payload?.searches)) {
      for (const item of payload.searches) {
        const row = record(item)
        if (!row || typeof row.query !== 'string') continue
        const status = row.status
        if (status !== 'completed' && status !== 'reused' && status !== 'skipped' && status !== 'failed') continue
        const reason = typeof row.reason === 'string' ? explainRunFailure({ kind: 'tool', status: 'failed',
          technicalName: 'search_research_sources', errorCode: row.reason }).title : undefined
        searches.set(row.query, { query: row.query, status, results: Array.isArray(row.originals) ? row.originals.flatMap(sourceResult) : [],
          ...(reason ? { reason } : {}) })
      }
    }
  }
  // A deadline can return the ledger before the parent receipt. Use settled child receipts in that case.
  for (const event of segment) {
    if (event.payload.origin !== RESEARCH_BATCH_SEARCH_ORIGIN || event.payload.toolName !== 'search_research_sources') continue
    const query = record(event.payload.arguments)?.query
    if (event.type === 'tool.requested' && typeof query === 'string') queries.set(event.operationId, query)
    const sent = queries.get(event.operationId)
    if (!sent || (event.type !== 'tool.completed' && event.type !== 'tool.failed') ||
        record(event.payload.result)?.callId !== event.payload.callId) continue
    const { serviceResults } = searchReceiptDetails(event.payload.result)
    const saved = searches.get(sent)
    if (saved) {
      if (serviceResults.length) searches.set(sent, { ...saved, serviceResults })
      continue
    }
    const rows = savedNumberedSearchResults([{ ...event, runId }]).flatMap(sourceResult)
    searches.set(sent, { query: sent, status: rows.length ? 'completed' : 'failed', results: rows,
      ...(serviceResults.length ? { serviceResults } : {}) })
  }
  return [...searches.values()]
}
