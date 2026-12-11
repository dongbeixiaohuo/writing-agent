import type { LedgerEntry } from './fact-ledger-comparison.js';

const words = new Intl.Segmenter('zh', { granularity: 'word' });
const ignore = new Set('案例 个案 研究 材料 另一个 其他 他们 行动者 一些 显示 记录 报告 情况 问题 这个 后来 case study cases that this from with were'.split(' '));
function terms(text: string) {
  return new Set([...words.segment(text.toLowerCase())].filter(w => w.isWordLike && w.segment.length >= 2 &&
    !ignore.has(w.segment)).map(w => w.segment));
}

// Only treat a label at a clause boundary as a heading, not a reference inside a case.
function passages(text: string) {
  const starts = [...text.matchAll(/(?:^|(?<=[。！？；;：:.!?\n]))[ \t]*(?:(?:in\s+)?case\s+([a-z]\b|\d+\b)|(?:案例|个案)\s*([a-z](?![a-z])|\d+(?!\d)))/gimu)];
  const result = new Map<string, string>();
  const ambiguous = new Set<string>();
  for (let i = 0; i < starts.length; i++) {
    const first = starts[i]!, key = (first[1] ?? first[2])!.toUpperCase();
    while (starts[i + 1] && (starts[i + 1]![1] ?? starts[i + 1]![2])!.toUpperCase() === key) i++;
    // A cross-case conclusion is not an observation about the last actor.
    const passage = text.slice(first.index, starts[i + 1]?.index ?? text.length)
      .split(/(?<=[。！？.!?])\s*(?=In all cases\b|Across (?:all |the )?cases\b|各案例|材料还指出)/iu)[0]!.trim();
    if (result.has(key)) ambiguous.add(key);
    result.set(key, passage);
  }
  for (const key of ambiguous) result.delete(key);
  return result;
}

/** Match the manuscript to the bilingual ledger index, then look up that label
 * in the original. Neither the order of the cases nor the search query identifies a case. */
export function selectLedgerCase(articleQuote: string, row: LedgerEntry) {
  const index = passages(row.claim_text), original = passages(row.source_quote);
  if (index.size < 2 || original.size < 2) return;
  const draft = terms(articleQuote);
  const labels = new Set([...articleQuote.matchAll(/(?:\bcase\s+|案例\s*|个案\s*)([a-z](?![a-z])|\d+)/giu)].map(m => m[1]!.toUpperCase()));
  const cases = [...index].map(([key, description]) => ({key, description, words: terms(description)}));
  const matches = cases.filter(item => {
    if (labels.size && (labels.size !== 1 || !labels.has(item.key))) return false;
    const distinct = [...item.words].filter(w => draft.has(w) && !cases.some(other => other !== item && other.words.has(w)));
    return distinct.length >= (labels.has(item.key) ? 1 : 2);
  });
  if (matches.length !== 1) return;
  const {key, description} = matches[0]!, quote = original.get(key);
  if (quote) return { key, row: { ...row, claim_text: description, source_quote: quote } };
}
