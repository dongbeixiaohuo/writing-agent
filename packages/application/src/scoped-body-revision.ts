import { parseChineseOrArabicOrdinal } from './conversation-intent.js';

export type ScopedTarget =
  | { readonly kind: 'title' }
  | { readonly kind: 'first_sentence' }
  | { readonly kind: 'opening' }
  | { readonly kind: 'ending' }
  | { readonly kind: 'section'; readonly index: number };

export interface RevisionScopePolicy {
  readonly isFullRewrite: boolean;
  readonly preserveTitle: boolean;
  readonly preserveRest: boolean;
  readonly allowedTargets: readonly ScopedTarget[];
  readonly protectedTargets: readonly ScopedTarget[];
  readonly ambiguousHeadings: readonly string[];
}

export interface ParsedMarkdownDocument {
  readonly titleLine: string | null;
  readonly leadBlocks: readonly string[];
  readonly sections: readonly {
    readonly index: number;
    readonly headingLine: string;
    readonly bodyBlocks: readonly string[];
    readonly raw: string;
  }[];
  readonly raw: string;
}

export type ScopedRevisionResult =
  | { readonly status: 'unrestricted'; readonly content: string }
  | { readonly status: 'within_scope'; readonly content: string }
  | { readonly status: 'scoped_applied'; readonly content: string; readonly restoredTargets: readonly string[] }
  | { readonly status: 'cannot_split'; readonly reason: string; readonly violatedTargets: readonly string[] };

function stripQuotes(text: string): string {
  return text.replace(/“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"/gu, '').trim();
}

function splitParagraphBlocks(text: string): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  return trimmed.split(/\r?\n[ \t]*\r?\n/gu).map(block => block.trim()).filter(Boolean);
}

/** Parse a Markdown manuscript into title, lead paragraphs, and ordered ## sections (supporting duplicate headings and heading-less articles). */
export function parseMarkdownSections(markdown: string): ParsedMarkdownDocument {
  const normalized = markdown.replace(/\r\n/gu, '\n').trim();
  if (!normalized) {
    return { titleLine: null, leadBlocks: [], sections: [], raw: normalized };
  }
  const lines = normalized.split('\n');
  let cursor = 0;
  let titleLine: string | null = null;
  if (/^#\s+\S/u.test(lines[0] ?? '')) {
    titleLine = lines[0]!.trimEnd();
    cursor = 1;
    while (cursor < lines.length && lines[cursor]!.trim() === '') cursor++;
  }

  const leadLines: string[] = [];
  const rawSections: { headingLine: string; bodyLines: string[] }[] = [];
  let current: { headingLine: string; bodyLines: string[] } | null = null;

  for (let i = cursor; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^##\s+\S/u.test(line)) {
      current = { headingLine: line.trimEnd(), bodyLines: [] };
      rawSections.push(current);
    } else if (current) {
      current.bodyLines.push(line);
    } else {
      leadLines.push(line);
    }
  }

  return {
    titleLine,
    leadBlocks: splitParagraphBlocks(leadLines.join('\n')),
    sections: rawSections.map((sec, idx) => {
      const bodyBlocks = splitParagraphBlocks(sec.bodyLines.join('\n'));
      const raw = bodyBlocks.length > 0 ? `${sec.headingLine}\n\n${bodyBlocks.join('\n\n')}` : sec.headingLine;
      return { index: idx + 1, headingLine: sec.headingLine, bodyBlocks, raw };
    }),
    raw: normalized,
  };
}

function assembleMarkdownDocument(doc: {
  readonly titleLine: string | null;
  readonly leadBlocks: readonly string[];
  readonly sections: readonly { readonly headingLine: string; readonly bodyBlocks: readonly string[] }[];
}): string {
  const chunks: string[] = [];
  if (doc.titleLine) chunks.push(doc.titleLine);
  if (doc.leadBlocks.length > 0) chunks.push(doc.leadBlocks.join('\n\n'));
  for (const section of doc.sections) {
    chunks.push(section.bodyBlocks.length > 0 ? `${section.headingLine}\n\n${section.bodyBlocks.join('\n\n')}` : section.headingLine);
  }
  return chunks.join('\n\n');
}

function addTarget(list: ScopedTarget[], target: ScopedTarget): void {
  const exists = list.some(item => item.kind === target.kind && (item.kind !== 'section' || (target.kind === 'section' && item.index === target.index)));
  if (!exists) list.push(target);
}

function targetLabel(target: ScopedTarget): string {
  if (target.kind === 'title') return '标题';
  if (target.kind === 'first_sentence') return '第一句';
  if (target.kind === 'opening') return '开头';
  if (target.kind === 'ending') return '结尾';
  return `第 ${target.index} 节`;
}

/**
 * Parse natural-language scope boundaries and protected regions from an author revision instruction.
 * Uses structural cues (clauses, target nouns, keep/forbid verbs) without hardcoding topics or phrases.
 */
export function parseRevisionScopePolicy(instruction: string, originalMarkdown: string): RevisionScopePolicy {
  const text = stripQuotes(instruction);
  if (!text) {
    return { isFullRewrite: false, preserveTitle: false, preserveRest: false, allowedTargets: [], protectedTargets: [], ambiguousHeadings: [] };
  }
  const doc = parseMarkdownSections(originalMarkdown);
  const isFullRewrite = /(?:重写全篇|全文重写|整篇重写|整稿重写|通篇重写|推倒重来|跨段重排|全篇重排|重新组织全文|全部重写)/u.test(text);
  if (isFullRewrite) {
    const preserveTitle = /(?:保留(?:现在|原来|当前)?(?:的)?标题|标题(?:不要动|别动|不变|保留|不动))/u.test(text);
    return {
      isFullRewrite: true,
      preserveTitle,
      preserveRest: false,
      allowedTargets: [],
      protectedTargets: preserveTitle ? [{ kind: 'title' }] : [],
      ambiguousHeadings: [],
    };
  }

  const clauses = text.split(/[，,。！!；;\n]+/u).map(c => c.trim()).filter(Boolean);
  const allowedTargets: ScopedTarget[] = [];
  const protectedTargets: ScopedTarget[] = [];
  const ambiguousHeadings: string[] = [];
  const headingIndexMap = new Map<string, number[]>();
  for (const sec of doc.sections) {
    const headingText = sec.headingLine.replace(/^##\s+/u, '').trim();
    if (headingText.length >= 2) {
      const list = headingIndexMap.get(headingText) ?? [];
      list.push(sec.index);
      headingIndexMap.set(headingText, list);
    }
  }
  let preserveTitle = false;
  let preserveRest = false;

  const isKeepClause = (clause: string) =>
    /(?:不要动|别动|别碰|一个字也?别碰|不要改|别改|原样保留|原封不动|照旧|不变|不动|保留(?:现在|原来|当前|其余|其他)?)/u.test(clause);
  const isEditClause = (clause: string) =>
    /(?:改|修|收紧|缩短|扩写|拉长|重写|重拟|换|删|减|压短|调整|润色|精简|补|写短|写具体|放到|挪到)/u.test(clause);

  for (const clause of clauses) {
    if (/(?:其余|其他(?:部分|段落|地方|内容|章节|段|节)?)(?:全部|都|先)?(?:保留|原样|原封不动|不动|不要动|别动|照旧|不变)/u.test(clause)) {
      preserveRest = true;
    }
    if (/(?:只|仅)(?:改|修改|动|调整|重写|收紧|缩短|压缩)/u.test(clause)) {
      preserveRest = true;
    }

    const keep = isKeepClause(clause);
    const edit = isEditClause(clause);
    const targetsInClause: ScopedTarget[] = [];

    if (/标题/u.test(clause)) addTarget(targetsInClause, { kind: 'title' });
    if (/(?:第一句|首句)/u.test(clause)) addTarget(targetsInClause, { kind: 'first_sentence' });
    else if (/(?:开头|首段|第一段|导语|引子|第一屏)/u.test(clause)) addTarget(targetsInClause, { kind: 'opening' });
    if (/(?:结尾|末段|最后一段|尾段|收尾|最后一句)/u.test(clause)) addTarget(targetsInClause, { kind: 'ending' });

    for (const m of clause.matchAll(/第\s*([一二两三四五六七八九十百\d]+)\s*(?:节|部分|章)/gu)) {
      const idx = parseChineseOrArabicOrdinal(m[1] ?? '');
      if (idx !== null && idx >= 1) addTarget(targetsInClause, { kind: 'section', index: idx });
    }
    // Match explicit section heading text; flag duplicate headings as ambiguous when referenced by name.
    for (const [headingText, indices] of headingIndexMap) {
      if (clause.includes(headingText)) {
        if (indices.length > 1) {
          if (!ambiguousHeadings.includes(headingText)) ambiguousHeadings.push(headingText);
        } else {
          addTarget(targetsInClause, { kind: 'section', index: indices[0]! });
        }
      }
    }

    // Handle combined clause like "保留现在的标题，重新写一下结尾" or "开头改短，第三节别动"
    if (keep && !edit) {
      for (const target of targetsInClause) {
        if (target.kind === 'title') preserveTitle = true;
        addTarget(protectedTargets, target);
      }
    } else if (edit && !keep) {
      for (const target of targetsInClause) {
        addTarget(allowedTargets, target);
      }
    } else if (keep && edit) {
      // Mixed clause (e.g. "保留现在的标题并重写结尾" or "只改第一句其余不动")
      if (/(?:保留|不动|别动|不要动|不变).{0,6}标题|标题.{0,6}(?:保留|不动|别动|不要动|不变)/u.test(clause)) {
        preserveTitle = true;
        addTarget(protectedTargets, { kind: 'title' });
      }
      for (const m of clause.matchAll(/第\s*([一二两三四五六七八九十百\d]+)\s*(?:节|部分|章)(.{0,12})/gu)) {
        const idx = parseChineseOrArabicOrdinal(m[1] ?? '');
        const after = m[2] ?? '';
        if (idx !== null) {
          if (/(?:不要动|别动|别碰|一个字也?别碰|不要改|别改|保留|原样|原封不动|不动)/u.test(after)) {
            addTarget(protectedTargets, { kind: 'section', index: idx });
          } else {
            addTarget(allowedTargets, { kind: 'section', index: idx });
          }
        }
      }
      for (const target of targetsInClause) {
        if (target.kind === 'title' && preserveTitle) continue;
        if (protectedTargets.some(p => p.kind === target.kind && (p.kind !== 'section' || (target.kind === 'section' && p.index === target.index)))) continue;
        addTarget(allowedTargets, target);
      }
    }
  }

  // If author specified "保留其余/只改..." and authorized targets exclude title, preserve title too.
  if (preserveRest && allowedTargets.length > 0 && !allowedTargets.some(t => t.kind === 'title')) {
    preserveTitle = true;
    addTarget(protectedTargets, { kind: 'title' });
  }

  return { isFullRewrite, preserveTitle, preserveRest, allowedTargets, protectedTargets, ambiguousHeadings };
}

export function hasStrictBodyRevisionScope(instruction: string, originalMarkdown: string): boolean {
  const policy = parseRevisionScopePolicy(instruction, originalMarkdown);
  return policy.preserveTitle || policy.protectedTargets.length > 0 || policy.ambiguousHeadings.length > 0 || (policy.preserveRest && policy.allowedTargets.length > 0);
}

function splitFirstSentence(paragraph: string): { readonly first: string; readonly rest: string } | null {
  const match = /^([\s\S]*?[。！？!?][”’」』]?)\s*([\s\S]*)$/u.exec(paragraph.trim());
  if (!match) return null;
  return { first: match[1]!, rest: match[2] ?? '' };
}

function isProtectedSection(policy: RevisionScopePolicy, sectionIndex: number, totalSections: number): boolean {
  if (policy.protectedTargets.some(t => t.kind === 'section' && t.index === sectionIndex)) return true;
  if (sectionIndex === totalSections && policy.protectedTargets.some(t => t.kind === 'ending')) return true;
  if (!policy.preserveRest || policy.allowedTargets.length === 0) return false;
  if (policy.allowedTargets.some(t => t.kind === 'section' && t.index === sectionIndex)) return false;
  if (sectionIndex === totalSections && policy.allowedTargets.some(t => t.kind === 'ending')) return false;
  return true;
}

function isProtectedOpening(policy: RevisionScopePolicy): boolean {
  if (policy.protectedTargets.some(t => t.kind === 'opening' || t.kind === 'first_sentence')) return true;
  if (!policy.preserveRest || policy.allowedTargets.length === 0) return false;
  return !policy.allowedTargets.some(t => t.kind === 'opening' || t.kind === 'first_sentence');
}

/**
 * Enforce an author's natural-language scope restrictions BEFORE committing a revised manuscript.
 * - If candidate stayed within bounds, accept as-is.
 * - If candidate modified unauthorized/protected regions AND structure can be reliably aligned,
 *   surgically keep ONLY authorized changes and restore every protected/unselected region byte-for-byte.
 * - If structure cannot be reliably split (reordered/dropped headings, ambiguous duplicate headings,
 *   or authorized target untouched), refuse replacement (`cannot_split`) so the current body stays intact.
 */
export function enforceScopedBodyRevision(
  originalMarkdown: string,
  candidateMarkdown: string,
  instruction: string,
): ScopedRevisionResult {
  const policy = parseRevisionScopePolicy(instruction, originalMarkdown);
  const strict = policy.preserveTitle || policy.protectedTargets.length > 0 || policy.ambiguousHeadings.length > 0 || (policy.preserveRest && policy.allowedTargets.length > 0);
  if (!strict) {
    return { status: 'unrestricted', content: candidateMarkdown };
  }
  if (policy.ambiguousHeadings.length > 0) {
    return {
      status: 'cannot_split',
      reason: `原稿中存在多个同名小标题（${policy.ambiguousHeadings.join('、')}），无法唯一确定要保留或修改哪一节；已保留当前正文，请指出具体第几节。`,
      violatedTargets: [...policy.ambiguousHeadings],
    };
  }

  const orig = parseMarkdownSections(originalMarkdown);
  const cand = parseMarkdownSections(candidateMarkdown);
  const restoredTargets: string[] = [];
  const violatedTargets: string[] = [];

  // Title check
  let finalTitle = cand.titleLine;
  if (policy.preserveTitle || policy.protectedTargets.some(t => t.kind === 'title')) {
    if (cand.titleLine !== orig.titleLine) {
      violatedTargets.push('标题');
      finalTitle = orig.titleLine;
      restoredTargets.push('标题');
    }
  }

  // Case 1: Article WITHOUT ## subheadings (paragraph-level alignment)
  if (orig.sections.length === 0) {
    if (cand.sections.length > 0 && policy.preserveRest) {
      return {
        status: 'cannot_split',
        reason: '原稿没有小标题，但新稿新增了分节结构，无法安全拆分局部修改；已保留当前正文。',
        violatedTargets: ['文档结构'],
      };
    }
    const origBlocks = orig.leadBlocks;
    const candBlocks = cand.leadBlocks;
    if (origBlocks.length === 0) return { status: 'within_scope', content: candidateMarkdown };
    const allowFirstSentence = policy.allowedTargets.some(t => t.kind === 'first_sentence');
    const allowOpening = policy.allowedTargets.some(t => t.kind === 'opening');
    const allowEnding = policy.allowedTargets.some(t => t.kind === 'ending');

    if (policy.preserveRest && policy.allowedTargets.length > 0) {
      if (candBlocks.length !== origBlocks.length && !(allowOpening && origBlocks.length === 1) && !(allowEnding && origBlocks.length === 1)) {
        return {
          status: 'cannot_split',
          reason: '局部修改后的段落数量与原稿不一致，无法安全定位未授权段落；已保留当前正文，请先查看差异。',
          violatedTargets: ['段落结构'],
        };
      }
      const nextBlocks = [...origBlocks];
      let authorizedChanged = false;
      if ((allowFirstSentence || allowOpening) && candBlocks[0] !== undefined) {
        let updatedFirst = candBlocks[0]!;
        if (allowFirstSentence && !allowOpening) {
          const origSplit = splitFirstSentence(origBlocks[0]!);
          const candSplit = splitFirstSentence(candBlocks[0]!);
          if (origSplit && origSplit.rest && candSplit) {
            updatedFirst = `${candSplit.first}${origSplit.rest}`;
          }
        }
        if (updatedFirst !== origBlocks[0]) {
          nextBlocks[0] = updatedFirst;
          authorizedChanged = true;
        }
      }
      if (allowEnding && candBlocks.at(-1) !== undefined) {
        const lastIdx = origBlocks.length - 1;
        if (candBlocks.at(-1)! !== origBlocks[lastIdx]) {
          nextBlocks[lastIdx] = candBlocks.at(-1)!;
          authorizedChanged = true;
        }
      }
      for (let i = 0; i < origBlocks.length; i++) {
        const isFirst = i === 0 && (allowFirstSentence || allowOpening);
        const isLast = i === origBlocks.length - 1 && allowEnding;
        if (!isFirst && !isLast && candBlocks[i] !== origBlocks[i]) {
          violatedTargets.push(`第 ${i + 1} 段`);
          restoredTargets.push(`第 ${i + 1} 段`);
        }
      }
      if (!authorizedChanged && violatedTargets.length > 0) {
        return {
          status: 'cannot_split',
          reason: `新稿未改动指定位置，却改动了受保护内容（${violatedTargets.join('、')}）；已保留当前正文。`,
          violatedTargets,
        };
      }
      const assembled = assembleMarkdownDocument({ titleLine: finalTitle, leadBlocks: nextBlocks, sections: [] });
      return restoredTargets.length > 0
        ? { status: 'scoped_applied', content: assembled, restoredTargets }
        : { status: 'within_scope', content: assembled };
    }
    const assembled = assembleMarkdownDocument({ titleLine: finalTitle, leadBlocks: candBlocks, sections: [] });
    return restoredTargets.length > 0
      ? { status: 'scoped_applied', content: assembled, restoredTargets }
      : { status: 'within_scope', content: assembled };
  }

  // Case 2: Article WITH ## subheadings — require exact positional section count match to avoid corrupting duplicate/reordered headings
  if (cand.sections.length !== orig.sections.length) {
    return {
      status: 'cannot_split',
      reason: `原稿有 ${orig.sections.length} 个小节，但新稿变为 ${cand.sections.length} 个小节，无法可靠对齐受保护章节；已保留当前正文。`,
      violatedTargets: policy.protectedTargets.map(targetLabel),
    };
  }

  // Check duplicate headings safety: if protected section headings changed or swapped order, refuse blind splice when ambiguous.
  const origHeadingCounts = new Map<string, number>();
  for (const sec of orig.sections) origHeadingCounts.set(sec.headingLine, (origHeadingCounts.get(sec.headingLine) ?? 0) + 1);
  const hasDuplicateHeadings = [...origHeadingCounts.values()].some(count => count > 1);
  if (hasDuplicateHeadings) {
    const headingsMatchInOrder = orig.sections.every((sec, i) => sec.headingLine === cand.sections[i]!.headingLine);
    if (!headingsMatchInOrder) {
      return {
        status: 'cannot_split',
        reason: '原稿存在重复小标题且新稿调整了小标题顺序，无法可靠判定受保护小节对应关系；已保留当前正文。',
        violatedTargets: ['重复小标题章节'],
      };
    }
  }

  // Lead / Opening alignment
  let finalLead = [...cand.leadBlocks];
  let authorizedChanged = false;
  const leadAllowedFirstSentence = policy.allowedTargets.some(t => t.kind === 'first_sentence');
  const leadAllowedOpening = policy.allowedTargets.some(t => t.kind === 'opening');

  if (isProtectedOpening(policy)) {
    if (cand.leadBlocks.join('\n\n') !== orig.leadBlocks.join('\n\n')) {
      violatedTargets.push('开头');
      finalLead = [...orig.leadBlocks];
      restoredTargets.push('开头');
    }
  } else if (leadAllowedFirstSentence && !leadAllowedOpening && orig.leadBlocks.length > 0) {
    if (cand.leadBlocks.length === 0) {
      return {
        status: 'cannot_split',
        reason: '新稿删去了开头段落，无法安全只改第一句；已保留当前正文。',
        violatedTargets: ['开头'],
      };
    }
    const origFirst = orig.leadBlocks[0]!;
    const candFirst = cand.leadBlocks[0]!;
    const origSplit = splitFirstSentence(origFirst);
    const candSplit = splitFirstSentence(candFirst);
    const splicedFirst = origSplit && origSplit.rest && candSplit ? `${candSplit.first}${origSplit.rest}` : candFirst;
    finalLead = [splicedFirst, ...orig.leadBlocks.slice(1)];
    if (orig.leadBlocks.slice(1).join('\n\n') !== cand.leadBlocks.slice(1).join('\n\n')) {
      violatedTargets.push('开头其余段落');
      restoredTargets.push('开头其余段落');
    }
    if (splicedFirst !== origFirst) authorizedChanged = true;
  } else if (cand.leadBlocks.join('\n\n') !== orig.leadBlocks.join('\n\n')) {
    authorizedChanged = true;
  }

  // Sections alignment
  const finalSections: { headingLine: string; bodyBlocks: readonly string[] }[] = [];
  for (let i = 0; i < orig.sections.length; i++) {
    const origSec = orig.sections[i]!;
    const candSec = cand.sections[i]!;
    const secIndex = origSec.index;
    const isEndingOnly =
      policy.preserveRest &&
      secIndex === orig.sections.length &&
      policy.allowedTargets.some(t => t.kind === 'ending') &&
      !policy.allowedTargets.some(t => t.kind === 'section' && t.index === secIndex);

    if (isProtectedSection(policy, secIndex, orig.sections.length)) {
      if (candSec.raw !== origSec.raw) {
        violatedTargets.push(`第 ${secIndex} 节（${origSec.headingLine.replace(/^##\s+/u, '')}）`);
        restoredTargets.push(`第 ${secIndex} 节`);
      }
      finalSections.push({ headingLine: origSec.headingLine, bodyBlocks: origSec.bodyBlocks });
    } else if (isEndingOnly && origSec.bodyBlocks.length > 1) {
      // Only the final paragraph of the last section is authorized; preserve heading and earlier paragraphs of the last section!
      const candLast = candSec.bodyBlocks.at(-1);
      if (!candLast) {
        return {
          status: 'cannot_split',
          reason: '新稿缺少结尾段落，无法安全只改结尾；已保留当前正文。',
          violatedTargets: ['结尾'],
        };
      }
      const nextBody = [...origSec.bodyBlocks.slice(0, -1), candLast];
      if (candSec.headingLine !== origSec.headingLine ||
          candSec.bodyBlocks.slice(0, -1).join('\n\n') !== origSec.bodyBlocks.slice(0, -1).join('\n\n')) {
        violatedTargets.push(`第 ${secIndex} 节非结尾部分`);
        restoredTargets.push(`第 ${secIndex} 节非结尾部分`);
      }
      if (candLast !== origSec.bodyBlocks.at(-1)) authorizedChanged = true;
      finalSections.push({ headingLine: origSec.headingLine, bodyBlocks: nextBody });
    } else {
      if (candSec.raw !== origSec.raw) authorizedChanged = true;
      finalSections.push({ headingLine: candSec.headingLine, bodyBlocks: candSec.bodyBlocks });
    }
  }

  // If the author restricted edits to specific targets and NONE of the authorized targets actually changed, refuse!
  if (policy.preserveRest && policy.allowedTargets.length > 0 && !authorizedChanged && violatedTargets.length > 0) {
    return {
      status: 'cannot_split',
      reason: `新稿未修改指定范围（${policy.allowedTargets.map(targetLabel).join('、')}），反而改动了受保护部分（${violatedTargets.join('、')}）；已保留当前正文。`,
      violatedTargets,
    };
  }

  const assembled = assembleMarkdownDocument({
    titleLine: finalTitle,
    leadBlocks: finalLead,
    sections: finalSections,
  });

  if (restoredTargets.length > 0) {
    return { status: 'scoped_applied', content: assembled, restoredTargets };
  }
  return { status: 'within_scope', content: assembled };
}
