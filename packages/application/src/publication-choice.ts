import { unified } from 'unified';
import remarkParse from 'remark-parse';
import type { SessionStore } from '../../runtime/session/src/index.js';
import { ToolExecutionFault } from '../../runtime/tools/src/index.js';
import { withoutPrivatePostscript, type StoragePort, type MutationResult } from '../../writing-core/src/index.js';
import { storyReferences } from './research-readings.js';
import { narrativeVoiceCues } from './article-prose-lint.js';
import { factValues, listFactDurations, observationLimits, unsupportedIncomingContact } from './fact-ledger-comparison.js';

export interface PublicationCandidate { title: string; opening: string | null; distributionCopy: string | null; rationale: string }
export interface PublicationCandidates { id: string; bodyVersionId: string; candidates: PublicationCandidate[] }
export type PublicationCandidateSubmission = { candidates?: PublicationCandidate[]; replacements?: { index: number; title: string; rationale?: string; distributionCopy?: string | null }[] };

const practicalTitleInstruction = '问“该做什么”“怎样避免”“记录怎么查”等实操题，在 rationale 里用「」逐字引用正文给这个人的具体做法。问“为什么能”“为何还能”等成因时，照样引出让这个结果成为可能的具体条件或过程。每条引文至少四字。问哪几项，就分开引出至少两项。重述结果、提出疑问或建议以后做什么都不能解释成因。没有回答就换题。';
const leadTitleInstruction = '先比较候选各自让读者追问什么。正文从一个人的难题写起，结尾还在回答他为什么为难，首推写出他实际碰到的难处。写姓名时，把题中每个动作（含“为什么”后面默认已做的事）对回正文同一人的原句。只有他讲的见闻或本人的一项经历，就写到这里。后续只见于同行或另一人的经历，换成相应主语，别给他续故事。拿掉这条人物线依旧能成立的背景问题往后排。主问题本来就在解释机制时，以机制为准。围绕全文主线比较。逐条核对题目预设的结果。群体的变化不能推出其中某个人的决定。选题、正文和导语都可能把两件事连错，找不到同一人实际作出这个选择的依据，就用他确实说过的话或遇到的事。每条都先把题面当成陈述，逐个对照原话里的动作、地点、对象、结果和先后顺序。有 observationLimits 时逐条核对原句。标题和导语凡写“都、所有、均”，题面本身须保住限定对象和观察时段。写不下就换一个有出处的动作，不靠正文或理由补条件。标题和导语保留金额的条件，估价、上限、报价不能写成实际成交或到手。正文推想的地点和原因不能做题目前提。原文的备选项不能并列成已发生的结果；写过哪件事，要能指出这件事实际发生的原句。并排比较时别让不同动作看起来像同一规律。删掉没有出处的修饰，仍有反差才留。把几处细节写成同一个人或事物的遭遇，须有原文把它们连起来。只写过一类对象或假设的情况，不用指代词写成亲眼所见的特定个体。正文只提出建议，就写明该做什么，别省掉语气词让人以为已经做成。读者会期待得知一个具体结果而正文没给，就改用已知的矛盾。用假设推演出的机会不能当成现场已经具备的条件，别把分节数写成事实数字，把“本可、本能、原本可以”改成原文里实际看见的动作。只看标题，读者能用日常话转述谁碰到了什么反常的事吗？同样扣题时，遮住导语读首屏。写具体公共事件，用正文里熟悉的场所、事物和动作让人认出此事。先比读者原以为靠得住的东西在哪一刻出了意外。把这对照写在题面，排在机构名加表态、处置消息加追问之前。除非文章要解开的正是表态本身，否则消息放导语，别让读者先读完公文才看见跟自己的关系。换成另一件事也能照用的口号和泛问排后。保留范围和频率，不把一次写成惯例。读者早看过新闻。首推让他认出跟自己有关的日常选择和新的发现。有 titleFocus.discovery 时，标题和导语一起读，选还让人想知道答案的那条。用真实动作引出悬念，不能靠藏掉前提制造误解。如果读者正担心自己也会碰到，而文章能纠正误解、帮他分辨波及范围，优先把他眼下真想问的那个问题放在题面。保留辨认事件的线索，胜过复述坏消息、数关卡或笼统追问谁负责。文章没办法判断到个人，标题就不能承诺能避险。核对贯穿首尾的矛盾，用正文里的发现回答标题。首推理由指出读者熟悉的事物和题面上出乎意料的一笔，别靠说明补卖点。';
const titleField = { type: 'string', minLength: 1, maxLength: 200,
  description: '每条都要单独扣住正文主问题。作者未指定时，首推避开“不是…而是…”“不等于”等对称辨析，别照抄稿首的工作题。写特定人群时，首推让人认出谁遇到了什么事。可借动作带出全文，别让单段插曲成了题目。' };
export const publicationCandidateSubmissionSchema = {
  type: 'object', additionalProperties: false,
  properties: {
    candidates: { type: 'array', description: '首次只提交 candidates 数组，1–6 条，首推放第一条。opening 只填在每个候选里。' + leadTitleInstruction + '局部替换时省略。', maxItems: 6, items: {
      type: 'object', properties: {
        rationale: { type: 'string', minLength: 1, maxLength: 2000, description: '用一句话说明标题怎样带出全文的回答。' + practicalTitleInstruction },
        title: titleField, opening: { type: ['string', 'null'], maxLength: 4000 },
        distributionCopy: { type: ['string', 'null'], maxLength: 2000,
          description: '给标题补一处正文细节。分清原计划与结果，几个人同行不能写成其中一人主动承担整件事。' } },
      required: ['title', 'opening', 'distributionCopy', 'rationale'], additionalProperties: false,
    } },
    replacements: { type: 'array', description: '仅按退回的编号局部重拟。偏离主线的条目同时换说明和配文。', maxItems: 6, items: {
      type: 'object', properties: { index: { type: 'integer', minimum: 1, maximum: 6 }, title: titleField,
        rationale: { type: 'string', minLength: 1, maxLength: 2000, description: practicalTitleInstruction }, distributionCopy: { type: ['string', 'null'], maxLength: 2000 } },
      required: ['index', 'title'], additionalProperties: false,
    } },
  },
} as const;

const KEY = 'author-publication-candidates';
export const PUBLICATION_SELECTION_WAIT_REASON = '正文已润色，正式核查前还需要确认发布标题。当前标题只是候选，不代表你已选择。';

/** The autonomous fallback is derived from the current body, not a new author choice. */
export function defaultFactTitleContent(bodyContent: string): string {
  const lines = bodyContent.split(/\r?\n/u).map(line => line.trim());
  const heading = lines.find(line => /^#{1,6}\s+\S/u.test(line));
  const title = heading ? heading.replace(/^#{1,6}\s+/u, '').trim() : lines.find(Boolean)?.slice(0, 80) ?? '未命名稿件';
  return `- 选择状态：已锁定\n- 最终标题：「${title}」\n- 选择来源：按自主推进模式代选当前稿件标题\n- 分发文案范围：本次不包含分发文案，核查覆盖其缺省状态\n`;
}

function comparableTitle(value: string): string {
  return value.trim().normalize('NFKC');
}

const markdown = unified().use(remarkParse);
type HeadingText = { type: string; children?: readonly HeadingText[]; value?: string; alt?: string | null | undefined };
function headingText(node: HeadingText): string {
  return node.value ?? node.alt ?? (node.children ?? []).map(headingText).join('');
}
const headingKey = (text: string) => comparableTitle(text).replace(/[\s\p{P}]/gu, '');

type TitleRepair = { index: number; title: string } & ({ duplicateOf: number } | { heading: string } | { detail: string } | { template: true } | { unanswered: true } | { illustrativeDuration: string } | { unsupportedOutcome: string } | { unboundAction: string } | { estimatedAmount: string } | { scaleMismatch: true });
// A generic question appended to a bulletin repeats the news without
// identifying a particular action, decision or consequence the article explains.
const bulletinQuestion = /[：:，,]\s*(?:[^，,：:？?]*(?:事件|事故|风波|问题|争议|案件))?(?:接下来|今后|下一步)?(?:应当|应该|该|要|需)?(?:如何看待|怎么看|(?:如何|怎么|怎样)(?:查清|厘清|追究|认定|界定|落实|追查|解决|处理|应对|问责|追责|整改|看待|办)(?:责任|问题|此事|真相)?|(?:查清|查明|查|追问|关注)什么)[呢吗]?[？?]?$/u;
const stockContrast = /不是[^。！？]{1,52}(?:而是|[，,、]是)|不等于|不在(?:于)?[^。！？]{1,52}而在/u;

// An institutional update followed by a question about process can hide
// the event entirely. Limit this check to the lead and bare updates. A
// named object, action or consequence in either half can carry the story.
const publicUpdate = '(?:约谈|通报|回应|发声|表态|致歉|道歉|启动调查|发布(?:公告|声明|(?:情况)?通报)|成立调查组)';
const publicActor = '[\\p{L}·]*(?:政府|部门|局|委|公司|集团|平台|校方|院方|警方|官方|委员会|负责人)';
const bareUpdate = new RegExp(`^(?:${publicUpdate}${publicActor}|${publicActor}(?:被|已|再度|正式|联合)?${publicUpdate})(?:之后|以后|后)?$`, 'u');
const processQuestion = /^(?:接下来|下一步)?(?:问责|追责|整改|调查|责任|后续|处理|问题)?(?:还|又)?(?:该|要|能|应)?(?:看|查|追|追到|查到|落到|落在|关注|核对|落实到)?(?:哪(?:份|个|些|一?环|一步|一关)|什么|谁)(?:记录|材料|文件|环节|岗位|问题|责任|负责|来负责|来管|落实|跟进)?[呢吗]?[？?]?$/u;
function processOnlyLead(title: string) {
  const [lead, question, extra] = title.split(/[，,：:]/u).map(part => part.trim());
  if (!lead || !question || extra !== undefined || !processQuestion.test(question)) return false;
  return !/[因就对将]|关于|涉及|后.+/u.test(lead) && bareUpdate.test(lead);
}

// Only break a tie before the first presentation. A process question may be
// apt, but a contrast the article actually opens with is easier to recognise.
// Keep each candidate, rationale and distribution copy together.
function concreteLead(candidates: PublicationCandidate[], paragraphs: readonly string[], request: string) {
  const first = candidates[0]?.title;
  if (!first || candidates.length < 2 || !paragraphs.length ||
      /指定|保留|照用|就用|通稿|首推|顺序|排序|排在|排第|第一条|第一题/u.test(request)) return;
  const question = first.split(/[，,：:]/u).at(-1)!.trim();
  if (first === question || !(processQuestion.test(question) ||
      /^(?:管理|监管|治理|整改|责任|调查|追责|问责|处理)?(?:该|应当|应该|要)?(?:在|从|落到|落在)哪(?:一?环|一?步|一?关)(?:开始|入手|落实|接住|跟进|介入|做起|发力)?[呢吗]?[？?]?$/u.test(question))) return;
  const opening = paragraphs[0]!;
  // ICU sometimes splits a two-character Chinese word into single characters.
  const anchored = (part: string) => Array.from(part.matchAll(/(?=(\p{Script=Han}{2}))/gu))
    .some(([, phrase]) => phrase && !/^(?:什么|怎么|为何|怎样|这个|那个|一个|可以|还是|就是|不再|已经)$/u.test(phrase) &&
      opening.includes(phrase));
  const index = candidates.findIndex(({ title }, i) => {
    if (!i || stockContrast.test(title) || processOnlyLead(title)) return false;
    const lead = title.split(/[：:]/u)[0]!;
    const [left, right, extra] = lead.split(/[，,、]/u);
    if (!left || !right || extra !== undefined || !anchored(left) || !anchored(right)) return false;
    // Don't join mentions from separate sentences or borrow a hypothetical.
    const key = headingKey(lead);
    return paragraphs.some(p => p.split(/[。！？!?；;\n]/u).some(s =>
      !/如果|假设|假如|并非|不能说|传言|否认/u.test(s) && headingKey(s).includes(key)));
  });
  if (index > 0) return [candidates[index]!, ...candidates.slice(0, index), ...candidates.slice(index + 1)];
}

// Avoid seeding the first candidate with a working title that the headline
// check would immediately send back. The manuscript and author request stay intact.
export function manuscriptForNaming(content: string) {
  const visible = withoutPrivatePostscript(content);
  const working = /^ {0,3}#[ \t]+([^\r\n]+)\r?\n+/u.exec(visible);
  if (!working || !stockContrast.test(working[1]!)) return visible;
  return visible.slice(working[0].length).trimStart() || visible;
}
const words = new Intl.Segmenter('zh', { granularity: 'word' });

/** A conservative backstop for the model's whole-article check. Absence of a
 * keyword is never a failure. Look for a borrowed phrase AND an independent
 * detail that both disappear when the same interior paragraph is removed. */
function isolatedDetail(title: string, paragraphs: readonly string[], frame: string) {
  if (paragraphs.length < 4) return;
  const terms = Array.from(words.segment(title)).filter(({ isWordLike, segment }) =>
    isWordLike && segment.length >= 2 && !/^(?:什么|怎么|为何|怎样|这个|那个|一个|为什么|可以|还是|就是|不再|已经)$/u.test(segment));
  // A concrete example can appear just once and still introduce the actual
  // answer. Give a title that makes this link itself the benefit of the doubt.
  const ending = paragraphs.at(-1)!;
  if (terms.some(({ segment }) => frame.includes(segment) && ending.includes(segment))) return;

  const local = new Map<number, typeof terms>();
  for (const term of terms) {
    if (frame.includes(term.segment)) continue;
    const index = paragraphs.findIndex(p => p.includes(term.segment));
    if (index <= 0 || index === paragraphs.length - 1 ||
        paragraphs.some((p, i) => i !== index && p.includes(term.segment))) continue;
    const matches = local.get(index) ?? [];
    matches.push(term);
    local.set(index, matches);
  }

  // Two different words must form a borrowed expression at the same spot.
  // A lone name, a generic connective elsewhere or a paraphrase is not proof.
  const hits: string[] = [];
  for (const [index, matches] of local) {
    for (const [i, first] of matches.entries()) {
      const second = matches[i + 1];
      if (!second || first.segment === second.segment || second.index - first.index - first.segment.length > 2) continue;
      const detail = title.slice(first.index, second.index + second.segment.length);
      if (paragraphs[index]!.includes(detail)) {
        // A clipped “不想…” must not turn into its opposite in repair context.
        const prefix = title.slice(0, first.index).match(/(?:不曾|不能|不会|没有|拒绝|不|没|未|无)$/u)?.[0] ?? '';
        hits.push(prefix + detail);
        break;
      }
    }
  }
  return hits.length === 1 ? hits[0] : undefined;
}

// Direct questions about a method or an enabling condition need an answer in the finished article.
// A headline, a brief, a suggested opening or the rationale itself cannot supply it.
const practicalQuestion = /(?:该|应当|需要|必须|可以|还得|[要得先还](?=[做练学查选改问]))[^，,。？！：:]{1,12}?(?:(?<!为|凭)什么|哪(?!里|儿)|多少|几步)|(?:怎样|如何|怎么)(?:自己|亲自|才能|继续|开始)?(?:练习?|做|操作|入手|应对|解决|准备|办理|挑选|避免|防止|防范)(?!到的|了|的)/u;
// The subject may come after the question word. Keep the modal verb
// in that clause and exclude common nouns such as 功能 and 能源.
const enablingQuestion = /(?:为什么|为何)[^，,。？！：:；;、?!]*?(?<![功可技能体性本动智产节效])能(?!力|源|量|耗|见度|否)/u;
function hasBodyAnswer({ title, rationale }: PublicationCandidate, paragraphs: readonly string[]) {
  const question = title.replace(/\s+/gu, '');
  const recordLookup = /(?:记录|明细|台账|档案)(?:该|应该|应当|要)?(?:怎样|如何|怎么)(?:查|查询|核对|核查|复核)[呢吗]?[？?]?$/u;
  // “为什么还问……” describes someone's reaction. “还该问什么” promises advice.
  const practical = question.replace(/(为什么|为何)还(?=问)/gu, '$1');
  if (!practicalQuestion.test(practical) && !recordLookup.test(question) && !enablingQuestion.test(question)) return true;
  const multiple = /哪几|哪些|几步/u.test(question);
  const answers: string[] = [];
  for (const match of rationale.matchAll(/[「“『"]([^」”』"\n？?]{4,120})[」”』"]/gu)) {
    const answer = headingKey(match[1]!);
    if (answer.length < 4 || headingKey(title).includes(answer) ||
        answers.some(a => a.includes(answer) || answer.includes(a))) continue;
    if (paragraphs.some(p => p.match(/[^。！？!?]+[。！？!?]?/gu)?.some(s =>
      !/[？?]$/u.test(s) && headingKey(s).includes(answer)))) answers.push(answer);
  }
  return answers.length >= (multiple ? 2 : 1);
}

/** Only called for an approved hypothetical. Take the time from the example
 * itself, never from a neighbouring report, quotation or list of instructions. */
export function exampleDurations(content: string) {
  const times = new Set<string>();
  for (const node of markdown.parse(withoutPrivatePostscript(content)).children) {
    if (node.type !== 'paragraph') continue;
    const text = headingText(node);
    if (!/^(?:比如|譬如|例如|举个例子|假如|假设|(?:不妨)?(?:设想|想象))/u.test(text)) continue;
    for (const sentence of text.match(/[^。！？!?]+/gu) ?? []) {
      if (/据.{1,28}(?:报道|统计|调查)|(?:报道|研究|调查|报告|实测|记录)(?:显示|发现|称)|《[^》]+》/u.test(sentence)) continue;
      for (const duration of listFactDurations(sentence)) times.add(duration.text);
    }
  }
  return [...times];
}

// A clean result after someone fixed the work does not establish that the
// original was error free. Look for support for the same subject and predicate.
function unsupportedOutcome(title: string, paragraphs: readonly string[]) {
  if (!paragraphs.some(p => /^(?:比如|譬如|例如|举个例子|假如|假设|(?:不妨)?(?:设想|想象))/u.test(p) &&
    /(?:改|修改|修正|删|补|替换|纠正|调换)(?:了|过|掉|回|正|成)|重新(?:算|做|写|排)/u.test(p))) return;
  const assertion = title.split(/[，,：:！!。；;]/u).map(part => part.trim()).find(part =>
    /(?:没(?:有)?(?:任何)?(?:问题|错误|出错)|没错|完全正确|毫无差错|一次就对了)$/u.test(part) &&
    !/^(?:如果|假如|即使|就算|要是|若|哪怕)|是否|未必|并非|以为|真的|难道/u.test(part));
  if (!assertion) return;
  const key = headingKey(assertion);
  return paragraphs.some(p => headingKey(p).includes(key)) ? undefined : assertion;
}

// Only flag a shifted decimal when the title and blurb disagree and the
// manuscript contains just one of the two values. Never guess a replacement.
function quantitiesForTitle(text: string) {
  return factValues(text.replace(/(\d[万亿])(?:余|多)/gu, '$1')).filter(key => !key.startsWith('date:'));
}

// A sale or payment verb turns a bare amount into an assertion. Collect
// estimates separately so a documented transaction at the same price wins.
const estimateCue = /估价|估值|报价|预估|预计|估算|有机会|可能|有望|最多|最高|上限|按.+(?:折算|算出)/u;
function estimatedPayments(paragraphs: readonly string[]) {
  const estimates = new Set<string>(), settled = new Set<string>();
  for (const paragraph of paragraphs) {
    for (const sentence of paragraph.split(/[。！？；;\n]/u)) {
      if (!/元|英镑/u.test(sentence)) continue;
      let fromEstimate = false;
      for (const clause of sentence.split(/[，：:]|,(?!\d)/u)) {
        fromEstimate = estimateCue.test(clause) || (fromEstimate && /^(?:也就是|即|合计|折合|算下来)/u.test(clause.trim()));
        if (!fromEstimate && (!/成交|卖了|卖出|卖到了|到手|收到|实付|到账|赚了|花了/u.test(clause) ||
          /没有|并未|尚未|未能|不代表|不是|并非|未必|不能|不一定/u.test(clause))) continue;
        for (const key of quantitiesForTitle(clause)) {
          if (/^[A-Z]{3}:/u.test(key)) (fromEstimate ? estimates : settled).add(key);
        }
      }
    }
  }
  for (const key of settled) estimates.delete(key);
  return estimates;
}

function assertedPayment(title: string, estimates: ReadonlySet<string>) {
  if (!estimates.size) return;
  // A question in the second half does not qualify the price asserted
  // in the first. Keep a genuine question about the estimate itself.
  for (const clause of title.replace(/\s+/gu, '').split(/[，,。！：:；;]|(?<=[?？])/u)) {
    if (estimateCue.test(clause) || /能否|如果|假如|未必|没卖|[吗么][?？]?$|[?？]$/u.test(clause)) continue;
    const amount = /(?:卖|买|售出|卖出|成交|赚|收到|拿到|到手|入账|赔付|实付|花)(?:到了?|出了?|了)?(\d+(?:\.\d+)?[万亿]?(?:美元|欧元|英镑|元))/u.exec(clause)?.[1];
    if (amount && quantitiesForTitle(amount).some(key => estimates.has(key))) return amount;
  }
}

function shiftedScale(candidate: PublicationCandidate, body: ReadonlySet<string>) {
  if (!candidate.distributionCopy) return false;
  const digits = (key: string) => key.replace('.', '').replace(/:0+/u, ':').replace(/0+$/u, '');
  const copy = quantitiesForTitle(candidate.distributionCopy);
  return quantitiesForTitle(candidate.title).some(t => !copy.includes(t) && copy.some(c =>
    body.has(t) !== body.has(c) && digits(t) === digits(c)));
}

// A headline can presuppose a completed action even as a question.
// Only check a clearly introduced speaker and a concrete verb/object pair.
// An ambiguous parse remains subject to the normal publication fact check.
function unboundHeadlineAction(title: string, paragraphs: readonly string[]) {
  const start = /^\p{Script=Han}+/u.exec(title)?.[0];
  if (!start) return;
  // The body may have a job title or a source introduction before the name.
  const speakers = paragraphs.flatMap(p => Array.from(p.matchAll(
    /(\p{Script=Han}+?)(?:[（(]化名[）)]|告诉记者|向记者表示)/gu), m => m[1]!));
  if (!speakers.length) return;
  let name = start;
  while (name && !speakers.some(text => text.endsWith(name))) name = name.slice(0, -1);
  if (!name) return;
  const tail = title.slice(name.length);
  const why = /^(?:[^，。！？：]*[，：])?(?:为什么|为何)(?:却|仍然?|还是|还|又|反而|最终|最后|会)*/u;
  if (/(?:假如|如果|是否|要是|有没有|打算|准备|没能)/u.test(tail)) return;
  const action = tail.replace(why, '');
  if (/^(?:没|不|得|会不会|能不能|别人|有人|他们|她们)/u.test(action)) return;
  const moved = /^(?:把|将)(\p{Script=Han}+)了/u.exec(action)?.[1];
  const done = why.test(tail) && /^(\p{Script=Han}+)了(\p{Script=Han}+)/u.exec(action);
  const verb = moved ? [...new Intl.Segmenter('zh', { granularity: 'word' }).segment(moved)].at(-1)?.segment : done && done[1];
  const object = moved && verb ? moved.slice(0, -verb.length) : done && done[2];
  if (!verb || !object) return;
  for (const p of paragraphs) {
    let speaker = false;
    for (const sentence of p.split(/[。！？；]/u)) {
      speaker = sentence.includes(name) || (speaker && /^(?:他|她|本人)/u.test(sentence.trim()));
      if (!speaker) continue;
      if (sentence.split(/[，,]/u).some(clause => clause.includes(object) && clause.includes(verb) &&
          !/(?:从没|并未|没有|如果|假如|打算|准备|有人|别人|其他人)/u.test(clause))) return;
    }
  }
  return title;
}

function titleProblems(content: string, candidates: readonly PublicationCandidate[], authorRequest = '', examples: readonly string[] = []) {
  const blocks = markdown.parse(withoutPrivatePostscript(content)).children;
  const subheadings = blocks.flatMap((node, index) =>
    node.type === 'heading' && (node.depth !== 1 || index !== 0) ? [headingText(node)] : []);
  const byKey = new Map(subheadings.map(heading => [headingKey(heading), heading]));
  const paragraphs = blocks.flatMap(node => node.type === 'paragraph' || node.type === 'blockquote' ? [headingText(node)] : []);
  const answers = paragraphs.concat(blocks.flatMap(node => node.type === 'list' ? node.children.map(headingText) : []));
  const frame = [authorRequest, blocks[0]?.type === 'heading' ? headingText(blocks[0]) : '', paragraphs[0]].join('\n');
  const collisions = [];
  const offTopic = [];
  const templates: TitleRepair[] = [];
  const durations = new Set(examples.flatMap(text => listFactDurations(text).map(d => d.key)));
  const prose = answers.join('\n');
  const bodyValues = new Set(quantitiesForTitle(prose));
  const estimates = estimatedPayments(answers);
  let retainedContrast = false;
  const requestedBulletin = /(?:请用|写成|采用|保留|指定)(?:新闻)?通稿(?:体|式|标题|风格)/u.test(authorRequest);
  const requestedStyle = /(?:^|[，。！？\s]|请|(?<!不)要|就|都|指定|首推)(?:用|写成|采用|保留)[「《“"『]?(?:不是.{0,16}而是|不等于|对称辨析)/u.test(authorRequest);
  for (const [i, candidate] of candidates.entries()) {
    const { title } = candidate;
    const heading = byKey.get(headingKey(title));
    if (heading) collisions.push({ index: i + 1, title, heading });
    const prescribed = authorRequest.includes(title) && /保留|就用|指定|照用/u.test(authorRequest);
    const estimatedAmount = !prescribed && assertedPayment(title, estimates);
    if (estimatedAmount) {
      offTopic.push({ index: i + 1, title, estimatedAmount });
      continue;
    }
    if (!prescribed && shiftedScale(candidate, bodyValues)) {
      offTopic.push({ index: i + 1, title, scaleMismatch: true });
      continue;
    }
    const illustrative = durations.size && [title, candidate.distributionCopy].flatMap(line =>
      !line || /^(?:如果|假如|假设|要是|倘若|不妨设想|设想)/u.test(line.trim()) ? [] : listFactDurations(line)
    ).find(d => durations.has(d.key));
    if (!prescribed && illustrative) {
      offTopic.push({ index: i + 1, title, illustrativeDuration: illustrative.text });
      continue;
    }
    const unboundAction = !prescribed && (unsupportedIncomingContact(title, prose) ? title : unboundHeadlineAction(title, answers));
    if (unboundAction) {
      offTopic.push({ index: i + 1, title, unboundAction });
      continue;
    }
    const outcome = !prescribed && unsupportedOutcome(title, paragraphs);
    if (outcome) {
      offTopic.push({ index: i + 1, title, unsupportedOutcome: outcome });
      continue;
    }
    const detail = isolatedDetail(title, paragraphs, frame);
    if (detail) offTopic.push({ index: i + 1, title, detail });
    if (!detail && !prescribed && !hasBodyAnswer(candidate, answers)) {
      offTopic.push({ index: i + 1, title, unanswered: true });
    } else if (!heading && !detail && !prescribed && !requestedBulletin && (bulletinQuestion.test(title) || (i === 0 && processOnlyLead(title)))) {
      templates.push({ index: i + 1, title, template: true });
    } else if (!heading && !detail && !requestedStyle && stockContrast.test(title)) {
      if (!prescribed && (i === 0 || retainedContrast)) templates.push({ index: i + 1, title, template: true });
      else if (!prescribed) retainedContrast = true;
    }
  }
  return { collisions, offTopic, templates, paragraphs };
}

/** A publication title is explicit single-line metadata, never an inferred body paragraph. */
export function isUsablePublicationTitle(title: string, bodyContent?: string): boolean {
  const normalized = comparableTitle(title);
  if (normalized.length === 0 || normalized.length > 200 || /[\r\n]/u.test(title) || /^#{1,6}\s/u.test(normalized)) return false;
  if (bodyContent === undefined) return true;
  const firstLine = bodyContent.split(/\r?\n/u).map(line => line.trim()).find(Boolean);
  if (firstLine === undefined) return true;
  if (/^#\s+\S/u.test(firstLine)) return true;
  const sentenceMarks = firstLine.match(/[。！？.!?](?=\s|$|[^。！？.!?])/gu)?.length ?? 0;
  return comparableTitle(firstLine) !== normalized || sentenceMarks < 2;
}

export function isPublicationSelectionWait(payload: unknown): boolean {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return false;
  const value = payload as { kind?: unknown; reason?: unknown };
  return value.kind === 'publication_selection' || value.reason === PUBLICATION_SELECTION_WAIT_REASON;
}
function value<T>(result: MutationResult<T>): T {
  if (!result.ok) throw new ToolExecutionFault(result.code, result.message);
  return result.result;
}
function readPublicationCandidates(version: { id: string; content: string } | undefined): PublicationCandidates | null {
  if (!version) return null;
  const data = JSON.parse(version.content) as Omit<PublicationCandidates, 'id'>;
  return { ...data, id: version.id };
}

export function getPublicationCandidates(storage: StoragePort, projectId: string): PublicationCandidates | null {
  return readPublicationCandidates(storage.listArtifactVersions(projectId, 'report', KEY).at(-1));
}

export function publicationFactGaps(storage: StoragePort, projectId: string, bodyVersionId: string) {
  const { snapshot, assessment } = storage.getFactCheckStatus(projectId);
  if (snapshot?.bodyVersionId !== bodyVersionId || !assessment) return [];
  return assessment.payload.claims.filter(claim => claim.location !== 'distributionCopy' &&
    (claim.status !== 'SUPPORTED' || claim.supportScope !== 'full') && claim.articleQuote)
    .slice(0, 8).map(claim => ({ assertion: claim.claimText.slice(0, 280), reason: claim.evidenceSummary.slice(0, 180) }));
}

export function publicationFactGapContext(storage: StoragePort, projectId: string, bodyVersionId: string) {
  const gaps = publicationFactGaps(storage, projectId, bodyVersionId);
  return gaps.length ? `\n以下为当前正文核查已留存的证据缺口，不能作为任何标题候选的卖点。\n${JSON.stringify(gaps)}` : '';
}

/** Before the first fact report, the question and the working headline can both
 * contain untested premises. Pass the scope of the current sources, never a page
 * of search results. Keep a claim and its limitations together or omit both. */
export function publicationTitleSupport(storage: Pick<StoragePort, 'inspectProject' | 'getArtifactVersion'>,
  projectId: string, bodyVersionId: string) {
  const project = storage.inspectProject(projectId);
  if (project?.latestBodyVersionId !== bodyVersionId || !project.currentEvidenceVersionId) return {};
  const ledger = storage.getArtifactVersion(project.currentEvidenceVersionId);
  if (!ledger || ledger.projectId !== projectId || ledger.kind !== 'evidence') return {};
  let data;
  try { data = JSON.parse(ledger.content); } catch { return {}; }
  if (!Array.isArray(data?.claims)) return {};
  const titleSources: { evidence_id: string; claim_text: string; use_boundary: string }[] = [];
  let remaining = 1600;
  for (const row of data.claims) {
    if (!row || row.claim_type === 'illustrative' || typeof row.evidence_id !== 'string' ||
        typeof row.claim_text !== 'string' || !row.claim_text.trim() || typeof row.use_boundary !== 'string' ||
        !row.use_boundary.trim()) continue;
    const { evidence_id, claim_text, use_boundary } = row;
    const note = { evidence_id, claim_text, use_boundary };
    const size = JSON.stringify(note).length;
    if (size > remaining) continue;
    titleSources.push(note);
    remaining -= size;
    if (titleSources.length === 8) break;
  }
  if (!titleSources.length) return {};
  if (ledger.actor.kind !== 'agent' || ledger.actor.id !== 'writing-pack/researcher' ||
      !data.claims.some((row: { claim_type?: unknown } | null) => row?.claim_type === 'case_report')) return { titleSources };
  const body = storage.getArtifactVersion(bodyVersionId);
  if (body?.projectId !== projectId || body.kind !== 'body') return { titleSources };
  const article = withoutPrivatePostscript(body.content);
  const storyDetails = storyReferences(ledger, article, [], new Set(titleSources.map(row => row.evidence_id)));
  const voiceCues = narrativeVoiceCues(article);
  const limits = observationLimits(storyDetails.map(row => row.text));
  return { titleSources, ...(limits.length ? { observationLimits: limits } : {}), ...(storyDetails.length ? { storyDetails } : {}), ...(voiceCues.length ? { voiceCues } : {}) };
}

/** Let the configured model reconcile the actors and dates in a reported story.
 * Routine headlines and single-purpose heading collision repairs stay fast. */
export function publicationTitleReasoning(support: ReturnType<typeof publicationTitleSupport>, repair: readonly { index: number }[] | null) {
  const details = 'storyDetails' in support ? support.storyDetails : undefined;
  return !repair?.length && Array.isArray(details) && details.length ? {} : { lightReasoning: true as const };
}

export function publicationCandidateVersions(storage: StoragePort, projectId: string) {
  const versions = storage.listArtifactVersions(projectId, 'report', KEY);
  const current = readPublicationCandidates(versions.at(-1));
  const history = versions.flatMap(version => {
    // An unreadable old batch cannot be reconstructed from a newer set of choices.
    try {
      const batch = version.id === current?.id ? current : readPublicationCandidates(version);
      return batch && Array.isArray(batch.candidates) && batch.candidates.every(c => c && typeof c.title === 'string' &&
        typeof c.rationale === 'string' && (c.distributionCopy == null || typeof c.distributionCopy === 'string')) ? [batch] : [];
    } catch { return []; }
  });
  return { current, history };
}
export function isPublicationSelectionCurrent(storage: StoragePort, projectId: string): boolean {
  const project = storage.inspectProject(projectId);
  const title = project?.currentTitleVersionId ? storage.getArtifactVersion(project.currentTitleVersionId) : null;
  const body = project?.latestBodyVersionId ? storage.getArtifactVersion(project.latestBodyVersionId) : null;
  const selectedTitle = title?.content.match(/^- 最终标题：「(.*)」$/mu)?.[1];
  return title?.reason === 'author-publication-selection' && body?.kind === 'body' && selectedTitle !== undefined &&
    // Selection is author intent, not a fact-check receipt. Body revisions must
    // invalidate the fact snapshot, not silently erase the selected title.
    isUsablePublicationTitle(selectedTitle, body.content);
}

/** Structured author choice must reach the director as well as the checker.
 * The body H1 remains a working title, not a competing unconfirmed choice. */
export function selectedPublicationContext(storage: StoragePort, projectId: string) {
  if (!isPublicationSelectionCurrent(storage, projectId)) return null;
  const id = storage.inspectProject(projectId)!.currentTitleVersionId!;
  const content = storage.getArtifactVersion(id)!.content;
  return { titleVersionId: id, selectionStatus: 'confirmed' as const,
    finalTitle: content.match(/^- 最终标题：「(.*)」$/mu)![1]!,
    distributionCopy: content.match(/^- 最终分发文案：(.*)$/mu)?.[1] ?? null,
    distributionCopyOptional: true, bodyHeadingIsWorkingTitle: true };
}
export function publicationSelectionIndex(userText: string, saved: PublicationCandidates | null): number | null {
  if (!saved) return null;
  const exactTitle = saved.candidates.findIndex(candidate => candidate.title === userText.trim());
  if (exactTitle >= 0) return exactTitle + 1;
  const text = userText.trim().replace(/[。！!\s]+$/u, '');
  const number = text.match(/^(?:那就|我就|就|我)?(?:选用|选择|选|采用|确认|用|定)(?:第)?([1-6一二三四五六])(?:个|项|号|条)?(?:标题|方案)?(?:吧|就行|即可|好了)?(?:[，,](?:正文别动|保留正文|不改正文))?$/u)?.[1]
    // "选择标题2 / 确认标题2 / 用标题二": verb first, then 标题, then the number.
    ?? text.match(/^(?:那就|我就|就|我)?(?:选用|选择|选|采用|确认|用|定)标题(?:第)?([1-6一二三四五六])(?:个|项|号|条)?(?:吧|就行|即可|好了)?$/u)?.[1]
    // "标题2 / 标题第2条".
    ?? text.match(/^标题(?:第)?([1-6一二三四五六])(?:个|项|号|条)?$/u)?.[1]
    ?? text.match(/^第([1-6一二三四五六])(?:个|项|号|条)(?:标题|方案)?(?:就行|就好|吧)?$/u)?.[1]
    ?? text.match(/^([1-6一二三四五六])$/u)?.[1];
  if (number) {
    const index = /^[1-6]$/u.test(number) ? Number(number) : '一二三四五六'.indexOf(number) + 1;
    return saved.candidates[index - 1] ? index : null;
  }
  const index = saved.candidates.findIndex(c => [`确认标题：${c.title}`, `确认标题:${c.title}`, `确认标题：《${c.title}》`, `确认《${c.title}》`, `选用标题：${c.title}`,
    `用《${c.title}》吧`, `就用《${c.title}》`, `就用「${c.title}」`, `采用《${c.title}》`].includes(text));
  return index < 0 ? null : index + 1;
}

/** Distribution copy requires the author's own explicit choice of this pair. */
export function publicationCopySelectionIndex(userText: string, saved: PublicationCandidates | null): number | null {
  if (!saved || saved.candidates.some(candidate => candidate.title === userText.trim())) return null;
  const text = userText.normalize('NFKC').replace(/\s+/gu, '');
  const number = /^(?:那就|我就|就|我)?(?:标题[和与及跟、](?:配文|分发文案)|(?:配文|分发文案)[和与及跟、]标题)(?:都|一起|一并|均)?(?:选用|选择|选|采用|确认|用|定)(?:第)?([1-6一二三四五六])(?:个|项|号|条)?(?:吧|就行|即可|好了)?[。!]*$/u.exec(text)?.[1]
    ?? /^(?:那就|我就|就|我)?(?:选用|选择|选|采用|确认|用|定)(?:第)?([1-6一二三四五六])(?:个|项|号|条)?标题[和与及跟、](?:配文|分发文案)(?:吧|就行|即可|好了)?[。!]*$/u.exec(text)?.[1];
  return number ? publicationSelectionIndex(`第${number}个`, saved) : null;
}
export function savePublicationCandidates(storage: StoragePort, projectId: string, operationId: string, bodyVersionId: string, candidates: PublicationCandidate[], runId?: string, authorRequest?: string, examples?: readonly string[], replacing?: ReadonlySet<number>): PublicationCandidates {
  const project = storage.inspectProject(projectId)!;
  if (project.latestBodyVersionId !== bodyVersionId) throw new ToolExecutionFault('PUBLICATION_CANDIDATES_STALE', 'The article changed; prepare candidates for its current version');
  const body = storage.getArtifactVersion(bodyVersionId);
  if (body?.kind !== 'body') throw new ToolExecutionFault('PUBLICATION_CANDIDATES_STALE', 'The bound article version is unavailable');
  if (!candidates.length || candidates.length > 6 || candidates.some(c => !isUsablePublicationTitle(c.title, body.content))) {
    throw new ToolExecutionFault('PUBLICATION_CANDIDATES_INVALID', 'Use 1–6 candidates with single-line titles and distribution copy');
  }
  candidates = candidates.map(candidate => ({ ...candidate,
    distributionCopy: candidate.distributionCopy?.replace(/[\t ]*[\r\n]+[\t \r\n]*/gu, ' ').trim() || null }));
  const { collisions, offTopic, templates, paragraphs } = titleProblems(body.content, candidates, authorRequest, examples);
  // Retrying #1 must not displace an accepted #2, even if both now read alike.
  const fixed = new Map<string, number>();
  const duplicates: TitleRepair[] = [];
  const ordered = candidates.map(({ title }, i) => ({ index: i + 1, title }));
  if (replacing) ordered.sort((a, b) => Number(replacing.has(a.index)) - Number(replacing.has(b.index)));
  for (const { index, title } of ordered) {
    const key = title.trim().normalize('NFKC');
    const duplicateOf = fixed.get(key);
    if (duplicateOf) duplicates.push({ index, title, duplicateOf });
    else fixed.set(key, index);
  }
  if (duplicates.length) throw new ToolExecutionFault('PUBLICATION_CANDIDATES_AMBIGUOUS', '候选标题同名。只改重复项，保留其余编号。', true,
    { bodyVersionId, duplicates, collisions, offTopic, templates, correction: '只为 index 写全新标题。duplicateOf 对应保留项，title 是刚被拒绝的旧文字，不能照抄或移位。用正文中另一个动作或后果，连同理由与导语交 replacements。' });
  if (templates.length) throw new ToolExecutionFault('PUBLICATION_TITLE_TEMPLATE', '标题只在消息后追加泛问，或套用了对称句式。只重拟列出的编号。', true,
    { bodyVersionId, templates, collisions, offTopic, correction: '只交 replacements。用正文主线中的动作或追问替换泛问或对称句，同步更新说明与导语。' });
  if (offTopic.length) throw new ToolExecutionFault('PUBLICATION_TITLE_OFF_TOPIC', '有候选偏离了全文主线，或标题许诺的做法没有对应的正文原句。只重拟列出的编号。', true,
    { bodyVersionId, collisions, offTopic, correction: '只交 replacements。偏题的条目重写 title、rationale 和 distributionCopy。撞小标题的条目只换 title。' });
  if (collisions.length) throw new ToolExecutionFault('PUBLICATION_TITLE_HEADING_COLLISION', '发布标题与正文小标题重复。只重出列出的候选标题。', true,
    { bodyVersionId, collisions, correction: '只提交 replacements，每项填原候选 index 和新 title。其余候选、开头、配文和正文由程序保留。' });
  if (runId && !replacing) candidates = concreteLead(candidates, paragraphs, authorRequest ?? '') ?? candidates;
  const saved = value(storage.commitArtifactVersion({ projectId, operationId, expectedProjectRevision: project.revision,
    kind: 'report', logicalKey: KEY, baseVersionId: getPublicationCandidates(storage, projectId)?.id ?? null,
    content: JSON.stringify({ bodyVersionId, candidates }), reason: 'publication-candidates-not-selected', actor: runId ? { kind: 'agent', id: 'title', runId } : { kind: 'runtime', id: 'publication-candidates' } }));
  return { id: saved.versionId, bodyVersionId, candidates };
}

type TitleSubmissionScope = { projectId: string; runId: string; bodyVersionId: string; toolName: string; authorRequest?: string; exampleDurations?: readonly string[] };
type RejectedBatch = { candidates: PublicationCandidate[]; problems: TitleRepair[] };
type TitleEdit = NonNullable<PublicationCandidateSubmission['replacements']>[number];

function applyTitleEdits(batch: RejectedBatch, edits: readonly TitleEdit[]) {
  const byIndex = new Map(edits.map(edit => [edit.index, edit]));
  return batch.candidates.map((candidate, i) => {
    const edit = byIndex.get(i + 1);
    if (!edit) return candidate;
    if (!batch.problems.some(problem => problem.index === i + 1 && !('heading' in problem))) return { ...candidate, title: edit.title };
    // A new promise invalidates the old blurb and any proposed opening.
    return { title: edit.title, opening: null, rationale: edit.rationale!.trim(),
      distributionCopy: edit.distributionCopy ?? null };
  });
}

function rejectedCandidateBatch(storage: Pick<SessionStore, 'listRunEvents'>, { projectId, runId, bodyVersionId, toolName }: TitleSubmissionScope) {
  const events = storage.listRunEvents(runId).filter(event => event.projectId === projectId && event.runId === runId);
  const lastSaved = events.findLastIndex(event => event.type === 'tool.completed' &&
    (event.payload.result as { toolName?: string } | undefined)?.toolName === toolName);
  const requests = new Map<string, PublicationCandidateSubmission>();
  let pending: RejectedBatch | undefined;
  for (const event of events.slice(lastSaved + 1)) {
    if (event.type === 'tool.requested' && event.payload.toolName === toolName) {
      requests.set(event.operationId, event.payload.arguments as PublicationCandidateSubmission);
    }
    if (event.type !== 'tool.failed') continue;
    const request = requests.get(event.operationId);
    const error = (event.payload.result as { error?: ToolExecutionFault } | undefined)?.error;
    if (!request || !error || !['PUBLICATION_CANDIDATES_AMBIGUOUS', 'PUBLICATION_TITLE_HEADING_COLLISION', 'PUBLICATION_TITLE_OFF_TOPIC', 'PUBLICATION_TITLE_TEMPLATE'].includes(error.code) ||
        error.details?.bodyVersionId !== bodyVersionId) continue;
    const { duplicates = [], collisions = [], offTopic = [], templates = [] } = error.details as { duplicates?: TitleRepair[]; collisions?: TitleRepair[]; offTopic?: TitleRepair[]; templates?: TitleRepair[] };
    const problems = [...new Map([...collisions, ...duplicates, ...offTopic, ...templates].map(issue => [issue.index, issue])).values()];
    if (!problems.length) continue;
    if (pending && request.replacements?.length) pending = { candidates: applyTitleEdits(pending, request.replacements), problems };
    else if (request.candidates?.length && !request.replacements?.length) pending = { candidates: request.candidates, problems };
  }
  return pending;
}

function repairRequest(batch: RejectedBatch) {
  const numbers = new Set(batch.problems.map(problem => problem.index));
  return {
    items: batch.problems.map(p => 'duplicateOf' in p ? { index: p.index, duplicateOf: p.duplicateOf, duplicateTitle: p.title } :
      'unanswered' in p ? { index: p.index, unanswered: true } :
      'scaleMismatch' in p ? { index: p.index, scaleMismatch: true } :
      'estimatedAmount' in p ? { index: p.index, estimatedAmount: p.estimatedAmount } :
      'illustrativeDuration' in p ? { index: p.index, illustrativeDuration: p.illustrativeDuration } :
      'unboundAction' in p ? { index: p.index, unboundAction: p.unboundAction } :
      'unsupportedOutcome' in p ? { index: p.index, unsupportedOutcome: p.unsupportedOutcome } :
      'detail' in p ? { index: p.index, avoidDetail: p.detail } :
      'template' in p ? { index: p.index, avoidTemplate: p.title } : { index: p.index, heading: p.heading }),
    retainedTitles: batch.candidates.flatMap((c, i) => numbers.has(i + 1) ? [] : [c.title]),
  };
}
type TitleRepairRequest = ReturnType<typeof repairRequest>;

export function pendingPublicationTitleRepair(storage: StoragePort & Pick<SessionStore, 'listRunEvents'>, scope: TitleSubmissionScope) {
  if (storage.inspectProject(scope.projectId)?.latestBodyVersionId !== scope.bodyVersionId) return null;
  const batch = rejectedCandidateBatch(storage, scope);
  return batch ? repairRequest(batch) : null;
}

export function titleSubmissionFields(repair: TitleRepairRequest | null) {
  return { required: [repair ? 'replacements' : 'candidates'],
    ...(repair?.items.some(item => !item.heading) ? { allowed: ['replacements'] } : {}) };
}

// Once a repair copies a retained title, retry from the article alone.
// Keep the full batch in storage for the same merge and uniqueness checks.
export function titleRepairContext(repair: TitleRepairRequest) {
  if (!repair.items.some(item => item.duplicateOf)) return repair;
  return {
    items: repair.items.map(item => item.duplicateOf
      ? { index: item.index, duplicateOf: item.duplicateOf } : item),
    retainedCount: repair.retainedTitles.length,
  };
}

export function titleReplacementInstruction(repair: TitleRepairRequest) {
  // The accepted slots stay fixed. A replacement for #1 needs to earn the
  // recommendation again, even when the original failure was only formatting.
  const copied = repair.items.some(item => item.duplicateOf);
  const lead = repair.items.some(item => item.index === 1)
    ? '第1条仍是首推。' + (copied ? '' : '和 retainedTitles 及其他补拟项一起看，') + leadTitleInstruction + '只改退回项，不调换编号。' : '';
  const shape = { replacements: repair.items.map(item => ({ index: item.index, title: '替换为新的标题',
    ...(!item.heading ? { rationale: '这个切口如何回答全文的主问题', distributionCopy: '与新标题匹配的导语' } : {}) })) };
  const answer = repair.items.some(item => item.unanswered)
    ? '标有 unanswered 的候选缺少能兑现承诺的正文原句。有具体做法或成因就按下述要求补齐引用，否则改问全文真正回答的问题，同步更新说明和导语。' : '';
  const task = repair.items.some(item => item.avoidDetail)
    ? '只补列出的空位。上次拿了一个段落的插曲当主题。这次从全文主线与结尾的回答另起，标题本身就要看出主问题，同步重写 rationale 和 distributionCopy。避开 avoidDetail 中的局部细节，换一个读者关心的问题或具体画面，不能把保留项换个说法。若标了 heading，只换撞小标题的标题文字。'
    : repair.items.some(item => item.heading) ? '只为这些撞到正文小标题的候选重拟标题。' : '';
  const style = repair.items.some(item => item.avoidTemplate)
    ? '标有 avoidTemplate 的候选换掉通稿后的泛问或对称辨析句，写出正文主线里的具体动作或追问，和保留项换个切口，同步改说明和导语。不要拿单段数字代替主线。' : '';
  const illustrative = repair.items.some(item => item.illustrativeDuration)
    ? 'illustrativeDuration 来自假设场景。标题和导语都去掉这个时长，换用人物的动作或困惑，避开已有候选的句式。' : '';
  const attribution = repair.items.some(item => item.unboundAction)
    ? 'unboundAction 是问句暗含的个人行为，正文中未找到同一人做这件事的明确依据。改用本人有据可查的经历，或写清真正做这件事的主体。请求和响应分开看，有人应约赶来，不代表是他主动联系。' : '';
  const outcome = repair.items.some(item => item.unsupportedOutcome)
    ? 'unsupportedOutcome 把人工修正后的结果算给了最初的产出。只写正文里的行动和处境，不断言最初就做对了。不要复用其他候选的问题。' : '';
  const scale = repair.items.some(item => item.scaleMismatch)
    ? 'scaleMismatch 表示标题与导语里同一单位的数字量级不一致。对照正文核对小数点、单位和范围，无法确认就换用具体动作。' : '';
  const duplicate = copied
    ? '退回的是同名标题。' + repair.items.filter(item => item.duplicateOf)
      .map(item => `第${item.index}条要重写，第${item.duplicateOf}条原样保留。`).join('') +
      '保留项由程序保管和查重。只读正文，分别从人物的实际处境和改变读者看法的新发现独立起题。' : '';
  const estimate = repair.items.some(item => item.estimatedAmount)
    ? 'estimatedAmount 是正文里的估价或可能金额。保留估算对象和上限，“能卖”“能拿到”也可能把个别估算写成普遍行情。条件说不清就改用正文中的动作，别把估价写成成交价。' : '';
  return lead + duplicate + task + style + answer + illustrative + attribution + outcome + scale + estimate + (answer ? practicalTitleInstruction : '') + '保留原编号，按此格式调用工具，省略 candidates。\n' + JSON.stringify(shape);
}

/** Repair only the titles identified in a prior rejected batch for this run and body. */
export function submitPublicationCandidates(storage: StoragePort & Pick<SessionStore, 'listRunEvents'>,
  input: TitleSubmissionScope & { operationId: string }, submission: PublicationCandidateSubmission): PublicationCandidates {
  const { projectId, operationId, runId, bodyVersionId } = input;
  const pending = rejectedCandidateBatch(storage, input);
  if (!pending) {
    // Gateways can include both array keys. Check the active list here, where the
    // bound run tells us whether this is a new batch or a partial repair.
    if (!submission.candidates?.length || submission.replacements?.length) throw new ToolExecutionFault('PUBLICATION_TITLE_REPAIR_REQUIRED', '本轮没有等待替换的标题，请先提交候选列表。');
    return savePublicationCandidates(storage, projectId, operationId, bodyVersionId, submission.candidates, runId, input.authorRequest, input.exampleDurations);
  }
  const body = storage.getArtifactVersion(bodyVersionId);
  if (body?.kind !== 'body' || storage.inspectProject(projectId)?.latestBodyVersionId !== bodyVersionId)
    throw new ToolExecutionFault('PUBLICATION_CANDIDATES_STALE', '正文已经改变，请为当前稿件重新拟题。');
  const edits = submission.replacements ?? [];
  const indices = new Set(edits.map(edit => edit.index));
  if (!indices.size || indices.size !== pending.problems.length || indices.size !== edits.length ||
      pending.problems.some(item => !indices.has(item.index) || !('heading' in item) &&
        !edits.find(edit => edit.index === item.index)?.rationale?.trim())) {
    throw new ToolExecutionFault('PUBLICATION_TITLE_REPAIR_REQUIRED', '只替换退回的编号，换切口或改句式的条目要补上新标题的说明和导语。', true,
      { correction: titleReplacementInstruction(repairRequest(pending)), repair: titleRepairContext(repairRequest(pending)) });
  }
  return savePublicationCandidates(storage, projectId, operationId, bodyVersionId, applyTitleEdits(pending, edits), runId, input.authorRequest, input.exampleDurations, indices);
}

/** The model chooses a proposed index; only the actual user operation can authorize it. */
export function choosePublicationCandidate(storage: StoragePort, projectId: string, operationId: string, userText: string, candidateVersionId: string | undefined, index: number,
  interpreted?: { sourceQuote: string; candidateVersionId: string; index: number | null }) {
  const saved = getPublicationCandidates(storage, projectId);
  const project = storage.inspectProject(projectId)!;
  if (!saved) throw new ToolExecutionFault('PUBLICATION_CANDIDATES_STALE', 'No saved candidates are available');
  // A body edit invalidates verification, not the author's choice of a displayed
  // title. Bind the choice to today's body; the independent fact gate must still
  // check that body, title and distribution copy. A replaced candidate batch is
  // different: its index cannot be silently reused (validated below).
  // The article body id is far more salient than the candidates id; a wrong
  // id must hand the caller the exact correction instead of a loop of guesses.
  const expected = candidateVersionId ?? saved.id;
  if (saved.id !== expected) {
    throw new ToolExecutionFault('PUBLICATION_CANDIDATES_STALE',
      `candidateVersionId 不匹配：当前候选版本 id 是 publicationCandidates.id=${saved.id}（不是正文 id ${saved.bodyVersionId}）。请改用这个 id 重新调用 choose_publication；省略 candidateVersionId 时会自动使用当前候选版本。`);
  }
  const candidate = saved.candidates[index - 1];
  const body = project.latestBodyVersionId ? storage.getArtifactVersion(project.latestBodyVersionId) : null;
  if (!candidate || body?.kind !== 'body' || !isUsablePublicationTitle(candidate.title, body.content)) {
    throw new ToolExecutionFault('PUBLICATION_CANDIDATES_INVALID', 'The saved title candidate is no longer usable; prepare fresh title options for the current article');
  }
  const copyIndex = publicationCopySelectionIndex(userText, saved);
  const chosenIndex = publicationSelectionIndex(userText, saved) ?? copyIndex;
  const semanticSelection = interpreted && interpreted.sourceQuote === userText && interpreted.candidateVersionId === saved.id && interpreted.index === index;
  if (interpreted ? !semanticSelection || (chosenIndex !== null && chosenIndex !== index) : chosenIndex !== index) {
    throw new ToolExecutionFault('USER_SELECTION_REQUIRED', '用户尚未明确选定这个方案。按用户明确选中的候选编号保存，只有明确选择才能锁定。');
  }
  const distributionCopy = copyIndex === index ? candidate.distributionCopy : null;
  const content = `- 选择状态：已锁定\n- 最终标题：「${candidate.title}」\n- 选择来源：用户明确选择\n- 候选版本：${saved.id}\n- 对应正文：${body.id}\n` +
    (distributionCopy === null ? '- 分发文案范围：本次不包含分发文案（可选，不阻塞核查）\n' : `- 分发文案选择：用户明确选定\n- 最终分发文案：${distributionCopy}\n`);
  const result = value(storage.commitArtifactVersion({ projectId, operationId, expectedProjectRevision: project.revision, kind: 'title', logicalKey: 'main',
    baseVersionId: project.currentTitleVersionId, content, reason: 'author-publication-selection', actor: { kind: 'user', id: 'conversation-user' } }));
  return { titleVersionId: result.versionId, title: candidate.title, distributionCopy, bodyUnchanged: true,
    bodyChangedSinceCandidates: saved.bodyVersionId !== body.id,
    openingRequiresSeparateRevisionAcceptance: candidate.opening !== null };
}
