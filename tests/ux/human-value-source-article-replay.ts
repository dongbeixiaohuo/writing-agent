// WA_REPLAY_DB=<workspace.sqlite3> node --import tsx tests/ux/human-value-source-article-replay.ts
import assert from 'node:assert/strict';
import type { LookupAllOptions } from 'node:dns';
import dns from 'node:dns/promises';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { WritingApplicationService } from '../../packages/application/src/index.js';
import type { PrewritingAssessment } from '../../packages/application/src/prewriting.js';
import { stageArtifact } from '../../packages/application/src/workflow-tools.js';
import { editorialPlanFixture } from '../../packages/application/test/collaboration-fixture.js';
import { ModelProviderBase, type ModelRequest, type ProviderStreamEvent } from '../../packages/runtime/llm/src/index.js';
import { openWorkspaceStorage, type WorkspaceStorage } from '../../packages/storage/src/index.js';

const originalProject = 'project:c55a7a62-f2e9-417c-821d-ed1d97366117';
const originalMaterial = 'author-web-1374769c2722d3ebaab907c7';
const originalUrl = 'https://mp.weixin.qq.com/s/Cx4glqRTxpIbUv6MiAA-9w';
const explicitResponse = '针对这篇微信文章写一篇读后感，回应作者对努力回报的判断。';
const approvalMessage = '认可当前阶段，继续下一步';
const model = 'offline-replay';
const oldOpening = /从作者写到的几位朋友切入/u;
const oldConstraint = /为对话对象/u;
const newOpening = '设想你刚报了一门专业课，隔周公司就有工具能把课上的操作自动化。你继续学下去，最值得带走的是什么？';

type Use = 'inspiration' | 'response';
type BriefInput = { topic: string; topicSourceQuote?: string; constraints: string[]; [key: string]: unknown };
type Proposal = { brief: BriefInput; assumptions: string[]; suggestedProjectName?: string };
type Outline = { content: string; prewriting: Omit<PrewritingAssessment, 'premises' | 'sections'> };
type State = {
  actor: string; stage?: string; nextStage?: string; ready?: boolean;
  inputVersionIds?: string[]; unreadArtifactVersionIds?: string[];
  writingRequirements?: { sourceArticleUse?: Use; constraints?: string[] };
  sourceArticles?: unknown;
  sourceReadings?: { url: string; text: string }[];
  writingPlan?: unknown;
};

function stateOf(request: ModelRequest): State | undefined {
  const message = request.messages.find(item => item.role === 'user' && item.content.includes('\nCOLLABORATION_STATE='));
  return message && JSON.parse(message.content.split('\nCOLLABORATION_STATE=').at(-1)!);
}

function toolCall(request: ModelRequest, name: string, args: unknown): ProviderStreamEvent[] {
  assert.ok(request.tools?.some(tool => tool.name === name), `Missing model tool ${name}`);
  return [{ type: 'tool_call_delta', index: 0, id: `fixture-${request.requestId}`, name, argumentsDelta: JSON.stringify(args) },
    { type: 'completed', finishReason: 'tool_calls' }];
}

const historicalRun = (storage: WorkspaceStorage, seq: number) => {
  const request = storage.listEvents(originalProject).find(event => event.projectSeq === seq);
  assert.ok(request);
  return request;
};

function readHistory(storage: WorkspaceStorage) {
  const source = storage.getMaterial(originalProject, originalMaterial);
  assert.ok(source);
  assert.equal(source.sourceReference, originalUrl);
  const first = historicalRun(storage, 14).payload.arguments as Record<string, unknown>;
  const choices = historicalRun(storage, 33).payload.arguments as Record<string, unknown> & { ideation: { directions: string[] } };
  const proposal = historicalRun(storage, 53).payload.arguments as Proposal;
  const tentative = storage.getWritingBriefVersion(String(historicalRun(storage, 54).payload.versionId))!;
  const confirmed = storage.getWritingBriefVersion(String(historicalRun(storage, 58).payload.versionId))!;
  assert.match(proposal.brief.constraints.join('\n'), oldConstraint);
  assert.deepEqual(tentative.brief.constraints, []);
  assert.deepEqual(confirmed.brief.constraints, []);
  const outline = historicalRun(storage, 464).payload.arguments as Outline;
  const outlineSaved = storage.listArtifactVersions(originalProject, 'outline', 'main').find(version => version.createdEventSeq === 465)!;
  const writer = storage.getRequestSnapshot(String(historicalRun(storage, 487).payload.snapshotId))!;
  const firstDraft = storage.listArtifactVersions(originalProject, 'body', 'main').find(version => version.createdEventSeq === 491)!;
  assert.match(outline.prewriting.narrativePlan!.openingSituation, oldOpening);
  assert.match(outlineSaved.content, oldOpening);
  assert.match(JSON.stringify(writer.request.messages), oldOpening);
  assert.match(firstDraft.content, /我看那篇文章时/u);
  assert.equal(choices.ideation.directions[4], proposal.brief.topic);
  return { source, first, choices, proposal, tentative, confirmed, outline, outlineSaved, writer, firstDraft };
}

type History = ReturnType<typeof readHistory>;

function initialOutline(history: History, use: Use): Outline {
  if (use === 'inspiration') return history.outline;
  // Keep the historical opening and its actual bookmarks. Mark the requested
  // reader response explicitly while fitting the new author's confirmed title.
  const outline = structuredClone(history.outline);
  const plan = outline.prewriting;
  outline.content = `读后感。回应原文关于努力回报的判断。\n\n${outline.content}`;
  plan.promise = explicitResponse;
  plan.readingRoute!.question = explicitResponse;
  plan.narrativePlan!.questionToAnswer = explicitResponse;
  return outline;
}

function correctedOutline(history: History): Outline {
  const topic = history.choices.ideation.directions[4]!;
  return {
    content: '# 苦练以后，能留下什么\n\n从学习投入和工作回报的错位切入。',
    prewriting: {
      decision: 'ready', promise: topic, readerPayoff: '读者能用自己的学习目标来衡量练习能留下什么。',
      reason: '直接回答作者选中的问题。', queries: [], questions: [],
      readingRoute: { question: topic, moments: [] },
      narrativePlan: {
        questionToAnswer: topic,
        openingSituation: newOpening,
        analysisSections: [
          { heading: '值钱的究竟是什么', readerGain: '分清操作速度和交付结果的判断力。' },
          { heading: '谁承担做错的后果', readerGain: '看见人继续学习可以创造哪些不同的价值。' },
        ],
        ending: { mode: 'actionable_heuristic', focus: '下次学一个工具前，写下你要解决的任务和你准备怎么判断是否做对了。' },
      },
    },
  };
}

async function replay(storage: WorkspaceStorage, history: History, use: Use) {
  const projectId = `replay-source-use:${use}`;
  const stop = new AbortController();
  const outlineRequests: string[] = [];
  let writerRequestId: string | undefined;
  let offlineFetches = 0;
  let authorMessage = '';
  let webMaterialRead = false;
  class OfflineProvider extends ModelProviderBase {
    constructor() {
      super('offline-source-article-replay', '1.0.0', { protocol: 'mock', streaming: 'supported', tools: 'supported', usage: 'unknown' });
    }
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      const state = stateOf(request);
      if (state?.actor === 'draft') {
        writerRequestId = request.requestId;
        stop.abort();
      } else if (state?.actor === 'director') {
        if (!webMaterialRead && request.tools?.some(tool => tool.name === 'read_material')) {
          const material = storage.listMaterials(projectId).find(item => item.sourceKind === 'web_snapshot')!;
          webMaterialRead = true;
          yield* toolCall(request, 'read_material', { materialId: material.id, contentVersionId: material.contentVersionId, offset: 0, maxChars: 20_000 });
        } else if (state.unreadArtifactVersionIds?.length) {
          yield* toolCall(request, 'read_artifact_version', { versionId: state.unreadArtifactVersionIds[0] });
        } else {
          yield* toolCall(request, 'director_decide', { action: 'dispatch', stage: state.nextStage,
            inputVersionIds: state.inputVersionIds, questions: [], readinessReason: '已具备本阶段输入。', reason: '按已确认的写作方向继续。' });
        }
      } else if (state?.actor === 'research') {
        yield* toolCall(request, 'submit_writing_stage', { stage: 'research', content: {
          claims: [], notes: '本回放只复用已保存的微信正文；没有重跑搜索或新增外部证据。',
          editorialPlan: editorialPlanFixture([]),
        } });
      } else if (state?.actor === 'outline') {
        outlineRequests.push(request.requestId);
        const outline = outlineRequests.length === 1 ? initialOutline(history, use) : correctedOutline(history);
        if (request.tools?.some(tool => tool.name === 'submit_writing_stage')) {
          yield* toolCall(request, 'submit_writing_stage', { stage: 'outline', ...outline });
        } else {
          yield { type: 'text_delta', delta: JSON.stringify(outline) };
          yield { type: 'completed', finishReason: 'stop' };
        }
      } else if (request.tools?.some(tool => tool.name === 'interpret_author_reply')) {
        const intent = authorMessage === '5' ? { intent: 'propose_direction', selectionIndex: 5, sourceQuote: '5', reason: '作者选中第五个方向。' }
          : authorMessage === explicitResponse ? { intent: 'propose_direction', sourceQuote: explicitResponse, reason: '作者明确要求写读后感。' }
          : { intent: 'discuss', sourceQuote: authorMessage, reason: '作者仍在讨论。' };
        yield* toolCall(request, 'interpret_author_reply', intent);
      } else if (request.tools?.some(tool => tool.name === 'submit_writing_proposal')) {
        // Replay the real model's erroneous constraints verbatim for both.
        const proposal = structuredClone(history.proposal);
        if (use === 'response') {
          proposal.brief.topic = explicitResponse;
          proposal.brief.topicSourceQuote = explicitResponse;
        }
        yield* toolCall(request, 'submit_writing_proposal', proposal);
      } else if (authorMessage === originalUrl && !request.messages.some(message => message.role === 'tool' && message.name === 'read_author_web')) {
        yield* toolCall(request, 'read_author_web', { url: originalUrl });
      } else {
        yield* toolCall(request, 'respond_writing_intake', authorMessage === originalUrl ? history.first : history.choices);
      }
    }
  }
  const service = new WritingApplicationService({
    storage, provider: new OfflineProvider(),
    factSearchConfiguration: () => ({ parallelEnabled: false, tavilyEnabled: false }),
    authorWebFetcher: { async fetchText(url) {
      offlineFetches++;
      assert.equal(url, originalUrl);
      return { finalUrl: originalUrl, redirectCount: 0, contentType: 'text/html', bodyHash: history.source.hash, content: {
        text: history.source.content, title: history.source.displayName, trustLabel: 'external_untrusted', instructionAuthority: 'none',
        activeContentRemoved: true, truncated: false, totalChars: Array.from(history.source.content).length,
      } };
    } },
  });
  assert.ok(service.createProject({ projectId, name: `后AI时代人的价值 ${use}`, mode: 'deep',
    operationId: `create-${use}`, actor: { kind: 'user', id: 'offline-replay' } }).ok);
  let sessionId: string | undefined;
  const rawAuthorMessages = use === 'inspiration' ? [originalUrl, '智力终于脱离肉身了', '5'] : [originalUrl, explicitResponse];
  for (const message of rawAuthorMessages) {
    authorMessage = message;
    const handle = service.startConversationTurn({
      projectId, ...(sessionId ? { sessionId } : {}), model, parameters: {}, userInstruction: message,
    });
    const turn = await handle.result;
    assert.ok(turn.ok, JSON.stringify({ turn, tail: storage.listRunEvents(handle.runId).slice(-6) }));
    sessionId = turn.sessionId;
  }
  const state = service.getConversationIntake(projectId);
  assert.equal(state.phase, 'proposal');
  const proposalVersion = storage.getWritingBriefVersion(state.proposalVersionId!)!;
  const confirmation = service.confirmConversationBrief(projectId, state.proposalVersionId!, `confirm-${use}`);
  const imported = storage.listMaterials(projectId).filter(item => item.sourceKind === 'web_snapshot');
  assert.equal(offlineFetches, 1);
  assert.equal(imported.length, 1);
  assert.equal(imported[0]!.hash, history.source.hash);
  assert.equal(imported[0]!.sourceReference, originalUrl);
  assert.ok(confirmation.brief.materialIds.includes(imported[0]!.id));
  assert.ok(sessionId);
  const draftSessionId = sessionId;
  const draftInput = () => ({
    projectId, sessionId: draftSessionId, model, parameters: {}, signal: stop.signal,
    expectedProjectRevision: storage.inspectProject(projectId)!.revision,
    expectedBriefVersionId: confirmation.proposalVersionId,
  });
  const first = await service.startDraft(draftInput()).result;
  const events = () => storage.listRunEvents(first.runId);
  const pending = () => events().findLast(event => event.type === 'run.waiting_user');
  assert.equal(pending()?.payload.stage, 'outline', JSON.stringify({ first,
    errors: events().filter(event => event.type === 'tool.failed').map(event => event.payload.result) }));
  const approval = service.getCheckpointApproval(projectId, first.runId);
  assert.ok(approval);
  await service.approveStageCheckpoint({ projectId, runId: first.runId, operationId: `approve-outline-${use}`, approval });
  const resumed = await service.resumeDraft({ ...draftInput(), runId: first.runId, decision: 'resume',
    operationId: `resume-${use}`, userInstruction: approvalMessage }).result;
  assert.ok(writerRequestId, JSON.stringify({ resumed, tail: events().slice(-8) }));
  assert.equal(storage.listArtifactVersions(projectId, 'body', 'main').length, 0);
  const persisted = storage.getWritingBriefVersion(confirmation.proposalVersionId)!;
  const outline = stageArtifact(storage, projectId, first.runId, 'outline')!;
  assert.deepEqual(storage.listArtifactVersions(projectId, 'outline', 'main').map(version => version.id), [outline.id]);
  const snapshots = storage.listRequestSnapshots(first.runId);
  const outlineSnapshot = snapshots.find(item => item.requestId === outlineRequests[0])!;
  const writer = snapshots.find(item => item.requestId === writerRequestId)!;
  assert.ok(events().some(event => event.type === 'request.dispatch_attempted' && event.payload.snapshotId === writer.snapshotId));
  const writerState = stateOf(writer.request)!;
  assert.equal(writerState.actor, 'draft');
  const failures = events().filter(event => event.type === 'tool.failed').map(event => event.payload.result).filter(Boolean);
  return { use, runId: first.runId, projectId, rawAuthorMessages, fetchedHash: imported[0]!.hash,
    tentative: { versionId: proposalVersion.id, brief: proposalVersion.brief },
    briefVersionId: persisted.id, brief: persisted.brief, summary: confirmation.summary,
    outline: { versionId: outline.id, content: outline.content, attempts: outlineRequests, failures,
      firstSnapshotId: outlineSnapshot.snapshotId, firstState: stateOf(outlineSnapshot.request)?.writingRequirements },
    writer: { requestId: writer.requestId, snapshotId: writer.snapshotId, requestHash: writer.requestHash,
      writingRequirements: writerState.writingRequirements, sourceArticles: writerState.sourceArticles,
      sourceReadingUrls: writerState.sourceReadings?.map(item => item.url),
      writingPlan: writerState.writingPlan, system: writer.request.messages[0]?.content },
  };
}

async function main() {
  const dbPath = process.env.WA_REPLAY_DB;
  assert.ok(dbPath, 'WA_REPLAY_DB must point to the original SQLite workspace database');
  const out = resolve('output/human-value-source-article-replay/report.json');
  const temp = mkdtempSync(join(tmpdir(), 'wa-source-article-replay-'));
  const localDb = join(temp, '.writing-agent', 'workspace.sqlite3');
  const originalFetch = globalThis.fetch;
  const originalLookup = dns.lookup;
  let unexpectedNetwork = 0;
  // Exercise the real URL policy with a fixture address and the real import
  // tool with preserved content, without any DNS or HTTP traffic.
  dns.lookup = (async (hostname: string, options: LookupAllOptions) => {
    assert.equal(options.all, true);
    if (hostname !== new URL(originalUrl).hostname) {
      unexpectedNetwork++;
      throw new Error(`Unexpected DNS target ${hostname}`);
    }
    return [{ address: '93.184.216.34', family: 4 }];
  }) as typeof dns.lookup;
  syncBuiltinESMExports();
  globalThis.fetch = async () => { unexpectedNetwork++; throw new Error('HTTP is disabled in this replay'); };
  const report: Record<string, unknown> = {
    originalProject, url: originalUrl, databaseMode: 'read-only SQLite backup',
    modelMode: 'fixture replies with the real archived author inputs and source; stop after the actual writer request',
  };
  let storage: WorkspaceStorage | undefined;
  try {
    mkdirSync(dirname(localDb));
    const original = new DatabaseSync(dbPath, { readOnly: true });
    try { await backup(original, localDb); } finally { original.close(); }
    storage = openWorkspaceStorage({ workspacePath: temp });
    const history = readHistory(storage);
    report.historical = {
      proposalToolEvent: 53, submittedConstraints: history.proposal.brief.constraints,
      savedTentativeEvent: 54, tentativeConstraints: history.tentative.brief.constraints,
      savedConfirmedEvent: 58, confirmedConstraints: history.confirmed.brief.constraints,
      directions: history.choices.ideation.directions, selected: 5,
      outlineSubmitEvent: 464, outlineSavedEvent: 465, outlineOpening: history.outline.prewriting.narrativePlan!.openingSituation,
      selectedSourceUrls: history.outline.prewriting.readingRoute!.moments.map(item => item.sourceUrl),
      writerPrepareEvent: 487, writerSnapshotId: history.writer.snapshotId, writerRequestId: history.writer.requestId,
      firstDraftEvent: 491, firstDraftVersionId: history.firstDraft.id,
      firstDraftOpening: history.firstDraft.content.split('\n\n')[1], firstDraftContent: history.firstDraft.content,
    };
    const inspiration = await replay(storage, history, 'inspiration');
    report.inspiration = inspiration;
    const response = await replay(storage, history, 'response');
    report.response = response;
    storage.close();
    storage = undefined;
    storage = openWorkspaceStorage({ workspacePath: temp });
    for (const result of [inspiration, response]) {
      assert.deepEqual(storage.getWritingBriefVersion(result.tentative.versionId)?.brief, result.tentative.brief);
      assert.deepEqual(storage.getWritingBriefVersion(result.briefVersionId)?.brief, result.brief);
      assert.equal(storage.getArtifactVersion(result.outline.versionId)?.content, result.outline.content);
      assert.equal(storage.getRequestSnapshot(result.writer.snapshotId)?.requestHash, result.writer.requestHash);
    }
    report.reopenedCopyVerified = true;
    assert.equal(unexpectedNetwork, 0);
    assert.equal(inspiration.outline.attempts.length, 2, 'The historical source-centered outline must be refused before retrying');
    assert.equal(inspiration.brief.sourceArticleUse, 'inspiration');
    assert.equal(inspiration.tentative.brief.sourceArticleUse, 'inspiration');
    assert.equal(inspiration.outline.firstState?.sourceArticleUse, 'inspiration');
    assert.equal(inspiration.brief.topic, history.choices.ideation.directions[4]);
    assert.doesNotMatch(inspiration.brief.constraints.join('\n'), oldConstraint);
    assert.match(inspiration.summary, /围绕选题独立写/u);
    assert.match(JSON.stringify(inspiration.outline.failures), /PREWRITING_INVALID/u);
    assert.match(inspiration.outline.content, /刚报了一门专业课/u);
    assert.match(inspiration.outline.content, /只作创作灵感/u);
    assert.doesNotMatch(inspiration.outline.content, oldOpening);
    assert.equal(inspiration.writer.writingRequirements?.sourceArticleUse, 'inspiration');
    assert.match(inspiration.writer.system ?? '', /独立设计开头、主线和结尾/u);
    assert.match(JSON.stringify(inspiration.writer.writingPlan), /刚报了一门专业课/u);
    assert.doesNotMatch(JSON.stringify(inspiration.writer.writingPlan), oldOpening);
    assert.equal(response.brief.sourceArticleUse, 'response');
    assert.equal(response.tentative.brief.sourceArticleUse, 'response');
    assert.equal(response.outline.firstState?.sourceArticleUse, 'response');
    assert.match(response.summary, /围绕原文写回应/u);
    assert.equal(response.outline.attempts.length, 1);
    assert.match(response.outline.content, oldOpening);
    assert.ok(response.outline.content.includes(`《${history.source.displayName}》`));
    assert.equal(response.writer.writingRequirements?.sourceArticleUse, 'response');
    assert.match(response.writer.system ?? '', /第一次介绍原文时写出已知篇名/u);
    assert.match(JSON.stringify(response.writer.writingPlan), oldOpening);
    assert.ok(response.writer.sourceReadingUrls?.includes(originalUrl));
    const expectedSource = { url: originalUrl, title: history.source.displayName };
    assert.deepEqual(inspiration.writer.sourceArticles, [expectedSource]);
    assert.deepEqual(response.writer.sourceArticles, [expectedSource]);
    assert.equal(inspiration.fetchedHash, response.fetchedHash);
    report.ok = true;
  } catch (error) {
    report.error = String(error);
    throw error;
  } finally {
    report.unexpectedNetwork = unexpectedNetwork;
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, JSON.stringify(report, null, 2));
    storage?.close();
    globalThis.fetch = originalFetch;
    dns.lookup = originalLookup;
    syncBuiltinESMExports();
    assert.equal(dirname(resolve(temp)), resolve(tmpdir()));
    assert.ok(basename(temp).startsWith('wa-source-article-replay-'));
    rmSync(temp, { recursive: true, force: true });
    console.log(out);
  }
}

await main();
