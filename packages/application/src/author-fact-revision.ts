import { ToolExecutionFault } from '../../runtime/tools/src/index.js';
import type { BodyDocument, FactCheckStatusView } from '../../writing-core/src/index.js';
import { ledgerEntries, listFactDurations, sharesFactContext, verifyLedgerCandidates, type LedgerEntry } from './fact-ledger-comparison.js';
import type { WritingApplicationStorage } from './index.js';

type FactRevisionFinding = { claimId: string; articleQuote: string | null; claimText: string; recommendedAction: string;
  evidenceSummary: string; blockIds: string[]; evidence: LedgerEntry[] };

const minutesPerUnit: Readonly<Record<string, number>> = { minutes: 1, hours: 60, days: 1440, weeks: 10080 };
function durationKey(key: string) {
  const [unit, amount] = key.split(':');
  return unit && amount && minutesPerUnit[unit] ? `minutes:${Number(amount) * minutesPerUnit[unit]}` : key;
}

function blocksForFactQuote(body: BodyDocument, quote: string, locks: ReadonlySet<string>) {
  const article = body.content.replace(/\r\n?/gu, '\n');
  const excerpt = quote.replace(/\r\n?/gu, '\n');
  const from = article.indexOf(excerpt);
  if (from < 0 || from !== article.lastIndexOf(excerpt)) return [];
  const to = from + excerpt.length;
  const ids: string[] = [];
  let cursor = 0;
  for (const block of body.blocks) {
    const start = article.indexOf(block.content, cursor);
    if (start < 0) return [];
    if (start >= to) break;
    cursor = start + block.content.length;
    if (cursor > from && block.kind !== 'heading' && !locks.has(block.id)) ids.push(block.id);
  }
  return ids;
}

export function authorFactRevision(storage: WritingApplicationStorage, body: BodyDocument | null, status: FactCheckStatusView) {
  const { snapshot, assessment } = status;
  if (!body || status.status !== 'blocked' || !snapshot || !assessment || snapshot.bodyVersionId !== body.versionId) return null;
  const evidence = storage.getArtifactVersion(snapshot.evidenceVersionId);
  const rows = evidence ? ledgerEntries(evidence.content) : [];
  const evidenceIds = rows.map(row => row.ledgerId);
  const locks = new Set(storage.listBodyBlockLocks(snapshot.projectId).map(lock => lock.blockId));
  const prepared = assessment.actor.kind === 'agent' ? storage.listRunEvents(assessment.actor.runId).findLast(event => {
    const result = event.payload.result as { ok?: boolean; toolName?: string; result?: { bodyVersionId?: string } } | undefined;
    return event.type === 'tool.completed' && event.projectSeq < assessment.createdEventSeq && result?.ok === true &&
      result.toolName === 'prepare_fact_check' && result.result?.bodyVersionId === body.versionId;
  }) : undefined;
  const preparation = prepared?.payload.result as { result?: { claims?: { claimId: string; claimText: string; articleQuote: string }[] } } | undefined;
  const claimedQuotes = new Map(preparation?.result?.claims?.map(item => [item.claimId, item]));
  const findings: FactRevisionFinding[] = assessment.payload.claims.filter(claim => assessment.blockers.includes(claim.claimId)).map(claim => {
    const saved = claimedQuotes.get(claim.claimId);
    const quote = [claim.articleQuote, claim.externalGap?.articleQuote, saved?.claimText === claim.claimText ? saved?.articleQuote : null,
      claim.claimText].find(value => value && body.content.includes(value));
    const articleQuote = ['body', '正文'].includes(claim.location) ? quote ?? null : null;
    const blockIds = articleQuote ? blocksForFactQuote(body, articleQuote, locks) : [];
    // A recorded comparison already identified the conflicting source. Fuzzy
    // rematching the incorrect attribution can pull in the very outlet it confused.
    const compared = claim.ledgerComparison?.status === 'CONTRADICTED' ? claim.ledgerComparison.evidenceIds : [];
    const matchedIds = new Set(!articleQuote ? [] : compared.length ? compared
      : verifyLedgerCandidates(articleQuote, claim.claimText, evidenceIds, rows).map(match => match.ledgerId));
    return { claimId: claim.claimId, articleQuote, claimText: claim.claimText, evidenceSummary: claim.evidenceSummary,
      recommendedAction: claim.recommendedAction, blockIds, evidence: rows.filter(row => matchedIds.has(row.ledgerId)) };
  });
  return { assessmentId: assessment.id, snapshotId: snapshot.snapshotId, evidenceVersionId: snapshot.evidenceVersionId,
    titleVersionId: snapshot.titleVersionId, findings };
}

export function verifyAuthorFactRevision(body: BodyDocument, findings: readonly FactRevisionFinding[],
  edits: readonly { blockId: string; content: string | null }[], unresolved: readonly { claimId: string; reason: string }[]) {
  for (const edit of edits) {
    const block = body.blocks.find(item => item.id === edit.blockId);
    const located = findings.filter(finding => finding.blockIds.includes(edit.blockId));
    if (!block || !located.length || edit.content === null) continue;
    const before = new Set(listFactDurations(block.content).map(duration => durationKey(duration.key)));
    const after = listFactDurations(edit.content);
    const afterKeys = new Set(after.map(duration => durationKey(duration.key)));
    const added = after.filter(duration => !before.has(durationKey(duration.key)));
    for (const finding of located) {
      const excerptDurations = listFactDurations(finding.articleQuote ?? '');
      for (const source of finding.evidence) {
        const sourceDurations = listFactDurations(source.source_quote);
        const anchored = sourceDurations.filter(fromSource => excerptDurations.some(inDraft => durationKey(inDraft.key) === durationKey(fromSource.key) &&
          sharesFactContext(inDraft.context, fromSource.context)));
        const lostSupportedDuration = anchored.some(duration => before.has(durationKey(duration.key)) && !afterKeys.has(durationKey(duration.key)));
        const wrong = added.find(duration => !sourceDurations.some(inSource => durationKey(inSource.key) === durationKey(duration.key)) &&
          (lostSupportedDuration || anchored.some(fromSource => sharesFactContext(duration.context, fromSource.context))));
        if (wrong) throw new ToolExecutionFault('FACT_REVISION_SOURCE_MISMATCH',
          `${finding.claimId} 的替换写入了“${wrong.text}”，匹配的 ${source.ledgerId} 原文为“${source.source_quote}”。稿件原句：“${finding.articleQuote}”。请忠实归因，或删去具体时长。`, true);
      }
    }
  }
  const editedIds = new Set<string>();
  for (const edit of edits) {
    const block = body.blocks.find(item => item.id === edit.blockId);
    if (!block || !findings.some(finding => finding.blockIds.includes(edit.blockId)) || editedIds.has(edit.blockId) ||
        (edit.content !== null && (!edit.content.trim() || edit.content.trim() === block.content.trim() || /^#\s/mu.test(edit.content)))) {
      throw new ToolExecutionFault('FACT_REVISION_TARGET_INVALID',
        '只修改已定位的阻断段落，每段最多一次。提交确有变化的正文，删除整段用 null，保留或无法应用须说明对应原句和理由。', true);
    }
    editedIds.add(edit.blockId);
  }
  const pending = new Map(unresolved.map(item => [item.claimId, item.reason.trim()]));
  if (unresolved.length !== pending.size || [...pending].some(([id, reason]) => !reason || !findings.some(finding => finding.claimId === id))) {
    throw new ToolExecutionFault('FACT_REVISION_REASON_INVALID', '无法应用的项目须使用已保存核查条目的编号，并为每项说明具体原因。', true);
  }
  const missing = findings.filter(finding => !pending.has(finding.claimId) && !finding.blockIds.some(id => editedIds.has(id)));
  if (missing.length) throw new ToolExecutionFault('FACT_REVISION_FINDINGS_MISSING',
    `以下阻断项没有对应修改或说明：${missing.map(finding => `“${finding.articleQuote ?? finding.claimText}”`).join('、')}。`, true);
  return findings.flatMap(finding => pending.has(finding.claimId) ? [{ quote: finding.articleQuote ?? finding.claimText,
    reason: pending.get(finding.claimId)! }] : []);
}
