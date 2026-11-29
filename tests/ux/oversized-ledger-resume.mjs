/** Replay with node --import tsx and a frozen copy of the original workspace database. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { WritingApplicationService } from '../../packages/application/src/index.ts';
import { requestInputBreakdown } from '../../packages/client-bridge/src/request-input-breakdown.ts';
import { ModelProviderBase } from '../../packages/runtime/llm/src/index.ts';
import { openWorkspaceStorage } from '../../packages/storage/src/index.ts';

const [source, scenario = 'fixed'] = process.argv.slice(2);
assert.ok(source && ['fixed', 'baseline'].includes(scenario), 'Expected a frozen DB path and fixed or baseline');
const checksum = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
const sourceSha256 = checksum(source);
const tempRoot = resolve(tmpdir());
const workspacePath = mkdtempSync(join(tempRoot, 'wa-oversized-ledger-replay-'));
const projectId = 'project:d7b47691-92f2-47e3-b554-a437bea73511';
const runId = 'e03224c3-fbc2-4553-85b8-0943e77aee44';
const marker = 'COLLABORATION_STATE=';
const stateOf = (request) => JSON.parse(request.messages
  .findLast((message) => message.role === 'user' && message.content.includes(marker)).content.split(marker).at(-1));
const mockDraft = [
  '# 发送键还在谁手里',
  '设想一份方案已经由 AI 起草。真正需要你决定的，是要不要发送，以及发错之后谁能解释并纠正。',
  'Butter-Bench 评估的是特定物理和社会任务，研究中表现最好的模型平均完成率为 40%，人类为 95%。这项结果给情境判断划出了一个具体的讨论范围。',
  '当可选方案越来越多，能看出哪一份值得信任也是一种判断。发送之前，先问谁能设目标、授权限、叫停错误，再看承担后果的人手里是否有这些权利。',
].join('\n\n');

let storage;
const originalFetch = globalThis.fetch;
let networkAttempts = 0;
globalThis.fetch = async () => {
  networkAttempts++;
  throw Error('Network disabled for this replay');
};
const stop = new AbortController();
const timeout = setTimeout(() => stop.abort('offline replay deadline'), 30_000);
try {
  mkdirSync(join(workspacePath, '.writing-agent'));
  copyFileSync(source, join(workspacePath, '.writing-agent', 'workspace.sqlite3'));
  storage = openWorkspaceStorage({ workspacePath });
  const originalProject = storage.inspectProject(projectId);
  const originalRun = storage.getRun(runId);
  assert.equal(originalRun.stopReason, 'TOOL_FAILURE_LOOP');
  assert.equal(originalProject.latestBodyVersionId, null);
  const history = storage.listRunEvents(runId);
  const historicalTool = (seq) => history.find((event) => event.projectSeq === seq).payload;
  const outline = storage.getArtifactVersion(historicalTool(281).result.result.artifactVersionId);
  const ledger = storage.getArtifactVersion(originalProject.currentEvidenceVersionId);
  const evidence = JSON.parse(ledger.content);
  const prewriting = historicalTool(277).arguments.prewriting;
  const sourceMaterialRead = historicalTool(298).arguments;
  const historicalSource = historicalTool(299).result.result;
  assert.equal(history.at(-1).payload.validationCode, 'TOOL_OUTPUT_TOO_LARGE');
  assert.equal(historicalTool(287).checkpointDecision.intent, 'approve_checkpoint');
  assert.equal(evidence.claims.length, 21);
  const versionIds = [ledger.id, outline.id];
  assert.deepEqual(historicalTool(303).arguments.inputVersionIds, versionIds);

  const requests = [];
  let readLocalSource = false;
  let stoppedAfterSave = false;
  let providerError;
  class OfflineProvider extends ModelProviderBase {
    constructor() {
      super('oversized-ledger-offline', '1', { protocol: 'mock', streaming: 'supported', tools: 'supported', usage: 'unknown' });
    }
    async *providerStream(request) {
      try {
        if (storage.inspectProject(projectId).latestBodyVersionId) {
          stoppedAfterSave = true;
          stop.abort('mock draft saved');
          return;
        }
        const state = stateOf(request);
        requests.push({ requestId: request.requestId, actor: state.actor });
        assert.ok(requests.length <= 16, 'Replay must reach its stop condition within 16 requests');
        if (state.actor === 'draft') {
          yield { type: 'text_delta', delta: mockDraft };
          yield { type: 'completed', finishReason: 'stop' };
          return;
        }
        assert.equal(state.actor, 'director');
        assert.equal(state.nextStage, 'draft');
        assert.deepEqual(state.completedStages, ['research', 'outline']);
        assert.deepEqual(new Set(state.inputVersionIds), new Set(versionIds));
        let name;
        let args;
        if (!readLocalSource && request.tools?.some((tool) => tool.name === 'read_material')) {
          readLocalSource = true;
          name = 'read_material';
          args = sourceMaterialRead;
        } else if (state.unreadArtifactVersionIds.length > 0) {
          name = 'read_artifact_version';
          const [versionId] = state.unreadArtifactVersionIds;
          const previous = request.messages.filter((message) => message.role === 'tool' && message.name === name)
            .map((message) => JSON.parse(message.content))
            .findLast((envelope) => envelope.ok && envelope.result.versionId === versionId && envelope.result.truncated);
          args = { versionId, ...(previous ? { offset: previous.result.nextOffset } : {}) };
        } else {
          name = 'director_decide';
          args = { action: 'dispatch', stage: 'draft', reason: '沿已确认的方向，从仍握在手里的发送键写起。',
            readinessReason: '已有原文、研究出处和作者确认的提纲。', questions: [] };
        }
        assert.ok(request.tools?.some((tool) => tool.name === name), `Director must be allowed to call ${name}`);
        yield { type: 'tool_call_delta', index: 0, id: 'offline-' + request.requestId, name, argumentsDelta: JSON.stringify(args) };
        yield { type: 'completed', finishReason: 'tool_calls' };
      } catch (error) {
        providerError = error;
        stop.abort('mock assertion failed');
      }
    }
  }

  const service = new WritingApplicationService({ storage, provider: new OfflineProvider() });
  const result = await service.resumeDraft({
    projectId, runId, model: 'offline', parameters: {}, signal: stop.signal,
    expectedProjectRevision: originalProject.revision, expectedBriefVersionId: originalProject.currentBriefVersionId,
    decision: 'resume', operationId: 'offline-oversized-ledger-replay',
  }).result;
  if (providerError) throw providerError;
  assert.equal(result.runId, runId);
  const resumedRun = storage.getRun(runId);
  const events = storage.listRunEvents(runId).filter((event) => event.projectSeq > history.at(-1).projectSeq);
  const calls = events.filter((event) => event.type === 'tool.requested');
  const successes = events.filter((event) => event.type === 'tool.completed').map((event) => event.payload.result);
  const failures = events.filter((event) => event.type === 'tool.failed').map((event) => event.payload.result);
  const internetTools = calls.filter((event) => /search|read_fact_source|read_author_web/u.test(event.payload.toolName));
  const approvalEvents = events.filter((event) => event.payload.checkpointDecision ||
    event.payload.stopReason === 'CO_CREATION_CHECKPOINT' && event.payload.stage !== 'draft');
  const researchRequests = requests.filter(({ actor }) => actor === 'research').length;
  assert.equal(networkAttempts, 0);
  assert.equal(internetTools.length, 0);
  assert.equal(researchRequests, 0);
  assert.equal(approvalEvents.length, 0);
  assert.equal(storage.inspectProject(projectId).currentEvidenceVersionId, ledger.id);
  assert.equal(storage.getArtifactVersion(ledger.id).contentHash, ledger.contentHash);
  assert.equal(storage.getArtifactVersion(outline.id).contentHash, outline.contentHash);
  assert.equal(checksum(source), sourceSha256);
  const report = {
    scenario, runId, status: resumedRun.status, stopReason: resumedRun.stopReason,
    sourceSha256, outlineVersionId: outline.id, ledgerVersionId: ledger.id,
    ledgerClaims: evidence.claims.length, ledgerCharacters: Array.from(ledger.content).length,
    ledgerUtf8Bytes: Buffer.byteLength(ledger.content, 'utf8'),
    directorRequests: requests.filter(({ actor }) => actor === 'director').length,
    draftRequests: requests.filter(({ actor }) => actor === 'draft').length, researchRequests,
    internetTools: internetTools.length, networkAttempts, approvalEvents: approvalEvents.length,
    failures: failures.map(({ toolName, error }) => ({ toolName, code: error.code })),
  };
  if (scenario === 'baseline') {
    assert.equal(resumedRun.stopReason, 'TOOL_FAILURE_LOOP');
    assert.ok(failures.some(({ toolName, error }) => toolName === 'read_artifact_version' && error.code === 'TOOL_OUTPUT_TOO_LARGE'));
    assert.equal(requests.filter(({ actor }) => actor === 'draft').length, 0);
    assert.equal(storage.inspectProject(projectId).latestBodyVersionId, null);
  } else {
    assert.deepEqual(failures, []);
    const materialReads = successes.filter((envelope) => envelope.toolName === 'read_material').map((envelope) => envelope.result);
    if (readLocalSource) assert.ok(materialReads.some((page) => page.contentVersionId === historicalSource.contentVersionId
      && page.content === historicalSource.content && !page.truncated));
    const pages = successes.filter((envelope) => envelope.toolName === 'read_artifact_version' && envelope.result.versionId === ledger.id);
    assert.ok(pages.length > 1, 'The oversized ledger must be read in bounded pages');
    const characters = Array.from(ledger.content);
    let offset = 0;
    for (const { result: page } of pages) {
      assert.equal(page.offset, offset);
      assert.equal(page.totalChars, characters.length);
      assert.equal(page.contentHash, ledger.contentHash);
      assert.equal(page.content, characters.slice(offset, page.nextOffset).join(''));
      assert.equal(page.truncated, page.nextOffset < page.totalChars);
      offset = page.nextOffset;
    }
    assert.equal(offset, characters.length);
    const dispatch = successes.find(({ toolName, result }) => toolName === 'director_decide' && result.collaboration?.stage === 'draft');
    assert.ok(dispatch, 'Director must successfully dispatch draft');
    assert.deepEqual(new Set(dispatch.result.collaboration.inputVersionIds), new Set(versionIds));
    const draftRequests = requests.filter(({ actor }) => actor === 'draft');
    assert.equal(draftRequests.length, 1);
    const draftRequest = storage.listRequestSnapshots(runId).find(({ requestId }) => requestId === draftRequests[0].requestId);
    assert.ok(draftRequest, 'Actual draft request must be persisted');
    const writer = stateOf(draftRequest.request);
    assert.equal(writer.writingPlan.promise, prewriting.readingRoute.question);
    assert.equal(writer.writingPlan.narrativePlan.openingSituation, prewriting.narrativePlan.openingSituation);
    assert.equal(writer.writingPlan.narrativePlan.ending.focus, prewriting.narrativePlan.ending.focus);
    const butterBench = evidence.claims.find(({ evidence_id }) => evidence_id === 'E002');
    const moment = prewriting.readingRoute.moments.find(({ sourceUrl }) => sourceUrl === butterBench.source_url);
    assert.ok(writer.writingPlan.readingRoute.moments.some(({ sourceUrl, quote }) =>
      sourceUrl === butterBench.source_url && quote === moment.quote));
    assert.ok(writer.sourceReadings.some(({ url, text }) => url === butterBench.source_url &&
      text.includes('40% average completion rate compared to 95% for humans')));
    assert.ok(writer.sourceReadings.some(({ url, text }) =>
      url === historicalSource.sourceReference && text.includes('后 AI 时代最重要的问题')));
    const boundUrls = new Set(evidence.claims.map(({ source_url }) => source_url));
    assert.ok(writer.sourceReadings.every(({ url }) => boundUrls.has(url)));
    const savedDrafts = successes.filter(({ toolName, result }) => toolName === 'submit_writing_stage' && result.stage === 'draft');
    assert.equal(savedDrafts.length, 1);
    const draft = storage.getArtifactVersion(storage.inspectProject(projectId).latestBodyVersionId);
    assert.equal(draft.content, mockDraft);
    const draftCheckpoint = events.find((event) => event.type === 'run.waiting_user' &&
      event.payload.stopReason === 'CO_CREATION_CHECKPOINT' && event.payload.stage === 'draft');
    assert.ok(stoppedAfterSave || draftCheckpoint, 'The replay must stop after the draft save');
    assert.ok(calls.every((event) => event.payload.toolName !== 'submit_writing_stage' || event.payload.arguments.stage === 'draft'));
    Object.assign(report, { pages: pages.map(({ result: { offset, nextOffset, truncated } }) => ({ offset, nextOffset, truncated })),
      draftInputVersionIds: dispatch.result.collaboration.inputVersionIds,
      boundSources: [...new Set(writer.sourceReadings.map(({ url }) => url))],
      writerSnapshotId: draftRequest.snapshotId, draftVersionId: draft.id,
      writerInputCharacters: requestInputBreakdown(draftRequest.request).totalCharacters,
      writerRetainedApprovedQuestion: true, writerRetainedOpeningAndEnding: true, writerRetainedButterBenchSource: true,
      stoppedAfterSave: stoppedAfterSave || Boolean(draftCheckpoint), stoppedAtDraftCheckpoint: Boolean(draftCheckpoint) });
  }
  console.log(JSON.stringify(report, null, 2));
} finally {
  clearTimeout(timeout);
  globalThis.fetch = originalFetch;
  storage?.close();
  assert.equal(dirname(workspacePath), tempRoot);
  rmSync(workspacePath, { recursive: true, force: true });
}
