import { countFactFindings, factFindingClass } from '../../writing-core/src/fact-findings.js';

type UnknownRecord = Readonly<Record<string, unknown>>;

const MODEL_ONLY_SOURCE = 'model-knowledge:unverified';
const MAX_DISPLAYED_CLAIMS = 8;
const MAX_KEY_FACTS = 4;
const NEXT_ACTION = '**下一步：点击下方“查看当前稿件”，在稿件面板选择格式并点击“导出文章”，保存到本地；不会自动发布到外部平台。**\n\n配图是可选项，需要时直接说“给这篇文章配图建议”；想改文章可继续在对话中提出，修改后需要重新核查。';

function record(value: unknown): UnknownRecord | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as UnknownRecord
    : null;
}

function text(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.replace(/\s+/gu, ' ').trim();
  return normalized.length > 0 ? normalized : null;
}

function bounded(value: string, max = 280): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

function sourceLabel(claim: UnknownRecord): string {
  const sourceReference = text(claim.sourceReference);
  const evidenceId = text(claim.matchedEvidenceId);
  if (sourceReference === MODEL_ONLY_SOURCE) return '没有外部来源';
  if (
    sourceReference !== null &&
    !/^(?:material|artifact|version|project|writing-intake|conversation-user-operation):/iu.test(sourceReference) &&
    !/^(?:[A-Za-z]:\\|\\\\|\/(?:Users|home|private)\/)/u.test(sourceReference)
  ) {
    return bounded(sourceReference);
  }
  if (evidenceId !== null || sourceReference !== null) return '已提供材料';
  return '没有保存可展示的来源说明';
}

function statusLabel(claim: UnknownRecord): string {
  const status = text(claim.status);
  const supportScope = text(claim.supportScope);
  const modelOnly = verificationKind(claim) === 'model_review';
  if (status === 'SUPPORTED' && modelOnly) return '仅模型复核，未联网验证';
  if (factFindingClass(claim) === 'partial') return '部分核实';
  if (status === 'SUPPORTED' && factFindingClass(claim) === 'unverified') return '已做复核，缺少可核实依据';
  if (status === 'SUPPORTED' && supportScope === 'full') return hasExternalRecord(claim) ? '外部来源核对，模型判断一致' : '材料对照一致，未记录外部查证';
  if (status === 'SUPPORTED') return '部分内容有依据';
  if (status === 'UNSUPPORTED') return '缺少支持';
  if (status === 'CONTRADICTED') return '与证据矛盾';
  if (status === 'BROKEN_LINK') return '来源链接失效';
  if (status === 'NEEDS_USER_SOURCE') return '需要作者补充来源';
  return '状态未记录';
}

function hasExternalRecord(claim: UnknownRecord): boolean {
  return claim.verificationMethod === 'external_source' && Array.isArray(claim.verificationRecordIds) &&
    claim.verificationRecordIds.some(id => typeof id === 'string' && id.trim());
}

function verificationKind(claim: UnknownRecord): 'external_source' | 'material_comparison' | 'model_review' | 'unknown' {
  if (hasExternalRecord(claim)) return 'external_source';
  if (claim.verificationMethod === 'material_comparison') return 'material_comparison';
  if (claim.verificationMethod === 'model_review') return 'model_review';
  if (claim.sourceReference === MODEL_ONLY_SOURCE || /模型知识复核.*未联网验证/u.test(text(claim.evidenceSummary) ?? '')) return 'model_review';
  return 'unknown';
}

function isProblem(claim: UnknownRecord): boolean {
  return claim.risk === 'red';
}

/**
 * Builds author-facing copy exclusively from the persisted fact assessment.
 * The function is deliberately deterministic: refreshes reconstruct the same
 * completion message without another model call or a second source search.
 */
export function factCheckCompletionSummary(assessment: unknown): string {
  const assessmentRecord = record(assessment);
  const payload = record(assessmentRecord?.payload);
  const claims = Array.isArray(payload?.claims)
    ? payload.claims.map(record).filter((claim): claim is UnknownRecord => claim !== null)
    : null;

  if (assessmentRecord === null || payload === null || claims === null) {
    return [
      '这版文章此前已完成事实核查，可以导出。',
      '',
      '旧记录没有保存可展示的逐条核查说明，因此这里不能还原核查了哪些信息或使用了哪些来源。需要确认细节时，请对这版文章重新核查。',
      '',
      '限制：当时的核查结果通过不代表事实绝对正确。',
      '', NEXT_ACTION,
    ].join('\n');
  }

  const coverage = record(payload.coverage);
  const problems = claims.filter(isProblem);
  const blocked = assessmentRecord.status === 'blocked' || problems.length > 0;
  const counts = countFactFindings(claims);
  const unverified = counts.unverified + counts.partial;
  const coverageLabels = [
    coverage?.body === true ? '文章正文' : null,
    coverage?.title === true ? '标题' : null,
    coverage?.distributionCopy === true ? '发布配文' : null,
  ].filter((label): label is string => label !== null);
  const lines = [
    blocked ? '事实核查已完成，仍有问题需要处理，暂不能正式导出。' : '这版文章已完成事实核查，可以导出。',
    `核查范围：${coverageLabels.length === 3 ? `${coverageLabels[0]}、${coverageLabels[1]}和${coverageLabels[2]}` : coverageLabels.length > 0 ? coverageLabels.join('、') : '旧记录没有保存具体范围'}`,
  ];
  if (claims.some(claim => claim.risk === 'green' || claim.risk === 'yellow')) {
    lines.push('中低风险记录不阻断交付，不要求逐条补出处；详细记录仅供参考。');
  }
  if (blocked && problems.length === 0) {
    lines.push('这份旧报告按此前的严格规则阻断了交付。请点击“重新核查当前稿件”，按轻量规则生成新报告；无需逐条处理旧报告的中低风险提示。');
  }
  const declinedSearch = Array.isArray(payload.searchLimitations) && payload.searchLimitations.length > 0;
  if (declinedSearch) lines.push('搜索说明：你选择了不再搜索，已使用现有结果完成复核；联网核查范围如下，未核实不能写成已证实。');

  if (claims.length === 0) {
    const reason = text(payload.noFactualClaimsReason);
    lines.push(
      '核查结果：未发现需要进一步查证的易错或可疑事实。',
      `判断依据：${reason === null ? '旧记录没有保存具体原因。' : bounded(reason, 500)}`,
      '方式与限制：这是对这版文章没有识别出待查证信息的判断，不代表已对未列出的信息做外部验证，也不代表事实绝对正确。',
      NEXT_ACTION,
    );
    return lines.join('\n\n');
  }

  lines.push(`核查结果：列出 ${claims.length} 条待核信息，已核实 ${counts.verified} 条，部分核实 ${counts.partial} 条，未核实 ${counts.unverified} 条，与证据有出入 ${counts.contradicted} 条。${unverified > 0 ? `共有 ${unverified} 条尚未完全核实。` : ''}${problems.length > 0 ? `其中 ${problems.length} 条阻断导出。` : ''}`);
  const followUps = claims.flatMap(claim => {
    const prior = record(claim.priorBlocker);
    if (!prior) return [];
    const evidence = record(prior.evidence);
    const quote = text(evidence?.quote);
    const source = text(evidence?.sourceReference) ?? text(evidence?.ledgerId);
    return [`- **${prior.status === 'resolved_by_evidence' ? '新依据化解' : '仍未解决'}** · ${bounded(text(claim.articleQuote) ?? text(claim.claimText) ?? '', 360)}`,
      `  - ${bounded(text(prior.reason) ?? '', 500)}`,
      ...(quote ? [`  - 新依据：${bounded(quote, 400)}${source ? `（${bounded(source)}）` : ''}`] : [])].join('\n');
  });
  if (followUps.length) lines.push('此前阻断项复核：\n\n' + followUps.join('\n'));
  const keyFacts = claims.filter(claim => !isProblem(claim) && (claim.checkReason === 'key_fact' || claim.checkReason === 'suspected_error'));
  if (keyFacts.length) {
    lines.push('重点条目：\n\n' + keyFacts.slice(0, MAX_KEY_FACTS).map(claim =>
      `- ${bounded(text(claim.articleQuote) ?? text(claim.claimText) ?? '未保存主张原文', 160)} — ${statusLabel(claim)}`
    ).join('\n'));
  }
  for (const [index, claim] of problems.slice(0, MAX_DISPLAYED_CLAIMS).entries()) {
    const claimText = text(claim.claimText) ?? '未保存待核断言';
    const articleQuote = text(claim.articleQuote);
    const location = text(claim.location);
    const evidenceSummary = text(claim.evidenceSummary) ?? '未保存证据摘要。';
    lines.push([
      `**${index + 1}. ${bounded(articleQuote ?? claimText, 360)}${location === null ? '' : `（${bounded(location, 120)}）`}**`,
      '',
      ...(articleQuote && articleQuote !== claimText ? [`- 待核断言：${bounded(claimText, 360)}`] : []),
      `- 结论：${statusLabel(claim)}`,
      `- 依据：${bounded(evidenceSummary, 500)}`,
      `- 来源：${sourceLabel(claim)}`,
      `- 建议处理：${bounded(text(claim.recommendedAction) ?? '请补充可靠来源或说明如何纠正这一事实。', 400)}`,
    ].join('\n'));
  }
  if (problems.length > MAX_DISPLAYED_CLAIMS) {
    lines.push(`还有 ${problems.length - MAX_DISPLAYED_CLAIMS} 条问题，请在“事实核查”详情中查看并处理。`);
  }
  lines.push('完整条目、依据与来源保留在“事实核查”详情中；普通背景与正常转述不在主对话逐条展开。');

  const modelOnlyCount = claims.filter(claim => verificationKind(claim) === 'model_review').length;
  const externalCount = claims.filter(claim => verificationKind(claim) === 'external_source').length;
  const materialCount = claims.filter(claim => verificationKind(claim) === 'material_comparison').length;
  const unknownCount = claims.length - externalCount - materialCount - modelOnlyCount;
  if (declinedSearch) lines.push(externalCount === 0
    ? '联网限制：本次所列条目未经过联网核查，仅作材料对照或模型复核；仍可能遗漏事实错误。'
    : `联网限制：${externalCount} 条已有外部来源核对记录；其余 ${claims.length - externalCount} 条未经过联网核查。已有成功结果保留，不把整篇文章声称为全部联网验证。`);
  lines.push(`核查方式：外部来源核对 ${externalCount} 条，材料对照 ${materialCount} 条，模型复核 ${modelOnlyCount} 条${unknownCount > 0 ? `，另 ${unknownCount} 条未记录核查方式` : ''}。以上一致性结论由核查模型判断，不是程序认证；来源网址本身不代表已联网查证。`);
  if (modelOnlyCount === claims.length) {
    lines.push('方式与限制：本次仅模型复核，未联网验证；模型知识不是外部证据。这次核查通过不代表事实绝对正确。');
  } else if (modelOnlyCount > 0) {
    lines.push(`方式与限制：其中 ${modelOnlyCount} 条仅由模型复核、未联网验证，不构成外部证据；这次核查通过不代表事实绝对正确。`);
  } else {
    lines.push('方式与限制：以上结论依据已保存的材料或来源；这次核查通过不代表事实绝对正确，时效性信息仍应在发布前复验。');
  }
  return [...lines, blocked
    ? problems.length === 0 ? '**下一步：点击“查看当前稿件”，在“核查与来源”选择“重新核查当前稿件”；按轻量规则重新生成报告，无需逐条补证。**'
      : '**下一步：请针对上面的重要事实问题提出修改或补充必要信息；处理后重新核查。当前稿件仍保留，不需要重新填写全部材料。**'
    : NEXT_ACTION].join('\n\n');
}
