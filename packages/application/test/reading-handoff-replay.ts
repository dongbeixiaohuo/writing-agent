import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openWorkspaceStorage } from '../../storage/src/index.js';
import { AgentRuntime } from '../../runtime/agent/src/index.js';
import { ModelProviderBase, type ModelRequest, type ProviderStreamEvent } from '../../runtime/llm/src/index.js';
import { ToolExecutionFault, ToolRegistry, type ToolDefinition } from '../../runtime/tools/src/index.js';
import type { JsonValue, MaterialRecord, WritingBrief } from '../../writing-core/src/index.js';
import type { RuntimeEvent } from '../../runtime/session/src/index.js';
import type { StyleSelectionSnapshot } from '../../writing-core/src/style-package.js';
import { createWritingCollaboration } from '../src/collaboration.js';
import { createFactSearchTools } from '../src/fact-search.js';
import type { ReviewExcerptSelection } from '../src/focused-review.js';
import type { PrewritingAssessment } from '../src/prewriting.js';
import type { ResearchReading } from '../src/research-readings.js';
import { createOutlineSupplement } from '../src/research-supplement.js';
import { saveProjectStyleSelection } from '../src/style-selection.js';
import { createWritingWorkflowTools } from '../src/workflow-tools.js';
import { FINAL_PUBLICATION_PLAN } from '../../writing-pack/src/index.js';
import { publicStageFixtureEvents, readerSimulationFixtureEvents } from './collaboration-fixture.js';

type ReplaySearchHit = { title: string; url: string; content: string; published_date?: string };

export interface ReadingHandoffFixture {
  brief: WritingBrief;
  authorReplies: string[];
  rawAuthorText: string[];
  firstReading: ResearchReading;
  researchLedger: string;
  assessment: PrewritingAssessment;
  outlineContent?: string;
  outlineAnswer?(plan: PrewritingAssessment, request: ModelRequest): unknown;
  columnSketch?(request: ModelRequest): string;
  roleOverrides?: Record<string, string>;
  supplement: ResearchReading;
  firstSearchQuery?: string;
  style?: StyleSelectionSnapshot | null;
  model?: string;
  parameters?: ModelRequest['parameters'];
  savedDraft?: string;
  archivedResearch?: { searchReceipts: RuntimeEvent[]; webMaterials: MaterialRecord[] };
  recordedResearch?: {
    queries: ReadonlyMap<string, ReplaySearchHit[]>;
    followupQueries: string[];
    readings: ResearchReading[];
    failedReadUrls?: string[];
  };
  recordedSupplement?: {
    queries: ReadonlyMap<string, ReplaySearchHit[]>;
    readings: ReadonlyMap<string, ResearchReading>;
    select?(readings: readonly ResearchReading[]): NonNullable<PrewritingAssessment['readingRoute']>['moments'];
  };
}

interface PostDraftReplay {
  body: string;
  draftAnswer?(request: ModelRequest): string;
  factAnswer?(request: ModelRequest): unknown;
  inspectRun?(storage: ReturnType<typeof openWorkspaceStorage>, sessionId: string, workspacePath: string): Promise<void>;
  sectionAnchors?(request: ModelRequest): (string | number)[];
  publicationAnswer?(request: ModelRequest): Record<string, unknown>;
  reviewExcerpt?: ReviewExcerptSelection;
  stopAfterCentralRevision?: boolean;
  finalPublication?: boolean;
  answer(request: ModelRequest, stage: 'review_editor' | 'central_revision' | 'language_review'): Record<string, unknown> | string;
}

const permissions = ['workflow:submit', 'artifact:read', 'material:list', 'material:read', 'network:https:read', 'network:http:read'];
const stateOf = (request: ModelRequest) => JSON.parse(request.messages[1]!.content.split('\nCOLLABORATION_STATE=').at(-1)!);

function tool(request: ModelRequest, name: string, args: Record<string, unknown>): ProviderStreamEvent[] {
  return [{ type: 'tool_call_delta', index: 0, id: request.requestId, name, argumentsDelta: JSON.stringify(args) },
    { type: 'completed', finishReason: 'tool_calls' }];
}

// Stop at the Writer request, or replay saved prose through review. No model or search service is contacted.
export async function replayReadingHandoff(fixture: ReadingHandoffFixture,
  outcome: 'found' | 'missing' | 'reprint' | 'not_authorized' | 'irrelevant' | 'blocked_first', postDraft?: PostDraftReplay) {
  const path = mkdtempSync(join(tmpdir(), 'wa-reading-handoff-'));
  const storage = openWorkspaceStorage({ workspacePath: path });
  if (fixture.roleOverrides) storage.getRolePromptOverride = id => fixture.roleOverrides?.[id];
  const stop = new AbortController();
  const actor = { kind: 'user', id: 'replay' } as const;
  const publicQueries: string[] = [];
  let sourceReads = 0;
  let readingsReplayed = false;
  let outlineRequests = 0;
  let outlineRequest: ModelRequest | undefined;
  let draftRequest: ModelRequest | undefined;
  const reviewRequests: ModelRequest[] = [];
  const projectId = 'p';
  try {
    assert.ok(storage.createProject({ projectId, name: '写前交接回放', mode: 'deep', actor, operationId: 'create' }).ok);
    const materialIds = fixture.rawAuthorText.map((content, i) => {
      const materialId = `intake-user-replay-${i}`;
      assert.ok(storage.importMaterial({ projectId, expectedProjectRevision: storage.inspectProject(projectId)!.revision, materialId,
        operationId: materialId, displayName: '作者原话', sourceKind: 'pasted_text', sourceReference: null, role: 'illustrative',
        trustLabel: 'user_provided_untrusted', permissionScope: 'project_only', content, actor }).ok);
      return materialId;
    });
    for (const material of fixture.archivedResearch?.webMaterials ?? []) {
      assert.ok(storage.importMaterial({ projectId, expectedProjectRevision: storage.inspectProject(projectId)!.revision,
        materialId: material.id, operationId: material.id, displayName: material.displayName, sourceKind: material.sourceKind,
        sourceReference: material.sourceReference, ...(material.sourceAuthor ? { sourceAuthor: material.sourceAuthor } : {}),
        ...(material.sourceAccount ? { sourceAccount: material.sourceAccount } : {}),
        role: material.role, trustLabel: material.trustLabel,
        permissionScope: material.permissionScope, content: material.content, actor }).ok);
      materialIds.push(material.id);
    }
    assert.ok(storage.saveWritingBrief({ projectId, expectedProjectRevision: storage.inspectProject(projectId)!.revision, baseVersionId: null,
      operationId: 'brief', actor, brief: { ...fixture.brief, materialIds, interactionMode: 'autonomous',
        authorAuthorization: { ...fixture.brief.authorAuthorization, firsthandMaterialIds: [] } } }).ok);
    if (fixture.style !== undefined) saveProjectStyleSelection(storage, projectId, fixture.style, 'style');
    const configuration = () => ({ parallelEnabled: false, tavilyEnabled: true, getTavilyKey: async () => 'fixture',
      ...(outcome === 'not_authorized' ? {} : { authorizationMode: 'enabled_services' as const }) });
    const fetch: typeof globalThis.fetch = async (_input, init) => {
      const query = JSON.parse(String(init?.body)).query;
      publicQueries.push(query);
      const recordedHits = fixture.recordedSupplement?.queries.get(query) ?? fixture.recordedResearch?.queries.get(query);
      if (fixture.recordedResearch || fixture.recordedSupplement) return Response.json({ results: recordedHits ?? [] });
      const reading = query === fixture.firstSearchQuery ? fixture.firstReading : outcome === 'missing' ? null : fixture.supplement;
      const results = reading ? [{ title: '离线回放来源', url: reading.url, content: reading.text }] : [];
      if (outcome === 'blocked_first' && reading === fixture.supplement) {
        results.unshift({ title: '无法读取的PDF', url: 'https://court.example/case.pdf', content: '摘要' });
      }
      return Response.json({ results });
    };
    const search = createFactSearchTools({ storage, purpose: 'research', fetch,
      configuration: fixture.recordedResearch ? configuration : () => ({
        parallelEnabled: false, tavilyEnabled: Boolean(fixture.firstSearchQuery),
        getTavilyKey: async () => 'fixture', authorizeQuery: async () => true,
      }) });
    const supplementSearch = createFactSearchTools({ storage, purpose: 'supplement', configuration, fetch });
    const reader: ToolDefinition<{ url: string }, JsonValue> = { name: 'read_fact_source', version: '1.0.0',
      description: 'Replay a fixed public source response.', effect: 'read_only', permissions: ['network:https:read'],
      inputSchema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'], additionalProperties: false },
      execute({ url }, context) {
        sourceReads++;
        assert.ok(supplementSearch.isDiscoveredSource(url, context.runId));
        if (fixture.recordedSupplement) {
          const reading = fixture.recordedSupplement.readings.get(url);
          if (!reading) throw new ToolExecutionFault('OFFLINE_SOURCE_NOT_CAPTURED', '历史记录未保存这条网址的原文快照。');
          return { ...reading, requestedUrl: url };
        }
        if (url.endsWith('.pdf')) throw new ToolExecutionFault('WEB_CONTENT_TYPE_DENIED', '离线模拟 PDF 原文不可读');
        return { ...fixture.supplement, requestedUrl: url,
          bodyHash: outcome === 'reprint' ? fixture.firstReading.bodyHash : fixture.supplement.bodyHash };
      },
    };
    const workflow = createWritingWorkflowTools({ storage, projectId, mode: 'deep', requireEditorialPlan: true,
      ...(postDraft?.reviewExcerpt ? { reviewExcerpt: postDraft.reviewExcerpt } : {}),
      supplementOutline: createOutlineSupplement(storage, projectId, supplementSearch, reader) });
    const collaboration = createWritingCollaboration({ storage, projectId, workflow, researchSearch: search, supplementSearch,
      systemPrompt: '使用已确认的作者方向。', directorMessage: '按顺序交接。', expertMessage: '按顺序交接。', materialIds,
      factSearchConfiguration: configuration,
      authorReviewDiscussion: fixture.authorReplies.map(content => ({ role: 'user', content })) });
    const tools = ToolRegistry.create([...workflow.definitions, ...collaboration.definitions]);
    let requestNumber = 0;
    class ReplayProvider extends ModelProviderBase {
      constructor() { super('offline-reading-handoff', '1.0.0', {
        protocol: 'mock', streaming: 'supported', tools: 'supported', usage: 'unknown',
      }); }
      protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
        if (postDraft?.factAnswer) {
          // Distinct, known provider reports make double counting or lost usage detectable in the table.
          const inputTokens = 100 + ++requestNumber;
          yield { type: 'usage', usage: { inputTokens, outputTokens: 10, totalTokens: inputTokens + 10,
            cacheReadTokens: null, reasoningTokens: null } };
        }
        if (postDraft?.draftAnswer && request.messages[0]?.content.startsWith('只修初稿中标明的段落')) {
          yield { type: 'text_delta', delta: postDraft.draftAnswer(request) };
          yield { type: 'completed', finishReason: 'stop' };
          return;
        }
        const reader = readerSimulationFixtureEvents(request);
        if (reader) { yield* reader; return; }
        if (postDraft?.factAnswer && request.messages[1]?.content.startsWith('{"factPhase":')) {
          yield { type: 'text_delta', delta: JSON.stringify(postDraft.factAnswer(request)) };
          yield { type: 'completed', finishReason: 'stop' };
          return;
        }
        const state = stateOf(request);
        if (state.columnSketchRequired) {
          assert.ok(fixture.columnSketch, 'Unexpected independent column opening');
          yield { type: 'text_delta', delta: fixture.columnSketch(request) };
          yield { type: 'completed', finishReason: 'stop' };
          return;
        }
        if (state.sectionLayoutRepair) {
          assert.ok(postDraft?.sectionAnchors, 'Unexpected section layout repair');
          yield { type: 'text_delta', delta: JSON.stringify({ sectionAnchorParagraphIds: postDraft.sectionAnchors(request) }) };
          yield { type: 'completed', finishReason: 'stop' };
          return;
        }
        if (state.stage === 'draft') {
          draftRequest = structuredClone(request);
          if (postDraft || fixture.savedDraft) {
            yield { type: 'text_delta', delta: postDraft?.draftAnswer?.(request) ?? postDraft?.body ?? fixture.savedDraft! };
            yield { type: 'completed', finishReason: 'stop' };
          } else stop.abort();
          return;
        }
        if (state.actor === 'director' && ((postDraft && !postDraft.factAnswer && state.nextStage ===
            (postDraft.stopAfterCentralRevision ? 'language_review' : 'fact_check')) ||
            (!postDraft && fixture.savedDraft && state.nextStage === 'review_editor'))) {
          stop.abort();
          return;
        }
        if (postDraft && ['review_editor', 'central_revision', 'language_review'].includes(state.stage)) {
          reviewRequests.push(structuredClone(request));
          const answer = postDraft.answer(request, state.stage);
          yield { type: 'text_delta', delta: typeof answer === 'string' ? answer : JSON.stringify(answer) };
          yield { type: 'completed', finishReason: 'stop' };
          return;
        }
        if (postDraft && state.stage === 'review_publish') {
          if (postDraft.finalPublication) {
            reviewRequests.push(structuredClone(request));
            yield { type: 'text_delta', delta: JSON.stringify(postDraft.publicationAnswer?.(request) ??
              { content: '发布审校通过。', findings: [], lintEdits: { baseBodyVersionId: state.baseBodyVersionId, edits: [] } }) };
            yield { type: 'completed', finishReason: 'stop' };
            return;
          }
          yield* publicStageFixtureEvents(request, 'submit_writing_stage', { stage: 'review_publish',
            ...(postDraft.publicationAnswer?.(request) ??
              { content: '发布审校已读同一初稿；发布说明应保留正文中的适用边界。', findings: [] }) })!;
          return;
        }
        if (state.actor === 'director') {
          if (state.finished || (state.nextStage === null && request.parameters.toolChoice === 'none')) {
            yield { type: 'text_delta', delta: '稿件的所有阶段已保存。' };
            yield { type: 'completed', finishReason: 'stop' };
            return;
          }
          yield* tool(request, 'director_decide', { action: state.revisionReturn ? 'rework' : state.nextStage === null ? 'finish' : 'dispatch',
            stage: state.revisionReturn ? 'central_revision' : state.nextStage, questions: [],
            reason: '继续作者已确认的方向。', readinessReason: '已有本阶段输入。' });
        } else if (state.stage === 'research') {
          const runId = storage.listRuns(projectId)[0]!.id;
          if (!readingsReplayed) {
            for (const receipt of fixture.archivedResearch?.searchReceipts ?? []) {
              assert.equal(receipt.type, 'tool.completed');
              const result = receipt.payload.result;
              assert.ok(result && typeof result === 'object' && 'toolName' in result &&
                result.toolName === 'search_research_sources' && 'ok' in result && result.ok === true);
              storage.recordRunEvent({ projectId, runId, operationId: receipt.operationId, type: 'tool.completed',
                payload: { ...receipt.payload, runId, result: { ...result, runId, operationId: receipt.operationId } } });
            }
            for (const [index, reading] of (fixture.recordedResearch?.readings ?? (fixture.archivedResearch ? [] : [fixture.firstReading])).entries()) {
              const operationId = `recorded-reading-${index}`;
              const record = { projectId, runId, operationId };
              storage.recordRunEvent({ ...record, type: 'tool.requested', payload: { actor: 'research', toolName: 'read_fact_source',
                requestId: request.requestId, callId: operationId, arguments: { url: reading.url } } });
              storage.recordRunEvent({ ...record, type: 'tool.completed', payload: { requestId: request.requestId, callId: operationId,
                result: { ok: true, toolName: 'read_fact_source', operationId, callId: operationId, runId,
                  result: { ...reading, requestedUrl: reading.url } } } });
            }
            for (const [index, url] of (fixture.recordedResearch?.failedReadUrls ?? []).entries()) {
              const operationId = `recorded-failed-reading-${index}`;
              const record = { projectId, runId, operationId };
              storage.recordRunEvent({ ...record, type: 'tool.requested', payload: { actor: 'research', toolName: 'read_fact_source',
                requestId: request.requestId, callId: operationId, arguments: { url } } });
              storage.recordRunEvent({ ...record, type: 'tool.failed', payload: { requestId: request.requestId, callId: operationId } });
            }
          }
          readingsReplayed = true;
          if (state.researchPhase === 'plan') {
            const queries = fixture.recordedResearch
              ? [...new Set([...fixture.recordedResearch.queries.keys(), ...fixture.recordedResearch.followupQueries])]
              : fixture.firstSearchQuery ? [fixture.firstSearchQuery] : [];
            yield { type: 'text_delta', delta: JSON.stringify({ queries: outcome === 'not_authorized' ? [] : queries }) };
            yield { type: 'completed', finishReason: 'stop' };
          } else if (state.researchPhase === 'select') {
            const claims = JSON.parse(fixture.researchLedger).claims as { source_quote: string; claim_type: string }[];
            const selections = state.passages.slice(0, 6).map((p: { id: string; text: string }) => ({
              id: p.id, point: p.text, boundary: '保留摘录的适用范围。',
              claim_type: claims.find(claim => p.text.includes(claim.source_quote))?.claim_type ?? 'other',
            }));
            yield { type: 'text_delta', delta: JSON.stringify({ selections, gaps: [] }) };
            yield { type: 'completed', finishReason: 'stop' };
          } else {
            yield* tool(request, 'submit_writing_stage', { stage: 'research', content: fixture.researchLedger });
          }
        } else {
          assert.equal(state.stage, 'outline');
          outlineRequest = structuredClone(request);
          outlineRequests++;
          const prewriting = structuredClone(fixture.assessment);
          const supplement = state.sourceReadings.find((item: ResearchReading) => item.url === fixture.supplement.url);
          const selected = fixture.recordedSupplement?.select?.(state.sourceReadings);
          if (selected?.length) {
            prewriting.readingRoute!.moments = [...prewriting.readingRoute!.moments, ...selected];
            delete prewriting.researchGap;
            delete prewriting.researchGaps;
          }
          if (supplement && !fixture.recordedResearch && !fixture.recordedSupplement && outcome !== 'irrelevant') prewriting.readingRoute!.moments = [...prewriting.readingRoute!.moments.slice(0, 5),
            { sourceUrl: supplement.url, quote: fixture.supplement.text, interest: '检验公开区间能否解释奖金。' }];
          yield { type: 'text_delta', delta: JSON.stringify(fixture.outlineAnswer?.(prewriting, request) ??
            { content: fixture.outlineContent ?? '选材完成。', prewriting }) };
          yield { type: 'completed', finishReason: 'stop' };
        }
      }
    }
    const runtime = new AgentRuntime({ provider: new ReplayProvider(), tools, sessions: storage, requestPolicy: collaboration.requestPolicy });
    const handle = runtime.start({ projectId, purpose: 'writing-pack:draft', ...(postDraft?.finalPublication || fixture.columnSketch ? { planVersion: FINAL_PUBLICATION_PLAN,
      budget: { maxModelRequests: 64, maxToolCalls: 96, maxRetriesPerRequest: 2, maxMajorRevisions: 2 } } : {}),
      model: fixture.model ?? 'offline', systemPrompt: '回放', userMessage: '回放',
      parameters: fixture.parameters ?? {}, grantedPermissions: postDraft?.factAnswer ? [...permissions, 'fact:submit'] : permissions,
      expectedBodyVersionId: null, signal: stop.signal });
    const result = await handle.result;
    assert.ok(draftRequest, JSON.stringify({ result, lastEvents: storage.listRunEvents(handle.runId).slice(-8) }));
    const latestBody = storage.inspectProject(projectId)!.latestBodyVersionId;
    const bodyVersions = storage.listArtifactVersions(projectId, 'body', 'main');
    const completedStages = workflow.progress(handle.runId).completedStages;
    if (postDraft?.factAnswer) {
      assert.equal(result.ok, true, JSON.stringify({result, tail: storage.listRunEvents(handle.runId).slice(-5)}));
      assert.equal(workflow.completion(handle.runId).publicationReady, true);
      await postDraft.inspectRun?.(storage, handle.sessionId, path);
    }
    if (postDraft) {
      if (!postDraft.sectionAnchors) assert.equal(bodyVersions[0]?.content, postDraft.body);
      assert.ok(completedStages.includes(postDraft.stopAfterCentralRevision ? 'central_revision' : 'language_review'),
        JSON.stringify({ result, lastEvents: storage.listRunEvents(handle.runId).slice(-8) }));
      assert.deepEqual(completedStages.slice(3, postDraft.finalPublication ? 6 : 7), postDraft.finalPublication
        ? ['review_editor', 'review_reader', 'central_revision'] : ['review_editor', 'review_publish', 'review_reader', 'central_revision']);
    } else if (fixture.savedDraft) {
      assert.equal(bodyVersions[0]?.content, fixture.savedDraft);
      assert.ok(completedStages.includes('draft'));
    } else assert.equal(latestBody, null);
    const recorded = storage.listRequestSnapshots(handle.runId).find(snapshot => snapshot.requestId === draftRequest!.requestId)!;
    assert.ok(recorded);
    return { draftRequest, recorded, outlineRequest, publicQueries, sourceReads, outlineRequests, reviewRequests, bodyVersions, completedStages,
      reviewArtifacts: ['review_publish', 'review_reader'].flatMap(stage =>
        storage.listArtifactVersions(projectId, 'review', `${stage}:${handle.runId}`)),
      savedOutline: storage.listArtifactVersions(projectId, 'outline', 'main').at(-1)?.content,
      runEvents: storage.listRunEvents(handle.runId),
      finalBody: latestBody ? storage.getArtifactVersion(latestBody)?.content : undefined };
  } finally {
    storage.close();
    rmSync(path, { recursive: true, force: true });
  }
}
