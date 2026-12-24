import { assertOutlineTranslations, untranslatedOutlinePassage } from '../src/outline-language.js';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ajv } from 'ajv';
import { bindConfirmedReadingPlan, confirmedWritingFocus, createSavedOutlineReader, draftBookends, parsePrewriting, prewritingContent, PREWRITING_JSON_SCHEMA, draftWritingPlan, normalizeOutlineSubmission, outlineWithoutTrialProse, validateReadingRoute, READING_SELECTION_JSON_SCHEMA, READING_DRAFT_INSTRUCTIONS, DRAFT_SCENE_CONTRAST_GUIDANCE, type PrewritingAssessment } from '../src/prewriting.js';
import { createWritingWorkflowTools, researchRework, stageArtifact, stageMarker, isReadingFirstRun, usesFocusedReview } from '../src/workflow-tools.js';
import { confirmedResearchTask, confirmedWritingDirection } from '../src/conversation-intake.js';
import { researchWritingContext } from '../src/research-evidence.js';
import { FINAL_PUBLICATION_PLAN } from '../../writing-pack/src/index.js';
import { openWorkspaceStorage } from '../../storage/src/index.js';
import { editorialPlanFixture } from './collaboration-fixture.js';
import { stageArtifactContext } from '../src/agent-context.js';
import { articleCreditsForReadings, assertSourceArticleOutline } from '../src/source-article-writing.js';

const ledger = { claims: [{ evidence_id: 'E001', claim_type: 'other', claim_text: '报道提出家庭住所安排。',
  source_title: '公开报道', source_publisher: '报刊', source_quote: '希望安排家人居住在附近。', accessed_at: '本次运行',
  reliability: 'medium', use_boundary: '只说明住所设想，不证明事业布局。', verification_status: 'user_provided' }],
  notes: '研究备注：动机未明。', editorialPlan: editorialPlanFixture(['E001']) };
const outline = '# 家庭安排\n\n## 居住安排\n讨论报道中的住所设想。';

it('recovers the saved percentage notation without rewriting the number, changing a claim or losing a later bookmark', () => {
  const direction = '排队时间缩短了吗？';
  const sourceUrl = 'https://example.org/queue';
  const quote = 'More than 41.5% of these first-time visitors said the wait felt shorter.';
  const original = String.raw`More than \(41.5\%\) of these first- time visitors said the wait felt shorter.`;
  const moment = { sourceUrl, quote, quoteZh: '超过41.5%的首次来访者觉得等候时间缩短了。',
    supportedClaim: '回答的是等候感受。', interest: '和计时的差别' };
  const other = { sourceUrl, quote: '另一项实验记录了实际等待时长。', interest: '观察时间' };
  const plan: PrewritingAssessment = { ...ready(), promise: direction, readingRoute: { question: direction, moments: [moment, other] } };
  const bind = (line: string) => bindConfirmedReadingPlan(plan, { direction, sources: [{ url: sourceUrl, text: line + '\n' + other.quote }] }).readingRoute!.moments;
  assert.deepEqual(bind(original), [{ ...moment, quote: original }, other]);
  assert.deepEqual(bind(original.replace('41.5', '141.5')), [other]);
  assert.deepEqual(bind(original.replace('More', 'Less')), [other]);
  assert.deepEqual(bind(original.replace(String.raw`\%`, '')), [other]);
  assert.deepEqual(bind('One: ' + original + '\nTwo: ' + original), [other]);
});

it('keeps exact bookmarks when a saved direct intake used the author turns as the question, but never trusts new off-topic output', () => {
  const authorWords = ['写小店老板退休的一天', '用采访和照片来写'];
  const direction = '一个人最后一次把店门锁上';
  const sourceUrl = 'https://example.org/closing', quote = '周五晚上六点，店主把最后一串钥匙交到徒弟手上。';
  const moment = { sourceUrl, quote, interest: '交接时的动作' };
  const question = authorWords.join('\n');
  const original: PrewritingAssessment = { ...ready(), promise: question,
    readingRoute: { question, moments: [moment] },
    narrativePlan: { questionToAnswer: '两种材料怎样互补', openingSituation: '从交接钥匙说起。', ending: { focus: '回到店门。' } } };
  const selection = { authorWords, direction, sources: [{ url: sourceUrl, text: quote }] };
  const saved = bindConfirmedReadingPlan(original, { ...selection, approvedIntakePlan: true });
  assert.deepEqual(saved.readingRoute, { question: direction, moments: [moment] });
  assert.equal(saved.narrativePlan?.questionToAnswer, direction);
  assert.deepEqual(bindConfirmedReadingPlan(original, selection).readingRoute?.moments, []);
  assert.deepEqual(bindConfirmedReadingPlan(original, { ...selection, approvedIntakePlan: true, sources: [] }).readingRoute?.moments, []);
  assert.deepEqual(bindConfirmedReadingPlan(original, { ...selection, approvedIntakePlan: true, authorWords: ['另一份简报'] }).readingRoute?.moments, []);
});

it('shows the saved payoff once in a complete author outline without changing stored content or writer projection', () => {
  const plan: PrewritingAssessment = { ...ready(), promise: '加班消息', readerPayoff: '理解晚回消息的顾虑。',
    readingRoute: { question: '下班后该怎么回应？', moments: [] },
    narrativePlan: { questionToAnswer: '下班后该怎么回应？', openingSituation: '从收到消息写起。',
      analysisSections: [{ heading: '顾虑', readerGain: '讨论回应的成本。' }], ending: { focus: '回到个人选择。' } } };
  const saved = prewritingContent(plan, '');
  const version = { id: 'o', projectId: 'p', kind: 'outline', reason: 'workflow:outline', operationId: 'op:artifact', content: saved } as any;
  const report = { operationId: 'op:prewriting', content: JSON.stringify({ schemaVersion: 'prewriting-v1', outlineVersionId: 'o', assessment: plan }) } as any;
  const read = createSavedOutlineReader({ listArtifactVersions: () => [report] } as any, 'p');
  const expected = saved.replace('\n\n', `\n\n**读者收获**　${plan.readerPayoff}\n\n`);
  assert.equal(read(version), expected);
  assert.equal(version.content, saved, 'presentation does not alter idempotent committed content');
  assert.equal('readerPayoff' in draftWritingPlan(plan), false);
  assert.equal(read({ ...version, content: saved + '\n\n## 参考文章的用途\n\n只作创作灵感。' }),
    `${expected}\n\n## 参考文章的用途\n\n只作创作灵感。`);
  assert.equal(read({ ...version, content: '作者修改后的提纲' }), '作者修改后的提纲');
  for (const payoff of [plan.readingRoute!.question, 'Understand what happens next.']) {
    report.content = JSON.stringify({ schemaVersion: 'prewriting-v1', outlineVersionId: 'o', assessment: { ...plan, readerPayoff: payoff } });
    assert.equal(read(version), saved, 'skip a repeated question or an untranslated historical note');
  }
});

it('repairs the saved outline response shape without asking for another model output', () => {
  const narrativePlan = { questionToAnswer: '怎样给新人留练习机会？', openingSituation: '从招聘变化写起。', ending: { focus: '回到真实任务中的反馈。' } };
  const prewriting = { decision: 'ready', promise: '看清入行门槛。', readerPayoff: '分辨招聘与培训。',
    reason: '材料可以支撑。', readingRoute: { question: '怎样给新人留练习机会？', moments: [] } };
  const submitted = { content: '已安排提纲。', prewriting, narrativePlan, researchGaps: [] };
  const fixed = normalizeOutlineSubmission(submitted, READING_SELECTION_JSON_SCHEMA);
  assert.deepEqual(fixed, { content: submitted.content, prewriting: { ...prewriting, narrativePlan, queries: [], questions: [], researchGaps: [] } });
  const conflict = { ...submitted, prewriting: { ...prewriting, narrativePlan: { ...narrativePlan, openingSituation: '另一处开头。' } } };
  assert.equal(normalizeOutlineSubmission(conflict, READING_SELECTION_JSON_SCHEMA), conflict);
  const notes = { transitionBridge: { moment: 1, connection: '从招聘接到培训。' }, practicalFriction: { moment: 2, connection: '由谁带新人？' },
    researchGap: { angle: 'rule', query: '带教 职责', neededFor: '谁负责分配任务？' } };
  const nested = { ...submitted, narrativePlan: { ...narrativePlan, ...notes } };
  assert.deepEqual(normalizeOutlineSubmission(nested, READING_SELECTION_JSON_SCHEMA).prewriting,
    { ...fixed.prewriting as object, ...notes });
  const ambiguous = { ...nested, practicalFriction: { ...notes.practicalFriction, moment: 3 } };
  assert.equal(normalizeOutlineSubmission(ambiguous, READING_SELECTION_JSON_SCHEMA), ambiguous);
});

it('keeps an independent opening that cites the original as an example and rejects the old source-led opening', () => {
  const source = { url: 'https://mp.weixin.qq.com/s/example', title: '当智力离开肉身' };
  const direction = '过去换报酬的努力还值钱吗？';
  const base = { decision: 'ready', promise: direction, readerPayoff: '比较两类工时。', reason: '沿已确认方向写。', queries: [], questions: [] } as const;
  const plan = (openingSituation: string, moments: NonNullable<PrewritingAssessment['readingRoute']>['moments'] = []) =>
    parsePrewriting({ ...base, readingRoute: { question: direction, moments }, narrativePlan: {
      questionToAnswer: direction, openingSituation, ending: { focus: '收回到努力值钱的条件。' },
    } }, JSON.stringify(ledger), '', true);
  const original = plan('从作者写到的几位朋友切入：他们看着最新模型几分钟跑完自己熬了数周的活。', [
    { sourceUrl: source.url, quote: '苦练多年，好像忽然没用了。', interest: '回应对努力的疑惑。' },
  ]);
  assert.throws(() => assertSourceArticleOutline(original, 'inspiration', [source], true), /改为从作者选题/u);
  assert.doesNotThrow(() => assertSourceArticleOutline(original, 'response', [source], true));
  const independent = plan('先写工程师被压价的场面，用《当智力离开肉身》里原文作者提到的一例说明；接着比较两类工时。');
  assert.doesNotThrow(() => assertSourceArticleOutline(independent, 'inspiration', [source], true));
  assert.throws(() => assertSourceArticleOutline(independent, 'response', [source], true), /原文的准确书签/u);
  const { readingRoute, ...withoutRoute } = independent;
  assert.throws(() => assertSourceArticleOutline(withoutRoute, 'inspiration', [source], true), /原文书签列表/u);
  assert.doesNotThrow(() => assertSourceArticleOutline(withoutRoute, 'inspiration', [source], false));
  validateReadingRoute(independent, [{ url: source.url, text: '这是没有用在独立文章里的原文。' }], true);
});

it('keeps a repeated relationship in the approved question without treating every list or paraphrase as a new requirement', () => {
  const direction = '门诊分流如何兼顾效率与公平？';
  const authorWords = ['我想写医院里的公平和效率。'];
  const focus = confirmedWritingFocus(direction, authorWords);
  assert.deepEqual(focus.linkedTerms, ['效率', '公平']);
  assert.equal(confirmedWritingFocus(direction, [direction]).linkedTerms, undefined);
  assert.deepEqual(confirmedWritingFocus(direction, [...authorWords, direction]).linkedTerms, ['效率', '公平']);
  assert.equal(confirmedWritingFocus('请按时间和地点叙述。', authorWords).linkedTerms, undefined);
  const turns = ['写小店老板退休的一天', '用采访和照片来写'];
  assert.equal(confirmedWritingFocus(turns.join('\n'), turns).linkedTerms, undefined, 'concatenating turns is not a second endorsement');
  assert.equal(confirmedWritingFocus('用采访和照片写老板退休的最后一天', turns).linkedTerms, undefined);
  assert.equal(confirmedWritingFocus('公开报道与细节追忆的路线', ['我选公开报道与细节追忆']).linkedTerms, undefined);
  assert.deepEqual(confirmedWritingFocus('采访和照片记录的现场有何区别？', ['想比较采访和照片']).linkedTerms, ['采访', '照片']);
  const plan = (questionToAnswer: string) => parsePrewriting({
    decision: 'ready', promise: direction, readerPayoff: '辨认分流的影响。', reason: '已确认', queries: [], questions: [],
    readingRoute: { question: direction, moments: [] },
    narrativePlan: { questionToAnswer, openingSituation: '候诊室里有人被叫到前面。', ending: { focus: '回到叫号。' } },
  }, '{}', '', true, { direction, sources: [], focus, authorWords });
  const narrowed = plan('怎样减少排队时间？');
  const approved = prewritingContent(narrowed, '');
  assert.ok(approved.includes(direction) && !approved.includes('怎样减少排队时间'));
  const draft = draftWritingPlan(narrowed, approved);
  assert.ok('narrativePlan' in draft && draft.narrativePlan?.questionToAnswer === direction);
  const specific = '急诊按病情叫号，效率和公平怎样兼顾？';
  assert.equal(plan(specific).narrativePlan?.questionToAnswer, specific);
});

it('hands short confirmed instructions to research in full without crediting attachments or long notes', t => {
  const directory = mkdtempSync(join(tmpdir(), 'confirmed-research-'));
  const storage = openWorkspaceStorage({ workspacePath: directory });
  t.after(() => { storage.close(); rmSync(directory, { recursive: true, force: true }); });
  const actor = { kind: 'user', id: 'conversation-user' } as const;
  assert.ok(storage.createProject({ projectId: 'p', operationId: 'project', name: '社区图书馆', mode: 'deep', actor }).ok);
  const revision = () => storage.inspectProject('p')!.revision;
  const text = '图书馆经费减少，能否换种办法保证周末开放？';
  const note = '看看夜班工人的借阅时间。';
  for (const [id, content] of [['intake-user-a', text], ['intake-user-b', note], ['intake-user-long', text.repeat(130)], ['attachment', '开放时间表']] as const) {
    assert.ok(storage.importMaterial({ projectId: 'p', operationId: id, expectedProjectRevision: revision(), actor, materialId: id,
      displayName: id, sourceKind: 'pasted_text', sourceReference: null, role: 'illustrative', trustLabel: 'external_untrusted',
      permissionScope: 'project_only', content }).ok);
  }
  const materialIds = ['intake-user-a', 'intake-user-b'];
  assert.ok(storage.saveWritingBrief({ projectId: 'p', operationId: 'brief', expectedProjectRevision: revision(), baseVersionId: null, actor, brief: {
    schemaVersion: 1, topic: text, genre: 'argument_commentary', audience: '公众', platform: null, publicationGoal: 'not_applicable',
    lengthTarget: { targetCharacters: 1600 }, constraints: [], materialIds, interactionMode: 'co_creation', confirmationStatus: 'confirmed',
    authorAuthorization: { voice: null, styleReference: null, styleDecision: 'unspecified', directionDecision: 'user_confirmed', firsthandMaterialIds: [] },
  } }).ok);
  const version = storage.getWritingBriefVersion(storage.inspectProject('p')!.currentBriefVersionId!)!;
  assert.equal(confirmedResearchTask(storage, 'p', version), text + '\n' + note);
  for (const id of ['attachment', 'intake-user-long', 'intake-user-unknown']) {
    assert.equal(confirmedResearchTask(storage, 'p', { ...version, brief: { ...version.brief, materialIds: [...materialIds, id] } }), undefined);
  }
  storage.createSession({ projectId: 'p', sessionId: 's', purpose: 'test' });
  storage.startRun({ projectId: 'p', sessionId: 's', runId: 'r', purpose: 'test', planVersion: FINAL_PUBLICATION_PLAN });
  const required = (online: boolean) => createWritingWorkflowTools({ storage, projectId: 'p', mode: 'deep',
    requiredMaterialIds: materialIds, independentResearchAvailable: () => online }).unreadReadinessMaterialIds('r');
  assert.deepEqual(required(true), []);
  assert.deepEqual(required(false), materialIds);

  const topic = '最后一班车开走后，谁还能借到书？';
  assert.ok(storage.saveWritingBrief({ projectId: 'p', operationId: 'retitled', expectedProjectRevision: revision(),
    baseVersionId: version.id, actor, brief: { ...version.brief, topic } }).ok);
  const approved = storage.getWritingBriefVersion(storage.inspectProject('p')!.currentBriefVersionId!)!;
  const direction = () => confirmedWritingDirection(storage, 'p', approved);
  assert.equal(direction(), text + '\n' + note, 'no confirmation for the rewritten proposal');
  const receipt = (id: string) => storage.commitArtifactVersion({ projectId: 'p', operationId: 'receipt-' + id,
    expectedProjectRevision: revision(), kind: 'report', logicalKey: 'conversation-intake',
    baseVersionId: storage.listArtifactVersions('p', 'report', 'conversation-intake').at(-1)?.id ?? null,
    reason: 'conversation-intake-confirmed', actor,
    content: JSON.stringify({ schemaVersion: 'conversation-intake-v1', phase: 'confirmed',
      proposalVersionId: id, questions: [], sourceTurns: [], pendingAuthorization: null }) });
  assert.ok(receipt(version.id).ok);
  assert.equal(direction(), text + '\n' + note, 'a stale receipt does not authorize a different topic');
  assert.ok(receipt(approved.id).ok);
  assert.equal(direction(), topic, 'a confirmed proposal need not have a numbered options list');
  assert.equal(confirmedResearchTask(storage, 'p', approved), text + '\n' + note, 'original turns remain context');
});

it('sends inspiration credits only for included sources and retains attribution when responding to an article', () => {
  const article = { url: 'https://mp.weixin.qq.com/s/one', author: '梁文', title: '家门口的修车铺' };
  const other = { url: 'https://mp.weixin.qq.com/s/two', title: '街区的十年' };
  const all = [article, other];
  assert.deepEqual(articleCreditsForReadings('inspiration', all, [{ url: 'https://example.org/one' }]), {});
  assert.deepEqual(articleCreditsForReadings('inspiration', all, [{ url: article.url + '#p2' }]), { sourceArticles: [article] });
  assert.deepEqual(articleCreditsForReadings('response', all, []), { sourceArticles: all });
});

it('hands off the chosen topic and persists at most one independent evidence supplement', () => {
  const directory = mkdtempSync(join(tmpdir(), 'inspiration-supplement-'));
  let storage = openWorkspaceStorage({ workspacePath: directory });
  const topic = '全民基本收入如何筹钱，怎样影响劳动者议价？';
  const url = 'https://mp.weixin.qq.com/s/reference';
  const actor = { kind: 'user', id: 'conversation-intake' } as const;
  try {
    assert.ok(storage.createProject({ projectId: 'p', operationId: 'project', name: '独立选材', mode: 'deep', actor }).ok);
    const revision = () => storage.inspectProject('p')!.revision;
    for (const [id, content] of [['intake-user-link', url], ['intake-user-number', '3'], ['author-web-reference', '作者提出把公共红利按人分配。']] as const) {
      const reference = id.startsWith('author-web-');
      assert.ok(storage.importMaterial({ projectId: 'p', operationId: id, expectedProjectRevision: revision(), actor, materialId: id,
        displayName: reference ? '全民分红的由来' : '需求对话', sourceKind: reference ? 'web_snapshot' : 'pasted_text',
        sourceReference: reference ? url : null, role: reference ? 'source_verified' : 'illustrative', trustLabel: 'external_untrusted',
        permissionScope: 'project_only', content }).ok);
    }
    assert.ok(storage.saveWritingBrief({ projectId: 'p', operationId: 'brief', expectedProjectRevision: revision(), baseVersionId: null, actor, brief: {
      schemaVersion: 1, topic, genre: 'argument_commentary', audience: '公众', platform: null, publicationGoal: 'not_applicable',
      lengthTarget: { targetCharacters: 2200 }, constraints: [], materialIds: ['intake-user-link', 'intake-user-number', 'author-web-reference'],
      interactionMode: 'autonomous', confirmationStatus: 'confirmed', sourceArticleUse: 'inspiration',
      authorAuthorization: { voice: null, styleReference: null, styleDecision: 'unspecified', directionDecision: 'user_confirmed', firsthandMaterialIds: [] },
    } }).ok);
    assert.equal(confirmedWritingDirection(storage, 'p', storage.getWritingBriefVersion(storage.inspectProject('p')!.currentBriefVersionId!)!), topic);
    storage.createSession({ projectId: 'p', sessionId: 's', purpose: 'test' });
    storage.startRun({ projectId: 'p', sessionId: 's', runId: 'r', purpose: 'test', planVersion: 'test' });
    const create = () => createWritingWorkflowTools({ storage, projectId: 'p', mode: 'deep', requireEditorialPlan: true,
      independentResearchAvailable: () => true });
    let workflow = create();
    const submit = (stage: string, content: unknown, prewriting?: unknown) => {
      const context: any = { projectId: 'p', sessionId: 's', runId: 'r', operationId: `${stage}:${revision()}`, expectedBodyVersionId: null };
      workflow.approveReadiness(context, '确认当前输入。');
      const tool: any = workflow.definitions.find(t => t.name === 'submit_writing_stage');
      return tool.execute({ stage, content, ...(prewriting ? { prewriting } : {}) }, context);
    };
    const original = { ...ledger.claims[0], evidence_id: 'E042', source_url: url, source_quote: '作者提出把公共红利按人分配。', verification_status: 'supplied_material' };
    submit('research', JSON.stringify({ claims: [original] }));
    const plan = { decision: 'ready', promise: topic, readerPayoff: '理解拨款和劳动选择的关系。', reason: '围绕问题写。',
      queries: [], questions: [], readingRoute: { question: topic, moments: [] },
      narrativePlan: { questionToAnswer: topic, openingSituation: '从设计一笔稳定公共收入时的现实难题切入。', ending: { focus: '回到劳动者的选择。' } },
      researchGaps: [{ angle: 'event', query: '全民基本收入试点 劳动参与 评估报告', effectOfMoment: 1 },
        { angle: 'rule', query: '地方公共分红 基金收入来源' }] };
    const returned = submit('outline', '已有提纲安排。', plan);
    assert.equal(returned.handoff.kind, 'prewriting_required');
    assert.ok(workflow.pendingPrewritingReturn('r'));
    assert.equal(stageMarker(storage, 'p', 'r', 'outline'), null);
    workflow.invalidate({ projectId: 'p', runId: 'r', operationId: 'directed-gap' } as any, 'research');
    storage.close(); storage = openWorkspaceStorage({ workspacePath: directory }); workflow = create();
    assert.equal(workflow.canSupplementInspiration('r'), false);
    assert.equal(researchRework(storage, 'p', 'r')?.independentEvidence, true);
    assert.deepEqual(researchRework(storage, 'p', 'r')?.queries, [plan.researchGaps[0]!.query]);
    assert.deepEqual(researchRework(storage, 'p', 'r')?.earlierFocus, { question: topic });
    submit('research', JSON.stringify({ claims: [], notes: '这次补查未取得合用材料。' }));
    const ready = submit('outline', '按现有证据安排。', plan);
    assert.equal(ready.handoff, undefined, 'a second requested gap cannot restart research');
    assert.equal(workflow.prewritingApproval('r')?.readingRoute?.question, topic);
    assert.equal(JSON.parse(stageArtifact(storage, 'p', 'r', 'research')!.content).claims[0].evidence_id, 'E042');
  } finally { storage.close(); rmSync(directory, { recursive: true, force: true }); }
});

it('uses the earlier question only for the matching supplemental ledger, never as a new source or a locked opening', () => {
  const earlierFocus = { question: '末班车为什么会开空？', opening: '设想一位乘客在车站等车。', readerPayoff: '看懂两张时刻表的关系。' };
  const rework = { base: { id: 'before' }, earlierFocus };
  const ledger = JSON.stringify({ supplementBaseVersionId: 'before', claims: [], supplementNotes: '未找到当日到站记录' });
  const saved = researchWritingContext(ledger, rework);
  assert.deepEqual(saved.earlierFocus, { question: earlierFocus.question });
  assert.equal(saved.supplementNotes, '未找到当日到站记录');
  assert.doesNotMatch(JSON.stringify(saved), /在车站等车|两张时刻表/u);
  assert.equal(researchWritingContext(ledger).earlierFocus, undefined);
  assert.equal(researchWritingContext('非结构化资料', rework).earlierFocus, undefined);
  assert.equal(researchWritingContext(ledger, { ...rework, base: { id: 'other' } }).earlierFocus, undefined);
});

it('recovers omitted context only from one unambiguous passage in the same report', () => {
  const url = 'https://example.org/station';
  const start = '客运站原计划当晚恢复夜班车。';
  const end = '次日上午首班车才离开车站。';
  const text = start + '山上大雪，复运时间随即推迟。\n' + end;
  const direction = '最后一班车何时恢复？';
  const bind = (quote: string, sources = [{ url, text }]) => parsePrewriting({
    decision: 'ready', promise: direction, reason: '关注进展。', readerPayoff: '区分通知与复运。',
    queries: [], questions: [], readingRoute: { question: direction, moments: [
      { sourceUrl: url, quote, interest: '确认实际发车时间。' },
    ] } }, JSON.stringify(ledger), '', true, { direction, sources }).readingRoute?.moments ?? [];
  assert.equal(bind(start + '……' + end)[0]?.quote, text);
  assert.equal(bind(end + '”')[0]?.quote, end);
  assert.equal(bind(end + '…' + start).length, 0);
  assert.equal(bind(start + '…' + end.replace('上午', '下午')).length, 0);
  assert.equal(bind(start + '…' + end, [{ url, text: start }, { url: url + '-2', text: end }]).length, 0);
  assert.equal(bind(start + '…' + end, [{ url, text: text + text }]).length, 0);
  assert.equal(bind(start + '…' + end, [{ url, text }, { url, text: start + '变更路线。' + end }]).length, 0);
  assert.equal(bind(start + '…' + end, [{ url, text: start + '迟'.repeat(1200) + end }]).length, 0);
});

it('selects source bookmarks without requiring an essay, chapter obligations or a conclusion', () => {
  const selection = { decision: 'ready', promise: '看具体安排。', readerPayoff: '理解人的选择。', reason: '有可展开的行动。', queries: [], questions: [],
    readingRoute: { question: '同样安排住所，为何选择不同？', moments: [{ sourceUrl: 'https://example.org/source', quote: '希望安排家人居住在附近。', interest: '看各人如何回应。' }] } };
  assert.ok(new Ajv().compile(READING_SELECTION_JSON_SCHEMA)(selection));
  const plan = parsePrewriting(selection, JSON.stringify(ledger), '选材完成。', true);
  validateReadingRoute(plan, [{ url: 'https://example.org/source', text: ledger.claims[0]!.source_quote }]);
  validateReadingRoute(plan, [{ url: 'https://example.org/source', text: '希望安排家人\n 居住在附近。' }]);
  assert.deepEqual(draftWritingPlan(plan), { promise: selection.promise, readerPayoff: selection.readerPayoff, readingRoute: { question: selection.readingRoute.question,
    moments: [{ sourceUrl: 'https://example.org/source', quote: '希望安排家人居住在附近。' }] } });
  assert.doesNotMatch(JSON.stringify(draftWritingPlan(plan)), /看各人如何回应/u, 'editorial interest notes stay out of the writer input');
  const scoped = { ...selection, readingRoute: { ...selection.readingRoute, moments: [{
    ...selection.readingRoute.moments[0]!, supportedClaim: '当事人希望家人住在附近。',
  }] } };
  assert.ok(new Ajv().compile(READING_SELECTION_JSON_SCHEMA)(scoped));
  const projected = draftWritingPlan(parsePrewriting(scoped, JSON.stringify(ledger), '选材完成。', true));
  assert.ok('readingRoute' in projected);
  assert.deepEqual(projected.readingRoute.moments[0], { sourceUrl: selection.readingRoute.moments[0]!.sourceUrl,
    quote: ledger.claims[0]!.source_quote, supportedClaim: '当事人希望家人住在附近。' });
  assert.throws(() => validateReadingRoute(plan, [{ url: 'https://example.org/source', text: '另一段原文' }]), /exact passage/);
  const personal = { ...plan, readingRoute: { ...plan.readingRoute!, moments: [] } };
  validateReadingRoute(personal, []); // A personal essay may have author words but no external source.
  assert.throws(() => validateReadingRoute(personal, [{ url: 'https://example.org/source', text: '原文' }]), /actual moment/);
});

it('restores the stored link and exact text before remapping every dependent bookmark', () => {
  const direction = '第一班车到底开到了哪里？';
  const url = 'https://example.org/report';
  const first = { url: url + '?at_link_id=post&at_campaign=share#1', text: '前文。首班车上周\n 试开到了北站。后文。' };
  const second = { url: url + '/follow-up#2', text: '司机周五改走东门，进了新站。' };
  const book = (sourceUrl: string, quote: string) => ({ sourceUrl, quote, interest: '行车经过。' });
  const parse = (sources: typeof first[]) => parsePrewriting({ ...ready(),
    readingRoute: { question: direction, moments: [
      book(url, '找不到原文。'), book(url, '首班车上周试开到了北站。'),
      book(url + '/follow-up', second.text), book(url + '?id=other', second.text),
    ] }, transitionBridge: { moment: 2, connection: '车次。' }, practicalFriction: { moment: 3, connection: '路线。' },
    guideSteps: [{ heading: '找入口', action: '看最新站牌。', moments: [1, 2, 3] }],
    researchGap: { angle: 'counterexample', query: '试运营后线路调整', effectOfMoment: 3 },
    researchGaps: [
      { angle: 'rule', query: '线路调整审批分工', effectOfMoment: 1 },
      { angle: 'event', query: '新站客流调查', effectOfMoment: 3 },
      { angle: 'counterexample', query: '失去原文的书签', effectOfMoment: 1 },
    ],
  }, '', '', true, { direction, sources, practicalGuide: true });
  const plan = parse([first, second]);
  assert.deepEqual(plan.readingRoute!.moments, [book(first.url, '首班车上周\n 试开到了北站。'), book(second.url, second.text)]);
  assert.equal(plan.transitionBridge?.moment, 1);
  assert.equal(plan.practicalFriction?.moment, 2);
  assert.deepEqual(plan.guideSteps?.[0]?.moments, [1, 2]);
  assert.equal(plan.researchGap?.effectOfMoment, 2);
  assert.deepEqual(plan.researchGaps, [
    { angle: 'rule', query: '线路调整审批分工' },
    { angle: 'event', query: '新站客流调查' },
  ]);
  validateReadingRoute(plan, [first, second]);
  assert.equal(parse([first, { ...first, url: url + '?utm_source=elsewhere' }]).readingRoute!.moments.length, 0);
  assert.equal(parse([{ ...first, url: url + '?id=42' }, { ...first, url: 'https://other.org/report' }]).readingRoute!.moments.length, 0);
  assert.equal(parse([{ ...first, url }, first]).readingRoute!.moments[0]?.sourceUrl, url);
});

it('recovers a bare article permalink only for an unambiguous saved referral and an intact passage', () => {
  const direction = '晚班车几点发车？';
  const url = 'https://example.org/article/123/';
  const text = '司机走到站台，发现墙上的时刻表还是上个月的。';
  const quote = '发现墙上的时刻表还是上个月的。';
  const route = (links: string[], sourceUrl = url, passage = quote) => bindConfirmedReadingPlan({
    ...ready(), promise: direction, readingRoute: { question: direction, moments: [
      { sourceUrl, quote: passage, interest: '信息差' },
    ] },
  }, { direction, sources: links.map(link => ({ url: link, text })) }).readingRoute!.moments;
  const share = url + '?app=news&upstream_biz=feed&utm_medium=share&gd_ext_json=data&log_pb=x&enter_keyword=bus&source=m_redirect&wid=9#1';
  const pager = url + '?cre=item&mod=pager&loc=1&r=0&rfunc=1&tj=feed&tr=1#2';
  for (const link of [share, pager]) {
    assert.deepEqual(route([link]), [{ sourceUrl: link, quote, interest: '信息差' }]);
    assert.deepEqual(route([link], url, quote.replace('上个月', '下个月')), []);
    assert.deepEqual(route([link], url + '?id=other'), []);
    for (const name of ['id', 'lang', 'token', 'version', 'page']) {
      assert.deepEqual(route([link.replace('#', '&' + name + '=2#')]), []);
    }
  }
  assert.deepEqual(route([share, pager]), []);
  assert.deepEqual(route([url + '?r=2']), []);
  assert.deepEqual(route([share], url.replace('123', '124')), []);
  assert.deepEqual(route([share], url.replace('example.org', 'another.org')), []);
  assert.deepEqual(route([share, url])[0]?.sourceUrl, url);
});

it('shows the translation to the author and keeps the exact bookmark for checking the source', () => {
  const quote = '取り組みを開始した2020年時点で1人しかいなかった匠は15人まで増え、5年で匠を育てるという目標は達成したとしている。';
  const quoteZh = '据介绍，项目于2020年启动时只有1人达到匠人级，如今已有15人。项目方称，5年培养出匠人的目标已经实现。';
  const moment = { sourceUrl: 'https://example.org/industry', quote, quoteZh, interest: '比较原来的培养周期和项目方报告的结果。' };
  const selection = { decision: 'ready', promise: '看懂技能怎样传给新人。', readerPayoff: '分清企业目标和实际报告。',
    reason: '有来源。', queries: [], questions: [], readingRoute: { question: '新人要学多久？', moments: [moment] } };
  assert.ok(new Ajv().validate(READING_SELECTION_JSON_SCHEMA, selection));
  const plan = parsePrewriting(selection, JSON.stringify(ledger), '', true);
  assert.doesNotThrow(() => assertOutlineTranslations(plan));
  const shown = prewritingContent(plan, '');
  assert.ok(shown.includes(quoteZh));
  assert.ok(!shown.includes(quote));
  assert.equal(untranslatedOutlinePassage(shown), undefined);
  assert.equal(untranslatedOutlinePassage('MONOist 报道中提到了 AI 和 SOP。'), undefined);
  const writer = draftWritingPlan(plan);
  assert.ok('readingRoute' in writer);
  assert.deepEqual(writer.readingRoute.moments[0], { sourceUrl: moment.sourceUrl, quote });
  const foreignTopic = { ...plan, readingRoute: { ...selection.readingRoute, question: 'How long does it take?' } };
  assert.throws(() => assertOutlineTranslations(foreignTopic), /questionZh/u);
  const localizedTopic = { ...foreignTopic, readingRoute: { ...foreignTopic.readingRoute, questionZh: '学到匠人级要多久？' } };
  assert.doesNotThrow(() => assertOutlineTranslations(localizedTopic));
  assert.ok(prewritingContent(localizedTopic, '').startsWith('学到匠人级要多久？'));
  const retainedTopic = draftWritingPlan(localizedTopic);
  assert.ok('readingRoute' in retainedTopic);
  assert.equal(retainedTopic.readingRoute.question, foreignTopic.readingRoute.question);
  validateReadingRoute(plan, [{ url: moment.sourceUrl, text: quote }]);
  assert.throws(() => validateReadingRoute(plan, [{ url: moment.sourceUrl, text: quoteZh }]), /exact passage/u);
  for (const original of [quote, 'The programme trained fifteen specialists.', 'ارتفع عدد الخبراء إلى خمسة عشر.']) {
    for (const missingOrUntranslated of [undefined, original]) {
      const bad = { ...plan, readingRoute: { ...selection.readingRoute, moments: [moment, {
        sourceUrl: moment.sourceUrl, interest: moment.interest, quote: original,
        ...(missingOrUntranslated ? { quoteZh: missingOrUntranslated } : {}),
      }] } };
      assert.throws(() => assertOutlineTranslations(bad), /moments\[1\]\.quoteZh/u);
    }
  }
});

it('hands off the author’s title question, opening situation and ending without an old practical takeaway', () => {
  const direction = '谁在给下班失联定价';
  const narrativePlan = {
    core_keyword_from_title: '难受',
    questionToAnswer: '不回消息为什么还要猜以后会不会吃亏？',
    openingSituation: '从下班后收到一条工作消息、犹豫要不要回的处境写起。',
    analysisSections: [{ heading: '十点后的消息', readerGain: '看到晚回消息的顾虑从哪里来。' },
      { heading: '谁在承担等待', readerGain: '知道两边的时间成本怎么分配。' }],
    ending: { mode: 'structural_critique', focus: '收回到员工独自承担不回的后果。' },
  };
  const submitted = {
    decision: 'ready', promise: direction, readerPayoff: '给一个可操作的判断方法。', reason: '沿作者方向继续。',
    readingRoute: { question: direction, moments: [] }, narrativePlan, queries: [], questions: [],
  };
  assert.ok(new Ajv().compile(READING_SELECTION_JSON_SCHEMA)(submitted));
  const selection = { direction, sources: [], authorWords: ['《下班不回微信，为什么最后难受的是员工？》', direction] };
  const proposed = { ...submitted, readingRoute: { question: direction, moments: [
    { sourceUrl: 'https://example.org', quote: '无法定位的引文', interest: '拟用的材料' },
  ] } };
  const bound = parsePrewriting(proposed, JSON.stringify(ledger), '选材完成。', true, selection);
  const expectedOutline = [direction, '## 文章主线', narrativePlan.questionToAnswer, '## 开头', narrativePlan.openingSituation,
    ...narrativePlan.analysisSections.flatMap(s => [`## ${s.heading}`, s.readerGain]), '## 结尾', narrativePlan.ending.focus].join('\n\n');
  assert.deepEqual(bound.readingRoute?.moments, []);
  assert.equal(prewritingContent(bound, '选材完成。'), expectedOutline);
  const withSource = parsePrewriting(proposed, JSON.stringify(ledger), '', true,
    { ...selection, sources: [{ url: 'https://example.org', text: '这里有无法定位的引文这几个字' }] });
  assert.equal(prewritingContent(withSource, ''), expectedOutline + '\n\n## 选用的原文片段\n\n> 无法定位的引文\n\n拟用的材料');
  const project = (value: unknown, authorWords = selection.authorWords) =>
    draftWritingPlan(parsePrewriting(value, JSON.stringify(ledger), '选材完成。', true, { ...selection, authorWords }));
  const narrativeOf = (handoff: ReturnType<typeof project>) => 'narrativePlan' in handoff ? handoff.narrativePlan : undefined;
  const plan = project(submitted);
  assert.ok('readingRoute' in plan && 'narrativePlan' in plan);
  assert.equal(plan.promise, direction);
  assert.equal(plan.readingRoute.question, direction);
  assert.equal(plan.narrativePlan.core_keyword_from_title, '难受');
  assert.equal(plan.narrativePlan.questionToAnswer, narrativePlan.questionToAnswer);
  assert.equal(plan.narrativePlan.openingSituation, narrativePlan.openingSituation);
  assert.deepEqual(plan.narrativePlan.analysisSections, narrativePlan.analysisSections);
  assert.ok(!('guideSteps' in plan));
  assert.equal(narrativeOf(project({ ...submitted, narrativePlan: { ...narrativePlan, analysisSections: [{ heading: '缺少职责' }] } }))?.analysisSections, undefined);
  assert.match(plan.narrativePlan.ending.guidance ?? '', /不必另给行动建议/u);
  assert.ok(!('readerPayoff' in plan));
  const takeaway = '读者会看出晚回消息的代价由谁承担。';
  const visible = expectedOutline.replace(direction, direction + '\n\n**读者收获**　' + takeaway);
  const accepted = draftWritingPlan({ ...bound, readerPayoff: takeaway }, visible);
  assert.ok('readerPayoff' in accepted && accepted.readerPayoff === takeaway);
  assert.ok(!('readerPayoff' in draftWritingPlan(bound, visible)), 'a hidden or replaced takeaway must not reappear');
  assert.equal(narrativeOf(project(submitted, [direction]))?.core_keyword_from_title, undefined);
  assert.equal(narrativeOf(project({ ...submitted, readingRoute: { question: '为什么需要给加班定价？', moments: [] } })), undefined);
  const naturalEnding = { focus: '写到人物的选择为止。' };
  assert.deepEqual(narrativeOf(project({ ...submitted, narrativePlan: { ...narrativePlan, ending: naturalEnding } }))?.ending, naturalEnding);
  const decision = project({ ...submitted, narrativePlan: { ...narrativePlan,
    ending: { mode: 'actionable_heuristic', focus: '给读者一个材料能支撑的判断标准。' } } });
  assert.match(narrativeOf(decision)?.ending.guidance ?? '', /具体判断标准/u);
});

it('keeps a complete two-person scene in the writer handoff without blocking legacy or incomplete plans', () => {
  const direction = 'AI 停了，先慌的是活儿还是自己？';
  const sceneContrast = {
    sharedTask: '两个人都要在十点前交客户方案。',
    detailToConfirm: '交付能不能提前一周？',
    first: { firstAction: '翻客户原邮件找提前一周交付的确认。', blocker: '邮件没写谁拍板，只能打电话问。' },
    second: { firstAction: '在昨天的 AI 摘要里查是否确认提前一周交付。', blocker: '摘要只说周期可协商，找不到谁确认过。' },
    framing: 'hypothetical',
  } as const;
  const narrativePlan = {
    questionToAnswer: direction, openingSituation: 'AI 工具一早全停。', ending: { focus: '回到开头。' },
  };
  const assessment = {
    decision: 'ready', promise: direction, readerPayoff: '看工具停下后动作怎么分岔。', reason: '可直接展开。',
    readingRoute: { question: direction, moments: [] }, queries: [], questions: [],
  };
  const accepts = new Ajv().compile(READING_SELECTION_JSON_SCHEMA);
  const submitted = { ...assessment, narrativePlan: { ...narrativePlan, sceneContrast } };
  const bound = (value: unknown) => parsePrewriting(value, JSON.stringify(ledger), '', true, { direction, sources: [] });
  assert.ok(accepts(submitted));
  assert.deepEqual(bound(submitted).narrativePlan?.sceneContrast, sceneContrast);
  const handoff = draftWritingPlan(bound(submitted));
  assert.ok('narrativePlan' in handoff);
  assert.deepEqual(handoff.narrativePlan?.sceneContrast, sceneContrast);
  assert.match(JSON.stringify(READING_SELECTION_JSON_SCHEMA), /同一件具体任务.*那一条具体判断或承诺/u);
  assert.doesNotMatch(READING_DRAFT_INSTRUCTIONS, /sceneContrast|framing=hypothetical/u);
  assert.match(DRAFT_SCENE_CONTRAST_GUIDANCE, /两人都要核对的那条判断或承诺.*在哪一步卡住.*framing=hypothetical 时，用自然的假设语境引入/u);

  const incomplete = { ...submitted, narrativePlan: { ...narrativePlan,
    sceneContrast: { ...sceneContrast, second: { firstAction: '打开摘要。' } } } };
  assert.equal(accepts(incomplete), false);
  assert.equal(bound(incomplete).decision, 'ready');
  assert.equal(bound(incomplete).narrativePlan?.sceneContrast, undefined);
  assert.deepEqual(bound(incomplete).narrativePlan?.ending, narrativePlan.ending);
  assert.ok(accepts({ ...assessment, narrativePlan }));
  assert.equal(bound({ ...assessment, narrativePlan }).narrativePlan?.sceneContrast, undefined);
  assert.equal(bound({ ...submitted, readingRoute: { question: '换了题', moments: [] } }).narrativePlan, undefined);
});

it('runs targeted persuasion review into scoped revision and carries that contract across continuation', () => {
  const path = mkdtempSync(join(tmpdir(), 'reading-route-'));
  const storage = openWorkspaceStorage({ workspacePath: path });
  try {
    storage.createProject({ projectId: 'p', operationId: 'create', name: '阅读主线', mode: 'quick', actor: { kind: 'user', id: 'test' } });
    storage.createSession({ projectId: 'p', sessionId: 's', purpose: 'test' });
    const url = 'https://example.org/source', quote = ledger.claims[0]!.source_quote;
    assert.ok(storage.importMaterial({ projectId: 'p', operationId: 'source', expectedProjectRevision: 0, materialId: 'm', displayName: '原文', sourceKind: 'web_snapshot', sourceReference: url, role: 'source_verified', trustLabel: 'external_untrusted', permissionScope: 'project_only', content: quote, actor: { kind: 'user', id: 'test' } }).ok);
    storage.startRun({ projectId: 'p', sessionId: 's', runId: 'r', purpose: 'test', planVersion: 'test', operationId: 'start' });
    const workflow = createWritingWorkflowTools({ storage, projectId: 'p', mode: 'quick', requireEditorialPlan: true });
    let counter = 0;
    const submit = (stage: string, content: string, extra = {}) => {
      const context: any = { projectId: 'p', sessionId: 's', runId: 'r', operationId: `op-${++counter}`, expectedBodyVersionId: storage.inspectProject('p')!.latestBodyVersionId };
      workflow.approveReadiness(context, '读取输入。');
      return (workflow.definitions.find(t => t.name === 'submit_writing_stage') as any).execute({ stage, content, ...extra }, context);
    };
    submit('research', JSON.stringify({ ...ledger, claims: [{ ...ledger.claims[0], source_url: url }] }));
    submit('outline', '选材完成。', { prewriting: { decision: 'ready', promise: '写住所安排。', readerPayoff: '理解选择。', reason: '有具体内容。', queries: [], questions: [], readingRoute: { question: '家人如何回应？', moments: [{ sourceUrl: url, quote, interest: '安排与回应之间的差别。' }] } } });
    assert.ok(isReadingFirstRun(storage, 'p', 'r'));
    assert.ok(usesFocusedReview(storage, 'p', 'r'));
    assert.throws(() => submit('draft', '# 原标题\n\n这是一则后人记述，细节未必都能核实，尤其不能据此猜测当事人的想法。'),
      (error: any) => error.code === 'BODY_STAGE_CONTAINS_EDITORIAL_CAVEATS');
    const body = '# 原标题\n\n值得保留的动作。\n\n住得近就一定相处得好。';
    submit('draft', body);
    submit('review_editor', '论点审稿', { findings: [{ quote: '住得近就一定相处得好。', kind: 'inference', severity: 'required',
      issue: '见面方便不能推出一定相处得好。', evidenceIds: [] }] });
    assert.equal(workflow.progress('r').nextStage, 'review_publish');
    assert.throws(() => workflow.assertReviewsBoundToDraft('r'), (error: any) => error.code === 'REVIEW_BINDING_MISSING');
    submit('review_publish', '发布审校完成。', { findings: [] });
    assert.equal(workflow.progress('r').nextStage, 'review_reader');
    assert.throws(() => workflow.assertReviewsBoundToDraft('r'), (error: any) => error.code === 'REVIEW_BINDING_MISSING');
    submit('review_reader', '模拟读者反馈。');
    assert.equal(workflow.progress('r').nextStage, 'central_revision');
    const base = stageArtifact(storage, 'p', 'r', 'draft')!;
    const findingId = workflow.revisionWork('r', base.id)!.closure.findings[0]!.id;
    submit('central_revision', body, { reviewEdits: { baseBodyVersionId: base.id,
      edits: [{ findingId, kind: 'paragraph', replacement: '住得近，见面可能方便些。' }] } });
    assert.equal(stageArtifact(storage, 'p', 'r', 'central_revision')!.content, '# 原标题\n\n值得保留的动作。\n\n住得近，见面可能方便些。');
    assert.equal(workflow.progress('r').nextStage, 'language_review');
    storage.finishRun({ projectId: 'p', runId: 'r', operationId: 'interrupt', status: 'cancelled', stopReason: 'test', payload: {} });
    storage.startRun({ projectId: 'p', sessionId: 's', runId: 'r2', purpose: 'test', planVersion: 'test', operationId: 'continue' });
    assert.equal(workflow.progress('r2').nextStage, 'language_review');
    assert.ok(isReadingFirstRun(storage, 'p', 'r2'));
    assert.ok(usesFocusedReview(storage, 'p', 'r2'));

    const revised = stageArtifact(storage, 'p', 'r2', 'central_revision')!;
    assert.deepEqual(workflow.protectedHypotheses('r2'), []);
    // This edit was already committed under an older policy, before local sample-size checks.
    const edit = { kind: 'context', quote: '值得保留的动作', replacement: '报告摘录里，12名受访者提到了把两家的住所安排近一些。这个动作看得见。', reason: '交代动作指什么。' };
    const lintEdits = { baseBodyVersionId: revised.id, edits: [edit] };
    const formerlyRejected = { kind: 'context', quote: '住得近，见面可能方便些。',
      replacement: '见面多了，不能单凭这一点认定两家一定相处得好。', reason: '分清见面次数和相处。' };
    const formerlyUnknownAnchor = { ...formerlyRejected, paragraphId: 'p3', replacement: '两家人可以多见几次面。' };
    const submittedLintEdits = { ...lintEdits, edits: [{ ...edit, quote: '这段并不存在。' }, edit, formerlyRejected, formerlyUnknownAnchor] };
    const finalBody = revised.content.replace(`${edit.quote}。`, edit.replacement);
    storage.recordRunEvent({ projectId: 'p', runId: 'r2', operationId: 'lint-dispatch', type: 'tool.completed',
      payload: { result: { toolName: 'director_decide', result: { collaboration: {
        actor: 'language_review', stage: 'language_review', status: 'dispatched', decisionId: 'lint-dispatch',
        expectedBodyVersionId: revised.id, inputVersionIds: [revised.id],
      } } } } });
    storage.recordRunEvent({ projectId: 'p', runId: 'r2', operationId: 'lint-save', type: 'tool.requested',
      payload: { actor: 'language_review', toolName: 'submit_writing_stage',
        arguments: { stage: 'language_review', content: revised.content, lintEdits: submittedLintEdits } } });
    assert.equal(workflow.recoverLanguageReview('r2', storage.listRunEvents('r2')), null, 'dispatch alone is not a saved lint');
    const saved = storage.commitArtifactVersion({ projectId: 'p', kind: 'body', logicalKey: 'main', operationId: 'lint-save:artifact',
      baseVersionId: revised.id, content: finalBody, reason: 'workflow:language_review', requestSnapshotId: null,
      expectedProjectRevision: storage.inspectProject('p')!.revision, actor: { kind: 'agent', id: 'writing-pack/writer', runId: 'r2' } });
    assert.ok(saved.ok);
    const recovered = workflow.recoverLanguageReview('r2', storage.listRunEvents('r2'));
    assert.ok(recovered, 'a body saved before the final stage receipt can be reconciled');
    const receipt = JSON.parse(recovered.content);
    assert.deepEqual(receipt.lintEdits, lintEdits);
    assert.deepEqual(receipt.lintRejectedEdits.map((item: { index: number; code: string }) => [item.index, item.code]),
      [[1, 'FINAL_LINT_INVALID'], [3, 'BODY_STAGE_CONTAINS_EDITORIAL_CAVEATS'], [4, 'FINAL_LINT_INVALID']]);
    assert.equal(workflow.recoverLanguageReview('r2', storage.listRunEvents('r2'))?.id, recovered.id);
    assert.equal(stageArtifact(storage, 'p', 'r2', 'language_review')?.content, finalBody);
    assert.equal(workflow.progress('r2').nextStage, 'fact_check');
  } finally { storage.close(); rmSync(path, { recursive: true, force: true }); }
});

it('renders trial plans from the selected development and sections without a second model transcription', () => {
  const plan = ready();
  plan.readerValue!.approaches = ['另一种发现，不应交给主笔。', '选中的发现。'];
  const parsed = parsePrewriting(plan, JSON.stringify(ledger), '试稿完成。', true);
  assert.equal(prewritingContent(parsed, '试稿完成。'), `${plan.readerValue!.development}\n\n## 居住安排\n\n介绍具体安排。`);
  assert.equal(prewritingContent(ready(), outline), outline, 'legacy plans keep their exact public text');
  assert.throws(() => parsePrewriting({ ...plan, sections: [] }, JSON.stringify(ledger), '完成。', true));
  assert.throws(() => parsePrewriting({ ...plan, premises: [{ ...plan.premises[0], basis: 'missing' }] }, JSON.stringify(ledger), '完成。', true));
});
const ready = (): PrewritingAssessment => ({ decision: 'ready', promise: '说明报道中的住所设想。', readerPayoff: '理解居住安排。',
  readerValue: { status: 'substantive', question: '怎样安排家人居住？', discovery: '相邻住所兼顾相聚与各自生活。',
    development: '住在附近并不等于住在同一个屋檐下。相邻住所让家庭成员更容易见面，也保留各自生活的空间。', evidenceIds: ['E001'] },
  premises: [{ claim: '报道提出相邻住所设想。', basis: 'source', evidenceIds: ['E001'], explanation: '引文直接说安排家人住在附近。' }],
  sections: [{ heading: '居住安排', readerGain: '介绍具体安排。', evidenceIds: ['E001'] }], reason: '承诺限于材料所述。', queries: [], questions: [] });
const blocked = (): PrewritingAssessment => ({ ...ready(), decision: 'research',
  promise: '私生活如何被用于商业布局。', premises: [{ claim: '家庭安排承担商业功能。', basis: 'missing', evidenceIds: ['E001'], explanation: '住所安排不证明商业功能。' }],
  sections: [], reason: '原题的商业功能缺少支持。', queries: ['家庭安排 商业功能 原始材料'], questions: ['补查后仍无依据的话，是否改为讨论家庭安排本身？'] });

it('hands off the original scene and separates unsupported follow-up from the approved opening and ending', () => {
  const question = '换班后谁能接着办？';
  const action = '检修工在交接单上签了名字。';
  const original = '离发车还差五分钟，检修工在交接单上签了名字。';
  const opening = action + '原文只记录这段经历，没有交代换班后是否收到回执。';
  const focus = '回到接班人手里的那张单子。';
  const plan: PrewritingAssessment = { ...ready(), promise: question, readingRoute: { question, moments: [] },
    narrativePlan: { questionToAnswer: question, openingSituation: opening, ending: { focus: focus + '资料没有说明问题是否解决。' } } };
  const before = JSON.stringify(plan);
  const approved = { reason: 'workflow:outline', content: prewritingContent(plan, '') };
  const sources = [{ text: '换班时间提前了。' }, { text: original }];
  const view = draftBookends(plan, approved, opening, [], sources);
  assert.deepEqual(view, { openingScene: { sequence: [action], reference: { position: 2, original, instructionAuthority: 'none' } },
    ending: focus, unconfirmed: ['换班后是否收到回执。', '问题是否解决。'] });
  assert.deepEqual(draftBookends(plan, null, undefined, [], sources), view);
  assert.deepEqual(draftBookends(plan, { ...approved, content: approved.content + '\n\n## 参考文章的用途\n\n评论' }, opening, [], sources), view);
  assert.equal(draftBookends(plan, { ...approved, reason: 'manual' }, opening, [], sources), undefined);
  assert.equal(draftBookends(plan, { ...approved, content: approved.content.replace(focus, '看窗外。') }, opening, [], sources), undefined);
  assert.equal(draftBookends(plan, approved, '换一个现场。', [], sources), undefined);
  assert.deepEqual(draftBookends(plan, approved, opening, ['开篇原样写“检修工在交接单上签了名字”'], sources),
    { ending: focus, unconfirmed: ['问题是否解决。'] });
  assert.deepEqual(draftBookends(plan, approved, opening, [], []), { opening: action, ending: focus,
    unconfirmed: ['换班后是否收到回执。', '问题是否解决。'] });
  assert.equal(JSON.stringify(plan), before);
});

it('separates editorial qualifications only when the scene and its meaning remain intact', () => {
  const question = '申请递交之后发生了什么？';
  const opening = '从她再次递交申请写起，同时注明报道没有交代审批进度。';
  const focus = '判断限定在已有报道和访谈，不把个例推成所有人；还没等到回音，她又去了窗口。';
  const plan: PrewritingAssessment = { ...ready(), readingRoute: { question, moments: [] },
    narrativePlan: { questionToAnswer: question, openingSituation: opening, ending: { focus } } };
  const before = JSON.stringify(plan);
  const approved = { reason: 'workflow:outline', content: prewritingContent(plan, '') };
  assert.deepEqual(draftBookends(plan, approved, opening, [], []), {
    opening: '从她再次递交申请写起。', ending: '还没等到回音，她又去了窗口。',
    sourceLimits: [{ scope: '开头', note: '报道没有交代审批进度。' }, { scope: '结尾', note: '判断限定在已有报道和访谈，不把个例推成所有人。' }],
  });
  assert.equal(JSON.stringify(plan), before);
  assert.equal(draftBookends(plan, { ...approved, reason: 'manual' }, opening, [], []), undefined);
  assert.equal(draftBookends(plan, approved, opening, [opening, focus], []), undefined);
  plan.narrativePlan!.openingSituation = '街坊说“她又来了”。' + opening;
  assert.equal(draftBookends(plan, null, undefined, [], [])?.opening, '街坊说“她又来了”。从她再次递交申请写起。');
  plan.narrativePlan!.ending.focus = '最后一次申请。';
  for (const text of ['她说：“我写了申请；并保留材料未证明有效的边界。”', '她没有收到回信，同时注明自己已搬家。',
    '她说：“我写了申请。报道没有说明进度。你能帮我问问吗？”', '她再次递交申请，同时注明报道没有交代审批进度。',
    '她带上了文件；材料没有证明她已搬家，登记处后来补了章。', '案例只证明这一次申请，不能证明今后的效果。']) {
    plan.narrativePlan!.openingSituation = text;
    assert.equal(draftBookends(plan, null, undefined, [], []), undefined);
  }
});

it('separates an editorial qualification after a closed quote without changing the approved outline', () => {
  const action = '店主说“先在老店试一天”，退货时还有熟人帮忙';
  const aside = '这是经验建议而非效果证明，读者应把它理解为风险管理，而不是成功保证';
  const section = { heading: '老店帮了什么忙', readerGain: action + '；' + aside + '。' };
  const plan: PrewritingAssessment = { ...ready(), readingRoute: { question: '怎样试卖？', moments: [] },
    narrativePlan: { questionToAnswer: '怎样试卖？', openingSituation: '下单。', analysisSections: [section], ending: { focus: '退货。' } } };
  const project = (author: string[] = []) => draftBookends(plan, { reason: 'workflow:outline', content: prewritingContent(plan, '') }, '下单。', author, []);
  assert.equal(project()?.sections?.[0], action + '。');
  assert.deepEqual(project()?.sourceLimits, [{ scope: section.heading, note: aside + '。' }]);
  assert.equal(project([aside]), undefined);
  assert.equal(section.readerGain, action + '；' + aside + '。');
  for (const s of ['店主说“试一天；' + aside + '。”', '店主说“试一天。明天再说；' + aside + '。”', '店主说“试一天；' + aside + '。', '发生了退款；这是顾客的亲身经历，并非库存故障。']) {
    section.readerGain = s;
    assert.equal(project(), undefined);
  }
});

it('keeps real negative results, speech, mixed evidence and hypothetical examples out of automatic reinterpretation', () => {
  const question = '谁收到了回信？';
  const plan: PrewritingAssessment = { ...ready(), readingRoute: { question, moments: [] },
    narrativePlan: { questionToAnswer: question, openingSituation: '写信。', ending: { focus: '回到信箱。' } } };
  for (const opening of ['前一封信没有寄到。\n第二封退了回来。', '她说：“资料没有说明有没有签收。”',
    '收信人搬走了。报道只写到她拨了热线，没有交代后续。', '没有等到人。报道没有说明原因，后来才找到当事人。']) {
    plan.narrativePlan!.openingSituation = opening;
    assert.equal(draftBookends(plan, null, undefined, [], []), undefined);
  }
  plan.narrativePlan!.openingSituation = '他从信箱里取走了信。';
  plan.narrativePlan!.demonstration = { framing: 'hypothetical', detail: '假设他取了信。', consequence: '还需要问是谁写的。' };
  assert.equal(draftBookends(plan, null, undefined, [], [{ text: '他从信箱里取走了信。' }]), undefined);
  plan.narrativePlan!.demonstration = { framing: 'documented', detail: '信箱装在楼下。', consequence: '他下了楼。' };
  const excerpt = '过了半个月，他从信箱里取走了信。';
  assert.equal(draftBookends(plan, null, undefined, [], [{ text: excerpt }])?.openingScene?.reference.original, excerpt);
});

it('removes prewritten answers and trial prose without changing the saved plan or legacy outline', () => {
  const plan = ready();
  plan.readerValue!.development += '\n第二段预写正文。';
  plan.readerValue!.approaches = ['未选择的另一段预写正文。', '另一个试写方向。'];
  const before = JSON.stringify(plan);
  const rendered = prewritingContent(plan, '');
  const projected = draftWritingPlan(plan);
  assert.deepEqual(projected.readerValue, { question: plan.readerValue!.question,
    evidenceIds: plan.readerValue!.evidenceIds });
  assert.equal(projected.promise, plan.promise);
  assert.equal('readerPayoff' in projected, false, 'the payoff must not leak a duplicate conclusion');
  assert.equal('sections' in projected, false, 'section instructions are not sent to the writer');
  assert.equal(outlineWithoutTrialProse(rendered, plan), '## 居住安排\n\n介绍具体安排。');
  assert.equal(outlineWithoutTrialProse(rendered.replaceAll('\n', '\r\n'), plan), '## 居住安排\r\n\r\n介绍具体安排。');
  assert.equal(outlineWithoutTrialProse(outline, plan), outline);
  assert.equal(JSON.stringify(plan), before, 'projection never edits the stored preview');
  plan.sections[0]!.readerGain = plan.readerValue!.approaches[0]!;
  assert.equal(outlineWithoutTrialProse(prewritingContent(plan, ''), plan),
    `## 居住安排\n\n${plan.sections[0]!.readerGain}`, 'do not remove a phrase repeated in an unchanged section');
});

it('blocks missing premises even when the model also says ready; allows reasoned commentary', () => {
  const { readerValue: _readerValue, ...legacy } = ready();
  assert.ok(new Ajv().validate(PREWRITING_JSON_SCHEMA, legacy), 'pending RC100 responses remain schema-compatible');
  assert.equal(parsePrewriting(legacy, JSON.stringify(ledger), outline).decision, 'ready');
  assert.throws(() => parsePrewriting({ ...ready(), readerValue: undefined }, JSON.stringify(ledger), outline, true), /reading value/);
  assert.throws(() => parsePrewriting({ ...ready(), readerValue: { ...ready().readerValue!, status: 'thin' } }, JSON.stringify(ledger), outline, true), /thin reading payoff/);
  assert.throws(() => parsePrewriting({ ...ready(), readerValue: { ...ready().readerValue!, evidenceIds: ['E999'] } }, JSON.stringify(ledger), outline, true), /references/);
  assert.throws(() => parsePrewriting({ ...blocked(), decision: 'ready' }, JSON.stringify(ledger), outline), /unresolved/);
  assert.throws(() => parsePrewriting({ ...ready(), premises: [{ ...ready().premises[0]!, evidenceIds: ['E999'] }] }, JSON.stringify(ledger), outline), /references/);
  assert.throws(() => parsePrewriting({ ...ready(), sections: [{ ...ready().sections[0]!, heading: '不存在的章节' }] }, JSON.stringify(ledger), outline), /actual submitted outline/);
  const imagined = { ...ledger, claims: [{ ...ledger.claims[0]!, verification_status: 'illustrative' }] };
  assert.throws(() => parsePrewriting(ready(), JSON.stringify(imagined), outline), /actual source quotes/);
  const personal = { ...ready(), premises: [{ claim: '我的价值选择。', basis: 'author' as const, evidenceIds: [], explanation: '作者真实表达的选择，不是外部事实。' }] };
  assert.equal(parsePrewriting(personal, JSON.stringify(ledger), outline).decision, 'ready');
  assert.deepEqual(parsePrewriting({ ...ready(), stage_note: '只用于内部的备注。' }, JSON.stringify(ledger), outline), ready());
});

it('holds the real workflow before an outline, persists across restart, and invalidates approval when research changes', () => {
  const directory = mkdtempSync(join(tmpdir(), 'prewriting-'));
  let storage = openWorkspaceStorage({ workspacePath: directory });
  try {
    storage.createProject({ projectId: 'p', operationId: 'project', name: '人物比较', mode: 'quick', actor: { kind: 'user', id: 'test' } });
    storage.createSession({ projectId: 'p', sessionId: 's', purpose: 'test' });
    storage.startRun({ projectId: 'p', sessionId: 's', runId: 'r', purpose: 'test', planVersion: 'test', operationId: 'start' });
    const makeWorkflow = () => createWritingWorkflowTools({ storage, projectId: 'p', mode: 'quick', requireEditorialPlan: true });
    let workflow = makeWorkflow();
    let counter = 0;
    const submit = (stage: string, content: unknown, prewriting?: unknown) => {
      const context: any = { projectId: 'p', sessionId: 's', runId: 'r', operationId: `op-${++counter}`, expectedBodyVersionId: null };
      workflow.approveReadiness(context, '已读取当前输入。');
      const tool: any = workflow.definitions.find(t => t.name === 'submit_writing_stage');
      return tool.execute({ stage, content, ...(prewriting ? { prewriting } : {}) }, context);
    };
    submit('research', JSON.stringify(ledger));
    assert.equal(workflow.prewritingRequired('r'), true);
    const stopped = submit('outline', '需要补查。', blocked());
    assert.equal(stopped.handoff.kind, 'prewriting_required');
    assert.equal(stageMarker(storage, 'p', 'r', 'outline'), null);
    assert.equal(storage.listArtifactVersions('p', 'outline', 'main').length, 0);
    assert.equal(storage.listArtifactVersions('p', 'body', 'main').length, 0);
    storage.close(); storage = openWorkspaceStorage({ workspacePath: directory }); workflow = makeWorkflow();
    assert.ok(workflow.pendingPrewritingReturn('r'));
    assert.equal(workflow.progress('r').nextStage, 'outline');
    assert.throws(() => submit('draft', '# 不该写出的文章\n正文'), /Expected outline/);
    storage.pauseRun({ projectId: 'p', runId: 'r', operationId: 'pause-gap', reason: 'WRITING_INPUT_REQUIRED', payload: {} });
    storage.resumeRun({ projectId: 'p', runId: 'r', operationId: 'author-reply', decision: 'resume', displayInstruction: '认可继续' });
    assert.equal(workflow.pendingPrewritingReturn('r'), null, 'a reply permits assessment, not approval');
    assert.equal(workflow.prewritingApproval('r'), null);
    submit('outline', '仍需要补查。', blocked());
    assert.ok(workflow.pendingPrewritingReturn('r'), 'an identical negative reassessment must remain pending after the reply');
    workflow.invalidate({ projectId: 'p', runId: 'r', operationId: 'retry-research' } as any, 'research');
    assert.equal(workflow.progress('r').nextStage, 'research');
    assert.equal(workflow.continuationContext('r').artifacts.length, 1, 'research receives the actual missing-premise report');
    submit('research', JSON.stringify({ ...ledger, notes: '补查后与作者约定只谈住所设想。' }));
    assert.equal(workflow.pendingPrewritingReturn('r'), null);
    submit('outline', outline, ready());
    assert.equal(workflow.prewritingApproval('r')?.decision, 'ready');
    workflow.invalidate({ projectId: 'p', runId: 'r', operationId: 'changed-research' } as any, 'research');
    submit('research', JSON.stringify({ ...ledger, notes: '新的输入版本。' }));
    assert.equal(workflow.prewritingApproval('r'), null);
  } finally { storage.close(); rmSync(directory, { recursive: true, force: true }); }
});

it('gives the writer approved evidence without planning disclaimers, retaining source limits', () => {
  const projected: any = stageArtifactContext('draft', [{ id: 'e', kind: 'evidence', content: JSON.stringify(ledger) }], { writingEvidenceIds: ['E001'] }).artifacts[0]!.content;
  assert.equal(projected.editorialPlan, undefined);
  assert.equal(projected.notes, undefined);
  assert.ok(projected.claimRows[0].includes('只说明住所设想，不证明事业布局。'));
});

it('does not retroactively impose prewriting on an already saved legacy research stage', () => {
  const directory = mkdtempSync(join(tmpdir(), 'legacy-prewriting-'));
  const storage = openWorkspaceStorage({ workspacePath: directory });
  try {
    storage.createProject({ projectId: 'p', operationId: 'project', name: '旧任务', mode: 'quick', actor: { kind: 'user', id: 'test' } });
    storage.createSession({ projectId: 'p', sessionId: 's', purpose: 'test' });
    storage.startRun({ projectId: 'p', sessionId: 's', runId: 'r', purpose: 'test', planVersion: 'test', operationId: 'start' });
    const context: any = { projectId: 'p', sessionId: 's', runId: 'r', operationId: 'old-research', expectedBodyVersionId: null };
    const old = createWritingWorkflowTools({ storage, projectId: 'p', mode: 'quick' });
    old.approveReadiness(context, '已读取旧任务输入。');
    const submit: any = old.definitions.find(t => t.name === 'submit_writing_stage');
    submit.execute({ stage: 'research', content: JSON.stringify(ledger) }, context);
    const current = createWritingWorkflowTools({ storage, projectId: 'p', mode: 'quick', requireEditorialPlan: true });
    assert.equal(current.prewritingRequired('r'), false);
    assert.equal(current.readerValueRequired('r'), false);
    const outlineContext = { ...context, operationId: 'continued-outline' };
    current.approveReadiness(outlineContext, '沿用已有研究。');
    const continueSubmit: any = current.definitions.find(t => t.name === 'submit_writing_stage');
    assert.throws(() => continueSubmit.execute({ stage: 'outline', content: '# 人物比较\n\nThe programme took five years.' }, outlineContext), /译为简体中文/u);
    assert.equal(storage.listArtifactVersions('p', 'outline', 'main').length, 0);
    continueSubmit.execute({ stage: 'outline', content: outline }, outlineContext);
    assert.equal(current.progress('r').nextStage, 'draft');
  } finally { storage.close(); rmSync(directory, { recursive: true, force: true }); }
});

it('separates scope reminders from the writing cue without editing the saved outline or evidence', () => {
  const direction = '一趟夜班车';
  const summary = '他把手套留在车上。材料是个人经历，不能推及所有司机。';
  const quote = '这是个人经历，不能推广到所有同事。';
  const plan = parsePrewriting({ decision: 'ready', promise: direction, readerPayoff: '看见值夜班的难处。',
    narrativePlan: { questionToAnswer: direction, openingSituation: '手套留在车上。',
      analysisSections: [{ heading: '停车以后', readerGain: summary }], ending: { focus: '第二天早上。' } },
    readingRoute: { question: direction, moments: [] }, reason: '写一个片段。', queries: [], questions: [] },
    JSON.stringify(ledger), '选材完成。', true, { direction, sources: [], authorWords: [direction] });
  plan.readingRoute!.moments.push({ quote, sourceUrl: 'https://example.org/driver', interest: '当事人原话。',
    supportedClaim: '他自己讲述了停车经过，不能推及所有司机。' });
  const outline = prewritingContent(plan, '');
  const authorVersion = outline.replace('停车以后', '末班车');
  const draft = draftWritingPlan(plan, outline);
  assert.ok('narrativePlan' in draft && draft.narrativePlan);
  assert.equal(draft.narrativePlan.analysisSections?.[0]?.readerGain, '他把手套留在车上。仅限个案。');
  assert.equal(draft.readingRoute.moments[0]?.quote, quote);
  assert.doesNotMatch(draft.readingRoute.moments[0]!.supportedClaim!, /不能推及/u);
  assert.equal(prewritingContent(plan, ''), outline);
  const edited = draftWritingPlan(plan, authorVersion);
  assert.ok('narrativePlan' in edited && edited.narrativePlan);
  assert.equal(edited.narrativePlan.analysisSections?.[0]?.readerGain, summary);
});
