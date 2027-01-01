export type LedgerEntry = {
  ledgerId: string;
  claim_text: string;
  source_quote: string;
  use_boundary: string;
  url: string;
  titleZh?: string;
};

export function matchesLedgerEntry(actual: Partial<LedgerEntry>, original: LedgerEntry | undefined): boolean {
  return !!original && actual.ledgerId === original.ledgerId && actual.claim_text === original.claim_text &&
    actual.source_quote === original.source_quote && actual.use_boundary === original.use_boundary && actual.url === original.url;
}

const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
const string = (value: unknown) => typeof value === 'string' ? value : '';
const evidenceId = /^E\d{3,}$/u;

export function ledgerEntries(content: string, includeTranslatedTitles = false): LedgerEntry[] {
  let value: Record<string, unknown> | null;
  try { value = record(JSON.parse(content)); } catch { return []; }
  if (!Array.isArray(value?.claims)) return [];
  const urls = new Map<string, string>();
  for (const item of Array.isArray(value.sources) ? value.sources : []) {
    const source = record(item);
    if (typeof source?.source_id === 'string') urls.set(source.source_id, string(source.source_url));
  }
  const rows = new Map<string, LedgerEntry>();
  const seen = new Set<string>();
  for (const item of value.claims) {
    const claim = record(item);
    if (!claim) continue;
    const { evidence_id, evidenceId: alias, claim_text, source_quote, use_boundary } = claim;
    for (const id of new Set([evidence_id, alias])) {
      if (typeof id !== 'string' || !evidenceId.test(id)) continue;
      const duplicate = seen.has(id);
      seen.add(id);
      if (duplicate || evidence_id !== undefined && alias !== undefined && evidence_id !== alias) {
        rows.delete(id);
        continue;
      }
      if ((!string(claim_text).trim() && !string(source_quote).trim()) || claim.verification_status === 'illustrative') continue;
      rows.set(id, { ledgerId: id, claim_text: string(claim_text), source_quote: string(source_quote),
        ...(includeTranslatedTitles && string(claim.titleZh).trim() ? { titleZh: string(claim.titleZh).trim() } : {}),
        use_boundary: string(use_boundary), url: string(claim.source_url ?? urls.get(string(claim.source_id))) });
    }
  }
  return [...rows.values()];
}

export function ledgerIndex(entries: readonly LedgerEntry[]): Array<{ ledgerId: string; claim_text: string }> {
  const rows = [];
  let characters = 0;
  for (const { ledgerId, claim_text, source_quote } of entries) {
    const summary = (claim_text.trim() ? claim_text : source_quote).replace(/\s+/gu, ' ').trim();
    const head = summary.length > 140 ? summary.slice(0, 139) + '…' : summary;
    const row = { ledgerId, claim_text: head };
    characters += JSON.stringify(row).length + 1;
    if (characters > 2_400) break;
    rows.push(row);
  }
  return rows;
}

// Keep offsets in the original passage while normalizing common typography.
const typography = (text: string) => text.replace(/[！-～　]/gu, c => c.normalize('NFKC'))
  .replace(/[‐‑‒–—−]/gu, '-')
  .replace(/[“”「」『』«»]/gu, '"')
  .replace(/[‘’]/gu, "'");
const normalized = (text: string) => typography(text).replace(/[A-Z]/gu, c => c.toLowerCase());
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
const chineseDigits = '零一二三四五六七八九';
const chineseScales: Readonly<Record<string, number>> = { 十: 10, 百: 100, 千: 1000 };
const chineseNumber = '[零〇一二两三四五六七八九十百千万]+';
const arabicNumber = '(?:[0-9]{1,3}(?:,[0-9]{3})+|[0-9]+)(?:\\.[0-9]+)?万?';
const numberText = `(?:${arabicNumber}|${chineseNumber})`;

function numericValue(text: string): number {
  if (text.includes('万')) {
    const [tenThousands, remainder] = text.split('万');
    return numericValue(tenThousands || '一') * 10_000 + numericValue(remainder ?? '');
  }
  if (/^[0-9]/u.test(text)) return Number(text.replace(/,/gu, ''));
  const digits = text.replace(/两/gu, '二').replace(/〇/gu, '零');
  if (!/[十百千]/u.test(digits)) return Number(Array.from(digits, c => chineseDigits.indexOf(c)).join(''));
  let total = 0;
  let digit: number | null = null;
  for (const c of digits) {
    const scale = chineseScales[c];
    if (scale) {
      total += (digit ?? 1) * scale;
      digit = null;
    } else digit = chineseDigits.indexOf(c);
  }
  return total + (digit ?? 0);
}

const monthNames = 'january february march april may june july august september october november december'.split(' ');
const months = monthNames.map(month => `${month}(?:\\.)?|${month.slice(0, 3)}(?:\\.)?`).join('|');
const chineseDate = new RegExp(`(?<![\\d.])(?:([0-9]{4})年\\s*)?(${numberText})月\\s*(${numberText})[日号]`, 'gu');
const isoDate = /(?<![\d.])([0-9]{4})[-/]([0-9]{1,2})[-/]([0-9]{1,2})(?![\d.])/gu;
const englishDate = new RegExp(`\\b(${months})\\s+([0-9]{1,2})(?:st|nd|rd|th)?(?:,?\\s+([0-9]{4}))?\\b`, 'gu');
const percent = new RegExp(`(?<![0-9a-z.第负−])(?:百分之\\s*(${numberText})|(${numberText})\\s*(?:%|percent\\b)|(一半|half\\b))`, 'gu');
const prefixedMoney = new RegExp(`(?<![a-z])(?:us\\s*)?\\$\\s*(${numberText})([km])?(?![0-9a-z.])`, 'gu');
const units = {
  '美元': 'USD', 'usd': 'USD', 'us dollars': 'USD', 'us dollar': 'USD',
  '元人民币': 'CNY', '人民币': 'CNY', '元': 'CNY', 'cny': 'CNY',
  '欧元': 'EUR', '英镑': 'GBP', '美分': 'USC',
  '个人': 'people', '人': 'people', '名': 'people', '位': 'people',
  '个月': 'months', 'months': 'months', 'month': 'months',
  '年': 'years', 'years': 'years', 'year': 'years', '天': 'days', 'days': 'days', 'day': 'days',
  '周': 'weeks', '星期': 'weeks', '个星期': 'weeks', 'weeks': 'weeks', 'week': 'weeks',
  '分钟': 'minutes', 'minutes': 'minutes', 'minute': 'minutes',
  '小时': 'hours', '个小时': 'hours', '小时内': 'hours', 'hours': 'hours', 'hour': 'hours',
  '公斤': 'kg', '千克': 'kg', 'kg': 'kg', '克': 'g', 'g': 'g',
  '米': 'm', 'km': 'km', '公里': 'km', '厘米': 'cm', 'cm': 'cm',
  '个': 'count', '组': 'groups', '份': 'documents', '条': 'items', '项': 'items', '次': 'times', '倍': 'ratio',
} as const;
const quantifier = new RegExp(`(?<![0-9a-z.第负−])(${numberText})\\s*(${Object.keys(units).sort((a, b) => b.length - a.length).join('|')})(?![a-z0-9])`, 'gu');
type Signal = { key: string; start: number; text: string; context: string; year?: string };

function sentenceContext(text: string, start: number, end: number): string {
  const sentenceBoundary = /[。；！？\n!?;]|\.(?![0-9])/u;
  const left = text.slice(Math.max(0, start - 36), start).split(sentenceBoundary).at(-1) ?? '';
  const right = text.slice(end, end + 36).split(sentenceBoundary)[0] ?? '';
  return left + text.slice(start, end) + right;
}

function quantities(text: string): Signal[] {
  const source = normalized(text);
  const signals: Signal[] = [];
  const add = (key: string, match: RegExpMatchArray, year?: string) => {
    const start = match.index!;
    if (signals.some(s => start < s.start + s.text.length && s.start < start + match[0].length)) return;
    const end = start + match[0].length;
    const preceding = source.slice(0, start);
    if (/(?:^|[^%\d])[-负]$/u.test(preceding)) return;
    signals.push({ key, start, text: text.slice(start, end),
      context: sentenceContext(source, start, end), ...(year ? { year } : {}) });
  };
  for (const m of source.matchAll(chineseDate)) add(`date:${numericValue(m[2]!)}:${numericValue(m[3]!)}`, m, m[1]);
  for (const m of source.matchAll(isoDate)) add(`date:${Number(m[2])}:${Number(m[3])}`, m, m[1]);
  for (const m of source.matchAll(englishDate)) {
    const month = monthNames.findIndex(name => name.slice(0, 3) === m[1]!.slice(0, 3)) + 1;
    add(`date:${month}:${Number(m[2])}`, m, m[3]);
  }
  for (const m of source.matchAll(percent)) add(`percent:${m[3] ? 50 : numericValue(m[1] ?? m[2]!)}`, m);
  for (const m of source.matchAll(prefixedMoney)) {
    const scale = m[2] === 'k' ? 1000 : m[2] === 'm' ? 1_000_000 : 1;
    add(`USD:${numericValue(m[1]!) * scale}`, m);
  }
  // A labelled study sample routes the claim to comparison. It does not prove who participated or what was found.
  for (const m of source.matchAll(/(?:\b(?:experiment|survey|study|sample|trial)|实验|调查|样本)\s*\(\s*n\s*=\s*([0-9]+)\s*\)/gu)) {
    add(`people:${Number(m[1])}`, m);
  }
  for (const m of source.matchAll(quantifier)) add(`${units[m[2] as keyof typeof units]}:${numericValue(m[1]!)}`, m);
  // Keep an approximate duration distinct from a specific measurement.
  for (const m of source.matchAll(/(?:数|几)(?:个)?(分钟|小时|星期|周|天|月|年)/gu)) {
    const unit = m[1] === '月' ? 'months' : units[m[1] as keyof typeof units];
    add(`approx:${unit}`, m);
  }
  return signals;
}

const generic = new Set(`ai llm gpt chatgpt tool tools judge researchers researcher lawyers lawyer
  statistic statistics report survey study source results workers people employees user users work used use
  using from that with said says their there this they of for and case cases over about more than same
  法官 律师 研究者 研究员 研究 调查 报告 媒体 法庭 法院 文章 文中 说法 原话 使用 用了 工作 员工 人员 工作者
  企业 公司 使用者 用户 数据 统计 分母 来源 结果 超过 事实 有关 他们 认为 自己 一个 个人 工作中
  同一 阶段 数字 数值 个月 美元 判决 实验室 研究所 研究院 大学`.split(/\s+/u));
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
function contextWords(text: string): Set<string> {
  return new Set(Array.from(segmenter.segment(normalized(text)), s => s.segment)
    .filter(word => /\p{Script=Han}{2}|[a-z]{4}/u.test(word) && !generic.has(word)));
}
export function sharesFactContext(left: string, right: string, minimum = 1): boolean {
  const terms = contextWords(right);
  return [...contextWords(left)].filter(word => terms.has(word)).length >= minimum;
}

// Article locators refer to sentences, not individual facts. Compare normalized
// values so that different spellings of the same date do not create two checks.
export function factValues(text: string) {
  return quantities(text).filter(s => /\d/u.test(s.text) || /^(?:date|percent|[A-Z]{3}):/u.test(s.key))
    .map(s => s.key + (s.year ? ':' + s.year : ''));
}

// An invitation followed by a response does not establish that the
// responder placed the call. Only flag a specific incoming communication
// when the cited account describes the request and no incoming contact.
export function unsupportedIncomingContact(claim: string, evidence: string) {
  const match = /(?:接到|收到|等来|等到)(?:了)?([^，。！？、；：\n]+?)的(电话|来电|短信|邮件|消息|微信)/u.exec(claim);
  if (!match || /(?:没|未|不|能否|是否|能不能|有没有|会不会|如果|假如)[^，。！？；]*$/u.test(claim.slice(0, match.index))) return false;
  const channel = match[2]!;
  return responseWithoutIncomingContact(evidence, channel);
}

export function responseWithoutIncomingContact(evidence: string, channel: string) {
  const phone = channel === '电话' || channel === '来电';
  const request = phone ? /打(?:了)?(?:一)?(?:个|通)?电话/u : /发(?:了)?(?:一)?(?:个|条|封)?(?:短信|邮件|消息|微信)/u;
  const incoming = phone ? /来电|回电|打来|打过来|打上门|回拨|打给|给[^，。！？；]*打|接到|接听|接起|收到|等来|等到/u
    : /发来|寄来|发给|收到|接到|回复|回信|等来|等到/u;
  if (!phone && !evidence.includes(channel)) return false;
  const clauses = evidence.split(/[。！？；\n]/u);
  return clauses.some(line => request.test(line) && /(?:就|便|随即|马上|立刻|很快)(?:能|会|有人|有专人)?(?:来|到|上门|赶|处理|出发|接走|送来)/u.test(line)) &&
    !clauses.some(line => (phone ? /电话|来电|回电|回拨/u.test(line) : line.includes(channel)) && incoming.test(line));
}

/** Find competing dates only for the same action in the supplied originals.
 * An unrelated date in the same report (including the publication date) is
 * never enough. A match is a reason to compare, not proof of either date. */
export function conflictingLedgerDates(article: string, claim: string, rows: readonly LedgerEntry[]) {
  if (rows.length < 2) return;
  const dates = (text: string) => quantities(text).filter(s => s.key.startsWith('date:'));
  const focus = dates(claim);
  if (!focus.length) return;
  const clause = /[。！？；，、,;!?\n]/u;
  function sides(text: string, date: Signal) {
    const before = text.slice(Math.max(0, date.start - 18), date.start).split(clause).at(-1)!;
    const after = text.slice(date.start + date.text.length, date.start + date.text.length + 18).split(clause)[0]!;
    return { before, after };
  }
  for (const target of dates(article)) {
    if (!focus.some(date => equivalent(target, date))) continue;
    const { before, after } = sides(article, target);
    if (!after || /^(?:的)?(?:报道|消息|电|发布|公布)/u.test(after)) continue;
    // The same action and object may belong to different people. Require
    // a shared lead outside the verb, or a nearby, explicit antecedent.
    // Leave ambiguous wording to the verifier instead of forcing a conflict.
    const lead = before.slice(0, -3).split(/[\d\s]|早在|原本|已经|计划|将于/u)[0]!;
    if (lead.length < 2) continue;
    const mentionsSubject = (source: string, date: Signal) => {
      const { before: prefix } = sides(source, date);
      if (/^(?:他|她|它|该)/u.test(prefix)) return source.slice(Math.max(0, date.start - 80), date.start).includes(lead);
      const at = prefix.lastIndexOf(lead);
      return at >= 0 && !prefix.slice(at + lead.length).startsWith('的');
    };
    const accounts = rows.flatMap(row => {
      const matches = dates(row.source_quote).filter(date => {
        if (target.year && date.year && date.year !== target.year) return false;
        const other = sides(row.source_quote, date);
        if (!sharesFactContext(after, other.after)) return false;
        return equivalent(target, date) || (before.length >= 3 && other.before.endsWith(before.slice(-3))) ||
          (after.length >= 4 && other.after.startsWith(after.slice(0, 4)) && sharesFactContext(before, other.before));
      });
      // Multiple dates for this action in a single account need human context.
      if (new Set(matches.map(date => date.key)).size !== 1) return [];
      const date = matches.find(item => mentionsSubject(row.source_quote, item));
      return date ? [{ row, date }] : [];
    });
    const same = accounts.find(a => equivalent(target, a.date));
    const different = accounts.find(a => !equivalent(target, a.date) &&
      (!same?.date.year || !a.date.year || a.date.year === same.date.year));
    if (same && different) return [same, different];
  }
}

export const populationFilter = /(?:上报|报送|申报|登记|注册|备案|入库|录入|收录|受访|接受采访|接受调查|参与调查|参加调查|抽查|抽检|抽样|入选|纳入统计|纳入调查)/u;

// One measured population, not a claim about everyone. Match only a
// qualifier attached to the subject, not a stray verb earlier in the story.
export function measuredPopulation(line: string) {
  for (const limit of line.matchAll(new RegExp(populationFilter, 'gu'))) {
    const tail = line.slice(limit.index + limit[0].length);
    const population = /^((?:过|在册|在内)?的(?:所有|全部|每一)?(\p{Script=Han}+?))[，,]?(?:都|均|全部|一律)/u.exec(tail);
    if (!population) continue;
    // Preserve the original modifier. An observation period is not
    // necessarily the period in which someone registered.
    const end = limit.index + limit[0].length + population[1]!.length;
    const wording = line.slice(0, end).split(/[；;：:\n]/u).at(-1)!.trim();
    return { filter: limit[0], subject: population[2]!, predicate: tail.slice(population[0].length), wording };
  }
}

// Use only sentences already visible to this role. Never infer a time
// period from a neighbouring event or turn a cue into a finding.
export function observationLimits(texts: readonly string[]) {
  const cues = new Set<string>();
  for (const text of texts) {
    if (!populationFilter.test(text)) continue;
    for (const { segment } of articleSentences(text)) {
      const match = measuredPopulation(segment);
      if (!match) continue;
      cues.add(match.wording);
    }
  }
  return [...cues];
}

export function listFactDurations(text: string) {
  return quantities(text).filter(({ key }) => /^(?:approx:|(?:minutes|hours|days|weeks|months|years):)/u.test(key))
    .sort((left, right) => left.start - right.start);
}

function equivalent(left: Signal, right: Signal): boolean {
  if (left.key !== right.key || left.year && right.year && left.year !== right.year) return false;
  if (left.key.startsWith('approx:')) {
    return sharesFactContext(left.context.replace(normalized(left.text), ''), right.context.replace(normalized(right.text), ''));
  }
  return !/^(percent|count|years|months|weeks|days|minutes|times|items|documents|groups):/u.test(left.key) ||
    sharesFactContext(left.context, right.context);
}

function phrasePattern(text: string): RegExp {
  const body = normalized(text).split(/[-\s]+/u).map(escape).join('[-\\s]+');
  return new RegExp(`(?<![a-z0-9])${body}(?![a-z0-9])`, 'u');
}

export function quotePhrases(text: string): string[] {
  return Array.from(typography(text).matchAll(/"([^"\n]{2,120})"|《([^》\n]{2,120})》|(?<![a-z])'([^'\n]{2,120})'(?![a-z])/giu),
    m => (m[1] ?? m[2] ?? m[3]!).trim())
    .filter(phrase => /[\p{L}\p{N}]/u.test(phrase) && !generic.has(normalized(phrase)));
}

function names(text: string): string[] {
  const latin = [...typography(text).matchAll(/(?<![a-z0-9])(?:[A-Z][a-z]{2,}(?:[- ][A-Z][a-z]+)+|[A-Z][a-z]+[A-Z][A-Za-z]*|[A-Z]{3,}|[A-Z][a-z]{2,})(?![a-z0-9])/gu)].map(m => m[0]);
  const institutions = [...typography(text).matchAll(/(?<![A-Za-z])(?:[A-Z](?:[A-Z]+|[a-z]{2,})[ ]?[\p{Script=Han}]{0,4}|[\p{Script=Han}]{2,5})(?:实验室|大学|研究所|研究院)/gu)].map(m => m[0]);
  return [...new Set([...institutions, ...latin].filter(name => !generic.has(normalized(name))))];
}

function findPhrase(source: string, pattern: RegExp): { text: string; context: string } | null {
  const match = pattern.exec(normalized(source));
  if (!match) return null;
  return { text: source.slice(match.index, match.index + match[0].length),
    context: source.slice(Math.max(0, match.index - 45), match.index + match[0].length + 45) };
}

/** Matching a re-extracted label never changes the verbatim article quote or its proof. */
export const factClaimText = (text: string) => text.normalize('NFKC').trim().replace(/[。.!?]+$/u, '').trim();

const sentences = new Intl.Segmenter('zh', { granularity: 'sentence' });
export function articleSentences(text: string) {
  const segments = [...sentences.segment(text)].filter(item => item.segment.trim());
  // ICU can attach the opening quote after a full stop to the previous
  // sentence. Preserve offsets and the exact text used for partial checks.
  for (let i = 1; i < segments.length; i++) {
    const previous = segments[i - 1]!, current = segments[i]!;
    const opener = /[。！？][ \t]*([“「『《]+)$/u.exec(previous.segment)?.[1];
    if (!opener || previous.index + previous.segment.length !== current.index) continue;
    previous.segment = previous.segment.slice(0, -opener.length);
    current.index -= opener.length;
    current.segment = opener + current.segment;
  }
  return segments;
}

// A shorter extraction can omit one modifier, but cannot replace a word,
// a quantity, its unit or a qualifier. This only locates the full original.
function sameNumericFocus(quote: string, label: string) {
  const full = factClaimText(quote), short = factClaimText(label);
  if (full === short) return true;
  if (!/\d/u.test(short) || !sharesFactContext(full, short, 2)) return false;
  return !!insertedContext(short, full);
}

function insertedContext(short: string, long: string) {
  if (long.length <= short.length) return;
  let i = 0;
  while (i < short.length && short[i] === long[i]) i++;
  const end = i + long.length - short.length;
  if (short.slice(i) !== long.slice(end) || /\d/u.test(short[i - 1] ?? '')) return;
  const added = long.slice(i, end);
  if (!/^\p{Script=Han}+$/u.test(added) || /[不未否无拟仅已没将曾才约共至超]|取消|可能|预计|计划|试图|至少|至多/u.test(added)) return;
  return added;
}

type FactLabel = { articleQuote: string; claimText: string; location: string };

/** Keep the historical check and its identity when a fresh extraction
 * splits it into smaller assertions. Require contiguous, whole clauses
 * anchored in the same manuscript sentence, not just a shared verb. */
export function coveredByPriorCheck(previous: FactLabel, fresh: FactLabel, body: string): boolean {
  if (previous.location !== fresh.location || previous.articleQuote !== fresh.articleQuote) return false;
  if (factClaimText(previous.claimText) === factClaimText(fresh.claimText)) return true;
  if (fresh.location !== 'body') return false;
  const clauses = (s: string) => factClaimText(s).split(/[,;。！？]/u).map(t => t.trim()).filter(Boolean);
  const quote = clauses(previous.articleQuote), prior = clauses(previous.claimText), next = clauses(fresh.claimText);
  if (!next.length || prior.length <= next.length) return false;
  const same = (text: string, original: string) => text === original || text === original.replaceAll('已', '');
  const from = quote.findIndex((_, i) => i + prior.length <= quote.length &&
    prior.every((part, j) => same(part, quote[i + j]!)));
  if (from < 0) return false;
  const inside = quote.slice(from, from + prior.length);
  return inside.some((_, i) => i + next.length <= inside.length && next.every((part, j) => {
    const original = inside[i + j]!;
    if (same(part, original)) return true;
    // The extractor can expand a date or add a place already named in the
    // surrounding article. Never conflate two different manuscript clauses.
    if (/^\d{1,2}月\d{1,2}[日号]$/u.test(original) && /^\d{4}年/u.test(part))
      return part.slice(5) === original && (!/\d{4}年/u.test(body) || body.includes(part.slice(0, 5)));
    const extra = insertedContext(original, part);
    return !!extra && !previous.articleQuote.includes(extra) && body.includes(extra) && sharesFactContext(original, part, 2);
  }));
}

// An anchor establishes relevance for comparison, not what the passage proves.
// Only a phrase from the draft can match. The proposed check narrows the draft
// anchors and can distinguish a cited utterance from the surrounding event.
export function verifyLedgerCandidates(articleQuote: string, claimText: string, candidateIds: readonly string[],
  entries: readonly LedgerEntry[]): Array<{ ledgerId: string; anchor: string }> {
  if (!articleQuote.trim() || !claimText.trim() || !candidateIds.length) return [];
  const draftQuotes = quotePhrases(articleQuote);
  const focus = normalized(claimText);
  const relevantQuotes = draftQuotes.filter(quote => phrasePattern(quote).test(focus));
  const exactWords = draftQuotes.length > 0 &&
    /原话|引语|引文|缩写|释义|逐字|verbatim|abbreviation|exact (?:words|quote)/iu.test(claimText) &&
    !/术语|命名|terminology/iu.test(claimText);
  const draftNumbers = quantities(articleQuote);
  const focusNumbers = quantities(claimText);
  const relevantNumbers = focusNumbers.length ? draftNumbers.filter(signal => focusNumbers.some(other => other.key === signal.key)) : draftNumbers;
  const relevantNames = names(articleQuote).filter(name => phrasePattern(name).test(focus));
  const byId = new Map(entries.map(row => [row.ledgerId, row]));
  const matches = [];
  for (const ledgerId of new Set(candidateIds)) {
    const row = byId.get(ledgerId);
    if (!row) continue;
    let anchor: string | undefined;
    const sources = [row.claim_text, row.source_quote];
    const phrases = relevantQuotes.length ? relevantQuotes : draftQuotes;
    for (const phrase of phrases) {
      const pattern = phrasePattern(phrase);
      anchor = sources.map(source => findPhrase(source, pattern)?.text).find(Boolean);
      if (anchor) break;
    }
    if (!anchor && !exactWords) {
      for (const source of sources) {
        anchor = quantities(source).find(other => relevantNumbers.some(signal => equivalent(signal, other)))?.text;
        if (anchor) break;
      }
    }
    if (!anchor && !exactWords) {
      for (const name of relevantNames) {
        const pattern = phrasePattern(name);
        const draft = findPhrase(articleQuote, pattern)!;
        const draftContext = draft.context.replace(new RegExp(pattern.source, 'giu'), '');
        anchor = sources.map(source => findPhrase(source, pattern))
          .find(hit => hit && sharesFactContext(draftContext, hit.context.replace(new RegExp(pattern.source, 'giu'), '')))?.text;
        if (anchor) break;
      }
    }
    // A counter outside the unit vocabulary can still locate a whole,
    // identical sentence. Only use source text, not the index's paraphrase.
    // This routes the passage for judgment; it never decides the verdict.
    if (!anchor && !exactWords && /\d/u.test(articleQuote) && row.source_quote.includes(articleQuote) &&
        sameNumericFocus(articleQuote, claimText) && articleSentences(row.source_quote).some(s => s.segment.trim() === articleQuote)) {
      anchor = articleQuote;
    }
    if (anchor) matches.push({ ledgerId, anchor });
  }
  return matches;
}

export function citedSentenceRange(text: string, segment: ReturnType<typeof articleSentences>, first: number, last: number) {
  // Keep the sentence IDs already sent to the model. ICU can put a
  // boundary inside a cited work's name. Include both pieces only when
  // the pair closes in this paragraph, without swallowing the next fact.
  const titles = [...text.matchAll(/《[^《》\r\n]+》/gu)];
  const inside = (offset: number) => titles.some(t => t.index < offset && offset < t.index + t[0].length);
  while (first > 0 && inside(segment[first]!.index)) first--;
  while (last + 1 < segment.length && inside(segment[last + 1]!.index)) last++;
  return text.slice(segment[first]!.index, segment[last]!.index + segment[last]!.segment.length).trim();
}

// A saved unresolved check can predate the citation fix. Only repair a
// unique, verbatim sentence locator in an unchanged paragraph.
export function completeCitationLocator(body: string, quote: string) {
  if (!/《[^《》\r\n]*[！？!?]$/u.test(quote)) return quote;
  const pos = body.indexOf(quote);
  if (pos < 0 || pos !== body.lastIndexOf(quote)) return quote;
  const line = body.slice(body.lastIndexOf('\n', pos) + 1).split(/\r?\n/u, 1)[0]!.trim();
  const spans = articleSentences(line);
  const i = spans.findIndex(s => s.segment.trim() === quote);
  if (i < 0) return quote;
  const full = citedSentenceRange(line, spans, i, i);
  return full.startsWith(quote) && full.length <= 1200 ? full : quote;
}
