import type { AgentRequestPolicy } from '../../runtime/agent/src/index.js';
import { DEFAULT_READER_GROUP, READER_INVITATION, type ReaderGroup } from '../../writing-core/src/reader-group.js';
import { articleParagraphs } from './paragraph-revision.js';
import type { ConfirmedCheckpointAdvance } from './workflow-tools.js';

const NEXT_SCREEN = '下一屏';
const LEAVE = '划走';
const buttonLines = (text: string) => text.trim().split(/[\r\n]+/u).map(line => line.trim()).filter(Boolean);
const isButton = (line: string) => /^(?:下一屏|划走)[。！!.]?$/u.test(line);
// Some readers add a thought before pressing the button. Require a separate,
// unambiguous final command. Never read a quoted word or a question as a tap.
function readerChoice(text: string) {
  // A model can script a sequence of future taps, one per line. Only the
  // first applies to the visible page. Never advance after an exit.
  const lines = buttonLines(text);
  if (lines.length > 1 && lines.every(isButton)) {
    if (lines.every(line => line.startsWith(LEAVE))) return LEAVE;
    return lines.slice(0, -1).every(line => line.startsWith(NEXT_SCREEN)) ? NEXT_SCREEN : undefined;
  }
  const match = /(?:^|[。！!\r\n])\s*(下一屏|划走)[。！!.]?$/u.exec(text.trim());
  if (!match || /下一屏|划走/u.test(text.trim().slice(0, match.index))) return;
  return match[1];
}
const ACTIONS = ['发原文', '只说给人听', '收藏', '没动作', '没想好'] as const;
const IN_CONVERSATION = ['给看原文', '自己讲就够', '不想聊', '说不准'] as const;
const REACTION = [
  '就刚才看到的，留一句脑子里还挂着的话。没感觉也行。不编经历、熟人或打断你的事。',
  '另起两行记下选择，只模拟，不实际操作。',
  `此刻：${ACTIONS.join('、')}。只选现在真想做的事，可用顿号隔开。`,
  `聊起时：假如刚好聊到这件事，你会怎么做？只选一项（${IN_CONVERSATION.join('、')}）。`,
  '两行都保留行首和冒号，后面只填所选项。聊到才给人看，不算此刻就发。',
].join('\n');
const LAST_SCREEN = `这屏有文章的结尾。第一行按实际写“读完”或“中途停下”，扫过结尾也可以停。\n${REACTION}`;
const MAX_SCREENS = 4;

// Keep the opening small even on long manuscripts. Prefer whole paragraphs,
// then sentences. The last screens share the remainder within the request cap.
function readingScreens(article: string): string[] {
  const screens: string[] = [];
  let rest = article;
  while (screens.length < MAX_SCREENS - 1 && rest.length > 460) {
    const target = screens.length === 0 ? 400 : Math.max(400, Math.ceil(rest.length / (MAX_SCREENS - screens.length)));
    const window = rest.slice(0, target + 40);
    const paragraph = [...window.matchAll(/\r?\n[ \t]*\r?\n/gu)].findLast(match =>
      !/(?:^|\n) {0,3}#{1,6}\s[^\n]*$/u.test(window.slice(0, match.index)));
    const sentence = [...window.matchAll(/[。！？][”’」』]?/gu)].at(-1);
    const end = [paragraph, sentence].find(match => match && match.index >= target * 0.65);
    let cut = end ? end.index + end[0].length : target;
    if (/[\uD800-\uDBFF]/u.test(rest[cut - 1]!)) cut++;
    screens.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  return [...screens, rest];
}

export interface ReaderObservation {
  id: string;
  screen: number;
  status: '读完' | '划走' | '中途停下' | null;
  actions: readonly string[];
  conversation: string | null;
}

// Never infer a negative vote from an incomplete response. Report ranges
// across comparable rounds only, excluding rounds with missing choices.
export function retestSummary(rounds: readonly (readonly ReaderObservation[])[]) {
  const complete = rounds.filter(round => round.length === DEFAULT_READER_GROUP.readers.length &&
    round.every(item => item.status && item.actions.length && item.conversation));
  const excluded = rounds.length - complete.length;
  const counts = (predicate: (item: ReaderObservation) => boolean) => complete.map(r => r.filter(predicate).length);
  const range = (values: number[]) => {
    const min = Math.min(...values), max = Math.max(...values);
    return min === max ? String(min) : min + '～' + max;
  };
  const lines = [];
  if (complete.length > 1) {
    lines.push('同稿同条件 ' + complete.length + ' 轮，每轮读完 ' + range(counts(q => q.status === '读完')) +
      ' 人，想马上发原文 ' + range(counts(q => q.actions.includes('发原文'))) +
      ' 人，聊到时愿给看原文 ' + range(counts(q => q.conversation === '给看原文')) + ' 人。');
  }
  if (excluded) lines.push(excluded + ' 轮选择不全，未计入比较。');
  return lines.join(' ');
}

function screenMessage(screen: string, last: boolean): string {
  const action = last ? LAST_SCREEN
    : `就停在手机的这一屏，你的手指接下来怎么动？还想细读或往下扫就只回“${NEXT_SCREEN}”，已经准备退出就只回“${LEAVE}”。只点一次，只回一行。只给自己的选择，不写姓名或其他人的回答。看到下一屏再决定下一步，不用解释，不编临时有事。`;
  return `${action}\n\n${screen}`;
}

// Only terminal controls count. Quoted words or a reader mentioning a friend
// in the middle of a reaction are not a decision to send the article.
export function readTrialResponse(text: string, lastScreen: boolean, closing: boolean) {
  // A reader may give both the exit command and their reaction at once.
  // Keep the thought without an extra turn or an inferred sharing decision.
  if (!lastScreen && !closing) {
    const exit = /^划走[。！!]\s*(\S.*)$/su.exec(text.trim());
    if (exit && !/下一屏|划走|读完|中途停下/u.test(exit[1]!)) {
      return { status: '划走' as const, actions: [], reaction: exit[1]! };
    }
  }
  const lines = text.trim().split(/\r\n|[\r\n]/u);
  const first = lines[0]?.trim().replace(/[。！!.]$/u, '');
  const status = closing ? '划走' : lastScreen && (first === '读完' || first === '中途停下') ? first : undefined;
  if (status && !closing) lines.shift();
  // A conditional answer may contain "原文" even when the reader would do
  // nothing now. Never fall back to parsing it as the immediate action.
  const answer = /^聊起时[：:]\s*(.*)$/u.exec(lines.at(-1)?.trim() ?? '');
  const conversation = IN_CONVERSATION.find(value => value === answer?.[1]);
  const current = lines.at(answer ? -2 : -1)?.trim() ?? '';
  const tagged = /^此刻[：:]\s*(.*)$/u.exec(current);
  const actions = new Set((tagged?.[1] ?? current).split('、').map(value => value.trim()));
  const known = ACTIONS.filter(action => actions.has(action));
  const conflicting = known.length > 1 && (actions.has('没动作') || actions.has('没想好') ||
    (actions.has('发原文') && actions.has('只说给人听')));
  const earlierControl = lines.slice(0, answer ? -2 : -1).some(line => /^(?:此刻|聊起时)[：:]/u.test(line.trim()));
  const validPair = !answer || (conversation && tagged);
  const confirmed = status && validPair && !earlierControl && !conflicting && actions.size === known.length ? known : [];
  if (confirmed.length) lines.splice(answer ? -2 : -1);
  return { status, actions: confirmed, reaction: lines.join('\n').trim(),
    ...(confirmed.length && conversation ? { conversation } : {}) } as const;
}

function endOfScreen(page: string) {
  const tail = page.trim().split(/\r?\n/u).at(-1)!;
  const chars = Array.from(tail);
  return chars.length > 36 ? `…${chars.slice(-35).join('')}` : tail;
}

function readingPosition(screens: readonly string[], turn: number, left: boolean): string {
  if (screens.length === 1) return '';
  if (turn === screens.length) return `滑到第 ${turn} 屏（末屏）\n\n`;
  const excerpt = endOfScreen(screens[turn - 1]!);
  const status = left ? `第 ${turn} 屏划走` : `展示到第 ${turn} 屏`;
  return `${status} · 这屏到「${excerpt}」\n\n`;
}

// Compatibility for existing fixture consumers; the core group is the sole prompt source.
export const SIMULATED_READERS = DEFAULT_READER_GROUP.readers.map((reader, index) => {
  const id = (['a', 'b', 'c'] as const)[index]!;
  const [, name = reader.name, occupation = ''] = /^(.*?)（(.*?)）$/u.exec(reader.name) ?? [];
  return { id, actor: `review_reader_${id}`, name, occupation,
    introduction: reader.prompt.replace(`\n${READER_INVITATION}`, '') };
});

export interface ParsedReaderReaction {
  readonly id: 'a' | 'b' | 'c';
  readonly ordinal: 1 | 2 | 3;
  readonly name: string;
  readonly block: string;
}

/** Parse combined review_reader markdown back into the three independent reader blocks. */
export function parseReaderReactions(rawReport: string): readonly ParsedReaderReaction[] {
  const normalized = rawReport.replace(/\r\n/gu, '\n').trim();
  if (!normalized) return [];
  const matches = [...normalized.matchAll(/^##\s+模拟读者\s+([ABC])\s*·\s*([^\n]+)$/gmu)];
  if (matches.length === 0) return [];
  const out: ParsedReaderReaction[] = [];
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i]!;
    const letter = (m[1] ?? '').toLowerCase() as 'a' | 'b' | 'c';
    const ordinal = (letter === 'a' ? 1 : letter === 'b' ? 2 : 3) as 1 | 2 | 3;
    const name = (m[2] ?? '').replace(/\s*·\s*反馈未完成$/u, '').trim();
    const start = m.index!;
    const end = i + 1 < matches.length ? matches[i + 1]!.index! : normalized.length;
    const block = normalized.slice(start, end).trim();
    if (block) out.push({ id: letter, ordinal, name, block });
  }
  return out;
}

// Only the application's final decision line counts. A quoted reaction,
// reaching the last screen or an incomplete panel cannot protect the lead.
export function allReadersFinished(report: string) {
  const reactions = parseReaderReactions(report);
  return reactions.length === SIMULATED_READERS.length &&
    SIMULATED_READERS.every(reader => reactions.some(r => r.id === reader.id &&
      /^读完(?: · |$)/u.test(r.block.split('\n').at(-1)!)));
}

export function allowsReaderCues(instruction: string) {
  return !/不要|不用|别|不改|不采纳|不参考|忽略|跳过|照旧|原样/u.test(instruction);
}

// Never let an unreadable optional trial stop an otherwise valid revision.
export function revisionReaderExits(input: {
  advance: ConfirmedCheckpointAdvance | null | undefined;
  receipt: string;
  runId: string;
  bodyVersionId: string;
  article: string;
  targets: readonly string[];
}) {
  const { advance, targets, article } = input;
  if (!targets.length || advance?.previousStage !== 'review_reader' || advance.intent !== 'approve_checkpoint' ||
    !allowsReaderCues(advance.instruction)) return [];
  let review: { bodyVersionId?: unknown; runId?: unknown; content?: unknown } | null;
  try { review = JSON.parse(input.receipt); } catch { return []; }
  if (review?.bodyVersionId !== input.bodyVersionId || review.runId !== input.runId || typeof review.content !== 'string') return [];
  return readerExitScreens(article, review.content, articleParagraphs(article).filter(p => targets.includes(p.id)));
}

// A revision may have shifted paragraph numbers. Carry only unambiguous,
// unchanged prose into an already authorised full pass, never a reader's words.
export function retainedReaderExits(trial: Omit<Parameters<typeof revisionReaderExits>[0], 'targets'>, revised: string) {
  const before = articleParagraphs(trial.article);
  const after = articleParagraphs(revised);
  const unique = (paragraphs: typeof before) => {
    const ids = new Map<string, string>();
    for (const p of paragraphs) {
      ids.set(p.text, ids.has(p.text) || p.title || p.protected || p.listItem ? '' : p.id);
    }
    return ids;
  };
  const oldIds = unique(before), newIds = unique(after);
  const retained = new Map<string, string>();
  for (const [text, oldId] of oldIds) {
    const newId = newIds.get(text);
    if (oldId && newId) retained.set(oldId, newId);
  }
  return revisionReaderExits({ ...trial, targets: [...retained.keys()] })
    .map(row => ({ ...row, overlap: row.overlap.map(id => retained.get(id)!) }));
}

// Only use positions emitted by readingPosition for this exact rendering.
// Neither the reader's words nor the last visible sentence identify a cause.
export function readerExitScreens(article: string, report: string,
  targets: readonly { id: string; start: number; end: number }[]) {
  const screens = readingScreens(article);
  const blocks = parseReaderReactions(report);
  let offset = 0;
  return screens.slice(0, -1).flatMap((page, i) => {
    const start = offset;
    offset += page.length;
    const marker = readingPosition(screens, i + 1, true);
    const exits = blocks.filter(({ block, id }) =>
      blocks.filter(other => other.id === id).length === 1 &&
      block.slice(block.indexOf('\n')).trimStart().startsWith(marker + '> ')).length;
    if (!exits) return [];
    const overlap = targets.filter(p => p.start < offset && p.end > start).map(p => p.id);
    return overlap.length ? [{ screen: i + 1, exits, overlap }] : [];
  });
}

/** Reuse only explicit exits matching this rendering. The next sentence
 * locates the transition for the writer, never for the trial reader. */
export function readerExitTransitions(article: string, report: string, paragraphs?: ReturnType<typeof articleParagraphs>) {
  const prose = paragraphs?.filter(p => !p.title && !p.protected) ?? [];
  const pages = readingScreens(article);
  const matches = readerExitScreens(article, report, [{ id: 'body', start: 0, end: article.length }]);
  return matches.map(({ screen, exits }) => {
    const visibleThrough = endOfScreen(pages[screen - 1]!);
    const following = pages[screen]!.trimStart();
    // A page can start with a heading. Show the writer what readers
    // missed under it, without changing the screens shown in the trial.
    const heading = /^#{1,6}[ \t]+[^\r\n]+\r?\n\s*/u.exec(following)?.[0];
    const next = following.slice(heading?.length ?? 0).split(/(?<=[。！？])|\r?\n/u)[0]!;
    const boundary = pages.slice(0, screen).join('').length;
    const pageStart = boundary - pages[screen - 1]!.length;
    const lastSeen = prose.findLast(p => p.start < boundary && p.end > pageStart)?.id;
    const nextParagraph = prose.find(p => p.end > boundary && p.start < boundary + pages[screen]!.length)?.id;
    return { screen, exits, visibleThrough, ...(lastSeen && nextParagraph ? { lastSeen, nextParagraph } : {}),
      ...(heading ? { nextHeading: heading.trim() } : {}),
      nextStartsWith: next || following.split(/\r?\n/u)[0]! };
  });
}

function stripQuoted(text: string): string {
  return text.replace(/“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"/gu, '').trim();
}

function mentionedReaderIds(clause: string, reactions: readonly ParsedReaderReaction[]): Set<'a' | 'b' | 'c'> {
  const hits = new Set<'a' | 'b' | 'c'>();
  // Count people, not numbered examples, details or sentences in the article.
  clause = clause.replace(/第\s*[一二两三123]\s*(?:个|位|名)(?!(?:人|读者|试读|的?(?:意[见思]|建议|反馈|说|提|反应|看法)|和|与|先|[、，,]|$))/gu, '');
  if (/读者|试读|意见|建议|反馈|说的|采纳|采用|(?:按|听|参考|忽略|排除)\s*[abc]/iu.test(clause)) {
    for (const m of clause.matchAll(/(?<![a-z0-9])([abc])(?![a-z0-9])/giu)) hits.add(m[1]!.toLowerCase() as 'a' | 'b' | 'c');
  }
  if (/(?:第\s*[一1](?:\s*[位个名]|[、,，和与]\s*[二三23])|(?:模拟)?读者\s*[A1](?![a-z0-9])|(?:最|头)一[位个](?:读者)?)/iu.test(clause)) hits.add('a');
  if (/(?:第\s*[二两2](?:\s*[位个名]|[、,，和与]\s*[一三13])|第\s*[一1]\s*[、,，和与]\s*[二2]\s*[位个名]|(?:模拟)?读者\s*[B2](?![a-z0-9]))/iu.test(clause)) hits.add('b');
  if (/(?:第\s*[三3]\s*[位个名]|第\s*[一二12]\s*[、,，和与]\s*[三3]\s*[位个名]|(?:模拟)?读者\s*[C3](?![a-z0-9])|最后一[位个](?:读者)?)/iu.test(clause)) hits.add('c');
  for (const r of reactions) {
    const shortName = r.name.split(/[（(]/u, 1)[0]!.trim();
    if (shortName.length >= 2 && clause.includes(shortName)) hits.add(r.id);
  }
  return hits;
}

/** Extract a temporary reading situation from a retest instruction; returns undefined for plain retest commands. */
export function extractReaderRetestContext(instruction: string | null | undefined): string | undefined {
  const text = instruction?.trim();
  if (!text) return undefined;
  // Routing requests (including a request for a particular verdict) aren't
  // a situation in which the reader is using their phone.
  const scenario = text.split(/[，,。！!？?；;\n]+/u).map(part => part.trim()).filter(part => {
    if (!part) return false;
    const residual = part
      .replace(/(?:不|不要|别|无需)(?:再)?(?:改动|修改|重写|改|重跑)(?:稿件|稿|正文|写作|事实核查|核查)?/gu, '')
      .replace(/(?:三个人|三位|三名|三个)?(?:模拟)?读者(?:三人组)?|三人组|三个人|三位|三个/gu, '')
      .replace(/重新|重测|试读|重读|反馈|评价|反应|阅读|读完|读|一遍|一次|一下|看看|再看|重跑/gu, '')
      .replace(/当前|现在|这版|最新版?|最终|选定|已选|完整|成稿|定稿|正文|文章|稿件|初稿|草稿|主标题|标题|配文|分发文案/gu, '')
      .replace(/[（(](?:含|包含)?[和与及、\s]*[）)]|^只看$/gu, '')
      .replace(/请|麻烦|帮我|帮忙|给我|独立|分别|只需|按照|根据|针对|基于|各自|各|再|让|用|按|就|只|仅|的|和|与|及|并|、|\s/gu, '');
    return !!residual && !/^(?:只|仅|请)?(?:告诉我|给我|看看|看下|看一看).*(?:反馈|读完|愿意转发|愿意分享|读到哪|在哪.*划走)/u.test(part);
  });
  return scenario.join('，') || undefined;
}

/**
 * Filter persisted reader reactions strictly to the subset authorized by the author's
 * instruction. Returns undefined when the author rejects all reader feedback or issues
 * an independent edit request that does not ask to adopt reader reactions.
 */
export function selectAuthorizedReaderFeedback(instruction: string, rawReport: string): string | undefined {
  const reactions = parseReaderReactions(rawReport);
  if (reactions.length === 0) return undefined;
  const text = stripQuoted(instruction);
  if (!text) return undefined;

  // Explicit rejection of all reader feedback
  if (/(?:^|[，,。；;])\s*(?:这次|这轮)?(?:三[个位名]?|全部|所有)?(?:读者|试读)?(?:的)?(?:意见|反馈|建议)?(?:全都?|都)(?:不用管|别管|不管|不要管|不采纳|不采用|忽略|跳过|不用)/u.test(text)) {
    return undefined;
  }

  const clauses = text.split(/[，,。！!；;\n]+/u).map(c => c.trim()).filter(Boolean);
  const included = new Set<'a' | 'b' | 'c'>();
  const excluded = new Set<'a' | 'b' | 'c'>();
  let exclusiveInclude = false;

  const isExclusionClause = (clause: string) =>
    /(?:排除|忽略|不用管|别管|不管|不要管|一概别管|(?:不要?|别)(?:采纳|采用|参考)|不用|别按|不要按|别听|不用听|去掉|撇开|跳过|放一?放|放在一?边|搁置|暂缓|先不考虑|(?:意见|建议|反馈)(?:先|暂时)?不要$)/u.test(clause);
  const isOnlyQualifier = (clause: string) =>
    /(?:^|[^不])(?:只|仅)(?:采用|采纳|按|照|听|保留|参考|用|管)/u.test(clause);

  for (const clause of clauses) {
    if (/(?:其他|其余|另外)(?:两[个位名]|几位|几人|人|的)?(?:意见|反馈|建议)?(?:一概|全都?|都)?(?:不用管|别管|不管|不要管|忽略|排除|不采纳|不采用)/u.test(clause)) {
      exclusiveInclude = true;
      continue;
    }
    const hits = mentionedReaderIds(clause, reactions);
    if (hits.size === 0) {
      if (isExclusionClause(clause) && /(?:试读|读者)(?:们)?(?:的)?(?:意见|反馈|建议|反应)/u.test(clause)) return undefined;
      continue;
    }
    if (isExclusionClause(clause) && !isOnlyQualifier(clause)) {
      for (const id of hits) excluded.add(id);
    } else {
      for (const id of hits) included.add(id);
      if (isOnlyQualifier(clause)) exclusiveInclude = true;
    }
  }

  if (included.size > 0) {
    const selected = reactions.filter(r => included.has(r.id) && !excluded.has(r.id));
    return selected.length > 0 ? selected.map(r => r.block).join('\n\n') : undefined;
  }
  if (excluded.size > 0) {
    const selected = reactions.filter(r => !excluded.has(r.id));
    return selected.length > 0 ? selected.map(r => r.block).join('\n\n') : undefined;
  }
  if (exclusiveInclude) return undefined;

  // A target audience is not permission to copy a trial report into a revision.
  const refersToReaders = /(?:按|参考|综合|采纳|结合|听|照着?|根据|吸收|采用)(?:照|一下|刚才|上面|上述|这轮|本轮|这批|全部|所有|他们|大家|这|的|三[个位名])*(?:试读|读者(?:的|们|说|提|给|意见|反馈|建议)|意见|反馈|建议)/u.test(text)
    || /(?:试读|读者)(?:们)?(?:提出|给出)?的?(?:意见|反馈|建议|反应).{0,8}(?:采纳|采用|参考|综合|修改|改一下|处理)|(?:按|听|照)他们(?:说|提|的)/u.test(text);
  return refersToReaders ? reactions.map(r => r.block).join('\n\n') : undefined;
}

export function createReaderTextTasks(input: {
  article: string;
  title?: string;
  distributionCopy?: string;
  standalone?: boolean;
  observe?: (rows: ReaderObservation[]) => void;
  readerGroup?: ReaderGroup | undefined;
  /** Temporary reading situation bound to this single retest only; never saved to global reader profiles. */
  readingContext?: string | undefined;
}): NonNullable<AgentRequestPolicy['parallelTextTasks']> {
  // A confirmed publication title replaces the leading working heading for trial reading.
  const body = input.title ? input.article.replace(/^ {0,3}#[\t ]+[^\r\n]*(?:\r?\n|$)/u, '').trimStart() : input.article;
  const article = [input.title ? `# ${input.title}` : '', input.distributionCopy, body].filter(Boolean).join('\n\n');
  const screens = readingScreens(article);
  const paged = screens.length > 1;
  const independent = input.standalone === true;
  const group = input.readerGroup ?? DEFAULT_READER_GROUP;
  const scenario = input.readingContext?.trim();
  const scenarioPrefix = scenario
    ? `【本轮阅读情境（仅本次试读临时生效，请保持你原本的读者身份与真实直觉，不要迎合作者）】${scenario}\n\n`
    : '';
  const readers = group.readers.map((reader, index) => {
    const id = ['a', 'b', 'c'][index]!;
    return { ...reader, id, actor: `review_reader_${id}` };
  });
  return {
    timeoutMs: 90000,
    maxOutputTokens: 2048,
    ...(paged ? { followUpChoice: readerChoice, followUp: {
      reply: NEXT_SCREEN,
      userMessages: screens.slice(1).map((screen, i) => screenMessage(screen, i === screens.length - 2)),
      close: { reply: LEAVE, userMessage: REACTION },
    } } : {}),
    tasks: readers.map((reader, index) => ({
      id: reader.id,
      actor: reader.actor,
      promptUses: [{ roleId: `reader.${index}`, group: '读者三人组', useName: `读者 ${reader.id.toUpperCase()} · ${reader.name}`,
        setName: group.name, start: 0, end: reader.prompt.length }],
      messages: [
        // A custom short-form reader may supply their own response format.
        { role: 'system', content: !paged && reader.prompt.endsWith(READER_INVITATION)
          ? `${reader.prompt}\n${LAST_SCREEN}` : reader.prompt },
        { role: 'user', content: `${scenarioPrefix}${paged ? screenMessage(screens[0]!, false) : article}` },
      ],
    })),
    // A list of named votes is neither one reader's tap nor a reaction.
    validate: text => !!text.trim() && (!paged || !buttonLines(text).every(line =>
      isButton(line.replace(/^[^：:。！？]+[：:]\s*/u, '')))),
    combine: results => {
      const observations: ReaderObservation[] = [];
      const reports = readers.map(reader => {
        const heading = `## 模拟读者 ${reader.id.toUpperCase()} · ${reader.name}`;
        const result = results.find(item => item.id === reader.id);
        if (result?.ok) {
          const turn = result.turn ?? 1;
          const closing = result.closing === true;
          // Accept a sentence-ending period only on an explicitly tagged
          // decision. Prose and untagged reader reactions stay untouched.
          const answer = independent ? result.text.replace(/^((?:此刻|聊起时)[：:][^\r\n]*)[。.]([ \t]*)$/gmu, '$1$2') : result.text;
          const { status, actions, reaction, conversation } = readTrialResponse(answer, turn === screens.length, closing);
          observations.push({ id: reader.id, screen: turn, status: status ?? null, actions, conversation: conversation ?? null });
          const quote = reaction ? reaction.split('\n').map(line => `> ${line}`).join('\n') : '';
          const decisions = [!status && (paged || reader.prompt.endsWith(READER_INVITATION)) ? '阅读选择不明' : '',
            status && status !== '划走' ? status : '',
            actions.length ? `模拟意愿 · ${conversation ? '此刻 ' : ''}${actions.join('、')}` : '',
            conversation ? `聊起时 · ${conversation}` : ''].filter(Boolean);
          const position = readingPosition(screens, turn, status === '划走').trimEnd();
          return [heading, position, quote, decisions.join(' · ')].filter(Boolean).join('\n\n');
        }
        const serviceReasons: Readonly<Record<string, string>> = {
          AUTH_FAILED: '模型服务拒绝了访问，请在模型设置验证试读所用的连接。',
          QUOTA_EXCEEDED: '试读所用的模型服务额度不足，请检查服务账户。',
          RATE_LIMITED: '试读所用的模型服务请求过多，可稍后重试。',
          NETWORK_ERROR: '试读时与模型服务的连接中断，可在运行记录验证试读所用的连接。',
          PROVIDER_UNAVAILABLE: '试读所用的模型服务暂时不可用，可稍后重试。',
        };
        const reason = result?.code === 'TIMEOUT' || result?.code === 'PARALLEL_TASK_TIMEOUT'
          ? '这位读者等待较久，暂时没能完成反馈。'
          : result?.code === 'PARALLEL_TEXT_INVALID' ? '这位读者的反馈暂时无法使用。'
          : (result?.code && serviceReasons[result.code]) || '这位读者暂时没能完成反馈。';
        return `${heading} · 反馈未完成\n\n${reason}`;
      });
      if (independent) input.observe?.(observations);
      return [...(independent ? ['# 读者试读'] : []), ...reports].join('\n\n');
    },
  };
}
