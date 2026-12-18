import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { conflictingLedgerDates, ledgerEntries, ledgerIndex, listFactDurations, matchesLedgerEntry, verifyLedgerCandidates, type LedgerEntry } from '../src/fact-ledger-comparison.js';
import { selectLedgerCase } from '../src/fact-case-scope.js';

const row = (claim_text: string, source_quote = 'Recorded evidence.', ledgerId = 'E042'): LedgerEntry => ({
  ledgerId, claim_text, source_quote, use_boundary: '查阅原文时注意适用范围。', url: 'https://example.com/source'
});

test('only compare dates for a common subject and action, not neighbouring passengers, trips or publication dates', () => {
  const text = '陈小林9月就买好了12月3日回乡的车票。';
  const compare = (second: string) => conflictingLedgerDates(text, text,
    [row('返乡', text), row('返乡', second, 'E043')])?.map(entry => entry.date.text);
  assert.deepEqual(compare('陈小林计划回家。他原本买好了12月4日回乡的车票。'), ['12月3日', '12月4日']);
  for (const other of [
    '陈小林的同事陈小华也买好了12月4日回乡的车票。',
    '陈小华原本买好了12月4日回乡的车票。',
    '陈小林原本买好了12月4日参观展览的门票。',
    '陈小林接受了采访。12月4日的报道里提到回乡的车票。',
    '陈小林买好了12月4日回乡的车票，又买好了12月8日回乡的车票。',
  ]) assert.equal(compare(other), undefined, other);
});

test('case matching requires a unique actor/action and the corresponding label in the original', () => {
  const index = '案例 2：工人换了入口，联络领班；案例 1：工人换了入口，寻找值班电工。';
  const original = 'Case 1: the workers tried the duty electrician. In Case 2 the workers called the foreman.';
  const ledger = row(index, original);
  assert.equal(selectLedgerCase('工人换了入口，转而寻找值班电工。', ledger)?.row.source_quote,
    'Case 1: the workers tried the duty electrician.');
  assert.equal(selectLedgerCase('工人换了入口。', ledger), undefined);
  assert.equal(selectLedgerCase('案例 2 的工人寻找值班电工。', ledger), undefined);
  assert.equal(selectLedgerCase('工人寻找值班电工。', row(index, original.replace('Case 1', 'Case 3'))), undefined);
});

test('matches a translated participant count to an explicit experiment sample in the saved source', () => {
  const article = '研究对269名在职成人做了办公室任务实验。';
  const focus = '核对实验中的269人。';
  assert.deepEqual(verifyLedgerCandidates(article, focus, ['E042'], [
    row('办公室任务实验。', 'A preregistered experiment (N = 269), followed by a survey.'),
  ]), [{ ledgerId: 'E042', anchor: 'experiment (N = 269)' }]);
  for (const text of ['A preregistered experiment (N = 270).', 'The run used configuration (n = 269).']) {
    assert.deepEqual(verifyLedgerCandidates(article, focus, ['E042'], [row('办公工作。', text)]), []);
  }
});

test('台账读取保留原编号和原料，兼容历史行和来源表，跳过冲突编号', () => {
  const old = { ...row('记录为7月11日。'), evidence_id: 'E042', source_url: 'https://example.com/old' };
  const content = {
    sources: [{ source_id: 'S007', source_url: 'https://example.com/compact' }],
    claims: [
      old,
      { ...row('记录为7月12日。'), evidenceId: 'E078', source_id: 'S007' },
      { ...old, evidence_id: 'E090', evidenceId: 'E091' },
      { ...old, evidence_id: 'E091' },
      { ...old, evidence_id: 'E112', source_quote: '', verification_status: 'illustrative' },
      null
    ]
  };
  const entries = ledgerEntries(JSON.stringify(content));
  assert.deepEqual(entries, [
    { ...row('记录为7月11日。'), url: 'https://example.com/old' },
    { ...row('记录为7月12日。', 'Recorded evidence.', 'E078'), url: 'https://example.com/compact' }
  ]);
  assert.deepEqual(ledgerIndex(entries), [{ ledgerId: 'E042', claim_text: old.claim_text },
    { ledgerId: 'E078', claim_text: '记录为7月12日。' }]);
  assert.deepEqual(verifyLedgerCandidates('报告记录的日期为7月11日。', '记录日期是否为7月11日', ['E004', 'E042', 'E042'], entries),
    [{ ledgerId: 'E042', anchor: '7月11日' }]);
  assert.deepEqual(ledgerEntries('一份旧格式普通笔记'), []);
});

test('旧条目只存了一种文本时按原样保留，空条目与假设材料不参与比对', () => {
  const entries = ledgerEntries(JSON.stringify({ claims: [
    { evidence_id: 'E042', claim_text: '下达日期为6月22日。' },
    { evidence_id: 'E063', source_quote: 'Filed on March 1.' },
    { evidence_id: 'E071', source_quote: 'Filed on March 1.', verification_status: 'illustrative' },
    { evidence_id: 'E098' }
  ] }));
  assert.deepEqual(entries, [
    { ledgerId: 'E042', claim_text: '下达日期为6月22日。', source_quote: '', use_boundary: '', url: '' },
    { ledgerId: 'E063', claim_text: '', source_quote: 'Filed on March 1.', use_boundary: '', url: '' }
  ]);
  assert.deepEqual(ledgerIndex(entries), [
    { ledgerId: 'E042', claim_text: '下达日期为6月22日。' },
    { ledgerId: 'E063', claim_text: 'Filed on March 1.' }
  ]);
  const ids = entries.map(entry => entry.ledgerId);
  assert.deepEqual(verifyLedgerCandidates('他在3月1日提交文件。', '核对文件提交日期', ids, entries),
    [{ ledgerId: 'E063', anchor: 'March 1' }]);
  assert.deepEqual(verifyLedgerCandidates('在6月22日下达。', '核对下达日期', ids, entries),
    [{ ledgerId: 'E042', anchor: '6月22日' }]);
  const [claimOnly, sourceOnly] = entries;
  assert.ok(claimOnly && sourceOnly);
  assert.equal(matchesLedgerEntry(claimOnly, claimOnly), true);
  assert.equal(matchesLedgerEntry(sourceOnly, sourceOnly), true);
  assert.equal(matchesLedgerEntry({ ...claimOnly, source_quote: '改写后的引句' }, claimOnly), false);
  assert.equal(matchesLedgerEntry({ ...sourceOnly, use_boundary: '改写后的限定' }, sourceOnly), false);
  assert.equal(matchesLedgerEntry({ ...sourceOnly, url: '/new' }, sourceOnly), false);
  assert.equal(matchesLedgerEntry({ ...sourceOnly, claim_text: '新增的总结' }, sourceOnly), false);
  assert.equal(matchesLedgerEntry({ ...sourceOnly, ledgerId: 'E042' }, sourceOnly), false);
  assert.equal(matchesLedgerEntry(sourceOnly, undefined), false);
});

test('核实数字包含边界和单位，日期及数字写法可等价', () => {
  const quantify = (articleQuote: string, claimText: string, claim_text: string, source_quote?: string) =>
    verifyLedgerCandidates(articleQuote, claimText, ['E042'], [row(claim_text, source_quote)]);
  assert.deepEqual(quantify('法庭罚款五千美元。', '罚款五千美元', 'The court ordered a $5,000 sanction.'), [
    { ledgerId: 'E042', anchor: '$5,000' }
  ]);
  assert.deepEqual(quantify('法院于6月22日宣布结果。', '结果日期6月22日', 'The decision of June 22, 2023.'), [
    { ledgerId: 'E042', anchor: 'June 22, 2023' }
  ]);
  assert.deepEqual(quantify('法院于6月22日宣布结果。', '结果日期6月22日', '2023年6月2日宣布。'), []);
  assert.deepEqual(quantify('共有54个人参加脑电实验。', '脑电实验共有54人', '共有154人参与脑电实验。'), []);
  assert.deepEqual(quantify('运输重量5公斤。', '运输重量5公斤', '运输重量5克。'), []);
  assert.deepEqual(quantify('运费5000美元。', '运费5000美元', '运费5000美分。'), []);
  assert.deepEqual(quantify('运费50,000美元。', '运费50,000美元', '运费5万美元。'), [
    { ledgerId: 'E042', anchor: '5万美元' }
  ]);
  assert.deepEqual(quantify('设备报告的量是5公斤。', '5公斤', '设备代码AB5kg。'), []);
  assert.deepEqual(quantify('该指标净增5%。', '指标增幅5%', '该指标净增-5%。'), []);
});

test('统计分母可以留给比对，同值的其他统计及原句附带数字不足以分流', () => {
  const articleQuote = '78%的员工自己携带AI工具。79%的企业领导已经部署AI。';
  const focus = '核实78%的统计分母';
  const select = (candidate: LedgerEntry) => verifyLedgerCandidates(articleQuote, focus, ['E042'], [candidate]);
  assert.deepEqual(select(row('78%的AI使用者自己携带AI工具。')), [{ ledgerId: 'E042', anchor: '78%' }]);
  assert.deepEqual(select(row('78%的员工月薪提高。')), []);
  assert.deepEqual(select(row('78%的员工月薪提高。79%的企业领导自己携带AI工具。')), []);
  assert.deepEqual(select(row('79%的企业领导已经部署AI。')), []);
  assert.deepEqual(select(row('178%的员工自己携带AI工具。')), []);
  assert.deepEqual(select(row('78个员工自己携带AI工具。')), []);
});

test('约数时长只按相同单位与叙述对象匹配，不把估计值当成精确值', () => {
  const draft = '描图机几分钟描完这份图纸。';
  const focus = '描完图纸用了几分钟';
  const check = (source: string) => verifyLedgerCandidates(draft, focus, ['E042'], [row(source)]);
  assert.deepEqual(check('描图机数分钟就能描完图纸。'), [{ ledgerId: 'E042', anchor: '数分钟' }]);
  assert.deepEqual(check('描图机用了几个小时才描完图纸。'), []);
  assert.deepEqual(check('描图机用了五分钟才描完图纸。'), []);
  assert.deepEqual(check('电池安装需要几分钟。'), []);
  assert.deepEqual(listFactDurations('数周、几分钟、几个小时和三个小时').map(item => item.key),
    ['approx:weeks', 'approx:minutes', 'approx:hours', 'hours:3']);
});

test('专名需要事实语境，逐字引语支持标点及大小写等价', () => {
  const select = (draft: string, focus: string, candidate: LedgerEntry) =>
    verifyLedgerCandidates(draft, focus, ['E042'], [candidate]);
  assert.deepEqual(select('Arcadia研究所放弃了脑电实验。', 'Arcadia研究所的实验进度', row('ARCADIA研究所计划继续脑电实验。')),
    [{ ledgerId: 'E042', anchor: 'ARCADIA研究所' }]);
  assert.deepEqual(select('Arcadia研究所放弃了脑电实验。', 'Arcadia研究所的实验进度', row('Arcadia研究所发布财政章程。')), []);
  assert.deepEqual(select('Arcadia研究所的脑电实验共有55人参与。', 'Arcadia研究所脑电实验参与人数55人', row('Arcadia研究所的脑电实验有54人参与。')),
    [{ ledgerId: 'E042', anchor: 'Arcadia研究所' }]);
  assert.deepEqual(select('法官的原话是「Double‑Down」。', '法官原话用 “Double-Down”', row('The order says “double down”.')),
    [{ ledgerId: 'E042', anchor: 'double down' }]);
  assert.deepEqual(select('法官宣布了这一说法。', '法官原话是 double down', row('The judge says “double down”.')), []);
  assert.deepEqual(select('法官原话称“F.3d”。', '法官说法中的“F.3d”原话', row('The line contains FF.3dx.')), []);
});

const replayPath = '.tmp/rc122-probe/ws.sqlite3';
test('原样回放旧台账和正文，C016 须取同段连续原句', { skip: !existsSync(replayPath) }, () => {
  const db = new DatabaseSync(replayPath, { readOnly: true });
  try {
    const lookup = db.prepare('SELECT content FROM artifact_versions WHERE id = ?');
    const getContent = (id: string) => String(lookup.get(id)?.content);
    const run = 'd2477489-6776-4f6e-b0bc-1267bfce53f9';
    const event = db.prepare(`SELECT payload_json FROM events WHERE run_id = ? AND type = 'tool.completed'
      AND json_extract(payload_json,'$.result.toolName') = 'prepare_fact_check' LIMIT 1`).get(run);
    assert.ok(event);
    const { bodyVersionId, evidenceVersionId, claims } = (JSON.parse(String(event.payload_json))).result.result as {
      bodyVersionId: string; evidenceVersionId: string;
      claims: { claimId: string; articleQuote: string; claimText: string }[];
    };
    const body = getContent(bodyVersionId);
    const entries = ledgerEntries(getContent(evidenceVersionId));
    assert.equal(entries.length, 13);
    assert.equal(ledgerIndex(entries).length, 13);
    const verify = (claimId: string, evidence: string, article?: string, rows = entries) => {
      const claim = claims.find(c => c.claimId === claimId)!;
      return verifyLedgerCandidates(article ?? claim.articleQuote, claim.claimText, [evidence], rows);
    };
    for (const [claimId, ledgerId] of [['C001', 'E011'], ['C005', 'E011'], ['C012', 'E012'],
      ['C013', 'E013'], ['C015', 'E003']] as const) {
      const hits = verify(claimId, ledgerId);
      assert.equal(hits[0]?.ledgerId, ledgerId, claimId);
      const entry = entries.find(e => e.ledgerId === ledgerId)!;
      assert.ok([entry.claim_text, entry.source_quote].some(source => source.includes(hits[0]!.anchor)), claimId);
    }
    for (const claimId of ['C006', 'C008', 'C007', 'C010']) assert.deepEqual(verify(claimId, 'E011'), [], claimId);
    assert.deepEqual(verify('C014', 'E012'), []);
    const study = body.split(/\r?\n\r?\n/u).find(paragraph => paragraph.includes('潜在认知成本'));
    assert.ok(study?.includes('MIT媒体实验室') && study.includes('54个人'));
    assert.deepEqual(verify('C016', 'E003'), []);
    assert.equal(verify('C016', 'E003', study)[0]?.ledgerId, 'E003');
    const fewerDetails = entries.map(entry => entry.ledgerId !== 'E003' ? entry : {
      ...entry, claim_text: 'MIT媒体实验室开展实验，共有54人参与写作。', source_quote: 'The study involved 54 people.'
    });
    assert.equal(verify('C015', 'E003', undefined, fewerDetails)[0]?.ledgerId, 'E003');
  } finally {
    db.close();
  }
});
