import { z } from 'zod';
import { ToolExecutionFault } from '../../runtime/tools/src/index.js';
import { articleParagraphs, quoteParagraphIds } from './paragraph-revision.js';
import { MAX_PERSUASION_FINDINGS, isArticleBodyBlock, reviewHeadingTarget, reviewOriginQuote, reviewTargetParagraphs } from './focused-review.js';

const nonBlank = z.string().regex(/\S/u, 'Expected non-blank text');
const recoverySchema = z.strictObject({
  route: z.enum(['research', 'discuss']),
  queries: z.array(nonBlank.max(128)).max(2),
  questions: z.array(nonBlank.max(400)).min(1).max(2),
});
const readingSchema = z.strictObject({
  verdict: z.enum(['delivered', 'revise', 'research', 'discuss']),
  takeaway: nonBlank.max(500),
  quote: nonBlank.max(900),
  reason: nonBlank.max(500),
  repairTarget: nonBlank.max(500),
  queries: z.array(nonBlank.max(128)).max(2),
  questions: z.array(nonBlank.max(400)).max(2),
});
const findingSchema = z.strictObject({
  quote: nonBlank.max(900),
  kind: z.enum(['attribution', 'inference', 'process_note', 'reader_value', 'other']),
  severity: z.enum(['required', 'suggestion']),
  issue: nonBlank.max(500),
  repairTarget: nonBlank.max(500),
  evidenceIds: z.array(nonBlank.max(200)).max(8),
  paragraphIds: z.array(nonBlank.max(30)).max(20).optional(),
  recovery: recoverySchema.optional(),
});
const findingsSchema = z.array(findingSchema).max(12);
const coldFindingsSchema = z.array(findingSchema.omit({ recovery: true }).extend({ evidenceIds: z.array(nonBlank).max(0) })).max(12);
const editorialFinding = coldFindingsSchema.element.extend({
  kind: z.enum([...findingSchema.shape.kind.options, 'audience_mismatch', 'minor_repetition', 'section_repetition']),
  // The editor sees the draft alone. Omission has one possible value, never a guessed source.
  evidenceIds: coldFindingsSchema.element.shape.evidenceIds.optional(),
});
const editorialFindings = z.array(editorialFinding).max(2, '挑选最能改善文章的一到两处，再提交审校意见。');
const persuasionFinding = coldFindingsSchema.element.omit({ paragraphIds: true, repairTarget: true }).extend({
  kind: z.literal('inference'),
  evidenceIds: z.array(nonBlank).max(0).optional(),
  originQuote: z.string().max(900).nullable().optional().describe('一句可收窄的过强归因：逐字引用正文最早作出这个判断的原句；可与 quote 相同。'),
});
const persuasionFindings = z.array(persuasionFinding).max(MAX_PERSUASION_FINDINGS);
const sourceFocusFindings = z.array(persuasionFinding.extend({ kind: z.enum(['inference', 'other']) })).max(MAX_PERSUASION_FINDINGS);
const coldReadingSchema = readingSchema.extend({ verdict: z.enum(['delivered', 'revise']), queries: z.array(nonBlank).max(0), questions: z.array(nonBlank).max(0) });
const resolutionsSchema = z.array(z.strictObject({
  findingId: nonBlank.max(200),
  action: z.enum(['rewrite', 'remove', 'retain']),
  afterQuote: nonBlank.max(1_200).nullable(),
  reason: nonBlank.max(1_000),
})).max(100);
const auditSchema = z.strictObject({
  consistency: z.array(z.strictObject({ claim: nonBlank.max(900), against: nonBlank.max(900),
    verdict: z.enum(['consistent', 'conflict']), reason: nonBlank.max(500), repairTarget: nonBlank.max(500) })).max(8).optional(),
  reading: readingSchema.optional(),
  newFindings: findingsSchema,
  checks: z.array(z.strictObject({
    findingId: nonBlank.max(200),
    verdict: z.enum(['resolved', 'unresolved', 'not_applicable']),
    quote: nonBlank.max(1_200).nullable(),
    reason: nonBlank.max(1_000),
  })).max(100),
});

function toolSchema(schema: z.ZodType) {
  const { $schema, ...definition } = z.toJSONSchema(schema, { target: 'draft-07' });
  return definition;
}

// Paragraph IDs are application-owned anchors. Saved reports may contain them,
// but reviewers receive prose, not a stable paragraph numbering across versions.
const publicFindingsSchema = z.array(findingSchema.omit({ paragraphIds: true })).max(12);
export const JSON_SCHEMA = toolSchema(publicFindingsSchema);
export const COLD_FINDINGS_JSON_SCHEMA = toolSchema(z.array(coldFindingsSchema.element.omit({ paragraphIds: true })).max(12));
export const EDITORIAL_FINDINGS_JSON_SCHEMA = toolSchema(z.array(editorialFinding.omit({ paragraphIds: true })).max(2));

// Some reviewers return their prose followed by a single, complete findings array.
// Recover only the envelope. The normal submission still validates each finding and anchor.
export function recoverEditorialJson(text: string): unknown {
  const [content, open, rows, close, tail, ...extra] = text.trim().split(/(<\/?findings>)/u);
  if (!content?.trim() || open !== '<findings>' || close !== '</findings>' || tail !== '' || extra.length) return null;
  try {
    const findings: unknown = JSON.parse(rows!);
    return Array.isArray(findings) ? { content: content.trim(), findings } : null;
  } catch {
    return null;
  }
}
export const PERSUASION_FINDINGS_SCHEMA = toolSchema(persuasionFindings);
export const SOURCE_FOCUS_FINDINGS_SCHEMA = toolSchema(sourceFocusFindings);
export const COLD_READING_JSON_SCHEMA = toolSchema(coldReadingSchema);
export const READING_JSON_SCHEMA = { ...toolSchema(readingSchema), allOf: [{
  if: { properties: { verdict: { enum: ['delivered', 'revise'] } }, required: ['verdict'] },
  then: { properties: { queries: { type: 'array', maxItems: 0 }, questions: { type: 'array', maxItems: 0 } } },
}] };
export const RESOLUTIONS_JSON_SCHEMA = toolSchema(resolutionsSchema);
const auditDefinition = toolSchema(auditSchema.extend({ newFindings: publicFindingsSchema }));
export const REVISION_AUDIT_JSON_SCHEMA = { ...auditDefinition,
  properties: { ...auditDefinition.properties, reading: READING_JSON_SCHEMA } };

type StandardFinding = z.infer<typeof findingSchema>;
export type ReviewFinding = Omit<StandardFinding, 'kind'> & {
  kind: z.infer<typeof editorialFinding>['kind']; originQuote?: string;
};
export function isEditorialQualityKind(kind: ReviewFinding['kind']): boolean {
  return kind === 'other' || kind === 'audience_mismatch' || kind === 'minor_repetition' || kind === 'section_repetition';
}
export type ReadingAssessment = z.infer<typeof readingSchema>;
export type BoundReviewFinding = ReviewFinding & {
  readonly id: string;
  readonly bodyVersionId: string;
  readonly reviewVersionId: string;
};

/** Keep both reports intact. In the repair request, the same inference at the
 * same location gets one edit target and carries both reviewers' reasoning. */
export function groupSharedReviewFindings(findings: BoundReviewFinding[], body: { id: string; content: string },
  editorReviewId: string, publicationReviewId: string): BoundReviewFinding[] {
  const local = findings.filter(finding => finding.bodyVersionId === body.id && finding.kind === 'inference' && !finding.recovery);
  const editor = local.filter(finding => finding.reviewVersionId === editorReviewId);
  const publication = local.filter(finding => finding.reviewVersionId === publicationReviewId);
  if (!editor.length || !publication.length) return findings;

  const paragraphs = articleParagraphs(body.content);
  const merged = new Map<string, BoundReviewFinding>();
  const included = new Set<string>();
  for (const review of editor) {
    const [target, other] = publication.filter(candidate => candidate.quote === review.quote);
    if (!target || other || editor.filter(candidate => candidate.quote === review.quote).length !== 1) continue;
    const start = body.content.indexOf(review.quote);
    if (start < 0 || body.content.indexOf(review.quote, start + 1) >= 0 ||
        reviewTargetParagraphs(body.content, review.quote, paragraphs).length !== 1) continue;
    const earlier = reviewOriginQuote(body.content, review.quote, review.originQuote);
    if (target.originQuote && earlier && target.originQuote !== earlier) continue;
    const notes = [...new Set([review.issue, review.repairTarget, target.issue, target.repairTarget])];
    if (earlier && earlier !== target.quote && earlier !== target.originQuote) {
      notes.push(`同一判断在前文的原句是「${earlier}」。如该断言仍会误导，一并用 relatedEdits 处理。`);
    }
    // Keep publication's exact edit location and stable ID. The editor's
    // earlier occurrence remains visible without forcing a second edit there.
    merged.set(target.id, {
      ...target, issue: notes.join('\n'),
      severity: review.severity === 'required' ? 'required' : target.severity,
      evidenceIds: [...new Set([...target.evidenceIds, ...review.evidenceIds])],
    });
    included.add(review.id);
  }
  return findings.filter(finding => !included.has(finding.id)).map(finding => merged.get(finding.id) ?? finding);
}

export function needsArticleRedevelopment(findings: readonly ReviewFinding[]): boolean {
  return findings.some(finding => finding.kind === 'reader_value' && finding.severity === 'required');
}

type ContractError = 'REVIEW_FINDINGS_INVALID' | 'REVIEW_RESOLUTIONS_INVALID' | 'REVISION_AUDIT_INVALID';

function invalid(code: ContractError, correction: string, field: string, findingId?: string): never {
  throw new ToolExecutionFault(code, correction, true, { field, correction, ...(findingId === undefined ? {} : { findingId }) });
}

function parseContract<T>(schema: z.ZodType<T>, value: unknown, code: ContractError, field: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    const path = [field, ...issue.path.map(String)].join('.');
    invalid(code, `${path}: ${issue.message}. Submit the full structured field again.`, path);
  }
  return parsed.data;
}

// Reviewers may drop a paragraph break after a sentence or spaces around Latin text.
// Bind the exact saved span only if those gaps are the sole, unambiguous difference.
function bindReviewQuote(content: string, quote: string): string {
  if (content.includes(quote)) return quote;
  const gap = /(?<=\p{Script=Han})[ \u3000]+(?=[a-zA-Z0-9])|(?<=[a-zA-Z0-9])[ \u3000]+(?=\p{Script=Han})|(?<=[。！？])(?:\r?\n){1,2}(?=\p{Script=Han})/gu;
  const key = quote.replace(gap, '');
  const compact = content.replace(gap, '');
  let start = compact.indexOf(key);
  if (start < 0 || compact.indexOf(key, start + 1) >= 0) return quote;
  let end = start + key.length;
  for (const match of content.matchAll(gap)) {
    if (match.index >= end) break;
    if (match.index <= start) start += match[0].length;
    end += match[0].length;
  }
  return end - start <= 900 ? content.slice(start, end) : quote;
}

function assertFindingQuotes(findings: readonly ReviewFinding[], content: string, evidenceIds: ReadonlySet<string>,
  code: ContractError, field: string): void {
  for (const [index, finding] of findings.entries()) {
    if (finding.recovery?.route === 'research' && !finding.recovery.queries.length) {
      invalid(code, 'Research recovery needs a focused query.', `${field}.${index}.recovery.queries`);
    }
    finding.quote = bindReviewQuote(content, finding.quote);
    if (!content.includes(finding.quote)) {
      invalid(code, 'Copy quote verbatim as a contiguous passage from the article bound to this request.', `${field}.${index}.quote`);
    }
    if (finding.paragraphIds?.some(id => !articleParagraphs(content).some(p => p.id === id))) {
      invalid(code, 'Use paragraph IDs from the current article only.', `${field}.${index}.paragraphIds`);
    }
    const unknownId = finding.evidenceIds.find(id => !evidenceIds.has(id));
    if (unknownId !== undefined) {
      invalid(code, `Evidence ID ${unknownId} is not bound to this request. Use an existing ID or leave evidenceIds empty.`, `${field}.${index}.evidenceIds`);
    }
  }
}

function matchFindings(rows: readonly { findingId: string }[], findings: readonly BoundReviewFinding[], code: ContractError, field: string) {
  const bound = new Map(findings.map(finding => [finding.id, finding]));
  const seen = new Set<string>();
  for (const [index, { findingId }] of rows.entries()) {
    if (!bound.has(findingId)) invalid(code, `Finding ${findingId} is not bound to this request. Use only the supplied finding IDs.`, `${field}.${index}.findingId`, findingId);
    if (seen.has(findingId)) invalid(code, `Finding ${findingId} was submitted twice. Submit exactly one entry for each finding.`, `${field}.${index}.findingId`, findingId);
    seen.add(findingId);
  }
  const missing = findings.find(finding => !seen.has(finding.id));
  if (missing) invalid(code, `Finding ${missing.id} is missing. Submit exactly one entry for each finding.`, field, missing.id);
  return bound;
}

export function parseReadingAssessment(value: unknown, body: string, code: ContractError = 'REVIEW_FINDINGS_INVALID', blind = false): ReadingAssessment {
  const reading: ReadingAssessment = blind ? parseContract(coldReadingSchema, value, code, 'reading')
    : parseContract(readingSchema, value, code, 'reading');
  if (!body.includes(reading.quote)) invalid(code, 'Reading assessment must anchor the actual article, not the review prose.', 'reading.quote');
  if (reading.verdict === 'research' && !reading.queries.length) invalid(code, 'Missing core material requires a focused research query.', 'reading.queries');
  if (['research', 'discuss'].includes(reading.verdict) && !reading.questions.length) invalid(code, 'Give a concrete author question when the original promise cannot be repaired.', 'reading.questions');
  if (['delivered', 'revise'].includes(reading.verdict) && (reading.queries.length || reading.questions.length)) invalid(code, 'Unresolved research or direction questions require verdict research or discuss. For a genuinely local revision or delivered article, queries and questions must both be empty arrays.', 'reading.verdict');
  return reading;
}

function readingFinding(reading: ReadingAssessment): StandardFinding | null {
  return reading.verdict === 'delivered' ? null : {
    kind: 'reader_value', severity: 'required', quote: reading.quote,
    // The quoted moment may be a strength. The unmet reading objective, not
    // praise for that moment, is the problem the next reviewer must assess.
    issue: reading.repairTarget, repairTarget: reading.repairTarget, evidenceIds: [],
    ...(['research', 'discuss'].includes(reading.verdict) ? { recovery: {
      route: reading.verdict as 'research' | 'discuss', queries: reading.queries, questions: reading.questions,
    } } : {}),
  };
}

export function validateReviewFindings(value: unknown, body: string, evidenceIds: ReadonlySet<string>, reading?: ReadingAssessment): StandardFinding[] {
  const findings = parseContract(findingsSchema, value, 'REVIEW_FINDINGS_INVALID', 'findings');
  const valueFinding = reading && readingFinding(reading);
  if (valueFinding) findings.push(valueFinding);
  assertFindingQuotes(findings, body, evidenceIds, 'REVIEW_FINDINGS_INVALID', 'findings');
  return findings;
}

export function validateColdReviewFindings(value: unknown, body: string, reading?: ReadingAssessment): ReviewFinding[] {
  return validateReviewFindings(parseContract(coldFindingsSchema, value, 'REVIEW_FINDINGS_INVALID', 'findings'), body, new Set(), reading);
}

// Restore the saved editorial locator only, never revision text, fact quotes
// or heading permissions. An optional cut can echo the first sequencing
// marker. Require intact sentences on both sides and an exact remainder.
function restoreEditorialSpan(body: string, quote: string, repetition: boolean): string {
  if (quote.length < 32 || quote.length >= 900 || /[\r\n“”「」『』"《》]/u.test(quote) || body.includes(quote)) return quote;
  const prefix = quote.slice(0, 12);
  const start = body.indexOf(prefix);
  if (start < 0 || start !== body.lastIndexOf(prefix)) return quote;
  let saved = body.slice(start, start + quote.length + 1);
  let at = 12;
  while (at < quote.length && saved[at] === quote[at]) at++;
  if (at > quote.length - 8) return quote;
  if (repetition && quote[at] === '先' && saved[at] === '再' &&
      /[。！？][^。！？]*先\p{Script=Han}+[、，]$/u.test(quote.slice(0, at)) &&
      /^\p{Script=Han}[^。！？]*[。！？].+[。！？]$/u.test(quote.slice(at + 1)) &&
      saved.slice(at + 1, quote.length) === quote.slice(at + 1)) {
    saved = saved.slice(0, quote.length);
  } else {
    if (saved.slice(at + 1) !== quote.slice(at)) return quote;
    if (!/\p{Script=Han}[的地也而]\p{Script=Han}/u.test(saved.slice(at - 1, at + 2))) return quote;
    // A character inside a word (e.g. a place name) is not a particle.
    const word = new Intl.Segmenter('zh', { granularity: 'word' }).segment(saved).containing(at);
    if (word?.index !== at || !/^(?:[的地]|[也而][不是会有能可要]?)$/u.test(word.segment)) return quote;
  }
  const locations = reviewTargetParagraphs(body, saved, articleParagraphs(body));
  return locations.length === 1 && !locations[0]!.listItem && locations[0]!.text.includes(saved) ? saved : quote;
}

// The writer can only edit the locations authorized by findings. Ask the
// editor to reconcile an explicit, quoted change rather than interpreting
// free-form praise (or instructions quoted from an article) as permission.
function checkEditorialHandoff(comment: string, body: string, findings: readonly ReviewFinding[]) {
  if (!/(?:改|删|换成|移到)/u.test(comment)) return;
  const paragraphs = articleParagraphs(body);
  const targets = new Set(findings.flatMap(f => quoteParagraphIds(body, f.quote, paragraphs)));
  const plain = (text: string) => text.replace(/[‘’“”「」『』"]/gu, '"');
  for (const sentence of comment.split(/(?<=[。！？])|\n/u)) {
    if (/(?:不用|不该|无需|不应|不建议|不宜|不必|不要|别|不能)(?:再|把|将)?(?:改|删|换|移|[「“"])|改了反而|改变原意|原意就变|原样保留/u.test(sentence)) continue;
    for (const match of sentence.matchAll(/[“「"]([^”」"\n]+)[”」"]/gu)) {
      const before = sentence.slice(0, match.index);
      // Only the quoted target, never a different quote mentioned before it
      // or the suggested replacement. Praise is not an editing instruction.
      const after = sentence.slice(match.index + match[0].length).split(/[“「"]/u, 1)[0]!.trim();
      const direct = /(?:建议|请|应该|不妨|可以|需|一并|顺手)(?:删掉|删去|删除|改掉|改写|修改)$/u.test(before)
        || /^[，,]?\s*(?:建议|请|应该|不妨|可以|需)?(?:改成|改为|换成|删去|删掉|删除|改写|移到)/u.test(after);
      const alternative = /[，,；;](?:建议|请|应该|不妨|可以|若)(?:改成|改为|换成)\s*$/u.test(after);
      if (!direct && !alternative) continue;
      const anchor = plain(match[1]!);
      const matches = paragraphs.filter((p, i) => isArticleBodyBlock(p, i) && !p.listItem && plain(p.text).includes(anchor));
      if (matches.length !== 1 || targets.has(matches[0]!.id)) continue;
      const original = matches[0]!.text.slice(plain(matches[0]!.text).indexOf(anchor)).slice(0, anchor.length);
      invalid('REVIEW_FINDINGS_INVALID', '评语要求修改「' + original + '」，但 findings 没有对应位置。只对齐评语和清单，不重新审稿。'
        + '若确需修改，将该处原句列入 findings，同一处合并，优先保留影响主线或读者行动的问题，最多两条。否则删去未采纳的修改要求。', 'findings');
    }
  }
}

export function validateEditorialFindings(value: unknown, body: string, comment?: string): ReviewFinding[] {
  const findings = parseContract(editorialFindings, value, 'REVIEW_FINDINGS_INVALID', 'findings')
    .map(row => ({ ...row, evidenceIds: row.evidenceIds ?? [],
      quote: row.kind === 'other' || row.kind === 'minor_repetition' ? restoreEditorialSpan(body, row.quote, row.kind === 'minor_repetition') : row.quote }));
  assertFindingQuotes(findings, body, new Set(), 'REVIEW_FINDINGS_INVALID', 'findings');
  for (const [index, finding] of findings.entries()) {
    if (finding.kind === 'audience_mismatch') {
      if (body.indexOf(finding.quote) !== body.lastIndexOf(finding.quote)) {
        invalid('REVIEW_FINDINGS_INVALID', '请把结尾行动建议的前后文一起逐字引用，使主笔能准确改到这一处。', `findings.${index}.quote`);
      }
      finding.severity = 'required';
    }
    if (finding.kind === 'minor_repetition') finding.severity = 'suggestion';
    if (finding.kind === 'section_repetition') {
      const paragraphs = articleParagraphs(body);
      const heading = reviewHeadingTarget(body, finding.quote, paragraphs);
      // Re-anchoring a unique passage of prose on its heading would expand
      // permission to edit that paragraph into permission to delete a section.
      const local = reviewTargetParagraphs(body, finding.quote, paragraphs);
      if (!heading && local.length === 1 && !local[0]!.listItem && local[0]!.text.includes(finding.quote) &&
          body.indexOf(finding.quote) === body.lastIndexOf(finding.quote)) {
        finding.kind = finding.severity === 'required' ? 'other' : 'minor_repetition';
        continue;
      }
      if (!heading || !/^##[\t ]/u.test(heading.line) ||
          ![heading.line, heading.line.replace(/^##[\t ]+/u, '')].includes(finding.quote)) {
        invalid('REVIEW_FINDINGS_INVALID', '只改一段时保留正文定位，必改用 other，建议删重用 minor_repetition。只有整节重复才逐字引用唯一的完整二级小标题，包含 ##。', `findings.${index}.quote`);
      }
      finding.quote = heading.line;
      finding.severity = 'required';
    }
  }
  if (comment) checkEditorialHandoff(comment, body, findings);
  return findings;
}

export function validatePublicationFindings(value: unknown, body: string, evidence: ReadonlySet<string>): StandardFinding[] {
  const findings = validateReviewFindings(value, body, evidence);
  const paragraphs = articleParagraphs(body);
  for (const [index, finding] of findings.entries()) {
    const first = body.indexOf(finding.quote);
    if (body.indexOf(finding.quote, first + 1) >= 0) {
      invalid('REVIEW_FINDINGS_INVALID', `findings.${index}.quote 在正文中重复。连同前后文逐字引用，使本条意见只对应一处。`, `findings.${index}.quote`);
    }
    if (!reviewTargetParagraphs(body, finding.quote, paragraphs).length && !reviewHeadingTarget(body, finding.quote, paragraphs)) {
      invalid('REVIEW_FINDINGS_INVALID', `findings.${index}.quote 请引用可修订的正文或正文小标题。文章主标题的建议放入审校报告。`, `findings.${index}.quote`);
    }
  }
  return findings;
}

export function validatePersuasionFindings(value: unknown, body: string, checkSourceFocus = false): ReviewFinding[] {
  const findings = parseContract(checkSourceFocus ? sourceFocusFindings : persuasionFindings, value, 'REVIEW_FINDINGS_INVALID', 'findings');
  const paragraphs = articleParagraphs(body);
  const covered = new Set<string>();
  for (const [index, finding] of findings.entries()) {
    const quote = bindReviewQuote(body, finding.quote);
    finding.quote = quote;
    const start = body.indexOf(quote);
    const paragraphIndex = paragraphs.findIndex(p => p.start <= start && start + quote.length <= p.end);
    const paragraph = paragraphs[paragraphIndex];
    if (!paragraph || body.indexOf(quote, start + 1) !== -1 || !isArticleBodyBlock(paragraph, paragraphIndex) ||
        covered.has(quote)) {
      invalid('REVIEW_FINDINGS_INVALID', '每条意见只使用一处不同、可唯一定位的正文原句。', `findings.${index}.quote`);
    }
    covered.add(quote);
  }
  // Older review records share a storage schema that requires repairTarget.
  return findings.map(({ originQuote, ...finding }) => {
    const origin = reviewOriginQuote(body, finding.quote, originQuote ? bindReviewQuote(body, originQuote) : originQuote);
    return { ...finding, ...(origin ? { originQuote: origin } : {}), evidenceIds: [], repairTarget: finding.issue };
  });
}

export function parseReviewResolutions(value: unknown, findings: readonly BoundReviewFinding[], content: string) {
  const code = 'REVIEW_RESOLUTIONS_INVALID';
  const resolutions = parseContract(resolutionsSchema, value, code, 'resolutions');
  const bound = matchFindings(resolutions, findings, code, 'resolutions');
  for (const [index, { findingId, action, afterQuote }] of resolutions.entries()) {
    const originalQuote = bound.get(findingId)!.quote;
    const field = `resolutions.${index}.afterQuote`;
    if (action === 'rewrite' && afterQuote?.trim() === originalQuote.trim()) {
      invalid(code, 'The quoted passage is unchanged. For rewrite it must differ from the original: quote the actual changed surrounding passage if the repair is there. If deliberately keeping the original, use retain and explain the disagreement; do not label unchanged text rewrite.', field, findingId);
    }
    if (action === 'rewrite' && (afterQuote === null || !content.includes(afterQuote))) {
      invalid(code, 'afterQuote is absent from the submitted article. For rewrite, copy the changed passage verbatim from content; do not paraphrase or describe the intended edit.', field, findingId);
    }
    if (action === 'remove' && (afterQuote !== null || content.includes(originalQuote))) {
      invalid(code, 'For remove, set afterQuote to null and remove the original passage from the revised article.', field, findingId);
    }
    if (action === 'retain' && (afterQuote !== originalQuote || !content.includes(originalQuote))) {
      invalid(code, 'For retain, supply the unchanged original quote, still present in the revised article, and explain why it should remain.', field, findingId);
    }
  }
  return resolutions;
}

export function parseRevisionAudit(value: unknown, findings: readonly BoundReviewFinding[], content: string, evidenceIds: ReadonlySet<string>,
  currentRevisionContent?: string, requireReading = false) {
  const code = 'REVISION_AUDIT_INVALID';
  const audit = parseContract(auditSchema, value, code, 'audit');
  const currentArticle = currentRevisionContent ?? content;
  for (const [index, check] of (audit.consistency ?? []).entries()) {
    if (check.claim === check.against || !currentArticle.includes(check.claim) || !currentArticle.includes(check.against)) {
      invalid(code, 'Compare two distinct verbatim passages of the current article.', `audit.consistency.${index}`);
    }
    if (check.verdict === 'conflict') audit.newFindings.push({ kind: 'inference', severity: 'required', quote: check.claim,
      issue: `${check.reason}\n另一处原文：${check.against}`, repairTarget: check.repairTarget, evidenceIds: [],
      paragraphIds: [...new Set([...quoteParagraphIds(currentArticle, check.claim), ...quoteParagraphIds(currentArticle, check.against)])] });
  }
  if (requireReading && !audit.reading) invalid(code, 'Independently assess the final reading payoff, even when factual issues were fixed.', 'audit.reading');
  const valueFinding = audit.reading && readingFinding(audit.reading);
  if (valueFinding) audit.newFindings.push(valueFinding);
  const bound = matchFindings(audit.checks, findings, code, 'audit.checks');
  const requiresRevision = audit.checks.some(check => check.verdict === 'unresolved' && bound.get(check.findingId)?.severity === 'required') ||
    audit.newFindings.some(finding => finding.severity === 'required');
  const auditedContent = requiresRevision ? currentRevisionContent ?? content : content;
  if (audit.reading) parseReadingAssessment(audit.reading, auditedContent, code);
  for (const [index, { findingId, verdict, quote }] of audit.checks.entries()) {
    const finding = bound.get(findingId)!;
    const field = `audit.checks.${index}.quote`;
    if (quote !== null && !auditedContent.includes(quote)) {
      invalid(code, requiresRevision
        ? 'For a return, copy the audit quote verbatim from the bound central revision. Use null when there is no applicable passage.'
        : 'Copy the audit quote verbatim from the article being submitted. Use null when there is no applicable passage.', field, findingId);
    }
    if (finding.severity === 'required' && verdict === 'resolved' &&
        (quote === finding.quote || quote === null && auditedContent.includes(finding.quote))) {
      invalid(code, 'Quote the changed passage or a larger verbatim context that shows how the original issue was addressed. If the finding does not apply, use not_applicable and explain why.', field, findingId);
    }
  }
  assertFindingQuotes(audit.newFindings, auditedContent, evidenceIds, code, 'audit.newFindings');
  // New work is always anchored to this audited version, including the reading
  // objective that the reviewer may have returned outside newFindings.
  for (const finding of audit.newFindings) if (!finding.paragraphIds?.length) finding.paragraphIds = quoteParagraphIds(auditedContent, finding.quote);
  return { ...audit, requiresRevision };
}
