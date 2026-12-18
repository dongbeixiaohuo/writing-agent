import assert from 'node:assert/strict';
import { it } from 'node:test';
import { ledgerEntries } from '../src/fact-ledger-comparison.js';
import { draftStudyBookmarks, readingExcerpt, type ResearchReading } from '../src/research-readings.js';
import { reportCorrections, reportHeader } from '../src/report-attribution.js';

const line = '发稿时间：2024-09-07 06:00:00 来源： 远山日报';
const action = '为了赶上最后一辆班车，值班员把交接本放在了站台。';
const content = ['最后一班车的交接本（走基层）', line, '站台上的交接调查。'.repeat(100), action, '今年3月起，每周五下班后的固定行程是去车站值班。'].join('\n');
const url = 'https://mirror.example/2026/11/16/1';
const source = { localKind: 'research', url, text: content };
const row = { evidence_id: 'E042', source_url: url, source_quote: content.slice(0, 300) };
const rows = ledgerEntries(JSON.stringify({ claims: [row] }));
const sourceQuote = '《海滨晚报》记者在《最后一班车的交接本》中写到，等车的人变多了。';
const next = '《海滨晚报》的报道中，' + action;
const date = '今年3月起，每周五下班后的固定行程是去车站值班。';
const body = [sourceQuote, next, date].join('\n\n');

it('keeps the verbatim origin and dateline with clipped and merged bookmarks from a reprint', () => {
  const reading: ResearchReading = { ...source, finalUrl: url, bodyHash: 'hash', sourceTitle: '一项公交调查',
    sourceType: 'search_excerpt', instructionAuthority: 'none', truncated: false };
  const moments = [action, date].map(quote => ({ quote, sourceUrl: url }));
  const excerpts = moments.map(({ quote }) => readingExcerpt(reading, quote, 20));
  const cards = draftStudyBookmarks(moments, excerpts, [], [reading])!;
  assert.equal(cards.length, 2);
  assert.ok(cards.every(card => card.citationHeader === line));
  assert.equal(cards[1]!.text, undefined);
  assert.ok(cards[0]!.text?.includes(action));
  assert.equal(readingExcerpt(reading, content.slice(0, 12)).citationHeader, undefined);
  const withAuthor = readingExcerpt({ ...reading, text: content.replace(line, line + '\n作者：路平') }, action);
  assert.ok(withAuthor.citationHeader?.includes('远山日报') && withAuthor.citationHeader.includes('作者：路平'));
  assert.equal(reportHeader('他在2021年参加比赛。来源：远山日报'), undefined);
});

it('detects wrong attributions by the named report or the unique action, and resolves relative years at the source', () => {
  const findings = reportCorrections(body, rows, [source], '2026-01-01');
  assert.deepEqual(findings.map(f => f.articleQuote), [sourceQuote, next, date]);
  assert.ok(findings.every(f => f.matchedEvidenceId === 'E042' && f.status === 'CONTRADICTED' && f.risk === 'red'));
  assert.match(findings[0]!.recommendedAction, /远山日报/u);
  assert.match(findings[2]!.recommendedAction, /2024年3月/u);
  const fixed = body.replaceAll('海滨晚报', '远山日报').replace('今年3月', '2024年3月');
  assert.deepEqual(reportCorrections(fixed, rows, [source], '2026-01-01'), []);
  assert.deepEqual(reportCorrections(date, rows, [source], '2024-01-01'), []);
});

it('does not infer a publisher or a year from the host, retrieval date, a different story, a relay or a dated quotation', () => {
  for (const fragment of ['《海滨晚报》转引《远山日报》的报道，' + action, '今年3月起，隔壁的车站改了营业时间。',
    '2024年9月的报道写道：“' + date + '”', '《海滨晚报》报道，第二天又来了一位游客。',
    '《海滨晚报》报道，《另一日报》记者写下了这一幕，' + action]) {
    assert.deepEqual(reportCorrections(fragment, rows, [source], '2026-01-01'), []);
  }
  for (const other of [{ ...source, url: url + 'x' }, { ...source, localKind: 'material' },
    { ...source, text: content.replace(line, '') }]) assert.deepEqual(reportCorrections(body, rows, [other], '2026-01-01'), []);
  const second = { ...source, url: url + 'x', text: content.replace('远山日报', '其他日报') };
  const more = ledgerEntries(JSON.stringify({ claims: [row, { evidenceId: 'E099', source_quote: second.text, source_url: second.url }] }));
  assert.deepEqual(reportCorrections(next, more, [source, second], '2026-01-01'), []);
  assert.deepEqual(reportCorrections(body, ledgerEntries(JSON.stringify({ claims: [{ ...row, evidenceId: 'E011' }] })), [source], '2026-01-01'), []);
});
