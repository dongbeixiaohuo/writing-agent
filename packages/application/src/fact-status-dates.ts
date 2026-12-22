// These dates describe two different events. They can justify a second
// look at a proposed correction, never a change of verdict by themselves.
type Day = { text: string; year?: number; month: number; day: number; start: number; end: number };
type StatusDates = { asOf: string; notice: string };
const calendarDay = /(?<!\d)(?:(\d{4})年)?(\d{1,2})月(\d{1,2})[日号]/gu;
const noticeVerb = /通报|公布|宣布|公告|发布|披露|表示|报道/u;
const noticeLead = /^[^，,。！？；;\n\d]*(?:通报|公布|宣布|公告|发布|披露|表示|报道)(?:称|说|显示)?[，：:,]/u;
const reversal = /撤销|取消|撤回|终止|作废|收回|撤消|中止|更正为|更正了/u;

function days(text: string): Day[] {
  return Array.from(text.matchAll(calendarDay)).flatMap(match => {
    const year = match[1] ? Number(match[1]) : undefined;
    const month = Number(match[2]), day = Number(match[3]);
    // A yearless Feb 29 is possible. Do not infer a year for comparisons.
    const date = new Date(Date.UTC(year ?? 2000, month - 1, day));
    if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return [];
    return [{ text: match[0], ...(year ? { year } : {}), month, day, start: match.index, end: match.index + match[0].length }];
  });
}

function earlier(a: Day, b: Day) {
  if (a.year && b.year && a.year !== b.year) return a.year < b.year;
  // Never guess a rollover, e.g. Dec 31 to Jan 2 with no printed years.
  return a.month === b.month ? a.day < b.day : a.month < b.month;
}

function stateDay(quote: string) {
  const found = days(quote);
  const candidates = found.filter((d, i) => {
    const before = quote.slice(0, d.start);
    if (/(?:于|[日号]\s*(?:至|到|[-—~～]))\s*$/u.test(before)) return false;
    const tail = quote.slice(d.end, found[i + 1]?.start).replace(/^[，, 　]*/u, '');
    const clause = tail.split(/[，,。；;！？\n]/u)[0]!;
    return /已(?!拟|计划|准备|预计)/u.test(clause) && !noticeVerb.test(clause) &&
      !/首次|第一次|当天|当日|始于|才|正式启动|开始于|已于/u.test(clause);
  });
  return candidates.length === 1 ? candidates[0] : undefined;
}

export function reportedStatusDates(quote: string, passage: string): StatusDates | undefined {
  const asOf = stateDay(quote);
  if (!asOf || reversal.test(passage)) return;
  const found = days(passage);
  const notices = found.filter((d, i) => {
    const tail = passage.slice(d.end, found[i + 1]?.start);
    const lead = noticeLead.exec(tail);
    return lead && /^[^。！？\n]*已(?!拟|计划|准备|预计)/u.test(tail.slice(lead[0].length));
  });
  if (notices.length !== 1 || !earlier(notices[0]!, asOf)) return;
  return { asOf: asOf.text, notice: notices[0]!.text };
}

function sameDate(a: Day, b: Day) {
  return (!a.year || !b.year || a.year === b.year) && a.month === b.month && a.day === b.day;
}

export function disputesStatusDate(dates: StatusDates, action: string, summary: string) {
  const [asOf] = days(dates.asOf), [notice] = days(dates.notice);
  if (!asOf || !notice) return false;
  const found = days(action + '\n' + summary);
  if (![asOf, notice].every(d => found.some(other => sameDate(other, d) &&
    !(sameDate(other, asOf) && sameDate(other, notice))))) return false;
  // Do not send back an amount, location or attribution error simply
  // because both dates were mentioned in the supporting explanation.
  const change = /改成|改为|改作|改写为|订正为|修正为|调整为|替换为|更正为|应为|应是/u;
  const edits = [...action.matchAll(new RegExp(change, 'gu'))];
  if (edits.length) return edits.some(edit => {
    const correction = action.slice(edit.index + edit[0].length).replace(/^[\s“‘「"'：:]+/u, '');
    const [target] = days(correction);
    return target?.start === 0 && sameDate(notice, target);
  });
  return /(?:日期|时间|时点|日子)[^。！？；;\n]*(?:有误|错|不符|矛盾|出入|不一致|混淆)|(?:写错|误写|混淆)[^。！？；;\n]*(?:日期|时间|时点)/u.test(summary);
}

const words = new Intl.Segmenter('zh', { granularity: 'word' });
/** A common date and action do not identify the organization involved.
 * Require the manuscript's named subject, including prefixes before its
 * first word, in the actual passage rather than in its title or URL. */
export function matchesRecheckSubject(quote: string, passage: string) {
  const clauses = quote.replace(calendarDay, '').split(/[，,。；;！？\n]/u)
    .map(s => s.trim().replace(/^(?:截至|截止到|据|根据)/u, '')).filter(Boolean);
  const clause = clauses.find(s => s.includes('已')) ?? clauses[0];
  if (!clause) return false;
  const subject = clause.split('已')[0]!.replace(/(?:于|截至|在)$/u, '');
  if (clause.includes('已')) return !!subject && passage.includes(subject);
  const head = Array.from(words.segment(subject)).find(w => /\p{Script=Han}{2}|[A-Za-z]+/u.test(w.segment));
  return !head || passage.includes(subject.slice(0, head.index + head.segment.length));
}

export function contradictsNotice(text: string) {
  return reversal.test(text);
}
