import type { FactClaim } from '../../writing-core/src/index.js';
import type { LedgerEntry } from './fact-ledger-comparison.js';
import { durationCorrections } from './report-duration.js';
import { compactFact, reportHeader, reportYearChanges, sharedAction } from './report-time.js';

export { reportHeader } from './report-time.js';

type Source = { localKind?: string; text: string; url: string };
function boundOriginals<T extends Source>(ledger: readonly LedgerEntry[], sources: readonly T[]) {
  return ledger.flatMap(row => {
    if (!row.url || !row.source_quote.trim()) return [];
    return sources.flatMap(source => source.localKind === 'research' && source.url === row.url && source.text.includes(row.source_quote)
      ? [{ row, source }] : []);
  });
}

function boundReports<T extends Source>(originals: ReturnType<typeof boundOriginals<T>>) {
  return originals.flatMap(({ row, source }) => {
    const header = row.source_quote.trim().length >= 24 && reportHeader(source.text);
    return header ? [{ ...header, row, source }] : [];
  });
}

const byline = /《([^《》\n]{2,28}(?:报|刊|杂志))》(?=(?:(?:在|于)?(?:19|20)\d{2}年\d{1,2}月(?:\d{1,2}日)?)?的?(?:报道|记者|在《|刊发|撰文))/gu;
const publication = /((?:19|20)\d{2}年\d{1,2}月\d{1,2}日)(?=(?:的)?(?:《[^》]+》)?(?:的)?(?:报道|刊发|发稿|撰文))/u;
const uncertain = /转引|援引|转述|转载|引自|假如|如果|[？?]/u;

// Only bind an original when an actual passage or a named work identifies
// it uniquely. Do not turn the outlet alone into evidence for a claim.
function locate<T extends Source>(quote: string, reports: ReturnType<typeof boundReports<T>>) {
  const content = compactFact(quote);
  const matches = reports.flatMap(report => {
    const named = report.title && report.title.length >= 5 && quote.includes('《' + report.title + '》');
    const text = report.source.text;
    for (const sentence of text.matchAll(/[^。！？；\n]+/gu)) {
      const hits = sharedAction(content, compactFact(sentence[0]));
      if (hits) return [{ ...report, start: sentence.index, anchor: hits.sort((a, b) => b.length - a.length)[0]!, named }];
    }
    return named ? [{ ...report, start: 0, anchor: report.title!, named }] : [];
  });
  const candidates = matches.some(m => m.named) ? matches.filter(m => m.named) : matches;
  const first = candidates[0];
  if (first && candidates.every(m => m.row.url === first.row.url && m.header === first.header)) return first;
}

export function reportedFact<T extends Source>(quote: string, ledger: readonly LedgerEntry[], sources: readonly T[]) {
  if (uncertain.test(quote) || !/(?:今年|去年|前年|明年|后年|\d|》报道|》记者)/u.test(quote)) return;
  return locate(quote, boundReports(boundOriginals(ledger, sources)));
}

export function reportCorrections(body: string, ledger: readonly LedgerEntry[], sources: readonly Source[], today: string) {
  const originals = boundOriginals(ledger, sources);
  const findings: Omit<FactClaim, 'claimId'>[] = durationCorrections(body, originals);
  const reports = boundReports(originals);
  if (!reports.length) return findings;
  const sentences = body.split(/(?<=[。！？；\n])/u);
  for (const [index, sentence] of sentences.entries()) {
    const quote = sentence.trim();
    if (quote.length < 8 || quote.length > 280 || uncertain.test(quote)) continue;
    const bylines = [...quote.matchAll(byline)];
    if (bylines.length > 1) continue;
    const outlet = bylines[0]?.[1];
    const published = publication.exec(quote)?.[1];
    if (!outlet && !/(?:今年|去年|前年|明年|后年|\d{4}年)/u.test(quote)) continue;
    // A separate credit ("这是…报道中的情形") refers back within this paragraph.
    const context = published && /^这|^上述/u.test(quote) ? sentences.slice(Math.max(0, index - 2), index).join('').split('\n').at(-1)! : '';
    const report = locate(quote, reports) ?? (context && locate(context, reports));
    if (!report) continue;
    const corrections: string[] = [];
    if (outlet && /报|刊|杂志/u.test(report.outlet) && !report.outlet.includes(outlet) && !outlet.includes(report.outlet))
      corrections.push('将《' + outlet + '》改为《' + report.outlet + '》');
    if (published && report.date && (report.outlet === outlet || report.named)) {
      const [y, m, d] = report.date.split('-').map(Number);
      const actual = y + '年' + m + '月' + d + '日';
      if (published.replace(/([年月])0/gu, '$1') !== actual)
        corrections.push('将报道日期“' + published + '”改为“' + actual + '”，保留事件本身的时间');
    }
    if (report.year && !published) {
      for (const { from, to } of reportYearChanges(quote, report.source.text, report.year, Number(today.slice(0, 4))))
        corrections.push('将“' + from + '”改为“' + to + '”');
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
