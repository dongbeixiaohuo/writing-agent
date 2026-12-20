import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  ModelProviderBase,
  normalizeToolArguments,
  parseToolRawArguments,
  type ModelRequest,
  type ProviderStreamEvent,
} from '../src/index.js';
import { AgentRuntime } from '../../agent/src/index.js';
import { ToolRegistry, ToolExecutionFault, type ToolDefinition } from '../../tools/src/index.js';
import { openWorkspaceStorage } from '../../../storage/src/index.js';
import { parseEvidenceLedger } from '../../../writing-core/src/index.js';
import { prepareResearchEvidence } from '../../../application/src/research-evidence.js';
import { factEvidenceCatalog } from '../../../application/src/fact-context.js';
import { stageArtifactContext } from '../../../application/src/agent-context.js';

function createRuntimeFixture(
  provider: ModelProviderBase,
  tools: readonly ToolDefinition<any, any>[],
  completeToolNames: readonly string[] = [],
) {
  const dir = mkdtempSync(join(tmpdir(), 'wa-tool-ft-'));
  const storage = openWorkspaceStorage({ workspacePath: dir });
  storage.createProject({
    projectId: 'p1',
    operationId: 'create-p1',
    name: '工具容错测试',
    mode: 'quick',
    actor: { kind: 'user', id: 'tester' },
  });
  const runtime = new AgentRuntime({
    provider,
    sessions: storage,
    tools: ToolRegistry.create(tools),
    ...(completeToolNames.length
      ? {
          completeAfterTool: (result) =>
            result.ok && completeToolNames.includes(result.toolName)
              ? { content: 'done', artifactVersionId: 'done-v1' }
              : null,
        }
      : {}),
  });
  return {
    storage,
    runtime,
    close() {
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('统一工具调用容错机制（Schema 驱动归一化 + 有界恢复 + 辅助工具降级）', () => {
  it('安全修复常见非语义格式偏差：整数字符串、可空字面量、双重 JSON 编码、空对象与可选 null', () => {
    const schema = {
      type: 'object',
      properties: {
        beforeSequence: { type: ['integer', 'null'], minimum: 1 },
        maxChars: { type: 'integer', minimum: 1, maximum: 20000 },
        includeDraft: { type: 'boolean' },
        matchedEvidenceId: { type: ['string', 'null'], minLength: 1 },
        suggestedProjectName: { type: 'string', minLength: 2, maxLength: 24 },
        proposal: {
          anyOf: [
            {
              type: 'object',
              properties: {
                brief: { type: 'object', properties: { topic: { type: 'string' } }, required: ['topic'] },
              },
              required: ['brief'],
            },
            { type: 'null' },
          ],
        },
        confirmation: {
          anyOf: [
            { type: 'object', properties: { proposalVersionId: { type: 'string' } }, required: ['proposalVersionId'] },
            { type: 'null' },
          ],
        },
      },
      required: [],
      additionalProperties: false,
    };

    // 空字符串参数在无必填项对象 schema 下安全转为 {}
    assert.deepEqual(parseToolRawArguments('', schema), { ok: true, value: {}, unwrapped: true });

    // 双重编码根对象字符串安全解包
    const doubleRoot = parseToolRawArguments(JSON.stringify(JSON.stringify({ beforeSequence: '138' })), schema);
    assert.equal(doubleRoot.ok, true);
    if (doubleRoot.ok) {
      assert.deepEqual(doubleRoot.value, { beforeSequence: '138' });
      assert.equal(doubleRoot.unwrapped, true);
    }

    const normalized = normalizeToolArguments(
      {
        beforeSequence: '138',
        maxChars: '99999',
        includeDraft: 'true',
        matchedEvidenceId: 'null',
        suggestedProjectName: null,
        proposal: JSON.stringify({ brief: { topic: '哈尔滨病猪事件' } }),
        confirmation: {},
      },
      schema,
    );
    assert.deepEqual(normalized, {
      beforeSequence: 138,
      maxChars: 20000,
      includeDraft: true,
      matchedEvidenceId: null,
      proposal: { brief: { topic: '哈尔滨病猪事件' } },
      confirmation: null,
    });
  });

  it('不猜测语义冲突：非法数字、字符串字段收到数字、缺少必填、多余未知字段均保持拒绝', async () => {
    class BadArgsProvider extends ModelProviderBase {
      readonly requests: ModelRequest[] = [];
      #turn = 0;
      constructor(private readonly payloads: readonly string[]) {
        super('bad-args', '1', { protocol: 'mock', tools: 'supported', streaming: 'supported', usage: 'reported' });
      }
      protected async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
        this.requests.push(structuredClone(request));
        const raw = this.payloads[this.#turn++] ?? '{}';
        yield { type: 'tool_call_delta', index: 0, id: `call-${this.#turn}`, name: 'save_note', argumentsDelta: raw };
        yield { type: 'completed', finishReason: 'tool_calls' };
      }
    }

    const executed: unknown[] = [];
    const saveNote: ToolDefinition<{ title: string; count: number }, { ok: true }> = {
      name: 'save_note',
      version: '1.0.0',
      description: 'Save a note with strict schema.',
      effect: 'local_idempotent',
      permissions: ['note:write'],
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string', minLength: 1 },
          count: { type: 'integer', minimum: 1 },
        },
        required: ['title', 'count'],
        additionalProperties: false,
      },
      execute(args) {
        executed.push(args);
        return { ok: true };
      },
    };

    // 1) 数字传给字符串字段 -> 拒绝
    // 2) 缺必填字段 + 多余字段 -> 拒绝
    // 3) 浮点字符串 "1.5" 传给整数字段 -> 拒绝并终止（不超过有界纠正次数）
    const provider = new BadArgsProvider([
      JSON.stringify({ title: 42, count: 1 }),
      JSON.stringify({ count: 1, extraField: 'forbidden' }),
      JSON.stringify({ title: '正确标题', count: '1.5' }),
    ]);
    const f = createRuntimeFixture(provider, [saveNote]);
    try {
      const result = await f.runtime.start({
        projectId: 'p1',
        expectedBodyVersionId: null,
        purpose: 'test:strict-schema',
        model: 'mock',
        systemPrompt: '调用 save_note',
        userMessage: '保存一条记录',
        parameters: { toolChoice: 'required' },
        grantedPermissions: ['note:write'],
        budget: { maxModelRequests: 6, maxToolCalls: 4, maxRetriesPerRequest: 1, maxMajorRevisions: 0 },
      }).result;
      assert.equal(result.ok, false);
      if (!result.ok) assert.equal(result.error.code, 'MODEL_RESPONSE_INVALID');
      assert.equal(f.storage.getRun(result.runId)?.stopReason, 'MODEL_RESPONSE_INVALID');
      assert.equal(executed.length, 0);
      assert.equal(provider.requests.length, 3);
      // 验证纠错反馈明确指出了出错工具、字段路径和全量提交提示
      const retryPrompt = provider.requests[1]!.messages.at(-1)!.content;
      assert.match(retryPrompt, /save_note/u);
      assert.match(retryPrompt, /title/u);
      assert.match(retryPrompt, /不是差异补丁/u);
    } finally {
      f.close();
    }
  });

  it('EMPTY_TOOL_FINISH 通用有界恢复：首次空工具结束自动提醒重发并成功，连续失败不会死循环', async () => {
    class EmptyFinishProvider extends ModelProviderBase {
      calls = 0;
      constructor(private readonly failCount: number) {
        super('empty-finish', '1', { protocol: 'mock', tools: 'supported', streaming: 'supported', usage: 'reported' });
      }
      protected async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
        this.calls++;
        if (this.calls <= this.failCount) {
          yield { type: 'response_activity', phase: 'reasoning' };
          yield { type: 'completed', finishReason: 'tool_calls' };
          return;
        }
        yield {
          type: 'tool_call_delta',
          index: 0,
          id: `call-${this.calls}`,
          name: 'finish_step',
          argumentsDelta: JSON.stringify({ summary: '已完成提交' }),
        };
        yield { type: 'completed', finishReason: 'tool_calls' };
      }
    }

    let savedSummary = '';
    const finishStep: ToolDefinition<{ summary: string }, { saved: string }> = {
      name: 'finish_step',
      version: '1.0.0',
      description: 'Finish step.',
      effect: 'local_idempotent',
      permissions: ['step:write'],
      inputSchema: {
        type: 'object',
        properties: { summary: { type: 'string', minLength: 1 } },
        required: ['summary'],
        additionalProperties: false,
      },
      execute(args) {
        savedSummary = args.summary;
        return { saved: args.summary };
      },
    };

    // 首次空工具结束 -> 自动恢复成功
    const p1 = new EmptyFinishProvider(1);
    const f1 = createRuntimeFixture(p1, [finishStep], ['finish_step']);
    try {
      const res1 = await f1.runtime.start({
        projectId: 'p1',
        expectedBodyVersionId: null,
        purpose: 'test:empty-recover',
        model: 'mock',
        systemPrompt: '调用 finish_step',
        userMessage: '提交结果',
        parameters: { toolChoice: 'required' },
        grantedPermissions: ['step:write'],
        budget: { maxModelRequests: 4, maxToolCalls: 2, maxRetriesPerRequest: 1, maxMajorRevisions: 0 },
      }).result;
      assert.equal(res1.ok, true, JSON.stringify(res1));
      assert.equal(p1.calls, 2);
      assert.equal(savedSummary, '已完成提交');
    } finally {
      f1.close();
    }

    // 连续 2 次空工具结束 -> 有界终止，不无限重试
    const p2 = new EmptyFinishProvider(5);
    const f2 = createRuntimeFixture(p2, [finishStep], ['finish_step']);
    try {
      const res2 = await f2.runtime.start({
        projectId: 'p1',
        expectedBodyVersionId: null,
        purpose: 'test:empty-bounded',
        model: 'mock',
        systemPrompt: '调用 finish_step',
        userMessage: '提交结果',
        parameters: { toolChoice: 'required' },
        grantedPermissions: ['step:write'],
        budget: { maxModelRequests: 6, maxToolCalls: 2, maxRetriesPerRequest: 1, maxMajorRevisions: 0 },
      }).result;
      assert.equal(res2.ok, false);
      if (!res2.ok) assert.equal(res2.error.code, 'MODEL_RESPONSE_INVALID');
      assert.equal(f2.storage.getRun(res2.runId)?.stopReason, 'MODEL_RESPONSE_INVALID');
      assert.equal(p2.calls, 2, 'EMPTY_TOOL_FINISH 仅自动重试一次，不无限循环');
    } finally {
      f2.close();
    }
  });

  it('可选只读辅助工具重复参数错误时自动降级放行主任务，不拖垮整轮运行', async () => {
    class StickyHelperProvider extends ModelProviderBase {
      readonly requests: ModelRequest[] = [];
      #turn = 0;
      constructor() {
        super('sticky-helper', '1', { protocol: 'mock', tools: 'supported', streaming: 'supported', usage: 'reported' });
      }
      protected async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
        this.requests.push(structuredClone(request));
        this.#turn++;
        // 前两次持续用非法参数调用可选只读辅助工具 read_conversation_history
        if (this.#turn <= 2) {
          yield {
            type: 'tool_call_delta',
            index: 0,
            id: `call-${this.#turn}`,
            name: 'read_conversation_history',
            argumentsDelta: JSON.stringify({ beforeSequence: 'not-a-number' }),
          };
          yield { type: 'completed', finishReason: 'tool_calls' };
          return;
        }
        // 第三次时辅助工具已被降级移出，模型直接完成主工具 respond_author
        yield {
          type: 'tool_call_delta',
          index: 0,
          id: `call-${this.#turn}`,
          name: 'respond_author',
          argumentsDelta: JSON.stringify({ reply: '已依据当前上下文直接回答你的问题。' }),
        };
        yield { type: 'completed', finishReason: 'tool_calls' };
      }
    }

    let finalReply = '';
    const readHistory: ToolDefinition<{ beforeSequence?: number | null }, { items: never[] }> = {
      name: 'read_conversation_history',
      version: '1.0.0',
      description: 'Optional read-only history helper.',
      effect: 'read_only',
      permissions: ['author:read'],
      inputSchema: {
        type: 'object',
        properties: { beforeSequence: { type: ['integer', 'null'], minimum: 1 } },
        additionalProperties: false,
      },
      execute: () => ({ items: [] }),
    };
    const respondAuthor: ToolDefinition<{ reply: string }, { reply: string }> = {
      name: 'respond_author',
      version: '1.0.0',
      description: 'Primary reply tool.',
      effect: 'local_idempotent',
      permissions: ['author:respond'],
      inputSchema: {
        type: 'object',
        properties: { reply: { type: 'string', minLength: 1 } },
        required: ['reply'],
        additionalProperties: false,
      },
      execute(args) {
        finalReply = args.reply;
        return { reply: args.reply };
      },
    };

    const provider = new StickyHelperProvider();
    const f = createRuntimeFixture(provider, [readHistory, respondAuthor], ['respond_author']);
    try {
      const result = await f.runtime.start({
        projectId: 'p1',
        expectedBodyVersionId: null,
        purpose: 'test:optional-helper-degrade',
        model: 'mock',
        systemPrompt: '回答作者问题',
        userMessage: '请说明当前稿件的问题',
        parameters: { toolChoice: 'required' },
        grantedPermissions: ['author:read', 'author:respond'],
        budget: { maxModelRequests: 6, maxToolCalls: 4, maxRetriesPerRequest: 1, maxMajorRevisions: 0 },
      }).result;
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(finalReply, '已依据当前上下文直接回答你的问题。');
      assert.equal(provider.requests.length, 3);
      assert.equal(
        provider.requests[2]!.tools?.some(t => t.name === 'read_conversation_history'),
        false,
        '降级后第三次请求不再暴露出错的可选只读工具',
      );
      assert.match(provider.requests[2]!.messages.at(-1)!.content, /已跳过该读取|请勿再调用/u);
    } finally {
      f.close();
    }
  });

  it('工具执行成功但持久化失败时如实报错且不伪造成功；超时与网络中断安全暂停', async () => {
    class PersistFailProvider extends ModelProviderBase {
      constructor() {
        super('pf', '1', { protocol: 'mock', tools: 'supported', streaming: 'supported', usage: 'reported' });
      }
      protected async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
        yield {
          type: 'tool_call_delta',
          index: 0,
          id: `${request.requestId}-1`,
          name: 'commit_stage',
          argumentsDelta: JSON.stringify({ content: '新稿内容' }),
        };
        yield { type: 'completed', finishReason: 'tool_calls' };
      }
    }

    const commitStage: ToolDefinition<{ content: string }, { saved: true }> = {
      name: 'commit_stage',
      version: '1.0.0',
      description: 'Write stage artifact.',
      effect: 'local_idempotent',
      permissions: ['workflow:submit'],
      inputSchema: {
        type: 'object',
        properties: { content: { type: 'string', minLength: 1 } },
        required: ['content'],
        additionalProperties: false,
      },
      execute() {
        throw new ToolExecutionFault('BASE_VERSION_CONFLICT', '模拟持久化写入冲突：磁盘或版本已变化', false);
      },
    };

    const f1 = createRuntimeFixture(new PersistFailProvider(), [commitStage]);
    try {
      const res = await f1.runtime.start({
        projectId: 'p1',
        expectedBodyVersionId: null,
        purpose: 'test:persist-fail',
        model: 'mock',
        systemPrompt: '保存阶段',
        userMessage: '保存',
        parameters: { toolChoice: 'required' },
        grantedPermissions: ['workflow:submit'],
        budget: { maxModelRequests: 3, maxToolCalls: 2, maxRetriesPerRequest: 0, maxMajorRevisions: 0 },
      }).result;
      assert.equal(res.ok, false);
      assert.equal(f1.storage.inspectProject('p1')!.latestBodyVersionId, null, '保存失败时不得写入残缺正文');
    } finally {
      f1.close();
    }

    // 超时场景：安全进入 UNKNOWN_EXTERNAL_OUTCOME，不重复写入
    class TimeoutProvider extends ModelProviderBase {
      constructor() {
        super('to', '1', { protocol: 'mock', tools: 'supported', streaming: 'supported', usage: 'reported' });
      }
      protected async *providerStream(): AsyncIterable<ProviderStreamEvent> {
        yield {
          type: 'error',
          error: {
            code: 'TIMEOUT',
            message: 'stream idle timeout',
            retryable: false,
            transport: { phase: 'stream_idle', timeoutMs: 30000, elapsedMs: 31000, firstResponseMs: 500, lastActivityMs: 1000 },
          },
        };
      }
    }
    const f2 = createRuntimeFixture(new TimeoutProvider(), [commitStage]);
    try {
      const res = await f2.runtime.start({
        projectId: 'p1',
        expectedBodyVersionId: null,
        purpose: 'test:timeout',
        model: 'mock',
        systemPrompt: '保存阶段',
        userMessage: '保存',
        parameters: {},
        grantedPermissions: ['workflow:submit'],
        budget: { maxModelRequests: 2, maxToolCalls: 2, maxRetriesPerRequest: 1, maxMajorRevisions: 0 },
      }).result;
      assert.equal(res.ok, false);
      assert.equal(f2.storage.getRun(res.runId)?.stopReason, 'UNKNOWN_EXTERNAL_OUTCOME');
      assert.equal(f2.storage.getRun(res.runId)?.status, 'waiting_user');
    } finally {
      f2.close();
    }
  });

  it('证据编号 E042 协议兼容回归：标准写法、替代拼写、冲突隔离与提纲/核查回读', () => {
    const baseSource = {
      source_id: 'S1',
      source_title: '哈尔滨动物检疫监督通报',
      source_publisher: '官方通报',
      accessed_at: '2026-12-19',
      source_url: 'https://example.gov.cn/quarantine-report',
    };
    const makePlan = (decisionKey: 'evidenceId' | 'evidence_id') => ({
      angles: [
        {
          id: 'A1',
          readerProblem: '为什么同一检验员连签合格证？',
          readerGain: '看清产地检疫签发与屠宰抽检脱节的真实环节。',
          angle: '从同一检验员连签多张合格证与抽检阳性并存切入。',
          supportingEvidenceIds: ['E042'],
        },
      ],
      selectedAngleId: 'A1',
      selectionReason: '直接切中监管失守矛盾。',
      materialDecisions: [{ [decisionKey]: 'E042', decision: 'use', reason: '核心矛盾证据' }],
      gaps: [],
    });

    // 1) 标准拼写：claims[].evidence_id + editorialPlan.materialDecisions[].evidenceId
    const standard = prepareResearchEvidence(
      JSON.stringify({
        sources: [baseSource],
        claims: [
          {
            source_id: 'S1',
            evidence_id: 'E042',
            claim_type: 'other',
            claim_text: '同一检验员连续签发多份检疫合格证，同期抽检检出疫病',
            source_quote: '同一检验员连续签发多份检疫合格证明',
            reliability: 'high',
            use_boundary: '限通报涉及批次',
            verification_status: 'verified_external',
          },
        ],
        notes: '',
        editorialPlan: makePlan('evidenceId'),
      }),
      { requirePlan: true, confirmedDirection: false },
    );
    const stdLedger = parseEvidenceLedger(standard.content);
    assert.equal(stdLedger.evidenceIds.has('E042'), true);

    // 2) 兼容替代拼写：claims[].evidenceId + editorialPlan.materialDecisions[].evidence_id
    const alias = prepareResearchEvidence(
      JSON.stringify({
        sources: [baseSource],
        claims: [
          {
            source_id: 'S1',
            evidenceId: 'E042',
            claim_type: 'other',
            claim_text: '同一检验员连续签发多份检疫合格证，同期抽检检出疫病',
            source_quote: '同一检验员连续签发多份检疫合格证明',
            reliability: 'high',
            use_boundary: '限通报涉及批次',
            verification_status: 'verified_external',
          },
        ],
        notes: '',
        editorialPlan: makePlan('evidence_id'),
      }),
      { requirePlan: true, confirmedDirection: false },
    );
    const aliasLedger = parseEvidenceLedger(alias.content);
    assert.equal(aliasLedger.evidenceIds.has('E042'), true);

    // 提纲与事实核查均能按 E042 回读同一条材料
    const outlineView = stageArtifactContext('outline', [{ id: 'ev-1', kind: 'evidence', content: alias.content }]);
    const outlineText = JSON.stringify(outlineView.artifacts[0]!.content);
    assert.match(outlineText, /E042/u);
    assert.match(outlineText, /同一检验员连续签发多份检疫合格证明/u);
    const factCatalog = factEvidenceCatalog(alias.content) as { claimRows?: unknown[][] };
    assert.equal(factCatalog.claimRows?.some(row => row[0] === 'E042'), true);

    // 3) 冲突拼写隔离：仅隔离冲突条目，不得把冲突编号 E042 / E099 重新分配给其他材料
    const conflict = prepareResearchEvidence(
      JSON.stringify({
        sources: [baseSource],
        claims: [
          {
            source_id: 'S1',
            evidence_id: 'E042',
            evidenceId: 'E099',
            claim_type: 'other',
            claim_text: '冲突编号条目',
            source_quote: '冲突原句',
            reliability: 'high',
            use_boundary: '测试',
            verification_status: 'verified_external',
          },
          {
            source_id: 'S1',
            evidence_id: 'E043',
            claim_type: 'other',
            claim_text: '正常保留条目',
            source_quote: '随机抽检下水检出疫病',
            reliability: 'high',
            use_boundary: '限通报批次',
            verification_status: 'verified_external',
          },
          {
            source_id: 'S1',
            claim_type: 'other',
            claim_text: '未带编号需自动分配的条目',
            source_quote: '已启动约谈与专项整顿',
            reliability: 'high',
            use_boundary: '限通报范围',
            verification_status: 'verified_external',
          },
        ],
        notes: '',
      }),
      { requirePlan: false, confirmedDirection: false },
    );
    const conflictLedger = parseEvidenceLedger(conflict.content);
    assert.equal(conflict.omittedClaims, 1, '仅隔离 1 条冲突条目');
    assert.equal(conflictLedger.evidenceIds.has('E043'), true, '同批正常条目 E043 完好保留');
    assert.equal(conflictLedger.evidenceIds.has('E042'), false, '冲突编号 E042 不得被重新分配给其他材料');
    assert.equal(conflictLedger.evidenceIds.has('E099'), false, '冲突编号 E099 不得被重新分配给其他材料');
    assert.equal(conflictLedger.evidenceIds.size, 2);
  });

  it('S4: submit_fact_check 顶层缺失、嵌套缺失与类型错误均给出完整路径和真实受影响编号，且不泄露正文或臆造编号', async () => {
    const { extractModelFailureEvidence, modelServiceFailure } = await import('../../../client-bridge/src/run-failure-explanation.js');
    const factTool: ToolDefinition<{ claims: { claimId: string; evidenceId?: string; risk: 'red' | 'yellow' | 'green'; location: string }[] }, { ok: true }> = {
      name: 'submit_fact_check',
      version: '1.0.0',
      description: 'Submit fact check claims.',
      effect: 'local_idempotent',
      permissions: ['fact:write'],
      inputSchema: {
        type: 'object',
        properties: {
          claims: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                claimId: { type: 'string' },
                evidenceId: { type: 'string' },
                risk: { type: 'string', enum: ['red', 'yellow', 'green'] },
                location: { type: 'string' },
              },
              required: ['claimId', 'risk', 'location'],
              additionalProperties: false,
            },
          },
        },
        required: ['claims'],
        additionalProperties: false,
      },
      execute: () => ({ ok: true }),
    };

    const cases = [
      {
        name: 'missingRoot',
        payload: { notes: 'SECRET_ARTICLE_PROSE_SHOULD_NOT_LEAK' },
        expectedField: 'claims',
        expectedRefs: [] as string[],
      },
      {
        name: 'missingNested',
        payload: { claims: [{ claimId: 'C003', evidenceId: 'E042', location: '第二段' }] },
        expectedField: 'claims[0].risk',
        expectedRefs: ['C003', 'E042'],
      },
      {
        name: 'wrongType',
        payload: { claims: [{ claimId: 'C003', evidenceId: 'E042', risk: 'red', location: 404 }] },
        expectedField: 'claims[0].location',
        expectedRefs: ['C003', 'E042'],
      },
    ];

    class S4FactArgsProvider extends ModelProviderBase {
      readonly requests: ModelRequest[] = [];
      private idx = 0;
      constructor(private readonly payloads: readonly string[]) {
        super('s4-fact-args', '1', { protocol: 'mock', tools: 'supported', streaming: 'supported', usage: 'reported' });
      }
      protected async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
        this.requests.push(structuredClone(request));
        const delta = this.payloads[Math.min(this.idx++, this.payloads.length - 1)]!;
        yield { type: 'tool_call_delta', index: 0, id: `s4-${this.idx}`, name: 'submit_fact_check', argumentsDelta: delta };
        yield { type: 'completed', finishReason: 'tool_calls' };
      }
    }

    for (const c of cases) {
      const provider = new S4FactArgsProvider([
        JSON.stringify(c.payload),
        JSON.stringify(c.payload),
        JSON.stringify(c.payload),
      ]);
      const f = createRuntimeFixture(provider, [factTool]);
      try {
        const res = await f.runtime.start({
          projectId: 'p1',
          expectedBodyVersionId: null,
          purpose: `test:s4:${c.name}`,
          model: 'mock',
          systemPrompt: '调用 submit_fact_check',
          userMessage: '提交核查结果',
          parameters: { toolChoice: 'required' },
          grantedPermissions: ['fact:write'],
          budget: { maxModelRequests: 4, maxToolCalls: 4, maxRetriesPerRequest: 0, maxMajorRevisions: 0 },
        }).result;
        assert.equal(res.ok, false);
        const retryMsg = provider.requests[1]!.messages.at(-1)!.content;
        assert.ok(retryMsg.includes('submit_fact_check'), `${c.name}: 纠错消息应指明工具名`);
        assert.ok(retryMsg.includes(c.expectedField), `${c.name}: 纠错消息应包含完整字段路径 ${c.expectedField}，实际=${retryMsg}`);
        assert.equal(retryMsg.includes('SECRET_ARTICLE_PROSE_SHOULD_NOT_LEAK'), false, `${c.name}: 不得泄露原始文本`);
        for (const ref of c.expectedRefs) {
          assert.ok(retryMsg.includes(ref), `${c.name}: 纠错消息应关联真实编号 ${ref}`);
        }
        if (c.expectedRefs.length === 0) {
          assert.equal(retryMsg.includes('E042'), false, `${c.name}: 顶层缺字段不得臆造 E042`);
          assert.equal(retryMsg.includes('C003'), false, `${c.name}: 顶层缺字段不得臆造 C003`);
        }

        const failedEvent = f.storage.listRunEvents(res.runId).find(e => e.type === 'request.failed');
        assert.ok(failedEvent, `${c.name}: 应有 request.failed 事件`);
        const evidence = extractModelFailureEvidence(failedEvent.payload);
        assert.ok(evidence?.invalidFields?.includes(c.expectedField), `${c.name}: evidence.invalidFields=${JSON.stringify(evidence?.invalidFields)}`);
        assert.deepEqual(evidence?.itemRefs ?? [], c.expectedRefs, `${c.name}: evidence.itemRefs 应准确反映受影响编号`);

        const uiDiagnosis = modelServiceFailure('MODEL_RESPONSE_INVALID', undefined, evidence);
        assert.ok(uiDiagnosis, `${c.name}: 应返回面向用户的诊断`);
        assert.ok(uiDiagnosis.detail.includes(c.expectedField), `${c.name}: UI 诊断应指出字段路径 ${c.expectedField}`);
        assert.equal(uiDiagnosis.detail.includes('SECRET_ARTICLE_PROSE_SHOULD_NOT_LEAK'), false);
        for (const ref of c.expectedRefs) {
          assert.ok(uiDiagnosis.detail.includes(ref), `${c.name}: UI 诊断应标出编号 ${ref}`);
        }
      } finally {
        f.close();
      }
    }
  });
});
