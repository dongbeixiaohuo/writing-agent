import type { MaterialRecord } from '../../writing-core/src/index.js';
import { ledgerEntries } from './fact-ledger-comparison.js';
import type { SessionStore } from '../../runtime/session/src/index.js';
import { sourceReferenceMetadata } from '../../writing-core/src/source-reference.js';

/** Intake turns are instructions, not evidence. Only a complete, short set
 * can travel as the research task. Longer and mixed inputs keep the read path. */
export function inlineResearchTask(materials: readonly MaterialRecord[]) {
  if (!materials.length || materials.some(m => !m.id.startsWith('intake-user-') ||
      m.sourceKind !== 'pasted_text' || !m.content.trim())) return;
  const task = materials.map(m => m.content).join('\n');
  return task.length <= 1400 ? task : undefined;
}

/** Small, already-authorized local inputs need no model/tool round trip.
 * Oversized inputs are not silently truncated or credited as fully supplied. */
export function inlineMaterialContext(materials: readonly MaterialRecord[]) {
  let remaining = 12_000;
  return materials.flatMap(material => {
    const length = Array.from(material.content).length;
    if (length > 6_000 || length > remaining) return [];
    remaining -= length;
    return [{ materialId: material.id, contentVersionId: material.contentVersionId,
      displayName: material.displayName,
      ...sourceReferenceMetadata(material.sourceReference),
      content: material.content, offset: 0, nextOffset: length, totalChars: length, truncated: false,
      delivery: 'inline_full', role: material.role, trustLabel: material.trustLabel,
      sourceKind: material.sourceKind, instructionAuthority: 'none',
      permissionScope: material.permissionScope }];
  });
}

/** A writer can page the same authorized material version used to locate each ledger quote. */
export function draftLocalMaterialContext(materials: readonly MaterialRecord[], evidence: string, selectedIds: readonly string[]) {
  const inline = inlineMaterialContext(materials);
  const omitted = materials.filter(m => !inline.some(item => item.materialId === m.id));
  if (!omitted.length) return { inline, catalog: [], excerpts: [] };
  const catalog = omitted.map(m => ({ materialId: m.id, contentVersionId: m.contentVersionId, displayName: m.displayName,
    role: m.role, totalChars: Array.from(m.content).length, instructionAuthority: 'none' }));
  const selected = new Set(selectedIds);
  const rows = ledgerEntries(evidence).filter(row => row.source_quote.trim() && (!selected.size || selected.has(row.ledgerId)));
  const excerpts = [];
  let remaining = 7_200;
  for (const row of rows) {
    const matches = omitted.filter(m => (!row.url || row.url === m.sourceReference) && m.content.includes(row.source_quote));
    if (matches.length !== 1) continue;
    const material = matches[0]!;
    const offset = Array.from(material.content.slice(0, material.content.indexOf(row.source_quote))).length;
    const quote = Array.from(row.source_quote);
    const length = Math.min(600, remaining, quote.length);
    remaining -= length;
    excerpts.push({ evidenceId: row.ledgerId, materialId: material.id, contentVersionId: material.contentVersionId, offset,
      source_quote: quote.slice(0, length).join(''), quoteLength: quote.length, truncated: quote.length > length,
      use_boundary: row.use_boundary.slice(0, 300) });
  }
  return { inline, catalog, excerpts };
}

/** Only a dispatched, persisted request proves delivery, not catalogue presence
 * or a model's assertion. Compare exact bytes and versions against local data. */
export function deliveredInlineMaterialIds(storage: Pick<SessionStore, 'listRunEvents' | 'getRequestSnapshot'>,
  runId: string, materials: readonly MaterialRecord[]): string[] {
  const supplied = new Set<string>();
  // A lean later-stage request does not revoke a real earlier full delivery.
  // Credit only this run's dispatched snapshots and exact current versions.
  const dispatches = storage.listRunEvents(runId).filter(e => e.type === 'request.dispatch_attempted').reverse();
  for (const dispatch of dispatches) {
    if (supplied.size === materials.length) break;
    if (typeof dispatch.payload.snapshotId !== 'string') continue;
    const snapshot = storage.getRequestSnapshot(dispatch.payload.snapshotId);
    if (!snapshot || snapshot.runId !== runId) continue;
    for (const message of snapshot.request.messages) {
      if (message.role !== 'user') continue;
      const marker = '\nCOLLABORATION_STATE=';
      const offset = message.content.lastIndexOf(marker);
      if (offset < 0) continue;
      let state;
      try { state = JSON.parse(message.content.slice(offset + marker.length)); } catch { continue; }
      // A spent search budget does not revoke instructions already delivered
      // in this run. The caller supplies only the bound, current versions.
      if (dispatch.payload.actor === 'research' && state?.actor === 'research' && state.researchPhase === 'plan' &&
          typeof state.task === 'string' && state.task === inlineResearchTask(materials) &&
          materials.every(m => m.projectId === snapshot.projectId)) {
        for (const m of materials) supplied.add(m.id);
      }
      if (!Array.isArray(state?.materials)) continue;
      for (const item of state.materials) {
        const material = materials.find(m => m.id === item?.materialId);
        if (material && snapshot.projectId === material.projectId && item.delivery === 'inline_full' && item.contentVersionId === material.contentVersionId &&
          item.content === material.content && item.role === material.role && item.trustLabel === material.trustLabel &&
          item.sourceKind === material.sourceKind && item.instructionAuthority === 'none' && item.permissionScope === material.permissionScope &&
          item.offset === 0 && item.truncated === false && item.totalChars === Array.from(material.content).length &&
          item.nextOffset === item.totalChars) supplied.add(material.id);
      }
    }
  }
  return [...supplied];
}
