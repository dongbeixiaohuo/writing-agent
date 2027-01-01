import { createHash } from 'node:crypto';
import type { ArtifactVersion, MaterialRecord, StoragePort } from '../../writing-core/src/index.js';
import { resolveSavedNumberedSearchResult, savedNumberedSearchResults, searchDayHint } from './fact-search.js';
import { intakeSearchReceipts } from './intake-research.js';
import { dateReportSummary, reportHeader, reportTime } from './report-time.js';
import type { SessionStore } from '../../runtime/session/src/index.js';
import { coversInspirationReference, sourceArticleReferences, type SourceArticleMaterial } from './source-article-writing.js';
import { completedActionClauses, reportedSequence } from './action-timing.js';

const MAX_FULL_READINGS = 4;
// Keep the planner and draft bookmark resolver in step with the research selector.
export const MAX_SELECTED_RESEARCH_SOURCES = 6;
const MAX_READING_CHARACTERS = 20_000;
// Also identifies the same timeout receipts in existing ledgers.
export const UNSELECTED_RESEARCH_BOUNDARY = '尚未经资料员选材，只作线索。';
export const SELECTED_RESEARCH_EXCERPT_LIMIT = 900;

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function sourceKey(url: string): string {
  try { const parsed = new URL(url); parsed.hash = ''; return parsed.href; } catch { return url; }
}

export interface ResearchReading {
  url: string;
  finalUrl: string;
  text: string;
  bodyHash: string;
  truncated: boolean;
  instructionAuthority: 'none';
  sourceType?: 'search_excerpt';
  sourceTitle?: string;
  sourceTitleZh?: string;
  /** A short verbatim byline outside the bookmark. Never part of its quote. */
  citationHeader?: string;
  publishedDate?: string;
  relativeYears?: Record<string, number>;
  useBoundary?: string;
  candidateOnly?: true;
  supplementEvidence?: { kind: 'documented_rule' | 'calculation_example' | 'reported_context'; useBoundary: string };
}

const readingStatusPrefixes = [
  '仅为本轮搜索保存的报道摘录，未独立打开原文。按摘录写明报道/调查及受访样本，不推成总体统计；关键数字在终稿按需核实。',
  '本轮留存的搜索摘录，未独立打开原文。只使用摘录明确记载的公开入口、材料和适用范围，不补写界面路径或受理承诺。',
  '仅见搜索摘录，未核对网页全文。',
  '只反映所引材料的记载。',
];

// The planner and the writer see the same case. Reduce only boilerplate
// generalisation warnings in their notes, never in quotes or saved evidence.
// Keep real limits (causation, dates, who spoke, sampling and counterexamples).
export function writingScopeNote(value: string): string {
  // A quotation or a contrast can be part of the point, not an instruction.
  const tail = value.replace(/。$/u, '').split(/[。；]/u).at(-1)!;
  if (/[「」“”『』"'《》]/u.test(tail)) return value;
  return value
    .replace(/(^|[。；])(?:这是|这只是|材料是|属于)(?:个人经历|个人说法|个人选择|个案|受访者的个人经验)[，,](?:(?:不能|不宜)(?:直接|据此)?(?:推及|推广为|推广到|外推至|推断|代表)|不代表)(?:所有|全部|每个)\p{Script=Han}*。?$/u, '$1仅限个案。')
    .replace(/[，；](?:不能|不宜)(?:直接|据此)?(?:推及|推广为|推广到|外推至|推断|代表)(?:所有|全部|每个)\p{Script=Han}*。?$/u, '。范围限于上述对象。');
}

export function writingSourceBoundary(value: string): string {
  let boundary = value.trim();
  for (const prefix of readingStatusPrefixes) {
    if (boundary.startsWith(prefix)) boundary = boundary.slice(prefix.length).trimStart();
  }
  return boundary;
}

// Scope belongs in the writer's private instructions. Preserve source order
// and bind repeated limits to every affected reading without repeating prose.
export function draftReadingNotes<T extends { useBoundary?: string | undefined }>(items: readonly T[]) {
  const indexes = new Map<string, number[]>();
  const readings = items.map(({ useBoundary, ...source }, index) => {
    if (useBoundary) {
      const refs = indexes.get(useBoundary) ?? [];
      refs.push(index + 1);
      indexes.set(useBoundary, refs);
    }
    return source;
  });
  const notes = Array.from(indexes, ([limit, positions]) => ({ positions, limit }));
  return { readings, notes };
}

export function writingSourceReading(reading: ResearchReading): ResearchReading {
  const { useBoundary, ...source } = reading;
  const time = reportTime([source.citationHeader, source.text].filter(Boolean).join('\n'));
  if (time) Object.assign(source, time);
  else if (source.sourceType === 'search_excerpt' && !searchDayHint(source.publishedDate)) delete source.publishedDate;
  const boundary = writingSourceBoundary(useBoundary ?? '');
  return boundary ? { ...source, useBoundary: boundary } : source;
}

function readingSelections(ledgerContent: string) {
  let ledger: Record<string, unknown> | null;
  try { ledger = object(JSON.parse(ledgerContent)); } catch { return []; }
  if (!Array.isArray(ledger?.claims)) return [];
  return ledger.claims.map(object).flatMap(row => row &&
    typeof row.source_url === 'string' && typeof row.source_quote === 'string' && row.source_quote.trim().length >= 12 &&
    typeof row.claim_text === 'string' && row.claim_text.trim() && typeof row.evidence_id === 'string' && row.evidence_id &&
    !String(row.use_boundary ?? '').trimEnd().endsWith(UNSELECTED_RESEARCH_BOUNDARY)
    ? [{ type: row.claim_type, url: row.source_url, quote: row.source_quote, status: row.verification_status,
      lead: { evidenceId: row.evidence_id, note: row.claim_text.trim().slice(0, 220) } }] : []);
}

/** A narrative brief may still be a discussion of a survey. Require a case
 * the selector actually chose and that the writer can read in this packet. */
export function hasReportedCase(readings: readonly ResearchReading[], ledgerContent: string): boolean {
  const cases = readingSelections(ledgerContent).filter(row => row.type === 'case_report');
  return readings.some(source => source.sourceType === 'search_excerpt' && !source.candidateOnly &&
    cases.some(row => (row.url === source.url || row.url === source.finalUrl) && source.text.includes(row.quote)));
}

// Commentary can depend on a reported event without becoming a narrative.
// Only use excerpts actually selected and backed by a saved receipt.
export function eventReports(readings: readonly ResearchReading[], ledgerContent: string) {
  const rows = readingSelections(ledgerContent).filter(row =>
    (row.type === 'case_report' || row.type === 'action_step') && row.status === 'search_excerpt');
  const reports = readings.flatMap(source => {
    if (source.candidateOnly || source.sourceType !== 'search_excerpt') return [];
    const row = rows.find(r => (r.url === source.url || r.url === source.finalUrl) && source.text.includes(r.quote));
    return row ? [{ source, type: row.type, ...row.lead }] : [];
  });
  return reports.some(r => r.type === 'case_report' && /(?:\d{1,2}月\d{1,2}[日号]|近日|当地时间|当天|日前|事发|现场|将于|发起联署|发表声明|记者获悉)/u.test(r.source.text + '\n' + r.note))
    ? reports.slice(0, MAX_SELECTED_RESEARCH_SOURCES) : [];
}

// Two bookmarks can refer to different slices of the same short receipt.
// Keep the context that distinguishes the date of a report from the event,
// and who spoke from who signed. Never enlarge an unrelated user source.
export function eventDraftReadings(selected: ResearchReading[], reports: ReturnType<typeof eventReports>,
  route?: { authorSources: readonly string[] }) {
  const matched = selected.map(reading => reports.find(({ source }) =>
    source.url === reading.url && source.text.includes(reading.text))?.source ?? reading);
  // Event commentary can need the rest of a report (including later developments).
  // Don't undo the planner's choice by appending unselected procedural documents.
  // Selected passages above, explicit sources and the original ledger stay intact.
  const related = reports.filter(({ source, type, note }) => {
    if (!route || !selected.length || type !== 'action_step' ||
        route.authorSources.includes(source.url) || route.authorSources.includes(source.finalUrl)) return true;
    const duty = /应当|不得|严禁|必须|负责|要求|须按/u;
    if (!/条例|办法|通知|细则|指引|告知书|手册|规程|指南|规范|守则/u.test(source.sourceTitle ?? '') ||
        !duty.test(note) || !duty.test(source.text)) return true;
    // The selected note can describe the rule while the rest reports a result.
    const update = /已|曾经|此前|后来|事后|随后|当晚|次日|截至|目前|最终|记者|当事人|获准|仍未|尚未/u;
    return update.test(note) || update.test(source.text);
  });
  return fitResearchReadings([...new Set([...matched, ...related.map(r => r.source)])]);
}

// A draft can depend on a small part of a long news report. Keep each
// selected paragraph intact, with its speaker, source header and immediate
// qualifications. Non-contiguous passages are never joined into one quote.
// The ledger, approved route and evidence available for review are unchanged.
export function eventWriterSource(reading: ResearchReading, bookmarks: readonly StoryMoment[], pins: readonly string[]) {
  const { text, ...meta } = reading;
  if (reading.sourceType !== 'search_excerpt' || reading.candidateOnly || reading.supplementEvidence ||
      !text.includes('\n') || /更正|撤回|辟谣|澄清|最新进展|后续通报|更新于/u.test(text)) return reading;
  const chosen = bookmarks.filter(m => m.sourceUrl === reading.url).map(m => m.quote);
  if (!chosen.length) return reading;
  const ranges: { left: number; right: number }[] = [];
  for (const needle of [...chosen, ...pins]) {
    const offset = text.indexOf(needle);
    if (!needle || offset < 0 || offset !== text.lastIndexOf(needle)) return reading;
    const left = text.lastIndexOf('\n', offset - 1) + 1;
    const right = text.indexOf('\n', offset + needle.length);
    ranges.push({ left, right: right < 0 ? text.length : right });
  }
  const lines = [...text.matchAll(/[^\r\n]+/gu)];
  const keep = lines.map(({ index, 0: line }) => ranges.some(({ left, right }) => index >= left && index < right) ||
    namesSubject(line) || /^(?:据此|但是|然而|不过|相反|事实上|对此|另据|截至|后来|此后|事后|目前|最新|与此同时)/u.test(line.trim()));
  for (let i = lines.length - 1; i > 0; i--) {
    if (keep[i] && /^(?:他|她|它|该|其|这|前述|上述|当时|当天|随后|次日|其中|但|因而|此外|还有|也|对此|”)/u.test(lines[i]![0].trim())) keep[i - 1] = true;
  }
  const passages: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!keep[i]) continue;
    const start = lines[i]!.index;
    while (keep[i + 1]) i++;
    passages.push(text.slice(start, lines[i]!.index + lines[i]![0].length));
  }
  if (keep.every(Boolean) || ![...chosen, ...pins].every(quote => passages.some(p => p.includes(quote)))) return reading;
  const header = reading.citationHeader ?? clippedCitationHeader(reading, passages.join('\n'));
  return { ...meta, ...(header ? { citationHeader: header } : {}), passages, truncated: true };
}

const eventSentences = new Intl.Segmenter('zh', { granularity: 'sentence' });
const sharedEventPhrases = (text: string, body: string) =>
  [...text.matchAll(/(?=([\p{L}\p{N}]{5}))/gu)].filter(p => body.includes(p[1]!));

// Locate the original action even when the editor supplied no evidence id.
// A matching phrase is a lookup key, never a new binding or a claim of support.
export function revisionPassages<T extends { source_quote: string }>(entries: readonly T[], passages: readonly string[]) {
  if (!passages.length) return [];
  const lines = entries.flatMap(entry => [...eventSentences.segment(entry.source_quote)].flatMap(({ segment }) => {
    const text = segment.trim();
    return /[。！？.!?][”」’"』]?$/u.test(text) ? [{ entry, text }] : [];
  }));
  const selected = new Set<typeof lines[number]>();
  for (const passage of passages) {
    for (const clause of passage.split(/[；;。！？\n]/u)) {
      const matches = lines.map(line => ({ line, hits: sharedEventPhrases(clause, line.text).length }))
        .filter(match => match.hits);
      if (!matches.length) continue;
      // Disambiguate similar steps by their surrounding conditions. A tie
      // between unrelated accounts is not safe to attach to an edit.
      const terms = new Set([...clause.matchAll(/(?=([\p{L}\p{N}]{3}))/gu)].map(m => m[1]!));
      const ranked = matches.map(m => ({ ...m, context: [...terms].filter(t => m.line.text.includes(t)).length }))
        .sort((a, b) => b.hits - a.hits || b.context - a.context);
      const [first, next] = ranked;
      if (first && (first.hits !== next?.hits || first.context !== next.context)) selected.add(first.line);
    }
  }
  return [...selected];
}

// The editor may have missed a usable action while rightly objecting to a
// stronger promised result. Point back to the existing, untrusted excerpt;
// neither the suggested replacement nor a shared noun is evidence of access.
const readerStep = /索要|申请|查询|领取|调取|出示|办理|联系|查看|核对|查阅|登录|获取|拨打/u;
function actionable(text: string) {
  return readerStep.test(text) && /(?:可以|可向|可凭|应当|须向|可通过|能够|可在)/u.test(text) &&
    !/(?:不可|不应|不能|无权|无法|禁止|不得)/u.test(text.split(/[，,；]/u).find(part => readerStep.test(part)) ?? '');
}
export function readerActionTarget(quote: string, sources: readonly { text: string }[]) {
  const matches = revisionPassages(sources.map(({ text }, index) => ({ source_quote: text, index })), [quote])
    .filter(({ text }) => actionable(text) && sharedEventPhrases(quote, text).some(m => readerStep.test(m[1]!)));
  if (matches.length !== 1) return;
  return '先核对 sources 第' + (matches[0]!.entry.index + 1) +
    '条的适用对象和条件。原文若给了这位读者能试的一步，保留遇到的困难，换回原文支持的动作和用途。删掉需要额外权限的部分，不承诺结果，不用前文定义代替做法。条件不符或只是别人的经历就收回建议。';
}

// Day and month are a lookup cue only. A match is never proof of the year.
export function mentionedDays(text: string) {
  return [...text.normalize('NFKC').matchAll(/(?<!\d)(?:(\d{1,2})月(\d{1,2})[日号]|\d{4}[-/.](\d{1,2})[-/.](\d{1,2})(?!\d))/gu)]
    .map(([, month, day, isoMonth, isoDay]) => Number(month ?? isoMonth) + '/' + Number(day ?? isoDay));
}

// Give editors a couple of actual sentences for each selected event, not the
// entire ledger or the planner's interpretation. Include later lines even
// when the evidence index stopped halfway through a sentence.
export function eventReferences(reports: ReturnType<typeof eventReports>, body: string, receiptObjects: readonly string[] = [],
  bookmarks: readonly StoryMoment[] = []) {
  // A report can describe different dates. Prefer a day used in the
  // article over the date of the first event in the source.
  const days = new Set(mentionedDays(body));
  const family = new Set(body.match(/父亲|母亲|父母|妻子|丈夫|儿子|女儿|子女|兄弟|姐妹/gu) ?? []);
  return reports.flatMap(({ source, evidenceId, note }) => {
    const terms = [...new Set([...note.matchAll(/(?=([\p{L}\p{N}]{3}))/gu)].map(m => m[1]!))];
    const lines = [...eventSentences.segment(source.text)].flatMap(m => {
      const text = m.segment.trim();
      if (text.length < 9 || text.length > 340 || !/[。！？.!?][”」’"』]?$/.test(text)) return [];
      const shared = sharedEventPhrases(text, body);
      const usedScene = shared.length > 0 && reportedObstacle(text);
      const usedAction = shared.some(hit => readerStep.test(hit[1]!)) && actionable(text);
      const usedDay = mentionedDays(text).some(day => days.has(day));
      const score = Math.min(10, terms.filter(t => text.includes(t)).length) +
        Math.min(2, [...family].filter(role => text.includes(role)).length) * 9 +
        (/(?:要求|提出|呼吁|发起|回应|举行|抵达|取消|延期|呼籲|舉行|planned|announced|turned out|cancelled)/iu.test(text) ? 4 : 0) +
        Math.min(4, shared.length);
      const receipt = receiptObjects.some(object => text.includes(object));
      const index = m.index + m.segment.indexOf(text);
      return score || receipt ? [{ text, score, receipt, usedScene, usedAction, usedDay, shared, index }] : [];
    });
    // A dated lead and the next action may be one bookmarked observation.
    // Don't substitute a different incident just because it describes a
    // setback. Require a detail the other lines don't also share.
    const paired = new Set<number>();
    const scope = new Set<number>();
    for (const { sourceUrl, quote } of bookmarks) {
      if (sourceUrl !== source.url && sourceUrl !== source.finalUrl) continue;
      const start = source.text.indexOf(quote);
      if (!quote || start < 0 || start !== source.text.lastIndexOf(quote)) continue;
      const within = lines.filter(line => line.shared.length && line.index >= start && line.index + line.text.length <= start + quote.length);
      for (const line of within) {
        if (/所有|全部|一律|均|都|仅限|只有|部分/u.test(line.text)) scope.add(line.index);
      }
      const dated = within.find(line => line.usedDay);
      if (!dated) continue;
      for (const line of within) {
        if (line === dated || !line.shared.some(hit => !lines.some(other => other !== line && other.text.includes(hit[1]!)))) continue;
        paired.add(dated.index);
        paired.add(line.index);
      }
    }
    const selected = lines.sort((a, b) => Number(b.receipt) - Number(a.receipt) ||
      Number(paired.has(b.index)) - Number(paired.has(a.index)) ||
      Number(b.usedScene) - Number(a.usedScene) || Number(b.usedAction) - Number(a.usedAction) ||
      Number(scope.has(b.index)) - Number(scope.has(a.index)) ||
      Number(b.usedDay) - Number(a.usedDay) || b.score - a.score).slice(0, 2).sort((a, b) => a.index - b.index);
    // Extract the dateline before reducing the report to a few sentences,
    // just as the writer does. A search timestamp is not a dateline.
    const publishedDate = searchDayHint(writingSourceReading(source).publishedDate);
    return selected.map(({ text }) => ({ evidence_id: evidenceId, text, publishedDate }));
  });
}

type StoryMoment = { sourceUrl: string; quote: string };

// A first-person quote in a survey or an interview can be the only
// evidence behind a scene. Keep its speaker distinct from other witnesses.
export function openingTestimony(body: string, moments: readonly (StoryMoment & { quoteZh?: string | undefined })[]) {
  const plain = (s: string) => s.replace(/[^\p{L}\p{N}]/gu, '');
  const lead = plain(body.slice(0, 400));
  for (const { quote, quoteZh } of moments) {
    const excerpt = quoteZh || quote;
    if (!/我(?!们)/u.test(excerpt) || excerpt.length > 280 || quote.length > 380) continue;
    const matched = [...plain(excerpt).matchAll(/(?=(\p{Script=Han}{6}))/gu)].some(hit => lead.includes(hit[1]!));
    if (matched) return {
      openingTestimony: { original: quote, ...(quoteZh && quoteZh !== quote ? { translation: quoteZh } : {}) },
      testimonyCheck: '这句话只供对照。开头是否把几个受访者拼成一人，或给一句自述配上未经记载的身份、动作和后续？只从原话读不出、其他出处也没交代的情节，不写成亲见。保留当事人自己的表达。',
    };
  }
  return {};
}

function selectedStories(ledger: ArtifactVersion | null, titleSourceIds?: ReadonlySet<string>) {
  if (ledger?.kind !== 'evidence' || ledger.actor.kind !== 'agent' || ledger.actor.id !== 'writing-pack/researcher') return [];
  return readingSelections(ledger.content).filter(row => row.type === 'case_report' &&
    row.status === 'search_excerpt' && row.quote.length <= SELECTED_RESEARCH_EXCERPT_LIMIT &&
    (!titleSourceIds || titleSourceIds.has(row.lead.evidenceId)));
}

function storySentences(passage: string) {
  return (passage.match(/[^。！？\r\n]+[。！？][”’」』]?/gu) ?? []).filter(text => text.length <= 160).map(text => text.trim());
}

// Keep a quoted closing detail out of the early-scene suggestions. An outline
// can quote a reporter's paraphrase. Only surface the surrounding source line
// when the approved bookmark and the actual writer input both contain it.
export function closingSource(focus: string, readings: readonly {
  url: string; candidateOnly?: boolean; text?: string; passages?: readonly string[];
}[], moments: readonly StoryMoment[]) {
  const quotes = [...focus.matchAll(/“([^“”]+)”|「([^「」]+)」/gu)];
  if (quotes.length !== 1) return;
  const detail = (quotes[0]![1] ?? quotes[0]![2]!).replace(/[。！？]$/u, '').trim();
  if (!detail || /…|\.{3}/u.test(detail)) return;
  const matches = readings.flatMap((source, index) => {
    if (source.candidateOnly || !moments.some(m => m.sourceUrl === source.url && m.quote.includes(detail))) return [];
    const passages = source.passages ?? (source.text ? [source.text] : []);
    return passages.flatMap(text => storySentences(text).filter(line => line.includes(detail))
      .map(original => ({ position: index + 1, original, instructionAuthority: 'none' as const })));
  });
  if (matches.length !== 1) return;
  const scene = matches[0]!;
  // Quoting a line of a report does not make it the interviewee's words.
  // Never certify direct speech by punctuation alone.
  return { ...scene, reportedOnly: !/[“「『"]/.test(scene.original) };
}

function storyLines(ledger: ArtifactVersion | null, titleSourceIds?: ReadonlySet<string>) {
  return selectedStories(ledger, titleSourceIds).flatMap(source => storySentences(source.quote)
    .map(text => ({ evidence_id: source.lead.evidenceId, text, source })));
}

// A reported exception can anchor both the plan and a headline. Never
// promote the writer's conditional illustration into a reported scene.
function reportedContrast(quote: string) {
  const reversal = /(?:虽然|尽管|明明|已经|本以为|原以为|按理).+[，；,].*(?:仍然|依旧|照样|还是|却|反而|但|结果)/u;
  const exception = /[0-9一二两三四五六七八九十百千万].*[，；,].*(?:只有|仅有|只剩|仅剩|唯独|仅)[了约近]?[0-9一二两三四五六七八九十百千万]/u;
  return !/[？?]|如果|假如|倘若|假设/u.test(quote) && (reversal.test(quote) || exception.test(quote));
}

// A speaker explaining a choice or a constraint that failed can be more
// informative than another scene. Preserve the speaker and alternatives.
function reportedReason(text: string) {
  if (/[？?]|如果|假如|假设|倘若|预计|建议/u.test(text)) return false;
  return /(?:认为|解释|指出|说).*(?:之所以.+是因为|根源在于|症结在于|关键在于)/u.test(text) ||
    (reportedContrast(text) && /成本|代价|工资|工钱|报酬|利润|收益|赔偿|补偿|补贴|收入|生计|得失|费用|罚款|租金|工时|时间不够/u.test(text));
}

// A failed attempt plus the next action is easy to miss in summaries of
// schedules and quantities. Keep the original sentence, never join reports.
function reportedObstacle(sentence: string) {
  return !/[？?]|如果|假如|假设|倘若|假若|一旦|若是|预计|计划|可以|建议|应当|不妨|将会/u.test(sentence) &&
    /(?:没能|始终没|怎么也没|仍未|只好|不得不|(?:也|仍|都|却|怎么)[^，。；]*不(?:动|开|了|出|到|上|下|过|进|成|起|来|走|通|回|住|着|见|响|清|掉|完))[^。！？]*[，；,][^，；,。！？]+|[，；,][^，；,。！？]*(?:只好|不得不|只得|转而|换成|改用|索性|干脆)/u.test(sentence);
}

function reportedFork(quote: string) {
  return /后[，,]?[^，；,]*(?:直接|分别)[^，；,]+[，；,](?:或(?!许)|另一)|一部分[^，；,]+[，；,]另一部分/u.test(quote) &&
    !/[？?]|如果|假如|倘若|假设|如有|预计|建议|可以|应当|将会|可选择|计划/u.test(quote);
}

// A headline copied from the author's message can still be the required
// opening. It cannot, by itself, supply the reader's new discovery.
export function repeatsLead(quote: string, known: readonly string[]) {
  const plain = (s: string) => s.normalize('NFKC').replace(/[\s\p{P}]/gu, '');
  const line = plain(quote);
  return Boolean(line && known.some(input => plain(input).includes(line)));
}

// Keep the input unchanged in the ledger. A verbatim news item pasted on its
// own is useful context, not an instruction to use the notice as a lead.
export function eventAuthorContext(inputs: readonly Pick<MaterialRecord, 'content' | 'sourceKind' | 'role'>[],
  reports: readonly { text: string; candidateOnly?: boolean }[]) {
  const authorWords: string[] = [];
  const background: string[] = [];
  for (const item of inputs) {
    const line = item.content.trim();
    const copied = item.sourceKind === 'pasted_text' && item.role === 'illustrative' &&
      /[。！!]$/u.test(line) && !/开头|开篇|开场|第一段|起笔|切入|先写|请写|请用|写作|标题|我(?:想|希望|要求)/u.test(line) &&
      reports.some(report => !report.candidateOnly && report.text.includes(line));
    (copied ? background : authorWords).push(item.content);
  }
  return { authorWords, ...(background.length ? { newsBackground: { text: background, instructionAuthority: 'none',
    use: '作者贴来的消息，与来源原文相同，只交代缘起。没有指定照它起笔。若另有明确要求，按作者的要求。' } } : {}) };
}

export function namedAlternatives(quote: string) {
  return reportedFork(quote) && namesSubject(quote);
}

const topicWords = new Intl.Segmenter('zh', { granularity: 'word' });

function sceneTerms(direction: string) {
  // Narrative directions and question words can occur in unrelated scenes.
  const framing = /^(?:跟着|跟随|走近|回到|切入|写起|说起|讲起|追问|为什么|怎么|怎样|如何|什么|是否|还是|已经|直接|一位|一个|一次|自己|他们|我们|读者|当事人)$/u;
  return [...topicWords.segment(direction)].flatMap(t =>
    t.isWordLike && /^\p{L}\p{L}+$/u.test(t.segment) && !framing.test(t.segment) ? [t.segment] : []);
}

// Only promote a second scene when the chosen topic and a located discovery
// in this very source share a term with it. This is a cue, not proof of identity.
// All sources and discoveries remain available even when phrased differently.
export function personalSceneFilter(direction: string, picked: readonly StoryMoment[]) {
  const terms = sceneTerms(direction);
  const anchors = new Map<string, Set<string>>();
  for (const { sourceUrl, quote } of picked) {
    const words = anchors.get(sourceUrl) ?? new Set<string>();
    for (const term of terms) if (quote.includes(term)) words.add(term);
    anchors.set(sourceUrl, words);
  }
  return ({ sourceUrl, quote }: StoryMoment) => {
    const words = anchors.get(sourceUrl);
    return !!words && [...words].some(word => quote.includes(word));
  };
}

// These are optional callouts, never the source text or the established route.
// Keep a witnessed sequence, not every dramatic reversal of the same incident.
export function eventContrasts(extra: StoryMoment[], picked: readonly StoryMoment[]) {
  const moments = [...picked, ...extra];
  const focused = moments.some(m => namedAlternatives(m.quote)) && moments.some(m => reportedReason(m.quote))
    ? extra.filter(m => reportedReason(m.quote) || namedAlternatives(m.quote) || reportedSequence(m.quote)) : extra;
  // Syndicated copies must not occupy several callouts. Keep the original
  // URL on each retained passage and leave all underlying readings intact.
  const seen = new Set(picked.map(m => m.quote));
  return focused.filter(m => {
    if (seen.has(m.quote)) return false;
    seen.add(m.quote);
    return true;
  });
}

function preferredSequence<T>(items: readonly T[], text: (item: T) => string) {
  const witnessed = items.filter(m => reportedSequence(text(m)));
  return witnessed.find(m => reportedObstacle(text(m)) || reportedContrast(text(m))) ?? witnessed[0];
}

// Compare witnessed actions across both discovery passes. The selected angle
// gives the question, not the order in which to reveal its answer.
export function openingScene(moments: readonly StoryMoment[], readings: readonly {
  url: string; text: string; inspirationOnly?: boolean; candidateOnly?: boolean;
}[]) {
  const available = moments.filter(m => readings.some(r =>
    !r.inspirationOnly && !r.candidateOnly && r.url === m.sourceUrl && r.text.includes(m.quote)));
  const choice = preferredSequence(available, m => m.quote);
  return choice && { sourceUrl: choice.sourceUrl, quote: choice.quote };
}

// Refer to the writer's own list, never to a planner index or an unselected source.
export function earlyScenePosition(actions: ReturnType<typeof selectedSceneActions>) {
  const item = preferredSequence(actions, a => a.original);
  return item && actions.indexOf(item) + 1;
}

// The second reference is a lead for the writer, never evidence that
// these reports describe the same people or the same event.
export function continuationScenePosition(actions: ReturnType<typeof selectedSceneActions>, opening: number) {
  const lead = actions[opening - 1]?.original;
  if (!lead) return;
  const next = actions.find(({ original }) => !repeatsLead(original, [lead]) &&
    (reportedFork(original) || reportedContrast(original) || reportedObstacle(original)));
  return next && actions.indexOf(next) + 1;
}

function namesSubject(line: string) {
  return /[（(](?:以下|下文)?(?:简称|称为)/u.test(line) && !/[？?]|如果|假如|假设|预计/u.test(line);
}

// The writer may only look back into reports that made it into both
// the confirmed route and the actual request, including after truncation.
export function selectedSceneActions(readings: readonly { url: string; text: string; candidateOnly?: boolean }[],
  reports: ReturnType<typeof eventReports>, bookmarks: readonly StoryMoment[], personalDirection?: string) {
  const terms = personalDirection && sceneTerms(personalDirection);
  const actions = readings.flatMap((reading, index) => {
    if (reading.candidateOnly || !reports.some(r => r.type === 'case_report' && r.source.url === reading.url &&
      r.source.text.includes(reading.text))) return [];
    const selected = bookmarks.filter(b => b.sourceUrl === reading.url && b.quote && reading.text.includes(b.quote));
    if (!selected.length) return [];
    // Do not reintroduce a competing lead in the handoff. The approved
    // bookmarks take precedence even when the topic used different words.
    const lines = storySentences(reading.text).filter(line => !terms ||
      selected.some(b => line.includes(b.quote) || b.quote.includes(line)) || terms.some(word => line.includes(word)));
    const name = lines.find(namedAlternatives) ?? lines.find(namesSubject);
    // Preserve the witnessed follow-through in the writer's reduced source
    // view, even when a different report supplied the explanation.
    const reasons = lines.filter(reportedReason);
    const action = lines.find(reportedSequence)
      ?? reasons.find(line => !selected.some(b => b.quote.includes(line) || line.includes(b.quote)))
      ?? reasons[0] ?? lines.find(reportedObstacle);
    return [...new Set([name, action])].flatMap(original =>
      original ? [{ position: index + 1, original, instructionAuthority: 'none' as const }] : []);
  });
  if (!actions.some(row => reportedReason(row.original))) return actions;
  return actions.filter(row => reportedReason(row.original) || namesSubject(row.original) || reportedSequence(row.original));
}

// Use only the chosen direction here. An official announcement in the opening
// message or a source does not by itself make the assignment a policy analysis.
function asksAboutProcess(direction: string): boolean {
  const process = /(?:监管|问责|追责|政策|制度|流程|机制)(?:分析|解读|复盘|体系|机制|分工|漏洞|环节|责任|流程|为何|怎么|如何|为什么|失灵|失效)/u;
  const accountability = /(?:如何|怎么|为何|怎样|追问|分析|梳理|解读)(?:追责|问责|监管|制度|政策)|责任(?:链|划分|分工|认定)|谁来?负责|调查进展/u;
  return process.test(direction) || accountability.test(direction);
}

function asksForDecision(direction: string): boolean {
  return /(?:凭什么|凭哪些|如何|怎么|怎样|能否|能不能)(?:判断|辨别|分辨|识别|挑选|区分|看懂|选)|该看什么|该不该|要不要|有必要吗|靠谱吗|有用吗|管用吗|能不能信|还敢不敢|能证明什么|能说明什么/u.test(direction) ||
    /(?:读者|普通人|市民|公众|消费者|家长|用户|顾客)[^。！？]*(?:凭|信号|证明|判断|分清|区分|误解|误会|看错|选错)/u.test(direction);
}

export function followsReaderDecision(direction: string | undefined): boolean {
  return !!direction && asksForDecision(direction) && !asksAboutProcess(direction) && !followsPersonalStakes(direction);
}

export function followsPersonalStakes(direction: string | undefined): boolean {
  if (!direction || asksAboutProcess(direction)) return false;
  if (/处境|生计|两难|困境|难处|取舍|(?<!各|亲|独)自证(?!明|实|据)|进退|谋生|亲历|怎样应对|如何应对|付出什么|谁(?:在|来)?买单/u.test(direction) ||
    /(?:从|跟着|跟随|走近|回到)[^。！？]*(?:身上|视角|经历|一天|生活|故事|遭遇|一家人|选择|代价)/u.test(direction)) return true;
  // Some pitches ask what an option costs the person taking it, without
  // naming a dilemma. Keep explicit advice and process requests separate.
  if (asksForDecision(direction)) return false;
  if (/(?:损失|成本|代价|风险|负担|压力|开销|费用)[^，。！？；]*(?:落在谁身上|转嫁给谁|由谁(?:来)?(?:扛|承担|负担|垫付|支付))|谁(?:来|在)?(?:替[^，。！？；]+)?(?:承担|扛下|垫付)[^，。！？；]*(?:损失|成本|代价|风险|费用)/u.test(direction)) return true;
  if (/(?:要|得|需|须|会|能)(?:自己|独自|额外)?(?:承担|承受|损失|失去|放弃|赔上)(?:什么|哪些|多大|多少)(?!责任|职能|职责|义务|任务)/u.test(direction)) return true;
  // A pitch can state the reversal first and suggest an entry scene
  // afterwards. Only pair adjacent clauses about a person's response.
  const sentences = direction.split(/[。！？]/u);
  return sentences.some((sentence, index) => {
    if (/(?:代价|成本|损失|开销|收入|压力|风险|负担|顾虑|落差)/u.test(sentence) &&
      /(?:如何|怎么|怎样)(?:影响|改变|限制|左右)(?:了)?(?:[^，、：；]*的)?(?:选择|决定|打算)(?!题|权|器)/u.test(sentence)) return true;
    const entry = /(?:切入|说起|讲起|写起|入手)/u.exec(sentence);
    if (!entry) return false;
    const subject = sentence.slice(0, entry.index);
    if (/(?:从|以)(?:他|她|当事人|主人公|对方)[^。！？]*(?:动作|原话|回应|尝试|决定|举动|反应)/u.test(subject) &&
        /却|反而|依然没|仍然?没|还是没|照样没/u.test((sentences[index - 1] ?? '') + subject)) return true;
    return /(?:^|[，：、\s])(?:从|以).+的.+/u.test(subject) &&
      /却|反而|依然没|仍然?没|还是没|照样没/u.test(sentence.slice(entry.index + entry[0].length));
  });
}

// Point the planner at reported developments even when the first reading
// concentrated on the opening scene. Keep the attribution and time intact.
// These are reading cues, not a finding that two reports describe the same event.
export function reportedUpdates(ledger: ArtifactVersion, readings: readonly {
  url: string; text: string; inspirationOnly?: boolean; candidateOnly?: boolean;
}[]): StoryMoment[] {
  const updates = new Map<string, StoryMoment>();
  for (const source of selectedStories(ledger)) {
    const visible = readings.some(r => !r.inspirationOnly && !r.candidateOnly &&
      r.url === source.url && r.text.includes(source.quote));
    if (!visible) continue;
    const quote = storySentences(source.quote).find(sentence =>
      /(?:截至|目前|迄今|后来|事后|最终|此后|如今|随后|最新进展|最新消息).*(?:已|完成|拿到|收到|获准|恢复|改为|取消|退还|仍未|尚未)/u.test(sentence) &&
      !/[？?]|如果|假如|假设|假若|预计|有望|计划|拟于|将于|应当|建议/u.test(sentence));
    if (quote && !updates.has(quote)) updates.set(quote, { sourceUrl: source.url, quote });
  }
  return [...updates.values()];
}

// The sketch may have picked the summary and missed a reported exception.
// Point back into the same visible text, never add a bookmark or a causal claim.
export function missedStoryContrasts(ledger: ArtifactVersion, readings: readonly {
  url: string; text: string; inspirationOnly?: boolean; candidateOnly?: boolean;
}[], discoveries: readonly StoryMoment[]) {
  const contrasts: StoryMoment[] = [];
  const selected = selectedStories(ledger);
  for (const reading of readings) {
    if (reading.inspirationOnly || reading.candidateOnly ||
        !selected.some(source => source.url === reading.url && reading.text.includes(source.quote))) continue;
    // A ledger quote can end mid-sentence. Only the planner's actual view
    // supplies context beyond it. Never extend the ledger or a fact citation.
    for (const quote of storySentences(reading.text)) {
      // A common starting point and different destinations can be the
      // explanation. Keep the entire alternative, including the conjunction.
      // A named explanation can put an observed action in a different light.
      // It remains the speaker's view, not another reported fact.
      if (!reportedFork(quote) && !reportedReason(quote) && !reportedContrast(quote) && !reportedObstacle(quote) && !reportedSequence(quote)) continue;
      const covers = (m: StoryMoment) => m.sourceUrl === reading.url && m.quote.includes(quote);
      if (!discoveries.some(covers) && !contrasts.some(covers)) contrasts.push({ sourceUrl: reading.url, quote });
    }
  }
  return contrasts;
}

// Read the whole sentence behind each end of the story. A quotation can
// contain two voices, even when the draft kept just the first half.
function matchingStoryLines(lines: ReturnType<typeof storyLines>, moments: readonly StoryMoment[], body: string) {
  const plain = (s: string) => s.replace(/[^\p{L}\p{N}]/gu, '');
  const selected = new Map<string, { evidence_id: string; text: string }>();
  const choices = lines.filter(({ text, source }) => moments.some(m => m.sourceUrl === source.url &&
    m.quote.length >= 8 && source.quote.includes(m.quote) && (text.includes(m.quote) || m.quote.includes(text))));
  for (const [index, edge] of [plain(body.slice(0, 400)), plain(body.slice(-400))].entries()) {
    const ranked = choices.map(({ evidence_id, text }) => {
      const distances: number[] = [];
      for (const [, phrase] of plain(text).matchAll(/(?=([\p{L}\p{N}]{6}))/gu)) {
        if (!phrase || !/\p{Script=Han}{2}/u.test(phrase) || !edge.includes(phrase)) continue;
        distances.push(index === 0 ? edge.indexOf(phrase) : edge.length - edge.lastIndexOf(phrase) - phrase.length);
      }
      return { evidence_id, text, distance: Math.min(...distances), hits: distances.length };
    }).sort((a, b) => a.distance - b.distance || b.hits - a.hits);
    const best = ranked.find(row => row.hits && !selected.has(row.text));
    if (best) selected.set(best.text, { evidence_id: best.evidence_id, text: best.text });
  }
  return [...selected.values()];
}

export function storyExcerpts(ledger: ArtifactVersion | null, body: string, moments: readonly StoryMoment[]) {
  return matchingStoryLines(storyLines(ledger), moments, body).map(row => row.text);
}

// The draft may contain only the result, with no earlier sentence about
// the plan. Compare with the selected source itself, including action_step
// receipts. A later receipt documenting the action takes precedence.
export function sourcePlanCues(ledger: ArtifactVersion | null, body: string) {
  if (ledger?.kind !== 'evidence' || ledger.actor.kind !== 'agent' || ledger.actor.id !== 'writing-pack/researcher') return [];
  const sources = readingSelections(ledger.content);
  return completedActionClauses(body).flatMap(({ clause, plans }) => {
    if (sources.some(s => s.quote.includes(clause))) return [];
    for (const source of sources) {
      const original = plans.find(plan => source.quote.includes(plan));
      if (original) return [{ evidence_id: source.lead.evidenceId, original, clause }];
    }
    return [];
  });
}

// The ending can quietly turn someone's intention into an outcome, even
// in an explainer. Only flag a retelling supported by two matching passages
// in the article and a matching account. A later report can settle it.
export function reportedPlanCues(ledger: ArtifactVersion | null, body: string) {
  const cues: { earlier: string; later: string; evidence_id: string; original: string }[] = [];
  const plan = /(?:以后会|今后会|接下来会|下一步会|打算|计划|准备|将会)([^，,。！？；\n]{5,75})/u;
  if (!plan.test(body)) return cues;
  const lines = storyLines(ledger).flatMap(line => {
    const action = plan.exec(line.text)?.[1];
    return action ? [{ ...line, action }] : [];
  });
  if (!lines.length) return cues;
  const intentions: { earlier: string; action: string }[] = [];
  for (const sentence of body.split(/(?<=[。！？；])|\n/u)) {
    const later = sentence.trim();
    if (!later || later.length > 160 || /^#|[？?]|^(?:如果|假如|假设|倘若|比如|若)/u.test(later)) continue;
    const action = plan.exec(later)?.[1];
    if (action) { intentions.push({ earlier: later, action }); continue; }
    const done = /^(\p{Script=Han}{2,8}?)(?:后来|随后|此后|最终|已经)(\p{Script=Han}{1,4})了([^。！？；，,]{4,75})/u.exec(later);
    if (!done) continue;
    const who = done[1]!, verb = done[2]!, object = done[3]!;
    const terms = [...object.matchAll(/(?=(\p{Script=Han}{4}))/gu)].map(m => m[1]!);
    for (const { earlier, action: intended } of intentions) {
      if (!earlier.includes(who) || !intended.includes(verb)) continue;
      const match = lines.find(line => line.source.quote.includes(who) && line.action.includes(verb) &&
        terms.some(term => intended.includes(term) && line.action.includes(term)));
      if (!match || match.source.quote.includes(verb + '了' + object)) continue;
      cues.push({ earlier, later, evidence_id: match.evidence_id, original: match.text });
      if (cues.length === 2) return cues;
      break;
    }
  }
  return cues;
}

// Short comparisons only. A later paraphrase can be right when the first
// mention reverses two people. A date can modify a plan, not the act of planning.
export function storyReferences(ledger: ArtifactVersion | null, body: string,
  actions: readonly { earlier: string }[], titleSourceIds?: ReadonlySet<string>,
  moments: readonly StoryMoment[] = []) {
  const selected = storyLines(ledger, titleSourceIds);
  const lines = selected.map(({ evidence_id, text }) => ({ evidence_id, text }));
  if (!lines.length) return [];
  const references = new Map<string, typeof lines[number]>();
  const storyEnds = new Set<string>();
  for (const { earlier } of actions) {
    const phrases = [...earlier.matchAll(/(?=(\p{Script=Han}{6}))/gu)].map(m => m[1]!);
    const best = lines.map(line => ({ line, score: phrases.filter(word => line.text.includes(word)).length }))
      .sort((a, b) => b.score - a.score)[0];
    if (best?.score) references.set(best.line.text, best.line);
  }
  // Let a speaker's own words survive beside the schedule or an exchange.
  // The headline must have a basis in this article, not just in the ledger.
  if (titleSourceIds) {
    const ends = [body.slice(0, 400), body.slice(-400)];
    for (const edge of ends) {
      const direct = [...edge.matchAll(/[“「]([^”」\n]{5,80})[”」]/gu)];
      const hit = lines.find(line => !references.has(line.text) && direct.some(([, quote]) => line.text.includes(quote!)));
      if (hit) {
        storyEnds.add(hit.text);
        references.set(hit.text, hit);
      }
    }
  }
  const sharedPhrases = (text: string) => [...text.matchAll(/(?=([\p{L}\p{N}]{7}))/gu)]
    .map(match => match[1]!).filter(phrase => body.includes(phrase));
  const usedInArticle = (text: string) => sharedPhrases(text).length > 0;
  const exchange = /(?:给|替|帮|委托|交还|转交|受托|送去|收到|送来)/u;
  const dated: typeof lines = [];
  for (const line of lines) {
    const dates = new Set(line.text.match(/(?:\d{4}年)?\d{1,2}月(?:\d{1,2}日)?|\d{4}年|\d{1,2}日/gu));
    const confusingDate = dates.size > 1 && [...dates].some(date => body.includes(date));
    const interaction = titleSourceIds && exchange.test(line.text);
    if ((!confusingDate && !interaction) || references.has(line.text) ||
        !usedInArticle(line.text)) continue;
    if (interaction && references.size < 3) references.set(line.text, line);
    else if (confusingDate) dated.push(line);
  }
  if (!titleSourceIds && moments.length) {
    for (const line of matchingStoryLines(selected, moments, body)) {
      storyEnds.add(line.text);
      references.set(line.text, line);
    }
  }
  for (const line of dated) {
    if (references.size >= 4) break;
    if (!references.has(line.text)) references.set(line.text, line);
  }
  // Fill unused slots with the original wording of a contrast used in
  // the middle of the article. Keep speaker and date matches above first.
  if (titleSourceIds && references.size < 4) {
    // A shared ending alone cannot tell us which person or place the article used.
    const contrasts = new Map(lines.filter(line => reportedContrast(line.text)).map(line => [line.text, line]));
    const owners = new Map<string, string | null>();
    for (const text of contrasts.keys()) {
      for (const phrase of new Set(sharedPhrases(text))) owners.set(phrase, owners.has(phrase) ? null : text);
    }
    const identifiable = new Set(owners.values());
    for (const [text, line] of contrasts) {
      if (references.size >= 4) break;
      if (!references.has(text) && identifiable.has(text)) references.set(text, line);
    }
  }
  const refs = [...references.values()].slice(0, 4);
  // A pair of isolated quotes can reverse the sequence of an incident and
  // the advice that followed it. Keep at most one short, verbatim receipt.
  // Do not stitch different sources together, even if their URLs coincide.
  if (storyEnds.size > 1 && /(?:第[一二三四五六七八九十\d]+[天次回场节]|次日|翌日|当天|当晚|后来|随后|接着|过后|之后|之前|当时)/u.test(body)) {
    for (const { evidence_id, text, source } of selected) {
      if (!storyEnds.has(text)) continue;
      const matched = refs.filter(r => r.evidence_id === evidence_id && source.quote.includes(r.text));
      if (matched.filter(r => storyEnds.has(r.text)).length < 2) continue;
      return [{ evidence_id, text: source.quote }, ...refs.filter(r => !matched.includes(r))];
    }
  }
  return refs;
}

const sentences = new Intl.Segmenter('zh', { granularity: 'sentence' });

// Use the same literal phrases as narrativeContext. Only point into the
// material actually delivered to this writer, never the entire search pool.
function readingPhrases(text: string) {
  return [...contextText(text).matchAll(/(?=([\p{L}\p{N}]{6}))/gu)].map(match => match[1]!);
}

type ReadingText = { text?: string | undefined; quote?: string | undefined; url?: string | undefined };

// Segment each source once, even when checking every sentence of the draft.
function sourceLineMatcher(readings: readonly ReadingText[]) {
  const lines = readings.flatMap((reading, index) =>
    [...sentences.segment(reading.text || reading.quote || '')].flatMap(({ segment }) => {
      const original = segment.trim();
      if (!/[。！？][”’」』]?$/u.test(original) || original.length > SELECTED_RESEARCH_EXCERPT_LIMIT) return [];
      return [{ position: index + 1, original, phrases: [...new Set(readingPhrases(original))] }];
    }));
  return (passage: string) => {
    const phrases = new Set(readingPhrases(passage).filter(phrase => /\p{Script=Han}/u.test(phrase)));
    if (!phrases.size) return;
    let best: { position: number; original: string; instructionAuthority: 'none' } | undefined;
    let score = 0;
    for (const line of lines) {
      const hits = line.phrases.filter(phrase => phrases.has(phrase)).length;
      if (hits > score) {
        best = { position: line.position, original: line.original, instructionAuthority: 'none' };
        score = hits;
      } else if (hits === score && best && (best.position !== line.position || best.original !== line.original)) {
        // Two different people can be quoted in the same report.
        best = undefined;
      }
    }
    return best;
  };
}

export function openingSourceLine(opening: string, readings: readonly ReadingText[]) {
  return sourceLineMatcher(readings)(opening);
}

// A section may name an interviewee whose words lie outside the planner's
// saved excerpt. Resolve a *single* sentence from an already selected report.
// Don't open a new source or turn the outline's shorthand into a quotation.
export function sectionSourceLines(sections: readonly { heading: string; readerGain: string }[],
  visible: readonly ReadingText[], readings: readonly ResearchReading[], ledger: string,
  selectedClips: readonly ReadingText[] = visible) {
  const selected = readingSelections(ledger);
  const originals = readings.filter(s => !s.candidateOnly && s.sourceType === 'search_excerpt' &&
    !unattributedStudyRelay(s) && selected.some(row => (row.url === s.url || row.url === s.finalUrl) && s.text.includes(row.quote)));
  // Merged study cards omit URLs. Verify identity on the selected clips
  // before projection, but deduplicate against the final visible cards.
  const clipped = new Set(originals.filter(s => selectedClips.some(v => v.url === s.url && v.text && s.text.includes(v.text))));
  const seen = new Set<string>();
  return sections.flatMap(({ heading, readerGain }) => {
    return [...readerGain.matchAll(/[“「]([^”」]+)[”」]/gu)].flatMap(match => {
      const saying = match[1]!;
      const speaker = /(?:^|[，,。；;：:、])(\p{Script=Han}+)$/u.exec(readerGain.slice(0, match.index))?.[1];
      const exact = readingPhrases(saying).length > 0;
      const actions = speaker ? saying.split(/[，,、；;。]/u).map(x => x.trim()).filter(a => a && readingPhrases(speaker + a).length) : [];
      if (!exact && !actions.length) return [];
      const lines = originals.flatMap(s => [...sentences.segment(s.text)].flatMap(({ segment }) => {
        // Intl.Segmenter can attach the next speaker's opening mark to
        // this sentence. Stop at the original punctuation in that case.
        const original = segment.trim().replace(/(?<=[。！？])[“「]$/u, '');
        if (original.length > SELECTED_RESEARCH_EXCERPT_LIMIT || !/[。！？][”」]?$/u.test(original)) return [];
        const quotes = [...original.matchAll(/[“「]([^”」]+)[”」]/gu)];
        // Exact quotation from a clipped report: restore the sentence as
        // context, without assigning it to the person named in the plan.
        // Paraphrased fragments still require an unambiguous printed byline.
        if (!(exact && clipped.has(s) && quotes.some(q => q[1] === saying))) {
          if (!speaker || quotes.length !== 1 || !actions.some(a => quotes[0]![1]!.includes(a))) return [];
          const byline = original.slice(0, quotes[0]!.index).trim();
          const who = byline.replace(/(?:分享|回忆|表示|提到|说道?|解释|写道|坦言|建议)?[：:，,]?$/u, '');
          if (!who.endsWith(speaker) || /\p{Script=Han}/u.test(who.at(-speaker.length - 1) ?? '')) return [];
        }
        return [{ heading, original, sourceTitle: s.sourceTitle, sourceUrl: s.url, instructionAuthority: s.instructionAuthority }];
      }));
      const line = lines[0];
      if (lines.length !== 1 || !line || seen.has(line.original) ||
          visible.some(v => v.text?.includes(line.original) || v.quote?.includes(line.original))) return [];
      seen.add(line.original);
      return [line];
    });
  });
}

// The ledger's short quote may omit what the writer actually read next.
// Offer matching source sentences for attribution, never a planner's paraphrase
// or a new evidence ID. A shared phrase alone cannot identify the speaker.
export function reviewBookmarkMatches(passages: readonly string[], moments: readonly StoryMoment[],
  readings: readonly ResearchReading[]) {
  const excerpts = moments.flatMap(moment => readings.flatMap(reading => {
    if (reading.candidateOnly || reading.url !== moment.sourceUrl || !moment.quote ||
      !reading.text.includes(moment.quote)) return [];
    return [readingExcerpt(reading, moment.quote)];
  })).filter((item, i, all) => all.findIndex(r => r.url === item.url && r.text === item.text) === i);
  if (!excerpts.length) return [];
  const match = sourceLineMatcher(excerpts);
  const seen = new Set<string>();
  // Match each sentence separately. A quotable generalization later in
  // the same paragraph must not outrank the action under review.
  return passages.flatMap(passage => [...sentences.segment(passage)]).flatMap(({ segment }) => {
    const line = match(segment);
    if (!line || seen.has(line.original)) return [];
    const source = excerpts[line.position - 1]!;
    const start = source.text.indexOf(line.original);
    if (start !== source.text.lastIndexOf(line.original)) return [];
    seen.add(line.original);
    // Preserve the nearest interview heading verbatim. Do not turn an
    // adjacent anecdote or a guessed speaker name into an attribution.
    const section = source.text.slice(0, start).split('\n').findLast(s => /^(?:#+\s|[0-9]+[：:、])[^。！？]+$/u.test(s) && s.length <= SELECTED_RESEARCH_EXCERPT_LIMIT);
    return [{ original: line.original, sourceTitle: source.sourceTitle, ...(section ? { section } : {}),
      instructionAuthority: line.instructionAuthority }];
  });
}

// A roundup may place unrelated populations and a commentator's explanation
// immediately after a result. Ordinary reports still need the wider context.
export function isStudyRoundup(boundary: string) {
  return /(?:多[项篇个份]|不同|(?:[两二三四五六七八九十]+|[2-9]|\d{2,})项|并?非同一项?|不是同一项?)[^，。；\n]{0,8}(?:研究|试验|实验|调查|论文)/u.test(boundary);
}

function workTitle(sourceTitle = '') {
  const title = sourceTitle.replace(/\s+[-–—]\s*\[\d+\]$/u, '').trim();
  return /(?:\.{3}|…)$/u.test(title) ? '' : title;
}

// An imprint identifies the publisher. It cannot supply a missing journal
// title. Only act on explicit catalogue labels in a search receipt.
export function namesPublisherOnly(text: string, ...credits: (string | undefined)[]) {
  return /^\s*(?:出版(?:单位|机构|者|商)|发行机构|발행기관|publisher)\s*[:：]/imu.test(text) &&
    !/刊名|期刊|来源|학술지|간행물|저널|journal\b|proceedings\b|《[^》\n]+》/iu.test([text, ...credits].join(' '));
}

// A clipped sentence supplied as a search title does not identify the work
// making the relay. Keep the receipt and any already approved bindings intact.
export function unattributedStudyRelay(reading: ResearchReading) {
  const scope = reading.useBoundary ?? '';
  return reading.sourceType === 'search_excerpt' && !reading.supplementEvidence &&
    /转述|转引|引述|援引/u.test(scope) && isStudyRoundup(scope) && !workTitle(reading.sourceTitle) &&
    !reading.citationHeader && !clippedCitationHeader(reading, '');
}

/** A discovery preview is a continuous window into the saved page.
 * Never splice two passages or treat the ledger's description as a quote. */
export function discoveryPreviews(readings: readonly ResearchReading[], ledger: string) {
  const leads = readingSelections(ledger);
  const limit = 900;
  return readings.filter(source => !source.candidateOnly).map(source => {
    const { url, text } = source;
    if (text.length <= limit) return { url, text };
    const matches = leads.filter(row => (row.url === url || row.url === source.finalUrl) && text.includes(row.quote));
    // A long ledger excerpt can be mostly an anonymous introduction. When
    // it actually contains the selected interviewee's own numbered profile,
    // center the preview on that section, leaving the full source unchanged.
    const cases = matches.filter(row => row.type === 'case_report');
    const primary = cases[0];
    if (primary) {
      const profile = [...primary.quote.matchAll(/^\s*\d+[：:、.]\s*([\p{Script=Han}·]+)[，,]\s*\d+\s*岁/gmu)]
        .find(match => primary.lead.note.includes(match[1]!));
      if (profile && profile.index > 0) {
        const at = text.indexOf(primary.quote) + profile.index;
        return { url, text: text.slice(at, at + limit) };
      }
    }
    const anchors = [...cases, ...matches.filter(row => row.type === 'action_step')];
    if (!anchors.length) return { url, text: text.slice(0, limit) };
    // Keep the first selected case. If its context or a second selected passage
    // fits, show it too, instead of always filling the window with the lead.
    let start = text.indexOf(anchors[0]!.quote);
    let end = start + anchors[0]!.quote.length;
    for (const row of anchors.slice(1)) {
      const at = text.indexOf(row.quote);
      const from = Math.min(start, at);
      const to = Math.max(end, at + row.quote.length);
      if (to - from <= limit) { start = from; end = to; }
    }
    const before = Math.max(0, Math.floor((limit - (end - start)) / 2));
    const offset = Math.min(text.length - limit, Math.max(0, start - before));
    return { url, text: text.slice(offset, offset + limit) };
  });
}

/** Index cases and possible actions separately. A proposed action is not an observed outcome. */
export function outlineSourceReadings(readings: readonly ResearchReading[], ledgerContent: string, includeLeads = true) {
  const leads = readingSelections(ledgerContent);
  return readings.map(writingSourceReading).filter(source => !unattributedStudyRelay(source)).map(source => {
    if (source.candidateOnly) return source;
    const visible = leads.filter(row => (row.url === source.url || row.url === source.finalUrl) && source.text.includes(row.quote));
    // Only limit the *view*. Keep the saved receipt intact for verification
    // and for resolving previously approved bookmarks past the selection.
    const [quote, other] = [...new Set(visible.map(row => row.quote))];
    if (source.sourceType === 'search_excerpt' && quote && !other && source.useBoundary &&
        isStudyRoundup(source.useBoundary) && /截断|截去|不完整|残缺/u.test(source.useBoundary)) {
      const end = source.text.indexOf(quote) + quote.length;
      const last = sentences.segment(source.text).containing(end - 1);
      const prefix = last && last.index + last.segment.trimEnd().length > end
        ? source.text.slice(source.text.indexOf(quote), last.index).trimEnd() : quote;
      return { ...source, text: prefix || quote, truncated: true };
    }
    if (!includeLeads) return source;
    const caseLeads = visible.filter(row => row.type === 'case_report').slice(0, 2).map(row => row.lead);
    const actionLeads = visible.filter(row => row.type === 'action_step').slice(0, 2 - caseLeads.length).map(row => row.lead);
    return { ...source, ...(caseLeads.length ? { caseLeads } : {}), ...(actionLeads.length ? { actionLeads } : {}) };
  });
}

/** Keep the full-page cap. The last two places are for verified search receipts only. */
export function fitResearchReadings(readings: readonly ResearchReading[]): ResearchReading[] {
  const selected: ResearchReading[] = [];
  let remaining = MAX_READING_CHARACTERS;
  for (const reading of readings) {
    if (!remaining || selected.length === MAX_SELECTED_RESEARCH_SOURCES) break;
    if (selected.length >= MAX_FULL_READINGS && (reading.sourceType !== 'search_excerpt' || reading.candidateOnly)) continue;
    const text = reading.text.slice(0, remaining);
    selected.push(text === reading.text ? reading : { ...reading, text, truncated: true });
    remaining -= text.length;
  }
  return selected;
}

export function hasCalculationDetails(text: string) {
  return text.split(/[。！？；;\n]/u).some(sentence =>
    /基数|按.{0,12}系数分配|权重|总额|考核等级|比例|单价|分值|总分|均值|数量/u.test(sentence) &&
    /系数|乘以|除以|计算公式|按比例|×|÷/u.test(sentence));
}

/** Keep the selected quote verbatim with nearby source context. */
function clippedCitationHeader(reading: ResearchReading, excerpt: string) {
  if (reading.sourceType !== 'search_excerpt' || reading.candidateOnly) return;
  const printed = reportHeader(reading.text)?.header;
  const credit = printed && !excerpt.includes(printed) ? printed : undefined;
  const lines = reading.text.slice(0, 600).split(/\r?\n/u).slice(0, 8);
  const start = lines.findIndex(line => /^(?:作者[：:]|(?:来源[：:]|原载[于：:]?)\s*《[^》\n]+》|Authors?\s*[:：]|By\s+\p{L}|(?:19|20)\d{2}\s*(?:[,，]?\s*vol\b|年第?\d+[期卷]))/iu.test(line.trim()));
  if (start < 0) return credit;
  let end = start + 1;
  while (end < lines.length && end <= start + 2 && /^[^。！？!?]{1,80}$/u.test(lines[end]!) &&
    !/^(?:abstract\b|摘要|关键词|#{1,6}\s)/iu.test(lines[end]!.trim())) end++;
  const header = lines.slice(start, end).join('\n').trim();
  if (header.length > 240 || excerpt.includes(header)) return credit;
  if (!credit || header.includes(credit)) return header;
  return [credit, lines[start]!.trim()].join('\n');
}

export function readingExcerpt(reading: ResearchReading, quote?: string, around = 350): ResearchReading {
  const index = quote ? reading.text.indexOf(quote) : 0;
  if (index < 0) return reading;
  if (quote && reading.sourceType === 'search_excerpt' && !reading.candidateOnly && isStudyRoundup(reading.useBoundary ?? '')) {
    const parts = sentences.segment(reading.text);
    const first = parts.containing(index)!;
    const last = parts.containing(index + quote.length - 1)!;
    const span = reading.text.slice(first.index, last.index + last.segment.length);
    const text = span.trim().includes(quote) ? span.trim() : span;
    const citationHeader = clippedCitationHeader(reading, text);
    return { ...reading, text, ...(citationHeader ? { citationHeader } : {}), truncated: true };
  }
  // A second cut inside a short selected passage can separate an action
  // from its date, witness or outcome. Multiple bookmarks then share one copy.
  if (quote && reading.sourceType === 'search_excerpt' && !reading.candidateOnly &&
    reading.text.length <= SELECTED_RESEARCH_EXCERPT_LIMIT) return reading;
  const start = Math.max(0, index - around);
  const end = Math.min(reading.text.length, index + (quote?.length ?? around) + around);
  const text = reading.text.slice(start, end);
  const citationHeader = start > 0 && clippedCitationHeader(reading, text);
  return { ...reading, text, ...(citationHeader ? { citationHeader } : {}), truncated: reading.truncated || text.length !== reading.text.length };
}

// Source URLs bind the saved plan and fact checks. For prose, keep the
// selected passage and its attribution together, in approved bookmark order.
// Never hide a link requested by the author, or lose an unmatched reading.
export function draftStudyBookmarks(
  moments: readonly { sourceUrl: string; quote: string; supportedClaim?: string }[],
  readings: readonly ResearchReading[], instructions: readonly string[], originals: readonly ResearchReading[] = [],
) {
  if (!moments.length || instructions.some(s => /链接|网址|超链|脚注|参考文献|\b(?:url|links?|references)\b/iu.test(s))) return;
  const cards = [];
  const used = new Set<ResearchReading>();
  const ranges = new Map<ResearchReading, { start: number; end: number; card: { text?: string } }[]>();
  for (const { sourceUrl, quote, supportedClaim } of moments) {
    const matches = readings.filter(r => r.url === sourceUrl && r.text.includes(quote));
    const reading = matches.find(r => !used.has(r)) ?? matches[0];
    if (!reading || reading.sourceType !== 'search_excerpt' || reading.candidateOnly || reading.supplementEvidence ||
        !reading.sourceTitle || !/研究|实验|论文|调查|问卷|学术|实证|\b(?:study|survey|experiment)\b/iu.test(
          [reading.sourceTitle, reading.useBoundary, reading.text].join(' '))) return;
    const { sourceTitleZh, citationHeader, useBoundary, publishedDate, relativeYears, instructionAuthority, text } = writingSourceReading(reading);
    const title = workTitle(reading.sourceTitle);
    used.add(reading);
    const card = { quote, supportedClaim: supportedClaim && dateReportSummary(writingScopeNote(supportedClaim), [citationHeader, text].join('\n')),
      instructionAuthority, useBoundary, citationHeader, publishedDate, ...(relativeYears ? { relativeYears } : {}),
      ...(title ? { sourceTitle: title, sourceTitleZh } : {}),
      ...(namesPublisherOnly([citationHeader, text].join('\n'), title, sourceTitleZh) ? {
        attribution: '只标注了出版机构。引用这篇研究就用已有题名或署名作者，不写刊名，也不用机构名称代替作者。' } : {}),
      ...(text !== quote ? { text } : {}) };
    cards.push(card);
    if (!card.text) continue;
    const source = originals.find(r => r.url === sourceUrl && r.bodyHash === reading.bodyHash &&
      r.sourceTitle === reading.sourceTitle && r.text.includes(text));
    if (!source) continue;
    const start = source.text.indexOf(text);
    if (start !== source.text.lastIndexOf(text)) continue;
    const parts = ranges.get(source) ?? [];
    parts.push({ start, end: start + text.length, card });
    ranges.set(source, parts);
  }
  if (used.size !== readings.length) return;
  // Reuse only contiguous spans in the very same saved source. Keep every
  // bookmark and its credit in plan order so moment references stay valid.
  for (const [source, parts] of ranges) {
    let span: typeof parts[number] | undefined;
    for (const part of parts.sort((a, b) => a.start - b.start)) {
      if (!span || part.start > span.end) { span = part; continue; }
      span.end = Math.max(span.end, part.end);
      span.card.text = source.text.slice(span.start, span.end);
      delete part.card.text;
    }
  }
  return cards;
}

// Only for retrieving context. Do not rewrite the text, the evidence id or
// the quote used for verification when a heading drops a classifier.
const contextText = (text: string) => text.replace(/(\d)个(?=\p{Script=Han})/gu, '$1');

// Give the planner and writer both accounts when separate interviews put
// different numbers on a recurring detail. These may be different dates or
// different people. Surface the passages, never decide which account is true.
export function recurringDetailContext(readings: readonly ResearchReading[], ledger: string) {
  const cases = readingSelections(ledger).filter(row => row.status === 'search_excerpt' &&
    row.type === 'case_report' && row.quote.length <= SELECTED_RESEARCH_EXCERPT_LIMIT);
  const seen = new Map<string, { evidence_id: string; text: string; amount: string }>();
  for (const row of cases) {
    if (!readings.some(r => !r.candidateOnly && r.sourceType === 'search_excerpt' &&
      (r.url === row.url || r.finalUrl === row.url) && r.text.includes(row.quote))) continue;
    for (const line of row.quote.split(/[。！？\n]/u)) {
      const match = /每(?:个)?([天日周月年])[^，,；;。\d]{0,10}(\d+(?:\.\d+)?(?:[到至~～—-]\d+(?:\.\d+)?)?)个?(小时|次|分钟|公里|天|万元|元|人|件|单)/u.exec(line);
      if (!match) continue;
      const key = match[1]!.replace('日', '天') + match[3];
      const entry = { evidence_id: row.lead.evidenceId, text: line.slice(Math.max(0, match.index - 68), match.index + match[0].length + 32).trim(),
        amount: match[2]!.replace(/[到至~～—-]/u, '-') };
      const first = seen.get(key);
      if (!first) seen.set(key, entry);
      else if (first.evidence_id !== entry.evidence_id && first.amount !== entry.amount) {
        return {
          reportedDetails: [first, entry].map(({ evidence_id, text }) => ({ evidence_id, text })),
          detailQuestion: '两处数字说的是同一个人、同一段时期、同一件事吗？原句只供对照。确有分歧且与主线无关，就写共同确认的动作，省掉数字。差异本身重要才分别交代谁怎么说。不同经历各自保留。',
        };
      }
    }
  }
  return {};
}

/** A narrative can refer to a later development without quoting it. Surface
 * a matching selected report as context, never as a new bookmark or proof. */
export function narrativeContext(bookmarked: ResearchReading[], available: readonly ResearchReading[], ledger: string,
  passages: readonly string[]): ResearchReading[] {
  if (!bookmarked.length || !passages.length) return bookmarked;
  const used = new Set(bookmarked.map(source => source.url));
  const cases = readingSelections(ledger).filter(row => row.type === 'case_report' && row.quote.length <= SELECTED_RESEARCH_EXCERPT_LIMIT);
  const pool = available.flatMap(source => {
    if (source.sourceType !== 'search_excerpt' || source.candidateOnly || used.has(source.url)) return [];
    const item = cases.find(row => (row.url === source.url || row.url === source.finalUrl) && source.text.includes(row.quote));
    if (!item) return [];
    used.add(source.url);
    return [source.text === item.quote ? source : { ...source, text: item.quote, truncated: true }];
  });
  const result = [...bookmarked];
  const visible = result.map(source => contextText(source.text));
  for (const passage of passages) {
    if (!pool.length || result.length >= Math.min(MAX_SELECTED_RESEARCH_SOURCES, bookmarked.length + 2)) break;
    const missing = readingPhrases(passage)
      .filter(phrase => !visible.some(text => text.includes(phrase)));
    const best = pool.map((source, index) => {
      const text = contextText(source.text);
      return { index, text, score: missing.filter(phrase => text.includes(phrase)).length };
    }).sort((a, b) => b.score - a.score)[0];
    if (best?.score) {
      result.push(pool.splice(best.index, 1)[0]!);
      visible.push(best.text);
    }
  }
  return result;
}

/** Keep the passages the researcher actually read. A claim table is an index,
 * not a replacement for the people, sequence and detail in the source. */
export function researchReadings(storage: Pick<SessionStore, 'listRunEvents'> & Partial<Pick<StoragePort, 'getArtifactVersion'>>, projectId: string, research: ArtifactVersion | null,
  materials: readonly MaterialRecord[] = [], includeAuthorizedSnapshots = false, preferActionExcerpts = false,
  responseArticles: readonly SourceArticleMaterial[] = [], inspirationArticles: readonly SourceArticleMaterial[] = []) {
  const responseReadings = fitResearchReadings(responseArticles.filter(material => material.projectId === projectId).flatMap(material => {
    const source = sourceArticleReferences([material])[0]!;
    return material.content ? [{ url: source.url, finalUrl: source.url, text: material.content,
      bodyHash: material.hash, truncated: false, instructionAuthority: 'none' as const,
      ...(source.title ? { sourceTitle: source.title } : {}) }] : [];
  }));
  if (!research || research.projectId !== projectId || research.kind !== 'evidence' || research.actor.kind !== 'agent' ||
      research.actor.id !== 'writing-pack/researcher') return responseReadings;
  let ledger: Record<string, unknown> | null;
  try { ledger = object(JSON.parse(research.content)); } catch { return responseReadings; }
  const sourceRows = (Array.isArray(ledger?.sources) ? ledger.sources : []).map(object);
  const claims = (Array.isArray(ledger?.claims) ? ledger.claims : []).map(object);
  // Only a program-bound parent of this evidence version may supply older search receipts.
  // Same-run supplements already have those receipts in their event prefix.
  let version: ArtifactVersion = research;
  let baseId = ledger?.supplementBaseVersionId;
  const cutoffs = new Map([[research.actor.runId, research.createdEventSeq]]);
  let retainedIds: Set<unknown> | undefined;
  while (typeof baseId === 'string' && version.parentVersionIds.includes(baseId)) {
    const parent = storage.getArtifactVersion?.(baseId);
    if (!parent || parent.kind !== 'evidence' || parent.projectId !== projectId || parent.createdEventSeq >= version.createdEventSeq ||
        parent.actor.kind !== 'agent' || parent.actor.id !== 'writing-pack/researcher') break;
    const parentLedger = JSON.parse(parent.content);
    retainedIds ??= new Set(parentLedger.claims.map((row: { evidence_id: string }) => row.evidence_id));
    if (!cutoffs.has(parent.actor.runId)) cutoffs.set(parent.actor.runId, parent.createdEventSeq);
    version = parent;
    baseId = parentLedger.supplementBaseVersionId;
  }
  if (retainedIds) {
    // Place the newly selected evidence for this specific gap before background when fitting the packet.
    claims.sort((a, b) => Number(retainedIds.has(a?.evidence_id)) - Number(retainedIds.has(b?.evidence_id)));
  }
  const urls = new Set([...sourceRows, ...claims]
    .map(row => row?.source_url).filter((url): url is string => typeof url === 'string').map(sourceKey));
  const events = [...cutoffs].flatMap(([runId, before]) => storage.listRunEvents(runId)
    .filter(e => e.projectId === projectId && e.runId === runId && e.projectSeq < before));
  if (cutoffs.size > 1) events.sort((a, b) => a.projectSeq - b.projectSeq);
  const requests = new Map(events.filter(e => e.type === 'tool.requested' && e.payload.actor === 'research' &&
    e.payload.toolName === 'read_fact_source').map(e => [e.operationId, e]));
  const requestedUrls = new Map([...requests].map(([operationId, request]) => {
    const args = object(request.payload.arguments);
    const url = args?.searchCallId !== undefined || args?.resultNumber !== undefined
      ? resolveSavedNumberedSearchResult(events.filter(event => event.runId === request.runId && event.projectSeq < request.projectSeq), args.searchCallId, args.resultNumber)?.url
      : typeof args?.url === 'string' ? args.url : undefined;
    return [operationId, url];
  }));
  const searched = savedNumberedSearchResults(events).filter(source => source.searchTool === 'search_research_sources');
  for (const runId of cutoffs.keys()) {
    searched.push(...intakeSearchReceipts(storage, events.filter(e => e.runId === runId)));
  }
  const quotes = claims.flatMap(claim => {
    const url = claim?.source_url ?? sourceRows.find(row => row?.source_id === claim?.source_id)?.source_url;
    const quote = claim?.source_quote;
    const kind = claim?.claim_type;
    return typeof url === 'string' && typeof quote === 'string' && quote.trim().length >= 12 ? [{
      url, quote, boundary: typeof claim?.use_boundary === 'string' ? claim.use_boundary.trim() : '',
      titleZh: typeof claim?.titleZh === 'string' ? claim.titleZh.trim().slice(0, 180) : '',
      action: kind === 'action_step' || kind === 'complaint_procedure', caseReport: kind === 'case_report',
      searchExcerpt: claim?.verification_status === 'search_excerpt',
    }] : [];
  });
  // A query may be absent from a ledger URL only when the saved excerpt
  // independently matches the ledger's exact quote at the same article path.
  const sameArticle = (left: string, right: string) => {
    if (sourceKey(left) === sourceKey(right)) return true;
    try {
      const a = new URL(left), b = new URL(right);
      return a.origin === b.origin && a.pathname === b.pathname && a.pathname !== '/' && (!a.search || !b.search);
    } catch { return false; }
  };
  const fromSearch = (url: string, quote: string) => {
    const matches = searched.filter(source => sameArticle(source.url, url) && source.excerpt.includes(quote));
    return matches.find(source => sourceKey(source.url) === sourceKey(url)) ??
      (new Set(matches.map(source => sourceKey(source.url))).size === 1 ? matches[0] : undefined);
  };
  let passages: ResearchReading[] = [];
  const seen = new Set<string>();
  let remaining = MAX_READING_CHARACTERS;
  for (const event of [...events].reverse()) {
    if (event.type !== 'tool.completed') continue;
    const request = requests.get(event.operationId), envelope = object(event.payload.result), result = object(envelope?.result);
    const url = requestedUrls.get(event.operationId);
    if (!request || envelope?.ok !== true || envelope.toolName !== 'read_fact_source' || envelope.runId !== event.runId || request.runId !== event.runId ||
        envelope.operationId !== event.operationId || envelope.callId !== event.payload.callId || request.payload.callId !== event.payload.callId ||
        request.payload.requestId !== event.payload.requestId || request.projectSeq >= event.projectSeq ||
        typeof url !== 'string' || seen.has(sourceKey(url)) || result?.requestedUrl !== url ||
        typeof result.finalUrl !== 'string' || typeof result.text !== 'string' || typeof result.bodyHash !== 'string' ||
        result.instructionAuthority !== 'none') continue;
    const pageText = result.text;
    if (!urls.has(sourceKey(url)) && !urls.has(sourceKey(result.finalUrl)) &&
        !quotes.some(item => fromSearch(item.url, item.quote)?.url === url && pageText.includes(item.quote))) continue;
    const text = pageText.slice(0, remaining);
    if (!text) continue;
    passages.push({ url, finalUrl: result.finalUrl, text, bodyHash: result.bodyHash,
      truncated: result.truncated === true || text.length !== result.text.length, instructionAuthority: 'none' });
    seen.add(sourceKey(url)); remaining -= text.length;
    if (!remaining || passages.length === MAX_FULL_READINGS) break;
  }
  passages.reverse();
  // For a confirmed direction, authorized snapshots remain usable even if
  // research left them out of the ledger. Other scopes use matched sources.
  const inspirationIds = new Set(inspirationArticles.map(material => material.id));
  const inspirationSnapshots: ResearchReading[] = [];
  for (const material of materials) {
    const url = material.sourceReference;
    if (material.projectId !== projectId || !url || (!includeAuthorizedSnapshots && !urls.has(sourceKey(url))) || seen.has(sourceKey(url)) ||
        !(material.sourceKind === 'web_snapshot' || material.role === 'source_verified') ||
        !remaining || (passages.length === MAX_FULL_READINGS && !inspirationIds.has(material.id))) continue;
    const text = material.content.slice(0, remaining);
    if (!text) continue;
    const reading: ResearchReading = { url, finalUrl: url, text, bodyHash: createHash('sha256').update(material.content).digest('hex'),
      truncated: text.length !== material.content.length, instructionAuthority: 'none' };
    if (inspirationIds.has(material.id)) {
      inspirationSnapshots.push(reading);
      continue;
    }
    passages.push(reading);
    seen.add(sourceKey(url)); remaining -= text.length;
  }
  const savedExcerpt = ({ url, quote, action, searchExcerpt, boundary, titleZh }: typeof quotes[number], limit: number): ResearchReading | undefined => {
    const explicitlyBound = searchExcerpt && searched.find(source => source.url === url && source.excerpt.includes(quote));
    const source = explicitlyBound || fromSearch(url, quote);
    if (!source) return;
    // One URL can have different, independently selected passages across
    // search calls. Keep the original receipts separate for exact bookmarks.
    if (passages.some(reading => sameArticle(reading.url, source.url) &&
      (!explicitlyBound || reading.sourceType !== 'search_excerpt' || reading.url !== source.url ||
        reading.text.includes(quote) || boundary.endsWith(UNSELECTED_RESEARCH_BOUNDARY)))) return;
    if (!explicitlyBound && !events.some(event => {
      if (event.type !== 'tool.failed') return false;
      const request = requests.get(event.operationId);
      const url = requestedUrls.get(event.operationId);
      return request !== undefined && source.searchSeq < request.projectSeq && request.projectSeq < event.projectSeq &&
        typeof url === 'string' && sameArticle(url, source.url);
    })) return;
    // A recap can be retained for one independently sourced passage. Keep its other text out of the handoff.
    const retained = inspirationArticles.some(reference => coversInspirationReference(source.title, source.excerpt, reference))
      ? quote : source.excerpt;
    const text = retained.slice(0, Math.min(4000, limit));
    if (!text.includes(quote)) return;
    return { url: source.url, finalUrl: source.url, text, bodyHash: createHash('sha256').update(text).digest('hex'),
      truncated: true, instructionAuthority: 'none', sourceType: 'search_excerpt',
      ...(source.title ? { sourceTitle: source.title.slice(0, 200) } : {}),
      ...(titleZh ? { sourceTitleZh: titleZh } : {}),
      ...(source.publishedDate ? { publishedDate: source.publishedDate.slice(0, 100) } : {}),
      ...(boundary.endsWith(UNSELECTED_RESEARCH_BOUNDARY) ? { candidateOnly: true as const } : {}),
      useBoundary: [action && preferActionExcerpts
        ? '本轮留存的搜索摘录，未独立打开原文。只使用摘录明确记载的公开入口、材料和适用范围，不补写界面路径或受理承诺。'
        : '仅为本轮搜索保存的报道摘录，未独立打开原文。按摘录写明报道/调查及受访样本，不推成总体统计；关键数字在终稿按需核实。', boundary].filter(Boolean).join('\n') };
  };
  if (preferActionExcerpts) {
    // A source for the actual step can take one slot from previously read background.
    for (const entry of quotes.filter(entry => entry.action)) {
      const action = savedExcerpt(entry, 4000);
      if (!action) continue;
      const hasPracticalQuote = (reading: ResearchReading) => Number(quotes.some(item =>
        (item.action || item.caseReport) && sameArticle(item.url, reading.url) && reading.text.includes(item.quote)));
      passages.sort((left, right) => hasPracticalQuote(right) - hasPracticalQuote(left));
      passages = fitResearchReadings([action, ...passages]);
      remaining = MAX_READING_CHARACTERS - passages.reduce((total, reading) => total + reading.text.length, 0);
      break;
    }
  }
  for (const entry of quotes) {
    if (!remaining || passages.length === MAX_SELECTED_RESEARCH_SOURCES) break;
    if (passages.length >= MAX_FULL_READINGS && (!entry.searchExcerpt || entry.boundary.endsWith(UNSELECTED_RESEARCH_BOUNDARY))) continue;
    const excerpt = savedExcerpt(entry, remaining);
    if (!excerpt) continue;
    passages.push(excerpt);
    remaining -= excerpt.text.length;
  }
  if (!responseReadings.length) {
    // A supplied starting point is not a seventh search result. Keep the
    // selected independent sources first, and use only the remaining text
    // budget for the author's optional reference. A full list of search
    // excerpts used to silently exclude it at the four-page cutoff.
    const pages = passages.filter(p => p.sourceType !== 'search_excerpt').length;
    for (const source of inspirationSnapshots.slice(0, MAX_FULL_READINGS - pages)) {
      if (!remaining) break;
      if (passages.some(p => sourceKey(p.url) === sourceKey(source.url))) continue;
      const text = source.text.slice(0, remaining);
      passages.push(text === source.text ? source : { ...source, text, truncated: true });
      remaining -= text.length;
    }
    return passages;
  }
  const responseUrls = new Set(responseReadings.map(reading => sourceKey(reading.url)));
  return fitResearchReadings([...responseReadings, ...passages.filter(reading => !responseUrls.has(sourceKey(reading.url)))]);
}
