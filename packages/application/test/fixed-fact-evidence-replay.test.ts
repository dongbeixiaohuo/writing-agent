import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { WritingApplicationService } from '../src/index.js';
import { validateFixedFactSubmission } from '../src/fixed-fact-check.js';
import { searchOriginals } from '../src/fact-evidence-windows.js';
import { copyFactReplay, FactReplayProvider, replayJudgment } from './helpers/fixed-fact-replay.js';
import { dispatchedFactGroups } from './helpers/fact-judgment-wire.js';
for (const alternative of [false, true]) test('第2组：真实原稿、逐条判断、来源追溯' + (alternative ? '（等价回执与改写查询）' : ''), async t => {
  const f = await copyFactReplay(),
    s = f.storage;
  t.after(() => f.cleanup());
  const provider = new FactReplayProvider(alternative ? ' court order original source' : '');
  const db = new DatabaseSync(s.databasePath);
  if (alternative) {
    for (const id of ['chatcmpl-tool-96211764d967e664', 'call_b2745bea574044fba3902bb8']) {
      assert.equal(db.prepare("DELETE FROM events WHERE run_id=? AND type='tool.completed' AND json_extract(payload_json,'$.callId')=?").run(f.sourceRunId, id).changes, 1);
    }
  }
  db.close();
  let network = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    network++;
    throw Error('unexpected search');
  });
  const app = new WritingApplicationService({
    storage: s,
    provider,
    factSearchConfiguration: () => ({
      parallelEnabled: false,
      tavilyEnabled: true,
      authorizationMode: 'enabled_services',
      getTavilyKey: async () => 'offline-fixture'
    })
  });
  const e = app.enterFactCheck({
    mode: 'recheck',
    projectId: f.projectId,
    sessionId: f.sessionId,
    model: 'offline',
    parameters: {},
    operationId: 'replay-recheck',
    expectedProjectRevision: s.inspectProject(f.projectId)!.revision
  });
  assert.ok(e?.handle);
  const result = await e.handle.result;
  const events = s.listRunEvents(e.run.id);
  const completed = (name: string) => events.filter(ev => ev.type === 'tool.completed' && (ev.payload.result as any).toolName === name);
  assert.equal(result.ok, true, JSON.stringify(events.slice(-3).map(ev => [ev.type, ev.payload.error ?? (ev.payload.result as any)?.error])));
  assert.equal(network, 0);
  assert.equal(provider.requests.length, 2);
  const lengths = provider.requests.map(r => r.messages.reduce((n, m) => n + m.content.length, 0));
  assert.ok(lengths.every(n => n <= 20_000));
  assert.ok(provider.requests.every(r => !r.tools?.length && r.messages.length === 2 && r.messages.every(m => ['system', 'user'].includes(m.role))));
  const imported = (completed('import_fact_source_rows')[0]!.payload.result as any).result;
  assert.equal(imported.cacheHit, true);
  assert.equal(imported.quotaCharged, false);
  assert.ok(imported.rows.length > 0 && imported.rows.every((w: any) => w.sourceRunId === f.sourceRunId));
  const [prepare] = completed('prepare_fact_check');
  const p = (prepare!.payload.result as any).result;
  assert.equal(p.claims.length, 3);
  const report = (completed('submit_fact_check')[0]!.payload.result as any).result;
  const saved = s.getFactCheckAssessment(report.snapshotId)!.payload.claims;
  const request = provider.requests[1]!;
  const groups = dispatchedFactGroups(events, request.requestId, request.messages[1]!.content) as any[];
  assert.deepEqual(saved.map(c => c.status), ['CONTRADICTED', 'SUPPORTED', 'CONTRADICTED'], JSON.stringify(groups.map((g: any) => g.evidence.map((v: any) => [v.sourceCallId, v.resultNumber, v.text.slice(0, 50)]))));
  assert.match(saved[0]!.recommendedAction, /宣誓书/);
  assert.match(saved[2]!.recommendedAction, /AI使用者/);
  assert.ok(groups[2].evidence.some((v: any) => /78%\)?\s+of employees/i.test(v.text)), '保留另一种分母的摘录 ' + JSON.stringify(groups[2].evidence.map((v: any) => [v.sourceCallId, v.resultNumber, v.text.match(/78%.{0,45}/i)?.[0]])));
  const originals = searchOriginals(s, f.sourceRunId);
  const negatives = originals.filter(r => r.sourceCallId === 'call_1cf29b06effb442bbb1b7048' && [2, 3].includes(r.resultNumber) || r.sourceCallId === 'chatcmpl-tool-b68123246467760a' && r.resultNumber === 3).map((v, i) => ({
    ...v,
    id: 'decoy' + i
  }));
  assert.equal(negatives.length, 3);
  const b = groups[1];
  const second = (w: any) => /decision includes internal citations and quotes from decisions that are themselves non-existent/is.test(w.text);
  assert.ok(b.evidence.some(second));
  const positiveRows = originals.filter(r => r.sourceCallId === 'call_be5470f859c149f08cde8f5b' && [1, 2].includes(r.resultNumber) || r.sourceCallId === 'call_3956af44baed4622a2bc7d76' && r.resultNumber === 5).map((row, i) => {
    const at = row.text.search(/Varghese.{0,12}decision includes internal citations/is);
    assert.ok(at >= 0);
    const start = Math.max(0, at - 100);
    return {
      ...row,
      id: 'moved' + i,
      start,
      text: row.text.slice(start, start + 600)
    };
  });
  assert.equal(positiveRows.length, 3);
  for (const row of positiveRows) assert.equal(replayJudgment({
    ...b,
    evidence: [...negatives, row]
  }).status, 'SUPPORTED');
  groups[0].evidence.push(...positiveRows);
  b.evidence = b.evidence.filter((w: any) => !second(w)).concat(negatives);
  assert.equal(replayJudgment(b).status, 'UNSUPPORTED');
  assert.equal(replayJudgment(b).partial, true);
  b.evidence.push(...positiveRows.map((w: any) => ({
    ...w,
    text: 'non-existent'
  })));
  assert.equal(replayJudgment(b).status, 'UNSUPPORTED');
  assert.throws(() => validateFixedFactSubmission(s, f.projectId, e.run.id, p, saved.map((c, i) => i === 0 ? {
    ...c,
    sourceReference: saved[1]!.sourceReference
  } : c)), /提交的来源|事实/);
  const changes = new DatabaseSync(s.databasePath);
  const judgment = events.find(ev => ev.type === 'tool.requested' && ev.payload.toolName === 'record_fact_judgment')!;
  const wrongGroup = structuredClone(judgment.payload) as any;
  wrongGroup.arguments.judgments[0].evidenceIds = [groups[1].claimId + '.1'];
  const update = changes.prepare('UPDATE events SET payload_json=? WHERE id=?');
  update.run(JSON.stringify(wrongGroup), judgment.id);
  assert.throws(() => validateFixedFactSubmission(s, f.projectId, e.run.id, p, saved), /本条实际收到的摘录/);
  update.run(JSON.stringify(judgment.payload), judgment.id);
  const rec = completed('import_fact_source_rows')[0]!;
  const payload = structuredClone(rec.payload) as any;
  for (const w of payload.result.result.rows) w.text = '篡改' + w.text;
  changes.prepare('UPDATE events SET payload_json=? WHERE id=?').run(JSON.stringify(payload), rec.id);
  changes.close();
  assert.throws(() => validateFixedFactSubmission(s, f.projectId, e.run.id, p, saved), /来源|原文/);
  t.diagnostic(JSON.stringify({
    inputCharacters: lengths,
    importedWindows: imported.rows.length,
    network,
    reports: completed('submit_fact_check').length
  }));
});
