/** Replay both fact-check entry points on SQLite backups of the author’s local workspace. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { groupProviderConfig, loadDesktopProviderCatalog } from '../../apps/desktop/src/provider-profile.js';
import { WritingApplicationService } from '../../packages/application/src/index.js';
import { ModelProviderBase, type ModelProvider, type ModelRequest, type ProviderStreamEvent } from '../../packages/runtime/llm/src/index.js';
import { createConfiguredProvider, createDefaultCredentialBroker } from '../../packages/runtime/provider-config/src/index.js';
import { openWorkspaceStorage } from '../../packages/storage/src/index.js';
import { contentHash } from '../../packages/writing-core/src/index.js';

const projectId = 'project:6e48b005-ec08-476a-a49f-353588d1fbb5';
const historicalRunId = '833487c8-54bd-4731-8752-a2029faea7a0';
const sourceDb = resolve(process.argv[2] ?? 'D:/User/Documents/Writing Agent/Workspace/.writing-agent/workspace.sqlite3');
const modes = ['offline', 'offline-real-extraction', 'live', 'credentials'] as const;
const mode = process.argv[3] ?? 'offline';
assert.ok(modes.some(value => value === mode), 'Use offline, offline-real-extraction, live or credentials');

type Storage = ReturnType<typeof openWorkspaceStorage>;
type Event = ReturnType<Storage['listRunEvents']>[number];
type Claim = { articleQuote: string; claimText: string; matchedEvidenceIds: string[]; suggestedQuery: string };
type Extraction = { claims: Claim[]; noFactualClaimsReason: string };
type CompactExtraction = { claims: { paragraphId: string; claimText: string }[]; noFactualClaimsReason: string };
type Evidence = { id?: string; ref?: string; source_quote?: string; claim_text?: string; use_boundary?: string; text?: string; url?: string; sourceLabel?: string; localKind?: string };
type Group = Claim & { claimId: string; route: string; evidence: Evidence[] };
type FactRequest = { factPhase: 'extract' | 'verify'; claims: Group[]; sources?: Record<string, Evidence> };
type Captured = { request: ModelRequest; input: FactRequest | undefined };
const offlineVariants = ['recheck', 'collaboration', 'deleted', 'wrong-id', 'wrong-number', 'wrong-attribution', 'wrong-income-direction', 'wrong-author-assertion', 'research-scope'] as const;
type Variant = (typeof offlineVariants)[number];

function parseRequest(request: ModelRequest): FactRequest | undefined {
  for (const message of request.messages.filter(value => value.role === 'user').reverse()) {
    if (!message.content.startsWith('{')) continue;
    try {
      const input = JSON.parse(message.content);
      if (input.factPhase === 'extract' || input.factPhase === 'verify') return input;
    } catch { /* Collaboration uses its own request format. */ }
  }
}

function at(events: Event[], seq: number) {
  const event = events.find(value => value.projectSeq === seq);
  assert.ok(event, `Missing historical event ${seq}`);
  return event;
}

function resultOf<T>(event: Event): T {
  return (event.payload.result as { result: T }).result;
}

function completed(events: Event[], toolName: string) {
  return events.filter(event => event.type === 'tool.completed' && (event.payload.result as { toolName?: string })?.toolName === toolName);
}

function requestSize(request: Pick<ModelRequest, 'messages'>) {
  return request.messages.reduce((sum, message) => sum + message.content.length, 0);
}

function wireControls(payload: unknown) {
  const { thinking, output_config: output, max_tokens: maxOutputTokens } = payload as Record<string, unknown>;
  return { thinking, output, maxOutputTokens };
}

function elapsed(events: Event[], start: number, finish: number) {
  return Date.parse(at(events, finish).occurredAt) - Date.parse(at(events, start).occurredAt);
}

function changeOnce(value: string, original: string, replacement: string) {
  assert.equal(value.split(original).length, 2, `Expected one occurrence of ${original}`);
  return value.replace(original, replacement);
}

function alterCopy(databasePath: string, variant: Variant, rewrite: Extraction, storage: Storage, events: Event[]) {
  const project = storage.inspectProject(projectId)!;
  const body = storage.getArtifactVersion(project.latestBodyVersionId!)!;
  const evidence = storage.getArtifactVersion(project.currentEvidenceVersionId!)!;
  if (variant === 'research-scope') {
    const paragraph = '注意，这是丹麦、暴露职业、早期两年。不是全球，也不是十年后。';
    assert.ok(body.content.includes(paragraph));
    rewrite.claims[5] = {...rewrite.claims[5]!, matchedEvidenceIds: [], articleQuote: paragraph, suggestedQuery: 'research scope',
      claimText: '该丹麦研究的结论范围限于丹麦、暴露职业及采用后的头两年，不能直接外推至全球或十年后的情形。'};
  }
  if (variant === 'wrong-id') rewrite.claims[5]!.matchedEvidenceIds = ['E005'];
  const db = new DatabaseSync(databasePath);
  try {
    const replaceArtifact = (id: string, content: string) => {
      assert.equal(db.prepare('UPDATE artifact_versions SET content=?, content_hash=? WHERE id=?').run(content, contentHash(content), id).changes, 1);
    };
    if (variant === 'deleted') {
      const ledger = JSON.parse(evidence.content);
      const before = ledger.claims.length;
      ledger.claims = ledger.claims.filter((row: { evidence_id: string }) => row.evidence_id !== 'E004');
      assert.equal(ledger.claims.length, before - 1);
      replaceArtifact(evidence.id, JSON.stringify(ledger));
      // These are the two archived copies of the same NBER excerpt in the source run.
      const removed = db.prepare("DELETE FROM events WHERE run_id=? AND project_seq IN (80,544) AND type='tool.completed' AND instr(payload_json, 'ruling out effects larger than 2%') > 0")
        .run(historicalRunId);
      assert.equal(removed.changes, 2);
    }
    if (variant === 'wrong-number' || variant === 'wrong-attribution') {
      const [old, revised, index] = variant === 'wrong-number' ? ['超过 2%', '超过 0.2%', 6]
        : ['OECD 在讨论社会保护融资', 'NBER 在讨论社会保护融资', 7];
      replaceArtifact(body.id, changeOnce(body.content, old, revised));
      const claim = rewrite.claims[index]!;
      claim.articleQuote = changeOnce(claim.articleQuote, old, revised);
      claim.claimText = variant === 'wrong-number' ? claim.claimText.replace(old, revised) : claim.claimText.replace('OECD', 'NBER');
      claim.suggestedQuery = variant === 'wrong-number' ? claim.suggestedQuery.replace('2 percent', '0.2 percent') : claim.suggestedQuery.replace('OECD', 'NBER');
    }
    if (variant === 'wrong-income-direction' || variant === 'wrong-author-assertion') {
      const [original, revised, index] = variant === 'wrong-income-direction'
        ? ['没有测到收入和工作时长超过 2% 的变化', '测到收入下降了 2%，没有测到工作时长超过 2% 的变化', 6]
        : ['那位作者把变化概括得很准：', '研究已经证实：', 1];
      replaceArtifact(body.id, changeOnce(body.content, original, revised));
      const claim = rewrite.claims[index]!;
      claim.articleQuote = changeOnce(claim.articleQuote, original, revised);
      claim.claimText = variant === 'wrong-income-direction'
        ? '丹麦研究测到员工和工作场所层面的收入下降了 2%，工作时长没有超过 2% 的变化。'
        : '研究已经证实，智力在人类历史上第一次脱离肉身，并从劳动要素转变为资本要素。';
      claim.suggestedQuery = variant === 'wrong-income-direction'
        ? 'NBER Denmark generative AI earnings decreased 2 percent workplace'
        : 'empirical research intelligence detached from the body labour factor capital factor';
    }
    db.prepare('UPDATE projects SET fact_gate_status=?, current_fact_snapshot_id=NULL WHERE id=?').run('not_checked', projectId);
    if (variant !== 'collaboration') return;
    const resume = at(events, 506);
    const pause = at(events, 465);
    const cutoff = 505;
    const snapshotId = project.currentFactSnapshotId;
    const usage = resume.payload.loopAllowanceBaseline;
    assert.ok(snapshotId && usage);
    // Restore the real collaboration at its saved publication-title checkpoint.
    // Keep the chosen title and earlier research receipts. This SQL runs on the backup only.
    db.exec('BEGIN');
    db.prepare('DELETE FROM runtime_operations WHERE run_id=? AND created_at>=?').run(historicalRunId, resume.occurredAt);
    db.prepare('DELETE FROM request_snapshots WHERE run_id=? AND created_at>=?').run(historicalRunId, resume.occurredAt);
    db.prepare('DELETE FROM events WHERE run_id=? AND project_seq>?').run(historicalRunId, cutoff);
    db.prepare('DELETE FROM artifacts WHERE project_id=? AND logical_key=?').run(projectId, `workflow:${historicalRunId}:fact_check`);
    db.prepare('DELETE FROM fact_assessments WHERE snapshot_id=?').run(snapshotId);
    db.prepare('DELETE FROM fact_input_snapshots WHERE id=?').run(snapshotId);
    db.prepare('UPDATE runs SET status=?, stop_reason=?, completed_at=NULL, usage_json=?, last_committed_event_seq=? WHERE id=?')
      .run('waiting_user', 'WRITING_INPUT_REQUIRED', JSON.stringify({ ...storage.getRun(historicalRunId)!.usage, ...usage }), pause.projectSeq, historicalRunId);
    db.exec('COMMIT');
  } finally { db.close(); }
}

const expectedSources = ['E001', 'E001', 'E001', 'E002', 'E004', 'E004', 'E004', 'E003'];
const oecdPassage = /drive down the labour share even if it does not lead to aggregate job losses/iu;
const findings = [
  ['作者确实在所引原文中叙述如何请 AI 帮忙总结，并指出自嘲句也由 AI 写成。', /让它帮我总结[\s\S]{0,110}自嘲，也是它自己写的/u],
  ['原文将智力脱离肉身和生产要素变化表述为该作者的判断。', /脱离肉身[\s\S]{0,60}资本要素/u],
  ['所引原文明确描述机房的基础设施、持续运行和并行复制。', /二十四小时[\s\S]{0,35}无限并联/u],
  ['ILO 2025 更新按职业下的任务暴露评估，并说明任务自动化与岗位替代的区别。', /bundle of tasks[\s\S]{0,160}task automation might,? or might not lead to job automation/iu],
  ['NBER 摘要把丹麦采用调查和行政劳动记录关联，并限定早期两年。', /administrative labor market records in Denmark[\s\S]+two years/iu],
  ['NBER 摘要记载雇主采用、自报生产率收益与三类新任务。', /most employers in exposed occupations[\s\S]+productivity benefits[\s\S]+content generation, AI oversight, and AI integration/iu],
  ['NBER 摘要报告两个层面的收入和记录工时结果，明确排除超过 2% 的效应。', /worker and workplace levels, ruling out effects larger than 2%/iu],
  ['OECD 摘录明确提出资本份额扩大可能压低劳动收入份额，即使未造成总体岗位减少。', /aggregate job losses[\s\S]+capital.{0,60}share/iu],
] as const;

function reads(group: Group, sources?: FactRequest['sources']) {
  return group.evidence.map(row => ({ ...sources?.[row.ref ?? row.id!], ...row }));
}

function isOecd(row: Evidence) {
  return /oecd\.org|Securing the Revenue Base for Social Protection/iu.test(row.sourceLabel ?? row.url ?? '');
}

class ReplayProvider extends ModelProviderBase {
  readonly requests: Captured[] = [];
  constructor(readonly variant: Variant, readonly extraction: Extraction, readonly recorded?: CompactExtraction) {
    super('fact-check-replay', '1', { protocol: 'mock', streaming: 'supported', tools: 'supported', usage: 'unknown' });
  }

  protected async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
    const input = parseRequest(request);
    this.requests.push({ request, input });
    if (!input) {
      const finish = { action: 'finish', stage: null, reason: '已完成事实核查并保存结果。', questions: [] };
      const director = request.tools?.find(tool => tool.name === 'director_decide');
      if (!director) throw new Error('Unexpected collaboration request');
      yield { type: 'tool_call_delta', index: 0, id: request.requestId, name: director.name, argumentsDelta: JSON.stringify(finish) };
      yield { type: 'completed', finishReason: 'tool_calls' };
      return;
    }
    const output = input.factPhase === 'extract' ? this.recorded ?? this.extraction : {
      judgments: input.claims.map(group => {
        if (this.recorded) {
          const rows = reads(group, input.sources);
          const pattern = /大规模.{0,12}调查/u.test(group.claimText) ? findings[4][1]
            : /多数雇主/u.test(group.claimText) ? /most employers in exposed occupations[\s\S]+productivity benefits/iu
            : /内容生成.{0,18}AI整合/u.test(group.claimText) ? /content generation, AI oversight, and AI integration/iu
            : /未测到.{0,20}2%/u.test(group.claimText) ? findings[6][1] : null;
          const proof = pattern && rows.find(row => pattern.test(row.source_quote ?? row.text ?? ''));
          const row = proof || rows[0];
          const status = proof ? 'SUPPORTED' : 'UNSUPPORTED';
          const partial = status === 'UNSUPPORTED' && group.route === 'ledger' && !!row?.id;
          return { claimId: group.claimId, status, summary: status === 'SUPPORTED' ? '核对丹麦工作论文的对应摘录。' : '未从送达摘录核实整条事实。',
            action: status === 'SUPPORTED' ? '无需修改。' : '补充能够直接核实原句的依据。', important: false, partial, evidenceIds: row?.id ? [row.id] : [],
            ...(partial ? { gapQuote: group.articleQuote, uncoveredPoint: group.claimText } : {}) };
        }
        const index = input.claims.length === 8 ? this.extraction.claims.findIndex(claim => claim.articleQuote === group.articleQuote) : Number(group.claimId.slice(1)) - 1;
        assert.ok(index >= 0, 'Expected the historical extraction quote');
        const [summary, pattern] = findings[index]!;
        const rows = reads(group, input.sources);
        if (this.variant === 'research-scope' && index === 5) {
          const source = rows.find(row => row.id === 'E004' && /限于丹麦样本、暴露职业及早期两年，不能外推长期或全球/u.test(row.use_boundary ?? '') &&
            /administrative labor market records in Denmark/iu.test(row.source_quote ?? ''));
          return {claimId: group.claimId, status: source ? 'SUPPORTED' : 'UNSUPPORTED', important: false, evidenceIds: source ? [source.id] : [],
            summary: '对照研究样本、期限与外推边界。', action: source ? '无需修改。' : '请补充研究来源。'};
        }
        const text = (row: Evidence) => [row.source_quote, row.text].filter(Boolean).join('\n');
        const selected = rows.find(row => pattern.test(text(row)) &&
          (index !== 3 || /2025/u.test([row.sourceLabel, text(row)].join(' '))) && (index !== 7 || isOecd(row)));
        const wrongNumber = group.articleQuote.includes('超过 0.2%');
        const incomeDecline = group.articleQuote.includes('收入下降了 2%');
        const researchProof = group.articleQuote.startsWith('研究已经证实：');
        const wrongAttribution = group.articleQuote.startsWith('NBER 在讨论社会保护融资');
        if (wrongNumber && selected) return { claimId: group.claimId, status: 'UNSUPPORTED', summary: 'NBER 只能排除大于 2% 的效应。', action: '改回 2%。', important: true,
          partial: group.route === 'ledger', gapQuote: '没有测到收入和工作时长超过 0.2% 的变化。', uncoveredPoint: '无法排除大于 0.2% 的效应。', evidenceIds: [selected.id] };
        if (incomeDecline && selected) return { claimId: group.claimId, status: 'CONTRADICTED', summary: '该研究报告近似零效应和 2% 的效应上限，未测得收入下降 2%。',
          action: '恢复为研究没有测到收入和工作时长超过 2% 的变化。', important: true, partial: false, evidenceIds: [selected.id] };
        const oecd = wrongAttribution && rows.find(row => isOecd(row) && oecdPassage.test(text(row)));
        if (oecd) return { claimId: group.claimId, status: 'CONTRADICTED', summary: '这段论述来自 OECD，NBER 论文所述的是丹麦就业数据。', action: '改回 OECD。', important: true, partial: false, evidenceIds: [oecd.id] };
        if (this.variant === 'wrong-id' && index === 5 && this.requests.filter(value => value.input?.factPhase === 'verify').length === 1) {
          return { claimId: group.claimId, status: 'SUPPORTED', summary: '试用当前条目之外的编号。', action: '无需修改。', important: true, partial: false, evidenceIds: ['E005'] };
        }
        const supported = !!selected && !researchProof;
        const partial = !supported && group.route === 'ledger' && !!rows[0]?.id;
        const gapQuote = index === 0 ? group.articleQuote.split('\n\n').at(-1) : group.articleQuote;
        return { claimId: group.claimId, status: supported ? 'SUPPORTED' : 'UNSUPPORTED', summary: supported ? summary
          : researchProof && selected ? '摘录呈现该作者的判断，未提供独立实证研究。' : '送达的摘录不足以核实该具体断言。', action: supported ? '无需修改。' : '根据相应原文补证或改写。',
          important: false, partial, evidenceIds: selected ? [selected.id] : rows[0]?.id ? [rows[0].id] : [],
          ...(partial ? { gapQuote, uncoveredPoint: group.claimText, supplementQuery: this.extraction.claims[index]!.suggestedQuery } : {}) };
      }),
    };
    yield { type: 'text_delta', delta: JSON.stringify(output) };
    yield { type: 'completed', finishReason: 'stop' };
  }
}

function recordedExtraction(file: string) {
  if (file.endsWith('.json')) return JSON.parse(readFileSync(file, 'utf8')) as CompactExtraction;
  const db = new DatabaseSync(resolve(file), { readOnly: true });
  try {
    const result = db.prepare("SELECT payload_json FROM events WHERE project_id=? AND project_seq=? AND type='request.completed'").get(projectId, 589);
    assert.ok(result, 'Missing first real extraction event 589 in the given replay backup');
    const event = JSON.parse(String(result.payload_json));
    const extraction = JSON.parse(String(event.responseText)) as CompactExtraction;
    assert.equal(extraction.claims.length, 8);
    assert.ok(extraction.claims.some(claim => claim.paragraphId === 'P19'));
    assert.ok(extraction.claims.some(claim => claim.paragraphId === 'P23'));
    return extraction;
  } finally { db.close(); }
}

function historical(databasePath: string) {
  const workspacePath = resolve(databasePath, '..', '..');
  const storage = openWorkspaceStorage({ workspacePath, readOnly: true });
  try {
    const events = storage.listRunEvents(historicalRunId);
    const extraction = JSON.parse(String(at(events, 511).payload.responseText)) as Extraction;
    assert.equal(extraction.claims.length, 8);
    const prepare = resultOf<{ bodyVersionId: string; titleVersionId: string; evidenceVersionId: string; claims: { claimId: string; matchedEvidenceIds: string[] }[] }>(at(events, 513));
    const project = storage.inspectProject(projectId)!;
    assert.deepEqual([project.latestBodyVersionId, project.currentTitleVersionId, project.currentEvidenceVersionId],
      [prepare.bodyVersionId, prepare.titleVersionId, prepare.evidenceVersionId], 'Local workspace inputs have diverged from the historical run');
    const oldRequests = [509, 551, 573].map(seq => storage.getRequestSnapshot(String(at(events, seq).payload.snapshotId))!);
    const requestStats = [511, 553, 575].map((seq, index) => ({ characters: requestSize(oldRequests[index]!.request), wire: wireControls(oldRequests[index]!.normalizedPayload),
      elapsedMs: elapsed(events, seq - 1, seq), stream: at(events, seq).payload.stream, usage: at(events, seq).payload.usage }));
    const historicalSearches = events.filter(event => event.projectSeq > 513 && event.projectSeq < 578 &&
      event.type === 'search.attempt_started' && event.payload.queryDispatched === true).length;
    assert.equal(historicalSearches, 6);
    return { events, extraction, oldRequests, oldCandidates: prepare.claims.map(claim => [claim.claimId, claim.matchedEvidenceIds]), requestStats,
      historicalSearches, elapsedMs: elapsed(events, 506, 585) };
  } finally { storage.close(); }
}

async function selectedModel() {
  const path = join(process.env.APPDATA!, 'Writing Agent', 'provider.json');
  const catalog = loadDesktopProviderCatalog(path);
  const config = groupProviderConfig(catalog, 'fact_check');
  const credentials = createDefaultCredentialBroker();
  const metadata = await credentials.inspect(config.credentialRef);
  return { config, credentials, metadata };
}

function proxyProvider(provider: ModelProvider, requests: Captured[]): ModelProvider {
  let sent = 0;
  return { id: provider.id, adapterVersion: provider.adapterVersion, capabilities: provider.capabilities,
    capabilitiesFor: model => provider.capabilitiesFor(model), snapshotRequest: request => provider.snapshotRequest(request),
    stream: request => {
      const input = parseRequest(request);
      requests.push({ request, input });
      sent++;
      console.log(JSON.stringify({ liveRequest: sent, phase: input?.factPhase ?? 'collaboration', model: request.model, characters: requestSize(request) }));
      return provider.stream(request);
    },
  };
}

async function run() {
  if (mode === 'credentials') {
    const { config, metadata } = await selectedModel();
    console.log(JSON.stringify({ provider: config.providerId, model: config.model, configured: metadata.configured, persistence: metadata.persistence }));
    return;
  }
  const before = historical(sourceDb);
  const target = resolve('output/quality/fact-check-current-article', `${Date.now()}-${mode}-${randomUUID().slice(0, 8)}`);
  mkdirSync(target, { recursive: true });
  const useLiveModel = mode === 'live';
  const recorded = mode === 'offline-real-extraction' ? recordedExtraction(process.argv[4]!) : undefined;
  if (useLiveModel) console.log(JSON.stringify({ liveOutput: join(target, 'summary.json') }));
  const summaries = [];
  const variants: Variant[] = useLiveModel || recorded ? ['recheck'] : offlineVariants
    .filter(variant => process.argv[4] === undefined || variant === process.argv[4]);
  assert.ok(variants.length, 'Unknown replay variant');
  const live = useLiveModel ? await selectedModel() : undefined;
  if (live) {
    assert.equal(live.config.providerId, before.oldRequests[0]!.provider, 'Configured provider differs from the historical test');
    assert.equal(live.config.model, before.oldRequests[0]!.model, 'Configured model differs from the historical test');
    assert.ok(live.metadata.configured, 'The desktop credentials for the historical provider are unavailable');
  }
  let network = 0;
  let stubbedSearches: string[] | undefined;
  const savedFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    if (live && url.origin === new URL(live.config.baseURL).origin) return savedFetch(input, init);
    if (stubbedSearches && url.href === 'https://api.tavily.com/search') {
      const { query } = JSON.parse(String(init?.body));
      assert.equal(typeof query, 'string');
      stubbedSearches.push(query);
      return Response.json({ results: [] });
    }
    network++;
    throw Error('No external search is permitted in this replay');
  };
  const source = new DatabaseSync(sourceDb, { readOnly: true });
  try {
    for (const variant of variants) {
      stubbedSearches = !live && !recorded ? [] : undefined;
      const workspacePath = join(target, variant);
      mkdirSync(join(workspacePath, '.writing-agent'), { recursive: true });
      const databasePath = join(workspacePath, '.writing-agent', 'workspace.sqlite3');
      await backup(source, databasePath);
      const storage = openWorkspaceStorage({ workspacePath });
      const abort = new AbortController();
      const timeout = setTimeout(() => abort.abort(), live ? 720_000 : 120_000);
      timeout.unref();
      try {
        const extraction = structuredClone(before.extraction);
        const fake = new ReplayProvider(variant, extraction, recorded);
        const requests = fake.requests;
        const provider = live ? proxyProvider(createConfiguredProvider(live.config, live.credentials), requests) : fake;
        alterCopy(databasePath, variant, extraction, storage, before.events);
        const project = storage.inspectProject(projectId)!;
        const immutableInput = [project.latestBodyVersionId, project.currentTitleVersionId, project.currentEvidenceVersionId]
          .map(id => id ? storage.getArtifactVersion(id)?.contentHash : null);
        const sessionId = storage.getRun(historicalRunId)!.sessionId;
        const start = performance.now();
        const lastSeq = storage.listEvents(projectId).at(-1)!.projectSeq;
        const searchConfigured = !live && !recorded && (variant === 'recheck' || variant === 'collaboration' || variant === 'deleted');
        const app = new WritingApplicationService({ storage, provider, factSearchConfiguration: () => ({
          parallelEnabled: false, tavilyEnabled: searchConfigured,
          authorizationMode: 'enabled_services', getTavilyKey: async () => 'offline-fixture',
        }) });
        const options = { projectId, sessionId, model: live?.config.model ?? 'offline', parameters: before.oldRequests[1]!.request.parameters,
          expectedProjectRevision: project.revision, operationId: `article-replay-${variant}`, signal: abort.signal };
        const entry = variant === 'collaboration' ? null : app.enterFactCheck({ ...options, mode: 'recheck' });
        const handle = variant === 'collaboration' ? app.resumeDraft({ ...options, runId: historicalRunId, decision: 'resume',
          expectedBriefVersionId: project.currentBriefVersionId!, userInstruction: '标题已确认，请继续核查当前稿件' })
          : entry ? entry.handle : app.startFactCheck(options);
        assert.ok(handle, `No handle for ${variant}`);
        assert.equal(handle.runId === historicalRunId, variant === 'collaboration');
        const terminal = await handle.result;
        const events = storage.listRunEvents(handle.runId).filter(event => event.projectSeq > lastSeq);
        const report = completed(events, 'submit_fact_check').at(-1);
        if (variant === 'collaboration') {
          assert.ok(completed(events, 'director_decide').some(event =>
            resultOf<{ collaboration?: { stage: string } }>(event).collaboration?.stage === 'fact_check'));
        }
        const first = requests.find(value => value.input?.factPhase === 'verify');
        const prepare = completed(events, 'prepare_fact_check').at(-1);
        const firstDispatch = events.find(event => event.type === 'request.dispatch_attempted' && event.payload.actor === 'fact_check');
        const searchCalls = events.filter(event => event.type === 'tool.requested' && event.payload.toolName === 'search_fact_sources').length;
        const searchesBeforeFirstJudgment = events.filter(event => event.type === 'tool.requested' && event.payload.toolName === 'search_fact_sources' && event.projectSeq < (firstDispatch?.projectSeq ?? Infinity)).length;
        const e004Refs = first?.input?.claims.flatMap(group => group.evidence.filter(row => row.id === 'E004').map(row => row.ref ?? row.id!)) ?? [];
        const summary = { variant, status: storage.getRun(handle.runId)?.status, stopReason: storage.getRun(handle.runId)?.stopReason,
          elapsedMs: Math.round(performance.now() - start), searchCalls, searchesBeforeFirstJudgment, modelCalls: requests.length, network,
          externalSearchConfigured: searchConfigured,
          stubbedSearches,
          requestStats: requests.map(value => ({ phase: value.input?.factPhase ?? 'collaboration', model: value.request.model, characters: requestSize(value.request),
            parameters: value.request.parameters, ...(live && value.request.model !== 'offline' ? { wire: wireControls(provider.snapshotRequest(value.request).normalizedPayload) } : {}) })),
          requestEvents: events.filter(event => event.type === 'request.completed').map(event => {
            const dispatched = events.find(value => value.type === 'request.dispatch_attempted' && value.payload.requestId === event.payload.requestId);
            return { phase: dispatched?.payload.actor, elapsedMs: dispatched && elapsed(events, dispatched.projectSeq, event.projectSeq), stream: event.payload.stream, usage: event.payload.usage };
          }),
          failureCodes: events.filter(event => event.type === 'tool.failed').map(event => (event.payload.result as { error?: { code?: string } })?.error?.code),
          preparation: prepare && resultOf<{ claims: Group[] }>(prepare).claims.map(claim => [claim.claimId, claim.matchedEvidenceIds]),
          delivered: first?.input?.claims.map(group => [group.claimId, group.route, group.evidence.map(row => row.id)]), snapshotId: report && resultOf<{ snapshotId: string }>(report).snapshotId,
          e004SourceCount: new Set(e004Refs).size,
          e004References: e004Refs.length,
          e004ExcerptCopies: first && first.request.messages.map(message => message.content).join('\n').split('ruling out effects larger than 2%').length - 1,
        };
        const saved = summary.snapshotId && storage.getFactCheckAssessment(summary.snapshotId);
        const output = { ...summary, assessmentStatus: saved ? saved.status : undefined,
          saved: saved && saved.payload.claims.map(claim => [claim.claimId, claim.status, claim.matchedEvidenceId, claim.verificationMethod]),
          ...(live && saved ? { findings: saved.payload.claims.map(claim => ({ claimId: claim.claimId, claimText: claim.claimText,
            evidenceSummary: claim.evidenceSummary, recommendedAction: claim.recommendedAction })) } : {}) };
        summaries.push(output);
        writeFileSync(join(target, 'summary.json'), JSON.stringify({ old: { elapsedMs: before.elapsedMs, searches: before.historicalSearches,
          candidates: before.oldCandidates, requests: before.requestStats }, runs: summaries }, null, 2));
        assert.ok(first?.input, `${variant}: missing verification request (${summary.stopReason})`);
        assert.ok(saved, `${variant}: missing saved assessment (${summary.stopReason})`);
        const baseline = variant === 'recheck' || variant === 'collaboration';
        if (baseline && !live && !recorded) {
          assert.equal(first.input.claims.length, 8);
          assert.ok(first.input.claims.every(group => group.evidence.length), 'All eight recorded claims should have local candidates');
          for (const [index, group] of first.input.claims.entries()) {
            const candidates = reads(group, first.input.sources);
            const correct = candidates.some(row => (index === 7 ? isOecd(row) || row.id === expectedSources[index] && oecdPassage.test(row.source_quote ?? '') : row.id === expectedSources[index]) ||
              index < 3 && row.localKind === 'material' && row.sourceLabel === '后 AI 时代最重要的问题' ||
              index === 3 && row.localKind === 'research' && (/May\s*\/?\s*2025.{0,40}Generative AI and Jobs/isu.test(row.text ?? '') ||
                /bundle of tasks[\s\S]+task automation might, or might not lead to job automation/iu.test(row.text ?? '')));
            assert.ok(correct, `${group.claimId} must receive a locally relevant source`);
          }
          assert.equal(searchesBeforeFirstJudgment, 0);
          assert.deepEqual(stubbedSearches, [], 'All eight recorded facts have local sources, including any supplemental judgment');
          assert.ok(saved.payload.claims.every(claim => claim.status === 'SUPPORTED'), 'Each verdict needs the actual qualified passage');
          assert.equal(summary.e004SourceCount, 1);
          assert.ok(summary.e004References >= 3);
          assert.equal(summary.e004ExcerptCopies, 1);
          assert.ok(first.input.sources?.[e004Refs[0]!]?.source_quote?.includes('ruling out effects larger than 2%'));
          assert.ok(requestSize(first.request) < before.requestStats[1]!.characters);
          assert.equal(saved.payload.claims.length, 8);
          assert.ok(saved.payload.claims.slice(0, 3).every(claim => claim.status === 'SUPPORTED' && claim.sourceReference?.includes('mp.weixin.qq.com')),
            'The three attributed remarks must be backed by the saved original article');
          assert.deepEqual(saved.payload.claims.slice(4, 7).map(claim => [claim.status, claim.matchedEvidenceId, claim.verificationMethod]),
            Array.from({ length: 3 }, () => ['SUPPORTED', 'E004', 'material_comparison']));
          assert.ok(saved.payload.claims.slice(4, 7).every(claim => claim.sourceReference?.includes('nber.org') && !claim.verificationRecordIds?.length));
        }
        if (recorded) {
          assert.equal(requests.filter(value => value.input?.factPhase === 'extract').length, 1);
          assert.deepEqual(summary.failureCodes, []);
          assert.equal(first.input.claims.length, recorded.claims.length);
          assert.deepEqual(first.input.claims.map(group => group.claimText), recorded.claims.map(claim => claim.claimText));
          assert.ok(resultOf<{ claims: Group[] }>(prepare!).claims.every(claim => claim.articleQuote.length > 0));
          assert.ok(first.input.claims.filter(group => group.evidence.length).length >= 3);
          assert.equal(saved.payload.claims.length, 8);
        }
        if (variant === 'deleted') {
          assert.equal(searchesBeforeFirstJudgment, 0);
          assert.ok(first.input.claims.slice(4, 7).every(group => reads(group, first.input!.sources).every(row => row.id !== 'E004')));
          assert.ok(saved.payload.claims.slice(4, 7).every(claim => claim.status === 'UNSUPPORTED'));
          assert.ok(stubbedSearches?.length && stubbedSearches.every(query => /NBER|Denmark|Danish|丹麦/iu.test(query)));
          const searchedClaimIds = events.filter(event => event.type === 'tool.requested' && event.payload.toolName === 'search_fact_sources')
            .flatMap(event => (event.payload.arguments as { claimIds: string[] }).claimIds);
          assert.deepEqual([...new Set(searchedClaimIds)].sort(), ['C005', 'C006', 'C007']);
        }
        if (variant === 'wrong-id') {
          assert.ok(!first.input.claims[5]?.evidence.some(row => row.id === 'E005'));
          assert.deepEqual(summary.failureCodes, ['FACT_EVIDENCE_GROUP_INVALID']);
          const claim = saved.payload.claims[5]!;
          assert.notEqual(claim.matchedEvidenceId, 'E005');
          assert.ok(claim.status === 'UNSUPPORTED' || claim.sourceReference?.includes('nber.org'));
        }
        if (variant === 'wrong-number') assert.notEqual(saved.payload.claims[6]?.status, 'SUPPORTED');
        if (variant === 'wrong-attribution') assert.notEqual(saved.payload.claims[7]?.status, 'SUPPORTED');
        if (variant === 'wrong-income-direction') assert.notEqual(saved.payload.claims[6]?.status, 'SUPPORTED');
        if (variant === 'wrong-author-assertion') assert.notEqual(saved.payload.claims[1]?.status, 'SUPPORTED');
        if (variant === 'research-scope') {
          assert.deepEqual([saved.payload.claims[5]?.status, saved.payload.claims[5]?.matchedEvidenceId], ['SUPPORTED', 'E004']);
          assert.equal(summary.searchCalls, 0);
        }
        const after = storage.inspectProject(projectId)!;
        assert.equal(after.currentFactSnapshotId, summary.snapshotId);
        assert.deepEqual([after.latestBodyVersionId, after.currentTitleVersionId, after.currentEvidenceVersionId]
          .map(id => id ? storage.getArtifactVersion(id)?.contentHash : null), immutableInput);
        assert.equal(network, 0);
        assert.ok(terminal.ok || storage.getRun(handle.runId)?.status === 'waiting_user');
        console.log(JSON.stringify(output));
      } finally {
        clearTimeout(timeout);
        try {
          if (live) {
            const newlyStarted = storage.listEvents(projectId).filter(e => e.projectSeq > before.events.at(-1)!.projectSeq && e.type === 'request.completed');
            writeFileSync(join(target, 'model-responses.json'), JSON.stringify(newlyStarted.map(e => ({
              seq: e.projectSeq, text: e.payload.responseText, usage: e.payload.usage
            })), null, 2));
          }
        } finally {
          storage.close();
          for (const suffix of ['', '-wal', '-shm']) rmSync(databasePath + suffix, { force: true });
        }
      }
    }
    console.log(join(target, 'summary.json'));
  } finally {
    source.close();
    globalThis.fetch = savedFetch;
  }
}

await run();
