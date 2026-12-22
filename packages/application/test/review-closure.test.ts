import assert from 'node:assert/strict';
import test from 'node:test';
import { Ajv } from 'ajv';
import {
  JSON_SCHEMA, RESOLUTIONS_JSON_SCHEMA, REVISION_AUDIT_JSON_SCHEMA,
  parseReadingAssessment, parseReviewResolutions, parseRevisionAudit, validateReviewFindings, validateColdReviewFindings,
  validateEditorialFindings, validatePublicationFindings, recoverEditorialJson, EDITORIAL_FINDINGS_JSON_SCHEMA, type ReviewFinding,
} from '../src/review-closure.js';

const oldAttribution = '用了 AI 的员工普遍更难被主管信任。';
const oldInference = '人际信任没有随着 AI 普及一起上涨。';
const processNote = '下面是说明性假设，不是真事，留待核查。';
const authorView = '急活交给能担责的人，我更放心。';
const newAttribution = '这项实验问的是参与者是否采信员工自报的工时。';
const newInference = '这份调查只记录同一时期的 AI 使用和信任水平。';
const draft = `# 工作中的信任\n\n${oldAttribution}\n\n${oldInference}\n\n${processNote}\n\n${authorView}`;
const revision = `# 工作中的信任\n\n${newAttribution}\n\n${newInference}\n\n${authorView}`;
const evidenceIds = new Set(['E001', 'E002']);

test('a concrete change in the editor note must reach the same paragraph in the writer handoff', () => {
  const end = '拿到“内部排班表”再去申请。';
  const body = draft + '\n\n' + end;
  const comment = '结尾“拿到‘内部排班表’再去申请”，普通顾客没有权限；若改成“看柜台公示”，这才是他能做的。';
  const row = { quote: oldInference, issue: '冗余', kind: 'minor_repetition', severity: 'suggestion', repairTarget: '删重复' };
  assert.throws(() => validateEditorialFindings([row], body, comment), /内部排班表.*findings/u);
  const corrected = validateEditorialFindings([{ ...row, quote: end, kind: 'audience_mismatch',
    issue: '读者看不到内部记录', repairTarget: '给出能看见的入口' }], body, comment);
  assert.equal(corrected[0]?.severity, 'required');
  assert.equal(corrected[0]?.quote, end);
  for (const note of ['“拿到‘内部排班表’再去申请”是当事人的原话，照留。', '结尾若改成“现场排队”，原意就变了。',
    '不建议删掉“拿到‘内部排班表’再去申请”。', '“拿到‘内部排班表’再去申请”若改成“来就行”，原意就变了。',
    '“拿到‘内部排班表’再去申请”留着，建议删去“另一句没出现的话”。',
    '不必修改。', '另有一句“这句话并不在稿件中”，建议改为更具体的动作。'])
    assert.deepEqual(validateEditorialFindings([], body, note), []);
});
test('editorial anchors restore unique typography from the bound draft without changing facts or crossing paragraphs', () => {
  const quote = '案例A那个人是在收敛，还是已经变形？';
  const original = '案例 A 那个人是在收敛，还是已经变形？';
  const item = { quote, kind: 'other', severity: 'suggestion', issue: '末段撤回了判断。', repairTarget: '写清做了什么。' };
  const [saved] = validateEditorialFindings([item], '开头有 AI 工具。\n\n' + original + '后文。');
  assert.equal(saved?.quote, original);
  assert.equal(item.quote, quote);
  assert.equal(validateEditorialFindings([{ ...item, quote: original }], quote)[0]?.quote, quote);
  const split = '他给这件事定了性。\n\n一旦这样解释，问题就变了。';
  assert.equal(validatePublicationFindings([{ ...item, quote: split.replace('\n\n', ''), evidenceIds: [] }],
    '# 发言\n\n' + split, new Set())[0]?.quote, split);
  for (const [source, anchor] of [
    [original + '\n\n' + original, quote], [original.replace('A', 'B'), quote],
    [original.replace(' A ', '\n\nA '), quote], ['覆盖 12 例', '覆盖 1 2 例'], ['in put', 'input'],
  ] as const) assert.throws(() => validateEditorialFindings([{ ...item, quote: anchor }], source), /verbatim/u);
});

test('only a unique long editorial locator may recover a single omitted particle from prose', () => {
  const quote = '市场每天清晨六点开门，摊位费已经算进当天的收入。邻居搭车过来，省下来的不只是买菜的时间，还有来回的车费。';
  const original = quote.replace('来的不', '来的也不');
  const row = { kind: 'other', quote, issue: '还要交代谁付了车费。', severity: 'required', repairTarget: '写清这笔账。' };
  assert.equal(validateEditorialFindings([row], original)[0]?.quote, original);
  assert.equal(row.quote, quote);
  for (const body of [original + '\n\n' + original, quote.replace('来的不', '来的并不'), quote.replace('菜的时间', '菜的3时间'),
    quote.replace('来的不', '来的也都不'), '## ' + original, original.replace('邻居', '\n\n邻居')]) {
    assert.throws(() => validateEditorialFindings([row], body), /verbatim/u);
  }
  assert.throws(() => validateEditorialFindings([{ ...row, kind: 'section_repetition' }], original), /verbatim/u);
  assert.throws(() => validatePublicationFindings([{ ...row, evidenceIds: [] }], original, new Set()), /verbatim/u);
});

test('a repetition suggestion can rebind a duplicated sequence marker between intact sentences only', () => {
  const original = '他把培训时用的那张纸递给接班人。旧流程要求先点货、再封箱，时间都记在纸上。送货的人还在门外等。';
  const quote = original.replace('再封箱', '先封箱');
  const row = { kind: 'minor_repetition', quote, issue: '操作顺序前文已讲过。', severity: 'suggestion', repairTarget: '保留等在门外的人。' };
  assert.equal(validateEditorialFindings([row], original + '车子还没到。')[0]?.quote, original);
  assert.equal(row.quote, quote);
  for (const body of [original + '\n\n' + original, original.replace('再封箱', '不封箱'),
    original.replace('再封箱', '先装箱'), original.replace('再封箱', '先封仓'), original.replace('再封箱', '再封仓'),
    original.replace('旧流程', '\n\n旧流程'), '## ' + original, original.replace('再封箱', '3封箱')]) {
    assert.throws(() => validateEditorialFindings([row], body), /verbatim/u);
  }
  assert.throws(() => validateEditorialFindings([{ ...row, kind: 'other' }], original), /verbatim/u);
  assert.throws(() => validateEditorialFindings([{ ...row, kind: 'section_repetition' }], original), /verbatim/u);
  assert.throws(() => validateEditorialFindings([{ ...row, quote: quote.split('。').slice(0, 2).join('。') + '。' }], original), /verbatim/u);
  assert.throws(() => validatePublicationFindings([{ ...row, kind: 'other', evidenceIds: [] }], original, new Set()), /verbatim/u);
});

test('an editorial cold read has no sources to cite, so an omitted empty list needs no second model call', () => {
  const finding = { kind: 'minor_repetition', quote: oldInference, issue: '重复前一段。', severity: 'suggestion', repairTarget: '删去重述。' };
  const accepts = new Ajv().compile(EDITORIAL_FINDINGS_JSON_SCHEMA);
  assert.ok(accepts([finding]));
  assert.deepEqual(validateEditorialFindings([finding], draft), [{ ...finding, evidenceIds: [] }]);
  for (const bad of [{ ...finding, evidenceIds: ['E042'] }, { ...finding, evidenceIds: null }, { ...finding, issue: '' }]) {
    assert.equal(accepts([bad]), false);
    assert.throws(() => validateEditorialFindings([bad], draft));
  }
  assert.throws(() => validateReviewFindings([finding], draft, evidenceIds));
});
const findings: ReviewFinding[] = [
  { quote: oldAttribution, kind: 'attribution', severity: 'required', issue: '把采信自报工时扩大成对员工的总体信任。', repairTarget: '说清实验判断对象。', evidenceIds: ['E001'] },
  { quote: oldInference, kind: 'inference', severity: 'required', issue: '同期调查不能验证随时间变化。', repairTarget: '删除趋势断言，保留同一时期的观察。', evidenceIds: ['E002'] },
  { quote: processNote, kind: 'process_note', severity: 'required', issue: '写作备注混进正文。', repairTarget: '清理工作备注，场景仍以条件语气表达。', evidenceIds: [] },
  { quote: authorView, kind: 'reader_value', severity: 'suggestion', issue: '可能和下一段重复。', repairTarget: '确认这句话是否有独立作用。', evidenceIds: [] },
];
const bound = findings.map((finding, index) => ({ ...finding, id: `review-a:${index + 1}`, bodyVersionId: 'draft-v1', reviewVersionId: 'review-a' }));
test('editorial findings keep the reader mismatch required and cosmetic repetition optional even if the model reverses priorities', () => {
  const audience = { quote: '圈出自己负责签字的环节。', kind: 'audience_mismatch', severity: 'suggestion',
    issue: '新人尚未获得练手机会。', repairTarget: '回到新人如何取得第一次练手机会。', evidenceIds: [] };
  const repeated = { quote: '这些机会正在减少。', kind: 'minor_repetition', severity: 'required',
    issue: '前面交代过机会减少。', repairTarget: '删去重述。', evidenceIds: [] };
  const body = [repeated.quote, audience.quote].join('\n\n');
  const input = [repeated, audience];
  const rows = JSON.stringify(input);
  assert.deepEqual(recoverEditorialJson(`结尾换了读者。\n\n<findings>\n${rows}\n</findings>`),
    { content: '结尾换了读者。', findings: input });
  for (const ambiguous of ['<findings>[]</findings>', '评语<findings>[</findings>',
    '评语<findings>[]</findings>还有意见', '评语<findings>[]</findings><findings>[]</findings>']) {
    assert.equal(recoverEditorialJson(ambiguous), null);
  }
  assert.ok(new Ajv().compile(EDITORIAL_FINDINGS_JSON_SCHEMA)(input));
  assert.deepEqual(validateEditorialFindings(input, body), [
    { ...repeated, severity: 'suggestion' }, { ...audience, severity: 'required' },
  ]);
  assert.deepEqual(validateEditorialFindings([], body), []);
  const other = { ...repeated, kind: 'other' };
  assert.deepEqual(validateEditorialFindings([other], body), [other]);
  assert.throws(() => validateEditorialFindings([{ ...audience, quote: '原稿没有这句话。' }], body), /quote/u);
  assert.throws(() => validateEditorialFindings([audience], audience.quote + '\n' + body), /结尾行动建议的前后文/u);
  assert.throws(() => validateColdReviewFindings(input, body), /kind/u);
});
test('blind reading cannot declare the unseen research insufficient or silently discard its reading objection', () => {
  const reading = { verdict: 'revise', takeaway: '还没有具体收获。', quote: authorView, reason: '此段只重复题目。',
    repairTarget: '展开一个具体安排及它与读者判断的联系。', queries: [], questions: [] };
  const parsed = parseReadingAssessment(reading, draft, 'REVIEW_FINDINGS_INVALID', true);
  assert.equal(validateColdReviewFindings([], draft, parsed)[0]!.severity, 'required');
  assert.throws(() => parseReadingAssessment({ ...reading, verdict: 'research', queries: ['补查'], questions: ['改题？'] }, draft, 'REVIEW_FINDINGS_INVALID', true));
  assert.throws(() => validateColdReviewFindings([{ ...findings[2], recovery: { route: 'research', queries: ['补查'], questions: ['改题？'] } }], draft));
});
const resolutions = [
  { findingId: 'review-a:1', action: 'rewrite', afterQuote: newAttribution, reason: '恢复实验测量对象。' },
  { findingId: 'review-a:2', action: 'rewrite', afterQuote: newInference, reason: '保留同期观察，删除时间变化推论。' },
  { findingId: 'review-a:3', action: 'remove', afterQuote: null, reason: '读者无需看到写作检查。' },
  { findingId: 'review-a:4', action: 'retain', afterQuote: authorView, reason: '这句话交代作者判断，其余段落没有重复。' },
];
const checks = [
  { findingId: 'review-a:1', verdict: 'resolved', quote: newAttribution, reason: '新句与测量对象一致。' },
  { findingId: 'review-a:2', verdict: 'resolved', quote: newInference, reason: '新句只说同期观察。' },
  { findingId: 'review-a:3', verdict: 'resolved', quote: null, reason: '备注已删除。' },
  { findingId: 'review-a:4', verdict: 'not_applicable', quote: authorView, reason: '同意修订者保留作者自己的判断。' },
];

test('a negative cold-reading verdict becomes a required repair even when the editor omitted findings', () => {
  const reading = parseReadingAssessment({ verdict: 'revise', takeaway: '只是重复题目，没有解释原因。',
    quote: authorView, reason: '正文没有展开为什么担责能影响信任。', repairTarget: '展开一个有依据的具体区别。', queries: [], questions: [] }, draft);
  const actual = validateReviewFindings([], draft, evidenceIds, reading);
  assert.equal(actual.length, 1);
  assert.equal(actual[0]!.severity, 'required');
  assert.equal(actual[0]!.kind, 'reader_value');
  const boundValue = [{ ...actual[0]!, id: 'value:1', bodyVersionId: 'draft', reviewVersionId: 'value' }];
  const trimmed = '没有观点的正文';
  assert.equal(parseReviewResolutions([{ findingId: 'value:1', action: 'remove', afterQuote: null, reason: '删掉重复句。' }], boundValue, trimmed).length, 1);
  const audit = parseRevisionAudit({ checks: [{ findingId: 'value:1', verdict: 'resolved', quote: null, reason: '旧句已删除。' }],
    newFindings: [], reading: { ...reading, quote: trimmed } }, boundValue, trimmed, evidenceIds, trimmed, true);
  assert.equal(audit.requiresRevision, true, 'deleting an anchor cannot overrule the final assessment of the whole article');
  assert.throws(() => parseReadingAssessment({ ...reading, quote: '不存在的好句子' }, draft), /actual article/);
  assert.throws(() => parseReadingAssessment({ ...reading, verdict: 'research' }, draft), /focused research/);
});

test('a failed whole-article reading carries its unmet objective even when the quoted moment is praised', () => {
  const reading = { verdict: 'revise', takeaway: '第一段有吸引力，后面只是重复。', quote: oldAttribution,
    reason: '这一句让我愿意继续读。', repairTarget: '后续段落要展开具体材料，使读者获得开头没有的认识。', queries: [], questions: [] };
  const assessment = parseReadingAssessment(reading, draft);
  const [finding] = validateReviewFindings([], draft, evidenceIds, assessment);
  assert.equal(finding!.issue, reading.repairTarget);
  assert.equal(finding!.kind, 'reader_value');
  assert.equal(finding!.severity, 'required');
  assert.notEqual(finding!.issue, reading.reason);
});

test('terminal review cannot pass a factually repaired article with no reading payoff', () => {
  assert.throws(() => parseRevisionAudit({ checks, newFindings: [] }, bound, revision, evidenceIds, revision, true), /reading payoff/);
  const reading = { verdict: 'research', takeaway: '纠正了口径，但没有回答作者原问题。', quote: newInference,
    reason: '关于关系价值的核心判断仍无材料。', repairTarget: '补查可解释关系作用的事实。',
    queries: ['关系 职业机会 原始研究'], questions: ['如果补查仍不支持，原问题中你最想保留哪一层？'] };
  const result = parseRevisionAudit({ checks, newFindings: [], reading }, bound, revision, evidenceIds, revision, true);
  assert.equal(result.requiresRevision, true);
  assert.equal(result.newFindings[0]!.recovery?.route, 'research');
  assert.deepEqual(result.newFindings[0]!.recovery?.queries, reading.queries);
  assert.throws(() => parseRevisionAudit({ checks, newFindings: [], reading: { ...reading, verdict: 'delivered' } },
    bound, revision, evidenceIds, revision, true), /Unresolved research/);
});

test('the tool schema accepts bound attribution, inference and process-note reports without model-assigned IDs', () => {
  const ajv = new Ajv();
  assert.equal(ajv.validate(JSON_SCHEMA, findings), true);
  assert.equal(ajv.validate(RESOLUTIONS_JSON_SCHEMA, resolutions), true);
  assert.equal(ajv.validate(REVISION_AUDIT_JSON_SCHEMA, { checks, newFindings: [] }), true);
  assert.deepEqual(validateReviewFindings(findings, draft, evidenceIds), findings);
  assert.deepEqual(validateReviewFindings([], draft, evidenceIds), []);
  assert.deepEqual(parseReviewResolutions([], [], revision), []);
  assert.equal(parseRevisionAudit({ checks: [], newFindings: [] }, [], revision, evidenceIds).requiresRevision, false);
  assert.throws(() => validateReviewFindings([{ ...findings[0]!, id: 'model-created' }], draft, evidenceIds), { code: 'REVIEW_FINDINGS_INVALID' });
});

test('tool schemas limit unusually large review payloads', () => {
  const ajv = new Ajv();
  assert.equal(ajv.validate(JSON_SCHEMA, Array(13).fill(findings[0])), false);
  assert.equal(ajv.validate(RESOLUTIONS_JSON_SCHEMA, Array(101).fill(resolutions[0])), false);
  assert.equal(ajv.validate(RESOLUTIONS_JSON_SCHEMA, [{ ...resolutions[0], afterQuote: '句'.repeat(1_201) }]), false);
  assert.equal(ajv.validate(REVISION_AUDIT_JSON_SCHEMA, { checks: [{ ...checks[0], reason: '长'.repeat(1_001) }], newFindings: [] }), false);
  assert.equal(ajv.validate(REVISION_AUDIT_JSON_SCHEMA, { checks: [{ ...checks[0], findingId: 'x'.repeat(201) }], newFindings: [] }), false);
});

test('findings reject a paraphrased or blank quote, an unknown source, and an oversized source list', () => {
  const first = findings[0]!;
  assert.throws(() => validateReviewFindings([{ ...first, quote: '使用 AI 让主管不再信任员工。' }], draft, evidenceIds), {
    code: 'REVIEW_FINDINGS_INVALID', message: /verbatim/u,
  });
  assert.throws(() => validateReviewFindings([{ ...first, quote: '\n\n' }], draft, evidenceIds), { code: 'REVIEW_FINDINGS_INVALID' });
  assert.throws(() => validateReviewFindings([{ ...first, evidenceIds: ['E099'] }], draft, evidenceIds), {
    code: 'REVIEW_FINDINGS_INVALID', message: /E099/u,
  });
  assert.throws(() => validateReviewFindings([{ ...first, evidenceIds: Array(9).fill('E001') }], draft, evidenceIds), { code: 'REVIEW_FINDINGS_INVALID' });
});

test('revision accepts real changes and a reasoned retention without treating that retention as verified', () => {
  assert.deepEqual(parseReviewResolutions(resolutions, bound, revision), resolutions);
  const report = parseRevisionAudit({ checks, newFindings: [] }, bound, revision, evidenceIds);
  assert.equal(report.requiresRevision, false);
  assert.equal(report.checks[3]!.verdict, 'not_applicable');
});

test('resolutions reject omitted, duplicate and unbound finding IDs', () => {
  for (const [rows, problem] of [
    [resolutions.slice(1), /missing/u],
    [[...resolutions, resolutions[0]], /twice/u],
    [[{ ...resolutions[0]!, findingId: 'another-review:1' }, ...resolutions.slice(1)], /not bound/u],
  ] as const) {
    assert.throws(() => parseReviewResolutions(rows, bound, revision), { code: 'REVIEW_RESOLUTIONS_INVALID', message: problem });
  }
});

test('resolutions reject unmodified rewrites, fabricated replacements, and claims that retained or removed text incorrectly', () => {
  assert.throws(() => parseReviewResolutions([{ ...resolutions[0]!, afterQuote: oldAttribution }, ...resolutions.slice(1)], bound, `${revision}\n${oldAttribution}`), {
    code: 'REVIEW_RESOLUTIONS_INVALID', message: /must differ/u,
  });
  assert.throws(() => parseReviewResolutions([{ ...resolutions[0]!, afterQuote: '这项实验测量晋升速度。' }, ...resolutions.slice(1)], bound, revision), {
    code: 'REVIEW_RESOLUTIONS_INVALID', message: /verbatim/u,
  });
  assert.throws(() => parseReviewResolutions(resolutions, bound, `${revision}\n${processNote}`), {
    code: 'REVIEW_RESOLUTIONS_INVALID', message: /For remove/u,
  });
  assert.throws(() => parseReviewResolutions(resolutions, bound, revision.replace(authorView, '')), {
    code: 'REVIEW_RESOLUTIONS_INVALID', message: /For retain/u,
  });
});

test('terminal audit needs exactly one grounded check and a reason for dismissing a finding', () => {
  for (const malformed of [
    checks.slice(1),
    [...checks, checks[0]],
    [{ ...checks[0]!, findingId: 'missing-review:1' }, ...checks.slice(1)],
    [{ ...checks[0]!, quote: '终稿里并不存在的句子。' }, ...checks.slice(1)],
    [...checks.slice(0, 3), { ...checks[3]!, reason: '  ' }],
  ]) {
    assert.throws(() => parseRevisionAudit({ checks: malformed, newFindings: [] }, bound, revision, evidenceIds), { code: 'REVISION_AUDIT_INVALID' });
  }
});

test('a required issue cannot be marked resolved with the unchanged original passage or an empty anchor', () => {
  const rebuttal = `有人把报道理解成“${oldAttribution}” 但实验只考察是否采信员工自报的工时。`;
  const withContext = `${revision}\n\n${rebuttal}`;
  for (const quote of [null, oldAttribution]) {
    assert.throws(() => parseRevisionAudit({ checks: [{ ...checks[0]!, quote }, ...checks.slice(1)], newFindings: [] }, bound, withContext, evidenceIds), {
      code: 'REVISION_AUDIT_INVALID', message: /larger verbatim context/u,
    });
  }
  const defended = [{ ...checks[0]!, quote: rebuttal, reason: '正文完整引用并纠正了该说法。' }, ...checks.slice(1)];
  assert.equal(parseRevisionAudit({ checks: defended, newFindings: [] }, bound, withContext, evidenceIds).requiresRevision, false);
  const suggestionRetained = [...defended.slice(0, 3), { ...checks[3]!, verdict: 'resolved' }];
  assert.equal(parseRevisionAudit({ checks: suggestionRetained, newFindings: [] }, bound, withContext, evidenceIds).requiresRevision, false);
});

test('unresolved required checks and new required findings trigger revision while suggestions do not', () => {
  const unresolved = [{ ...checks[0]!, verdict: 'unresolved', reason: '仍未交代主管所处的实验条件。' }, ...checks.slice(1)];
  assert.equal(parseRevisionAudit({ checks: unresolved, newFindings: [] }, bound, revision, evidenceIds).requiresRevision, true);
  const suggestOnly = [...checks.slice(0, 3), { ...checks[3]!, verdict: 'unresolved', reason: '仍有少量重复。' }];
  assert.equal(parseRevisionAudit({ checks: suggestOnly, newFindings: [] }, bound, revision, evidenceIds).requiresRevision, false);
  const newQuote = '所以主管对使用 AI 的人越来越失去信心。';
  const newFinding: ReviewFinding = { quote: newQuote, kind: 'inference', severity: 'required',
    issue: '结尾添加了未测量的时间变化。', repairTarget: '删去这句趋势判断。', evidenceIds: ['E001'] };
  const altered = `${revision}\n\n${newQuote}`;
  assert.equal(parseRevisionAudit({ checks, newFindings: [newFinding] }, bound, altered, evidenceIds).requiresRevision, true);
  assert.throws(() => parseRevisionAudit({ checks, newFindings: [newFinding] }, bound, revision, evidenceIds), { code: 'REVISION_AUDIT_INVALID' });
  assert.throws(() => parseRevisionAudit({ checks, newFindings: [{ ...newFinding, evidenceIds: ['E999'] }] }, bound, altered, evidenceIds), { code: 'REVISION_AUDIT_INVALID' });
});

test('revision returns verify existing and newly found issues against the bound central draft', () => {
  const unresolved = [{ ...checks[0]!, verdict: 'unresolved' }, ...checks.slice(1)];
  const newQuote = '这项实验还记录了参与者的晋升速度。';
  const newFinding: ReviewFinding = { ...findings[0]!, quote: newQuote };
  const centralDraft = `${revision}\n\n${newQuote}`;
  assert.equal(parseRevisionAudit({ checks, newFindings: [newFinding] }, bound, '需要修订', evidenceIds, centralDraft).requiresRevision, true);
  assert.equal(parseRevisionAudit({ checks: unresolved, newFindings: [] }, bound, '需要修订', evidenceIds, centralDraft).requiresRevision, true);
  assert.throws(() => parseRevisionAudit({ checks, newFindings: [newFinding] }, bound, centralDraft, evidenceIds, revision), {
    code: 'REVISION_AUDIT_INVALID', message: /contiguous passage/u,
  });
  const fabricated = [{ ...unresolved[0]!, quote: newQuote }, ...unresolved.slice(1)];
  assert.throws(() => parseRevisionAudit({ checks: fabricated, newFindings: [] }, bound, centralDraft, evidenceIds, revision), {
    code: 'REVISION_AUDIT_INVALID', message: /bound central revision/u,
  });
});

test('a passing audit must cite the delivered article even if a quote is valid in the central draft', () => {
  const submitted = revision.replace(newAttribution, '这项实验比较了不同的工时判断。');
  assert.throws(() => parseRevisionAudit({ checks, newFindings: [] }, bound, submitted, evidenceIds, revision), {
    code: 'REVISION_AUDIT_INVALID', message: /article being submitted/u,
  });
  assert.equal(parseRevisionAudit({ checks, newFindings: [] }, bound, revision, evidenceIds, submitted).requiresRevision, false);
});
