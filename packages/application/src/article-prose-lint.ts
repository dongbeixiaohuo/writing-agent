import type { PhrasingContent, RootContent } from 'mdast';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { isPlainArticleTitle } from './paragraph-revision.js';
import { isStudyRoundup, mentionedDays, namesPublisherOnly } from './research-readings.js';

const markdown = unified().use(remarkParse);
const draftSourceNote = /(?:稿内|本稿所用|写作所用|本轮所给)(?:材料|资料)[里中]?(?:没有|没|未|并未)(?:交代|说明|显示|提到|给出|写明)/gu;
const sourceInventory = /(?<![\p{Script=Han}])(?:手头|现有|目前)?材料(?:里|中)?(?:(?:只能|能|可以)确认的是|只让我们看到|(?:还|仍)?没(?:有)?(?:结果|后续|(?:他|她|当事人|家属|受访者)们?(?:后来|之后|此后|随后)的(?:话|说法|反应|回应|原话|消息|下文|去向)|显示.{0,16}(?:已经|通过|采纳|落实)|(?:他们|它们|这些|这项|该项)[^。！？\n]{0,18}的记录))/gu;
const sourceForm = /(?:暗访|采访|调查|报道|访谈|报告|论文|研究)的?摘录(?:称|说|指出|显示|提到|写道|(?:中|里)?\s*(?:没有|没|未)(?:提到|说明|交代|给出|披露|展开))|报告摘录|同一份摘录|材料摘录|文本节选|(?<!监控|视频|录像|录音|电影|影像)片段显示|参考材料[中里]提到|(?:这份|检索|搜索)摘录(?:中|里)?\s*(?:没有|没|未)(?:展开|说明|给出|交代)(?:这项|该项)?(?:研究设计|研究方法|样本|统计口径)|——[^—。！？\n]{0,90}(?:尚未见|尚未|未见)正式发表[^—。！？\n]{0,24}——/gu;
const relayedStudy = /(?:这份|这篇|上述|该|这则)(?:参考)?材料(?:中|里)?(?:还|也|曾)?(?:转述|转引|援引|引述|引用)(?=[^。！？\n]{0,30}(?:研究|论文|调查|报告|实验|数据|问卷|统计))|一[份篇]转[述引][^，。！？\n]{0,35}(?:研究|调查|实验)的材料(?:称|写道|提到|指出)/gu;
const researchNote = /^(?:这份|所给|现有)?材料(?:汇总|汇集|转述|包含)了?(?:多|两|几)项(?:研究|调查|实验)[，,][^。！？\n]{0,12}(?:不能|不可|不宜)[^。！？\n]{0,12}(?:混用|合并|同一项|同一批)/gu;
const researchWording = /(?:研究|论文)的摘要(?:显示|称|指出|写道)|(?:采用|使用|通过|基于|这是|[这该]项研究).{0,16}(?:横截面问卷|路径分析)/u;
// Flag the scaffolding, not the qualification. A real limit can be essential
// even in a short article, so this cue never blocks publication on its own.
const paddedQualification = /不能(?:直接|据此|由此)?(?:推广到|推及|概括).{1,40}但.{0,14}(?:指出|指向|提示|揭示).{0,22}(?:方向|可能性|问题)|这并?不是说(?:所有|每个|任何).{1,42}而是说.{0,18}(?:取决于|要看|在于)|这是(?:对|关于)?[^。！？\n]{0,10}(?:趋势|风险|可能性)的(?:判断|分析|预测)[，,]并?不是(?:所有|每个|全部)[^。！？\n]{0,20}(?:现实|事实|结果|情况)/u;
// Advisory only. Keep a concrete limitation ("no sustained effect was
// measured") distinct from a writer stepping out to defend the example.
function editorialQualification(sentence: string) {
  return /^这(?:些)?(?:只)?是(?:他|她|他们|她们)?的?(?:个人|经验|实践)?(?:建议|经验|做法)[，,](?:并?不是|不能当(?:成|作)?|而非)(?:(?:效果|成效|因果)的?(?:证明|证据)|对所有人的保证)/u.test(sentence) ||
    /^(?:这(?:些)?只是|这不是)[^。！？\n]*?(?:(?:经历|个案|例子)(?:里|中)的(?:条件|做法)[，,]不能保证所有|所有[^。！？，,]*的保证[，,]而是[^。！？]*(?:经历|个案|例子)(?:里|中)的条件)/u.test(sentence) ||
    /^(?:这项|该|上述)?研究[^。！？\n]*(?:并非|不是)对[^。！？\n]*的统计[；;，,]/u.test(sentence) ||
    /^不能(?:据此|由此)(?:说|断言|认定)[^，,。！？\n]+[，,]也不能(?:据此|由此)?(?:说|断言|认定)/u.test(sentence);
}

// Only surface the pair together. The second sentence may carry the actual
// limit (or need the noun from the first one). Don't cross a paragraph.
// Local wording hints, not new blocking checks. Keep the useful clause
// after the turn and distinguish a sample limit from a ban on actual use.
const detachedScope = /^(?:这(?:次|批|组)?(?:的)?(?:\d+|[一二三四五六七八九十百]+)(?:名|位)?(?:人|受访者|参与者|样本)(?:并)?(?:代表不了|不能代表)所有[^。！？\n，,]+[，,](?:但|却|不过)|这些(?:只)?是个案[，,](?:但|却|不过)|这些(?:数字|数据)(?:并)?不能用来(?:独立|直接)?(?:推算|估算)总体|(?:报道|公告|方案)(?:给出?|描述)的是[^。！？\n，,]+[，,](?:(?:尚|还)?不能说明已经|不是已经)(?:见效|奏效)|这是(?:他|她|他们|她们|个人)的经验[，,]不是效果证明)/u;
const scopeRestatement = /^(?:(?:(?:不过|但|然而)[，,]?)?这[个种一项](?:解释|结论|判断|说法)(?:也)?有(?:适用)?边界。(?:并非|并不是|只有|仅限|只适用)|这[组批份项些](?:数据|调查|统计|研究)(?:并)?不能(?:说明|证明|代表)(?:全行业|所有|整个|全部)[^。！？\n]{0,36}。(?:它们?|样本|数据)(?:只|仅)?来自)[^。！？\n]{1,72}。/u;
// Match an instruction to the writer, not a discussion of workplace boundaries
// or an explanation of survey methods. The rest of the sentence may be vital.
const editorialDirection = /(?:^|[，,；;]\s*)(?:这里|此处|写到这里|行文中|正文中)(?:尤其|特别|仍然|还)?(?:要|须|需要|务必|必须)守住(?:证据|事实|研究|表述)?边界(?=[：:，,。])/gu;
const studyScope = /^(?:但|不过|然而|注意)?(?=这[个项份些种]?(?:结果|实验|研究|调查|数据|结论|观察|发现|样本|问卷|说明)|这(?:里|是)|上述|前述|该(?:研究|实验|调查)|仅凭|只凭|它?不能)[^。！？\n]{0,105}(?:不能(?:直接|据此|由此|就此|一概)?(?:说明|推及|概括|证明|推广到|推到)|不是对.{1,24}的概括|不是说.{1,32}一定)/u;
function studyDisclaimer(sentence: string) {
  const text = sentence.trim();
  return studyScope.test(text) && /研究|样本|实验|问卷|调查|结果|数据|关联|因果|相关性|全部|所有|普遍|一律|一定/u.test(text);
}

// A source's identity or a pending decision may be the story. Count a
// separate classification of the previous fact, not the attribution itself.
// The narrator commenting on what can be written is distinct from someone
// describing an actual missing record or a still-pending decision.
const writingAside = /^(?:(?:这里|此处)有(?:一)?个分寸[：:][^。！？]*(?:不能|不该|不宜)(?:直接)?写成|(?:目前|现在|至今)?(?:还|尚)?没有(?:公开)?(?:材料|证据|信息)证明这(?:些|几个)[“「‘]如果[”」’]都?(?:已经|已)?发生)/u;

// A pending investigation on its own is news. Look for the narrator
// warning against reaching a verdict in advance.
const pendingVerdict = /(?:^|[；;])(?:在)?(?:调查结论|调查结果|调查|核查|认定|裁决|鉴定)(?:出来|公布|作出|完成|结束)?(?:之)?前[，,](?:还|尚)?不能(?:先|直接|提前|就)?(?:认定|断定|下结论|把[^，。！？；]*当(?:作|成)结论)/u;

function reportingDisclaimer(sentence: string) {
  const text = sentence.trim().replace(/^(?:但|不过|然而|目前|眼下|到目前为止)[，,]?/u, '');
  if (/^(?:不宜|不能|无法|不可|不足以)(?:仅)?据此(?:断言|认定|断定|推定|下结论)/u.test(text))
    return /(?:也|更|还)(?:不宜|不能|无法|不可)|[；，,](?:但|却|不过)/u.test(text);
  if (/^(?:仅凭|只凭|单凭)[^。！？]*?(?:不能|无法|不足以)(?:判断|认定|断定|确定)[^。！？]*[，,；;](?:能确认的是|但|却)/u.test(text)) return true;
  if (!/^(?:这(?:些|一|个|项|组|批|份)?|上述|以上|前述|那(?:些|个|份))/u.test(text)) return false;
  if (/(?:画面|视频|影像|照片|片段|样本)(?:还|仍)?(?:不能作为|不等于|并?不是)(?:司法|官方|权威|最终)(?:定论|认定|结论|判决)[，,；;](?:但|却|不过)/u.test(text))
    return true;
  if (/^(?:这些|上述|这组|这批|以上)(?:异常|记录|数据|迹象|线索|现象)(?:并)?(?:不能|不足以|无法)(?:直接|单独)?(?:认定|证明|断言)[^。！？]*[，,；;](?:但|却)(?:已|仍)?足以(?:要求|说明|提示|让|表明|引起)/u.test(text)) return true;
  if (/^(?:这些|上述|这组|这批|以上)(?:异常|记录|数据|迹象|线索|现象)(?:还|仍|尚|并)?(?:不能|不足以|无法)(?:直接|单独)?(?:认定|证明|断言)[^，,；;]*[，,；;](?:仍|还|但)?(?:调查|核查)(?:仍|还)?(?:要|需要|须)(?:说明|查明|解释)/u.test(text)) return true;
  if (/^(?:这些|上述)(?:动作|进展|举措|安排)(?:只)?(?:说明|表明)[^，,；;]*[，,；;](?:却|但)(?:并)?不(?:说明|表明|意味)/u.test(text)) return true;
  if (/^(?:这些|上述|这组|这批)(?:画面|影像|视频|照片|样本|记录)(?:来自|是|由)[^，,。！？]*(?:记者|媒体|当事人|受访者)[^，,。！？]*[，,](?:不能(?:当成|视为|算作)|并?不是|并非|不等于)[^，,。！？]*(?:认定|结论|定论)[。！]?$/u.test(text)) return true;
  if (/^(?:这些|上述)(?:是|只是)?(?:异常信号|疑点|迹象|线索)(?:仍|还|尚)?(?:需要?|有待)?(?:调查|进一步)?(?:核实|核查|查证)?[，,](?:尚|仍|还)?(?:不能认定为|并?不是|并非)(?:已(?:经)?认定的)?(?:违法|违规|犯罪|违纪)?事实[。！]?$/u.test(text)) return true;
  const lead = text.split(/[，,；;：:]/u, 1)[0]!;
  if (/^(?:这|以上|上述)(?:还|只|依然)?是(?:一[种项个条])?(?:仍|尚|还)?(?:需(?:要)?|有待)(?:进一步)?(?:验证|核实|查证)的(?:判断|推测|解释|假设)$/u.test(lead.replace(/[。！!]+$/u, '')) &&
      (lead === text || /[，,；;](?:并非|并?不是)(?:已(?:经)?(?:公布|确认|证实)的|最终|官方|调查)(?:事实|结论|定论)/u.test(text))) return true;
  if (/(?:线索|说法|指控|报道|猜测|推测|画面|影像|视频|片段|照片)$/u.test(lead) &&
      /(?:仍待|有待|还需|尚待|仍需)[^。！？]*(?:确认|证实|调查|认定|核实)|[，,；;](?:最终)?(?:认定|定论|结论)(?:仍|还)?(?:需|要|得)(?:看|等)(?:调查|核查|鉴定)结果/u.test(text)) return true;
  if (/(?:是|属于)[^，,；;]*(?:结果|报道|线索|说法|记录|推测|估算|观察|画面|照片|视频|影像)$/u.test(lead) &&
      /[，,；;](?:并非|并?不是|还不是|不等于|不能算作)(?:官方|正式|最终|权威|调查|司法|全部|完整)/u.test(text)) return true;
  return /(?:^这|记录|数字|数据|报道|信息|说法|线索)(?:并?不是|并非|不等于)[^，,；;]*(?:官方|确认|核实|全部|完整)/u.test(lead) &&
    /[，,；;](?:却|但|不过|仍然)(?:能|可以|也|足以)?(?:说明|表明|提示|证明|反映)/u.test(text);
}

// In a compressed ending the nearest noun is not always the object of
// the action. Let the cold reader compare just the clause, not edit quotes.
export function closingActionCues(body: string) {
  if (!body.slice(-280).includes('被')) return [];
  const end = articleText(body).voice.split('\n').at(-1) ?? '';
  return end.split(/[。，,；;！？!?\n]/u).map(s => s.trim()).filter(s =>
    s.length <= 55 && /^\p{Script=Han}{1,20}被(?!子|动|告|褥|套|单|迫)\p{Script=Han}{2}/u.test(s)).slice(-2);
}

// A question about the recipient can silently turn a possible signal
// into a message that was actually sent. Use this only to select evidence.
export function receiptQuestions(body: string) {
  const questions = articleText(body, true).voice.split(/[。！？；\n]/u).flatMap(sentence => {
    if (/如果|若|假如|一旦|要是|能否|有没有|是否|何时才|未必|可能/u.test(sentence.split('谁')[0]!)) return [];
    return Array.from(sentence.matchAll(/谁(?:收|接)到(?:了)?([\p{Script=Han}]+)(?=[，,](?:由)?谁(?:去|来|负责|处理|核|跟进|办))/gu),
      match => ({ quote: match[0], object: match[1]! }));
  });
  return questions;
}

// A missing source of reimbursement says nothing about the other sources.
// Give the cold reader the author's actual assertions, not a verdict.
export function burdenCues(body: string) {
  const voice = articleText(body, true).voice;
  return voice.split(/[。！!；;\n]/u).flatMap(sentence => {
    if (/[？?]|如果|假如|倘若|一旦|未必|不代表|不等于|不能|无法确认|并非|不需要|不必|是否/u.test(sentence)) return [];
    const clauses = sentence.split(/[，,：:]/u).map(s => s.trim());
    const cost = /费用|支出|开销|成本|损失|代价|负担|风险/u;
    return clauses.flatMap((s, i) => {
      if (/可能|部分|其中|不全|并不|不用/u.test(s) ||
        !/(?:独自|单独|自己|个人|一人)(?:来|去)?(?:承担|负担|扛|支付|掏)|(?:承担|扛下|负担|支付)(?:全部|所有|全额|大半)|(?:主要|完整|完全|全都|全部|全额|全)(?:落在|压在|由|靠|得|要)/u.test(s)) return [];
      if (cost.test(s)) return [s];
      const subject = clauses[i - 1];
      return subject && cost.test(subject) && sentence.includes(subject + '，' + s) ? [subject + '，' + s] : [];
    });
  });
}

// A stated uncertainty and an explanation may refer to different steps.
// Point the cold reader to both clauses. They never authorize an edit.
export function mechanismCues(body: string) {
  const clauses = articleText(body, true).voice.split(/[。！？；\n]/u).map(s => s.trim()).filter(Boolean);
  const openSteps = clauses.filter(s => /是否|有没有|能否|谁|哪一?步|哪一?环/u.test(s) && (
    /(?:未|没|没有|尚未)(?:明确|交代|说明|查清)/u.test(s) ||
    /尚不清楚|仍不清楚|无法确认|未能确认|还不清楚|尚未查清|没有公开结论|尚无定论|有待(?:查明|确认|核实)|(?:仍|还)?(?:需|要|待)(?:要)?调查/u.test(s) ||
    /(?:是否|有没有)[^，,]*[，,](?:是否|有没有)/u.test(s)));
  if (!openSteps.length) return;
  const conclusions = clauses.filter(s => {
    if (/如果|假如|要是|倘若|一旦|可能|未必|也许|并非|不在|不是|若/u.test(s)) return false;
    const claim = s.split(/是否|有没有/u, 1)[0]!;
    const collective = /(?:均|都|各自|全部)(?:已|已经|有|存在|构成)?(?:违法|违规|失职|渎职|造假)/u.exec(claim);
    if (collective && !/不能|无法|尚无|不足以|不代表|不意味着|不等于|不表示|并不|未能|没有|涉嫌/u.test(claim.slice(0, collective.index))) return true;
    return /(?:原因|问题|症结|根源|短板|麻烦|关键|差错)(?:就|出|落|恰恰|正)?在|(?:导致|造成)了|正?是因为|由此可见|缺的(?:就)?是|(?:为什么|为何|怎么)[^，,：:]*?(?:没|未)|谁(?:收|接)到[^，,]+[，,]谁(?:去|来|负责|处理|核)/u.test(claim);
  });
  if (conclusions.length) return { openSteps, conclusions };
}

// A correct quotation can still turn a reaction into a cause. Compare only
// phrases unique to a single passage. A flashback is for the editor to judge.
export function storyOrderCues(body: string, sources: readonly { evidence_id: string; text: string }[]) {
  const cues: { evidence_id: string; article: string; sourceOrder: string[] }[] = [];
  const sentences = (text: string) => text.match(/[^。！？!?\n]+[。！？!?]?[”」’』]?/gu)?.map(s => s.trim()) ?? [];
  const anchors = (line: string) => {
    const when = /^(?:次日|翌日|当天|当晚|隔天|第[一二三四五六七八九十\d]+[天晚晨])/u.exec(line)?.[0];
    const plain = line.replace(/[，、：“”「」\s]/gu, '');
    const words = [...plain.matchAll(/(?=(\p{Script=Han}{5}))/gu)].map(m => m[1]!);
    return when ? [when, ...words] : words;
  };
  const passages = sources.filter(s => /[。！？!?][”」’』]?\s*\S/u.test(s.text));
  if (!passages.length) return cues;
  const fragments = articleBlocks(body).flatMap(block => block.prose ? sentences(block.text) : [])
    .filter(s => s.length <= 200).map(article => ({ article, words: anchors(article) }));
  for (const { evidence_id, text } of passages) {
    const lines = sentences(text);
    const positions = new Map<string, number>();
    lines.forEach((line, i) => {
      for (const key of new Set(anchors(line))) positions.set(key, positions.has(key) ? -1 : i);
    });
    for (const { article, words } of fragments) {
      let previous = -1;
      for (const key of words) {
        const index = positions.get(key) ?? -1;
        if (index < 0) continue;
        if (index < previous) {
          cues.push({ evidence_id, article, sourceOrder: [lines[index]!, lines[previous]!] });
          if (cues.length === 2) return cues;
          break;
        }
        previous = index;
      }
    }
  }
  return cues;
}

// "Why did they go just for this?" assumes a motive too. Let the reviewer
// check the account and nearby questions together, never infer intent here.
export function narrativePurposeCues(body: string): string[] {
  if (!/特意|专程|特地|专门|为了|唯一的目的/u.test(body)) return [];
  const { prose, voice } = articleText(body);
  const cues = new Set<string>();
  for (const sentence of voice.matchAll(/[^。！？!?\n]+[。！？!?]?/gu)) {
    const text = sentence[0];
    const purpose = /特意|专程|特地|专门(?!的|用来|用于|负责|研究)|(?:就|只|就是|只是)为了|唯一的目的/u.exec(text);
    if (!purpose || /(?:不[是为]?|并非|没有|无需|未必|没必要|不必|不用|是否|是不是)\s*$/u.test(text.slice(0, purpose.index)) ||
        /比如|假如|如果|举个例子|设想/u.test(text.slice(0, purpose.index))) continue;
    const start = Math.max(0, purpose.index - 45);
    cues.add(prose.slice(sentence.index + start, sentence.index + Math.min(text.length, start + 130)).trim());
    if (cues.size === 3) break;
  }
  return [...cues];
}
// Advisory only. Reporting that a specific document omitted a fact can itself be news.
const sourcingAside = /(?:^|[，,。！？；：\s])(?:但|而|只是)?(?:现有|所给|手头的?|案例|这份)?(?:材料|报道)(?:里|中)?(?:也)?(?:不足以(?:说明|判断|证明|推断|支持(?:这[个种一项]?|上述)(?:结论|说法|推论|判断))|没(?:有)?(?:写|交代|展开|说明)|只(?:写)?到|只能回答)|(?:这个|这种)反差值得(?:跟|读|追)下去/u;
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
  rule: 'source_form' | 'research_wording' | 'sourcing_aside' | 'caveat_budget' | 'repeated_caveat' | 'padded_qualification' | 'stance_check' | 'ending_causes';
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

// Model replies sometimes append a note to the author without a blank line.
// Only discard a top-level, explicitly private provenance note in generated copy.
export function withoutGeneratedSourceNote(body: string): string {
  if (!/(?:核对|核查|写作)说明/u.test(body)) return body;
  const nodes = markdown.parse(body).children;
  const last = nodes.at(-1);
  if (last?.type !== 'paragraph') return body;
  const previous = nodes.at(-2);
  const label = /^(?:资料)?(?:核对|核查|写作)说明[：:]?$/u;
  const heading = previous?.type === 'heading' && label.test(previous.children.map(inlineText).join('').trim());
  const start = (heading ? previous : last).position?.start.offset;
  if (start == null) return body;
  const block = body.slice(start);
  const marker = heading ? /^.*\r?\n\s*/u : /^\*\*(?:资料)?(?:核对|核查|写作)说明[：:]?\*\*[：:]?[ \t]*/mu;
  const match = marker.exec(block);
  if (!match || !/^(?:本文|本稿)(?:依据|根据|基于|使用)(?:了)?(?:用户|你|您|本轮)(?:所)?提供的[^\r\n]+$/u.test(
    block.slice(match.index + match[0].length).trim())) return body;
  const prose = body.slice(0, start + match.index).trimEnd();
  return prose && (match.index > 0 || nodes.slice(0, heading ? -2 : -1).some(node => node.type === 'paragraph')) ? prose : body;
}

type ArticleBlock = { text: string; prose: boolean };
function collectBlocks(nodes: RootContent[], blocks: ArticleBlock[], quoted = false, includeSubheadings = false) {
  for (const node of nodes) {
    if (node.type === 'paragraph' || node.type === 'heading') {
      blocks.push({ text: node.children.map(inlineText).join(''),
        prose: !quoted && (node.type === 'paragraph' || includeSubheadings && node.depth > 1) });
    } else if (node.type === 'blockquote' || node.type === 'list' || node.type === 'listItem') {
      collectBlocks(node.children, blocks, quoted || node.type === 'blockquote', includeSubheadings);
    } else if (node.type === 'code') blocks.push({ text: node.value, prose: false });
  }
}

function articleBlocks(body: string, includeSubheadings = false) {
  const blocks: ArticleBlock[] = [];
  const nodes = markdown.parse(body).children;
  collectBlocks(nodes, blocks, false, includeSubheadings);
  if (nodes[0]?.type === 'paragraph' && blocks[0] && isPlainArticleTitle(blocks[0].text)) blocks[0].prose = false;
  return blocks;
}

function articleText(body: string, includeSubheadings = false) {
  const blocks = articleBlocks(body, includeSubheadings);
  const prose = blocks.map(block => block.text).join('\n');
  const voice = blocks.map(block => block.prose ? block.text.replace(
    /“[^“”]*”|‘[^‘’]*’|「[^「」]*」|『[^『』]*』|《[^《》]*》|"[^"]*"/gu, span => ' '.repeat(span.length),
  ) : ' '.repeat(block.text.length)).join('\n');
  return { prose, voice };
}

type StudySource = { evidence_id: string; title: string; originalTitle?: string; figures: string[]; groupRates: string[];
  publisherOnly?: true; namedOrganizations?: string[] };
const rates = (s: string) => (s.replace(/\\%/gu, '%').match(/\d+(?:\.\d+)?\s*[%％]/gu) ?? []).map(n => n.replace(/\s|％/gu, c => c === '％' ? '%' : ''));
const sampleSizes = (s: string) => [...s.matchAll(/\b(\d{2,6})\s*(?:名|份|人|位|students|participants|respondents|patients|workers|responses|명|부)/giu)].map(m => m[1]!);

// Match the organization *conducting* an internal study, not an unrelated
// company mentioned alongside it. A clipped quote may start immediately
// after the attribution verb. Only look back across that exact clause.
function internalStudyCredits(text: string) {
  const names = /([A-Za-z][A-Za-z0-9&.-]{2,35}|[\p{Script=Han}]{2,16}?)[ \t]*(?:的|发布的|公布的|进行的)?(?:一[项份]?)?内部(?:研究|调查|报告|统计|数据)/gu;
  return [...text.matchAll(names)].map(m => m[1]!.replace(/^(?:根据|来自|据|按照)/u, '').toLowerCase())
    .filter(name => name.length >= 2 && !/^(?:一家|该|某家?|这家|那家|本|有一)?(?:公司|集团|企业|团队|机构|部门|平台|组织|行业|厂商|单位|研究院)$/u.test(name));
}

// Only a bound passage can establish the population. A URL match by itself
// would mix different experiments in the same review.
export function boundStudySources(moments: readonly { sourceUrl: string; quote: string }[], ledger: string): StudySource[] {
  if (!moments.length) return [];
  let data: { claims?: unknown; sources?: unknown } | null;
  try { data = JSON.parse(ledger); } catch { return []; }
  if (!Array.isArray(data?.claims)) return [];
  const linked = Array.isArray(data.sources) ? data.sources : [];
  const selected = data.claims.flatMap((row): StudySource[] => {
    if (typeof row?.source_quote !== 'string' || typeof row.evidence_id !== 'string') return [];
    const text: string = row.source_quote;
    const source = row.source_id && linked.find(s => s?.source_id === row.source_id);
    if (row.source_url && source?.source_url && row.source_url !== source.source_url) return [];
    const quotes = moments.filter(m => m.sourceUrl === (row.source_url ?? source?.source_url) && m.quote && text.includes(m.quote)).map(m => m.quote);
    const originalTitle = [row.source_title, source?.source_title].find(t => typeof t === 'string' && t.trim());
    const title = [row.titleZh, originalTitle].find(t => typeof t === 'string' && t.trim())?.slice(0, 180);
    if (!quotes.length || !title || !/研究|综述|实验|问卷|样本|受访者|参与者|설문|표본|연구|\b(?:study|review|participants|respondents|survey|experiment|patients)\b/iu.test(title + ' ' + text)) return [];
    const groupRates = quotes.flatMap(q => /(?:[多数两几]位|一组|一批|受访者|参与者|\d+\s*名)|\b(?:among|participants|respondents|patients|workers|students|[a-z]{4,}ists)\b/iu.test(q) && rates(q).length >= 2 ? rates(q) : []);
    const samples = isStudyRoundup(row.use_boundary ?? '') ? quotes.flatMap(sampleSizes) : sampleSizes(text);
    const figures = [...new Set([...quotes.flatMap(rates), ...samples])];
    const publisherOnly = row.verification_status === 'search_excerpt' &&
      namesPublisherOnly(text, title, originalTitle, row.source_publisher);
    const namedOrganizations = quotes.flatMap(quote => {
      const start = text.indexOf(quote);
      const prefix = text.slice(Math.max(0, start - 64), start);
      if (start === text.lastIndexOf(quote) &&
          /内部(?:研究|调查|报告|统计|数据)(?:显示|发现|表明|指出)[，,:：][ \t]*$/u.test(prefix)) {
        const clause = prefix.split(/[。！？；;，,\n]/u).filter(Boolean).at(-1);
        return internalStudyCredits((clause ?? '').trim() + '，' + quote);
      }
      return internalStudyCredits(quote);
    });
    return figures.length ? [{ evidence_id: row.evidence_id, title, originalTitle, figures, groupRates,
      ...(namedOrganizations.length ? { namedOrganizations } : {}),
      ...(publisherOnly ? { publisherOnly: true as const } : {}) }] : [];
  });
  // A number repeated by different sources cannot identify one of them.
  return selected.map(source => ({ ...source, figures: source.figures.filter(n =>
    !selected.some(other => other.evidence_id !== source.evidence_id && other.figures.includes(n))) }));
}

type StudyIssue = { kind: 'credit' | 'population' | 'venue'; evidence_id: string; title: string; quote: string; namedElsewhere?: boolean };
const creditedStudy = /《[^》\n]{2,180}》|\p{L}{2,24}(?:大学(?!生)|学院|研究所|研究院|研究中心|医院|实验室|学会|教授)|(?:19|20)\d{2}\s*年[，, ]*[\p{L}·]{2,18}\s*(?:等人|及其同事|与同事|团队)|[\p{L}·]{2,18}\s*(?:等人|及其同事|与同事|团队).{0,12}(?:19|20)\d{2}/u;
export function hasStudyCredit(text: string) {
  return creditedStudy.test(text
    .replace(/(\p{Script=Latin})[ \t]+(?=大学|学院|研究所|研究院|研究中心|医院|实验室|学会|教授)/gu, '$1')
    .replace(/(?:[一某这那几多两][所家个位]?|多所|当地|某某)(?:大学|学院|医院|研究所|实验室|教授)/gu, ' ')
    .replace(/(?:研究|科研|课题|调查|实验|这支|该|某个?)团队/gu, ' '));
}
export function studyAttributionIssues(body: string, sources: readonly StudySource[]): StudyIssue[] {
  if (!sources.length || !/\d/u.test(body)) return [];
  const { prose, voice } = articleText(body);
  const lines = prose.split('\n');
  const owner = new Map(sources.flatMap(s => s.figures.map(n => [n, s.evidence_id] as const)));
  function passage(text: string, original: string) {
    const figures = [...rates(text), ...sampleSizes(text)].filter(n => owner.has(n));
    return { text, original, figures, ids: new Set(figures.map(n => owner.get(n))) };
  }
  // Keep a multi-sentence account together unless a writer has put two
  // different studies side by side. Each then needs its own attribution.
  const passages = voice.split('\n').flatMap((text, i) => {
    const line = passage(text, lines[i]!);
    if (line.ids.size < 2) return [line];
    return [...text.matchAll(/[^。！？!?；;]+[。！？!?；;]?/gu)].map(m =>
      passage(m[0], lines[i]!.slice(m.index, m.index + m[0].length)));
  });
  const issues: StudyIssue[] = [];
  // An older draft may have introduced the source too late. Losing that last
  // identifier during a paragraph edit is still a new regression.
  const names = [...prose.matchAll(/《([^》\n]{4,180})》/gu)].map(m => m[1]!);
  for (const { evidence_id, title, originalTitle, figures, groupRates, publisherOnly, namedOrganizations } of sources) {
    const introduced = new Set<string>();
    for (const [i, current] of passages.entries()) {
      if (!current.ids.has(evidence_id)) continue;
      const paragraph = current.text;
      const matches = figures.filter(n => current.figures.includes(n));
      if (!matches.length) continue;
      const pair = matches.filter(n => groupRates.includes(n)).length >= 2;
      const quote = current.original.trim().slice(0, 220);
      if (publisherOnly && /研究|论文|问卷|调查|实验/u.test(paragraph) &&
          /(?:发[表布]|刊[发登载]|登载)\s*[于在]\s*《[^》\n]{2,100}》/u.test(current.original)) {
        issues.push({ kind: 'venue', evidence_id, title, quote });
      }
      if (pair && /一[名位][^，。！？]{1,20}[，。]|一个.{1,22}(?:他|她|自己)|(?:他|她)的.{0,10}率/u.test(paragraph) &&
          !/一组|一批|[多几两]位|受访者|参与者|人群|样本|团队|研究人员|研究员|[他她]们|\d+\s*[名人例]/u.test(paragraph)) {
        issues.push({ kind: 'population', evidence_id, title, quote });
      }
      if (matches.every(n => introduced.has(n)) || !pair && !/研究|综述|实验|试验|问卷|样本|参与者|受访者/u.test(paragraph)) continue;
      // “该文还转述了…” may refer to a second study in the same review.
      // A different intervening source breaks that link even if it is adjacent.
      const relay = /(?:该文|这篇文章|同一篇文章)(?:还|也|又)?(?:转述|提到|援引|引用|介绍|记录)/u.test(paragraph);
      const previous = relay && passages.slice(0, i).findLast(p => p.ids.size || hasStudyCredit(p.original));
      const refersBack = relay
        ? previous && (!previous.ids.size || previous.ids.has(evidence_id)) &&
          [title, originalTitle].some(name => name && previous.original.includes('《' + name + '》'))
        : introduced.size > 0 && /(?:这|该|同一|上述|前述)[项份篇本]?[\p{Script=Han}]{0,8}?(?:综述|论文|研究|调查|实验|问卷)/u.test(paragraph);
      matches.forEach(n => introduced.add(n));
      const prior = passages[i - 1];
      const linked = !relay && prior && prior.text.trim() && (!prior.ids.size || prior.ids.has(evidence_id)) &&
        /研究|综述|调查|实验|问卷|论文/u.test(prior.original) && hasStudyCredit(prior.original);
      const companyCredit = namedOrganizations && internalStudyCredits(paragraph).some(name => namedOrganizations.includes(name));
      if (!refersBack && !companyCredit && !hasStudyCredit(current.original) && !linked && !current.original.includes(title)) {
        const namedElsewhere = names.some(name => title.includes(name) || originalTitle?.includes(name));
        issues.push({ kind: 'credit', evidence_id, title, quote, namedElsewhere });
      }
    }
  }
  return issues;
}

export function assertStudyOutline(opening: string, sources: readonly StudySource[]) {
  const issue = studyAttributionIssues(opening, sources).find(i => i.kind === 'population');
  if (issue) throw new Error('narrativePlan.openingSituation：' + issue.evidence_id +
    ' 比较的是群体数据。按实际样本和条件写，不要编成一个人的经历、时长或个人成绩。');
}

const studyReference = /(?:同一篇|上述|前述)[\p{Script=Han}]{0,8}?(综述|研究)/u;
export function orphanedStudyReferences(body: string, parsed?: ReturnType<typeof articleText>) {
  if (!studyReference.test(body)) return [];
  const { prose, voice } = parsed ?? articleText(body);
  let review = false;
  let study = false;
  const orphans: string[] = [];
  for (const match of voice.matchAll(/[^。！？!?\n]+/gu)) {
    const sentence = match[0];
    if (!sentence.trim()) continue;
    const reference = studyReference.exec(sentence);
    const original = prose.slice(match.index, match.index + (reference?.index ?? sentence.length));
    review ||= /《[^》\n]*(?:综述|\breview\b)[^》\n]*》/iu.test(original);
    study ||= review;
    if (reference && !(reference[1] === '综述' ? review : study)) orphans.push(reference[0]);
    review ||= /综述/u.test(sentence);
    study ||= review || /研究|实验|试验|问卷|调查|论文/u.test(sentence);
  }
  return orphans;
}

// A lead for the editor, not a requirement to add a story. The surrounding
// text may already say what changed, or the author may be asking a question.
export function exampleCues(body: string): string[] {
  if (!/比如|举个例子|举例来说|例如|假如|譬如/u.test(body)) return [];
  const { voice, prose } = articleText(body);
  const cues: string[] = [];
  for (const p of voice.matchAll(/[^\n]+/gu)) {
    const example = /(?:比如|举个例子|举例来说|例如|假如|譬如)[，,：:\s]*/u.exec(p[0]);
    if (!example) continue;
    const start = p.index + example.index;
    cues.push(prose.slice(start, Math.min(p.index + p[0].length, start + 100)).trim());
    if (cues.length === 2) break;
  }
  return cues;
}

// This is a reading cue, not a verdict. Help with a different action at
// the same time ("上课时，同事替我接电话") is perfectly possible.
export function simultaneousActionCues(body: string): string[] {
  if (!/(?:替|代劳|接管|接手)/u.test(body)) return [];
  const { voice, prose } = articleText(body);
  const cues: string[] = [];
  for (const sentence of voice.matchAll(/[^。！？!?\n]+[。！？!?]?/gu)) {
    if (!/^[^，,；;]{2,24}(?:时|的时候|的过程中)[，,][^，,；;]{0,20}(?:代替|替[他她你我人]|代劳|接管|接手)/u.test(sentence[0])) continue;
    cues.push(prose.slice(sentence.index, sentence.index + Math.min(sentence[0].length, 120)).trim());
    if (cues.length >= 3) break;
  }
  return cues;
}

// An interview's "I" belongs to the speaker. Only look for shared
// phrases outside credited dialogue, titles and block quotes.
export function borrowedVoiceCues(body: string, originals: readonly string[]) {
  const compact = (s: string) => s.replace(/[^\p{L}\p{N}]/gu, '');
  const speakers = originals.filter(s => /我(?!们)/u.test(s)).map(text => ({ text, key: compact(text) }));
  if (!speakers.length) return [];
  const { voice } = articleText(body);
  const matches = [];
  for (const line of voice.split(/[。！？\n]/u)) {
    if (!/我(?!们)/u.test(line)) continue;
    const fragments = [...compact(line).matchAll(/(?=(\p{Script=Han}{8}))/gu)].map(hit => hit[1]!);
    const source = speakers.find(s => fragments.some(f => s.key.includes(f)));
    if (source) matches.push({ wording: line.trim().slice(0, 180), original: source.text.slice(0, 260) });
    if (matches.length === 2) break;
  }
  return matches;
}

// Flag possible invented dialogue for comparison, never remove a quote by
// string match. A translation or a hypothetical exchange can still be valid.
export function untracedSpeechCues(body: string, originals: readonly string[]) {
  const compact = (s: string) => s.normalize('NFKC').replace(/[^\p{L}\p{N}]/gu, '');
  const evidence = originals.map(compact).filter(Boolean);
  if (!evidence.length) return [];
  const { prose } = articleText(body);
  const cues = new Set<string>();
  for (const hit of prose.matchAll(/[“「"]([^“”「」"\n]{6,100})[”」"]/gu)) {
    const line = compact(hit[1]!);
    if (line.length < 6 || evidence.some(text => text.includes(line))) continue;
    const start = hit.index!;
    const before = prose.slice(Math.max(0, start - 48), start).split(/[。！？\n]/u).at(-1)!;
    const after = prose.slice(start + hit[0].length, start + hit[0].length + 22);
    if (/(?:假如|假设|假想|比如|打个比方|不妨|想象|可能会|也许会|可以这样|如果是你)/u.test(before)) continue;
    if (/(?:说|问|喊|答|回忆|嘱咐|叮嘱|念叨|告诉)(?:了句|了一句|他|她|记者|道)?[：，,:]?\s*$/u.test(before) ||
        /把\s*$/u.test(before) && /^(?:这句话|这句)?(?:反复|又)?(?:说|问|念|喊)/u.test(after) ||
        /^[，,。]?(?:她|他|对方)(?:又|当时)?(?:说|问|回答|回忆|叮嘱|嘱咐)/u.test(after)) cues.add(hit[0]);
    if (cues.size === 3) break;
  }
  return [...cues];
}

// Reading aids for the editor, never findings. Only the surrounding story can
// establish whether a thought was reported or the narrator supplied it.
export function narrativeVoiceCues(body: string): string[] {
  const { prose, voice } = articleText(body);
  const cues: string[] = [];
  for (const sentence of voice.matchAll(/[^。！？!?\n]+[。！？!?]?/gu)) {
    const text = sentence[0];
    const thought = /(?:[他她]们?|大家|众人)(?:心里|当时|那时|也|还|早|就|都|一定|大概|肯定|想必|应该|已经|也许|或许|多半|可能|最|先|始终|仍然|只|会|曾){0,4}(?:(?:终于|这才|随即|立刻)?(?:听懂了|看懂了|理解了|明白了|意识到|领会了|领悟了)|想过|想起|想的|想要|想着|心想|以为|觉得|盼着|指望|惦记|等的|最怕|记得|忘不了)|(?:也许|或许|想必|多半|大概|恐怕|应该)(?:仍|还|正|在){0,3}(?:等着|盼|希望|担心|期待|相信)|(?:心里|内心)(?:一定|肯定|想必|最|大概)/u.exec(text);
    if (!thought || /(?:告诉|提起|回忆|说过|说[，,:：]|写道|谈到|据.{1,10}介绍|如果|假如|设想)/u.test(text.slice(0, thought.index))) continue;
    const start = Math.max(0, thought.index - 18);
    cues.push(prose.slice(sentence.index + start, sentence.index + Math.min(text.length, start + 96)).trim());
  }
  return [...new Set(cues)].slice(-3);
}

const forecast = /计划|拟于|拟将|预计|预定|目标|将有|筹划|预告|有望|力争|准备|拟办|打算/u;
const quantities = (text: string) => text.match(/\d+(?:\.\d+)?[ \t]*[万亿]?[多余]?[ \t]*(?:场|家|人|座|项|所|辆|套|次|户|个|站)/gu)?.map(n => n.replace(/[\s多余]/gu, ''));

function headlinePlanConflict(heading: string, text: string) {
  if (forecast.test(heading) || /[?？]/u.test(heading)) return;
  const counts = quantities(heading);
  if (!counts) return;
  const clauses = text.split(/[。！？；\n]/u).filter(s => s.length <= 180);
  for (const count of counts) {
    const related = clauses.filter(s => quantities(s)?.includes(count));
    if (related.some(s => /实际|最终|已(?:经)?(?:有|举行|开设|举办|完成|到场)|如期(?:举行|开幕)|到场人数为/u.test(s))) continue;
    const plan = related.find(s => forecast.test(s));
    if (plan) return plan;
  }
}

const optionWords = new Intl.Segmenter('zh', { granularity: 'word' });

// A question can presuppose two completed actions in its opening clause.
// Only flag a pair when the supporting text actually sets those actions
// on opposite sides of an alternative. Do not infer either outcome here.
export function completedOptions(heading: string, text: string) {
  const premise = heading.split(/[，,：:。！？!?]/u)[0]!.trim();
  if (/没|未|不|否|或|若|如果|假设|假如|能否|可能|打算|准备|即将|[“”「」]/u.test(premise)) return;
  const pair = premise.match(/^(\p{Script=Han}+)过(?:[^过、]*、)?(\p{Script=Han}+)过[^过、]*$/u);
  if (!pair || pair[1] === pair[2]) return;
  // A location or subject may come before the first verb. Preserve the
  // entire premise as the edit anchor, even if there is no list punctuation.
  const verb = [...optionWords.segment(pair[1]!)].at(-1)?.segment;
  if (verb === pair[2]) return;
  const clauses = text.split(/[，,。；;！？!?\n]/u);
  if (clauses.some(s => s.includes(premise))) return;
  for (const clause of clauses) {
    const options = clause.split(/或(?:者)?(?!许)/u);
    if (options.length !== 2) continue;
    if ((options[0]!.includes(pair[1]!) || (verb && options[0]!.includes(verb))) &&
        options[1]!.trimStart().startsWith(pair[2]!)) return { premise, clause };
  }
}

type EventOutline = {
  analysisSections?: readonly { heading: string; readerGain: string }[] | undefined;
  openingSituation?: string | undefined;
  demonstration?: { framing: string; detail: string } | null | undefined;
  ending: { focus: string };
};

export function assertEventOutline(plan: EventOutline, inputs: readonly string[] = [], bookmarks: readonly string[] = []) {
  // Binding the selected question and valid bookmarks cannot establish that
  // the model's opening and documented example belong to the same story.
  const example = plan.demonstration;
  if (inputs.length && example?.framing === 'documented' && plan.openingSituation) {
    const plain = (s: string) => s.normalize('NFKC').replace(/[\s\p{P}]/gu, '');
    const opening = plain(plan.openingSituation);
    const labels = [...example.detail.matchAll(/[“「《"]([^”」》"\n]+)[”」》"]/gu)].map(m => plain(m[1]!));
    const source = inputs.join('\n');
    const days = new Set(mentionedDays(source));
    if (mentionedDays(example.detail).some(day => !days.has(day)) &&
        labels.some(label => label && opening.includes(label) && !inputs.some(line => plain(line).includes(label)))) {
      throw new Error('narrativePlan.openingSituation 与 demonstration.detail 共同使用了本题原文里没有的名称，例子还有无法定位的日期。请按 directionToAssess 和已选原文重新核对 readerPayoff、主问题、开头、各节和结尾。保留有效书签，不把另一件事写成已记录的现场。');
    }
  }
  const issues = (plan.analysisSections ?? []).flatMap(({ heading, readerGain }, i) => {
    const field = 'narrativePlan.analysisSections[' + i + ']';
    // The paraphrase may have already dropped the source's alternative.
    const choice = completedOptions(heading, [readerGain, ...bookmarks].join('\n'));
    if (choice) return [field + '.heading「' + heading + '」把“' + choice.clause + '”的备选项并列成已经发生的事。保留选择关系，或只写共同事实。同步核对 readerPayoff 与书签解读，不改原引文。'];
    const conflict = headlinePlanConflict(heading, readerGain);
    if (conflict) return [field + '.heading「' + heading + '」把“' + conflict + '”里的计划数当作实绩。改用已发生的动作或明确写计划。'];
    return readerGain.match(sourceInventory) ? [field + '.readerGain 要写读者多知道了什么，省去取材和核查说明。'] : [];
  });
  if (plan.ending.focus.match(sourceInventory)) issues.push('narrativePlan.ending.focus 用有出处的具体细节收住，不以材料缺口作结。');
  if (issues.length) throw new Error(issues.join('\n') + '\n保留其余提纲和原有书签，只修以上位置。');
}

// A headline can drop the qualifier the paragraph still contains. Keep both
// snippets together for the editor; later reporting may verify the count.
export function headlinePlanCues(body: string) {
  const cues: { heading: string; sentence: string }[] = [];
  for (const section of body.split(/(?=^#{2,6}[ \t])/gmu)) {
    const [heading, ...lines] = section.split(/\r?\n/u);
    if (!heading || !/^#{2,6}[ \t]/u.test(heading)) continue;
    const sentence = headlinePlanConflict(heading, lines.join('\n'));
    if (sentence) cues.push({ heading, sentence });
    if (cues.length === 3) break;
  }
  return cues;
}

// The editor reads the heading together with the actual alternatives in
// the same section. A different paragraph may document both outcomes.
export function headingOptionCues(body: string) {
  return body.split(/(?=^#{2,6}[ \t])/gmu).flatMap(section => {
    const [heading, ...lines] = section.split(/\r?\n/u);
    if (!heading || !/^#{2,6}[ \t]/u.test(heading)) return [];
    const candidate = completedOptions(heading.replace(/^#+\s+/u, ''), lines.join('\n'));
    return candidate ? [{ heading, alternative: candidate.clause }] : [];
  });
}

// Negative claims also need evidence. Pass them to the publication editor
// alongside the dated reporting, without declaring them incorrect.
export function unconfirmedStatusCues(body: string) {
  return [...new Set(body.split(/(?<=[。！？；])|\n/u).map(s => s.trim()).filter(s =>
    s.length >= 6 && s.length <= 180 && !/[?？]|^(?:如果|假如|即使|若)/u.test(s) &&
    /(?:尚未|未曾|还没(?:有)?|仍未)(?:正式)?(?:提交|通过|落实|实施|生效|发生|启动|公布|立案|送达|获批|落地|采纳|成为(?:现实|结果))|(?:仍|还)(?:然|只)?(?:是|停留?在)(?:一项|一份|一个|个)?(?:提议|倡议|计划|设想)(?:上|阶段)?/u.test(s.replace(/[“「][^”」]*(?:[”」]|$)/gu, ''))
  ))].slice(0, 3);
}

// The first sentence can be accurate while its retelling treats a plan as
// accomplished. Ask for a comparison, never infer success or failure here.
export function eventProgressCues(body: string) {
  const pairs: { earlier: string; later: string }[] = [];
  const targets = [
    [/交给|送给|转交|送往|寄给|发放|送到/u, /送到|交到|送达|收到|拿到|到账|发到了|领到了/u],
    [/举行|召开|举办|开办|组织|启动/u, /举行了|召开了|举办了|到场|如期举行|已经启动/u],
    [/修订|修改|立法|设立|出台|建成|开通/u, /生效|落地|实施了|已(?:经)?(?:通过|完成|建成|开通)/u],
  ] as const;
  for (const section of body.split(/^#{1,6}\s+.*$/gmu)) {
    const sentences = section.match(/[^。！？\r\n]+[。！？]?/gu)?.map(s => s.trim()) ?? [];
    for (const [index, earlier] of sentences.entries()) {
      if (!/(?:计划|准备|打算|预定|拟于|希望|将于|提议|拟将)/u.test(earlier) || earlier.length > 150) continue;
      const later = sentences.slice(index + 1, index + 3).find(text => text.length <= 160 &&
        !/(?:[？“”「」]|如果|假如|能否|尚未|并未|还没|没有|是否|计划|准备|等待|希望|有望|争取|才能|将会|预计)/u.test(text) &&
        targets.some(([plan, result]) => plan.test(earlier) && result.test(text)));
      if (later) pairs.push({ earlier, later });
      if (pairs.length >= 3) return pairs;
    }
  }
  return pairs;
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
const pairedContrast = /不在[^，,；;]{1,48}[，,；;]\s*(?:而|只)?在|是两(?:回事|件事)|不是(?:非此即彼|分界线)|既不.{1,40}也不|来自.{1,32}不来自|不只是.{1,48}而是|[，,]不只是\s*[。！？]|问题不是.{1,50}(?=。)/u;
export function repeatedContrastExamples(body: string) {
  const { prose, voice } = articleText(body, true);
  const examples: string[] = [];
  const sentences = [...voice.matchAll(/[^。！？!?\n]+[。！？!?]?/gu)];
  for (let i = 0; i < sentences.length; i++) {
    const match = sentences[i]!;
    const next = sentences[i + 1];
    const end = match.index + match[0].length;
    const splitPair = next?.index === end && /(?<!是)不是[^。！？!?]{1,48}。$/u.test(match[0]) &&
      /^\s*(?:而|其實|其实|只)?是[^。！？!?]/u.test(next[0]);
    if (!splitPair && !contrastForm.test(match[0]) && !pairedContrast.test(match[0])) continue;
    examples.push(prose.slice(match.index, splitPair ? end + next[0].length : end).trim());
    if (splitPair) i++;
  }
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

// These constructions can be useful distinctions. Only ask the language
// editor to test the sentence in context. Never count them against the budget.
function possibleRedundantStance(sentence: string, previous: string, voice: string, end: number) {
  // Flag both halves of a disclaimer, including a second sentence that
  // speculates about wrongdoing merely to deny it. Never strip it here.
  if (/^(?:但|不过|然而)?(?:这(?:种|些)?|上述)?(?:风险|隐患|可能性|推测|线索|迹象)(?:并)?(?:不等于|并非|不是|不能当成)(?:本案|本次|这次|已经|已|调查|最终|查实|事实)/u.test(sentence) ||
      (!editorialQualification(sentence) &&
        /^(?:但|也)?不能(?:据此|由此|就此)(?:说|断言|认定|断定|推断)[^。！？\n]*[，,；;]也不能/u.test(sentence))) return true;
  const alternatives = /(?:可能|或许|也许|或者).*(?:可能|或许|也许|或者)/u;
  if (/^(?:仅凭|单凭|只看|光看|只凭|据此)/u.test(sentence) && /不能|无法|没法|难以/u.test(sentence) &&
      alternatives.test(previous) && /^[^。！？!?\n]*(?:要|得|须|先|看|查|分辨|区分)/u.test(voice.slice(end))) return true;
  // A narrator rebuts an extreme charge before pivoting to an actual effect.
  if (/本身(?:并非|并?不是|不等于|不能说明)[^，；。]*(?:理由|依据|证据|过错|违法|失职|失败|错误)[，；](?:可|但|却)/u.test(sentence)) return true;
  return /^(?:这些|上述|这组|这番|这串|这样|如此)/u.test(sentence) &&
    /(?:不预设|不替|无意|不打算|不是替|不为)/u.test(sentence) &&
    /(?:结论|定性|担责|认错|定责|归因|下判断|辩护|开脱)/u.test(sentence);
}

function collectProseFindings(body: string, blocking: boolean, wholeArticle = body): ProseFinding[] {
  const { prose, voice } = articleText(body);
  const tail = Array.from(prose.slice(-2 * endingCharacters)).slice(-endingCharacters).join('');
  const tailStart = prose.length - tail.length;
  const sources = wholeArticle === body ? orphanedStudyReferences(body, { prose, voice }) :
    orphanedStudyReferences(wholeArticle).filter(reference => voice.includes(reference));
  const research: string[] = [];
  const padded: string[] = [];
  const stance: string[] = [];
  const asides: string[] = [];
  const caveats: string[] = [];
  const endings: string[] = [];
  let caveatHits = 0;
  let previous = '';
  for (const match of voice.matchAll(/[^。！？!?\n]+[。！？!?]?/gu)) {
    const sentence = match[0];
    const start = match.index;
    const original = prose.slice(start, start + sentence.length).trim();
    if (!blocking && possibleRedundantStance(sentence, previous, voice, start + sentence.length)) stance.push(original);
    for (const pattern of [sourceInventory, draftSourceNote, sourceForm, relayedStudy, researchNote, researchAccessForm, searchPlatformAsVenue, editorialDirection]) {
      for (const form of sentence.matchAll(pattern)) sources.push(prose.slice(start + form.index, start + form.index + form[0].length));
    }
    const scopePair = !blocking && scopeRestatement.exec(voice.slice(start, start + 160));
    if (scopePair) padded.push(prose.slice(start, start + scopePair[0].length));
    else if (!blocking && (paddedQualification.test(sentence) || detachedScope.test(sentence.trim()) ||
        editorialQualification(sentence.trim()))) padded.push(original);
    else if (researchWording.test(sentence)) research.push(original);
    if (sourcingAside.test(sentence) || start + sentence.length > tailStart &&
        /(?:是否|如何|哪些|能否).{0,80}(?:还|仍|都)?(?:需要|要|得|有待)(?:等|等待|靠)?后续(?:事实|消息|报道|进展)(?:来回答|来证实|确认)?[。！]?\s*$/u.test(sentence)) asides.push(original);
    // A reported study's own market conditions belong with the finding.
    const reported = /(?:作者|论文|调查|报告|研究).{0,16}(?:结论|指出|发现|显示|估计|记录)/u.test(sentence);
    // A high count of commercial conditions alone is not a reason to reject a
    // manuscript. Only count standalone qualifications in the final check.
    const advisory = blocking ? 0 : [...sentence.matchAll(explicitCaveat)].length +
      (reported ? 0 : [...sentence.matchAll(marketCaveat)].length);
    // 'voice' blanks quoted spans without changing offsets. Only inspect a
    // narrator's own sentence, including the quoted conditional it mentions.
    const aside = /^\p{Script=Han}/u.test(sentence) && writingAside.test(original);
    if (aside) sources.push(original);
    const hits = advisory || Number(aside || pendingVerdict.test(sentence) || studyDisclaimer(sentence) || reportingDisclaimer(sentence));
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
  if (blocking) {
    if (caveatHits > caveatBudget) add('caveat_budget', caveats, caveatHits);
    return findings;
  }
  add('research_wording', research);
  add('padded_qualification', padded);
  add('stance_check', stance);
  add('sourcing_aside', asides);
  if (caveatHits > caveatBudget) add('caveat_budget', caveats, caveatHits);
  else if (caveats.length === 2 && (caveats[0] === caveats[1] || caveats.every(text => pendingVerdict.test(text)))) add('repeated_caveat', caveats);
  add('ending_causes', endings);
  return findings;
}

export function articleProseFindings(body: string, wholeArticle = body): ProseFinding[] {
  return collectProseFindings(body, false, wholeArticle);
}

export function articleSourceFormFindings(body: string): ProseFinding[] {
  return collectProseFindings(body, true);
}
