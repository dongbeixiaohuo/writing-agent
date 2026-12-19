import type { FactClaim } from '../../writing-core/src/index.js';
import { listFactDurations, type LedgerEntry } from './fact-ledger-comparison.js';

type Original = { row: LedgerEntry; source: { text: string } };
const period = /第\s*([零〇一二两三四五六七八九十百\d０-９]{1,3}\s*(?:个月|年|周|个?星期|天|个?小时|分钟))(?!年)/gu;
const boundary = /(?<=[。！？；\n])/u;
const progressMarker = /(?:已经|刚刚|已|刚|才|正)?(?:(?:进入|迈入|步入|到)了?|正值|的|已是|已经是)$/u;

// Ordinals are intentionally excluded from measured quantities. Parse the
// number and unit inside the ordinal with the same normalizer as the draft.
function progress(row: LedgerEntry) {
  return row.source_quote.split(boundary).flatMap(line => [...line.matchAll(period)].flatMap(m => {
    const before = line.slice(0, m.index).split(/[”」]/u).at(-1)!.trim();
    const after = line.slice(m.index! + m[0].length);
    if (!progressMarker.test(before) || /预计|计划|如果|将于|即将/u.test(before) ||
        /^(?:已经|已|刚刚|刚)?(?:末|底|结束|过完|已过|过去|之后|后|届满|期满)/u.test(after)) return [];
    const key = listFactDurations(m[1]!)[0]?.key;
    const parts = before.replace(progressMarker, '').split(/[，,：:]/u);
    const last = parts.at(-1)!.replace(/^(?:这|那)是/u, '');
    const pronoun = /^[他她]/u.exec(last)?.[0];
    const action = pronoun ? last.slice(1) : last;
    if (!key || action.length < 4 || action.length > 70) return [];
    const subject = pronoun ? parts.at(-2) ?? '' : last;
    const name = /^([\p{Script=Han}·]{2,5}?)(?=是|在|到|参加|加入|开始)/u.exec(subject)?.[1];
    if (pronoun && !name) return [];
    return [{ row, key, name, action, pronoun, ordinal: m[0], excerpt: before.slice(-90) + m[0] }];
  }));
}

type Progress = ReturnType<typeof progress>[number];

function elapsed(quote: string) {
  if (/[？?]|如果|假如|计划|打算|准备|需要|可能|至少要|才能|还要|尚未|还没|还差|不到|不满|未满|不足|接近|将满|快满|快要|即将/u.test(quote)) return [];
  return listFactDurations(quote).flatMap(d => {
    const prefix = quote.slice(0, d.start).trimEnd();
    const left = prefix.split(/[，,：:]/u).at(-1)!;
    const right = quote.slice(d.start + d.text.length);
    if (/^(?:后|以后|前|内|左右|以上|不到|多|半|才|就能|即可)/u.test(right) ||
        !(/(?:满了?|整整|有|达|了|持续)$|已[^，。]{0,20}$/u.test(left) || /^了/u.test(right)) ||
        /第\s*$|(?:没|未|不).{0,5}$|(?:将|再|近|约|快|差|只剩)(?:到|有|满|了|过)?$/u.test(left)) return [];
    return [{ key: d.key, left: left.replace(/^(?:后来|此后|如今|当时)/u, ''), preceding: prefix.slice(0, prefix.length - left.length) }];
  });
}

// Resolve a short reference only within its own paragraph. A name alone
// cannot tie an unrelated job or a different person's tenure to a report.
function refersTo(p: Progress, left: string, preceding: string, seen?: Set<string>) {
  if (!p.name) return left.includes(p.action);
  const activity = p.action.slice(-4);
  if (left.includes(p.name)) return left.includes(activity);
  if (!/^[他她](?!的)/u.test(left) || p.pronoun && !left.startsWith(p.pronoun)) return false;
  const from = preceding.lastIndexOf(p.name);
  if (from < 0 || preceding.length - from > 180) return false;
  const recent = preceding.slice(from + p.name.length);
  if (/另[一有]|女士|先生|老师|师傅|同学|[他她]的(?:同事|朋友)/u.test(recent)) return false;
  if (left.includes(activity)) return true;
  const short = /^[他她](?:已经|已)?(?:在那里|在这里|在这儿|在那儿|在此)?(?:已经|已)?(?:满了?|(\p{Script=Han})(?:满了?|了))$/u.exec(left);
  if (!short || short[1] && !/[干做]/u.test(short[1]) && !p.action.includes(short[1])) return false;
  // A later paragraph can recall the same short clause with the same
  // named subject. It cannot introduce a new activity by that shortcut.
  const key = [p.row.ledgerId, p.name, p.action, p.key, left.replace(/已经/gu, '已')].join('|');
  if (!recent.includes(activity)) return seen?.has(key) ?? false;
  seen?.add(key);
  return true;
}

export function durationCorrections(body: string, originals: readonly Original[]): Omit<FactClaim, 'claimId'>[] {
  const periods = originals.flatMap(({ row }) => progress(row));
  if (!periods.length) return [];
  // A later update may independently establish the elapsed time.
  const completed = originals.flatMap(({ source }) => [...source.text.matchAll(/[^。！？；\n]+[。！？；]?/gu)].flatMap(m => {
    const recent = source.text.slice(Math.max(0, m.index! - 180), m.index).split('\n').at(-1)!;
    return elapsed(m[0]).map(d => ({ ...d, preceding: recent + d.preceding }));
  }));
  const seen = new Set<string>();
  const findings: Omit<FactClaim, 'claimId'>[] = [];
  for (const paragraph of body.split(/\r?\n/u)) {
    for (const m of paragraph.matchAll(/[^。！？；\n]+[。！？；]?/gu)) {
      const quote = m[0].trim();
      if (quote.length > 280) continue;
      for (const d of elapsed(quote)) {
        const earlier = paragraph.slice(0, m.index) + d.preceding;
        const matches = periods.filter(p => p.key === d.key && refersTo(p, d.left, earlier, seen));
        const p = matches[0];
        if (!p || matches.some(other => other.row.url !== p.row.url || other.action !== p.action) ||
            completed.some(c => c.key === d.key && refersTo(p, c.left, c.preceding))) continue;
        const summary = '原报道写的是“' + p.excerpt + '”。这是当时所处的阶段，不能据此认定已经满了这段时间。';
        findings.push({ articleQuote: quote, claimText: quote, claimType: 'other', location: 'body',
          risk: 'red', status: 'UNSUPPORTED', supportScope: 'none', checkReason: 'suspected_error',
          matchedEvidenceId: p.row.ledgerId, sourceReference: p.row.url, verificationMethod: 'material_comparison',
          ledgerComparison: { verificationMethod: 'material_comparison', evidenceIds: [p.row.ledgerId], status: 'UNSUPPORTED', summary },
          evidenceSummary: summary, recommendedAction: '按报道保留“' + p.ordinal + '”这个进度，别写成已经满期或推算开始日期。同一进度只写一次，重复处可删，其他事实不动。' });
        break;
      }
    }
  }
  return findings;
}
