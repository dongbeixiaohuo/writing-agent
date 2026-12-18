import { z } from 'zod';
import { canonicalJson, parseEvidenceLedger, type ArtifactVersion } from '../../writing-core/src/index.js';
import { EDITORIAL_PLAN_JSON_SCHEMA, parseEditorialPlan, repairEditorialPlan, type EditorialPlan } from './editorial-plan.js';

const text = { type: 'string', minLength: 1 } as const;
const nonBlank = z.string().regex(/\S/u);
const CounterclaimSchema = z.object({
  claim_text: nonBlank,
  source_url: z.string().refine(value => /^https?:\/\//i.test(value) && URL.canParse(value)).nullable().describe('HTTP(S) source URL, or null when unavailable.'),
  outcome: z.enum(['supported', 'not_found', 'blocked']),
  impact_on_argument: nonBlank,
});
const { $schema: _counterclaimSchemaVersion, ...counterclaimArraySchema } = z.toJSONSchema(z.array(CounterclaimSchema), { target: 'draft-07' });

const COUNTERCLAIM_GUIDANCE = '逐条结合 counterclaims 的反例和对应的限制条件（impact_on_argument）判断原结论能说到哪里，沿作者确认的方向推进。反例记录不能替代原始材料；not_found 或 blocked 只说明材料缺口，不能写成事实。';

/** Transport-only compression. The persisted ledger and fact gate stay unchanged. */
export const COMPACT_RESEARCH_SCHEMA = {
  type: 'object', additionalProperties: false,
  properties: {
    editorialPlan: EDITORIAL_PLAN_JSON_SCHEMA,
    notes: { type: 'string', description: 'Concise public gaps, exclusions and shared boundaries, not private reasoning.' },
    counterclaims: { ...counterclaimArraySchema, description: 'Counterexamples that affect the argument, paired with their source, outcome and the specific limit they place on the conclusion. Keep them separate from evidence claims.' },
    sources: { type: 'array', items: {
      type: 'object', additionalProperties: false,
      properties: { source_id: text, source_title: text, source_publisher: text, accessed_at: text,
        source_url: { anyOf: [text, { type: 'null' }] } },
      required: ['source_id', 'source_title', 'source_publisher', 'accessed_at'],
    } },
    claims: { type: 'array', items: {
      type: 'object', additionalProperties: false,
      properties: { source_id: text, evidence_id: { ...text, pattern: '^E[0-9]{3,}$' },
        claim_type: text, claim_text: text, source_quote: { type: 'string' },
        reliability: { type: 'string', enum: ['high', 'medium', 'low'] }, use_boundary: text,
        verification_status: { ...text, description: "Use exactly illustrative for an explicitly hypothetical example with an empty source_quote. Other entries require an actual quote; never relabel unsupported facts as illustrative." } },
      required: ['source_id', 'claim_type', 'claim_text', 'source_quote', 'reliability', 'use_boundary', 'verification_status'],
    } },
  },
  required: ['sources', 'claims', 'notes'],
} as const;

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** Expand compact input without rejecting the sibling rows of an unusable source. */
export function expandResearchEvidence(input: unknown, reservedIds: Iterable<string> = []): unknown {
  const ledger = object(input);
  if (!ledger || !Object.hasOwn(ledger, 'sources')) return input;
  const sources = new Map<string, Record<string, unknown> | null>();
  for (const item of Array.isArray(ledger.sources) ? ledger.sources : []) {
    const source = object(item);
    if (!source || typeof source.source_id !== 'string' || !source.source_id.trim()) continue;
    const { source_title, source_publisher, accessed_at, source_url } = source;
    const id = source.source_id.trim();
    const metadata = { source_title, source_publisher, accessed_at, source_url };
    if (!sources.has(id)) sources.set(id, metadata);
    else if (JSON.stringify(sources.get(id)) !== JSON.stringify(metadata)) sources.set(id, null);
  }
  // Explicit IDs are retained. Generated IDs never collide with them and are
  // deterministic across retries. No reliability/verification judgment is inferred.
  const rows = Array.isArray(ledger.claims) ? ledger.claims.map(object) : [];
  const ids = new Set([...reservedIds, ...rows.flatMap(claim => typeof claim?.evidence_id === 'string' ? [claim.evidence_id] : [])]);
  let nextId = 1;
  let expandedCharacters = JSON.stringify({ claims: [], notes: ledger.notes }).length;
  const claims = rows.flatMap((claim, index) => {
    // Reserve an ID before filtering so a rejected row cannot shift what the
    // later IDs refer to in the submitted plan.
    let evidenceId = claim?.evidence_id;
    if (evidenceId === undefined) {
      let generatedId: string;
      do { generatedId = `E${String(nextId++).padStart(3, '0')}`; } while (ids.has(generatedId));
      ids.add(generatedId);
      evidenceId = generatedId;
    }
    const source = typeof claim?.source_id === 'string' ? sources.get(claim.source_id.trim()) : undefined;
    if (!source || !claim) return [];
    const { claim_type, claim_text, source_quote, reliability, use_boundary, verification_status } = claim;
    const expanded = { ...source, evidence_id: evidenceId, claim_type, claim_text, source_quote, reliability, use_boundary, verification_status };
    expandedCharacters += JSON.stringify(expanded).length + (index > 0 ? 1 : 0);
    if (expandedCharacters > 1_000_000) throw new Error('Expanded research exceeds the supported size');
    return [expanded];
  });
  return { claims, notes: ledger.notes, ...('editorialPlan' in ledger ? { editorialPlan: ledger.editorialPlan } : {}) };
}

const EMPTY_RESEARCH_NOTE = '本轮没有可入账的外部证据。沿原方向使用作者提供的材料和可核实内容，不补造具体事实。';

function readResearch(content: string): Record<string, unknown> | null {
  const text = content.trim();
  const unwrapped = /^\x60{3}(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n\x60{3}$/iu.exec(text)?.[1] ?? text;
  try {
    // Some providers append their tool argument's closing tag to an otherwise
    // complete object. JSON.parse must still consume the entire ledger.
    const body = unwrapped.trim();
    const json = body.startsWith('{') ? body.replace(/<\/content>$/u, '') : body;
    return object(JSON.parse(json));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    // Legacy free-text research is a note, never admitted as evidence. A
    // broken object is not a note and may contain incomplete assertions.
    return /^[{\[]|^\x60{3}/u.test(text) ? null : { claims: [], notes: text };
  }
}

function usableCounterclaims(value: unknown) {
  return (Array.isArray(value) ? value : []).flatMap(row => {
    const result = CounterclaimSchema.safeParse(row);
    return result.success ? [result.data] : [];
  });
}

export function researchWritingContext(content: string | undefined, rework?: {
  base: { id: string }; earlierFocus?: { question: string };
} | null) {
  const ledger = content ? readResearch(content) : null;
  const counterclaims = usableCounterclaims(ledger?.counterclaims);
  return {
    // A request for more evidence is not approval of the tentative lead or
    // conclusion. Reuse only its question, not model-written trial prose.
    ...(rework?.earlierFocus?.question && ledger?.supplementBaseVersionId === rework.base.id ? {
      earlierFocus: { question: rework.earlierFocus.question },
      supplementFocus: '补查是为回答这个问题。沿作者选定的处境写。新材料只能解释局部，就放在那一步或舍去，不拿它另立主角和结尾。作者的新要求优先。',
    } : {}),
    ...(counterclaims.length ? { counterclaims, counterclaimGuidance: COUNTERCLAIM_GUIDANCE } : {}),
    ...(typeof ledger?.supplementNotes === 'string' ? { supplementNotes: ledger.supplementNotes.slice(0, 2000) } : {}),
  };
}

/** The two submissions have separate ID namespaces. Original IDs, quotes and use boundaries stay bound. */
export function mergeResearchSupplement(base: Pick<ArtifactVersion, 'id' | 'content'>, prepared: string) {
  type Row = { evidence_id: string; source_url?: string | null; source_quote: string; claim_text: string; use_boundary: string; titleZh?: string; quoteZh?: string };
  type Ledger = { claims: Row[]; notes?: string; editorialPlan?: EditorialPlan; counterclaims?: unknown[] };
  const original: Ledger = JSON.parse(base.content);
  const delta: Ledger = JSON.parse(prepared);
  const claims = [...original.claims];
  const identity = ({ evidence_id, titleZh: _titleZh, quoteZh: _quoteZh, ...row }: Row) => canonicalJson(row);
  const byContent = new Map(claims.map(row => [identity(row), row.evidence_id]));
  const occupied = new Set(claims.map(row => row.evidence_id));
  const reserved = new Set(delta.claims.map(row => row.evidence_id));
  const ids = new Map<string, string>();
  let ordinal = 1;
  for (const row of delta.claims) {
    const key = identity(row);
    let id = byContent.get(key);
    if (!id) {
      id = row.evidence_id;
      if (occupied.has(id)) {
        do { id = 'E' + String(ordinal++).padStart(3, '0'); } while (occupied.has(id) || reserved.has(id));
      }
      claims.push({ ...row, evidence_id: id });
      occupied.add(id);
      byContent.set(key, id);
    }
    ids.set(row.evidence_id, id);
  }
  const plan = original.editorialPlan ?? delta.editorialPlan;
  let editorialPlan: EditorialPlan | undefined;
  if (plan) {
    const decisions = new Map((delta.editorialPlan?.materialDecisions ?? []).map(d => [ids.get(d.evidenceId)!, d]));
    for (const d of original.editorialPlan?.materialDecisions ?? []) decisions.set(d.evidenceId, d);
    editorialPlan = { ...plan, materialDecisions: claims.map(row => ({ ...(decisions.get(row.evidence_id) ??
      { decision: 'omit' as const, reason: '留作可回读的资料。' }), evidenceId: row.evidence_id })),
      angles: original.editorialPlan ? plan.angles : plan.angles.map(a => ({ ...a,
        supportingEvidenceIds: [...new Set(a.supportingEvidenceIds.map(id => ids.get(id)!))] })) };
  }
  const counterclaims = [...new Map([...(original.counterclaims ?? []), ...(delta.counterclaims ?? [])]
    .map(row => [canonicalJson(row), row])).values()];
  return JSON.stringify({ ...original, claims, ...(editorialPlan ? { editorialPlan } : {}),
    ...(counterclaims.length ? { counterclaims } : {}), supplementBaseVersionId: base.id, supplementNotes: delta.notes ?? '',
    notes: [original.notes, delta.notes].filter(Boolean).join('\n') });
}

export function prepareResearchEvidence(content: string, options: { requirePlan: boolean; confirmedDirection: boolean }) {
  const submitted = readResearch(content);
  const submittedCounterclaims = submitted?.counterclaims;
  const counterclaims = usableCounterclaims(submittedCounterclaims);
  const omittedCounterclaims = Array.isArray(submittedCounterclaims) ? submittedCounterclaims.length - counterclaims.length
    : Number(submittedCounterclaims !== undefined);
  const originalRows = Array.isArray(submitted?.claims) ? submitted.claims : [];
  const frequencies = new Map<string, number>();
  let normalizedClaimIds = 0;
  const normalizedRows = originalRows.map(value => {
    const row = object(value);
    if (!row) return null;
    const { evidenceId, evidence_id, ...claim } = row;
    // Reserve even the IDs of rejected rows so a generated ID cannot inherit
    // a reference the model gave to a different claim.
    for (const id of new Set([evidenceId, evidence_id])) {
      if (typeof id === 'string') frequencies.set(id, (frequencies.get(id) ?? 0) + 1);
    }
    if (!Object.hasOwn(row, 'evidenceId')) return row;
    // Keep a rejected slot without assigning another ID to it during expansion.
    if (Object.hasOwn(row, 'evidence_id') && evidenceId !== evidence_id) return { evidence_id: null };
    normalizedClaimIds++;
    return { ...claim, evidence_id: evidenceId };
  });
  const expanded = object(expandResearchEvidence(submitted && { ...submitted, claims: normalizedRows }, frequencies.keys()));
  const rows = (Array.isArray(expanded?.claims) ? expanded.claims : []).map(object);
  const claims = rows.flatMap(row => {
    // An ambiguous ID must never silently point the planner at a different claim.
    if (!row || (typeof row.evidence_id === 'string' && (frequencies.get(row.evidence_id) ?? 0) > 1)) return [];
    try {
      parseEvidenceLedger(JSON.stringify({ claims: [row] }));
      return [row];
    } catch (error) {
      if (!(error instanceof Error) || error.message !== 'FACT_EVIDENCE_INVALID') throw error;
      return [];
    }
  });
  const omittedClaims = originalRows.length - claims.length;
  const notes = typeof expanded?.notes === 'string' && expanded.notes.trim() && (claims.length > 0 || omittedClaims === 0)
    ? expanded.notes : claims.length === 0 ? EMPTY_RESEARCH_NOTE : '';
  const evidenceIds = new Set(claims.map(row => row.evidence_id as string));
  const submittedPlan = expanded?.editorialPlan;
  let editorialPlan: EditorialPlan | undefined;
  let planStatus: 'repaired' | 'skipped' | null = null;
  if (options.requirePlan || submittedPlan !== undefined) {
    try {
      editorialPlan = parseEditorialPlan(submittedPlan, evidenceIds, { allowSingleAngle: options.confirmedDirection });
    } catch {
      try {
        editorialPlan = repairEditorialPlan(submittedPlan, evidenceIds, options.confirmedDirection);
        planStatus = 'repaired';
      } catch {
        planStatus = 'skipped';
      }
    }
  }
  const ledger = { claims, notes, ...(editorialPlan ? { editorialPlan } : {}),
    ...(Array.isArray(submittedCounterclaims) ? { counterclaims } : {}) };
  const damagedPayload = !submitted || !Array.isArray(submitted.claims) ||
    (Object.hasOwn(submitted, 'sources') && !Array.isArray(submitted.sources));
  const adjustments = { omittedClaims, omittedCounterclaims, normalizedClaimIds, planStatus, damagedPayload };
  // Older flat ledgers optionally record search attempts. Retain only valid metadata.
  const researchRequirement = expanded?.research_requirement;
  const researchAttempts = expanded?.research_attempts;
  if (researchRequirement !== undefined || researchAttempts !== undefined) {
    const legacy = JSON.stringify({ ...ledger, research_requirement: researchRequirement, research_attempts: researchAttempts });
    try {
      parseEvidenceLedger(legacy);
      return { content: legacy, ...adjustments, discardedLegacyMetadata: false };
    } catch (error) {
      if (!(error instanceof Error) || error.message !== 'FACT_EVIDENCE_INVALID') throw error;
      return { content: JSON.stringify(ledger), ...adjustments, discardedLegacyMetadata: true };
    }
  }
  return { content: JSON.stringify(ledger), ...adjustments, discardedLegacyMetadata: false };
}
