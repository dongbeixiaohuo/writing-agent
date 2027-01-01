import assert from 'node:assert/strict';
import { ToolExecutionFault } from '../../runtime/tools/src/index.js';
import { it } from 'node:test';
import { Ajv } from 'ajv';
import { exampleDurations, manuscriptForNaming, publicationCandidateSubmissionSchema, publicationTitleSupport, publicationTitleReasoning, pendingPublicationTitleRepair, titleRepairContext, titleReplacementInstruction } from '../src/publication-choice.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openWorkspaceStorage } from '../../storage/src/index.js';
import { submitPublicationCandidates, savePublicationCandidates, choosePublicationCandidate, getPublicationCandidates, isPublicationSelectionCurrent,
  isPublicationSelectionWait, isUsablePublicationTitle, publicationSelectionIndex, publicationCopySelectionIndex, selectedPublicationContext } from '../src/publication-choice.js';

it('accepts unambiguous everyday title choices without turning objections or questions into consent', () => {
  const saved = { id: 'c', bodyVersionId: 'b', candidates: ['忙不是通行证', '功劳不能兑换特权', '把标准放回原位'].map(title => ({ title, opening: null, distributionCopy: null, rationale: '对比角度' })) };
  for (const message of ['就用第二个吧', '那就选第二个', '第二个就行', '用《功劳不能兑换特权》吧', '2', '第二个', '功劳不能兑换特权']) assert.equal(publicationSelectionIndex(message, saved), 2, message);
  for (const message of ['不要选第二个', '第二个更好吗？', '第二个不错，但还要修改', '就用第二个吧？', '引用原话：就用第二个吧', '选第二个，但把特权换掉', '继续', '选第六个']) assert.equal(publicationSelectionIndex(message, saved), null, message);
  for (const message of ['标题和配文都选第2个', '就用第 ２ 个标题和配文吧', '配文与标题一起用第二条']) assert.equal(publicationCopySelectionIndex(message, saved), 2, message);
  for (const message of ['选第2个标题', '标题和配文都选第2个？', '标题和配文都选第2个，配文先别用',
    '引用原话：标题和配文都选第2个', '标题和配文都选第6个']) assert.equal(publicationCopySelectionIndex(message, saved), null, message);
});

it('title preparation keeps limitations attached to complete claims from this project and body only', () => {
  const path = mkdtempSync(join(tmpdir(), 'wa-title-limits-'));
  const storage = openWorkspaceStorage({ workspacePath: path });
  const actor = { kind: 'user', id: 'test' } as const;
  try {
    storage.createProject({ projectId: 'p', operationId: 'p', name: '文章', mode: 'quick', actor });
    const save = (kind: 'body' | 'evidence', content: string) => {
      const project = storage.inspectProject('p')!;
      assert.ok(storage.commitArtifactVersion({ projectId: 'p', operationId: kind + '-' + project.revision,
        expectedProjectRevision: project.revision, kind, logicalKey: 'main',
        baseVersionId: kind === 'body' ? project.latestBodyVersionId : project.currentEvidenceVersionId, content, reason: 'test', actor }).ok);
    };
    save('body', '# 工作标题\n\n第一次尝试。');
    const id = storage.inspectProject('p')!.latestBodyVersionId!;
    const row = { evidence_id: 'E042', claim_text: '实验组第一次得分较高。', use_boundary: '没有用时比较。' };
    save('evidence', JSON.stringify({ claims: [
      { ...row, evidence_id: 'E001', use_boundary: '条件'.repeat(1000) },
      { ...row, evidence_id: 'E002', claim_type: 'illustrative' },
      { ...row, source_quote: '原始网页', source_url: 'https://example.org' },
    ], notes: '工作备注' }));
    assert.deepEqual(publicationTitleSupport(storage, 'p', id), { titleSources: [row] });
    const text = '她在4月和队友约好，6月3日一起参加第一场比赛。';
    const source = { ...row, claim_text: '两人约好参加比赛。', use_boundary: '只记录了计划。' };
    const imagined = '她或许还等着队友来接她。';
    save('body', '两人打算6月3日一起参加第一场比赛。\n\n' + imagined);
    const storyId = storage.inspectProject('p')!.latestBodyVersionId!;
    save('evidence', JSON.stringify({ claims: [{ ...source, claim_type: 'case_report', source_url: 'https://example.org/race',
      verification_status: 'search_excerpt', source_quote: text + '没有写入正文的其他细节。' }] }));
    const evidenceId = storage.inspectProject('p')!.currentEvidenceVersionId!;
    const selected = { inspectProject: storage.inspectProject.bind(storage), getArtifactVersion(versionId: string) {
      const value = storage.getArtifactVersion(versionId);
      return value && versionId === evidenceId ?
        { ...value, actor: { kind: 'agent' as const, id: 'writing-pack/researcher', runId: 'r' } } : value;
    } };
    const support = publicationTitleSupport(selected, 'p', storyId);
    assert.deepEqual(support, { titleSources: [source], voiceCues: [imagined],
      storyDetails: [{ evidence_id: 'E042', text }] });
    assert.deepEqual(publicationTitleReasoning(support, null), {});
    assert.deepEqual(publicationTitleReasoning(support, [{ index: 2 }]), { lightReasoning: true });
    assert.deepEqual(publicationTitleReasoning(publicationTitleSupport(storage, 'p', storyId), null), { lightReasoning: true });
    assert.deepEqual(publicationTitleSupport(storage, 'p', storyId), { titleSources: [source] });
    save('body', '# 工作标题\n\n第二稿。');
    assert.deepEqual(publicationTitleSupport(storage, 'p', id), {});
    save('evidence', '旧版纯文字台账');
    assert.deepEqual(publicationTitleSupport(storage, 'p', storage.inspectProject('p')!.latestBodyVersionId!), {});
  } finally { storage.close(); rmSync(path, { recursive: true, force: true }); }
});

it('keeps candidates separate, binds title choice to exact version, and leaves distribution copy optional', () => {
  const directory = mkdtempSync(join(tmpdir(), 'publication-choice-'));
  const storage = openWorkspaceStorage({ workspacePath: directory });
  const actor = { kind: 'user', id: 'test' } as const;
  try {
    storage.createProject({ projectId: 'p', operationId: 'p', name: '文章', mode: 'quick', actor });
    const body = storage.commitArtifactVersion({ projectId: 'p', operationId: 'body', expectedProjectRevision: storage.inspectProject('p')!.revision, kind: 'body', logicalKey: 'main', baseVersionId: null, content: '# 旧题\n\n正文不变。', reason: 'test', actor });
    assert.equal(body.ok, true);
    const bodyId = storage.inspectProject('p')!.latestBodyVersionId!;
    const candidate = savePublicationCandidates(storage, 'p', 'candidates', bodyId, [
      { title: '慢下来', opening: null, distributionCopy: '一次关于慢生活的观察。', rationale: '克制的观察' },
      { title: '窗边', opening: '可选开头，尚未替换正文。', distributionCopy: '从窗边重新观察日常。', rationale: '具体的意象' },
    ]);
    assert.equal(storage.inspectProject('p')!.currentTitleVersionId, null);
    assert.throws(() => choosePublicationCandidate(storage, 'p', 'invented', '请给我两个标题', candidate.id, 2), { code: 'USER_SELECTION_REQUIRED' });
    const userText = '标题和配文都选第2个';
    assert.throws(() => choosePublicationCandidate(storage, 'p', 'wrong-pair', userText, candidate.id, 1,
      { sourceQuote: userText, candidateVersionId: candidate.id, index: 1 }), { code: 'USER_SELECTION_REQUIRED' });
    const selected = choosePublicationCandidate(storage, 'p', 'selected', '我选第二个，正文别动', candidate.id, 2);
    assert.match(storage.getArtifactVersion(selected.titleVersionId)!.content, /最终标题：「窗边」/u);
    assert.doesNotMatch(storage.getArtifactVersion(selected.titleVersionId)!.content, /最终分发文案/u);
    assert.equal(selected.distributionCopy, null);
    assert.deepEqual(selectedPublicationContext(storage, 'p'), { titleVersionId: selected.titleVersionId,
      selectionStatus: 'confirmed', finalTitle: '窗边', distributionCopy: null, distributionCopyOptional: true,
      bodyHeadingIsWorkingTitle: true });
    assert.equal(storage.inspectProject('p')!.latestBodyVersionId, bodyId);
    assert.equal(isPublicationSelectionCurrent(storage, 'p'), true);
    assert.equal(getPublicationCandidates(storage, 'p')!.id, candidate.id);
    assert.throws(() => choosePublicationCandidate(storage, 'p', 'mismatch', '我选第一个', candidate.id, 2), { code: 'USER_SELECTION_REQUIRED' });
    storage.commitArtifactVersion({ projectId: 'p', operationId: 'changed', expectedProjectRevision: storage.inspectProject('p')!.revision, kind: 'body', logicalKey: 'main', baseVersionId: bodyId, content: '# 新稿\n\n正文已变。', reason: 'test', actor });
    assert.equal(isPublicationSelectionCurrent(storage, 'p'), true, 'editing body invalidates fact results, not the author\'s chosen title');
    const reselected = choosePublicationCandidate(storage, 'p', 'edited', '我选第二个', candidate.id, 2);
    assert.equal(reselected.bodyChangedSinceCandidates, true, 'body edits require fresh verification, not another selection');
    assert.notEqual(storage.getFactCheckStatus('p').status, 'passed');
    const newBodyId = storage.inspectProject('p')!.latestBodyVersionId!;
    savePublicationCandidates(storage, 'p', 'replacement', newBodyId, [{ title: '另一种安静', opening: null, distributionCopy: null, rationale: '新方案' }]);
    assert.throws(() => choosePublicationCandidate(storage, 'p', 'stale-batch', '我选第二个', candidate.id, 2), { code: 'PUBLICATION_CANDIDATES_STALE' }, 'a replaced candidate batch still cannot reuse an old ordinal');
    assert.throws(() => savePublicationCandidates(storage, 'p', 'ambiguous', storage.inspectProject('p')!.latestBodyVersionId!, [
      { title: '同名', opening: null, distributionCopy: 'A', rationale: 'A' },
      { title: '同名', opening: null, distributionCopy: 'B', rationale: 'B' },
    ]), { code: 'PUBLICATION_CANDIDATES_AMBIGUOUS' });
  } finally { storage.close(); rmSync(directory, { recursive: true, force: true }); }
});

it('recognizes publication-selection waits and rejects only structurally invalid or body-paragraph titles', () => {
  const body = 'This opening paragraph is prose in English. It contains a second complete sentence.\n\nThe article continues here.';
  assert.equal(isUsablePublicationTitle(body.split(/\r?\n/u)[0]!, body), false);
  assert.equal(isUsablePublicationTitle('A deliberately long but valid English publication title that should not be rejected by language-specific length guesses', body), true);
  assert.equal(isUsablePublicationTitle('A title\nwith a second line', body), false);
  assert.equal(isUsablePublicationTitle('Explicit heading', '# Explicit heading\n\nBody.'), true);
  assert.equal(isPublicationSelectionWait({ kind: 'publication_selection', reason: 'new structured wait' }), true);
  assert.equal(isPublicationSelectionWait({ reason: '正文已润色，正式核查前还需要确认发布标题。当前标题只是候选，不代表你已选择。' }), true);
  assert.equal(isPublicationSelectionWait({ reason: '普通写作问题' }), false);
});

it('refuses to persist an opening paragraph as a publication candidate', () => {
  const directory = mkdtempSync(join(tmpdir(), 'publication-choice-invalid-title-'));
  const storage = openWorkspaceStorage({ workspacePath: directory });
  const actor = { kind: 'user', id: 'test' } as const;
  try {
    storage.createProject({ projectId: 'p', operationId: 'p', name: '文章', mode: 'quick', actor });
    const opening = '正文首段没有标题。不能把这一整段文字直接显示成候选标题。';
    storage.commitArtifactVersion({ projectId: 'p', operationId: 'body', expectedProjectRevision: storage.inspectProject('p')!.revision,
      kind: 'body', logicalKey: 'main', baseVersionId: null, content: `${opening}\n\n第二段。`, reason: 'test', actor });
    assert.throws(() => savePublicationCandidates(storage, 'p', 'bad-candidate', storage.inspectProject('p')!.latestBodyVersionId!, [
      { title: opening, opening: null, distributionCopy: null, rationale: '错误回退' },
    ]), { code: 'PUBLICATION_CANDIDATES_INVALID' });
  } finally { storage.close(); rmSync(directory, { recursive: true, force: true }); }
});

it('does not lock or accept a legacy opening-paragraph candidate as a current publication selection', () => {
  const directory = mkdtempSync(join(tmpdir(), 'publication-choice-legacy-title-'));
  const storage = openWorkspaceStorage({ workspacePath: directory });
  const actor = { kind: 'user', id: 'test' } as const;
  try {
    storage.createProject({ projectId: 'p', operationId: 'p', name: '文章', mode: 'quick', actor });
    const opening = '这是没有标题的正文首段。它过去被错误地当成了标题候选。';
    storage.commitArtifactVersion({ projectId: 'p', operationId: 'body', expectedProjectRevision: storage.inspectProject('p')!.revision,
      kind: 'body', logicalKey: 'main', baseVersionId: null, content: `${opening}\n\n第二段。`, reason: 'test', actor });
    const bodyId = storage.inspectProject('p')!.latestBodyVersionId!;
    const rawCandidates = storage.commitArtifactVersion({ projectId: 'p', operationId: 'legacy-candidates', expectedProjectRevision: storage.inspectProject('p')!.revision,
      kind: 'report', logicalKey: 'author-publication-candidates', baseVersionId: null,
      content: JSON.stringify({ bodyVersionId: bodyId, candidates: [{ title: opening, opening: null, distributionCopy: null, rationale: '旧回退逻辑' }] }),
      reason: 'publication-candidates-not-selected', actor });
    assert.equal(rawCandidates.ok, true);
    assert.throws(() => choosePublicationCandidate(storage, 'p', 'choose-bad', '我选第一个', rawCandidates.ok ? rawCandidates.result.versionId : '', 1),
      { code: 'PUBLICATION_CANDIDATES_INVALID' });
    storage.commitArtifactVersion({ projectId: 'p', operationId: 'legacy-title', expectedProjectRevision: storage.inspectProject('p')!.revision,
      kind: 'title', logicalKey: 'main', baseVersionId: null,
      content: `- 选择状态：已锁定\n- 最终标题：「${opening}」\n- 选择来源：用户明确选择\n- 候选版本：legacy\n- 对应正文：${bodyId}\n- 分发文案范围：本次不包含分发文案\n`,
      reason: 'author-publication-selection', actor });
    assert.equal(isPublicationSelectionCurrent(storage, 'p'), false);
  } finally { storage.close(); rmSync(directory, { recursive: true, force: true }); }
});

it('accepts unused empty title lists at the transport boundary without accepting malformed elements', () => {
  const accepts = new Ajv().compile(publicationCandidateSubmissionSchema);
  const candidates = [{ title: '窗边的光', opening: null, distributionCopy: null, rationale: '文章里的场景。' }];
  const replacements = [{ index: 1, title: '把安静留在窗边' }];
  assert.ok(accepts({ candidates, replacements: [] }));
  assert.ok(accepts({ replacements, candidates: [] }));
  for (const invalid of [{ candidates, replacements: null },
    { candidates, replacements: [{ index: 0, title: '越界' }] }, { candidates: [{}], replacements }]) {
    assert.equal(accepts(invalid), false);
  }
});


it('ranks a reported contrast before a process question only on the first unnumbered submission', () => {
  const path = mkdtempSync(join(tmpdir(), 'title-contrast-'));
  const storage = openWorkspaceStorage({ workspacePath: path });
  const actor = { kind: 'user', id: 'test' } as const;
  try {
    storage.createProject({ projectId: 'p', operationId: 'p', name: '接驳车', mode: 'quick', actor });
    const first = '班车接送出了问题，管理该从哪一步入手';
    const second = '去程满座，返程空车：这趟班车怎么了';
    const options = [first, second, '一趟车跑了两个园区'].map(title => ({ title, rationale: title + '，文中说「先对照园区的下班时间」。', distributionCopy: title, opening: null }));
    const order = (id: string, content: string, instruction = '', repairing?: Set<number>) => {
      const p = storage.inspectProject('p')!;
      storage.commitArtifactVersion({ projectId: 'p', operationId: 'body-' + id, expectedProjectRevision: p.revision,
        kind: 'body', logicalKey: 'main', baseVersionId: p.latestBodyVersionId, reason: 'test', actor, content: content + '\n\n先对照园区的下班时间。' });
      const version = storage.inspectProject('p')!.latestBodyVersionId!;
      const batch = savePublicationCandidates(storage, 'p', id, version, options, 'r', instruction, [], repairing);
      assert.deepEqual(getPublicationCandidates(storage, 'p')?.candidates, batch.candidates);
      return batch.candidates;
    };
    const intro = '去程的班车挤满了人，返程却常常空着。';
    const detail = '\n\n去程满座、返程空车。两处园区下班时间不同。';
    assert.deepEqual(order('auto', intro + detail), [options[1], options[0], options[2]]);
    assert.deepEqual(order('repair', intro + detail, '', new Set([0])), options);
    assert.deepEqual(order('explicit', intro + detail, '首推保留' + first), options);
    assert.deepEqual(order('unknown', intro + '\n\n车队还没有统计去程与返程的乘客人数。'), options);
    assert.deepEqual(order('example', '一个园区有两条线。' + detail), options);
  } finally { storage.close(); rmSync(path, { recursive: true, force: true }); }
});

it('removes a template working H1 from naming input only, never the opening or subheadings', () => {
  const body = '不是下雨，是屋里漏水了。\r\n\r\n## 签字不等于交付\r\n\r\n他拿出钥匙。';
  assert.equal(manuscriptForNaming('# 到期不等于交付\r\n\r\n' + body), body);
  assert.equal(manuscriptForNaming(body), body);
  assert.equal(manuscriptForNaming('# 钥匙\n\n' + body), '# 钥匙\n\n' + body);
});

for (const toolName of ['submit_publication_candidates', 'propose_publication_choices']) {

  it('sends back only a title that mistakes responding for initiating contact: ' + toolName, () => {
    const path = mkdtempSync(join(tmpdir(), 'title-request-'));
    const storage = openWorkspaceStorage({ workspacePath: path });
    const actor = { kind: 'user', id: 'test' } as const;
    try {
      const run = { projectId: 'p', runId: 'r' };
      storage.createProject({ projectId: 'p', operationId: 'create', name: '维修', mode: 'quick', actor });
      storage.createSession({ projectId: 'p', sessionId: 's', purpose: 'test' });
      storage.startRun({ ...run, sessionId: 's', purpose: 'test', planVersion: 'test', operationId: 'start' });
      storage.commitArtifactVersion({ projectId: 'p', operationId: 'body', expectedProjectRevision: storage.inspectProject('p')!.revision,
        kind: 'body', logicalKey: 'main', baseVersionId: null, reason: 'test', actor,
        content: '楼下有个义务维修队。住户说，发条消息就有人上门。' });
      const scope = { ...run, toolName, bodyVersionId: storage.inspectProject('p')!.latestBodyVersionId! };
      const candidates = ['住户发条消息，维修队就上门', '住户怎么只收到维修队的消息']
        .map(title => ({ title, distributionCopy: null, rationale: '谁先联系', opening: null }));
      assert.throws(() => submitPublicationCandidates(storage, { ...scope, operationId: 'try' }, { candidates }), error => {
        assert.ok(error instanceof ToolExecutionFault);
        assert.equal(error.code, 'PUBLICATION_TITLE_OFF_TOPIC');
        assert.match(JSON.stringify(error.details), /住户怎么只收到维修队的消息/u);
        assert.doesNotMatch(JSON.stringify(error.details), /住户发条消息，维修队就上门/u);
        return true;
      });
    } finally { storage.close(); rmSync(path, { recursive: true, force: true }); }
  });

  it('keeps a named witness separate from the actions of neighbours: ' + toolName, () => {
    const path = mkdtempSync(join(tmpdir(), 'title-subject-'));
    const storage = openWorkspaceStorage({ workspacePath: path });
    const actor = { kind: 'user', id: 'test' } as const;
    try {
      const run = { projectId: 'p', runId: 'r' };
      storage.createProject({ projectId: 'p', operationId: 'create', name: '旧物', mode: 'quick', actor });
      storage.createSession({ projectId: 'p', sessionId: 's', purpose: 'test' });
      storage.startRun({ ...run, sessionId: 's', purpose: 'test', planVersion: 'test', operationId: 'start' });
      storage.commitArtifactVersion({ projectId: 'p', operationId: 'body', expectedProjectRevision: storage.inspectProject('p')!.revision,
        kind: 'body', logicalKey: 'main', baseVersionId: null, reason: 'test', actor,
        content: '记者采访的住户林青（化名）住在这里十年，没搬过家。她把钥匙借给了母亲。\n\n邻居却把房子卖了。' });
      const scope = { ...run, toolName, bodyVersionId: storage.inspectProject('p')!.latestBodyVersionId! };
      const candidates = ['林青住了十年，为什么仍把房子卖了', '林青为什么把钥匙借给了母亲', '邻居把房子卖了', '林青为什么卖了房子']
        .map(title => ({ title, distributionCopy: null, rationale: '谁选择离开', opening: null }));
      storage.recordRunEvent({ ...run, operationId: 'try', type: 'tool.requested', payload: { toolName, arguments: { candidates } } });
      assert.throws(() => submitPublicationCandidates(storage, { ...scope, operationId: 'try' }, { candidates }), error => {
        assert.ok(error instanceof ToolExecutionFault);
        assert.equal(error.code, 'PUBLICATION_TITLE_OFF_TOPIC');
        storage.recordRunEvent({ ...run, operationId: 'try', type: 'tool.failed', payload: { result: { ok: false,
          toolName, error: { code: error.code, details: error.details } } } });
        return true;
      });
      const repair = pendingPublicationTitleRepair(storage, scope)!;
      assert.deepEqual(repair.items, [1, 4].map(index => ({ index, unboundAction: candidates[index - 1]!.title })));
      assert.match(titleReplacementInstruction(repair), /同一人/u);
      const saved = submitPublicationCandidates(storage, { ...scope, operationId: 'fix' }, { replacements: [
        { index: 1, title: '林青住了十年还没搬家', rationale: '留下的人' },
        { index: 4, title: '谁把房子卖了', rationale: '房子的去向' },
      ] });
      assert.deepEqual(saved.candidates.slice(1, 3), candidates.slice(1, 3));
    } finally { storage.close(); rmSync(path, { recursive: true, force: true }); }
  });
  for (const verb of ['卖', '卖到了']) it('returns only a headline that converts a possible price into a sale: ' + toolName + ' / ' + verb, () => {
    const path = mkdtempSync(join(tmpdir(), 'title-estimate-'));
    const storage = openWorkspaceStorage({ workspacePath: path });
    const actor = { kind: 'user', id: 'test' } as const;
    try {
      const run = { projectId: 'p', runId: 'r' };
      storage.createProject({ projectId: 'p', operationId: 'create', name: '旧物', mode: 'quick', actor });
      storage.createSession({ projectId: 'p', sessionId: 's', purpose: 'test' });
      storage.startRun({ ...run, sessionId: 's', purpose: 'test', planVersion: 'test', operationId: 'start' });
      storage.commitArtifactVersion({ projectId: 'p', operationId: 'body', expectedProjectRevision: storage.inspectProject('p')!.revision,
        kind: 'body', logicalKey: 'main', baseVersionId: null, reason: 'test', actor,
        content: '师傅说一台旧机最多能按每斤4元回收，也就是1200元。这只是估价，未必成交。\n\n另一台估价900元。后来' + (verb === '卖' ? '卖了' : verb) + '900元。' });
      const scope = { ...run, toolName, bodyVersionId: storage.inspectProject('p')!.latestBodyVersionId! };
      const candidates = ['旧机' + verb + '1200元，谁在收', '旧机估价1200元', '一台旧机卖了900元', '旧机真能卖1200元吗？', '旧机能卖1200元，谁还拿去修？']
        .map(title => ({ title, distributionCopy: null, rationale: '回收的价差', opening: null }));
      storage.recordRunEvent({ ...run, operationId: 'try', type: 'tool.requested', payload: { toolName, arguments: { candidates } } });
      assert.throws(() => submitPublicationCandidates(storage, { ...scope, operationId: 'try' }, { candidates }), error => {
        assert.ok(error instanceof ToolExecutionFault);
        assert.equal(error.code, 'PUBLICATION_TITLE_OFF_TOPIC');
        storage.recordRunEvent({ ...run, operationId: 'try', type: 'tool.failed', payload: { result: { ok: false,
          toolName, error: { code: error.code, details: error.details } } } });
        return true;
      });
      const repair = pendingPublicationTitleRepair(storage, scope)!;
      assert.deepEqual(repair.items, [{ index: 1, estimatedAmount: '1200元' }, { index: 5, estimatedAmount: '1200元' }]);
      assert.match(titleReplacementInstruction(repair), /估价/u);
      const saved = submitPublicationCandidates(storage, { ...scope, operationId: 'fix' }, { replacements: [
        { index: 1, title: '谁愿来收这台旧机', rationale: '回到交易的双方' },
        { index: 5, title: '这台旧机最多能卖1200元，修还是换', rationale: '保留估算上限' },
      ] });
      assert.deepEqual(saved.candidates.slice(1, 4), candidates.slice(1, 4));
      assert.equal(saved.candidates[4]?.title, '这台旧机最多能卖1200元，修还是换');
    } finally { storage.close(); rmSync(path, { recursive: true, force: true }); }
  });

  it('replaces only a shifted decimal and preserves genuine comparisons and unit conversions: ' + toolName, () => {
    const path = mkdtempSync(join(tmpdir(), 'title-decimal-'));
    const storage = openWorkspaceStorage({ workspacePath: path });
    const actor = { kind: 'user', id: 'test' } as const;
    try {
      const run = { projectId: 'p', runId: 'r' };
      storage.createProject({ projectId: 'p', operationId: 'create', name: '阅读支出', mode: 'quick', actor });
      storage.createSession({ projectId: 'p', sessionId: 's', purpose: 'test' });
      storage.startRun({ ...run, sessionId: 's', purpose: 'test', planVersion: 'test', operationId: 'start' });
      storage.commitArtifactVersion({ projectId: 'p', operationId: 'body', expectedProjectRevision: storage.inspectProject('p')!.revision,
        kind: 'body', logicalKey: 'main', baseVersionId: null, reason: 'test', actor,
        content: '图书馆支出238万余元。借阅者从300人增加到3000人。' });
      const scope = { ...run, toolName, bodyVersionId: storage.inspectProject('p')!.latestBodyVersionId! };
      const candidates = [['图书馆的钱花在哪儿', '借书的人多了'], ['借书的人到了3000人', '当初只有300人'],
        ['23.8万元花到了哪里', '图书馆支出238万余元。'], ['2380000元的账单', '图书馆支出238万元。']]
        .map(([title, distributionCopy]) => ({ title: title!, distributionCopy: distributionCopy!, rationale: '追问支出', opening: null }));
      storage.recordRunEvent({ ...run, operationId: 'try', type: 'tool.requested', payload: { toolName, arguments: { candidates } } });
      assert.throws(() => submitPublicationCandidates(storage, { ...scope, operationId: 'try' }, { candidates }), error => {
        assert.ok(error instanceof ToolExecutionFault);
        assert.equal(error.code, 'PUBLICATION_TITLE_OFF_TOPIC');
        storage.recordRunEvent({ ...run, operationId: 'try', type: 'tool.failed', payload: { result: { ok: false,
          toolName, error: { code: error.code, details: error.details } } } });
        return true;
      });
      const repair = pendingPublicationTitleRepair(storage, scope)!;
      assert.deepEqual(repair.items, [{ index: 3, scaleMismatch: true }]);
      assert.match(titleReplacementInstruction(repair), /小数点/u);
      const saved = submitPublicationCandidates(storage, { ...scope, operationId: 'fix' }, { replacements: [
        { index: 3, title: '谁签了这份采购单', rationale: '追问采购流程' },
      ] });
      for (const i of [0, 1, 3]) assert.deepEqual(saved.candidates[i], candidates[i]);
    } finally { storage.close(); rmSync(path, { recursive: true, force: true }); }
  });

  it('keeps hypothetical times out of factual headlines and blurbs, replacing only affected options: ' + toolName, () => {
    const path = mkdtempSync(join(tmpdir(), 'title-example-'));
    const storage = openWorkspaceStorage({ workspacePath: path });
    const actor = { kind: 'user', id: 'test' } as const;
    try {
      const run = { projectId: 'p', runId: 'r' };
      storage.createProject({ projectId: 'p', operationId: 'create', name: '专栏', mode: 'quick', actor });
      storage.createSession({ projectId: 'p', sessionId: 's', purpose: 'test' });
      storage.startRun({ ...run, sessionId: 's', purpose: 'test', planVersion: 'test', operationId: 'start' });
      const content = '# 什么值得检查\n\n比如一名设计师，五分钟拿到第一版。她又打开了图纸，改了比例尺。尺寸没问题。\n\n据报道，测试用了两小时。\n\n> 比如一个人用了一整天。';
      storage.commitArtifactVersion({ projectId: 'p', operationId: 'body', expectedProjectRevision: storage.inspectProject('p')!.revision,
        kind: 'body', logicalKey: 'main', content, baseVersionId: null, reason: 'test', actor });
      const scope = { ...run, toolName, bodyVersionId: storage.inspectProject('p')!.latestBodyVersionId!, exampleDurations: exampleDurations(content) };
      assert.deepEqual(scope.exampleDurations, ['五分钟']);
      const candidates = ['她为什么又去看图纸', '5 分钟出了第一版，设计师在忙什么', '如果五分钟就能出图', '图纸有了，她还在等什么',
        '机器画得没问题，设计师为什么还在改', '尺寸没问题，图纸就能交了吗'].map((title, i) =>
        ({ title, opening: null, distributionCopy: i === 3 ? '五分钟拿到初版后，她打开图纸。' : null, rationale: '图纸交付' }));
      storage.recordRunEvent({ ...run, operationId: 'try', type: 'tool.requested', payload: { toolName, arguments: { candidates } } });
      assert.throws(() => submitPublicationCandidates(storage, { ...scope, operationId: 'try' }, { candidates }), (error: any) => {
        assert.equal(error.code, 'PUBLICATION_TITLE_OFF_TOPIC');
        storage.recordRunEvent({ ...run, operationId: 'try', type: 'tool.failed', payload: { result: { ok: false,
          toolName, error: { code: error.code, details: error.details } } } });
        return true;
      });
      const repair = pendingPublicationTitleRepair(storage, scope)!;
      assert.deepEqual(repair.items.map(x => x.index), [2, 4, 5]);
      assert.equal(repair.items[2]!.unsupportedOutcome, '机器画得没问题');
      assert.match(titleReplacementInstruction(repair), /假设场景/u);
      const saved = submitPublicationCandidates(storage, { ...scope, operationId: 'fix' }, { replacements: [
        { index: 2, title: '拿到第一版以后', rationale: '等待' }, { index: 4, title: '设计师舍不得交出去的活', rationale: '检查' },
        { index: 5, title: '机器画得没问题吗', rationale: '保留追问' },
      ] });
      assert.deepEqual([saved.candidates[0], saved.candidates[2]], [candidates[0], candidates[2]]);
      assert.equal(saved.candidates[3]!.distributionCopy, null);
      assert.deepEqual(saved.candidates[5], candidates[5]);
    } finally { storage.close(); rmSync(path, { recursive: true, force: true }); }
  });

  it('checks every practical title against an answer in the bound body and repairs only the missing one: ' + toolName, () => {
    const path = mkdtempSync(join(tmpdir(), 'title-answer-'));
    const storage = openWorkspaceStorage({ workspacePath: path });
    const actor = { kind: 'user', id: 'test' } as const;
    try {
      const run = { projectId: 'p', runId: 'r' };
      storage.createProject({ projectId: 'p', operationId: 'create', name: '栏目', mode: 'quick', actor });
      storage.createSession({ projectId: 'p', sessionId: 's', purpose: 'test' });
      storage.startRun({ ...run, sessionId: 's', purpose: 'test', planVersion: 'test', operationId: 'start' });
      const content = '# 剪辑师的第一年\n\n自动剪辑普及后，谁来带新人？\n\n## 学徒还该自己练什么\n\n师傅让学徒关掉预览，先听一遍人声，再标出该留的停顿。';
      storage.commitArtifactVersion({ projectId: 'p', operationId: 'body', expectedProjectRevision: storage.inspectProject('p')!.revision,
        kind: 'body', logicalKey: 'main', content, baseVersionId: null, reason: 'test', actor });
      const scope = { ...run, toolName, bodyVersionId: storage.inspectProject('p')!.latestBodyVersionId! };
      const choice = (title: string, rationale: string) => ({ title, rationale, opening: null, distributionCopy: null });
      const candidates = [
        choice('剪辑自动化，学徒还得练什么', '文中写了学徒要先「标出该留的停顿」。'),
        choice('自动剪辑应用普及后，为什么还要带新人', '问的是师傅的责任。'),
        choice('交出初剪，导演还该自己练什么', '用「自己练什么」带出谁该做决定。'),
        choice('剪辑师应该先学什么', '「重新安排镜头」才是作者的答案。'),
        choice('自动剪完，学徒还该改哪几遍', '正文提到「先听一遍人声」，所以可以问几遍。'),
      ];
      storage.recordRunEvent({ ...run, operationId: 'try', type: 'tool.requested', payload: { toolName, arguments: { candidates } } });
      assert.throws(() => submitPublicationCandidates(storage, { ...scope, operationId: 'try' }, { candidates }), (error: any) => {
        assert.equal(error.code, 'PUBLICATION_TITLE_OFF_TOPIC');
        assert.deepEqual(error.details.offTopic.map((p: { index: number }) => p.index), [3, 4, 5]);
        storage.recordRunEvent({ ...run, operationId: 'try', type: 'tool.failed', payload: { result: { ok: false,
          toolName, error: { code: error.code, details: error.details } } } });
        return true;
      });
      const repair = pendingPublicationTitleRepair(storage, scope)!;
      assert.match(titleReplacementInstruction(repair), /正文.*做法/u);
      assert.doesNotMatch(titleReplacementInstruction(repair), /首推/u);
      const lead = titleReplacementInstruction({ ...repair, items: [{ index: 1, unanswered: true }] });
      assert.match(lead, /首推.*retainedTitles.*主线.*具体/u);
      for (const prompt of [publicationCandidateSubmissionSchema.properties.candidates.description, lead]) {
        assert.match(prompt, /人物线.*背景问题往后排.*群体的变化不能推出其中某个人的决定/u);
        assert.match(prompt, /遮住导语读首屏.*贯穿首尾/u);
        assert.match(prompt, /具体公共事件.*认出此事.*换成另一件事.*口号.*范围.*频率/u);
        assert.match(prompt, /只看标题.*转述.*反常/u);
        assert.match(prompt, /场所、事物和动作.*题面.*机构名.*消息放导语/u);
        assert.match(prompt, /每条都.*先后顺序.*建议.*已经做成.*具体结果/u);
        assert.match(prompt, /原话里的动作、地点.*不.*题目前提/u);
        assert.match(prompt, /同一个人或事物.*原文.*特定个体/u);
      }
      assert.match(publicationCandidateSubmissionSchema.properties.candidates.description, /opening 只填在每个候选里/u);
      assert.match(lead, /缺少能兑现承诺的正文原句/u);
      for (const prompt of [lead, publicationCandidateSubmissionSchema.properties.candidates.items.properties.rationale.description,
        publicationCandidateSubmissionSchema.properties.replacements.items.properties.rationale.description]) {
        assert.match(prompt, /为什么能.*条件或过程/u);
      }
      assert.deepEqual(JSON.parse(lead.split('\n').at(-1)!).replacements.map((item: { index: number }) => item.index), [1]);
      const saved = submitPublicationCandidates(storage, { ...scope, operationId: 'fix' }, { replacements: [
        { index: 3, title: '师傅带徒弟，先关掉预览', rationale: '师傅留下练习机会。' },
        { index: 4, title: '学徒应该先学什么', rationale: '先“关掉预览”，练耳朵。' },
        { index: 5, title: '剪辑学徒要练哪几步', rationale: '文中让学徒「先听一遍人声」，再「标出该留的停顿」。' },
      ] });
      assert.deepEqual(saved.candidates.slice(0, 2), candidates.slice(0, 2));
      assert.equal(saved.candidates.length, 5);
      const observed = choice('学徒为什么还问师傅哪段该剪', '师傅没有直接交给工具。');
      assert.equal(savePublicationCandidates(storage, 'p', 'observed', scope.bodyVersionId,
        [observed], 'r').candidates[0]?.title, observed.title);
      assert.throws(() => savePublicationCandidates(storage, 'p', 'advice', scope.bodyVersionId,
        [choice('学徒还该问师傅哪些问题', '讲问问题。')], 'r'), { code: 'PUBLICATION_TITLE_OFF_TOPIC' });
      const title = candidates[2]!.title;
      assert.throws(() => savePublicationCandidates(storage, 'p', 'unanswered', scope.bodyVersionId,
        [choice('学徒该自己练什么', '开篇问了「谁来带新人」，所以标题成立。')], 'r'),
        { code: 'PUBLICATION_TITLE_OFF_TOPIC' });
      assert.throws(() => savePublicationCandidates(storage, 'p', 'method', scope.bodyVersionId,
        [choice('怎样避免剪完整条片子却没练出耳朵', '全文给学徒讲了办法。')], 'r'),
        { code: 'PUBLICATION_TITLE_OFF_TOPIC' });
      assert.doesNotThrow(() => savePublicationCandidates(storage, 'p', 'method-ok', scope.bodyVersionId,
        [choice('怎样避免剪完整条片子却没练出耳朵', '文中建议「先听一遍人声」。')], 'r'));
      assert.doesNotThrow(() => savePublicationCandidates(storage, 'p', 'author', scope.bodyVersionId, [candidates[2]!], 'r', '就用《' + title + '》'));
      const why = '关掉预览后，学徒为什么还能挑出停顿';
      for (const [index, reason] of ['正文提出谁该复核。', '读者会问「谁来带新人」。', '来自「关掉预览」。'].entries()) {
        assert.throws(() => savePublicationCandidates(storage, 'p', 'why-' + index, scope.bodyVersionId,
          [choice(why, reason)], 'r'), { code: 'PUBLICATION_TITLE_OFF_TOPIC' });
      }
      for (const [i, q] of ['为什么他还能继续剪片', '为何这项安排能奏效', '为什么学徒仍然能听出停顿'].entries()) {
        assert.throws(() => savePublicationCandidates(storage, 'p', 'why-subject-' + i, scope.bodyVersionId,
          [choice(q, '学徒有了新发现。')], 'r'), { code: 'PUBLICATION_TITLE_OFF_TOPIC' });
      }
      for (const [i, q] of ['为什么能见度下降', '为什么剪辑室能耗上升', '为什么预览功能消失了', '为什么剪片，谁能教我'].entries()) {
        assert.doesNotThrow(() => savePublicationCandidates(storage, 'p', 'not-cause-' + i, scope.bodyVersionId,
          [choice(q, '关注另一个问题。')], 'r'));
      }
      assert.doesNotThrow(() => savePublicationCandidates(storage, 'p', 'why-ok', scope.bodyVersionId,
        [choice(why, '他「先听一遍人声」，停顿听得出来。')], 'r'));
      assert.doesNotThrow(() => savePublicationCandidates(storage, 'p', 'why-prescribed', scope.bodyVersionId,
        [choice(why, '指定题目')], 'r', '就用《' + why + '》'));
      assert.doesNotThrow(() => savePublicationCandidates(storage, 'p', 'question', scope.bodyVersionId,
        [choice('剪辑应用为什么让带徒弟更难了', '解释一个变化。')], 'r'));
    } finally { storage.close(); rmSync(path, { recursive: true, force: true }); }
  });

  it('repairs a one-paragraph detour even at the end of the list, keeping the other choices and their order: ' + toolName, () => {
    const path = mkdtempSync(join(tmpdir(), 'title-focus-'));
    const storage = openWorkspaceStorage({ workspacePath: path });
    const actor = { kind: 'user', id: 'test' } as const;
    try {
      const run = { projectId: 'p', runId: 'r' };
      storage.createProject({ projectId: 'p', operationId: 'create', name: '栏目', mode: 'quick', actor });
      storage.createSession({ projectId: 'p', sessionId: 's', purpose: 'test' });
      storage.startRun({ ...run, sessionId: 's', purpose: 'test', planVersion: 'test', operationId: 'start' });
      const content = '# 夜班工人怎么回家\n\n末班车改点后，厂里的夜班工人第一次能坐车回家。\n\n## 错开的十分钟\n\n' +
        '以前，最晚的一班总在交班时开走。\n\n小店贴着“暂不接受代金券”，不少顾客绕路换零钱。\n\n' +
        '公交公司试着让末班车等十分钟。\n\n夜班工人走到站台，终于赶上了回家的车。';
      storage.commitArtifactVersion({ projectId: 'p', operationId: 'body', expectedProjectRevision: storage.inspectProject('p')!.revision,
        kind: 'body', logicalKey: 'main', content, baseVersionId: null, reason: 'test', actor });
      const bodyVersionId = storage.inspectProject('p')!.latestBodyVersionId!;
      const scope = { ...run, bodyVersionId, toolName };
      const candidates = ['末班车等了谁', '十分钟后的站台', '工厂门口的最后一班车', '终于赶得上的回家路', '小店暂不接受代金券，顾客该怎么办'].map(
        (title, i) => ({ title, rationale: '说明' + i, distributionCopy: '旧配文' + i, opening: null }));
      const submit = (operationId: string, payload: Parameters<typeof submitPublicationCandidates>[2]) =>
        submitPublicationCandidates(storage, { ...scope, operationId }, payload);
      storage.recordRunEvent({ ...run, operationId: 'initial', type: 'tool.requested', payload: { toolName, arguments: { candidates } } });
      assert.throws(() => submit('initial', { candidates }), (error: any) => {
        assert.equal(error.code, 'PUBLICATION_TITLE_OFF_TOPIC');
        assert.deepEqual(error.details.offTopic.map((item: { index: number }) => item.index), [5]);
        storage.recordRunEvent({ ...run, operationId: 'initial', type: 'tool.failed', payload: { result: { ok: false,
          toolName, error: { code: error.code, details: error.details } } } });
        return true;
      });
      assert.equal(getPublicationCandidates(storage, 'p'), null);
      const repair = pendingPublicationTitleRepair(storage, scope)!;
      assert.deepEqual(repair.items.map(item => item.index), [5]);
      assert.deepEqual(repair.retainedTitles, candidates.slice(0, 4).map(item => item.title));
      assert.ok(!titleReplacementInstruction(repair).includes(candidates[4]!.title));
      assert.match(titleReplacementInstruction(repair), /主线.*rationale.*distributionCopy/u);
      assert.throws(() => submit('bad', { replacements: [{ index: 1, title: '换掉首推' }] }), { code: 'PUBLICATION_TITLE_REPAIR_REQUIRED' });
      const edit = { index: 5, title: '等夜班工人的那盏车灯', rationale: '下班也能赶上末班车', distributionCopy: '公交改点后，工人走到了站台。' };
      const result = submit('repair', { replacements: [edit] });
      assert.deepEqual(result.candidates.slice(0, 4), candidates.slice(0, 4));
      assert.deepEqual(result.candidates[4], { title: edit.title, rationale: edit.rationale, distributionCopy: edit.distributionCopy, opening: null });
      assert.equal(publicationSelectionIndex('5', result), 5);
      assert.equal(storage.getArtifactVersion(bodyVersionId)?.content, content);
      assert.equal(storage.inspectProject('p')?.currentTitleVersionId, null);
    } finally { storage.close(); rmSync(path, { recursive: true, force: true }); }
  });
}

it('can fix a collision and a side detail together and keep the first correction on the next attempt', () => {
  const path = mkdtempSync(join(tmpdir(), 'title-resubmit-'));
  const storage = openWorkspaceStorage({ workspacePath: path });
  const actor = { kind: 'user', id: 'test' } as const;
  try {
    const run = { projectId: 'p', runId: 'r' };
    storage.createProject({ projectId: 'p', operationId: 'create', name: '栏目', mode: 'quick', actor });
    storage.createSession({ projectId: 'p', sessionId: 's', purpose: 'test' });
    storage.startRun({ ...run, sessionId: 's', purpose: 'test', planVersion: 'test', operationId: 'start' });
    const content = '# 夜班工人怎么回家\n\n夜班工人终于等到了回家的末班车。\n\n## 错开的十分钟\n\n' +
      '以前，最晚的一班总在交班时开走。\n\n路边的小店不想搬迁，门口不接受采访。\n\n' +
      '公交公司调整了发车时间。\n\n夜班工人走到站台，终于赶上了回家的车。';
    storage.commitArtifactVersion({ projectId: 'p', operationId: 'body', expectedProjectRevision: storage.inspectProject('p')!.revision,
      kind: 'body', logicalKey: 'main', content, baseVersionId: null, reason: 'test', actor });
    const bodyVersionId = storage.inspectProject('p')!.latestBodyVersionId!;
    const toolName = 'submit_publication_candidates';
    const scope = { ...run, bodyVersionId, toolName };
    const proposals = ['错开的十分钟', '不接受采访，店家在怕什么', '小店不想搬迁，夜班工人怎么回家'].map(
      (title, i) => ({ title, rationale: '说明' + i, distributionCopy: '配文' + i, opening: null }));
    const reject = (operationId: string, args: Parameters<typeof submitPublicationCandidates>[2]) => {
      storage.recordRunEvent({ ...run, operationId, type: 'tool.requested', payload: { toolName, arguments: args } });
      assert.throws(() => submitPublicationCandidates(storage, { ...scope, operationId }, args), (error: any) => {
        assert.equal(error.code, 'PUBLICATION_TITLE_OFF_TOPIC');
        storage.recordRunEvent({ ...run, operationId, type: 'tool.failed', payload: { result: { ok: false,
          toolName, error: { code: error.code, details: error.details } } } });
        return true;
      });
      return pendingPublicationTitleRepair(storage, scope)!;
    };
    const initial = reject('initial', { candidates: proposals });
    assert.deepEqual(initial.items, [{ index: 1, heading: '错开的十分钟' }, { index: 2, avoidDetail: '不接受采访' }]);
    assert.deepEqual(initial.retainedTitles, [proposals[2]!.title]);
    const corrected = '交班以后，还有车吗';
    const second = reject('second', { replacements: [
      { index: 1, title: corrected }, { index: 2, title: '他们为什么不接受采访', rationale: '仍然在说店家' },
    ] });
    assert.deepEqual(second.items.map(item => item.index), [2]);
    assert.deepEqual(second.retainedTitles, [corrected, proposals[2]!.title]);
    assert.equal(pendingPublicationTitleRepair(storage, { ...scope, bodyVersionId: 'other' }), null);
    const saved = submitPublicationCandidates(storage, { ...scope, operationId: 'last' }, {
      replacements: [{ index: 2, title: '把末班车留给刚下班的人', rationale: '发车时间影响夜班工人' }],
    });
    assert.deepEqual(saved.candidates[0], { ...proposals[0], title: corrected });
    assert.equal(saved.candidates[1]!.distributionCopy, null);
    assert.deepEqual(saved.candidates[2], proposals[2]);
    const requested = savePublicationCandidates(storage, 'p', 'user-angle', bodyVersionId, [proposals[1]!], 'r', '就从不接受采访这个角度起名');
    assert.equal(requested.candidates[0]!.title, proposals[1]!.title);
  } finally { storage.close(); rmSync(path, { recursive: true, force: true }); }
});

it('asks only the lead to identify the event when an update and a procedural question omit it', () => {
  const path = mkdtempSync(join(tmpdir(), 'publication-update-'));
  const storage = openWorkspaceStorage({ workspacePath: path });
  const actor = { kind: 'user', id: 'test' } as const;
  try {
    storage.createProject({ projectId: 'p', operationId: 'p', name: '文章', mode: 'quick', actor });
    const content = '# 校车提前发车\n\n校车提前开走，门口还有个孩子。\n\n司机核对名单，随车老师清点人数。';
    storage.commitArtifactVersion({ projectId: 'p', operationId: 'body', expectedProjectRevision: storage.inspectProject('p')!.revision,
      kind: 'body', logicalKey: 'main', baseVersionId: null, content, reason: 'test', actor });
    const bodyVersionId = storage.inspectProject('p')!.latestBodyVersionId!;
    const procedural = ['校方发布声明后，整改要看哪些环节', '校车提前开走，谁接最后一个孩子']
      .map(title => ({ title, rationale: '文中写了「司机核对名单」和「随车老师清点人数」', distributionCopy: null, opening: null }));
    for (const update of ['校方发布声明后，整改要看哪些环节', '通报运营公司之后，调查要查到哪个岗位',
      '教育局通报后，整改要看哪些环节', '教育局发布情况通报后，谁负责', '卫健委回应后，谁负责']) {
      assert.throws(() => savePublicationCandidates(storage, 'p', update, bodyVersionId,
        [{ ...procedural[0]!, title: update }, procedural[1]!]), error => {
        assert.ok(error instanceof ToolExecutionFault);
        assert.equal(error.code, 'PUBLICATION_TITLE_TEMPLATE');
        assert.deepEqual((error.details as { templates: { index: number }[] }).templates.map(item => item.index), [1]);
        return true;
      });
    }
    for (const headline of ['校方回应校车提前发车，谁负责', '校方回应后，谁接错过校车的孩子',
      '校车漏接学生后校方回应，谁负责', '校车提前开走，谁负责']) {
      assert.equal(savePublicationCandidates(storage, 'p', headline, bodyVersionId,
        [{ ...procedural[0]!, title: headline }]).candidates[0]?.title, headline);
    }
    assert.equal(savePublicationCandidates(storage, 'p', 'explicit-process', bodyVersionId, procedural, 'r',
      '指定保留「' + procedural[0]!.title + '」').candidates[0]?.title, procedural[0]!.title);
    assert.deepEqual(savePublicationCandidates(storage, 'p', 'second', bodyVersionId, [...procedural].reverse())
      .candidates.map(c => c.title), [...procedural].reverse().map(c => c.title));
    const process = { ...procedural[0]!, title: '校方回应后，乘车记录该怎样查', rationale: '从事件讲到查记录的重要性' };
    assert.throws(() => savePublicationCandidates(storage, 'p', 'unsupported-method', bodyVersionId,
      [process, procedural[1]!]), error => {
      assert.ok(error instanceof ToolExecutionFault);
      assert.equal(error.code, 'PUBLICATION_TITLE_OFF_TOPIC');
      assert.deepEqual((error.details as { offTopic: unknown[] }).offTopic, [{ index: 1, title: process.title, unanswered: true }]);
      return true;
    });
    assert.equal(savePublicationCandidates(storage, 'p', 'method', bodyVersionId,
      [{ ...process, rationale: '第一步是「司机核对名单」' }]).candidates[0]?.title, process.title);
    assert.equal(savePublicationCandidates(storage, 'p', 'author-title', bodyVersionId,
      [process], 'r', '就用「' + process.title + '」').candidates[0]?.title, process.title);
  } finally { storage.close(); rmSync(path, { recursive: true, force: true }); }
});

it('replaces a stock contrast in the lead slot only, on both first and conversational title requests', () => {
  const path = mkdtempSync(join(tmpdir(), 'publication-rhythm-'));
  const storage = openWorkspaceStorage({ workspacePath: path });
  const actor = { kind: 'user', id: 'test' } as const;
  try {
    storage.createProject({ projectId: 'p', operationId: 'p', name: '文章', mode: 'quick', actor });
    storage.createSession({ projectId: 'p', sessionId: 's', purpose: 'test' });
    const title = 'AI 拿走的，可能不是你的能力，而是练习它的机会';
    const content = '# AI 拿走的，可能不是你的能力，而是你练习它的机会\n\n独立判断靠练习。\n\n关掉 AI 时，你还会做吗？';
    storage.commitArtifactVersion({ projectId: 'p', operationId: 'body', expectedProjectRevision: storage.inspectProject('p')!.revision,
      kind: 'body', logicalKey: 'main', baseVersionId: null, content, reason: 'test', actor });
    const bodyVersionId = storage.inspectProject('p')!.latestBodyVersionId!;
    const bulletin = '图书馆开始夜间开放：该如何看待？';
    const alternatives = [bulletin, '夜读时段：谁替晚归的读者留灯？', '夜读卡能带几个孩子？', '读者多了，夜班怎么排？']
      .map(title => ({ title, rationale: '读者关心的事', distributionCopy: null, opening: null }));
    assert.throws(() => savePublicationCandidates(storage, 'p', 'notice', bodyVersionId, alternatives), error => {
      assert.ok(error instanceof ToolExecutionFault);
      assert.equal(error.code, 'PUBLICATION_TITLE_TEMPLATE');
      assert.deepEqual((error.details as { templates: { index: number }[] }).templates.map(t => t.index), [1]);
      return true;
    });
    assert.equal(savePublicationCandidates(storage, 'p', 'manual', bodyVersionId, [alternatives[0]!], undefined,
      '指定保留「' + bulletin + '」').candidates[0]?.title, bulletin);
    const candidates = [title, 'AI 会做，不等于你可以不练', '你交给 AI 的，是任务还是判断？', '工具撤走以后'].map((title, i) =>
      ({ title, rationale: '角度' + i, opening: null, distributionCopy: '配文' + i }));
    for (const toolName of ['submit_publication_candidates', 'propose_publication_choices']) {
      const base = { projectId: 'p', runId: toolName };
      const scope = { ...base, toolName, bodyVersionId, authorRequest: '重新来四个标题，不要用不是而是。' };
      const operationId = toolName + '-first';
      storage.startRun({ ...base, sessionId: 's', purpose: 'test', planVersion: 'test', operationId: toolName });
      storage.recordRunEvent({ ...base, operationId, type: 'tool.requested', payload: { toolName, arguments: { candidates } } });
      assert.throws(() => submitPublicationCandidates(storage, { ...scope, operationId }, { candidates }), (error: any) => {
        assert.equal(error.code, 'PUBLICATION_TITLE_TEMPLATE');
        storage.recordRunEvent({ ...base, operationId, type: 'tool.failed', payload: { result: { ok: false, toolName,
          error: { code: error.code, details: error.details } } } });
        return true;
      });
      const repair = pendingPublicationTitleRepair(storage, scope)!;
      assert.deepEqual(repair.items.map(item => item.index), [1]);
      assert.deepEqual(repair.retainedTitles, candidates.slice(1).map(c => c.title));
      assert.match(titleReplacementInstruction(repair), /对称/u);
      const replacement = { index: 1, title: '关掉 AI，你还会自己判断吗？', rationale: '直接追问', distributionCopy: '保留练习。' };
      const saved = submitPublicationCandidates(storage, { ...scope, operationId: toolName + '-fix' }, { replacements: [replacement] });
      assert.equal(saved.candidates[0]?.title, replacement.title);
      assert.equal(saved.candidates[0]?.distributionCopy, replacement.distributionCopy);
      assert.deepEqual(saved.candidates.slice(1), candidates.slice(1));
    }
    assert.equal(savePublicationCandidates(storage, 'p', 'prescribed', bodyVersionId, candidates, 'r', '首推标题请保留「' + title + '」').candidates[0]?.title, title);
  } finally { storage.close(); rmSync(path, { recursive: true, force: true }); }
});

it('repairs only the ordinal that collides with a body subheading, without changing confirmed titles', () => {
  const path = mkdtempSync(join(tmpdir(), 'publication-heading-collision-'));
  const storage = openWorkspaceStorage({ workspacePath: path });
  const actor = { kind: 'user', id: 'test' } as const;
  try {
    storage.createProject({ projectId: 'p', operationId: 'p', name: '文章', mode: 'quick', actor });
    storage.createSession({ projectId: 'p', sessionId: 's', purpose: 'test' });
    storage.startRun({ projectId: 'p', sessionId: 's', runId: 'r', purpose: 'test', planVersion: 'test', operationId: 'start' });
    const content = '# 工作标题\n\n## **围绕读者的困境**\n\n正文。';
    storage.commitArtifactVersion({ projectId: 'p', operationId: 'body', expectedProjectRevision: storage.inspectProject('p')!.revision, kind: 'body',
      logicalKey: 'main', baseVersionId: null, content, reason: 'test', actor });
    const bodyVersionId = storage.inspectProject('p')!.latestBodyVersionId!;
    const base = { projectId: 'p', runId: 'r' };
    const toolName = 'submit_publication_candidates';
    const submit = (operationId: string, args: Parameters<typeof submitPublicationCandidates>[2]) =>
      submitPublicationCandidates(storage, { ...base, operationId, bodyVersionId, toolName }, args);
    const candidates = ['工作标题', '围绕读者的困境？'].map((title, index) =>
      ({ title, opening: null, distributionCopy: '配文' + index, rationale: '候选' + index }));
    for (const empty of [{}, { candidates: [], replacements: [] }, { candidates, replacements: [{ index: 1, title: '意外的替换' }] }]) {
      assert.throws(() => submit('empty', empty), { code: 'PUBLICATION_TITLE_REPAIR_REQUIRED' });
    }
    const initial = { candidates, replacements: [] };
    storage.recordRunEvent({ ...base, operationId: 'initial', type: 'tool.requested', payload: { toolName, arguments: initial } });
    assert.throws(() => submit('initial', initial), (error: unknown) => {
      const failure = error as { code: string; details: Record<string, any> };
      assert.equal(failure.code, 'PUBLICATION_TITLE_HEADING_COLLISION');
      assert.deepEqual(failure.details.collisions.map((c: { index: number }) => c.index), [2]);
      storage.recordRunEvent({ ...base, operationId: 'initial', type: 'tool.failed', payload: { result: { ok: false, toolName,
        error: { code: failure.code, details: failure.details } } } });
      return true;
    });
    assert.equal(getPublicationCandidates(storage, 'p'), null);
    assert.throws(() => submit('empty-repair', { candidates: [], replacements: [] }), { code: 'PUBLICATION_TITLE_REPAIR_REQUIRED' });
    assert.throws(() => submit('rewrite', { candidates }), { code: 'PUBLICATION_TITLE_REPAIR_REQUIRED' });
    assert.throws(() => submit('wrong', { replacements: [{ index: 1, title: '不许改的第一条' }] }), { code: 'PUBLICATION_TITLE_REPAIR_REQUIRED' });
    assert.throws(() => submit('collision', { replacements: [{ index: 2, title: '围绕读者的困境' }] }), { code: 'PUBLICATION_TITLE_HEADING_COLLISION' });
    const corrected = submit('patch', { candidates: [{ ...candidates[0]!, title: '模型顺手重拟的第一条' }],
      replacements: [{ index: 2, title: '谁能把困境说清楚' }] });
    assert.deepEqual(corrected.candidates, [candidates[0], { ...candidates[1], title: '谁能把困境说清楚' }]);
    assert.equal(storage.getArtifactVersion(bodyVersionId)?.content, content);
    assert.equal(storage.inspectProject('p')?.currentTitleVersionId, null);
  } finally { storage.close(); rmSync(path, { recursive: true, force: true }); }
});

it('retains the valid slot when a repaired earlier title duplicates it', () => {
  const path = mkdtempSync(join(tmpdir(), 'title-resubmit-'));
  const storage = openWorkspaceStorage({ workspacePath: path });
  const actor = { kind: 'user', id: 'test' } as const;
  try {
    const run = { projectId: 'p', runId: 'r' };
    storage.createProject({ projectId: 'p', operationId: 'create', name: '栏目', mode: 'quick', actor });
    storage.createSession({ projectId: 'p', sessionId: 's', purpose: 'test' });
    storage.startRun({ ...run, sessionId: 's', purpose: 'test', planVersion: 'test', operationId: 'start' });
    const content = '# 夜班工人怎么回家\n\n夜班工人终于等到了回家的末班车。\n\n## 错开的十分钟\n\n' +
      '以前，最晚的一班总在交班时开走。\n\n路边的小店不想搬迁，门口不接受采访。\n\n' +
      '公交公司调整了发车时间。\n\n夜班工人走到站台，终于赶上了回家的车。';
    storage.commitArtifactVersion({ projectId: 'p', operationId: 'body', expectedProjectRevision: storage.inspectProject('p')!.revision,
      kind: 'body', logicalKey: 'main', content, baseVersionId: null, reason: 'test', actor });
    const bodyVersionId = storage.inspectProject('p')!.latestBodyVersionId!;
    const toolName = 'submit_publication_candidates';
    const scope = { ...run, bodyVersionId, toolName };
    const options = ['错开的十分钟', '夜班工人等来了末班车'].map(title =>
      ({ title, rationale: '夜班和末班车', distributionCopy: '发车时间决定了能不能赶上。', opening: null }));
    const reject = (operationId: string, args: Parameters<typeof submitPublicationCandidates>[2], code: string) => {
      storage.recordRunEvent({ ...run, operationId, type: 'tool.requested', payload: { toolName, arguments: args } });
      assert.throws(() => submitPublicationCandidates(storage, { ...scope, operationId }, args), (error: any) => {
        assert.equal(error.code, code);
        storage.recordRunEvent({ ...run, operationId, type: 'tool.failed', payload: { result: { ok: false,
          error: { code: error.code, details: error.details } } } });
        return true;
      });
    };
    reject('initial', { candidates: options }, 'PUBLICATION_TITLE_HEADING_COLLISION');
    reject('again', { replacements: [{ index: 1, title: options[1]!.title }] }, 'PUBLICATION_CANDIDATES_AMBIGUOUS');
    const repair = pendingPublicationTitleRepair(storage, scope)!;
    assert.deepEqual(repair.items, [{ index: 1, duplicateOf: 2, duplicateTitle: options[1]!.title }]);
    assert.deepEqual(repair.retainedTitles, [options[1]!.title]);
    assert.deepEqual(titleRepairContext(repair), {
      items: [{ index: 1, duplicateOf: 2 }], retainedCount: 1,
    });
    assert.match(titleReplacementInstruction(repair), /第1条要重写，第2条原样保留.*程序保管和查重/u);
    assert.ok(!JSON.stringify(titleRepairContext(repair)).includes(options[1]!.title));
    const saved = submitPublicationCandidates(storage, { ...scope, operationId: 'last' }, {
      replacements: [{ index: 1, title: '把末班车留给刚下班的人', rationale: '发车时间影响夜班工人' }],
    });
    assert.deepEqual(saved.candidates[1], options[1]);
  } finally { storage.close(); rmSync(path, { recursive: true, force: true }); }
});
