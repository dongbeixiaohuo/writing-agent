import { z } from 'zod';
import type { RootContent } from 'mdast';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { ToolExecutionFault } from '../../runtime/tools/src/index.js';

const markdown = unified().use(remarkParse);

export function isPlainArticleTitle(text: string): boolean {
  return /^[^\r\n。！？!?]{1,100}$/u.test(text.trim());
}

type ArticleParagraph = { id: string; text: string; start: number; end: number; title: boolean;
  protected?: boolean; listItem?: boolean; packedInto?: string };

type MarkdownSpan = { node: RootContent; start: number; end: number; listItem?: boolean };
function markdownSpans(node: RootContent, listItem = false): MarkdownSpan[] {
  if (node.type === 'list' || (node.type === 'listItem' && node.children.length)) {
    return node.children.flatMap(child => markdownSpans(child, true));
  }
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  return start === undefined || end === undefined ? [] : [{ node, start, end, listItem }];
}

export function articleParagraphs(content: string) {
  const pattern = /\S[\s\S]*?(?=\r?\n[\t ]*\r?\n|$)/gu;
  const blocks = Array.from(content.matchAll(pattern));
  const nodes = markdown.parse(content).children.flatMap(node => markdownSpans(node));
  let nextId = blocks.length + 1;
  let nodeIndex = 0;
  const readOnly = (node: RootContent) => node.type !== 'heading' && node.type !== 'paragraph';
  return blocks.flatMap((match, index): ArticleParagraph[] => {
    const id = `p${index + 1}`;
    const start = match.index!;
    const end = start + match[0].length;
    while (nodeIndex < nodes.length && nodes[nodeIndex]!.end <= start) nodeIndex++;
    const overlaps: typeof nodes = [];
    for (let i = nodeIndex; i < nodes.length && nodes[i]!.start < end; i++) overlaps.push(nodes[i]!);
    const separate = overlaps.some(({ listItem }) => listItem) || overlaps.length > 1;
    if (!separate) {
      const node = overlaps[0]?.node;
      return [{ id, text: match[0], start, end, title: node?.type === 'heading' || (index === 0 && node?.type === 'paragraph' && isPlainArticleTitle(match[0])),
        ...(node && readOnly(node) ? { protected: true } : {}) }];
    }
    // Keep the old ID on the first block so recorded IDs elsewhere still refer to the same text.
    return overlaps.map((part, partIndex) => {
      const partStart = Math.max(start, part.start);
      const partEnd = Math.min(end, part.end);
      return { id: partIndex === 0 ? id : `p${nextId++}`, text: content.slice(partStart, partEnd), start: partStart, end: partEnd,
        title: part.node.type === 'heading',
        ...(readOnly(part.node) ? { protected: true } : {}),
        ...(part.listItem ? { listItem: true } : {}),
        ...(partIndex !== 0 ? { packedInto: id } : {}) };
    });
  });
}

export function quoteParagraphIds(content: string, quote: string, paragraphs = articleParagraphs(content)): string[] {
  if (!quote.trim()) return [];
  const ranges: [number, number][] = [];
  for (let at = content.indexOf(quote); at >= 0; at = content.indexOf(quote, at + quote.length)) ranges.push([at, at + quote.length]);
  return paragraphs.filter(p => ranges.some(([a, b]) => p.start < b && p.end > a)).map(p => p.id);
}

type Problem = { quote: string; paragraphIds?: readonly string[] | undefined; bodyVersionId?: string };
export function paragraphRepairScope(content: string, findings: readonly Problem[], bodyVersionId?: string) {
  const paragraphs = articleParagraphs(content);
  const fromOlderBody = (finding: Problem) => finding.bodyVersionId !== undefined && finding.bodyVersionId !== bodyVersionId;
  const allowed = new Set(findings.flatMap(f => {
    if (fromOlderBody(f) || !f.paragraphIds?.length) return quoteParagraphIds(content, f.quote, paragraphs);
    return f.paragraphIds.flatMap(id => {
      // A stored ID can refer to the former block around a now separate paragraph or list item.
      const children = paragraphs.filter(p => p.packedInto === id);
      if (!children.length) return [id];
      const matches = paragraphs.filter(p => (p.id === id || p.packedInto === id) && p.text.includes(f.quote));
      const match = matches.length === 1 ? matches[0]! : undefined;
      return match && f.quote.trim() && match.text.indexOf(f.quote) === match.text.lastIndexOf(f.quote) ? [match.id] : [];
    });
  }));
  const duplicateParagraphIds: string[] = [];
  // An approved revision may no longer contain any of the audit excerpts.
  // Only a demonstrable duplicate in that body can extend an otherwise empty scope.
  const editable = (p: ArticleParagraph) => !p.title && !p.protected && allowed.has(p.id);
  if (findings.length && findings.every(fromOlderBody) && !paragraphs.some(editable)) {
    for (const [index, paragraph] of paragraphs.entries()) {
      const previous = paragraphs[index - 1];
      if (previous && !previous.title && !previous.protected && !paragraph.title && !paragraph.protected &&
          !paragraph.listItem && previous.text === paragraph.text) {
        duplicateParagraphIds.push(paragraph.id);
        allowed.add(paragraph.id);
      }
    }
  }
  return { paragraphs: paragraphs.map(p => ({ id: p.id, text: p.text, title: p.title, editable: editable(p) })),
    editableParagraphIds: paragraphs.filter(editable).map(p => p.id),
    duplicateParagraphIds };
}

const editSchema = z.strictObject({ baseBodyVersionId: z.string().min(1),
  edits: z.array(z.strictObject({ paragraphId: z.string().min(1), replacement: z.string().max(20_000) })).max(100) });
const { $schema: _schema, ...definition } = z.toJSONSchema(editSchema, { target: 'draft-07' });
export const PARAGRAPH_EDITS_SCHEMA = definition;

export function paragraphEditsOutputSchema(bodyVersionId: string, scope: ReturnType<typeof paragraphRepairScope>) {
  return { ...PARAGRAPH_EDITS_SCHEMA, properties: {
    baseBodyVersionId: { type: 'string', const: bodyVersionId },
    edits: scope.editableParagraphIds.length ? { type: 'array', maxItems: Math.min(100, scope.editableParagraphIds.length), items: {
      type: 'object', properties: {
        paragraphId: { type: 'string', enum: scope.editableParagraphIds },
        replacement: scope.duplicateParagraphIds.length ? { type: 'string', const: '' } : { type: 'string', maxLength: 20_000 },
      }, required: ['paragraphId', 'replacement'], additionalProperties: false,
    } } : { type: 'array', maxItems: 0 },
  } };
}

/** Apply to exact byte-equivalent JS string spans. Unaddressed content, title,
 * separators and paragraph order are owned by the application, not regenerated. */
export function applyParagraphEdits(content: string, bodyVersionId: string, value: unknown, findings: readonly Problem[]) {
  const fail = (message: string): never => { throw new ToolExecutionFault('PARAGRAPH_EDITS_INVALID', message, true); };
  const parsed = editSchema.safeParse(value);
  if (!parsed.success) return fail(parsed.error.issues[0]!.message);
  if (parsed.data.baseBodyVersionId !== bodyVersionId) return fail('Paragraph edits must bind the current body version.');
  const paragraphs = articleParagraphs(content);
  const scope = paragraphRepairScope(content, findings, bodyVersionId);
  const allowed = new Set(scope.editableParagraphIds);
  const duplicateOnly = new Set(scope.duplicateParagraphIds);
  const seen = new Set<string>();
  const changes = parsed.data.edits.map(edit => {
    const paragraph = paragraphs.find(p => p.id === edit.paragraphId);
    if (!paragraph || !allowed.has(edit.paragraphId) || seen.has(edit.paragraphId)) {
      return fail(scope.editableParagraphIds.length
        ? `只能修改当前稿件中列出的段落（${scope.editableParagraphIds.join('、')}），每段最多一次。`
        : '当前稿件没有可安全修改的段落，请提交空的 edits 数组。');
    }
    if (duplicateOnly.has(edit.paragraphId) && edit.replacement !== '') return fail('此段与上一段完全相同，只可删除重复的一份。请将 replacement 设为空字符串。');
    if (/^ {0,3}#{1,6}(?:\s|$)/mu.test(edit.replacement)) return fail('A paragraph edit cannot replace or add an article title.');
    if (paragraph.listItem && (!edit.replacement.trim() || /[\r\n]/u.test(edit.replacement))) {
      return fail('列表项须保留本项内容和原有编号。');
    }
    seen.add(edit.paragraphId);
    return { ...paragraph, replacement: edit.replacement };
  });
  let result = content;
  for (const change of changes.sort((a, b) => b.start - a.start)) result = result.slice(0, change.start) + change.replacement + result.slice(change.end);
  return { content: result, changedParagraphIds: changes.filter(p => p.text !== p.replacement).map(p => p.id),
    untouchedParagraphIds: paragraphs.filter(p => !seen.has(p.id)).map(p => p.id) };
}
