/** Direction suggestions become author choices only when the author selects one. */
export interface IdeationReaction {
  readonly direction: string;
  readonly stance: 'interested' | 'rejected';
  readonly reason: string;
}
export interface ConversationIdeation {
  readonly directions: readonly string[];
  readonly reactions: readonly (IdeationReaction & { readonly sourceMaterialId: string })[];
}
export interface IdeationInput {
  readonly directions: readonly string[];
  readonly reactions: readonly IdeationReaction[];
}

export const IDEATION_TOOL_SCHEMA = {
  type: 'object', properties: {
    directions: { type: 'array', maxItems: 5, uniqueItems: true, items: { type: 'string', minLength: 1, maxLength: 160 },
      description: '本轮给作者选的方向，默认3项，可按需要给4–5项。每项用一两句写出可以独立成文的切口，保存公开回复中对应项的原文，不带序号。没有新方向用空数组，保留上一轮。' },
    reactions: { type: 'array', maxItems: 3, items: {
      type: 'object', properties: {
        direction: { type: 'string', minLength: 1, maxLength: 160 },
        stance: { type: 'string', enum: ['interested', 'rejected'] },
        reason: { type: 'string', maxLength: 160 },
      }, required: ['direction', 'stance', 'reason'], additionalProperties: false,
    }, description: '仅记录本轮作者明确表达的兴趣或否定；没有则空数组。来源由程序绑定，不把你的推荐写成作者选择。' },
  }, required: ['directions', 'reactions'], additionalProperties: false,
} as const;

export const INTAKE_IDEATION_GUIDANCE = [
  '启发式对话。作者在找选题时，默认直接摆出最值得写的三个方向，每个一两句。作者想多看时可以给四到五个。有链接或材料，先读再挑：哪一个动作、一句话或一处变化让你想停下来多问一句？沿着它往下想，读者会看见什么原先容易忽略的事？把那个细节留在切口里，省去原文梗概。只有主题时，可以从一次选择、一个小习惯或一种说不清的感受起笔。设想让读者看得出是假设，别给当事人编经历、时间或动机。',
  '动笔列选项前，自己试答每一个。预想的回答相同，哪怕换了人物和场景也只留最有意思的一条。再试着换掉题目里的关键事物：如果换成另一个热门话题整句话还通，回到眼前材料或处境，再挖具体一点。已有主题就留在题内。还没核实的比较，写成值得追问的难处，别预先断言谁最多、一定会怎样。允许有的方向尖锐，有的好笑、细微或让人好奇，不必条条造矛盾。把取舍留在心里。',
  '列完用一句话推荐最想写的一条，说清哪个细节值得追、追下去能多懂什么。尤其留意作者自己注意到、别人一带而过的地方。写给公众时，想想哪两个人会因为这件事想聊两句，他们在意的差别在哪。别用“容易共鸣、贴近普通人”代替推荐理由。要追问就留一个具体、容易回答的问题。作者仍说不知道，就挑两个具体情境放在同一个自然问句里作对照，不另建两项编号列表。作者还只有模糊感受时，给他一个能点头或反驳的观察。',
  '用户否定方向时接住理由，不要换个说法重复被否定的建议。不愿提供亲历也可以走观察、概念辨析或公开材料路线。作者问“你推荐哪个”就选一条说明理由；推荐不等于确认方案或授权开始写作。作者已经明确想写什么，就沿他的方向往下谈。',
].join('\n');

export const INTAKE_IDEATION_CONTRACT = [
  '普通启发默认不启动搜索，不自动委派选题专家或研究，不遍历其他项目；只有作者明确要求热点或系统策划、且当前确有相应工具与授权时才使用。没有联网结果就不声称找到热点，不输出虚构热度。',
  '给出新选项时，公开回复用“1. ”起的连续编号，每项一行，完整列表只展示一次。保存同一条 reply，并把每项原文依次放入 ideation.directions，去掉编号。作者可按编号或原话选定。只引用本轮提交或本对话已展示的方向。ideation 中的建议和反应不是作者的授权；没有新方向就保留上一轮，普通澄清可省略 ideation。',
].join('\n');

export const SCOPED_IDEATION_GUIDANCE = '作者只是卡在某段落、开头或结尾时，围绕当前正文与本轮问题给一两个具体选择，不重开选题、不要求重填需求；普通启发不自动委派或研究，不因讨论就改稿。沿用已确认方向，用户明确要换题时才讨论更换。';

export function refersToDirectionOptions(text: string): boolean {
  return /(?:列表|上面|前面|刚才|上文)[^。！？\r\n]{0,10}第\s*[一二三四五1-5]\s*[个项条种]/u.test(text) ||
    /(?:第\s*[一二三四五1-5]|(?:这|那|上述|上面|前面|刚才)的?\s*[几两二三四五2-5])\s*[个条种项]\s*(?:切口|方向|角度|写法|选项)/u.test(text) ||
    /[几两二三四五2-5]\s*[个条种项]\s*(?:切口|方向|角度|写法|选项)\s*(?:里|中|当中|之中)/u.test(text) ||
    /(?:推荐|建议|可以选)\s*(?:先\s*)?(?:选\s*)?第\s*[一二三四五1-5]\s*[个条种项](?=$|[\s，。！？、"'“”‘’（）(：:]|作为|做主线)/u.test(text) ||
    /(?:回(?:复)?|说|报|发|选)\s*(?:一个|一下|对应的|选项的)?\s*编号/u.test(text);
}

export function formatDirectionOptions(directions: readonly string[]): string {
  return directions.map((direction, index) => `${index + 1}. ${direction}`).join('\n');
}

export function selectedDirection(input: string, directions: readonly string[]): string | undefined {
  const text = input.trim().replace(/[。！!]+$/u, '');
  const exact = directions.find(direction => direction.replace(/[。！!]+$/u, '') === text);
  if (exact) return exact;
  const ordinal = /^(?:我选|选|用|就选|就用)?\s*(?:第\s*)?([1-5一二三四五])\s*(?:个|项|条)?\s*(?:吧|就好)?$/u.exec(text);
  if (!ordinal) return undefined;
  const index = '一二三四五'.includes(ordinal[1]!) ? '一二三四五'.indexOf(ordinal[1]!) : Number(ordinal[1]) - 1;
  return directions[index];
}

export function isDirectionAcknowledgment(input: string): boolean {
  return /^(?:继续|继续吧|认可|可以|好的|好|都可以|都行|ok)[。！!；;\s]*$/iu.test(input.trim());
}

export function mergeConversationIdeation(
  previous: ConversationIdeation | null | undefined,
  input: IdeationInput | undefined,
  sourceMaterialId: string,
): ConversationIdeation | null {
  if (!input) return previous ?? null;
  const directions = [...new Set(input.directions.map(value => value.trim()).filter(Boolean))];
  const reactions = [...previous?.reactions ?? []];
  for (const item of input.reactions) {
    const direction = item.direction.trim();
    if (!direction) continue;
    const index = reactions.findIndex(old => old.direction === direction);
    if (index !== -1) reactions.splice(index, 1);
    reactions.push({ direction, stance: item.stance, reason: item.reason.trim(), sourceMaterialId });
  }
  return { directions: directions.length ? directions : previous?.directions ?? [], reactions: reactions.slice(-6) };
}

/** Missing/invalid optional notes must not make a legacy project unreadable. */
export function readConversationIdeation(value: unknown, sourceIds: ReadonlySet<string>): ConversationIdeation | null {
  if (!value || typeof value !== 'object') return null;
  const { directions, reactions } = value as Partial<ConversationIdeation>;
  const short = (text: unknown): text is string => typeof text === 'string' && text.trim().length > 0 && text.length <= 160;
  if (!Array.isArray(directions) || directions.length > 5 || !directions.every(short) ||
      !Array.isArray(reactions) || reactions.length > 6 || !reactions.every(item => item && short(item.direction) &&
        ['interested', 'rejected'].includes(item.stance) && typeof item.reason === 'string' && item.reason.length <= 160 &&
        sourceIds.has(item.sourceMaterialId))) return null;
  return { directions, reactions };
}
