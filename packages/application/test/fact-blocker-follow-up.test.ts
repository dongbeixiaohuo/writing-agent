import assert from 'node:assert/strict';
import { factInputForModel } from './helpers/fact-judgment-wire.js';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { buildSync } from 'esbuild';
import { createApplicationBridge } from '../../client-bridge/src/application-bridge.js';
import type { BridgeSnapshot } from '../../client-bridge/src/protocol.js';
import { ModelProviderBase, type ModelRequest, type ProviderStreamEvent } from '../../runtime/llm/src/index.js';
import { openWorkspaceStorage } from '../../storage/src/index.js';
import { finalLockedTitle, type FactClaim } from '../../writing-core/src/index.js';
import { activeFactBlockers, isNewBlockerEvidence } from '../src/fact-blocker-follow-up.js';
import { searchOriginals } from '../src/fact-evidence-windows.js';
import { WritingApplicationService } from '../src/index.js';
import { recoverFactSubmission } from '../src/workflow-tools.js';

const projectId = 'project:c55a7a62-f2e9-417c-821d-ed1d97366117';
const historicalDatabase = process.env.WRITING_AGENT_HUMAN_VALUE_REPLAY_DB;
const model = { model: 'offline', parameters: {}, providerLabel: 'offline', credentialReference: 'offline' };
type Group = { claimId: string; claimText: string; articleQuote: string; previousBlockerFinding?: string; evidence: { id: string; text: string; url: string }[] };
type Claim = { claimText: string; articleQuote: string; location: string; suggestedQuery: string };
type Judgment = { claimId: string; status: string; summary: string; action: string; important: boolean; evidenceIds: string[] };
type Mode = 'changed-question' | 'old-passage' | 'new-passage';

test('duplicate receipts and excerpts cannot make the same evidence new; a new passage from the same URL can', () => {
  const known = [{ quote: 'adoption ranges from five to eighty years', sourceReference: 'https://docs.example.org/study?utm_source=news#1' }];
  const blocker = { knownProofs: known } as Parameters<typeof isNewBlockerEvidence>[0];
  assert.equal(isNewBlockerEvidence(blocker, { quote: 'ranges from FIVE to eighty years', sourceReference: 'https://other.example.org/study' }), false);
  assert.equal(isNewBlockerEvidence(blocker, { quote: 'a distinct cohort has a median adoption period of 25 years', sourceReference: 'https://docs.example.org/study' }), true);
  blocker.knownProofs.push({ quote: '', sourceReference: 'https://example.org/legacy?utm_campaign=quiet#1' });
  assert.equal(isNewBlockerEvidence(blocker, { quote: 'legacy source has no saved old quotation', sourceReference: 'http://www.example.org/legacy' }), false);
});

test('publication fields inherit their own blockers only while that field text stays the same', t => {
  const id = 'publication-blocker-lineage';
  const workspacePath = mkdtempSync(join(tmpdir(), 'wa-publication-fact-follow-up-'));
  const storage = openWorkspaceStorage({ workspacePath });
  t.after(() => { storage.close(); rmSync(workspacePath, { recursive: true, force: true }); });
  const actor = { kind: 'user', id: 'offline-reviewer' } as const;
  const bodyText = '正文也包含一个已阻断的断言。';
  const finalTitle = '标题中有独立阻断';
  const distributionCopy = '配文中有另一个独立阻断。';
  storage.createProject({ operationId: 'new-project', projectId: id, name: '位置随文字确认', mode: 'quick', actor });
  const commit = (kind: 'body' | 'title' | 'evidence', content: string) => {
    const result = storage.commitArtifactVersion({ projectId: id, operationId: `seed-${kind}`,
      expectedProjectRevision: storage.inspectProject(id)!.revision, kind, logicalKey: 'main', content,
      reason: 'offline-test', actor, baseVersionId: null });
    assert.ok(result.ok, JSON.stringify(result));
    return storage.getArtifactVersion(result.result.versionId)!;
  };
  const body = commit('body', `# 工作标题\n\n${bodyText}`);
  const title = commit('title', `- 选择状态：已锁定\n- 最终标题：「${finalTitle}」\n- 分发文案选择：A\n- 最终分发文案：${distributionCopy}\n`);
  const evidence = commit('evidence', '{"claims":[],"notes":"离线测试"}');
  const snapshot = storage.createFactCheckSnapshot({ projectId: id, operationId: 'snapshot', actor,
    expectedProjectRevision: storage.inspectProject(id)!.revision, bodyVersionId: body.id, titleVersionId: title.id, evidenceVersionId: evidence.id });
  assert.ok(snapshot.ok);
  const { snapshotId } = snapshot.result;
  const claims: FactClaim[] = Object.entries({ body: bodyText, title: finalTitle, distributionCopy }).map(([location, articleQuote], index) => ({
    claimId: `C00${index + 1}`, location, articleQuote, claimText: articleQuote, claimType: 'other', status: 'CONTRADICTED',
    risk: 'red', supportScope: 'none', matchedEvidenceId: null, sourceReference: null, evidenceSummary: '旧记录判定不符。', recommendedAction: '核实后修改。',
  }));
  const report = storage.evaluateFactCheckSnapshot({ projectId: id, operationId: 'evaluate', actor, snapshotId,
    expectedProjectRevision: snapshot.projectRevision, payload: { schemaVersion: 'fact-check-v2', snapshotId, bodyVersionId: body.id,
      titleVersionId: title.id, noFactualClaimsReason: '', coverage: { body: true, title: true, distributionCopy: true }, claims } });
  assert.ok(report.ok);
  const binding = { body, evidence, titleVersionId: title.id, finalTitle, distributionCopy };
  const blockingLocations = (input: typeof binding) => activeFactBlockers(storage, id, 'fresh-run', input).map(row => row.claim.location);
  assert.deepEqual(blockingLocations(binding), ['body', 'title', 'distributionCopy']);
  assert.deepEqual(blockingLocations({ ...binding, finalTitle: `${finalTitle}。新版标题仅保留这段原文字面` }), ['body', 'distributionCopy']);
  assert.deepEqual(blockingLocations({ ...binding, distributionCopy: '重写后的配文' }), ['body', 'title']);
  assert.deepEqual(blockingLocations({ ...binding, body: { ...body, content: body.content + '\n\n只改了别处。' } }), ['body', 'title', 'distributionCopy']);
  assert.deepEqual(blockingLocations({ ...binding, body: { ...body, content: '# 新正文\n\n全文重写。' } }), ['title', 'distributionCopy']);
  assert.deepEqual(blockingLocations({ ...binding, finalTitle: '新标题', distributionCopy: '新配文',
    body: { ...body, content: '# 新正文\n\n全文重写。' } }), []);
});

test('same-input blocker lineage survives omitted extraction, shortcut judgments and a new ledger version', async t => {
  const id = 'test-blocker-lineage';
  const workspacePath = mkdtempSync(join(tmpdir(), 'wa-offline-fact-follow-up-'));
  const storage = openWorkspaceStorage({ workspacePath });
  t.after(() => { storage.close(); rmSync(workspacePath, { recursive: true, force: true }); });
  const actor = { kind: 'user', id: 'offline-reviewer' } as const;
  const articleQuote = '示例研究的总样本为50人。';
  const claimText = '示例研究总样本数量为50人。';
  const oldQuote = '示例研究采用50人训练模型，最终总样本数量为60人。';
  const incompleteQuote = '复核去重后，示例研究的总样本数量为50人。';
  const newQuote = '样本抽取审计复算，示例研究最终纳入50人作为总样本。';
  const ledger = (rows: [string, string][]) => JSON.stringify({ claims: rows.map(([evidence_id, source_quote]) => ({
    evidence_id, source_quote, source_title: '研究样本核对', source_publisher: '测试团队', source_url: 'https://audit.example.org/record',
    claim_type: 'number', claim_text: source_quote, accessed_at: '2026-11-29', reliability: 'high', use_boundary: '仅适用于示例研究', verification_status: 'verified',
  })) });
  storage.createProject({ operationId: 'new-project', projectId: id, name: '阻断追踪测试', mode: 'quick', actor });
  const commit = (kind: 'body' | 'evidence', content: string) => {
    const project = storage.inspectProject(id)!;
    const result = storage.commitArtifactVersion({ projectId: id, operationId: `write-${kind}-${project.revision}`,
      expectedProjectRevision: project.revision, kind, logicalKey: 'main', content, reason: 'offline-test', actor,
      baseVersionId: kind === 'body' ? project.latestBodyVersionId : project.currentEvidenceVersionId });
    assert.ok(result.ok, JSON.stringify(result));
  };
  commit('body', `# 示例标题\n\n${articleQuote}`);
  commit('evidence', ledger([['E011', oldQuote]]));
  storage.createSession({ projectId: id, sessionId: 'session', purpose: 'test' });
  let phase: 'initial' | 'old-quote' | 'short-quote' | 'vague-reason' | 'valid' = 'initial';
  const counts = { extract: 0, verify: 0 };
  class Provider extends ModelProviderBase {
    constructor() {
      super('offline-followup', 'test', { protocol: 'mock', streaming: 'supported', tools: 'supported', usage: 'unknown' });
    }

    protected async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      const input = factInputForModel(request.messages[1]!.content);
      let output;
      if (input.factPhase === 'extract') {
        counts.extract++;
        output = phase === 'initial' ? { claims: [{ claimText, articleQuote, location: 'body', matchedEvidenceIds: ['E011'], suggestedQuery: '示例研究 50人' }] } :
          { claims: [], noFactualClaimsReason: '本轮提取器未找到其他事实。' };
      } else {
        counts.verify++;
        const [group] = input.claims;
        assert.equal(group?.claimText, claimText);
        assert.equal(group?.articleQuote, articleQuote);
        assert.equal(Boolean(group.previousBlockerFinding), phase !== 'initial');
        const old = phase === 'initial' || phase === 'old-quote';
        const evidenceId = old ? 'E011' : phase === 'valid' ? 'E043' : 'E042';
        assert.ok(group.evidence.some((row: { id: string }) => row.id === evidenceId));
        output = { judgments: [{ claimId: group.claimId, status: phase === 'initial' ? 'CONTRADICTED' : 'SUPPORTED', important: true,
          summary: phase === 'initial' ? '初始材料里用于训练的是50人，总样本实际为60人。' : '测试核查回执。',
          action: phase === 'initial' ? '核对总样本的计数口径。' : '无需修改。', evidenceIds: [evidenceId],
          ...(phase === 'initial' ? {} : { blockerResolution: { evidenceId,
            sourceQuote: phase === 'short-quote' ? '的' : old ? oldQuote : phase === 'valid' ? newQuote : incompleteQuote,
            explanation: phase === 'vague-reason' ? '该证据明确支持原断言。' : '复算报告明确给出总样本数量为50人，解决了稿件的人数争议。',
          } }),
        }] };
      }
      yield { type: 'text_delta', delta: JSON.stringify(output) };
      yield { type: 'completed', finishReason: 'stop' };
    }
  }
  const service = new WritingApplicationService({ storage, provider: new Provider() });
  const recheck = async (next: typeof phase) => {
    phase = next;
    const result = await service.runFactCheck({ ...model, projectId: id, sessionId: 'session', operationId: `run-${next}`,
      expectedProjectRevision: storage.inspectProject(id)!.revision });
    assert.ok(result.ok, JSON.stringify(storage.listRunEvents(result.runId).slice(-3)));
    return storage.getFactCheckStatus(id).assessment!;
  };
  const initial = await recheck('initial');
  assert.deepEqual(initial.blockers, ['C001']);
  const repeated = await recheck('old-quote');
  assert.equal(repeated.payload.claims[0]?.priorBlocker?.snapshotId, initial.snapshotId);
  assert.match(repeated.payload.claims[0]!.priorBlocker!.reason, /此前核查中出现/u);
  commit('evidence', ledger([['E011', oldQuote], ['E042', incompleteQuote]]));
  for (const mode of ['short-quote', 'vague-reason'] as const) {
    const report = await recheck(mode);
    assert.equal(report.status, 'blocked');
    assert.equal(report.payload.claims[0]?.priorBlocker?.status, 'unresolved');
  }
  // A republished corrected passage supplies a new original at the same URL and a new ledger ID.
  commit('evidence', ledger([['E011', oldQuote], ['E042', incompleteQuote], ['E043', newQuote]]));
  const final = await recheck('valid');
  assert.equal(final.status, 'passed');
  assert.deepEqual(final.payload.claims[0]?.priorBlocker?.evidence, { ledgerId: 'E043', quote: newQuote, sourceReference: 'https://audit.example.org/record' });
  assert.match(final.reportContent, /新依据化解/u);
  assert.deepEqual(counts, { extract: 5, verify: 5 });
  const latest = storage.inspectProject(id)!;
  const binding = { body: storage.getArtifactVersion(latest.latestBodyVersionId!)!, titleVersionId: latest.currentTitleVersionId,
    evidence: storage.getArtifactVersion(latest.currentEvidenceVersionId!)! };
  assert.deepEqual(activeFactBlockers(storage, id, 'further-review', binding), []);
  assert.equal(activeFactBlockers(storage, id, 'further-review', { ...binding,
    evidence: { ...binding.evidence, content: ledger([['E011', oldQuote]]) } })[0]?.snapshotId, initial.snapshotId);
});

class ReplayProvider extends ModelProviderBase {
  mode: Mode = 'changed-question';
  requests: ModelRequest[] = [];
  groups: Group[][] = [];

  constructor(readonly changedClaim: Claim, readonly greenJudgment: Judgment, readonly newPassage: string) {
    super('offline-human-value-replay', 'audit', { protocol: 'mock', streaming: 'supported', tools: 'supported', usage: 'unknown' });
  }

  protected async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
    this.requests.push(request);
    const input = factInputForModel(request.messages[1]!.content);
    const groups = input.claims as Group[];
    if (input.factPhase === 'verify') this.groups.push(groups);
    const output = input.factPhase === 'extract' ? { claims: [this.changedClaim], noFactualClaimsReason: '' } : {
      judgments: groups.map(group => {
        const result = { claimId: group.claimId, status: 'UNSUPPORTED', important: true, summary: '未找到足以支撑原断言的资料。', action: '请核对原稿。', evidenceIds: [] as string[] };
        const evidence = group.evidence[0];
        if (evidence && group.claimText === this.changedClaim.claimText && this.mode === 'changed-question') {
          return { ...this.greenJudgment, claimId: group.claimId, evidenceIds: [evidence.id] };
        }
        if (!evidence || !group.articleQuote.includes('二三十年') || this.mode === 'changed-question') return result;
        const supporting = this.mode === 'new-passage' ? group.evidence.find(item => item.text.includes(this.newPassage)) : evidence;
        assert.ok(supporting);
        return { ...result, status: 'SUPPORTED', evidenceIds: [supporting.id], action: '无需修改。',
          blockerResolution: { evidenceId: supporting.id, sourceQuote: this.mode === 'new-passage' ? this.newPassage : supporting.text,
            explanation: '引文按历史样本给出技术扩散和普及耗时是二十至三十年，回应稿件的普及时长。' } };
      }),
    };
    yield { type: 'text_delta', delta: JSON.stringify(output) };
    yield { type: 'completed', finishReason: 'stop' };
  }
}

test('same-manuscript review retains real C003/C001, shows the report and closes only against new decisive evidence',
  { skip: !historicalDatabase || !existsSync(historicalDatabase) }, async t => {
    const workspacePath = mkdtempSync(join(tmpdir(), 'wa-human-value-review-'));
    const directory = join(workspacePath, '.writing-agent');
    mkdirSync(directory);
    copyFileSync(historicalDatabase!, join(directory, 'workspace.sqlite3'));
    const storage = openWorkspaceStorage({ workspacePath });
    t.after(() => {
      storage.close();
      rmSync(workspacePath, { recursive: true, force: true });
    });
    const events = storage.listEvents(projectId);
    const historical = (seq: number) => {
      const event = events.find(event => event.projectSeq === seq && event.type === 'fact.assessment_recorded');
      assert.ok(event?.actor.kind === 'agent');
      const report = storage.getFactCheckAssessment(event.payload.snapshotId as string)!;
      const run = storage.getRun(event.actor.runId)!;
      const prepare = storage.listRunEvents(run.id).findLast(event => event.type === 'tool.completed' &&
        (event.payload.result as any)?.ok === true && (event.payload.result as any)?.toolName === 'prepare_fact_check');
      assert.ok(prepare);
      return { report, run, extracted: (prepare.payload.result as { result: { claims: (Claim & { claimId: string })[] } }).result.claims };
    };
    const diffusion = historical(805), math = historical(887), green = historical(969);
    assert.deepEqual(diffusion.report.blockers, ['C003']);
    assert.deepEqual(math.report.blockers, ['C001']);
    assert.equal(green.report.status, 'passed');
    const { claimText, articleQuote, location, suggestedQuery } = green.extracted.find(claim => claim.claimId === 'C001')!;
    const changedClaim = { claimText, articleQuote, location, suggestedQuery };
    const judgment = storage.listRunEvents(green.run.id).findLast(event => event.type === 'tool.requested' && event.payload.toolName === 'record_fact_judgment');
    const greenJudgment = (judgment?.payload.arguments as { judgments: Judgment[] }).judgments.find(row => row.claimId === 'C001')!;
    assert.equal(greenJudgment.status, 'SUPPORTED');
    const mathSources = searchOriginals(storage, green.run.id).filter(row => /newscientist\.com\/article/iu.test(row.url));
    assert.ok(mathSources.length);
    const title = storage.getArtifactVersion(storage.inspectProject(projectId)!.currentTitleVersionId!)!;
    const snapshot = storage.getFactCheckSnapshot(diffusion.report.snapshotId)!;
    const body = storage.getArtifactVersion(snapshot.bodyVersionId)!;
    const evidence = storage.getArtifactVersion(snapshot.evidenceVersionId)!;
    const binding = { body, evidence, titleVersionId: title.id, finalTitle: finalLockedTitle(title.content) ?? undefined };
    assert.deepEqual(activeFactBlockers(storage, projectId, 'future-run', binding).map(row => row.claim.claimId), ['C003', 'C001']);
    assert.deepEqual(activeFactBlockers(storage, projectId, 'future-run', { ...binding, finalTitle: '另一个标题' }).map(row => row.claim.claimId), ['C003', 'C001']);
    assert.deepEqual(activeFactBlockers(storage, projectId, 'future-run', { ...binding, distributionCopy: '另一个配文' }).map(row => row.claim.claimId), ['C003', 'C001']);
    assert.deepEqual(activeFactBlockers(storage, projectId, 'future-run', { ...binding, body: { ...body, content: body.content + '\n补了一句。' } }), []);
    const priorDiffusion = activeFactBlockers(storage, projectId, 'future-run', binding)[0]!;
    const oldPassage = priorDiffusion.knownProofs.find(proof => proof.quote && /^https?:\/\//u.test(proof.sourceReference ?? ''))!;
    assert.ok(oldPassage?.sourceReference);
    const newPassage = 'This fixture reports that in its historical cohort broad diffusion and adoption generally took 20 to 30 years.';
    const provider = new ReplayProvider(changedClaim, greenJudgment, newPassage);
    const queries: string[] = [];
    t.mock.method(globalThis, 'fetch', async (_url: RequestInfo | URL, init?: RequestInit) => {
      const { query } = JSON.parse(String(init?.body)) as { query: string };
      queries.push(query);
      const diffusionQuery = /diffusion|adoption/iu.test(query);
      const results = diffusionQuery ? (provider.mode === 'changed-question' ? [] : [{ title: 'Historical diffusion replay',
        url: oldPassage.sourceReference, content: provider.mode === 'old-passage' ? oldPassage.quote : newPassage }]) :
        mathSources.map(row => ({ title: 'Archived audit source', url: row.url, content: row.text }));
      return Response.json({ results });
    });
    const service = new WritingApplicationService({ storage, provider, factSearchConfiguration: () => ({
      parallelEnabled: false, tavilyEnabled: true, authorizationMode: 'enabled_services', getTavilyKey: async () => 'offline-fixture',
    }) });
    const sessionId = green.run.sessionId;
    const bridge = createApplicationBridge({ service, model, initialProjectId: projectId, workspaceId: 'human-value-review' });
    t.after(() => bridge.dispose());
    await bridge.selectSession(projectId, sessionId);
    const classification = async (mode: Mode) => {
      provider.mode = mode;
      const start = provider.requests.length;
      const operationId = `human-value-${mode}`;
      const { runId } = await bridge.runFactCheck({ operationId });
      assert.equal((await bridge.runFactCheck({ operationId })).runId, runId);
      const deadline = Date.now() + 5_000;
      while (storage.getRun(runId)?.status === 'running' && Date.now() < deadline) await delay(10);
      assert.equal(storage.getRun(runId)?.status, 'completed', JSON.stringify(storage.listRunEvents(runId).slice(-3)));
      assert.equal(provider.requests.length - start, 2);
      await bridge.refresh();
      const report = storage.getFactCheckStatus(projectId).assessment!;
      assert.equal(report.status, 'blocked');
      assert.match(report.reportContent, /- 原文：[^\n]*二三十年/u);
      assert.match(report.reportContent, /- 待核断言：文中称AI已经证明黎曼猜想/u);
      const old = report.payload.claims.filter(claim => claim.priorBlocker).map(claim => claim.priorBlocker!);
      assert.deepEqual(old.map(link => [link.snapshotId, link.claimId]), [[diffusion.report.snapshotId, 'C003'], [math.report.snapshotId, 'C001']]);
      assert.ok(old.every(link => link.snapshotId !== report.snapshotId));
      return { runId, report, old, ui: bridge.getSnapshot() };
    };
    const first = await classification('changed-question');
    assert.equal(first.old[0]?.status, 'unresolved');
    assert.equal(first.old[1]?.status, 'unresolved');
    assert.ok(first.report.payload.claims.some(claim => claim.claimText === changedClaim.claimText && claim.status === 'SUPPORTED'));
    const firstMessage = first.ui.timelineBySession[sessionId]!.findLast(item => item.kind === 'message' && item.id.endsWith(':fact-report'));
    assert.ok(firstMessage?.kind === 'message');
    assert.match(firstMessage.body, /此前阻断项复核/u);
    const both = activeFactBlockers(storage, projectId, first.runId, binding);
    assert.deepEqual(both.map(item => item.snapshotId), [diffusion.report.snapshotId, math.report.snapshotId]);
    recoverFactSubmission(storage, projectId, first.runId, 'recover-same-review');
    assert.equal(storage.getFactCheckStatus(projectId).assessment?.id, first.report.id);
    const same = await classification('old-passage');
    assert.match(same.old[0]!.reason, /此前核查中出现/u);
    const fresh = await classification('new-passage');
    assert.equal(fresh.old[0]?.status, 'resolved_by_evidence');
    assert.equal(fresh.old[0]?.evidence?.quote, newPassage);
    assert.ok(fresh.old[0]?.evidence?.recordId);
    assert.equal(fresh.old[1]?.status, 'unresolved');
    assert.equal(activeFactBlockers(storage, projectId, 'future-run', binding)[0]?.snapshotId, math.report.snapshotId);
    assert.equal(fresh.ui.deliveryWorkspace.formalExportEnabled, false);
    assert.match(fresh.report.reportContent, /新依据化解/u);
    assert.ok(fresh.ui.factCheckWorkspace.assessment?.claims.some(claim => claim.priorBlocker?.evidence?.quote === newPassage));
    const freshMessage = fresh.ui.timelineBySession[sessionId]!.findLast(item => item.kind === 'message' && item.id.endsWith(':fact-report'));
    assert.ok(freshMessage?.kind === 'message');
    assert.match(freshMessage.body, /新依据化解/u);
    assert.ok(queries.length > 0);
    const output = join(workspacePath, 'render.cjs');
    buildSync({ stdin: { contents: `
      import React from 'react'; import { renderToStaticMarkup } from 'react-dom/server';
      import { WritingWorkbenchPanel } from './packages/writing-ui/src/WritingWorkbenchPanel.tsx';
      export const render = (bridge, snapshot) => renderToStaticMarkup(React.createElement(WritingWorkbenchPanel,
        { bridge, snapshot, initialView: 'facts', closePanel: () => {} }));`, resolveDir: resolve('.'), loader: 'tsx' },
      bundle: true, platform: 'node', format: 'cjs', outfile: output, jsx: 'automatic', loader: { '.css': 'empty' }, logLevel: 'silent' });
    const { render } = createRequire(import.meta.url)(output) as { render(host: typeof bridge, snapshot: BridgeSnapshot): string };
    const html = render(bridge, fresh.ui);
    assert.match(html, /此前阻断项复核/u);
    assert.match(html, /新依据化解/u);
    assert.match(html, /仍未解决/u);
    assert.ok(html.includes(newPassage));
  });
