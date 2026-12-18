import type { FactClaim } from '../../writing-core/src/index.js';
import type { LedgerEntry } from './fact-ledger-comparison.js';

// Only read a printed masthead. A host, search result date or date mentioned
// in the story is not a byline or publication date.
export function reportHeader(text: string) {
  const lines = text.slice(0, 600).split(/\r?\n/u).slice(0, 6).map(line => line.trim());
  const date = /^(?:(?:发稿时间|发布时间|刊发时间|发布日期)[：:]\s*)?((?:19|20)\d{2})[-年/.](?:0?[1-9]|1[012])[-月/.](?:0?[1-9]|[12]\d|3[01])日?(?:\s+\d{1,2}:\d\d(?::\d\d)?)?$/u;
  for (const [i, line] of lines.entries()) {
    const credit = /^(.*?)来源[：:]\s*(?:《([^》]{2,32})》|([\p{L}\d·]{2,32}))$/u.exec(line);
    if (!credit) continue;
    const prefix = credit[1]!.trim();
    if (prefix && !date.test(prefix)) continue;
    const dateline = prefix || [lines[i - 1], lines[i + 1]].find(s => s && date.test(s));
    const year = dateline && date.exec(dateline)?.[1];
    const start = !prefix && dateline && lines[i - 1] === dateline ? i - 1 : i;
    const end = !prefix && dateline && lines[i + 1] === dateline ? i + 2 : i + 1;
    return { outlet: (credit[2] ?? credit[3])!.trim(), year: year ? Number(year) : undefined,
      header: lines.slice(start, end).join('\n'), title: lines[start - 1]?.replace(/^#+\s*/u, '').replace(/[（(][^()（）]+[）)]$/u, '') };
  }
}

type Source = { localKind?: string; text: string; url: string };
const compact = (s: string) => s.normalize('NFKC').replace(/[\p{P}\s]/gu, '');
const relativeYears = new Map([['前年', -2], ['去年', -1], ['今年', 0], ['明年', 1]]);
const month = /(前年|去年|今年|明年|(?:19|20)\d{2}年)(1[0-2]|0?[1-9])月/gu;

/** A local contradiction must be anchored in the actual saved search result.
 * A similar topic, a person's name or a matching month alone is insufficient. */
export function reportCorrections(body: string, ledger: readonly LedgerEntry[], sources: readonly Source[], today: string) {
  const findings: Omit<FactClaim, 'claimId'>[] = [];
  const reports = ledger.flatMap(row => {
    if (!row.url || row.source_quote.trim().length < 24) return [];
    return sources.flatMap(source => {
      if (source.localKind !== 'research' || source.url !== row.url || !source.text.includes(row.source_quote)) return [];
      const header = reportHeader(source.text);
      return header ? [{ ...header, row, text: source.text, flat: compact(source.text) }] : [];
    });
  });
  if (!reports.length) return findings;
  for (const sentence of body.split(/(?<=[。！？；\n])/u)) {
    const quote = sentence.trim();
    if (quote.length < 8 || quote.length > 280 || /转引|援引|转述|转载|引自|假如|如果|[？?]/u.test(quote)) continue;
    const bylines = [...quote.matchAll(/《([^《》\n]{2,28}(?:报|刊|杂志))》(?=的?报道|记者|在《|刊发|撰文)/gu)];
    const when = [...quote.matchAll(month)];
    if ((!bylines.length && !when.length) || bylines.length > 1 || when.length > 1) continue;
    const outlet = bylines[0]?.[1];
    const named = reports.filter(r => r.title && r.title.length >= 5 && quote.includes('《' + r.title + '》'));
    const content = compact(quote.replace(/《[^》]*》/gu, ''));
    const matches = named.length ? named : reports.filter(r => {
      for (let i = 0; i + 14 <= content.length; i++)
        if (r.flat.includes(content.slice(i, i + 14))) return true;
      return false;
    });
    if (!matches.length || new Set(matches.map(r => r.row.url)).size !== 1) continue;
    const report = matches[0]!;
    if (matches.some(r => r.header !== report.header)) continue;
    const corrections: string[] = [];
    if (outlet && /报|刊|杂志/u.test(report.outlet) && !report.outlet.includes(outlet) && !outlet.includes(report.outlet))
      corrections.push('将《' + outlet + '》改为《' + report.outlet + '》');
    const event = when[0];
    if (event && report.year && !/[“「『][^”」』]*$|(?:19|20)\d{2}年/u.test(quote.slice(0, event.index))) {
      const tail = compact(quote.slice(event.index + event[0].length)).slice(0, 10);
      const years = new Set<number>();
      for (const original of report.text.matchAll(month)) {
        if (tail.length < 10 || Number(original[2]) !== Number(event[2]) ||
            !compact(report.text.slice(original.index + original[0].length, original.index + original[0].length + 30)).startsWith(tail)) continue;
        const offset = relativeYears.get(original[1]!);
        years.add(offset === undefined ? Number(original[1]!.slice(0, 4)) : report.year + offset);
      }
      const offset = relativeYears.get(event[1]!);
      const written = offset === undefined ? Number(event[1]!.slice(0, 4)) : Number(today.slice(0, 4)) + offset;
      if (years.size === 1 && !years.has(written)) corrections.push('将“' + event[0] + '”改为“' + [...years][0] + '年' + event[2] + '月”');
    }
    if (!corrections.length) continue;
    const summary = '对应报道的原始署名和日期为“' + report.header.replace(/\s+/gu, ' ') + '”。' + corrections.join('，') + '。';
    findings.push({ articleQuote: quote, claimText: quote, claimType: 'other', location: 'body',
      risk: 'red', status: 'CONTRADICTED', supportScope: 'none', checkReason: 'suspected_error',
      matchedEvidenceId: report.row.ledgerId, sourceReference: report.row.url, verificationMethod: 'material_comparison',
      ledgerComparison: { verificationMethod: 'material_comparison', evidenceIds: [report.row.ledgerId], status: 'CONTRADICTED', summary },
      evidenceSummary: summary, recommendedAction: corrections.join('，') + '。其余内容保持原样。' });
  }
  return findings;
}
