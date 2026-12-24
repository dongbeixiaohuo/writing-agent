import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import { DatabaseSync } from 'node:sqlite';

import {
  CredentialBroker,
  type SystemCredentialBackend,
} from "../../../packages/runtime/credentials/src/index.js";
import {
  ModelProviderBase,
  type ModelRequest,
  type ProviderStreamEvent,
} from "../../../packages/runtime/llm/src/index.js";
import { DesktopApplicationHost } from "../src/application-host.js";
import { openWorkspaceStorage } from "../../../packages/storage/src/index.js";
import { DesktopClientBridge } from '../../../packages/client-bridge/src/desktop-bridge.js';
import { dispatchDesktopRpc } from '../src/rpc-host.js';
import { loadDesktopProviderProfile, markDesktopProviderVerified } from '../src/provider-profile.js';
import { WritingApplicationService } from '../../../packages/application/src/index.js';
import { seedFailureAnalysisWorkspace } from '../../../tests/fixtures/failure-analysis-workspace.js';

test('desktop startup recovers the workspace before the bridge can consume a saved decision', t => {
  const root = mkdtempSync(join(tmpdir(), 'wa-startup-handoff-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const recovery = t.mock.method(WritingApplicationService.prototype, 'recoverWorkspace');
  const proceed = WritingApplicationService.prototype.continuePendingHandoffs;
  const handoffs = t.mock.method(WritingApplicationService.prototype, 'continuePendingHandoffs',
    function (this: WritingApplicationService, model: Parameters<typeof proceed>[0]) {
      assert.equal(recovery.mock.callCount(), 1);
      return proceed.call(this, model);
    });
  const host = new DesktopApplicationHost({ workspacePath: root, providerProfilePath: join(root, 'provider.json') });
  try { assert.equal(handoffs.mock.callCount(), 1); } finally { host.close(); }
});

test('desktop prompt defaults reach the model and existing manuscripts retain the selected text across restart', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wa-role-prompt-'));
  const seen: string[] = [];
  class Probe extends ModelProviderBase {
    constructor() { super('probe', 'test', { protocol: 'mock', streaming: 'supported', tools: 'supported', usage: 'unknown' }); }
    protected async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      seen.push(request.messages.filter(message => message.role === 'system').map(message => message.content).join('\n'));
      yield { type: 'tool_call_delta', index: 0, id: request.requestId, name: 'respond_writing_intake',
        argumentsDelta: JSON.stringify({ reply: '我们从这个选题开始。', summary: '已收到选题', questions: [] }) };
      yield { type: 'completed', finishReason: 'tool_calls' };
    }
  }
  const credentials = new CredentialBroker({ environment: {} });
  const options = { workspacePath: root, credentials, providerProfilePath: join(root, 'provider.json'), providerFactory: () => new Probe() };
  let host = new DesktopApplicationHost(options);
  const client = () => new DesktopClientBridge({ invoke: request => dispatchDesktopRpc(host.bridge, request), subscribe: listener => host.subscribe(listener) });
  let renderer = client();
  try {
    const config = await host.configureProvider({ kind: 'openai_compatible', providerId: 'probe', baseURL: 'https://example.test/v1',
      model: 'probe', models: ['probe'], tools: 'supported', usage: 'unknown', apiKey: 'test', persistence: 'session' });
    markDesktopProviderVerified(options.providerProfilePath, config.activeProfileId!);
    const selection = { profileId: config.activeProfileId!, model: 'probe' };
    await host.configureModelGroups({ planning: selection, writing: selection, review: selection });
    await renderer.handshake();
    const roleId = 'conversation.intake';
    const builtIn = (await renderer.rolePrompts.list()).roles.find(role => role.id === roleId)!;
    assert.ok(builtIn.text.length > 0);
    const first = await renderer.rolePrompts.save({ roleId, name: '从场景谈起', text: '先请作者讲一个场景。' });
    const second = await renderer.rolePrompts.save({ roleId, name: '从论点谈起', text: '先问作者最想说明哪件事。' });
    const articleIds: string[] = [];
    for (const [id, required, excluded] of [[first, '先请作者讲一个场景。', '先问作者最想说明哪件事。'],
      [second, '先问作者最想说明哪件事。', '先请作者讲一个场景。']] as const) {
      await renderer.rolePrompts.setDefault({ roleId, id });
      const priorCalls = seen.length;
      await renderer.startConversation('写一篇通勤观察');
      const projectId = host.bridge.getSnapshot().selectedProjectId;
      articleIds.push(projectId);
      const deadline = Date.now() + 10_000;
      while (host.bridge.getSnapshot().connection !== 'ready' && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 10));
        await host.bridge.refresh();
      }
      assert.equal(host.bridge.getSnapshot().connection, 'ready');
      const prompt = seen[priorCalls];
      assert.ok(prompt);
      assert.ok(prompt.includes(required));
      assert.equal(prompt.includes(excluded) || prompt.includes(builtIn.text), false);
    }
    await renderer.rolePrompts.save({ roleId, id: first, name: '从场景谈起', text: '我改了这个版本，用于以后的稿件。' });
    renderer.dispose(); host.close();
    host = new DesktopApplicationHost(options); renderer = client();
    const saved = (await renderer.rolePrompts.list()).roles.find(role => role.id === roleId)!;
    assert.equal(saved.defaultId, second);
    assert.equal(saved.versions.length, 2);
    const audit = openWorkspaceStorage({ workspacePath: root, readOnly: true });
    try {
      assert.equal(audit.getRolePromptOverride(roleId, articleIds[0]), '先请作者讲一个场景。');
      assert.equal(audit.getRolePromptOverride(roleId, articleIds[1]), '先问作者最想说明哪件事。');
    } finally { audit.close(); }
    await renderer.rolePrompts.setDefault({ roleId, id: 'builtin' });
    await assert.rejects(renderer.rolePrompts.setDefault({ roleId: 'conversation.proposal', id: first }), { code: 'ROLE_PROMPT_VERSION_NOT_FOUND' });
    const group = (await renderer.rolePrompts.listSets()).groups.find(entry => entry.uses.some(use => use.id === roleId))!;
    const text = '先问作者想写给谁。';
    const values = { ...group.sets[0]!.values, [roleId]: text, 'conversation.intake_save': text };
    const scopes = [];
    for (const name of ['访谈甲', '访谈乙']) {
      const id = await renderer.rolePrompts.saveSet({ group: group.group, name, values });
      await renderer.rolePrompts.setDefaultSet({ group: group.group, id });
      const priorCalls = seen.length;
      await renderer.startConversation('写一篇通勤观察');
      const deadline = Date.now() + 10_000;
      while (host.bridge.getSnapshot().connection !== 'ready' && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 10)); await host.bridge.refresh();
      }
      const { selectedProjectId: projectId, selectedSessionId: sessionId } = host.bridge.getSnapshot();
      const scope = { projectId, sessionId, group: group.group };
      const { records } = await renderer.rolePrompts.usage!(scope);
      assert.ok(seen[priorCalls]?.includes(text));
      assert.ok(records.some(row => row.roleId === roleId && row.basis === 'recorded' && row.setName === name && row.instruction === text));
      assert.equal(records.some(row => row.roleId === 'conversation.intake_save'), false, 'no save-only request was dispatched');
      if (scopes[0]) await assert.rejects(renderer.rolePrompts.usage!(scopes[0].scope), { code: 'TRACE_SCOPE_MISMATCH' });
      scopes.push({ scope, name });
      await renderer.rolePrompts.saveSet({ group: group.group, id, name: name + '改名后', values: { ...values, [roleId]: '后来改的指令' } });
    }
    const historical = openWorkspaceStorage({ workspacePath: root, readOnly: true });
    try {
      const service = new WritingApplicationService({ storage: historical });
      for (const { scope, name } of scopes) {
        const result = service.rolePromptLibrary({ action: 'usage', ...scope });
        assert.ok(result && typeof result === 'object' && 'records' in result && result.records.some(row => row.setName === name && row.instruction === text));
      }
    } finally { historical.close(); }
    // Recreate the rows written by older clients, which saved the request but neither
    // the group name nor a dispatch receipt. Identical texts cannot identify the block.
    const legacy = new DatabaseSync(join(root, '.writing-agent', 'workspace.sqlite3'));
    const scope = scopes[0]!.scope;
    try {
      legacy.prepare("UPDATE events SET payload_json = json_remove(payload_json, '$.promptUses', '$.rolePromptSelection') WHERE project_id = ? AND type IN ('request.dispatch_attempted','project.created')").run(scope.projectId);
    } finally { legacy.close(); }
    const old = openWorkspaceStorage({ workspacePath: root, readOnly: true });
    try {
      const result = new WritingApplicationService({ storage: old }).rolePromptLibrary({ action:'usage', ...scope });
      assert.ok(result && typeof result === 'object' && 'records' in result);
      assert.ok(result.records.some(row => row.setName === null && row.roleId === null && row.instruction.includes(text)));
    } finally { old.close(); }
  } finally { renderer.dispose(); host.close(); rmSync(root, { recursive: true, force: true }); }
});

for (const action of ['select', 'configure'] as const) test(`failed provider ${action} leaves the saved configuration and live bridge unchanged`, async () => {
  const root = mkdtempSync(join(tmpdir(), 'wa-provider-atomic-'));
  const path = join(root, 'provider.json');
  const backend = new MemoryCredentials();
  const credentials = new CredentialBroker({ systemBackend: backend, environment: {} });
  const factory = (config: { model: string }) => {
    if (config.model === 'broken') throw new Error('RUNTIME_CONSTRUCTION_FAILED');
    return new UnsupportedProbeProvider();
  };
  const host = new DesktopApplicationHost({ workspacePath: root, providerProfilePath: path, credentials, providerFactory: factory });
  const input = { kind: 'openai_compatible' as const, providerId: 'test', baseURL: 'https://example.test/v1',
    model: 'working', models: ['working', 'broken'], tools: 'supported' as const, usage: 'unknown' as const,
    apiKey: 'test-only-key', persistence: 'system' as const };
  try {
    const status = await host.configureProvider(input);
    markDesktopProviderVerified(path, status.activeProfileId!);
    const saved = readFileSync(path, 'utf8');
    const bridge = host.bridge;
    const keys = [...backend.values.entries()];
    await assert.rejects(action === 'select'
      ? host.selectProvider(status.activeProfileId!, 'broken')
      : host.configureProvider({ ...input, model: 'broken', apiKey: 'replacement-key' }), /RUNTIME_CONSTRUCTION_FAILED/);
    assert.equal(host.bridge, bridge, 'the old bridge must remain usable');
    assert.equal((await host.providerStatus()).model, 'working');
    assert.equal(readFileSync(path, 'utf8'), saved, 'failed changes must preserve the exact catalog including verification');
    assert.deepEqual([...backend.values.entries()], keys, 'failed configuration must not leak its newly saved credential');
    assert.equal(loadDesktopProviderProfile(path)!.model, 'working', 'restart must load the same model as memory');
    await host.selectProvider(status.activeProfileId!, 'working');
    assert.notEqual(host.bridge, bridge, 'failure releases the settings lock for a later valid change');
  } finally { host.close(); rmSync(root, { recursive: true, force: true }); }
});

test('failed first provider configuration creates no catalog or managed credential', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wa-provider-first-failure-'));
  const path = join(root, 'provider.json');
  const backend = new MemoryCredentials();
  const host = new DesktopApplicationHost({ workspacePath: root, providerProfilePath: path,
    credentials: new CredentialBroker({ systemBackend: backend, environment: {} }),
    providerFactory: () => { throw new Error('RUNTIME_CONSTRUCTION_FAILED'); } });
  try {
    const bridge = host.bridge;
    await assert.rejects(host.configureProvider({ kind: 'openai_compatible', providerId: 'test', baseURL: 'https://example.test/v1',
      model: 'broken', tools: 'supported', usage: 'unknown', apiKey: 'test-only-key', persistence: 'system' }), /RUNTIME_CONSTRUCTION_FAILED/);
    assert.equal(host.bridge, bridge);
    assert.equal(existsSync(path), false);
    assert.equal(backend.values.size, 0);
    assert.equal((await host.providerStatus()).configured, false);
  } finally { host.close(); rmSync(root, { recursive: true, force: true }); }
});

test('bridge construction failure also leaves the provider catalog and credential unchanged', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wa-provider-bridge-failure-'));
  const path = join(root, 'provider.json');
  const backend = new MemoryCredentials();
  let candidate = false;
  const originalList = WritingApplicationService.prototype.listProjects;
  t.mock.method(WritingApplicationService.prototype, 'listProjects', function (this: WritingApplicationService) {
    if (candidate) { candidate = false; throw new Error('BRIDGE_CONSTRUCTION_FAILED'); }
    return originalList.call(this);
  });
  const host = new DesktopApplicationHost({ workspacePath: root, providerProfilePath: path,
    credentials: new CredentialBroker({ systemBackend: backend, environment: {} }), providerFactory: config => {
      candidate = config.model === 'broken';
      return new UnsupportedProbeProvider();
    } });
  try {
    const input = { kind: 'openai_compatible' as const, providerId: 'test', baseURL: 'https://example.test/v1',
      model: 'working', models: ['working', 'broken'], tools: 'supported' as const, usage: 'unknown' as const,
      apiKey: 'test-only-key', persistence: 'system' as const };
    await host.configureProvider(input);
    const before = readFileSync(path, 'utf8');
    const bridge = host.bridge;
    const keys = [...backend.values.entries()];
    await assert.rejects(host.configureProvider({ ...input, model: 'broken' }), /BRIDGE_CONSTRUCTION_FAILED/);
    assert.equal(readFileSync(path, 'utf8'), before);
    assert.deepEqual([...backend.values.entries()], keys);
    assert.equal(host.bridge, bridge);
  } finally { host.close(); rmSync(root, { recursive: true, force: true }); }
});

test('catalog commit failure never installs the candidate or consumes pending work', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wa-provider-commit-failure-'));
  const path = join(root, 'provider.json');
  const backend = new MemoryCredentials();
  const host = new DesktopApplicationHost({ workspacePath: root, providerProfilePath: path,
    credentials: new CredentialBroker({ systemBackend: backend, environment: {} }), providerFactory: () => new UnsupportedProbeProvider() });
  const storage = openWorkspaceStorage({ workspacePath: root });
  try {
    const input = { kind: 'openai_compatible' as const, providerId: 'test', baseURL: 'https://example.test/v1',
      model: 'working', tools: 'supported' as const, usage: 'unknown' as const, apiKey: 'test-only-key', persistence: 'system' as const };
    await host.configureProvider(input);
    storage.createProject({ projectId: 'p', operationId: 'p', name: '待交接', mode: 'quick', actor: { kind: 'user', id: 'u' } });
    storage.createSession({ projectId: 'p', sessionId: 's', purpose: 'writing-pack:author-conversation' });
    storage.startRun({ projectId: 'p', sessionId: 's', runId: 'approved', planVersion: 'test', purpose: 'writing-pack:author-conversation' });
    assert.equal(storage.commitArtifactVersion({ projectId: 'p', operationId: 'decision', expectedProjectRevision: storage.inspectProject('p')!.revision,
      kind: 'report', logicalKey: 'author-turn:approved', baseVersionId: null, reason: 'author-conversation',
      content: JSON.stringify({ requestedAction: 'full_writing', task: '继续', bodyVersionId: null, intentReceiptId: null }),
      actor: { kind: 'agent', id: 'director', runId: 'approved' } }).ok, true);
    storage.finishRun({ projectId: 'p', runId: 'approved', operationId: 'finished', status: 'completed', stopReason: null });
    const before = readFileSync(path, 'utf8');
    const bridge = host.bridge;
    const keys = [...backend.values.entries()];
    const events = storage.listEvents('p').length;
    // The persisted catalog rejects >100 models after runtime preparation.
    await assert.rejects(host.configureProvider({ ...input, models: Array.from({ length: 101 }, (_, n) => `model-${n}`) }));
    assert.equal(host.bridge, bridge);
    assert.equal(readFileSync(path, 'utf8'), before);
    assert.deepEqual([...backend.values.entries()], keys);
    assert.equal(storage.listEvents('p').length, events, 'an uncommitted candidate must not consume or fail the pending handoff');
  } finally { storage.close(); host.close(); rmSync(root, { recursive: true, force: true }); }
});

test('desktop URL reader survives provider replacement and imports a first-turn article without a brief', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wa-desktop-web-'));
  const url = 'https://93.184.216.34/article';
  const article = '公众号文章正文，作为第三方参考素材保存。';
  let fetches = 0;
  class ReaderProvider extends ModelProviderBase {
    constructor(id: string) { super(id, 'test', { protocol: 'mock', streaming: 'supported', tools: 'supported', usage: 'unknown' }); }
    protected async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      const result = request.messages.find(message => message.role === 'tool');
      if (result) assert.ok(result.content.includes(article), 'desktop must inject its reader into every new service');
      yield { type: 'tool_call_delta', index: 0, id: request.requestId,
        name: result ? 'respond_writing_intake' : 'read_author_web',
        argumentsDelta: JSON.stringify(result
          ? { reply: '已读取正文，先聊聊你的想法。', summary: '已读取参考文章', questions: [] }
          : { url }) };
      yield { type: 'completed', finishReason: 'tool_calls' };
    }
  }
  const host = new DesktopApplicationHost({ workspacePath: root, providerProfilePath: join(root, 'provider.json'),
    credentials: new CredentialBroker({ environment: {} }), providerFactory: config => new ReaderProvider(config.providerId),
    authorWebFetcher: { async fetchText() {
      fetches++;
      return { finalUrl: url, redirectCount: 0, contentType: 'text/html', bodyHash: 'test', content: {
        text: article, totalChars: article.length, truncated: false, activeContentRemoved: true,
        trustLabel: 'external_untrusted', instructionAuthority: 'none' } };
    } } });
  try {
    const config = await host.configureProvider({ kind: 'openai_compatible', providerId: 'reader-provider', baseURL: 'https://example.test/v1',
      model: 'first', models: ['first', 'second'], tools: 'supported', usage: 'unknown', apiKey: 'test', persistence: 'session' });
    const target = { profileId: config.activeProfileId!, model: 'second' };
    const profilePath = join(root, 'provider.json');
    markDesktopProviderVerified(profilePath, target.profileId, { ...loadDesktopProviderProfile(profilePath)!, model: target.model });
    await host.configureModelGroups({ planning: target, writing: target, review: target });
    await host.bridge.startConversation(`参考这篇公众号文章：${url}`);
    const deadline = Date.now() + 20_000;
    while (host.bridge.getSnapshot().connection !== 'ready') {
      if (Date.now() > deadline) throw new Error('intake did not finish');
      await new Promise(resolve => setTimeout(resolve, 10));
      await host.bridge.refresh();
    }
    assert.equal(fetches, 1);
    const audit = openWorkspaceStorage({ workspacePath: root, readOnly: true });
    try {
      const projectId = host.bridge.getSnapshot().selectedProjectId;
      assert.equal(audit.inspectProject(projectId)!.currentBriefVersionId, null);
      assert.equal(audit.listMaterials(projectId).find(material => material.sourceKind === 'web_snapshot')?.content, article);
    } finally { audit.close(); }
  } finally { host.close(); rmSync(root, { recursive: true, force: true }); }
});

test("project deletion only guards executing runs in the target project, not waiting confirmations elsewhere", async () => {
  const root = mkdtempSync(join(tmpdir(), "wa-delete-checkpoint-"));
  const storage = openWorkspaceStorage({ workspacePath: root });
  for (const id of ["waiting", "other", "executing"]) {
    assert.equal(storage.createProject({ operationId: `create-${id}`, projectId: id, name: id,
      mode: "deep", actor: { kind: "user", id: "test" } }).ok, true);
    storage.createSession({ projectId: id, sessionId: `s-${id}`, purpose: "draft" });
    if (id !== "executing") {
      storage.startRun({ projectId: id, sessionId: `s-${id}`, runId: `r-${id}`, planVersion: "test" });
      storage.pauseRun({ projectId: id, runId: `r-${id}`, operationId: `pause-${id}`,
        reason: "CO_CREATION_CHECKPOINT", payload: { stage: "review_editor" } });
    }
  }
  storage.close();
  const host = new DesktopApplicationHost({ workspacePath: root, providerProfilePath: join(root, "absent.json") });
  try {
    // Start after host startup recovery, which correctly pauses orphaned runs.
    const executing = openWorkspaceStorage({ workspacePath: root });
    executing.startRun({ projectId: "executing", sessionId: "s-executing", runId: "r-executing", planVersion: "test" });
    executing.close();
    await assert.rejects(host.deleteProject("waiting", "wrong"), /PROJECT_DELETE_CONFIRMATION_MISMATCH/);
    await assert.rejects(host.deleteProject("executing", "executing"), /PROJECT_DELETE_RUN_ACTIVE/);
    assert.deepEqual(await host.deleteProject("waiting", "waiting"), { projectId: "waiting", deleted: true });
    assert.deepEqual(host.bridge.getSnapshot().projects.map(p => p.id).sort(), ["executing", "other"]);
    const audit = openWorkspaceStorage({ workspacePath: root, readOnly: true });
    try {
      assert.equal(audit.getRun("r-waiting"), null);
      assert.equal(audit.getRun("r-other")?.status, "waiting_user");
      assert.equal(audit.getRun("r-executing")?.status, "running");
    } finally { audit.close(); }
  } finally { host.close(); rmSync(root, { recursive: true, force: true }); }
});

class MemoryCredentials implements SystemCredentialBackend {
  readonly values = new Map<string, string>();
  async isAvailable(): Promise<boolean> { return true; }
  async read(id: string): Promise<string | null> { return this.values.get(id) ?? null; }
  async write(id: string, secret: string): Promise<void> { this.values.set(id, secret); }
  async delete(id: string): Promise<void> { this.values.delete(id); }
}

test('settings summary does not inspect any credentials; editing inspects only that provider', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wa-provider-lazy-'));
  const reads: string[] = [];
  let probes = 0;
  const backend = new MemoryCredentials();
  backend.isAvailable = async () => { probes++; return true; };
  backend.read = async id => { reads.push(id); return 'test-only-secret'; };
  const path = join(root, 'provider.json');
  writeFileSync(path, JSON.stringify({ schemaVersion: 3, activeProfileId: 'p1', profiles: ['p1', 'p2'].map(id => ({
    id, displayName: id, models: ['model'], config: { schemaVersion: 2, kind: 'openai_compatible', providerId: id,
      baseURL: 'https://example.test/v1', model: 'model', tools: 'supported', usage: 'unknown', credentialRef: `managed:${id}` },
  })) }));
  const host = new DesktopApplicationHost({ workspacePath: root, providerProfilePath: path,
    credentials: new CredentialBroker({ systemBackend: backend, environment: {} }) });
  try {
    const summary = await host.providerStatus('summary');
    assert.equal(summary.profiles?.length, 2);
    assert.equal(probes, 0, 'listing must not spawn credential probes');
    assert.deepEqual(reads, []);
    assert.ok(summary.profiles?.every(profile => profile.credentialChecked === false));
    const detail = await host.providerDetails('p2');
    assert.equal(detail.configured, true);
    assert.equal(detail.credentialChecked, true);
    assert.deepEqual(reads, ['p2']);
    assert.equal(JSON.stringify({ summary, detail }).includes('test-only-secret'), false);
  } finally { host.close(); rmSync(root, { recursive: true, force: true }); }
});

test("model changes keep a waiting project's session and publish a newer renderer snapshot", async () => {
  const root = mkdtempSync(join(tmpdir(), "wa-provider-waiting-"));
  const storage = openWorkspaceStorage({ workspacePath: root });
  storage.createProject({ operationId: "p", projectId: "p", name: "旧项目", mode: "deep", actor: { kind: "user", id: "test" } });
  storage.createSession({ projectId: "p", sessionId: "s-old", purpose: "draft" });
  storage.createSession({ projectId: "p", sessionId: "s-new", purpose: "draft" });
  storage.startRun({ projectId: "p", sessionId: "s-old", runId: "r", planVersion: "test" });
  storage.pauseRun({ projectId: "p", runId: "r", operationId: "wait", reason: "CO_CREATION_CHECKPOINT", payload: { stage: "outline" } });
  storage.close();
  const host = new DesktopApplicationHost({ workspacePath: root, providerProfilePath: join(root, "provider.json"),
    credentials: new CredentialBroker({ environment: {} }) });
  const renderer = new DesktopClientBridge({ invoke: request => dispatchDesktopRpc(host.bridge, request), subscribe: listener => host.subscribe(listener) });
  const unsubscribe = renderer.subscribe(() => undefined);
  try {
    await renderer.handshake();
    await renderer.selectProject("p");
    await renderer.selectSession("p", "s-old");
    await renderer.refresh();
    const before = host.bridge.getSnapshot();
    await host.configureProvider({ kind: "openai_compatible", providerId: "new-provider", baseURL: "https://api.example.test/v1",
      model: "new-model", tools: "supported", usage: "unknown", apiKey: "test-only-key", persistence: "session" });
    const after = host.bridge.getSnapshot();
    assert.equal(after.selectedProjectId, "p");
    assert.equal(after.selectedSessionId, "s-old");
    assert.ok(after.generation > before.generation);
    assert.equal(after.settings.providerLabel, "请为三档选择模型");
    assert.equal(renderer.getSnapshot().settings.providerLabel, after.settings.providerLabel);
    assert.equal(renderer.getSnapshot().selectedSessionId, "s-old");
    const audit = openWorkspaceStorage({ workspacePath: root, readOnly: true });
    try { assert.equal(audit.getRun("r")?.status, "waiting_user"); } finally { audit.close(); }
  } finally { unsubscribe(); renderer.dispose(); host.close(); rmSync(root, { recursive: true, force: true }); }
});

test('an existing writing run resumes using the newly selected model without losing its session', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wa-resume-model-'));
  const requests: { model: string; provider: string }[] = [];
  class AskProvider extends ModelProviderBase {
    constructor(id: string) { super(id, 'test', { protocol: 'mock', streaming: 'supported', tools: 'supported', usage: 'unknown' }); }
    protected async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      requests.push({ model: request.model, provider: this.id });
      yield { type: 'tool_call_delta', index: 0, id: `ask-${request.requestId}`, name: 'assess_writing_readiness',
        argumentsDelta: JSON.stringify({ status: 'needs_input', reason: '请补充你的看法。', questions: ['你最想表达什么？'] }) };
      yield { type: 'completed', finishReason: 'tool_calls' };
    }
  }
  const host = new DesktopApplicationHost({ workspacePath: root, providerProfilePath: join(root, 'provider.json'),
    credentials: new CredentialBroker({ environment: {} }), providerFactory: config => new AskProvider(config.providerId) });
  const input = { kind: 'openai_compatible' as const, providerId: 'first-provider', baseURL: 'https://example.test/v1',
    model: 'first-model', models: ['first-model', 'second-model'], tools: 'supported' as const, usage: 'unknown' as const, apiKey: 'test', persistence: 'session' as const };
  const wait = async () => {
    for (let i = 0; i < 200; i++) {
      await host.bridge.refresh();
      if (host.bridge.getSnapshot().recoverableRuns.some(run => run.status === 'waiting_user')) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error(`checkpoint timeout: ${JSON.stringify(host.bridge.getSnapshot().runRecords)}`);
  };
  try {
    const config = await host.configureProvider(input);
    const profilePath = join(root, 'provider.json');
    const first = { profileId: config.activeProfileId!, model: 'first-model' };
    const second = { ...first, model: 'second-model' };
    const storedConfig = loadDesktopProviderProfile(profilePath)!;
    markDesktopProviderVerified(profilePath, first.profileId, storedConfig);
    markDesktopProviderVerified(profilePath, second.profileId, { ...storedConfig, model: second.model });
    await host.configureModelGroups({ planning: first, writing: first, review: first });
    const project = await host.bridge.createProject({ name: '已有项目', mode: 'quick', topic: '个人感想', genre: 'narrative_observation',
      audience: '自己', targetCharacters: 800, constraints: ['不虚构'], interactionMode: 'co_creation', authorVoice: null,
      styleReference: null, styleDecision: 'unspecified', directionDecision: 'user_confirmed', platform: null, publicationGoal: 'not_applicable',
      materials: [{ name: '想法', content: '想记录最近的个人感想。', role: 'source_verified', sourceKind: 'pasted_text', sourceReference: null }] });
    await host.bridge.confirmBrief();
    const run = await host.bridge.sendMessage('开始');
    await wait();
    const before = host.bridge.getSnapshot();
    const count = requests.length;
    assert.ok(count > 0);
    await host.configureModelGroups({ planning: first, writing: second, review: null });
    await assert.rejects(host.bridge.resumeRun(run.runId, 'resume', { feedback: '补充一点。' }), /MODEL_CONFIGURATION_REQUIRED/u);
    assert.equal(requests.length, count);
    assert.ok(host.bridge.getSnapshot().recoverableRuns.some(candidate => candidate.runId === run.runId && candidate.status === 'waiting_user'));
    await host.configureModelGroups({ planning: first, writing: second, review: first });
    const resumed = await host.bridge.sendMessage('我最想表达的是放慢脚步后看到的新变化。');
    assert.equal(resumed.runId, run.runId);
    await wait();
    assert.ok(requests.length > count);
    assert.ok(requests.slice(count).every(request => request.model === 'second-model'));
    assert.equal(host.bridge.getSnapshot().selectedProjectId, project.projectId);
    assert.equal(host.bridge.getSnapshot().selectedSessionId, before.selectedSessionId);
  } finally { host.close(); rmSync(root, { recursive: true, force: true }); }
});

test('executing runs still prevent changing providers or models', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wa-provider-active-'));
  const host = new DesktopApplicationHost({ workspacePath: root, providerProfilePath: join(root, 'provider.json'),
    credentials: new CredentialBroker({ environment: {} }) });
  const input = { kind: 'openai_compatible' as const, providerId: 'test', baseURL: 'https://example.test/v1',
    model: 'old', tools: 'supported' as const, usage: 'unknown' as const, apiKey: 'test', persistence: 'session' as const };
  try {
    const status = await host.configureProvider(input);
    const storage = openWorkspaceStorage({ workspacePath: root });
    storage.createProject({ operationId: 'p', projectId: 'p', name: '执行中', mode: 'quick', actor: { kind: 'user', id: 'test' } });
    storage.createSession({ projectId: 'p', sessionId: 's', purpose: 'draft' });
    storage.startRun({ projectId: 'p', sessionId: 's', runId: 'r', planVersion: 'test' });
    storage.close();
    await assert.rejects(host.configureProvider({ ...input, model: 'new' }), /ACTIVE_RUNS_PRESENT/);
    await assert.rejects(host.selectProvider(status.activeProfileId!, 'old'), /ACTIVE_RUNS_PRESENT/);
    assert.equal((await host.providerStatus()).model, 'old');
  } finally { host.close(); rmSync(root, { recursive: true, force: true }); }
});

test('model catalog is host-only, read-only and never sends a stored key to a changed endpoint', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wa-provider-models-'));
  const path = join(root, 'provider.json');
  const host = new DesktopApplicationHost({ workspacePath: root, providerProfilePath: path,
    credentials: new CredentialBroker({ environment: {} }) });
  const input = { kind: 'openai_compatible' as const, providerId: 'test', baseURL: 'https://example.test/v1',
    model: 'old', tools: 'supported' as const, usage: 'unknown' as const, apiKey: 'catalog-test-key', persistence: 'session' as const };
  let calls = 0;
  let fail = false;
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    calls++;
    assert.equal(url, 'https://example.test/v1/models');
    assert.equal(options.redirect, 'error');
    assert.equal(new Headers(options.headers).get('authorization'), 'Bearer catalog-test-key');
    if (fail) throw new Error('private-internal-error');
    return new Response(JSON.stringify({ data: [{ id: 'new' }, { id: 'old' }, { id: 'new' }, { nope: true }] }));
  });
  try {
    const status = await host.configureProvider(input);
    const before = readFileSync(path, 'utf8');
    const query = { ...input, profileId: status.activeProfileId!, apiKey: '' };
    assert.deepEqual(await host.listProviderModels(query), ['new', 'old']);
    assert.equal(readFileSync(path, 'utf8'), before);
    await assert.rejects(host.listProviderModels({ ...query, baseURL: 'https://another.example.test/v1' }),
      error => (error as { code?: string }).code === 'PROVIDER_API_KEY_REQUIRED');
    assert.equal(calls, 1);
    fail = true;
    await assert.rejects(host.listProviderModels(query), /^Error: PROVIDER_CATALOG_UNAVAILABLE$/);
    assert.equal(readFileSync(path, 'utf8'), before);
  } finally { host.close(); rmSync(root, { recursive: true, force: true }); }
});

class UnsupportedProbeProvider extends ModelProviderBase {
  streamCalls = 0;

  constructor() {
    super("example-provider", "probe-test-v1", {
      protocol: "mock",
      streaming: "supported",
      tools: "supported",
      usage: "unknown",
    });
  }

  protected async *providerStream(): AsyncIterable<ProviderStreamEvent> {
    this.streamCalls += 1;
    yield {
      type: "error",
      error: {
        code: "MODEL_UNSUPPORTED",
        message: "模型标识不存在或当前账户不可用",
        retryable: false,
      },
    };
  }
}

test("desktop application host switches from unconfigured to a securely managed provider", async () => {
  const root = mkdtempSync(join(tmpdir(), "wa-desktop-host-"));
  const workspacePath = join(root, "workspace");
  const profilePath = join(root, "provider.json");
  const secret = "sk-host-not-real";
  const credentials = new CredentialBroker({
    systemBackend: new MemoryCredentials(),
    environment: {},
  });
  const host = new DesktopApplicationHost({
    workspacePath,
    providerProfilePath: profilePath,
    credentials,
    applicationVersion: "1.0.0-rc.6",
  });
  try {
    const initial = await host.bridge.handshake();
    assert.equal(initial.mock, false);
    assert.equal(initial.clientBuild, "writing-agent-desktop@1.0.0-rc.6");
    assert.match(host.bridge.getSnapshot().settings.providerLabel, /为三档选择模型/u);
    assert.equal((await host.providerStatus()).configured, false);

    const status = await host.configureProvider({
      kind: "openai_compatible",
      providerId: "example-provider",
      baseURL: "https://api.example.test/v1",
      model: "example-model",
      tools: "supported",
      usage: "reported",
      apiKey: secret,
      persistence: "system",
    });
    assert.equal(status.configured, true);
    assert.equal(status.providerId, "example-provider");
    assert.equal(status.model, "example-model");
    assert.equal(status.credentialPersistence, "system");
    assert.equal(JSON.stringify(status).includes(secret), false);
    assert.equal(readFileSync(profilePath, "utf8").includes(secret), false);
    assert.equal(host.bridge.getSnapshot().settings.credentialReference, null);
    assert.deepEqual(status.modelGroups, { planning: null, writing: null, review: null });

    const project = await host.bridge.createProject({
      name: "桌面项目",
      mode: "quick",
      topic: "桌面写作",
      genre: "explanatory_analysis",
      audience: "团队",
      targetCharacters: 800,
      constraints: ["不得虚构数据"],
      interactionMode: "autonomous",
      authorVoice: null,
      styleReference: null,
      styleDecision: "unspecified",
      directionDecision: "tentative",
      platform: null,
      publicationGoal: "not_applicable",
      materials: [{
        name: "输入材料",
        content: "这是用于桌面首启测试的材料。",
        role: "source_verified",
        sourceKind: "pasted_text",
        sourceReference: null,
      }],
    });
    assert.equal(host.bridge.getSnapshot().selectedProjectId, project.projectId);
  } finally {
    host.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("desktop application host exposes a safe model connection validation result", async () => {
  const root = mkdtempSync(join(tmpdir(), "wa-desktop-probe-"));
  const provider = new UnsupportedProbeProvider();
  const credentials = new CredentialBroker({
    systemBackend: new MemoryCredentials(),
    environment: {},
  });
  const host = new DesktopApplicationHost({
    workspacePath: join(root, "workspace"),
    providerProfilePath: join(root, "provider.json"),
    credentials,
    providerFactory: () => provider,
  });
  try {
    await host.configureProvider({
      kind: "openai_compatible",
      providerId: "example-provider",
      baseURL: "https://api.example.test/v1",
      model: "missing-model",
      tools: "supported",
      usage: "unknown",
      apiKey: "sk-probe-not-real",
      persistence: "system",
    });

    const result = await host.testProviderConnection();
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.stage, "model");
    assert.equal(result.errorCode, "MODEL_UNSUPPORTED");
    assert.equal(result.retryable, false);
    assert.equal(JSON.stringify(result).includes("sk-probe-not-real"), false);
    assert.equal(provider.streamCalls, 1);
  } finally {
    host.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('a late successful connection probe cannot verify the replacement model', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wa-probe-race-'));
  let release!: () => void, dispatched = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  class ProbeProvider extends ModelProviderBase {
    constructor() { super('probe-race', '1', { protocol: 'mock', streaming: 'supported', tools: 'supported', usage: 'unknown' }); }
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      dispatched = true; await gate;
      yield { type: 'tool_call_delta', index: 0, id: request.requestId, name: 'writing_agent_capability_probe', argumentsDelta: '{"value":"ok"}' };
      yield { type: 'completed', finishReason: 'tool_calls' };
    }
  }
  const host = new DesktopApplicationHost({ workspacePath: join(root, 'workspace'), providerProfilePath: join(root, 'provider.json'),
    credentials: new CredentialBroker({ environment: {} }), providerFactory: () => new ProbeProvider() });
  try {
    const configured = await host.configureProvider({ kind: 'openai_compatible', providerId: 'probe-race', baseURL: 'https://example.test/v1',
      model: 'first', models: ['first', 'second'], tools: 'supported', usage: 'unknown', apiKey: 'test', persistence: 'session' });
    const pending = host.testProviderConnection();
    while (!dispatched) await new Promise(resolve => setTimeout(resolve, 1));
    await host.selectProvider(configured.activeProfileId!, 'second'); release();
    assert.equal((await pending).ok, true);
    const status = await host.providerStatus();
    assert.equal(status.model, 'second');
    assert.equal(status.connectionTest, null);
    assert.ok(status.profiles);
    assert.equal(status.profiles.find(p => p.profileId === configured.activeProfileId)?.verifiedAt, null);
  } finally { release(); host.close(); rmSync(root, { recursive: true, force: true }); }
});

test('failure analysis uses only the explicit verified model and scoped, content-free trace metadata', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wa-failure-analysis-'));
  const path = join(root, 'provider.json');
  const workspacePath = join(root, 'workspace');
  const { target, completedStepId } = seedFailureAnalysisWorkspace(workspacePath);
  const requests: ModelRequest[] = [];
  let malformed = true;
  class AnalysisProvider extends ModelProviderBase {
    constructor() { super('analysis-mock', 'test', { protocol: 'mock', streaming: 'supported', tools: 'supported', usage: 'unknown' }); }
    protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
      requests.push(request);
      yield { type: 'text_delta', delta: malformed ? 'not-json' : '```json\n' + JSON.stringify({
        problem: '读取公开来源时停下了。',
        finding: '来源没有匹配的检索记录，网页请求还没发出去。',
        nextStep: '在运行记录里找到匹配的来源，再回到对话重试。',
      }) + '\n```' };
      yield { type: 'completed', finishReason: 'stop' };
    }
  }
  const provider = new AnalysisProvider();
  const credentials = new CredentialBroker({ systemBackend: new MemoryCredentials(), environment: {} });
  const createHost = () => new DesktopApplicationHost({ workspacePath, providerProfilePath: path, credentials, providerFactory: () => provider });
  let host = createHost();
  try {
    const configured = await host.configureProvider({ kind: 'openai_compatible', providerId: 'test', baseURL: 'https://example.test/v1',
      model: 'analysis', models: ['analysis', 'unverified'], tools: 'supported', usage: 'unknown', apiKey: 'test-only-key', persistence: 'system' });
    const selection = { profileId: configured.activeProfileId!, model: 'analysis' };
    markDesktopProviderVerified(path, selection.profileId);
    await host.bridge.selectSession(target.projectId, target.sessionId);
    await assert.rejects(host.analyzeRunFailure(target), /FAILURE_ANALYSIS_MODEL_REQUIRED/);
    await assert.rejects(host.configureFailureAnalysisModel({ ...selection, model: 'unverified' }), /FAILURE_ANALYSIS_MODEL_UNAVAILABLE/);
    const status = await host.configureFailureAnalysisModel(selection);
    assert.deepEqual(status.choices.map(choice => choice.selection), [selection]);
    assert.deepEqual((await host.providerStatus()).modelGroups, configured.modelGroups);
    host.close();
    host = createHost();
    assert.deepEqual((await host.failureAnalysisStatus()).selection, selection);
    await host.bridge.selectSession(target.projectId, target.sessionId);
    await assert.rejects(host.analyzeRunFailure({ ...target, projectId: 'other' }), /TRACE_SCOPE_MISMATCH/);
    await assert.rejects(host.analyzeRunFailure({ ...target, stepId: completedStepId }), /FAILURE_ANALYSIS_NO_FAILURE/);
    assert.equal(requests.length, 0);
    const before = host.bridge.getSnapshot().runRecords;
    await assert.rejects(host.analyzeRunFailure(target), /FAILURE_ANALYSIS_RESPONSE_INVALID/);
    malformed = false;
    assert.match((await host.analyzeRunFailure(target)).finding, /网页请求还没发出去/);
    assert.deepEqual(host.bridge.getSnapshot().runRecords, before);
    assert.equal(requests.length, 2);
    for (const request of requests) {
      assert.equal(request.model, 'analysis');
      assert.equal(request.tools, undefined);
      const context = JSON.parse(request.messages.at(-1)!.content);
      assert.equal(context.failure.errorCode, 'FACT_SOURCE_NOT_IN_LEDGER');
      assert.equal(context.nearbySteps.length, 1);
      assert.doesNotMatch(JSON.stringify(request.messages), /fixture-private|example-local|test-only-key|https?:\/\//u);
    }
  } finally { host.close(); rmSync(root, { recursive: true, force: true }); }
});

test("desktop application host backs up the workspace and deletes only the exactly confirmed project", async () => {
  const root = mkdtempSync(join(tmpdir(), "wa-desktop-user-data-"));
  const host = new DesktopApplicationHost({
    workspacePath: join(root, "workspace"),
    providerProfilePath: join(root, "provider.json"),
  });
  const projectInput = (name: string) => ({
    name,
    mode: "quick" as const,
    topic: `${name}主题`,
    genre: "explanatory_analysis" as const,
    audience: "团队",
    targetCharacters: 800,
    constraints: ["不得虚构"],
    interactionMode: "autonomous" as const,
    authorVoice: null,
    styleReference: null,
    styleDecision: "unspecified" as const,
    directionDecision: "tentative" as const,
    platform: null,
    publicationGoal: "not_applicable" as const,
    materials: [{
      name: "材料",
      content: "本地材料",
      role: "source_verified" as const,
      sourceKind: "pasted_text" as const,
      sourceReference: null,
    }],
  });
  try {
    const first = await host.bridge.createProject(projectInput("待删除项目"));
    const second = await host.bridge.createProject(projectInput("保留项目"));
    const backupPath = join(root, "workspace-backup.sqlite3");
    const backup = await host.writeWorkspaceBackup(backupPath);
    assert.equal(backup.fileName, "workspace-backup.sqlite3");
    assert.equal(backup.byteLength > 0, true);
    assert.equal(existsSync(backupPath), true);

    await assert.rejects(
      host.deleteProject(first.projectId, "错误名称"),
      /PROJECT_DELETE_CONFIRMATION_MISMATCH/u,
    );
    const deleted = await host.deleteProject(first.projectId, "待删除项目");
    assert.deepEqual(deleted, { projectId: first.projectId, deleted: true });
    assert.equal(host.bridge.getSnapshot().projects.some(project => project.id === first.projectId), false);
    assert.equal(host.bridge.getSnapshot().projects.some(project => project.id === second.projectId), true);
  } finally {
    host.close();
    rmSync(root, { recursive: true, force: true });
  }
});


test('HTTP gateway lists models and verifies tools through the saved desktop transport after reload', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wa-http-gateway-'));
  const path = join(root, 'provider.json');
  const credentials = new CredentialBroker({ environment: {} });
  const requests: { path: string; key: string | undefined; model?: unknown }[] = [];
  const server = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
      requests.push({ path: request.url!, key: request.headers.authorization, model: body.model });
      if (request.url === '/v1/models') {
        response.setHeader('Content-Type', 'application/json');
        response.end(JSON.stringify({ data: [{ id: 'group/writing' }, { id: 'provider/test' }] }));
        return;
      }
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.write(`data: ${JSON.stringify({ id: 'probe', choices: [{ index: 0, delta: { role: 'assistant',
        tool_calls: [{ index: 0, id: 'probe-call', type: 'function', function: {
          name: 'writing_agent_capability_probe', arguments: '{"value":"ok"}',
        } }] }, finish_reason: null }] })}\n\n`);
      response.write(`data: ${JSON.stringify({ id: 'probe', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
      response.end('data: [DONE]\n\n');
    })().catch(() => { response.statusCode = 500; response.end(); });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseURL = `http://127.0.0.1:${address.port}/v1`;
  let host = new DesktopApplicationHost({ workspacePath: root, providerProfilePath: path, credentials });
  try {
    const input = { kind: 'openai_compatible' as const, providerId: 'magpie', baseURL,
      model: 'group/writing', tools: 'supported' as const, usage: 'unknown' as const, apiKey: 'magpie', persistence: 'session' as const };
    const status = await host.configureProvider(input);
    assert.deepEqual(await host.listProviderModels({ ...input, profileId: status.activeProfileId!, apiKey: '' }), ['group/writing', 'provider/test']);
    host.close();
    host = new DesktopApplicationHost({ workspacePath: root, providerProfilePath: path, credentials });
    const result = await host.testProviderConnection();
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(requests.length, 2);
    assert.deepEqual(requests.map(r => r.path), ['/v1/models', '/v1/chat/completions']);
    assert.ok(requests.every(r => r.key === 'Bearer magpie'));
    assert.equal(requests[1]!.model, 'group/writing');
    assert.equal(loadDesktopProviderProfile(path)!.allowInsecureHttp, true);
  } finally {
    host.close(); server.close(); server.closeAllConnections(); await once(server, 'close');
    rmSync(root, { recursive: true, force: true });
  }
});

test('Magpie DeepSeek verification uses compatible wire parameters and revokes only the failed model', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wa-magpie-deepseek-'));
  const path = join(root, 'provider.json');
  const credentials = new CredentialBroker({ environment: {} });
  const models = ['deepseek/deepseek-flash', 'bailian-token-plan/deepseek-v4.1-flash-1017'];
  const bodies: Record<string, unknown>[] = [];
  let truncate = false;
  const server = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString());
      bodies.push(body);
      if (body.reasoning_effort !== 'none') {
        response.writeHead(400, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ error: { message: 'DeepSeek: Thinking mode does not support this tool_choice' } }));
        return;
      }
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.write(`data: ${JSON.stringify({ id: 'probe', choices: [{ index: 0, delta: { role: 'assistant',
        tool_calls: [{ index: 0, id: 'probe-call', type: 'function', function: {
          name: 'writing_agent_capability_probe', arguments: '{"value":"ok"}',
        } }] }, finish_reason: null }] })}\n\n`);
      response.write(`data: ${JSON.stringify({ id: 'probe', choices: [{ index: 0, delta: {}, finish_reason: truncate ? 'length' : 'tool_calls' }] })}\n\n`);
      response.end('data: [DONE]\n\n');
    })().catch(() => { response.destroy(); });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  let host = new DesktopApplicationHost({ workspacePath: root, providerProfilePath: path, credentials });
  try {
    const saved = await host.configureProvider({ kind: 'openai_compatible', providerId: 'magpie',
      baseURL: `http://127.0.0.1:${address.port}/v1`, model: models[0]!, models,
      tools: 'supported', usage: 'unknown', apiKey: 'local-test-key', persistence: 'session' });
    const profileId = saved.activeProfileId!;
    host.close();
    host = new DesktopApplicationHost({ workspacePath: root, providerProfilePath: path, credentials });
    for (const model of models) {
      const result = await host.testProviderConnection({ profileId, model });
      assert.equal(result.ok, true, JSON.stringify(result));
    }
    const good = (await host.providerStatus('summary')).profiles!.find(p => p.profileId === profileId)!;
    assert.ok(models.every(model => good.verifiedModels?.[model]));
    truncate = true;
    const failed = await host.testProviderConnection({ profileId, model: models[1]! });
    assert.equal(failed.ok, false, 'a parsed tool call followed by length is not verified');
    const status = await host.providerStatus('summary');
    const profile = status.profiles!.find(p => p.profileId === profileId)!;
    assert.ok(profile.verifiedModels?.[models[0]!]);
    assert.equal(profile.verifiedModels?.[models[1]!], undefined);
    assert.equal(status.model, models[0], 'testing another model does not change the default');
    assert.equal(bodies.length, 3, 'one request per click, no silent retries');
    assert.ok(bodies.every(body => body.max_tokens === 2048 && body.tool_choice === 'required'));
    host.close();
    host = new DesktopApplicationHost({ workspacePath: root, providerProfilePath: path, credentials });
    assert.equal((await host.providerStatus('summary')).profiles![0]!.verifiedModels?.[models[1]!], undefined);
  } finally {
    host.close(); server.close(); server.closeAllConnections(); await once(server, 'close');
    rmSync(root, { recursive: true, force: true });
  }
});
