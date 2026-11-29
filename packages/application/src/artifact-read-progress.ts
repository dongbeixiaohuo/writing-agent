import type { RuntimeEvent } from '../../runtime/session/src/index.js';
import type { ArtifactVersion } from '../../writing-core/src/index.js';

interface ReadProgress { nextOffset: number; complete: boolean }

/** Only contiguous, successful reads of this immutable version satisfy a continuation. */
export function artifactReadProgress(events: readonly RuntimeEvent[], getVersion: (id: string) => ArtifactVersion | null) {
  const progress = new Map<string, ReadProgress>();
  const pages = new Map<string, { chars: string[]; hash: string; ranges: [number, number][] }>();
  for (const event of events) {
    if (event.type !== 'tool.completed') continue;
    const envelope = event.payload.result as {ok?: boolean; toolName?: string; result?: {
      versionId?: string; contentHash?: string; content?: string; offset?: number; nextOffset?: number; totalChars?: number;
      truncated?: boolean;
    }} | undefined;
    const row = envelope?.result;
    if (!row?.versionId || envelope?.ok !== true || envelope.toolName !== 'read_artifact_version') continue;
    if (row.offset === undefined && row.nextOffset === undefined && row.totalChars === undefined && row.truncated === undefined) {
      // Whole-version receipts, including those persisted by older releases.
      const version = getVersion(row.versionId);
      if (version?.projectId === event.projectId && version.content === row.content && version.contentHash === row.contentHash) {
        progress.set(row.versionId, { nextOffset: 0, complete: true });
      }
      continue;
    }
    const { offset, nextOffset } = row;
    if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 ||
        typeof nextOffset !== 'number' || !Number.isSafeInteger(nextOffset) || nextOffset <= offset) continue;
    let entry = pages.get(row.versionId);
    if (!entry) {
      const version = getVersion(row.versionId);
      if (!version || version.projectId !== event.projectId) continue;
      entry = { chars: Array.from(version.content), hash: version.contentHash, ranges: [] };
      pages.set(row.versionId, entry);
    }
    if (row.contentHash !== entry.hash || row.totalChars !== entry.chars.length || nextOffset > row.totalChars ||
        row.truncated !== (nextOffset < row.totalChars) || row.content !== entry.chars.slice(offset, nextOffset).join('')) continue;
    entry.ranges.push([offset, nextOffset]);
  }
  for (const [id, { chars, ranges }] of pages) {
    if (progress.has(id)) continue;
    let nextOffset = 0;
    for (const [start, end] of ranges.sort((a, b) => a[0] - b[0])) {
      if (start > nextOffset) break;
      nextOffset = Math.max(end, nextOffset);
    }
    progress.set(id, { nextOffset, complete: nextOffset === chars.length });
  }
  return progress;
}

export function resumedArtifactReadProgress(events: readonly RuntimeEvent[], getVersion: (id: string) => ArtifactVersion | null) {
  const boundary = events.findLastIndex(event => event.type === 'run.resumed');
  return artifactReadProgress(events.slice(boundary + 1), getVersion);
}
