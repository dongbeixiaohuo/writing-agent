import { agentPersonas } from '../../writing-core/src/agent-personas.js';
import { HUMANIZER_INSTRUCTIONS } from '../../writing-pack/src/expert-instructions.js';
import { defineRolePrompt, type RolePrompt } from './role-prompt.js';
import { z } from 'zod';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import { ToolExecutionFault } from '../../runtime/tools/src/index.js';
import type { ArtifactVersion } from '../../writing-core/src/index.js';
import { articleParagraphs, isPlainArticleTitle } from './paragraph-revision.js';
import { articleProseFindings } from './article-prose-lint.js';
import { ADVICE_ROLE_FIT, ADVICE_ROLE_FIT_REVIEW, COLUMN_PROSE_LIMITS, RESEARCH_ATTRIBUTION_GUIDANCE, REVISION_SCOPE } from './review-closure-prompts.js';

export const MAX_PERSUASION_FINDINGS = 2;
const MAX_REVIEW_EDITS = 100;

export const PERSUASION_REVIEW_INSTRUCTIONS = [
  '你是编辑挑刺姐。站在熟悉这个话题的读者角度，判断全文是否兑现主问题、各节是否推进、推理是否成立。只挑最影响文章说服力的两处。读者已有足够理由信服时，findings 留空。',
  '逐字引用一个完整原句（含句末标点）。建议本身走不通，quote 就圈出让读者去做那件事的指令；只有结果被夸大时才圈结果句。在 issue 写明推断缺了哪一步或建议缺了哪个前提。只给诊断，不给替换句。',
  '按文章已经限定的读者和处境审，先读清“有时”“往往”“在这件事上”等范围。只有原场景中常见、足以动摇主要判断或让读者照做时踩坑的情况才值得报。换到别的人群、任务或特殊条件才成立的边缘反例直接略过。没有出处的反例只供诊断，不当成真实案例。',
  'severity 用 required 标记足以影响中心判断或读者行动的硬伤；有帮助但省略后正文仍成立才标 suggestion，可少报或不报。检查实际建议能否支持它作出的承诺即可，别要求普通读者另设对照、重复试验或证明长期能力。正文已有一个行动落点时，不要求为收尾再设计练习。',
  ADVICE_ROLE_FIT_REVIEW,
  '分清引出主题的场景、问句和作者实际作出的推断。引出问题的反差可以保留。若后文把一种反应直接当成能力或动机的证据，定位到作出该推断的原句，说明哪一步越界。举例只需解释漏洞，无需列全例外。',
  '一句就能收窄的过强归因，在 originQuote 逐字引用首次作出该断言的单句，可与 quote 相同。quote 仍可引用后文受影响的句子。找不到准确原句就省略 originQuote。',
  '保留作者确认的选题、立场和有效表达。不审语气、节奏、用词或指代，不另写结尾、不提换题或补查。',
  '假定已经注明出处的材料如正文所述，判断现有前提是否推得出结论。来源归属、转引、样本和适用范围由发布审校对照材料。',
  '有 confirmedFocus 时，论点和反例必须与其中的主问题相关，不能让举例涉及的次要议题变成文章主题。',
  '只按 reviewOutputSchema 回复 JSON。论点问题的 kind 为 inference，evidenceIds 省略即可，issue 用读者能看懂的中文。提交前核对 quote 是否与稿件逐字相同。没有意见时 findings 留空。',
].join('\n');

export const FOCUSED_REVISION_INSTRUCTIONS = [
  ADVICE_ROLE_FIT,
  '正文只写读者需要知道的事实、判断和做法。revisionFeedback 和 revisionReviews 里的诊断、改法示例、事实状态标签、反例和例外只供判断怎么修，不能抄写或改述成正文里的补充说明，也不能当作出处。relatedEdits.reason 只记录这次改动的理由。',
  'revisionFeedback 的每条编号对应一项修改。有人从不同角度指出同一原句时，结合意见一次改准；导演的任务说明用于判断作者的取舍和轻重。模拟读者的原话只供理解阅读感受。可以保留已经成立的表述，没有必要修改时提交空 edits。',
  '原文确实在教人办事，一条做法范围太宽时，把它实际适用的对象直接写进原句。读者要办成这件事所必需的步骤、联系人和条件仍可写进正文。',
  REVISION_SCOPE,
  '原地收窄归因。短期观察写到当时的表现即可，不能通过换主语、写成作者感受或加“至少”保留同一个结论。用 relatedEdits 同步处理后文重提的断言。',
  COLUMN_PROSE_LIMITS,
  RESEARCH_ATTRIBUTION_GUIDANCE,
  '通读最后一节和它前面的判断，看每段是否多给了一个后果、选择或感受。几段换着说同一结论时，留最有力量的收束，把重复的整段删掉或将独有内容合到一处。回到开头的情景而让读者看出变化、形成有意的呼应，可以保留。不把重复的解释搬到前面，也不添待办、复述已有操作或凑字数。',
  '逐条看 findingId。带 originQuote 时用 kind=sentence 修改归因原句。没有 originQuote 时，quote 已圈出完整原句、且收窄这一句就足够，也用 kind=sentence。replacement 只填改好的这一句，程序保留同段其余原文。保留原文的叙述视角和已获授权的亲历，泛指、假设或第二人称体验不能新增为作者亲历。两句以上确实需要联动才用 paragraph。',
  '审稿引文跨段时，用 kind=paragraph，从这条意见的 targetParagraphIds 中选一个填入 paragraphId，replacement 只写该段改好的全文。其余确需改动的段落列在 relatedEdits。每处关联修改都要改动引用的文字。',
  '每条 required 意见都要交代处理结果。一个段落需要合并处理多条意见时只交一次 paragraph，用 alsoResolves 列同段一起改到的其他 findingId。只改小标题用 section_heading，replacement 只填新标题文字。若有依据要保留原文，用 retain 并在 reason 写出具体理由。',
  '本轮只解决 revisionFeedback 列出的问题。逐条以审稿原句为定位起点，找最早的推断和后来再用它的正文，核对 paragraphScope.endingParagraphIds。两节说同一个道理时，后一节只展开它独有的判断、动作或后果。作者借短句表态、借问句转向新问题时，保留这层作用。',
  '先修 severity=required 中确实成立的硬伤。severity=suggestion 可跳过，尤其是需要另换人群、场景或给正文加一串条件才能用的建议。反例用来检验原判断；修稿优先在已有的处境里收窄判断或删掉推不出的那句，不把诊断里的反例、假设和验证条件当成要写进正文的素材。',
  '无依据的推断可以单独删时用 drop_claim。审稿一次引了好几句，例如先写读者做得到的事、再对结果下结论，quote 只填其中有问题的完整原句，程序保留同段其余文字。整条引文都应删时可省略 quote。只在另一处也作出了同一断言时用 relatedEdits；作者用同一话题打比方、表态或发问，可以原样留着。删后确实接不上时才用 paragraph。',
  '未经证实的旁例若删后论证仍成立，就删原句或原段。例子确有作用时，在正文的具体人物、环境和动作中明确设下条件，只说条件成立时会怎样。加“有些”“通常”、改成作者见闻或贴用途标签都不能补上来源。已有出处、适用条件、授权亲历和明确的假设边界照留。',
  '发布审校指出作者设想挨着研究、读起来像研究发现或现实里的常见做法时，找到暗示普遍性的原句和紧接着继续断言的句子。删掉无依据的频率或因果，例子需要保留就从具体条件写起。研究能证明什么仍用研究的实际对象和数据说清；转场直接进入读者能辨认的处境，用不着插入关于哪些内容不是研究记录、哪些内容是作者设想的说明。',
  '以 confirmedFocus 为准。每条意见先找一个最影响结论的读者疑问，把那一步讲清楚。材料回答的是相邻问题时，写清读者能感受到的差别。无需把审稿列出的反例、条件或术语逐项写进正文。',
  '需要连动多句时用 paragraph，replacement 写完整的目标段落。建议的前提站不住时，直接改原来的操作句，或删掉它和依赖它的结论。原文没有给读者布置任务的地方，保留作者讨论问题的角度。',
  'relatedEndingCandidates 只提示结尾哪些段落重提了审稿涉及的信号。看正文时也要找同一信号推出来的正反两种评价。有了某个念头，不能据此说能力退化，也不能据此说能力仍在。开场只用来引出问题的问句照留。',
  'paragraphScope.directParagraphIds 是直接引用的段落。某段写出了同一推断的起点或在后来复述它时，即使隔了小标题，也放进对应 findingId 的 relatedEdits。每项填 paragraphId、连续原文 quote 和关联理由 reason。drop_claim 引用可直接删掉的原文整句。paragraph 的 replacement 填整段。sentence 的关联修改也可引用唯一完整原句，只填改后一句。确需整段删除时用 paragraph 或 relatedEdits 将 replacement 设为空字符串，relatedEdits 的 quote 须逐字引用整段。保留各节需要的正文、小标题和事实限定。',
  '同一条意见涉及相邻段落时，按 revisionNeighbors 对照两段在 paragraphScope.paragraphs 中的原文。完整的限定只放在一处，由最需要它的原句承接。另一段用短回指接自己的判断、例子或行动。两段都要改时，把另一段放入同一个 findingId 的 relatedEdits。保留各段原有的判断、必要限制和作者的主论点。',
  '把材料边界写成正文里的具体判断，例如说清某项数据统计了谁、能算出什么。不要写成向作者汇报“材料没写什么”。文章讨论公开披露本身时，保留读者需要知道的未披露事项和出处；不把可能的归因写成事实。',
  '有材料支持的订正用 source。source.id 和 source.quote 指向已提供的原文依据，replacement 是改好的整个段落。用自己的话把新信息接进段落，已说过的事实只说一次；写判例时，可以把案情、法院理由和结果合起来写。不要把原文当补丁贴回去，不增加无来源的新事实。',
  '前文已经说清的一组数字、案情或例子，在修改段落中只留读者理解后续判断所需的一句回指，把篇幅留给本段新增的判断。',
  '校准同一项研究的样本、方法或自报口径时，先通过 revisionNeighbors 读问题段的前后正文。新增范围放进首次介绍这项研究的句子，下一段只留新的判断或必要短回指。问题段和首次介绍都要改时，用同一条 paragraph 的 relatedEdits 定位相邻正文。保留样本变化、自报归属和必要限定，别在阐释段把结果完整复述一遍。',
  '研究已有必要口径，后文回指时直接收窄那一句的判断到观察所及。只有本段新增判断确实需要的条件才随句写入。修正重复判断时，只保留本段独有的动作、代价或现实区别，前文展开过的步骤用短回指接上。',
  '一个段落总共只提交一次。已有直接修改的段落合并到那次修改。其余段落如有多条意见指向同一个问题，只选一个 findingId 关联。保留标题、顺序、作者的方向、语气和其余原文。',
  '按 revisionOutputSchema 提交 reviewEdits，复制 baseBodyVersionId 和要修的 findingId。没有需要改的原句则提交空数组。',
].join('\n');

export const FINAL_LINT_PROMPT = defineRolePrompt('workflow.final_lint', '语言终审 · 逐句检查', agentPersonas['final-review'], HUMANIZER_INSTRUCTIONS);

export function finalLintMessages(body: string, baseBodyVersionId: string, practicalGuide: boolean,
  revisionGroups: ReturnType<typeof linkedRevisionParagraphs> = [],
  resolve: (prompt: RolePrompt) => string = prompt => prompt.text, audience?: string) {
  const proseFindings = articleProseFindings(body);
  const packedParagraphs = articleParagraphs(body).flatMap((p, index) =>
    p.packedInto && isArticleBodyBlock(p, index) ? [{ id: p.id, startsWith: p.text.slice(0, 80) }] : []);
  const systemPrompt = [
    resolve(FINAL_LINT_PROMPT),
    ...(proseFindings.length ? ['proseFindings 标出正文里的工作用语、重复限定或收尾处并列猜测的原因。结合原段删去多余的解释，保留各项有依据的事实和必要条件。从 body 逐字定位，在同一批 lintEdits 里处理。'] : []),
    ...(proseFindings.length || packedParagraphs.length ? ['相同整段出现多次时，用 context 逐字引用完整正文段，并用 paragraphId 指定要改的一段。原有编号按空行分隔的非空块顺序（含标题）；紧邻标题的段落和列表项以 packedParagraphs 中提供的编号为准。列表项的引用从正文开始，保留列表标记。'] : []),
    ...(revisionGroups.length ? ['revisionGroups 标出前一轮为同一问题改过的几段。放在一起读，只删意思相同的复述，留下各段独有的判断、条件和呼应。'] : []),
    '删掉对作者交代写法的工作备注。删例子前的标签时，保住原句的假设条件。真实引语、出处、数字口径和影响文意的限定照留，存疑的事实留给事实核查。小标题应与本节已有内容相符。',
    '这一轮只处理读者实际读到的语言：去掉工作腔、前后复述和语句卡顿，保留主笔已定的论点、力度和结构。出处和语气已交代清楚时，删掉段尾重复解释证据等级的一句；必要的样本、时间、条件照留。读起来已经顺畅时，直接提交空 edits。',
    ...(practicalGuide ? ['这是实用指南。写清原有步骤时，保留原稿中的操作人、顺序和入口。'] : []),
    'quote 逐字引用，reason 用一句话说明。改小标题须引用带 Markdown 标记的整行，replacement 只填新标题文字，原有编号和主标题会保留。',
    '只回复一个 JSON 对象，顶层字段为 lintEdits，内含输入中的 baseBodyVersionId 和修改数组 edits。每项填 kind、quote、replacement、reason。改小标题用 section_heading，改操作句或删半句用 wording，要接顺整段才用 context。删除整段用 context，quote 逐字引用整段、replacement 为空字符串。合并或压缩跨节的重复时，在保留的段落放完整意思，待删改的段落分别提交，不跨小标题引用。删整句的 replacement 留空，删半句时保留其余文字所需的句末标点。确实无需改动时 edits 可为空。',
  ].join('\n');
  return { systemPrompt, userMessage: `请通读这篇稿件。\nCOLLABORATION_STATE=${JSON.stringify({
    actor: 'language_review', stage: 'language_review', baseBodyVersionId, body,
    ...(audience ? { audience } : {}),
    ...(proseFindings.length ? { proseFindings } : {}),
    ...(packedParagraphs.length ? { packedParagraphs } : {}),
    ...(revisionGroups.length ? { revisionGroups } : {}),
  })}` };
}

const studyMeasures = /第[一二三四五六七八九十\d]+(?:轮|阶段)|\d+(?:\.\d+)?[\t ]*(?:名(?:大学生|受访者|参与者|受试者)?|人|分钟|小时|天|个月|[%％])/gu;
const normalizedStudyMeasure = (measure: string) => measure.normalize('NFKC').replace(/[\t ]/gu, '')
  .replace(/名(?:大学生|受访者|参与者|受试者)?$/u, '人');
const normalizedSentence = (value: string) => value.normalize('NFKC').toLowerCase().replace(/[\s\p{P}]/gu, '');
const plainSentences = (text: string) => text.split(/[。！？!?\r\n]+/u).map(sentence => sentence.trim()).filter(Boolean);
// These forms describe how to read the manuscript. Natural scenario leads,
// quotations about research methods and scope qualifiers stay as prose.
const labelForms = [
  /[（(]\s*(?:说明性假设|仅[为作]示意|仅供示意)(?:[，,]\s*不是真事)?\s*[）)]/u,
  /(?:^|(?<=[。！？!?\r\n]))\s*这(?:只是|是(?:一[个种段])?)?(?:说明性假设|示意性的带法)(?:[，,]\s*不是真事)?(?=[。！？：:]|$)/u,
  /(?:^|(?<=[。！？!?\r\n]))\s*(?:下面|以下)(?:这些|的场景)?不是(?:研究|调查|实验)(?:记录|结果)[，,]\s*是(?:我|作者)[^。！？\r\n]{0,26}(?:设想|假设)[^。！？\r\n]{0,6}(?=[。！？]|$)/u,
  /(?:^|(?<=[。！？!?\r\n]))\s*(?:(?:所以|因此)[，,]\s*)?就这些设想而言(?=[，,])/u,
];
const reviewLabel = new RegExp(labelForms.map(form => form.source).join('|'), 'gu');
function introducedReviewLabel(before: string, after: string) {
  const counts = new Map<string, number>();
  for (const match of before.matchAll(reviewLabel)) {
    const key = normalizedSentence(match[0]);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (const match of after.matchAll(reviewLabel)) {
    const key = normalizedSentence(match[0]);
    const previous = counts.get(key) ?? 0;
    if (!previous) return match[0].trim();
    counts.set(key, previous - 1);
  }
  return null;
}

function leavesConditionlessConsequence(before: string, after: string) {
  const original = plainSentences(before);
  const remaining = new Set(plainSentences(after).map(normalizedSentence));
  const consequences = original.flatMap(sentence => {
    if (remaining.has(normalizedSentence(sentence))) return [];
    const consequence = /^(?:如果|假如|假设|要是|倘若)[^，,]+[，,]\s*(.+)$/u.exec(sentence)?.[1];
    return consequence ? [normalizedSentence(consequence)] : [];
  });
  if (!consequences.length) return false;
  const originalSentences = new Set(original.map(normalizedSentence));
  return consequences.some(sentence => remaining.has(sentence) && !originalSentences.has(sentence));
}
const phrasesOf = (value: string) => new Set(Array.from({ length: Math.max(0, value.length - 3) },
  (_, index) => value.slice(index, index + 4)));
const sentences = (text: string) => (text.match(/[^。！？!?\r\n]+[。！？!?]?/gu) ?? []).slice(0, 24)
  .map(excerpt => ({ excerpt, normalized: normalizedSentence(excerpt.slice(0, 500)) }))
  .filter(sentence => sentence.normalized.length >= 22)
  .map(sentence => ({ ...sentence, amounts: sentence.normalized.match(/\d+/gu)?.join('|') ?? '',
    phrases: phrasesOf(sentence.normalized) }));
const sharedPhrases = (a: Set<string>, b: Set<string>) => [...a].filter(phrase => b.has(phrase)).length;

/** Compare neighbors inside a section. Measures are hints, never proof of repetition. */
export function findAdjacentRepeatCandidates(paragraphs: ReturnType<typeof articleParagraphs>) {
  const candidates: { earlier: { paragraphId: string; excerpt: string }; later: { paragraphId: string; excerpt: string };
    basis: 'measures' | 'wording'; strong: boolean }[] = [];
  for (const [index, earlier] of paragraphs.entries()) {
    const later = paragraphs[index + 1];
    if (!later || isArticleHeading(earlier, index) || isArticleHeading(later, index + 1)) continue;
    const earlierMeasures = new Set(Array.from(earlier.text.matchAll(studyMeasures), match => normalizedStudyMeasure(match[0])));
    const sharedMeasures = new Set(Array.from(later.text.matchAll(studyMeasures), match => normalizedStudyMeasure(match[0]))
      .filter(measure => earlierMeasures.has(measure)));
    const add = (a: string, b: string, basis: 'wording' | 'measures', strong: boolean) => candidates.push({
      earlier: { paragraphId: earlier.id, excerpt: a.slice(0, 500) }, later: { paragraphId: later.id, excerpt: b.slice(0, 500) }, basis, strong,
    });
    if (sharedMeasures.size >= 2) add(earlier.text, later.text, 'measures', false);
    const right = sentences(later.text);
    for (const a of sentences(earlier.text)) {
      for (const b of right) {
        const shared = sharedPhrases(a.phrases, b.phrases);
        const shorter = Math.min(a.phrases.size, b.phrases.size);
        // A short exact repeat or extensive shared wording is suitable for a
        // correction request, never for deleting the sentence automatically.
        const same = a.normalized === b.normalized;
        if (same || (shared >= 10 && shared >= shorter * 0.19)) {
          add(a.excerpt, b.excerpt, 'wording', same || (a.amounts === b.amounts && shared >= 12 && shared >= shorter * 0.22));
        }
      }
    }
  }
  return candidates;
}

type AdjacentRepeat = ReturnType<typeof findAdjacentRepeatCandidates>[number];
const repeatKey = (pair: AdjacentRepeat) =>
  `${normalizedSentence(pair.earlier.excerpt)}\n${normalizedSentence(pair.later.excerpt)}`;
const isRepeatedSentence = (pair: AdjacentRepeat) => pair.basis === 'wording' &&
  normalizedSentence(pair.earlier.excerpt) === normalizedSentence(pair.later.excerpt);

/** Catch a numeric comparison replaced by a demonstrative whose local premise has disappeared. */
function detachedComparison(before: ReturnType<typeof articleParagraphs>, after: ReturnType<typeof articleParagraphs>) {
  let start = 0;
  while (start < before.length && start < after.length && before[start]!.text === after[start]!.text) start++;
  let oldEnd = before.length;
  let newEnd = after.length;
  while (oldEnd > start && newEnd > start && before[oldEnd - 1]!.text === after[newEnd - 1]!.text) {
    oldEnd--;
    newEnd--;
  }
  const comparison = /(?:从|由)\s*[+-]?\d+(?:[.．]\d+)?\s*[%％]?\s*(?:(?:上升|下降|上涨|下跌|升|降|涨|跌|回落|增加|减少|提高|降低)\s*)?(?:到|至|为)\s*[+-]?\d+(?:[.．]\d+)?/u;
  const referringChange = /(?:^|[。！？!?；;\r\n])\s*(?:(?:但|不过|而|其中)[，,]?)?((?:这一|这项|这组|这个|该)([\p{L}\p{N}]{2,16}?)的?(?:变化|变动|差异|结果))/gu;
  const comparisonClauses = (paragraphs: typeof before, end: number) => paragraphs.slice(start, end)
    .filter((paragraph, index) => !isArticleHeading(paragraph, start + index))
    .flatMap(paragraph => paragraph.text.match(/[^。！？!?；;\r\n]+/gu) ?? []).filter(clause => comparison.test(clause));
  const removedComparisons = comparisonClauses(before, oldEnd);
  if (!removedComparisons.length) return;
  const remainingComparisons = comparisonClauses(after, newEnd);
  // Only a changed paragraph and its first successor can lose their immediately preceding context.
  for (let index = start; index <= newEnd && index < after.length; index++) {
    const paragraph = after[index]!;
    if (isArticleHeading(paragraph, index)) continue;
    const prior = after[index - 1];
    for (const match of paragraph.text.matchAll(referringChange)) {
      const phrase = match[1]!;
      const topic = match[2]!;
      if (!removedComparisons.some(clause => clause.includes(topic)) || remainingComparisons.some(clause => clause.includes(topic))) continue;
      const localLead = paragraph.text.slice(0, match.index! + match[0].length - phrase.length);
      const localContext = prior && !isArticleHeading(prior, index - 1) ? prior.text + '\n' + localLead : localLead;
      const restOfSentence = paragraph.text.slice(match.index! + match[0].length).split(/[。！？!?；;\r\n]/u, 1)[0]!;
      if (!localContext.includes(topic) && !comparison.test(restOfSentence)) return { paragraphId: paragraph.id, phrase };
    }
  }
}

const shortText = (max: number) => z.string().max(max).regex(/\S/u);
const span = shortText(320).regex(/^[^\r\n]+$/u);
const sourceReference = z.strictObject({ id: shortText(2000), quote: span });
const clause = shortText(220).regex(/^[^\r\n。！？.!?；;]+$/u);
const findingId = shortText(240);
const revisedParagraph = shortText(20_000).regex(/^[^\r\n]+$/u);
const relatedAnchor = z.strictObject({ paragraphId: shortText(40), quote: span, reason: shortText(400) });
const paragraphReplacement = z.union([z.literal(''), revisedParagraph]);
const headingText = shortText(200).regex(/^(?![\t ]*#)(?!.*[\t ]+#+[\t ]*$)[^\r\n]+$/u);
const headingEdit = z.strictObject({ findingId, kind: z.literal('section_heading'), replacement: headingText });
const retainFinding = z.strictObject({ findingId, kind: z.literal('retain'), reason: shortText(500) });
const relatedParagraphEdit = relatedAnchor.extend({
  quote: shortText(20_000).describe('逐字引用本段正文。删除整段时须引用完整段落。'),
  replacement: paragraphReplacement.describe('相关整段修订填整段；删整段时填空字符串。主修改是 sentence 时，可引用唯一完整原句并只填改好的这一句。reason 留作审校记录。'),
});
const paragraphEdit = z.strictObject({ findingId, kind: z.literal('paragraph'),
  paragraphId: shortText(40).optional().describe('目标正文段编号。审稿引文跨段时必填，取自本条意见的 targetParagraphIds。'),
  alsoResolves: z.array(findingId).max(MAX_REVIEW_EDITS).optional().describe('这一整段修改一并处理的其他审稿意见编号。'),
  replacement: paragraphReplacement.describe('改好的完整正文段落，确定该段可删时填空字符串。保留作者必要的判断和读者做法，审校理由及仅用于检验的例外留在评审记录。'),
  relatedEdits: z.array(relatedParagraphEdit).max(100).describe('同一意见在其它段的必要局部修订，允许跨节引用独立段落。完整限定留在最需要它的一段。没有关联修改时为空数组。').optional() });
const sentenceEdit = paragraphEdit.omit({ paragraphId: true, alsoResolves: true }).extend({ kind: z.literal('sentence'),
  replacement: span.describe('只填收窄后的正文原句。替换 originQuote，省略 originQuote 时替换完整原句 quote。同段其余内容由程序保留。') });
const dropClaim = z.strictObject({ findingId, kind: z.literal('drop_claim'),
  quote: span.describe('只删审稿引文中一条完整原句时，逐字填这句。省略时删除整条审稿引文。').optional(),
  relatedEdits: z.array(relatedAnchor).max(100).describe('同时删除其它段中重复使用错误推断的一句或几句完整原文。').optional() });
const sourceEdit = z.strictObject({ findingId, kind: z.literal('source'), source: sourceReference, replacement: revisedParagraph });
const reviewEdits = z.strictObject({ baseBodyVersionId: shortText(200),
  edits: z.array(z.discriminatedUnion('kind', [dropClaim, paragraphEdit, sentenceEdit, sourceEdit, headingEdit, retainFinding])).max(MAX_REVIEW_EDITS) });
// Keep interrupted writes with legacy sentence edits recoverable.
const recordedReviewEdits = reviewEdits.extend({ edits: z.array(z.discriminatedUnion('kind', [
  dropClaim, paragraphEdit, sentenceEdit, sourceEdit.partial({ replacement: true }), headingEdit, retainFinding,
  z.strictObject({ findingId, kind: z.literal('remove') }),
  z.strictObject({ findingId, kind: z.literal('hypothesis'), lead: z.enum(['如果', '要是']).optional(), condition: clause, consequence: clause }),
])).max(MAX_REVIEW_EDITS) });

/** Link the saved replacements to the revised body, whose paragraph numbers may have shifted. */
export function linkedRevisionParagraphs(body: string, sourceBodyId: string, receipt: unknown,
  findings: readonly { id: string; issue: string }[]) {
  const parsed = recordedReviewEdits.safeParse(receipt);
  if (!parsed.success || parsed.data.baseBodyVersionId !== sourceBodyId) return [];
  const paragraphs = articleParagraphs(body);
  return parsed.data.edits.flatMap(edit => {
    if ((edit.kind !== 'paragraph' && edit.kind !== 'sentence') || !edit.relatedEdits?.length) return [];
    const finding = findings.find(item => item.id === edit.findingId);
    if (!finding) return [];
    const anchors = [edit.kind === 'sentence' ? firstSentence(edit.replacement) : edit.replacement,
      ...edit.relatedEdits.map(other => other.replacement)].filter(Boolean);
    const positions = new Set(anchors.flatMap(anchor => {
      const matches = paragraphs.filter(p => p.text.includes(anchor.trim()));
      return matches.length === 1 ? [matches[0]!.id] : [];
    }));
    const locations = paragraphs.filter(p => positions.has(p.id)).map(p => ({ id: p.id, startsWith: p.text.slice(0, 20) }));
    return locations.length > 1 ? [{ issue: finding.issue.slice(0, 160), locations }] : [];
  });
}
const { $schema: _reviewSchema, ...reviewSchema } = z.toJSONSchema(reviewEdits, { target: 'draft-07' });
export const REVIEW_EDITS_SCHEMA = reviewSchema;

const excerptEdits = z.strictObject({ baseBodyVersionId: shortText(200), replacement: span });
const { $schema: _excerptSchema, ...excerptSchema } = z.toJSONSchema(excerptEdits, { target: 'draft-07' });
export const REVIEW_EXCERPT_SCHEMA = excerptSchema;
const sentenceContinuation = /([。！？!?][”’」』）)"']*)[\t ]*[^\s”’」』）)"']/u;
const withinSentence = (value: string) => !sentenceContinuation.test(value);
function completeSentence(paragraph: string, quote: string, start: number) {
  const end = start + quote.length;
  const sentenceEnd = /[。！？!?][”’」』）)"']*\s*$/u;
  return withinSentence(quote) && (start === 0 || sentenceEnd.test(paragraph.slice(0, start))) &&
    (end === paragraph.length || sentenceEnd.test(quote));
}
function firstSentence(value: string) {
  const output = value.trim();
  const extra = sentenceContinuation.exec(output);
  return extra ? output.slice(0, extra.index + extra[1]!.length) : output;
}

export function reviewTargetParagraphs(body: string, quote: string, paragraphs: ReturnType<typeof articleParagraphs>) {
  const start = quote.trim() ? body.indexOf(quote) : -1;
  if (start < 0) return [];
  if (body.indexOf(quote, start + 1) !== -1) {
    // An old publication finding may quote the same line in more than one paragraph.
    // Only an explicit paragraph edit can disambiguate those occurrences.
    return paragraphs.filter((p, index) => p.text.includes(quote) && isArticleBodyBlock(p, index));
  }
  return paragraphs.filter((p, index) => p.start < start + quote.length && p.end > start && isArticleBodyBlock(p, index));
}

export function reviewHeadingTarget(body: string, quote: string, paragraphs: ReturnType<typeof articleParagraphs>) {
  const at = quote.trim() ? body.indexOf(quote) : -1;
  if (at < 0 || body.indexOf(quote, at + 1) !== -1) return undefined;
  const paragraph = paragraphs.find(p => p.start <= at && p.end >= at + quote.length);
  const line = paragraph?.text.split(/\r?\n/u, 1)[0];
  if (!paragraph || !line || !sectionHeadingLine.test(line) || at + quote.length > paragraph.start + line.length) return undefined;
  return markdown.parse(body).children.some(n => n.type === 'heading' && n.depth > 1 && n.position?.start.offset === paragraph.start)
    ? { paragraphId: paragraph.id, start: paragraph.start, line } : undefined;
}

export function reviewOriginQuote(body: string, quote: string, originQuote: string | null | undefined) {
  const excerpt = originQuote?.trim();
  if (!excerpt || !span.safeParse(excerpt).success || !withinSentence(excerpt)) return undefined;
  const start = body.indexOf(excerpt);
  if (start < 0 || start > body.indexOf(quote) || body.indexOf(excerpt, start + 1) !== -1) return undefined;
  const paragraphs = articleParagraphs(body);
  const index = paragraphs.findIndex(p => p.start <= start && start + excerpt.length <= p.end);
  return index >= 0 && isArticleBodyBlock(paragraphs[index]!, index) ? excerpt : undefined;
}

const lintAnchor = shortText(20_000).describe('逐字引用同一段内的连续原文，可引用整段。');
const edit = { quote: lintAnchor, replacement: z.union([z.literal(''), revisedParagraph]), reason: shortText(400) };
const lintSourceReference = z.strictObject({ id: shortText(2000), quote: shortText(900) });
const legacyContextEdit = z.strictObject({ ...edit, kind: z.literal('context') });
const lintEdit = z.discriminatedUnion('kind', [
  z.strictObject({ ...edit, kind: z.literal('reference') }),
  z.strictObject({ ...edit, kind: z.literal('wording') }),
  z.strictObject({ ...edit, kind: z.literal('material'), source: lintSourceReference }),
  legacyContextEdit.extend({ paragraphId: z.string().regex(/^p[1-9]\d*$/u).optional() }),
  z.strictObject({ ...edit, kind: z.literal('section_heading'),
    quote: span.describe('带原有 Markdown 标记的整行正文小标题。'),
    replacement: headingText
      .describe('只填小标题文字，程序保留原标记和层级。') }),
  z.strictObject({ ...edit, kind: z.literal('merge'), nextQuote: lintAnchor, replacement: revisedParagraph, source: lintSourceReference,
    followingQuote: lintAnchor.optional().describe('合并第三段时，逐字引用紧邻第二段的正文。'),
    supportingSources: z.array(lintSourceReference).max(2).optional().describe('合并涉及多份材料的段落时，提供其他材料的原文。') }),
]);
const maxLintEdits = 100;
const lintSubmission = z.strictObject({ baseBodyVersionId: shortText(200), edits: z.array(z.unknown()).max(maxLintEdits) });
// Leave item validation to the save handler so one malformed edit cannot block the others.
const { $schema: _submissionSchema, ...lintSubmissionSchema } = z.toJSONSchema(lintSubmission, { target: 'draft-07' });
export const LINT_SUBMISSION_SCHEMA = lintSubmissionSchema;

export interface LintSource {
  id: string;
  text: string;
  instructionAuthority: 'none';
  sourceType?: 'search_excerpt';
  useBoundary?: string;
}

type FindingAnchor = { id: string; quote: string; originQuote?: string; bodyVersionId?: string; severity?: 'required' | 'suggestion';
  kind?: string; issue?: string; repairTarget?: string };

export interface ReviewExcerptSelection {
  readonly baseBodyHash: string;
  readonly findingQuote: string;
  readonly quote: string;
  readonly fixedEdits: readonly { quote: string; replacement: string }[];
}

/** Only the selected excerpt is generated. Author-selected text stays with the application. */
export function bindReviewExcerpt<T extends FindingAnchor>(base: Pick<ArtifactVersion, 'id' | 'content' | 'contentHash'>,
  findings: readonly T[], selection: ReviewExcerptSelection) {
  const fail = (message: string): never => { throw new ToolExecutionFault('REVIEW_EDITS_INVALID', message, true); };
  if (base.contentHash !== selection.baseBodyHash) return fail('原稿已变化，请重新选定要修订的原句。');
  const finding = findings.find(item => item.quote === selection.findingQuote);
  if (!finding) return fail('选定的原句需要关联本轮已保存的审稿意见。');
  if (!withinSentence(selection.quote)) return fail('主笔只接收一句原文或其中的连续片段。');
  const paragraphs = articleParagraphs(base.content);
  const locate = (quote: string) => {
    const start = base.content.indexOf(quote);
    const end = start + quote.length;
    const index = paragraphs.findIndex(p => p.start <= start && p.end >= end);
    const paragraph = paragraphs[index];
    if (!quote.trim() || !paragraph || !isArticleBodyBlock(paragraph, index) || base.content.indexOf(quote, start + 1) !== -1) {
      return fail('选定的文字必须在原稿正文内逐字对应，并能唯一定位。');
    }
    return { start, end, paragraph };
  };
  const target = locate(selection.quote);
  const fixed = selection.fixedEdits.map(({ quote, replacement }) => ({ ...locate(quote), replacement }));
  // Check the bound ranges before dispatching a model request.
  const ranges = [target, ...fixed].sort((a, b) => a.start - b.start);
  if (ranges.some((range, index) => index > 0 && ranges[index - 1]!.end > range.start)) {
    return fail('选定的修订范围互相重叠。');
  }
  return {
    finding,
    paragraphId: target.paragraph.id,
    quote: selection.quote,
    apply(input: unknown) {
      const parsed = excerptEdits.safeParse(input);
      if (!parsed.success || parsed.data.baseBodyVersionId !== base.id) return fail('只提交这版稿件选定原句的替换文字。');
      // This slot replaces one sentence. A following explanation stays in the raw tool receipt only.
      const replacement = firstSentence(parsed.data.replacement);
      if (replacement.includes(selection.quote) || /^ {0,3}#{1,6}\s/u.test(replacement)) {
        return fail('请在原处收窄选择的原句，只提交改后的正文句子。');
      }
      return { content: replaceSpans(base.content, [{ ...target, replacement }, ...fixed], fail), protectedHypotheses: [] };
    },
  };
}

/** Apply only paragraphs bound to an original finding and verbatim text in the current draft. */
export function applyReviewEdits(content: string, bodyVersionId: string, input: unknown,
  findings: readonly FindingAnchor[], sources: readonly LintSource[], reconcileRecorded = false) {
  const fail = (message: string): never => { throw new ToolExecutionFault('REVIEW_EDITS_INVALID', message, true); };
  const parsed = (reconcileRecorded ? recordedReviewEdits : reviewEdits).safeParse(input);
  if (!parsed.success) return fail(`按局部修订格式提交：${parsed.error.issues.slice(0, 6).map(issue =>
    `reviewEdits.${issue.path.join('.')} ${issue.message}`).join('；')}`);
  if (parsed.data.baseBodyVersionId !== bodyVersionId) return fail('修订只能修改当前绑定的稿件版本。');
  const paragraphs = articleParagraphs(content);
  const protectedHypotheses: string[] = [];
  const relatedTarget = (edit: z.infer<typeof relatedAnchor>) => {
    const targetIndex = paragraphs.findIndex(candidate => candidate.id === edit.paragraphId);
    const target = paragraphs[targetIndex];
    if (!target || !isArticleBodyBlock(target, targetIndex) || !target.text.includes(edit.quote)) {
      return fail(`关联修改须引用 ${edit.paragraphId} 内逐字存在的正文，保留标题和块引用。`);
    }
    return { target, targetIndex };
  };
  const droppedIn = new Set<string>();
  const covered = new Set<string>();
  const retained: FindingAnchor[] = [];
  const dropSentence = (paragraph: (typeof paragraphs)[number], quote: string) => {
    const start = paragraph.text.indexOf(quote);
    const end = start + quote.length;
    const before = paragraph.text.slice(0, start);
    const after = paragraph.text.slice(end);
    const sentenceEnd = /[。！？!?][”’」』）)"']*\s*$/u;
    if (start < 0 || paragraph.text.indexOf(quote, start + 1) >= 0 ||
        (before.trim() && !sentenceEnd.test(before)) || !sentenceEnd.test(quote)) {
      return fail(`只删除 ${paragraph.id} 内可唯一定位的完整原句。`);
    }
    if (!(before + after).trim()) {
      if (paragraph.listItem) return fail('列表项须保留本项内容和原有编号。');
      if (!withinSentence(quote)) return fail(`整段删除 ${paragraph.id} 的多句正文时，请用 paragraph 并将 replacement 留空。`);
    }
    if (droppedIn.has(paragraph.id)) return fail(`请合并 ${paragraph.id} 的删除，每个段落只提交一次。`);
    droppedIn.add(paragraph.id);
    return { start: paragraph.start + start, end: paragraph.start + end, replacement: '' };
  };
  const changesForEdit = (change: typeof parsed.data.edits[number], editIndex: number) => {
    const field = `reviewEdits.edits[${editIndex}]`;
    const finding = findings.find(finding => finding.id === change.findingId);
    if (!finding) return fail(`${field}.findingId 未匹配到本轮意见：${change.findingId}。`);
    if (!reconcileRecorded && covered.has(finding.id)) return fail('同一意见只能交代一次。');
    covered.add(finding.id);
    if (change.kind === 'retain') {
      retained.push(finding);
      return [];
    }
    const origin = reviewOriginQuote(content, finding.quote, finding.originQuote);
    const grouped = change.kind === 'paragraph' && !!change.alsoResolves?.length;
    if (origin && change.kind !== 'sentence' && !(grouped && !change.replacement.includes(origin))) {
      return fail(`${field}.kind（${finding.id}）已绑定 originQuote，请用 sentence 在原句收窄；相关段落填在这条的 relatedEdits 中。`);
    }
    const quote = origin ?? finding.quote;
    const heading = reviewHeadingTarget(content, quote, paragraphs);
    if (change.kind === 'section_heading') {
      if (!heading) return fail('section_heading 只能用于引用了唯一正文小标题的意见。');
      return [{ start: heading.start, end: heading.start + heading.line.length,
        replacement: replaceHeadingText(heading.line, change.replacement, true, fail) }];
    }
    if (heading) return fail(`这条意见指向 ${heading.paragraphId} 的小标题，请用 section_heading 并填写新标题文字。`);
    const start = quote ? content.indexOf(quote) : -1;
    const end = start + (quote?.length ?? 0);
    const targets = reviewTargetParagraphs(content, quote, paragraphs);
    if (!targets.length) {
      if (finding.bodyVersionId && finding.bodyVersionId !== bodyVersionId && !content.includes(quote)) {
        return fail('这条意见引用的是上一版正文，当前稿里已经没有这句。请用 kind=retain 和 reason 说明目前如何表述，留给终审复核；不能按旧段号删除现稿。');
      }
      return fail('只能修订这版稿件中可唯一定位的审稿原句。');
    }
    const dropQuote = change.kind === 'drop_claim' ? change.quote : undefined;
    let anchorStart = start;
    let anchorEnd = end;
    if (dropQuote) {
      const offset = quote.indexOf(dropQuote);
      if (offset < 0 || quote.indexOf(dropQuote, offset + 1) >= 0 || !withinSentence(dropQuote)) {
        return fail(`${field}.quote 须逐字引用本条意见引文中可以唯一定位的一个完整原句。`);
      }
      anchorStart = start + offset;
      anchorEnd = anchorStart + dropQuote.length;
    }
    const single = content.indexOf(quote, start + 1) < 0 ? targets.find(p => p.start <= anchorStart && p.end >= anchorEnd) : undefined;
    const selectedId = change.kind === 'paragraph' ? change.paragraphId : undefined;
    const paragraph = selectedId ? targets.find(p => p.id === selectedId) : single;
    if (!paragraph) {
      return fail(`使用 kind=paragraph，paragraphId 请从本条引文对应的 ${targets.map(p => p.id).join('、')} 中选一个，replacement 只填这一段。`);
    }
    const index = paragraphs.indexOf(paragraph);
    if (change.kind === 'paragraph') {
      for (const id of change.alsoResolves ?? []) {
        const other = findings.find(f => f.id === id);
        const boundQuote = other && (reviewOriginQuote(content, other.quote, other.originQuote) ?? other.quote);
        if (!boundQuote || covered.has(id) || !reviewTargetParagraphs(content, boundQuote, paragraphs).includes(paragraph) ||
            change.replacement.includes(boundQuote)) {
          return fail(`alsoResolves 中的 ${id} 须为这段改动实际处理的另一条意见，已绑定的原句也须在这一段得到修订。`);
        }
        covered.add(id);
      }
    }
    if (!origin && change.kind === 'sentence' && !completeSentence(paragraph.text, quote, start - paragraph.start)) {
      return fail(`${field}.kind（${finding.id}）的 quote 不是完整原句。请用 paragraph 修改原句所在段。`);
    }
    if (change.kind === 'drop_claim') {
      return [dropSentence(paragraph, dropQuote ?? quote),
        ...(change.relatedEdits ?? []).map(edit => dropSentence(relatedTarget(edit).target, edit.quote))];
    }
    if (change.kind === 'remove') return [{ start, end, replacement: '' }];
    if (change.kind === 'hypothesis') {
      if (!(start === paragraph.start || /[。！？!?][”’」』）)"']*\s*$/u.test(content.slice(paragraph.start, start))) ||
          !(end === paragraph.end || /[。！？!?][”’」』）)"']*$/u.test(quote))) return fail('用假设替换一整句，保留周围原文。');
      if (/[，、\s]$/u.test(change.condition) || /^\s*(?:如果|假如|假设|要是)/u.test(change.condition) ||
          /^\s*[，、]/u.test(change.consequence)) return fail('假设只填写条件和结果，程序会接成一句。');
      const hypothesis = `${change.lead ?? '如果'}${change.condition.trim()}，${change.consequence.trim()}。`;
      protectedHypotheses.push(hypothesis);
      return [{ start, end, replacement: hypothesis }];
    }
    const replacement = change.kind === 'sentence' ? firstSentence(change.replacement) : change.replacement?.trim();
    if (change.kind === 'source') {
      const source = change.source;
      if (!sources.some(candidate => candidate.id === source.id && candidate.text.includes(source.quote)) ||
          /^\s{0,3}#{1,6}\s/u.test(source.quote)) return fail('材料订正须附当前请求中的原句作为依据，没出处的反例用假设。');
      if (replacement === undefined) return [{ start, end, replacement: source.quote }];
      if (replacement.includes(quote)) return fail('提交已合并材料的完整段落，移除原来的问题句。');
    }
    if (replacement === undefined || (!replacement && change.kind !== 'paragraph') ||
        (change.kind === 'sentence' ? /^ {0,3}#{1,6}\s/u.test(replacement) || replacement === quote
      : isArticleHeading({ ...paragraph, text: replacement }, index)) ||
        (change.kind === 'paragraph' && replacement === paragraph.text.trim())) {
      return fail('提交修好的完整段落，保留文章标题。无需修改时跳过这条意见。');
    }
    if (paragraph.listItem && !replacement) return fail('列表项须保留本项内容和原有编号。');
    if (!reconcileRecorded && change.kind === 'paragraph' && finding.severity === 'required' &&
        (finding.kind === 'inference' || finding.kind === 'attribution') &&
        /设想|假设场景|构造.{0,8}场景|场景.{0,8}构造|未经.{0,8}支持的频率/u.test(`${finding.issue ?? ''} ${finding.repairTarget ?? ''}`) &&
        single && completeSentence(paragraph.text, quote, start - paragraph.start) &&
        plainSentences(replacement).some(sentence => normalizedSentence(sentence) === normalizedSentence(quote))) {
      return fail('原句仍独立作出同一断言。请删掉无依据的句子，或在句中写出使结果成立的具体条件。确有依据时用 retain 说明。');
    }
    const linked = change.kind === 'paragraph' || change.kind === 'sentence' ? (change.relatedEdits ?? []).map(edit => {
      const { target, targetIndex } = relatedTarget(edit);
      const text = edit.replacement.trim();
      if (!text && target.listItem) return fail('列表项须保留本项内容和原有编号。');
      if (!text && edit.quote !== target.text) {
        return fail(`删除 ${edit.paragraphId} 时须逐字引用完整段落。`);
      }
      if (isArticleHeading({ ...target, text }, targetIndex) || text === target.text.trim() || text.includes(edit.quote)) {
        return fail(`请在 ${edit.paragraphId} 的完整修订段中改掉重复推断。relatedEdits 的 replacement 不能照留 quote 再追加解释；无需修改时移除这项关联编辑。`);
      }
      if (!reconcileRecorded && text && change.kind === 'sentence' && withinSentence(text)) {
        const start = target.text.indexOf(edit.quote);
        if (completeSentence(target.text, edit.quote, start)) {
          if (target.text.indexOf(edit.quote, start + 1) !== -1) return fail(`${edit.paragraphId} 的关联原句重复，无法唯一定位。`);
          return { start: target.start + start, end: target.start + start + edit.quote.length, replacement: text };
        }
      }
      return { start: target.start, end: target.end, replacement: text };
    }) : [];
    return [change.kind === 'sentence' ? { start, end, replacement }
      : { start: paragraph.start, end: paragraph.end, replacement }, ...linked];
  };
  const errors: string[] = [];
  const changes = parsed.data.edits.flatMap((change, index) => {
    try {
      const replacements = changesForEdit(change, index);
      if (!reconcileRecorded) {
        for (const { start, end, replacement } of replacements) {
          const label = introducedReviewLabel(content.slice(start, end), replacement);
          if (label) return fail(`新增了审校标签「${label}」。删去无依据的断言，或直接写出使例子成立的具体条件。`);
        }
      }
      return replacements;
    } catch (error) {
      if (!(error instanceof ToolExecutionFault) || error.code !== 'REVIEW_EDITS_INVALID') throw error;
      errors.push(`reviewEdits.edits[${index}]（${change.findingId}）：${error.message}`);
      return [];
    }
  });
  if (errors.length) return fail(errors.slice(0, 6).join('\n'));
  if (!reconcileRecorded) {
    const missing = findings.filter(f => f.severity === 'required' && !covered.has(f.id));
    if (missing.length) return fail(`下列必须处理的意见尚无结果：${missing.map(f => f.id).join('、')}。请提交修改；同段合并写 alsoResolves，决定保留原文写 retain 和具体理由。`);
  }
  const ordered = [...changes].sort((a, b) => a.start - b.start);
  const clash = ordered.find((change, i) => i > 0 && change.start < ordered[i - 1]!.end);
  if (clash) {
    const p = paragraphs.find(p => p.start <= clash.start && p.end > clash.start);
    return fail(`两条局部修改不能覆盖同一处原文（${p?.id ?? '同一段'}）。该段只交一份修改，涉及多条段落意见时用 alsoResolves 关联其他 findingId。`);
  }
  const revised = replaceSpans(content, changes, fail);
  for (const finding of retained) {
    const quote = reviewOriginQuote(content, finding.quote, finding.originQuote) ?? finding.quote;
    if (quote && revised.split(quote).length < content.split(quote).length) {
      return fail(`${finding.id} 已标记 retain，但其他修改移除了该引文。请把这条意见关联到实际处理它的修改。`);
    }
  }
  const linkedReplacements = parsed.data.edits.some(change =>
    (change.kind === 'paragraph' || change.kind === 'sentence') && change.relatedEdits?.length);
  if (!reconcileRecorded && linkedReplacements && changes.some(change => change.replacement)) {
    const previousRepeats = new Set(findAdjacentRepeatCandidates(paragraphs).filter(isRepeatedSentence).map(repeatKey));
    const repeat = findAdjacentRepeatCandidates(articleParagraphs(revised)).find(pair => isRepeatedSentence(pair) &&
      !previousRepeats.has(repeatKey(pair)));
    if (repeat) return fail(`修订让 ${repeat.earlier.paragraphId} 和 ${repeat.later.paragraphId} 新增了相同的句子。完整的句子留在最需要它的一段，另一段保留自己的判断或做法。`);
  }
  return { content: revised, protectedHypotheses };
}

function replaceSpans(content: string, changes: { start: number; end: number; replacement: string }[],
  fail: (message: string) => never) {
  let result = content;
  let boundary = content.length;
  for (const { start, end, replacement } of [...changes].sort((a, b) => b.start - a.start)) {
    if (end > boundary) return fail('两条局部修改不能覆盖同一处原文。');
    result = result.slice(0, start) + replacement + result.slice(end);
    boundary = start;
  }
  return result;
}

export function isArticleHeading(paragraph: { text: string; listItem?: boolean }, index: number) {
  return /^ {0,3}#{1,6}(?:\s|$)/mu.test(paragraph.text) ||
    /(?:^|\r?\n) {0,3}(?:=+|-+)\s*$/u.test(paragraph.text) ||
    (index === 0 && !paragraph.listItem && isPlainArticleTitle(paragraph.text));
}

export function isArticleBodyBlock(paragraph: { text: string; title?: boolean; protected?: boolean; listItem?: boolean }, index: number) {
  return !paragraph.title && !paragraph.protected && !isArticleHeading(paragraph, index);
}

const sectionHeadingLine = /^(#{2,6}[\t ]+)([^#\s][^\r\n]*?)([\t ]+#+[\t ]*|[\t ]*)$/u;
const sectionOrdinal = /^(?:\d{1,3}(?:[｜|、．][\t ]*|\.[\t ]+)|[一二三四五六七八九十百]+[、．｜|][\t ]*|[（(](?:\d{1,3}|[一二三四五六七八九十百]+)[）)][\t ]*)/u;

function replaceHeadingText(line: string, text: string, preserveNumber: boolean, fail: (message: string) => never) {
  const heading = sectionHeadingLine.exec(line)!;
  let replacement = text.trim();
  const ordinal = preserveNumber ? sectionOrdinal.exec(heading[2]!)?.[0] : undefined;
  if (ordinal) {
    const supplied = sectionOrdinal.exec(replacement)?.[0];
    if (supplied && supplied !== ordinal) return fail('请只改小标题文字，原有编号会保留。');
    if (!supplied) replacement = ordinal + replacement;
  }
  if (replacement === heading[2]) return fail('新小标题与原文相同。决定保留时请说明理由。');
  return heading[1]! + replacement + heading[3]!;
}
const lintSentenceEnd = /[。！？!?][”’」』）)"']*$/u;
const lintExistingBoundary = /[。！？!?.…；;][”’」』）)"']*$/u;
const markdown = unified().use(remarkParse);
const sampleCounts = (text: string) =>
  (text.normalize('NFKC').match(/\d+(?:[.,]\d+)*\s*[万千亿]?\s*(?:名|位|人次|人|款|辆|份|家|所|例)/gu) ?? [])
    .map(count => count.replace(/[\s,]/gu, '').replace(/[名位]$/u, '人'));

// Compare whole values even when the edit is anchored on a single digit. Removing
// a redundant sentence or spelling out a number alone is not a numerical substitution.
function changedFigure(before: string, after: string): string | undefined {
  const values = (text: string) => (text.normalize('NFKC').match(/(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?:[ \t]*%)?/gu) ?? [])
    .map(value => value.replace(/[, \t]/gu, ''));
  const balance = new Map<string, number>();
  for (const value of values(before)) balance.set(value, (balance.get(value) ?? 0) - 1);
  for (const value of values(after)) balance.set(value, (balance.get(value) ?? 0) + 1);
  if ([...balance.values()].some(count => count < 0)) return [...balance].find(([, count]) => count > 0)?.[0];
}

type LintOptions = { checkIntroducedRepeats?: boolean; checkDetachedReferences?: boolean; checkLocalSampleSizes?: boolean;
  preserveBoundaries?: boolean; legacyContextEdits?: boolean; preserveFigures?: boolean;
  validateBody?: (content: string, headingBaseline: string) => void };

/** Apply bounded edits against exact anchors in the current article. */
function applyLocalEdits(content: string, bodyVersionId: string, input: unknown,
  sources: readonly LintSource[], protectedHypotheses: readonly string[], options: LintOptions) {
  const fail = (message: string): never => { throw new ToolExecutionFault('FINAL_LINT_INVALID', message, true); };
  const parsed = lintSubmission.safeParse(input);
  if (!parsed.success) return fail(`按终稿检查格式提交局部修改：${parsed.error.issues[0]!.message}`);
  if (parsed.data.baseBodyVersionId !== bodyVersionId) return fail('终稿检查只能修改当前绑定的稿件版本。');
  const paragraphs = articleParagraphs(content);
  let subheadingOffsets: Set<number | undefined> | undefined;
  const authorizedSource = (source: z.infer<typeof lintSourceReference>) =>
    sources.some(candidate => candidate.id === source.id && candidate.text.includes(source.quote));
  const touchesProtected = (start: number, end: number) => protectedHypotheses.some(text => {
    for (let pos = content.indexOf(text); pos >= 0; pos = content.indexOf(text, pos + 1)) {
      if (pos < end && pos + text.length > start) return true;
    }
    return false;
  });
  const locateEdit = (change: z.infer<typeof lintEdit>) => {
    const paragraphId = change.kind === 'context' ? change.paragraphId : undefined;
    const named = paragraphId ? paragraphs.find(p => p.id === paragraphId) : undefined;
    // Earlier context receipts used the heading's ID for a whole adjacent paragraph.
    const legacyMatches = named && named.text !== change.quote
      ? paragraphs.filter(p => p.packedInto === paragraphId && !p.listItem && !p.protected && !p.title && p.text === change.quote)
      : [];
    const bound = legacyMatches.length === 1 && !named?.text.includes(change.quote) ? legacyMatches[0] : named;
    if (paragraphId && !bound) return fail(`paragraphId=${paragraphId} 未指向当前原稿中的段落。`);
    const scope = bound?.text ?? content;
    const offset = scope.indexOf(change.quote);
    if (offset < 0 || scope.indexOf(change.quote, offset + 1) !== -1) return fail(bound
      ? `请逐字引用 ${paragraphId} 中的完整正文段。` : '替换前的原句必须逐字引用，并且在这版稿件中只出现一次。');
    const start = (bound?.start ?? 0) + offset;
    const end = start + change.quote.length;
    const index = paragraphs.findIndex(paragraph => paragraph.start <= start && paragraph.end >= end);
    const paragraph = paragraphs[index];
    if (bound && change.quote !== bound.text) return fail(`context 的 quote 须逐字引用 ${paragraphId} 里的完整正文段。`);
    if (change.kind === 'section_heading') {
      const heading = sectionHeadingLine.exec(change.quote);
      subheadingOffsets ??= new Set(markdown.parse(content).children
        .flatMap(node => node.type === 'heading' && node.depth > 1 ? [node.position?.start.offset] : []));
      if (!paragraph || index === 0 || !subheadingOffsets.has(start) || start !== paragraph.start ||
          change.quote !== paragraph.text.split(/\r?\n/u, 1)[0] || !heading ||
          touchesProtected(start, end)) {
        return fail('请逐字引用整行正文小标题，只修改其文字，保留主标题。');
      }
      return { start, end, replacement: replaceHeadingText(change.quote, change.replacement, options.preserveBoundaries !== false, fail) };
    }
    if (!paragraph || !isArticleBodyBlock(paragraph, index)) {
      return fail('请逐字引用同一个正文段落里的连续原文，保留标题、块引用和其它段落。');
    }
    if (options.preserveFigures !== false && ['wording', 'reference', 'context'].includes(change.kind)) {
      const result = change.kind === 'context' ? change.replacement.trim()
        : content.slice(paragraph.start, start) + change.replacement + content.slice(end, paragraph.end);
      const figure = changedFigure(content.slice(paragraph.start, paragraph.end), result);
      if (figure) return fail(`这处润色把原有数字换成了 ${figure}。请保留原句的数值，存疑处交给事实核查。`);
    }
    if (options.checkLocalSampleSizes !== false && ['wording', 'reference', 'context'].includes(change.kind) &&
        /样本|受访|受试/u.test(change.replacement)) {
      const local = new Set(sampleCounts(paragraph.text));
      const added = sampleCounts(change.replacement).find(count => !local.has(count));
      if (added) return fail('这条文字调整新带入了本段没有的样本数量（' + added + '）。回指时可直接说是哪项调查或哪个指标，原段的统计范围照留。');
    }
    if (change.kind === 'merge') {
      const anchors = change.followingQuote ? [change.nextQuote, change.followingQuote] : [change.nextQuote];
      const following = paragraphs.slice(index + 1, index + 1 + anchors.length);
      const last = following.at(-1);
      const replacement = change.replacement.trim();
      if (paragraph.listItem || !last || following.length !== anchors.length || following.some((p, i) => {
        const anchor = anchors[i]!;
        const offset = p.text.indexOf(anchor);
        return p.listItem || !isArticleBodyBlock(p, index + i + 1) || offset < 0 || p.text.indexOf(anchor, offset + 1) !== -1;
      }) ||
          isArticleHeading({ ...paragraph, text: replacement }, index) || touchesProtected(paragraph.start, last.end)) {
        return fail('合并只处理逐字定位的相邻正文段落，保留小标题和已绑定的假设。');
      }
      const references = [change.source, ...(change.supportingSources ?? [])];
      if (!references.every(authorizedSource) || (change.followingQuote && new Set(references.map(ref => ref.id)).size < 2)) {
        return fail('合并段落要逐字引用当前请求中的材料。合并三段时，请至少提供两份不同材料的依据。');
      }
      return { start: paragraph.start, end: last.end, replacement };
    }
    if (change.kind === 'context') {
      const replacement = change.replacement.trim();
      if (paragraph.listItem && !replacement) return fail('列表项须保留本项内容和原有编号。');
      if (!replacement && (change.quote !== paragraph.text || touchesProtected(paragraph.start, paragraph.end))) {
        return fail('删除整段须逐字引用完整段落，保留已绑定的假设。');
      }
      if (replacement === paragraph.text.trim() || isArticleHeading({ ...paragraph, text: replacement }, index)) {
        return fail('请提交接好上下文的完整段落，保留文章标题。');
      }
      return { start: paragraph.start, end: paragraph.end, replacement };
    }
    if (touchesProtected(start, end)) return fail('保留修订时绑定的假设句，避免把假设改写成事实。');
    const coversParagraph = change.quote.trim() === paragraph.text.trim();
    if ((!change.replacement && coversParagraph) ||
        (!coversParagraph && withinSentence(change.quote) && !withinSentence(change.replacement)) ||
        isArticleHeading({ text: change.replacement }, -1) || change.quote === change.replacement) {
      return fail('请在原引用范围内修改，保留段落和小标题。');
    }
    if (change.kind === 'material' && !authorizedSource(change.source)) {
      return fail('按材料订正时，要逐字引用当前请求内的材料原句。');
    }
    if (options.preserveBoundaries !== false && !change.replacement && lintSentenceEnd.test(change.quote)) {
      const before = content.slice(paragraph.start, start).trimEnd();
      const after = content.slice(end, paragraph.end).trimStart();
      if (before && !lintExistingBoundary.test(before) && /^[\p{L}\p{N}“‘「『]/u.test(after)) {
        // The colon introduces a disposable explanation within the first sentence.
        if (/\p{Script=Han}$/u.test(before) && /^：.+。$/u.test(change.quote) && withinSentence(change.quote)) {
          return { start, end, replacement: '。' };
        }
        return fail('删除范围带走了两段保留文字之间的句末标点。请缩小引用范围，或在 replacement 中保留需要的标点。');
      }
    }
    return { start, end, replacement: change.replacement };
  };
  type Edit = z.infer<typeof lintEdit>;
  const accepted: { index: number; edit: Edit; change: ReturnType<typeof locateEdit> }[] = [];
  const rejected: { index: number; code: string; message: string; paragraphPairs?: string[][];
    reference?: { paragraphId: string; phrase: string } }[] = [];
  let repeats: Set<string> | undefined;
  let revised = content;
  let headingBaseline = content;
  for (const [offset, item] of parsed.data.edits.entries()) {
    const index = offset + 1;
    try {
      const decoder = options.legacyContextEdits && item && typeof item === 'object' && 'kind' in item && item.kind === 'context'
        ? legacyContextEdit : lintEdit;
      const decoded = decoder.safeParse(item);
      if (!decoded.success) {
        const issue = decoded.error.issues[0]!;
        fail(`这条修改的字段不符合格式（${issue.path.join('.') || '整条'}）。`);
      }
      const edit = decoded.data!;
      const change = locateEdit(edit);
      const conflict = accepted.find(prior => change.start < prior.change.end && prior.change.start < change.end);
      if (conflict) fail(`修改范围和已接受的第 ${conflict.index} 条重叠。`);
      const candidate = replaceSpans(content, [...accepted.map(prior => prior.change), change], fail);
      const nextBaseline = edit.kind === 'section_heading'
        ? replaceSpans(content, [...accepted.filter(prior => prior.edit.kind === 'section_heading').map(prior => prior.change), change], fail)
        : headingBaseline;
      // Historical receipts remain reproducible with the previous boundary rules.
      if (options.preserveBoundaries !== false) {
        const label = introducedReviewLabel(revised, candidate);
        if (label) fail(`修改加入了审校标签「${label}」。请直接保留场景条件或回指人物的具体动作。`);
        if (leavesConditionlessConsequence(revised, candidate)) {
          fail('修改使假设结果脱离了原来的条件。请保留条件，或连同不需要的结果一起删去。');
        }
      }
      options.validateBody?.(candidate, nextBaseline);
      if (edit.kind !== 'section_heading' && candidate !== revised) {
        const before = articleParagraphs(revised);
        const after = articleParagraphs(candidate);
        if (options.checkDetachedReferences !== false) {
          const reference = detachedComparison(before, after);
          if (reference) {
            rejected.push({ index, code: 'FINAL_LINT_DETACHED_REFERENCE',
              message: `这条修改删掉了「${reference.phrase}」在附近指向的具体变化。请保留简短的前情，或删去依赖它的回指。`, reference });
            continue;
          }
        }
        if (options.checkIntroducedRepeats !== false) {
          repeats ??= new Set(findAdjacentRepeatCandidates(before).map(repeatKey));
          const candidates = findAdjacentRepeatCandidates(after);
          // Removing an entire paragraph brings surviving language together
          // without introducing any new wording.
          const introduced = edit.kind === 'context' && !change.replacement ? []
            : candidates.filter(pair => pair.strong && !repeats!.has(repeatKey(pair))).slice(0, 4);
          if (introduced.length) {
            rejected.push({ index, code: 'FINAL_LINT_ADJACENT_REPEAT', message: '这条修改使相邻段落新增了高度重复的内容。',
              paragraphPairs: introduced.map(pair => [pair.earlier.paragraphId, pair.later.paragraphId]) });
            continue;
          }
          repeats = new Set(candidates.map(repeatKey));
        }
      }
      accepted.push({ index, edit, change });
      revised = candidate;
      headingBaseline = nextBaseline;
    } catch (error) {
      if (!(error instanceof ToolExecutionFault)) throw error;
      rejected.push({ index, code: error.code, message: error.message });
    }
  }
  return { content: revised, headingBaseline, edits: { baseBodyVersionId: bodyVersionId, edits: accepted.map(prior => prior.edit) },
    appliedIndexes: accepted.map(prior => prior.index), rejected };
}

// Only the removable preface is matched. A named disclosure, standalone
// limitation, or sentence whose actual conclusion still needs writing stays put.
const breakdownQuestion = /^(?:[^，,。！？；;]{0,45}(?:多少|几成)[^，,。！？；;]{0,28})[，,]\s*/u;
const workingMaterialAside = /^(?:(?:手头|现有|已有)的?)?(?:材料|资料|数据)(?:中|里)?(?:没有|没|并未|无法|未能)(?:拆开|拆清|拆分|细分)(?:计算|[^，,。！？；;]{1,36}(?:多少|几成))?[，,]\s*(?:因此|因而|所以)?/u;
function findEditorialAsides(body: string) {
  const cuts: { paragraphId: string; removed: string }[] = [];
  if (!/(?:拆开|拆清|拆分|细分)/u.test(body)) return cuts;
  const paragraphs = new Map(articleParagraphs(body).map(p => [p.start, p]));
  for (const node of markdown.parse(body).children) {
    // Exclude quoted speech, markdown links, code, blockquotes, and attributed documents.
    if (node.type !== 'paragraph' || !node.children.every(child => child.type === 'text')) continue;
    const p = paragraphs.get(node.position?.start.offset ?? -1);
    if (!p || /[“”「」『』《》"`]/u.test(p.text)) continue;
    for (const sentence of p.text.matchAll(/[^。！？!?；;\r\n]+/gu)) {
      const original = sentence[0];
      const leadingAside = workingMaterialAside.exec(original)?.[0];
      const question = leadingAside ? '' : breakdownQuestion.exec(original)?.[0] ?? '';
      const aside = leadingAside ?? workingMaterialAside.exec(original.slice(question.length))?.[0];
      if (!aside || /(?:年报|公告|通报|报告|合同|条款|披露)/u.test(question)) continue;
      const removed = question + aside;
      const conclusion = original.slice(removed.length);
      if (!/^不能(?:把|拿|用).+(?:当成|当作|等同|算出|证明)/u.test(conclusion)) continue;
      const preceding = p.text.slice(0, sentence.index);
      if (/^不能(?:把|拿|用)(?:它|其|这个|这一)/u.test(conclusion) && !/(?:率|口径|指标|统计|均值|收入|利润)/u.test(preceding)) continue;
      const kept = preceding + p.text.slice(sentence.index + removed.length);
      const amounts = new Set(kept.match(/\d+(?:\.\d+)?%?/gu));
      if ((removed.match(/\d+(?:\.\d+)?%?/gu) ?? []).some(amount => !amounts.has(amount))) continue;
      cuts.push({ paragraphId: p.id, removed });
    }
  }
  return cuts;
}

export function applyLintEdits(content: string, bodyVersionId: string, input: unknown,
  sources: readonly LintSource[], protectedHypotheses: readonly string[] = [],
  options: LintOptions & { trimEditorialAsides?: boolean } = {}) {
  const { headingBaseline, ...lint } = applyLocalEdits(content, bodyVersionId, input, sources, protectedHypotheses, options);
  const candidates = options.trimEditorialAsides ? findEditorialAsides(lint.content) : [];
  const editorialCuts: { paragraphId: string; removed: string; applied: boolean; reason?: string }[] = [];
  for (let start = 0; start < candidates.length; start += maxLintEdits) {
    const batch = candidates.slice(start, start + maxLintEdits);
    const edits = batch.map(({ removed }) => ({ kind: 'wording', quote: removed, replacement: '', reason: '原句后半已写清统计范围，可直接保留。' }));
    const trimmed = applyLocalEdits(lint.content, bodyVersionId, { baseBodyVersionId: bodyVersionId, edits },
      sources, protectedHypotheses, { ...options, validateBody: (candidate) => options.validateBody?.(candidate, headingBaseline) });
    batch.forEach((cut, i) => {
      const rejection = trimmed.rejected.find(item => item.index === i + 1);
      editorialCuts.push(rejection ? { ...cut, applied: false, reason: rejection.message } : { ...cut, applied: true });
    });
    lint.content = trimmed.content;
  }
  return { ...lint, editorialCuts };
}
