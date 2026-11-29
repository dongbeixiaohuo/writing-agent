import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createBuiltinReadTools, createToolPermissionGrant, ToolRegistry } from '../../runtime/tools/src/index.js';
import { openWorkspaceStorage } from '../../storage/src/index.js';
import type { JsonValue } from '../../writing-core/src/index.js';
import { ledgerEntries, verifyLedgerCandidates } from '../src/fact-ledger-comparison.js';
import { createWritingWorkflowTools, stageArtifact } from '../src/workflow-tools.js';

const database = process.env.WRITING_AGENT_HUMAN_VALUE_REPLAY_DB;
test('后AI时代人的价值：原提交经正常入账并重开，35 条及 E005 原文能从工具读回', { skip: !database }, async t => {
  const workspacePath = mkdtempSync(join(tmpdir(), 'wa-value-ledger-'));
  t.after(() => rmSync(workspacePath, { recursive: true, force: true }));
  const directory = join(workspacePath, '.writing-agent');
  mkdirSync(directory);
  copyFileSync(database!, join(directory, 'workspace.sqlite3'));
  let storage = openWorkspaceStorage({ workspacePath });
  try {
    const projectId = 'project:c55a7a62-f2e9-417c-821d-ed1d97366117';
    const events = storage.listRunEvents('6e697dd3-1546-4722-8f97-a88066060c6f');
    const submission = events.find(e => e.projectSeq === 443 && e.type === 'tool.requested');
    assert.equal(submission?.payload.toolName, 'submit_writing_stage');
    const args = submission.payload.arguments as { stage: string; content: string };
    assert.ok(args.content.endsWith('}</content>'));
    const input = JSON.parse(args.content.slice(0, -'</content>'.length));
    const originalIds = input.claims.map((row: { evidence_id: string }) => row.evidence_id);
    assert.equal(originalIds.length, 35);
    const old = stageArtifact(storage, projectId, submission.runId!, 'research')!;
    assert.deepEqual(ledgerEntries(old.content), []);
    const project = storage.inspectProject(projectId)!;
    const runId = 'value-research-replay', sessionId = 'value-research-session';
    storage.createSession({ projectId, sessionId, purpose: 'replay' });
    storage.startRun({ projectId, sessionId, runId, planVersion: 'replay' });
    const workflow = createWritingWorkflowTools({ storage, projectId, mode: project.mode, requireEditorialPlan: true });
    const context = { projectId, runId, operationId: 'research-replay', expectedBodyVersionId: project.latestBodyVersionId,
      abortSignal: new AbortController().signal, permissionGrant: createToolPermissionGrant({ projectId, runId, permissions: ['workflow:submit', 'artifact:read'] }) };
    workflow.approveReadiness(context, '核查已保存的研究提交');
    const saved = await ToolRegistry.create(workflow.definitions).execute({
      id: 'submit', name: 'submit_writing_stage', arguments: args, rawArguments: JSON.stringify(args),
    }, context);
    assert.ok(saved.ok, JSON.stringify(saved));
    assert.deepEqual((saved.result as { evidenceIds: string[] }).evidenceIds, originalIds);
    storage.close();
    storage = openWorkspaceStorage({ workspacePath });
    const artifact = stageArtifact(storage, projectId, runId, 'research')!;
    assert.equal(storage.inspectProject(projectId)!.currentEvidenceVersionId, artifact.id);
    const readArgs = { versionId: artifact.id };
    const read = await ToolRegistry.create(createBuiltinReadTools({ versions: storage, materials: storage })).execute({
      id: 'read', name: 'read_artifact_version', arguments: readArgs, rawArguments: JSON.stringify(readArgs),
    }, { ...context, operationId: 'research-readback' });
    assert.ok(read.ok, JSON.stringify(read));
    const content = (read.result as { content: string }).content;
    const stored = JSON.parse(content);
    assert.deepEqual(stored.counterclaims, input.counterclaims);
    assert.deepEqual(stored.editorialPlan.materialDecisions, input.editorialPlan.materialDecisions);
    const rows = ledgerEntries(content);
    assert.deepEqual(rows.map(row => row.ledgerId), originalIds);
    for (const claim of input.claims as Array<Record<string, JsonValue>>) {
      assert.equal(rows.find(row => row.ledgerId === claim.evidence_id)?.source_quote, claim.source_quote);
    }
    const manuscript = storage.listArtifactVersions(projectId, 'body', 'main').find(v => v.createdEventSeq === 589)!;
    const quote = manuscript.content.split('\n').find(p => p.startsWith('作者写，') && p.includes('几分钟'))!;
    assert.match(quote, /几分钟跑完自己熬了数周的活/u);
    assert.ok(verifyLedgerCandidates(quote, '文中所述最新模型几分钟完成数周工作', ['E005'], rows)
      .some(hit => hit.ledgerId === 'E005' && rows.find(row => row.ledgerId === 'E005')!.source_quote.includes(hit.anchor)));
    t.diagnostic(JSON.stringify({ historicalClaims: 0, savedClaims: rows.length, counterclaims: stored.counterclaims.length,
      decisions: stored.editorialPlan.materialDecisions.length, verifiedId: 'E005' }));
  } finally { storage.close(); }
});
