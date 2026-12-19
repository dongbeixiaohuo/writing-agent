export type FactFindingClass = 'verified' | 'partial' | 'unverified' | 'contradicted';

export const factFindingLabel: Record<FactFindingClass, string> = {
  verified: '已核实 · 有材料依据',
  partial: '部分核实',
  unverified: '未核实',
  contradicted: '与证据有出入',
};

function hasStatus(value: unknown, status: string) {
  return !!value && typeof value === 'object' && 'status' in value && value.status === status;
}

function contradicted(claim: Readonly<Record<string, unknown>>) {
  return claim.status === 'CONTRADICTED' || hasStatus(claim.ledgerComparison, 'CONTRADICTED') ||
    hasStatus(claim.externalGap, 'CONTRADICTED');
}

/** Importance may rank uncertainty, but cannot override a known error. */
export function blocksPublication(claim: Readonly<Record<string, unknown>>): boolean {
  return claim.risk === 'red' || contradicted(claim) || hasStatus(claim.priorBlocker, 'unresolved');
}

export function factFindingClass(claim: Readonly<Record<string, unknown>>): FactFindingClass {
  if (contradicted(claim)) return 'contradicted';
  if (claim.verificationMethod === 'model_review' || claim.sourceReference === 'model-knowledge:unverified') return 'unverified';
  if (claim.supportScope === 'partial') return 'partial';
  const source = [claim.matchedEvidenceId, claim.sourceReference].some(id => typeof id === 'string' && id.trim());
  const recorded = Array.isArray(claim.verificationRecordIds) && claim.verificationRecordIds.some(id => typeof id === 'string' && id.trim());
  return claim.status === 'SUPPORTED' && claim.supportScope === 'full' && (source || recorded) ? 'verified' : 'unverified';
}

export function countFactFindings(claims: readonly Readonly<Record<string, unknown>>[]) {
  const counts: Record<FactFindingClass, number> = { verified: 0, partial: 0, unverified: 0, contradicted: 0 };
  for (const claim of claims) counts[factFindingClass(claim)]++;
  return counts;
}
