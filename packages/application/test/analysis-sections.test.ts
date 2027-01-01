import assert from 'node:assert/strict';
import test from 'node:test';
import { editorialPlanFixture } from './collaboration-fixture.js';
import { draftSectionDiscovery, analysisSectionLayout, analysisSectionRepair, applyAnalysisSectionAnchors, sectionLayoutPrompt, withoutArticleSubheadings } from '../src/analysis-sections.js';
import { readColumnSketch, type PrewritingAssessment } from '../src/prewriting.js';
import { columnSketchForAssignment, sketchInstructions } from '../src/column-sketch.js';
import { DEFAULT_RUN_BUDGET, EMPTY_RUN_USAGE, type RunRecord, type RuntimeEvent } from '../../runtime/session/src/index.js';
import { replayReadingHandoff, type ReadingHandoffFixture } from './reading-handoff-replay.js';

test('turns a planning question into a private writing cue without treating a quote as a question', () => {
  const sections = [
    '票买好了就能走吗？大雨后车站取消了末班车。',
    '还有公交吗？',
    '“我怎么回家？”她把手机递给售票员。',
    '他问，末班车开了吗？售票员摇头。',
    '谁负责？谁知情？乘客们还在等。',
    '公告只写了市区线路。',
  ].map(readerGain => ({ heading: '站台上', readerGain }));
  const old = structuredClone(sections);
  const result = sections.map(draftSectionDiscovery);
  assert.equal(result[0]!.readerGain, '大雨后车站取消了末班车。');
  assert.match(result[0]!.advance, /票买好了就能走吗？/u);
  assert.deepEqual(result.slice(1).map(x => x.readerGain), sections.slice(1).map(x => x.readerGain));
  assert.deepEqual(sections, old);
});

test('draft flags a loss of alternatives in the working heading without changing an approved layout', () => {
  const sections = [{ heading: '退款或换货', readerGain: '顾客可以申请退款或换货。' },
    { heading: '退了钱也换了货', readerGain: '顾客可以申请退款或换货。' }];
  const prompt = sectionLayoutPrompt({ omitSubheadings: false, sections });
  assert.match(prompt, /第2节.*备选做法.*作者指定/u);
  assert.doesNotMatch(sectionLayoutPrompt({ omitSubheadings: false, sections: sections.slice(0, 1) }), /备选做法/u);
  assert.equal(sections[1]?.heading, '退了钱也换了货');
});

const topic = '换供应商之前，哪些工作要重新做';
const sections = [
  { heading: '先查验收记录', readerGain: '知道怎样从最近一次验收确认已完成的事。' },
  { heading: '交接缺哪些权限', readerGain: '知道哪些权限缺失会阻断维护。' },
  { heading: '旧配置上的依赖', readerGain: '理解为什么要核对旧配置。' },
  { heading: '谁接下一次值班', readerGain: '知道怎么让新的值班人接手。' },
];
const paragraphs = [
  '运维负责人把换供应商的消息发进了群。',
  '采购翻出最近一次验收邮件，交付清单还挂在附件里。',
  '值班工程师试着登入告警系统，页面提示账户权限不足。',
  '数据库备份还用着旧目录，恢复脚本把这个地址写在了配置里。',
  '下周一的值班表没人签字，组长约了交接双方当面过一遍。',
  '散会时负责人把新工单分给接班的人。',
];
const title = '# 换供应商前的那次交接';
const original = [title, ...paragraphs].join('\r\n\r\n');
const anchorIds = ['p2', 'p3', 'p4', 'p5'];
const expected = [title, paragraphs[0], ...sections.flatMap((section, index) => [`## ${section.heading}`, paragraphs[index + 1]]), paragraphs.at(-1)].join('\r\n\r\n');
const stateOf = (request: { messages: readonly { content: string }[] }) => JSON.parse(request.messages[1]!.content.split('\nCOLLABORATION_STATE=').at(-1)!);

const assessment: PrewritingAssessment = {
  decision: 'ready', promise: topic, reason: '先从交接当日展开。', readerPayoff: '知道交接时该确认哪些任务。',
  readingRoute: { question: topic, moments: [] },
  narrativePlan: { questionToAnswer: topic, openingSituation: paragraphs[0]!, analysisSections: sections, ending: { focus: paragraphs.at(-1)! } },
  premises: [], sections: [], queries: [], questions: [],
};
const reading = { url: 'https://example.org/handover', finalUrl: 'https://example.org/handover', text: '交接留一份清单。',
  bodyHash: 'fixture', truncated: false, instructionAuthority: 'none' as const };
const fixture: ReadingHandoffFixture = {
  brief: { schemaVersion: 1, topic, genre: 'explanatory_analysis', audience: '运维负责人', lengthTarget: { targetCharacters: 800 },
    materialIds: [], constraints: [], interactionMode: 'autonomous', platform: null, publicationGoal: 'not_applicable',
    authorAuthorization: { voice: null, styleReference: null, styleDecision: 'unspecified', directionDecision: 'user_confirmed', firsthandMaterialIds: [] },
    confirmationStatus: 'confirmed' },
  assessment, authorReplies: [topic], rawAuthorText: [topic], firstReading: reading, supplement: reading,
  researchLedger: '{"claims":[],"notes":"只写交接工作。"}',
};

const payoff = '交接表上有备份，接手的人却没有恢复权限。哪一天能接手要看第一次能独立恢复的时间。';
const demonstration = { framing: 'hypothetical', detail: '清单上写的是“备份成功”。', alternative: '恢复时弹出的却是“只有原管理员可以操作”。',
  consequence: '旧公司的账号已被停用，复制一份相同的备份也解不开这个问题。' };
const column = { ...fixture, brief: { ...fixture.brief, genre: 'argument_commentary' as const, publicationGoal: 'primary' as const },
  researchLedger: JSON.stringify({ claims: [{ evidence_id: 'E042', claim_type: 'other', claim_text: reading.text, source_quote: reading.text,
    source_title: '交接记事', source_publisher: '模拟报刊', source_url: reading.url, accessed_at: '离线测试', reliability: 'medium',
    use_boundary: '只说交接清单', verification_status: 'source_verified' }], notes: '', editorialPlan: editorialPlanFixture(['E042']) }) };
const moment = { sourceUrl: reading.url, quote: reading.text, interest: '交接时留下的东西。' };
const argument = { readerPayoff: payoff, narrativePlan: { openingSituation: paragraphs[0], demonstration, analysisSections: sections,
  ending: { focus: paragraphs.at(-1) } } };

test('the brief sketch is optional, bounded and only reused for the current assignment', () => {
  const run: RunRecord = { id: 'r', projectId: 'p', sessionId: 's', status: 'running', planVersion: 'v',
    budget: DEFAULT_RUN_BUDGET, usage: EMPTY_RUN_USAGE, lastCommittedEventSeq: 0, stopReason: null,
    createdAt: '', startedAt: '', completedAt: null };
  const event: RuntimeEvent = { id: 'e', runId: 'r', projectId: 'p', projectSeq: 1, operationId: 'op', occurredAt: '',
    type: 'tool.completed', payload: { result: { ok: true, toolName: 'record_column_sketch', result: { decisionId: 'd', sketch: '这笔费用是谁付的？' } } } };
  assert.equal(columnSketchForAssignment(run, [event], 'old'), null);
  assert.equal(columnSketchForAssignment(run, [event], 'd'), '这笔费用是谁付的？');
  for (const cost of [{ modelRequests: run.budget.maxModelRequests - 2 }, { toolCalls: run.budget.maxToolCalls - 2 }]) {
    const busy = { ...run, usage: { ...run.usage, ...cost } };
    assert.equal(columnSketchForAssignment(busy, [], 'd'), '');
    assert.equal(columnSketchForAssignment(busy, [{ ...event, type: 'run.resumed', payload: { loopAllowanceBaseline: cost } }], 'd'), null);
  }
  assert.deepEqual(sketchInstructions(['2', '2026', '加上代价', '加上代价', 'https://example.org']), ['2026', '加上代价']);
});

test('a legacy sketch cannot supply an interview or verified sources', () => {
  assert.deepEqual(readColumnSketch('需要阅读当事人的调查报告。'), { note: '需要阅读当事人的调查报告。' });
  assert.deepEqual(readColumnSketch(JSON.stringify(argument).slice(0, -2)), {});
  for (const narrativePlan of [
    { ...argument.narrativePlan, ending: { focus: '这位工程师后来跟我说，他从来没有收到过邮件。' } },
    { ...argument.narrativePlan, demonstration: { ...demonstration, framing: 'documented' } },
  ]) assert.deepEqual(readColumnSketch(JSON.stringify({ ...argument, narrativePlan })), {});
  assert.deepEqual(readColumnSketch('```json\n' + JSON.stringify(argument) + '\n```'), { argument });
  const note = (consequenceNote: string | null) => JSON.stringify({ ...argument, narrativePlan: { ...argument.narrativePlan,
    demonstration: { ...demonstration, consequenceNote } } });
  assert.deepEqual(readColumnSketch(note(null)), { argument });
  assert.deepEqual(readColumnSketch(note('会改变读者的理解')), {});
});

test('discovery recovers an intact observation from a unique shortened share link, never from another page or altered quote', () => {
  const page = 'https://example.org/articles/42/';
  const url = page + '?app=paper&upstream_biz=feed&gd_ext_json=metadata&source=m_redirect&wid=1#1';
  const shortened = page + '?app=paper&upstream_biz=feed&gd_ext_json=truncated#1';
  const quote = '夜班工人多花了两小时等车，宁可多走一站路。';
  const source = { url, text: '班车延误。' + quote };
  const note = { sourceUrl: shortened, quote, interest: '原先的班车比走路慢。' };
  const read = (item = note, sources = [source]) => readColumnSketch(JSON.stringify({ moments: [item] }), sources);
  assert.deepEqual(read(), { discoveries: [{ ...note, sourceUrl: url }] });
  for (const sourceUrl of [shortened.replace('42', '43'), shortened.replace('paper', 'doc'),
    shortened.replace('org', 'com'), shortened.replace('#1', '&version=42'), shortened.replace('#1', '&app=paper')]) {
    assert.deepEqual(read({ ...note, sourceUrl }), {});
  }
  assert.deepEqual(read({ ...note, quote: quote.replace('两小时', '一小时') }), {});
  assert.deepEqual(read(note, [source, { ...source, url: url.replace('wid=1', 'wid=2') }]), {});
  assert.deepEqual(read(note, [{ ...source, url: url.replace('#1', '&page=2') }]), {});
});

test('discovery checks each original passage against the correct source and ignores fabricated or duplicate notes', () => {
  const other = { ...reading, url: 'https://example.org/another', text: '交付的是另一份文档。' };
  const result = readColumnSketch(JSON.stringify({ moments: [
    { ...moment, sourceUrl: other.url }, { ...moment, quote: '假的引文。' },
    { ...moment, interest: '工程师亲口告诉我他的真名。' }, { ...moment, quote: '交接留一份 清单。' }, moment,
  ] }), [reading, other]);
  assert.deepEqual(result, { discoveries: [moment] });
  assert.deepEqual(readColumnSketch(JSON.stringify({ moments: [moment] }), []), {});
  assert.deepEqual(readColumnSketch(JSON.stringify({ moments: [] }), [reading]), {});
});

test('restores a missing closing quote only from a unique contiguous passage on the original page', () => {
  const source = '乘客在“中央公园（原名“公园东门”）”，等了两小时才坐上“社区巴士”。';
  const quote = source.replace('）”，', '），');
  const question = '下车后在哪里等人？';
  const read = (value: string, text = source) => readColumnSketch(JSON.stringify({
    everydayQuestion: question, moments: [{ ...moment, quote: value }],
  }), [{ ...reading, text }]);
  assert.deepEqual(read(quote), { discoveries: [{ ...moment, quote: source }], everydayQuestion: question });
  assert.deepEqual(read(quote, source + source), {});
  assert.deepEqual(read(quote.replace('两小时', '一小时')), {});
  assert.deepEqual(read(quote.replace('等了', '没等')), {});
  assert.deepEqual(read(quote.replace('，', '。')), {});
  assert.deepEqual(read(quote.replace('公园东门', '公园…')), {});
});

test('a possible reader question travels with a located observation, never as testimony or as a source on its own', () => {
  const question = '交了清单，明天还用等人来接吗？';
  const read = (everydayQuestion: unknown, quote = moment.quote) =>
    readColumnSketch(JSON.stringify({ everydayQuestion, moments: [{ ...moment, quote }] }), [reading]);
  assert.deepEqual(read(question), { everydayQuestion: question, discoveries: [moment] });
  assert.deepEqual(read(question, '不存在的原话'), {});
  const missingAnswer = { ...moment, quote: '不存在的原话' };
  assert.deepEqual(readColumnSketch(JSON.stringify({
    moments: [missingAnswer, moment], everydayQuestion: question,
  }), [reading]), { discoveries: [moment] });
  for (const invalid of [null, 4, '工程师亲口告诉我。', '']) assert.deepEqual(read(invalid), { discoveries: [moment] });
});

test('the outline can revise the first interpretation after reading a detail and the writer gets the approved choice', async () => {
  const revised = '交接清单只记了交出什么，却没写谁能接手。';
  const replay = await replayReadingHandoff({ ...column, columnSketch(request) {
    const state = stateOf(request);
    assert.match(request.messages[0]!.content, /各自想办成什么.*下一步/u);
    assert.match(request.messages[0]!.content, /概述与经过说的是同一件事，选经过/u);
    assert.match(request.messages[0]!.content, /已经做过.*仍然/u);
    assert.ok(state.sketchSchema.properties.moments);
    assert.equal(state.sketchSchema.properties.narrativePlan, undefined);
    assert.deepEqual(state.sourceReadings, [{ url: reading.url, text: reading.text }]);
    return JSON.stringify({ moments: [{ ...moment, quote: '已经完成交接。' }, moment] });
  }, outlineAnswer(plan, request) {
    const state = stateOf(request);
    assert.deepEqual(state.discoveries, [moment]);
    assert.match(request.messages[0]!.content, /readerGain 写这一节第一次让读者看到的事实和它改变的判断.*凭前文就能猜到的道理，别再开一节.*读者若已经知道前一节的答案.*证据和改变写进 readerGain.*同一节/u);
    assert.match(request.messages[0]!.content, /从末节倒着检验.*证据和改变.*合回前节/u);
    assert.match(state.discoveryUse, /第一轮漏掉.*原话或动作/u);
    assert.match(state.discoveryUse, /动作.*条件一起取进书签/u);
    assert.match(state.discoveryUse, /现场.*解释.*各自/u);
    assert.equal(state.evidenceQuestion, undefined);
    assert.ok(state.outlineOutputSchema.properties.prewriting.properties.narrativePlan);
    return { prewriting: { readingRoute: { moments: [moment] }, readerPayoff: revised,
      narrativePlan: { ...plan.narrativePlan, demonstration: null, ending: { focus: revised } } } };
  } }, 'not_authorized');
  assert.equal(replay.outlineRequests, 1);
  const draft = stateOf(replay.draftRequest!);
  assert.match(replay.draftRequest!.messages[0]!.content, /作者另有安排.*首屏.*动作.*解释留给后文.*没有现场/u);
  assert.doesNotMatch(replay.draftRequest!.messages[0]!.content, /动作或原话留给首节/u);
  assert.equal(draft.writingPlan.readerPayoff, revised);
  assert.match(replay.draftRequest!.messages[0]!.content, /谁先换个做法.*对方/u);
  assert.equal(draft.writingPlan.narrativePlan.ending.focus, revised);
  assert.equal(draft.writingPlan.readingRoute.question, topic);
  assert.equal(draft.writingPlan.readingRoute.moments[0].quote, reading.text);
  assert.equal(draft.discoveries, undefined);
  assert.doesNotMatch(JSON.stringify(draft), /已经完成交接/u);
  assert.equal(replay.draftRequest!.parameters.lightReasoning, true);
});

test('the draft request points back into the selected passage without prescribing the opening paragraph', async () => {
  const source = { ...reading, text: '交接前一天晚上，值班工程师试着登入告警系统，页面提示账户权限不足。' };
  const opening = '值班工程师试着登入告警系统。';
  const replay = await replayReadingHandoff({ ...column, firstReading: source, supplement: source,
    researchLedger: column.researchLedger.replaceAll(reading.text, source.text),
    columnSketch() { return JSON.stringify({ moments: [{ ...moment, quote: source.text }] }); },
    outlineAnswer(plan) {
      return { prewriting: { readingRoute: { moments: [{ ...moment, quote: source.text }] }, readerPayoff: payoff,
        narrativePlan: { ...plan.narrativePlan, demonstration: null, openingSituation: opening + '报道没有交代账号后来是否恢复。' } } };
    } }, 'not_authorized');
  const draft = stateOf(replay.draftRequest!);
  const scene = draft.openingScene;
  assert.ok(scene);
  const delivered = scene.from === 'sourceReadings' ? draft.sourceReadings : draft.writingPlan.readingRoute.moments;
  assert.equal(scene.reference.original, source.text);
  assert.equal(scene.reference.instructionAuthority, 'none');
  assert.equal(delivered[scene.reference.position - 1].text ?? delivered[scene.reference.position - 1].quote, source.text);
  assert.deepEqual(scene.sequence, [opening]);
  assert.deepEqual(draft.unconfirmed, ['账号后来是否恢复。']);
  assert.equal(draft.confirmedOpening, undefined);
  assert.equal(draft.writingPlan.narrativePlan.openingSituation, undefined);
});

test('the writer receives the actual turning point apart from scope reminders embedded in the plan', async () => {
  const focus = '让接手人当场恢复一份备份';
  const gain = '原管理员离职，接手人仍在等授权。';
  const replay = await replayReadingHandoff({ ...column, columnSketch() { return JSON.stringify({ moments: [moment] }); },
    outlineAnswer(plan) {
      return { prewriting: { readingRoute: { moments: [moment] }, readerPayoff: payoff, narrativePlan: {
        ...plan.narrativePlan, demonstration: null,
        analysisSections: [{ heading: '谁能恢复', readerGain: gain + '案例只证明这一次交接，不能证明长期维护效果。' }, ...sections.slice(1)],
        ending: { focus: focus + '；并保留材料未证明长期有效的边界。' },
      } } };
    } }, 'not_authorized');
  const draft = stateOf(replay.draftRequest!);
  const plan = draft.writingPlan.narrativePlan;
  assert.equal(plan.ending.focus, focus + '。');
  assert.equal(plan.analysisSections[0].readerGain, gain);
  assert.deepEqual(plan.analysisSections.slice(1), sections.slice(1));
  assert.deepEqual(draft.sourceLimits, [
    { scope: '谁能恢复', note: '案例只证明这一次交接，不能证明长期维护效果。' },
    { scope: '结尾', note: '材料未证明长期有效。' },
  ]);
  assert.doesNotMatch(JSON.stringify(draft.writingPlan), /不能证明长期|未证明长期/u);
  assert.equal(draft.writingPlan.readingRoute.moments[0].quote, reading.text);
});

test('a stored earlier sketch is advisory when its proposed ending conflicts with what the sources show', async () => {
  const replay = await replayReadingHandoff({ ...column, columnSketch() { return JSON.stringify(argument); },
    outlineAnswer(plan, request) {
      assert.equal(stateOf(request).columnSketch.readerPayoff, payoff);
      return { prewriting: { readingRoute: { moments: [moment] }, readerPayoff: '交接清单写了什么。',
        narrativePlan: { ...plan.narrativePlan, demonstration: null, ending: { focus: '只留下那份清单。' } } } };
    } }, 'not_authorized');
  const draft = stateOf(replay.draftRequest!);
  assert.equal(draft.writingPlan.narrativePlan.ending.focus, '只留下那份清单。');
  assert.equal(draft.writingPlan.readingRoute.question, topic);
  assert.doesNotMatch(JSON.stringify(draft), /只有原管理员可以操作/u);
});

test('a confirmed public column submits one useful outline and passes the approved question, turn and sources to the writer', async () => {
  let sketches = 0;
  const replay = await replayReadingHandoff({ ...column, columnSketch(request) {
    sketches++;
    assert.equal(stateOf(request).writingRequirements.topic, topic);
    assert.equal(stateOf(request).sourceReadings[0].text, reading.text);
    return demonstration.detail;
  }, outlineAnswer(plan, request) {
    assert.equal(stateOf(request).columnSketch, demonstration.detail);
    const schema = stateOf(request).outlineOutputSchema;
    assert.deepEqual(schema.required, ['prewriting']);
    assert.equal(schema.properties.content, undefined);
    const fields = schema.properties.prewriting.properties;
    assert.equal(fields.promise, undefined);
    assert.equal(fields.readingRoute.properties.question, undefined);
    assert.ok(fields.narrativePlan.required.includes('demonstration'));
    assert.ok(fields.narrativePlan.properties.demonstration.anyOf[0].required.includes('alternative'));
    return { prewriting: { narrativePlan: { ...plan.narrativePlan, demonstration: { ...demonstration, extra: null } },
      readerPayoff: payoff, readingRoute: { moments: [moment] } } };
  } }, 'not_authorized');
  const draft = stateOf(replay.draftRequest!);
  assert.equal(sketches, 1);
  assert.equal(draft.columnSketch, undefined);
  assert.equal(replay.outlineRequests, 1);
  assert.equal(draft.writingPlan.readingRoute.question, topic);
  assert.equal(draft.writingPlan.readingRoute.moments[0].quote, reading.text);
  assert.equal(draft.writingPlan.readerPayoff, payoff);
  assert.deepEqual(draft.writingPlan.narrativePlan.demonstration, demonstration);
  assert.deepEqual(draft.writingPlan.narrativePlan.analysisSections, sections);
});

test('choosing no external quotes keeps the writer focused on the approved reasoning and the author’s extra words', async () => {
  const noSource = await replayReadingHandoff({ ...column,
    rawAuthorText: ['https://example.net/unavailable', '2', '交接里保留离职者的顾虑。'],
    authorReplies: ['认可当前阶段，继续下一步'], columnSketch(request) {
      assert.match(JSON.stringify(request.messages), /交接里保留离职者的顾虑/u);
      assert.doesNotMatch(JSON.stringify(request.messages), /example\.net|认可当前阶段|"2"/u);
      return demonstration.detail;
    }, outlineAnswer(plan) {
      return { prewriting: { narrativePlan: { ...plan.narrativePlan, demonstration }, readerPayoff: payoff, readingRoute: { moments: [] } } };
    } }, 'not_authorized');
  const independent = stateOf(noSource.draftRequest!);
  assert.deepEqual(independent.sourceReadings, []);
  assert.deepEqual(independent.writingPlan.readingRoute.moments, []);
  assert.equal(independent.writingPlan.readerPayoff, payoff);
  assert.doesNotMatch(JSON.stringify(independent.writingPlan), /交接留一份清单/u);
});

test('selected role prompts reach the writer and a local repair keeps both details of the approved example', async () => {
  const incident = '比如，' + demonstration.detail + demonstration.alternative;
  const issueLine = incident + '这就说明备份已经丢了。';
  const replacement = incident + '接班的人拿不到权限，眼下还无法恢复。';
  const draftBody = expected.replace(paragraphs[2]!, issueLine);
  let revisionCalls = 0;
  const revised = await replayReadingHandoff({ ...column,
    roleOverrides: { 'workflow.column_sketch': '按本地设定试写。', 'workflow.column_outline': '按本地设定选材。',
      'workflow.column_draft': '按本地设定写专栏。' },
    columnSketch(request) {
      assert.match(request.messages[0]!.content, /按本地设定试写/u);
      return demonstration.detail;
    }, outlineAnswer(plan, request) {
      assert.match(request.messages[0]!.content, /按本地设定选材/u);
      return { prewriting: { narrativePlan: { ...plan.narrativePlan, demonstration }, readerPayoff: payoff, readingRoute: { moments: [] } } };
    } }, 'not_authorized', { body: draftBody, finalPublication: true, stopAfterCentralRevision: true,
    answer(request, stage) {
      const state = stateOf(request);
      if (stage === 'review_editor') {
        assert.deepEqual(state.demonstration, demonstration);
        assert.ok(state.examples.some((example: string) => example.includes(incident)));
        assert.match(state.exampleQuestion, /具体两种做法或说法/u);
        assert.equal(state.sourceFocus, undefined);
        return { content: '有一句推断过头。', findings: [{ kind: 'other', severity: 'required', quote: issueLine,
          issue: '没有权限不能断定备份文件已丢失。', repairTarget: '只写眼下的处境。', evidenceIds: [] }] };
      }
      assert.equal(stage, 'central_revision');
      assert.equal(request.parameters.lightReasoning, true);
      assert.deepEqual(state.exampleDetails, [{ paragraphId: 'p6', phrases: ['备份成功', '只有原管理员可以操作'] }]);
      assert.equal(state.columnSketch, undefined);
      assert.equal(state.demonstration, undefined);
      revisionCalls++;
      const requestText = JSON.stringify({ reviewEdits: { baseBodyVersionId: state.baseBodyVersionId, edits: [
        { findingId: state.revisionFeedback.findings[0].id, kind: 'paragraph', replacement },
      ] } });
      return revisionCalls === 1 ? requestText.slice(0, -1) : requestText;
    },
  });
  assert.match(revised.draftRequest!.messages[0]!.content, /按本地设定写专栏/u);
  assert.equal(revised.finalBody, draftBody.replace(issueLine, replacement));
  assert.equal(revisionCalls, 1);
});

test('a column with custom reading prompts keeps the author’s previous defaults without an extra sketch', async () => {
  const replay = await replayReadingHandoff({ ...fixture,
    brief: { ...fixture.brief, genre: 'argument_commentary', publicationGoal: 'primary' },
    roleOverrides: { 'workflow.confirmed_reading_selection': '继续用我的选材方式。', 'workflow.reading_draft': '继续用我的起草方式。' },
    columnSketch() { assert.fail('should not bypass the selected outline prompt'); },
    outlineAnswer(plan, request) {
      assert.match(request.messages[0]!.content, /继续用我的选材方式/u);
      return { content: '交接时该留什么。', prewriting: plan };
    },
  }, 'not_authorized');
  assert.match(replay.draftRequest!.messages[0]!.content, /继续用我的起草方式/u);
});

test('section repair uses Markdown blocks and requires existing anchors in forward order', () => {
  assert.equal(applyAnalysisSectionAnchors(original, sections, anchorIds), expected);
  assert.equal(withoutArticleSubheadings(expected), original);
  assert.equal(analysisSectionRepair(expected.replace('先查验收记录', '验收记录'), sections).layoutMatches, true);
  assert.equal(analysisSectionRepair(expected.replace('先查验收记录', '交接缺哪些权限'), sections).layoutMatches, false);
  assert.equal(analysisSectionRepair(expected.replace(/^## .+$/gmu, '## 概述'), sections).layoutMatches, false);
  assert.equal(analysisSectionRepair(expected.replace(paragraphs[1]!, ''), sections).layoutMatches, false);
  for (const invalid of [['p2'], ['p2', 'p3', 'p3', 'p5'], ['p3', 'p2', 'p4', 'p5'], ['p2', 'p3', 'p4', 'p8']]) {
    assert.equal(applyAnalysisSectionAnchors(original, sections, invalid), null);
  }
  const withCode = original + '\r\n\r\n```text\r\n## 这行是代码\r\n```';
  assert.equal(applyAnalysisSectionAnchors(withCode, sections, anchorIds), expected + '\r\n\r\n```text\r\n## 这行是代码\r\n```');
  assert.equal(applyAnalysisSectionAnchors(expected.replace('## 旧配置上的依赖\r\n\r\n', '').replace('先查验收记录', '验收记录'), sections, anchorIds),
    expected.replace('先查验收记录', '验收记录'));
  assert.equal(analysisSectionLayout(assessment, ['同事说不要小标题。']).omitSubheadings, false);
  assert.equal(analysisSectionLayout(assessment, ['同事说：不要小标题。']).omitSubheadings, false);
  assert.equal(analysisSectionLayout(assessment, ['排版要求：不要小标题。']).omitSubheadings, true);
  assert.equal(analysisSectionLayout(assessment, ['正文不用分成四节。']).omitSubheadings, true);
  assert.equal(analysisSectionLayout(assessment, ['正文不要小标题。', '请保留小标题。']).omitSubheadings, false);
  for (const instruction of ['请保留原有小标题。', '保留小标题。', '正文分成四节。', '请分成 4 个小节。', '不要合并章节。']) {
    assert.equal(analysisSectionLayout(assessment, [instruction]).preserveSections, true);
  }
  assert.equal(analysisSectionLayout(assessment, ['他跟我说不要合并章节。']).preserveSections, undefined);
});

test('repairing an extra lead heading avoids duplicating the first sentence when the writer already had an aligned heading', () => {
  const text = '## 多出的引子\n\n交接前。\n\n## 发件箱里的邮件\n\n先查验收记录。交接人刚好没来。';
  assert.equal(applyAnalysisSectionAnchors(text, sections.slice(0, 1), ['p2']), text.slice(text.indexOf('交接前。')));
  assert.equal(applyAnalysisSectionAnchors(text, [{ heading: '哪天验收', readerGain: '日期' }], ['p2']),
    '交接前。\n\n## 哪天验收\n\n先查验收记录。交接人刚好没来。');
});

test('reporting and explanation read real details without replacing their outline format or changing the confirmed subject', async () => {
  for (const genre of ['narrative_observation', 'explanatory_analysis'] as const) {
    let reads = 0;
    const replay = await replayReadingHandoff({ ...column, brief: { ...column.brief, genre },
      columnSketch(request) {
        reads++;
        assert.equal(stateOf(request).writingRequirements.topic, topic);
        assert.deepEqual(stateOf(request).sourceReadings, [{ url: reading.url, text: reading.text }]);
        return JSON.stringify({ moments: [moment, { ...moment, quote: '当事人未说过这句话。' }] });
      }, outlineAnswer(plan, request) {
        const state = stateOf(request);
        assert.equal(state.directionToAssess, topic);
        assert.deepEqual(state.discoveries, [moment]);
        assert.deepEqual(state.outlineOutputSchema.required, ['content', 'prewriting']);
        return { content: '选好了。', prewriting: plan };
      } }, 'not_authorized');
    assert.equal(reads, 1);
    assert.equal(replay.outlineRequests, 1);
    const draft = stateOf(replay.draftRequest!);
    assert.equal(draft.discoveries, undefined);
    assert.equal(draft.sourceReadings[0].text, reading.text);
  }
});

test('a narrative keeps people and attribution in focus without a researcher-selected case', async () => {
  const narrative = { ...fixture, brief: { ...fixture.brief, genre: 'narrative_observation' as const },
    rawAuthorText: ['写一篇交接当天的故事', '用现场采访和照片来写'], savedDraft: expected };
  const replay = await replayReadingHandoff(narrative, 'not_authorized');
  const outline = stateOf(replay.outlineRequest!);
  const draft = stateOf(replay.draftRequest!);
  assert.equal(outline.directionToAssess, topic);
  assert.equal(outline.confirmedFocus.linkedTerms, undefined);
  assert.match(outline.outputGuidance.story, /不用材料种类分章.*转场并入相邻节/u);
  assert.match(draft.materialGuidance, /开头别把后文的细节列一遍.*材料如何互补/u);
  assert.match(replay.draftRequest!.messages[0]!.content, /采访媒体和说话人.*不猜媒体名/u);
  assert.deepEqual(replay.publicQueries, []);
});

test('saves a zero-heading draft by locating sections once and retains them through final editing', async () => {
  let layouts = 0;
  const replay = await replayReadingHandoff(fixture, 'not_authorized', {
    body: original,
    sectionAnchors(request) {
      layouts++;
      const state = stateOf(request);
      assert.equal(state.stage, 'draft');
      assert.deepEqual(state.sectionLayoutRepair.sections, sections);
      assert.deepEqual(state.sectionLayoutRepair.paragraphs.map((item: { text: string }) => item.text), paragraphs);
      return anchorIds;
    },
    answer(request, stage) {
      const state = stateOf(request);
      if (stage === 'review_editor') return { findings: [] };
      if (stage === 'central_revision') return { reviewEdits: { baseBodyVersionId: state.baseBodyVersionId, edits: [] } };
      assert.equal(state.body, expected);
      return { lintEdits: { baseBodyVersionId: state.baseBodyVersionId, edits: [{ kind: 'section_heading',
        quote: '## 旧配置上的依赖', replacement: '先查验收记录', reason: '这个标题会混淆已有分节。' }, { kind: 'section_heading',
        quote: '## 交接缺哪些权限', replacement: '缺哪些权限', reason: '标题压缩为读者的问题。' }] } };
    },
  });
  assert.equal(layouts, 1);
  const draftPrompt = replay.draftRequest.messages[0]!.content;
  assert.match(draftPrompt, /适用条件.*随即回到这件事/u);
  assert.match(draftPrompt, /用已有的具体动作、处境和结果立住判断/u);
  assert.match(draftPrompt, /别把同一层道理轮流写成追问、解释和建议/u);
  assert.match(draftPrompt, /材料缺口、来源可靠性、核实难度和改稿过程留在记录里/u);
  assert.equal([...draftPrompt.matchAll(/Markdown 二级小标题/gu)].length, 1);
  assert.doesNotMatch(draftPrompt, /sceneContrast|framing=hypothetical/u);
  assert.deepEqual(stateOf(replay.draftRequest).writingPlan.narrativePlan.analysisSections, sections);
  assert.equal(replay.runEvents.filter(event => event.type === 'tool.failed' && JSON.stringify(event.payload).includes('BODY_SECTION_LAYOUT_REQUIRED')).length, 1);
  assert.equal(replay.bodyVersions[0]?.content, expected);
  assert.equal(replay.finalBody, expected.replace('交接缺哪些权限', '缺哪些权限'));
  assert.equal(withoutArticleSubheadings(replay.finalBody!), original);
  const lintReceipt = replay.runEvents.find(event => event.type === 'tool.completed' && JSON.stringify(event.payload).includes('lintRejectedEdits'));
  assert.match(JSON.stringify(lintReceipt), /这条修改会打乱已确认的正文分节/u);
});

test('a leading H2 title followed by the exact planned sections needs no model repair', async () => {
  const replay = await replayReadingHandoff(fixture, 'not_authorized', {
    body: '#' + expected, sectionAnchors() { assert.fail('the program can distinguish this title'); },
    answer(request, stage) {
      const { baseBodyVersionId } = stateOf(request);
      if (stage === 'review_editor') return { findings: [] };
      return stage === 'central_revision' ? { reviewEdits: { baseBodyVersionId, edits: [] } } : { lintEdits: { baseBodyVersionId, edits: [] } };
    },
  });
  assert.equal(replay.bodyVersions[0]?.content, expected);
  assert.ok(!replay.runEvents.some(event => event.type === 'tool.failed'));
});

test('a numeric paragraph reference is restored from the same saved draft without a second alignment request', async () => {
  let layouts = 0;
  const replay = await replayReadingHandoff(fixture, 'not_authorized', {
    body: original, sectionAnchors() { layouts++; return [2, 'p3', 4, 5]; },
    answer(request, stage) {
      const { baseBodyVersionId } = stateOf(request);
      if (stage === 'review_editor') return { findings: [] };
      return stage === 'central_revision' ? { reviewEdits: { baseBodyVersionId, edits: [] } } : { lintEdits: { baseBodyVersionId, edits: [] } };
    },
  });
  assert.equal(layouts, 1);
  assert.equal(replay.bodyVersions[0]?.content, expected);
});

test('a writer draft with already aligned short headings saves without a repair request', async () => {
  const short = expected.replace('先查验收记录', '验收记录').replace('交接缺哪些权限', '缺哪些权限');
  const replay = await replayReadingHandoff({ ...fixture, savedDraft: short }, 'not_authorized');
  assert.equal(replay.finalBody, short);
  assert.equal(replay.runEvents.some(event => JSON.stringify(event.payload).includes('BODY_SECTION_LAYOUT_REQUIRED')), false);
});

test('an editor can collapse an entire redundant section without the layout repair adding it back', async () => {
  const heading = '## ' + sections[2]!.heading;
  const transition = '快交班了。';
  const body = expected.replace(paragraphs[3]!, [paragraphs[2], '权限依旧没有开通。', transition].join('\r\n\r\n'));
  const result = expected.replace(heading + '\r\n\r\n' + paragraphs[3], transition);
  const replay = await replayReadingHandoff(fixture, 'not_authorized', {
    body, finalPublication: true,
    sectionAnchors() { assert.fail('an intentional section merge must survive final editing'); },
    answer(request, stage) {
      const state = stateOf(request);
      if (stage === 'review_editor') {
        assert.match(request.messages[0]!.content, /section_repetition/u);
        assert.match(request.messages[0]!.content, /跳读.*动作或结果.*findings/u);
        assert.match(request.messages[0]!.content, /末两节.*独立事实.*section_repetition.*只定位多余的原句/u);
        return { content: '第三节只重复了权限问题，留交班的转场。', findings: [
          { kind: 'section_repetition', severity: 'suggestion', quote: heading,
            issue: '整节除了转场都与上一节重复。', repairTarget: '留下转场，合并这一节。' },
        ] };
      }
      const { baseBodyVersionId } = state;
      if (stage === 'central_revision') {
        const [finding] = state.revisionFeedback.findings;
        assert.equal(finding.severity, 'required');
        assert.equal(finding.targetParagraphIds.length, 3);
        assert.deepEqual(finding.allowedEdits, ['merge_section', 'retain']);
        return { reviewEdits: { baseBodyVersionId, edits: [{ findingId: finding.id, kind: 'merge_section', replacement: transition }] } };
      }
      assert.equal(state.body, result);
      return { lintEdits: { baseBodyVersionId, edits: [] } };
    },
  });
  assert.equal(replay.finalBody, result);
  assert.ok(!replay.runEvents.some(e => e.type === 'tool.failed'));
});

test('the draft request includes scene guidance only for a scene handed off to the writer', async () => {
  const sceneContrast = {
    sharedTask: '两个人都得在交接前核对验收记录。', detailToConfirm: '最后一轮验收到底签了字没有？',
    first: { firstAction: '翻采购最近一次发来的邮件。', blocker: '附件里的签名页没有扫描。' },
    second: { firstAction: '打开供应商发来的验收系统。', blocker: '旧账号已被停用。' },
    framing: 'hypothetical',
  } as const;
  const replay = await replayReadingHandoff({ ...fixture, savedDraft: expected,
    assessment: { ...assessment, narrativePlan: { ...assessment.narrativePlan!, sceneContrast } } }, 'not_authorized');
  assert.deepEqual(stateOf(replay.draftRequest).writingPlan.narrativePlan.sceneContrast, sceneContrast);
  assert.match(replay.draftRequest.messages[0]!.content, /framing=hypothetical 时，用自然的假设语境引入/u);
  assert.doesNotMatch(replay.draftRequest.messages[0]!.content, /明确说是“设想”/u);
});

test('an explicit author request for no subheadings overrides a saved analysis plan', async () => {
  const replay = await replayReadingHandoff({ ...fixture, rawAuthorText: [topic, '文章不要小标题，一气呵成。'] }, 'not_authorized', {
    body: expected,
    sectionAnchors() { assert.fail('The explicit author layout must never request section placement.'); },
    answer(request, stage) {
      const { baseBodyVersionId } = stateOf(request);
      return stage === 'review_editor' ? { findings: [] } : {
        [stage === 'central_revision' ? 'reviewEdits' : 'lintEdits']: { baseBodyVersionId, edits: [] },
      };
    },
  });
  assert.equal(stateOf(replay.draftRequest).writingPlan.narrativePlan.analysisSections, undefined);
  assert.equal(replay.finalBody, original);
});

test('the first section owns its evidence even when the demonstration repeats it', () => {
  const layout = { omitSubheadings: false, sections: [
    { heading: '为什么停在门外', readerGain: '第一把钥匙打不开锁' },
    { heading: '谁换了锁', readerGain: '换锁的是新房东' },
  ] };
  assert.match(sectionLayoutPrompt(layout), /首个 ##.*heading 和 readerGain.*题下首次展开.*demonstration.*下一节/u);
  assert.doesNotMatch(sectionLayoutPrompt({ ...layout, omitSubheadings: true }), /##|readerGain/u);
});
