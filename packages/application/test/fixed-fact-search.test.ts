import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { rmSync } from 'node:fs';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { ApplicationClientBridge } from '../../client-bridge/src/application-bridge.js';
import { createToolPermissionGrant } from '../../runtime/tools/src/index.js';
import { openWorkspaceStorage } from '../../storage/src/index.js';
import { createFactSearchTools, fixedFactSearchReceipts, independentQueryKey } from '../src/fact-search.js';
import { WritingApplicationService, type FactCheckRunHandle } from '../src/index.js';
import { copyFactReplay } from './helpers/fixed-fact-replay.js';
import { FactSearchReplayProvider, replaySearchConfiguration, successQuery, timeoutQuery } from './helpers/fixed-fact-search-worker.js';

const sampleURL = 'https://example.test/original';
const sampleExcerpt = '法官4月11日、12日两次下令提交九份意见原文。';
type TestStorage = ReturnType<typeof openWorkspaceStorage>;
type ReplayFixture = Awaited<ReturnType<typeof copyFactReplay>>;
const operation = (query: string) => independentQueryKey(query);
const resultResponse = () => Response.json({ results: [{ title: '原始命令', url: sampleURL, content: sampleExcerpt }] });

function input(fixture: ReplayFixture, storage = fixture.storage) {
  return { projectId: fixture.projectId, sessionId: fixture.sessionId,
    expectedProjectRevision: storage.inspectProject(fixture.projectId)!.revision, model: 'offline-search', parameters: {} };
}

async function waitFor(predicate: () => boolean, message: string) {
  const end = Date.now() + 10_000;
  while (!predicate()) {
    assert.ok(Date.now() < end, message);
    await delay(15);
  }
}

function assertCompleted(fixture: ReplayFixture, app: WritingApplicationService, runId: string, storage = fixture.storage) {
  assert.equal(storage.getRun(runId)?.status, 'completed');
  const events = storage.listRunEvents(runId);
  assert.equal(storage.listRuntimeOperations(runId).filter(operation => operation.state === 'dispatched').length, 0);
  assert.ok(events.every(event => event.payload.stopReason !== 'FACT_SEARCH_DECISION_REQUIRED'));
  const submissions = events.filter(event => event.type === 'tool.completed' && (event.payload.result as { toolName?: string })?.toolName === 'submit_fact_check');
  assert.equal(submissions.length, 1);
  const bridge = new ApplicationClientBridge({ service: app, workspaceId: 'offline-replay', initialProjectId: fixture.projectId,
    initialSessionId: fixture.sessionId, model: { model: 'offline-search', providerLabel: '离线替身', credentialReference: null, parameters: {} } });
  try {
    const reportIds = new Set(events.map(event => `${event.id}:fact-report`));
    const reports = bridge.getSnapshot().timelineBySession[fixture.sessionId]!.filter(item => reportIds.has(item.id));
    assert.deepEqual(reports.map(item => item.id), [`${submissions[0]!.id}:fact-report`]);
  } finally { bridge.dispose(); }
}

test('original-article replay dispatches two words concurrently and settles the timeout before a successful sibling', async () => {
  const fixture = await copyFactReplay();
  const provider = new FactSearchReplayProvider();
  const app = new WritingApplicationService({ storage: fixture.storage, provider, factSearchConfiguration: replaySearchConfiguration });
  const originalFetch = globalThis.fetch;
  const waiting = new Map<string, { resolve: (value: Response) => void; reject: (error: Error) => void }>();
  let inFlight = 0, peak = 0;
  globalThis.fetch = async (_url, init) => {
    const { query } = JSON.parse(String(init?.body));
    peak = Math.max(peak, ++inFlight);
    try { return await new Promise<Response>((resolve, reject) => waiting.set(query, { resolve, reject })); }
    finally { inFlight--; }
  };
  let active: FactCheckRunHandle | undefined;
  try {
    const handle = active = app.startFactCheck(input(fixture));
    await waitFor(() => waiting.size === 2, 'Both search HTTP requests must overlap before either receives a response');
    assert.equal(peak, 2);
    waiting.get(timeoutQuery)!.reject(new Error('SEARCH_REQUEST_TIMEOUT'));
    const receipts = () => fixedFactSearchReceipts(fixture.storage.listRunEvents(handle.runId));
    await waitFor(() => receipts().has(operation(timeoutQuery)), 'A finished timeout must settle while the sibling is still waiting');
    assert.equal(receipts().has(operation(successQuery)), false);
    assert.deepEqual(provider.phases, ['extract']);
    waiting.get(successQuery)!.resolve(resultResponse());
    assert.equal((await handle.result).ok, true);
    assert.deepEqual(provider.phases, ['extract', 'verify']);
    const [timeout, success] = [receipts().get(operation(timeoutQuery))!, receipts().get(operation(successQuery))!];
    assert.equal(timeout.reason, 'SEARCH_REQUEST_TIMEOUT');
    assert.equal(timeout.queryDispatched, true);
    assert.equal(timeout.quotaCharged, true);
    assert.equal(timeout.result?.recoveryRequired, undefined);
    assert.equal(success.state, 'completed');
    assert.deepEqual((success.result as { originals?: unknown[] }).originals, [
      { resultNumber: 1, title: '原始命令', url: sampleURL, excerpt: sampleExcerpt },
    ]);
    const events = fixture.storage.listRunEvents(handle.runId);
    const requests = events.filter(event => event.type === 'tool.requested' && event.payload.fixedFactSearch === true);
    assert.equal(requests.length, 2);
    assert.ok(requests.every(event => event.payload.actor === 'fact_check' && event.payload.origin === 'harness_workflow'));
    for (const receipt of [timeout, success]) {
      const completed = events.filter(event => event.operationId === receipt.operationId && event.type === 'tool.completed');
      assert.equal(completed.length, 1);
      assert.ok(requests.every(event => event.projectSeq < completed[0]!.projectSeq));
    }
    assert.match(fixture.storage.getFactCheckStatus(fixture.projectId).assessment!.payload.claims[0]!.evidenceSummary, /该词搜索未完成/);
    assertCompleted(fixture, app, handle.runId);
  } finally {
    if (active && fixture.storage.getRun(active.runId)?.status === 'running') active.cancel('offline-replay-timeout');
    for (const deferred of waiting.values()) deferred.reject(new Error('Test finished'));
    await active?.result.catch(() => undefined);
    globalThis.fetch = originalFetch;
    fixture.cleanup();
  }
});

for (const automatic of [true, false]) {
  test(`a single search quota is reserved before ${automatic ? 'automatic credential lookup' : 'manual approval'}`, async () => {
    const fixture = await copyFactReplay();
    const sends: string[] = [], approvals: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let started = false;
    const { authorizationMode, ...configuration } = replaySearchConfiguration({ searchLimit: 1,
      getTavilyKey: async () => { if (automatic) { started = true; await gate; } return 'replay-key'; },
      authorizeQuery: async ({ query }) => { approvals.push(query); started = true; await gate; return true; } });
    const app = new WritingApplicationService({ storage: fixture.storage, provider: new FactSearchReplayProvider(),
      factSearchConfiguration: () => automatic && authorizationMode ? { ...configuration, authorizationMode } : configuration });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (_url, init) => { sends.push(JSON.parse(String(init?.body)).query); return resultResponse(); };
    let active: FactCheckRunHandle | undefined;
    try {
      const handle = active = app.startFactCheck(input(fixture));
      await waitFor(() => started && fixedFactSearchReceipts(fixture.storage.listRunEvents(handle.runId)).has(operation(successQuery)),
        'The other word must receive its no-quota result while the first is held before sending');
      assert.deepEqual(sends, []);
      assert.deepEqual(approvals, automatic ? [] : [timeoutQuery]);
      release();
      assert.equal((await handle.result).ok, true);
      assert.deepEqual(sends, [timeoutQuery]);
      const events = fixture.storage.listRunEvents(handle.runId);
      assert.equal(events.filter(event => event.type === 'search.attempt_started').length, 1);
      const missed = fixedFactSearchReceipts(events).get(operation(successQuery))!;
      assert.equal(missed.reason, 'SEARCH_LIMIT_REACHED');
      assert.equal(missed.queryDispatched, false);
      assert.equal(missed.quotaCharged, false);
      assertCompleted(fixture, app, handle.runId);
    } finally {
      release();
      if (active && fixture.storage.getRun(active.runId)?.status === 'running') active.cancel('offline-replay-quota');
      await active?.result.catch(() => undefined);
      globalThis.fetch = originalFetch;
      fixture.cleanup();
    }
  });
}

test('a manual refusal prevents a sibling that is still waiting for credentials from sending', async () => {
  const fixture = await copyFactReplay();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const { authorizationMode: _automatic, ...configuration } = replaySearchConfiguration({
    getTavilyKey: async () => { await gate; return 'replay-key'; },
    authorizeQuery: async ({ query }) => query === timeoutQuery,
  });
  const app = new WritingApplicationService({ storage: fixture.storage, provider: new FactSearchReplayProvider(),
    factSearchConfiguration: () => configuration });
  const originalFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => { requests++; return resultResponse(); };
  let active: FactCheckRunHandle | undefined;
  try {
    const handle = active = app.startFactCheck(input(fixture));
    const receipts = () => fixedFactSearchReceipts(fixture.storage.listRunEvents(handle.runId));
    await waitFor(() => receipts().get(operation(successQuery))?.result?.authorization === 'denied', 'The second authorization must be denied');
    release();
    assert.equal((await handle.result).ok, true);
    assert.equal(requests, 0);
    assert.equal(receipts().get(operation(timeoutQuery))?.reason, 'SEARCH_NOT_AUTHORIZED');
    assert.equal(receipts().get(operation(timeoutQuery))?.quotaCharged, false);
    assertCompleted(fixture, app, handle.runId);
  } finally {
    release();
    if (active && fixture.storage.getRun(active.runId)?.status === 'running') active.cancel('offline-replay-denial');
    await active?.result.catch(() => undefined);
    globalThis.fetch = originalFetch;
    fixture.cleanup();
  }
});

test('tool allowance skips a word and leaves local judgment and final submission budget intact', async () => {
  const fixture = await copyFactReplay();
  const provider = new FactSearchReplayProvider(), sends: string[] = [];
  const app = new WritingApplicationService({ storage: fixture.storage, provider, factSearchConfiguration: replaySearchConfiguration });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => { sends.push(JSON.parse(String(init?.body)).query); return resultResponse(); };
  try {
    const result = await app.runFactCheck({ ...input(fixture), budget: { maxModelRequests: 4, maxToolCalls: 4, maxRetriesPerRequest: 0, maxMajorRevisions: 0 } });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(sends, [timeoutQuery]);
    assert.deepEqual(provider.phases, ['extract', 'verify']);
    const receipts = fixedFactSearchReceipts(fixture.storage.listRunEvents(result.runId));
    assert.equal(receipts.get(operation(timeoutQuery))?.state, 'completed');
    assert.equal(receipts.get(operation(successQuery))?.state, 'skipped');
    assert.equal(receipts.get(operation(successQuery))?.reason, 'TOOL_BUDGET_EXHAUSTED');
    assert.equal(receipts.get(operation(successQuery))?.quotaCharged, false);
    assertCompleted(fixture, app, result.runId);
  } finally { globalThis.fetch = originalFetch; fixture.cleanup(); }
});

test('a real process interruption keeps a paid word charged, resumes verification and never sends it twice', async () => {
  const fixture = await copyFactReplay();
  fixture.storage.close();
  const worker = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('./helpers/fixed-fact-search-worker.ts', import.meta.url)),
    '--search-crash-worker', fixture.workspacePath], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const lines = createInterface({ input: worker.stdout });
  const finished = once(worker, 'exit');
  let stderr = '';
  worker.stderr.setEncoding('utf8').on('data', value => { stderr += value; });
  let received: { query: string; runId: string } | undefined;
  lines.on('line', line => { received = JSON.parse(line); });
  const originalFetch = globalThis.fetch;
  let storage: TestStorage | undefined;
  try {
    await waitFor(() => !!received || worker.exitCode !== null, 'The child must reach the outgoing search with no response available');
    assert.equal(received?.query, timeoutQuery, stderr);
    worker.kill('SIGKILL');
    await finished;
    storage = openWorkspaceStorage({ workspacePath: fixture.workspacePath });
    const runId = received!.runId;
    assert.equal(storage.getRun(runId)?.status, 'running');
    assert.equal(storage.listRunEvents(runId).filter(event => event.type === 'search.attempt_started').length, 1);
    assert.ok(storage.listRuntimeOperations(runId).some(operation => operation.state === 'dispatched'));
    const provider = new FactSearchReplayProvider();
    const app = new WritingApplicationService({ storage, provider, factSearchConfiguration: () => replaySearchConfiguration({ searchLimit: 1 }) });
    assert.equal(app.recoverWorkspace().find(run => run.runId === runId)?.status, 'interrupted');
    const recovered = fixedFactSearchReceipts(storage.listRunEvents(runId)).get(operation(timeoutQuery));
    assert.equal(recovered?.reason, 'SEARCH_OUTCOME_UNKNOWN');
    assert.equal(recovered?.quotaCharged, true);
    const sends: string[] = [];
    globalThis.fetch = async (_url, init) => { sends.push(JSON.parse(String(init?.body)).query); return resultResponse(); };
    const handle = app.resumeFactCheck({ ...input(fixture, storage), operationId: 'recover-fixed-search', runId, decision: 'resume' });
    assert.equal((await handle.result).ok, true);
    assert.deepEqual(sends, []);
    assert.deepEqual(provider.phases, ['verify']);
    assertCompleted(fixture, app, runId, storage);
  } finally {
    worker.kill('SIGKILL');
    await finished;
    lines.close();
    globalThis.fetch = originalFetch;
    storage?.close();
    rmSync(fixture.workspacePath, { recursive: true, force: true });
  }
});

test('fixed search releases pre-send failures and counts a paid provider fallback once', async () => {
  const fixture = await copyFactReplay();
  const { storage, projectId, sessionId } = fixture;
  const runId = 'fixed-search-provider-boundary';
  const controller = new AbortController();
  const context = (operationId: string) => ({ projectId, runId, operationId, abortSignal: controller.signal,
    expectedBodyVersionId: null, permissionGrant: createToolPermissionGrant({ projectId, runId, permissions: ['network:https:read'] }),
    fixedFactSearch: true as const });
  let key: string | undefined, parallelEnabled = false, tavilyEnabled = true, handshakeOnly = false;
  const sent: string[] = [];
  const search = createFactSearchTools({ storage, configuration: () => replaySearchConfiguration({ searchLimit: 1, parallelEnabled, tavilyEnabled,
    getTavilyKey: async () => key }), fetch: async (url, init) => {
    const body = JSON.parse(String(init?.body));
    sent.push(body.method ?? 'tavily');
    if (String(url).includes('parallel')) {
      if (body.method === 'initialize') return Response.json({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2024-11-05' } });
      if (body.method === 'notifications/initialized') return new Response(null, { status: handshakeOnly ? 400 : 202 });
      return new Response(null, { status: 429 });
    }
    return resultResponse();
  } });
  try {
    storage.startRun({ projectId, sessionId, runId, planVersion: 'offline-replay-provider-budget' });
    const noKey = await search.search('credentials missing', controller.signal, runId, context('no-key'));
    assert.equal(noKey.attempts?.[0]?.errorCode, 'SEARCH_API_KEY_REQUIRED');
    assert.equal(noKey.quotaCharged, false);
    assert.equal(sent.length, 0);
    assert.equal(search.budget(runId, true).remaining, 1);
    const brokenStorage = { listRunEvents: storage.listRunEvents.bind(storage), recordRunEvent: (event: Parameters<TestStorage['recordRunEvent']>[0]) => {
      if (event.type === 'search.attempt_started') throw new Error('simulated write failure');
      return storage.recordRunEvent(event);
    } };
    const failsClosed = createFactSearchTools({ storage: brokenStorage, configuration: () => replaySearchConfiguration({ searchLimit: 1 }),
      fetch: async () => { sent.push('unexpected fetch'); return resultResponse(); } });
    const recordFailure = await failsClosed.search('cannot record the query', controller.signal, runId, context('no-dispatch-record'));
    assert.equal(recordFailure.failureCode, 'SEARCH_DISPATCH_RECORD_FAILED');
    assert.equal(recordFailure.quotaCharged, false);
    assert.equal(sent.length, 0);
    assert.equal(failsClosed.budget(runId, true).remaining, 1);
    parallelEnabled = true;
    tavilyEnabled = false;
    handshakeOnly = true;
    const handshake = await search.search('handshake only', controller.signal, runId, context('only-handshake'));
    assert.equal(handshake.attempts?.[0]?.httpRequests, 2);
    assert.equal(handshake.quotaCharged, false);
    assert.equal(search.budget(runId, true).remaining, 1);
    key = 'replay-key';
    tavilyEnabled = true;
    handshakeOnly = false;
    const fallback = await search.search('paid fallback', controller.signal, runId, context('paid-fallback'));
    assert.equal(fallback.mode, 'external');
    assert.equal(fallback.quotaCharged, true);
    assert.deepEqual(fallback.attempts?.map(attempt => attempt.httpRequests), [3, 1]);
    assert.equal(search.budget(runId, true).used, 1);
    assert.equal(storage.listRunEvents(runId).filter(event => event.type === 'search.attempt_started').length, 1);
    const cached = await search.search('paid fallback', controller.signal, runId, context('cached'));
    assert.equal(cached.cacheHit, true);
    assert.equal(cached.quotaCharged, false);
  } finally { fixture.cleanup(); }
});
