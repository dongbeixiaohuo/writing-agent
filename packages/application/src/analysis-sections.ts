import remarkParse from 'remark-parse';
import { unified } from 'unified';
import type { PrewritingAssessment } from './prewriting.js';

const markdown = unified().use(remarkParse);
export const SECTION_LAYOUT_REQUIRED = 'BODY_SECTION_LAYOUT_REQUIRED';

type Section = { heading: string; readerGain: string };
export type AnalysisSectionLayout = { sections: Section[]; omitSubheadings: boolean };

const authorPreamble = /^(?:(?:这篇(?:文章|稿)?|正文|全文|文章|我希望|我想|请|就|也|还是)\s*)+/u;
const layoutLabel = /^(?:排版(?:要求)?|正文结构)[：:]\s*/u;
const noSubheadings = /^(?:(?:不要|不用|无需|别|不必|不需要)(?:再|另)?(?:加上?|设(?:置)?|用|保留)?|不加|不设|不带|无|去掉|取消|删除|删掉)(?:小标题|分段标题|[二2]级标题)|^(?:(?:不要|不用|无需|别|不必)分|不分)(?:成)?(?:[一二三四五六七八九十0-9]+个?)?(?:小节|章节|节)|^(?:小标题(?:都|全)?(?:不要|取消|去掉)|no (?:section headings|subheadings)|without (?:section headings|subheadings))/iu;
const useSubheadings = /^(?:恢复|加上?|保留|设置|使用|采用|需要|可以用)(?:原来的|原有的|原有|各节)?(?:[一二三四五六七八九十0-9]+个)?(?:小标题|分节|小节|[二2]级标题)|^分成[一二三四五六七八九十0-9]+个?(?:小节|章节|节)|^(?:please )?(?:add|keep|restore) (?:the )?(?:section headings|subheadings)\b/iu;

export function analysisSectionLayout(plan: PrewritingAssessment | null, authorInstructions: readonly string[]): AnalysisSectionLayout {
  let omitSubheadings = false;
  for (const sentence of authorInstructions.flatMap(line => line.split(/[。！？；，,\n]/u))) {
    const instruction = sentence.trim().replace(layoutLabel, '').replace(authorPreamble, '');
    if (noSubheadings.test(instruction)) omitSubheadings = true;
    else if (useSubheadings.test(instruction)) omitSubheadings = false;
  }
  const sections = !omitSubheadings && !plan?.guideSteps?.length ? plan?.narrativePlan?.analysisSections ?? [] : [];
  return { omitSubheadings, sections: sections.map(section => ({ ...section,
    heading: section.heading.trim().replace(/^#{1,6}(?:\s+|$)/u, '').replace(/\s+#+$/u, '').replace(/\s+/gu, ' '),
  })) };
}

export function sectionLayoutPrompt(layout: AnalysisSectionLayout): string {
  if (layout.omitSubheadings) return '\n遵守作者的排版要求，全文连贯展开，不加分节小标题。';
  if (!layout.sections.length) return '';
  return '\n正文按确认提纲的 analysisSections 顺序逐节展开，每节从相关正文开始处用一个独立的 Markdown 二级小标题（##）。标题可缩短，保留各节的辨识度和独立内容。';
}

function sectionText(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

function bindSectionIndexes(title: string, sections: readonly Section[]): number[] {
  const value = sectionText(title);
  return sections.flatMap(({ heading }, index) => {
    const expected = sectionText(heading);
    return value && (expected === value || value.length >= 3 && expected.length >= 3 && (value.includes(expected) || expected.includes(value)))
      ? [index] : [];
  });
}

function articleBlocks(content: string) {
  return markdown.parse(content).children.flatMap(node => {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) return [];
    return [{ type: node.type, depth: node.type === 'heading' ? node.depth : null, start, end,
      text: content.slice(start, end), paragraph: ['paragraph', 'list', 'blockquote', 'code'].includes(node.type) }];
  });
}

export function analysisSectionRepair(content: string, sections: readonly Section[]) {
  const blocks = articleBlocks(content);
  const subheadings = blocks.filter(block => block.depth === 2);
  const uniquePlan = new Set(sections.map(section => sectionText(section.heading))).size === sections.length;
  const uniqueHeadings = new Set(subheadings.map(heading => sectionText(heading.text))).size === subheadings.length;
  const layoutMatches = subheadings.length === sections.length && (!uniquePlan || uniqueHeadings) && subheadings.every((heading, index) => {
    const known = bindSectionIndexes(heading.text, sections);
    const next = subheadings[index + 1]?.start ?? content.length;
    return heading.text.replace(/^[ #\t]+|[\s#-]+$/gu, '').length > 0 && (known.length === 0 || known.includes(index)) &&
      blocks.some(block => block.paragraph && block.start > heading.start && block.start < next);
  });
  const paragraphs = blocks.filter(block => block.paragraph).map((block, index) => ({ ...block, id: `p${index + 1}` }));
  return { layoutMatches, subheadings, paragraphs };
}

function removeSpanEnd(content: string, end: number): number {
  return end + (content.slice(end).match(/^[\t ]*(?:\r?\n|$)(?:[\t ]*\r?\n)?/u)?.[0].length ?? 0);
}

export function withoutArticleSubheadings(content: string, minimumDepth = 2, maximumDepth = 6): string {
  let result = content;
  const headings = articleBlocks(content).filter(block => block.depth !== null && block.depth >= minimumDepth && block.depth <= maximumDepth);
  for (const { start, end } of headings.reverse()) result = result.slice(0, start) + result.slice(removeSpanEnd(result, end));
  return result;
}

export function applyAnalysisSectionAnchors(content: string, sections: readonly Section[], anchors: readonly string[]): string | null {
  const { subheadings, paragraphs } = analysisSectionRepair(content, sections);
  const positions = anchors.map(anchor => paragraphs.findIndex(paragraph => paragraph.id === anchor));
  if (positions.length !== sections.length || !positions.every((position, index) => position > (positions[index - 1] ?? -1))) return null;
  const newline = content.includes('\r\n') ? '\r\n' : '\n';
  const reused = new Set<number>();
  const edits = positions.flatMap((position, index) => {
    const paragraph = paragraphs[position]!;
    const before = subheadings.find(({ end }) => end <= paragraph.start && !content.slice(end, paragraph.start).trim());
    if (before) {
      const known = bindSectionIndexes(before.text, sections);
      if (known.includes(index)) { reused.add(before.start); return []; }
    }
    return [{ start: paragraph.start, end: paragraph.start, text: `## ${sections[index]!.heading}${newline}${newline}` }];
  });
  edits.push(...subheadings.filter(heading => !reused.has(heading.start)).map(({ start, end }) =>
    ({ start, end: removeSpanEnd(content, end), text: '' })));
  let result = content;
  for (const { start, end, text } of edits.sort((left, right) => right.start - left.start)) {
    result = result.slice(0, start) + text + result.slice(end);
  }
  return analysisSectionRepair(result, sections).layoutMatches ? result : null;
}
