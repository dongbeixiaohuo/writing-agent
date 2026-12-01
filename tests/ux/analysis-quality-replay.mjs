// WA_REPLAY_DB=<workspace.sqlite3> node --import tsx tests/ux/analysis-quality-replay.mjs
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { openWorkspaceStorage } from '../../packages/storage/src/index.js';
import { WritingApplicationService } from '../../packages/application/src/index.js';
import { createApplicationBridge } from '../../packages/client-bridge/src/application-bridge.js';
import { taskRunHistory } from '../../packages/ui/src/shell/workflow-run-history.ts';
import { replayReadingHandoff } from '../../packages/application/test/reading-handoff-replay.js';

const dbPath = process.env.WA_REPLAY_DB;
assert.ok(dbPath, 'Set WA_REPLAY_DB to the desktop workspace database');
const root = mkdtempSync(join(tmpdir(), 'wa-analysis-quality-'));
const output = resolve('output/quality/20261130-智力脱离肉身-离线回放');
const stateOf = request => JSON.parse(request.messages.findLast(m => m.content.includes('\nCOLLABORATION_STATE='))
  .content.split('\nCOLLABORATION_STATE=').at(-1));
const h2 = body => [...body.matchAll(/^## (.+)$/gmu)].map(match => match[1]);
const bodyParagraphs = body => body.split(/\r?\n\s*\r?\n/u).filter(p => !/^#+\s/u.test(p));

function checkStageUsage(stages, events) {
  const byId = new Map(events.map(e => [e.id, e]));
  const ends = new Map(events.filter(e => /^(request|tool)\.(completed|failed|outcome_unknown)$/.test(e.type)).map(e => [e.operationId, e]));
  for (const stage of stages) {
    const starts = stage.slices.flatMap(slice => slice.stepIds.map(id => byId.get(id)));
    const models = starts.filter(e => e.type === 'request.dispatch_attempted');
    assert.equal(stage.usage.modelRequests, models.length);
    assert.equal(stage.usage.toolCalls, starts.filter(e => e.type === 'tool.requested').length);
    assert.equal(stage.usage.reportedTokens, models.reduce((sum, e) => sum + ends.get(e.operationId).payload.usage.totalTokens, 0));
    const intervals = starts.map(e => [Date.parse(e.occurredAt), Date.parse(ends.get(e.operationId).occurredAt)]).sort((a, b) => a[0] - b[0]);
    let duration = 0, lastEnd = 0;
    for (const [start, end] of intervals) {
      duration += Math.max(0, end - Math.max(lastEnd, start));
      lastEnd = Math.max(lastEnd, end);
    }
    assert.equal(stage.usage.activeDurationMs, duration, stage.label);
  }
}

function projectHistory(storage, name) {
  const project = storage.listProjects().find(p => p.name === name);
  assert.ok(project, name);
  const brief = storage.getWritingBriefVersion(project.currentBriefVersionId).brief;
  const materials = storage.listMaterials(project.id);
  const events = storage.listEvents(project.id);
  const report = storage.listArtifactVersions(project.id, 'report', 'prewriting-assessment').at(-1);
  const evidence = storage.getArtifactVersion(project.currentEvidenceVersionId);
  return { brief, assessment: report && JSON.parse(report.content).assessment,
    final: storage.getArtifactVersion(project.latestBodyVersionId).content,
    bodyVersions: storage.listArtifactVersions(project.id, 'body', 'main'), events,
    rawAuthorText: materials.filter(m => brief.materialIds.includes(m.id) && m.id.startsWith('intake-user-')).map(m => m.content),
    webMaterials: materials.filter(m => brief.materialIds.includes(m.id) && m.sourceKind === 'web_snapshot'),
    researchLedger: evidence.content, searchReceipts: storage.listRunEvents(evidence.actor.runId)
      .filter(e => e.type === 'tool.completed' && e.payload.result?.toolName === 'search_research_sources') };
}

function fixture(history, assessment) {
  // The archived ledger and its search receipts are supplied directly. These URLs are never opened.
  const unused = { url: 'https://unused.invalid/', finalUrl: 'https://unused.invalid/', text: '', bodyHash: '',
    truncated: false, instructionAuthority: 'none' };
  return { brief: history.brief, rawAuthorText: history.rawAuthorText, authorReplies: [],
    firstReading: unused, supplement: unused, researchLedger: history.researchLedger, assessment,
    archivedResearch: { searchReceipts: history.searchReceipts, webMaterials: history.webMaterials } };
}

async function main() {
  mkdirSync(join(root, '.writing-agent'));
  const original = new DatabaseSync(dbPath, { readOnly: true });
  try { await backup(original, join(root, '.writing-agent/workspace.sqlite3')); } finally { original.close(); }
  const storage = openWorkspaceStorage({ workspacePath: root });
  let analysis, essay, thought;
  try {
    analysis = projectHistory(storage, '智力脱离肉身');
    essay = projectHistory(storage, '拒绝自我合理化');
    thought = projectHistory(storage, 'AI消失后的打工人');
  } finally { storage.close(); }
  const event = seq => analysis.events.find(e => e.projectSeq === seq).payload;
  const originalDraft = event(338).responseText;
  assert.equal(originalDraft, analysis.bodyVersions.find(v => v.createdEventSeq === 340).content);
  assert.equal(h2(originalDraft).length, 0);
  const old = bodyParagraphs(analysis.final);
  assert.match(old[9], /核验、警示或执行责任/u);
  assert.match(old[10], /执行前该核的数/u);
  assert.match(old[5], /面对面的协商/u);
  const assessment = structuredClone(analysis.assessment);
  const sections = assessment.narrativePlan.analysisSections;
  const headings = sections.map(s => s.heading);
  assert.equal(headings.length, 4);
  const bookmark = assessment.readingRoute.moments.find(m => m.quote.includes('completion rate'));
  assert.ok(bookmark);
  bookmark.quoteZh = '研究发现，大语言模型与人类的表现差距很大。得分最高的 Gemini 2.5 Pro 平均完成率为 40%，人类为 95%。社会理解任务尤其困难，表现最好的模型成功率为 10%，人类为 100%。';
  bookmark.supportedClaim = '这组机器人任务中模型的平均完成率低于人类。';
  sections[1].readerGain = '从机器人基准看特定任务的实测差距。另从方案由谁决定、谁签字分析人在工作中的处境。';
  const base = fixture(analysis, assessment);
  const draftParas = bodyParagraphs(originalDraft);
  // The fixture chooses exact paragraphs by their text; paragraph IDs come from the actual repair request.
  const starts = [3, 5, 8, 10];
  const anchorTexts = starts.map(n => draftParas[n - 1]);
  const modelReceipts = [];
  let layoutRequests = 0;
  let runRecords;
  const result = await replayReadingHandoff(base, 'missing', {
    body: originalDraft,
    async inspectRun(storage, sessionId, workspacePath) {
      const bridge = createApplicationBridge({ service: new WritingApplicationService({ storage }), workspaceId: 'nine-stage-replay',
        initialProjectId: 'p', initialSessionId: sessionId, model: { model: 'offline', parameters: {}, credentialReference: null, providerLabel: 'offline' } });
      try { runRecords = bridge.getSnapshot().runRecords; } finally { bridge.dispose(); }
      if (process.env.WA_REPLAY_INSPECT_DIR) {
        mkdirSync(process.env.WA_REPLAY_INSPECT_DIR);
        const copyDirectory = join(process.env.WA_REPLAY_INSPECT_DIR, '.writing-agent');
        mkdirSync(copyDirectory);
        const copy = new DatabaseSync(join(workspacePath, '.writing-agent/workspace.sqlite3'), { readOnly: true });
        try { await backup(copy, join(copyDirectory, 'workspace.sqlite3')); } finally { copy.close(); }
      }
    },
    factAnswer(request) {
      const input = JSON.parse(request.messages[1].content);
      const articleQuote = '最高分的Gemini 2.5 Pro平均完成率只有40%，人类是95%。';
      if (input.factPhase === 'extract') {
        const body = input.body ?? Object.values(input.paragraphs).join('');
        assert.ok(body.includes(articleQuote));
        return { claims: [{ articleQuote, claimText: 'Butter-Bench 中模型和人类的平均完成率',
          matchedEvidenceIds: ['E002'], location: 'body', suggestedQuery: 'Butter-Bench Gemini 40% humans 95%' }] };
      }
      assert.equal(input.claims.length, 1);
      const [group] = input.claims;
      const evidence = group.evidence.find(e => e.id === 'E002');
      const passage = input.sources?.[evidence.ref] ?? evidence;
      assert.match(passage.source_quote, /40%/);
      assert.match(passage.source_quote, /95%/);
      return { judgments: [{ claimId: group.claimId, status: 'SUPPORTED', important: true, partial: false,
        evidenceIds: [evidence.id], summary: '台账原文给出的两项完成率相符。', action: '保留原句。' }] };
    },
    sectionAnchors(request) {
      ++layoutRequests;
      const { sections, paragraphs } = stateOf(request).sectionLayoutRepair;
      assert.deepEqual(sections.map(s => s.heading), headings);
      return anchorTexts.map(anchor => {
        const paragraph = paragraphs.find(p => p.text === anchor);
        assert.ok(paragraph, anchor.slice(0, 40));
        return paragraph.id;
      });
    },
    answer(request, stage) {
      const state = stateOf(request);
      modelReceipts.push({ stage, requestId: request.requestId });
      if (stage === 'review_editor') {
        // Reuse the saved editor's two diagnoses; select the robot inference paragraph as one repair.
        const findings = structuredClone(event(362).arguments.findings);
        delete findings[0].originQuote;
        return { findings };
      }
      if (stage === 'central_revision') {
        const [robot, responsibility] = state.revisionFeedback.findings;
        const next = state.paragraphScope.paragraphs.find(p => p.text === draftParas[10]);
        const direct = state.paragraphScope.paragraphs.find(p => p.text.includes(responsibility.quote));
        assert.ok(state.revisionNeighbors.some(n => n.paragraphId === direct.id && n.nextParagraphId === next.id));
        assert.match(request.messages[0].content, /同一.*限定|同一.*边界/u);
        return { reviewEdits: { baseBodyVersionId: state.baseBodyVersionId, edits: [
          { findingId: robot.id, kind: 'paragraph', replacement: '这组完成率回答了一个具体问题：在这些路线和物理任务里，模型能不能把事情做完。换到办公室，一份方案该不该发，取决于客户还认不认原先的交付条件，以及谁有权改掉那句承诺。' },
          { findingId: responsibility.id, kind: 'paragraph', replacement: '戎朝谈智能体归责时，问的是目标谁设、权限谁授、约束谁能施。员工仍要核验经手的数字、提醒发现的风险。到了谁承担方案整体后果这一步，就要看谁有权作决定。',
            relatedEdits: [{ paragraphId: next.id, quote: next.text, reason: '上一段已经交代个人核验责任，这里推进否决权。',
              replacement: '方案署着你的名字，交付日期却由别人定死。你能不能拒绝发送，能不能把承诺改到做得到的那一天？这些决定权在谁手里，决定了签字是在作选择，还是替别人背锅。' }] },
        ] } };
      }
      const email = '发完你补了一封邮件，说明哪几处是你改的、为什么改。';
      assert.ok(state.body.includes(email));
      assert.match(request.messages[0].content, /工作目的/u);
      return { lintEdits: { baseBodyVersionId: state.baseBodyVersionId, edits: [
        { kind: 'wording', quote: email, replacement: '', reason: '动作已经在发送时完成，补邮件没有交代业务用途。' },
      ] } };
    },
  });
  assert.equal(layoutRequests, 1);
  assert.equal(result.publicQueries.length, 0);
  assert.ok(result.savedOutline.includes(bookmark.supportedClaim));
  const writer = stateOf(result.recorded.request);
  assert.ok(writer.sourceReadings.find(r => r.url === bookmark.sourceUrl)?.candidateOnly);
  assert.equal(writer.writingPlan.readingRoute.moments.find(m => m.sourceUrl === bookmark.sourceUrl)?.supportedClaim, bookmark.supportedClaim);
  const [draft, revised, final] = result.bodyVersions;
  const reviews = result.reviewArtifacts.map(artifact => {
    const saved = JSON.parse(artifact.content);
    const stage = saved.reviewType;
    const receipts = result.runEvents.filter(e => e.type === 'tool.completed' && e.payload.result?.ok &&
      e.payload.result.result?.artifactVersionId === artifact.id && e.payload.result.result?.stage === stage);
    assert.equal(receipts.length, 1, stage);
    assert.equal(saved.bodyVersionId, draft.id);
    assert.ok(artifact.createdEventSeq < revised.createdEventSeq);
    if (stage === 'review_reader') {
      assert.match(saved.content, /模拟读者 A.*模拟读者 B.*模拟读者 C/s);
      for (const actor of ['review_reader_a', 'review_reader_b', 'review_reader_c']) {
        assert.ok(result.runEvents.some(e => e.type === 'request.dispatch_attempted' && e.payload.actor === actor), actor);
      }
    }
    return { stage, artifactVersionId: artifact.id, bodyVersionId: saved.bodyVersionId, receiptId: receipts[0].id };
  });
  assert.deepEqual(reviews.map(review => review.stage), ['review_publish', 'review_reader']);
  const history = taskRunHistory(runRecords, null, null);
  checkStageUsage(history.stages, result.runEvents);
  const stageTable = history.stages.map(s => ({ stage: s.id, status: s.status, models: s.usage.modelRequests,
    tools: s.usage.toolCalls, reportedTokens: s.usage.reportedTokens }));
  assert.equal(stageTable.length, 9);
  assert.ok(stageTable.every(s => s.status === 'completed' && s.models > 0 && s.tools > 0 && s.reportedTokens > 0));
  assert.ok(runRecords.some(r => r.publicationReady && r.completedStages === 9 && r.totalStages === 9));
  const traces = [...history.stages.flatMap(s => s.slices), ...history.other].flatMap(s => s.stepIds);
  assert.deepEqual(traces.toSorted(), runRecords.flatMap(r => r.diagnostics.trace.map(s => s.id)).toSorted());
  const tokenReports = result.runEvents.filter(e => e.type === 'request.completed').map(e => e.payload.usage.totalTokens);
  assert.equal(history.total.reportedTokens, tokenReports.reduce((a, b) => a + b, 0));
  assert.equal(result.bodyVersions.length, 3);
  assert.equal(result.finalBody, final.content);
  assert.equal(draft.content.replace(/^## [^\n]+\n\n/gmu, ''), originalDraft);
  for (const version of [draft, revised, final]) {
    assert.deepEqual(h2(version.content), headings);
    const blocks = version.content.split('\n\n');
    for (const [i, heading] of headings.entries()) {
      const first = blocks.indexOf('## ' + heading) + 1;
      assert.equal(blocks.slice(0, first).filter(p => !/^#+\s/u.test(p)).length + 1, starts[i]);
    }
  }
  const paras = bodyParagraphs(final.content);
  assert.equal(paras.length, 14);
  assert.match(paras[9], /核验经手的数字/u);
  assert.doesNotMatch(paras[10], /核验|警示|核的数|一个人负责/u);
  assert.match(paras[10], /拒绝发送/u);
  assert.match(paras[10], /决定权/u);
  assert.match(paras[11], /收益份额/u);
  assert.match(paras[4], /Butter-Bench/u);
  assert.match(paras[5], /这些路线和物理任务/u);
  assert.doesNotMatch(paras[5], /面对面的协商|人在现场做的那些取舍/u);
  assert.doesNotMatch(paras[12], /补了一封邮件/u);
  // An equally valid outline can omit the benchmark. The skipped lead then leaves the writer request.
  const omitted = structuredClone(assessment);
  omitted.readingRoute.moments = [];
  omitted.narrativePlan.analysisSections[1].readerGain = '从交付条件和决定权讲在场的人实际要判断什么。';
  const without = await replayReadingHandoff(fixture(analysis, omitted), 'missing');
  assert.ok(!stateOf(without.recorded.request).sourceReadings.some(r => r.url === bookmark.sourceUrl));
  assert.ok(!without.recorded.request.messages[1].content.includes(bookmark.quote));
  assert.deepEqual(without.publicQueries, []);
  const controls = [];
  for (const [history, name] of [[essay, '不分节随笔'], [thought, '思想实验']]) {
    const plan = structuredClone(history.assessment ?? { decision: 'ready', reason: '按作者要求独立成文。',
      readerPayoff: history.brief.topic, promise: history.brief.topic, questions: [], queries: [],
      readingRoute: { question: history.brief.topic, moments: [] }, narrativePlan: { questionToAnswer: history.brief.topic,
        openingSituation: '从作者原话入笔。', ending: { focus: '收回到作者自己的判断。' } } });
    delete plan.researchGap;
    delete plan.researchGaps;
    const control = fixture(history, plan);
    if (name === '不分节随笔') control.brief = { ...history.brief, genre: 'narrative_observation', constraints: [...history.brief.constraints, '全文不分节，不加小标题。'] };
    const saved = await replayReadingHandoff(control, 'missing', { body: history.final, answer(request, stage) {
      if (stage === 'review_editor') return { findings: [] };
      const key = stage === 'central_revision' ? 'reviewEdits' : 'lintEdits';
      return { [key]: { baseBodyVersionId: stateOf(request).baseBodyVersionId, edits: [] } };
    } });
    assert.equal(saved.finalBody, history.final);
    assert.deepEqual(saved.publicQueries, []);
    for (const stage of ['draft', 'central_revision', 'language_review']) assert.ok(saved.completedStages.includes(stage));
    assert.ok(saved.bodyVersions.every(version => version.content === history.final));
    if (name === '不分节随笔') assert.deepEqual(h2(saved.finalBody), []);
    else assert.match(bodyParagraphs(saved.finalBody)[0], /^假设这样一个早晨/u);
    controls.push({ name, title: saved.finalBody.split('\n')[0], headings: h2(saved.finalBody).length, exactMatch: true });
  }
  mkdirSync(output, { recursive: true });
  assert.equal(networkCalls, 0);
  writeFileSync(join(output, '原终稿.md'), analysis.final);
  writeFileSync(join(output, '回放终稿.md'), final.content);
  const report = { mode: 'SQLite backup, archived draft and search receipts, scripted local model replies', headings, starts,
    layoutRequests, historicalBodyCharacters: analysis.final.length, searchReceipts: analysis.searchReceipts.length,
    selectedClaim: bookmark.supportedClaim, omittedLeadAbsent: true, networkCalls, controls, modelReceipts,
    saved: result.bodyVersions.map(v => ({ stage: v.reason, versionId: v.id, contentHash: v.contentHash })),
    responsibility: paras.slice(9, 11), robot: paras.slice(4, 6), stageTable, reviews };
  writeFileSync(join(output, '回放记录.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ output, starts, layoutRequests, controls }));
}

const originalFetch = globalThis.fetch;
let networkCalls = 0;
globalThis.fetch = async () => { networkCalls++; throw new Error('Network disabled for offline replay'); };
try { await main(); } finally { globalThis.fetch = originalFetch; rmSync(root, { recursive: true, force: true }); }
