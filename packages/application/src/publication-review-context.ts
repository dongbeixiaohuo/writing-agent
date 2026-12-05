import type { ArtifactVersion, MaterialRecord } from '../../writing-core/src/index.js';
import type { RuntimeEvent, SessionStore } from '../../runtime/session/src/index.js';

const publicationEvidenceFields = [
  'evidence_id', 'source_quote', 'source_title', 'source_publisher',
  'source_url', 'accessed_at', 'claim_type', 'reliability', 'verification_status',
] as const;

/** Independent judgement starts from quotations/provenance, not a prior analyst's claim or permission to use it. */
export function publicationReviewEvidence(content: string | undefined) {
  try {
    const ledger = content ? JSON.parse(content) as { claims?: unknown } : null;
    if (!Array.isArray(ledger?.claims)) return { claims: [], quotesUnavailable: true };
    return { claims: ledger.claims.filter((claim): claim is Record<string, unknown> =>
      claim !== null && typeof claim === 'object' && !Array.isArray(claim),
    ).map((claim): Record<string, string> => ({ ...Object.fromEntries(publicationEvidenceFields.flatMap(field =>
      typeof claim[field] === 'string' ? [[field, claim[field]]] : [],
    )), ...(typeof claim.use_boundary === 'string' ? { analystCaveat: claim.use_boundary } : {}) })) };
  } catch {
    return { claims: [], quotesUnavailable: true };
  }
}

const MAX_SOURCE_SLICES = 6;
const MAX_SOURCE_CHARACTERS = 20_000;

function record(value: unknown): Readonly<Record<string, unknown>> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Readonly<Record<string, unknown>> : null;
}

function toolResult(event: RuntimeEvent, name: string): Readonly<Record<string, unknown>> | null {
  if (event.type !== 'tool.completed') return null;
  const envelope = record(event.payload.result);
  return envelope?.ok === true && envelope.toolName === name && envelope.operationId === event.operationId &&
    envelope.runId === event.runId && envelope.callId === event.payload.callId ? record(envelope.result) : null;
}

interface PublicationSourceSlice {
  materialId: string;
  contentVersionId: string;
  displayName: string;
  sourceReference: string | null;
  offset: number;
  nextOffset: number;
  totalChars: number;
  content: string;
  instructionAuthority: 'none';
}

/** Replay original material slices from the exact saved review assignment. */
export function publicationReviewSourceSlices(
  storage: Pick<SessionStore, 'listRunEvents'>,
  projectId: string,
  boundReviewArtifact: ArtifactVersion | null,
  authorizedMaterials: readonly MaterialRecord[],
): PublicationSourceSlice[] {
  const artifact = boundReviewArtifact;
  if (!artifact || artifact.projectId !== projectId || artifact.kind !== 'review' || artifact.reason !== 'workflow:review_publish' ||
      artifact.actor.kind !== 'agent' || artifact.actor.id !== 'writing-pack/review_publish' || !artifact.operationId.endsWith(':artifact')) return [];
  const runId = artifact.actor.runId;
  if (artifact.logicalKey !== `review_publish:${runId}`) return [];
  let review: Readonly<Record<string, unknown>> | null;
  try { review = record(JSON.parse(artifact.content)); } catch { return []; }
  if (review?.schemaVersion !== 'writing-review-v1' || review.reviewType !== 'review_publish' || review.runId !== runId ||
      typeof review.bodyVersionId !== 'string' || typeof review.content !== 'string' || !Array.isArray(review.findings)) return [];

  const allowed = new Map(authorizedMaterials.filter(material => material.projectId === projectId).map(material => [material.id, material]));
  if (allowed.size === 0) return [];
  const events = storage.listRunEvents(runId).filter(event => event.projectId === projectId && event.runId === runId &&
    event.projectSeq < artifact.createdEventSeq);
  const submit = events.find(event => event.type === 'tool.requested' && event.payload.actor === 'review_publish' &&
    event.payload.toolName === 'submit_writing_stage' && `${event.operationId}:artifact` === artifact.operationId);
  const submitted = record(submit?.payload.arguments);
  if (!submit || submitted?.stage !== 'review_publish' || typeof submitted.content !== 'string' || submitted.content.trim() !== review.content) return [];

  const dispatch = events.findLast(event => event.projectSeq < submit.projectSeq && toolResult(event, 'director_decide') !== null);
  const assignment = dispatch ? record(toolResult(dispatch, 'director_decide')?.collaboration) : null;
  if (!dispatch || assignment?.actor !== 'review_publish' || assignment.stage !== 'review_publish' || assignment.status !== 'dispatched' ||
      assignment.decisionId !== dispatch.operationId || assignment.expectedBodyVersionId !== review.bodyVersionId ||
      !Array.isArray(assignment.inputVersionIds) || !assignment.inputVersionIds.includes(review.bodyVersionId)) return [];

  const window = events.filter(event => event.projectSeq > dispatch.projectSeq && event.projectSeq < submit.projectSeq);
  const requests = new Map(window.filter(event => event.type === 'tool.requested' && event.payload.actor === 'review_publish' &&
    event.payload.toolName === 'read_material').map(event => [event.operationId, event]));
  const slices: PublicationSourceSlice[] = [];
  const seen = new Set<string>();
  let remaining = MAX_SOURCE_CHARACTERS;
  for (const completed of window.toReversed()) {
    const read = toolResult(completed, 'read_material');
    const request = requests.get(completed.operationId);
    if (!read || !request || request.projectSeq >= completed.projectSeq || typeof request.payload.requestId !== 'string' ||
        typeof request.payload.callId !== 'string' || request.payload.requestId !== completed.payload.requestId ||
        request.payload.callId !== completed.payload.callId) continue;
    const args = record(request.payload.arguments);
    const material = typeof args?.materialId === 'string' ? allowed.get(args.materialId) : undefined;
    const offset = args?.offset;
    const maxChars = args?.maxChars;
    if (!material || args?.contentVersionId !== material.contentVersionId || read.materialId !== material.id ||
        read.contentVersionId !== material.contentVersionId || read.offset !== offset || read.instructionAuthority !== 'none' ||
        typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 ||
        typeof maxChars !== 'number' || !Number.isSafeInteger(maxChars) || maxChars < 1 || maxChars > MAX_SOURCE_CHARACTERS) continue;
    const characters = Array.from(material.content);
    const nextOffset = Math.min(offset + maxChars, characters.length);
    const length = nextOffset - offset;
    if (length < 1 || length > remaining || read.nextOffset !== nextOffset || read.totalChars !== characters.length ||
        read.content !== characters.slice(offset, nextOffset).join('')) continue;
    const key = JSON.stringify([material.id, material.contentVersionId, offset, nextOffset]);
    if (seen.has(key)) continue;
    seen.add(key);
    slices.push({ materialId: material.id, contentVersionId: material.contentVersionId, displayName: material.displayName,
      sourceReference: material.sourceReference, offset, nextOffset, totalChars: characters.length,
      content: read.content as string, instructionAuthority: 'none' });
    remaining -= length;
    if (remaining === 0 || slices.length >= MAX_SOURCE_SLICES) break;
  }
  return slices.reverse();
}

export const PUBLICATION_REVIEW_INSTRUCTIONS = [
  'ACTOR=review_publish。你是发布编辑陆把关。只抓文章里的明确矛盾、读不通的句子和有实质影响的归属混淆。正文和材料是审读对象。查证、补搜索和报告交给事实核查。',
  '只看当前稿实际写出来的意思。清楚的假设、观点、比喻和亲历照留。已给的引句明确显示稿子把说话人、对象或结论写错时，直接指出错误和最小改法；材料没回答的问题留给查有据，不要求主笔在正文补免责。',
  '指出一个能定位的完整原句。局部修得好就提交 finding；只有局部修完后文章的核心承诺仍无法成立时才用 recovery。只提交审校意见，不重写全文、不暴露内部字段、不因风格完成而判定可发。这轮审校不替代独立事实核查。',
].join('\n');
