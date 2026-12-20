import { parseChineseOrArabicOrdinal } from './conversation-intent.js';

type Span = { start: number; end: number };
type Heading = Span & { name: string; depth: number; bodyStart: number };
type Part = 'title' | 'opening' | 'section' | 'paragraph' | 'sentence';
type Target = { kind: Part; index: number; section?: number; paragraph?: number; label: string };
type Policy = { only: boolean; allow: Target[]; keep: Target[]; unresolved: string[] };

export type ScopedRevisionResult =
  | { readonly status: 'unrestricted'; readonly content: string }
  | { readonly status: 'within_scope'; readonly content: string }
  | { readonly status: 'scoped_applied'; readonly content: string; readonly restoredTargets: readonly string[] }
  | { readonly status: 'cannot_split'; readonly reason: string; readonly violatedTargets: readonly string[] };

// Keep offsets in the original source. Reassembling Markdown from trimmed blocks
// changes protected whitespace, line endings and nested headings.
function manuscript(text: string) {
  const headings: Heading[] = [];
  const paragraphs: Span[] = [];
  let title: Span | undefined;
  let paragraph: Span | undefined;
  let fence: string | undefined;
  for (const m of text.matchAll(/^([^\r\n]+)(?:\r?\n|$)|^\r?\n/gmu)) {
    const line = m[1] ?? '';
    const start = m.index!;
    const end = start + line.length;
    const marker = /^ {0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
    const heading = !fence && /^ {0,3}(#{1,6})[ \t]+(.+?)\s*$/u.exec(line);
    if (heading) {
      paragraph = undefined;
      const depth = heading[1]!.length;
      if (depth === 1 && !title && !headings.length && !paragraphs.length) title = { start, end };
      else headings.push({ depth, name: heading[2]!, start, bodyStart: end, end: text.length });
      continue;
    }
    if (marker) {
      if (!fence) fence = marker;
      else if (marker.startsWith(fence)) fence = undefined;
    }
    if (!line.trim() && !fence) { paragraph = undefined; continue; }
    if (!paragraph) { paragraph = { start, end }; paragraphs.push(paragraph); }
    else paragraph.end = end;
  }
  for (let i = 0; i < headings.length; i++) {
    const h = headings[i]!;
    const limit = headings.slice(i + 1).find(next => next.depth <= h.depth)?.start ?? text.length;
    h.end = text.slice(0, limit).trimEnd().length;
  }
  return { text, title, headings, paragraphs };
}
type Manuscript = ReturnType<typeof manuscript>;

const editVerb = /改|修|收紧|缩短|扩写|拉长|重新?写|重拟|换|删|减|压短|调整|润色|精简|补|写短|写具体|放到|挪到|动一?下|只动|仅动/u;
const protect = /(?:不要|不许|不用|别|不|勿)(?:再|去)?(?:动|碰|改|换|删|重写)|原样保留|原封不动|照旧|不变|保留/u;
const rest = /(?:其[余他它]|剩下|别处|前面|后面)(?:[^，,。；;！!\n]{0,12})(?:保留|原样|原封不动|不变|不动|(?:别|不要)(?:动|碰|改|换|删)|照旧|不改)/u;

function policyFor(instruction: string, doc: Manuscript): Policy {
  const result: Policy = { only: false, allow: [], keep: [], unresolved: [] };
  let broaderEdit = false;
  const names = doc.headings.map(h => h.name);
  const firstLevel = doc.headings.filter(h => h.depth === 2);
  // Only a quoted name that exists in the bound manuscript can denote a section.
  const text = instruction.replace(/“([^”]*)”|「([^」]*)」|『([^』]*)』|"([^"]*)"|《([^》]*)》/gu,
    match => names.includes(match.slice(1, -1)) ? match : '…');
  for (const raw of text.split(/[，,。！!；;\n]+|(?:并且|并(?=重写|改|保留|调整)|同时|然后|但是|其余(?=不|保|别|原))/u)) {
    const clause = raw.trim();
    if (!clause) continue;
    if (/(?:不要|别|不必|不用|不)(?:只|仅)(?:针对|动|修改|改|重写)/u.test(clause)) {
      broaderEdit = true;
      continue;
    }
    const alone = /(?:只|仅|单独|就(?=.{0,16}(?:句|段|节|开头|结尾|标题)))(?:想|需要|需|要|帮我|给我)?(?:改|修|动|调整|重写|重拟|收紧|缩短|压缩|删|换|润色|补)|(?:只|仅|就)(?:把|将|针对|对|动|在).{0,30}(?:改|换|删|修|收紧|压缩|调整|润色)/u.test(clause);
    if (alone || rest.test(clause)) result.only = true;
    if (/(?:不要|不用|别|不必|无需|不想|先不)(?:把)?(?:全篇|全文|整稿|整篇|通篇)(?:重写|重排|改写)|(?:不要|不用|别|不必|无需|不想|先不)(?:重写|改写)(?:全文|整篇|全篇)/u.test(clause)) {
      result.only = true;
      if (!alone) continue;
    }
    const targets: Target[] = [];
    const scopes = new Set<number>();
    // The outer heading ordinal counts ## headings only. A named subheading
    // retains its own position rather than granting its parent chapter.
    for (const match of clause.matchAll(/第\s*([一二两三四五六七八九十百零〇\d]+)\s*(?:小?节|部分|章)/gu)) {
      const n = parseChineseOrArabicOrdinal(match[1]!);
      const heading = n && firstLevel[n - 1];
      if (!heading) result.unresolved.push(match[0]);
      else scopes.add(doc.headings.indexOf(heading));
    }
    for (const [idx, name] of names.entries()) {
      if (!name || !clause.includes(name)) continue;
      const quoted = ['「'+name+'」', '“'+name+'”', '"'+name+'"', '『'+name+'』', '《'+name+'》'].some(value => clause.includes(value));
      if (!quoted && (name.length < 2 || !/(?:节|章|部分|段落)/u.test(clause) && !clause.endsWith(name))) continue;
      if (names.indexOf(name) !== names.lastIndexOf(name)) result.unresolved.push(name);
      else scopes.add(idx);
    }
    const section = scopes.size === 1 ? [...scopes][0] : undefined;
    const add = (kind: Part, index: number, label: string) => targets.push({ kind, index, label, ...(section === undefined ? {} : { section }) });
    for (const m of clause.matchAll(/(?:第\s*([一二两三四五六七八九十百零〇\d]+)\s*|首|末|最后一?|尾)(段|句)/gu)) {
      const n = m[1] ? parseChineseOrArabicOrdinal(m[1]) : m[0].startsWith('首') ? 1 : -1;
      if (n === null || scopes.size > 1) { result.unresolved.push(m[0]); continue; }
      const parent = targets.at(-1);
      if (m[2] === '句' && parent?.kind === 'paragraph' &&
          /段(?:里|中|内|的|只|仅|需|要|改|修改|\s)*$/u.test(clause.slice(0, m.index))) {
        // “第二段的第一句” is a single span, never paragraph 2 plus sentence 1.
        targets[targets.length - 1] = { ...parent, kind: 'sentence', index: n, paragraph: parent.index,
          label: parent.label + '的' + m[0] };
      } else add(m[2] === '段' ? 'paragraph' : 'sentence', n, m[0]);
    }
    if (!targets.length) {
      if (/开头|导语|引子|第一屏|(?:放|挪|提)到最前面/u.test(clause)) add('opening', 1, '开头');
      if (/结尾|收尾/u.test(clause)) add('paragraph', -1, '结尾');
    }
    if (!targets.length) for (const idx of scopes) add('section', idx, names[idx]!);
    if (/标题/u.test(clause) && !scopes.size) add('title', 1, '标题');
    const keep = protect.test(clause) && !alone;
    if (alone && !targets.length) result.unresolved.push('修改位置');
    if (!keep && editVerb.test(clause) && (!targets.length || /全文|通篇|全篇|整篇|整稿|整体/u.test(clause))) broaderEdit = true;
    if (keep || editVerb.test(clause) || alone) (keep ? result.keep : result.allow).push(...targets);
  }
  // A named edit is local even without “只”. An additional request such as
  // “全文润色，尤其收紧第二段” still grants the broader edit.
  if (rest.test(text) || (result.allow.length > 0 && !broaderEdit)) result.only = true;
  if (result.only && !result.allow.length) result.unresolved.push('获准修改的位置');
  return result;
}

function strict(policy: Policy) {
  return policy.only || policy.keep.length > 0 || policy.unresolved.length > 0;
}
export function hasStrictBodyRevisionScope(instruction: string, originalMarkdown: string): boolean {
  return strict(policyFor(instruction, manuscript(originalMarkdown)));
}

// If an author limits the edit but the requested span doesn't exist or is
// ambiguous, offer a diff or a clarification instead of retrying a whole draft.
export function needsScopedPreview(instruction: string, originalMarkdown: string): boolean {
  const doc = manuscript(originalMarkdown);
  const policy = policyFor(instruction, doc);
  if (policy.unresolved.length) return true;
  const targets = policy.only ? policy.allow : policy.keep;
  return targets.some(t => t.kind !== 'title' && !locate(doc, t));
}

function sentences(doc: Manuscript, blocks: readonly Span[]): Span[] {
  return blocks.flatMap(block => Array.from(
    doc.text.slice(block.start, block.end).matchAll(/\S[\s\S]*?(?:[。！？!?]+[”’」』"']*|(?=\s*$))/gu),
    m => ({ start: block.start + m.index!, end: block.start + m.index! + m[0].length }),
  ));
}
function blocksIn(doc: Manuscript, section?: number): Span[] {
  const heading = section === undefined ? undefined : doc.headings[section];
  return heading ? doc.paragraphs.filter(p => p.start >= heading.bodyStart && p.end <= heading.end) : doc.paragraphs;
}

function locate(doc: Manuscript, target: Target): Span | undefined {
  if (target.kind === 'title') return doc.title;
  if (target.kind === 'section') return doc.headings[target.index];
  let blocks = blocksIn(doc, target.section);
  if (target.paragraph !== undefined) {
    const paragraph = target.paragraph < 0 ? blocks.at(-1) : blocks[target.paragraph - 1];
    if (!paragraph) return undefined;
    blocks = [paragraph];
  }
  if (target.kind === 'opening') {
    if (target.section !== undefined || !doc.headings.length) return blocks[0];
    const lead = blocks.filter(b => b.end <= doc.headings[0]!.start);
    return lead.length ? { start: lead[0]!.start, end: lead.at(-1)!.end } : blocks[0];
  }
  const items = target.kind === 'sentence' ? sentences(doc, blocks) : blocks;
  return target.index < 0 ? items.at(-1) : items[target.index - 1];
}

function refuse(label: string): ScopedRevisionResult {
  return { status: 'cannot_split', reason: '无法安全对应原稿中的' + label + '，当前稿件未替换。请保留原有章节和段落顺序，只修改指定位置。', violatedTargets: [label] };
}
const fragment = (doc: Manuscript, span: Span) => doc.text.slice(span.start, span.end);
function replaceTitle(base: Manuscript, source: Manuscript): string {
  const title = source.title ? fragment(source, source.title) : '';
  if (base.title && title) return base.text.slice(0, base.title.start) + title + base.text.slice(base.title.end);
  if (!base.title && title) return title + '\n\n' + base.text;
  return base.title ? base.text.slice(base.title.end).trimStart() : base.text;
}

function compatibleLayout(original: Manuscript, candidate: Manuscript, targets: Target[]): boolean {
  if (original.headings.length !== candidate.headings.length) return false;
  if (original.headings.some((a, i) => {
    const b = candidate.headings[i]!;
    if (a.depth !== b.depth) return true;
    if (a.name === b.name) return false;
    // A new name is safe to discard for a paragraph edit. A known heading at
    // a different index indicates a move, even when every heading is unique.
    return original.headings.some(h => h.name === b.name) || candidate.headings.some(h => h.name === a.name)
      || targets.some(t => t.kind === 'section' || t.section !== undefined);
  })) return false;
  if (targets.every(t => t.kind === 'title' || t.kind === 'section')) return true;
  const count = (doc: Manuscript) => doc.headings.map(h => doc.paragraphs.filter(p => p.end <= h.start).length);
  if (original.paragraphs.length !== candidate.paragraphs.length || count(original).join() !== count(candidate).join()) return false;
  // Matching counts alone miss a swap within one section. A moved paragraph
  // cannot be used as the replacement for the paragraph now at that ordinal.
  const old = new Set(original.paragraphs.map(p => fragment(original, p)));
  return candidate.paragraphs.every((p, i) => {
    const value = fragment(candidate, p);
    return !old.has(value) || value === fragment(original, original.paragraphs[i]!);
  });
}

function matchingSection(original: Manuscript, candidate: Manuscript, index: number) {
  const heading = original.headings[index]!;
  const same = (h: Heading) => h.name === heading.name && h.depth === heading.depth;
  const matches = candidate.headings.filter(same);
  if (matches.length !== 1 || original.headings.filter(same).length !== 1) return undefined;
  const children = (doc: Manuscript, parent: Heading) =>
    doc.headings.filter(h => h.start > parent.start && h.end <= parent.end).map(h => [h.depth, h.name]);
  return JSON.stringify(children(original, heading)) === JSON.stringify(children(candidate, matches[0]!)) ? matches[0] : undefined;
}

// For a lead-only edit, later sections are discarded. Their paragraph counts
// need not match when the end of the lead is independently identifiable.
function alignedLead(original: Manuscript, candidate: Manuscript): boolean {
  const before = original.headings[0];
  const after = candidate.headings[0];
  if (!after || !original.paragraphs.length) return false;
  if (before && (before.depth !== after.depth || before.name !== after.name ||
      original.paragraphs[0]!.start >= before.start)) return false;
  const lead = candidate.paragraphs.filter(p => p.end <= after.start);
  // In an unsectioned original only the first paragraph denotes the lead.
  if (!lead.length || (!before && lead.length !== 1)) return false;
  const rest = original.paragraphs.filter((p, i) => before ? p.start >= before.start : i > 0);
  const protectedText = new Set(rest.map(p => fragment(original, p)));
  return lead.every(p => !protectedText.has(fragment(candidate, p)));
}

/** Apply only identified source spans. If alignment fails, never fall through to a whole-body replacement. */
export function enforceScopedBodyRevision(originalMarkdown: string, candidateMarkdown: string, instruction: string): ScopedRevisionResult {
  const original = manuscript(originalMarkdown);
  const policy = policyFor(instruction, original);
  if (!strict(policy)) return { status: 'unrestricted', content: candidateMarkdown };
  if (policy.unresolved.length) return refuse(policy.unresolved.join('、'));
  const candidate = manuscript(candidateMarkdown);
  const [base, source] = policy.only ? [original, candidate] : [candidate, original];
  const targets = policy.only ? policy.allow : policy.keep;
  const bodyTargets = targets.filter(t => t.kind !== 'title');
  const alignSections = policy.only && bodyTargets.length > 0 && bodyTargets.every(t => t.kind === 'section');
  const leadOnly = policy.only && bodyTargets.length === 1 && bodyTargets[0]!.kind === 'opening' && bodyTargets[0]!.section === undefined;
  if (bodyTargets.length && !alignSections && !compatibleLayout(original, candidate, targets) &&
      !(leadOnly && alignedLead(original, candidate))) return refuse('章节或段落顺序');
  const edits: (Span & { replacement: string })[] = [];
  for (const target of bodyTargets) {
    const from = alignSections ? matchingSection(original, candidate, target.index) : locate(source, target);
    const to = locate(base, target);
    if (!from || !to) return refuse(target.label);
    const replacement = fragment(source, from);
    if (replacement === fragment(base, to)) continue;
    if (policy.only && policy.keep.some(kept => {
      const span = locate(original, kept);
      return span && span.start < to.end && to.start < span.end;
    })) return refuse(target.label);
    if (edits.some(e => e.start === to.start && e.end === to.end)) continue;
    if (edits.some(e => e.start < to.end && to.start < e.end)) return refuse(target.label);
    edits.push({ ...to, replacement });
  }
  let content = base.text;
  for (const e of edits.sort((a, b) => b.start - a.start)) content = content.slice(0, e.start) + e.replacement + content.slice(e.end);
  if (targets.some(t => t.kind === 'title')) {
    if (policy.only && policy.keep.some(t => t.kind === 'title')) return refuse('标题');
    content = replaceTitle({ ...base, text: content }, source);
  }
  if (content === originalMarkdown && content !== candidateMarkdown) return refuse(targets.map(t => t.label).join('、'));
  return content === candidateMarkdown ? { status: 'within_scope', content }
    : { status: 'scoped_applied', content, restoredTargets: policy.only ? ['指定范围外的内容'] : targets.map(t => t.label) };
}
