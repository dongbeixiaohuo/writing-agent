import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { ModelProviderBase, type ModelRequest, type ProviderStreamEvent } from '../../runtime/llm/src/index.js';
import { contentHash } from '../../writing-core/src/index.js';
import { chooseFactGapWindows, searchOriginals } from '../src/fact-evidence-windows.js';
import { savedNumberedSearchResults } from '../src/fact-search.js';
import { boundLocalFactSources } from '../src/local-fact-passages.js';
import type { FactPreparation } from '../src/fact-context.js';
import { eventFactRisks, gapStatement, pairVerdicts, validateFixedFactSubmission } from '../src/fixed-fact-check.js';

test('neither an extracted qualifier nor the verifier’s caveat can narrow a universal headline or body claim', () => {
  const source = '登记的所有夜班乘客，都领到了免费车票。';
  const broad = '夜班乘客都领到了免费车票。';
  const row = { id: 'E042', ledgerId: 'E042', claimId: 'C001', url: 'https://example.org/night',
    source_quote: source, claim_text: broad, use_boundary: '' };
  const check = (articleQuote: string, bodyQuote?: string, original = source, status = 'SUPPORTED') =>
    pairVerdicts([{ claimId: 'C001', route: 'ledger', articleQuote, claimText: source,
      ...(bodyQuote ? { bodyQuote, titleClaim: true as const } : {}), searchLimitations: [], evidence: [{ ...row, source_quote: original }] }],
    [{ claimId: 'C001', status, important: false, evidenceIds: ['E042'], summary: '相符（限于登记的乘客）。',
      action: '无需修改', titleEvidence: { evidenceId: 'E042', sourceQuote: source } }])[0]!.verdict;
  assert.equal(check(broad).status, 'UNSUPPORTED');
  assert.equal(check(broad, source).important, true);
  assert.equal(check(source, broad).status, 'UNSUPPORTED');
  assert.equal(check('已登记的夜班乘客都领到了免费车票。', source).status, 'SUPPORTED');
  assert.equal(check('部分夜班乘客领到了免费车票。').status, 'SUPPORTED');
  assert.equal(check('夜班乘客都在南门候车。', undefined, source + '夜班乘客都在南门候车。').status, 'SUPPORTED');
  assert.equal(check(broad, undefined, source + '夜班乘客都在南门候车。').status, 'UNSUPPORTED');
  assert.equal(check(broad, undefined, source + broad).status, 'SUPPORTED');
  assert.equal(check(broad, undefined, source, 'CONTRADICTED').status, 'CONTRADICTED');
});
import { WritingApplicationService } from '../src/index.js';
import { copyFactReplay, replayJudgment } from './helpers/fixed-fact-replay.js';
import { dispatchedFactGroups, factInputForModel } from './helpers/fact-judgment-wire.js';

const replayOptions = { skip: !existsSync('.tmp/rc122-probe/ws.sqlite3') && 'Local RC122 replay database is unavailable' };
const scenarios = {
  C001: 'Mata Avianca March 1 2023 Schwartz ChatGPT six fabricated cases filed',
  C005: 'Mata Avianca Castel June 22 2023 $5000 sanctions notify judges',
  C006: 'Mata Avianca Castel "doubled down" and did not begin to dribble out the truth until May 25',
  C008: 'Mata Avianca Schwartz testified "F.3d" "federal district, third department"',
  C012: 'Microsoft LinkedIn 2024 Work Trend Index 75% six months doubled',
  C013: 'Microsoft LinkedIn 2024 Work Trend Index more than 50% AI users lazy replaceable',
  C014: 'Microsoft 2024 Work Trend Index 78% bring own AI tools 79% business leaders competitive',
  C015: 'MIT Media Lab 54 participants ChatGPT search engine brain-only study groups',
  C016: 'MIT Media Lab ChatGPT 54 participants cognitive debt',
};
const dateQuery = 'Mata v. Avianca LoDuca filed Affirmation in Opposition March 1 2023';
const dateGap = 'Mata v. Avianca 的反对驳回动议文件是否于 2023 年 3 月 1 日提交？';
const dateQuote = '3月1日提交法庭的文件';

test('a bibliographic gap can use the English cover of the cited PDF, not a different paper from the same school and year', () => {
  const url = 'https://example.edu/archive/111/paper.pdf?lang=en';
  const text = 'A study of decisions at work\nExample University\nThis dissertation is submitted for the degree of Doctor of Philosophy, 2024.';
  const source = { url: url + '#1#30#1', resultNumber: 1, text, sourceCallId: 's', sourceRunId: 'r' };
  const other = { ...source, resultNumber: 2, url: url.replace('111', '222') };
  const claim = { claimId: 'C008', claimText: '这篇研究是否出自这所大学的博士论文？', articleQuote: '某大学2024年的一篇博士论文',
    matchedEvidenceIds: [], location: 'body', checkReason: 'key_fact' } as const;
  const gap = { ...claim, matchedEvidenceIds: [] };
  const cited = [url + '#19#30#19'];
  assert.deepEqual(chooseFactGapWindows(gap, [other, source], cited), [{ ...source, start: 0, text, claimId: 'C008' }]);
  assert.deepEqual(chooseFactGapWindows(gap, [other], cited), []);
  assert.deepEqual(chooseFactGapWindows(gap, [source], [url + '&version=2']), []);
  assert.deepEqual(chooseFactGapWindows(gap, [source]), []);
  assert.deepEqual(chooseFactGapWindows({ ...gap, claimText: '另一例的行动结果是否送达？' }, [source], cited), []);
});
const groupGap = 'MIT 媒体实验室实验的参与者如何分组？';
const groupQuote = '一组用ChatGPT，一组不用';
const marchFirst = /\bMar(?:ch)?\.?\s+0?1\b|3\s*月\s*1\s*日/i;
const dateEvidence = /On March 1(?:, 2023)?,?\s+(?:Mr\.\s+)?LoDuca filed an?\s+[“"]?Affirmation in Opposition/i;
const groupEvidence = /(?:three groups|groups:)[^\n.]{0,100}LLM[^\n.]{0,45}Search Engine[^\n.]{0,45}Brain-only|second group used the search engine[^\n]{0,230}third had no digital assistance/is;
const judgeQuote = /(?:Castel wrote.{0,42}|individual Respondents\s+)“?doubled down and did not begin to dribble out the truth until May 25/is;
const reporterQuote = /Schwartz testified.{0,160}F\.3d.{0,45}federal district, third department/is;
type HistoricalId = keyof typeof scenarios;
type Replay = Awaited<ReturnType<typeof copyFactReplay>>;
type LedgerRow = { evidence_id: string; claim_text: string; source_quote: string; use_boundary: string; source_url: string };
type Ledger = { claims: LedgerRow[] };
type Evidence = Partial<LedgerRow> & {
  id: string;
  claimId?: string;
  ledgerId?: string;
  sourceCallId?: string;
  sourceRunId?: string;
  callId?: string;
  localKind?: 'material' | 'research';
  sourceLabel?: string;
  useBoundary?: string;
  resultNumber?: number;
  start?: number;
  text?: string;
  url?: string;
};
type Group = {
  claimId: string;
  articleQuote: string;
  claimText: string;
  route: 'ledger' | 'external' | 'gap';
  evidence: Evidence[];
};
type ModelInput = { factPhase: 'extract' | 'verify'; body?: string; paragraphs?: Record<string, string>; claims?: Group[]; evidenceVersionId: string };
type TestVerdict = ReturnType<typeof replayJudgment> & { uncoveredPoint?: string; gapQuote?: string; supplementQuery?: string };

function sourcePreparation(replay: Replay) {
  const event = replay.storage.listRunEvents(replay.sourceRunId).find(e =>
    e.type === 'tool.completed' && (e.payload.result as { toolName?: string })?.toolName === 'prepare_fact_check');
  assert.ok(event, 'The old run must contain its saved extraction');
  const prepared = (event.payload.result as { result: FactPreparation }).result;
  assert.equal(prepared.claims.length, 19);
  return prepared;
}

function fixtureClaims(replay: Replay, historical: FactPreparation, ids: HistoricalId[]) {
  const body = replay.storage.getArtifactVersion(historical.bodyVersionId)!.content;
  const mitParagraph = body.split('\n\n').find(paragraph => paragraph.includes('研究者管这叫“潜在认知成本”。'))!;
  return ids.map(id => {
    const { articleQuote, claimText, matchedEvidenceIds } = historical.claims.find(claim => claim.claimId === id)!;
    assert.ok(body.includes(articleQuote));
    if (id === 'C006') assert.deepEqual(matchedEvidenceIds, ['E011']);
    return { articleQuote: id === 'C016' ? mitParagraph : articleQuote, claimText, matchedEvidenceIds: id === 'C008' ? ['E011'] : matchedEvidenceIds,
      location: 'body', suggestedQuery: scenarios[id] };
  });
}

function verdict(group: Group, status: string, summary: string, action: string, used?: Evidence): TestVerdict {
  return { claimId: group.claimId, status, summary, action, important: true, partial: false, evidenceIds: used ? [used.id] : [] };
}

function readGroup(group: Group): TestVerdict {
  const { articleQuote, evidence } = group;
  const findText = (pattern: RegExp) => evidence.find(row => pattern.test(row.text ?? ''));
  const findLedger = (pattern: RegExp) => evidence.find(row => pattern.test([row.claim_text, row.source_quote, row.use_boundary].join('\n')));
  const unsupported = (summary: string) => verdict(group, 'UNSUPPORTED', summary, '补充依据。');
  if (articleQuote === dateQuote) {
    const row = findText(dateEvidence);
    return row ? verdict(group, 'SUPPORTED', '裁定记录 LoDuca 于 3 月 1 日提交反对驳回动议的文件。', '无需修改。', row)
      : unsupported('未查到文件提交日期。');
  }
  if (articleQuote === groupQuote) {
    const row = findText(groupEvidence);
    return row ? verdict(group, 'CONTRADICTED', '旧搜索原文确认有 LLM、搜索引擎和不用工具三组。', '补写搜索引擎组。', row)
      : unsupported('未取得研究分组原文。');
  }
  if (articleQuote.includes('AI给了他六个判例')) {
    const row = findLedger(/六个不存在的判例/);
    if (!row) return unsupported('六个不存在的判例及提交日期未核实。');
    return { ...verdict(group, 'UNSUPPORTED', '台账确认文书引用了 AI 编造的六个不存在的判例。', '核对 3 月 1 日提交日期。', row),
      partial: true, uncoveredPoint: dateGap, gapQuote: dateQuote, supplementQuery: dateQuery };
  }
  if (articleQuote.includes('6月22日')) {
    const row = findLedger(/6月22日[^。]*两名律师及其律所罚款5000美元[^。]*每位被冒名的法官致函/);
    return row ? verdict(group, 'SUPPORTED', '台账确认 6 月 22 日、律师与律所合计罚款 5000 美元和向被冒名法官致函。', '无需修改。', row)
      : unsupported('需核对裁定日期、罚款和致函范围。');
  }
  if (articleQuote.includes('“double down”')) {
    const row = findText(judgeQuote);
    return row ? verdict(group, 'CONTRADICTED', '引语原文为 doubled down，开始交代实情是在法院发出说明理由令后。', '改用裁定的原话和时间线。', row)
      : unsupported('未取得法官关于 double down 的可引原话。');
  }
  if (articleQuote.includes('“F.3d”')) {
    const row = findText(reporterQuote);
    return row ? verdict(group, 'SUPPORTED', '裁定引述 Schwartz 把 F.3d 理解为 federal district, third department。', '无需修改。', row)
      : unsupported('未取得 Schwartz 对 F.3d 的作证原话。');
  }
  if (articleQuote.includes('75%的受访员工')) {
    const row = findLedger(/75%的知识工作者[^。]*六个月翻倍/);
    return row ? verdict(group, 'CONTRADICTED', '台账支持六个月翻倍，75% 的分母是受访知识工作者。', '明确分母为知识工作者。', row)
      : unsupported('需核对 75% 的分母和翻倍时间。');
  }
  if (articleQuote.includes('超过一半的AI使用者')) {
    const row = findLedger(/more than 50% of AI users[^.]*at work[^.]*lazy[^.]*replaceable/i);
    return row ? verdict(group, 'SUPPORTED', '官方引文指超过一半的 AI 使用者，承认使用的场合为工作中。', '无需修改。', row)
      : unsupported('需核对是否为逾半数 AI 使用者以及工作场合。');
  }
  if (articleQuote.includes('研究者管这叫“潜在认知成本”')) {
    const row = findLedger(/认知债务[^\n]*cognitive debt/i);
    return row ? verdict(group, 'CONTRADICTED', '台账记载研究使用“认知债务（cognitive debt）”。', '将引语改为研究术语。', row)
      : unsupported('未取得研究使用的原术语。');
  }
  if (articleQuote.includes(groupQuote)) {
    const row = findLedger(/54人/);
    if (!row) return unsupported('未取得研究人数及分组依据。');
    if (findLedger(/三组[^\n]*搜索引擎组[^\n]*纯脑组/)) {
      return verdict(group, 'CONTRADICTED', '台账写明 54 人分成三组，成稿遗漏搜索引擎组。', '补写搜索引擎组。', row);
    }
    return { ...verdict(group, 'UNSUPPORTED', '台账确认研究有 54 名参与者，缺少研究分组原文。', '核对实际分组。', row),
      partial: true, uncoveredPoint: groupGap, gapQuote: groupQuote,
      supplementQuery: scenarios.C015 };
  }
  assert.ok(articleQuote.includes('78%的员工'), `Unexpected replay claim: ${articleQuote}`);
  return replayJudgment({ ...group, evidence: evidence.flatMap(row => row.text ? [{ ...row, text: row.text }] : []) });
}

class LedgerReplayProvider extends ModelProviderBase {
  readonly inputs: ModelInput[] = [];
  constructor(readonly claims: ReturnType<typeof fixtureClaims>, readonly tamper = false) {
    super('fixed-fact-ledger-replay', '1', { protocol: 'mock', streaming: 'supported', tools: 'supported', usage: 'unknown' });
  }

  protected async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
    const input = JSON.parse(request.messages[1]!.content) as ModelInput;
    this.inputs.push(input);
    if (input.factPhase === 'extract') {
      const body = input.body ?? Object.values(input.paragraphs ?? {}).join('');
      assert.ok(this.claims.every(claim => body.includes(claim.articleQuote)));
    }
    const output = input.factPhase === 'extract' ? { claims: this.claims, noFactualClaimsReason: '' } : {
      judgments: (factInputForModel(request.messages[1]!.content).claims as Group[]).map((group, index, groups) => {
        const judgment = readGroup(group);
        return this.tamper && index === 0 ? { ...judgment, evidenceIds: [groups[1]?.evidence[0]?.id ?? 'E012'] } : judgment;
      })
    };
    yield { type: 'text_delta', delta: JSON.stringify(output) };
    yield { type: 'completed', finishReason: 'stop' };
  }
}

function editCopy(replay: Replay, edit: (db: DatabaseSync) => void) {
  const db = new DatabaseSync(replay.storage.databasePath);
  try { edit(db); } finally { db.close(); }
}

function removeSearchReceipts(replay: Replay, pattern?: RegExp) {
  const calls = new Set(searchOriginals(replay.storage, replay.sourceRunId).filter(row => !pattern || pattern.test(row.text)).map(row => row.sourceCallId));
  assert.ok(calls.size > 0);
  editCopy(replay, db => {
    const remove = db.prepare("DELETE FROM events WHERE run_id=? AND type='tool.completed' AND json_extract(payload_json,'$.result.callId')=?");
    for (const call of calls) assert.equal(remove.run(replay.sourceRunId, call).changes, 1);
  });
  const remaining = searchOriginals(replay.storage, replay.sourceRunId);
  if (pattern) assert.ok(remaining.length > 0 && !remaining.some(row => pattern.test(row.text)));
  else assert.deepEqual(remaining, []);
}

function removeBoundResearchReceipts(replay: Replay, historical: FactPreparation) {
  const { storage, projectId } = replay;
  const version = storage.getArtifactVersion(historical.evidenceVersionId)!;
  assert.equal(version.actor.kind, 'agent');
  const researchRunId = version.actor.runId;
  const research = boundLocalFactSources(storage, projectId, version.id).filter(row => row.localKind === 'research');
  assert.ok(research.some(row => judgeQuote.test(row.text)), 'The manuscript’s research must initially contain the independent quotation');
  assert.ok(research.every(row => row.sourceRunId === researchRunId));
  editCopy(replay, db => {
    const remove = db.prepare("DELETE FROM events WHERE project_id=? AND run_id=? AND project_seq<? AND type='tool.completed' AND json_extract(payload_json,'$.result.toolName')='search_research_sources' AND json_extract(payload_json,'$.result.callId')=?");
    for (const callId of new Set(research.map(row => row.sourceCallId))) {
      assert.equal(remove.run(projectId, researchRunId, version.createdEventSeq, callId).changes, 1);
    }
  });
  assert.ok(boundLocalFactSources(storage, projectId, version.id).every(row => row.localKind !== 'research'));
}

type Setup = {
  ids: HistoricalId[];
  enabled?: boolean;
  allowance?: { maxModelRequests: number; maxToolCalls: number };
  tamper?: boolean;
  edit?: (replay: Replay, historical: FactPreparation) => void;
  search?: (query: string, replay: Replay) => { title: string; url: string; content: string }[];
};

async function run(t: TestContext, setup: Setup) {
  const replay = await copyFactReplay();
  t.after(() => replay.cleanup());
  const { storage, projectId, sessionId } = replay;
  const historical = sourcePreparation(replay);
  setup.edit?.(replay, historical);
  const ledgerContent = storage.getArtifactVersion(historical.evidenceVersionId)!.content;
  const ledger = JSON.parse(ledgerContent) as Ledger;
  const queries: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: RequestInfo | URL, init?: RequestInit) => {
    const { query } = JSON.parse(String(init?.body)) as { query: string };
    queries.push(query);
    assert.ok(setup.search, `Unexpected search request: ${query}`);
    return Response.json({ results: setup.search(query, replay) });
  });
  const provider = new LedgerReplayProvider(fixtureClaims(replay, historical, setup.ids), setup.tamper);
  const app = new WritingApplicationService({ storage, provider, factSearchConfiguration: () => ({
    parallelEnabled: false, tavilyEnabled: setup.enabled ?? true, authorizationMode: 'enabled_services', getTavilyKey: async () => 'offline-fixture'
  }) });
  const entry = app.enterFactCheck({ mode: 'recheck', projectId, sessionId, model: 'offline', parameters: {},
    ...(setup.allowance && { budget: { ...setup.allowance, maxRetriesPerRequest: 0, maxMajorRevisions: 0 } }),
    operationId: 'ledger-replay-recheck', expectedProjectRevision: storage.inspectProject(projectId)!.revision });
  assert.ok(entry?.handle);
  const result = await entry.handle.result;
  const events = storage.listRunEvents(entry.run.id);
  const completed = (name: string) => events.flatMap(event => {
    const receipt = event.payload.result as { toolName?: string; ok?: boolean; result: unknown } | undefined;
    return event.type === 'tool.completed' && receipt?.toolName === name && receipt?.ok ? [receipt.result] : [];
  });
  const submissions = completed('submit_fact_check') as { snapshotId: string }[];
  const search = events.filter(event => event.type === 'tool.requested' && event.payload.toolName === 'search_fact_sources');
  const snapshots = events.filter(e => e.type === 'request.dispatch_attempted').map(e => {
    assert.equal(typeof e.payload.snapshotId, 'string');
    const snapshot = storage.getRequestSnapshot(e.payload.snapshotId as string)!;
    assert.equal(snapshot.runId, entry.run.id);
    return snapshot.request;
  });
  const rawInputs = snapshots.map(request => JSON.parse(request.messages[1]!.content) as ModelInput);
  assert.deepEqual(rawInputs, provider.inputs);
  const inputs: ModelInput[] = rawInputs.map((row, index) => {
    const request = snapshots[index]!;
    return row.factPhase === 'verify' ? { ...row, claims: dispatchedFactGroups(events, request.requestId, request.messages[1]!.content) } : row;
  });
  const unusedLedgerQuote = JSON.stringify(ledger.claims.find(row => row.evidence_id === 'E002')!.source_quote).slice(1, -1);
  for (const request of snapshots) {
    assert.deepEqual(request.messages.map(message => message.role), ['system', 'user']);
    assert.equal(request.tools?.length ?? 0, 0);
    assert.ok(request.messages.reduce((length, message) => length + message.content.length, 0) <= 20_000);
    assert.ok(request.messages.every(message => !message.content.includes(ledgerContent) && !message.content.includes(unusedLedgerQuote)));
  }
  assert.ok(inputs.every(input => input.evidenceVersionId === historical.evidenceVersionId));
  const snapshotId = submissions[0]?.snapshotId;
  const assessment = snapshotId ? storage.getFactCheckAssessment(snapshotId) : null;
  const imported = completed('import_fact_source_rows') as { cacheHit: boolean; quotaCharged: boolean; rows: Evidence[] }[];
  assert.ok(imported.every(receipt => receipt.cacheHit && !receipt.quotaCharged && receipt.rows.every(row => row.sourceRunId === replay.sourceRunId)));
  const charged = events.filter(event => event.type === 'search.attempt_started').length;
  t.diagnostic(JSON.stringify({ modelRequests: snapshots.length, modelInputCharacters: snapshots.map(r => r.messages.reduce((n, m) => n + m.content.length, 0)),
    searchToolCalls: search.length, searched: queries, charged, reports: submissions.length }));
  if (!setup.tamper) {
    assert.equal(result.ok, true, JSON.stringify(events.slice(-5).map(event => [event.type, event.payload.error ?? event.payload.stopReason])));
    assert.equal(submissions.length, 1);
    assert.ok(assessment);
    assert.equal(assessment.payload.claims.length, setup.ids.length);
  }
  return { replay, runId: entry.run.id, queries, events, search, charged, inputs, ledger, assessment, submissions, imported,
    prepared: completed('prepare_fact_check')[0] as FactPreparation };
}

function assertLedgerGroup(group: Group, ledger: Ledger, id: string) {
  assert.equal(group.route, 'ledger', group.articleQuote);
  assert.deepEqual(group.evidence.map(row => [row.id, row.ledgerId]), [[id, id]]);
  const expected = ledger.claims.find(row => row.evidence_id === id)!;
  const [actual] = group.evidence;
  for (const key of ['claim_text', 'source_quote', 'use_boundary'] as const) assert.equal(actual?.[key], expected[key]);
  assert.ok(!actual?.sourceCallId && !actual?.sourceRunId);
}

function assertImportedWindows(replay: Replay, group: Group) {
  const originals = searchOriginals(replay.storage, replay.sourceRunId);
  assert.ok(group.evidence.length > 0 && group.evidence.length <= 4);
  for (const evidence of group.evidence) {
    assert.equal(evidence.ledgerId, undefined);
    assert.equal(evidence.sourceRunId, replay.sourceRunId);
    const original = originals.find(row => row.sourceCallId === evidence.sourceCallId && row.resultNumber === evidence.resultNumber);
    assert.ok(original && evidence.text && original.url === evidence.url && typeof evidence.start === 'number');
    assert.equal(original.text.slice(evidence.start, evidence.start + evidence.text.length), evidence.text);
  }
}

function assertDeliveredResearch(replay: Replay, historical: FactPreparation, row: Evidence) {
  const { storage, projectId } = replay;
  const version = storage.getArtifactVersion(historical.evidenceVersionId)!;
  assert.equal(version.actor.kind, 'agent');
  const researchRunId = version.actor.runId;
  assert.equal(storage.getRun(researchRunId)?.projectId, projectId);
  assert.equal(row.localKind, 'research');
  assert.equal(row.sourceRunId, researchRunId);
  assert.equal(row.callId, row.sourceCallId);
  const receipts = storage.listRunEvents(researchRunId).filter(event => event.projectId === projectId && event.projectSeq < version.createdEventSeq);
  const original = savedNumberedSearchResults(receipts).find(result => result.searchTool === 'search_research_sources' &&
    result.searchCallId === row.sourceCallId && result.resultNumber === row.resultNumber && result.url === row.url);
  assert.ok(original && row.text && typeof row.start === 'number' && Number.isSafeInteger(row.start) && row.start >= 0);
  const receipt = receipts.find(event => event.projectSeq === original.searchSeq);
  assert.equal(receipt?.type, 'tool.completed');
  assert.equal((receipt.payload.result as { callId: string }).callId, row.callId);
  assert.equal(original.excerpt.slice(row.start, row.start + row.text.length), row.text);
  const bound = boundLocalFactSources(storage, projectId, version.id).find(candidate => candidate.sourceCallId === row.callId &&
    candidate.resultNumber === row.resultNumber && candidate.url === row.url);
  assert.ok(bound);
  assert.equal(row.sourceLabel, bound.sourceLabel);
  assert.equal(row.useBoundary, bound.useBoundary);
  return receipt;
}

test('real replay mixes five ledger comparisons and three external claims in one judgment', replayOptions, async t => {
  const ids = ['C005', 'C012', 'C013', 'C015', 'C016', 'C008', 'C006', 'C014'] as const;
  const { replay, inputs, ledger, assessment, queries, search, charged, prepared, imported, events } = await run(t, { ids: [...ids] });
  assert.deepEqual(inputs.map(input => input.factPhase), ['extract', 'verify']);
  const groups = inputs[1]!.claims!;
  assert.equal(groups.length, ids.length);
  const saved = assessment!.payload.claims;
  const ledgerIds = ['E011', 'E012', 'E013', 'E003', 'E003'];
  for (const [index, ledgerId] of ledgerIds.entries()) {
    assertLedgerGroup(groups[index]!, ledger, ledgerId);
    assert.deepEqual(prepared.claims[index]?.matchedEvidenceIds, [ledgerId]);
    assert.equal(saved[index]?.matchedEvidenceId, ledgerId);
    assert.equal(saved[index]?.verificationMethod, 'material_comparison');
    assert.deepEqual(saved[index]?.verificationRecordIds, []);
  }
  const judgment = events.find(event => event.type === 'tool.requested' && event.payload.toolName === 'record_fact_judgment');
  assert.ok(judgment);
  const verdicts = (judgment.payload.arguments as { judgments: TestVerdict[] }).judgments;
  const sourceTrace = [];
  for (const [index, group] of groups.slice(5).entries()) {
    assert.equal(group.route, 'external');
    assert.deepEqual(prepared.claims[index + 5]?.matchedEvidenceIds, []);
    assert.ok(group.evidence.length > 0 && group.evidence.length <= 4);
    for (const row of group.evidence) {
      assert.equal(row.claimId, group.claimId);
      assert.equal(row.ledgerId, undefined);
      if (row.localKind) {
        const receipt = assertDeliveredResearch(replay, prepared, row);
        sourceTrace.push([ids[index + 5], receipt.runId, row.callId, row.resultNumber, row.start, row.text!.length, receipt.projectSeq]);
      } else {
        assertImportedWindows(replay, { ...group, evidence: [row] });
        const handoff = events.find(event => {
          const receipt = event.payload.result as { toolName?: string; callId?: string; result?: { rows?: Evidence[] } } | undefined;
          return event.type === 'tool.completed' && receipt?.toolName === 'import_fact_source_rows' && receipt.callId === row.callId &&
            receipt.result?.rows?.some(original => original.claimId === row.claimId && original.sourceRunId === row.sourceRunId &&
              original.sourceCallId === row.sourceCallId && original.resultNumber === row.resultNumber && original.url === row.url &&
              original.start === row.start && original.text === row.text);
        });
        assert.ok(handoff, 'Every cached passage must match its delivery receipt byte for byte');
        sourceTrace.push([ids[index + 5], row.sourceRunId, row.sourceCallId, row.resultNumber, row.start, row.text!.length, row.callId, handoff.projectSeq]);
      }
    }
    const usedIds = verdicts.find(verdict => verdict.claimId === group.claimId)?.evidenceIds;
    assert.ok(usedIds?.length);
    const used = usedIds.map(id => group.evidence.find(row => row.id === id)!);
    assert.ok(used.every(row => row?.callId && row.url));
    const claim = saved[index + 5]!;
    assert.equal(claim.matchedEvidenceId, null);
    assert.equal(claim.verificationMethod, used.some(row => !row.localKind) ? 'external_source' : 'material_comparison');
    assert.deepEqual(claim.verificationRecordIds, [...new Set(used.map(row => row.callId))]);
    assert.equal(claim.sourceReference, [...new Set(used.map(row => row.url))].join(' '));
  }
  assert.equal(groups[6]?.evidence[0]?.localKind, 'research', 'The retained manuscript research independently covers C006');
  assert.match(groups[6]!.evidence[0]!.text!, judgeQuote);
  assert.deepEqual(saved.slice(5).map(claim => claim.verificationMethod), ['external_source', 'material_comparison', 'external_source']);
  t.diagnostic(JSON.stringify({ sourceTrace }));
  assert.ok(imported.length > 0);
  assert.ok(imported.every(receipt => receipt.rows.every(row => groups.slice(5).some(group => group.claimId === row.claimId))));
  assert.deepEqual(saved.map(claim => claim.status), ['SUPPORTED', 'CONTRADICTED', 'SUPPORTED', 'CONTRADICTED', 'CONTRADICTED',
    'SUPPORTED', 'CONTRADICTED', 'CONTRADICTED'], JSON.stringify(groups.slice(5).map(group => [group.articleQuote, group.evidence.map(row => row.sourceCallId)])));
  assert.match(saved[1]!.evidenceSummary, /知识工作者/);
  assert.match(saved[3]!.evidenceSummary, /遗漏搜索引擎组/);
  assert.match(saved[4]!.evidenceSummary, /认知债务/);
  assert.deepEqual(search, []);
  assert.deepEqual(queries, []);
  assert.equal(charged, 0);
});

test('withdrawing prior search receipts and bound research leaves both incorrectly suggested E011 claims unsupported', replayOptions, async t => {
  const { inputs, prepared, assessment, queries, search, charged, ledger } = await run(t, {
    ids: ['C008', 'C006'], enabled: false, edit(replay, historical) {
      removeSearchReceipts(replay);
      removeBoundResearchReceipts(replay, historical);
    }
  });
  assert.deepEqual(inputs.map(input => input.factPhase), ['extract', 'verify']);
  assert.deepEqual(inputs[1]!.claims!.map(group => [group.route, group.evidence]), [['external', []], ['external', []]]);
  assert.deepEqual(prepared.claims.map(claim => claim.matchedEvidenceIds), [[], []]);
  assert.ok(ledger.claims.find(row => row.evidence_id === 'E011')?.source_quote, 'Keep E011 in the ledger for the incorrect-candidate control');
  for (const claim of assessment!.payload.claims) {
    assert.deepEqual([claim.status, claim.supportScope, claim.matchedEvidenceId, claim.verificationMethod, claim.verificationRecordIds, claim.sourceReference],
      ['UNSUPPORTED', 'none', null, 'model_review', [], null]);
  }
  assert.deepEqual(search, []);
  assert.deepEqual(queries, []);
  assert.equal(charged, 0);
});

for (const useCache of [false, true]) test(`removing MIT grouping language leaves a partial ledger finding (${useCache ? 'old grouping excerpt available' : 'old grouping excerpts withdrawn'})`, replayOptions, async t => {
  const { replay, inputs, ledger, assessment, queries, search } = await run(t, { ids: ['C015'], enabled: false, edit(replay, historical) {
    const content = replay.storage.getArtifactVersion(historical.evidenceVersionId)!.content;
    const changed = JSON.parse(content) as Ledger;
    const row = changed.claims.find(item => item.evidence_id === 'E003')!;
    assert.match(row.claim_text, /54人分三组写作（LLM组、搜索引擎组、纯脑组）/);
    assert.match(row.source_quote, /Brain-only participants[^.]+Search Engine users[^.]+LLM users/i);
    row.claim_text = row.claim_text.replace(/54人分三组写作（LLM组、搜索引擎组、纯脑组）/u, '54人参与写作')
      .replace(/，第四阶段仅18人；EEG显示[^；]+；[^；]+；[^。]+。/u, '，第四阶段仅18人。');
    row.source_quote = row.source_quote.replace(/: Brain-only participants[^.]+\./i, '.').replace(/ In session 4,[\s\S]+$/u, '');
    assert.match(row.claim_text, /MIT媒体实验室.*54人.*认知债务/u);
    assert.doesNotMatch([row.claim_text, row.source_quote, row.use_boundary].join('\n'), /三组|搜索引擎组|纯脑组|LLM组|brain-only|search engine users|LLM users/i);
    const updated = JSON.stringify(changed);
    editCopy(replay, db => assert.equal(db.prepare('UPDATE artifact_versions SET content=?, content_hash=? WHERE id=?')
      .run(updated, contentHash(updated), historical.evidenceVersionId).changes, 1));
    if (!useCache) removeSearchReceipts(replay, /(?:brain[- ]only|cognitive debt|MIT Media Lab|Your Brain on ChatGPT|three groups)/i);
  } });
  assert.deepEqual(inputs.map(input => input.factPhase), useCache ? ['extract', 'verify', 'verify'] : ['extract', 'verify'],
    JSON.stringify(inputs[2]?.claims?.map(group => group.evidence.map(row => [row.sourceCallId, row.resultNumber, row.text?.slice(0, 140)]))));
  assertLedgerGroup(inputs[1]!.claims![0]!, ledger, 'E003');
  const saved = assessment!.payload.claims[0]!;
  assert.equal(saved.supportScope, 'partial');
  assert.equal(saved.matchedEvidenceId, 'E003');
  assert.deepEqual(saved.ledgerComparison, { verificationMethod: 'material_comparison', evidenceIds: ['E003'], status: 'UNSUPPORTED',
    summary: '台账确认研究有 54 名参与者，缺少研究分组原文。', uncoveredPoint: groupGap });
  assert.match(saved.evidenceSummary, /54 名参与者.*缺少研究分组/);
  if (useCache) {
    const [gap] = inputs[2]!.claims!;
    assert.ok(gap);
    assert.deepEqual([gap.route, gap.articleQuote, gap.claimText], ['gap', groupQuote, groupGap]);
    assert.ok(gap.evidence.some(row => groupEvidence.test(row.text ?? '')));
    assertImportedWindows(replay, gap);
    assert.equal(saved.status, 'CONTRADICTED');
    assert.equal(saved.verificationMethod, 'external_source');
    assert.equal(saved.externalGap?.status, 'CONTRADICTED');
    assert.deepEqual(saved.externalGap?.verificationRecordIds, saved.verificationRecordIds);
  } else {
    assert.equal(saved.status, 'UNSUPPORTED');
    assert.equal(saved.verificationMethod, 'material_comparison');
    assert.deepEqual(saved.verificationRecordIds, []);
  }
  assert.deepEqual(search, []);
  assert.deepEqual(queries, []);
});

for (const mode of ['cache', 'live', 'no-results'] as const) test(`only the missing March 1 filing date is supplemented (${mode})`, replayOptions, async t => {
  let original: ReturnType<typeof searchOriginals>[number] | undefined;
  const state = await run(t, {
    ids: ['C001'],
    edit(replay) {
      const rows = searchOriginals(replay.storage, replay.sourceRunId);
      original = rows.find(row => dateEvidence.test(row.text));
      assert.ok(original, 'The fixture must include an actual March 1 filing excerpt');
      if (mode !== 'cache') removeSearchReceipts(replay, marchFirst);
    },
    ...(mode === 'cache' ? {} : { search(query: string) {
      assert.equal(query, dateQuery);
      if (mode === 'no-results') return [];
      return [{ title: 'Mata v. Avianca, Inc.', url: original!.url, content: original!.text }];
    } })
  });
  const { replay, inputs, ledger, assessment, queries, search, charged, events } = state;
  assert.deepEqual(inputs.map(input => input.factPhase), mode === 'no-results' ? ['extract', 'verify'] : ['extract', 'verify', 'verify']);
  const first = inputs[1]!.claims![0]!;
  assertLedgerGroup(first, ledger, 'E011');
  const firstJudgment = events.find(event => event.type === 'tool.requested' && event.payload.toolName === 'record_fact_judgment');
  const firstVerdict = (firstJudgment?.payload.arguments as { judgments: TestVerdict[] }).judgments[0]!;
  assert.deepEqual([firstVerdict.status, firstVerdict.partial, firstVerdict.evidenceIds, firstVerdict.gapQuote, firstVerdict.uncoveredPoint, firstVerdict.supplementQuery],
    ['UNSUPPORTED', true, ['E011'], dateQuote, dateGap, dateQuery]);
  assert.match(firstVerdict.summary, /六个不存在的判例/);
  const expectedQueries = mode === 'cache' ? [] : [dateQuery];
  assert.deepEqual(queries, expectedQueries);
  assert.deepEqual(search.map(event => event.payload.arguments), expectedQueries.map(query => ({ query, claimIds: [first.claimId] })));
  assert.equal(charged, expectedQueries.length);
  const saved = assessment!.payload.claims[0]!;
  assert.equal(saved.claimId, first.claimId);
  assert.equal(saved.matchedEvidenceId, 'E011');
  assert.deepEqual(saved.ledgerComparison, { verificationMethod: 'material_comparison', evidenceIds: ['E011'], status: 'UNSUPPORTED',
    summary: firstVerdict.summary, uncoveredPoint: dateGap });
  assert.deepEqual([saved.externalGap?.point, saved.externalGap?.articleQuote, saved.externalGap?.status, saved.externalGap?.verificationRecordIds],
    [dateGap, dateQuote, mode === 'no-results' ? 'UNSUPPORTED' : 'SUPPORTED', saved.verificationRecordIds]);
  assert.match(saved.evidenceSummary, /六个不存在的判例/);
  if (mode === 'no-results') {
    assert.equal(saved.status, 'UNSUPPORTED');
    assert.equal(saved.supportScope, 'partial');
    assert.equal(saved.verificationMethod, 'material_comparison');
    assert.match(saved.evidenceSummary, /(?:未|没有|查不到|无法).{0,24}(?:来源|日期|3 月 1 日)|(?:日期|3 月 1 日).{0,24}(?:未|没有|查不到|无法)/);
    assert.deepEqual(saved.verificationRecordIds, []);
  } else {
    const [gap] = inputs[2]!.claims!;
    assert.equal(inputs[2]!.claims!.length, 1);
    assert.ok(gap);
    assert.deepEqual([gap.claimId, gap.articleQuote, gap.claimText, gap.route], [first.claimId, dateQuote, dateGap, 'gap']);
    assert.ok(gap.evidence.every(row => !row.ledgerId));
    const used = gap.evidence.find(row => dateEvidence.test(row.text ?? ''));
    assert.ok(used?.url);
    if (mode === 'cache') assertImportedWindows(replay, gap);
    else assert.equal(used.sourceRunId, state.runId);
    assert.equal(saved.status, 'SUPPORTED');
    assert.equal(saved.supportScope, 'full');
    assert.equal(saved.verificationMethod, 'external_source');
    assert.match(saved.evidenceSummary, /3 月 1 日提交/);
    assert.ok(saved.sourceReference?.includes(ledger.claims.find(row => row.evidence_id === 'E011')!.source_url));
    assert.ok(saved.sourceReference?.includes(used.url));
    assert.ok(saved.verificationRecordIds?.length);
    assert.ok(saved.verificationRecordIds.every(callId => events.some(event => event.type === 'tool.completed' && event.payload.callId === callId)));
    // An existing call ID from the same run still cannot be substituted for the delivered date window.
    assert.throws(() => validateFixedFactSubmission(replay.storage, replay.projectId, state.runId, state.prepared,
      [{ ...saved, verificationRecordIds: [String(firstJudgment?.payload.callId)] }]), /来源|判断/);
  }
});

for (const allowance of [{ maxModelRequests: 2, maxToolCalls: 20 }, { maxModelRequests: 4, maxToolCalls: 3 }]) {
  test(`the filing-date cache cannot spend the last submission allowance (${JSON.stringify(allowance)})`, replayOptions, async t => {
    const state = await run(t, { ids: ['C001'], allowance });
    assert.equal(state.inputs.length, 2);
    assert.equal(state.imported.length, 0);
    assert.deepEqual(state.queries, []);
    const [claim] = state.assessment!.payload.claims;
    assert.equal(claim?.supportScope, 'partial');
    assert.equal(claim.ledgerComparison?.evidenceIds[0], 'E011');
    assert.equal(claim.externalGap?.point, dateGap);
  });
}

test('an action observed across a group is not a personal action without an individual source', () => {
  const articleQuote = '离开码头前，林青把票根放进手包。';
  const source_quote = '林青告诉记者这是他第一次坐船。记者注意到，乘客排队上船，票根大多放进手包。';
  const row = { ledgerId: 'E042', url: 'https://example.org/travel', source_quote, claim_text: '旅客登船', use_boundary: '' };
  const risks = (text: string, source = source_quote) => eventFactRisks(text, [{ ...row, source_quote: source }]);
  assert.equal(risks(articleQuote)[0]?.articleQuote, articleQuote);
  for (const other of ['乘客的票根大多放进手包。', '林青把车票放进手包。', '林青把票根放进信封。', '另一位把票根放进手包。',
    '如果林青把票根放进手包。', '“林青把票根放进手包。”', '林青没有把票根放进手包。']) assert.deepEqual(risks(other), [], other);
  assert.deepEqual(risks(articleQuote, source_quote + articleQuote), []);
  const group = { claimId: 'C004', route: 'ledger' as const, articleQuote, claimText: articleQuote,
    groupObservation: '票根大多放进手包', searchLimitations: [], evidence: [{ ...row, id: 'E042', claimId: 'C004' }] };
  const raw = [{ claimId: 'C004', status: 'SUPPORTED', important: false, evidenceIds: ['E042'], summary: '相符', action: '无需修改' }];
  assert.equal(pairVerdicts([group], raw)[0]!.verdict.status, 'UNSUPPORTED');
  assert.equal(pairVerdicts([{ ...group, evidence: [{ ...group.evidence[0]!, source_quote: source_quote + articleQuote }] }], raw)[0]!.verdict.status, 'SUPPORTED');
});

test('a summary in the gap field retains the comparison but never becomes an article quotation or a search scope', () => {
  const articleQuote = '据报载，全年仓库的夜班没有任何出库记录。';
  const claimText = '仓库全年未登记夜班出库情况';
  const row = { ledgerId: 'E042', id: 'E042', claimId: 'C007', url: 'https://example.org/shift',
    source_quote: '八月，夜班不再登记设备出库。', claim_text: '设备登记有变动', use_boundary: '' };
  const group = { claimId: 'C007', route: 'ledger' as const, articleQuote, claimText, searchLimitations: [], evidence: [row] };
  const raw = { claimId: 'C007', status: 'UNSUPPORTED', important: true, evidenceIds: ['E042'], partial: true,
    summary: '只提到八月的设备出库，不能推出全年所有货品。', action: '核对时间和货品范围。', gapQuote: claimText, uncoveredPoint: '全年情况' };
  const result = pairVerdicts([group], [raw])[0]!;
  assert.equal(result.verdict.status, 'UNSUPPORTED');
  assert.equal(result.verdict.partial, undefined);
  assert.equal(result.verdict.gapQuote, undefined);
  assert.equal(result.verdict.uncoveredPoint, undefined);
  assert.ok(result.verdict.summary.includes(raw.summary));
  assert.equal(result.verdict.action, raw.action);
  assert.deepEqual(result.cited.map(r => r.id), ['E042']);
  assert.deepEqual(pairVerdicts([group], [{ ...raw, gapQuote: '另一项的断言' }])[0]?.cited, []);
});

test('an existing ledger number sent only to another claim is rejected at judgment', replayOptions, async t => {
  const { inputs, ledger, events, submissions, queries } = await run(t, { ids: ['C005', 'C012'], tamper: true });
  assertLedgerGroup(inputs[1]!.claims![0]!, ledger, 'E011');
  assertLedgerGroup(inputs[1]!.claims![1]!, ledger, 'E012');
  const failure = events.find(event => event.type === 'tool.failed' && (event.payload.result as { toolName?: string })?.toolName === 'record_fact_judgment');
  assert.ok(failure, JSON.stringify(events.map(event => [event.type, event.payload.toolName, event.payload.error ?? event.payload.stopReason]).slice(-25)));
  assert.match(JSON.stringify(failure.payload.result), /FACT_EVIDENCE_GROUP_INVALID/);
  assert.deepEqual(submissions, []);
  assert.deepEqual(queries, []);
});

test('distinguishes an abandoned plan from a confirmed result and from another person’s or project’s outcome', () => {
  const articleQuote = '陈女士在拿到名额后又放弃了。';
  const source_quote = '陈女士拿到了“青年公寓”的名额。她本来想申请“人才公寓”，考虑通勤距离，最后作罢。';
  const row = { ledgerId: 'E042', url: 'https://example.org/housing', source_quote, claim_text: '住房选择', use_boundary: '' };
  const risks = (text: string, source = source_quote) => eventFactRisks(text, [{ ...row, source_quote: source }]);
  assert.deepEqual(risks(articleQuote).map(c => c.articleQuote), [articleQuote]);
  for (const other of ['陈女士本来想申请，最终作罢。', '陈女士没能拿到名额，随后放弃。', '陈女士拿到名额后没有放弃。',
    '如果陈女士拿到名额又放弃呢？', '陈女士拿到“青年公寓”名额后放弃了“人才公寓”。',
    '陈女士拿到名额后放弃了另一项申请。', '李女士拿到名额后又放弃。', '“陈女士在拿到名额后又放弃了。”',
    '陈女士拿到青年公寓的名额后又放弃了。', '陈女士报上名后，李女士又放弃了。']) {
    assert.deepEqual(risks(other), [], other);
  }
  assert.deepEqual(risks(articleQuote, source_quote.replace('她本来', '张女士本来')), []);
  assert.equal(risks('最后陈女士拿到人才公寓的名额后又放弃了。').length, 1);
  const judge = (text: string) => pairVerdicts([{ claimId: 'C005', route: 'ledger', articleQuote, claimText: articleQuote,
    sequenceObject: '人才公寓', searchLimitations: [],
    evidence: [{ ...row, claimId: 'C005', id: 'E042', source_quote: text }] }],
  [{ claimId: 'C005', status: 'SUPPORTED', important: true, evidenceIds: ['E042'], summary: '相符', action: '无需修改' }])[0]!.verdict;
  for (const other of ['陈女士没拿到“人才公寓”的名额。', '李女士拿到了“人才公寓”的名额。', '她打算拿到“人才公寓”的名额。',
    '陈女士在拿到“青年公寓”后还想申请“人才公寓”但最终放弃了。', '李女士搬家了。她成功拿到了“人才公寓”名额。']) {
    assert.equal(judge(source_quote + other).status, 'UNSUPPORTED');
  }
  assert.equal(judge('陈女士拿到了“人才公寓”的名额，后来确实放弃了。').status, 'SUPPORTED');
  assert.equal(judge('陈女士本来想申请“人才公寓”，后来确实拿到了名额，又退回了。').status, 'SUPPORTED');
});

test('dated news prioritizes a counterexample, changed participant and forecast without inventing a verdict', () => {
  const rows = ['4月2日，家长发起联署，要求公开录取程序。', '他打算在4月3日和母亲、儿子团聚。',
    '4月2日，志愿者准备把收到的补助金交给家人。'].map((source_quote, index) => ({
    ledgerId: 'E04' + (index + 2), url: 'https://example.org/news/' + index, source_quote, claim_text: source_quote, use_boundary: '',
  }));
  const denial = '从公开报道看，还没有人就录取程序提出具体诉求。';
  const changed = '他打算在4月3日和父亲、儿子团聚。';
  assert.deepEqual(eventFactRisks(denial + changed, rows).map(c => [c.articleQuote, c.matchedEvidenceIds]),
    [[denial, ['E042']], [changed, ['E043']]]);
  assert.deepEqual(eventFactRisks('是否无人就录取程序提出具体诉求？' + rows[1]!.source_quote, rows), []);
  assert.deepEqual(eventFactRisks('没有人就“录取程序”提出意见。', rows).map(c => c.matchedEvidenceIds), [['E042']]);
  assert.deepEqual(eventFactRisks('记者追问“没有人就录取程序提出意见吗？”', rows), []);
  assert.deepEqual(eventFactRisks('有人说“没有人就录取程序提出意见”。', rows), []);
  const plan = '志愿者准备把收到的补助金交给家人。';
  const result = '大家分头行动，有人把钱送到。';
  const cues = eventFactRisks(plan + '\n\n' + result, rows);
  assert.deepEqual(cues.map(c => [c.articleQuote, c.claimText, c.matchedEvidenceIds]), [[plan + '\n\n' + result, result, ['E044']]]);
  assert.deepEqual(eventFactRisks(plan + '家人能否收到？', rows), []);
  assert.deepEqual(eventFactRisks(denial + changed, []), []);
  const resolution = { ...rows[0]!, ledgerId: 'E045', source_quote: '理事会建议起草《公交接驳方案》。' };
  const negative = '“公交接驳方案”是当地居民的主张，还没有提交或通过。';
  assert.deepEqual(eventFactRisks('后来呢。' + negative, [...rows, resolution]).map(c => [c.claimText, c.matchedEvidenceIds]),
    [[negative, ['E045']]]);
  for (const text of ['《公交接驳方案》还没正式提交吗？', '理事会建议起草《公交接驳方案》。', '“停车方案”还没有通过。']) {
    assert.deepEqual(eventFactRisks(text, [...rows, resolution]), []);
  }
});

test('a green proposal citation does not verify a later status added to the claim', () => {
  const proposal = '有人建议把旧码头改作公共步道。';
  const pending = '这个提议尚未成为结果。';
  const receipt = { claimId: 'C005', status: 'SUPPORTED', important: false, summary: '当地报道证实有人提议改造旧码头。', action: '无需修改。', evidenceIds: ['E042'] };
  function check(claimText: string, source_quote = proposal, summary = receipt.summary) {
    return pairVerdicts([{ claimId: 'C005', articleQuote: proposal, claimText, route: 'ledger', searchLimitations: [],
      evidence: [{ id: 'E042', ledgerId: 'E042', claimId: 'C005', url: 'https://example.org/news',
        claim_text: proposal + pending, source_quote, use_boundary: '' }] }], [{ ...receipt, summary }])[0]!.verdict;
  }
  const limited = check(proposal + pending);
  assert.equal(limited.status, 'UNSUPPORTED');
  assert.equal(limited.partial, true);
  assert.match(limited.summary, /只.*提议.*后续/u);
  assert.deepEqual(limited.evidenceIds, ['E042']);
  assert.equal(limited.gapQuote, undefined);
  assert.equal(check(proposal).status, 'SUPPORTED');
  assert.equal(check(proposal + pending, proposal + '截至周五，议会仍未通过。', '报道明确提到议会仍未通过。').status, 'SUPPORTED');
  assert.equal(check('有人提议改造旧码头，如果未通过就另做打算。').status, 'SUPPORTED');
});

test('a search gap judges the original claim, not whether the previous search proved it', () => {
  const quote = '三项建议均已获通过';
  assert.equal(gapStatement(quote, 'S5未明确证明三项建议全部获通过。'), quote);
  assert.equal(gapStatement(quote, '原文只说明了两项，材料无法确认第三项。'), quote);
  assert.equal(gapStatement(quote, '缺少证明大会已经表决的直接依据。'), quote);
  assert.equal(gapStatement(quote, '缺少本次表决于3月6日举行的直接证据。'), quote);
  assert.equal(gapStatement(quote, '本条依据未直接载明第三项表决结果。'), quote);
  assert.equal(gapStatement(quote, '大会召开有依据，但表决结果未见于本条所引依据。'), quote);
  assert.equal(gapStatement('晨报报道', '表决日期已确认，但“晨报”这一来源归属缺少直接证明。'), '晨报报道');
  assert.equal(gapStatement('受访者提交了材料', '受访者缺少直接证据，申请被退回。'), '受访者缺少直接证据，申请被退回。');
  assert.equal(gapStatement(quote, '缺少证明文件的申请被退回。'), '缺少证明文件的申请被退回。');
  assert.equal(gapStatement(quote, '第三项获通过'), '第三项获通过');
  assert.equal(gapStatement('申请未获批准', '申请未获批准'), '申请未获批准');
});
