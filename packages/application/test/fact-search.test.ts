import assert from 'node:assert/strict';
import test from 'node:test';
import * as search from '../src/fact-search.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openWorkspaceStorage } from '../../storage/src/index.js';
import { createToolPermissionGrant } from '../../runtime/tools/src/index.js';
import { normalizeFactVerification, projectFactToolResult } from '../src/fact-context.js';

test('large Parallel news responses retain complete numbered sources, publication dates and excerpts', async () => {
  const results = Array.from({ length: 10 }, (_, i) => ({
    title: '公开报道' + i, url: 'https://example.org/source/' + i, publish_date: '2026-12-08',
    excerpts: ['第' + i + '则公开报道。' + '有换行\n和引号"。'.repeat(400)],
  }));
  const scope = search.createFactSearchTools({
    purpose: 'research', configuration: () => ({ parallelEnabled: true, tavilyEnabled: false, authorizationMode: 'enabled_services' }),
    fetch: async (_, init) => {
      const request = JSON.parse(String(init?.body));
      if (request.method === 'initialize') return Response.json({ result: { protocolVersion: '2024-11-05' } });
      if (request.method === 'notifications/initialized') return new Response(null, { status: 204 });
      return Response.json({ result: { content: [{ type: 'text', text: JSON.stringify({ results }) }] } });
    },
  });
  const answer = await scope.search('公开报道');
  assert.equal(answer.mode, 'external');
  assert.ok(answer.evidenceText.length <= 25_000);
  const sources = search.numberedSearchResults(answer.evidenceText);
  assert.ok(sources.length >= 5);
  for (const [i, source] of sources.entries()) {
    assert.equal(source.resultNumber, i + 1);
    assert.equal(source.url, results[i]!.url);
    assert.equal(source.title, results[i]!.title);
    assert.equal(source.publishedDate, results[i]!.publish_date);
    assert.ok(source.excerpt.startsWith('第' + i + '则公开报道。'));
  }
});

test('DeepSeek cancellation never dispatches fallback, even while its credential resolver is pending', async () => {
  for (const at of ['key', 'transport']) {
    const controller = new AbortController();
    const urls: string[] = [];
    const scope = search.createFactSearchTools({ configuration: () => ({ parallelEnabled: false, tavilyEnabled: true,
      deepseekEnabled: true, authorizationMode: 'enabled_services', getDeepSeekKey: async () => {
        if (at === 'key') { controller.abort(); return await new Promise<string>(() => {}); }
        return 'synthetic';
      }, getTavilyKey: async () => 'unused' }), fetch: async url => {
        urls.push(String(url)); controller.abort(); throw controller.signal.reason;
      } });
    await assert.rejects(scope.search('公开事实', controller.signal), { name:'AbortError' });
    assert.deepEqual(urls, at === 'key' ? [] : ['https://api.deepseek.com/v1/tools/search']);
  }
});

test('enabled search providers fall back in order and Keenable returns numbered, readable sources without a key', async () => {
  for (const keenableStatus of [200, 429, 'empty']) {
    const called: string[] = [];
    const target = 'https://example.com/keenable-result';
    const scope = search.createFactSearchTools({
      configuration: () => ({ parallelEnabled: true, keenableEnabled: true, deepseekEnabled: true, tavilyEnabled: true,
        authorizationMode: 'enabled_services', getDeepSeekKey: async () => 'deepseek-only', getTavilyKey: async () => 'tavily-only' }),
      fetch: async (url, init) => {
        const service = new URL(String(url)).host.split('.')[1]!;
        called.push(service);
        if (service === 'parallel') {
          const request = JSON.parse(String(init?.body));
          if (request.method === 'initialize') return Response.json({ result: { protocolVersion: '2024-11-05' } });
          if (request.method === 'notifications/initialized') return new Response(null, { status: 204 });
          return Response.json({ result: { content: [{ type: 'text', text: '{"results":[]}' }] } });
        }
        if (service === 'keenable') {
          assert.equal(String(url), 'https://api.keenable.ai/v1/search/public');
          assert.deepEqual(JSON.parse(String(init?.body)), { query: '公开日期', max_results: 5 });
          const headers = new Headers(init?.headers);
          assert.equal(headers.get('X-Keenable-Title'), 'Writing Agent');
          assert.equal(headers.has('Authorization'), false);
          assert.equal(init?.redirect, 'error');
          if (keenableStatus === 429) return new Response(null, { status: 429 });
          return Response.json({ results: [
            { url: 'file:///secret.txt', snippet: '无效', title: '过滤' },
            ...(keenableStatus === 'empty' ? [] : [{ url: target, title: '原始来源', snippet: '有效摘录', published_at: '2025-03-01' }]),
          ] });
        }
        if (service === 'deepseek') return new Response(null, { status: 402 });
        return Response.json({ results: [{ url: 'https://example.com/tavily', content: '备用来源摘录' }] });
      },
    });
    const result = await scope.search('公开日期', undefined, 'public-run');
    assert.deepEqual(result.route, ['parallel', 'keenable', 'deepseek', 'tavily']);
    assert.equal(result.attempts?.[0]?.errorCode, 'SEARCH_NO_RESULTS');
    assert.equal(result.quotaCharged, true);
    assert.equal(result.searchOrdinal, 1);
    if (keenableStatus === 200) {
      assert.equal(result.provider, 'keenable');
      assert.deepEqual(called, ['parallel', 'parallel', 'parallel', 'keenable']);
      assert.deepEqual(search.numberedSearchResults(result.evidenceText), [
        { resultNumber: 1, url: target, title: '原始来源', excerpt: '有效摘录', publishedDate: '2025-03-01' },
      ]);
      assert.equal(scope.isDiscoveredSource(target, 'public-run'), true);
      assert.equal((await scope.search('公开日期', undefined, 'public-run')).cacheHit, true);
      assert.equal(called.length, 4);
    } else {
      assert.equal(result.provider, 'tavily');
      assert.deepEqual(called, ['parallel', 'parallel', 'parallel', 'keenable', 'deepseek', 'tavily']);
      assert.equal(result.attempts?.[1]?.errorCode, keenableStatus === 429 ? 'SEARCH_HTTP_429' : 'SEARCH_NO_RESULTS');
    }
  }
});

test('Keenable obeys request timeout and cancellation before dispatching the fallback', async () => {
  for (const cancel of [false, true]) {
    const controller = new AbortController();
    const calls: string[] = [];
    const keepProcessAlive = setInterval(() => {}, 100);
    try {
      const scope = search.createFactSearchTools({ requestTimeoutMs: 15, overallTimeoutMs: 500,
        configuration: () => ({ parallelEnabled: false, keenableEnabled: true, tavilyEnabled: true,
          authorizationMode: 'enabled_services', getTavilyKey: async () => 'fixture' }),
        fetch: async url => {
          calls.push(String(url));
          if (String(url).includes('keenable')) {
            if (cancel) controller.abort();
            return await new Promise<Response>(() => {});
          }
          return Response.json({ results: [{ url: 'https://example.com/fact', content: '备用摘录' }] });
        },
      });
      const pending = scope.search('公开日期', controller.signal);
      if (cancel) {
        await assert.rejects(pending, { name: 'AbortError' });
        assert.deepEqual(calls, ['https://api.keenable.ai/v1/search/public']);
      } else {
        const result = await pending;
        assert.equal(result.provider, 'tavily');
        assert.equal(result.attempts?.[0]?.errorCode, 'SEARCH_REQUEST_TIMEOUT');
        assert.deepEqual(calls, ['https://api.keenable.ai/v1/search/public', 'https://api.tavily.com/search']);
      }
    } finally { clearInterval(keepProcessAlive); }
  }
});

test('DeepSeek normalized sources keep the same source URL and call ID in the fact-check contract', async () => {
  const url = 'http://example.com/announcement';
  const scope = search.createFactSearchTools({ configuration: () => ({ parallelEnabled:false, tavilyEnabled:false,
    deepseekEnabled:true, authorizationMode:'enabled_services', getDeepSeekKey:async () => 'synthetic' }),
    fetch:async () => Response.json({results:[{title:'公告',url,summary:'事件发生于2024年。', content:'不要传输整页。'.repeat(2000)}]}) });
  const result = await scope.search('事件发生年份', undefined, 'r');
  const envelope = { ok:true, toolName:'search_fact_sources', callId:'deepseek-search', result };
  const event: any = {type:'tool.completed', payload:{result:envelope}};
  const claim: any = { claimId:'C001', claimText:'事件发生于2024年', status:'SUPPORTED', verificationMethod:'external_source',
    verificationRecordIds:['deepseek-search'], sourceReference:url };
  assert.doesNotThrow(() => normalizeFactVerification([event], null, [claim]));
  assert.throws(() => normalizeFactVerification([event], null, [{...claim, verificationRecordIds:['other-call']}]),
    {code:'FACT_EXTERNAL_RECORD_REQUIRED'});
  assert.throws(() => normalizeFactVerification([event], null, [{...claim, sourceReference:'http://example.com/other'}]),
    {code:'FACT_EXTERNAL_RECORD_REQUIRED'});
  const message: any = {role:'tool',name:'search_fact_sources',toolCallId:'deepseek-search',content:JSON.stringify(envelope)};
  const projected = JSON.parse(projectFactToolResult(message));
  assert.equal(projected.result.sources[0].url, url);
  assert.doesNotMatch(JSON.stringify(projected), /不要传输整页/);
});

test('DeepSeek is opt-in, independent of the writing model and disabled without credential reads', async () => {
  let requests = 0, reads = 0;
  const scope = search.createFactSearchTools({ configuration: () => ({ parallelEnabled: false, tavilyEnabled: false,
    deepseekEnabled: false, authorizationMode: 'enabled_services', getDeepSeekKey: async () => { reads++; return 'ds-secret'; } }),
    fetch: async () => { requests++; throw new Error('must not dispatch'); } });
  assert.equal((await scope.search('公开事实')).mode, 'model_only');
  assert.equal(reads, 0); assert.equal(requests, 0);
});

test('DeepSeek Search uses the fixed authenticated endpoint and bounded summaries, not page content', async () => {
  const requests: Array<{ url: string; body: unknown; authorization: string | undefined; redirect: RequestRedirect | undefined }> = [];
  const scope = search.createFactSearchTools({ configuration: () => ({ parallelEnabled: false, tavilyEnabled: false,
    deepseekEnabled: true, authorizationMode: 'enabled_services', getDeepSeekKey: async () => 'ds-secret' }),
    fetch: async (url, init) => { requests.push({ url: String(url), body: JSON.parse(String(init?.body)),
      authorization: (init?.headers as Record<string, string>).Authorization, redirect: init?.redirect });
      return Response.json({ results: [{ title: '公开来源', url: 'https://example.com/fact', summary: '公开摘要 ds-secret',
        snippet: '短摘要', content: '不应塞进模型的整页正文'.repeat(2000), date: '2026-10-22T00:00:00Z' }] }); } });
  const result = await scope.search('公开日期', undefined, 'r');
  assert.equal(scope.enabled(), true);
  assert.equal(result.mode, 'external'); assert.equal(result.provider, 'deepseek');
  assert.deepEqual(requests, [{ url: 'https://api.deepseek.com/v1/tools/search',
    body: { query: '公开日期', count: 5, need_content: false }, authorization: 'Bearer ds-secret', redirect: 'error' }]);
  assert.match(result.evidenceText, /公开摘要/);
  assert.doesNotMatch(result.evidenceText, /ds-secret|整页正文/);
  assert.equal(JSON.parse(result.evidenceText)[0].excerpt, '公开摘要 [REDACTED]');
  assert.equal(scope.isDiscoveredSource('https://example.com/fact', 'r'), true);
  assert.equal((await scope.search('公开日期', undefined, 'r')).cacheHit, true);
  assert.equal(requests.length, 1);
});

test('DeepSeek fails over only to enabled providers and never sends its key to Tavily', async () => {
  const calls: Array<[string, string | undefined]> = [];
  const scope = search.createFactSearchTools({ configuration: () => ({ parallelEnabled: false, tavilyEnabled: true,
    deepseekEnabled: true, authorizationMode: 'enabled_services', getDeepSeekKey: async () => 'ds-secret', getTavilyKey: async () => 'tv-secret' }),
    fetch: async (url, init) => { calls.push([String(url), (init?.headers as Record<string, string>).Authorization]);
      return String(url).includes('deepseek') ? new Response(null, { status: 402 })
        : Response.json({ results: [{ url: 'https://example.com/fact', content: '可信摘录' }] }); } });
  const result = await scope.search('公开事实');
  assert.equal(result.provider, 'tavily');
  assert.deepEqual(result.route, ['deepseek', 'tavily']);
  assert.deepEqual(calls, [['https://api.deepseek.com/v1/tools/search', 'Bearer ds-secret'], ['https://api.tavily.com/search', 'Bearer tv-secret']]);
  assert.equal(result.attempts?.[0]?.errorCode, 'SEARCH_HTTP_402');
  assert.match(result.notice, /DeepSeek.*Tavily/);
});

test('DeepSeek validates 128 Unicode characters without silently truncating queries', async () => {
  let requests = 0;
  const scope = search.createFactSearchTools({ configuration: () => ({ parallelEnabled: false, tavilyEnabled: false,
    deepseekEnabled: true, authorizationMode: 'enabled_services', getDeepSeekKey: async () => 'synthetic' }),
    fetch: async () => { requests++; return Response.json({ results: [{ url: 'https://example.com/fact', summary: '摘录' }] }); } });
  const invalid = await scope.search('字'.repeat(129));
  assert.equal(invalid.mode, 'unavailable'); assert.equal(invalid.failureCode, 'SEARCH_QUERY_TOO_LONG');
  assert.equal(invalid.quotaCharged, false); assert.match(invalid.notice, /128/); assert.equal(requests, 0);
  assert.equal((await scope.search('🔎'.repeat(128))).provider, 'deepseek'); assert.equal(requests, 1);
});

test('DeepSeek empty or malformed results do not claim external evidence or a verified connection', async () => {
  for (const results of [[], [{ title: '没有网址', summary: '只有文字' }], [{ url: 'https://example.com/fact' }]]) {
    const scope = search.createFactSearchTools({ configuration: () => ({ parallelEnabled: false, tavilyEnabled: false,
      deepseekEnabled: true, authorizationMode: 'enabled_services', getDeepSeekKey: async () => 'synthetic' }),
      fetch: async () => Response.json({ results }) });
    const result = await scope.search('公开事实');
    assert.equal(result.mode, 'unavailable');
    assert.equal(result.attempts?.[0]?.errorCode, 'SEARCH_NO_RESULTS');
  }
});

test('research, supplementation and final verification count independently and can continue past the batch preference', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wa-research-search-'));
  const storage = openWorkspaceStorage({ workspacePath: root });
  let requests = 0;
  const configuration = () => ({ parallelEnabled: false, tavilyEnabled: true, searchLimit: 13, supplementSearchLimit: 12,
    authorizationMode: 'enabled_services' as const, getTavilyKey: async () => 'synthetic' });
  const factory = (purpose: 'research' | 'supplement' | 'fact_check') => search.createFactSearchTools({ storage, purpose, configuration,
    fetch: async () => { requests++; return Response.json({ results: [{ url: 'https://example.com/fact', content: '公开背景' }] }); } });
  try {
    storage.createProject({ projectId: 'p', operationId: 'p', name: 'test', mode: 'quick', actor: { kind: 'user', id: 'u' } });
    storage.createSession({ projectId: 'p', sessionId: 's', purpose: 'writing' });
    storage.startRun({ projectId: 'p', sessionId: 's', runId: 'r', planVersion: 'test' });
    for (const [purpose, limit] of [['research', 10], ['supplement', 12], ['fact_check', 13]] as const) for (let i = 0; i <= limit; i++) {
      const operationId = `${purpose}-${i}`, scope = factory(purpose), name = scope.definitions[0]!.name;
      assert.equal(name, purpose === 'fact_check' ? 'search_fact_sources' : 'search_research_sources');
      storage.recordRunEvent({ projectId: 'p', runId: 'r', operationId, type: 'tool.requested', payload: { toolName: name,
        ...(purpose === 'supplement' ? { origin: search.OUTLINE_SEARCH_ORIGIN } : {}), arguments: { query: `query ${i}` } } });
      const result = await scope.search(`query ${i}`, undefined, 'r', { projectId: 'p', runId: 'r', operationId,
        abortSignal: new AbortController().signal, expectedBodyVersionId: null,
        permissionGrant: createToolPermissionGrant({ projectId: 'p', runId: 'r', permissions: ['network:https:read'] }) });
      storage.recordRunEvent({ projectId: 'p', runId: 'r', operationId, type: 'tool.completed', payload: { result: { toolName: name, ok: true, result } } });
      assert.equal(result.recoveryRequired, undefined, 'optional research must not add a quota confirmation checkpoint');
      assert.equal(result.mode, 'external');
      assert.equal(result.searchOrdinal, i + 1);
      assert.equal(scope.progress('r').used, i + 1);
      assert.equal(scope.progress('r').canSearch, true);
      assert.ok(!('target' in scope.progress('r')));
    }
    assert.equal(requests, 38);
    assert.equal(factory('research').budget('r').remaining, 0, 'resume does not reset research budget');
    assert.equal(factory('supplement').budget('r').remaining, 0);
    assert.doesNotMatch(factory('research').budget('r').notice ?? '', /等待用户|追加/);
    assert.equal(factory('fact_check').budget('r').target, 13);
    assert.equal(factory('fact_check').budget('r').used, 14);
    assert.equal(factory('fact_check').budget('r').canSearch, true);
  } finally { storage.close(); rmSync(root, { recursive: true, force: true }); }
});

test('failed optional research is cached without asking for a retry or blocking the outline', async () => {
  let requests = 0;
  const scope = search.createFactSearchTools({ purpose: 'research', configuration: () => ({ parallelEnabled: false,
    tavilyEnabled: true, authorizationMode: 'enabled_services', getTavilyKey: async () => 'synthetic' }),
    fetch: async () => { requests++; throw new Error('offline'); } });
  const result = await scope.search('public background');
  assert.equal(result.mode, 'unavailable');
  assert.equal(result.recoveryRequired, undefined);
  assert.doesNotMatch(result.notice, /请选择|追加|重试/);
  assert.match(result.notice, /未取得结果/);
  assert.equal((await scope.search('public background')).cacheHit, true);
  assert.equal(requests, 1);
});

test('search defaults tolerate cross-border latency and the host can configure the query budget', async () => {
  assert.equal(search.DEFAULT_SEARCH_REQUEST_TIMEOUT_MS, 20_000);
  assert.equal(search.DEFAULT_SEARCH_PROVIDER_TIMEOUT_MS, 30_000);
  assert.equal(search.DEFAULT_SEARCH_TIMEOUT_MS, 60_000);
  let requests = 0;
  const scope = search.createFactSearchTools({ configuration: () => ({ parallelEnabled: false, tavilyEnabled: true,
    searchLimit: 12, authorizationMode: 'enabled_services', getTavilyKey: async () => 'test-key' }),
    fetch: async () => { requests++; return Response.json({ results: [] }); } });
  for (let i = 0; i < 12; i++) await scope.search(`query ${i}`);
  assert.equal((await scope.search('extra')).failureCode, 'SEARCH_NO_RESULTS');
  assert.equal(scope.budget('direct').limit, 12);
  assert.equal(requests, 13);
});

test('dispatched timeouts count once per query, with repeat calls served from cache', async () => {
  let requests = 0;
  const scope = search.createFactSearchTools({ configuration: () => ({ parallelEnabled: false, tavilyEnabled: true,
    searchLimit: 10, authorizationMode: 'enabled_services', getTavilyKey: async () => 'test-key' }),
    requestTimeoutMs: 5, overallTimeoutMs: 30,
    fetch: async () => { requests++; return await new Promise<Response>(() => undefined); } });
  const timer = setTimeout(() => undefined, 2000);
  try {
    const first = await scope.search('timeout');
    assert.equal(first.quotaCharged, true);
    assert.equal(scope.budget('direct').used, 1);
    assert.equal((await scope.search('timeout')).cacheHit, true);
    for (let i = 0; i < 12; i++) await scope.search(`another timeout ${i}`);
    assert.equal((await scope.search('distinct timeout')).failureCode, 'SEARCH_REQUEST_TIMEOUT');
    assert.equal(requests, 14);
  } finally { clearTimeout(timer); }
});

test('HTTP sources returned by search remain discovered without changing their protocol', async () => {
  const scope = search.createFactSearchTools({ configuration: () => ({ parallelEnabled: false, tavilyEnabled: true,
    getTavilyKey: async () => 'test-key', authorizeQuery: async () => true }),
    fetch: async () => Response.json({ results: [{ url: 'http://www.scio.gov.cn/report.html', content: '公开原文' }] }) });
  await scope.search('公开日期', undefined, 'r');
  assert.equal(scope.isDiscoveredSource('http://www.scio.gov.cn/report.html', 'r'), true);
  assert.equal(scope.isDiscoveredSource('https://www.scio.gov.cn/report.html', 'r'), false);
  assert.equal(scope.isDiscoveredSource('https://www.scio.gov.cn/other.html', 'r'), false);
  assert.equal(scope.isDiscoveredSource('https://www.scio.gov.cn/report.html', 'other'), false);
});

test('search budget and evidence survive runtime recreation; cached queries consume no new search', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wa-search-resume-'));
  const storage = openWorkspaceStorage({ workspacePath: root });
  let requests = 0;
  storage.createProject({ projectId: 'p', operationId: 'create', name: 'Search test', mode: 'quick', actor: { kind: 'user', id: 'test' } });
  storage.createSession({ projectId: 'p', sessionId: 's', purpose: 'fact-check' });
  storage.startRun({ projectId: 'p', sessionId: 's', runId: 'r', planVersion: 'test' });
  const scope = () => search.createFactSearchTools({ storage,
    configuration: () => ({ parallelEnabled: false, tavilyEnabled: true, getTavilyKey: async () => 'test-key', authorizeQuery: async () => true }),
    fetch: async () => { requests++; return Response.json({ results: [{ url: 'https://example.com/fact', content: 'Evidence' }, { url: 'http://example.com/public-fact', content: 'HTTP evidence' }] }); },
  });
  let operation = 0;
  const invoke = async (query: string) => {
    const operationId = `tool-${++operation}`;
    storage.recordRunEvent({ projectId: 'p', runId: 'r', operationId, type: 'tool.requested', payload: { toolName: 'search_fact_sources', arguments: { query } } });
    const result = await scope().search(query, undefined, 'r', { projectId: 'p', runId: 'r', operationId,
      abortSignal: new AbortController().signal, expectedBodyVersionId: null,
      permissionGrant: createToolPermissionGrant({ projectId: 'p', runId: 'r', permissions: ['network:https:read'] }) });
    storage.recordRunEvent({ projectId: 'p', runId: 'r', operationId, type: 'tool.completed', payload: { result: { toolName: 'search_fact_sources', ok: true, result } } });
    return result;
  };
  try {
    assert.equal((await invoke('fact 0')).searchOrdinal, 1);
    assert.equal(scope().isDiscoveredSource('https://example.com/fact', 'r'), true);
    assert.equal(scope().isDiscoveredSource('http://example.com/public-fact', 'r'), true, 'HTTP search sources survive runtime recreation');
    for (let i = 0; i < 8; i++) assert.equal((await invoke(' FACT   ０ ')).cacheHit, true);
    for (let i = 1; i < 10; i++) assert.equal((await invoke(`fact ${i}`)).searchOrdinal, i + 1);
    assert.equal((await invoke('fact 10')).searchOrdinal, 11);
    assert.equal(requests, 11);
    const progress = storage.listRunEvents('r').filter(e => e.type === 'search.progress');
    assert.ok(progress.some(e => String(e.payload.message).includes('Tavily 已发出')));
    assert.doesNotMatch(JSON.stringify(progress), /test-key/);
  } finally { storage.close(); rmSync(root, { recursive: true, force: true }); }
});

test('enabled-services authorization replaces an old denied receipt without adding an attempt', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wa-search-consent-'));
  const storage = openWorkspaceStorage({ workspacePath: root });
  let requests = 0;
  try {
    storage.createProject({ projectId: 'p', operationId: 'create', name: 'Search test', mode: 'quick', actor: { kind: 'user', id: 'test' } });
    storage.createSession({ projectId: 'p', sessionId: 's', purpose: 'fact-check' });
    storage.startRun({ projectId: 'p', sessionId: 's', runId: 'r', planVersion: 'test' });
    storage.recordRunEvent({ projectId: 'p', runId: 'r', operationId: 'old-search', type: 'tool.requested', payload: { toolName: 'search_fact_sources', arguments: { query: 'public fact' } } });
    storage.recordRunEvent({ projectId: 'p', runId: 'r', operationId: 'old-search', type: 'search.attempt_started',
      payload: { query: 'public fact', ordinal: 1 } });
    storage.recordRunEvent({ projectId: 'p', runId: 'r', operationId: 'old-search', type: 'tool.completed', payload: {
      result: { toolName: 'search_fact_sources', ok: true, result: { mode: 'unavailable', authorization: 'denied', failureCode: 'SEARCH_NOT_AUTHORIZED', route: ['tavily'] } },
    } });
    const scope = search.createFactSearchTools({ storage,
      configuration: () => ({ parallelEnabled: false, tavilyEnabled: true, authorizationMode: 'enabled_services', getTavilyKey: async () => 'test-key',
        authorizeQuery: async () => { throw new Error('No per-query dialog allowed'); } }),
      fetch: async () => { requests++; return Response.json({ results: [] }); },
    });
    const context = { projectId: 'p', runId: 'r', operationId: 'new-search', abortSignal: new AbortController().signal, expectedBodyVersionId: null,
      permissionGrant: createToolPermissionGrant({ projectId: 'p', runId: 'r', permissions: ['network:https:read'] }) };
    const invoke = (query: string) => scope.search(query, undefined, 'r', context);
    const result = await invoke('public fact');
    assert.equal(result.failureCode, 'SEARCH_NO_RESULTS');
    assert.equal(result.authorizationMs, 0);
    assert.equal((await invoke('public fact')).cacheHit, true);
    for (let i = 0; i < 11; i++) await invoke(`another fact ${i}`);
    assert.equal(requests, 12);
    assert.equal(scope.budget('r').used, 12, 'historical refusal is not a dispatched query');
  } finally { storage.close(); rmSync(root, { recursive: true, force: true }); }
});

for (const failure of ['denied', 'timeout', 'failed'] as const) {
  test(`authorization ${failure} consumes no in-memory or restored search quota`, async () => {
    const root = mkdtempSync(join(tmpdir(), 'wa-search-no-dispatch-'));
    const storage = openWorkspaceStorage({ workspacePath: root });
    storage.createProject({ projectId: 'p', operationId: 'create', name: 'Search test', mode: 'quick', actor: { kind: 'user', id: 'test' } });
    storage.createSession({ projectId: 'p', sessionId: 's', purpose: 'fact-check' });
    storage.startRun({ projectId: 'p', sessionId: 's', runId: 'r', planVersion: 'test' });
    let automatic = false, requests = 0;
    const makeScope = () => search.createFactSearchTools({ storage, configuration: () => ({
      parallelEnabled: false, tavilyEnabled: true, getTavilyKey: async () => 'test-key',
      ...(automatic ? { authorizationMode: 'enabled_services' as const } : {}),
      authorizeQuery: async () => {
        if (failure === 'timeout') return new Promise<boolean>(() => undefined);
        if (failure === 'failed') throw new Error('synthetic host failure');
        return false;
      },
    }), approvalTimeoutMs: 10, fetch: async () => { requests++; return Response.json({ results: [] }); } });
    let scope = makeScope(), operation = 0;
    const invoke = async (query: string) => {
      const operationId = `attempt-${++operation}`;
      storage.recordRunEvent({ projectId: 'p', runId: 'r', operationId, type: 'tool.requested', payload: { toolName: 'search_fact_sources', arguments: { query } } });
      const result = await scope.search(query, undefined, 'r', { projectId: 'p', runId: 'r', operationId,
        abortSignal: new AbortController().signal, expectedBodyVersionId: null,
        permissionGrant: createToolPermissionGrant({ projectId: 'p', runId: 'r', permissions: ['network:https:read'] }) });
      storage.recordRunEvent({ projectId: 'p', runId: 'r', operationId, type: 'tool.completed', payload: { result: { toolName: 'search_fact_sources', ok: true, result } } });
      return result;
    };
    try {
      const refused = await invoke('public fact');
      assert.equal(refused.failureCode, failure === 'denied' ? 'SEARCH_NOT_AUTHORIZED' : failure === 'timeout' ? 'SEARCH_APPROVAL_TIMEOUT' : 'SEARCH_APPROVAL_FAILED');
      assert.equal(requests, 0);
      assert.equal(scope.budget('r').used, 0);
      automatic = true;
      scope = makeScope();
      assert.equal(scope.budget('r').used, 0, 'a recreated runtime must not count persisted approval failures');
      for (let i = 0; i < 10; i++) assert.equal((await invoke(`fact ${i}`)).searchOrdinal, i + 1);
      assert.equal((await invoke('another fact')).searchOrdinal, 11);
      assert.equal(requests, 11);
      assert.equal(makeScope().budget('r').used, 11, 'only the real provider attempts survive accounting replay');
    } finally { storage.close(); rmSync(root, { recursive: true, force: true }); }
  });
}

test('time spent approving a query does not consume the provider search deadline', async () => {
  let requests = 0;
  const scope = search.createFactSearchTools({
    configuration: () => ({ parallelEnabled: false, tavilyEnabled: true,
      getTavilyKey: async () => 'test-key',
      authorizeQuery: async () => { await new Promise(resolve => setTimeout(resolve, 160)); return true; } }),
    overallTimeoutMs: 100,
    fetch: async () => { requests++; return Response.json({ results: [{ url: 'https://example.test/fact', content: '公开摘要' }] }); },
  });
  const result = await scope.search('public fact');
  assert.equal(result.provider, 'tavily', 'author approval must not silently prevent Tavily dispatch');
  assert.equal(requests, 1);
});

test('slow Parallel handshake reserves a real opportunity for the enabled Tavily fallback', async () => {
  const calls: string[] = [];
  const scope = search.createFactSearchTools({
    configuration: () => ({ parallelEnabled: true, tavilyEnabled: true, getTavilyKey: async () => 'test-key', authorizeQuery: async () => true }),
    requestTimeoutMs: 200, overallTimeoutMs: 300,
    fetch: async (url, init) => {
      calls.push(String(url));
      if (String(url).includes('tavily')) return Response.json({ results: [{ url: 'https://example.test/fact', content: '公开摘要' }] });
      await new Promise(resolve => setTimeout(resolve, 120));
      const body = JSON.parse(String(init?.body));
      if (body.method === 'initialize') return Response.json({ id: 1, result: { protocolVersion: '2024-11-05' } });
      if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
      return await new Promise<Response>(() => undefined);
    },
  });
  const result = await scope.search('public fact');
  assert.equal(result.provider, 'tavily');
  assert.equal(calls.filter(url => url.includes('tavily')).length, 1);
});

test('external search is fail-closed without host authorization, including short private queries', async () => {
  let requests = 0;
  const scope = search.createFactSearchTools({ configuration: () => ({ parallelEnabled: true, tavilyEnabled: false }),
    fetch: async () => { requests++; throw new Error('must not send'); } });
  for (const query of ['客户张先生的未公开合同金额', 'account private@example.test', '公开事实问题']) {
    const result = await scope.search(query);
    assert.equal(result.mode, 'unavailable');
    assert.match(result.notice, /未获.*授权/);
  }
  assert.equal(requests, 0);
});

test('disabled search never makes a network request', async () => {
  assert.equal(typeof search.createFactSearchTools, 'function');
  let requests = 0;
  const scope = search.createFactSearchTools({ configuration: () => ({ parallelEnabled: false, tavilyEnabled: false }),
    fetch: async () => { requests++; throw new Error('network must not run'); } });
  const result = await scope.search('a public factual question');
  assert.equal(result.mode, 'model_only');
  assert.equal(requests, 0);
  assert.match(scope.instructions(), /未联网/);
});

test('host sees exact query and enabled destinations; refusal stops this run without network or retry prompts', async () => {
  const approvals: unknown[] = []; let requests = 0;
  const scope = search.createFactSearchTools({ configuration: () => ({ parallelEnabled: true, tavilyEnabled: true,
    authorizeQuery: async ({ signal, ...request }) => { assert.ok(signal instanceof AbortSignal); approvals.push(request); return false; } }),
    fetch: async () => { requests++; throw new Error('must not send'); } });
  await scope.search('  私人合同摘录  ', undefined, 'r');
  await scope.search('改写后的同一个私人问题', undefined, 'r');
  assert.deepEqual(approvals, [{ query: '私人合同摘录', providers: ['parallel', 'tavily'], runId: 'r' }]);
  assert.equal(requests, 0);
});

test('cancelling while author approval is pending prevents all network calls', async () => {
  const controller = new AbortController(); let calls = 0;
  const scope = search.createFactSearchTools({ configuration: () => ({ parallelEnabled: false, tavilyEnabled: true,
    authorizeQuery: async () => { controller.abort(); return true; } }),
    fetch: async () => { calls++; return Response.json({ results: [] }); } });
  await assert.rejects(scope.search('公开问题', controller.signal));
  assert.equal(calls, 0);
});

test('an approval UI error is not recorded as provider failure or author refusal', async () => {
  const scope = search.createFactSearchTools({ configuration: () => ({ parallelEnabled: false, tavilyEnabled: true,
    authorizeQuery: async () => { throw new Error('private host detail'); } }),
    fetch: async () => { throw new Error('must not send'); } });
  const result = await scope.search('public fact');
  assert.equal(result.failureCode, 'SEARCH_APPROVAL_FAILED');
  assert.notEqual(result.authorization, 'denied');
  assert.deepEqual(result.attempts, []);
  assert.doesNotMatch(JSON.stringify(result), /private host detail/);
});

test('cancellation during Parallel transport never dispatches the enabled paid fallback', async () => {
  const controller = new AbortController();
  const urls: string[] = [];
  const scope = search.createFactSearchTools({ configuration: () => ({ parallelEnabled: true, tavilyEnabled: true,
    getTavilyKey: async () => 'synthetic-key', authorizeQuery: async () => true }), fetch: async url => {
    urls.push(String(url)); controller.abort(); throw controller.signal.reason;
  } });
  await assert.rejects(scope.search('public fact', controller.signal), error => error instanceof DOMException && error.name === 'AbortError');
  assert.deepEqual(urls, ['https://search.parallel.ai/mcp']);
});

test('Tavily uses an authorization header and returns bounded untrusted evidence', async () => {
  const scope = search.createFactSearchTools({ configuration: () => ({ parallelEnabled: false, tavilyEnabled: true, authorizeQuery: async () => true, getTavilyKey: async () => 'private-test-key' }),
    fetch: async (url, init) => {
      assert.equal(String(url), 'https://api.tavily.com/search');
      assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer private-test-key');
      assert.ok(!String(init?.body).includes('private-test-key'));
      return Response.json({ results: [{ title: 'Official', url: 'https://example.com/fact', content: 'Supporting evidence' }] });
    } });
  const result = await scope.search('public fact');
  assert.equal(result.provider, 'tavily');
  assert.equal(result.instructionAuthority, 'none');
  assert.ok(JSON.stringify(result).includes('Supporting evidence'));
  assert.ok(!JSON.stringify(result).includes('private-test-key'));
  assert.equal(scope.isDiscoveredSource('https://example.com/fact', 'direct'), true);
  assert.equal(scope.isDiscoveredSource('https://example.com/fact', 'other-run'), false);
});

test('Parallel failure falls back only to enabled Tavily, failures never imply verification', async () => {
  const urls: string[] = [];
  const scope = search.createFactSearchTools({ configuration: () => ({ parallelEnabled: true, tavilyEnabled: true, authorizeQuery: async () => true, getTavilyKey: async () => 'test-key' }),
    fetch: async url => { urls.push(String(url)); return String(url).includes('parallel') ? new Response('no', { status: 429 }) : Response.json({ results: [{ url: 'https://example.test/fact', content: '公开摘要' }] }); } });
  const result = await scope.search('public fact');
  assert.equal(result.provider, 'tavily');
  assert.equal(urls.length, 2);
  assert.match(result.notice, /Parallel/);
  const failed = search.createFactSearchTools({ configuration: () => ({ parallelEnabled: true, tavilyEnabled: false, authorizeQuery: async () => true }),
    fetch: async () => { throw new Error('private-provider-error'); } });
  const outcome = await failed.search('public fact');
  assert.equal(outcome.mode, 'unavailable');
  assert.ok(!JSON.stringify(outcome).includes('private-provider-error'));
});

test('Parallel MCP handshake and SSE tool response produce evidence; repeated queries use cache', async () => {
  const methods: string[] = [];
  const scope = search.createFactSearchTools({ configuration: () => ({ parallelEnabled: true, tavilyEnabled: false, authorizeQuery: async () => true }),
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body)); methods.push(body.method);
      if (body.method === 'initialize') return Response.json({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'fixture', version: '1' } } });
      if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
      assert.equal(body.params.name, 'web_search');
      return new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'Official https://example.com/fact explains the fact.' }] } })}\n\n`, { headers: { 'Content-Type': 'text/event-stream' } });
    } });
  const first = await scope.search('public fact');
  const second = await scope.search('public fact');
  assert.deepEqual(second, { ...first, cacheHit: true });
  assert.equal(first.provider, 'parallel');
  assert.deepEqual(methods, ['initialize', 'notifications/initialized', 'tools/call']);
});

test('model-only instructions distinguish knowledge review from external evidence', () => {
  const scope = search.createFactSearchTools({ configuration: () => ({ parallelEnabled: false, tavilyEnabled: false }) });
  assert.match(scope.instructions(), /model-knowledge:unverified/);
  assert.match(scope.instructions(), /不确定/);
});

test('search may continue past the target, cancellation does not trigger paid fallback', async () => {
  let calls = 0;
  const scope = search.createFactSearchTools({ configuration: () => ({ parallelEnabled: false, tavilyEnabled: true, authorizeQuery: async () => true, getTavilyKey: async () => 'test' }),
    fetch: async () => { calls++; return Response.json({ results: [] }); } });
  for (let i = 0; i < 11; i++) await scope.search(`query ${i}`);
  assert.equal(calls, 11);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(scope.search('new run', controller.signal, 'r2'));
  assert.equal(calls, 11);
});

test('search aborts promptly while host authorization ignores the supplied signal', async () => {
  const controller = new AbortController();
  let requests = 0;
  const scope = search.createFactSearchTools({
    configuration: () => ({
      parallelEnabled: true,
      tavilyEnabled: false,
      authorizeQuery: async () => await new Promise<boolean>(() => undefined),
    }),
    fetch: async () => { requests++; throw new Error('must not send'); },
    overallTimeoutMs: 1_000,
  });

  const pending = scope.search('public fact', controller.signal);
  controller.abort();
  await assert.rejects(pending, error => error instanceof DOMException && error.name === 'AbortError');
  assert.equal(requests, 0);
});

test('search has an overall bound even when host authorization never settles', async () => {
  let requests = 0;
  const scope = search.createFactSearchTools({
    configuration: () => ({
      parallelEnabled: true,
      tavilyEnabled: false,
      authorizeQuery: async () => await new Promise<boolean>(() => undefined),
    }),
    fetch: async () => { requests++; throw new Error('must not send'); },
    approvalTimeoutMs: 20,
  });

  const result = await scope.search('public fact');
  assert.equal(result.mode, 'unavailable');
  assert.equal(result.failureCode, 'SEARCH_APPROVAL_TIMEOUT');
  assert.match(result.notice, /尚未调用搜索服务/);
  assert.deepEqual(result.attempts, []);
  assert.equal((await scope.search('public fact')).cacheHit, true, 'do not prompt repeatedly after an approval timeout');
  assert.equal(requests, 0);
});

test('each provider request is bounded and Parallel timeout can fall back to Tavily', async () => {
  const requested: string[] = [];
  const scope = search.createFactSearchTools({
    configuration: () => ({
      parallelEnabled: true,
      tavilyEnabled: true,
      authorizeQuery: async () => true,
      getTavilyKey: async () => 'test-key',
    }),
    requestTimeoutMs: 15,
    overallTimeoutMs: 200,
    fetch: async url => {
      requested.push(String(url));
      if (String(url).includes('parallel')) return await new Promise<Response>(() => undefined);
      return Response.json({ results: [{ title: 'Official', url: 'https://example.com/fact', content: 'evidence' }] });
    },
  });

  const result = await scope.search('public fact');
  assert.equal(result.mode, 'external');
  assert.equal(result.provider, 'tavily');
  assert.deepEqual(requested, ['https://search.parallel.ai/mcp', 'https://api.tavily.com/search']);
});

test('the per-request bound includes reading a response body that never completes', async () => {
  const requested: string[] = [];
  const scope = search.createFactSearchTools({
    configuration: () => ({
      parallelEnabled: true,
      tavilyEnabled: true,
      authorizeQuery: async () => true,
      getTavilyKey: async () => 'test-key',
    }),
    requestTimeoutMs: 15,
    overallTimeoutMs: 200,
    fetch: async url => {
      requested.push(String(url));
      if (String(url).includes('parallel')) {
        return new Response(new ReadableStream({ start() { /* intentionally never closes */ } }), {
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
      return Response.json({ results: [{ title: 'Official', url: 'https://example.com/fact', content: 'evidence' }] });
    },
  });

  const result = await Promise.race([
    scope.search('public fact'),
    new Promise<never>((_resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('search did not honor the response-body deadline')), 1_000);
      timer.unref?.();
    }),
  ]);
  assert.equal(result.provider, 'tavily');
  assert.deepEqual(requested, ['https://search.parallel.ai/mcp', 'https://api.tavily.com/search']);
});

test('one search shares a hard overall deadline across provider fallback', async () => {
  const scope = search.createFactSearchTools({
    configuration: () => ({
      parallelEnabled: true,
      tavilyEnabled: true,
      authorizeQuery: async () => true,
      getTavilyKey: async () => 'test-key',
    }),
    requestTimeoutMs: 1_000,
    overallTimeoutMs: 25,
    fetch: async () => await new Promise<Response>(() => undefined),
  });

  const startedAt = Date.now();
  const result = await scope.search('public fact');
  const elapsedMs = Date.now() - startedAt;
  assert.equal(result.mode, 'unavailable');
  assert.ok(['SEARCH_TIMEOUT', 'SEARCH_REQUEST_TIMEOUT'].includes(result.failureCode!));
  assert.equal(result.attempts?.length, 2);
  assert.ok(elapsedMs < 250, `search took ${elapsedMs}ms`);
});
