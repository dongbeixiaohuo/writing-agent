import type { PhrasingContent, RootContent } from 'mdast';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { isPlainArticleTitle } from './paragraph-revision.js';

const markdown = unified().use(remarkParse);
const sourceForm = /报告摘录|同一份摘录|材料摘录|文本节选|(?<!监控|视频|录像|录音|电影|影像)片段显示|参考材料[中里]提到|(?:报道|报告|论文)的?摘录(?:称|说|指出|显示|提到|写道)|(?:这份|检索|搜索)摘录(?:中|里)?\s*(?:没有|没|未)(?:展开|说明|给出|交代)(?:这项|该项)?(?:研究设计|研究方法|样本|统计口径)|——[^—。！？\n]{0,90}(?:尚未见|尚未|未见)正式发表[^—。！？\n]{0,24}——/gu;
const researchWording = /(?:研究|论文)的摘要(?:显示|称|指出|写道)/gu;
// Advisory only. Reporting that a specific document omitted a fact can itself be news.
const sourcingAside = /(?:^|[，,。！？；：\s])(?:但|而|只是)?(?:现有|所给|手头的?|案例|这份)?(?:材料|报道)(?:里|中)?(?:也)?(?:不足以(?:说明|判断|证明|推断)|没(?:有)?(?:写|交代|展开|说明)|只(?:写)?到|只能回答)|(?:这个|这种)反差值得(?:跟|读|追)下去/u;
const researchAccessForm = /(?:我|笔者|本文)(?:并?未|没(?:有)?)(?:独立|逐条)?(?:核对|核实|查阅|读过|看过)(?:过)?(?:原文|全文|完整报告)|(?:本次|本轮)(?:仅|只)(?:读到|看到|查到)(?:了)?(?:摘要|摘录|检索片段)|[（(]\s*(?:目前|本次|本轮)?(?:只|仅)?(?:公开的?是|公开了?|查到|能看到)\s*(?:的)?(?:摘要|摘录)\s*[）)]/gu;
const searchPlatform = 'ScienceDirect|IEEE\\s+Xplore|PubMed|Google\\s+Scholar|知网';
const searchPlatformAsVenue = new RegExp(
  `(?:发表|刊发|刊载)\\s*(?:在|于)\\s*(?:${searchPlatform})(?![a-z])(?:上|平台)?|(?:${searchPlatform})\\s*上(?:的)?\\s*(?:\\d{4}年)?一[项篇](?:\\d{4}年)?(?:研究|论文)`, 'giu',
);
const explicitCaveat = /不是[^，,；;]{1,12}?(?:保证|承诺|自动的结论|普遍事实)|不是[^，,；;]{1,28}自动.{0,8}的保证|未必.{0,8}?自动|不能(?:先)?当[成作]普遍事实/gu;
const marketCaveat = /取决于.{2,18}?竞争|(?:取决于|要看|得看).{0,20}?买方(?:愿不愿意|认不认|是否愿意)|取决于有没有买方愿意/gu;
const caveatBudget = 2;
const endingCharacters = 200;

export type ProseFinding = {
  rule: 'source_form' | 'research_wording' | 'sourcing_aside' | 'caveat_budget' | 'repeated_caveat' | 'ending_causes';
  count: number;
  examples: string[];
};

// Inspect what a reader sees. Keep inline emphasis and link labels, but avoid
// counting a source title, a quoted speaker, a code sample or a link URL as the writer's voice.
function inlineText(node: PhrasingContent): string {
  if (node.type === 'text') return node.value;
  if ('children' in node) return node.children.map(inlineText).join('');
  return ' ';
}

type ArticleBlock = { text: string; prose: boolean };
function collectBlocks(nodes: RootContent[], blocks: ArticleBlock[], quoted = false) {
  for (const node of nodes) {
    if (node.type === 'paragraph' || node.type === 'heading') {
      blocks.push({ text: node.children.map(inlineText).join(''), prose: !quoted && node.type === 'paragraph' });
    } else if (node.type === 'blockquote' || node.type === 'list' || node.type === 'listItem') {
      collectBlocks(node.children, blocks, quoted || node.type === 'blockquote');
    } else if (node.type === 'code') blocks.push({ text: node.value, prose: false });
  }
}

function articleText(body: string) {
  const blocks: ArticleBlock[] = [];
  const nodes = markdown.parse(body).children;
  collectBlocks(nodes, blocks);
  if (nodes[0]?.type === 'paragraph' && blocks[0] && isPlainArticleTitle(blocks[0].text)) blocks[0].prose = false;
  const prose = blocks.map(block => block.text).join('\n');
  const voice = blocks.map(block => block.prose ? block.text.replace(
    /“[^“”]*”|‘[^‘’]*’|「[^「」]*」|『[^『』]*』|《[^《》]*》|"[^"]*"/gu, span => ' '.repeat(span.length),
  ) : ' '.repeat(block.text.length)).join('\n');
  return { prose, voice };
}

// Reading aids for the editor, never findings. Only the surrounding story can
// establish whether a thought was reported or the narrator supplied it.
export function narrativeVoiceCues(body: string): string[] {
  const { prose, voice } = articleText(body);
  const cues: string[] = [];
  for (const sentence of voice.matchAll(/[^。！？!?\n]+[。！？!?]?/gu)) {
    const text = sentence[0];
    const thought = /(?:[他她]们?|大家|众人)(?:心里|当时|那时|也|还|早|就|都|一定|大概|肯定|想必|应该|已经|也许|或许|多半|可能|最|先|始终|仍然|只|会|曾){0,4}(?:想过|想起|想的|想要|想着|心想|以为|觉得|盼着|指望|惦记|等的|最怕|记得|忘不了)|(?:也许|或许|想必|多半|大概|恐怕|应该)(?:仍|还|正|在){0,3}(?:等着|盼|希望|担心|期待|相信)|(?:心里|内心)(?:一定|肯定|想必|最|大概)/u.exec(text);
    if (!thought || /(?:告诉|提起|回忆|说过|说[，,:：]|写道|谈到|据.{1,10}介绍|如果|假如|设想)/u.test(text.slice(0, thought.index))) continue;
    const start = Math.max(0, thought.index - 18);
    cues.push(prose.slice(sentence.index + start, sentence.index + Math.min(text.length, start + 96)).trim());
  }
  return [...new Set(cues)].slice(-3);
}

// Link later retellings of an exchange to the first mention. A repeated detail
// is useful for comparison, not proof that either sentence is incorrect.
export function narrativeActionCues(body: string) {
  const { prose, voice } = articleText(body);
  const first = new Map<string, string>();
  const pairs: { earlier: string; later: string }[] = [];
  const transfer = /(?:给|替|帮|委托|交还|转交|受托|送去|收到|送来)/u;
  for (const match of voice.matchAll(/[^。！？!?\n]+[。！？!?]?/gu)) {
    if (!transfer.test(match[0]) || match[0].length > 160) continue;
    const sentence = prose.slice(match.index, match.index + match[0].length).trim();
    // Inspect just the relevant item in a list. Keep its surrounding paragraph in body.
    for (const part of match[0].split(/[、，,；;。！？!?]/u)) {
      const action = transfer.exec(part);
      if (!action) continue;
      const words = [...part.slice(action.index + action[0].length).matchAll(/(?=(\p{Script=Han}{2}))/gu)];
      const earlier = words.reverse().map(word => first.get(word[1]!)).find(previous => previous && previous !== sentence);
      if (earlier) pairs.push({ earlier, later: part.trim() });
    }
    for (const term of match[0].matchAll(/(?=(\p{Script=Han}{2}))/gu)) {
      if (!first.has(term[1]!)) first.set(term[1]!, sentence);
    }
  }
  return pairs.slice(-3);
}

// Individual contrasts may be essential. Surface a cluster to the humanizer
// without treating rhetorical density as a publication gate.
const contrastForm = /不等于|不是[^，,；;]{1,56}[，,；;]\s*(?:而|就|只|才)?是|(?:是|在于)[^，,；;]{1,56}[，,；;]\s*(?:而|却|并)?不是|的是[^，,；;]{1,48}[，,；;]\s*[^，,；;]{1,24}的是|(?:不是|不证明|不能(?:推出|推成|证明))[^，,；;]{1,48}[，,；;]\s*(?:却|但)/u;
export function repeatedContrastExamples(body: string) {
  const { prose, voice } = articleText(body);
  const examples = [...voice.matchAll(/[^。！？!?\n]+[。！？!?]?/gu)].flatMap(match => contrastForm.test(match[0])
    ? [prose.slice(match.index, match.index + match[0].length).trim()] : []);
  return examples.length >= 4 ? { count: examples.length, examples: examples.slice(0, 10).map(sentence => sentence.slice(0, 100)) } : null;
}

// A closing list is actionable only when the writer presents alternative explanations.
// Definite attribution ("原因包括", "缘于") is also how authors report established facts.
const speculativeAttribution = /(?:原因(?:可能|也许|或许)(?:包括|有|在于|是)|(?:可能|也许|或许)(?:的原因(?:包括|有|在于|是)|是(?:因为)?|因为|由于|只是|缘于|归因于))/u;
const alternativeLead = /^(?:(?:还|也)?有?可能|也许|或许|或者|或是)/u;
const causalPredicate = /没|缺|不足|不够|不存|不匹配|不对|不符|过高|过低|太[高低多少]|受限|紧[张缺]|已满|超[时标支]|延[误迟]|失[败效]|错[误过]/u;

function hasClosingCauseList(sentence: string, previous: string): boolean {
  const lead = speculativeAttribution.exec(sentence);
  if (!lead) return false;
  const explanation = sentence.slice(lead.index + lead[0].length);
  const clauses = explanation.split(/[，,；;]+/u);
  const parts = clauses.flatMap(clause => /^(?:可能|也可能)?(?:是)?(?:我|他|她|我们)?[把将]/u.test(clause.trim())
    ? [clause] : clause.split('、')).map(part => part.trim()).filter(Boolean);
  if (parts.length < 3) return false;
  if (parts.filter(part => alternativeLead.test(part)).length >= 2) return true;
  if (parts.filter(part => causalPredicate.test(part)).length >= 3) return true;
  // A list of objects in a single possible action ("可能是把姓名、电话、邮箱录错了")
  // is not a list of competing explanations.
  if (!explanation.includes('、')) return false;
  if (/原因|因为|由于|归因于|缘于/u.test(lead[0]) || parts.slice(1).some(part => alternativeLead.test(part))) return true;
  const causalContext = /原因|失败|没成|出错|没能|未成交|卡在哪|为什么/u.test(previous + sentence.slice(0, lead.index));
  return causalContext && !/^(?:把|将)|一起|共同|三者都/u.test(explanation) &&
    parts.every(part => /^[\p{L}\p{N}]{1,10}[。！？!?]?$/u.test(part));
}

export function articleProseFindings(body: string): ProseFinding[] {
  const { prose, voice } = articleText(body);
  const tail = Array.from(prose.slice(-2 * endingCharacters)).slice(-endingCharacters).join('');
  const tailStart = prose.length - tail.length;
  const sources: string[] = [];
  const research: string[] = [];
  const asides: string[] = [];
  const caveats: string[] = [];
  const endings: string[] = [];
  let caveatHits = 0;
  let previous = '';
  for (const match of voice.matchAll(/[^。！？!?\n]+[。！？!?]?/gu)) {
    const sentence = match[0];
    const start = match.index;
    const original = prose.slice(start, start + sentence.length).trim();
    for (const pattern of [sourceForm, researchAccessForm, searchPlatformAsVenue]) {
      for (const form of sentence.matchAll(pattern)) sources.push(prose.slice(start + form.index, start + form.index + form[0].length));
    }
    if ([...sentence.matchAll(researchWording)].length) research.push(original);
    if (sourcingAside.test(sentence)) asides.push(original);
    // A reported study's own market conditions belong with the finding.
    const reported = /(?:作者|论文|调查|报告|研究).{0,16}(?:结论|指出|发现|显示|估计|记录)/u.test(sentence);
    const hits = [...sentence.matchAll(explicitCaveat)].length + (reported ? 0 : [...sentence.matchAll(marketCaveat)].length);
    if (hits) {
      caveatHits += hits;
      caveats.push(original);
    }
    if (start + sentence.length > tailStart && hasClosingCauseList(sentence, previous)) endings.push(original);
    previous = sentence;
  }
  const findings: ProseFinding[] = [];
  function add(rule: ProseFinding['rule'], hits: string[], count = hits.length) {
    if (count) findings.push({ rule, count, examples: hits.slice(0, 8).map(hit => hit.slice(0, 220)) });
  }
  add('source_form', sources);
  add('research_wording', research);
  add('sourcing_aside', asides);
  if (caveatHits > caveatBudget) add('caveat_budget', caveats, caveatHits);
  else if (caveats.length === 2 && caveats[0] === caveats[1]) add('repeated_caveat', caveats);
  add('ending_causes', endings);
  return findings;
}

export function articleSourceFormFindings(body: string): ProseFinding[] {
  return articleProseFindings(body).filter(finding => finding.rule === 'source_form');
}
