import remarkParse from 'remark-parse';
import { unified } from 'unified';
import type { PrewritingAssessment } from './prewriting.js';

const markdown = unified().use(remarkParse);
export const SECTION_LAYOUT_REQUIRED = 'BODY_SECTION_LAYOUT_REQUIRED';

type Section = { heading: string; readerGain: string };
// Keep the approved outline intact. A reader's question guides the writer,
// but is not an occurrence, a line of dialogue or another heading to print.
export function draftSectionDiscovery(section: Section, index: number, sections: readonly Section[]) {
  const question = /^([^。！？!?“”‘’「」『』：:\n]+[？?])\s*(\S[\s\S]*)$/u.exec(section.readerGain);
  const split = question && !/[？?]/u.test(question[2]!) &&
    !/(?:问|说|答|喊|写道|想知道)[，,]\s*/u.test(question[1]!);
  const focus = split ? '读者心里的问题（不写进正文）：' + question[1] : '';
  return {
    ...section,
    advance: (index === 0 ? '在这节首次解开引子的疑问。' : '从上一节解释不了的一个动作或处境落笔，不回顾前情。') +
      focus + (index + 1 < sections.length
        ? '下一节的发现留给下一节。收在新的难处上，不写小结。'
        : '让一个此前没出现的后果或选择收住这一节。不要重列各节答案，结尾另有细节时留到最后。'),
    readerGain: split ? question[2]! : section.readerGain,
  };
}

export type AnalysisSectionLayout = { sections: Section[]; omitSubheadings: boolean; preserveSections?: true };

const authorPreamble = /^(?:(?:这篇(?:文章|稿)?|正文|全文|文章|我希望|我想|请|就|也|还是)\s*)+/u;
const layoutLabel = /^(?:排版(?:要求)?|正文结构)[：:]\s*/u;
const noSubheadings = /^(?:(?:不要|不用|无需|别|不必|不需要)(?:再|另)?(?:加上?|设(?:置)?|用|保留)?|不加|不设|不带|无|去掉|取消|删除|删掉)(?:小标题|分段标题|[二2]级标题)|^(?:(?:不要|不用|无需|别|不必)分|不分)(?:成)?(?:[一二三四五六七八九十0-9]+个?)?(?:小节|章节|节)|^(?:小标题(?:都|全)?(?:不要|取消|去掉)|no (?:section headings|subheadings)|without (?:section headings|subheadings))/iu;
const useSubheadings = /^(?:恢复|加上?|保留|设置|使用|采用|需要|可以用)(?:原来的|原有的|原有|各节)?(?:[一二三四五六七八九十0-9]+个)?(?:小标题|分节|小节|[二2]级标题)|^分成[一二三四五六七八九十0-9]+个?(?:小节|章节|节)|^(?:please )?(?:add|keep|restore) (?:the )?(?:section headings|subheadings)\b/iu;

const keepSectionLayout = /^(?:(?:不要|不得|不能|不许|别)(?:改动|合并|删减|删掉|删除)(?:原有的?|任何)?|(?:保留|保持)(?:原来的|原有的?|全部|所有|每个|各节)?)(?:章节|小节|小标题|分节|[二2]级标题)|^(?:保留|分成|写成|分为|保持|设置|使用|需要|用)\s*[一二三四五六七八九十0-9]+\s*个?(?:小标题|章节|小节|节|[二2]级标题)|^(?:please )?keep (?:the )?(?:section headings|subheadings)\b/iu;

export function analysisSectionLayout(plan: PrewritingAssessment | null, authorInstructions: readonly string[]): AnalysisSectionLayout {
  let omitSubheadings = false;
  let preserveSections = Boolean(plan?.guideSteps?.length);
  for (const sentence of authorInstructions.flatMap(line => line.split(/[。！？；，,\n]/u))) {
    const instruction = sentence.trim().replace(layoutLabel, '').replace(authorPreamble, '');
    if (keepSectionLayout.test(instruction)) preserveSections = true;
    if (noSubheadings.test(instruction)) omitSubheadings = true;
    else if (useSubheadings.test(instruction)) omitSubheadings = false;
  }
  const sections = !omitSubheadings && !plan?.guideSteps?.length ? plan?.narrativePlan?.analysisSections ?? [] : [];
  return { omitSubheadings, ...(preserveSections ? { preserveSections: true } : {}), sections: sections.map(section => ({ ...section,
    heading: section.heading.trim().replace(/^#{1,6}(?:\s+|$)/u, '').replace(/\s+#+$/u, '').replace(/\s+/gu, ' '),
  })) };
}

/** Only validated editorial edits change the layout, never a missing heading in model output. */
export function afterSectionMerges(layout: AnalysisSectionLayout, indexes?: readonly number[]): AnalysisSectionLayout {
  if (!Array.isArray(indexes) || !indexes.length || layout.preserveSections || !layout.sections.length ||
      indexes.length >= layout.sections.length || indexes.some(i => !Number.isInteger(i) || i < 0 || i >= layout.sections.length)) return layout;
  return { ...layout, sections: layout.sections.filter((_, index) => !indexes.includes(index)) };
}

export function sectionLayoutPrompt(layout: AnalysisSectionLayout): string {
  if (layout.omitSubheadings) return '\n遵守作者的排版要求，全文连贯展开，不加分节小标题。';
  if (!layout.sections.length) return '';
  const alternatives = /或者|或(?!许)|任选|二选一|视情况/u;
  const check = layout.sections.flatMap(({ heading, readerGain }, index) =>
    alternatives.test(readerGain) && !alternatives.test(heading) ? [index + 1] : []);
  const scope = check.length
    ? `第${check.join('、')}节的说明列有不同可能。小标题只是工作名，按书签逐项核实，不能把备选做法并列成做过的事。可以写共同的结果或当事人的处境，作者指定的原句保留。` : '';
  return `\n正文按确认提纲的 analysisSections 顺序逐节展开，共 ${layout.sections.length} 个 Markdown 二级小标题（##）。开头引子不另加小标题。引子写到第一个意外就落下首个 ##，别在题前讲完首节。每节核对同一项的 heading 和 readerGain，能解开这个小标题的关键经过要在题下首次展开。demonstration 也归到解释它的那一节。下一节的关键事实留到下一个 ## 后面，别让后面的节只剩总结。换节先写上个解释没料到的事，再说它怎样改变了人的选择。若两句连着给出同一个答案，留有细节的那句。每节第一句就往前走，别把小标题再念一遍。规则只在能看出当事人哪一步出了意外时讲，和这一步放在一起。讲过的分工、疑问和未知，后文直接用，不再列一轮。${scope}末节讲清最后一个发现就收住，回到开头时只留能读出新意思的细节，别再复述论证。作者没指定原句时，小标题可缩短，把提纲中的抽象术语换成读者听得懂的动作或追问。`;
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

export function recoverMisleveledTitle(content: string, sections: readonly Section[], repair: ReturnType<typeof analysisSectionRepair>) {
  const [first, ...rest] = repair.subheadings;
  if (!first || !rest.length || rest.length !== sections.length || content.slice(0, first.start).trim() ||
      !/^##[ \t]+\S/u.test(first.text) || bindSectionIndexes(first.text, sections).length ||
      !repair.paragraphs.some(block => first.end <= block.start && block.end <= rest[0]!.start) ||
      !rest.every((heading, i) => sectionText(heading.text) === sectionText(sections[i]!.heading))) return;
  const revised = content.slice(0, first.start) + content.slice(first.start + 1);
  if (articleBlocks(revised).filter(block => block.depth === 1).length === 1 &&
      analysisSectionRepair(revised, sections).layoutMatches) return revised;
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
      // If the first sentence already says the plan heading, restoring that
      // heading verbatim echoes it twice. Keep a distinct, aligned writer
      // heading in this case, never one bound to a different section.
      const lead = sectionText(paragraph.text.split(/[。！？\n]/u, 1)[0]!);
      const echo = !known.length && lead.startsWith(sectionText(sections[index]!.heading)) &&
        !lead.startsWith(sectionText(before.text)) && subheadings.filter(h => sectionText(h.text) === sectionText(before.text)).length === 1;
      if (known.includes(index) || echo) { reused.add(before.start); return []; }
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
