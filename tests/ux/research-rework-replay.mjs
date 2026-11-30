import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { approveStageCheckpoint } from '../../packages/application/src/checkpoint-approval.ts';
import { createWritingCollaboration } from '../../packages/application/src/collaboration.ts';
import { checkpointIntentReceipt } from '../../packages/application/src/conversation-intent.ts';
import { createFactSearchTools } from '../../packages/application/src/fact-search.ts';
import { SIMULATED_READERS } from '../../packages/application/src/reader-simulation.ts';
import { createWritingWorkflowTools, stageArtifact, stageMarker } from '../../packages/application/src/workflow-tools.ts';
import { AgentRuntime } from '../../packages/runtime/agent/src/index.ts';
import { ModelProviderBase } from '../../packages/runtime/llm/src/index.ts';
import { createBuiltinReadTools, ToolRegistry } from '../../packages/runtime/tools/src/index.ts';
import { openWorkspaceStorage } from '../../packages/storage/src/index.ts';
import { contentHash } from '../../packages/writing-core/src/index.ts';

// Opt-in. Use the actual workspace database as a read-only SQLite snapshot source.
const database = process.env.WRITING_AGENT_RESEARCH_REWORK_REPLAY_DB;
const projectId = 'project:68140812-5698-4270-9a77-2e546f924ddc';
const runId = '41516455-c5bf-4bb5-9959-4640dde225f8';
const originalResearch = '9d3aa8a4-7203-429d-ab02-1dcabee4a5c0';
const originalBody = '18b2a98f-9001-4804-8e3b-a763702ac345';
const publicationReview = '946f70d6-18bc-43d5-b3de-c2582310693b';
const prewritingReport = '7819873f-a819-4a17-b3d9-fac62c2f8ae0';
const cutoff = 221; // Author approved the first publication review and asked to continue.

function importHistoricalPrefix(workspacePath, requiredRecovery) {
  const blank = openWorkspaceStorage({ workspacePath });
  blank.close();
  const db = new DatabaseSync(join(workspacePath, '.writing-agent', 'workspace.sqlite3'), { enableForeignKeyConstraints: false });
  const source = pathToFileURL(database);
  source.searchParams.set('mode', 'ro');
  try {
    db.prepare('ATTACH DATABASE ? AS archive').run(source.href);
    db.exec('BEGIN');
    // The archive may have acquired columns through a different migration order.
    function copy(table, predicate, ...bindings) {
      const archivedColumns = new Set(db.prepare(`PRAGMA archive.table_info(${table})`).all().map(row => row.name));
      const columns = db.prepare(`PRAGMA main.table_info(${table})`).all().map(row => row.name)
        .filter(name => archivedColumns.has(name)).map(name => `"${name}"`).join(', ');
      db.prepare(`INSERT INTO main.${table} (${columns}) SELECT ${columns} FROM archive.${table} WHERE ${predicate}`).run(...bindings);
    }
    copy('projects', 'id = ?', projectId);
    for (const table of ['sessions', 'materials']) copy(table, 'project_id = ?', projectId);
    for (const table of ['artifact_versions', 'writing_brief_versions']) copy(table, 'project_id = ? AND created_event_seq <= ?', projectId, cutoff);
    copy('events', 'project_id = ? AND project_seq <= ?', projectId, cutoff);
    copy('runs', 'id IN (SELECT run_id FROM main.events)');
    copy('artifacts', 'id IN (SELECT artifact_id FROM main.artifact_versions)');
    db.exec(`UPDATE main.artifacts SET latest_version_id = (SELECT id FROM main.artifact_versions
      WHERE artifact_id = main.artifacts.id ORDER BY created_event_seq DESC LIMIT 1)`);
    copy('body_documents', 'artifact_version_id IN (SELECT id FROM main.artifact_versions)');
    copy('request_snapshots', `project_id = ? AND id IN (SELECT json_extract(payload_json, '$.snapshotId') FROM main.events)`, projectId);
    db.prepare(`UPDATE main.projects SET latest_body_version_id = ?, current_evidence_version_id = ?, current_title_version_id = NULL,
      current_fact_snapshot_id = NULL, fact_gate_status = 'not_checked' WHERE id = ?`).run(originalBody, originalResearch, projectId);
    const { loopAllowanceBaseline: { modelRequests, toolCalls, majorRevisions } } = JSON.parse(
      db.prepare('SELECT payload_json FROM main.events WHERE run_id = ? AND project_seq = ?').get(runId, cutoff).payload_json);
    db.prepare(`UPDATE main.runs SET status = 'running', last_committed_event_seq = ?, stop_reason = NULL, completed_at = NULL,
      usage_json = json_set(usage_json, '$.modelRequests', ?, '$.toolCalls', ?, '$.majorRevisions', ?) WHERE id = ?`)
      .run(cutoff, modelRequests, toolCalls, majorRevisions, runId);
    const review = JSON.parse(db.prepare('SELECT content FROM main.artifact_versions WHERE id = ?').get(publicationReview).content);
    const finding = review.findings.find(item => item.recovery?.route === 'research');
    assert.equal(finding?.kind, 'attribution');
    const oldDispatch = JSON.parse(db.prepare('SELECT payload_json FROM archive.events WHERE run_id = ? AND project_seq = 233').get(runId).payload_json);
    assert.equal(oldDispatch.result.error.code, 'EDITORIAL_RECOVERY_REQUIRED', 'The archived reader dispatch was blocked.');
    const oldLedger = JSON.parse(db.prepare(`SELECT content FROM archive.artifact_versions
      WHERE project_id = ? AND created_event_seq = 265`).get(projectId).content);
    assert.deepEqual(oldLedger.claims.map(row => row.evidence_id), ['E001'], 'The archived rework reproduced the loss.');
    if (requiredRecovery) {
      // Counterfactual: an actual loss of the reader promise, using the same anchored gap and approved queries.
      finding.kind = 'reader_value';
      finding.issue = '稿件把揭示老师傅纠错如何计入工时和报酬作为读者收获，但目前缺少可以承担这一收获的材料。';
      const content = JSON.stringify(review);
      db.prepare('UPDATE main.artifact_versions SET content = ?, content_hash = ? WHERE id = ?').run(content, contentHash(content), publicationReview);
    }
    db.exec('COMMIT');
    return finding;
  } finally {
    db.close();
  }
}

function stateOf(request) {
  const raw = request.messages.find(message => message.role === 'user' && message.content.includes('\nCOLLABORATION_STATE='));
  return raw ? JSON.parse(raw.content.split('\nCOLLABORATION_STATE=').at(-1)) : null;
}

function calls(request, name, args) {
  return [{ type: 'tool_call_delta', index: 0, id: request.requestId, name, argumentsDelta: JSON.stringify(args) },
    { type: 'completed', finishReason: 'tool_calls' }];
}

function response(value) {
  return [{ type: 'text_delta', delta: JSON.stringify(value) }, { type: 'completed', finishReason: 'stop' }];
}

async function replay(t, requiredRecovery) {
  const workspacePath = mkdtempSync(join(tmpdir(), 'wa-research-rework-'));
  t.after(() => rmSync(workspacePath, { recursive: true, force: true }));
  const finding = importHistoricalPrefix(workspacePath, requiredRecovery);
  const storage = openWorkspaceStorage({ workspacePath });
  try {
    const project = storage.inspectProject(projectId);
    const brief = storage.getWritingBriefVersion(project.currentBriefVersionId).brief;
    const original = stageArtifact(storage, projectId, runId, 'research');
    assert.equal(original.id, originalResearch);
    const originalLedger = JSON.parse(original.content);
    const originalRows = originalLedger.claims.map(row => [row.evidence_id, row.source_url, row.source_quote]);
    assert.deepEqual(originalRows.map(([id]) => id), ['E001', 'E002', 'E003', 'E004', 'E005', 'E006']);
    assert.match(originalRows[3][1], /monoist\.itmedia\.co\.jp/u);
    const assessment = JSON.parse(storage.getArtifactVersion(prewritingReport).content).assessment;
    const mazdaMoment = assessment.readingRoute.moments.find(moment => moment.sourceUrl === originalRows[3][1]);
    assert.ok(mazdaMoment?.quote.includes('作業者の技能レベル'));
    mazdaMoment.quoteZh = '从初级、中级、准高级、高级到匠，每一级都需数年，成为匠人需要20年经验。该技能传承系统的目标是用5年培养匠人。2020年项目启动时只有1位匠人，后来增至15位。项目方称已经达成五年培养目标。';

    const queries = [];
    const fetch = async (_input, init) => {
      queries.push(JSON.parse(String(init.body)).query);
      return Response.json({ results: [] });
    };
    const configuration = () => ({ parallelEnabled: false, tavilyEnabled: true, getTavilyKey: async () => 'offline',
      authorizationMode: 'enabled_services', researchSearchLimit: 4 });
    const researchSearch = createFactSearchTools({ storage, purpose: 'research', configuration, fetch });
    const supplementSearch = createFactSearchTools({ storage, purpose: 'supplement', configuration: () => ({
      parallelEnabled: false, tavilyEnabled: false,
    }), fetch });
    assert.equal(researchSearch.budget(runId).remaining, 0, 'The archived batch consumed the whole research budget.');
    const workflow = createWritingWorkflowTools({ storage, projectId, mode: project.mode, requireEditorialPlan: true,
      interactionMode: brief.interactionMode });
    const collaboration = createWritingCollaboration({ storage, projectId, workflow, researchSearch, supplementSearch,
      systemPrompt: '离线回放已确认的写作方向。', directorMessage: '继续当前稿件。', expertMessage: '完成当前阶段。',
      materialIds: brief.materialIds });
    const tools = ToolRegistry.create([...createBuiltinReadTools({ versions: storage, materials: storage }),
      ...workflow.definitions, ...collaboration.definitions]);
    const stop = new AbortController();
    const captures = new Map();
    let modelAssertion;
    let reworkRequested = false;
    const before = workflow.progress(runId).completedStages;
    assert.deepEqual(before, ['research', 'outline', 'draft', 'review_editor', 'review_publish']);
    class OfflineProvider extends ModelProviderBase {
      constructor() { super('research-rework-replay', '1.0.0', { protocol: 'mock', streaming: 'supported', tools: 'supported', usage: 'unknown' }); }
      async *providerStream(request) {
        try { yield* this.reply(request); }
        catch (error) { modelAssertion = error; throw error; }
      }
      *reply(request) {
        const state = stateOf(request);
        if (!state && !requiredRecovery && SIMULATED_READERS.some(reader => request.messages[0].content.startsWith(reader.introduction))) {
          captures.set('review_reader', request);
          stop.abort();
          return;
        }
        assert.ok(state, 'Unexpected non-collaboration model request');
        if (state.actor === 'director') {
          if (requiredRecovery && !reworkRequested) {
            assert.deepEqual(state.editorialRecovery?.queries, finding.recovery.queries);
            reworkRequested = true;
            yield* calls(request, 'director_decide', { action: 'rework', stage: 'research', reason: finding.issue, questions: [] });
          } else {
            const expected = requiredRecovery ? ['research', 'outline', 'draft'] : ['review_reader'];
            assert.ok(expected.includes(state.nextStage), `Unexpected next stage ${state.nextStage}`);
            if (!requiredRecovery) assert.equal(state.editorialRecovery, undefined, 'An optional search on attribution does not require editorial recovery.');
            const unread = state.unreadArtifactVersionIds?.[0];
            if (unread) yield* calls(request, 'read_artifact_version', { versionId: unread });
            else yield* calls(request, 'director_decide', { action: 'dispatch', stage: state.nextStage, reason: '按已确认写作方向继续。',
              readinessReason: '本阶段输入可用。', questions: [] });
          }
        } else if (state.stage === 'outline') {
          captures.set('outline', request);
          yield* response({ content: '沿原方向，以马自达和资策会的公开记录讲清动作与现场判断。', prewriting: assessment });
        } else if (state.stage === 'draft') {
          captures.set('draft', request);
          stop.abort();
        } else assert.fail(`Unexpected stage ${state.stage}`);
      }
    }
    const runtime = new AgentRuntime({ provider: new OfflineProvider(), tools, sessions: storage, requestPolicy: collaboration.requestPolicy,
      pauseAfterTool: outcome => outcome.ok && outcome.result?.awaitingUserConfirmation ? {
        reason: 'CO_CREATION_CHECKPOINT', payload: outcome.result.awaitingUserConfirmation,
      } : null });
    const runtimeInput = { projectId, purpose: 'writing-pack:draft', model: 'offline', systemPrompt: '回放', userMessage: '回放', parameters: {},
      grantedPermissions: ['workflow:submit', 'artifact:read', 'material:list', 'material:read', 'network:https:read'], signal: stop.signal };
    let result = await runtime.resume(runtimeInput, runId).result;
    if (requiredRecovery && storage.getRun(runId).status === 'waiting_user') {
      const wait = storage.listRunEvents(runId).findLast(event => event.type === 'run.waiting_user');
      assert.equal(wait?.payload.stage, 'outline', JSON.stringify({ wait: wait?.payload, result, errors:
        storage.listRunEvents(runId).filter(e => e.projectSeq > cutoff && e.type === 'tool.failed').map(e => e.payload.result?.error) }));
      const userMessage = '认可当前阶段，继续下一步';
      await approveStageCheckpoint(storage, { projectId, runId, operationId: 'offline-replay-outline-confirmation', approval: {
        eventSeq: wait.projectSeq, bodyVersionId: originalBody, briefVersionId: project.currentBriefVersionId,
      } });
      const receipt = checkpointIntentReceipt(storage, projectId, runId, userMessage);
      assert.ok(receipt);
      storage.resumeRun({ projectId, runId, operationId: 'offline-replay-resume', decision: 'resume', displayInstruction: userMessage,
        checkpointDecision: { markerId: stageMarker(storage, projectId, runId, 'outline').id, intent: receipt.intent, receiptId: receipt.artifactVersionId } });
      result = await runtime.resume(runtimeInput, runId).result;
    }
    if (modelAssertion) throw modelAssertion;
    const readback = storage.listRunEvents(runId).filter(event => event.projectSeq > cutoff);
    const debug = JSON.stringify({ result, tail: readback.slice(-5).map(event => [event.projectSeq, event.type,
      event.payload.actor, event.payload.toolName, event.payload.result?.error, event.payload.error]) });
    assert.deepEqual(queries, [], 'Exhausted research budget permits no outbound search.');
    if (!requiredRecovery) {
      assert.ok(captures.has('review_reader'), debug);
      assert.deepEqual(workflow.progress(runId).completedStages, before);
      assert.equal(stageArtifact(storage, projectId, runId, 'research').id, originalResearch);
      assert.equal(storage.inspectProject(projectId).latestBodyVersionId, originalBody);
      assert.equal(storage.listArtifactVersions(projectId, 'report', `workflow-invalidated:${runId}`).length, 0);
      t.diagnostic('Archived attribution finding kept all completed stages and advanced to the next reader request.');
      return;
    }
    assert.ok(captures.has('outline'), debug);
    assert.ok(captures.has('draft'), debug);
    const recovered = stageArtifact(storage, projectId, runId, 'research');
    assert.equal(storage.inspectProject(projectId).currentEvidenceVersionId, recovered.id);
    assert.notEqual(recovered.id, originalResearch);
    const ledger = JSON.parse(recovered.content);
    assert.deepEqual(ledger.claims.map(row => row.evidence_id), originalRows.map(([id]) => id));
    for (const [id, sourceUrl, quote] of originalRows) {
      const row = ledger.claims.find(row => row.evidence_id === id);
      assert.equal(row.source_url, sourceUrl, `${id} source URL changed.`);
      assert.equal(contentHash(row.source_quote), contentHash(quote), `${id} source quote changed.`);
    }
    const payGap = /(?:缺|未|尚无|没有)[^\n。]*(?:工时|报酬|计价|付钱)/u;
    assert.match(ledger.notes, payGap);
    assert.ok(readback.every(event => event.type !== 'tool.requested' || !['plan_research_queries', 'run_research_searches', 'search_research_sources']
      .includes(event.payload.toolName)), 'No fresh plan or search is needed after exhausting the batch.');
    const savedRequests = storage.listRequestSnapshots(runId);
    for (const stage of ['outline', 'draft']) {
      const request = captures.get(stage);
      const state = stateOf(request);
      assert.ok(state.sourceReadings.some(reading => reading.url === mazdaMoment.sourceUrl && reading.text.includes(mazdaMoment.quote)),
        `The ${stage} request gets the saved Mazda source passage.`);
      assert.match(state.supplementNotes ?? '', payGap, `The ${stage} request gets the disclosed pay gap.`);
      assert.ok(savedRequests.some(snapshot => snapshot.requestId === request.requestId));
    }
    assert.ok(stateOf(captures.get('draft')).writingPlan.readingRoute.moments.some(moment =>
      moment.sourceUrl === mazdaMoment.sourceUrl && moment.quote === mazdaMoment.quote), 'The Writer request gets the exact Mazda source passage.');
    assert.equal(storage.inspectProject(projectId).latestBodyVersionId, originalBody);
    t.diagnostic('Scoped research recovery preserved E001–E006 and their original quotes, disclosed the pay gap, and passed the Mazda passage to Outline and Writer.');
  } finally {
    storage.close();
  }
}

test('historical publication attribution with optional search preserves stages', { skip: !database }, t => replay(t, false));
test('genuine research rework with exhausted quota preserves the ledger and Mazda handoff', { skip: !database }, t => replay(t, true));
