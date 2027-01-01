import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { ModelProviderBase, type ModelRequest, type ProviderStreamEvent } from '../../runtime/llm/src/index.js';
import { openWorkspaceStorage } from '../../storage/src/index.js';
import { WritingApplicationService } from '../src/index.js';
import { factPreparation } from '../src/fact-context.js';
import { deliveredFactArtifacts } from '../src/workflow-tools.js';
import { choosePublicationCandidate, savePublicationCandidates } from '../src/publication-choice.js';
import { factInputForModel } from './helpers/fact-judgment-wire.js';

type Question = { claimId: string; articleQuote: string; claimText: string; titleClaim?: boolean; adviceContext?: string;
  evidence: { id: string; source_quote?: string }[] };
const library = '市图书馆上月共登记120人，其中东区分馆45人。';
const title = '市图书馆共登记120人，东区分馆登记45人';
const ledgerRow = (evidence_id: string, source_quote: string) => ({
  evidence_id, source_quote, claim_text: source_quote, source_title: '市图书馆简讯', source_publisher: '市图书馆',
  source_url: 'https://example.org/' + evidence_id, accessed_at: '2026-04-01', reliability: 'high', claim_type: 'number',
  use_boundary: '仅适用本馆', verification_status: 'verified',
});
const supported = (g: Question, ref = g.evidence[0]!) => ({
  claimId: g.claimId, status: 'SUPPORTED', important: false, evidenceIds: [ref.id],
  summary: '对应原句已找到。', action: '无需修改。',
  ...(g.titleClaim ? { titleEvidence: { evidenceId: ref.id, sourceQuote: ref.source_quote } } : {}),
});
const unknown = (g: Question) => ({ claimId: g.claimId, status: 'UNSUPPORTED', important: false,
  evidenceIds: g.evidence.map(e => e.id), summary: '尚无足够依据。', action: '核对原始记录。' });

function fixture(t: TestContext, text: string, sources: ReturnType<typeof ledgerRow>[]) {
  const workspacePath = mkdtempSync(join(tmpdir(), 'wa-recheck-flow-'));
  const storage = openWorkspaceStorage({ workspacePath });
  t.after(() => { storage.close(); rmSync(workspacePath, { recursive: true, force: true }); });
  const projectId = 'library', sessionId = 'reading', actor = { kind: 'user', id: 'reader' } as const;
  storage.createProject({ operationId: 'create', projectId, name: projectId, actor, mode: 'quick' });
  const project = () => storage.inspectProject(projectId)!;
  const write = (kind: 'body' | 'evidence', content: string) => {
    const saved = storage.commitArtifactVersion({ projectId, actor, kind, content, logicalKey: 'main',
      reason: 'manual', expectedProjectRevision: project().revision, operationId: 'write-' + project().revision,
      baseVersionId: kind === 'body' ? project().latestBodyVersionId : project().currentEvidenceVersionId });
    assert.ok(saved.ok);
    return saved.result.versionId;
  };
  const bodyVersionId = write('body', '# ' + title + '\n\n' + text);
  write('evidence', JSON.stringify({ claims: sources }));
  storage.createSession({ projectId, sessionId, purpose: 'test' });
  const select = (headline: string, copy: string | null = null) => {
    const saved = savePublicationCandidates(storage, projectId, 'titles-' + project().revision, project().latestBodyVersionId!,
      [{ title: headline, rationale: '切合正文', opening: null, distributionCopy: copy }], undefined, '拟标题');
    choosePublicationCandidate(storage, projectId, 'choose-' + project().revision,
      copy ? '标题和配文都选第一个' : '选第一个', saved.id, 1);
  };
  const run = async (claims: object[], respond: (batch: Question[], turn: number) => unknown) => {
    const batches: Question[][] = [];
    class Provider extends ModelProviderBase {
      constructor() { super('isolated', 'test', { protocol: 'mock', streaming: 'supported', tools: 'supported', usage: 'unknown' }); }
      protected async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
        const input = factInputForModel(request.messages[1]!.content);
        const output = input.factPhase === 'extract'
          ? { claims, noFactualClaimsReason: claims.length ? '' : '未提取新事实。' }
          : respond(input.claims, batches.push(input.claims));
        yield { type: 'text_delta', delta: typeof output === 'string' ? output : JSON.stringify(input.factPhase === 'extract' ? output : { judgments: output }) };
        yield { type: 'completed', finishReason: 'stop' };
      }
    }
    const service = new WritingApplicationService({ storage, provider: new Provider() });
    const result = await service.runFactCheck({ projectId, sessionId, operationId: 'run-' + project().revision,
      expectedProjectRevision: project().revision, model: 'offline', parameters: {} });
    assert.ok(result.ok, JSON.stringify({ batches: batches.map(batch => batch.map(g => g.evidence.map(e => e.id))),
      failure: storage.listRunEvents(result.runId).at(-1)?.payload }));
    const report = storage.getFactCheckStatus(projectId).assessment!;
    const publish = () => service.exportPublication({ projectId, actor, operationId: 'save-' + project().revision,
      expectedProjectRevision: project().revision, bodyVersionId: project().latestBodyVersionId!,
      factSnapshotId: report.snapshotId, format: 'txt' });
    return { batches, report, publish, runId: result.runId };
  };
  return { run, select, storage, projectId, workspacePath, restore() {
    const baseVersionId = write('body', '暂时替换正文。');
    const saved = storage.rollbackArtifactVersion({ projectId, actor, operationId: 'restore',
      expectedProjectRevision: project().revision, kind: 'body', logicalKey: 'main', baseVersionId,
      targetVersionId: bodyVersionId, reason: '回退正文' });
    assert.ok(saved.ok);
    assert.notEqual(project().latestBodyVersionId, bodyVersionId);
  } };
}

test('a linked contrast cannot import the other speaker’s action into the headline or the body', async t => {
  const text = '司机刘某说：“有些车队组织了培训，但我们车队一直没有。”';
  const later = '乘客的订单照常送到。';
  const f = fixture(t, text + '\n\n' + later, [ledgerRow('E042', text), ledgerRow('E077', later)]);
  const headline = '刘某的车队没组织培训，订单却照常送到';
  f.select(headline);
  const { batches } = await f.run([
    { paragraphId: 'T', bodyParagraphId: 'P2', claimText: '司机刘某所在车队曾组织培训但并未落实', matchedEvidenceIds: ['E042'] },
    { paragraphId: 'T', bodyParagraphId: 'P3', claimText: '乘客的订单照常送到', matchedEvidenceIds: ['E077'] },
  ], batch => batch.map(g => unknown(g)));
  const [first, second] = batches[0]!;
  assert.equal(first?.articleQuote, headline);
  assert.equal(first?.claimText, '刘某的车队没组织培训');
  assert.equal(first?.evidence[0]?.id, 'E042');
  assert.equal(second?.claimText, '乘客的订单照常送到');
  assert.equal(second?.evidence[0]?.id, 'E077');
});

test('a single body contrast keeps both speakers and the negation when extraction swaps them', async t => {
  const text = '小陈说：“其他班组试了新的排班表，但我们组从未试过。”';
  const f = fixture(t, text, [ledgerRow('E042', text)]);
  f.select('值夜班的日子');
  const { batches } = await f.run([
    { paragraphId: 'P2', claimText: '小陈所在小组试过新排班表但没有沿用', matchedEvidenceIds: ['E042'] },
  ], batch => batch.map(g => unknown(g)));
  const item = batches.flat().find(row => row.articleQuote === text);
  assert.equal(item?.claimText, text);
  assert.equal(item?.evidence[0]?.id, 'E042');
});

test('a headline that reverses the subject’s denial still checks the actual headline, not the safer body', async t => {
  const text = '领队说：“有些队伍去了外地，但我们队没有出发。”';
  const f = fixture(t, text, [ledgerRow('E042', text)]);
  const headline = '领队带队去了外地';
  f.select(headline);
  const { batches, report } = await f.run([
    { paragraphId: 'T', bodyParagraphId: 'P2', claimText: '领队说他们没有出发', matchedEvidenceIds: ['E042'] },
  ], batch => batch.map(g => unknown(g)));
  assert.equal(batches[0]![0]?.claimText, headline);
  assert.ok(report.blockers.length);
});

test('splitting a date into a body check keeps the event as the title claim, without treating advice as a reported demand', async t => {
  const text = '3月6日，市图书馆新增120个夜读座位。';
  const f = fixture(t, text, [ledgerRow('E042', text)]);
  const headline = '市图书馆新增120个夜读座位，服务要跟上晚班读者的作息';
  f.select(headline);
  const { batches, report } = await f.run([
    { paragraphId: 'T', bodyParagraphId: 'P2', claimText: text, matchedEvidenceIds: ['E042'] },
  ], batch => batch.map(g => supported(g)));
  const claims = batches.flat();
  assert.equal(claims.find(c => c.titleClaim)?.articleQuote, headline);
  assert.equal(claims.find(c => c.titleClaim)?.claimText, '市图书馆新增120个夜读座位');
  assert.equal(claims.find(c => c.titleClaim)?.evidence[0]?.id, 'E042');
  assert.equal(claims.find(c => !c.titleClaim)?.articleQuote, text);
  assert.deepEqual(report.blockers, []);
});

test('a question with two independently located premises keeps the split amount on its own body sentence', async t => {
  const original = '市交通局表示，“夜班车”票价上月已降低到2元。';
  const next = '末班接驳要提前一小时预约，郊区乘客仍赶不上末班车。';
  const f = fixture(t, original + '\n\n' + next, [ledgerRow('E042', original), ledgerRow('E077', next)]);
  const headline = '夜班车降价了，郊区乘客为何仍赶不上末班车';
  f.select(headline);
  const { batches, report } = await f.run([
    { paragraphId: 'T', bodyParagraphId: 'P2', claimText: '夜班车票价降到2元', matchedEvidenceIds: ['E042'] },
    { paragraphId: 'T', bodyParagraphId: 'P3', claimText: '夜班车降价后，' + next, matchedEvidenceIds: ['E077'] },
  ], batch => batch.map(g => g.evidence.length && !g.claimText.includes('郊区') ? supported(g) : unknown(g)));
  const checks = batches.flat();
  assert.equal(checks.find(g => g.titleClaim)?.claimText, '夜班车降价了');
  assert.ok(checks.some(g => !g.titleClaim && g.articleQuote === original));
  assert.ok(checks.some(g => g.titleClaim && g.articleQuote === headline && g.claimText.includes('郊区')));
  assert.ok(report.blockers.length);
});

test('another action involving the same subject cannot stand in for a question premise', async t => {
  const text = '“慢行桥”上月已维修3次。';
  const other = '管理单位昨天已向上级部门正式提交全部维修记录。';
  const f = fixture(t, text + '\n\n' + other, [ledgerRow('E042', text), ledgerRow('E077', other)]);
  const headline = '慢行桥修了再修，为何施工方拒绝夜间维修';
  f.select(headline);
  const { batches, report } = await f.run([
    { paragraphId: 'T', bodyParagraphId: 'P2', claimText: '慢行桥维修3次', matchedEvidenceIds: ['E042'] },
    { paragraphId: 'T', bodyParagraphId: 'P3', claimText: '慢行桥的' + other, matchedEvidenceIds: ['E077'] },
  ], batch => batch.map(unknown));
  assert.ok(batches.flat().some(g => g.titleClaim && g.claimText === headline));
  assert.ok(report.blockers.length);
});

test('after a date split, an editorial priority does not become an official action', async t => {
  const event = '市图书馆恢复夜间借阅';
  const fact = '3月6日，' + event + '。';
  const advice = '读者的借阅记录出了错，还要回到值班表上查。';
  const f = fixture(t, fact + advice, [ledgerRow('E042', fact)]);
  const headline = event + '之后，先查谁漏登了借阅记录';
  f.select(headline);
  const { batches, report } = await f.run([
    { paragraphId: 'T', bodyParagraphId: 'P2.1', claimText: fact, matchedEvidenceIds: ['E042'] },
  ], batch => batch.map(g => g.evidence.length ? supported(g) : unknown(g)));
  const row = batches.flat().find(g => g.titleClaim)!;
  assert.equal(row.claimText, event);
  assert.equal(row.articleQuote, headline);
  assert.equal(row.adviceContext, advice);
  assert.equal(row.evidence[0]?.id, 'E042');
  assert.ok(batches.flat().some(g => !g.titleClaim && g.articleQuote === fact));
  assert.deepEqual(report.blockers, []);
});

test('an official priority, completed step or unsupported title still requires its own evidence', async t => {
  const event = '市图书馆恢复夜间借阅';
  const fact = '3月6日，' + event + '。';
  for (const tail of ['馆长要求先查谁在加班', '先查了谁在加班', '工作人员已先查谁在加班',
    '先查谁在加班再发补贴', '先查谁漏登了借阅记录']) {
    const f = fixture(t, fact, [ledgerRow('E042', fact)]);
    const headline = event + '之后，' + tail;
    f.select(headline);
    const { batches, report } = await f.run([
      { paragraphId: 'T', bodyParagraphId: 'P2', claimText: fact, matchedEvidenceIds: ['E042'] },
    ], batch => batch.map(g => g.titleClaim ? unknown(g) : supported(g)));
    const row = batches.flat().find(g => g.titleClaim)!;
    assert.equal(row.claimText, headline);
    assert.equal(row.adviceContext, undefined);
    assert.ok(report.blockers.length);
  }
});

test('adding a year in the extracted title fact cannot make a linked day disappear from review', async t => {
  const text = '3月5日，市图书馆开始预约；3月6日，市图书馆新增120个夜读座位。';
  const f = fixture(t, text, [ledgerRow('E042', text)]);
  f.select('市图书馆新增120个夜读座位，读者怎样预约');
  const { batches } = await f.run([
    { paragraphId: 'T', bodyParagraphId: 'P2', claimText: '2026年3月6日，市图书馆新增120个夜读座位。', matchedEvidenceIds: ['E042'] },
  ], batch => batch.map(g => supported(g)));
  assert.equal(batches.flat().find(c => !c.titleClaim)?.articleQuote, text);
});

test('a title premise without admissible evidence stays blocked even if the editorial advice is separated', async t => {
  const text = '3月6日，市图书馆恢复夜间借阅。';
  const f = fixture(t, text, [ledgerRow('E042', text)]);
  const headline = '市图书馆恢复夜间借阅，服务应该跟上晚班读者的作息';
  f.select(headline);
  const { batches, report } = await f.run([
    { paragraphId: 'T', bodyParagraphId: 'P2', claimText: text, matchedEvidenceIds: ['E042'] },
  ], batch => batch.map(g => g.titleClaim ? unknown(g) : supported(g)));
  assert.equal(batches.flat().find(c => c.titleClaim)?.claimText, '市图书馆恢复夜间借阅');
  assert.ok(report.blockers.length);
});

test('a reported requirement in a title still needs proof after splitting the body date', async t => {
  const text = '3月6日，市图书馆恢复夜间借阅。';
  const f = fixture(t, text, [ledgerRow('E042', text)]);
  const headline = '市图书馆恢复夜间借阅，馆长要求分馆也要延时开放';
  f.select(headline);
  const { batches, report } = await f.run([
    { paragraphId: 'T', bodyParagraphId: 'P2', claimText: text, matchedEvidenceIds: ['E042'] },
  ], batch => batch.map(g => g.titleClaim ? unknown(g) : supported(g)));
  assert.equal(batches.flat().find(c => c.titleClaim)?.claimText, headline);
  assert.ok(report.blockers.length);
});

test('two title checks only receive admissible ledger entries and can submit their last delivered reference', async t => {
  const ids = Array.from({ length: 10 }, (_, i) => 'E0' + (41 + i));
  const f = fixture(t, library, ids.map(id => ledgerRow(id, library)));
  const { batches, report } = await f.run([
    { paragraphId: 'T', bodyParagraphId: 'P2', claimText: '市图书馆共登记120人', matchedEvidenceIds: ids.slice(0, 6) },
    { paragraphId: 'T', bodyParagraphId: 'P2', claimText: '东区分馆登记45人', matchedEvidenceIds: ids.slice(6) },
  ], batch => batch.map(g => supported(g, g.evidence.find(e => e.id === 'E049') ?? g.evidence.at(-1)!)));
  assert.deepEqual(batches.map(b => b.length), [2]);
  assert.deepEqual(batches[0]![0]!.evidence.map(e => e.id), ids.slice(0, 8));
  assert.deepEqual(batches[0]![1]!.evidence.map(e => e.id), [...ids.slice(6), ...ids.slice(0, 4)]);
  assert.deepEqual(report.blockers, []);
});

test('readiness checks the dispatched manuscript heading only while the automatic selection still matches', async t => {
  const { run, storage, projectId } = fixture(t, library, [ledgerRow('E042', library)]);
  const { runId } = await run([
    { paragraphId: 'T', bodyParagraphId: 'P2', claimText: '市图书馆共登记120人', matchedEvidenceIds: ['E042'] },
  ], batch => batch.map(g => supported(g)));
  const current = storage.inspectProject(projectId)!;
  const body = storage.getArtifactVersion(current.latestBodyVersionId!)!;
  const evidence = storage.getArtifactVersion(current.currentEvidenceVersionId!)!;
  const binding = { body, evidence, titleVersionId: null };
  const prepared = factPreparation(storage, runId, binding)!;
  assert.ok(prepared.defaultTitleContent);
  const check = (patch: { finalTitle?: string; titleVersionId?: string } = {}, plan = prepared) =>
    deliveredFactArtifacts(storage, projectId, runId, { ...binding, ...patch }, plan);
  assert.deepEqual(check(), [body.id, evidence.id]);
  assert.deepEqual(check({ finalTitle: '已改为其他标题' }), []);
  assert.deepEqual(check({ titleVersionId: 'different-version' }), []);
  assert.deepEqual(check({}, { ...prepared, defaultTitleContent: '另一个标题' }), []);
});

test('only the misquoted title is sent back, then either rechecked or blocked with no silent reassignment', async t => {
  const alternate = '其他分馆登记120人。';
  for (const correct of [false, true]) {
    const f = fixture(t, library, [ledgerRow('E042', library), ledgerRow('E077', alternate)]);
    const { batches, report, publish } = await f.run([
      { paragraphId: 'T', bodyParagraphId: 'P2', claimText: '市图书馆共登记120人', matchedEvidenceIds: ['E042', 'E077'] },
      { paragraphId: 'P2', claimText: '东区分馆登记45人', separateBodyFact: true, matchedEvidenceIds: ['E042'] },
    ], (groups, turn) => groups.map(g => {
      const row = supported(g);
      if (g.titleClaim && (!correct || turn === 1)) row.evidenceIds = ['E077'];
      return row;
    }));
    assert.deepEqual(batches.map(b => b.map(g => g.claimId)), [['C001', 'C002'], ['C001']]);
    assert.deepEqual(report.blockers, correct ? [] : ['C001']);
    const file = publish();
    if (correct) {
      assert.ok(file.ok);
      assert.ok(readFileSync(join(f.workspacePath, file.result.relativePath), 'utf8').includes(library));
    } else {
      assert.ok(!file.ok);
      assert.equal(file.code, 'FACT_GATE_NOT_PASSED');
    }
  }
});

const firstTitle = '图书馆的借阅卡都发给了谁';
const secondTitle = '东区读者在图书馆的一天';
const bodyClaim = { paragraphId: 'P2', claimText: library, matchedEvidenceIds: ['E042'] };

test('an unchanged selected title rechecks the same facts independently and never copies a passing verdict', async t => {
  const text = '3月6日，市图书馆新增120个夜读座位。';
  const f = fixture(t, text, [ledgerRow('E042', text)]);
  f.select('市图书馆新增120个夜读座位，夜班读者怎样预约');
  const first = await f.run([
    { paragraphId: 'T', bodyParagraphId: 'P2', claimText: text, matchedEvidenceIds: ['E042'] },
  ], batch => batch.map(g => supported(g)));
  assert.ok(first.publish().ok);
  const next = await f.run([], batch => batch.map(g => g.titleClaim ? unknown(g) : supported(g)));
  assert.equal(next.batches.flat().length, 2);
  assert.deepEqual(next.batches, first.batches);
  assert.notEqual(next.report.snapshotId, first.report.snapshotId);
  assert.deepEqual(next.report.blockers, ['C001']);
  assert.equal(next.publish().ok, false);
});

test('a different selection or copy requires fresh extraction even after an all-green check', async t => {
  const f = fixture(t, library, [ledgerRow('E042', library)]);
  f.select(title, '初版');
  const initial = await f.run([{ ...bodyClaim, paragraphId: 'T', bodyParagraphId: 'P2' }], b => b.map(g => supported(g)));
  assert.equal(initial.report.status, 'passed');
  f.select(title, '新版');
  const next = await f.run([bodyClaim], b => b.map(g => supported(g)));
  assert.deepEqual(next.batches.flat().map(g => g.articleQuote), [library]);
});

for (const edit of ['title', 'copy', 'rollback'] as const) {
  test('body follow-up survives ' + edit + ' even when omitted by extraction, then stays resolved', async t => {
    const f = fixture(t, library, [ledgerRow('E042', library)]);
    f.select(firstTitle, '看一看办卡人数。');
    const initial = await f.run([bodyClaim], batch => batch.map(unknown));
    assert.equal(initial.report.payload.claims[0]?.status, 'UNSUPPORTED');
    if (edit === 'rollback') f.restore();
    f.select(edit === 'title' ? secondTitle : firstTitle, edit === 'copy' ? '到东区走一走。' : '看一看办卡人数。');
    const current = await f.run([], batch => batch.map(g => supported(g)));
    assert.deepEqual(current.batches.map(batch => batch.map(g => g.articleQuote)), [[library]]);
    assert.equal(current.report.payload.claims[0]?.matchedEvidenceId, 'E042');
    assert.equal(current.report.payload.claims[0]?.status, 'SUPPORTED');
    assert.ok(current.publish().ok);
    f.select(firstTitle, '看一看办卡人数。');
    const back = await f.run([], batch => batch.map(unknown));
    assert.deepEqual(back.batches.flat(), []);
  });
}

test('a change of title that explicitly resolves a pending body fact stays resolved on switching back', async t => {
  const f = fixture(t, library, [ledgerRow('E042', library)]);
  f.select(firstTitle);
  await f.run([bodyClaim], batch => batch.map(unknown));
  f.select(secondTitle);
  await f.run([{ ...bodyClaim, claimText: library.slice(0, -1) }], batch => batch.map(g => supported(g)));
  f.select(firstTitle);
  const result = await f.run([], batch => batch.map(unknown));
  assert.deepEqual(result.batches.flat(), []);
});

test('new evidence found on re-extraction survives the same punctuation match used for deduplication', async t => {
  const f = fixture(t, library, [ledgerRow('E042', library)]);
  await f.run([{ ...bodyClaim, matchedEvidenceIds: [] }], batch => batch.map(unknown));
  const current = await f.run([{ ...bodyClaim, claimText: library.slice(0, -1) }], batch =>
    batch.map(g => g.evidence.length ? supported(g) : unknown(g)));
  assert.deepEqual(current.batches.map(batch => batch.map(g => g.evidence.map(e => e.id))), [[['E042']]]);
  assert.equal(current.report.payload.claims[0]?.matchedEvidenceId, 'E042');
});

test('a previous compound check subsumes narrower re-extractions but keeps other actions on the same line', async t => {
  const datePoint = '3月17日，市图书馆已恢复夜间借阅';
  const notice = datePoint + '，读者服务部已向当地读者发出通知。';
  const text = '早班取消，' + notice;
  const f = fixture(t, '2026年春，海州启动新一轮便民服务。\n\n' + text, [
    ledgerRow('E042', '3月17日市图书馆向读者介绍借阅服务。'),
    ledgerRow('E077', '3月17日，读者服务部已向当地读者发出通知。'),
  ]);
  const prior = { paragraphId: 'P3', claimText: notice.replace('部已', '部'), matchedEvidenceIds: ['E042'] };
  await f.run([prior], batch => batch.map(g => ({ ...unknown(g), partial: true, gapQuote: datePoint,
    uncoveredPoint: '恢复夜间借阅的日期。', supplementQuery: '市图书馆恢复夜间借阅的日期' })));
  const fresh = [
    { ...prior, claimText: '2026年' + datePoint },
    { ...prior, claimText: '读者服务部已向海州当地读者发出通知。', matchedEvidenceIds: ['E077'] },
    { ...prior, claimText: '早班取消。', matchedEvidenceIds: [] },
  ];
  const next = await f.run(fresh, batch => batch.map(unknown));
  assert.deepEqual(next.batches.flat().map(g => g.claimText), [prior.claimText, '早班取消。']);
  assert.deepEqual(next.batches[0]![0]!.evidence.map(e => e.id), ['E042', 'E077']);
});

test('two independent facts on one line never collapse just because they share a date or subject', async t => {
  const text = '3月17日，市图书馆登记120人，市图书馆注销45人。';
  const f = fixture(t, text, [ledgerRow('E042', text)]);
  const first = { ...bodyClaim, claimText: '3月17日，市图书馆登记120人。' };
  const other = { ...bodyClaim, claimText: '3月17日，市图书馆注销45人。' };
  await f.run([first], batch => batch.map(unknown));
  const next = await f.run([first, other], batch => batch.map(unknown));
  assert.deepEqual(next.batches.flat().map(g => g.claimText), [first.claimText, other.claimText]);
});
