import type { SessionStore } from '../../runtime/session/src/index.js';
import { blocksPublication, contentHash, finalLockedTitle, lockedDistributionCopy, type FactClaim, type PersistedFactAssessment, type StoragePort } from '../../writing-core/src/index.js';
import type { FactBinding, FactPreparation } from './fact-context.js';
import { isLedger, restoreFactJudgment, type Group } from './fact-judgment-wire.js';
import { completeCitationLocator, factClaimText, ledgerEntries } from './fact-ledger-comparison.js';
import { defaultFactTitleContent } from './publication-choice.js';

type Store = StoragePort & Pick<SessionStore, 'listRunEvents' | 'getRequestSnapshot'>;
type Prepared = FactPreparation['claims'][number];
type Proof = { quote: string; sourceReference?: string };
export type FactBlocker = {
  snapshotId: string;
  claim: FactClaim;
  prepared: Prepared | undefined;
  knownProofs: Proof[];
  /** Actual prior judgment inputs, not the current extractor's interpretation. */
  retriedTitle?: true;
  priorReview?: { gapTarget?: string; adviceContext?: string; originalQuotes: string[]; titlePremises?: Prepared[] };
};

const normalized = (text: string) => text.normalize('NFKC').replace(/\s+/gu, '').toLowerCase();
const evidenceText = (text: string) => normalized(text).replace(/[^\p{L}\p{N}]/gu, '');
const blockerKey = (claim: FactClaim) => JSON.stringify([claim.location, claim.articleQuote ?? '', normalized(claim.claimText)]);
const followUpKey = (claim: FactClaim) => JSON.stringify([claim.location, claim.articleQuote, factClaimText(claim.claimText)]);
const identity = (snapshotId: string, claimId: string) => JSON.stringify([snapshotId, claimId]);
const words = new Intl.Segmenter('zh', { granularity: 'word' });
const abstractWords = new Set(['文章', '正文', '核查', '文中', '材料', '断言', '内容', '证明', '具体', '明确', '支持', '依据', '证据', '问题', '原句']);

export function matchesFactBlocker(blocker: FactBlocker, claim: Pick<FactClaim, 'location' | 'articleQuote' | 'claimText'>): boolean {
  return blocker.claim.articleQuote !== undefined && claim.location === blocker.claim.location &&
    claim.articleQuote === blocker.claim.articleQuote && claim.claimText === blocker.claim.claimText;
}

function sourceKey(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol)) return value;
    for (const name of Array.from(url.searchParams.keys())) if (/^(?:utm_.*|fbclid|gclid)$/iu.test(name)) url.searchParams.delete(name);
    url.searchParams.sort();
    return `${url.host.replace(/^www\./u, '')}${url.pathname.replace(/\/$/u, '')}${url.search}`;
  } catch { return value; }
}

export function isNewBlockerEvidence(blocker: FactBlocker, proof: Proof): boolean {
  const quote = evidenceText(proof.quote);
  const source = sourceKey(proof.sourceReference);
  return !!quote && !blocker.knownProofs.some(old => {
    const previous = evidenceText(old.quote);
    return previous === '' ? source !== undefined && source === sourceKey(old.sourceReference) :
      quote.includes(previous) || previous.includes(quote);
  });
}

export function isSpecificBlockerResolution(claim: FactClaim, quote: string, explanation: string): boolean {
  if (evidenceText(quote).length < 8 || evidenceText(explanation).length < 8) return false;
  const grounding = evidenceText(explanation);
  return Array.from(words.segment(`${claim.claimText} ${claim.articleQuote ?? ''}`)).some(({ segment, isWordLike }) => {
    const term = evidenceText(segment);
    return isWordLike && term.length >= 2 && !abstractWords.has(term) && grounding.includes(term);
  });
}

function changedRange(original: string, replacement: string, quote: string) {
  const at = original.indexOf(quote);
  if (at < 0 || at !== original.lastIndexOf(quote)) return;
  const left = original.slice(Math.max(0, at - 24), at), right = original.slice(at + quote.length, at + quote.length + 24);
  const start = left ? replacement.indexOf(left) : 0;
  const end = right ? replacement.lastIndexOf(right) : replacement.length;
  if (start >= 0 && end >= start + left.length && (!left || replacement.lastIndexOf(left) === start) &&
      (!right || replacement.indexOf(right) === end)) return { start: start + left.length, end };

  // Adjacent corrections can erase both anchors. Revisit a corresponding
  // sentence only when the sentence boundaries and some wording survive.
  const sentences = new Intl.Segmenter('zh', { granularity: 'sentence' });
  const old = [...sentences.segment(original)], current = [...sentences.segment(replacement)];
  if (old.length !== current.length) return;
  const sentence = current[old.findIndex(s => s.segment.includes(quote))];
  if (!sentence || ![...quote.matchAll(/(?=(\p{L}{4}))/gu)].some(m => sentence.segment.includes(m[1]!))) return;
  return { start: sentence.index, end: sentence.index + sentence.segment.length };
}

// Recheck a replacement in the same saved block, even if extraction sampled
// other facts this time. Do not revive a deleted sentence or a removed block.
export function revisedFactChecks(storage: Store, projectId: string, binding: FactBinding) {
  const { status, snapshot, assessment } = storage.getFactCheckStatus(projectId);
  if (status !== 'stale' || !snapshot || !assessment?.payload.claims.some(blocksPublication) ||
      snapshot.bodyVersionId === binding.body.id) return [];
  const old = storage.getBodyDocument(snapshot.bodyVersionId);
  const current = storage.getBodyDocument(binding.body.id);
  if (!old || !current) return [];
  const checks = [];
  for (const claim of assessment.payload.claims) {
    const quote = claim.articleQuote;
    if (!quote || claim.location !== 'body' || !blocksPublication(claim) || binding.body.content.includes(quote)) continue;
    const blocks = old.blocks.filter(block => block.content.includes(quote));
    if (blocks.length !== 1) continue;
    const block = blocks[0]!;
    const replacement = current.blocks.find(b => b.id === block.id)?.content;
    if (!replacement) continue;
    const range = changedRange(block.content, replacement, quote);
    if (!range) continue;
    const { start, end } = range;
    const amended = replacement.slice(start, end).trim();
    if (!amended || amended.length > 600 || !binding.body.content.includes(amended)) continue;
    const articleQuote = /^(?:这|上述|该|其中)/u.test(amended) && end <= 1200
      ? replacement.slice(0, end).trim() : amended;
    const matchedEvidenceIds = snapshot.evidenceVersionId === binding.evidence.id && claim.matchedEvidenceId
      ? [claim.matchedEvidenceId] : [];
    checks.push({ articleQuote, claimText: amended, location: 'body' as const, matchedEvidenceIds,
      suggestedQuery: amended.slice(0, 128), requireCorrectionSupport: true as const });
  }
  return checks;
}

function historicalInput(storage: Store, assessment: PersistedFactAssessment, bodyId: string, titleId: string, evidenceId: string) {
  const actor = assessment.actor;
  const events = actor.kind === 'agent' && actor.runId ? storage.listRunEvents(actor.runId) : [];
  const match = events.findLast(event => {
    const receipt = event.payload.result as { toolName?: string; ok?: boolean; result?: FactPreparation } | undefined;
    return event.type === 'tool.completed' && event.projectSeq < assessment.createdEventSeq &&
      receipt?.toolName === 'prepare_fact_check' && receipt.ok && receipt.result?.bodyVersionId === bodyId &&
      receipt.result.evidenceVersionId === evidenceId && (receipt.result.titleVersionId === titleId || receipt.result.defaultTitleContent !== undefined);
  });
  const preparation = (match?.payload.result as { result?: FactPreparation } | undefined)?.result;
  const requests = new Map(events.filter(event => event.type === 'request.dispatch_attempted')
    .map(event => [event.payload.requestId, event]));
  const requestedRetry = new Set<string>();
  const retried = new Set<string>();
  const groups = events.flatMap(event => {
    const receipt = event.payload.result as { toolName?: string; ok?: boolean; result?: {
      preparationId?: string; claimIds?: string[]; retryClaimIds?: string[];
    } } | undefined;
    if (event.type !== 'tool.completed' || event.projectSeq >= assessment.createdEventSeq || !preparation ||
        receipt?.toolName !== 'record_fact_judgment' || !receipt.ok || receipt.result?.preparationId !== preparation.preparationId) return [];
    const recovered = typeof event.payload.recoveryOfOperationId === 'string' && events.find(row =>
      row.operationId === event.payload.recoveryOfOperationId && row.type === 'tool.failed' && row.projectSeq < event.projectSeq);
    const dispatch = requests.get(recovered ? recovered.payload.requestId : event.payload.requestId);
    const id = dispatch?.payload.snapshotId;
    const snapshot = typeof id === 'string' ? storage.getRequestSnapshot(id) : null;
    if (snapshot?.projectId !== assessment.projectId || snapshot.runId !== (actor.kind === 'agent' ? actor.runId : null)) return [];
    try {
      const input = JSON.parse(snapshot.request.messages[1]?.content ?? 'null');
      if (input?.factPhase !== 'verify' || input.bodyVersionId !== bodyId || input.evidenceVersionId !== evidenceId ||
          input.titleVersionId !== preparation.titleVersionId || !Array.isArray(input.claims)) return [];
      const restored = restoreFactJudgment(input, dispatch?.payload.fixedFactEvidence) ?? [];
      for (const group of restored) {
        if (receipt.result.retryClaimIds?.includes(group.claimId)) requestedRetry.add(group.claimId);
        else if (requestedRetry.has(group.claimId) && group.route === 'ledger' &&
            receipt.result.claimIds?.includes(group.claimId)) retried.add(group.claimId);
      }
      return restored;
    } catch { return []; }
  });
  return { preparation, groups, retried };
}

// Recover the locator, not the verdict. It must belong to the same title
// and have been sent and cited as an independent fact on this manuscript.
function otherTitlePremises(title: FactClaim, body: string, claims: FactClaim[], prepared: Prepared[], groups: Group[]) {
  return prepared.filter(p => {
    if (p.location !== 'title' || !p.requireTitleSupport || p.articleQuote !== title.articleQuote ||
        !p.bodyQuote || p.bodyQuote === title.bodyQuote || !body.includes(p.bodyQuote)) return false;
    const c = claims.find(c => c.claimId === p.claimId);
    if (!c || c.location !== 'title' || c.claimText !== p.claimText || c.articleQuote !== p.articleQuote ||
        c.bodyQuote !== p.bodyQuote || c.status !== 'SUPPORTED' || c.supportScope !== 'full' || c.risk !== 'green') return false;
    return groups.some(g => g.claimId === p.claimId && g.titleClaim && g.route === 'ledger' &&
      g.articleQuote === p.articleQuote && g.claimText === p.claimText && g.bodyQuote === p.bodyQuote &&
      g.evidence.some(e => isLedger(e) && e.id === c.matchedEvidenceId && p.matchedEvidenceIds.includes(e.id)));
  });
}

// A new extraction is a sample, not evidence that an earlier uncertainty
// disappeared. Re-use only the locator and candidate ids, never a verdict.
type FollowUp = { claim: FactClaim; prepared: Prepared | undefined };
function priorChecks(pending: Map<string, FollowUp>) {
  type Locator = Pick<Prepared, 'articleQuote' | 'claimText' | 'location' | 'bodyQuote' | 'matchedEvidenceIds'> &
    { suggestedQuery: string; previousGapQuote?: string };
  return [...pending.values()].flatMap<Locator>(({ claim, prepared }) => {
    const { articleQuote, claimText, location, bodyQuote } = claim;
    if (!articleQuote || (location !== 'body' && location !== 'title' && location !== 'distributionCopy')) return [];
    const gap = claim.externalGap;
    return [{ articleQuote, claimText, location, ...(bodyQuote ? { bodyQuote } : {}),
      ...(gap?.status === 'UNSUPPORTED' ? { previousGapQuote: gap.articleQuote } : {}),
      matchedEvidenceIds: [...new Set([...(prepared?.candidateEvidenceIds ?? []), ...(prepared?.matchedEvidenceIds ?? []),
        ...(claim.matchedEvidenceId ? [claim.matchedEvidenceId] : [])])],
      suggestedQuery: prepared?.suggestedQuery || claimText.slice(0, 280) }];
  });
}

export function activeFactBlockers(storage: Store, projectId: string, runId: string, binding: FactBinding): FactBlocker[] {
  return factFollowUps(storage, projectId, runId, binding).blockers;
}

/** Track each publication field independently. A retry cannot inherit its own report. */
export function factFollowUps(storage: Store, projectId: string, runId: string, binding: FactBinding) {
  const incomplete = new Map<string, FollowUp>();
  const bodyHash = contentHash(binding.body.content);
  const evidenceHash = contentHash(binding.evidence.content);
  const finalTitle = binding.finalTitle ?? finalLockedTitle(defaultFactTitleContent(binding.body.content));
  const copy = binding.distributionCopy ?? '';
  const articleAt = (location: string) => location === 'body' ? binding.body.content : location === 'title' ? finalTitle :
    location === 'distributionCopy' ? copy : null;
  const currentLedger = ledgerEntries(binding.evidence.content);
  const pending = new Map<string, FactBlocker>();
  const references = new Map<string, string>();
  for (const event of storage.listEvents(projectId)) {
    const id = event.payload.snapshotId;
    if (event.type !== 'fact.assessment_recorded' || typeof id !== 'string' ||
        (event.actor.kind === 'agent' && event.actor.runId === runId)) continue;
    const snapshot = storage.getFactCheckSnapshot(id);
    if (snapshot?.projectId !== projectId) continue;
    const sameBody = snapshot.bodyHash === bodyHash;
    const title = storage.getArtifactVersion(snapshot.titleVersionId);
    const sameTitle = title?.projectId === projectId && finalLockedTitle(title.content) === finalTitle;
    const sameCopy = title?.projectId === projectId && (lockedDistributionCopy(title.content) ?? '') === copy;
    const assessment = storage.getFactCheckAssessment(id);
    if (assessment?.projectId !== projectId || assessment.createdEventSeq !== event.projectSeq || assessment.id !== event.payload.assessmentId ||
        (assessment.actor.kind === 'agent' && assessment.actor.runId === runId)) continue;
    // Editing an unrelated paragraph must not clear a known error still
    // quoted verbatim in the revised body. Never carry a removed assertion.
    const comparable = assessment.payload.claims.filter(claim => {
      if (claim.location === 'title') return sameTitle;
      if (claim.location === 'distributionCopy') return sameCopy;
      return sameBody || claim.location === 'body' && claim.articleQuote && binding.body.content.includes(claim.articleQuote) &&
        (blocksPublication(claim) || claim.priorBlocker);
    });
    const red = comparable.filter(blocksPublication);
    for (const claim of comparable) {
      const followUp = claim.priorBlocker;
      if (followUp?.status !== 'resolved_by_evidence' || !followUp.evidence || claim.status !== 'SUPPORTED' || claim.risk !== 'green') continue;
      // A split title or recommendation depends on that draft's context.
      // Its recorded primary proof alone cannot establish both premises.
      const resolved = references.get(identity(followUp.snapshotId, followUp.claimId));
      const blocker = resolved ? pending.get(resolved) : undefined;
      if (claim.location === 'title' && blocker && (claim.claimText !== blocker.claim.claimText || blocker.retriedTitle) &&
          (!sameBody || snapshot.evidenceHash !== evidenceHash || snapshot.evidenceVersionId !== binding.evidence.id)) continue;
      if (!sameBody && claim.location === 'title' && historicalInput(storage, assessment,
        snapshot.bodyVersionId, snapshot.titleVersionId, snapshot.evidenceVersionId).groups
          .some(g => g.claimId === claim.claimId && g.adviceContext)) continue;
      const proof = followUp.evidence;
      if (proof.ledgerId && !currentLedger.some(row => row.ledgerId === proof.ledgerId && row.source_quote.includes(proof.quote) &&
        sourceKey(row.url || undefined) === sourceKey(proof.sourceReference))) continue;
      if (resolved && blocker?.snapshotId === followUp.snapshotId && blocker.claim.claimId === followUp.claimId) pending.delete(resolved);
    }
    // Keep an unresolved locator across independent title/copy edits and
    // same-content body restores. Candidate ids still belong to one ledger.
    const sameLedger = snapshot.evidenceVersionId === binding.evidence.id && snapshot.evidenceHash === evidenceHash;
    const unchanged = sameLedger ? comparable.filter(claim => claim.location === 'body' ? sameBody :
      claim.location === 'title' ? sameTitle : claim.location === 'distributionCopy' && sameCopy) : [];
    for (const claim of unchanged) {
      if (claim.status !== 'UNSUPPORTED' || blocksPublication(claim)) incomplete.delete(followUpKey(claim));
    }
    const unresolved = unchanged.filter(claim => claim.status === 'UNSUPPORTED' && !blocksPublication(claim));
    if (!red.length && !unresolved.length) continue;
    const { preparation, groups, retried } = historicalInput(storage, assessment, snapshot.bodyVersionId, snapshot.titleVersionId, snapshot.evidenceVersionId);
    for (const claim of unresolved) {
      if (!claim.articleQuote || !articleAt(claim.location)?.includes(claim.articleQuote) ||
          (claim.bodyQuote && !binding.body.content.includes(claim.bodyQuote))) continue;
      const prepared = preparation?.claims.find(c => c.claimId === claim.claimId &&
        c.location === claim.location && c.claimText === claim.claimText && c.articleQuote === claim.articleQuote);
      const located = claim.location === 'body'
        ? { ...claim, articleQuote: completeCitationLocator(binding.body.content, claim.articleQuote) } : claim;
      incomplete.set(followUpKey(located), { claim: located, prepared });
    }
    if (!red.length) continue;
    const ledger = ledgerEntries(storage.getArtifactVersion(snapshot.evidenceVersionId)?.content ?? '');
    for (const claim of red) {
      const prepared = preparation?.claims.find(item => item.claimId === claim.claimId && item.claimText === claim.claimText && item.location === claim.location);
      const source = articleAt(claim.location);
      const articleQuote = [claim.articleQuote, prepared?.articleQuote, claim.claimText].find(quote => quote && source?.includes(quote));
      const anchored = { ...claim, articleQuote };
      const prior = claim.priorBlocker;
      const referenced = prior ? references.get(identity(prior.snapshotId, prior.claimId)) : undefined;
      const key = referenced ?? blockerKey(anchored);
      const knownProofs: Proof[] = [
        ...groups.filter(group => group.claimId === claim.claimId && (group.route === 'gap' ||
          group.articleQuote === articleQuote && group.claimText === claim.claimText)).flatMap(group => group.evidence.map(row => ({
            quote: isLedger(row) ? row.source_quote : row.text, ...(row.url ? { sourceReference: row.url } : {}),
          }))),
        ...ledger.filter(row => row.ledgerId === claim.matchedEvidenceId && row.source_quote.trim()).map(row => ({ quote: row.source_quote,
          ...(row.url ? { sourceReference: row.url } : {}),
        })),
      ];
      for (const url of claim.sourceReference?.match(/https?:\/\/\S+/gu) ?? []) {
        // A legacy URL without its excerpt cannot distinguish a different passage on the same page.
        if (!knownProofs.some(proof => proof.quote.trim() && sourceKey(proof.sourceReference) === sourceKey(url))) {
          knownProofs.push({ quote: '', sourceReference: url });
        }
      }
      const existing = pending.get(key);
      if (existing) {
        const knownKeys = new Set(existing.knownProofs.map(proof => JSON.stringify([sourceKey(proof.sourceReference), evidenceText(proof.quote)])));
        existing.knownProofs.push(...knownProofs.filter(proof => !knownKeys.has(JSON.stringify([sourceKey(proof.sourceReference), evidenceText(proof.quote)]))));
      }
      else {
        const original = groups.find(g => g.claimId === claim.claimId && g.route !== 'gap' &&
          g.articleQuote === articleQuote && g.claimText === claim.claimText);
        const gap = groups.find(g => g.claimId === claim.claimId && g.route === 'gap' &&
          g.articleQuote === claim.externalGap?.articleQuote);
        const titlePremises = sameBody && sameLedger && original?.titleClaim && original.bodyQuote === claim.bodyQuote &&
          (gap || retried.has(claim.claimId)) && claim.location === 'title' && preparation
          ? otherTitlePremises(anchored, binding.body.content, comparable, preparation.claims, groups) : undefined;
        const priorReview = original && sameBody ? {
          ...(titlePremises?.length ? { titlePremises } : {}),
          ...(original.adviceContext ? { adviceContext: original.adviceContext } : {}),
          ...(gap ? { gapTarget: gap.claimText } : {}),
          originalQuotes: original.evidence.map(e => isLedger(e) ? e.source_quote : e.text),
        } : undefined;
        pending.set(key, { snapshotId: snapshot.snapshotId, claim: anchored, prepared, knownProofs,
          ...(original?.titleClaim && retried.has(claim.claimId) ? { retriedTitle: true as const } : {}),
          ...(priorReview ? { priorReview } : {}) });
      }
      references.set(identity(snapshot.snapshotId, claim.claimId), key);
    }
  }
  for (const unresolved of pending.values()) incomplete.delete(followUpKey(unresolved.claim));
  return { blockers: [...pending.values()], incomplete: priorChecks(incomplete) };
}
