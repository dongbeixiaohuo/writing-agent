import assert from 'node:assert/strict';
import test from 'node:test';
import { analysisSectionLayout, analysisSectionRepair, applyAnalysisSectionAnchors, withoutArticleSubheadings } from '../src/analysis-sections.js';
import type { PrewritingAssessment } from '../src/prewriting.js';
import { replayReadingHandoff, type ReadingHandoffFixture } from './reading-handoff-replay.js';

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
  assert.match(draftPrompt, /用已有的具体动作、处境和结果立住判断/u);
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

test('a writer draft with already aligned short headings saves without a repair request', async () => {
  const short = expected.replace('先查验收记录', '验收记录').replace('交接缺哪些权限', '缺哪些权限');
  const replay = await replayReadingHandoff({ ...fixture, savedDraft: short }, 'not_authorized');
  assert.equal(replay.finalBody, short);
  assert.equal(replay.runEvents.some(event => JSON.stringify(event.payload).includes('BODY_SECTION_LAYOUT_REQUIRED')), false);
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
