import { canonicalJson, contentHash, type JsonValue } from '../../writing-core/src/index.js';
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
  sequenceObject?: string;
  groupObservation?: string;
  bodyQuote?: string;
  titleClaim?: true;
  claimText: string;
  evidence: Evidence[];
  searchLimitations: string[];
  omittedLedgerIds?: string[];
  previousBlockerFinding?: string;
  /** Previously read context only. Its ids cannot be cited as new gap proof. */
  priorSources?: { ledgerId?: string; sourceLabel?: string; citationHeader?: string; quote: string; useBoundary?: string }[];
  sameDocument?: { evidenceId: string; priorLedgerId: string; priorQuote: string };
};

export function isLedger(row: Evidence): row is LedgerEvidence {
  return 'claim_text' in row;
}

type Ref = { id: string; ref: string };
type LedgerText = Pick<LedgerEvidence, 'claim_text' | 'source_quote' | 'use_boundary' | 'citationHeader'> & { sourceLabel?: string };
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

export function projectFactJudgment(groups: readonly Group[]) {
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
        source = { claim_text, source_quote, use_boundary, ...(citationHeader ? { citationHeader } : {}),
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
      if ('claim_text' in source) {
        if ('sourceCallId' in entry || typeof entry.ledgerId !== 'string' || entry.ledgerId !== pointer.id ||
            typeof source.claim_text !== 'string' || typeof source.source_quote !== 'string' || typeof source.use_boundary !== 'string') return null;
        evidence.push({ claim_text: source.claim_text, source_quote: source.source_quote, use_boundary: source.use_boundary,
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
