import assert from 'node:assert/strict';
import test from 'node:test';
import { applyParagraphEdits, articleParagraphs, paragraphEditsOutputSchema, paragraphRepairScope } from '../src/paragraph-revision.js';
import { parseRevisionAudit, JSON_SCHEMA, REVISION_AUDIT_JSON_SCHEMA } from '../src/review-closure.js';

const body = '# 标题\r\n\r\n  有效开场。\r\n\r\n必须本人在场。\r\n\r\n不必本人在场，伙计已经办好。\r\n\r\n保留的结尾。\r\n';
const issues = [{ quote: '必须本人在场。', paragraphIds: ['p3', 'p4'] }];
test('paragraph repair preserves all unaddressed bytes, whitespace, title and order', () => {
  const changed = applyParagraphEdits(body, 'v1', { baseBodyVersionId: 'v1', edits: [{ paragraphId: 'p3', replacement: '当事人交给伙计代办。' }] }, issues);
  assert.equal(changed.content, body.replace('必须本人在场。', '当事人交给伙计代办。'));
  assert.deepEqual(changed.changedParagraphIds, ['p3']);
  assert.deepEqual(changed.untouchedParagraphIds, ['p1', 'p2', 'p4', 'p5']);
  assert.deepEqual(paragraphRepairScope(body, [{ quote: '必须本人在场。\r\n\r\n不必本人在场，伙计已经办好。' }]).editableParagraphIds, ['p3', 'p4']);
  assert.equal(articleParagraphs(body).length, 5);
  assert.deepEqual(paragraphRepairScope(body, [{ quote: '必须本人在场。', paragraphIds: [] }]).editableParagraphIds, ['p3']);
});
test('rejects stale, duplicate, unapproved and title edits without partial application', () => {
  const patch = { baseBodyVersionId: 'v1', edits: [{ paragraphId: 'p3', replacement: '新句。' }] };
  assert.throws(() => applyParagraphEdits(body, 'v2', patch, issues));
  for (const paragraphId of ['p1', 'p2', 'p99']) assert.throws(() => applyParagraphEdits(body, 'v1', { ...patch, edits: [{ paragraphId, replacement: '新句。' }] }, issues));
  assert.throws(() => applyParagraphEdits(body, 'v1', { ...patch, edits: [...patch.edits, ...patch.edits] }, issues));
  assert.throws(() => applyParagraphEdits(body, 'v1', { ...patch, edits: [{ paragraphId: 'p3', replacement: '# 偷换标题' }] }, issues));
  assert.equal(applyParagraphEdits(body, 'v1', { ...patch, edits: [] }, issues).content, body);
});
test('legacy block IDs can bind a newly addressable list item only through its unique original quote', () => {
  const article = '# 标题\n\n## 核对\n1. 保留这句。\n   - 改正这里。\n2. 保留另一句。\n\n结尾保持原样。';
  const legacy = { bodyVersionId: 'v1', quote: '改正这里。', paragraphIds: ['p2'] };
  const scope = paragraphRepairScope(article, [legacy], 'v1');
  assert.deepEqual(scope.editableParagraphIds, ['p5']);
  assert.equal(scope.paragraphs.find(p => p.id === 'p3')?.text, '结尾保持原样。');
  const submit = (paragraphId: string) => applyParagraphEdits(article, 'v1', {
    baseBodyVersionId: 'v1', edits: [{ paragraphId, replacement: '核对归属。' }],
  }, [legacy]);
  assert.equal(submit('p5').content, article.replace('改正这里。', '核对归属。'));
  assert.throws(() => submit('p2'), { code: 'PARAGRAPH_EDITS_INVALID' });
  for (const quote of ['保留', '已经消失的旧句']) {
    assert.deepEqual(paragraphRepairScope(article, [{ ...legacy, quote }], 'v1').editableParagraphIds, []);
  }
});
test('rework after an approved revision locates an exact duplicate in the current body, ignoring old paragraph IDs', () => {
  const duplicate = '一个已经展开的案例段落。';
  const approved = ['# 标题', '已认可的开头。', duplicate, duplicate, '原样保留结尾。'].join('\n\n');
  const findings = [
    { bodyVersionId: 'draft', quote: '上一个版本的开头。', paragraphIds: ['p2'] },
    { bodyVersionId: 'draft', quote: '上一个版本的案例。' },
  ];
  const scope = paragraphRepairScope(approved, findings, 'approved');
  assert.deepEqual(scope.editableParagraphIds, ['p4']);
  assert.deepEqual(scope.duplicateParagraphIds, ['p4']);
  assert.deepEqual(paragraphEditsOutputSchema('approved', scope).properties.edits.items?.properties, {
    paragraphId: { type: 'string', enum: ['p4'] }, replacement: { type: 'string', const: '' },
  });
  const patch = { baseBodyVersionId: 'approved', edits: [{ paragraphId: 'p4', replacement: '' }] };
  const saved = applyParagraphEdits(approved, 'approved', patch, findings);
  assert.equal(saved.content, approved.replace(`\n\n${duplicate}\n\n原样保留结尾。`, '\n\n\n\n原样保留结尾。'));
  for (const paragraphId of ['p1', 'p2', 'p3', 'p5']) {
    assert.throws(() => applyParagraphEdits(approved, 'approved', { ...patch, edits: [{ paragraphId, replacement: '' }] }, findings));
  }
  assert.throws(() => applyParagraphEdits(approved, 'approved', { ...patch, edits: [{ paragraphId: 'p4', replacement: '改写案例。' }] }, findings));
  assert.deepEqual(paragraphRepairScope(approved, findings, 'draft').editableParagraphIds, ['p2']);
  assert.deepEqual(paragraphRepairScope(approved.replace(duplicate, '内容不同的段落。'), findings, 'approved').editableParagraphIds, []);
});
test('a grounded contradiction blocks delivery independently of an optimistic overall reading verdict', () => {
  const audit = parseRevisionAudit({ consistency: [{ claim: '必须本人在场。', against: '不必本人在场，伙计已经办好。',
    verdict: 'conflict', reason: '同一事项对在场要求的判断相反。', repairTarget: '根据实际代办经过修正总论。' }],
    checks: [], newFindings: [], reading: { verdict: 'delivered', takeaway: '读者知道有人代办。', quote: '有效开场。', reason: '开场清楚。', repairTarget: '无需修改。', queries: [], questions: [] },
  }, [], body, new Set(), body, true);
  assert.equal(audit.requiresRevision, true);
  assert.deepEqual(audit.newFindings[0]!.paragraphIds, ['p3', 'p4']);
  assert.equal(audit.newFindings[0]!.severity, 'required');
  assert.throws(() => parseRevisionAudit({ consistency: [{ claim: '不存在的句子', against: '有效开场。', verdict: 'conflict', reason: '错', repairTarget: '改' }], checks: [], newFindings: [] }, [], body, new Set()));
});

test('reviewer schemas leave paragraph anchors to the application', () => {
  assert.equal(JSON.stringify(JSON_SCHEMA).includes('paragraphIds'), false);
  assert.equal(JSON.stringify(REVISION_AUDIT_JSON_SCHEMA).includes('paragraphIds'), false);
  const audit = parseRevisionAudit({ checks: [], newFindings: [{ quote: '必须本人在场。', kind: 'inference', severity: 'required',
    issue: '与代办的实际经过冲突。', repairTarget: '依实际经过修正此段。', evidenceIds: [] }] }, [], body, new Set());
  assert.deepEqual(audit.newFindings[0]!.paragraphIds, ['p3']);
});
