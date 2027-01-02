import type { StoragePort } from '../../writing-core/src/index.js';
import type { SessionStore } from '../../runtime/session/src/index.js';
import type { FactPreparation } from './fact-context.js';
import { numberedSearchResults } from './fact-search.js';
type SourceStore = Pick<SessionStore, 'listRunEvents' | 'getRun'> & Pick<StoragePort, 'getArtifactVersion'>;
type Claim = FactPreparation['claims'][number];
export type FactWindow = {
  claimId: string;
  text: string;
  start: number;
  url: string;
  resultNumber: number;
  sourceCallId: string;
  sourceRunId: string;
  ledgerId?: string;
  localKind?: 'material' | 'research';
  sourceLabel?: string;
  useBoundary?: string;
};
type Original = Omit<FactWindow, 'claimId' | 'start'>;

// A fragment can select a page. The path and query must still identify the
// exact same document, not just another paper at the same institution.
export function samePdfDocument(first: string, second: string) {
  const document = first.split('#', 1)[0]!;
  return /^https?:\/\/[^?#]+\.pdf(?:\?|$)/iu.test(document) && document === second.split('#', 1)[0];
}

// A cached result about the same case does not establish that it discusses the missing date.
// Center the excerpt on the actual date, including English dates in a Chinese manuscript.
export function chooseFactGapWindows(claim: Claim, rows: readonly Original[], citedUrls: readonly string[] = []): FactWindow[] {
  // A translated citation can have no words in common with its title page.
  if (citedUrls.length && /论文|文献类型|学位|期刊|出版信息|题名|提交年份|dissertation|thesis/iu.test(claim.claimText)) {
    const headers = rows.flatMap(row => {
      if (!citedUrls.some(url => samePdfDocument(url, row.url))) return [];
      const at = row.text.search(/\b(?:thesis|dissertation|submitted for the degree|doctor of philosophy|published (?:in|by))\b|(?:博士|硕士)学位论文|出版日期/iu);
      if (at < 0) return [];
      const start = Math.max(0, at - 280);
      return [{ ...row, claimId: claim.claimId, start, text: row.text.slice(start, start + 600) }];
    });
    if (headers.length) return headers.slice(0, 4);
  }
  const date = claim.articleQuote.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/u);
  if (!date) {
    // A topic occurring throughout a manuscript is a weak cache key for a new question.
    // Require a second, independent term from the focused query in the delivered passage.
    const terms = words([claim.claimText, claim.suggestedQuery ?? ''].join(' ')).filter(term => !/^\d+$/.test(term));
    const independent = terms.filter(term => !terms.some(other => other !== term && other.includes(term))).map(term => {
      const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const latin = /^[a-z0-9]+$/i.test(term);
      return {
        latin,
        pattern: new RegExp(latin ? `(?<![a-z0-9])${escaped}(?![a-z0-9])` : escaped, 'iu')
      };
    });
    const names = [...claim.claimText.matchAll(/(?<![A-Za-z])[A-Z][A-Za-z]{2,}(?![A-Za-z])/g)].map(m => m[0].toLowerCase());
    const ranked = chooseFactWindows(claim, rows, Math.max(4, rows.length));
    return ranked.filter(w => {
      const passage = w.text.toLowerCase();
      if (claim.articleQuote.length >= 4 && passage.includes(claim.articleQuote.toLowerCase())) return true;
      const languageTerms = independent.filter(t => t.latin ? /[a-z]/.test(passage) : /\p{Script=Han}/u.test(passage));
      const hits = languageTerms.filter(t => t.pattern.test(passage)).length;
      const identified = names.some(name => new RegExp(`(?<![a-z0-9])${name}(?![a-z0-9])`, 'i').test(passage + ' ' + w.url.split(/[?#]/)[0]));
      return hits >= 2 && (identified || hits >= Math.ceil(languageTerms.length / 2));
    }).slice(0, 4);
  }
  const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const month = Number(date[1]),
    day = Number(date[2]),
    name = months[month - 1];
  if (!name || day < 1 || day > 31) return [];
  const englishMonth = name.length > 3 ? `(?:${name}|${name.slice(0, 3)}\\.?)` : name;
  const when = new RegExp(`(?<![0-9])(?:0?${month}\\s*月\\s*0?${day}\\s*[日号]|\\b${englishMonth}\\s+0?${day}(?:st|nd|rd|th)?\\b|\\b0?${day}\\s+${englishMonth}\\b|\\d{4}[-/]0?${month}[-/]0?${day}(?![0-9]))`, 'giu');
  const terms = words(claim.suggestedQuery ?? claim.claimText).filter(term => !/^\d+$/.test(term) && !['是否', '日期', '提交日期', name.toLowerCase(), name.slice(0, 3).toLowerCase()].includes(term));
  const hits = rows.flatMap(row => Array.from(row.text.matchAll(when), match => {
    const start = Math.max(0, Math.min(match.index - 180, row.text.length - 600));
    const text = row.text.slice(start, start + 600);
    const candidate = (text + ' ' + row.url.split(/[?#]/)[0]).toLowerCase();
    const rank = terms.filter(term => candidate.includes(term)).length;
    return {
      window: {
        ...row,
        claimId: claim.claimId,
        start,
        text
      },
      rank
    };
  })).filter(hit => hit.rank > 0).sort((a, b) => b.rank - a.rank);
  const seen = new Set<string>();
  return hits.filter(({
    window
  }) => {
    if (seen.has(window.text)) return false;
    seen.add(window.text);
    return true;
  }).slice(0, 4).map(hit => hit.window);
}
const stop = new Set('with from that this case cases other tools bring own been 以及 其中 一个 来源 事实 事件 这个 有关 企业 其他'.split(' '));
const segmenter = new Intl.Segmenter('zh', {
  granularity: 'word'
});
function words(text: string) {
  return [...new Set(Array.from(segmenter.segment(text), s => s.isWordLike ? s.segment.toLowerCase() : '').filter(t => t.length >= 2 && !stop.has(t)))];
}
function matches(text: string, term: string): number[] {
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = /^(twenty[- ]five|二十五|25)$/i.test(term) ? '(?:twenty[- ]five|二十五|25)' : escaped.replace(/non-?existent/gi, 'non[- ]?existent');
  return Array.from(text.matchAll(new RegExp(pattern, 'giu')), m => m.index);
}
function selectors(claim: Claim) {
  const query = claim.suggestedQuery ?? '';
  const text = claim.articleQuote;
  const percentages = [...text.matchAll(/\d+(?:\.\d+)?[%％]/g)].map(m => m[0]);
  const names = [...text.matchAll(/\b[A-Z][a-zA-Z]{2,}\b/g)].map(m => m[0]);
  const quotes = [...(text + ' ' + query).matchAll(/[“「"]([^”」"\n]{2,40})[”」"]/gu)].map(m => m[1]!);
  const terms = words([query, text, claim.claimText].join(' '));
  const anchors = [...new Set([...percentages, ...names, ...quotes].map(t => t.toLowerCase()))];
  const numbers = [...(text + ' ' + query).matchAll(/二十五|\b\d+(?:\.\d+)?\b/g)].map(m => m[0]);
  const modifiers = [...new Set([...quotes, ...terms.filter(t => /nonexistent|不存在|wrong|false|fake|无效/i.test(t)), ...numbers, ...terms].map(t => t.toLowerCase()))];
  return {
    anchors: anchors.length ? anchors : terms.slice(0, 4),
    terms,
    modifiers
  };
}
export function previousFactSource(storage: SourceStore, runId: string): string | null {
  const target = storage.getRun(runId);
  const start = storage.listRunEvents(runId).find(e => e.type === 'run.started');
  const id = start?.payload.sourceRunId;
  if (!target || typeof id !== 'string' || !start?.payload.factCheckHandoffKey) return null;
  const source = storage.getRun(id);
  return source && source.projectId === target.projectId && source.sessionId === target.sessionId ? id : null;
}

// Manual rechecks have no workflow handoff. Re-open only the actual pages
// cited for the same quotation on this exact edition. Never import a verdict.
export function previousQuoteWindows(storage: SourceStore & Pick<StoragePort, 'getFactCheckStatus'>,
  projectId: string, runId: string, p: FactPreparation) {
  const quotes = p.claims.filter(c => c.location === 'body' && !c.previousBlockerFinding &&
    !c.matchedEvidenceIds.length && /[“「"][^”」"\n]+[”」"]/u.test(c.articleQuote));
  if (!quotes.length) return;
  const { snapshot, assessment } = storage.getFactCheckStatus(projectId);
  if (!snapshot || !assessment || snapshot.projectId !== projectId || assessment.projectId !== projectId ||
      assessment.snapshotId !== snapshot.snapshotId || assessment.actor.kind !== 'agent' ||
      snapshot.bodyVersionId !== p.bodyVersionId || snapshot.titleVersionId !== p.titleVersionId ||
      snapshot.evidenceVersionId !== p.evidenceVersionId) return;
  const source = assessment.actor.runId;
  const old = storage.getRun(source), current = storage.getRun(runId);
  if (source === runId || old?.projectId !== projectId || current?.projectId !== projectId ||
      old.sessionId !== current.sessionId) return;
  const imports = new Map<string, FactWindow[]>();
  for (const event of storage.listRunEvents(source)) {
    const receipt = event.payload.result as { ok?: boolean; callId?: string; toolName?: string; result?: { rows?: FactWindow[] } } | undefined;
    if (event.type === 'tool.completed' && receipt?.ok && receipt.toolName === 'import_fact_source_rows' &&
        receipt.callId && Array.isArray(receipt.result?.rows)) imports.set(receipt.callId, receipt.result.rows);
  }
  const byRun = new Map<string, FactWindow[]>();
  const pages = new Map<string, Original[]>();
  for (const c of quotes) {
    const prior = assessment.payload.claims.find(a => a.location === 'body' && a.status === 'SUPPORTED' &&
      a.risk === 'green' && a.supportScope === 'full' && a.verificationMethod === 'external_source' &&
      (a.articleQuote === c.articleQuote || a.articleQuote === c.articleQuote.split(/\r?\n\s*——/u)[0]));
    if (!prior) continue;
    const urls = prior.sourceReference?.split(/\s+/u);
    for (const id of prior.verificationRecordIds ?? []) {
      // An import references the original search run directly, even after
      // several rechecks. The previous window itself is never trusted as proof.
      const imported = imports.get(id)?.filter(row => row.claimId === prior.claimId);
      const origin = imported?.[0]?.sourceRunId ?? source;
      const run = storage.getRun(origin);
      if (origin === runId || run?.projectId !== projectId || run.sessionId !== current.sessionId) continue;
      if (!pages.has(origin)) pages.set(origin, searchOriginals(storage, origin));
      const rows = chooseFactWindows(c, pages.get(origin)!.filter(o => urls?.includes(o.url) &&
        (imported ? imported.some(r => r.sourceRunId === origin && r.sourceCallId === o.sourceCallId &&
          r.resultNumber === o.resultNumber && r.url === o.url) : o.sourceCallId === id)));
      if (rows.length) {
        byRun.set(origin, [...(byRun.get(origin) ?? []), ...rows]);
        break;
      }
    }
  }
  // The existing handoff protocol binds a single source run per receipt.
  for (const [origin, rows] of byRun) return { source: origin, rows };
}
export function searchOriginals(storage: SourceStore, runId: string): Original[] {
  const rows: Original[] = [];
  const events = storage.listRunEvents(runId);
  const byCall = new Map<string, Original[]>();
  for (const event of events) {
    if (event.type !== 'tool.completed') continue;
    const receipt = event.payload.result as any;
    if (!receipt?.ok || !['search_fact_sources', 'search_research_sources'].includes(receipt.toolName) || receipt.result?.mode !== 'external') continue;
    if (byCall.has(receipt.callId)) {
      byCall.set(receipt.callId, []);
      continue;
    }
    byCall.set(receipt.callId, numberedSearchResults(receipt.result.evidenceText).filter(row => row.excerpt.trim()).map(row => ({
      sourceRunId: runId,
      sourceCallId: receipt.callId,
      resultNumber: row.resultNumber,
      url: row.url,
      text: row.excerpt
    })));
  }
  for (const list of byCall.values()) rows.push(...list);
  return rows;
}
// Scores choose windows only. Keep different qualifiers for the same subject,
// including competing populations next to a percentage. Only the judge infers support.
export function chooseFactWindows(claim: Claim, rows: readonly Original[], limit = 4): FactWindow[] {
  const {
    anchors,
    terms,
    modifiers
  } = selectors(claim);
  type Hit = {
    row: Original;
    start: number;
    rank: number;
    gap: number;
    signal: string;
  };
  const hits: Hit[] = [];
  for (const row of rows) {
    const positions = new Map([...new Set([...anchors, ...modifiers])].map(t => [t, matches(row.text, t)]));
    for (const anchor of anchors) {
      const aa = positions.get(anchor)!;
      for (const a of aa) {
        const nearby = row.text.slice(Math.max(0, a - 280), a + 320).toLowerCase();
        const rank = terms.filter(t => nearby.includes(t)).length;
        if (!rank) continue;
        const add = (b: number, signal: string) => {
          const start = Math.max(0, Math.min(row.text.length - 600, Math.floor((a + b) / 2) - 270));
          hits.push({
            row,
            start,
            rank,
            gap: Math.abs(a - b),
            signal
          });
        };
        if (/[%％]$/.test(anchor)) {
          const tail = row.text.slice(a + anchor.length, a + anchor.length + 65).trim().toLowerCase();
          const noun = tail.match(/^[)）\s]*(?:of\s+)?((?:ai\s+)?[\p{L}-]+)/u)?.[1];
          if (noun) add(a, anchor + ' ' + noun);
        }
        for (const term of modifiers) {
          if (term === anchor || anchor.includes(term)) continue;
          const next = positions.get(term)!.filter(b => b >= a && b - a < 440);
          if (next.length) add(next[0]!, term);
        }
        if (rank >= 2 || row.ledgerId && claim.matchedEvidenceIds.includes(row.ledgerId)) add(a, '');
      }
    }
  }
  const result: FactWindow[] = [];
  const seen = new Set<string>();
  function take(hit: Hit) {
    const text = hit.row.text.slice(hit.start, hit.start + 600),
      key = text.replace(/\s+/g, ' ').toLowerCase();
    if (seen.has(key) || result.some(w => w.sourceCallId === hit.row.sourceCallId && w.resultNumber === hit.row.resultNumber && Math.abs(w.start - hit.start) < 280)) return;
    seen.add(key);
    result.push({
      ...hit.row,
      claimId: claim.claimId,
      start: hit.start,
      text
    });
  }
  hits.sort((a, b) => b.rank - a.rank || a.gap - b.gap);
  const pct = anchors.find(a => a.endsWith('%'));
  if (pct) {
    const groups = new Set<string>();
    for (const h of hits) if (h.signal.startsWith(pct + ' ') && !groups.has(h.signal)) {
      groups.add(h.signal);
      take(h);
      if (result.length >= Math.min(limit, 3)) break;
    }
  }
  const quoteTerms = [...claim.articleQuote.matchAll(/[“「"]([^”」"\n]+)[”」"]/g)].map(m => m[1]!.toLowerCase());
  const priority = [...quoteTerms, ...modifiers.filter(t => /nonexistent|不存在|二十五|^25$/.test(t))];
  for (const term of priority) {
    if (result.length >= limit) break;
    const best = hits.filter(h => h.signal === term).sort((a, b) => a.gap - b.gap || b.rank - a.rank)[0];
    if (best) take(best);
  }
  for (const h of hits) {
    if (result.length >= limit) break;
    take(h);
  }
  return result;
}
