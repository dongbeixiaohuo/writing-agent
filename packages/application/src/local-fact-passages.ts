import type { SessionStore } from '../../runtime/session/src/index.js';
import type { StoragePort } from '../../writing-core/src/index.js';
import type { FactPreparation } from './fact-context.js';
import { chooseFactGapWindows, type FactWindow } from './fact-evidence-windows.js';
import { savedNumberedSearchResults, searchDayHint } from './fact-search.js';
import { criticalOutlineReceipt } from './research-supplement.js';
import { intakeSearchReceipts } from './intake-research.js';
import { articleSentences, factValues, listFactDurations, sharesFactContext, type LedgerEntry } from './fact-ledger-comparison.js';
import type { PrewritingAssessment } from './prewriting.js';

type Store = Pick<StoragePort, 'getArtifactVersion' | 'getMaterial'> & Pick<SessionStore, 'listRunEvents'>;
type Claim = FactPreparation['claims'][number];
type Source = Omit<FactWindow, 'claimId' | 'start'>;
type FocusClaim = Pick<Claim, 'claimText' | 'articleQuote' | 'suggestedQuery'>;
type FocusSource = Pick<Source, 'url' | 'sourceLabel' | 'localKind' | 'text'>;
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
const sentences = new Intl.Segmenter('zh', { granularity: 'sentence' });

// Keep the exact correction anchor separate from the antecedent of a reported statement.
export function attributionContext(body: string, quote: string) {
  if (!/^(?:他|她|对方|这位|这名|该名|这人|此人|这家|该公司|后者|前者|当事人|其中一人|(?:he|she|they)\b)/iu.test(quote)) return;
  const index = body.indexOf(quote);
  if (index <= 0 || index !== body.lastIndexOf(quote)) return;
  const before = body.slice(0, index).split(/\r?\n[ \t]*\r?\n/u).at(-1)?.trim();
  if (!before) return;
  const context = [...sentences.segment(before)].slice(-2).map(s => s.segment).join('');
  return context.length <= 300 ? context : undefined;
}

const stop = new Set('about across after also among and are article as at authors based between both by can does each even first for from had has have how into its may more most new not of on one only or other our out over paper rather research said say study than that the their there these they this those through two under use was were what when which while will with without work working would 以及 一个 他们 作者 关于 其中 研究 这项 文章 提出 认为 表示 发现 进行 相关 如何 之间'.split(' '));

function words(text: string) {
  const normalized = text.replace(/《[^》]*》/gu, title => ' '.repeat(title.length)).toLowerCase();
  const segments = Array.from(segmenter.segment(normalized))
    .flatMap(({ segment, index }) => {
      if (stop.has(segment) || !(/\p{Script=Han}{2}/u.test(segment) || /^[a-z][a-z0-9-]{2,}$/u.test(segment))) return [];
      // Simple suffix normalization increases recall without substituting different words.
      const term = /^[a-z]{4,}$/u.test(segment)
        ? segment.replace(/(?:ological|ical|ization|ations?|ments?|ings?|ties|ed|es|s)$/u, '').replace(/([a-z]{2,})our$/u, '$1or') : segment;
      return [{ term, index }];
    });
  // Keep the unit available for retrieval. The number itself may be wrong in the draft.
  return [...segments, ...[...normalized.matchAll(/\d\s*[%％]/gu)].map(match => ({ term: 'percent', index: match.index }))]
    .sort((a, b) => a.index - b.index);
}

const countryRegistries = new Set(['ac', 'co', 'com', 'edu', 'go', 'gob', 'gov', 'mil', 'net', 'or', 'org']);

function organizationDomain(url: string) {
  try {
    const address = new URL(url);
    if (address.protocol !== 'https:' && address.protocol !== 'http:') return;
    const labels = address.hostname.toLowerCase().replace(/\.$/u, '').split('.');
    const registry = labels.at(-2);
    const countryLevel = labels.at(-1)?.length === 2 && registry && countryRegistries.has(registry);
    return countryLevel ? labels.at(-3) : registry;
  } catch { return undefined; }
}

function namedAcronyms(text: string) {
  return Array.from(text.matchAll(/\b[A-Z]{3,}[A-Z0-9]*\b/gu), match => match[0].toLowerCase());
}

function namedSourceDomains(text: string) {
  return Array.from(text.matchAll(/\b[A-Z](?:[A-Z0-9]{2,}|[a-zA-Z]{3,})\b/gu), match => match[0].toLowerCase());
}

function explicitPublisher(text: string) {
  // Organization names appear alongside attribution or as the report's subject.
  const match = text.match(/(?:^|[。；：“，、\s])([A-Z]{3,})(?=\s*(?:在|的?(?:工作论文|更新|研究|报告|统计|公告)|发布|提出|指出|称|表示|\d{4}\s*年))/u);
  return match?.[1]?.toLowerCase();
}

const normalizedTitle = (title: string) => title.replace(/\s+/gu, '').toLowerCase();
const qualifier = /未必|不一定|不必然|不等于|不代表|即使|即便|尽管|可能|没有测到|未测到|区分[^。]{0,35}(?:情形|类别|概念)|\b(?:could|might|unless|although|always|never|null|without)\b|\bmay(?![\s,/-]+\d)\b|\beven if\b|\b(?:does|did|will|can) not\b/iu;
const conditional = /\b(?:if|unless|except|although|without)\b|即使|即便|除非|否则|尽管/iu;
const explicitQualification = /\b(?:may|might|could|can)\b[^.!?]{0,25}\b(?:may|might|could|can) not\b|\b(?:even if|not necessarily|not equivalent)\b|未必|不一定|不必然|不等于|不代表/iu;

function focusFor(claim: FocusClaim, sources: readonly FocusSource[], preferredUrls: readonly string[] = []) {
  // A reporting byline is not the work's title. Only relax this match
  // within the claim's selected URLs; preserve any named work that follows.
  const byline = preferredUrls.length && /^(?:据|根据|按照)?《[^《》\n]+(?:报|刊|新闻|新聞|通讯社|杂志)》(?=的?(?:转述|转载|报道|援引|记者|刊发))/u.exec(claim.claimText);
  const title = claim.claimText.slice(byline ? byline[0].length : 0).match(/《([^》]+)》/u)?.[1];
  const domains = new Set(sources.map(source => organizationDomain(source.url)));
  const asserted = explicitPublisher(claim.claimText) ?? explicitPublisher(claim.articleQuote);
  const named = namedSourceDomains(claim.claimText + ' ' + claim.articleQuote).find(word => domains.has(word));
  const publisher = asserted ?? named;
  const hintPublisher = !publisher ? namedAcronyms(claim.suggestedQuery ?? '').find(word => domains.has(word)) : undefined;
  const identifiers = [...new Set((claim.claimText + ' ' + claim.articleQuote).match(/\b(?:19|20)\d{2}\b/gu) ?? [])];
  const native = new Set(words(claim.claimText).map(word => word.term).filter(term => term !== publisher));
  const draft = new Set(words(claim.articleQuote).map(word => word.term).filter(term => term !== publisher));
  const hints = [...new Set(words(claim.suggestedQuery ?? '').map(word => word.term)
    .filter(term => term !== publisher && term !== hintPublisher))];
  const study = /(?:研究|论文|调查|统计|调研|报告|更新)(?:[，的]|限于|在|认为|采用|以|发现|称|中|结果|结论|样本|对象|范围|未|没有|使用)|(?:相关|该|这项|一项|上述|早期)(?:[\p{Script=Han}]{0,7})(?:研究|论文|调查|统计|调研|报告)/u.test(claim.claimText);
  return { publisher, hintPublisher, byline: !!byline, title: title && normalizedTitle(title), native, draft, hints, identifiers,
    study, preferredUrls,
    qualified: qualifier.test(claim.claimText) };
}
type Focus = ReturnType<typeof focusFor>;
type Word = ReturnType<typeof words>[number];

// Search receipts can contain several numbered speakers, with a translated
// bookmark starting in the middle of a reply. Keep the literal surrounding
// turns, including their labels, without manufacturing a composite quotation.
const speakerStart = /(?:^|(?<=[\r\n。！？"”」]))[ \t]*(?:(?:受访者|访谈对象|参与者|被访者|participant|respondent|interviewee|speaker)[ \t#-]*(?:[a-z]{0,4}\d{1,5}|[a-z甲乙丙丁戊己庚辛壬癸一二三四五六七八九十])|[a-z]{1,4}[-_]?\d{1,5}(?=[ \t]*[:：][ \t]*["“「‘]))[ \t]*[:：]/giu;
export function interviewTurns(text: string) {
  const tags = [...text.matchAll(speakerStart)];
  return tags.map((tag, i) => {
    const start = tag.index + tag[0].length;
    const rest = text.slice(start, tags[i + 1]?.index).trim();
    // Unlabelled analysis between two quotes isn't part of either answer.
    const end = ({ '"': '"', '“': '”', '「': '」', '‘': '’' } as Record<string, string>)[rest.charAt(0)];
    const close = end ? rest.indexOf(end, 1) : -1;
    return { speaker: tag[0].slice(0, -1).trim(), text: close < 0 ? rest : rest.slice(1, close) };
  });
}

/** Use literal source spans, never a model-supplied participant number. */
export function quoteAttribution(text: string, contextQuote?: string | null, reportedQuote?: string | null) {
  const turns = interviewTurns(text);
  function speakerOf(span?: string | null) {
    if (!span || span.trim().length < 4) return;
    const speakers = new Set(turns.filter(t => t.text.includes(span.trim())).map(t => t.speaker));
    return speakers.size === 1 ? [...speakers][0] : undefined;
  }
  if (contextQuote && reportedQuote && (contextQuote.includes(reportedQuote) || reportedQuote.includes(contextQuote))) return {};
  return { contextSpeaker: speakerOf(contextQuote), quoteSpeaker: speakerOf(reportedQuote) };
}

function withSpeakerLabels(w: FactWindow, source: Source): FactWindow {
  const end = w.start + w.text.length;
  const turns = [...source.text.matchAll(speakerStart)];
  const speaker = turns.findLastIndex(turn => turn.index <= w.start);
  if (speaker < 0 || end - turns[speaker]!.index > 1200) return w;
  // Include nearby contrasting accounts, but never truncate the selected
  // sentence to fit them. Keep the receipt offsets valid for submission.
  let start = turns[speaker]!.index;
  for (let i = speaker - 1; i >= Math.max(0, speaker - 2); i--) {
    if (end - turns[i]!.index > 1200) break;
    start = turns[i]!.index;
  }
  const close = source.text.slice(end, end + 1);
  const finish = end - start < 1200 && /["”」’]/u.test(close) ? end + 1 : end;
  return { ...w, start, text: source.text.slice(start, finish) };
}

function sourceMatches(focus: Focus, source: FocusSource) {
  if (focus.byline && (!focus.preferredUrls.includes(source.url) || source.localKind !== 'research')) return false;
  if (focus.publisher && organizationDomain(source.url) !== focus.publisher) return false;
  if (!focus.title && focus.study && source.localKind === 'material') return false;
  return !focus.title || normalizedTitle(source.sourceLabel ?? source.text.slice(0, 180)).includes(focus.title);
}

function hasBoundPublisher(focus: Focus, source: FocusSource) {
  if (focus.publisher) return true;
  if (focus.hintPublisher && organizationDomain(source.url) !== focus.hintPublisher) return false;
  return focus.preferredUrls.includes(source.url) || !!focus.hintPublisher && focus.identifiers.some(id => source.text.includes(id));
}

function passageQuery(focus: Focus, source: FocusSource) {
  const titleWords = new Set(words(source.sourceLabel?.split('\n', 1)[0] ?? '').map(word => word.term));
  const locator = focus.hints.filter(term => !titleWords.has(term) || focus.native.has(term));
  return locator.length >= 4 ? locator : focus.hints;
}

function passageScore(focus: Focus, source: FocusSource, query: readonly string[], text: string, hits: readonly Word[], weight: (term: string) => number) {
  const present = new Set(hits.map(hit => hit.term));
  const native = [...focus.native].filter(term => present.has(term));
  const draft = [...focus.draft].filter(term => present.has(term));
  const hints = query.filter(term => present.has(term));
  const direct = native.length >= 3 || source.localKind === 'material' &&
    (native.length >= 2 && draft.length >= 3 || !!focus.title && native.length >= 2);
  // A translation hint only locates text. It needs authorship and a cluster
  // of several words inside the passage before the judge is asked to read it.
  const specific = query.slice(Math.floor(query.length / 2));
  const near = hits.filter(hit => hints.includes(hit.term));
  const clustered = near.some(hit => {
    const group = new Set(near.filter(other => other.index >= hit.index && other.index - hit.index <= 225).map(other => other.term));
    const targetHits = specific.filter(term => group.has(term)).length;
    const quantity = focus.native.has('percent') && group.has('percent');
    return group.size >= 3 && targetHits >= (specific.length >= 4 && !quantity ? 3 : 2);
  });
  const qualifiedPassage = !focus.qualified || (focus.publisher || focus.preferredUrls.includes(source.url)
    ? qualifier.test(text) : explicitQualification.test(text));
  const located = source.localKind !== 'material' && hasBoundPublisher(focus, source) &&
    hints.length >= Math.min(5, Math.max(4, query.length - 1)) && clustered && qualifiedPassage;
  // A model-suggested ledger row narrows retrieval to its own saved URL. A
  // cluster of specific terms in the original can then locate a translated claim.
  const genericLocator = /^(?:ubi|basic|income|univers(?:al)?|experiment|result|report|study|research|data)$/u;
  const scoped = source.localKind === 'research' && focus.preferredUrls.includes(source.url) && near.some(hit => {
    const close = new Set(near.filter(other => other.index >= hit.index && other.index - hit.index <= 240).map(other => other.term));
    return close.size >= 4 && [...close].filter(term => !genericLocator.test(term)).length >= 2;
  });
  if (!direct && !located && !scoped) return 0;

  const hintWeight = hints.reduce((sum, term) => sum + weight(term) * (specific.includes(term) ? 1.7 : 0.65), 0);
  const adjacent = query.slice(1).reduce((sum, term, index) => {
    const previous = query[index]!;
    const distance = Math.min(Infinity, ...near.filter(hit => hit.term === term).flatMap(hit =>
      near.filter(other => other.term === previous).map(other => Math.abs(hit.index - other.index))));
    return sum + (distance <= 120 ? 0.9 / (1 + distance / 40) : 0);
  }, 0);
  const qualificationWeight = focus.qualified && explicitQualification.test(text) ? 2.5 : 0;
  return native.reduce((sum, term) => sum + 2.3 * weight(term), 0) + draft.length * 0.45 +
    hintWeight + adjacent + qualificationWeight + (source.localKind === 'material' && direct ? 2 : 0);
}

function selectWords(focus: Focus, source: FocusSource) {
  return words(source.text).filter(({ term }) => focus.native.has(term) || focus.draft.has(term) || focus.hints.includes(term));
}

function includeQualifiedHeading(w: FactWindow, source: Source, focus: Focus): FactWindow {
  if (w.localKind === 'material') return w;
  const end = w.start + w.text.length;
  const headings = source.text.slice(0, end).matchAll(/[^\r\n]+/gu);
  for (const heading of headings) {
    if (heading.index > w.start) break;
    const text = heading[0].trim();
    if (end - heading.index > 1200 || text.length > 160 || /[.!?。！？]$/u.test(text) ||
        !conditional.test(text)) continue;
    const labels = new Set(words(text).map(word => word.term));
    if (focus.hints.filter(term => labels.has(term)).length < 3) continue;
    const tail = source.text.slice(heading.index, heading.index + 1200);
    const complete = Array.from(sentences.segment(tail)).at(-1)?.index;
    const extended = complete && complete > heading[0].length ? tail.slice(0, Math.max(complete, end - heading.index)) : tail;
    return { ...w, start: heading.index, text: extended };
  }
  return w;
}

export function matchesLocalFactFocus(claim: FocusClaim, source: FocusSource, preferredUrls: readonly string[] = []): boolean {
  const focus = focusFor(claim, [source], preferredUrls);
  return sourceMatches(focus, source) && passageScore(focus, source, passageQuery(focus, source), source.text, selectWords(focus, source), () => 1) > 0;
}

// A statement about a study's limits should be compared with its saved scope.
// Scope language alone cannot establish who was studied or identify the study.
export function ledgerScopeAnchor(claim: FocusClaim, row: LedgerEntry): string | undefined {
  const restriction = /限于|仅限|只涵盖|不能(?:直接)?外推|不可推广|does not generalize|limited to/iu;
  if (!restriction.test(claim.claimText) || !restriction.test(row.use_boundary)) return;
  const focus = focusFor(claim, [{text: row.source_quote, url: row.url}]);
  if (!sourceMatches(focus, {text: row.source_quote, url: row.url})) return;
  const generic = new Set(['研究','结论','范围','限定','限于','不能','外推','样本','结果','阶段','全球','长期','短期','直接','适用','仅限']);
  const draft = new Set(words(claim.articleQuote).map(w => w.term));
  const limits = new Set(words(row.use_boundary).map(w => w.term));
  const shared = [...focus.native].filter(term => !generic.has(term) && limits.has(term) && draft.has(term));
  if (shared.length < 3) return;
  return shared.find(term => row.claim_text.includes(term) || row.source_quote.toLowerCase().includes(term));
}

// The search query can itself be in Chinese. A named dispatch and a shared
// translated detail locate its saved original for judgment, never prove it.
function translatedDispatchDetail(quote: string, focus: Focus, row: LedgerEntry) {
  if (!/[a-z]{3,}\s+[a-z]{3,}/iu.test(row.source_quote) || /\p{Script=Han}{4}/u.test(row.source_quote)) return;
  const outlet = /^(?:据)?([\p{Script=Han}]{2,12}?(?:社|台|报|网|杂志))(?:的)?报道/u;
  const byline = outlet.exec(quote);
  const source = outlet.exec(row.claim_text);
  if (!byline || !source || byline[1] !== source[1]) return;
  const detail = row.claim_text.slice(source[0].length);
  const hits = words(detail).filter(w => focus.native.has(w.term) && focus.draft.has(w.term));
  for (const [i, word] of hits.entries()) {
    const next = hits[i + 1];
    if (!next || word.term === next.term) continue;
    const phrase = detail.slice(word.index, next.index + next.term.length);
    if (/^\p{Script=Han}{5,16}$/u.test(phrase) && quote.slice(byline[0].length).includes(phrase)) return phrase;
  }
}

export function bilingualLedgerAnchor(claim: FocusClaim,
  row: LedgerEntry, fromBoundReceipt = false): string | undefined {
  if (/释义|缩写|原话|逐字|引语|[“「"][^”」"]+[”」"]/u.test(claim.claimText)) return;
  const source = { url: row.url, text: row.source_quote };
  const focus = focusFor(claim, [source], fromBoundReceipt ? [row.url] : []);
  if (!sourceMatches(focus, source) || !hasBoundPublisher(focus, source)) return;
  if (fromBoundReceipt) {
    const detail = translatedDispatchDetail(claim.articleQuote, focus, row);
    if (detail) return detail;
  }
  const hit = selectWords(focus, source);
  if (passageScore(focus, { ...source, ...(fromBoundReceipt ? { localKind: 'research' } : {}) }, passageQuery(focus, source), source.text, hit, () => 1)) {
    return row.source_quote.slice(hit[0]!.index, hit[0]!.index + 70);
  }
  // A truncated ledger row can be a partial candidate when it matches both
  // the author's assertion in the ledger and several terms in the saved excerpt.
  const shared = words(row.claim_text).filter(word => focus.native.has(word.term) && focus.draft.has(word.term));
  const sharedCount = new Set(shared.map(word => word.term)).size;
  // Simplified and traditional spellings can break word segmentation. Require
  // both a strong index match and a literal fragment in the saved original.
  if (fromBoundReceipt && sharedCount >= 4) {
    for (const [, phrase] of claim.articleQuote.matchAll(/(?=(\p{Script=Han}{3}))/gu)) {
      if (claim.claimText.includes(phrase!) && row.source_quote.includes(phrase!)) return phrase;
    }
  }
  return sharedCount >= 3 && new Set(hit.map(word => word.term)).size >= 4
    ? row.claim_text.slice(shared[0]!.index, shared[0]!.index + 60) : undefined;
}
export function boundLocalFactSources(storage: Store & Pick<StoragePort, 'inspectProject'>, projectId: string, versionId: string, bodyVersionId?: string): Source[] {
  let version = storage.getArtifactVersion(versionId);
  if (!version || version.projectId !== projectId || version.kind !== 'evidence' || version.actor.kind !== 'agent' ||
      version.actor.id !== 'writing-pack/researcher') return [];
  const evidence = version;
  const cutoffs = new Map<string, number>();
  // Follow only the parent explicitly bound by a saved research supplement.
  while (version.actor.kind === 'agent') {
    if (!cutoffs.has(version.actor.runId)) cutoffs.set(version.actor.runId, version.createdEventSeq);
    let base: unknown;
    try { base = JSON.parse(version.content)?.supplementBaseVersionId; } catch { break; }
    if (typeof base !== 'string' || !version.parentVersionIds.includes(base)) break;
    const parent = storage.getArtifactVersion(base);
    if (!parent || parent.kind !== 'evidence' || parent.projectId !== projectId || parent.createdEventSeq >= version.createdEventSeq ||
      parent.actor.kind !== 'agent' || parent.actor.id !== 'writing-pack/researcher') break;
    version = parent;
  }
  const sources: Source[] = [];
  // A reading draft can be the first step to open a supplied article. Only
  // extend the cut for material reads in this workflow before the bound body.
  // Later searches stay excluded except for the outline's own receipt below.
  const body = bodyVersionId ? storage.getArtifactVersion(bodyVersionId) : null;
  for (const [runId, before] of cutoffs) {
    const materialCut = body?.projectId === projectId && body.kind === 'body' ? body.createdEventSeq : before;
    const history = storage.listRunEvents(runId).filter(e => e.projectId === projectId && e.runId === runId && (e.projectSeq < before || e.projectSeq < materialCut));
    const events = history.filter(e => e.projectSeq < before || e.type === 'tool.completed' &&
      (e.payload.result as {toolName?: string} | undefined)?.toolName === 'read_material');
    if (materialCut > before && before === evidence.createdEventSeq) {
      const briefId = storage.inspectProject(projectId)?.currentBriefVersionId;
      if (briefId) events.push(...criticalOutlineReceipt(history, evidence, briefId));
    }
    sources.push(...sourcesFromResearchRun(storage, projectId, runId, events, before));
  }
  return sources;
}

function sourcesFromResearchRun(storage: Store, projectId: string, runId: string, events: ReturnType<Store['listRunEvents']>, before: number) {
  const sources: Source[] = [];
  for (const e of events) {
    if (e.type !== 'tool.completed') continue;
    const receipt = e.payload.result as {ok?: boolean; toolName?: string; callId?: string;
      result?: { materialId?: string; contentVersionId?: string }} | undefined;
    const item = receipt?.result;
    if (!receipt?.ok || receipt.toolName !== 'read_material' || !item?.materialId || !item.contentVersionId) continue;
    const m = storage.getMaterial(projectId, item.materialId);
    if (!m || m.contentVersionId !== item.contentVersionId || m.role === 'illustrative' ||
      (e.projectSeq >= before && m.role !== 'source_verified') ||
      (!m.sourceReference && m.role !== 'user_firsthand') || sources.some(s => s.sourceCallId === m.contentVersionId)) continue;
    sources.push({localKind: 'material', sourceRunId: runId, sourceCallId: m.contentVersionId, resultNumber: 1,
      sourceLabel: e.projectSeq < before ? m.displayName : [m.displayName, m.sourceAccount, m.sourceAuthor].filter(Boolean).join(' · '),
      url: m.sourceReference || m.id, text: m.content,
      useBoundary: '只证明材料记载的内容和作者归属，作者的判断不能充当独立实证。'});
  }
  const results = [...savedNumberedSearchResults(events).filter(row => row.searchTool === 'search_research_sources')
    .map(row => ({ ...row, sourceRunId: runId })), ...intakeSearchReceipts(storage, events)];
  const receipts = new Map<string, number>();
  for (const row of results) {
    const previous = receipts.get(row.searchCallId);
    receipts.set(row.searchCallId, previous === undefined || previous === row.searchSeq ? row.searchSeq : -1);
  }
  for (const row of results) {
    if (receipts.get(row.searchCallId) !== row.searchSeq || !row.excerpt.trim()) continue;
    // PDF search results often put the date and document title in the first lines
    // and leave the provider's publishedDate empty. Keep the original wording.
    const hint = searchDayHint(row.publishedDate);
    const heading = row.excerpt.match(/^.{1,80}(?:19|20)\d{2}.{0,15}\r?\n#{1,3} [^\r\n]{4,100}/u)?.[0];
    sources.push({localKind: 'research', sourceRunId: row.sourceRunId, sourceCallId: row.searchCallId, resultNumber: row.resultNumber,
      sourceLabel: [row.title.slice(0, 110), new URL(row.url).hostname, heading ?? (hint ? `检索日期线索 ${hint}（不代表事件日期）` : undefined)].filter(Boolean).join('\n'),
      url: row.url, text: row.excerpt, useBoundary: '调研保存的搜索摘录，仅按原文的对象、时间和范围判断。'});
  }
  return sources;
}

/** Match a translated work title to its saved original. A translated label
 * only directs the search. It is never supplied to the judge as evidence. */
export function translatedStudyPassage(claim: Claim, sources: readonly Source[], rows: readonly LedgerEntry[],
  preceding?: string, bookmarks: ReadingBookmarks = []): FactWindow | undefined {
  if (claim.location !== 'body') return;
  const titles = [...(preceding ?? claim.articleQuote).matchAll(/《([^》\n]+)》/gu)];
  const title = titles[0]?.[1];
  if (!title || title.length < 10 || title.length > 180 || titles.length !== 1) return;
  if (!preceding && (!claim.candidateEvidenceIds?.length || !claim.claimText.includes(title))) return;
  const key = (s: string) => normalizedTitle(s).replace(/[和与]/gu, '与');
  const selected = rows.filter(row => row.titleZh && key(row.titleZh) === key(title));
  if (selected.length !== 1) return;
  const row = selected[0]!;
  if ((claim.candidateEvidenceIds?.length && !claim.candidateEvidenceIds.includes(row.ledgerId)) || row.source_quote.length < 40 ||
      !/[a-z]{4}/iu.test(row.source_quote)) return;
  const originals = sources.filter(s => s.localKind === 'research' && s.url === row.url &&
    s.text.includes(row.source_quote));
  if (originals.length !== 1) return;
  const source = originals[0]!;
  const start = source.text.indexOf(row.source_quote);
  if (start !== source.text.lastIndexOf(row.source_quote)) return;
  if (preceding) return bookmarkedFactPassage(claim, [source], [row.url], bookmarks);
  return { ...source, claimId: claim.claimId, start, text: source.text.slice(start, start + 1200) };
}

// Only the immediate antecedent can direct a shorthand reference. A title
// from an earlier paragraph or another study isn't evidence for this one.
export function precedingStudy(body: string, quote: string): string | undefined {
  if (!/^(?:该|这项|此项|上述)?(?:研究|调查|实验|报告)(?:指出|显示|表明|还|发现|提到|认为|称|中|结果)/u.test(quote) || quote.includes('《')) return;
  const at = body.indexOf(quote);
  if (at < 1 || at !== body.lastIndexOf(quote)) return;
  const paragraph = body.slice(0, at).trimEnd();
  if (/\n/u.test(body.slice(paragraph.length, at))) return;
  const previous = [...sentences.segment(paragraph.split(/\r?\n/u).at(-1)!)].at(-1)?.segment;
  return previous?.includes('《') && previous.length <= 300 ? previous : undefined;
}

// If the draft names the reporter, keep the credit with the interview.
// Use only the same contiguous source and the existing passage allowance.
function includeByline(w: FactWindow, source: Source, claim: Claim): FactWindow {
  if (source.localKind !== 'research' || !claim.articleQuote.includes('记者')) return w;
  const before = source.text.slice(0, w.start);
  const credit = [...before.matchAll(/(?:^|\n)[^\n]*?[（(【]?\s*记者\s*(\p{Script=Han}+)(?=[)）】\s])/gu)];
  if (credit.length !== 1 || !claim.articleQuote.includes('记者' + credit[0]![1])) return w;
  const start = credit[0]!.index;
  const end = w.start + w.text.length;
  if (end - start > 1200 || /\n#{1,3}\s/u.test(before.slice(start).trim())) return w;
  return { ...w, start, text: source.text.slice(start, end) };
}

// Search saved originals with corpus term rarity and continuous local context.
export function localFactPassage(claim: Claim, sources: readonly Source[], preferredUrls: readonly string[] = []): FactWindow | undefined {
  const focus = focusFor(claim, sources, preferredUrls);
  const bound = sources.filter(source => preferredUrls.includes(source.url) && sourceMatches(focus, source));
  const corpus = (bound.length ? bound : sources).map(source => ({ source, hits: selectWords(focus, source) }));
  const frequency = new Map<string, number>();
  for (const item of corpus) for (const word of new Set(item.hits.map(hit => hit.term))) {
    frequency.set(word, (frequency.get(word) ?? 0) + 1);
  }
  const weight = (term: string) => 1 + Math.log((1 + corpus.length) / (1 + (frequency.get(term) ?? 0)));
  let best: { score: number; window: FactWindow; source: Source } | undefined;
  for (const { source, hits } of corpus) {
    if (!sourceMatches(focus, source) || !hits.length) continue;
    const query = passageQuery(focus, source);
    const preferred = preferredUrls.includes(source.url) ? 1.14 : 1;
    const boundaries = new Set([0, source.text.length]);
    for (const { index } of sentences.segment(source.text)) boundaries.add(index);
    for (const line of source.text.matchAll(/\r?\n/gu)) boundaries.add(line.index + line[0].length);
    const ordered = [...boundaries].sort((a, b) => a - b);
    for (const [i, start] of ordered.entries()) {
      for (let j = i + 1; j < ordered.length; j++) {
        const end = ordered[j]!;
        const length = end - start;
        if (length > 1200) break;
        if (length < 25) continue;
        const contained = hits.filter(hit => hit.index >= start && hit.index < end);
        const text = source.text.slice(start, end);
        const score = preferred * passageScore(focus, source, query, text, contained, weight) / (1 + length / (source.localKind === 'material' ? 700 : 5000));
        if (!score || best && score <= best.score) continue;
        best = { score, window: { ...source, start, text, claimId: claim.claimId }, source };
      }
    }
  }
  return best && withSpeakerLabels(includeByline(includeQualifiedHeading(best.window, best.source, focus), best.source, claim), best.source);
}
export type ReadingBookmarks = ReadonlyArray<Pick<NonNullable<PrewritingAssessment['readingRoute']>['moments'][number],
  'quote' | 'sourceUrl' | 'quoteZh' | 'supportedClaim'>>;

// An unsigned reprint and a credited dispatch may both be selected. Switch
// receipts only for an exact duplicate in a single other approved original.
// Bind the whole new window, never a credit pasted onto someone else's words.
function creditedCopy(claim: Claim, window: FactWindow, sources: readonly Source[], approved: ReadingBookmarks,
  previousUrls: readonly string[]): FactWindow | undefined {
  const outlet = /据《?([\p{Script=Han}·]+?)》?(?:相关)?报道/u.exec(claim.articleQuote)?.[1];
  const text = window.text.trim();
  if (!outlet || !text || window.text.includes(outlet)) return;
  const matches: FactWindow[] = [];
  for (const s of sources) {
    if (s.localKind !== 'research' || s.url === window.url || previousUrls.includes(s.url) ||
        !approved.some(b => b.sourceUrl === s.url && b.quote.trim() && s.text.includes(b.quote.trim()))) continue;
    const offset = s.text.indexOf(text);
    if (offset < 0 || offset !== s.text.lastIndexOf(text)) continue;
    const before = s.text.slice(0, offset);
    const start = before.indexOf('\n' + outlet) + 1;
    const header = before.slice(start);
    const finish = offset + (s.text.startsWith(window.text, offset) ? window.text.length : text.length);
    if (!header.startsWith(outlet) || !/^[^\n]*\d+月\d+日电/u.test(header) ||
        /\n#{1,6}\s/u.test(header) || finish - start > 1200) continue;
    const passage = { ...s, claimId: claim.claimId, start, text: s.text.slice(start, finish) };
    if (chooseFactGapWindows(claim, [passage], previousUrls).length) matches.push(passage);
  }
  return matches.length === 1 ? matches[0] : undefined;
}

// The first comparison can match an older ledger entry on topic alone.
// For its missing point, also consider the originals selected from other
// sources in the approved outline. A planning note is never proof.
export function bookmarkedGapPassage(claim: Claim, sources: readonly Source[], bookmarks: ReadingBookmarks,
  previousUrls: readonly string[], approved: ReadingBookmarks = bookmarks): FactWindow | undefined {
  const candidates = sources.filter(s => s.localKind === 'research' && !previousUrls.includes(s.url) &&
    bookmarks.some(b => b.sourceUrl === s.url && b.quote.trim() && s.text.includes(b.quote.trim())));
  if (!candidates.length) return;
  const located = localFactPassage(claim, candidates);
  if (!located || !chooseFactGapWindows(claim, [located], previousUrls).length) return;
  const source = candidates.find(s => matchesLocalPassage(located, [s]));
  if (!source) return;
  // Keep the date or speaker in the matched window and the end of the
  // authorized quote, including qualifications in its last sentence.
  for (const mark of bookmarks) {
    if (mark.sourceUrl !== source.url || !mark.quote.trim()) continue;
    const literal = mark.quote.trim();
    const index = source.text.indexOf(literal);
    const end = located.start + located.text.length;
    if (index < 0 || index !== source.text.lastIndexOf(literal) || index >= end || index + literal.length <= located.start) continue;
    const start = Math.min(index, located.start);
    const finish = Math.max(index + literal.length, end);
    // Keep the original dateline/credit in view when the article attributes
    // the action to a publication and both fit in the same source window.
    if (start && finish <= 1200 && /报道|记者|转述|援引|刊发/u.test(claim.articleQuote) &&
        /记者|来源|通讯员|(?:\d+日|当地时间)电/u.test(source.text.slice(0, start))) {
      return { ...located, start: 0, text: source.text.slice(0, finish) };
    }
    if (finish - start <= 1200) {
      const window = { ...located, start, text: source.text.slice(start, finish) };
      return creditedCopy(claim, window, sources, approved, previousUrls) ?? window;
    }
  }
}

// A broad local hit can be about the right topic but miss the specific
// quantity under review. Locate the complete combination in an approved
// original. This supplies a comparison, never a verdict or another claim's ID.
export function quantifiedBookmark(claim: Claim, sources: readonly Source[], bookmarks: ReadingBookmarks,
  previousUrls: readonly string[], local?: FactWindow): FactWindow | undefined {
  const values = factValues(claim.articleQuote);
  const complete = (text: string) => {
    const actual = new Set(factValues(text));
    return values.every(value => actual.has(value));
  };
  if (local && (!values.length || complete(local.text))) return;
  if (values.length) {
    const matching = bookmarks.filter(mark => complete(mark.quote) && sharesFactContext(claim.claimText, mark.quote));
    if (matching.length) {
      const selected = bookmarkedGapPassage(claim, sources, matching, previousUrls, bookmarks);
      if (selected && complete(selected.text)) return selected;
    }
  }
}

export function supplementalBookmark(claim: Claim, sources: readonly Source[], bookmarks: ReadingBookmarks,
  previousUrls: readonly string[], local: FactWindow | undefined): FactWindow | undefined {
  return quantifiedBookmark(claim, sources, bookmarks, previousUrls, local) ??
    (local ? undefined : bookmarkedGapPassage(claim, sources, bookmarks, previousUrls));
}

// A short title can lack enough terms to locate a passage on its own.
// Use its linked body sentence as a second locator, never as evidence.
export function titleBookmarkMatches(claim: Claim, quote: string) {
  if (!claim.requireTitleSupport || !claim.bodyQuote) return false;
  const segments = (text: string, size: number) => {
    const runs = text.match(/\p{Script=Han}+/gu) ?? [];
    return runs.flatMap(run => Array.from({ length: run.length - size + 1 }, (_, i) => run.slice(i, i + size)));
  };
  const anchors = segments(claim.claimText, 3).filter(s => claim.articleQuote.includes(s) &&
    quote.includes(s) && claim.bodyQuote!.includes(s));
  if (!anchors.length) return false;
  // Neither just a name, nor just a date or a neighbouring speaker suffices.
  const other = (s: string) => quote.includes(s) && !anchors.some(anchor => anchor.includes(s));
  return segments(claim.claimText, 2).some(s => claim.articleQuote.includes(s) && other(s)) &&
    segments(claim.bodyQuote, 3).some(other);
}

/** A bookmark is a locator only. Replay a unique original in the bound research receipt. */
export function bookmarkedFactPassage(claim: Claim, sources: readonly Source[], preferredUrls: readonly string[],
  bookmarks: ReadingBookmarks): FactWindow | undefined {
  if (!['body', 'title'].includes(claim.location) || !preferredUrls.length || !bookmarks.length) return;
  const focus = focusFor(claim, sources, preferredUrls);
  let result: FactWindow | undefined;
  for (const mark of bookmarks) {
    if (!preferredUrls.includes(mark.sourceUrl) || mark.quote.length < 25 || mark.quote.length > 1200) continue;
    if (claim.location === 'title') {
      if (!titleBookmarkMatches(claim, mark.quote)) continue;
    } else {
      if (!/[a-z]{3}/i.test(mark.quote)) continue;
      const translated = new Set(words(mark.quoteZh ?? '').map(w => w.term));
      const shared = new Set([...translated, ...words(mark.supportedClaim ?? '').map(w => w.term)]
        .filter(term => /\p{Script=Han}/u.test(term) && focus.native.has(term)));
      // The planner's note may locate a translated paraphrase, never prove it.
      const inDraft = [...shared].filter(term => focus.draft.has(term));
      if (shared.size < 3 || inDraft.length < 2 || (translated.size && !inDraft.some(term => translated.has(term)))) continue;
    }
    // A PDF line break may have become a space in the bookmark. Keep the
    // actual range and whitespace of the original, including when replayed.
    const literal = mark.quote.trim().split(/\s+/u).map(s => s.replace(/[.*+?()^${}|[\]\\]/g, '\\$&')).join('\\s+');
    if (!literal) continue;
    const pattern = new RegExp(literal, 'gu');
    for (const source of sources) {
      if (source.localKind !== 'research' || source.url !== mark.sourceUrl || !sourceMatches(focus, source)) continue;
      pattern.lastIndex = 0;
      const match = pattern.exec(source.text);
      if (!match) continue;
      pattern.lastIndex = match.index + 1;
      if (match[0].length > 1200 || pattern.test(source.text)) return;
      const window = withSpeakerLabels({ ...source, claimId: claim.claimId, start: match.index, text: match[0] }, source);
      if (result && result.text !== window.text) return;
      result = window;
    }
  }
  return result;
}

// A duration by itself can select an unrelated person. Recover the literal
// interview passage only when the article independently identifies the same
// speaker, duration and subject. This is a locator, never a verdict.
export function titleDurationExample(claim: Claim, sources: readonly Source[], bookmarks: ReadingBookmarks,
  body: string): FactWindow | undefined {
  if (claim.location !== 'title' || !claim.requireTitleSupport || !claim.bodyQuote || !bookmarks.length) return;
  const durations = listFactDurations(claim.articleQuote);
  const span = durations[0];
  if (!span || durations.length !== 1 || span.key.startsWith('approx:')) return;
  const same = (text: string) => listFactDurations(text).find(d => d.key === span.key);
  if (!same(claim.claimText) || !same(claim.bodyQuote)) return;
  const focus = focusFor(claim, sources);
  const candidates = articleSentences(body).flatMap(({ segment }) => {
    const d = same(segment);
    return d ? [d.context.replace(d.text, '')] : [];
  });
  let match: FactWindow | undefined;
  for (const { sourceUrl, quote } of bookmarks) {
    const speech = /“([^“”]+)”([\p{Script=Han}]+?)(?:说|坦言|表示|回忆|告诉|提到)/u.exec(quote);
    if (!speech || !claim.suggestedQuery?.split(/\s+/u).includes(speech[2]!)) continue;
    const d = same(speech[1]!);
    if (!d || !candidates.some(text => text.includes(speech[2]!) &&
      sharesFactContext(text, d.context.replace(d.text, '')))) continue;
    for (const source of sources) {
      if (source.localKind !== 'research' || source.url !== sourceUrl || !sourceMatches(focus, source)) continue;
      const start = source.text.indexOf(quote);
      if (start < 0) continue;
      if (start !== source.text.lastIndexOf(quote) || quote.length > 1200 ||
          (match && (match.url !== source.url || match.text !== quote))) return;
      match = { ...source, claimId: claim.claimId, start, text: quote };
    }
  }
  return match;
}

// A candidate ledger id is a routing hint. A title may quote a different
// bookmarked paragraph. A translation can locate its original, never certify it.
export function additionalTitlePassage(claim: Claim, sources: readonly Source[], bookmarks: ReadingBookmarks,
  primary?: FactWindow): FactWindow | undefined {
  if (!claim.requireTitleSupport || claim.location !== 'title' || !claim.bodyQuote || !bookmarks.length) return;
  const focus = focusFor(claim, sources);
  const bound = sources.filter(s => s.localKind === 'research' && sourceMatches(focus, s) &&
    bookmarks.some(m => m.sourceUrl === s.url && m.quote.length >= 25 && s.text.includes(m.quote)));
  const speech = [...claim.articleQuote.matchAll(/[“「"]([^“”「」"\n]{6,96})[”」"]/gu)]
    .map(m => m[1]!).filter(q => claim.claimText.includes(q));
  if (!speech.length) {
    if (primary) return;
    const hit = localFactPassage(claim, bound, bound.map(s => s.url));
    return hit && titleBookmarkMatches(claim, hit.text) ? hit : undefined;
  }
  const hits: FactWindow[] = [];
  for (const mark of bookmarks) {
    if (mark.quote.length < 25 || mark.quote.length > 900) continue;
    const match = speech.some(line => {
      const text = [mark.quote, mark.quoteZh].find(s => s?.includes(line));
      if (!text) return false;
      const subject = claim.claimText.replaceAll(line, '');
      return [...subject.matchAll(/(?=(\p{Script=Han}{3}))/gu)].some(m =>
        claim.articleQuote.includes(m[1]!) && text.replaceAll(line, '').includes(m[1]!));
    });
    if (!match) continue;
    for (const source of bound) {
      if (source.url !== mark.sourceUrl || !source.text.includes(mark.quote)) continue;
      const pos = source.text.indexOf(mark.quote);
      if (pos !== source.text.lastIndexOf(mark.quote)) return;
      if (primary?.url === source.url && primary.text.includes(mark.quote)) return;
      const start = Math.max(0, pos - Math.min(500, 1200 - mark.quote.length));
      const text = source.text.slice(start, Math.min(pos + mark.quote.length + 80, start + 1200));
      hits.push({ ...source, claimId: claim.claimId, start, text });
    }
  }
  return hits.length === 1 ? hits[0] : undefined;
}

export function matchesLocalPassage(w: FactWindow, sources: readonly Source[]) {
  const source = sources.find(s => s.localKind === w.localKind && s.sourceCallId === w.sourceCallId &&
    s.sourceRunId === w.sourceRunId && s.resultNumber === w.resultNumber && s.url === w.url);
  return !!source && source.sourceLabel === w.sourceLabel && source.useBoundary === w.useBoundary &&
    Number.isSafeInteger(w.start) && w.start >= 0 && !!w.text && source.text.slice(w.start, w.start + w.text.length) === w.text;
}
