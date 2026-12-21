// Only a printed dateline can anchor a relative year. A date in the URL,
// search index, retrieval time or the story itself cannot substitute for it.
const stamp = /^(?:(?:原文|原始)?(?:发稿|发布|刊发|发表)(?:时间|日期)[：:]\s*)?((?:19|20)\d{2})[-年/.](1[012]|0?[1-9])[-月/.](3[01]|[12]\d|0?[1-9])日?(?:\s+\d{1,2}:\d\d(?::\d\d)?)?$/u;
function calendarDate(line: string) {
  const parts = stamp.exec(line);
  if (!parts) return;
  const iso = [parts[1], parts[2]!.padStart(2, '0'), parts[3]!.padStart(2, '0')].join('-');
  return new Date(iso).toISOString().startsWith(iso) ? iso : undefined;
}

export function reportHeader(text: string) {
  const lines = text.slice(0, 600).split(/\r?\n/u).slice(0, 6).map(line => line.trim());
  // A newspaper issue identifies the original, even when a syndication
  // service puts its own posting date before the story.
  const issues = lines.flatMap((line, i) => {
    const issue = /^(?:[^。！？]{0,45}\s)?《([^》]{2,32})》\s*[（(]\s*(\d{4}年\d{1,2}月\d{1,2}日)\s*第?\s*\d+\s*版\s*[）)]$/u.exec(line);
    if (!issue) return [];
    const date = calendarDate(issue[2]!);
    return [{ outlet: issue[1]!, date, year: date ? Number(date.slice(0, 4)) : undefined,
      header: line, title: lines[i - 1]?.replace(/^#+\s*/u, '') }];
  });
  if (issues.length) return issues.length === 1 ? issues[0] : undefined;
  // Search excerpts may flatten a Markdown headline and dateline onto one line.
  const credits = lines.map(line => {
    const inline = /^#{1,6}\s+(.+?)\s+((?:(?:发稿|发布|刊发|发表)(?:时间|日期)[：:]\s*)?\d{4}[-年/.].{4,24}?\s*(?:信息)?来源[：:].+)$/u.exec(line);
    return { line: inline?.[2] ?? line, title: inline?.[1] };
  });
  const dates = credits.map(({ line }, i) => {
    // A timestamp and a byline immediately followed by the outlet identify
    // the publication. "时间" in an event description alone cannot date it.
    const byline = /^新闻来源[：:]/u.test(credits[i + 1]?.line ?? '') &&
      /^(?:发布|刊发|发表)?时间[：:]\s*(.+?\d{1,2}:\d\d(?::\d\d)?)\s+作者[：:]\s*\S+$/u.exec(line);
    return calendarDate(byline ? byline[1]! : line.split(/(?:新闻|信息)?来源[：:]/u)[0]!.trim());
  });
  const original = credits.findIndex(({ line }, i) => dates[i] && /^(?:原文|原始)/u.test(line));
  for (const [i, { line, title }] of credits.entries()) {
    const credit = /^(.*?)(?:新闻|信息)?来源[：:]\s*(?:《([^》]{2,32})》|([\p{L}\d·]{2,32}))(?:\s+字体[：:].*|\s+(?:\p{Script=Han}{2,8}\s+)?举报)?$/u.exec(line);
    if (!credit || (credit[1]!.trim() && !dates[i])) continue;
    const start = dates[i - 1] && !dates[i] ? i - 1 : i;
    const end = dates[i + 1] && !dates[i] ? i + 2 : i + 1;
    if (original >= 0 && (original < start || original >= end)) continue;
    const choices = new Set(dates.slice(start, end).filter(Boolean));
    const date = choices.size === 1 ? [...choices][0] : undefined;
    return { outlet: (credit[2] ?? credit[3])!.trim(), date, year: date ? Number(date.slice(0, 4)) : undefined,
      header: credits.slice(start, end).map(item => item.line).join('\n'),
      title: title ?? lines[start - 1]?.replace(/^#+\s*/u, '').replace(/[（(][^()（）]+[）)]$/u, '') };
  }
  // A stand-alone date in the story may be an event. A timestamp in the
  // masthead can also stand on its own immediately after the headline.
  const printed = original >= 0 ? original : lines.findIndex((line, i) => dates[i] && !line.includes('来源') &&
    (/^[^\d]+[：:]/u.test(line) || i <= 1 && /\s\d{1,2}:\d\d/u.test(line)));
  const footer = /(?:^|\n)((?:记者[：:][^\n]{1,48}\r?\n)?来源[：:]\s*《?([\p{L}\d·]{2,32})》?)\s*$/u.exec(text);
  if (printed >= 0 && (original >= 0 || new Set(dates.filter(Boolean)).size === 1)) {
    const date = dates[printed]!;
    return { outlet: footer?.[2] ?? '', date, year: Number(date.slice(0, 4)),
      header: [lines[printed], footer?.[1]].filter(Boolean).join('\n'), title: lines[printed - 1] };
  }
  if (footer) return { outlet: footer[2]!, header: footer[1]!, title: lines[0]?.replace(/^#+\s*/u, ''),
    date: undefined, year: undefined };
}

const offsets = new Map([['前年', -2], ['去年', -1], ['今年', 0], ['明年', 1], ['后年', 2]]);
const dates = /(前年|去年|今年|明年|后年|(?:19|20)\d{2}年)((?:1[012]|0?[1-9]|十[一二]?|[一二三四五六七八九])月)?/gu;
const quoted = (prefix: string) => /[“「『][^”」』]*$|^[^"]*"[^"]*$/u.test(prefix);
const stampInText = /(?:19|20)\d{2}年(?:\d{1,2}月(?:\d{1,2}日)?)?/gu;

export function reportTime(text: string) {
  const header = reportHeader(text);
  if (!header?.date || !header.year) return;
  const relativeYears = Object.fromEntries([...offsets].filter(([word]) => text.includes(word))
    .map(([word, delta]) => [word, header.year! + delta]));
  return { publishedDate: header.date, ...(Object.keys(relativeYears).length ? { relativeYears } : {}) };
}

export function compactFact(text: string) {
  return text.normalize('NFKC').replace(/《[^》]*》/gu, '').replace(stampInText, '').replace(dates, '').replace(/[\p{P}\s]/gu, '');
}

// Look for multiple independent pieces of the action, even if a writer
// moved the subject or changed the order. Never count the date as a hit.
export function sharedAction(a: string, b: string) {
  const hits: string[] = [];
  for (let i = 0; i + 3 <= a.length; i++) {
    let end = i + 3;
    if (!b.includes(a.slice(i, end))) continue;
    while (end < a.length && end - i < 24 && b.includes(a.slice(i, end + 1))) end++;
    const term = a.slice(i, end);
    if (term.length >= 14) return [term];
    if (!hits.some(previous => previous.includes(term))) hits.push(term);
    i = end - 1;
  }
  const length = hits.join('').length;
  return hits.length >= 3 && length >= 12 ||
    hits.length === 2 && length >= 16 ? hits : undefined;
}

function dateEvents(text: string) {
  return [...text.matchAll(dates)].flatMap(match => {
    const before = text.slice(Math.max(0, match.index - 100), match.index).split(/[。！？；\n]/u).at(-1)!;
    if (quoted(before) || /(?:19|20)\d{2}年/u.test(before)) return [];
    const after = text.slice(match.index + match[0].length, match.index + match[0].length + 110).split(/[。！？；\n]/u)[0]!;
    if (/^.[^。！？；]{0,12}(?:《[^》]+》)?(?:报道中|报道说|刊发|发稿)/u.test(after)) return [];
    return [{ word: match[1]!, month: match[2] ?? '', index: match.index, before: compactFact(before),
      after: compactFact(after.replace(/^(?:起|开始|以来)/u, '')) }];
  });
}

export function reportYearChanges(text: string, original: string, year: number, writingYear?: number) {
  const source = dateEvents(original);
  const changes: { index: number; from: string; to: string }[] = [];
  for (const event of dateEvents(text)) {
    const years = new Set<number>();
    for (const other of source) {
      if (other.month !== event.month || !offsets.has(other.word) && !event.month) continue;
      const hits = sharedAction(event.before + event.after, other.before + other.after);
      // If the first detail has moved across the date, require that detail
      // on both sides. An identical routine alone could be somebody else's.
      const lead = other.after.slice(0, 3);
      if (other.before.length >= 3 && event.before.length >= 3 &&
          !(event.before + event.after).includes(other.before.slice(-3)) &&
          !(other.before + other.after).includes(event.before.slice(-3))) continue;
      const sameStart = other.after.length >= 10 && event.after.startsWith(other.after.slice(0, 10));
      if (!sameStart && (!hits || !lead || !(event.before + event.after).includes(lead))) continue;
      const offset = offsets.get(other.word);
      years.add(offset === undefined ? Number(other.word.slice(0, 4)) : year + offset);
    }
    const [resolved] = years;
    if (years.size !== 1 || !resolved) continue;
    const delta = offsets.get(event.word);
    const written = delta === undefined ? Number(event.word.slice(0, 4)) : writingYear === undefined ? undefined : writingYear + delta;
    if (written !== resolved) changes.push({ index: event.index, from: event.word + event.month, to: resolved + '年' + event.month });
  }
  return changes;
}

export function dateReportSummary(summary: string, original: string) {
  const year = reportHeader(original)?.year;
  if (!year) return summary;
  for (const { index, from, to } of reportYearChanges(summary, original, year).reverse()) {
    summary = summary.slice(0, index) + to + summary.slice(index + from.length);
  }
  return summary;
}
