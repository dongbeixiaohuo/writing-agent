import { canonicalJson, contentHash, type JsonValue } from '../../writing-core/src/index.js';
import type { JsonValue as ModelJson } from '../../runtime/llm/src/index.js';
import type { FactWindow } from './fact-evidence-windows.js';
import type { LedgerEntry } from './fact-ledger-comparison.js';
import { reportTime } from './report-time.js';

export type SearchEvidence = FactWindow & { id: string; callId: string };
export type LedgerEvidence = LedgerEntry & { id: string; claimId: string; citationHeader?: string };
export type Evidence = SearchEvidence | LedgerEvidence;
export type Group = {
  route: 'ledger' | 'external' | 'gap';
  claimId: string;
  articleQuote: string;
  attributionContext?: string;
  /** Editorial intent in the manuscript. Never a source for a factual claim. */
  adviceContext?: string;
  sequenceObject?: string;
  groupObservation?: string;
  bodyQuote?: string;
  titleClaim?: true;
  claimText: string;
  evidence: Evidence[];
  searchLimitations: string[];
  omittedLedgerIds?: string[];
  previousBlockerFinding?: string;
  recheck?: { articleQuote: string; evidenceId: string; wholeClaim?: true; statusDates?: { asOf: string; notice: string } };
  /** Previously read context only. Its ids cannot be cited as new gap proof. */
  priorSources?: { ledgerId?: string; sourceLabel?: string; citationHeader?: string; quote: string; useBoundary?: string }[];
  sameDocument?: { evidenceId: string; priorLedgerId: string; priorQuote: string };
};

export function isLedger(row: Evidence): row is LedgerEvidence {
  return 'claim_text' in row;
}

type Ref = { id: string; ref: string };
type LedgerText = Pick<LedgerEvidence, 'source_quote' | 'use_boundary' | 'citationHeader'> & { sourceLabel?: string } &
  ({ claim_text: string } | { claimPrefixLength: number });
type SourceText = Pick<SearchEvidence, 'text' | 'sourceLabel' | 'useBoundary' | 'localKind'>;
type LedgerTrace = { ledgerId: string; url: string };
type SearchTrace = Pick<SearchEvidence, 'url' | 'start' | 'resultNumber' | 'sourceCallId' | 'sourceRunId' | 'callId' | 'ledgerId'>;
type WireGroup = Omit<Group, 'evidence' | 'searchLimitations'> & { evidence: Ref[]; searchLimitations?: string[] };
type TraceEntry = Ref & { fingerprint: string } & (LedgerTrace | SearchTrace);
export type JudgmentTrace = Record<string, TraceEntry[]>;
type Sources = Record<string, LedgerText | SourceText>;

function fingerprint(source: LedgerText | SourceText) {
  return contentHash(canonicalJson(source as JsonValue));
}

function labelFor(url: string) {
  try { return new URL(url).hostname; } catch { return undefined; }
}

export function projectFactJudgment(groups: readonly Group[], compactPrefixes = false) {
  const sources: Sources = {};
  const seen = new Map<string, string>();
  const trace: JudgmentTrace = {};
  const claims: WireGroup[] = groups.map(group => {
    const locations: TraceEntry[] = [];
    const evidence = group.evidence.map(row => {
      let source: LedgerText | SourceText;
      let location: LedgerTrace | SearchTrace;
      if (isLedger(row)) {
        const { claim_text, source_quote, use_boundary, url, ledgerId, citationHeader } = row;
        const sourceLabel = labelFor(url);
        // Auto-indexed entries often repeat the beginning of the actual quote.
        // The complete quote and its limits must still be on the wire.
        const summary = compactPrefixes && claim_text && source_quote.startsWith(claim_text)
          ? { claimPrefixLength: claim_text.length } : { claim_text };
        source = { ...summary, source_quote, use_boundary, ...(citationHeader ? { citationHeader } : {}),
          ...reportTime([citationHeader, source_quote].filter(Boolean).join('\n')), ...(sourceLabel ? { sourceLabel } : {}) };
        location = { ledgerId, url };
      } else {
        const { text, url, start, resultNumber, sourceCallId, sourceRunId, callId, ledgerId, useBoundary, localKind } = row;
        const sourceLabel = row.sourceLabel || labelFor(url);
        source = { text, ...reportTime(text), ...(sourceLabel ? { sourceLabel } : {}),
          ...(useBoundary ? { useBoundary } : {}), ...(localKind ? { localKind } : {}) };
        location = { url, start, resultNumber, sourceCallId, sourceRunId, callId, ...(ledgerId ? { ledgerId } : {}) };
      }
      const hash = fingerprint(source);
      let ref = seen.get(hash);
      if (!ref) {
        ref = 'S' + (seen.size + 1);
        seen.set(hash, ref);
        sources[ref] = source;
      }
      const reference = { id: row.id, ref };
      locations.push({ ...reference, fingerprint: hash, ...location });
      return reference;
    });
    trace[group.claimId] = locations;
    const { searchLimitations, ...identity } = group;
    return { ...identity, evidence, ...(searchLimitations.length ? {searchLimitations} : {}) };
  });
  return { claims, sources, trace };
}

// The model sometimes repeats the paragraph number on both ends of a
// range. Keep the same start/end; a cross-paragraph span must fail validation.
export function normalizeExtractionLocators(submitted: Readonly<Record<string, ModelJson>>) {
  if (!Array.isArray(submitted.claims)) return submitted;
  return { ...submitted, claims: submitted.claims.map(row => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
    const claim: Record<string, ModelJson> = { ...row };
    for (const field of ['paragraphId', 'bodyParagraphId']) {
      const id = claim[field];
      if (typeof id !== 'string') continue;
      const range = /^P([1-9]\d*)\.([1-9]\d*)-P?\1\.([1-9]\d*)$/u.exec(id);
      if (range && Number(range[2]) <= Number(range[3])) claim[field] = 'P' + range[1] + '.' + range[2] + '-' + range[3];
    }
    // A body row sometimes echoes its own locator in the title-only link.
    // Distinct locators must still reach validation as a conflict.
    if (typeof claim.paragraphId === 'string' && /^P[1-9]\d*(?:\.[1-9]\d*(?:-[1-9]\d*)?)?$/u.test(claim.paragraphId) &&
        claim.bodyParagraphId === claim.paragraphId) delete claim.bodyParagraphId;
    // This flag only prevents deduplication of a separate body row. It
    // cannot add a body fact to a linked title or waive a title check.
    if (claim.paragraphId === 'T' && typeof claim.bodyParagraphId === 'string' && claim.separateBodyFact === true)
      delete claim.separateBodyFact;
    return claim;
  }) };
}

// Only a redundant closing brace between two complete judgment objects is
// unambiguous. Leave every string, field and id intact. The ordinary tool
// schema, per-claim citation checks and exact coverage checks still run.
export function recoverFactJudgmentJson(raw: string): unknown {
  if (!/^\s*\{\s*"judgments"\s*:\s*\[/u.test(raw)) return;
  const stack: string[] = [];
  let quoted = false, extra = -1, last = '';
  for (let i = 0; i < raw.length; i++) {
    const char = raw[i]!;
    if (quoted) {
      if (char === '\\') i++;
      else if (char === '"') { quoted = false; last = char; }
      continue;
    }
    if (/\s/u.test(char)) continue;
    if (char === '"') quoted = true;
    if (char === '{' || char === '[') stack.push(char);
    if (char === '}' || char === ']') {
      if (stack.at(-1) === (char === '}' ? '{' : '[')) {
        stack.pop();
        if (stack.length === 1 && !/^\s*\}\s*$/u.test(raw.slice(i + 1))) return;
      } else {
        if (extra !== -1 || char !== '}' || last !== '}' || stack.join('') !== '{[' ||
            !/^\s*,\s*\{/u.test(raw.slice(i + 1))) return;
        extra = i;
      }
    }
    last = char;
  }
  if (extra === -1 || quoted || stack.length) return;
  try {
    return JSON.parse(raw.slice(0, extra) + raw.slice(extra + 1));
  } catch { return; }
}

// Source labels are local to this exact request. Some models echo the
// displayed label in place of the citation id. Resolve only a one-to-one
// reference in this claim, before persisting arguments for replay.
export function normalizeJudgmentCitations(submitted: Readonly<Record<string, ModelJson>>,
  claims: readonly Pick<WireGroup, 'claimId' | 'evidence'>[]) {
  if (!Array.isArray(submitted.judgments)) return submitted;
  return { ...submitted, judgments: submitted.judgments.map(row => {
    if (!row || typeof row !== 'object' || Array.isArray(row) || !Array.isArray(row.evidenceIds)) return row;
    const group = claims.find(c => c.claimId === row.claimId);
    if (!group) return row;
    const resolve = (value: ModelJson) => {
      if (typeof value !== 'string' || !/^S\d+$/u.test(value) || group.evidence.some(e => e.id === value)) return value;
      const matches = group.evidence.filter(e => e.ref === value);
      return matches.length === 1 ? matches[0]!.id : value;
    };
    const normalized: Record<string, ModelJson> = { ...row, evidenceIds: row.evidenceIds.map(resolve) };
    for (const key of ['titleEvidence', 'blockerResolution']) {
      const proof = row[key];
      if (proof && typeof proof === 'object' && !Array.isArray(proof) && typeof proof.evidenceId === 'string') {
        normalized[key] = { ...proof, evidenceId: resolve(proof.evidenceId) };
      }
    }
    return normalized;
  }) };
}

/** The source text must appear in the exact dispatched request. The trace
 * supplies only its provenance and binds each citation to that text. */
export function restoreFactJudgment(input: { claims: unknown[]; sources?: unknown }, trace: unknown): Group[] | null {
  if (input.sources === undefined && trace === undefined) return input.claims as Group[];
  if (!input.sources || typeof input.sources !== 'object' || !trace || typeof trace !== 'object') return null;
  const sources = input.sources as Sources;
  const locations = trace as JudgmentTrace;
  const groups: Group[] = [];
  for (const group of input.claims as WireGroup[]) {
    if (!group || !Object.hasOwn(locations, group.claimId) || !Array.isArray(group.evidence)) return null;
    const location = locations[group.claimId];
    if (!Array.isArray(location) || location.length !== group.evidence.length) return null;
    const evidence: Evidence[] = [];
    for (const [index, pointer] of group.evidence.entries()) {
      const entry = location[index];
      if (!pointer || !entry || pointer.id !== entry.id || pointer.ref !== entry.ref || !Object.hasOwn(sources, pointer.ref)) return null;
      const source = sources[pointer.ref];
      if (!source || typeof source !== 'object' || fingerprint(source) !== entry.fingerprint || typeof entry.url !== 'string') return null;
      if ('source_quote' in source) {
        if ('sourceCallId' in entry || typeof entry.ledgerId !== 'string' || entry.ledgerId !== pointer.id ||
            typeof source.source_quote !== 'string' || typeof source.use_boundary !== 'string') return null;
        let summary: string;
        if ('claimPrefixLength' in source) {
          const length = source.claimPrefixLength;
          if ('claim_text' in source || !Number.isSafeInteger(length) || length <= 0 || length > source.source_quote.length) return null;
          summary = source.source_quote.slice(0, length);
        } else {
          if (typeof source.claim_text !== 'string') return null;
          summary = source.claim_text;
        }
        evidence.push({ claim_text: summary, source_quote: source.source_quote, use_boundary: source.use_boundary,
          ...(source.citationHeader ? { citationHeader: source.citationHeader } : {}),
          id: pointer.id, claimId: group.claimId, ledgerId: entry.ledgerId, url: entry.url });
      } else {
        if (!('sourceCallId' in entry) || typeof entry.sourceCallId !== 'string' || typeof entry.sourceRunId !== 'string' ||
            typeof entry.callId !== 'string' || !Number.isSafeInteger(entry.start) || !Number.isSafeInteger(entry.resultNumber) ||
            typeof source.text !== 'string' || !source.text) return null;
        const { id, ref: _ref, fingerprint: _fingerprint, ...provenance } = entry;
        evidence.push({ ...provenance, ...source, id, claimId: group.claimId });
      }
    }
    groups.push({ ...group, evidence, searchLimitations: group.searchLimitations ?? [] });
  }
  return groups;
}
