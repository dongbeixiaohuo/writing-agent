import { unified } from 'unified';
import remarkParse from 'remark-parse';
import type { SessionStore } from '../../runtime/session/src/index.js';
import { ToolExecutionFault } from '../../runtime/tools/src/index.js';
import { withoutPrivatePostscript, type StoragePort, type MutationResult } from '../../writing-core/src/index.js';
import { storyReferences } from './research-readings.js';
import { narrativeVoiceCues } from './article-prose-lint.js';

export interface PublicationCandidate { title: string; opening: string | null; distributionCopy: string | null; rationale: string }
export interface PublicationCandidates { id: string; bodyVersionId: string; candidates: PublicationCandidate[] }
export type PublicationCandidateSubmission = { candidates?: PublicationCandidate[]; replacements?: { index: number; title: string; rationale?: string; distributionCopy?: string | null }[] };

const titleField = { type: 'string', minLength: 1, maxLength: 200,
  description: '每条都要单独扣住正文主问题。作者未指定时别照抄稿首的工作题。可借局部动作带出全文，别让单段插曲成了题目。' };
export const publicationCandidateSubmissionSchema = {
  type: 'object', additionalProperties: false,
  properties: {
    candidates: { type: 'array', description: '首次提交 1–6 条，每条都围绕同一条主线，第一条为首推。局部替换时省略。', maxItems: 6, items: {
      type: 'object', properties: {
        rationale: { type: 'string', minLength: 1, maxLength: 2000, description: '用一句话说明该标题怎样带出全文的回答。只靠一段支撑就换题。' },
        title: titleField, opening: { type: ['string', 'null'], maxLength: 4000 },
        distributionCopy: { type: ['string', 'null'], maxLength: 2000,
          description: '给标题补一处正文细节。分清原计划与结果，几个人同行不能写成其中一人主动承担整件事。' } },
      required: ['title', 'opening', 'distributionCopy', 'rationale'], additionalProperties: false,
    } },
    replacements: { type: 'array', description: '仅按退回的编号局部重拟。偏离主线的条目同时换说明和配文。', maxItems: 6, items: {
      type: 'object', properties: { index: { type: 'integer', minimum: 1, maximum: 6 }, title: titleField,
        rationale: { type: 'string', minLength: 1, maxLength: 2000 }, distributionCopy: { type: ['string', 'null'], maxLength: 2000 } },
      required: ['index', 'title'], additionalProperties: false,
    } },
  },
} as const;

const KEY = 'author-publication-candidates';
export const PUBLICATION_SELECTION_WAIT_REASON = '正文已润色，正式核查前还需要确认发布标题。当前标题只是候选，不代表你已选择。';

/** The autonomous fallback is derived from the current body, not a new author choice. */
export function defaultFactTitleContent(bodyContent: string): string {
  const lines = bodyContent.split(/\r?\n/u).map(line => line.trim());
  const heading = lines.find(line => /^#{1,6}\s+\S/u.test(line));
  const title = heading ? heading.replace(/^#{1,6}\s+/u, '').trim() : lines.find(Boolean)?.slice(0, 80) ?? '未命名稿件';
  return `- 选择状态：已锁定\n- 最终标题：「${title}」\n- 选择来源：按自主推进模式代选当前稿件标题\n- 分发文案范围：本次不包含分发文案，核查覆盖其缺省状态\n`;
}

function comparableTitle(value: string): string {
  return value.trim().normalize('NFKC');
}

const markdown = unified().use(remarkParse);
type HeadingText = { type: string; children?: readonly HeadingText[]; value?: string; alt?: string | null | undefined };
function headingText(node: HeadingText): string {
  return node.value ?? node.alt ?? (node.children ?? []).map(headingText).join('');
}
const headingKey = (text: string) => comparableTitle(text).replace(/[\s\p{P}]/gu, '');

type TitleRepair = { index: number; title: string } & ({ heading: string } | { detail: string });
const words = new Intl.Segmenter('zh', { granularity: 'word' });

/** A conservative backstop for the model's whole-article check. Absence of a
 * keyword is never a failure. Look for a borrowed phrase AND an independent
 * detail that both disappear when the same interior paragraph is removed. */
function isolatedDetail(title: string, paragraphs: readonly string[], frame: string) {
  if (paragraphs.length < 4) return;
  const terms = Array.from(words.segment(title)).filter(({ isWordLike, segment }) =>
    isWordLike && segment.length >= 2 && !/^(?:什么|怎么|为何|怎样|这个|那个|一个|为什么|可以|还是|就是|不再|已经)$/u.test(segment));
  // A concrete example can appear just once and still introduce the actual
  // answer. Give a title that makes this link itself the benefit of the doubt.
  const ending = paragraphs.at(-1)!;
  if (terms.some(({ segment }) => frame.includes(segment) && ending.includes(segment))) return;

  const local = new Map<number, typeof terms>();
  for (const term of terms) {
    if (frame.includes(term.segment)) continue;
    const index = paragraphs.findIndex(p => p.includes(term.segment));
    if (index <= 0 || index === paragraphs.length - 1 ||
        paragraphs.some((p, i) => i !== index && p.includes(term.segment))) continue;
    const matches = local.get(index) ?? [];
    matches.push(term);
    local.set(index, matches);
  }

  // Two different words must form a borrowed expression at the same spot.
  // A lone name, a generic connective elsewhere or a paraphrase is not proof.
  const hits: string[] = [];
  for (const [index, matches] of local) {
    for (const [i, first] of matches.entries()) {
      const second = matches[i + 1];
      if (!second || first.segment === second.segment || second.index - first.index - first.segment.length > 2) continue;
      const detail = title.slice(first.index, second.index + second.segment.length);
      if (paragraphs[index]!.includes(detail)) {
        // A clipped “不想…” must not turn into its opposite in repair context.
        const prefix = title.slice(0, first.index).match(/(?:不曾|不能|不会|没有|拒绝|不|没|未|无)$/u)?.[0] ?? '';
        hits.push(prefix + detail);
        break;
      }
    }
  }
  return hits.length === 1 ? hits[0] : undefined;
}

function titleProblems(content: string, candidates: readonly PublicationCandidate[], authorRequest = '') {
  const blocks = markdown.parse(withoutPrivatePostscript(content)).children;
  const subheadings = blocks.flatMap((node, index) =>
    node.type === 'heading' && (node.depth !== 1 || index !== 0) ? [headingText(node)] : []);
  const byKey = new Map(subheadings.map(heading => [headingKey(heading), heading]));
  const paragraphs = blocks.flatMap(node => node.type === 'paragraph' || node.type === 'blockquote' ? [headingText(node)] : []);
  const frame = [authorRequest, blocks[0]?.type === 'heading' ? headingText(blocks[0]) : '', paragraphs[0]].join('\n');
  const collisions = [];
  const offTopic = [];
  for (const [i, candidate] of candidates.entries()) {
    const { title } = candidate;
    const heading = byKey.get(headingKey(title));
    if (heading) collisions.push({ index: i + 1, title, heading });
    const detail = isolatedDetail(title, paragraphs, frame);
    if (detail) offTopic.push({ index: i + 1, title, detail });
  }
  return { collisions, offTopic };
}

/** A publication title is explicit single-line metadata, never an inferred body paragraph. */
export function isUsablePublicationTitle(title: string, bodyContent?: string): boolean {
  const normalized = comparableTitle(title);
  if (normalized.length === 0 || normalized.length > 200 || /[\r\n]/u.test(title) || /^#{1,6}\s/u.test(normalized)) return false;
  if (bodyContent === undefined) return true;
  const firstLine = bodyContent.split(/\r?\n/u).map(line => line.trim()).find(Boolean);
  if (firstLine === undefined) return true;
  if (/^#\s+\S/u.test(firstLine)) return true;
  const sentenceMarks = firstLine.match(/[。！？.!?](?=\s|$|[^。！？.!?])/gu)?.length ?? 0;
  return comparableTitle(firstLine) !== normalized || sentenceMarks < 2;
}

export function isPublicationSelectionWait(payload: unknown): boolean {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return false;
  const value = payload as { kind?: unknown; reason?: unknown };
  return value.kind === 'publication_selection' || value.reason === PUBLICATION_SELECTION_WAIT_REASON;
}
function value<T>(result: MutationResult<T>): T {
  if (!result.ok) throw new ToolExecutionFault(result.code, result.message);
  return result.result;
}
function readPublicationCandidates(version: { id: string; content: string } | undefined): PublicationCandidates | null {
  if (!version) return null;
  const data = JSON.parse(version.content) as Omit<PublicationCandidates, 'id'>;
  return { ...data, id: version.id };
}

export function getPublicationCandidates(storage: StoragePort, projectId: string): PublicationCandidates | null {
  return readPublicationCandidates(storage.listArtifactVersions(projectId, 'report', KEY).at(-1));
}

export function publicationFactGaps(storage: StoragePort, projectId: string, bodyVersionId: string) {
  const { snapshot, assessment } = storage.getFactCheckStatus(projectId);
  if (snapshot?.bodyVersionId !== bodyVersionId || !assessment) return [];
  return assessment.payload.claims.filter(claim => claim.location !== 'distributionCopy' &&
    (claim.status !== 'SUPPORTED' || claim.supportScope !== 'full') && claim.articleQuote)
    .slice(0, 8).map(claim => ({ assertion: claim.claimText.slice(0, 280), reason: claim.evidenceSummary.slice(0, 180) }));
}

export function publicationFactGapContext(storage: StoragePort, projectId: string, bodyVersionId: string) {
  const gaps = publicationFactGaps(storage, projectId, bodyVersionId);
  return gaps.length ? `\n以下为当前正文核查已留存的证据缺口，不能作为任何标题候选的卖点。\n${JSON.stringify(gaps)}` : '';
}

/** Before the first fact report, the question and the working headline can both
 * contain untested premises. Pass the scope of the current sources, never a page
 * of search results. Keep a claim and its limitations together or omit both. */
export function publicationTitleSupport(storage: Pick<StoragePort, 'inspectProject' | 'getArtifactVersion'>,
  projectId: string, bodyVersionId: string) {
  const project = storage.inspectProject(projectId);
  if (project?.latestBodyVersionId !== bodyVersionId || !project.currentEvidenceVersionId) return {};
  const ledger = storage.getArtifactVersion(project.currentEvidenceVersionId);
  if (!ledger || ledger.projectId !== projectId || ledger.kind !== 'evidence') return {};
  let data;
  try { data = JSON.parse(ledger.content); } catch { return {}; }
  if (!Array.isArray(data?.claims)) return {};
  const titleSources: { evidence_id: string; claim_text: string; use_boundary: string }[] = [];
  let remaining = 1600;
  for (const row of data.claims) {
    if (!row || row.claim_type === 'illustrative' || typeof row.evidence_id !== 'string' ||
        typeof row.claim_text !== 'string' || !row.claim_text.trim() || typeof row.use_boundary !== 'string' ||
        !row.use_boundary.trim()) continue;
    const { evidence_id, claim_text, use_boundary } = row;
    const note = { evidence_id, claim_text, use_boundary };
    const size = JSON.stringify(note).length;
    if (size > remaining) continue;
    titleSources.push(note);
    remaining -= size;
    if (titleSources.length === 8) break;
  }
  if (!titleSources.length) return {};
  if (ledger.actor.kind !== 'agent' || ledger.actor.id !== 'writing-pack/researcher' ||
      !data.claims.some((row: { claim_type?: unknown } | null) => row?.claim_type === 'case_report')) return { titleSources };
  const body = storage.getArtifactVersion(bodyVersionId);
  if (body?.projectId !== projectId || body.kind !== 'body') return { titleSources };
  const article = withoutPrivatePostscript(body.content);
  const storyDetails = storyReferences(ledger, article, [], new Set(titleSources.map(row => row.evidence_id)));
  const voiceCues = narrativeVoiceCues(article);
  return { titleSources, ...(storyDetails.length ? { storyDetails } : {}), ...(voiceCues.length ? { voiceCues } : {}) };
}

/** Let the configured model reconcile the actors and dates in a reported story.
 * Routine headlines and single-purpose heading collision repairs stay fast. */
export function publicationTitleReasoning(support: ReturnType<typeof publicationTitleSupport>, repair: readonly { index: number }[] | null) {
  const details = 'storyDetails' in support ? support.storyDetails : undefined;
  return !repair?.length && Array.isArray(details) && details.length ? {} : { lightReasoning: true as const };
}

export function publicationCandidateVersions(storage: StoragePort, projectId: string) {
  const versions = storage.listArtifactVersions(projectId, 'report', KEY);
  const current = readPublicationCandidates(versions.at(-1));
  const history = versions.flatMap(version => {
    // An unreadable old batch cannot be reconstructed from a newer set of choices.
    try {
      const batch = version.id === current?.id ? current : readPublicationCandidates(version);
      return batch && Array.isArray(batch.candidates) && batch.candidates.every(c => c && typeof c.title === 'string' &&
        typeof c.rationale === 'string' && (c.distributionCopy == null || typeof c.distributionCopy === 'string')) ? [batch] : [];
    } catch { return []; }
  });
  return { current, history };
}
export function isPublicationSelectionCurrent(storage: StoragePort, projectId: string): boolean {
  const project = storage.inspectProject(projectId);
  const title = project?.currentTitleVersionId ? storage.getArtifactVersion(project.currentTitleVersionId) : null;
  const body = project?.latestBodyVersionId ? storage.getArtifactVersion(project.latestBodyVersionId) : null;
  const selectedTitle = title?.content.match(/^- 最终标题：「(.*)」$/mu)?.[1];
  return title?.reason === 'author-publication-selection' && body?.kind === 'body' && selectedTitle !== undefined &&
    // Selection is author intent, not a fact-check receipt. Body revisions must
    // invalidate the fact snapshot, not silently erase the selected title.
    isUsablePublicationTitle(selectedTitle, body.content);
}

/** Structured author choice must reach the director as well as the checker.
 * The body H1 remains a working title, not a competing unconfirmed choice. */
export function selectedPublicationContext(storage: StoragePort, projectId: string) {
  if (!isPublicationSelectionCurrent(storage, projectId)) return null;
  const id = storage.inspectProject(projectId)!.currentTitleVersionId!;
  const content = storage.getArtifactVersion(id)!.content;
  return { titleVersionId: id, selectionStatus: 'confirmed' as const,
    finalTitle: content.match(/^- 最终标题：「(.*)」$/mu)![1]!,
    distributionCopy: content.match(/^- 最终分发文案：(.*)$/mu)?.[1] ?? null,
    distributionCopyOptional: true, bodyHeadingIsWorkingTitle: true };
}
export function publicationSelectionIndex(userText: string, saved: PublicationCandidates | null): number | null {
  if (!saved) return null;
  const exactTitle = saved.candidates.findIndex(candidate => candidate.title === userText.trim());
  if (exactTitle >= 0) return exactTitle + 1;
  const text = userText.trim().replace(/[。！!\s]+$/u, '');
  const number = text.match(/^(?:那就|我就|就|我)?(?:选用|选择|选|采用|确认|用|定)(?:第)?([1-6一二三四五六])(?:个|项|号|条)?(?:标题|方案)?(?:吧|就行|即可|好了)?(?:[，,](?:正文别动|保留正文|不改正文))?$/u)?.[1]
    // "选择标题2 / 确认标题2 / 用标题二": verb first, then 标题, then the number.
    ?? text.match(/^(?:那就|我就|就|我)?(?:选用|选择|选|采用|确认|用|定)标题(?:第)?([1-6一二三四五六])(?:个|项|号|条)?(?:吧|就行|即可|好了)?$/u)?.[1]
    // "标题2 / 标题第2条".
    ?? text.match(/^标题(?:第)?([1-6一二三四五六])(?:个|项|号|条)?$/u)?.[1]
    ?? text.match(/^第([1-6一二三四五六])(?:个|项|号|条)(?:标题|方案)?(?:就行|就好|吧)?$/u)?.[1]
    ?? text.match(/^([1-6一二三四五六])$/u)?.[1];
  if (number) {
    const index = /^[1-6]$/u.test(number) ? Number(number) : '一二三四五六'.indexOf(number) + 1;
    return saved.candidates[index - 1] ? index : null;
  }
  const index = saved.candidates.findIndex(c => [`确认标题：${c.title}`, `确认标题:${c.title}`, `确认标题：《${c.title}》`, `确认《${c.title}》`, `选用标题：${c.title}`,
    `用《${c.title}》吧`, `就用《${c.title}》`, `就用「${c.title}」`, `采用《${c.title}》`].includes(text));
  return index < 0 ? null : index + 1;
}

/** Distribution copy requires the author's own explicit choice of this pair. */
export function publicationCopySelectionIndex(userText: string, saved: PublicationCandidates | null): number | null {
  if (!saved || saved.candidates.some(candidate => candidate.title === userText.trim())) return null;
  const text = userText.normalize('NFKC').replace(/\s+/gu, '');
  const number = /^(?:那就|我就|就|我)?(?:标题[和与及跟、](?:配文|分发文案)|(?:配文|分发文案)[和与及跟、]标题)(?:都|一起|一并|均)?(?:选用|选择|选|采用|确认|用|定)(?:第)?([1-6一二三四五六])(?:个|项|号|条)?(?:吧|就行|即可|好了)?[。!]*$/u.exec(text)?.[1]
    ?? /^(?:那就|我就|就|我)?(?:选用|选择|选|采用|确认|用|定)(?:第)?([1-6一二三四五六])(?:个|项|号|条)?标题[和与及跟、](?:配文|分发文案)(?:吧|就行|即可|好了)?[。!]*$/u.exec(text)?.[1];
  return number ? publicationSelectionIndex(`第${number}个`, saved) : null;
}
export function savePublicationCandidates(storage: StoragePort, projectId: string, operationId: string, bodyVersionId: string, candidates: PublicationCandidate[], runId?: string, authorRequest?: string): PublicationCandidates {
  const project = storage.inspectProject(projectId)!;
  if (project.latestBodyVersionId !== bodyVersionId) throw new ToolExecutionFault('PUBLICATION_CANDIDATES_STALE', 'The article changed; prepare candidates for its current version');
  const body = storage.getArtifactVersion(bodyVersionId);
  if (body?.kind !== 'body') throw new ToolExecutionFault('PUBLICATION_CANDIDATES_STALE', 'The bound article version is unavailable');
  if (!candidates.length || candidates.length > 6 || candidates.some(c => !isUsablePublicationTitle(c.title, body.content))) {
    throw new ToolExecutionFault('PUBLICATION_CANDIDATES_INVALID', 'Use 1–6 candidates with single-line titles and distribution copy');
  }
  candidates = candidates.map(candidate => ({ ...candidate,
    distributionCopy: candidate.distributionCopy?.replace(/[\t ]*[\r\n]+[\t \r\n]*/gu, ' ').trim() || null }));
  if (new Set(candidates.map(c => c.title.trim().normalize('NFKC'))).size !== candidates.length) throw new ToolExecutionFault('PUBLICATION_CANDIDATES_AMBIGUOUS', '候选标题不能同名；请为不同方案使用不同标题，避免误选分发文案。');
  const { collisions, offTopic } = titleProblems(body.content, candidates, authorRequest);
  if (offTopic.length) throw new ToolExecutionFault('PUBLICATION_TITLE_OFF_TOPIC', '有候选把一段插曲当成了全文主线。只重拟列出的编号。', true,
    { bodyVersionId, collisions, offTopic, correction: '只交 replacements。偏题的条目重写 title、rationale 和 distributionCopy。撞小标题的条目只换 title。' });
  if (collisions.length) throw new ToolExecutionFault('PUBLICATION_TITLE_HEADING_COLLISION', '发布标题与正文小标题重复。只重出列出的候选标题。', true,
    { bodyVersionId, collisions, correction: '只提交 replacements，每项填原候选 index 和新 title。其余候选、开头、配文和正文由程序保留。' });
  const saved = value(storage.commitArtifactVersion({ projectId, operationId, expectedProjectRevision: project.revision,
    kind: 'report', logicalKey: KEY, baseVersionId: getPublicationCandidates(storage, projectId)?.id ?? null,
    content: JSON.stringify({ bodyVersionId, candidates }), reason: 'publication-candidates-not-selected', actor: runId ? { kind: 'agent', id: 'title', runId } : { kind: 'runtime', id: 'publication-candidates' } }));
  return { id: saved.versionId, bodyVersionId, candidates };
}

type TitleSubmissionScope = { projectId: string; runId: string; bodyVersionId: string; toolName: string; authorRequest?: string };
type RejectedBatch = { candidates: PublicationCandidate[]; problems: TitleRepair[] };
type TitleEdit = NonNullable<PublicationCandidateSubmission['replacements']>[number];

function applyTitleEdits(batch: RejectedBatch, edits: readonly TitleEdit[]) {
  const byIndex = new Map(edits.map(edit => [edit.index, edit]));
  return batch.candidates.map((candidate, i) => {
    const edit = byIndex.get(i + 1);
    if (!edit) return candidate;
    if (!batch.problems.some(problem => problem.index === i + 1 && 'detail' in problem)) return { ...candidate, title: edit.title };
    // A new promise invalidates the old blurb and any proposed opening.
    return { title: edit.title, opening: null, rationale: edit.rationale!.trim(),
      distributionCopy: edit.distributionCopy ?? null };
  });
}

function rejectedCandidateBatch(storage: Pick<SessionStore, 'listRunEvents'>, { projectId, runId, bodyVersionId, toolName }: TitleSubmissionScope) {
  const events = storage.listRunEvents(runId).filter(event => event.projectId === projectId && event.runId === runId);
  const lastSaved = events.findLastIndex(event => event.type === 'tool.completed' &&
    (event.payload.result as { toolName?: string } | undefined)?.toolName === toolName);
  const requests = new Map<string, PublicationCandidateSubmission>();
  let pending: RejectedBatch | undefined;
  for (const event of events.slice(lastSaved + 1)) {
    if (event.type === 'tool.requested' && event.payload.toolName === toolName) {
      requests.set(event.operationId, event.payload.arguments as PublicationCandidateSubmission);
    }
    if (event.type !== 'tool.failed') continue;
    const request = requests.get(event.operationId);
    const error = (event.payload.result as { error?: ToolExecutionFault } | undefined)?.error;
    if (!request || !error || !['PUBLICATION_TITLE_HEADING_COLLISION', 'PUBLICATION_TITLE_OFF_TOPIC'].includes(error.code) ||
        error.details?.bodyVersionId !== bodyVersionId) continue;
    const { collisions = [], offTopic = [] } = error.details as { collisions?: TitleRepair[]; offTopic?: TitleRepair[] };
    const problems = [...new Map([...collisions, ...offTopic].map(issue => [issue.index, issue])).values()];
    if (!problems.length) continue;
    if (pending && request.replacements?.length) pending = { candidates: applyTitleEdits(pending, request.replacements), problems };
    else if (request.candidates?.length && !request.replacements?.length) pending = { candidates: request.candidates, problems };
  }
  return pending;
}

function repairRequest(batch: RejectedBatch) {
  const numbers = new Set(batch.problems.map(problem => problem.index));
  return {
    items: batch.problems.map(p => 'detail' in p ? { index: p.index, avoidDetail: p.detail } : { index: p.index, heading: p.heading }),
    retainedTitles: batch.candidates.flatMap((c, i) => numbers.has(i + 1) ? [] : [c.title]),
  };
}
type TitleRepairRequest = ReturnType<typeof repairRequest>;

export function pendingPublicationTitleRepair(storage: StoragePort & Pick<SessionStore, 'listRunEvents'>, scope: TitleSubmissionScope) {
  if (storage.inspectProject(scope.projectId)?.latestBodyVersionId !== scope.bodyVersionId) return null;
  const batch = rejectedCandidateBatch(storage, scope);
  return batch ? repairRequest(batch) : null;
}

export function titleSubmissionFields(repair: TitleRepairRequest | null) {
  return { required: [repair ? 'replacements' : 'candidates'],
    ...(repair?.items.some(item => item.avoidDetail) ? { allowed: ['replacements'] } : {}) };
}

export function titleReplacementInstruction(repair: TitleRepairRequest) {
  const shape = { replacements: repair.items.map(item => ({ index: item.index, title: '替换为新的标题',
    ...(item.avoidDetail ? { rationale: '这个切口如何回答全文的主问题', distributionCopy: '与新标题匹配的导语' } : {}) })) };
  const task = repair.items.some(item => item.avoidDetail)
    ? '只补列出的空位。上次拿了一个段落的插曲当主题。这次从全文主线与结尾的回答另起，标题本身就要看出主问题，同步重写 rationale 和 distributionCopy。避开 avoidDetail 中的局部细节，先看 retainedTitles 已经用了哪些切口，换一个读者关心的问题或具体画面，不能把保留项换个说法。若标了 heading，只换撞小标题的标题文字。'
    : '只为这些撞到正文小标题的候选重拟标题。';
  return task + '保留原编号，按此格式调用工具，省略 candidates。\n' + JSON.stringify(shape);
}

/** Repair only the titles identified in a prior rejected batch for this run and body. */
export function submitPublicationCandidates(storage: StoragePort & Pick<SessionStore, 'listRunEvents'>,
  input: TitleSubmissionScope & { operationId: string }, submission: PublicationCandidateSubmission): PublicationCandidates {
  const { projectId, operationId, runId, bodyVersionId } = input;
  const pending = rejectedCandidateBatch(storage, input);
  if (!pending) {
    // Gateways can include both array keys. Check the active list here, where the
    // bound run tells us whether this is a new batch or a partial repair.
    if (!submission.candidates?.length || submission.replacements?.length) throw new ToolExecutionFault('PUBLICATION_TITLE_REPAIR_REQUIRED', '本轮没有等待替换的标题，请先提交候选列表。');
    return savePublicationCandidates(storage, projectId, operationId, bodyVersionId, submission.candidates, runId, input.authorRequest);
  }
  const body = storage.getArtifactVersion(bodyVersionId);
  if (body?.kind !== 'body' || storage.inspectProject(projectId)?.latestBodyVersionId !== bodyVersionId)
    throw new ToolExecutionFault('PUBLICATION_CANDIDATES_STALE', '正文已经改变，请为当前稿件重新拟题。');
  const edits = submission.replacements ?? [];
  const indices = new Set(edits.map(edit => edit.index));
  if (!indices.size || indices.size !== pending.problems.length || indices.size !== edits.length ||
      pending.problems.some(item => !indices.has(item.index) || 'detail' in item &&
        !edits.find(edit => edit.index === item.index)?.rationale?.trim())) {
    throw new ToolExecutionFault('PUBLICATION_TITLE_REPAIR_REQUIRED', '只替换退回的编号，偏离主线的条目要补上新标题的说明和导语。', true,
      { correction: titleReplacementInstruction(repairRequest(pending)), repair: repairRequest(pending) });
  }
  return savePublicationCandidates(storage, projectId, operationId, bodyVersionId, applyTitleEdits(pending, edits), runId, input.authorRequest);
}

/** The model chooses a proposed index; only the actual user operation can authorize it. */
export function choosePublicationCandidate(storage: StoragePort, projectId: string, operationId: string, userText: string, candidateVersionId: string | undefined, index: number,
  interpreted?: { sourceQuote: string; candidateVersionId: string; index: number | null }) {
  const saved = getPublicationCandidates(storage, projectId);
  const project = storage.inspectProject(projectId)!;
  if (!saved) throw new ToolExecutionFault('PUBLICATION_CANDIDATES_STALE', 'No saved candidates are available');
  // A body edit invalidates verification, not the author's choice of a displayed
  // title. Bind the choice to today's body; the independent fact gate must still
  // check that body, title and distribution copy. A replaced candidate batch is
  // different: its index cannot be silently reused (validated below).
  // The article body id is far more salient than the candidates id; a wrong
  // id must hand the caller the exact correction instead of a loop of guesses.
  const expected = candidateVersionId ?? saved.id;
  if (saved.id !== expected) {
    throw new ToolExecutionFault('PUBLICATION_CANDIDATES_STALE',
      `candidateVersionId 不匹配：当前候选版本 id 是 publicationCandidates.id=${saved.id}（不是正文 id ${saved.bodyVersionId}）。请改用这个 id 重新调用 choose_publication；省略 candidateVersionId 时会自动使用当前候选版本。`);
  }
  const candidate = saved.candidates[index - 1];
  const body = project.latestBodyVersionId ? storage.getArtifactVersion(project.latestBodyVersionId) : null;
  if (!candidate || body?.kind !== 'body' || !isUsablePublicationTitle(candidate.title, body.content)) {
    throw new ToolExecutionFault('PUBLICATION_CANDIDATES_INVALID', 'The saved title candidate is no longer usable; prepare fresh title options for the current article');
  }
  const copyIndex = publicationCopySelectionIndex(userText, saved);
  const chosenIndex = publicationSelectionIndex(userText, saved) ?? copyIndex;
  const semanticSelection = interpreted && interpreted.sourceQuote === userText && interpreted.candidateVersionId === saved.id && interpreted.index === index;
  if (interpreted ? !semanticSelection || (chosenIndex !== null && chosenIndex !== index) : chosenIndex !== index) {
    throw new ToolExecutionFault('USER_SELECTION_REQUIRED', '用户尚未明确选定这个方案。按用户明确选中的候选编号保存，只有明确选择才能锁定。');
  }
  const distributionCopy = copyIndex === index ? candidate.distributionCopy : null;
  const content = `- 选择状态：已锁定\n- 最终标题：「${candidate.title}」\n- 选择来源：用户明确选择\n- 候选版本：${saved.id}\n- 对应正文：${body.id}\n` +
    (distributionCopy === null ? '- 分发文案范围：本次不包含分发文案（可选，不阻塞核查）\n' : `- 分发文案选择：用户明确选定\n- 最终分发文案：${distributionCopy}\n`);
  const result = value(storage.commitArtifactVersion({ projectId, operationId, expectedProjectRevision: project.revision, kind: 'title', logicalKey: 'main',
    baseVersionId: project.currentTitleVersionId, content, reason: 'author-publication-selection', actor: { kind: 'user', id: 'conversation-user' } }));
  return { titleVersionId: result.versionId, title: candidate.title, distributionCopy, bodyUnchanged: true,
    bodyChangedSinceCandidates: saved.bodyVersionId !== body.id,
    openingRequiresSeparateRevisionAcceptance: candidate.opening !== null };
}
