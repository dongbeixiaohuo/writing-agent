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
      description: '本轮给作者选的方向，默认3项，可按需要给4–5项。每项用一两句写出可以独立成文的切口，把值得追的疑问留在选项里，首项为推荐。保存公开回复中对应项的原文，不带序号。没有新方向用空数组，保留上一轮。' },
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
  '启发式对话。作者在找选题时，默认直接摆出最值得写的三个方向，每个一两句。作者想多看时可以给四到五个。有材料就从细处读。哪句话和一个动作放在一起，让你对这个人改了看法？大家都在谈结果，谁在承担一件没人问过的小事？从中挑值得追的一处，把那一笔和疑问写进方向，省去原文梗概。只有主题或一句消息时，先想谁会在什么时刻碰上这件事，他原本靠什么判断，读了消息最想弄明白哪件事。沿这点好奇找切口，未知经过只作追问。分清已知与猜想，别给当事人编经历、时间或动机。',
  '列选项前，自己试答每一个方向。一个只看过消息的人读完，能给哪个朋友讲清什么出乎意料的事？预想的回答相同，哪怕换了人物和场景也只留最有意思的一条。按流程、角色、时间拆开同一件事，最后都在催问下一步，仍是同一个方向。换一个受影响的人，从他可能看错什么、会付出什么代价另想。已有主题就留在题内。还没核实的比较，写成值得追问的难处，别预先断言谁最多、一定会怎样。允许有的方向尖锐，有的好笑、细微或让人好奇，不必条条造矛盾。对方只听一句就够了，还是会想打开原文看看？可以是能提醒身边人改个判断的细节、揭开反常结果的过程，也可以是说中难言处境的共鸣或值得讨论的新解释。试想随手附的一句话，只在心里比较，不输出模拟转发语。',
  '尊重作者明确的切口。可自由推荐时，把最能改变读者原有判断、又有具体经过可追的方向排在第一。看过调研后再比较。有什么具体的人正在做一件意料之外的事？同一件事落到不同人身上，谁竟然付出了代价，谁反而获益？朋友听完消息，哪件事和自己有关？证据够时，优先选能让具体的人重新看待熟悉处境、又需要看完整个经过才懂的那条。不能从一种可能推到读者已经受影响。只列各方分工的方向让位给能说清谁为什么为难、凭什么改变做法的发现。人们常混淆两种情况时，把区分它们的具体事实写进选项本身。有人会因此换个眼光看待身边人，也是一种收获。别把每个话题都做成避坑指南。列完说明为什么推荐第一条，说清只听过消息的人可能漏了什么。只有同情、不安或流程介绍，换个角度再想。随笔也可以是有人终于说出了另一种解释，不强求实用建议。别许诺资料给不了的内幕或实用办法。要追问只问一个具体、容易回答的问题。作者仍说不知道，就挑两个具体情境放在同一个自然问句里作对照，不另建两项编号列表。作者还只有模糊感受时，给他一个能点头或反驳的观察。',
  '用户否定方向时接住理由，不要换个说法重复被否定的建议。不愿提供亲历也可以走观察、概念辨析或公开材料路线。作者问“你推荐哪个”就选一条说明理由；推荐不等于确认方案或授权开始写作。作者已经明确想写什么，就沿他的方向往下谈。',
].join('\n');

export const INTAKE_IDEATION_CONTRACT = [
  '已有选题预查时先用返回的线索，不追加搜索。普通启发默认不启动搜索，不自动委派选题专家或研究，不遍历其他项目；只有作者明确要求热点或系统策划、且当前确有相应工具与授权时才使用。没有联网结果就不声称找到热点，不输出虚构热度。',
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

/** Only bind an unambiguous answer to the actual options shown in this conversation.
 * A choice requests a proposal, never approval to start writing. */
export function resolveDirectionChoice(input: string, directions: readonly string[]) {
  if (!directions.length) return;
  const text = input.trim();
  const exact = directions.findIndex(direction => direction.replace(/[。！!]+$/u, '') === text.replace(/[。！!]+$/u, ''));
  if (exact >= 0) return { index: exact + 1, direction: directions[exact]!, supplement: '' };
  const match = /^(我?就?先?(?:选择|选|用|写|按))?\s*(第\s*)?([1-5１-５一二三四五])\s*(?:个|项|条|种)?(?:方向|切口|角度)?\s*(?:吧|就好)?(?:$|[，,。！!；;：:\n]\s*([\s\S]*))$/u.exec(text);
  if (!match) return;
  if (!match[2] && match[1]?.endsWith('写') && match[3] === '一') return; // “写一个” can mean asking for one more option.
  const digit = match[3]!.normalize('NFKC');
  const index = '一二三四五'.indexOf(digit) + 1 || Number(digit);
  const direction = directions[index - 1];
  if (!direction) return;
  let supplement = match[4]?.trim() ?? '';
  if (supplement) {
    // Leave comparisons, questions, changes of mind and numbered lists to the interpreter.
    const instruction = supplement.replace(/“[^”]*”|「[^」]*」|"[^"]*"/gu, '');
    // A leading number is only a shortcut. Leave corrections and competing
    // references in the full message for contextual interpretation.
    if ((!match[1] && !match[2]) || defersDirectionDecision(instruction) ||
        /[?？]|第\s*[一二三四五1-5１-５]\s*(?:个|项|条|种|方向|切口|角度)|(?:改选|换成|换个方向|算了|还是选|不对|说错|改主意|换主意|等等|更正|重新选|选另一|(?:不|算了)[，,\s]+|(?:就|再)?选\s*[一二三四五1-5１-５](?!人称))/u.test(instruction) ||
        /(?:别|不要|不急着|暂不)(?:写(?!成|得)|定|选|开始|动笔)|(?:怎么选|合适吗|怎么样|比较一下|再推荐|先讨论|先聊聊)/u.test(instruction)) return;
    const label = supplement.split(/[，,。！!；;：:\n]/u, 1)[0]!.trim();
    const named = directions.find(item => item.split(/[：:｜|]/u, 1)[0]!.trim() === label);
    if (named && named !== direction) return;
    if (named) supplement = supplement.slice(label.length).replace(/^[，,。！!；;：:\s]+/u, '');
  }
  return { index, direction, supplement };
}

/** Remove exact substrings already present in the chosen direction and closed-set
 * option-pointer/acknowledgment tokens, keeping any substantive author requirement intact. */
function residualAfterStrippingDirectionSelection(clause: string, direction: string): string {
  let rest = clause.trim();
  if (!rest) return '';
  const dirClean = direction.replace(/[，,。！!？?；;：:｜|（）()「」『』“”"'\s]+/gu, '');

  // Strip longest-first verbatim fragments (>= 2 chars) copied from the chosen direction,
  // skipping inside quotes so quoted author constraints are never removed.
  if (dirClean.length >= 2) {
    let i = 0;
    let out = '';
    let inQuote: string | null = null;
    while (i < rest.length) {
      const ch = rest[i]!;
      if (inQuote) {
        out += ch;
        if (ch === inQuote) inQuote = null;
        i++;
        continue;
      }
      if (ch === '“' || ch === '「' || ch === '『' || ch === '"') {
        inQuote = ch === '“' ? '”' : ch === '「' ? '」' : ch === '『' ? '』' : '"';
        out += ch;
        i++;
        continue;
      }
      let best = 0;
      const maxLen = Math.min(dirClean.length, rest.length - i);
      for (let len = maxLen; len >= 2; len--) {
        const sub = rest.slice(i, i + len);
        if (!/[，,。！!？?；;：:“”「」『』"'\s]/u.test(sub) && dirClean.includes(sub)) {
          best = len;
          break;
        }
      }
      if (best >= 2) {
        i += best;
      } else {
        out += ch;
        i++;
      }
    }
    rest = out;
  }

  return rest
    .replace(/第\s*[1-5１-５一二三四五](?!人称|屏|次|时间|视角|现场|批|步|天|年)\s*(?:个|项|条|种)?/gu, '')
    .replace(/(?:刚才|上面|前面|上文|你说的|你提的|你给的|提供的|推荐的|说的|提的)/gu, '')
    .replace(/(?:方向|切口|角度|写法|选题|方案|选项|那条|那个|这个|这条|那项|这项|那种|这种|一条|一个)/gu, '')
    .replace(/(?:我想写|我想选|我想用|我想按|我想|我就选|我就按|我就用|我就写|我就看中|我就|我先选|我先|我看中|我喜欢|我选|我用|我按|我写|就选|就按|就用|就写|先选|先按|先用|先写|选择|看中|喜欢|挺好|蛮好|很好|不错|可以|好的|就好|行|好|吧|了|呢|啊|呀|的|按|选|用|写|就|我|要|这|那|条|个|项|种)/gu, '')
    .replace(/[，,。！!？?；;：:｜|、\s]+/gu, '');
}

/** Extract verbatim extra writing requirements from a semantic direction selection
 * that did not match the rigid leading-number pattern, without inventing constraints
 * for pure selection replies such as “就按刚才你说的夜班那条。”. */
export function extractSemanticDirectionSupplement(input: string, direction: string): string | undefined {
  const text = input.trim();
  const stripped = text.replace(/[。！!]+$/u, '').trim();
  if (!stripped || stripped === direction.replace(/[。！!]+$/u, '').trim()) return undefined;
  if (!residualAfterStrippingDirectionSelection(stripped, direction)) return undefined;

  const split = /^([^，,。！!；;：:\n\s]+)(?:[，,。！!；;：:\n]\s*|\s+)([\s\S]+)$/u.exec(text);
  if (split) {
    const head = split[1]!.trim();
    const tail = split[2]!.trim();
    if (!tail) return undefined;
    if (!residualAfterStrippingDirectionSelection(head, direction)) {
      if (!residualAfterStrippingDirectionSelection(tail, direction)) return undefined;
      const label = direction.split(/[：:｜|]/u, 1)[0]!.trim();
      const tailLabel = tail.split(/[，,。！!；;：:\n]/u, 1)[0]!.trim();
      if (label.length >= 2 && tailLabel === label) {
        const rest = tail.slice(tailLabel.length).replace(/^[，,。！!；;：:\s]+/u, '').trim();
        return rest || undefined;
      }
      return tail;
    }
    return text;
  }
  return text;
}

export function defersDirectionDecision(input: string): boolean {
  const text = input.replace(/“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"/gu, '');
  return /(?:还没|没有|暂不|先不|尚未|并未)(?:想好|决定|选定|确定|定下|选|定方向)|(?:先|暂时)?(?:别|不要|不必|不用|暂不|先不)(?:急着|替我|帮我|直接)?(?:定方向|代选|生成方案|出方案|做方案|提交方案|锁定|确认方向)/u.test(text)
    || /(?:只是|只想)(?:比较|讨论|聊聊|分析|解释)|先(?:跟我|帮我|给我)?(?:比较|讨论|聊聊|分析|解释|看看|讲讲).{0,12}(?:方向|选项|哪个|写哪|好坏|利弊|优缺点|区别|可行性|怎么选)/u.test(text);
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
