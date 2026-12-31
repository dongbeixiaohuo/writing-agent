import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { createApplicationBridge } from '../../client-bridge/src/application-bridge.js';
import { ModelProviderBase, type ModelRequest, type ProviderStreamEvent } from '../../runtime/llm/src/index.js';
import { openWorkspaceStorage, type WorkspaceStorage } from '../../storage/src/index.js';
import type { RunBudget } from '../../runtime/session/src/index.js';
import { WritingApplicationService } from '../src/index.js';
import { activeFactBlockers } from '../src/fact-blocker-follow-up.js';

const actor = { kind: 'user', id: 'fact-fixture' } as const;
const model = { model: 'offline', parameters: {} };
const headQuotes = Array.from({ length: 8 }, (_, i) => `示例项目（编号 ${i + 1}）在2025年发布。`);
const tailQuote = '后记中的试验项目在2026年发布。';
const shortBody = `# 稿件\n\n${headQuotes[0]}`;
const longBody = `# 稿件\n\n${headQuotes.join('\n\n')}\n\n${'以下属于个人观点。'.repeat(2360)}\n\n${tailQuote}`;
const selected = [...headQuotes.slice(0, 7), tailQuote];
const bareParagraphs = new Map([
  ['P19', '该框架把职业看成一束任务。任务自动化未必导致岗位自动化。'],
  ['P23', '该研究只考察丹麦的暴露职业。结论不能外推到十年之后。'],
]);
const interruption = 'stop at fixed fact receipt';
type RequestInput =
  | { factPhase: 'extract'; body?: string; paragraphs?: Record<string, string>; sentenceStarts?: Record<string, string>; part?: { index: number; start: number; end: number }; bodyVersionId: string }
  | { factPhase: 'verify'; claims: { claimId: string; articleQuote: string; claimText: string }[]; bodyVersionId: string };

function extractionBody(input: Extract<RequestInput, { factPhase: 'extract' }>) {
  return input.body ?? Object.values(input.paragraphs ?? {}).join('');
}

class FactProvider extends ModelProviderBase {
  readonly requests: { input: RequestInput; system: string; size: number }[] = [];

  locator?: { paragraphId: string; claimText: string };

  constructor(private readonly scenario: 'plain' | 'quote' | 'repeat-quote' | 'json' | 'fourth' | 'long-details' | 'paragraphs' | 'work-title' | 'bare-paragraphs' | 'oversized-paragraph' | 'unbound-gap' | 'bad-row' | 'duplicate-repair' | 'title' | 'title-proof' | 'title-bad-proof' | 'title-ellipsis' | 'title-splice' = 'plain') {
    super('fixed-fact-bounded', '1', { protocol: 'mock', tools: 'supported', streaming: 'supported', usage: 'unknown' });
  }

  protected async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
    assert.deepEqual(request.messages.map(message => message.role), ['system', 'user']);
    assert.equal(request.tools?.length ?? 0, 0);
    const input: RequestInput = JSON.parse(request.messages[1]!.content);
    const system = request.messages[0]!.content;
    this.requests.push({ input, system, size: request.messages.reduce((size, item) => size + item.content.length, 0) });
    let output: unknown;
    const titleProof = this.scenario === 'title-proof' || this.scenario === 'title-bad-proof' || this.scenario === 'title-ellipsis' || this.scenario === 'title-splice';
    if (input.factPhase === 'extract') {
      if (this.locator) {
        const location = system.includes('FACT_SENTENCE_RANGE_INVALID')
          ? { paragraphId: 'P3', claimText: input.paragraphs!.P3!.trim() } : this.locator;
        yield { type: 'text_delta', delta: JSON.stringify({ claims: [{ ...location, matchedEvidenceIds: ['E042'] }] }) };
        yield { type: 'completed', finishReason: 'stop' };
        return;
      }
      if (this.scenario === 'title' || titleProof) {
        assert.match(system, /标题也一样.*作者的主张和可验证的事实.*某种效果，仍须核对/u);
        assert.match(system, /读整段.*虚拟人物.*真人经历.*真实事件、研究和统计照查/u);
        assert.match(system, /标题和正文有同一事实，只提交一条/u);
        assert.match(system, /背景事件和细节分属不同原句，分列多条 T/u);
        output = { claims: [
          { paragraphId: 'T', bodyParagraphId: 'P2', claimText: headQuotes[0], ...(titleProof ? { matchedEvidenceIds: ['E042'] } : {}) },
          { paragraphId: 'P2', claimText: '第一个示例项目的发布年份是2025年' },
          { paragraphId: 'P2', claimText: '示例项目由地方档案馆维护', separateBodyFact: true },
          { paragraphId: 'P3', claimText: headQuotes[1] },
        ] };
        yield { type: 'text_delta', delta: JSON.stringify(output) };
        yield { type: 'completed', finishReason: 'stop' };
        return;
      }
      if (this.scenario === 'oversized-paragraph') {
        assert.ok(input.paragraphs!.P1!.length > 1200);
        yield { type: 'text_delta', delta: JSON.stringify({ claims: [{
          paragraphId: system.includes('FACT_SENTENCE_RANGE_INVALID') ? 'P1.1' : 'P1', claimText: '示例项目于2025年发布', matchedEvidenceIds: [],
        }] }) };
        yield { type: 'completed', finishReason: 'stop' };
        return;
      }
      if (this.scenario === 'bare-paragraphs') {
        for (const [id, text] of bareParagraphs) assert.equal(input.paragraphs?.[id]?.trim(), text);
        yield { type: 'text_delta', delta: JSON.stringify({ claims: [
          { paragraphId: 'P19', claimText: '职业由多项任务组成', matchedEvidenceIds: [] },
          { paragraphId: 'P19.2', claimText: '任务自动化未必导致岗位自动化', matchedEvidenceIds: [] },
          { paragraphId: 'P23', claimText: '丹麦研究不能外推到十年之后', matchedEvidenceIds: [] },
        ] }) };
        yield { type: 'completed', finishReason: 'stop' };
        return;
      }
      if (this.scenario === 'work-title') {
        yield { type: 'text_delta', delta: JSON.stringify({ claims: [
          { paragraphId: 'P2.2', claimText: '图书馆增加两场讲座', matchedEvidenceIds: ['E042'] },
          { paragraphId: 'P3.2', claimText: '展厅改在周二闭馆', matchedEvidenceIds: [] },
          { paragraphId: 'P2.4', claimText: '两场讲座均为免费', matchedEvidenceIds: [] },
        ] }) };
        yield { type: 'completed', finishReason: 'stop' };
        return;
      }
      if (this.scenario === 'paragraphs') {
        assert.deepEqual(input.paragraphs, { P1: '# 稿件\r\n\r\n', P2: '星海研究院发布了一份报告。报告涵盖了54人。数据采集在2025年结束。' });
        assert.match(input.sentenceStarts?.['P2.2'] ?? '', /^报告涵盖了54人/u);
        assert.match(input.sentenceStarts?.['P2.3'] ?? '', /^数据采集在2025/u);
        assert.equal(request.parameters.lightReasoning, true);
        assert.equal('body' in input, false);
        yield { type: 'text_delta', delta: JSON.stringify({ claims: [
          { paragraphId: system.includes('FACT_PARAGRAPH_NOT_IN_ARTICLE') ? 'P2.1-2' : 'P9.2', claimText: '星海研究院报告涵盖54人', matchedEvidenceIds: ['E042'], suggestedQuery: 'Xinghai Institute sample included 54 participants' },
          { paragraphId: 'P2.3', claimText: '星海研究院数据采集在2025年结束', matchedEvidenceIds: [] },
        ] }) };
        yield { type: 'completed', finishReason: 'stop' };
        return;
      }
      const quotes = [...headQuotes, tailQuote].filter(quote => extractionBody(input).includes(quote));
      if (this.scenario === 'repeat-quote' || this.scenario === 'quote' && !system.includes('FACT_CLAIM_NOT_IN_ARTICLE')) {
        quotes[0] = quotes[0]!.replace('。', '！');
      }
      if (this.scenario === 'json' && !system.includes('STAGE_OUTPUT_JSON_INVALID')) {
        yield { type: 'text_delta', delta: '{"claims": [' };
        yield { type: 'completed', finishReason: 'stop' };
        return;
      }
      const excessiveDetails = this.scenario === 'long-details' && input.part?.index === 0 && !system.includes('FACT_EXTRACTION_DETAIL_LIMIT');
      output = { claims: quotes.map(articleQuote => {
        const paragraphId = this.scenario === 'plain' && Object.entries(input.paragraphs ?? {}).find(([, text]) => text.trim() === articleQuote)?.[0];
        return { ...(paragraphId ? { paragraphId } : { articleQuote, location: 'body' }),
          claimText: excessiveDetails ? articleQuote + '说明'.repeat(280) : articleQuote,
          matchedEvidenceIds: [], suggestedQuery: '示例项目 发布年份' };
      }), noFactualClaimsReason: quotes.length ? '' : '本段只有个人观点。' };
    } else {
      assert.equal(request.parameters.lightReasoning, true);
      const attempt = this.requests.filter(request => request.input.factPhase === 'verify').length;
      const status = this.scenario === 'fourth' && attempt < 3 ? (attempt === 1 ? 'partial' : 'unverifiable') : 'UNSUPPORTED';
      const judgments = input.claims.map((claim, index) => ({
        claimId: claim.claimId, status, important: this.scenario !== 'title', summary: '材料不足。', action: '补充原始材料。', evidenceIds: [],
        ...(this.scenario === 'title' && index === 0 ? { titleEvidence: null, blockerResolution: null } : {}),
        ...(titleProof && index === 0 ? { status: 'SUPPORTED', evidenceIds: ['E042'],
          titleEvidence: { evidenceId: 'E042', sourceQuote: this.scenario === 'title-splice'
            ? (attempt === 1 ? headQuotes[0] + '登记已完成。' : [headQuotes[0], '登记已完成。'])
            : this.scenario === 'title-ellipsis' && attempt === 1
            ? '示例项目……在2025年发布。' : this.scenario === 'title-bad-proof' ? headQuotes[1] : headQuotes[0] } } : {}),
        ...(this.scenario === 'unbound-gap' && index === 0 ? { partial: true, gapQuote: headQuotes[1], uncoveredPoint: '相邻项目何时发布。' } : {}),
        ...((this.scenario === 'bad-row' || this.scenario === 'duplicate-repair') && index === 1 ? { evidenceIds: ['C002.5'] } : {}),
      }));
      if (this.scenario === 'duplicate-repair' && attempt === 2) judgments.push({ ...judgments[0]!, summary: '另一条依据也不足。' });
      output = { judgments };
    }
    yield { type: 'text_delta', delta: JSON.stringify(output) };
    yield { type: 'completed', finishReason: 'stop' };
  }
}

it('repairs a missing locator without re-extracting or replacing its valid sibling', async t => {
  const first = '图书馆增加两场讲座。';
  const last = '展厅改在周二闭馆。';
  const f = fixture('# 通知\n\n' + first + last);
  t.after(() => f.close());
  const missing = { claimText: last, matchedEvidenceIds: [] };
  const attempts: { system: string; repairRows: unknown }[] = [];
  const provider = new class extends FactProvider {
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      const input = JSON.parse(request.messages[1]!.content);
      if (input.factPhase !== 'extract') return yield* super.providerStream(request);
      attempts.push({ system: request.messages[0]!.content, repairRows: input.repairRows });
      const claims = attempts.length === 1
        ? [{ paragraphId: 'P2.1', claimText: first, matchedEvidenceIds: ['E042'] }, missing]
        : [{ ...missing, paragraphId: 'P2.2' }];
      yield { type: 'text_delta', delta: JSON.stringify({ claims }) };
      yield { type: 'completed', finishReason: 'stop' };
    }
  }();
  const run = f.start(provider);
  assert.ok((await run.result).ok);
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[1]!.repairRows, [missing]);
  assert.match(attempts[1]!.system, /claims\[1\]\.paragraphId=缺失/u);
  const claims = f.storage.getFactCheckStatus(f.projectId).assessment?.payload.claims;
  assert.deepEqual(claims?.map(c => [c.articleQuote, c.claimText]), [[first, first], [last, last]]);
});

it('supplies feedback to the first model request when the author resumes the same rejected fact stage', async t => {
  const f = fixture(shortBody);
  t.after(() => f.close());
  const initial = new FactProvider('repeat-quote');
  const run = f.start(initial);
  const result = await run.result;
  assert.equal(result.ok ? 'passed' : result.error.code, 'STAGE_OUTPUT_NOT_SAVED');
  const cold = new FactProvider('quote');
  assert.equal((await f.restart(run.runId, run.sessionId, cold)).length, 1);
  assert.deepEqual(cold.requests.map(request => request.input.factPhase), ['extract', 'verify']);
  assert.match(cold.requests[0]!.system, /FACT_CLAIM_NOT_IN_ARTICLE.*claims\[0\]\.articleQuote/u);
  assert.doesNotMatch(cold.requests[1]!.system, /FACT_CLAIM_NOT_IN_ARTICLE/u);
  assert.equal(receipts(f.storage, run.runId, 'submit_fact_check').length, 1);
});

it('locates a total burden separately from eligibility without adding a fact round or putting prose in the system message', async t => {
  const line = '小章返程的开销，仍要由自己承担。';
  const f = fixture('# 出差\n\n这家公司不再报销车票。\n\n' + line + '\n\n“费用全由她承担。”');
  t.after(() => f.close());
  const provider = new FactProvider();
  provider.locator = { paragraphId: 'P3', claimText: line };
  await f.start(provider).result;
  assert.deepEqual(provider.requests.map(r => r.input.factPhase), ['extract', 'verify']);
  assert.match(provider.requests[0]!.system, /核对 P3 中谁实际承担/u);
  assert.doesNotMatch(provider.requests[0]!.system, /小章/u);
  const check = provider.requests[1]!.input;
  assert.ok(check.factPhase === 'verify' && check.claims[0]?.articleQuote === line);
});

it('recovers adjacent paragraph coordinates and a semicolon counted as two sentences without another model request', async t => {
  const start = '维修班从旧仓库领走了一套备用传动装置。';
  const end = '维修班把备用传动装置运到车间；当天傍晚安装在二号机组上。';
  const body = '# 周记\r\n\r\n天气晴朗。' + start + '\r\n\r\n' + end;
  for (const paragraphId of ['P2.2-3.2', 'P2.2-P3.1', 'P2.2-2.2', 'P3.1-2']) {
    const f = fixture(body);
    t.after(() => f.close());
    const provider = new FactProvider();
    const quote = paragraphId === 'P3.1-2' ? end : paragraphId === 'P2.2-2.2' ? start : start + '\r\n\r\n' + end;
    provider.locator = { paragraphId, claimText: quote.replace(/\s/g, '') };
    const run = f.start(provider);
    assert.ok((await run.result).ok);
    assert.deepEqual(provider.requests.map(r => r.input.factPhase), ['extract', 'verify']);
    const claims = f.storage.getFactCheckStatus(f.projectId).assessment?.payload.claims;
    assert.deepEqual(claims?.map(c => c.articleQuote), [quote]);
    assert.equal(claims![0]!.status, 'UNSUPPORTED');
  }
});

it('keeps ambiguous ranges, headings and invented sentences on the correction path', async t => {
  const line = '北站开始发放车票；南站仍在检修闸机。';
  for (const paragraphId of ['P3.1-2', 'P3.1-3', 'P2.1-P3.1', 'P1.1-3.1', 'P3.1-2.1']) {
    const f = fixture('# 车站\n\n## 北站开始发放车票\n\n' + line);
    t.after(() => f.close());
    const provider = new FactProvider();
    provider.locator = { paragraphId, claimText: '北站开始发放车票。' };
    assert.ok((await f.start(provider).result).ok);
    assert.deepEqual(provider.requests.map(r => r.input.factPhase), ['extract', 'extract', 'verify']);
    assert.match(provider.requests[1]!.system, /FACT_SENTENCE_RANGE_INVALID/u);
  }
});

it('restores two independent claims in the same paragraph and retries an invalid paragraph ID', async t => {
  const f = fixture('# 稿件\r\n\r\n星海研究院发布了一份报告。报告涵盖了54人。数据采集在2025年结束。');
  t.after(() => f.close());
  const provider = new FactProvider('paragraphs');
  const run = f.start(provider);
  assert.ok((await run.result).ok);
  assert.deepEqual(provider.requests.map(request => request.input.factPhase), ['extract', 'extract', 'verify']);
  assert.match(provider.requests[1]!.system, /FACT_PARAGRAPH_NOT_IN_ARTICLE.*claims\[0\]\.paragraphId.*P9\.2/u);
  const claims = f.storage.getFactCheckStatus(f.projectId).assessment?.payload.claims;
  assert.deepEqual(claims?.map(claim => [claim.articleQuote, claim.claimText, claim.location]), [
    ['星海研究院发布了一份报告。报告涵盖了54人。', '星海研究院报告涵盖54人', 'body'],
    ['数据采集在2025年结束。', '星海研究院数据采集在2025年结束', 'body'],
  ]);
  const prepared = receipts(f.storage, run.runId, 'prepare_fact_check')[0]?.payload.result as { result: { claims: { suggestedQuery: string }[] } };
  assert.deepEqual(prepared.result.claims.map(claim => claim.suggestedQuery), ['Xinghai Institute sample included 54 participants', '星海研究院数据采集在2025年结束']);
});

it('keeps both halves of a work title in the quoted sentence without renumbering the next fact', async t => {
  const a = '周刊报道《今晚去哪儿？图书馆夜读指南》提到，图书馆增加两场讲座。';
  const b = '通讯《别跑空！展厅开放时间》提到，展厅改在周二闭馆。';
  const f = fixture('# 夜读\n\n现在有了新选择。' + a + '两场讲座均为免费。\n\n' + b + '最后一天不开放。');
  t.after(() => f.close());
  const provider = new FactProvider('work-title');
  assert.ok((await f.start(provider).result).ok);
  const claims = f.storage.getFactCheckStatus(f.projectId).assessment?.payload.claims;
  assert.deepEqual(claims?.map(claim => claim.articleQuote), [a, b, '两场讲座均为免费。']);
  assert.match(provider.requests[0]!.system, /设定的读者处境.*普遍结论/u);
});

it('accepts bare multi-sentence paragraphs and preserves an explicit sentence anchor in the same paragraph', async t => {
  const body = Array.from({ length: 23 }, (_, index) => bareParagraphs.get(`P${index + 1}`) ?? '我记录自己的感受。').join('\n\n');
  const f = fixture(body);
  t.after(() => f.close());
  const provider = new FactProvider('bare-paragraphs');
  assert.ok((await f.start(provider).result).ok);
  assert.deepEqual(provider.requests.map(request => request.input.factPhase), ['extract', 'verify']);
  const claims = f.storage.getFactCheckStatus(f.projectId).assessment?.payload.claims;
  assert.deepEqual(claims?.map(claim => [claim.articleQuote, claim.claimText]), [
    [bareParagraphs.get('P19'), '职业由多项任务组成'],
    ['任务自动化未必导致岗位自动化。', '任务自动化未必导致岗位自动化'],
    [bareParagraphs.get('P23'), '丹麦研究不能外推到十年之后'],
  ]);
});

it('asks for an actual sentence range when a bare paragraph exceeds the quote limit', async t => {
  const original = headQuotes[0]!;
  const f = fixture(original + '我记录自己的感受。'.repeat(180));
  t.after(() => f.close());
  const provider = new FactProvider('oversized-paragraph');
  assert.ok((await f.start(provider).result).ok);
  assert.deepEqual(provider.requests.map(request => request.input.factPhase), ['extract', 'extract', 'verify']);
  assert.match(provider.requests[1]!.system, /FACT_SENTENCE_RANGE_INVALID.*paragraphId.*P1.*sentenceCount/u);
  assert.deepEqual(f.storage.getFactCheckStatus(f.projectId).assessment?.payload.claims.map(claim => claim.articleQuote), [original]);
});

function fixture(body: string, evidence = '{"claims":[],"notes":"无外部资料。"}') {
  const workspacePath = mkdtempSync(join(tmpdir(), 'wa-bounded-fact-'));
  let storage = openWorkspaceStorage({ workspacePath });
  const projectId = 'p';
  const initial = new WritingApplicationService({ storage });
  initial.createProject({ operationId: 'project', projectId, name: '固定核查', mode: 'quick', actor });
  for (const [kind, content] of [['body', body], ['evidence', evidence]] as const) {
    const saved = storage.commitArtifactVersion({ projectId, actor, kind, content, logicalKey: 'main', baseVersionId: null,
      expectedProjectRevision: storage.inspectProject(projectId)!.revision, operationId: `seed-${kind}`, reason: 'manual' });
    assert.ok(saved.ok);
  }
  return {
    projectId,
    get storage() { return storage; },
    start(provider: FactProvider, budget?: RunBudget) {
      return new WritingApplicationService({ storage, provider }).startFactCheck({
        ...model, projectId, expectedProjectRevision: storage.inspectProject(projectId)!.revision, ...(budget ? { budget } : {}),
      });
    },
    async restart(runId: string, sessionId: string, provider: FactProvider) {
      storage.close();
      storage = openWorkspaceStorage({ workspacePath });
      const service = new WritingApplicationService({ storage, provider });
      service.recoverWorkspace();
      const bridge = createApplicationBridge({ service, model: { ...model, providerLabel: 'offline', credentialReference: 'offline' },
        workspaceId: 'bounded-fact', initialProjectId: projectId, initialSessionId: sessionId });
      try {
        await bridge.resumeRun(runId, 'resume', { operationId: 'reopen' });
        for (let i = 0; i < 300 && storage.getRun(runId)?.status === 'running'; i++) await sleep(10);
        await bridge.refresh();
        return (bridge.getSnapshot().timelineBySession[sessionId] ?? []).filter(item => item.id.endsWith(':fact-report'));
      } finally { bridge.dispose(); }
    },
    close() { storage.close(); rmSync(workspacePath, { recursive: true, force: true }); },
  };
}

function receipts(storage: WorkspaceStorage, runId: string, toolName: string) {
  return storage.listRunEvents(runId).filter(event => {
    const result = event.payload.result as { ok?: boolean; toolName?: string } | undefined;
    return event.type === 'tool.completed' && result?.ok && result.toolName === toolName;
  });
}

it('completes the report without rejudging other claims when a partial gap quotes a neighboring claim', async t => {
  const provider = new FactProvider('unbound-gap');
  const f = fixture([headQuotes[0], headQuotes[1]].join('\n\n'));
  t.after(() => f.close());
  const run = f.start(provider);
  assert.ok((await run.result).ok);
  assert.deepEqual(provider.requests.map(request => request.input.factPhase), ['extract', 'verify']);
  const claims = f.storage.getFactCheckStatus(f.projectId).assessment?.payload.claims ?? [];
  assert.equal(claims.length, 2);
  assert.equal(claims[0]?.articleQuote, headQuotes[0]);
  assert.equal(claims[0]?.externalGap, undefined);
  assert.match(claims[0]?.evidenceSummary ?? '', /未能对应到所选成稿原句/u);
  assert.equal(claims[1]?.evidenceSummary, '材料不足。');
  assert.equal(receipts(f.storage, run.runId, 'submit_fact_check').length, 1);
});

it('keeps a separately located title premise through a numeric split and retries only its misbound proof', async t => {
  const premise = '80元补给维修站';
  const title = premise + '，没投保的车主损失谁接';
  const first = '接单满30天的维修站领取80元维修补贴。';
  const second = '受访的几位车主说自己没有投保。';
  const source = '这80元维修补贴发给维修站。';
  const f = fixture(['# ' + title, first, second].join('\n\n'), JSON.stringify({ claims:
    [first, source + second].map((source_quote, i) => ({
      evidence_id: 'E04' + (i + 2), claim_type: 'fact', claim_text: source_quote, source_quote,
      source_title: '维修补助', source_publisher: '城市日报', source_url: 'https://example.test/' + i,
      accessed_at: '2026-12-01', reliability: 'high', use_boundary: '采访', verification_status: 'search_excerpt',
    })) }));
  t.after(() => f.close());
  const provider = new class extends FactProvider {
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      const input = JSON.parse(request.messages[1]!.content);
      this.requests.push({ input, system: request.messages[0]!.content, size: 0 });
      const output = input.factPhase === 'extract' ? { claims: [
        { paragraphId: 'T', bodyParagraphId: 'P2', claimText: first, matchedEvidenceIds: ['E042'] },
        { paragraphId: 'T', bodyParagraphId: 'P3', claimText: second, matchedEvidenceIds: ['E043'] },
      ] } : { judgments: input.claims.map(({ claimId }: {claimId: string}) => {
        if (claimId === 'C003') return { claimId, status: 'SUPPORTED', important: false, summary: '补贴要求接单满30天。',
          action: '无需修改。', evidenceIds: ['E042'] };
        const wrong = claimId === 'C001' && this.requests.length === 2;
        return { claimId, status: 'SUPPORTED', important: false, summary: '报道记载了这项事实。', action: '无需修改。',
          evidenceIds: wrong ? ['E042','E043'] : ['E043'],
          titleEvidence: { evidenceId: wrong ? 'E042' : 'E043', sourceQuote: claimId === 'C001' ? source : second } };
      }) };
      yield { type: 'text_delta', delta: JSON.stringify(output) };
      yield { type: 'completed', finishReason: 'stop' };
    }
  }();
  await f.start(provider).result;
  const checks = provider.requests.flatMap(r => r.input.factPhase === 'verify' ? [r.input.claims] : []);
  assert.equal(checks[0]?.[0]?.claimText, premise);
  assert.equal(checks[0]?.[0]?.articleQuote, title);
  assert.equal(checks[0]?.[1]?.claimText, second);
  assert.equal(checks[0]?.[2]?.articleQuote, first);
  assert.deepEqual(checks.map(batch => batch.map(c => c.claimId)), [['C001','C002','C003'], ['C001']]);
  const result = f.storage.getFactCheckStatus(f.projectId).assessment?.payload.claims;
  assert.deepEqual(result?.map(c => [c.status, c.ledgerComparison?.evidenceIds]), [
    ['SUPPORTED', ['E043']], ['SUPPORTED', ['E043']], ['SUPPORTED', ['E042']],
  ]);
});

for (const scenario of ['verified', 'missing-sibling', 'wrong-gap', 'wrong-source', 'wrong-action',
  'qualified', 'other-object', 'negated'] as const)
it('keeps split headline ownership on a row retry and rechecks both old locators: ' + scenario, async t => {
  const first = '博物馆延长开放时间2小时';
  const lead = scenario === 'qualified' ? '巡检发现疑似故障设备。' :
    scenario === 'other-object' ? '巡检发现疑似故障电梯。' :
    scenario === 'negated' ? '巡检未发现疑似故障设备。' : '';
  const second = lead ? '疑似故障设备停用30天' : '图书馆恢复借阅服务30天';
  const cited = lead ? '故障设备停用30天' : second;
  const unrelated = '图书馆整修用了30天';
  const title = first + '，' + second;
  const sources = [first + '。', second + '。'];
  const f = fixture(['# ' + title, ...sources].join('\n\n'), JSON.stringify({ claims: [first + '。', lead + cited + '。' + unrelated].map((source_quote, i) => ({
    evidence_id: 'E04' + (i + 2), claim_type: 'fact', claim_text: source_quote, source_quote,
    source_title: '城市文化服务', source_publisher: '城市日报', source_url: 'https://example.test/' + i,
    accessed_at: '2026-12-01', reliability: 'high', use_boundary: '采访', verification_status: 'search_excerpt',
  })) }));
  t.after(() => f.close());
  let initial = true;
  const checks: { claimId: string; claimText: string; evidence: { id: string }[] }[][] = [];
  const scopes: unknown[] = [];
  const provider = new class extends FactProvider {
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      const input = JSON.parse(request.messages[1]!.content);
      if (input.factPhase === 'verify') {
        checks.push(input.claims);
        scopes.push(input.titleScopes);
      }
      const output = input.factPhase === 'extract' ? { claims: [
        { paragraphId: 'T', bodyParagraphId: 'P2', claimText: first, matchedEvidenceIds: ['E042'] },
        // A fresh extraction need not rediscover the second title locator.
        ...(initial ? [{ paragraphId: 'T', bodyParagraphId: 'P3', claimText: second, matchedEvidenceIds: ['E043'] }] : []),
      ] } : { judgments: input.claims.map(({ claimId, claimText }: { claimId: string; claimText: string }) => {
        const id = claimText === first ? 'E042' : 'E043';
        const base = { claimId, important: true, action: '核对。', summary: '对照报道。', evidenceIds: [id] };
        if (initial && claimText === first) {
          if (checks.length === 1) return { ...base, status: 'SUPPORTED', evidenceIds: ['E042', 'E043'],
            titleEvidence: { evidenceId: 'E043', sourceQuote: second } };
          return { ...base, status: 'UNSUPPORTED', partial: true, gapQuote: scenario === 'wrong-gap' ? first : second,
            uncoveredPoint: '需要确认开放安排。', supplementQuery: '文化服务 开放安排' };
        }
        if (!initial && scenario === 'missing-sibling' && claimText === second) return { ...base, status: 'UNSUPPORTED' };
        return { ...base, status: 'SUPPORTED', summary: claimText === first ? 'E043也提到了延长时间。' : base.summary, titleEvidence: { evidenceId: id,
          sourceQuote: !initial && scenario === 'wrong-source' && claimText === second ? first :
            !initial && scenario === 'wrong-action' && claimText === second ? unrelated : claimText === first ? first : cited } };
      }) };
      yield { type: 'text_delta', delta: JSON.stringify(output) };
      yield { type: 'completed', finishReason: 'stop' };
    }
  }();
  const run = async () => {
    const result = await f.start(provider).result;
    assert.ok(result.ok, JSON.stringify(f.storage.listRunEvents(result.runId).slice(-2)));
    return f.storage.getFactCheckStatus(f.projectId).assessment!.payload.claims;
  };
  const old = await run();
  assert.deepEqual(checks.map(rows => rows.map(c => c.claimId)), [['C001', 'C002'], ['C001']]);
  assert.deepEqual(scopes[1], [{ claimId: 'C001', claimText: first }, { claimId: 'C002', claimText: second }]);
  assert.deepEqual(scopes[0], scopes[1]);
  assert.deepEqual(checks[1]![0]!.evidence.map(e => e.id), ['E042']);
  assert.deepEqual(old.map(c => c.status), ['UNSUPPORTED', 'SUPPORTED']);
  initial = false;
  const current = await run();
  if (scenario !== 'wrong-gap') assert.deepEqual(checks[2]!.map(c => c.evidence.map(e => e.id)), [['E042'], ['E043']]);
  const passed = scenario === 'verified' || scenario === 'qualified';
  assert.equal(current[0]?.priorBlocker?.status, passed ? 'resolved_by_evidence' : 'unresolved');
  assert.equal(f.storage.getFactCheckStatus(f.projectId).status, passed ? 'passed' : 'blocked');
  if (passed) {
    assert.equal(current[0]?.evidenceSummary, 'E042 原文「' + first + '」');
    const project = f.storage.inspectProject(f.projectId)!;
    const binding = { body: f.storage.getArtifactVersion(project.latestBodyVersionId!)!,
      evidence: f.storage.getArtifactVersion(project.currentEvidenceVersionId!)!, titleVersionId: project.currentTitleVersionId, finalTitle: title };
    assert.deepEqual(activeFactBlockers(f.storage, f.projectId, 'future', binding), []);
    assert.equal(activeFactBlockers(f.storage, f.projectId, 'future',
      { ...binding, evidence: { ...binding.evidence, id: 'new-version' } }).length, 1);
  }
});

for (const scenario of ['verified', 'expanded', 'opposite', 'missing-subject', 'wrong-amount', 'different-gap'] as const)
it('rechecks both premises of a previously blocked question after a collapsed extraction: ' + scenario, async t => {
  const premise = '80元补给维修站';
  const question = '没投保的车主损失谁承担';
  const title = premise + '，' + question;
  const first = '这笔80元维修补贴补给承担交通事故车辆维修任务的指定维修站。';
  const expanded = '每辆车80元补给承担交通事故车辆维修任务的指定维修站。';
  const opposite = expanded.replace('元补给', '元不补给');
  const second = '受访的几位车主说自己没有投保。';
  const f = fixture(['# ' + title, first, second].join('\n\n'), JSON.stringify({ claims:
    [first, '记者走访了领取80元补贴的维修站。' + second].map((source_quote, i) => ({
      evidence_id: 'E04' + (i + 2), claim_type: 'fact', claim_text: source_quote, source_quote,
      source_title: '车辆维修', source_publisher: '城市日报', source_url: 'https://example.test/' + i,
      accessed_at: '2026-12-01', reliability: 'high', use_boundary: '采访', verification_status: 'search_excerpt',
    })) }));
  t.after(() => f.close());
  t.mock.method(globalThis, 'fetch', async () => Response.json({ results: [
    { title: '车主损失与车辆维修', url: 'https://example.test/gap',
      content: '受访车主介绍，维修站可以领取补贴。没有投保的车主损失由谁承担，具体办法还在讨论中。' },
  ] }));
  let initial = true;
  const provider = new class extends FactProvider {
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      const input = JSON.parse(request.messages[1]!.content);
      this.requests.push({ input, system: request.messages[0]!.content, size: 0 });
      const output = input.factPhase === 'extract' ? { claims: [
        !initial && (scenario === 'expanded' || scenario === 'opposite')
          ? { paragraphId: 'T', claimText: scenario === 'expanded' ? expanded : opposite, matchedEvidenceIds: ['E042', 'E043'] }
          : { paragraphId: 'T', bodyParagraphId: 'P2', claimText: title, matchedEvidenceIds: ['E042'] },
        ...(initial ? [{ paragraphId: 'T', bodyParagraphId: 'P3', claimText: second, matchedEvidenceIds: ['E043'] }] : []),
      ] } : { judgments: input.claims.map(({ claimId, claimText, route }: {claimId: string; claimText: string; route: string}) => {
        const id = claimText === second ? 'E043' : 'E042';
        const base = { claimId, important: true, action: '核对。', summary: '对照采访。', evidenceIds: [id] };
        if (route === 'gap') return { ...base, status: 'UNSUPPORTED', evidenceIds: ['C001.1'] };
        if (initial && claimText === title) return { ...base, status: 'UNSUPPORTED', partial: true, gapQuote: question,
          uncoveredPoint: scenario === 'different-gap' ? '车主是否真的没有投保' : '没有投保的车主损失由谁承担',
          supplementQuery: '车主 车辆维修 补贴 保险' };
        if (!initial && scenario === 'missing-subject' && claimText === second) return { ...base, status: 'UNSUPPORTED' };
        if (claimText === opposite) return { ...base, status: 'CONTRADICTED' };
        const sourceQuote = claimText === second ? second : scenario === 'wrong-amount' ? '指定维修站。' : first;
        return { ...base, status: 'SUPPORTED', titleEvidence: { evidenceId: id, sourceQuote } };
      }) };
      yield { type: 'text_delta', delta: JSON.stringify(output) };
      yield { type: 'completed', finishReason: 'stop' };
    }
  }();
  const service = new WritingApplicationService({ storage: f.storage, provider, factSearchConfiguration: () => ({
    parallelEnabled: false, tavilyEnabled: true, authorizationMode: 'enabled_services', getTavilyKey: async () => 'fixture',
  }) });
  const run = async () => {
    const result = await service.startFactCheck({ ...model, projectId: f.projectId,
      expectedProjectRevision: f.storage.inspectProject(f.projectId)!.revision }).result;
    assert.ok(result.ok, JSON.stringify(f.storage.listRunEvents(result.runId).slice(-2)));
    return f.storage.getFactCheckStatus(f.projectId).assessment!.payload.claims;
  };
  const old = await run();
  assert.equal(old[0]?.externalGap?.status, 'UNSUPPORTED');
  assert.equal(old[1]?.status, 'SUPPORTED');
  initial = false;
  const current = await run();
  const project = f.storage.inspectProject(f.projectId)!;
  const binding = { body: f.storage.getArtifactVersion(project.latestBodyVersionId!)!,
    evidence: f.storage.getArtifactVersion(project.currentEvidenceVersionId!)!, titleVersionId: project.currentTitleVersionId,
    finalTitle: title };
  const verified = scenario === 'verified' || scenario === 'expanded';
  const exported = service.exportPublication({ projectId: f.projectId, actor, operationId: 'publish',
    expectedProjectRevision: project.revision, bodyVersionId: binding.body.id, format: 'txt',
    factSnapshotId: f.storage.getFactCheckStatus(f.projectId).assessment!.snapshotId });
  assert.equal(exported.ok, verified);
  if (!exported.ok) assert.equal(exported.code, 'FACT_GATE_NOT_PASSED');
  if (scenario === 'opposite') {
    assert.deepEqual(current.map(c => c.claimText), [premise, second, opposite]);
    assert.equal(current[2]?.status, 'CONTRADICTED');
    assert.equal(current[2]?.risk, 'red');
    return;
  }
  assert.deepEqual(current.map(c => c.claimText), scenario === 'different-gap' ? [title] :
    [scenario === 'expanded' ? expanded : premise, second]);
  assert.equal(current[0]?.priorBlocker?.status, verified ? 'resolved_by_evidence' : 'unresolved');
  if (verified) {
    assert.equal(current[0]?.priorBlocker?.previousFinding, old[0]?.evidenceSummary);
    assert.deepEqual(current.map(c => c.matchedEvidenceId), ['E042', 'E043']);
    assert.deepEqual(activeFactBlockers(f.storage, f.projectId, 'future', binding), []);
    assert.equal(activeFactBlockers(f.storage, f.projectId, 'future',
      { ...binding, evidence: { ...binding.evidence, id: 'different-ledger' } }).length, 1);
  } else assert.equal(current[0]?.risk, 'red');
});

it('judges a shared title and body fact only once and blocks the unsupported title, leaving a body-only gap nonblocking', async t => {
  const provider = new FactProvider('title');
  const sharedSentence = headQuotes[0]!.slice(0, -1) + '，由地方档案馆维护。';
  const f = fixture(['# ' + headQuotes[0], sharedSentence, headQuotes[1]].join('\n\n'));
  t.after(() => f.close());
  const run = f.start(provider);
  const result = await run.result;
  const status = f.storage.getFactCheckStatus(f.projectId);
  assert.equal(status.status, 'blocked', JSON.stringify({ result, events: f.storage.listRunEvents(run.runId).slice(-4)
    .map(e => [e.type, e.payload.stopReason, (e.payload.result as any)?.error ?? e.payload.error]) }));
  const claims = status.assessment!.payload.claims;
  assert.equal(provider.requests.length, 2, 'an explicitly absent title citation must not trigger another paid judgment');
  assert.deepEqual(claims.map(claim => [claim.location, claim.risk]), [['title','red'], ['body','yellow'], ['body','yellow']]);
  assert.equal(claims[1]!.claimText, '示例项目由地方档案馆维护');
  assert.equal(claims[0]!.bodyQuote, sharedSentence);
  assert.deepEqual(status.assessment!.blockers, [claims[0]!.claimId]);
  assert.match(status.assessment!.reportContent, /位置：标题、正文.*正文对应原文：示例项目/su);
  assert.match(status.assessment!.reportContent, /换一个不依赖这条说法的标题/u);
  assert.deepEqual(provider.requests.map(request => request.input.factPhase), ['extract', 'verify']);
  assert.equal(receipts(f.storage, run.runId, 'submit_fact_check').length, 1);
});

for (const explicit of [false, true]) it(`keeps a body-only date separate from a supported headline and compares both accounts (separate row: ${explicit})`, async t => {
  const title = '乘客买好车票后，“没能回家”';
  const body = '乘客早在9月就买好了12月3日回乡的车票。';
  const other = '乘客12月4日搬了家。';
  const tail = explicit ? [] : Array.from({ length: 6 }, (_, index) => `车站12月${index + 5}日加开了班车。`);
  const reports = [
    '乘客9月就已购买了12月3日回乡的车票。',
    '乘客原本买好了12月4日回老家的车票，后来没能回家。',
    '乘客12月4日搬了家，当天给邻居打过电话。' + tail.join(''),
  ];
  const f = fixture(['# ' + title, body + other, ...tail].join('\n\n'), JSON.stringify({ claims: reports.map((source_quote, i) => ({
    evidence_id: 'E04' + (i + 2), claim_type: 'date', claim_text: source_quote, source_quote,
    source_title: '返乡采访', source_publisher: '地方日报', source_url: 'https://example.test/' + i, accessed_at: '2026-12-01',
    reliability: 'high', use_boundary: '采访', verification_status: 'search_excerpt',
  })) }));
  t.after(() => f.close());
  const provider = new class extends FactProvider {
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      const input = JSON.parse(request.messages[1]!.content);
      this.requests.push({ input, system: request.messages[0]!.content, size: 0 });
      const matchedEvidenceIds = ['E042', 'E043', 'E044'];
      const output = input.factPhase === 'extract' ? { claims: [
        { paragraphId: 'T', bodyParagraphId: explicit ? 'P2.1' : 'P2.1-2', matchedEvidenceIds,
          claimText: explicit ? title : '乘客9月买了12月3日回乡的车票，没能回家，并于12月4日搬了家' },
        ...(explicit ? [{ paragraphId: 'P2.1', claimText: '乘客车票日期为12月3日', matchedEvidenceIds }] : []),
        { paragraphId: 'P2.2', claimText: other, matchedEvidenceIds: ['E044'] },
        ...tail.map((claimText, i) => ({ paragraphId: 'P' + (i + 3), claimText, matchedEvidenceIds: ['E044'] })),
      ] } : { judgments: input.claims.map((claim: { claimId: string; articleQuote: string }) => ({
        claimId: claim.claimId, status: 'SUPPORTED', important: false, summary: '有一条来源支持。', action: '无需修改。',
        evidenceIds: [claim.articleQuote === other || tail.includes(claim.articleQuote) ? 'E044' : 'E043'],
        ...(claim.articleQuote === title ? { titleEvidence: { evidenceId: 'E043', sourceQuote: reports[1] },
          action: '标题无需修改，正文日期应改为12月4日。' } : {}),
      })) };
      yield { type: 'text_delta', delta: JSON.stringify(output) };
      yield { type: 'completed', finishReason: 'stop' };
    }
  }();
  const run = f.start(provider);
  const result = await run.result;
  const claims = f.storage.getFactCheckStatus(f.projectId).assessment?.payload.claims ?? [];
  assert.deepEqual(claims.map(c => [c.articleQuote, c.status]), [
    [title, 'SUPPORTED'], [body, 'UNSUPPORTED'], [other, 'SUPPORTED'], ...tail.map(text => [text, 'SUPPORTED']),
  ], JSON.stringify({ result, claims: claims.map(c => [c.claimText, c.status]) }));
  assert.equal(claims[0]!.claimText, title);
  assert.deepEqual(claims[1]!.ledgerComparison?.evidenceIds, ['E042', 'E043']);
  assert.match(claims[1]!.evidenceSummary, /12月3日.*12月4日/u);
  assert.doesNotMatch(claims.map(c => c.recommendedAction).join(''), /改为.*4日/u);
  assert.equal(provider.requests.length, 2);
});

for (const scenario of ['title-proof', 'title-bad-proof', 'title-ellipsis', 'title-splice'] as const) it(`checks quoted title evidence against the actual source (${scenario})`, async t => {
  const supported = scenario !== 'title-bad-proof';
  const first = headQuotes[0]!;
  const f = fixture(['# ' + first, first, headQuotes[1]].join('\n\n'),
    JSON.stringify({ claims: [{ evidence_id: 'E042', claim_type: 'date', claim_text: first,
      source_quote: scenario === 'title-splice' ? first + '详情见公示。登记已完成。' : first,
      source_title: '项目登记', source_publisher: '项目档案馆', source_url: 'https://example.test/register',
      accessed_at: '2026-01-01', reliability: 'high', use_boundary: '仅说明该项目的发布年份。', verification_status: 'source_verified' }] }));
  t.after(() => f.close());
  const provider = new FactProvider(scenario);
  const run = f.start(provider);
  const result = await run.result;
  const state = f.storage.getFactCheckStatus(f.projectId);
  assert.equal(state.status, supported ? 'passed' : 'blocked', JSON.stringify({ result, events: f.storage.listRunEvents(run.runId).slice(-4)
    .map(e => [e.type, e.payload.stopReason, (e.payload.result as any)?.error ?? e.payload.error]) }));
  assert.equal(state.assessment!.payload.claims[0]!.status, supported ? 'SUPPORTED' : 'UNSUPPORTED');
  if (scenario === 'title-ellipsis' || scenario === 'title-splice') {
    const verified = provider.requests.flatMap(r => r.input.factPhase === 'verify' ? [r.input.claims.map(c => c.claimId)] : []);
    assert.ok(verified[0]!.length > 1);
    assert.deepEqual(verified.slice(1), [['C001']]);
    const requests = provider.requests.filter(r => r.input.factPhase === 'verify');
    assert.match(requests[0]!.system, /连续原文字符串，不套数组/u);
    assert.match(requests[1]!.system, /从原句开头引到句末/u);
  }
  assert.equal(receipts(f.storage, run.runId, 'submit_fact_check').length, 1);
});

for (const scenario of ['quote', 'json'] as const) {
  it(`returns the same assessment stage's ${scenario} validation without sending the rejected response as conversation`, async t => {
    const provider = new FactProvider(scenario);
    const f = fixture(shortBody);
    t.after(() => f.close());
    const run = f.start(provider);
    assert.ok((await run.result).ok);
    assert.deepEqual(provider.requests.map(request => request.input.factPhase), ['extract', 'extract', 'verify']);
    assert.deepEqual(provider.requests[0]!.input, provider.requests[1]!.input);
    if (scenario === 'quote') assert.match(provider.requests[1]!.system, /FACT_CLAIM_NOT_IN_ARTICLE.*claims\[0\]\.articleQuote.*2025年发布。/u);
    else assert.match(provider.requests[1]!.system, /STAGE_OUTPUT_JSON_INVALID/u);
    assert.doesNotMatch(provider.requests[2]!.system, /上次同一批结果被退回/u);
    assert.equal(receipts(f.storage, run.runId, 'submit_fact_check').length, 1);
    assert.equal(f.storage.getRun(run.runId)?.budget.maxModelRequests, 4);
  });
}

it('keeps the valid row across a restart and asks only for the row with an undelivered source', async t => {
  const first = new FactProvider('bad-row');
  const f = fixture(headQuotes.slice(0, 2).join('\n\n'));
  t.after(() => f.close());
  const settle = f.storage.settleRuntimeOperation.bind(f.storage);
  f.storage.settleRuntimeOperation = input => {
    const result = settle(input);
    if ((input.eventPayload.result as { toolName?: string } | undefined)?.toolName === 'record_fact_judgment') throw new Error(interruption);
    return result;
  };
  const run = f.start(first);
  await assert.rejects(run.result, new RegExp(interruption));
  assert.equal(f.storage.getFactCheckStatus(f.projectId).status, 'not_checked');
  const cold = new FactProvider();
  await f.restart(run.runId, run.sessionId, cold);
  assert.deepEqual(cold.requests.map(({ input }) => input.factPhase === 'verify' && input.claims.map(c => c.claimId)), [['C002']]);
  const claims = f.storage.getFactCheckStatus(f.projectId).assessment?.payload.claims;
  assert.deepEqual(claims?.map(c => [c.claimId, c.status]), [['C001', 'UNSUPPORTED'], ['C002', 'UNSUPPORTED']]);
  assert.doesNotMatch(JSON.stringify(claims), /C002\.5/);
  assert.equal(receipts(f.storage, run.runId, 'submit_fact_check').length, 1);
  assert.equal(f.storage.getRun(run.runId)?.status, 'completed');
});

it('identifies a repeated judgment on repair without losing the saved row or spending an extra request', async t => {
  const provider = new FactProvider('duplicate-repair');
  const f = fixture(headQuotes.slice(0, 2).join('\n\n'));
  t.after(() => f.close());
  const run = f.start(provider);
  await run.result;
  assert.deepEqual(provider.requests.slice(1).map(({input}) =>
    input.factPhase === 'verify' && input.claims.map(c => c.claimId)), [['C001', 'C002'], ['C002'], ['C002']]);
  assert.match(provider.requests[3]!.system, /judgments\[\]\.claimId.*重复.*C002.*只提交一条/u);
  assert.equal(receipts(f.storage, run.runId, 'submit_fact_check').length, 1);
  assert.deepEqual(f.storage.getFactCheckStatus(f.projectId).assessment?.payload.claims.map(c => c.claimId), ['C001', 'C002']);
});

it('submits the valid fourth short-paper judgment after a cold restart without another model dispatch', async t => {
  const first = new FactProvider('fourth');
  const f = fixture(shortBody);
  t.after(() => f.close());
  const settle = f.storage.settleRuntimeOperation.bind(f.storage);
  f.storage.settleRuntimeOperation = input => {
    const result = settle(input);
    if (input.state === 'completed' && (input.eventPayload.result as { toolName?: string } | undefined)?.toolName === 'record_fact_judgment') {
      throw new Error(interruption);
    }
    return result;
  };
  const run = f.start(first);
  await assert.rejects(run.result, new RegExp(interruption));
  assert.deepEqual(first.requests.map(request => request.input.factPhase), ['extract', 'verify', 'verify', 'verify']);
  assert.match(first.requests[2]!.system, /TOOL_INPUT_INVALID.*\/judgments\/0\/status/u);
  assert.equal(receipts(f.storage, run.runId, 'record_fact_judgment').length, 1);
  assert.equal(f.storage.getFactCheckStatus(f.projectId).status, 'not_checked');
  const cold = new FactProvider();
  assert.equal((await f.restart(run.runId, run.sessionId, cold)).length, 1);
  assert.equal(cold.requests.length, 0);
  assert.equal(receipts(f.storage, run.runId, 'record_fact_judgment').length, 1);
  assert.equal(receipts(f.storage, run.runId, 'submit_fact_check').length, 1);
  assert.equal(f.storage.getRun(run.runId)?.status, 'completed');
});

for (const stop of ['before extraction receipt', 'after extraction receipt', 'before judgment receipt', 'after judgment receipt'] as const) {
  it(`checks the entire long manuscript with bounded requests when interrupted ${stop}`, async t => {
    const provider = new FactProvider();
    const f = fixture(longBody);
    t.after(() => f.close());
    const target = stop.includes('extraction') ? 'record_fact_extraction_part' : 'record_fact_judgment';
    const settle = f.storage.settleRuntimeOperation.bind(f.storage);
    f.storage.settleRuntimeOperation = input => {
      const hit = input.state === 'completed' && (input.eventPayload.result as { toolName?: string } | undefined)?.toolName === target;
      if (hit && stop.startsWith('before')) throw new Error(interruption);
      const result = settle(input);
      if (hit) throw new Error(interruption);
      return result;
    };
    const run = f.start(provider);
    await assert.rejects(run.result, new RegExp(interruption));
    const cold = new FactProvider();
    assert.equal((await f.restart(run.runId, run.sessionId, cold)).length, 1);
    const all = [...provider.requests, ...cold.requests];
    assert.ok(all.every(request => request.size <= 20_000));
    assert.equal(f.storage.getRun(run.runId)?.budget.maxModelRequests, 5);
    assert.equal(f.storage.getRun(run.runId)?.status, 'completed');
    const extracts = all.flatMap(request => request.input.factPhase === 'extract' ? [request.input] : []);
    const parts = stop === 'before extraction receipt' ? extracts.slice(1) : extracts;
    assert.deepEqual(parts.map(input => input.part?.index), [0, 1]);
    assert.equal(parts.map(extractionBody).join(''), longBody);
    const firstLength = extractionBody(parts[0]!).length;
    assert.deepEqual(parts.map(part => [part.part?.start, part.part?.end]), [[0, firstLength], [firstLength, longBody.length]]);
    const judgments = all.flatMap(request => request.input.factPhase === 'verify' ? [request.input.claims] : []);
    assert.deepEqual(judgments.map(batch => batch.length), stop === 'before judgment receipt' ? [8, 8] : [8]);
    assert.deepEqual(judgments.at(-1)?.map(claim => claim.articleQuote), selected);
    assert.deepEqual(f.storage.getFactCheckStatus(f.projectId).assessment?.payload.claims.map(claim => claim.articleQuote), selected);
    assert.equal(receipts(f.storage, run.runId, 'record_fact_extraction_part').length, 2);
    assert.equal(receipts(f.storage, run.runId, 'record_fact_judgment').length, 1);
    assert.equal(receipts(f.storage, run.runId, 'submit_fact_check').length, 1);
    if (stop === 'after judgment receipt') assert.equal(cold.requests.length, 0);
  });
}

it('reads an 81k+ character manuscript in every needed part and still verifies at most eight facts', async t => {
  const provider = new FactProvider();
  const body = `# 稿件\n\n${headQuotes.join('\n\n')}\n\n${'以下属于个人观点。'.repeat(9_000)}\n\n${tailQuote}`;
  assert.ok(body.length > 81_000);
  const f = fixture(body);
  t.after(() => f.close());
  const run = f.start(provider);
  assert.ok((await run.result).ok);
  const parts = provider.requests.flatMap(request => request.input.factPhase === 'extract' ? [request.input] : []);
  assert.equal(parts.length, 5);
  assert.equal(parts.map(extractionBody).join(''), body);
  assert.ok(provider.requests.every(request => request.size <= 20_000));
  assert.equal(provider.requests.length, 6);
  assert.equal(f.storage.getRun(run.runId)?.budget.maxModelRequests, 8);
  assert.equal(receipts(f.storage, run.runId, 'submit_fact_check').length, 1);
  assert.deepEqual(f.storage.getFactCheckStatus(f.projectId).assessment?.payload.claims.map(claim => claim.articleQuote), selected);
});

it('keeps the title check when continuing a saved part from the earlier title prompt', async t => {
  const f = fixture(longBody.replace('# 稿件', '# ' + headQuotes[0]));
  t.after(() => f.close());
  const save = f.storage.saveRequestSnapshot.bind(f.storage);
  f.storage.saveRequestSnapshot = snapshot => {
    const messages = [...snapshot.request.messages];
    const system = messages[0]!;
    messages[0] = { ...system, content: system.content.replace(/\n标题和正文有同一事实[^\n]*/u,
      '\n标题和正文有同一事实，只提交一条，填 T 和正文 bodyParagraphId（如 P2.3）。T 的 claimText 只写标题的事实或问题前提。正文另有具体日期、数字或结果要单列正文句，填 separateBodyFact=true。标题独有的事实也填 T。') };
    return save({ ...snapshot, request: { ...snapshot.request, messages } });
  };
  const settle = f.storage.settleRuntimeOperation.bind(f.storage);
  f.storage.settleRuntimeOperation = input => {
    const result = settle(input);
    if ((input.eventPayload.result as { toolName?: string } | undefined)?.toolName === 'record_fact_extraction_part') throw new Error(interruption);
    return result;
  };
  const run = f.start(new FactProvider('title'));
  await assert.rejects(run.result, new RegExp(interruption));
  const cold = new FactProvider();
  await f.restart(run.runId, run.sessionId, cold);
  const verify = cold.requests.find(r => r.input.factPhase === 'verify')?.input;
  assert.ok(verify?.factPhase === 'verify');
  assert.equal((verify.claims[0] as { titleClaim?: boolean }).titleClaim, true);
  const report = f.storage.getFactCheckStatus(f.projectId).assessment!;
  assert.equal(report.payload.claims[0]!.location, 'title');
  assert.ok(report.blockers.includes(report.payload.claims[0]!.claimId));
});

it('resumes a previously saved long-manuscript part from the raw body format', async t => {
  const body = `# 稿件\n\n${headQuotes.join('\n\n')}\n\n${'以下属于个人观点。'.repeat(2_000)}\n\n${'这部分也是个人意见。'.repeat(600)}\n\n${tailQuote}`;
  const f = fixture(body);
  t.after(() => f.close());
  const save = f.storage.saveRequestSnapshot.bind(f.storage);
  f.storage.saveRequestSnapshot = snapshot => {
    const input = JSON.parse(snapshot.request.messages[1]!.content) as RequestInput;
    assert.equal(input.factPhase, 'extract');
    const messages = [...snapshot.request.messages];
    messages[1] = { role: 'user', content: JSON.stringify({ ...input, paragraphs: undefined, body: extractionBody(input) }) };
    return save({ ...snapshot, request: { ...snapshot.request, messages } });
  };
  const settle = f.storage.settleRuntimeOperation.bind(f.storage);
  f.storage.settleRuntimeOperation = input => {
    const result = settle(input);
    if (input.state === 'completed' && (input.eventPayload.result as { toolName?: string } | undefined)?.toolName === 'record_fact_extraction_part') {
      throw new Error(interruption);
    }
    return result;
  };
  const run = f.start(new FactProvider('fourth'));
  await assert.rejects(run.result, new RegExp(interruption));
  const cold = new FactProvider();
  assert.equal((await f.restart(run.runId, run.sessionId, cold)).length, 1);
  assert.deepEqual(cold.requests.map(request => request.input.factPhase), ['extract', 'verify']);
  assert.equal(cold.requests[0]!.input.factPhase === 'extract' && cold.requests[0]!.input.body?.includes(tailQuote), true);
  assert.deepEqual(f.storage.getFactCheckStatus(f.projectId).assessment?.payload.claims.map(claim => claim.articleQuote), selected);
});

it('preserves saved long-paper segments when an explicitly supplied run budget requires continuation', async t => {
  const f = fixture(longBody);
  t.after(() => f.close());
  const provider = new FactProvider();
  const run = f.start(provider, { maxModelRequests: 2, maxToolCalls: 8, maxRetriesPerRequest: 0, maxMajorRevisions: 0 });
  assert.equal((await run.result).ok, false);
  assert.equal(f.storage.getRun(run.runId)?.status, 'budget_exhausted');
  assert.equal(receipts(f.storage, run.runId, 'record_fact_extraction_part').length, 2);
  assert.equal(f.storage.getFactCheckStatus(f.projectId).status, 'not_checked');
  const cold = new FactProvider();
  assert.equal((await f.restart(run.runId, run.sessionId, cold)).length, 1);
  assert.deepEqual(cold.requests.map(request => request.input.factPhase), ['verify']);
  assert.deepEqual(f.storage.getFactCheckStatus(f.projectId).assessment?.payload.claims.map(claim => claim.articleQuote), selected);
});

it('asks for shorter details in one oversized extraction receipt and still verifies every selected claim', async t => {
  const f = fixture(longBody);
  t.after(() => f.close());
  const provider = new FactProvider('long-details');
  const run = f.start(provider);
  assert.ok((await run.result).ok);
  assert.deepEqual(provider.requests.map(request => request.input.factPhase), ['extract', 'extract', 'extract', 'verify']);
  assert.match(provider.requests[1]!.system, /FACT_EXTRACTION_DETAIL_LIMIT.*claims\[\]\.paragraphId/u);
  assert.doesNotMatch(provider.requests[2]!.system, /FACT_EXTRACTION_DETAIL_LIMIT/u);
  assert.ok(provider.requests.every(request => request.size <= 20_000));
  assert.deepEqual(f.storage.getFactCheckStatus(f.projectId).assessment?.payload.claims.map(claim => claim.articleQuote), selected);
});
