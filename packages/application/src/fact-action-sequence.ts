import type { LedgerEntry } from './fact-ledger-comparison.js';

type Source = { localKind?: string; url: string; text: string };

// A later recap can splice a success and an abandoned plan into a new event.
// Find a candidate for verification, not a contradiction: giving something
// up does not tell us whether the person had already obtained it.
const acquired = /(?:抢|拿|得|买|订|约|领|租|抽)到|抽中|中签|获批|中标|入选|录取|获得|取得|[报选考]上|(?:申请|报名|预约|预订|签约|下单|竞拍|办理)成功/u;
const relinquished = /放弃|作罢|取消|退掉|退回|退还|退订|撤回|退出|解约|作废/u;
const intent = /(?:原本|本来|原先|起初|最初|曾经|一度)?(?:还|也)?(?:想要?|打算|准备|计划|有意|考虑)(?!到)/u;
const uncertain = /如果|假如|假设|要是|例如|比如|即使|哪怕|似乎|也许|未必|可能|不确定|[？?]/u;
const title = /[\p{Script=Han}](?:女士|先生|同学|老师|师傅)/gu;
const labels = /[“「《"]([^”」》"\n]{2,32})[”」》"]/gu;

function recap(quote: string) {
  // Do not transfer one person's action across a semicolon to the next.
  for (const part of quote.split(/[；;。！\n]/u)) {
    const step = acquired.exec(part);
    if (!step || uncertain.test(part) || /^[“「>#]/u.test(part)) continue;
    const prefix = part.slice(0, step.index);
    if (/(?:没|未|别|不|想|能否|是否|假定|据说|准备|打算|试图|争取|计划|差点|险些)[^，：]{0,5}$/u.test(prefix)) continue;
    const after = part.slice(step.index + step[0].length);
    const last = relinquished.exec(after);
    if (!last || last.index > 32) continue;
    const between = after.slice(0, last.index);
    const target = after.slice(last.index + last[0].length);
    if (!/后|又|却|仍|再|转而|接着|随即/u.test(between) ||
        /没|并未|不会|不曾|不愿|不想|无需|是否|打算|考虑/u.test(between) || between.match(title) ||
        /^(?:了)?(?:另|其他|其余|申请|争取)/u.test(target)) continue;
    const named = [...after.matchAll(labels)].map(m => m[1]!);
    if (new Set(named).size > 1) continue;
    const who = prefix.replace(/(?:在|已经|先是|顺利|终于|成功|曾经|曾|已|先)+$/u, '');
    const subject = who.match(title)?.at(-1) ?? who.match(/[\p{L}]{2,12}$/u)?.[0];
    if (subject) return { subject, named: named[0] };
  }
}

function plannedObject(plan: string) {
  const label = plan.matchAll(labels).next().value?.[1];
  if (label) return label;
  const name = plan.replace(/^(?:申请|报名参加|报名|预约|预订|购买|参加|报考|办理|买|订|报|选|去)(?:一[个张份门次场家套])?/u, '');
  return name !== plan && /^[\p{L}\d]{2,18}$/u.test(name) ? name : undefined;
}

// Do not turn a reporter's observation of a group into a named person's
// action. Require the actor, the same object AND the same outcome. A direct
// account about the individual elsewhere takes precedence over a group cue.
export function groupAttribution(quote: string, texts: readonly string[]) {
  if (uncertain.test(quote) || /[“「”」]|没有|并未|并不|不曾|未曾/u.test(quote)) return;
  const detail = quote.match(/(?:^|[，,：])([\p{Script=Han}]{2,4})(?:把|将)([\p{Script=Han}]{4,26})/u);
  if (!detail) return;
  const actor = detail[1]!, action = detail[2]!;
  if (/^(?:部分|不少|许多|多数|有些)|(?:大家|记者|有人|每人|所有人|们|可以|不要|打算|准备|计划|建议|经常|通常|会|没|不|未|想|应)$/u.test(actor)) return;
  const compact = (t: string) => t.replace(/[了至着]/gu, '');
  for (const [index, text] of texts.entries()) {
    // Require an identified speaker in the report, not just a shared noun.
    if (!text.includes(actor) || (!actor.match(title) && !text.split(actor).slice(1)
      .some(s => /^(?:说|曾说|表示|告诉|谈起|坦言|回忆|介绍|提到|称|解释|感叹|直言|自述)/u.test(s)))) continue;
    for (const m of text.matchAll(/(?:^|[，,。；\s])(([\p{Script=Han}]{2,8})(?:大多|大都|普遍|多半|多数)([\p{Script=Han}]{2,22}))/gu)) {
      const observation = m[1]!, object = m[2]!, outcome = m[3]!;
      if (!action.startsWith(object) || compact(outcome).length < 2 || compact(action.slice(object.length)) !== compact(outcome)) continue;
      if (texts.some(t => t.split(/[。；！？\n]/u).some(s => (s.includes(actor) || /^[他她]/u.test(s)) &&
          !s.includes(observation) && compact(s).includes(compact(action))))) return;
      return { actor, object, observation, index };
    }
  }
}

export function reportedAction<T extends Source>(quote: string, ledger: readonly LedgerEntry[], sources: readonly T[]) {
  const step = recap(quote);
  if (!step) {
    const found = groupAttribution(quote, ledger.map(row => row.source_quote));
    if (!found) return;
    const row = ledger[found.index]!;
    return { ...found, row, passage: found.observation, source: undefined, start: 0 };
  }
  const { subject, named } = step;
  const matches = ledger.flatMap(row => {
    const source = sources.find(s => s.localKind === 'research' && s.url === row.url &&
      row.source_quote && s.text.includes(row.source_quote));
    const text = source?.text ?? row.source_quote;
    const hits = [];
    for (const line of text.matchAll(/[^。！？；\n]+/gu)) {
      const plan = intent.exec(line[0]);
      if (!plan) continue;
      const rest = line[0].slice(plan.index + plan[0].length);
      const stop = relinquished.exec(rest);
      if (!stop || stop.index > 100) continue;
      const object = plannedObject(rest.slice(0, stop.index).split(/[，,但却]/u)[0]!);
      if (!object || (named && named !== object)) continue;
      const start = Math.max(0, line.index - 130);
      const before = text.slice(start, line.index + plan.index);
      const last = before.lastIndexOf(subject);
      if (last < 0 || before.slice(last + subject.length).match(title)) continue;
      // Only inherit an actor from the previous sentence for a continuation,
      // never from another interviewee earlier in the same report.
      const local = line[0].slice(0, plan.index);
      if (!local.includes(subject) && !/(?:她|他|它|该|自己)/u.test(local)) continue;
      hits.push({ row, source, object, actor: subject, start, passage: line[0], observation: undefined });
    }
    return hits;
  });
  const specific = matches.filter(m => quote.includes(m.object));
  // The article may name a different item without the quotation marks of
  // the original. Never use an unrelated abandoned plan as its referent.
  if (!specific.length && matches.some(m => [...(m.source?.text ?? m.row.source_quote).matchAll(labels)]
    .some(label => quote.includes(label[1]!)))) return;
  const scoped = specific.length ? specific : matches;
  const hit = scoped[0];
  if (hit && scoped.every(m => m.object === hit.object && m.row.url === hit.row.url)) return hit;
}

// The object and the accomplished step must occur together in the cited
// passage. An earlier success elsewhere in the same story is insufficient.
export function mentionsAcquisition(text: string, object: string, quote: string) {
  const actor = recap(quote)?.subject;
  let speaker: string | undefined;
  for (const line of text.split(/[；;。！？\n]/u)) {
    let sameObject = false;
    for (const part of line.split(/[，,]/u)) {
      const named = part.match(title)?.at(-1);
      if (named || (actor && part.includes(actor))) {
        speaker = named ?? actor;
        sameObject = false;
      }
      if (speaker && actor && !actor.includes(speaker)) continue;
      const target = part.indexOf(object);
      // A new named item ends the previous reference, even for the same person.
      if ([...part.matchAll(labels)].some(m => m[1] !== object)) sameObject = false;
      const step = acquired.exec(part);
      if (!step || uncertain.test(part)) {
        if (target >= 0) sameObject = true;
        continue;
      }
      const before = part.slice(0, step.index);
      if (intent.test(before) || /(?:没|未|不曾|能否|是否|差点|试图|争取)[^，]{0,5}$/u.test(before)) continue;
      const after = part.slice(step.index + step[0].length);
      if (target < 0) {
        // “原想申请某项目，后来确实获批了” has an explicit result.
        if (sameObject && /^了?(?:该|这个)?(?:名额|资格|批复|票)?$/u.test(after)) return true;
        sameObject = false;
        continue;
      }
      const between = target > step.index ? part.slice(step.index + step[0].length, target)
        : part.slice(target + object.length, step.index);
      if (!intent.test(between) && !between.match(labels)) return true;
    }
  }
  return false;
}
