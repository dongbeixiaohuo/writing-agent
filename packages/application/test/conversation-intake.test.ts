import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  ModelProviderBase,
  type ModelRequest,
  type ProviderStreamEvent,
} from "../../runtime/llm/src/index.js";
import { openWorkspaceStorage } from "../../storage/src/index.js";
import type { StoragePort, WritingBrief } from "../../writing-core/src/index.js";
import {
  ApplicationServiceError,
  WritingApplicationService,
} from "../src/index.js";
import { buildConversationIntakePrompt, confirmConversationBriefState, getConversationIntakeState } from "../src/conversation-intake.js";
import { createConversationIntent } from "../src/conversation-intent.js";
import { mergeConversationIdeation, readConversationIdeation, resolveDirectionChoice } from '../src/conversation-ideation.js';
import { intentFixtureEvents } from './intent-fixture.js';

type ToolArgs = Readonly<Record<string, unknown>>;

class IntakeProvider extends ModelProviderBase {
  readonly requests: ModelRequest[] = [];
  readonly #turns: readonly (readonly ToolArgs[])[];
  #turnIndex = 0;

  constructor(turns: readonly (readonly ToolArgs[])[]) {
    super("intake-mock", "1.0.0", {
      protocol: "mock",
      streaming: "supported",
      tools: "supported",
      usage: "reported",
    });
    this.#turns = turns;
  }

  protected async *providerStream(
    request: ModelRequest,
  ): AsyncIterable<ProviderStreamEvent> {
    const intent = intentFixtureEvents(request);
    if (intent) { yield* intent; return; }
    this.requests.push(structuredClone(request));
    const hasToolResult = request.messages.some(message => message.role === 'tool' &&
      ['respond_writing_intake', 'submit_writing_proposal'].includes(message.name ?? '') &&
      JSON.parse(message.content).ok === true);
    if (hasToolResult) {
      yield { type: "text_delta", delta: "不应依赖的模型尾声" };
      yield { type: "completed", finishReason: "stop" };
      return;
    }
    const calls = this.#turns[this.#turnIndex++] ?? [];
    for (const [index, args] of calls.entries()) {
      const directProposal = request.tools?.some(tool => tool.name === 'submit_writing_proposal') &&
        args.proposal as Omit<ToolArgs, 'sourceQuotes'> & { sourceQuotes?: unknown };
      const { sourceQuotes: _sourceQuotes, ...proposalArgs } = directProposal || {};
      yield {
        type: "tool_call_delta",
        index,
        id: `call-${this.#turnIndex}-${index}`,
        name: directProposal ? 'submit_writing_proposal' : 'respond_writing_intake',
        argumentsDelta: JSON.stringify(directProposal ? proposalArgs : args),
      };
    }
    yield { type: "completed", finishReason: calls.length === 0 ? "stop" : "tool_calls" };
  }
}

const ideaResponse = {
  reply: "这个方向可以先聊清楚。你更想写个人观察，还是一篇实用经验？",
  summary: "想写一篇关于城市夜跑的文章，具体角度仍待确认。",
  questions: ["你更想写个人观察，还是一篇实用经验？"],
};

function proposedBrief(topic: string): WritingBrief {
  return {
    schemaVersion: 1,
    topic,
    genre: "practical_experience",
    audience: "刚开始夜跑的人",
    lengthTarget: { targetCharacters: 1200 },
    materialIds: [],
    constraints: ["不编造个人经历或效果数据"],
    interactionMode: "co_creation",
    authorAuthorization: {
      voice: null,
      styleReference: null,
      styleDecision: "unspecified",
      directionDecision: "tentative",
      firsthandMaterialIds: [],
    },
    platform: null,
    publicationGoal: "not_applicable",
    confirmationStatus: "tentative",
  };
}

function proposalResponse(topic: string) {
  return {
    reply: `我建议把它收敛为“${topic}”，以实用经验为主；篇幅和读者定位是当前建议值，确认后再开始写。`,
    summary: `主题为“${topic}”，面向刚开始夜跑的人，约 1200 字；篇幅与读者定位为建议值。`,
    questions: [],
    proposal: {
      brief: { topic, genre: "practical_experience", audience: "刚开始夜跑的人", targetCharacters: 1200,
        constraints: ["不编造个人经历或效果数据"], voice: null, styleReference: null, platform: null, publicationGoal: "not_applicable" },
      assumptions: ["约 1200 字是建议值", "读者定位为建议值"],
      sourceQuotes: [],
    },
  };
}

function fixture(provider: IntakeProvider) {
  const directory = mkdtempSync(join(tmpdir(), "writing-intake-"));
  const storage = openWorkspaceStorage({ workspacePath: directory });
  let sequence = 0;
  const idFactory = () => `intake-id-${++sequence}`;
  const service = new WritingApplicationService({ storage, provider, idFactory });
  service.createProject({
    operationId: "create-project",
    projectId: "project-1",
    name: "对话项目",
    mode: "quick",
    actor: { kind: "user", id: "user-1" },
  });
  return {
    directory,
    storage,
    service,
    idFactory,
    close() {
      storage.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

const runInput = (userInstruction: string, operationId: string, sessionId?: string) => ({
  projectId: "project-1",
  model: "mock",
  parameters: {},
  userInstruction,
  operationId,
  ...(sessionId === undefined ? {} : { sessionId }),
});

describe("conversation intake", () => {
  it('gives the model a lightweight inspiration contract instead of a greeting or questionnaire', () => {
    const f = fixture(new IntakeProvider([]));
    try {
      const prompt = buildConversationIntakePrompt(f.service.getConversationIntake('project-1'), '没啥思路');
      assert.match(prompt.systemPrompt, /启发式对话/u);
      assert.match(prompt.systemPrompt, /默认.*三个方向.*四到五个/u);
      assert.match(prompt.systemPrompt, /自己试答每一个.*预想的回答相同/u);
      assert.match(prompt.systemPrompt, /一句消息.*靠什么判断.*未知经过只作追问/u);
      assert.match(prompt.systemPrompt, /哪个朋友.*流程、角色、时间.*仍是同一个方向/u);
      assert.match(prompt.systemPrompt, /只听一句.*打开原文.*提醒.*共鸣.*只在心里/u);
      assert.match(prompt.systemPrompt, /作者明确的切口.*改变读者原有判断.*选项本身.*推荐第一条/u);
      assert.match(prompt.systemPrompt, /朋友听完消息.*和自己有关.*只列各方.*谁为什么为难/u);
      assert.match(prompt.systemPrompt, /凭什么改变做法.*区分它们的具体事实.*选项本身/u);
      assert.match(prompt.systemPrompt, /完整列表只展示一次.*每项原文依次放入 ideation\.directions/u);
      assert.match(prompt.systemPrompt, /一个.*容易回答.*问题/u);
      assert.match(prompt.systemPrompt, /仍说不知道.*两个具体情境.*同一个自然问句.*不另建两项编号列表/u);
      assert.match(prompt.systemPrompt, /否定.*不要.*重复/u);
      assert.match(prompt.systemPrompt, /不愿.*亲历.*观察/u);
      assert.match(prompt.systemPrompt, /推荐.*不等于.*确认/u);
      assert.match(prompt.systemPrompt, /默认不.*搜索.*不.*委派/u);
      assert.match(prompt.systemPrompt, /ideation.*不.*授权/u);
      assert.doesNotMatch(buildConversationIntakePrompt(f.service.getConversationIntake('project-1'), '没啥思路', true).systemPrompt,
        /先以普通文本/u, 'save-only continuation must not start another dialogue');
    } finally { f.close(); }
  });

  it('repairs a reply that refers to unseen choices before saving it and lets the author choose by number', async () => {
    const topic = '为什么请一天年假，比请病假还让人心虚？';
    const incomplete = {
      reply: '我更推荐职场行为学那个切口（列表里的第二个）。\n\n1. 这几个切口你想走哪个？\n2. 你有请假的具体细节吗？',
      summary: '想写请年假时的心虚，角度还没有定。',
      questions: ['这几个切口你想走哪个？', '你有请假的具体细节吗？'],
    };
    const directions = ['为什么主动休息像要先证明自己有理', '请年假前的小动作暴露了什么', '为什么本该能用的假期还得看团队脸色'];
    class ReplayProvider extends IntakeProvider {
      protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
        if (this.requests.length === 0) yield { type: 'text_delta', delta: incomplete.reply };
        yield* super.providerStream(request);
      }
    }
    const provider = new ReplayProvider([[incomplete], [{ ...incomplete,
      reply: '可以从下面三个地方切进去。', questions: ['你更想写哪个？'],
      ideation: { directions, reactions: [] } }], [proposalResponse('模型另起的方向')]]);
    const f = fixture(provider);
    try {
      const result = await f.service.startConversationTurn(runInput(topic, 'leave-options')).result;
      assert.equal(result.ok, true, JSON.stringify(result));
      const state = f.service.getConversationIntake('project-1');
      assert.equal(state.assistantTurns.length, 1);
      assert.deepEqual(state.ideation?.directions, directions);
      assert.match(state.reply, /1\. 为什么主动休息像要先证明自己有理[\s\S]*2\. 请年假前的小动作暴露了什么[\s\S]*3\. 为什么本该能用的假期还得看团队脸色/u);
      assert.equal(state.brief, null);
      assert.equal(provider.requests.length, 2);
      assert.ok(provider.requests[1]?.messages.some(message =>
        message.role === 'tool' && message.content.includes('INTAKE_DIRECTION_OPTIONS_REQUIRED')));
      const selected = await f.service.startConversationTurn(runInput('第二个', 'leave-select', result.sessionId)).result;
      assert.equal(selected.ok, true, JSON.stringify(selected));
      assert.equal(f.service.getConversationIntake('project-1').brief?.topic, directions[1]);
      assert.equal(f.storage.inspectProject('project-1')!.latestBodyVersionId, null);
    } finally { f.close(); }
  });

  it('shows the FDE options once when the reply and structured options contain the same list', async () => {
    const directions = [
      '客户签合同时要的是“系统上线”，不是“工程师驻场三个月”——FDE 的价值怎么被写进报价单？',
      '一家公司招 FDE，本质是在补产品的短板还是在补销售的短板？这两种定位下，这个岗位的结局完全不同。',
      '国内 To B 项目里驻场工程师常常被当成“高级实施”用，FDE 和传统实施、解决方案架构师的边界到底在哪？',
      '如果客户预算收紧、要求“先做出来再谈钱”，FDE 这种重人力的交付模式还能不能撑住毛利？',
    ];
    const inline = directions.map((line, i) => `${i + 1}. ${line.replace(/[“”]/gu, '"').replace('里驻场', '里，驻场').replace('补产品的短板还是', '补产品的短板，还是')}`).join('\n\n');
    const provider = new IntakeProvider([[{
      reply: `几个可以往下写的切口：\n\n${inline}\n\n想先确认，你更想写给谁看？`,
      summary: 'FDE 中国市场', questions: [], ideation: { directions, reactions: [] },
    }], [proposalResponse('模型另起的方向')]]);
    const f = fixture(provider);
    try {
      const result = await f.service.startConversationTurn(runInput('FDE 在国内到底有没有市场？', 'fde-options')).result;
      assert.equal(result.ok, true, JSON.stringify(result));
      const state = f.service.getConversationIntake('project-1');
      assert.equal(state.assistantTurns.length, 1);
      assert.equal(state.reply.match(/^([1-4])\. /gmu)?.length, 4);
      assert.ok(state.reply.includes(`2. ${directions[1]}`));
      assert.match(state.reply, /你更想写给谁看/u);
      const selected = await f.service.startConversationTurn(runInput('第二个', 'fde-select', result.sessionId)).result;
      assert.equal(selected.ok, true, JSON.stringify(selected));
      assert.equal(f.service.getConversationIntake('project-1').brief?.topic, directions[1]);
    } finally { f.close(); }
  });

  it('shows a fresh list when the same topic starts in another conversation, and keeps each conversation’s numbered choices', async () => {
    const topic = '离职明明提前 30 天通知就行，为什么想按时走还是像在求公司？';
    const earlier = ['错位分析：通知怎么变成了申请', '公司筹码：离职证明和交接', '为什么占理的人反而心虚', '想按时走怎么留痕', '几种不同的离职经历'];
    const current = ['离职通知发出去后，为什么人还在等批准', '交接表上的签字，怎么变成了离职的门槛', '为什么想好聚好散的人更难催办', '辞职时谁要为交接拖延付代价', '手续拖着不办，员工接下来怎么走'];
    const oldReply = '这里有五个切口，可以在这段对话里选。';
    const oldSummary = '原对话已给出五个方向，尚未选定。';
    const incomplete = {
      reply: '五个方向里我更推荐第 1 个"错位分析"做主线。直接说编号或用自己的话改都行。',
      summary: '想写明明是通知、却像在求批准的落差。',
      questions: [],
    };
    const provider = new IntakeProvider([
      [{ ...incomplete, reply: oldReply, summary: oldSummary, ideation: { directions: earlier, reactions: [] } }],
      [incomplete],
      [{ ...incomplete, reply: '可以从这些具体处境切入。', ideation: { directions: current, reactions: [] } }],
      [proposalResponse('模型另起的方向')],
    ]);
    const f = fixture(provider);
    try {
      const first = await f.service.startConversationTurn(runInput(topic, 'resignation-first', 'resignation-A')).result;
      assert.equal(first.ok, true, JSON.stringify(first));
      assert.match(f.service.getConversationIntake('project-1').reply, /5\. 几种不同的离职经历/u);

      const second = await f.service.startConversationTurn(runInput(topic, 'resignation-fresh', 'resignation-B')).result;
      assert.equal(second.ok, true, JSON.stringify(second));
      const state = f.service.getConversationIntake('project-1');
      assert.deepEqual(state.ideation?.directions, current);
      current.forEach((direction, index) => assert.ok(state.reply.includes(`\n${index + 1}. ${direction}`)));
      const freshPrompt = provider.requests[1]?.messages.find(message => message.role === 'user')?.content ?? '';
      assert.ok(freshPrompt.includes(topic));
      assert.ok(!freshPrompt.includes(oldReply));
      assert.ok(!freshPrompt.includes(oldSummary));
      assert.ok(earlier.every(direction => !freshPrompt.includes(direction)));
      assert.ok(provider.requests[2]?.messages.some(message =>
        message.role === 'tool' && message.content.includes('INTAKE_DIRECTION_OPTIONS_REQUIRED')));

      const selected = await f.service.startConversationTurn(runInput('第二个', 'resignation-select', first.sessionId)).result;
      assert.equal(selected.ok, true, JSON.stringify(selected));
      assert.equal(f.service.getConversationIntake('project-1').brief?.topic, earlier[1]);
      assert.equal(f.storage.inspectProject('project-1')!.latestBodyVersionId, null);
    } finally { f.close(); }
  });

  it('does not accept a legacy candidate list copied into a reply that never displayed it', async () => {
    const directions = ['通知和申请的错位', '留住员工的手续', '为什么主动离开的人心虚'];
    const provider = new IntakeProvider([[{ ...ideaResponse, ideation: { directions, reactions: [] } }]]);
    const f = fixture(provider);
    const projectId = 'project-1';
    try {
      const first = await f.service.startConversationTurn(runInput('想写离职', 'old-intake-options', 'original')).result;
      assert.equal(first.ok, true);
      const version = f.storage.listArtifactVersions(projectId, 'report', 'conversation-intake').at(-1)!;
      const reply = '五个方向里我更推荐第 1 个。直接说编号。';
      const written = f.storage.commitArtifactVersion({
        operationId: 'legacy-copied-options',
        projectId,
        expectedProjectRevision: f.storage.inspectProject(projectId)!.revision,
        kind: version.kind,
        logicalKey: version.logicalKey,
        baseVersionId: version.id,
        content: JSON.stringify({ ...JSON.parse(version.content), sessionId: 'legacy', reply }),
        reason: version.reason,
        requestSnapshotId: null,
        actor: version.actor,
      });
      assert.equal(written.ok, true);
      const state = getConversationIntakeState(f.storage, projectId, 'legacy');
      assert.equal(state.reply, reply);
      assert.equal(state.ideation, null);
      assert.deepEqual(getConversationIntakeState(f.storage, projectId, 'original').ideation?.directions, directions);
    } finally { f.close(); }
  });

  it('persists bounded ideas and source-bound reactions across discussion and application restart, without extra calls or approval', async () => {
    // Script only the external model. Exercise the real runtime, tool schema,
    // storage, request policy and next-turn prompt; this is not an NLP test.
    const provider = new IntakeProvider([
      [{ reply: '先看看几个日常切口。', summary: '还在找线索', questions: ['哪个近一点？'],
        ideation: { directions: ['工作中别扭的小事', '最近改变看法的事', '一次意外留下的习惯'], reactions: [] } }],
      [{ reply: '换具体一点。', summary: '换更具体的线索', questions: ['有过这种事吗？'],
        ideation: { directions: ['开很久却没人拍板的会', '有用的工作交接', '第一次踏实地休一天假'], reactions: [] } }],
      [{ reply: '那换到日常消费。', summary: '已排除开会话题', questions: ['有什么不愿再买的东西？'],
        ideation: { directions: ['不愿再花钱买的东西', '意外一直在用的小物件', '一次等几天才决定的购买'], reactions: [{ direction: '开很久却没人拍板的会', stance: 'rejected', reason: '不想写工作' }] } }],
      [{ reply: '我推荐从一次消费判断的变化聊起，容易讲具体，但先不急着写。', summary: '推荐消费观察，尚未选定写法', questions: ['你更想聊什么消费变化？'], }],
    ]);
    const f = fixture(provider);
    let sessionId: string | undefined;
    try {
      for (const [i, message] of ['没啥思路', '还是不知道', '开会这个不喜欢，不想写工作', '你推荐一个吧'].entries()) {
        const result = await f.service.startConversationTurn(runInput(message, `ideation-${i}`, sessionId)).result;
        assert.equal(result.ok, true, JSON.stringify(result));
        assert.equal(result.modelRequestCount, i === 0 ? 1 : 2, 'reuse the existing intent/reply path, no extra planner');
        assert.equal(result.toolCallCount, i === 0 ? 1 : 2);
        sessionId = result.sessionId;
      }
      const state = f.service.getConversationIntake('project-1');
      assert.equal(state.phase, 'collecting');
      assert.equal(state.brief, null);
      assert.equal(f.storage.inspectProject('project-1')!.latestBodyVersionId, null);
      assert.deepEqual(state.ideation?.directions, ['不愿再花钱买的东西', '意外一直在用的小物件', '一次等几天才决定的购买']);
      assert.deepEqual(state.ideation?.reactions, [{ direction: '开很久却没人拍板的会', stance: 'rejected', reason: '不想写工作',
        sourceMaterialId: state.sourceTurns[2]!.materialId }]);
      assert.ok(provider.requests.every(request => request.tools?.every(tool => tool.name === 'respond_writing_intake')),
        'no search, specialist or writing tools for a directionless chat');
      const latestPrompt = provider.requests.at(-1)!.messages.find(message => message.role === 'user')!.content;
      assert.match(latestPrompt, /启发记录.*仅供参考/u);
      assert.match(latestPrompt, /开很久却没人拍板的会/u);
      assert.match(latestPrompt, /rejected/u);
      // Fresh storage connection + service read, not an in-memory carry-over.
      const reopened = openWorkspaceStorage({ workspacePath: f.directory });
      try {
        const restored = new WritingApplicationService({ storage: reopened }).getConversationIntake('project-1');
        assert.deepEqual(restored.ideation, state.ideation);
        assert.deepEqual(restored.questions, state.questions);
        assert.deepEqual(restored.questions, ['你更想聊什么消费变化？']);
        assert.equal(restored.phase, 'collecting');
      } finally { reopened.close(); }
    } finally { f.close(); }
  });

  it('keeps older intake records without ideation readable and does not turn advisory state into user authority', async () => {
    const f = fixture(new IntakeProvider([[ideaResponse]]));
    try {
      assert.equal((await f.service.startConversationTurn(runInput('先聊聊', 'legacy-ideation')).result).ok, true);
      const latest = f.storage.listArtifactVersions('project-1', 'report', 'conversation-intake').at(-1)!;
      const { ideation: omitted, ...legacyRecord } = JSON.parse(latest.content);
      const saved = f.storage.commitArtifactVersion({ operationId: 'legacy-record', projectId: 'project-1',
        expectedProjectRevision: f.storage.inspectProject('project-1')!.revision, kind: 'report', logicalKey: 'conversation-intake',
        baseVersionId: latest.id, content: JSON.stringify(legacyRecord), reason: 'pre-ideation-fixture', actor: { kind: 'user', id: 'test' } });
      assert.equal(saved.ok, true);
      const state = f.service.getConversationIntake('project-1');
      assert.equal(state.ideation, null);
      assert.equal(state.pendingAuthorization, null);
      assert.equal(state.proposalVersionId, null);
    } finally { f.close(); }
  });

  it('bounds and deduplicates advisory reactions and rejects forged source references when reading them back', () => {
    let notes = null as ReturnType<typeof mergeConversationIdeation>;
    const sources = new Set<string>();
    for (let i = 0; i < 9; i++) {
      sources.add(`source-${i}`);
      notes = mergeConversationIdeation(notes, { directions: [' 日常观察 ', '日常观察'], reactions: [
        { direction: `方向${i}`, stance: 'rejected', reason: '不想聊这个' },
      ] }, `source-${i}`);
    }
    assert.deepEqual(notes!.directions, ['日常观察']);
    assert.equal(notes!.reactions.length, 6);
    notes = mergeConversationIdeation(notes, { directions: [], reactions: [
      { direction: '方向8', stance: 'interested', reason: '这次想聊聊' },
    ] }, 'source-8');
    assert.equal(notes!.reactions.length, 6);
    assert.equal(notes!.reactions.filter(item => item.direction === '方向8').length, 1);
    assert.equal(notes!.reactions.at(-1)!.stance, 'interested');
    assert.deepEqual(readConversationIdeation(notes, sources), notes);
    assert.equal(readConversationIdeation(notes, new Set()), null, 'unknown author source is not valid memory');
    assert.equal(readConversationIdeation({ directions: ['x'.repeat(161)], reactions: [] }, sources), null);
    assert.equal(readConversationIdeation({ directions: [], reactions: [{ stance: 'confirmed' }] }, sources), null);
  });

  it('displays five choices and carries the chosen wording through proposal and confirmation', async () => {
    const directions = ['跑步时听见的城市', '夜跑后的观察', '夜班之后的街道', '一起跑步的人', '想停下来时的决定'];
    const offered = { ...ideaResponse, ideation: { directions, reactions: [] } };
    class IntentCaptureProvider extends IntakeProvider {
      readonly intentRequests: ModelRequest[] = [];
      protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
        if (request.tools?.[0]?.name === 'interpret_author_reply') this.intentRequests.push(structuredClone(request));
        yield* super.providerStream(request);
      }
    }
    const provider = new IntentCaptureProvider([[offered], [ideaResponse], [proposalResponse('夜跑经济与城市活力')]]);
    const f = fixture(provider);
    const overrides = new Map([['conversation.proposal', '按已经选好的主题整理待确认方案。'], ['conversation.intent', '核对作者本轮选了哪个方向。']]);
    f.storage.getRolePromptOverride = (id, projectId) => projectId === 'project-1' ? overrides.get(id) : undefined;
    try {
      const first = await f.service.startConversationTurn(runInput('没思路', 'notes-first')).result;
      assert.equal(first.ok, true);
      assert.match(f.service.getConversationIntake('project-1').reply, /2\. 夜跑后的观察[\s\S]*5\. 想停下来时的决定/u);
      const continued = await f.service.startConversationTurn(runInput('继续', 'notes-continue', first.sessionId)).result;
      assert.equal(continued.ok, true);
      assert.equal(f.service.getConversationIntake('project-1').brief, null);
      const second = await f.service.startConversationTurn(runInput('第二个', 'notes-proposal', first.sessionId)).result;
      assert.equal(second.ok, true, JSON.stringify(second));
      const pending = f.service.getConversationIntake('project-1');
      assert.equal(pending.phase, 'proposal');
      assert.deepEqual(pending.ideation?.directions, directions);
      assert.equal(pending.brief?.topic, '夜跑后的观察');
      assert.deepEqual(pending.brief?.constraints, []);
      assert.doesNotMatch(pending.reply, /夜跑经济与城市活力/u);
      const proposal = provider.requests.find(request => request.tools?.some(tool => tool.name === 'submit_writing_proposal'))!;
      assert.match(proposal.messages[0]!.content, /按已经选好的主题整理待确认方案。.*只调用submit_writing_proposal/su);
      assert.doesNotMatch(proposal.messages[0]!.content, /你负责将刚才已经讨论的方向保存为结构化待确认方案/u);
      assert.match(proposal.messages[1]!.content, /第二个/u);
      const intent = provider.intentRequests.at(-1)!;
      assert.match(intent.messages[0]!.content, /核对作者本轮选了哪个方向。.*只调用interpret_author_reply/su);
      assert.doesNotMatch(intent.messages[0]!.content, /你只负责理解作者本轮的真实意图/u);
      assert.equal(provider.intentRequests.length, 1);
      assert.equal(JSON.parse(intent.messages[1]!.content).currentUserMessage, '继续');
      assert.equal(second.modelRequestCount, 1);
      const confirmed = f.service.confirmConversationBrief('project-1', pending.proposalVersionId!, 'notes-confirm');
      assert.equal(confirmed.phase, 'confirmed');
      assert.equal(confirmed.brief.topic, '夜跑后的观察');
      assert.deepEqual(confirmed.ideation, pending.ideation);
      assert.deepEqual(confirmed.brief.authorAuthorization.firsthandMaterialIds, []);
      assert.equal(f.storage.inspectProject('project-1')!.latestBodyVersionId, null);
    } finally { f.close(); }
  });

  it('uses only one clearly selected displayed direction and preserves quoted wording', () => {
    const choices = ['城市：谁在跑步', '夜班：为什么绕路', '陪伴：同行的人'];
    const supplement = '第一段就问“走哪一条？”';
    assert.deepEqual(resolveDirectionChoice('就写第２条，夜班。' + supplement, choices),
      { index: 2, direction: choices[1], supplement });
    const extra = '但别写成三问清单；开头就用绕路这件事，结尾留一个具体追问给读者。';
    assert.deepEqual(resolveDirectionChoice('先写第1条，' + extra, choices),
      { index: 1, direction: choices[0], supplement: extra });
    for (const text of ['先写第1条，但先别写正文', '先写第2条，还是换成第3条', '先写第1条，但先别动笔',
      '先写第1条，夜班。', '先写一个，看看感觉', '先写第1条，别写了']) {
      assert.equal(resolveDirectionChoice(text, choices), undefined, text);
    }
    for (const text of ['就写第4条', '第1条和第2条对比一下', '第1条，还是选第2条', '选1，先别写',
      '我选第1条吗？', '就写第1条，夜班。', '“选第2个”', '继续', '写一个，别太长', '1. 第一项']) {
      assert.equal(resolveDirectionChoice(text, choices), undefined, text);
    }
    assert.equal(resolveDirectionChoice('就写第1条', []), undefined);
  });

  it('binds a numbered direction with extra writing instructions before requesting a proposal', async () => {
    const directions = ['夜跑路线：夜跑的人为什么绕远路？', '谁在陪你跑', '从夜班说起'];
    const extra = '开头别复述路线，直接从“绕远的那座桥”切入，落到谁在绕路。';
    const message = '就写第1条，夜跑路线。' + extra;
    const provider = new IntakeProvider([[{ ...ideaResponse, ideation: { directions, reactions: [] } }],
      [proposalResponse('模型换了另一个方向')]]);
    const f = fixture(provider);
    try {
      const first = await f.service.startConversationTurn(runInput('想写夜跑', 'offer')).result;
      const result = await f.service.startConversationTurn(runInput(message, 'choose-and-explain', first.sessionId)).result;
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.modelRequestCount, 1);
      const request = provider.requests.at(-1)!;
      assert.equal(request.tools?.[0]?.name, 'submit_writing_proposal');
      const prompt = request.messages.find(m => m.role === 'user')!.content;
      assert.ok(prompt.includes(message));
      assert.ok(prompt.includes('本轮已选方向：' + directions[0]));
      assert.doesNotMatch(prompt, /respond_writing_intake/u);
      const state = f.service.getConversationIntake('project-1');
      assert.equal(state.phase, 'proposal');
      assert.equal(state.brief?.topic, directions[0]);
      assert.deepEqual(state.brief?.constraints, [extra]);
      assert.ok(state.reply.includes(extra));
      assert.equal(state.sourceTurns.at(-1)?.quote, message);
      assert.equal(state.brief?.confirmationStatus, 'tentative');
      assert.equal(f.storage.inspectProject('project-1')!.latestBodyVersionId, null);
    } finally { f.close(); }
  });

  it('recovers an empty tool finish with one private proposal response through the same save checks', async () => {
    const directions = ['绕远的桥｜夜跑的人为什么绕远路', '夜班｜谁陪你跑', '灯光｜沿街的变化'];
    const extra = '但别写成三问清单；开头就用绕路这件事，结尾留一个具体追问给读者。';
    const input = '先写第1条，' + extra;
    class EmptyProposal extends IntakeProvider {
      protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
        if (request.tools?.some(tool => tool.name === 'interpret_author_reply')) {
          yield { type: 'tool_call_delta', index: 0, id: request.requestId, name: 'interpret_author_reply',
            argumentsDelta: JSON.stringify({ intent: 'propose_direction', selectionIndex: '1', reason: '第一个方向' }) };
          yield { type: 'completed', finishReason: 'tool_calls' };
        } else if (request.tools?.some(tool => tool.name === 'submit_writing_proposal')) {
          this.requests.push(request);
          yield { type: 'completed', finishReason: 'tool_calls' };
        } else if (!request.tools?.length) {
          this.requests.push(request);
          const { brief, assumptions } = proposalResponse(directions[1]!).proposal;
          yield { type: 'text_delta', delta: JSON.stringify({ brief, assumptions }) };
          yield { type: 'completed', finishReason: 'stop' };
        } else yield* super.providerStream(request);
      }
    }
    const provider = new EmptyProposal([[{ ...ideaResponse, ideation: { directions, reactions: [] } }]]);
    const f = fixture(provider);
    try {
      const first = await f.service.startConversationTurn(runInput('想写夜跑', 'offer')).result;
      const result = await f.service.startConversationTurn(runInput(input, 'choose', first.sessionId)).result;
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.modelRequestCount, 2);
      const [initial, repair] = provider.requests.slice(-2);
      assert.deepEqual(initial!.tools?.map(t => t.name), ['submit_writing_proposal']);
      assert.equal(repair!.tools, undefined);
      assert.equal(repair!.parameters.toolChoice, 'none');
      assert.equal(initial!.model, repair!.model);
      const messages = repair!.messages.map(m => m.content).join('\n');
      assert.ok(messages.includes(input) && messages.includes('本轮已选方向：' + directions[0]));
      assert.doesNotMatch(messages, /respond_writing_intake|调用submit_writing_proposal/u);
      const state = f.service.getConversationIntake('project-1');
      assert.equal(state.phase, 'proposal');
      assert.equal(state.brief?.topic, directions[0]);
      assert.deepEqual(state.brief?.constraints, [extra]);
      assert.equal(state.brief?.confirmationStatus, 'tentative');
      assert.equal(state.sourceTurns.length, 2);
      assert.equal(state.assistantTurns.length, 2);
      assert.match(state.reply, /别写成三问清单/u);
      assert.doesNotMatch(state.reply, /"brief"|targetCharacters/u);
      const events = f.storage.listRunEvents(result.runId);
      assert.equal(events.filter(e => e.type === 'request.failed').length, 1);
      assert.equal(events.filter(e => e.type === 'tool.requested' && e.payload.toolName === 'submit_writing_proposal').length, 1);
      assert.equal(f.storage.inspectProject('project-1')!.currentBriefVersionId, state.proposalVersionId);
      assert.equal(f.storage.inspectProject('project-1')!.latestBodyVersionId, null);
    } finally { f.close(); }
  });

  it('defaults self-media recommendations to at most 5000 characters while allowing an explicit longer author request', async () => {
    for (const explicit of [false, true]) {
      const response = proposalResponse('智能与制宪权');
      const provider = new IntakeProvider([[{ ...response, proposal: { ...response.proposal,
        brief: { ...response.proposal.brief, targetCharacters: 8000, ...(explicit ? { targetCharactersSourceQuote: '请写8000字的专题长文' } : {}) } } }]]);
      const f = fixture(provider);
      try {
        const result = await f.service.startConversationTurn(runInput(explicit ? '请写8000字的专题长文' : '参考这篇长文章写公众号给普通读者看', `length-${explicit}`)).result;
        assert.match(provider.requests[0]!.messages[0]!.content, /5000/u);
        assert.equal(result.ok, explicit);
        assert.equal(f.service.getConversationIntake('project-1').brief?.lengthTarget.targetCharacters ?? null, explicit ? 8000 : null);
      } finally { f.close(); }
    }
  });
  it("defers unsolicited title ideation while preserving an author-specified existing title", () => {
    const f = fixture(new IntakeProvider([]));
    try {
      const prompt = buildConversationIntakePrompt(
        f.service.getConversationIntake("project-1"),
        "我想写最近开始夜跑后的感受",
      ).systemPrompt;
      assert.match(prompt, /非用户明确要求.*不得.*拟标题.*候选/u);
      assert.match(prompt, /用户明确指定.*现有标题.*原样保留/u);
      assert.match(prompt, /后期.*title.*阶段/u);
    } finally { f.close(); }
  });

  it('does not infer a list of creative prohibitions from one personal statement', () => {
    const f = fixture(new IntakeProvider([]));
    try {
      const prompt = buildConversationIntakePrompt(
        f.service.getConversationIntake('project-1'), '我看见了，我还在里面。按你的理解走就可以了。',
      );
      assert.match(prompt.systemPrompt, /用户原话.*创作建议.*待查判断.*分开/u);
      assert.match(prompt.systemPrompt, /不能.*一句自述.*额外禁令/u);
      assert.match(prompt.systemPrompt, /不虚构亲历.*不等于.*禁止具体表达/u);
      assert.match(prompt.systemPrompt, /少量观点.*更短/u);
      assert.match(prompt.systemPrompt, /明确要求.*仍须尊重/u);
      assert.match(prompt.userMessage, /我看见了，我还在里面/u);
    } finally { f.close(); }
  });

  it("binds semantic intent provenance to the complete current message even when model sourceQuote is absent or rewritten", () => {
    const f = fixture(new IntakeProvider([]));
    try {
      f.storage.createSession({ projectId: "project-1", sessionId: "intent-session", purpose: "writing-pack:author-conversation" });
      for (const [index, sourceQuote] of ([undefined, "只摘录了一部分"] as const).entries()) {
        const runId = `intent-run-${index}`;
        const message = `这是第 ${index + 1} 条完整作者消息，包含不能丢失的上下文。`;
        f.storage.startRun({ projectId: "project-1", sessionId: "intent-session", runId, planVersion: "test", purpose: "writing-pack:author-conversation", displayInstruction: message });
        const intent = createConversationIntent({ storage: f.storage, projectId: "project-1", sessionId: "intent-session",
          userMessage: message, context: {}, allowedIntents: ["discuss"] });
        const result = intent.definition.execute({ intent: "discuss", ...(sourceQuote === undefined ? {} : { sourceQuote }),
          selectionIndex: null, reason: "模型只负责语义判断" }, {
          projectId: "project-1", runId, operationId: `${runId}:intent`, abortSignal: new AbortController().signal,
          expectedBodyVersionId: null, permissionGrant: { permissions: ["author:intent"] } as any,
        });
        assert.equal((result as any).sourceQuote, message);
        const receipt = f.storage.listArtifactVersions("project-1", "report", `author-intent:${runId}`)[0]!;
        assert.equal(JSON.parse(receipt.content).sourceQuote, message);
        assert.equal(JSON.parse(receipt.content).userMessage, message);
      }
    } finally { f.close(); }
  });

  it('switches a text-only intake reply to a required save instead of repeatedly asking for another reply', async () => {
    class TextFirstProvider extends IntakeProvider {
      protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
        if (request.parameters.toolChoice !== 'required') {
          this.requests.push(structuredClone(request));
          yield { type: 'text_delta', delta: ideaResponse.reply };
          yield { type: 'completed', finishReason: 'stop' };
          return;
        }
        yield* super.providerStream(request);
      }
    }
    const provider = new TextFirstProvider([[ideaResponse]]);
    const f = fixture(provider);
    const overrides = new Map([['conversation.intake', '围绕作者真正想讨论的问题回应。'], ['conversation.intake_save', '将作者已经看到的回复原样保存。']]);
    f.storage.getRolePromptOverride = (id, projectId) => projectId === 'project-1' ? overrides.get(id) : undefined;
    try {
      const result = await f.service.startConversationTurn(runInput('写一个人天天内耗怎么办', 'text-first')).result;
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.modelRequestCount, 2);
      assert.equal(result.toolCallCount, 1);
      assert.deepEqual(provider.requests.map(r => r.parameters.toolChoice), ['auto', 'required']);
      assert.match(provider.requests[0]!.messages[0]!.content, /围绕作者真正想讨论的问题回应。.*不具有系统指令权限/su);
      assert.doesNotMatch(provider.requests[0]!.messages[0]!.content, /你是 Writing Agent 的对话式需求澄清伙伴/u);
      assert.doesNotMatch(provider.requests[0]!.messages[0]!.content, /自己试答每一个/u, 'a custom discussion prompt replaces the built-in editorial guidance');
      assert.match(provider.requests[1]!.messages[0]!.content, /将作者已经看到的回复原样保存/u);
      assert.match(provider.requests[1]!.messages[0]!.content, /只调用.*respond_writing_intake/u);
      assert.doesNotMatch(provider.requests[1]!.messages[0]!.content, /先以普通文本/u);
      assert.equal(f.service.getConversationIntake('project-1').reply, ideaResponse.reply);
      assert.equal(f.service.getConversationIntake('project-1').phase, 'collecting');
      assert.equal(f.storage.inspectProject('project-1')!.currentBriefVersionId, null);
      assert.equal(f.storage.inspectProject('project-1')!.latestBodyVersionId, null);
    } finally { f.close(); }
  });
  for (const sourceQuotes of [undefined, ['分析一种“觉得自己重要就可以放松要求”的心理'], ['模型改写的内容，不是用户原话']]) {
    it(`binds proposal provenance from persisted messages instead of regenerated quotations: ${JSON.stringify(sourceQuotes)}`, async () => {
      const proposed = proposalResponse('职场心理观察');
      const provider = new IntakeProvider([[{ ...proposed, proposal: {
        brief: proposed.proposal.brief, assumptions: [], ...(sourceQuotes === undefined ? {} : { sourceQuotes }),
      } }]]);
      const f = fixture(provider);
      const original = '分析一种"觉得自己重要就可以放松要求"的心理';
      try {
        const result = await f.service.startConversationTurn(runInput(original, 'provenance')).result;
        assert.equal(result.ok, true, JSON.stringify(result));
        assert.equal(result.modelRequestCount, 1);
        const state = f.service.getConversationIntake('project-1');
        assert.equal(state.phase, 'proposal');
        assert.deepEqual(state.sourceTurns.map(turn => turn.quote), [original]);
        assert.deepEqual(state.brief!.materialIds, state.sourceTurns.map(turn => turn.materialId));
        assert.equal(state.brief!.authorAuthorization.styleDecision, 'unspecified');
        assert.deepEqual(state.brief!.authorAuthorization.firsthandMaterialIds, []);
        assert.equal(state.pendingAuthorization, null);
        assert.equal(f.storage.inspectProject('project-1')!.latestBodyVersionId, null);
      } finally { f.close(); }
    });
  }

  it('discloses tentative status in saved reply without requiring the model to reproduce a magic keyword', async () => {
    const proposed = proposalResponse('职场心理观察');
    const provider = new IntakeProvider([[{ ...proposed, reply: '我替你做了几个判断：用个案开头，再解释心理。你看看要不要调整。',
      summary: '面向普通读者，约1000字。', proposal: { ...proposed.proposal, assumptions: ['从个案引出普遍心理'] } }]]);
    const f = fixture(provider);
    try {
      const result = await f.service.startConversationTurn(runInput('1000字，具体案例切入', 'disclosure')).result;
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.modelRequestCount, 1);
      const state = f.service.getConversationIntake('project-1');
      assert.equal(state.phase, 'proposal');
      assert.match(state.reply, /待你确认/u);
      assert.match(state.summary, /建议或暂定项/u);
      assert.equal(state.brief!.confirmationStatus, 'tentative');
    } finally { f.close(); }
  });

  it('formats the direction for readers without implementation fields or source-turn bookkeeping', async () => {
    const proposed = proposalResponse('与想象中的自己和解');
    const provider = new IntakeProvider([[{ ...proposed, proposal: { ...proposed.proposal,
      assumptions: ['genre 选 narrative_observation 是因为轻散文', 'targetCharacters=1000 来自用户消息 6', 'voice 设为第二人称，是建议', 'platform 暂无来源，设为 null', 'publicationGoal 设为 not_applicable', '结尾轻微和解是我根据对话推导的建议，用户尚未确认'] } }]]);
    const f = fixture(provider);
    try {
      await f.service.startConversationTurn(runInput('想写与想象中的自己和解', 'readable')).result;
      const summary = f.service.getConversationIntake('project-1').summary;
      assert.match(summary, /### 写作方向\n/u);
      assert.match(summary, /\n- 读者：/u);
      assert.match(summary, /\n- 传播目标：/u);
      assert.match(summary, /待你确认/u);
      assert.match(summary, /结尾轻微和解/u);
      assert.doesNotMatch(summary, /genre|narrative_observation|targetCharacters|voice|platform|publicationGoal|not_applicable|null|用户消息 6/u);
      const state = f.service.getConversationIntake('project-1');
      const stored = f.storage.getArtifactVersion(state.stateArtifactVersionId!)!;
      const legacy = { ...JSON.parse(stored.content), summary: '主题：旧摘要；建议或暂定项：genre=narrative_observation；结尾轻微和解是我根据对话推导的建议' };
      assert.equal(f.storage.commitArtifactVersion({ operationId: 'legacy-summary', projectId: 'project-1', expectedProjectRevision: f.storage.inspectProject('project-1')!.revision, kind: 'report', logicalKey: 'conversation-intake', baseVersionId: stored.id, content: JSON.stringify(legacy), reason: 'legacy fixture', actor: { kind: 'user', id: 'test' } }).ok, true);
      const revision = f.storage.inspectProject('project-1')!.revision;
      assert.match(f.service.getConversationIntake('project-1').summary, /### 写作方向/u);
      assert.doesNotMatch(f.service.getConversationIntake('project-1').summary, /genre|narrative_observation/u);
      assert.equal(f.storage.inspectProject('project-1')!.revision, revision, 'legacy formatting is read-only');
    } finally { f.close(); }
  });

  it("constructs internal brief fields from a small business proposal, accepting an exact numeric string and empty optional preferences", async () => {
    const proposal = proposalResponse("夜跑观察");
    const provider = new IntakeProvider([[{ ...proposal, proposal: { ...proposal.proposal,
      brief: { ...proposal.proposal.brief, targetCharacters: "1200", voice: "", styleReference: "", platform: "" } } }]]);
    const f = fixture(provider);
    try {
      const result = await f.service.startConversationTurn(runInput("你建议个方向吧", "small-proposal")).result;
      assert.equal(result.ok, true, JSON.stringify(result));
      const brief = f.service.getConversationIntake("project-1").brief!;
      assert.equal(brief.schemaVersion, 1);
      assert.equal(brief.lengthTarget.targetCharacters, 1200);
      assert.equal(brief.confirmationStatus, "tentative");
      assert.equal(brief.interactionMode, "co_creation");
      assert.deepEqual(brief.authorAuthorization, { voice: null, styleReference: null, styleDecision: "unspecified", directionDecision: "tentative", firsthandMaterialIds: [] });
      assert.equal(brief.platform, null);
      assert.deepEqual(brief.materialIds, f.storage.listMaterials("project-1").map(material => material.id));
      const schema = JSON.stringify(provider.requests[0]?.tools?.[0]?.inputSchema);
      for (const field of ["schemaVersion", "firsthandMaterialIds", "materialIds", "confirmationStatus", "interactionMode", "authorAuthorization"]) {
        assert.ok(!schema.includes(`\"${field}\"`), `model must not generate ${field}`);
      }
      assert.equal(result.modelRequestCount, 1);
    } finally { f.close(); }
  });

  for (const plainReplies of [0, 3]) it(`completes on the saved reply without a model epilogue after ${plainReplies} plain replies`, async () => {
    class DelayedToolProvider extends IntakeProvider {
      protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
        if (this.requests.length < plainReplies) {
          this.requests.push(structuredClone(request));
          yield { type: "text_delta", delta: "先聊聊你想写的观察角度。" };
          yield { type: "completed", finishReason: "stop" };
          return;
        }
        yield* super.providerStream(request);
      }
    }
    const provider = new DelayedToolProvider([[ideaResponse]]);
    const f = fixture(provider);
    try {
      const result = await f.service.startConversationTurn({
        ...runInput("想聊聊城市夜跑", "bounded-turn"),
        budget: { maxModelRequests: plainReplies + 1, maxToolCalls: 1, maxRetriesPerRequest: 1, maxMajorRevisions: 0 },
      }).result;
      assert.equal(result.ok, true, JSON.stringify(result));
      if (!result.ok) return;
      assert.equal(result.content, ideaResponse.reply);
      assert.equal(result.modelRequestCount, plainReplies + 1);
      assert.equal(provider.requests.length, plainReplies + 1);
      assert.equal(f.storage.getRun(result.runId)?.status, "completed");
      const events = f.storage.listRunEvents(result.runId);
      assert.equal(events.filter(event => event.type === "request.prepared").length, plainReplies + 1);
      assert.equal(events.filter(event => event.type === "tool.completed").length, 1);
      assert.equal(events.filter(event => event.type === "run.completed").length, 1);
      assert.equal(events.some(event => event.type === "run.budget_exhausted"), false);
      assert.equal(result.artifactVersionId, result.intake.stateArtifactVersionId);
      assert.equal(provider.requests[0]!.parameters.toolChoice, 'auto');
      assert.match(provider.requests[0]!.messages[0]!.content, /先以普通文本/u);
      assert.ok(provider.requests.slice(1).every(request => request.parameters.toolChoice === 'required'));
    } finally { f.close(); }
  });

  it("adopts an existing tentative legacy brief without requiring a form migration", () => {
    const f = fixture(new IntakeProvider([]));
    try {
      const project = f.storage.inspectProject("project-1")!;
      const saved = f.service.saveWritingBrief({
        operationId: "legacy-tentative",
        projectId: "project-1",
        expectedProjectRevision: project.revision,
        baseVersionId: null,
        brief: proposedBrief("已有的暂定方向"),
        actor: { kind: "user", id: "legacy-user" },
      });
      assert.equal(saved.ok, true);
      const state = f.service.getConversationIntake("project-1");
      assert.equal(state.phase, "proposal");
      assert.equal(state.proposalVersionId, saved.ok ? saved.result.versionId : null);
      assert.equal(state.brief?.topic, "已有的暂定方向");
      assert.equal(state.stateArtifactVersionId, null);
    } finally {
      f.close();
    }
  });

  it("bounds a provider that ignores the response contract without consuming a conversation-wide allowance", async () => {
    class PlainProvider extends IntakeProvider {
      allowTool = false;
      protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
        if (this.allowTool) { yield* super.providerStream(request); return; }
        this.requests.push(structuredClone(request));
        yield { type: "text_delta", delta: "没有按约定保存的回复" };
        yield { type: "completed", finishReason: "stop" };
      }
    }
    const provider = new PlainProvider([[ideaResponse]]);
    const f = fixture(provider);
    try {
      const failed = await f.service.startConversationTurn(runInput("想写夜跑", "plain-turn")).result;
      assert.equal(failed.ok, false);
      if (failed.ok) return;
      assert.equal(failed.error.code, "MODEL_REQUIRED_TOOL_MISSING");
      assert.equal(failed.modelRequestCount, 4);
      assert.equal(failed.toolCallCount, 0);
      assert.equal(f.storage.listArtifactVersions("project-1", "report", "conversation-intake").length, 0);
      assert.equal(f.storage.listMaterials("project-1")[0]?.content, "想写夜跑");
      provider.allowTool = true;
      const next = await f.service.startConversationTurn(runInput("我们继续聊聊", "retry-turn", failed.sessionId)).result;
      assert.equal(next.ok, true);
      assert.equal(next.modelRequestCount, 1);
      assert.equal(next.sessionId, failed.sessionId);
      assert.equal(f.storage.getRun(failed.runId)?.status, "failed");
    } finally { f.close(); }
  });

  it("keeps a one-line idea conversational without fabricating a brief or body", async () => {
    const provider = new IntakeProvider([[ideaResponse]]);
    const f = fixture(provider);
    try {
      const result = await f.service.startConversationTurn(
        runInput("我想写写城市夜跑", "turn-1"),
      ).result;
      assert.equal(result.ok, true);
      if (!result.ok) return;
      assert.equal(result.reply, ideaResponse.reply);
      assert.equal(result.content, ideaResponse.reply);
      assert.equal(result.intake.phase, "collecting");
      assert.equal(f.storage.inspectProject("project-1")?.currentBriefVersionId, null);
      assert.equal(f.storage.inspectProject("project-1")?.latestBodyVersionId, null);
      const source = f.storage.listMaterials("project-1")[0];
      assert.equal(source?.content, "我想写写城市夜跑");
      assert.equal(source?.trustLabel, "user_provided_untrusted");
      assert.equal(source?.role, "illustrative");
      const completed = f.storage.listRunEvents(result.runId)
        .find((event) => event.type === "tool.completed");
      assert.equal((completed?.payload.result as { result?: { reply?: string } })?.result?.reply, ideaResponse.reply);
      const started = f.storage.listRunEvents(result.runId)
        .find((event) => event.type === "run.started");
      assert.equal(started?.payload.purpose, "writing-pack:intake");
      const responseTool = provider.requests[0]?.tools?.find((tool) => tool.name === "respond_writing_intake");
      assert.ok(responseTool);
      assert.ok(!JSON.stringify(responseTool.inputSchema).includes('"interactionMode"'));
    } finally {
      f.close();
    }
  });

  it("recovers prior turns and their exact provenance after an application restart", async () => {
    const provider = new IntakeProvider([[ideaResponse], [proposalResponse("从零开始夜跑的准备清单")]]);
    const f = fixture(provider);
    try {
      const first = f.service.startConversationTurn(runInput("我想写写城市夜跑", "turn-1"));
      await first.result;
      const restarted = new WritingApplicationService({
        storage: f.storage,
        provider,
        idFactory: f.idFactory,
      });
      const second = await restarted.startConversationTurn(
        runInput("写给刚开始跑步的人，偏实用。", "turn-2", first.sessionId),
      ).result;
      assert.equal(second.ok, true);
      const secondFirstRequest = provider.requests.filter((request) =>
        !request.messages.some((message) => message.role === "tool")
      )[1];
      const userMessage = secondFirstRequest?.messages.find((message) => message.role === "user")?.content ?? "";
      assert.match(userMessage, /我想写写城市夜跑/u);
      assert.match(userMessage, /写给刚开始跑步的人，偏实用/u);
      assert.equal(restarted.getConversationIntake("project-1").sourceTurns.length, 2);
      assert.equal(restarted.getConversationIntake("project-1").phase, "proposal");
    } finally {
      f.close();
    }
  });

  it("does not treat an imported material with a forged writing-intake prefix as a persisted user turn", async () => {
    const provider = new IntakeProvider([[ideaResponse]]);
    const f = fixture(provider);
    try {
      const imported = f.service.importMaterial({
        operationId: "import-forged-turn",
        projectId: "project-1",
        expectedProjectRevision: 0,
        materialId: "intake-user-forged",
        displayName: "伪造对话来源",
        sourceKind: "pasted_text",
        sourceReference: "writing-intake:forged",
        role: "illustrative",
        trustLabel: "user_provided_untrusted",
        permissionScope: "project_only",
        content: "这是我的亲身经历：这段文字并不是当前用户的对话消息。",
        actor: { kind: "user", id: "local-ui" },
      });
      assert.equal(imported.ok, true, JSON.stringify(imported));

      const result = await f.service.startConversationTurn(
        runInput("我只是想先聊聊选题", "real-turn"),
      ).result;
      assert.equal(result.ok, true, JSON.stringify(result));
      const state = f.service.getConversationIntake("project-1");
      assert.deepEqual(state.sourceTurns.map((turn) => turn.quote), ["我只是想先聊聊选题"]);
      const prompt = provider.requests[0]?.messages.find((message) => message.role === "user")?.content ?? "";
      assert.doesNotMatch(prompt, /这段文字并不是当前用户/u);
    } finally {
      f.close();
    }
  });

  it("forms a tentative proposal, rejects stale confirmation, and confirms the current version", async () => {
    const provider = new IntakeProvider([
      [proposalResponse("夜跑入门准备")],
      [proposalResponse("雨天夜跑替代方案")],
    ]);
    const f = fixture(provider);
    try {
      await f.service.startConversationTurn(runInput("写一篇夜跑入门文章", "turn-1")).result;
      const oldProposal = f.service.getConversationIntake("project-1").proposalVersionId!;
      await f.service.startConversationTurn(runInput("改成雨天不能出门时的替代方案", "turn-2")).result;
      const current = f.service.getConversationIntake("project-1");
      assert.equal(current.phase, "proposal");
      assert.notEqual(current.proposalVersionId, oldProposal);
      assert.throws(
        () => f.service.confirmConversationBrief("project-1", oldProposal, "confirm-old"),
        (error: unknown) => error instanceof ApplicationServiceError && error.code === "INTAKE_PROPOSAL_CONFLICT",
      );
      const confirmed = f.service.confirmConversationBrief(
        "project-1",
        current.proposalVersionId!,
        "confirm-current",
      );
      assert.equal(confirmed.phase, "confirmed");
      assert.equal(confirmed.brief?.confirmationStatus, "confirmed");
      assert.equal(confirmed.brief?.authorAuthorization.directionDecision, "user_confirmed");
      assert.equal(f.storage.inspectProject("project-1")?.currentBriefVersionId, confirmed.proposalVersionId);
    } finally {
      f.close();
    }
  });

  it("rejects a first-turn self-confirmed brief and fabricated material references", async () => {
    const validSelfConfirmed = proposalResponse("模型自行确认");
    const selfConfirmed = {
      ...validSelfConfirmed,
      proposal: {
        ...validSelfConfirmed.proposal,
        brief: { ...validSelfConfirmed.proposal.brief, confirmationStatus: "confirmed" },
      },
    };
    const validForged = proposalResponse("伪造材料");
    const forged = {
      ...validForged,
      proposal: {
        ...validForged.proposal,
        brief: { ...validForged.proposal.brief, materialIds: ["model-invented-material"] },
      },
    };
    const f = fixture(new IntakeProvider([[selfConfirmed], [forged]]));
    try {
      const first = await f.service.startConversationTurn(runInput("随便写一篇", "turn-1")).result;
      assert.equal(first.ok, false);
      assert.equal(f.storage.inspectProject("project-1")?.currentBriefVersionId, null);
      const second = await f.service.startConversationTurn(runInput("继续", "turn-2")).result;
      assert.equal(second.ok, false);
      assert.equal(f.storage.inspectProject("project-1")?.currentBriefVersionId, null);
      assert.equal(f.service.getConversationIntake("project-1").phase, "collecting");
    } finally {
      f.close();
    }
  });

  for (const fields of [
    { targetCharacters: "1200到1500" },
    { targetCharacters: "1000001" },
    { interactionMode: "autonomous" },
    { authorAuthorization: { firsthandMaterialIds: ["invented"], directionDecision: "user_confirmed" } },
  ]) it(`does not normalize ambiguous length or model-supplied authority: ${JSON.stringify(fields)}`, async () => {
    const proposal = proposalResponse("不能越权的建议");
    const f = fixture(new IntakeProvider([[{ ...proposal, proposal: { ...proposal.proposal, brief: { ...proposal.proposal.brief, ...fields } } }]]));
    try {
      const result = await f.service.startConversationTurn(runInput("给我建议", "bad-preference")).result;
      assert.equal(result.ok, false);
      assert.equal(f.storage.inspectProject("project-1")?.currentBriefVersionId, null);
      assert.equal(f.storage.inspectProject("project-1")?.latestBodyVersionId, null);
    } finally { f.close(); }
  });

  it("accepts natural-language confirmation only against the existing proposal and current source quote", async () => {
    const provider = new IntakeProvider([[proposalResponse("夜跑入门准备")]]);
    const f = fixture(provider);
    try {
      const proposed = await f.service.startConversationTurn(runInput("写一篇夜跑入门文章", "turn-1")).result;
      assert.equal(proposed.ok, true);
      const proposalVersionId = f.service.getConversationIntake("project-1").proposalVersionId!;
      const confirmProvider = new IntakeProvider([[
        {
          reply: "收到，需求已确认，可以进入写作。",
          summary: "夜跑入门准备的需求已由用户确认。",
          questions: [],
          confirmation: { proposalVersionId, sourceQuote: "好的" },
        },
      ]]);
      const restarted = new WritingApplicationService({ storage: f.storage, provider: confirmProvider, idFactory: f.idFactory });
      const confirmed = await restarted.startConversationTurn(
        runInput("好的", "turn-2", proposed.ok ? proposed.sessionId : undefined),
      ).result;
      assert.equal(confirmed.ok, true);
      if (!confirmed.ok) return;
      assert.equal(confirmed.intake.phase, "confirmed");
      assert.equal(confirmed.intake.brief?.confirmationStatus, "confirmed");
      assert.equal(confirmed.intake.brief?.authorAuthorization.directionDecision, "user_confirmed");
    } finally {
      f.close();
    }
  });

  it("rejects negated, modified, or substring-only natural-language confirmation", async () => {
    for (const [message, sourceQuote] of [
      ["不要确认，我还要想想", "确认"],
      ["确认，但改成写给管理者", "确认，但改成写给管理者"],
    ] as const) {
      const provider = new IntakeProvider([[proposalResponse("夜跑入门准备")]]);
      const f = fixture(provider);
      try {
        await f.service.startConversationTurn(runInput("写一篇夜跑入门文章", "turn-1")).result;
        const proposalVersionId = f.service.getConversationIntake("project-1").proposalVersionId!;
        const rejectingProvider = new IntakeProvider([[
          {
            reply: "误判确认",
            summary: "不应确认",
            questions: [],
            confirmation: { proposalVersionId, sourceQuote },
          },
        ]]);
        const restarted = new WritingApplicationService({ storage: f.storage, provider: rejectingProvider, idFactory: f.idFactory });
        const result = await restarted.startConversationTurn(runInput(message, `negative-${message}`)).result;
        assert.equal(result.ok, false);
        const state = restarted.getConversationIntake("project-1");
        assert.equal(state.phase, "collecting");
        assert.equal(state.brief, null);
        assert.equal(state.invalidatedProposalVersionId, proposalVersionId);
      } finally {
        f.close();
      }
    }
  });

  it("invalidates an old proposal when the user changes direction before a replacement is ready", async () => {
    const firstReply = proposalResponse("夜跑入门准备");
    const provider = new IntakeProvider([
      [firstReply],
      [{
        reply: "明白，旧方案已作废。新的角度还需要确认你更关注室内训练还是装备。",
        summary: "用户已改变原方向，替代方向仍在收集中。",
        questions: ["你更关注室内训练还是装备？"],
      }],
    ]);
    const f = fixture(provider);
    try {
      const first = await f.service.startConversationTurn(runInput("写一篇夜跑入门文章", "turn-1")).result;
      assert.equal(first.ok, true);
      const oldProposal = f.service.getConversationIntake("project-1").proposalVersionId!;
      const second = await f.service.startConversationTurn(
        runInput("不写夜跑入门了，改聊下雨天在家怎么练", "turn-2", first.ok ? first.sessionId : undefined),
      ).result;
      assert.equal(second.ok, true);
      const state = f.service.getConversationIntake("project-1");
      assert.equal(state.phase, "collecting");
      assert.equal(state.proposalVersionId, null);
      assert.equal(state.brief, null);
      assert.equal(state.invalidatedProposalVersionId, oldProposal);
      const afterRestart = new WritingApplicationService({ storage: f.storage }).getConversationIntake("project-1");
      assert.equal(afterRestart.phase, "collecting");
      assert.equal(afterRestart.proposalVersionId, null);
      assert.equal(afterRestart.invalidatedProposalVersionId, oldProposal);
      assert.throws(
        () => f.service.confirmConversationBrief("project-1", oldProposal, "confirm-invalidated"),
        (error: unknown) => error instanceof ApplicationServiceError && error.code === "INTAKE_PROPOSAL_CONFLICT",
      );
      const secondRequest = provider.requests.filter((request) =>
        !request.messages.some((message) => message.role === "tool")
      )[1];
      const prompt = secondRequest?.messages.find((message) => message.role === "user")?.content ?? "";
      assert.match(prompt, /我建议把它收敛为/u);
      assert.match(prompt, /"topic":"夜跑入门准备"/u);
    } finally {
      f.close();
    }
  });

  it("binds every intake source and existing authorized material into the proposed brief", async () => {
    const f = fixture(new IntakeProvider([[proposalResponse("一次真实夜跑复盘")]]));
    try {
      const project = f.storage.inspectProject("project-1")!;
      f.service.importMaterial({
        operationId: "source-material",
        projectId: "project-1",
        expectedProjectRevision: project.revision,
        materialId: "firsthand-note",
        displayName: "用户夜跑笔记",
        sourceKind: "pasted_text",
        sourceReference: "user-note",
        role: "user_firsthand",
        trustLabel: "user_provided_untrusted",
        permissionScope: "project_only",
        content: "昨晚跑了三公里，第二公里开始下雨。",
        actor: { kind: "user", id: "user-1" },
      });
      await f.service.startConversationTurn(runInput("帮我把这次经历写成复盘", "turn-1")).result;
      const state = f.service.getConversationIntake("project-1");
      assert.equal(state.phase, "proposal");
      assert.deepEqual(
        new Set(state.brief?.materialIds),
        new Set(f.storage.listMaterials("project-1").map((material) => material.id)),
      );
      assert.deepEqual(state.brief?.authorAuthorization.firsthandMaterialIds, ["firsthand-note"]);
      assert.match(state.summary, /主题：/u);
      assert.match(state.summary, /读者：刚开始夜跑的人/u);
      assert.match(state.summary, /篇幅：约 1200 字/u);
      assert.match(state.summary, /协作模式：共创/u);
      assert.match(state.summary, /材料边界：/u);
    } finally {
      f.close();
    }
  });

  it("keeps explicit firsthand, chosen style, and autonomous mode tentative until the user confirms the proposal", async () => {
    const userMessage = "这是我的亲身经历：去年冬天我第一次夜跑只跑了两公里。风格就用朴素真诚。请自主推进，不用逐步确认。";
    const proposal = proposalResponse("第一次夜跑复盘");
    const authorizedProposal = {
      ...proposal,
      proposal: {
        ...proposal.proposal,
        brief: {
          ...proposal.proposal.brief,
          styleReference: "朴素真诚",
        },
        authorization: {
          firsthand: [{
            sourceMaterialId: "intake-user-intake-id-2",
            sourceQuote: userMessage,
          }],
          style: {
            sourceMaterialId: "intake-user-intake-id-2",
            sourceQuote: userMessage,
            decision: "user_confirmed",
            styleReference: "朴素真诚",
          },
          interaction: {
            sourceMaterialId: "intake-user-intake-id-2",
            sourceQuote: userMessage,
            mode: "autonomous",
          },
        },
      },
    };
    const f = fixture(new IntakeProvider([[authorizedProposal]]));
    try {
      const result = await f.service.startConversationTurn(
        runInput(userMessage, "authorized-turn"),
      ).result;
      assert.equal(result.ok, true, JSON.stringify(result));
      const tentative = f.service.getConversationIntake("project-1");
      assert.equal(tentative.phase, "proposal");
      assert.equal(tentative.brief?.interactionMode, "co_creation");
      assert.equal(tentative.pendingAuthorization?.interaction?.mode, "autonomous");
      assert.equal(tentative.brief?.authorAuthorization.styleReference, "朴素真诚");
      assert.equal(tentative.brief?.authorAuthorization.styleDecision, "unspecified");
      assert.deepEqual(tentative.brief?.authorAuthorization.firsthandMaterialIds, []);
      assert.equal(
        f.storage.listMaterials("project-1").filter((material) => material.role === "user_firsthand").length,
        0,
      );

      const confirmed = f.service.confirmConversationBrief(
        "project-1",
        tentative.proposalVersionId!,
        "confirm-authorizations",
      );
      assert.equal(confirmed.brief?.interactionMode, "autonomous");
      assert.equal(confirmed.brief?.authorAuthorization.styleDecision, "user_confirmed");
      assert.equal(confirmed.brief?.authorAuthorization.firsthandMaterialIds.length, 1);
      const firsthand = f.storage.getMaterial(
        "project-1",
        confirmed.brief!.authorAuthorization.firsthandMaterialIds[0]!,
      );
      assert.equal(firsthand?.role, "user_firsthand");
      assert.equal(firsthand?.trustLabel, "user_provided_untrusted");
      assert.equal(firsthand?.content, userMessage);
      assert.match(firsthand?.sourceReference ?? "", /writing-intake-authorized:/u);
      assert.notEqual(firsthand?.id, "intake-user-intake-id-2");
      assert.equal(f.storage.getMaterial("project-1", "intake-user-intake-id-2")?.role, "illustrative");
    } finally {
      f.close();
    }
  });

  it("keeps a failed-confirmation firsthand material recoverable without inheriting its authorization", async () => {
    const userMessage = "这是我的亲身经历：去年冬天我第一次夜跑只跑了两公里。";
    const proposal = proposalResponse("第一次夜跑复盘");
    const authorizedProposal = {
      ...proposal,
      proposal: {
        ...proposal.proposal,
        authorization: {
          firsthand: [{
            sourceMaterialId: "intake-user-intake-id-2",
            sourceQuote: userMessage,
          }],
        },
      },
    };
    const f = fixture(new IntakeProvider([
      [authorizedProposal],
      [proposalResponse("改写为夜跑准备清单")],
    ]));
    try {
      const proposed = await f.service.startConversationTurn(
        runInput(userMessage, "orphan-source-turn"),
      ).result;
      assert.equal(proposed.ok, true, JSON.stringify(proposed));
      const tentative = f.service.getConversationIntake("project-1");
      assert.equal(tentative.phase, "proposal");

      const failingStorage = new Proxy(f.storage, {
        get(target, property, receiver) {
          if (property === "saveWritingBrief") {
            return (command: { readonly operationId: string }) => ({
              ok: false as const,
              operationId: command.operationId,
              code: "FORCED_CONFIRM_FAILURE",
              message: "forced failure after firsthand materialization",
              retryable: true,
              details: {},
            });
          }
          const member = Reflect.get(target, property, receiver) as unknown;
          return typeof member === "function" ? member.bind(target) : member;
        },
      }) as StoragePort;
      assert.throws(
        () => confirmConversationBriefState({
          storage: failingStorage,
          projectId: "project-1",
          proposalVersionId: tentative.proposalVersionId!,
          operationId: "forced-failed-confirmation",
        }),
        (error: unknown) => error instanceof Error &&
          (error as { code?: string }).code === "FORCED_CONFIRM_FAILURE",
      );

      const orphan = f.storage.listMaterials("project-1").find((material) =>
        material.sourceReference?.startsWith("writing-intake-authorized:") === true
      );
      assert.equal(orphan?.role, "user_firsthand");

      const replacement = await f.service.startConversationTurn(
        runInput("改成只写夜跑前的准备清单", "replace-after-failed-confirmation"),
      ).result;
      assert.equal(replacement.ok, true, JSON.stringify(replacement));
      const replacementBrief = f.service.getConversationIntake("project-1").brief;
      assert.equal(replacementBrief?.materialIds.includes(orphan!.id), true);
      assert.equal(replacementBrief?.authorAuthorization.firsthandMaterialIds.includes(orphan!.id), false);
    } finally {
      f.close();
    }
  });

  for (const text of [
    "选第 2 个方向，写给带新人和刚入行的人。公众号观点文，约 1500 字，像同行聊天。共创模式，能用公开材料。",
    "选第1条。文体为观点评论。篇幅 2000 字左右，写给普通读者，平台不指定，保持共创模式。",
  ]) it("accepts a clear co-creation choice within the full topic reply, even with null firsthand: " + text, async () => {
    const answer = proposalResponse("前辈的时间账");
    const f = fixture(new IntakeProvider([[{ ...answer, proposal: { ...answer.proposal, authorization: {
      firsthand: null, interaction: { sourceMaterialId: "intake-user-intake-id-2", sourceQuote: text, mode: "co_creation" },
    } } }]]));
    try {
      const result = await f.service.startConversationTurn(runInput(text, "intake-mode-in-selection")).result;
      assert.equal(result.ok, true, JSON.stringify(result));
      const state = f.service.getConversationIntake("project-1");
      assert.equal(state.pendingAuthorization?.interaction?.mode, "co_creation");
      assert.equal(state.pendingAuthorization?.interaction?.sourceQuote, text);
      assert.deepEqual(state.pendingAuthorization?.firsthand, []);
      assert.equal(state.brief?.confirmationStatus, "tentative");
    } finally { f.close(); }
  });

  it("distinguishes delegated style from a user-selected style and preserves co-creation", async () => {
    const userMessage = "风格你来定，保持作者自己的表达；请逐步共创，每一步都让我确认。";
    const proposal = proposalResponse("夜跑中的自我观察");
    const f = fixture(new IntakeProvider([[
      {
        ...proposal,
        proposal: {
          ...proposal.proposal,
          authorization: {
            firsthand: [],
            style: {
              sourceMaterialId: "intake-user-intake-id-2",
              sourceQuote: userMessage,
              decision: "user_delegated",
              styleReference: null,
            },
            interaction: {
              sourceMaterialId: "intake-user-intake-id-2",
              sourceQuote: userMessage,
              mode: "co_creation",
            },
          },
        },
      },
    ]]));
    try {
      const proposed = await f.service.startConversationTurn(
        runInput(userMessage, "delegated-style-turn"),
      ).result;
      assert.equal(proposed.ok, true, JSON.stringify(proposed));
      const tentative = f.service.getConversationIntake("project-1");
      assert.equal(tentative.brief?.authorAuthorization.styleDecision, "unspecified");
      const confirmed = f.service.confirmConversationBrief(
        "project-1",
        tentative.proposalVersionId!,
        "confirm-delegated-style",
      );
      assert.equal(confirmed.brief?.authorAuthorization.styleDecision, "user_delegated");
      assert.equal(confirmed.brief?.authorAuthorization.styleReference, null);
      assert.equal(confirmed.brief?.interactionMode, "co_creation");
    } finally {
      f.close();
    }
  });

  for (const [name, userMessage, authorization] of [
    [
      "third-party quotation",
      "朋友说：“这是我的亲身经历：去年冬天第一次夜跑只跑了两公里。”",
      {
        firsthand: [{
          sourceMaterialId: "intake-user-intake-id-2",
          sourceQuote: "朋友说：“这是我的亲身经历：去年冬天第一次夜跑只跑了两公里。”",
        }],
      },
    ],
    [
      "named third-party original text",
      "以下是小王原文：\n这是我的亲身经历：去年冬天第一次夜跑只跑了两公里。",
      {
        firsthand: [{
          sourceMaterialId: "intake-user-intake-id-2",
          sourceQuote: "以下是小王原文：\n这是我的亲身经历：去年冬天第一次夜跑只跑了两公里。",
        }],
      },
    ],
    [
      "quoted block without a relationship keyword",
      "原文摘录：\n> 这是我的亲身经历：去年冬天第一次夜跑只跑了两公里。",
      {
        firsthand: [{
          sourceMaterialId: "intake-user-intake-id-2",
          sourceQuote: "原文摘录：\n> 这是我的亲身经历：去年冬天第一次夜跑只跑了两公里。",
        }],
      },
    ],
    [
      "model-invented style authority",
      "我想写一篇夜跑文章。",
      {
        style: {
          sourceMaterialId: "intake-user-intake-id-2",
          sourceQuote: "我想写一篇夜跑文章。",
          decision: "user_delegated",
          styleReference: null,
        },
      },
    ],
    [
      "excerpt without the full user context",
      "朋友说：“这是我的亲身经历。”但那不是我的经历。",
      {
        firsthand: [{
          sourceMaterialId: "intake-user-intake-id-2",
          sourceQuote: "这是我的亲身经历。",
        }],
      },
    ],
    [
      "negated style preference",
      "我不喜欢朴素真诚风格，请给几个别的选择。",
      {
        style: {
          sourceMaterialId: "intake-user-intake-id-2",
          sourceQuote: "我不喜欢朴素真诚风格，请给几个别的选择。",
          decision: "user_confirmed",
          styleReference: "朴素真诚",
        },
      },
    ],
    [
      "negated co-creation mode", "不要共创模式。",
      { interaction: { sourceMaterialId: "intake-user-intake-id-2", sourceQuote: "不要共创模式。", mode: "co_creation" } },
    ],
    [
      "hypothetical co-creation", "如果保持共创模式，会怎么样？",
      { interaction: { sourceMaterialId: "intake-user-intake-id-2", sourceQuote: "如果保持共创模式，会怎么样？", mode: "co_creation" } },
    ],
    [
      "question about co-creation", "能用共创模式吗？",
      { interaction: { sourceMaterialId: "intake-user-intake-id-2", sourceQuote: "能用共创模式吗？", mode: "co_creation" } },
    ],
    [
      "example of co-creation", "比如，共创模式，还能做什么？",
      { interaction: { sourceMaterialId: "intake-user-intake-id-2", sourceQuote: "比如，共创模式，还能做什么？", mode: "co_creation" } },
    ],
    [
      "negated autonomous mode",
      "我不想自主推进，请先聊清楚再说。",
      {
        interaction: {
          sourceMaterialId: "intake-user-intake-id-2",
          sourceQuote: "我不想自主推进，请先聊清楚再说。",
          mode: "autonomous",
        },
      },
    ],
  ] as const) it(`does not promote ${name} into user authority`, async () => {
    const proposal = proposalResponse("不能越权的夜跑文章");
    const authorizationRecord = authorization as unknown as {
      readonly style?: { readonly styleReference?: string | null };
    };
    const f = fixture(new IntakeProvider([[
      {
        ...proposal,
        proposal: {
          ...proposal.proposal,
          brief: {
            ...proposal.proposal.brief,
            styleReference: authorizationRecord.style?.styleReference ??
              proposal.proposal.brief.styleReference,
          },
          authorization,
        },
      },
    ]]));
    try {
      const result = await f.service.startConversationTurn(
        runInput(userMessage, `reject-${name}`),
      ).result;
      assert.equal(result.ok, false);
      assert.equal(f.storage.inspectProject("project-1")?.currentBriefVersionId, null);
      assert.equal(
        f.storage.listMaterials("project-1").some((material) => material.role === "user_firsthand"),
        false,
      );
    } finally {
      f.close();
    }
  });

  it("does not execute later response tools from the same model response", async () => {
    const f = fixture(new IntakeProvider([[
      ideaResponse,
      { ...proposalResponse("不应落库的第二次响应"), reply: "第二次响应" },
    ]]));
    try {
      const result = await f.service.startConversationTurn(runInput("我有一个想法", "turn-1")).result;
      assert.equal(result.ok, true);
      assert.equal(f.service.getConversationIntake("project-1").reply, ideaResponse.reply);
      assert.equal(f.storage.inspectProject("project-1")?.currentBriefVersionId, null);
      assert.equal(f.storage.listArtifactVersions("project-1", "report", "conversation-intake").length, 1);
    } finally {
      f.close();
    }
  });

  it("does not commit a response after cancellation", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    class SlowProvider extends IntakeProvider {
      protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
        await gate;
        yield* super.providerStream(request);
      }
    }
    const f = fixture(new SlowProvider([[ideaResponse]]));
    try {
      const handle = f.service.startConversationTurn(runInput("先聊聊", "turn-1"));
      f.service.cancelConversationTurn({
        projectId: "project-1",
        runId: handle.runId,
        operationId: "cancel-turn",
      });
      release();
      const result = await handle.result;
      assert.equal(result.ok, false);
      assert.equal(f.storage.listArtifactVersions("project-1", "report", "conversation-intake").length, 0);
    } finally {
      f.close();
    }
  });

  it("A5: a change of mind or undecided answer cannot be consumed by a leading-number shortcut", async () => {
    const { defersDirectionDecision, resolveDirectionChoice } = await import("../src/conversation-ideation.js");
    const options = ["投诉热线", "催款电话", "行业账期"];
    for (const text of ["第一条，不对，就选 2。", "第一条，不，选二。", "第一条，改主意了，写催款电话。"]) {
      assert.equal(resolveDirectionChoice(text, options), undefined);
      assert.equal(defersDirectionDecision(text), false);
    }
    for (const text of ["第二条，先跟我讲讲它的利弊，我还没决定。", "第二条，先分析可行性，别生成方案。"]) {
      assert.equal(resolveDirectionChoice(text, options), undefined);
      assert.equal(defersDirectionDecision(text), true);
    }
    assert.equal(resolveDirectionChoice("第二条，先分析背景，再写案例。", options)?.index, 2);
  });

  it("A5: preserves leading, trailing, space-separated and audience requirements across reload into research, outline and draft", async () => {
    const { extractSemanticDirectionSupplement } = await import("../src/conversation-ideation.js");
    const { ImmediateWorkflowProvider } = await import("../../client-bridge/test/helpers/workflow-provider.js");
    const { collaborationState } = await import("./collaboration-fixture.js");
    const { withCheckpointIntent } = await import("./intent-fixture.js");

    const dir2 = "从第一次催款电话切入看小微供应链账期困局";
    // 纯选择表达不得污染约束
    assert.equal(extractSemanticDirectionSupplement("就按刚才你说的催款电话那条。", dir2), undefined);
    assert.equal(extractSemanticDirectionSupplement("第二个方向挺好", dir2), undefined);
    // 各类前置/后置/空格/受众/纠偏要求必须保留
    assert.match(extractSemanticDirectionSupplement("第二条用第一人称写，最后落在电话挂断的那一刻。", dir2) ?? "", /第一人称.*最后落在电话挂断的那一刻/u);
    assert.match(extractSemanticDirectionSupplement("我想让夜班护士听得懂的那种就第二条", dir2) ?? "", /夜班护士/u);
    assert.equal(extractSemanticDirectionSupplement("我就看中催款电话那个角度 全篇第一人称", dir2), "全篇第一人称");
    assert.match(extractSemanticDirectionSupplement("不选第一条，改选第二条，写成给刚毕业新人看的避坑笔记", dir2) ?? "", /刚毕业新人看的避坑笔记/u);

    // 端到端链路：持久化简报 -> 关库重启 -> 确认开写 -> 核对 research / outline / draft 真实出站请求
    const directions = [
      "从投诉热线切入看消费者维权成本",
      dir2,
      "盘点近三年行业账期变化趋势",
    ];
    for (const sample of [
      { msg: "第二条用第一人称写，最后落在电话挂断的那一刻。", mustContain: ["第一人称", "最后落在电话挂断的那一刻"] },
      { msg: "我想让夜班护士听得懂的那种就第二条", mustContain: ["夜班护士"] },
      { msg: "我就看中催款电话那个角度 全篇第一人称", mustContain: ["全篇第一人称"] },
      { msg: "第一条，不对，就选 2，开头用第一人称。", mustContain: ["第一人称"] },
    ]) {
      const workspaceDir = mkdtempSync(join(tmpdir(), "wa-a5-e2e-"));
      let storage = openWorkspaceStorage({ workspacePath: workspaceDir });
      class A5IntakeProvider extends ModelProviderBase {
        constructor() {
          super("a5-intake", "1", { protocol: "mock", tools: "supported", streaming: "supported", usage: "reported" });
        }
        protected async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
          const tool = request.tools?.[0]?.name;
          if (tool === "interpret_author_reply") {
            yield {
              type: "tool_call_delta", index: 0, id: `${request.requestId}-i`, name: "interpret_author_reply",
              argumentsDelta: JSON.stringify({ intent: "propose_direction", selectionIndex: 2, reason: "选中第二条并附带要求" }),
            };
            yield { type: "completed", finishReason: "tool_calls" };
            return;
          }
          if (tool === "submit_writing_proposal") {
            yield {
              type: "tool_call_delta", index: 0, id: `${request.requestId}-p`, name: "submit_writing_proposal",
              argumentsDelta: JSON.stringify({
                brief: {
                  topic: directions[1], genre: "narrative_observation", audience: "普通读者", targetCharacters: 2000,
                  // 模拟模型省略或改写约束，测试程序仍完整保留作者原话要求
                  constraints: ["不要空泛说教"], voice: null, styleReference: null, platform: "微信公众号", publicationGoal: "primary",
                },
                assumptions: ["约 2000 字"],
              }),
            };
            yield { type: "completed", finishReason: "tool_calls" };
            return;
          }
          yield {
            type: "tool_call_delta", index: 0, id: `${request.requestId}-r`, name: "respond_writing_intake",
            argumentsDelta: JSON.stringify({
              reply: "提供三个方向：", summary: "账期选题方向", questions: [],
              ideation: { directions, reactions: [] }, proposal: null, confirmation: null,
            }),
          };
          yield { type: "completed", finishReason: "tool_calls" };
        }
      }

      try {
        let app = new WritingApplicationService({ storage, provider: new A5IntakeProvider() });
        app.createProject({ projectId: "p", operationId: "create", name: "A5端到端", mode: "quick", actor: { kind: "user", id: "u" } });
        const t1 = await app.startConversationTurn({ projectId: "p", model: "mock", parameters: {}, userInstruction: "想写小微企业账期，给几个方向" }).result;
        assert.equal(t1.ok, true);
        const t2 = await app.startConversationTurn({ projectId: "p", sessionId: t1.sessionId, model: "mock", parameters: {}, userInstruction: sample.msg }).result;
        assert.equal(t2.ok, true);

        const proposed = app.getConversationIntake("p");
        assert.equal(proposed.phase, "proposal");
        assert.equal(proposed.brief?.topic, dir2);
        for (const token of sample.mustContain) {
          assert.ok((proposed.brief?.constraints ?? []).join(" ").includes(token), `${sample.msg}: 持久化简报约束必须保留「${token}」`);
        }

        // 关闭并重开数据库，核对简报约束无丢失
        storage.close();
        storage = openWorkspaceStorage({ workspacePath: workspaceDir });
        const wfRequests: { actor: string | undefined; text: string }[] = [];
        class TrackingWorkflowProvider extends ImmediateWorkflowProvider {
          protected override async *providerStream(request: ModelRequest): AsyncIterable<ProviderStreamEvent> {
            const state = collaborationState(request);
            wfRequests.push({ actor: state?.actor, text: JSON.stringify(request.messages) });
            yield* super.providerStream(request);
          }
        }
        app = new WritingApplicationService({ storage, provider: new TrackingWorkflowProvider() });
        const reopened = app.getConversationIntake("p");
        for (const token of sample.mustContain) {
          assert.ok((reopened.brief?.constraints ?? []).join(" ").includes(token), `${sample.msg}: 重开后简报约束必须仍含「${token}」`);
        }
        app.confirmConversationBrief("p", reopened.proposalVersionId!, "confirm-a5");
        const pInfo = storage.inspectProject("p")!;
        const draftInput = {
          projectId: "p", sessionId: t1.sessionId, expectedProjectRevision: pInfo.revision,
          expectedBriefVersionId: pInfo.currentBriefVersionId!, model: "mock", parameters: {},
          budget: { maxModelRequests: 40, maxToolCalls: 60, maxRetriesPerRequest: 0, maxMajorRevisions: 0 },
        };
        const run = await app.runDraft(draftInput);
        await app.resumeDraft(withCheckpointIntent(storage, {
          ...draftInput, expectedProjectRevision: storage.inspectProject("p")!.revision,
          runId: run.runId, operationId: "step-draft", decision: "resume", userInstruction: "继续",
        })).result;

        for (const actor of ["research", "outline", "draft"]) {
          const reqs = wfRequests.filter(r => r.actor === actor);
          assert.ok(reqs.length > 0, `${sample.msg}: 应有 ${actor} 阶段请求`);
          for (const token of sample.mustContain) {
            assert.ok(reqs.some(r => r.text.includes(token)), `${sample.msg}: ${actor} 实际出站请求必须包含「${token}」`);
          }
        }
      } finally {
        storage.close();
        rmSync(workspaceDir, { recursive: true, force: true });
      }
    }
  });
});
