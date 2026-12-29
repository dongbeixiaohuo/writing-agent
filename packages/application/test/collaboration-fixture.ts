import type { ModelRequest, ProviderStreamEvent } from "../../runtime/llm/src/index.js";
import { SIMULATED_READERS } from '../src/reader-simulation.js';
import { isPublicStageOutput } from '../../writing-core/src/public-stage-output.js';
import { expandResearchEvidence } from '../src/research-evidence.js';
import type { BoundReviewFinding } from '../src/review-closure.js';

export function editorialPlanFixture(evidenceIds: readonly string[], omittedIds: readonly string[] = []) {
  const selected = evidenceIds.filter(id => !omittedIds.includes(id));
  return {
    angles: [
      { id: 'A1', readerProblem: '读者难以找到文本中最直接的观察。', readerGain: '能复述作者最值得留下的观察。', angle: '从现有材料中提炼一条具体观察。', supportingEvidenceIds: selected.slice(0, 12) },
      { id: 'A2', readerProblem: '读者难以判断例子能否推广。', readerGain: '分清个别感受与可推广的结论。', angle: '讨论原材料可以支持的适用边界。', supportingEvidenceIds: [] },
    ],
    selectedAngleId: 'A1', selectionReason: '第一种切口紧扣原材料和当前读者。',
    materialDecisions: evidenceIds.map(evidenceId => ({ evidenceId, decision: omittedIds.includes(evidenceId) ? 'omit' : 'use', reason: '测试夹具的选材决定。' })),
    gaps: selected.length === 0 ? ['只写作者提供的感受，不补造外部事实。'] : [],
  };
}

function plannedResearchContent(content: unknown) {
  try {
    const ledger = typeof content === 'string' ? JSON.parse(content) : content;
    if (!ledger || !Array.isArray(ledger.claims) || 'editorialPlan' in ledger) return content;
    const expanded = expandResearchEvidence(ledger) as { claims: { evidence_id: string }[] };
    const planned = { ...ledger, editorialPlan: editorialPlanFixture(expanded.claims.map(claim => claim.evidence_id)) };
    return typeof content === 'string' ? JSON.stringify(planned) : planned;
  } catch {
    // Let deliberately malformed fixture responses reach the real validator.
    return content;
  }
}

export function revisionComparisonFixture(state: CollaborationFixtureState, finalContent: string, chooseOriginal = false) {
  const comparison = state.revisionComparison!;
  const original = state.artifacts?.find(a => a.id === comparison.originalVersionId)?.content;
  const revised = state.artifacts?.find(a => a.id === comparison.revisedVersionId)?.content;
  if (typeof original !== 'string' || typeof revised !== 'string') throw new Error('Missing bound articles in fixture request');
  const selected = chooseOriginal ? original : revised;
  const selectedVersionId = chooseOriginal ? comparison.originalVersionId : comparison.revisedVersionId;
  const retained = selected.split(/\r?\n/u).find(line => line.trim() && line.length <= 500 && finalContent.includes(line));
  const before = original.replaceAll('\r\n', '\n').trim();
  const after = revised.replaceAll('\r\n', '\n').trim();
  const entries = before === after ? [] : [comparisonExcerpt(original, revised)];
  return {
    selectedVersionId,
    reason: chooseOriginal ? '保留初稿中已经清楚的表达。' : '保留修订稿及其当前阅读顺序。',
    gains: chooseOriginal ? [] : entries,
    losses: chooseOriginal ? entries : [],
    retainedQuotes: retained ? [retained] : [],
  };
}

function comparisonExcerpt(original: string, revised: string) {
  let prefix = 0;
  while (prefix < original.length && prefix < revised.length && original[prefix] === revised[prefix]) prefix++;
  const start = Math.max(0, prefix - 100);
  const before = original.slice(start, prefix + 200);
  const after = revised.slice(start, prefix + 200);
  return { before, after, why: '测试夹具记录两个输入版本实际发生的变化。' };
}

/** Workflow mocks don't perform semantic extraction. The extraction contract
 * itself is covered by fact-context and the claim-first integration test. */
export function factPreparationFixtureEvents(request: ModelRequest): ProviderStreamEvent[] | null {
  const phase = collaborationState(request)?.factPhase;
  if (!phase || request.tools?.length) return null;
  const response = phase === 'extract' ? { claims: [], noFactualClaimsReason: '此工作流测试只写作者感受。' } : { judgments: [] };
  return [{ type:'text_delta', delta:JSON.stringify(response) }, { type:'completed', finishReason:'stop' }];
}

/** Adapt synthetic responses to the actual policy of the current request. */
export function publicStageFixtureEvents(request: ModelRequest, name: string, args: any): ProviderStreamEvent[] | null {
  const reader = readerSimulationFixtureEvents(request);
  if (reader) return reader;
  const state = collaborationState(request);
  if (name === 'director_decide' && args.action === 'finish' && state?.actor === 'director'
      && state.nextStage === null && request.parameters.toolChoice === 'none') {
    return [{ type: 'text_delta', delta: args.reason }, { type: 'completed', finishReason: 'stop' }];
  }
  if (name === 'submit_writing_stage' && state && state.stage === args.stage) {
    const structured = structuredStageFixtureArgs(state, args);
    if (structured && !request.tools?.some(t => t.name === name)) {
      const { stage: _stage, ...output } = structured as Record<string, unknown>;
      return [{ type: 'text_delta', delta: JSON.stringify(output) }, { type: 'completed', finishReason: 'stop' }];
    }
    if (structured) return [{ type: 'tool_call_delta', index: 0, id: `stage-${request.requestId}`, name,
      argumentsDelta: JSON.stringify(structured) }, { type: 'completed', finishReason: 'tool_calls' }];
  }
  return name === 'submit_writing_stage' && isPublicStageOutput(state?.stage) && state.stage === args.stage
    && !request.tools?.some(t => t.name === name)
    ? [{ type: 'text_delta', delta: args.content }, { type: 'completed', finishReason: 'stop' }] : null;
}

function structuredStageFixtureArgs(state: CollaborationFixtureState, args: Record<string, unknown>) {
  if (state.stage === 'outline' && state.prewritingRequired) return { ...args, prewriting: args.prewriting ?? {
    decision: 'ready', promise: '按作者已给出的材料表达观察。', readerPayoff: '理解作者的观察。',
    premises: [{ claim: '作者表达自己的感受。', basis: 'author', evidenceIds: [], explanation: '测试中的作者已提供感受。' }],
    sections: [{ heading: String(args.content).split('\n').find(line => line.trim())!, readerGain: '展开作者的观察。', evidenceIds: [] }],
    reason: '此夹具仅测试流程，语义由真实模型对照另验。', queries: [], questions: [],
    readerValue: { status: 'substantive', question: '作者看到了什么？', discovery: '作者表达了具体感受。',
      development: '作者从自己的生活经验出发，说明这个选择为什么让自己感到安静。', evidenceIds: [] },
  } };
  if (state.stage === 'research' && state.editorialPlanRequired) return { ...args, content: plannedResearchContent(args.content) };
  if (state.stage === 'review_publish' && state.baseBodyVersionId) {
    if (state.reviewOutputSchema && !state.reviewOutputSchema.required.includes('lintEdits')) {
      return { ...args, findings: args.findings ?? [] };
    }
    return { ...args, findings: args.findings ?? [], lintEdits: args.lintEdits ?? { baseBodyVersionId: state.baseBodyVersionId, edits: [] } };
  }
  if (state.stage === 'language_review' && state.baseBodyVersionId) {
    const sentences = (value: string) => value.split(/\n\n|(?<=[。！？])(?=[^\n])/u);
    const before = sentences(state.body ?? '');
    const after = typeof args.content === 'string' ? sentences(args.content) : [];
    const edits = before.length === after.length ? before.flatMap((quote, index) =>
      quote !== after[index] && !quote.startsWith('#') ? [{
        kind: 'wording', quote, replacement: after[index], reason: '按夹具保存可定位的措辞变化。',
      }] : []) : [];
    return { stage: state.stage, lintEdits: args.lintEdits ?? { baseBodyVersionId: state.baseBodyVersionId, edits } };
  }
  if ((state.stage === 'review_editor' || state.stage === 'review_publish') && state.reviewFindingsRequired) {
    const body = state.artifacts?.find(a => a.kind === 'body')?.content;
    return { ...args, findings: args.findings === undefined ? [] : args.findings,
      ...(state.stage === 'review_editor' && state.readerValueRequired && args.reading === undefined
        ? { reading: readingFixture(String(body)) } : {}) };
  }
  if (state.stage === 'central_revision' && state.reviewClosure) {
    if (args.resolutions === undefined && state.reviewClosure.findings.length > 0) {
      throw new Error('Fixture with findings must explicitly supply revision resolutions');
    }
    return { ...args, resolutions: args.resolutions === undefined ? [] : args.resolutions };
  }
  if (state.stage === 'language_review' && (state.revisionComparison || state.reviewClosure)) {
    if (args.audit === undefined && state.reviewClosure?.findings.length) {
      throw new Error('Fixture with findings must explicitly supply a terminal audit');
    }
    const audit = args.audit as Record<string, unknown> | undefined;
    return { ...args,
      ...(state.revisionComparison && args.comparison === undefined ? { comparison: revisionComparisonFixture(state, args.content as string) } : {}),
      ...(state.reviewClosure ? { audit: { ...(audit ?? { checks: [], newFindings: [] }),
        ...(state.readerValueRequired && audit?.reading === undefined ? { reading: readingFixture(args.content as string) } : {}) } } : {}),
    };
  }
  return null;
}

export function readingFixture(content: string) {
  return { verdict: 'delivered', takeaway: '理解作者的选择及其理由。',
    quote: content.trim().slice(0, 200), reason: '测试夹具只验证判断的传递，不评价真实阅读质量。',
    repairTarget: '保留现有表达。', queries: [], questions: [] };
}

export interface CollaborationFixtureState {
  factPhase?: 'extract' | 'verify';
  researchPhase?: 'plan' | 'select';
  task?: string;
  passages?: { id: string; kind: string; title: string; text: string }[];
  actor: string; stage: string | null; nextStage: string | null; ready: boolean; finished: boolean;
  inputVersionIds: string[]; completedStages: string[];
  unreadArtifactVersionIds: string[];
  materials: { materialId: string }[];
  artifacts?: { id: string; kind: string; content: unknown }[];
  editorialPlanRequired?: boolean;
  prewritingRequired?: boolean;
  readerValueRequired?: boolean;
  factCheck?: { status: string };
  reviewFindingsRequired?: boolean;
  reviewOutputSchema?: { required: string[] };
  baseBodyVersionId?: string;
  body?: string;
  reviewClosure?: { findings: BoundReviewFinding[]; reviewVersionIds: string[]; reportVersionIds: string[]; evidenceIds: string[] };
  revisionReviews?: { stage: string; versionId: string; bodyVersionId: string; content: string }[];
  revisionReturn?: { reportId: string; bodyVersionId: string };
  revisionComparison?: { originalVersionId: string; revisedVersionId: string; allowedSelectionIds: string[] };
}
export function collaborationState(request: ModelRequest): CollaborationFixtureState | null {
  if (readerSimulationFixtureIdentity(request)) {
    return { actor:'review_reader', stage:'review_reader', nextStage:'central_revision', ready:true, finished:false,
      inputVersionIds:[], completedStages:[], unreadArtifactVersionIds:[], materials:[] };
  }
  const message = request.messages.find((item) => item.role === "user")?.content ?? "";
  if (message.startsWith('{"factPhase":')) {
    const state = JSON.parse(message);
    return { ...state, actor: state.factPhase==='extract'?'fact_extract':'fact_check', stage:'fact_check', nextStage:'fact_check',
      ready:true, finished:false, inputVersionIds:[state.bodyVersionId,state.evidenceVersionId], completedStages:[], unreadArtifactVersionIds:[], materials:[] };
  }
  const raw = message.split("\nCOLLABORATION_STATE=")[1];
  return raw === undefined ? null : { completedStages: [], unreadArtifactVersionIds: [], materials: [], ...JSON.parse(raw) } as CollaborationFixtureState;
}
/** Fixed ordinary reactions, not old editor-report fixtures. Production request
 * isolation/parallelism/persistence is tested through the real runtime. */
export function readerSimulationFixtureIdentity(request: ModelRequest) {
  return SIMULATED_READERS.find(reader => request.messages[0]?.content.startsWith(reader.introduction));
}

export function readerSimulationFixtureEvents(request: ModelRequest): ProviderStreamEvent[] | null {
  const reader = readerSimulationFixtureIdentity(request);
  return reader ? [{ type:'text_delta', delta:`SECRET_OPINION_review_reader_${reader.id}：最后一句想起来的时候，心里安静了一会儿。` },
    { type:'completed', finishReason:'stop' }] : null;
}
/** Scripted director for deterministic tests only; production always calls its provider. */
export function directorFixtureTurn(request: ModelRequest): ProviderStreamEvent[] | null {
  const state = collaborationState(request);
  if (state === null || state.actor !== "director") return null;
  if (state.revisionReturn) return [{ type: 'tool_call_delta', index: 0, id: `director-rework-${request.requestId}`, name: 'director_decide',
    argumentsDelta: JSON.stringify({ action: 'rework', stage: 'central_revision', reason: '处理语言终审返回的未解决问题。', questions: [] }) },
    { type: 'completed', finishReason: 'tool_calls' }];
  if (state.finished || state.nextStage === null && request.parameters.toolChoice === 'none') return [{ type: "text_delta", delta: "全部阶段和事实门禁已通过。" }, { type: "completed", finishReason: "stop" }];
  const ready = state.ready || request.messages.some((message) => message.role === "tool" && message.name === "assess_writing_readiness" && JSON.parse(message.content).result?.status === "ready");
  if (!ready) return null;
  return [{ type: "tool_call_delta", index: 0, id: `director-${request.requestId}`, name: "director_decide", argumentsDelta: JSON.stringify({ action: state.nextStage === null ? "finish" : "dispatch", stage: state.nextStage, reason: "基于绑定输入与已完成阶段安排下一专家；修订时综合独立意见。", questions: [], inputVersionIds: state.inputVersionIds }) }, { type: "completed", finishReason: "tool_calls" }];
}
