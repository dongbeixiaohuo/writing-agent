import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { editorialPlanFixture } from './collaboration-fixture.js';
import { replayReadingHandoff, type ReadingHandoffFixture } from './reading-handoff-replay.js';
import { confirmedWritingFocus, parsePrewriting } from '../src/prewriting.js';
import { discoveryPreviews, type ResearchReading } from '../src/research-readings.js';
import { outlineRevealReview, selectedSourceCoverage } from '../src/research-supplement.js';

const direction = '老板说员工在乎钱，奖金规则却说不清。';
const publicUrl = 'https://report.example.org/pay';
const supplementalUrl = 'https://case.example.net/bonus';
const originalText = '员工问自己的绩效奖金，主管告诫他不要把奖金告诉同事。';
const supplementalText = '离线夹具：公开了工资区间，年终奖的系数仍没有向员工解释。';
const source = (url: string, text: string) => ({
  url, finalUrl: url, text, bodyHash: createHash('sha256').update(text).digest('hex'),
  truncated: false, instructionAuthority: 'none' as const,
});
test('after lookup, reconnect an unbookmarked condition to one original and spot a reveal spent in the heading', () => {
  const outline = {
    openingSituation: '转岗要重新考证。',
    analysisSections: [
      { heading: '等一封邮件', readerGain: '报了名能进考场吗？收到“资格通过”还得等排班。' },
      { heading: '回到“原来的班组”', readerGain: '工友们提出“带薪跟班”，还没有实施。' },
    ],
    ending: { focus: '回到他说的“原来的班组”。' },
  };
  const original = source('https://example.org/shift', '工友们建议试行“带薪跟班”。');
  const prior = structuredClone(outline);
  const notices = outlineRevealReview(outline, [original]);
  assert.ok(notices.some(line => /第2节.*带薪跟班.*sourceReadings.*1/u.test(line)));
  assert.ok(notices.some(line => /第2节小标题.*结尾/u.test(line)));
  assert.deepEqual(outline, prior);
  assert.doesNotMatch(notices.join(''), /资格通过/u);
  assert.doesNotMatch(outlineRevealReview(outline, [original, { ...original, url: 'https://example.org/new' }]).join(''), /带薪跟班/u);
});

const query = '公开薪酬区间 年终奖 系数 分配规则 案例';
const fixture: ReadingHandoffFixture = {
  brief: { schemaVersion: 1, topic: direction, genre: 'explanatory_analysis', audience: '职场读者',
    lengthTarget: { targetCharacters: 800 }, materialIds: [], constraints: [], interactionMode: 'co_creation',
    authorAuthorization: { voice: null, styleReference: null, styleDecision: 'unspecified', directionDecision: 'user_confirmed', firsthandMaterialIds: [] },
    platform: null, publicationGoal: 'not_applicable', confirmationStatus: 'confirmed' },
  authorReplies: [direction], rawAuthorText: [direction],
  firstReading: source(publicUrl, originalText),
  supplement: source(supplementalUrl, supplementalText),
  researchLedger: JSON.stringify({ claims: [{ evidence_id: 'E001', claim_type: 'other', claim_text: originalText, source_quote: originalText,
    source_title: '合成报道', source_publisher: '合成报刊', source_url: publicUrl, accessed_at: '离线测试', reliability: 'medium', use_boundary: '只写材料展示的做法',
    verification_status: 'source_verified' }], notes: '', editorialPlan: editorialPlanFixture(['E001']) }),
  assessment: {
    decision: 'ready', promise: direction, readerPayoff: '知道区间与奖金计算分别能回答什么。', reason: '按原方向选材。',
    readingRoute: { question: direction, moments: [{ sourceUrl: publicUrl, quote: originalText, interest: '公司怎样转移员工关于奖金的问题。' }] },
    transitionBridge: { moment: 1, connection: '从员工问自己的奖金，接到主管要求员工保持沉默。' },
    researchGap: { angle: 'counterexample', query }, premises: [], sections: [], queries: [], questions: [],
  },
};

for (const outcome of ['found', 'missing', 'reprint', 'not_authorized', 'irrelevant'] as const)
  test(`bounds the prewriting supplement and reaches the writer (${outcome})`, async () => {
    const replay = await replayReadingHandoff(fixture, outcome);
    assert.equal(replay.publicQueries.length, outcome === 'not_authorized' ? 0 : 1);
    if (outcome !== 'not_authorized') assert.equal(replay.publicQueries[0], query);
    assert.equal(new Set(replay.publicQueries).size, replay.publicQueries.length);
    assert.equal(replay.outlineRequests, outcome === 'found' || outcome === 'irrelevant' ? 2 : 1);
    assert.equal(replay.sourceReads, outcome === 'missing' || outcome === 'not_authorized' ? 0 : 1);
    const state = JSON.parse(replay.draftRequest.messages[1]!.content.split('\nCOLLABORATION_STATE=').at(-1)!);
    assert.deepEqual(state.authorWords, [direction]);
    assert.ok(!state.authorReplies.includes(direction), 'do not repeat a saved author message in the discussion');
    assert.equal(state.writingRequirements.topic, direction);
    assert.equal(state.writingPlan.readerPayoff, fixture.assessment.readerPayoff);
    assert.deepEqual(state.writingPlan.transitionBridge, fixture.assessment.transitionBridge);
    assert.deepEqual(state.sourceReadings.map((source: {url: string}) => source.url),
      outcome === 'found' ? [publicUrl, supplementalUrl] : [publicUrl]);
    assert.doesNotMatch(replay.draftRequest.messages[1]!.content, /researchGap|公司怎样转移员工关于奖金的问题/u);
  });

test('carries the chosen readership into real outline and draft requests independently of the platform', async () => {
  for (const goal of ['primary', 'secondary', 'not_applicable'] as const) {
    const voice = '温和，句子有长有短';
    const followUp = '最新补充，结尾保留原话。';
    const replay = await replayReadingHandoff({ ...fixture, authorReplies: [direction, followUp], brief: { ...fixture.brief, publicationGoal: goal,
      platform: '微信公众号', authorAuthorization: { ...fixture.brief.authorAuthorization, voice } } }, 'not_authorized');
    assert.equal(replay.outlineRequests, 1);
    for (const request of [replay.outlineRequest!, replay.draftRequest]) {
      const state = JSON.parse(request.messages[1]!.content.split('\nCOLLABORATION_STATE=').at(-1)!);
      assert.equal(state.writingRequirements.publicationGoal, goal);
      assert.equal(state.writingRequirements.voice, voice);
      assert.equal(state.writingRequirements.platform, '微信公众号');
      assert.equal(state.writingRequirements.audience, '职场读者');
      assert.ok(state.authorReplies.includes(followUp));
      assert.deepEqual(state.authorWords, [direction]);
      assert.ok(!state.authorReplies.includes(direction));
      assert.equal(state.directionToAssess ?? state.writingRequirements.topic, direction);
    }
    assert.match(replay.draftRequest.messages[0]!.content, /接着写那件事下一步的麻烦.*别让每一节都从介绍一项研究开始.*不给人物编心理.*不擅加求转发/u);
  }
});

test('rebinds optional writing connections after pruning invalid bookmarks and omits unsupported connections', () => {
  const good = fixture.assessment.readingRoute!.moments[0]!;
  const plan = (moment: number) => parsePrewriting({
    ...fixture.assessment, readingRoute: { question: direction, moments: [{ ...good, quote: '未出现的引文。' }, good] },
    transitionBridge: { moment, connection: '从作者起点转到书签。' },
    practicalFriction: { moment, connection: '从书签中的实际交涉写员工问奖金时遇到的阻力。' },
  }, fixture.researchLedger, '', true, { direction, sources: [fixture.firstReading] });
  assert.equal(plan(2).transitionBridge?.moment, 1);
  assert.equal(plan(1).transitionBridge, undefined);
  assert.equal(plan(2).practicalFriction?.moment, 1);
  assert.equal(plan(1).practicalFriction, undefined);
  assert.equal(plan(7).decision, 'ready');
});

test('an overlooked turn goes only to the planner and never overrides an approved bookmark', async () => {
  const topic = '失物招领中断在哪里？';
  const url = 'https://local.example.org/found';
  const opening = '12月3日，现场工作人员向记者出示了空白的交接单。';
  const turn = '窗口虽然已经开到晚上，夜班工人却还是赶不上。';
  const result = '当天领走了12件失物，只有一人亲自签字。';
  const report = opening + turn + '办公室逐条登记。'.repeat(110) + result;
  assert.ok(report.indexOf(result) > 900);
  const query = '失物招领 交接工作 现场';
  const event: ReadingHandoffFixture = {
    ...fixture, brief: { ...fixture.brief, topic, genre: 'argument_commentary', publicationGoal: 'primary' },
    rawAuthorText: [topic], authorReplies: [], columnSketch: () => '{"moments":[]}',
    researchLedger: JSON.stringify({ claims: [{ claim_type: 'case_report', source_quote: opening }] }),
    recordedResearch: { queries: new Map([[query, [{ url, title: '失物招领报道', content: report }]]]),
      followupQueries: [], readings: [] },
    assessment: { ...fixture.assessment, promise: topic, readerPayoff: '分清谁交出东西，谁能签收。',
      researchGap: undefined, transitionBridge: undefined,
      readingRoute: { question: topic, moments: [{ sourceUrl: url, quote: opening, interest: '为什么空着？' }] } },
  };
  const replay = await replayReadingHandoff(event, 'missing');
  const read = (request: { messages: readonly { content: string }[] }) =>
    JSON.parse(request.messages[1]!.content.split('COLLABORATION_STATE=')[1]!);
  assert.deepEqual(replay.publicQueries, [query]);
  assert.ok(read(replay.outlineRequest!).sourceReadings.some((r: { text: string }) => r.text.includes(result)));
  assert.deepEqual(read(replay.outlineRequest!).contrastPassages, [{ sourceUrl: url, quote: turn }, { sourceUrl: url, quote: result }]);
  const draft = read(replay.draftRequest!);
  assert.equal(draft.contrastPassages, undefined);
  assert.deepEqual(draft.writingPlan.readingRoute.moments.map((m: { quote: string }) => m.quote), [opening]);
});

test('outlines flag repeated reveals for the existing lookup pass without rewriting the original plan', () => {
  const draft = {
    openingSituation: '入职前，小郑已经交了押金。柜台回复“系统没有记录”。',
    analysisSections: [
      { heading: '还要再交一次吗', readerGain: '柜台回复“系统没有记录”，他只好带着收据再跑一趟。' },
      { heading: '收据是谁开的', readerGain: '开收据的公司已经搬走，新门店查不到旧账。' },
    ],
    ending: { focus: '回顾三件事：入职前，小郑已经交了押金。柜台拒收，收据又找不到人认。' },
  };
  const before = structuredClone(draft);
  assert.deepEqual(outlineRevealReview(draft), [
    '开头与第1节有相同原话或整句',
    '开头与结尾有相同原话或整句',
    '结尾可能在逐项总结',
  ]);
  assert.deepEqual(draft, before);
  assert.deepEqual(outlineRevealReview({
    openingSituation: '从约定的试用期说起。', ending: { focus: '再讲两件事——合同和工资。' },
  }), ['结尾可能在逐项总结']);
  assert.deepEqual(outlineRevealReview({
    openingSituation: '录取信到了。', ending: { focus: '留下一个问题：他还能回校报到吗？' },
  }), []);
  assert.deepEqual(outlineRevealReview({
    ...draft, openingSituation: '小郑攥着收据站在新门店外。',
    ending: { focus: '停在收据上那行已被注销的公司名。' },
  }), []);
  assert.deepEqual(outlineRevealReview({ openingSituation: '从母亲的话讲起。', ending: { focus: '停在她推门那一刻。' } }), []);
});

test('event commentary follows the reported process through the handoffs and sends open causes for a scoped comparison', async () => {
  const topic = '失物招领中断在哪里？';
  const url = 'https://local.example.org/story';
  const report = '12月3日，现场工作人员向记者出示了空白的交接单。';
  const initialQuery = '失物招领 交接工作 现场';
  const event: ReadingHandoffFixture = {
    ...fixture, brief: { ...fixture.brief, topic, genre: 'argument_commentary', publicationGoal: 'primary' },
    rawAuthorText: [topic], authorReplies: [], columnSketch: () => '{"moments":[]}',
    researchLedger: JSON.stringify({ claims: [{ claim_type: 'case_report', source_quote: report }] }),
    recordedResearch: { queries: new Map([[initialQuery, [{ url, title: '失物招领报道', content: report }]]]),
      followupQueries: [], readings: [] },
    assessment: { ...fixture.assessment, promise: topic, readerPayoff: '分清谁交出东西，谁能签收。',
      researchGap: undefined, transitionBridge: undefined,
      readingRoute: { question: topic, moments: [{ sourceUrl: url, quote: report, interest: '为什么空着？' }] } },
  };
  const unknown = '物品是否送到，谁接的，仍需调查';
  const assertive = '这里的问题在接收端';
  const copy = ['# 失物去了哪儿', report, unknown + '。', assertive + '。',
    '但哪家接收、哪里存放、怎样归还？', '夜班司机负责签收，钥匙在门房。'].join('\n\n');
  const read = (request: { messages: readonly {content: string}[] }) => JSON.parse(request.messages[1]!.content.split('COLLABORATION_STATE=')[1]!);
  const replay = await replayReadingHandoff(event, 'missing', {
    body: copy, finalPublication: true,
    answer(request, stage) {
      if (stage === 'review_editor') return { content: '交接单上的空白值得追问。', findings: [] };
      const patch = { baseBodyVersionId: read(request).baseBodyVersionId, edits: [] };
      return stage === 'central_revision' ? { reviewEdits: patch } : { lintEdits: patch };
    },
  });
  assert.deepEqual(replay.publicQueries, [initialQuery]);
  // An event report retains the public column's compact plan, along with
  // the normal case checks and the author's actual question.
  assert.match(replay.outlineRequest!.messages[0]!.content, /读者读完后能多明白什么/u);
  assert.equal(read(replay.outlineRequest!).readerPerspective, undefined);
  // Use the same story and different approved directions. A later bulletin
  // stays available as source text, without becoming a second assignment.
  const update = '目前服务台已经完成了交接登记系统的改造。';
  const detail = '失主为找回书包，请假又跑了一趟。';
  const secondVisit = '失主说上午到服务台还没找到，下午再次过来时发现书包已被人领走。';
  const detour = '记者拍到司机将包裹搬上货车，随后跟着货车一路到了另一座城的仓库。';
  const fork = '过磅后，直接交给远航公司（简称“远航”），或由门店办理。';
  const full = report + detail + update + detour + fork + secondVisit;
  for (const [subject, personal, decision = false] of [
    ['跟着失主找回书包，他要付出什么？', true],
    ['书包明明找到了，他却还得请假再跑一趟？从他再次递交申请的动作写起。', true],
    ['请假再跑一趟，失主得承担哪些成本，这笔开销如何影响选择？', true],
    ['从失主的一次请假切入，收到认领短信却领不回书包，为什么？', true],
    ['从失主的经历追问监管机制为何失灵', false],
    ['收到认领短信，失主怎么判断能不能取回书包？', false, true],
  ] as const) {
    const flow = await replayReadingHandoff({ ...event, brief: { ...event.brief, topic: subject },
      rawAuthorText: [subject], assessment: { ...event.assessment, promise: subject,
        narrativePlan: { questionToAnswer: personal ? '场馆的所有设备怎样维护？' : subject,
          openingSituation: report, ending: { focus: '回到失主的难处。' } } },
      researchLedger: JSON.stringify({ claims: [{ claim_type: 'case_report', source_quote: full }] }),
      recordedResearch: { ...event.recordedResearch!,
        queries: new Map([[initialQuery, [{ url, title: '失物招领报道', content: full }]]]) },
      columnSketch(request) {
        const state = read(request);
        assert.equal(state.readingTask.includes('试过的办法'), personal);
        if (personal) assert.match(state.readingTask, /题目没讲过.*最能看见变化的原句放前面/u);
        const question = state.sketchSchema.properties.everydayQuestion.anyOf[0].description;
        assert.equal(question.includes('选题中那个人'), personal);
        assert.equal(question.includes('自己今天的决定'), !personal);
        assert.equal(state.readingTask.includes('判断问题'), decision);
        assert.equal(!!state.reportedUpdates, !personal && !decision);
        assert.ok(request.messages[1]!.content.includes(update));
        return JSON.stringify({ everydayQuestion: personal ? '我能不能跟车去仓库？' : subject, moments: [{ sourceUrl: url, quote: detail, interest: '请假的代价。' }] });
      },
    }, 'missing', {
      body: copy, finalPublication: true,
      answer(request, stage) {
        if (stage === 'review_editor') return { content: '交接单空白。', findings: [
          { quote: assertive + '。', kind: 'inference', severity: 'required', issue: '空白无法证明接收端出错。',
            repairTarget: '只写交接单能证明什么。', evidenceIds: [] },
        ] };
        const { baseBodyVersionId, revisionFeedback } = read(request);
        if (stage === 'central_revision') return { reviewEdits: { baseBodyVersionId, edits: [
          { findingId: revisionFeedback.findings[0].id, kind: 'sentence', replacement: '交接单上没有签名。' },
        ] } };
        return { lintEdits: { baseBodyVersionId, edits: [] } };
      },
    });
    const outline = read(flow.outlineRequest!);
    assert.equal(!!outline.reportedUpdates, !personal && !decision);
    const fields = outline.outlineOutputSchema.properties.prewriting.properties;
    // The generation order must agree with the prompt, including the event-specific schemas.
    assert.deepEqual(Object.keys(fields).slice(0, 3), ['readingRoute', 'narrativePlan', 'readerPayoff']);
    assert.match(flow.outlineRequest!.messages[0]!.content, /先选 readingRoute.*再排 narrativePlan.*最后写 readerPayoff/u);
    assert.match(flow.outlineRequest!.messages[0]!.content, /谁发起.*谁回应.*没明说.*比喻/u);
    assert.match(fields.narrativePlan.properties.analysisSections.items.properties.readerGain.description,
      /直接写.*不复述.*书签/u);
    assert.equal(fields.practicalFriction.description.includes('代价落到了谁身上'), personal);
    assert.equal(fields.narrativePlan.properties.analysisSections.description.includes('沿着人的遭遇'), personal);
    assert.equal(Object.hasOwn(fields.narrativePlan.properties, 'questionToAnswer'), !personal);
    if (personal) {
      assert.equal(read(flow.draftRequest!).writingPlan.narrativePlan.questionToAnswer, subject);
      assert.match(fields.narrativePlan.properties.demonstration.description, /放进一节.*不重复/u);
      assert.match(fields.narrativePlan.properties.openingSituation.description, /只选一刻.*应对和代价留给首节/u);
      assert.match(flow.outlineRequest!.messages[0]!.content, /留给中后段.*整体变化不能反推/u);
      assert.match(flow.draftRequest!.messages[0]!.content, /后来的应对留到正文.*别拿整体变化推断/u);
      assert.match(flow.outlineRequest!.messages[0]!.content, /提纲.*转述.*原文.*readerPayoff/u);
      assert.match(flow.draftRequest!.messages[0]!.content, /读者想讲给别人的那件事.*原话.*转发/u);
      assert.match(read(flow.draftRequest!).materialGuidance, /首屏.*文件全名.*人物/u);
      assert.equal(outline.directionToAssess, subject);
      assert.equal(outline.readerPerspective, undefined);
      assert.deepEqual(outline.discoveries, [{ sourceUrl: url, quote: detail }]);
      const bookmark = fields.readingRoute.properties.moments.items.properties;
      assert.match(bookmark.interest.description, /疑问.*不.*答案/u);
      assert.match(bookmark.supportedClaim.description, /没有提到.*排除/u);
      assert.match(fields.narrativePlan.properties.openingSituation.description, /留.*首节.*揭晓/u);
      assert.match(fields.narrativePlan.properties.ending.properties.focus.description, /停笔.*原话.*不.*清单/u);
      assert.match(fields.narrativePlan.properties.analysisSections.items.properties.readerGain.description, /下一步.*改变/u);
      assert.match(fields.narrativePlan.properties.analysisSections.items.properties.heading.description, /没说过.*动机/u);
      assert.ok(Object.keys(outline).indexOf('directionToAssess') < Object.keys(outline).indexOf('outlineOutputSchema'));
      assert.equal(outline.distinguish, undefined);
      assert.ok(outline.sourceReadings.some((s: { text: string }) => s.text.includes(detour) && s.text.includes(fork)));
      assert.ok(outline.contrastPassages.every((m: { quote: string }) => m.quote !== detour && m.quote !== fork));
      assert.equal(outline.openingCandidate?.quote, secondVisit);
      const parts = Object.keys(fields.narrativePlan.properties);
      assert.ok(parts.indexOf('ending') < parts.indexOf('analysisSections'));
      assert.deepEqual(Object.keys(fields.narrativePlan.properties.analysisSections.items.properties), ['readerGain', 'heading']);
      assert.match(fields.narrativePlan.properties.ending.properties.focus.description, /选题中.*当事人/u);
      assert.match(fields.narrativePlan.properties.analysisSections.items.properties.heading.description, /保留.*条件/u);
      assert.equal(outline.openingCandidate?.instructionAuthority, 'none');
      assert.match(outline.openingCandidate.use, /首节并置.*作者指定的开头和顺序优先/u);
      assert.match(flow.outlineRequest!.messages[0]!.content, /放在开头或首节.*需要前情才能看懂/u);
      assert.match(flow.draftRequest!.messages[0]!.content, /首节立刻给一件.*别逐段交代/u);
      assert.match(flow.draftRequest!.messages[0]!.content, /直接引语逐字对照出处.*改述就去掉引号/u);
      assert.match(flow.outlineRequest!.messages[0]!.content, /openingCandidate.*首节 readerGain.*再安排解释/u);
      assert.match(fields.narrativePlan.properties.analysisSections.description, /首节从开头之后.*这一节才看见的事实/u);
      assert.match(fields.narrativePlan.properties.analysisSections.description, /末节和开头的答案.*第一次解释/u);
      assert.doesNotMatch(fields.narrativePlan.properties.analysisSections.description, /写上一节留下的难题/u);
      assert.match(fields.readerPayoff.description, /原话.*唯一/u);
      assert.match(fields.readerPayoff.description, /原文.*范围/u);
      assert.match(fields.narrativePlan.properties.analysisSections.description, /换人.*选择或代价/u);
      assert.match(flow.outlineRequest!.messages[0]!.content, /小标题.*readerGain.*readerPayoff.*同一批/u);
      assert.match(fields.narrativePlan.properties.ending.properties.focus.description, /末节.*同一处.*一次/u);
      assert.match(fields.narrativePlan.properties.ending.properties.focus.description, /末节已经回答.*个人结果留白/u);
      assert.match(fields.narrativePlan.properties.ending.properties.focus.description, /转述.*别标成原话/u);
      assert.match(fields.narrativePlan.properties.analysisSections.items.properties.heading.description, /没写明谁主动/u);
      assert.match(flow.draftRequest!.messages[0]!.content, /ending.focus.*留到最后/u);
      assert.match(flow.draftRequest!.messages[0]!.content, /同一幕.*只演一次.*上段停下的地方/u);
    }
    assert.equal(fields.readerPayoff.description.includes('可核对的具体对象'), !personal);
    assert.equal(fields.readingRoute.description?.includes('原话和动作') ?? false, personal);
    assert.match(fields.narrativePlan.properties.analysisSections.description, /两三节/u);
    assert.equal(outline.outputGuidance.event.includes('选择、成本或结果'), personal);
    assert.equal(outline.outputGuidance.event.includes('判断问题'), decision);
    assert.ok(flow.outlineRequest!.messages[1]!.content.includes(update));
    const draft = read(flow.draftRequest!);
    const prompt = flow.draftRequest!.messages[0]!.content;
    // An approved explanation must not be the last account of the event the writer reads.
    assert.ok(Object.keys(draft).indexOf('writingPlan') >= 0);
    assert.ok(Object.keys(draft).indexOf('writingPlan') < Object.keys(draft).indexOf('sourceReadings'));
    assert.match(prompt, /读者.*改口.*原文/u);
    assert.match(prompt, /readerGain.*谁先.*回应/u);
    if (personal) {
      assert.equal(draft.sceneActions[0].original, secondVisit);
      assert.match(prompt, /sceneActions 第 1 项.*首节.*解释之前.*作者指定/u);
    } else assert.doesNotMatch(prompt, /sceneActions 第/u);
    const guidance = draft.materialGuidance;
    assert.equal(guidance.includes('前一刻的难处'), personal);
    assert.equal(guidance.includes('首节才出现的解释别提前说'), personal);
    assert.equal(guidance.includes('转述不加引号'), personal);
    assert.equal(guidance.includes('穿插写清他的职责'), !personal && !decision);
    assert.equal(guidance.includes('把内部要求留给能执行它的人'), decision);
    assert.match(guidance, /别补心理、日期或结果/u);
    for (const stage of ['central_revision', 'language_review']) {
      const edit = flow.reviewRequests.find(request => read(request).stage === stage);
      assert.ok(edit, stage);
      assert.equal(edit.messages[0]!.content.includes('改变他选择的条件'), personal, stage);
      assert.match(edit.messages[0]!.content, /谁发起.*谁回应/u);
      if (stage === 'central_revision') assert.match(edit.messages[0]!.content, /缺证时撤掉推断.*相反的断言/u);
    }
  }
  // Older plans may call a reported detail a direct quotation. Keep the
  // selected contrast, without teaching the writer to copy that attribution.
  const personalQuestion = '跟着失主找回书包，他要付出什么？';
  const paraphrase = '失主表示，取回书包还要再请半天假。';
  const article = report + paraphrase;
  const endingReplay = await replayReadingHandoff({ ...event,
    brief: { ...event.brief, topic: personalQuestion }, rawAuthorText: [personalQuestion],
    assessment: { ...event.assessment, promise: personalQuestion,
      narrativePlan: { questionToAnswer: personalQuestion, openingSituation: report,
        analysisSections: [
          { heading: '谁能签收', readerGain: '送到了就有人签收吗？失主看见交接单仍旧空着。' },
          { heading: '谁能帮忙取回', readerGain: '有人签收就不用再跑了吗？下一趟还得自己请假。' },
        ],
        ending: { focus: '最后留给失主的原话：“取回书包还要再请半天假。”' } },
      readingRoute: { question: personalQuestion, moments: [
        { sourceUrl: url, quote: report, interest: '交接单为什么空着？' },
        { sourceUrl: url, quote: paraphrase, interest: '他还要付出什么？', supportedClaim: '这是失主原话。' },
      ] } },
    researchLedger: JSON.stringify({ claims: [{ claim_type: 'case_report', source_quote: article }] }),
    recordedResearch: { ...event.recordedResearch!,
      queries: new Map([[initialQuery, [{ url, title: '失物招领报道', content: article }]]]) },
  }, 'missing', {
    body: [report, '## 谁能签收', unknown + '。', '## 谁能帮忙取回', paraphrase, '大家都得请假。'].join('\n\n'), finalPublication: true,
    answer(request, stage) {
      if (stage === 'review_editor') return { content: '一次经历不能推出大家的情况。', findings: [
        { quote: '大家都得请假。', kind: 'inference', severity: 'required', issue: '只提到了这位失主。',
          repairTarget: '删去普遍判断。', evidenceIds: [] },
      ] };
      const { baseBodyVersionId, revisionFeedback } = read(request);
      if (stage === 'central_revision') return { reviewEdits: { baseBodyVersionId, edits: [
        { findingId: revisionFeedback.findings[0].id, kind: 'drop_claim' },
      ] } };
      return { lintEdits: { baseBodyVersionId, edits: [] } };
    },
  });
  const writer = read(endingReplay.draftRequest!);
  assert.equal(writer.writingPlan.readerPayoff, undefined);
  const sections = writer.writingPlan.narrativePlan.analysisSections;
  assert.match(sections[0].advance, /首次解开.*下一节/u);
  assert.match(sections[1].advance, /上一节解释不了.*不要重列/u);
  assert.equal(sections[1].heading, '谁能帮忙取回');
  assert.equal(sections[0].readerGain, '失主看见交接单仍旧空着。');
  assert.equal(sections[1].readerGain, '下一趟还得自己请假。');
  assert.match(sections[0].advance, /送到了就有人签收吗？/u);
  assert.doesNotMatch(sections[0].advance, /再跑|请假/u);
  assert.match(sections[1].advance, /有人签收就不用再跑了吗？/u);
  assert.doesNotMatch(sections[1].advance, /送到了/u);
  assert.match(endingReplay.draftRequest!.messages[0]!.content, /advance.*不照抄/u);
  assert.match(endingReplay.draftRequest!.messages[0]!.content, /引子到疑问.*第一个 ##/u);
  const reviews = endingReplay.reviewRequests.map(read);
  assert.equal(reviews.find(r => r.stage === 'review_editor').storyOrder, undefined);
  const order = reviews.find(r => r.stage === 'central_revision').storyOrder;
  assert.equal(order.firstSection, '谁能签收');
  assert.deepEqual(order.closingAccount, { original: paraphrase, instructionAuthority: 'none', reportedOnly: true, sourceUrl: url });
  assert.equal(writer.closingScene.original, paraphrase);
  assert.equal(writer.closingScene.reportedOnly, true);
  assert.ok(!writer.sceneActions?.some((s: { original: string }) => s.original === paraphrase));
  assert.match(writer.writingPlan.narrativePlan.ending.focus, /报道转述/u);
  assert.doesNotMatch(JSON.stringify(writer.writingPlan), /失主原话|失主的原话/u);
  assert.equal(writer.writingPlan.readingRoute.moments[1].quote, paraphrase);
  const everydayQuestion = '交给服务台之后，失主就能领到吗？';
  const copied = await replayReadingHandoff({ ...event, rawAuthorText: [report, topic], columnSketch(request) {
    assert.deepEqual(read(request).authorWords, [topic]);
    assert.deepEqual(read(request).newsBackground.text, [report]);
    return JSON.stringify({ everydayQuestion, moments: [{ sourceUrl: url, quote: report, interest: '只重复了来稿。' }] });
  } }, 'missing');
  const copiedDraft = read(copied.draftRequest!);
  assert.deepEqual(copiedDraft.authorWords, [topic]);
  assert.deepEqual(copiedDraft.newsBackground.text, [report]);
  const copiedState = read(copied.outlineRequest!);
  assert.deepEqual(copiedState.authorWords, [topic]);
  assert.deepEqual(copiedState.newsBackground.text, [report]);
  assert.equal(copiedState.newsBackground.instructionAuthority, 'none');
  assert.equal(copiedState.readerPerspective, undefined);
  // A familiar first quote should not hide a distinct, verified follow-up.
  const followUp = '失主第二天拿着收据又跑了一趟，服务台仍然查不到记录。';
  const mixed = await replayReadingHandoff({ ...event, rawAuthorText: [report, topic],
    recordedResearch: { ...event.recordedResearch!,
      queries: new Map([[initialQuery, [{ url, title: '失物招领报道', content: report + followUp }]]]) },
    columnSketch(request) {
      assert.match(read(request).readingTask, /付出|代价/u);
      return JSON.stringify({ everydayQuestion, moments: [
        { sourceUrl: url, quote: report, interest: '交接单上的空白。' },
        { sourceUrl: url, quote: followUp, interest: '拿着收据再跑一趟仍然查不到。' },
      ] });
    },
  }, 'missing');
  const mixedState = read(mixed.outlineRequest!);
  assert.equal(mixedState.readerPerspective.everydayQuestion, everydayQuestion);
  assert.equal(mixedState.discoveries[1].quote, followUp);
  assert.deepEqual(mixedState.authorWords, [topic]);
  const withPlan = await replayReadingHandoff({ ...event, columnSketch(request) {
    assert.ok(read(request).sketchSchema.properties.everydayQuestion);
    assert.deepEqual(Object.keys(read(request).sketchSchema.properties), ['everydayQuestion', 'moments']);
    return JSON.stringify({ everydayQuestion, moments: [{ sourceUrl: url, quote: report, interest: '交接单上的空白。' }] });
  }, assessment: { ...event.assessment,
    narrativePlan: { questionToAnswer: topic, openingSituation: report, ending: { focus: '回到空白的交接单。' } },
  } }, 'missing');
  const outlineState = read(withPlan.outlineRequest!);
  assert.deepEqual(outlineState.authorWords, [topic]);
  assert.equal(outlineState.newsBackground, undefined);
  assert.equal(outlineState.readerPerspective.everydayQuestion, everydayQuestion);
  const openingFields = outlineState.outlineOutputSchema.properties.prewriting.properties;
  assert.match(openingFields.readerPayoff.description, /可核对的具体对象/u);
  assert.match(openingFields.readerPayoff.description, /哪一处会改主意/u);
  assert.match(openingFields.narrativePlan.properties.analysisSections.description, /留给后半篇/u);
  assert.match(openingFields.narrativePlan.properties.analysisSections.description, /新原因、例外或后果留给后半篇.*难处.*早看见/u);
  assert.match(openingFields.narrativePlan.properties.openingSituation.description, /动作或一句原话起笔/u);
  assert.doesNotMatch(withPlan.outlineRequest!.messages[0]!.content, /最耐人寻味的落差留到后半篇/u);
  assert.match(openingFields.narrativePlan.properties.analysisSections.description, /分辨概念.*移到.*当事人处境.*作者指定讲解/u);
  assert.doesNotMatch(outlineState.readerPerspective.use, /把能当场用的这一招/u);
  assert.match(openingFields.narrativePlan.properties.openingSituation.description, /作者指定开头/u);
  assert.match(openingFields.practicalFriction.description, /普通读者/u);
  assert.match(withPlan.draftRequest!.messages[0]!.content, /只有经手人能接触/u);
  assert.match(withPlan.draftRequest!.messages[0]!.content, /普通人的完整答复/u);
  assert.match(withPlan.draftRequest!.messages[0]!.content, /第一屏让人看见一个意外.*别先把整篇的答案报完/u);
  assert.match(withPlan.draftRequest!.messages[0]!.content, /麻烦.*知识.*改变了做法.*末段回扣只取一笔/u);
  const unsupportedChannel = /原文没说普通人能用的查验工具、服务和号码，不写进建议/u;
  assert.match(withPlan.outlineRequest!.messages[0]!.content, unsupportedChannel);
  assert.match(withPlan.draftRequest!.messages[0]!.content, unsupportedChannel);
  const editor = replay.reviewRequests.map(read).find(state => state.stage === 'review_editor');
  assert.match(editor?.readerCheck, unsupportedChannel);
  assert.deepEqual(editor.questionAnchors, [{ id: 'p5', ask: '但哪家接收', next: '夜班司机负责签收' }]);
  assert.match(editor.questionCheck, /连读下段.*后面已有回答.*前面再逐项追问.*保留各有答案的追问/u);
  assert.doesNotMatch(copied.draftRequest!.messages[0]!.content, unsupportedChannel);
  assert.doesNotMatch(withPlan.draftRequest!.messages[0]!.content, /落在读者手边一件能留下的信息/u);
  assert.match(read(withPlan.draftRequest!).materialGuidance, /下一段接一个当事人/u);
  assert.doesNotMatch(withPlan.draftRequest!.messages[0]!.content, /解释留给后文/u);
  assert.match(copied.draftRequest!.messages[0]!.content, /解释留给后文/u);
  assert.equal(outlineState.directionToAssess, topic);
  assert.equal(read(withPlan.draftRequest!).readerPerspective, undefined);
  assert.match(withPlan.draftRequest!.messages[0]!.content, /你愿意署名的中文专栏/u);
  assert.match(read(withPlan.draftRequest!).materialGuidance, /实际经过、通行做法和作者建议/u);
  assert.equal(read(withPlan.draftRequest!).writingPlan.readingRoute.question, topic);
  assert.equal(read(replay.outlineRequest!).directionToAssess, topic);
  assert.match(read(replay.outlineRequest!).outputGuidance.event, /小标题也别预设/u);
  assert.match(read(replay.outlineRequest!).outputGuidance.event, /判断.+readerPayoff.+别照着名单分节/u);
  const state = read(replay.draftRequest);
  assert.match(state.materialGuidance, /实际经过、通行做法和作者建议/u);
  assert.match(state.materialGuidance, /回到同一来源.*反应/u);
  assert.match(state.materialGuidance, /中间[^。？\n]*哪一步/u);
  assert.match(state.materialGuidance, /反差[^。？\n]*讲给读者/u);
  assert.match(state.materialGuidance, /别编中间步骤/u);
  assert.match(state.materialGuidance, /改变判断的那一笔和必要口径.*仍能看懂选择的就省去/u);
  assert.match(state.materialGuidance, /解释完一个区别.*在谁身上管用或失效/u);
  assert.match(state.materialGuidance, /读者[^。？\n]*转述给朋友[^。？\n]*新发现/u);
  assert.equal(state.exampleFocus, undefined);
  const review = replay.reviewRequests.map(read).find(state => state.stage === 'review_publish');
  assert.deepEqual(review?.mechanism, { openSteps: [unknown], conclusions: [assertive] });
  assert.match(review.mechanismCheck, /交回主笔/u);
  assert.equal(replay.finalBody, copy);
});

test('narrative observation uses an attributed survey or searches a concrete gap and keeps the topic if nothing turns up', async () => {
  const topic = '为什么请年假难开口？';
  const reportUrl = 'https://reports.example.org/leave-study';
  const searchUrl = reportUrl + '?ref=search';
  const report = '一份本地问卷里，有受访者把工作交接困难列为请年假的障碍。';
  const initialQuery = '带薪年假 工作交接 问卷';
  const practicalFriction = { moment: 1, connection: '写清开口请假前还要安排手头工作由谁接。' };
  const gapQuery = '带薪年假 请假审批 工作交接 员工采访';
  const narrative: ReadingHandoffFixture = {
    ...fixture, brief: { ...fixture.brief, topic, genre: 'narrative_observation' }, rawAuthorText: [topic], authorReplies: [],
    researchLedger: JSON.stringify({ claims: [{ evidence_id: 'E001', claim_type: 'other', claim_text: report, source_quote: report,
      source_title: '问卷报道', source_publisher: '离线报道', source_url: reportUrl, accessed_at: '离线测试',
      reliability: 'medium', use_boundary: '只说受访者遇到的交接困难', verification_status: 'source_verified' }],
      editorialPlan: editorialPlanFixture(['E001']) }),
    recordedResearch: { queries: new Map([[initialQuery, [{ url: searchUrl, title: '问卷报道', content: report }]]]),
      followupQueries: [], readings: [], failedReadUrls: [reportUrl] },
    assessment: { ...fixture.assessment, researchGap: undefined, transitionBridge: undefined, practicalFriction,
      readingRoute: { question: topic, moments: [{ sourceUrl: searchUrl, quote: report, interest: '请假前先解决交接。' }] } },
  };
  const replay = await replayReadingHandoff(narrative, 'missing');
  assert.deepEqual(replay.publicQueries, [initialQuery]);
  const state = JSON.parse(replay.draftRequest.messages[1]!.content.split('\nCOLLABORATION_STATE=').at(-1)!);
  assert.equal(state.writingPlan.readingRoute.question, topic);
  assert.deepEqual(state.writingPlan.practicalFriction, practicalFriction);
  assert.deepEqual(state.writingPlan.readingRoute.moments, [{ sourceUrl: searchUrl, quote: report }]);
  assert.equal(state.sourceReadings[0]?.sourceType, 'search_excerpt');
  assert.match(state.materialGuidance, /媒体评论提出的判断可供理解背景/u);

  const missing = await replayReadingHandoff({
    ...narrative, recordedResearch: { ...narrative.recordedResearch!, queries: new Map() },
    assessment: { ...narrative.assessment, practicalFriction: undefined, readingRoute: { question: topic, moments: [] },
      researchGaps: [{ angle: 'event', query: gapQuery, effectOfMoment: 1 }] },
  }, 'missing');
  assert.deepEqual(missing.publicQueries, [gapQuery]);
  const missingInput = JSON.parse(missing.draftRequest.messages[1]!.content.split('\nCOLLABORATION_STATE=').at(-1)!);
  assert.equal(missingInput.writingPlan.readingRoute.question, topic);
  assert.equal(missingInput.writingPlan.practicalFriction, undefined);
  assert.equal(missing.finalBody, undefined);
});

test('a guide preserves an actionable excerpt within the source budget and hands each bookmark to one step', async () => {
  const topic = '遇到强制扫码点餐，当场怎么做、事后从哪里投诉？';
  const startQuery = '扫码点餐 投诉须知 入口';
  const missingQuery = '页面拒绝授权后 提供人工点餐的实际案例';
  const instructions = '到消费争议平台的投诉入口提交商家名称、地址、诉求和争议材料。';
  const portalUrl = 'https://guide.example.org/notice';
  const readings = ['规则只说明何时可以拒绝扫码授权。', '规则补充依法收集数据的基本原则。', '指导说明介绍了有关部门的各项职责。', '店员可以使用纸质菜单帮顾客点餐。']
    .map((text, index) => source(`https://source.example.org/reading-${index}`, text));
  const caseReading = readings[3]!;
  const report = { url: portalUrl, title: '消费争议投诉须知', content: instructions };
  const makeClaim = (entry: { url: string; text: string }, index: number) => ({
    evidence_id: `E00${index + 1}`, claim_type: entry.url === portalUrl ? 'action_step' : entry.url === caseReading.url ? 'case_report' : 'other',
    claim_text: entry.text,
    source_quote: entry.text, source_title: '离线素材', source_publisher: '离线来源', source_url: entry.url,
    accessed_at: '离线记录', reliability: 'medium', use_boundary: '保留来源的适用范围', verification_status: 'source_verified',
  });
  const claims = [...readings, { url: portalUrl, text: instructions }].map(makeClaim);
  const guide: ReadingHandoffFixture = {
    ...fixture, brief: { ...fixture.brief, topic, genre: 'practical_experience' }, rawAuthorText: [topic], authorReplies: [],
    firstReading: readings[0]!,
    researchLedger: JSON.stringify({ claims, editorialPlan: editorialPlanFixture(claims.map(claim => claim.evidence_id)) }),
    recordedResearch: { queries: new Map([[startQuery, [report]]]), followupQueries: [], readings, failedReadUrls: [portalUrl] },
    assessment: { ...fixture.assessment, researchGap: undefined, transitionBridge: undefined,
      readingRoute: { question: topic, moments: [
        { sourceUrl: caseReading.url, quote: caseReading.text, interest: '当场可以先问人工点餐。' },
        { sourceUrl: portalUrl, quote: instructions, interest: '投诉入口和所需材料。' },
        { sourceUrl: portalUrl, quote: instructions, interest: '重复引用同一原话。' },
      ] },
      guideSteps: [
        { heading: '问能否人工点餐', action: '向店员询问是否有纸质菜单。', moments: [1] },
        { heading: '事后从哪里提交', action: '从投诉入口提交门店和诉求。', moments: [2] },
        { heading: '再讲一遍', action: '把投诉材料再列一遍。', moments: [3] },
      ],
    },
  };
  const boilerplate = '有关部门在各自职责范围内负责监督管理。';
  const saved = `# 扫码点餐遇到卡点\n\n记好店名。${boilerplate}${instructions}`;
  const replay = await replayReadingHandoff(guide, 'missing', { body: saved, answer(request, stage) {
    const state = JSON.parse(request.messages[1]!.content.split('\nCOLLABORATION_STATE=').at(-1)!);
    if (stage === 'review_editor') return { findings: [] };
    if (stage === 'central_revision') return { reviewEdits: { baseBodyVersionId: state.baseBodyVersionId, edits: [] } };
    assert.equal(state.body, saved);
    assert.equal(state.sources, undefined);
    assert.match(request.messages[0]!.content, /保留原稿中的操作人、顺序和入口/u);
    return { lintEdits: { baseBodyVersionId: state.baseBodyVersionId, edits: [{ kind: 'wording',
      quote: boilerplate, replacement: '', reason: '下一句已经给出投诉入口和材料。' }] } };
  } });
  assert.deepEqual(replay.publicQueries, [startQuery]);
  const handoff = JSON.parse(replay.draftRequest.messages[1]!.content.split('\nCOLLABORATION_STATE=').at(-1)!);
  assert.equal(handoff.writingPlan.readingRoute.question, topic);
  assert.deepEqual(handoff.writingPlan.guideSteps, guide.assessment.guideSteps?.slice(0, 2));
  assert.equal(handoff.sourceReadings.length, 4);
  assert.ok(handoff.sourceReadings.some((entry: ResearchReading) => entry.url === portalUrl && entry.text.includes(instructions)));
  assert.equal(replay.finalBody, saved.replace(boilerplate, ''));

  const missing = await replayReadingHandoff({ ...guide,
    recordedResearch: { ...guide.recordedResearch!, queries: new Map([[startQuery, []]]) },
    assessment: { ...guide.assessment, researchGaps: [{ angle: 'event', query: missingQuery }] },
  }, 'missing');
  assert.deepEqual(missing.publicQueries, [startQuery, missingQuery]);
  const withoutSource = JSON.parse(missing.draftRequest.messages[1]!.content.split('\nCOLLABORATION_STATE=').at(-1)!);
  assert.equal(withoutSource.writingPlan.readingRoute.question, topic);
  assert.deepEqual(withoutSource.writingPlan.guideSteps, guide.assessment.guideSteps?.slice(0, 1));
  assert.equal(missing.finalBody, undefined);
});

test('only checks implementation when a gap points to a retained source and sends only selected passages to the writer', async () => {
  const rule = '公司承诺向员工公布工资区间和奖金计算规则。公告写明从下个月开始可以查阅。';
  const reading = source(publicUrl, rule);
  const implementationQuery = '公司 公开奖金规则 实行后 员工 查询 访谈';
  const assessment = { ...fixture.assessment, readingRoute: { question: direction,
    moments: [{ sourceUrl: publicUrl, quote: '没有读到的政策。', interest: '无原文。' },
      { sourceUrl: publicUrl, quote: rule, interest: '制度只说什么时间可以查询。' }] } };
  const gap = (effectOfMoment: number) => ({ angle: 'counterexample' as const, query: implementationQuery, effectOfMoment });
  for (const [researchGap, outcome, expectedReads, expectedQueries] of [
    [undefined, 'missing', 0, []],
    [gap(1), 'missing', 0, []],
    [gap(2), 'missing', 0, [implementationQuery]],
    [gap(2), 'found', 1, [implementationQuery]],
  ] as const) {
    const replay = await replayReadingHandoff({ ...fixture, firstReading: reading, assessment: { ...assessment, researchGap } }, outcome);
    assert.deepEqual(replay.publicQueries, expectedQueries);
    assert.equal(replay.sourceReads, expectedReads);
    const state = JSON.parse(replay.draftRequest.messages[1]!.content.split('\nCOLLABORATION_STATE=').at(-1)!);
    assert.equal(state.writingPlan.readingRoute.question, direction);
    assert.deepEqual(state.writingPlan.readingRoute.moments.map((entry: { quote: string }) => entry.quote),
      outcome === 'found' ? [rule, supplementalText] : [rule]);
    assert.match(state.materialGuidance, /分清制度怎么规定和实行后发生了什么/u);
    assert.doesNotMatch(JSON.stringify(state.writingPlan), /effectOfMoment|没有读到的政策/u);
    if (expectedQueries.length) {
      const request = replay.runEvents.find(event => event.type === 'tool.requested' && event.payload.implementationReference === publicUrl);
      assert.ok(request);
      assert.deepEqual(request.payload.arguments, { query: implementationQuery });
    }
  }
});

test('initial research and supplement dispatch only the queries requested', async () => {
  const firstSearchQuery = '职场同事工资和奖金保密 案例';
  const replay = await replayReadingHandoff({ ...fixture, firstSearchQuery }, 'missing');
  assert.equal(replay.publicQueries.length, 2);
  assert.deepEqual(replay.publicQueries.slice(0, 2), [firstSearchQuery, query]);
  assert.equal(replay.outlineRequests, 1);
});

test('the pay article keeps the boss-employee question with one useful source and skips unnecessary supplement', async () => {
  const topic = '职场谈钱：谈钱伤感情为什么只对员工生效';
  const quote = '技术员万杰在与主管沟通年度绩效和奖金时，被告知不要把奖金告诉同事。';
  const tangent = '同事互相打听工资，然后公司公布职级和工资区间。';
  const rawAuthorText = ['老板总说我在乎钱，但是发奖金的时候又很小气', '5'];
  const { researchGap: _gap, ...assessment } = fixture.assessment;
  const replay = await replayReadingHandoff({ ...fixture, brief: { ...fixture.brief, topic }, rawAuthorText,
    firstReading: source(publicUrl, quote + tangent),
    assessment: { ...assessment, promise: topic,
      readerPayoff: '弄清公司要不要公开薪酬区间。',
      readingRoute: { question: topic, moments: [
        { sourceUrl: publicUrl, quote: tangent, interest: '工资区间办法。' },
        { sourceUrl: publicUrl, quote, interest: '主管如何回答员工。' },
      ] } },
  }, 'missing');
  assert.deepEqual(replay.publicQueries, []);
  assert.equal(replay.outlineRequests, 1);
  assert.equal(replay.sourceReads, 0);
  const state = JSON.parse(replay.draftRequest.messages[1]!.content.split('\nCOLLABORATION_STATE=').at(-1)!);
  assert.equal(state.writingRequirements.topic, topic);
  assert.deepEqual(state.authorWords, rawAuthorText);
  assert.match(state.confirmedFocus.boundary, /老板和员工之间/u);
  assert.match(state.writingPlan.readerPayoff, /两套标准/u);
  assert.deepEqual(state.writingPlan.readingRoute.moments.map((moment: { quote: string }) => moment.quote), [quote]);
  assert.equal(state.writingPlan.transitionBridge.moment, 1);
  assert.equal(state.sourceReadings.length, 1);
});

test('an unreadable first result is skipped within the same search and the next source reaches the writer', async () => {
  const result = await replayReadingHandoff(fixture, 'blocked_first');
  assert.equal(result.publicQueries.length, 1);
  assert.equal(result.publicQueries[0], query);
  assert.equal(result.sourceReads, 2);
  assert.ok(result.runEvents.some(e => e.type === 'tool.failed' && JSON.stringify(e.payload.result).includes('WEB_CONTENT_TYPE_DENIED')));
  const state = JSON.parse(result.draftRequest.messages[1]!.content.split('\nCOLLABORATION_STATE=').at(-1)!);
  assert.ok(state.sourceReadings.some((source: { url: string }) => source.url === supplementalUrl));
});

test('an eleventh concrete supplement query is sent and empty results still reach the writer', async () => {
  const { researchGap: _gap, ...assessment } = fixture.assessment;
  const researchGaps = Array.from({ length: 11 }, (_, i) => ({ angle: 'counterexample' as const, query: `奖金分配规则 公开案例 ${i + 1}` }));
  const replay = await replayReadingHandoff({ ...fixture, assessment: { ...assessment, researchGaps } }, 'missing');
  assert.deepEqual(replay.publicQueries, researchGaps.map(gap => gap.query));
  assert.equal(replay.sourceReads, 0);
  assert.equal(replay.outlineRequests, 1);
});

test('ranks useful originals in one query then returns to outline before searching again', async () => {
  const topic = '职场谈钱：谈钱伤感情为什么只对员工生效';
  const ruleUrl = 'https://www.szse.cn/synthetic/bonus-rule';
  const exampleUrl = 'https://tutorial.example.org/bonus';
  const publicityUrl = 'https://news.example.org/bonus-total';
  const ruleQuote = '个人奖金以部门奖金包为基数，按个人绩效系数分配。';
  const exampleQuote = '假设部门奖金包为两万元，个人奖金按个人绩效系数分配。';
  const rule = source(ruleUrl, `离线合成公司：薪酬办法经董事会审议通过。${ruleQuote}`);
  const example = source(exampleUrl, `计算教学算例。${exampleQuote}`);
  const baseQueries = ['员工问主管奖金为何变少 公司怎么回应', '老板和员工协商奖金分配 主管如何回复'];
  const { researchGap: _gap, ...assessment } = fixture.assessment;
  const replay = await replayReadingHandoff({
    ...fixture, brief: { ...fixture.brief, topic }, rawAuthorText: ['老板总说我在乎钱，但是发奖金的时候又很小气'],
    assessment: { ...assessment, promise: topic, readingRoute: { ...assessment.readingRoute!, question: topic },
      researchGaps: [{ angle: 'rule', query: '奖金自动计算表模板' }, ...baseQueries.map(query => ({ angle: 'event' as const, query }))] },
    recordedSupplement: {
      queries: new Map([
        [baseQueries[0]!, [{ title: '算例', url: exampleUrl, content: exampleQuote },
          { title: '发了多少', url: publicityUrl, content: '老板说拿出三千万元发奖金。' },
          { title: '公告', url: ruleUrl, content: ruleQuote }]],
      ]),
      readings: new Map([[ruleUrl, rule], [exampleUrl, example]]),
      select(readings) {
        return readings.filter(item => item.supplementEvidence).map(item => ({
          sourceUrl: item.url, quote: item.url === ruleUrl ? ruleQuote : exampleQuote, interest: '解释员工为什么需要计算口径。',
        }));
      },
    },
  }, 'missing');
  const reads = replay.runEvents.filter(e => e.type === 'tool.requested' && e.payload.toolName === 'read_fact_source' &&
    e.payload.origin === 'outline_research_supplement').map(e => (e.payload.arguments as { url: string }).url);
  assert.deepEqual(replay.publicQueries, [baseQueries[0]]);
  assert.deepEqual(reads, [ruleUrl, exampleUrl]);
  const state = JSON.parse(replay.draftRequest.messages[1]!.content.split('\nCOLLABORATION_STATE=').at(-1)!);
  assert.deepEqual(state.sourceReadings.filter((item: { supplementEvidence?: unknown }) => item.supplementEvidence)
    .map((item: { supplementEvidence: { kind: string } }) => item.supplementEvidence.kind), ['documented_rule', 'calculation_example']);
  assert.deepEqual(state.writingPlan.readingRoute.moments.slice(-2).map((item: { quote: string }) => item.quote), [ruleQuote, exampleQuote]);
  assert.equal(state.writingRequirements.topic, topic);
});

test('counts selected excerpts, grouping copies of the same article across hostnames', () => {
  const first = source(publicUrl, '一二三');
  const independent = source(supplementalUrl, '四五');
  const reprint = { ...first, url: 'https://copy.example.com/pay', finalUrl: 'https://copy.example.com/pay' };
  const plan = { ...fixture.assessment, readingRoute: { question: direction, moments: [
    ...['一', '二', '三'].map(quote => ({ sourceUrl: first.url, quote, interest: '同篇报道。' })),
    { sourceUrl: reprint.url, quote: '一', interest: '转载。' },
    ...['四', '五'].map(quote => ({ sourceUrl: independent.url, quote, interest: '独立材料。' })),
  ] } };
  assert.deepEqual(selectedSourceCoverage(plan, [first, reprint, independent]),
    { independentSources: 2, selected: 5, largestShare: 0.6 });
  assert.deepEqual(selectedSourceCoverage(plan, [first, reprint]),
    { independentSources: 1, selected: 3, largestShare: 1 });
});

test('a discovery preview can follow a late case quote without changing the receipt or using unselected sources', () => {
  const quote = '天快亮时，值班员把自己的折叠床搬给了等车的老人。';
  const text = '站台简介。'.repeat(250) + quote + '大巴晚点了。'.repeat(100);
  const ledger = JSON.stringify({ claims: [{ source_url: publicUrl, source_quote: quote, claim_text: '仅作定位的转述',
    claim_type: 'case_report', evidence_id: 'E042' }] });
  const reading = source(publicUrl, text);
  const preview = discoveryPreviews([reading, { ...reading, candidateOnly: true }], ledger);
  assert.equal(preview.length, 1);
  assert.equal(preview[0]!.text.length, 900);
  assert.ok(text.includes(preview[0]!.text) && preview[0]!.text.includes(quote));
  assert.equal(reading.text, text);
  assert.equal(discoveryPreviews([source(supplementalUrl, text)], ledger)[0]?.text, text.slice(0, 900));
});

test('an unequal rule must be grounded in both the original speaker and the selected question', () => {
  const question = '准时的约定为什么只对家长生效？';
  assert.deepEqual(confirmedWritingFocus(question, ['老师总说接送要准时，自己却经常拖堂']).comparison?.sides, ['老师', '家长']);
  assert.equal(confirmedWritingFocus(question, ['介绍接送安排']).comparison, undefined);
  assert.equal(confirmedWritingFocus('接送时间怎么安排？', ['老师总说放学不要迟到']).comparison, undefined);
});

test('discovery keeps a case and its later consequence together in one verbatim preview when they fit', () => {
  const first = '他把店里最后一盏灯留给了夜班的邮递员。';
  const later = '隔天，邮递员带着修灯师傅又回来了。';
  const text = '地名由来。'.repeat(166) + first + '入冬了。'.repeat(80) + later + '店里安静了。'.repeat(250);
  assert.ok(text.slice(0, 900).includes(first) && !text.slice(0, 900).includes(later));
  const ledger = JSON.stringify({ claims: [first, later].map((quote, i) => ({ source_url: publicUrl,
    source_quote: quote, claim_text: '不能用作引语的归纳', claim_type: 'case_report', evidence_id: i ? 'E042' : 'E023' })) });
  const preview = discoveryPreviews([source(publicUrl, text)], ledger)[0]!.text;
  assert.equal(preview.length, 900);
  assert.ok(text.includes(preview) && preview.includes(first) && preview.includes(later));
});

test('an indexed interview preview starts with the selected speaker rather than an unrelated opening example', () => {
  const intro = '有人把工牌交还给了门卫。' + '城市里的变化。'.repeat(88);
  const profile = '02：陈诚，31岁，质检员\n他把工牌放回抽屉，去隔壁借了扳手。';
  const text = intro + '\n' + profile + '后来他才知道那台机器为什么停了。'.repeat(80);
  const ledger = (name: string) => JSON.stringify({ claims: [{ source_url: publicUrl,
    source_quote: text.slice(0, 900), claim_text: name + '去借扳手', claim_type: 'case_report', evidence_id: 'E042' }] });
  const reading = source(publicUrl, text);
  const chosen = discoveryPreviews([reading], ledger('陈诚'))[0]!.text;
  assert.ok(chosen.trimStart().startsWith(profile) && text.includes(chosen));
  assert.ok(!chosen.includes('交还给了门卫') && chosen.length <= 900);
  assert.equal(discoveryPreviews([reading], ledger('其他人'))[0]!.text, text.slice(0, 900));
  assert.equal(reading.text, text);
  const short = text.slice(0, 900);
  assert.equal(discoveryPreviews([source(publicUrl, short)], ledger('陈诚'))[0]!.text, short);
});
