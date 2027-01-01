import { assertMessageOwner, assertMessageProject, assertPossibleMessageReplay, messageOwner } from './message-owner.js';
import { createHash } from 'node:crypto';
import type {
  ResumeDraftInput,
  RunDraftInput,
  WritingApplicationService,
  WritingProjectProjection,
} from "../../application/src/index.js";
import type { MutationResult, RevisionEdit } from "../../writing-core/src/index.js";
import { blocksPublication, withoutFirstMarkdownHeading, withoutPrivatePostscript } from '../../writing-core/src/index.js';
import { agentPersonas, personaForActor } from '../../writing-core/src/agent-personas.js';
import { ReaderGroupIdSchema, type ReaderLibraryCommand } from '../../writing-core/src/reader-group.js';
import { needsResearchTranslation, readResearchDisplayTranslation, RESEARCH_DISPLAY_SOURCE_MAX } from '../../writing-core/src/research-display-language.js';
import { rolePromptLibrary } from './role-prompts.js';
import type { RunRecord } from "../../runtime/session/src/index.js";
import { loopBudgetUsage, retryableWritingFailure } from "../../runtime/session/src/index.js";
import { recordedModelFailureCode } from '../../runtime/llm/src/model-service-failures.js';
import { recoveryInterruption, runDiagnostics } from './run-diagnostics.js';
import { authorTurnRetryOperation, conversationRetries, intakeTurnRetryOperation } from './conversation-retries.js';
import { failedDirectionSelection, failedDirectionStep } from '../../application/src/index.js';
import { explainRunFailure, extractModelFailureEvidence, modelServiceFailure } from './run-failure-explanation.js';
import { recordedActorStage, recordedWorkflowStage, stageActiveDurations } from './stage-timing.js';
import { runStageActivity, submittedStage } from './run-stage-activity.js';
import { recordedActorLabel, toolPresentation } from './tool-presentation.js';
import { runTraceDetail } from './run-trace-detail.js';
import { researchSearchesForLedger, researchSourceDisplayText, sourceWebAddress } from './research-searches.js';
import { factCheckCompletionSummary } from './fact-summary.js';
import { revisionComparisonMessage } from './revision-comparison-message.js';
import { isPublicationSelectionWait, isUsablePublicationTitle } from '../../application/src/publication-choice.js';
import { independentOfPublicationChoice } from '../../application/src/conversation-intent.js';
import { formatIntakeReply } from '../../application/src/conversation-intake.js';
import { intakeSearchSources } from '../../application/src/intake-search.js';
import { hasPendingEarlyWritingAssignment, preservesWritingAssignmentOnRetry } from '../../application/src/collaboration.js';
import { hasPendingFixedFactAssignment, RESTORED_APPROVED_CENTRAL_REVISION } from '../../application/src/workflow-tools.js';
import {
  isPublicationPlan, READER_FIRST_PLAN, workflowStageSequence,
  type WritingWorkflowStage,
} from "../../writing-pack/src/index.js";
import {
  UI_BRIDGE_PROTOCOL_VERSION,
  WORKFLOW_STAGE_LABELS,
  type BridgeCommandOptions,
  type BridgeHandshake,
  type BridgeSnapshot,
  type ClientBridge,
  type CreateProjectInput,
  type DeliveryExportView,
  type ExportPublicationOptions,
  type MessageOwner,
  type MessageReceipt,
  type ModelFailureEvidence,
  type ProjectSummary,
  type ResumeRunOptions,
  type ResearchLedgerView,
  type ResearchTranslationRequest,
  type ResearchTranslationResult,
  type RunRecordView,
  type RunTraceDetailInput,
  type RunTraceDetail,
  type SessionSummary,
  type TimelineItem,
  type RecoverableRunSummary,
  type UiSettings,
  type UpdateBriefInput,
  type WorkflowArtifactView,
  type WorkflowStageView,
} from "./protocol.js";

export interface ApplicationBridgeModelConfig {
  readonly model: string;
  readonly providerLabel: string;
  readonly credentialReference: string | null;
  readonly parameters: RunDraftInput["parameters"];
  readonly budget?: RunDraftInput["budget"];
}

export type PersistedUiSettings = Pick<UiSettings, "theme" | "contentFontSize">;

export interface UiSettingsPersistence {
  load(): PersistedUiSettings | null;
  save(value: PersistedUiSettings): void;
}

export interface ApplicationBridgeOptions {
  readonly startupNotices?: readonly string[];
  readonly service: WritingApplicationService;
  readonly workspaceId: string;
  readonly model: ApplicationBridgeModelConfig;
  readonly clientBuild?: string;
  readonly runtimeBuild?: string;
  readonly pollIntervalMs?: number;
  readonly operationIdFactory?: () => string;
  readonly initialProjectId?: string;
  readonly initialSessionId?: string;
  readonly initialGeneration?: number;
  readonly uiSettingsPersistence?: UiSettingsPersistence;
  /** A replacement runtime is prepared before its provider settings commit.
   * Do not consume durable work until the host installs it and calls refresh. */
  readonly deferHandoffsUntilRefresh?: boolean;
}

interface CachedCommand<T> {
  readonly kind: string;
  readonly input: string;
  readonly result: Promise<T>;
}

interface ProjectNavigation {
  readonly summary: ProjectSummary;
  readonly sessions: readonly SessionSummary[];
  readonly eventSequence: number;
}

const ACTIVE_STATUSES = new Set<RunRecord["status"]>([
  "queued",
  "running",
  "paused",
]);

// Only a live hand-back to the author creates a turn. Selecting a saved
// conversation or receiving another copy of the same snapshot never does.
function nextPromptTurn(previous: BridgeSnapshot, next: BridgeSnapshot): string | undefined {
  if (next.connection !== 'ready' || next.activeRunId || next.lastError ||
      !next.selectedSessionId || next.selectedSessionId !== previous.selectedSessionId ||
      next.selectedProjectId !== previous.selectedProjectId || next.generation !== previous.generation) return;
  if (!previous.activeRunId) {
    if (previous.revisionWorkspace.projectRevision === next.revisionWorkspace.projectRevision &&
        previous.previewDocument.id === next.previewDocument.id &&
        previous.projectStyle?.id === next.projectStyle?.id && previous.projectStyle?.version === next.projectStyle?.version) {
      return previous.nextPromptTurnId;
    }
    return;
  }
  const run = next.runRecords.find(record => record.id === previous.activeRunId);
  if (!run || !(run.status === 'completed' || (run.status === 'waiting_user' &&
      ['WRITING_INPUT_REQUIRED', 'CO_CREATION_CHECKPOINT', 'FACT_CHECK_BLOCKED'].includes(run.stopReason ?? '')))) return;
  const last = next.timelineBySession[next.selectedSessionId]?.findLast(item =>
    item.kind === 'message' && item.audience !== 'diagnostic');
  if (last?.kind === 'message' && last.role === 'assistant' && !last.streaming) return globalThis.crypto.randomUUID();
}

function successfulToolResult(payload: Readonly<Record<string, unknown>>, toolName?: string): Readonly<Record<string, unknown>> | null {
  const envelope = payload.result;
  if (typeof envelope !== 'object' || envelope === null || Array.isArray(envelope)) return null;
  const value = envelope as Record<string, unknown>;
  if (toolName !== undefined && value.toolName !== toolName) return null;
  return value.ok === true && typeof value.result === 'object' && value.result !== null && !Array.isArray(value.result)
    ? value.result as Record<string, unknown> : null;
}

function collaborationResult(payload: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> | null {
  const value = successfulToolResult(payload)?.collaboration;
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function directorHandoff(decision: Readonly<Record<string, unknown>>): string | null {
  const stage = textPayload(decision, 'stage');
  const persona = personaForActor(stage);
  const task = stage === 'title' ? '标题策划' : workflowStagePayload(decision, 'stage');
  const label = task === '标题策划' ? task : task && WORKFLOW_STAGE_LABELS[task];
  switch (decision.status) {
    case 'dispatched': return persona && label ? `已将「${label}」交给${agentPersonas[persona]}。` : null;
    case 'rework': return persona && label ? `「${label}」需要返工，接下来从这一步重新处理。` : null;
    case 'waiting_user': return '已暂停安排，等待你的决定。';
    case 'finished': return '本轮写作已完成。';
    default: return null;
  }
}

// Author-facing labels for whichever expert wrote a conversation reply.
const AUTHOR_ACTOR_LABELS: Readonly<Record<string, string>> = {
  director: "写作导演",
  research: "资料研究",
  outline: "选题策划",
  draft: "内容主笔",
  review_editor: "编辑审校",
  review_publish: "发布审校",
  review_reader: "模拟读者",
  reader_revision: "试读后改稿",
  central_revision: "修订主笔",
  language_review: "语言终审",
  fact_check: "事实核查",
  topic_generator: "选题策划",
  topic_research: "选题研究",
  position: "立场辨析",
  concretizer: "具象化",
  empathy: "共情",
  title: "标题策划",
  opening: "开头",
  style_modeler: "风格建模",
  illustrator: "配图策划",
  memory: "记忆",
  retrospective: "复盘",
};

function authorActorLabel(payload: Readonly<Record<string, unknown>>): string | null {
  const role = textPayload(payload, "role");
  return role === null ? null : AUTHOR_ACTOR_LABELS[role] ?? null;
}

function budgetForProject(
  budget: RunDraftInput["budget"],
  mode: WritingProjectProjection["project"]["mode"],
): RunDraftInput["budget"] {
  if (budget === undefined) return undefined;
  return {
    ...budget,
    maxMajorRevisions: Math.min(
      budget.maxMajorRevisions,
      mode === "quick" ? 1 : 2,
    ),
  };
}

function textPayload(
  payload: Readonly<Record<string, unknown>>,
  key: string,
): string | null {
  const value = payload[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function workflowStageArgument(
  payload: Readonly<Record<string, unknown>>,
): WritingWorkflowStage | null {
  const args = payload.arguments;
  if (typeof args !== "object" || args === null || Array.isArray(args)) return null;
  const stage = (args as Readonly<Record<string, unknown>>).stage;
  if (typeof stage !== "string" || !(stage in WORKFLOW_STAGE_LABELS)) return null;
  return stage as WritingWorkflowStage;
}

function workflowStagePayload(
  payload: Readonly<Record<string, unknown>>,
  key: string,
): WritingWorkflowStage | null {
  const stage = textPayload(payload, key);
  return stage !== null && stage in WORKFLOW_STAGE_LABELS
    ? stage as WritingWorkflowStage
    : null;
}

function toolFailureExplanation(payload: Readonly<Record<string, unknown>>) {
  return {
    code: String(payload.validationCode ?? 'UNKNOWN'), tool: String(payload.tool ?? 'unknown'),
    explanation: payload.validationCode === 'TOOL_PERMISSION_DENIED' && payload.tool === 'read_artifact_version'
      ? '调度请求读取了当前阶段权限之外的稿件或历史版本，程序已拦下。这不是文章事实核查不通过，也不是你缺少材料；已保存稿件不受影响。'
      : `「${toolDisplayLabel(String(payload.tool ?? ''), {})}」连续未通过程序校验（${String(payload.validationCode ?? 'UNKNOWN')}）。已保存内容保留；这不是连接或账户额度问题。`,
  };
}

function checkpointStages(
  projection: WritingProjectProjection,
  runId: string,
): Pick<RecoverableRunSummary, 'checkpointStage' | 'nextStage' | 'inputRequest' | 'validationFailure' | 'retryNotBefore'> {
  const event = [...projection.events].reverse().find(
    (candidate) => candidate.runId === runId && candidate.type === "run.waiting_user",
  );
  if (event?.payload.stopReason === 'FACT_SEARCH_DECISION_REQUIRED' && event.payload.kind === 'search_recovery') {
    const searchRecovery = event.payload.searchRecovery as unknown as NonNullable<NonNullable<RecoverableRunSummary['inputRequest']>['searchRecovery']>;
    return { checkpointStage: null, nextStage: 'fact_check', inputRequest: { kind: 'search_recovery',
      reason: searchRecovery.reason, questions: [], searchRecovery } };
  }
  if (event && isPublicationSelectionWait(event.payload)) {
    const saved = projection.publicationCandidates;
    // Keep displayed ordinals identical to the persisted choices. A partly
    // invalid legacy batch needs regeneration, not filtering and renumbering.
    const candidates = saved &&
      saved.candidates.every(candidate => isUsablePublicationTitle(candidate.title, projection.currentBody?.content))
      ? saved.candidates : [];
    return { checkpointStage: null, nextStage: 'fact_check', inputRequest: {
      kind: 'publication_selection',
      ...(saved && candidates.length ? { candidateVersionId: saved.id } : {}),
      reason: candidates.length ? (saved?.bodyVersionId !== projection.project.latestBodyVersionId
        ? '正文已更新，仍可选择这些标题。选定后会按当前稿件核查标题和分发文案，不会重写正文。'
        : '正文已保存，接下来一起确定发布标题。可以选择，也可以直接说哪里不满意。')
        : '正文已保存，但还没有合适的标题候选。可以直接告诉我想要的方向，标题专家会重新拟题。',
      questions: candidates.length ? [] : ['这一步只讨论标题，不会改动正文或直接开始核查。'], candidates,
    } };
  }
  const validationFailure = event?.payload.stopReason === 'TOOL_FAILURE_LOOP' ? toolFailureExplanation(event.payload)
    : event?.payload.stopReason === 'DRAFT_SUBMISSION_RECOVERY_REQUIRED' && typeof event.payload.validationCode === 'string' && typeof event.payload.reason === 'string'
      ? { code: event.payload.validationCode, tool: 'submit_writing_stage', explanation: event.payload.reason } : undefined;
  const retryNotBefore = event?.payload.stopReason === 'PROVIDER_RETRY_DEFERRED' &&
    typeof event.payload.retryNotBefore === 'number' && Number.isSafeInteger(event.payload.retryNotBefore) &&
    event.payload.retryNotBefore >= 0 && event.payload.retryNotBefore <= 8_640_000_000_000_000 ? event.payload.retryNotBefore : undefined;
  return event === undefined
    ? { checkpointStage: null, nextStage: null }
    : {
        checkpointStage: workflowStagePayload(event.payload, "stage"),
        nextStage: workflowStagePayload(event.payload, "nextStage"),
        ...(validationFailure ? { validationFailure } : {}),
        ...(retryNotBefore === undefined ? {} : { retryNotBefore }),
        ...(writingInputRequest(event.payload) === null ? {} : { inputRequest: writingInputRequest(event.payload)! }),
      };
}

function writingInputRequest(payload: Readonly<Record<string, unknown>>): { reason: string; questions: readonly string[] } | null {
  if (payload.stopReason !== 'WRITING_INPUT_REQUIRED') return null;
  const reason = textPayload(payload, 'reason');
  const questions = payload.questions;
  if (reason === null || !Array.isArray(questions) || questions.length === 0 ||
    !questions.every((question): question is string => typeof question === 'string')) return null;
  return { reason, questions };
}

function toolDisplayLabel(
  toolName: string | null,
  payload: Readonly<Record<string, unknown>>,
): string {
  if (toolName === "list_project_materials") return "整理参考材料";
  if (toolName === "read_material") return "读取参考材料";
  if (toolName === "read_artifact_version") return "读取现有稿件";
  if (toolName === "assess_writing_readiness") return "检查写作信息是否充分";
  if (toolName === "director_decide") return "写作导演 · 安排下一步";
  if (toolName === "submit_publication_candidates") return "准备标题候选";
  if (toolName === "respond_writing_intake") return "整理本轮回复";
  if (toolName === "submit_writing_proposal") return "保存待确认写作方向";
  if (toolName === 'interpret_author_reply') return '理解你的回复';
  if (toolName === 'search_research_sources') return '查找公开资料';
  if (toolName === 'resume_author_checkpoint') return '继续已确认阶段';
  const authorLabels: Record<string, string> = { delegate_author_expert: '安排专项专家', respond_author: '整理回复', attach_author_material: '保存补充材料',
    read_author_web: '读取你提供的网页', read_legacy_style: '读取风格档案', read_style_methodology: '参考风格分析方法',
    propose_author_revision: '准备改稿对比', propose_publication_choices: '准备标题与分发候选', choose_publication: '保存你的标题选择',
    propose_illustration_plan: '准备配图方案', confirm_illustration_plan: '保存配图方案确认', request_author_fact_check: '安排独立事实核查', read_author_fact_check: '回顾已保存核查结果', read_conversation_history: '回顾此前交流' };
  if (toolName && authorLabels[toolName]) return authorLabels[toolName]!;
  if (toolName === "submit_writing_stage") {
    const stage = workflowStageArgument(payload);
    return stage === null ? "保存写作阶段" : WORKFLOW_STAGE_LABELS[stage];
  }
  if (toolName === "submit_fact_check") return WORKFLOW_STAGE_LABELS.fact_check;
  if (toolName === 'import_fact_source_rows') return toolPresentation(toolName).label;
  return "使用写作工具";
}

function nestedErrorCode(payload: Readonly<Record<string, unknown>>): string | null {
  const directError = payload.error;
  const result = payload.result;
  const nestedResult = typeof result === "object" && result !== null && !Array.isArray(result)
    ? result as Readonly<Record<string, unknown>>
    : null;
  const error = typeof directError === "object" && directError !== null && !Array.isArray(directError)
    ? directError as Readonly<Record<string, unknown>>
    : nestedResult !== null && typeof nestedResult.error === "object" && nestedResult.error !== null && !Array.isArray(nestedResult.error)
      ? nestedResult.error as Readonly<Record<string, unknown>>
      : null;
  if (error === null) return null;
  const code = error.code;
  return typeof code === "string" && code.length > 0 ? code : null;
}

export function toolFailureDetail(code: string | null): string {
  const messages: Readonly<Record<string, string>> = {
    INTAKE_SOURCE_QUOTE_INVALID:
      '系统发现模型转述的原话与已保存内容不一致，未保存这次方案；你的原始消息仍在，不需要重新填写。',
    INTAKE_ASSUMPTION_DISCLOSURE_REQUIRED:
      '这次方案没有明确区分已知信息与助手建议，系统未保存方案；你的原始消息仍在。',
    INTAKE_PROPOSAL_PROVENANCE_REQUIRED:
      '系统未能找到这次方案对应的原始消息，尚未保存方案或开始写作。',
    INTAKE_BRIEF_INVALID:
      '模型提交的写作方案格式不完整，尚未保存；不是你漏填了表单。',
    INTAKE_AUTHORIZATION_SOURCE_INVALID:
      '模型引用的授权与原始消息不符，系统未采纳这项授权，也未开始写作。',
    INTAKE_FIRSTHAND_AUTHORIZATION_INVALID:
      '系统没有找到明确的亲历授权，不会把案例擅自当成你的真实经历。',
    INTAKE_STYLE_AUTHORIZATION_INVALID:
      '模型提出的风格授权与原始消息不符，系统未将它记为你的选择。',
    INTAKE_INTERACTION_AUTHORIZATION_INVALID:
      '系统没有找到相应的推进方式授权，不会擅自改为自主写作。',
    INTAKE_CONFIRMATION_SOURCE_INVALID:
      '这条消息还不能视为对完整方案的明确确认，系统尚未开始写作。',
    INTAKE_STATE_CONFLICT:
      '对话已更新，系统没有让旧回复覆盖新内容；请以当前对话为准。',
    FACT_CHECK_EVIDENCE_REFERENCE_INVALID:
      "核查引用的证据编号不在已保存的证据账本中；系统已拒绝这次核查，稿件没有被覆盖。",
    FACT_CHECK_SOURCE_REQUIRED:
      "核查把主张标为已支持，但没有提供账本证据或可复核来源；系统已拒绝保存。",
    FACT_EXTERNAL_RECORD_REQUIRED:
      '模型声称已联网查证，但未引用本轮成功获取的对应来源；系统拒绝这次提交，稿件仍保留。',
    FACT_KEY_EXTERNAL_CHECK_REQUIRED:
      '这是旧版本逐条外部查证规则留下的拒绝记录；当前版本已取消该要求，可重新核查，无需为普通背景或作者自述补公开证明。',
    FACT_CLAIM_SELECTION_REQUIRED:
      '新增待查事实未说明选择原因；补充key_fact或suspected_error后重新提交即可，无需重读全文。',
    FACT_CHECK_CLAIMS_INVALID:
      "核查清单格式不完整；系统已拒绝保存，稿件没有被覆盖。",
    WORKFLOW_STAGE_OUT_OF_ORDER:
      "模型重复提交了已保存阶段；系统已拒绝覆盖，并保留现有稿件。",
    MATERIAL_READ_REQUIRED:
      "授权材料尚未全部读取；系统已阻止继续写作。",
    WRITING_READINESS_REQUIRED:
      "尚未确认必要信息是否充分；系统已阻止直接写作。",
    READINESS_MATERIAL_READ_REQUIRED:
      "本次还未完整读取授权材料；系统已阻止跳过材料继续写作。",
    READINESS_CONTEXT_READ_REQUIRED:
      "恢复后还未重新读取必要稿件和阶段成果；系统已阻止脱离现稿继续写作。",
    WRITING_READINESS_INVALID:
      "模型的信息判断或问题不完整；系统已拒绝保存，尚未继续写作。",
    DIRECTOR_INPUT_VERSION_MISMATCH:
      '导演引用的版本与当前任务不一致，系统已拒绝调度，要求重新确认当前版本。',
    DIRECTOR_STAGE_INVALID:
      '下一步安排与已保存进度不一致，系统已要求导演重新安排。',
    OUTLINE_REWORK_REQUIRED:
      '你提出了提纲修改，系统已阻止直接写正文，必须先修改提纲并再次确认。',
    DIRECTOR_FINISH_BLOCKED:
      '仍有阶段或核查问题未处理，系统已阻止提前结束。',
    TOOL_PERMISSION_DENIED:
      '本角色无权执行这项操作，系统已阻止越权，稿件没有被覆盖。',
    TOOL_INPUT_INVALID:
      "模型提交的工具参数不完整；系统未更新正式稿件。",
    BODY_STAGE_CONTAINS_PROCESS_NOTES:
      "模型把审校说明混入了正文；系统已拒绝覆盖，并要求只提交纯净文章。",
    BASE_VERSION_CONFLICT:
      '你已保存更新的稿件，系统已阻止模型覆盖它。请确认是否基于你的新版继续修改。',
    INTERNAL_METADATA_NOT_USER_GAP:
      '系统正在纠正内部调度参数，无需你补充版本编号；尚未继续写作。',
  };
  return code === null
    ? "写作工具执行失败，系统未更新正式稿件。"
    : messages[code] ?? "写作工具执行失败，系统未更新正式稿件。";
}

export function mergeWorkflowStageStatus(
  current: WorkflowStageView["status"] | undefined,
  incoming: WorkflowStageView["status"],
): WorkflowStageView["status"] {
  if (current === "completed") return "completed";
  return incoming;
}

function nestedProviderDetail(payload: Readonly<Record<string, unknown>>): string | null {
  // Sanitized by the adapter before persistence; only its presence is checked.
  const detail = payload.providerDetail;
  return typeof detail === "string" && detail.length > 0 ? detail : null;
}

function modelFailureDetail(
  code: string | null,
  providerDetail: string | null = null,
  evidence?: ModelFailureEvidence,
  phase?: 'first_response' | 'stream_idle',
  receivedHeaders?: boolean,
): string {
  const service = modelServiceFailure(recordedModelFailureCode(code, providerDetail), phase, evidence, receivedHeaders);
  if (service) return `${service.detail}${service.remediation}${providerDetail === null ? '' : `（上游返回：${providerDetail}）`}`;
  const messages: Readonly<Record<string, string>> = {
    ABORTED: "写作已停止，已保存的内容仍在。",
    PARALLEL_TEXT_ALL_FAILED: '三个模拟读者都没有返回可用感受，本阶段未保存。可以稍后重试读者阶段；已保存的文章和前面审校结果仍在。具体模型错误可查看运行记录。',
    MODEL_REQUIRED_TOOL_MISSING: "这一步还没有完成，暂时无法继续。你的输入与已保存内容仍保留，可以重试这一步。",
    STAGE_OUTPUT_NOT_SAVED: "这次生成的内容没有保存成功，上一版稿件仍在。可以重试这一步；具体原因可在运行记录中查看。",
    TOOL_FAILURE_LOOP: "写作助手 Agent 遇到问题，暂时停在了这里。已保存的内容仍在，可以重试这一步；具体原因可在运行记录中查看。",
    TOOL_NO_PROGRESS: "写作助手 Agent 暂时没能完成这一步。已保存的内容仍在，可以重试，无需重新提供材料。",
    PROVIDER_RETRY_DEFERRED: "模型服务要求稍后重试，程序已保存进度并暂停等待；请在建议时间后重试，或检查模型服务配置。",
    MODEL_OUTPUT_TRUNCATED: "这次回复没有完整生成，未完成的内容没有写入稿件。已保存的成果仍在，可以重试这一步；具体原因可在运行记录中查看。",
    UNKNOWN_PROVIDER_ERROR: "模型请求未完成，具体原因尚未确认；已保存内容仍在。请查看这一步的运行记录，稍后重试。",
  };
  const base = (code === null ? undefined : messages[code]) ??
    "这一步未完成，具体原因尚未确认。已保存的内容仍在，可在运行记录查看最后一步。";
  return providerDetail === null ? base : `${base}（上游返回：${providerDetail}）`;
}

function questionAlreadyCovered(reason: string, question: string): boolean {
  // The model sometimes writes the same sentence into both reason and
  // questions; show it once. Deliberately conservative: only an exact match
  // after normalization counts, so genuinely different questions always show.
  const normalize = (value: string): string => value.replace(/[\s\p{P}\p{S}]/giu, '');
  const q = normalize(question);
  return q.length >= 12 && normalize(reason).includes(q);
}

function sessionStatus(runs: readonly RunRecord[]): SessionSummary["status"] {
  const latest = runs.at(-1);
  if (latest === undefined) return "idle";
  if (ACTIVE_STATUSES.has(latest.status)) return "running";
  if (latest.status === "budget_exhausted") return "interrupted";
  if (
    latest.status === "interrupted" ||
    latest.status === "waiting_user" ||
    latest.status === "completed" ||
    latest.status === "failed" ||
    latest.status === "cancelled"
  ) {
    return latest.status;
  }
  return "failed";
}

function relativeTime(iso: string): string {
  const milliseconds = Date.now() - Date.parse(iso);
  if (!Number.isFinite(milliseconds) || milliseconds < 60_000) return "刚刚";
  const minutes = Math.floor(milliseconds / 60_000);
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时`;
  return `${Math.floor(hours / 24)} 天`;
}

function timeLabel(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.valueOf())) return "已保存";
  return new Intl.DateTimeFormat("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date);
}

function titleFromBody(body: string, fallback: string): string {
  const heading = body
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => /^#{1,6}\s+\S/u.test(line));
  return heading?.replace(/^#{1,6}\s+/u, "") ?? fallback;
}

function timelineForSession(
  projection: WritingProjectProjection,
  sessionId: string,
  retries: ReturnType<typeof conversationRetries>,
  directionRetryId?: string,
): readonly TimelineItem[] {
  const latestRunId = projection.runs.findLast(run => run.sessionId === sessionId)?.id;
  const runIds = new Set(
    projection.runs
      .filter((run) => run.sessionId === sessionId)
      .map((run) => run.id),
  );
  const items: TimelineItem[] = [];
  const candidateVersions = new Map(projection.publicationCandidateHistory?.map(batch => [batch.id, batch]));
  const candidateRowByRun = new Map<string, number>();
  const operationRows = new Map<string, number>();
  const modelRows = new Map<string, number>();
  const displayedArtifactIds = new Set<string>();
  // A no-change polish can reuse the revision's body version. Content identity
  // does not replace stage identity: every checkpoint needs its own visible work.
  const displayedStageArtifacts = new Set<string>();
  const displayedDirectorDecisions = new Set<string>();
  const outputPreviewIds = new Map<string, string>();
  const stageMessageRows = new Map<string, number>();
  const intakeRunIds = new Set(projection.events.filter(event => event.type === 'run.started' &&
    ['writing-pack:intake', 'writing-pack:author-conversation'].includes(String(event.payload.purpose))).map(event => event.runId));
  const savedIntakeReplyRunIds = new Set<string>();
  const displayedAuthorTurns = new Map<string, string>();
  const displayedAuthorReceipts = new Map<string, string>();
  const displayedFactRunIds = new Set<string>();
  const displayedFactAssessments = new Set<string>();
  const independentFactRunIds = new Set(projection.events.filter(event => event.type === 'run.started' &&
    event.payload.purpose === 'writing-pack:fact-check').map(event => event.runId));
  const factReportRunIds = new Set(projection.events.filter(event => event.type === 'tool.completed' &&
    successfulToolResult(event.payload)?.stage === 'fact_check' && typeof successfulToolResult(event.payload)?.snapshotId === 'string')
    .map(event => event.runId));
  const latestModelFailureCodes = new Map<string, string>();
  const latestModelFailures = new Map<string, {
    evidence?: ModelFailureEvidence;
    phase?: 'first_response' | 'stream_idle';
    receivedHeaders?: boolean;
    actorLabel?: string;
  }>();
  const requestActors = new Map<string, string>();
  // Bound to the saved result's event boundary, so later rework never changes
  // the duration shown under an earlier result. Original events are durable.
  const timingEvents = new Map<string, WritingProjectProjection['events'][number][]>();
  const savedTiming = (runId: string, stage: WritingWorkflowStage | 'title' | null) => {
    if (stage === null) return {};
    const events = timingEvents.get(runId) ?? [];
    const duration = intakeRunIds.has(runId) ? stageActiveDurations(events, runId).get(stage)
      : runStageActivity(events, runId, workflowStageSequence(projection.project.mode)).stages.get(stage)?.activeDurationMs;
    return duration == null ? {} : { activeDurationMs: duration };
  };
  const deliveryReady = (versionId: string | null): boolean => versionId !== null &&
    projection.currentBody?.id === versionId && projection.factCheck.status === 'passed';


  const comparisonByOperation = new Map((projection.revisionComparisons ?? []).map(item => [item.operationId, item]));
  const displayedComparisonOperations = new Set<string>();
  const completedComparisons = new Set(projection.events.flatMap(event => {
    const comparison = comparisonByOperation.get(event.operationId);
    if (event.type !== 'tool.completed' || !comparison || event.runId !== comparison.runId) return [];
    const result = successfulToolResult(event.payload);
    return result?.stage === 'language_review' && result.artifactVersionId === comparison.finalVersionId ? [event.operationId] : [];
  }));
  const recoveredComparisons = new Map((projection.revisionComparisons ?? [])
    .filter(item => !completedComparisons.has(item.operationId)).map(item => [item.markerEventSeq, item]));
  const appendSavedStage = (event: WritingProjectProjection['events'][number], runId: string, stage: WritingWorkflowStage,
    artifactId: string, createdAt: string, operationId = event.operationId) => {
    const artifact = [...projection.workflowArtifacts, ...projection.bodyVersions].find(version => version.id === artifactId);
    if (artifact === undefined || (artifact.kind === 'evidence') !== (stage === 'research')) return;
    const stageArtifactKey = runId + ':' + stage + ':' + artifactId;
    const comparison = stage === 'language_review' ? comparisonByOperation.get(operationId) : undefined;
    if (!displayedStageArtifacts.has(stageArtifactKey)) {
      const researchLedger = stage === 'research' ? savedResearchLedger(artifact, projection.events) : null;
      const claimCount = researchLedger?.sources.reduce((total, source) => total + source.claims.length, 0) ?? 0;
      stageMessageRows.set(runId + ':' + stage, items.length);
      items.push({ id: outputPreviewIds.get(operationId) ?? (comparison ? 'saved-language:' + operationId : event.id + ':artifact'), kind: 'message', role: 'assistant', createdAt,
        stage, ...savedTiming(runId, stage),
        ...(researchLedger ? { researchLedger } : {}),
        body: stage === 'research'
          ? researchLedger ? claimCount > 0 ? `资料台账已保存，共 ${claimCount} 条材料。` : '资料台账已保存，本次没有找到可入账的资料。'
            : '资料台账已保存。'
          : '**' + WORKFLOW_STAGE_LABELS[stage] + ' · 已保存**\n\n' + (workflowArtifactView(artifact)?.content ?? artifact.content) });
      displayedArtifactIds.add(artifactId);
      displayedStageArtifacts.add(stageArtifactKey);
      modelRows.delete(runId);
    }
    if (comparison?.runId === runId && comparison.finalVersionId === artifactId && !displayedComparisonOperations.has(operationId)) {
      displayedComparisonOperations.add(operationId);
      items.push({ id: 'revision-comparison:' + operationId, kind: 'message', role: 'assistant', createdAt,
        body: revisionComparisonMessage(comparison) });
    }
  };

  for (const event of projection.events) {
    // Artifact commits carry the owning run on their actor, even when the event has no runId.
    if (event.type === 'artifact.version_committed' && event.actor.kind === 'agent' && runIds.has(event.actor.runId) &&
        event.payload.logicalKey === 'author-publication-candidates') {
      const batch = candidateVersions.get(String(event.payload.versionId));
      if (batch?.candidates.length) {
        candidateRowByRun.set(event.actor.runId, items.length);
        items.push({ id: event.id, kind: 'message', role: 'assistant', actorLabel: '标题策划', body: '标题候选',
          createdAt: timeLabel(event.occurredAt), publicationBatch: { versionId: batch.id, candidates: batch.candidates.map(
            ({ title, rationale, distributionCopy }) => ({ title, rationale, distributionCopy })) } });
      }
    }
    const recoveredComparison = recoveredComparisons.get(event.projectSeq);
    if (recoveredComparison && runIds.has(recoveredComparison.runId)) {
      appendSavedStage(event, recoveredComparison.runId, 'language_review', recoveredComparison.finalVersionId,
        timeLabel(event.occurredAt), recoveredComparison.operationId);
    }
    if (event.type === 'artifact.version_committed' && event.payload.reason === 'contextual-author-intent') {
      const key = textPayload(event.payload, 'logicalKey');
      const receiptId = textPayload(event.payload, 'versionId');
      const instruction = key?.startsWith('author-intent:') ? displayedAuthorTurns.get(key.slice('author-intent:'.length)) : undefined;
      if (receiptId && instruction !== undefined) displayedAuthorReceipts.set(receiptId, instruction);
    }
    if (event.runId === undefined || !runIds.has(event.runId)) continue;
    const recorded = timingEvents.get(event.runId) ?? [];
    recorded.push(event);
    timingEvents.set(event.runId, recorded);
    const createdAt = timeLabel(event.occurredAt);
    const intake = intakeRunIds.has(event.runId);
    if (event.type === 'tool.requested' && typeof event.payload.previewId === 'string') outputPreviewIds.set(event.operationId, event.payload.previewId);
    if (event.type === 'run.resumed' || event.type === 'request.dispatch_attempted') {
      latestModelFailureCodes.delete(event.runId);
      latestModelFailures.delete(event.runId);
      if (event.type === 'request.dispatch_attempted') {
        const label = recordedActorLabel(event.payload.actor);
        if (label) requestActors.set(event.operationId, label);
      }
    }
    if (event.type === 'request.failed' || event.type === 'request.outcome_unknown') {
      const code = recordedModelFailureCode(nestedErrorCode(event.payload), nestedProviderDetail(event.payload));
      if (event.type === 'request.failed' && code !== null) latestModelFailureCodes.set(event.runId, code);
      const rawPhase = (event.payload.transport as { phase?: unknown } | undefined)?.phase;
      const phase = rawPhase === 'first_response' || rawPhase === 'stream_idle' ? rawPhase : undefined;
      const stream = event.payload.stream as { headersMs?: unknown } | undefined;
      const receivedHeaders = stream && Object.hasOwn(stream, 'headersMs') ? typeof stream.headersMs === 'number' : undefined;
      const evidence = extractModelFailureEvidence(event.payload);
      const actorLabel = requestActors.get(event.operationId);
      latestModelFailures.set(event.runId, {
        ...(evidence ? { evidence } : {}),
        ...(phase ? { phase } : {}),
        ...(receivedHeaders === undefined ? {} : { receivedHeaders }),
        ...(actorLabel ? { actorLabel } : {}),
      });
    }
    if (intake && event.type === 'run.completed') continue;
    if (event.type === 'tool.completed') {
      if (intake && recorded[0]?.payload.purpose === 'writing-pack:intake') {
        const search = successfulToolResult(event.payload, 'search_research_sources');
        if (search?.mode === 'external' && typeof search.evidenceText === 'string') {
          const links = intakeSearchSources(search.evidenceText).map(({ url }) =>
            `[${new URL(url).hostname}](${url.replaceAll('(', '%28').replaceAll(')', '%29')})`);
          if (links.length) items.push({ id: `${event.id}:sources`, kind: 'message', role: 'assistant',
            actorLabel: '资料研究', createdAt, body: '找到的公开来源　' + links.join(' · ') });
        }
      }
      const replyResult = intake ? successfulToolResult(event.payload) : null;
      if (replyResult && typeof replyResult.reply === 'string') {
        savedIntakeReplyRunIds.add(event.runId);
        const versionId = replyResult.stateArtifactVersionId;
        const saved = typeof versionId === 'string' ? projection.intakeQuestions?.[versionId] : undefined;
        const reply = saved?.runId === event.runId ? formatIntakeReply(replyResult.reply, saved.questions) : replyResult.reply;
        const replyStage = workflowStagePayload(replyResult, 'expertStage');
        const actorLabel = authorActorLabel(replyResult);
        const message = { id: `${event.id}:reply`, kind: 'message' as const, role: 'assistant' as const, body: reply, createdAt,
          ...savedTiming(event.runId, replyStage ?? (actorLabel === '标题策划' ? 'title' : null)),
          ...(replyStage ? { stage: replyStage } : {}), ...(actorLabel === null ? {} : { actorLabel }) };
        const row = candidateRowByRun.get(event.runId);
        const batch = row === undefined ? undefined : items[row];
        if (actorLabel === '标题策划' && row !== undefined && batch?.kind === 'message' && batch.publicationBatch &&
            !items.slice(row + 1).some(item => item.kind === 'message' && item.audience !== 'diagnostic')) {
          items[row] = { ...message, id: batch.id, publicationBatch: batch.publicationBatch };
        } else items.push(message);
      }
      const collaboration = collaborationResult(event.payload);
      if (collaboration !== null) {
        const body = directorHandoff(collaboration);
        const decisionKey = event.runId + ':' + (textPayload(collaboration, 'decisionId') ?? event.operationId);
        if (body && !displayedDirectorDecisions.has(decisionKey)) {
          displayedDirectorDecisions.add(decisionKey);
          items.push({ id: `${event.id}:director`, kind: 'message', role: 'assistant', actorLabel: '写作导演', createdAt, body });
          modelRows.delete(event.runId);
        }
      }
      const result = successfulToolResult(event.payload);
      const stage = result === null ? null : workflowStagePayload(result, 'stage');
      const artifactId = result === null ? null : textPayload(result, 'artifactVersionId');
      if (stage === 'fact_check' && result !== null && typeof result.snapshotId === 'string') {
        const assessment = projection.factAssessments?.find(report => report.snapshotId === result.snapshotId) ??
          (projection.factCheck.assessment?.snapshotId === result.snapshotId ? projection.factCheck.assessment : null);
        const reportKey = assessment && `${event.runId}:${assessment.id}`;
        if (assessment && reportKey && !displayedFactAssessments.has(reportKey)) {
          displayedFactAssessments.add(reportKey);
          items.push({ id: `${event.id}:fact-report`, kind: 'message', role: 'assistant', stage: 'fact_check', createdAt,
            ...savedTiming(event.runId, 'fact_check'), body: factCheckCompletionSummary(assessment) });
          displayedFactRunIds.add(event.runId);
          modelRows.delete(event.runId);
        }
      }
      if (stage !== null && artifactId !== null) appendSavedStage(event, event.runId, stage, artifactId, createdAt,
        stage === 'draft' ? textPayload(event.payload, 'recoveryOfOperationId') ?? event.operationId : event.operationId);
    }
    if (event.type === "run.started" || event.type === "run.resumed") {
      // Each resumed segment needs visible activity below the user's new answer.
      modelRows.delete(event.runId);
      const instruction =
        textPayload(event.payload, "resumeMessage") ?? textPayload(event.payload, "displayInstruction") ??
        (event.type === "run.resumed"
          ? "从已保存进度继续写作"
          : "生成草稿");
      if (event.type === 'run.started' && event.payload.purpose === 'writing-pack:author-conversation') {
        displayedAuthorTurns.set(event.runId, instruction);
      }
      if (event.type === 'run.started' && retries.supersededStarts.has(event.runId)) continue;
      if (event.type === 'run.resumed') {
        const receipt = event.payload.checkpointDecision;
        if (receipt && typeof receipt === 'object' && 'receiptId' in receipt && typeof receipt.receiptId === 'string' &&
            displayedAuthorReceipts.get(receipt.receiptId) === instruction) continue;
      }
      items.push({
        id: event.id,
        kind: "message",
        role: "user",
        body: instruction,
        createdAt,
      });
      continue;
    }
    if (
      event.type === "request.dispatch_attempted" ||
      event.type === "tool.requested"
    ) {
      const isTool = event.type === "tool.requested";
      if (!isTool) {
        const existingRow = modelRows.get(event.runId);
        if (existingRow !== undefined) {
          items[existingRow] = {
            id: event.id,
            kind: "tool",
            label: intake ? "正在思考你的想法" : "写作模型",
            detail: Number(event.payload.outputRecoveryAttempt) > 0 ? '回复达到输出上限，正在重新生成完整结果；残缺内容不会保存。' : intake ? "整理这轮交流" : "正在处理下一阶段",
            state: "pending",
          };
          operationRows.set(event.operationId, existingRow);
          continue;
        }
      }
      const item: TimelineItem = {
        id: event.id,
        kind: "tool",
        label: isTool
          ? toolDisplayLabel(textPayload(event.payload, "toolName"), event.payload)
          : intake ? '正在思考你的想法' : "写作模型",
        detail: intake ? '整理这轮交流' : isTool ? "正在保存阶段结果" : "正在处理下一阶段",
        state: "pending",
      };
      operationRows.set(event.operationId, items.length);
      if (!isTool) modelRows.set(event.runId, items.length);
      items.push(item);
      continue;
    }
    if (
      event.type === "request.completed" ||
      event.type === "tool.completed" ||
      event.type === "request.failed" ||
      event.type === "tool.failed" ||
      event.type === "request.outcome_unknown" ||
      event.type === "tool.outcome_unknown"
    ) {
      if (event.type === 'request.outcome_unknown') {
        const failureInfo = latestModelFailures.get(event.runId);
        const cause = modelServiceFailure(nestedErrorCode(event.payload), failureInfo?.phase, failureInfo?.evidence, failureInfo?.receivedHeaders);
        if (cause && !retries.retired.has(event.runId)) items.push({ id: event.id, kind: 'tool', audience: 'conversation', recoveryRunId: event.runId, label: cause.title, state: 'failure',
          detail: `${failureInfo?.actorLabel ? `${failureInfo.actorLabel}：` : ''}${cause.detail}已保存的内容仍在。重试会重新请求模型，可能再次计费。` });
      }
      const row = operationRows.get(event.operationId);
      if (row !== undefined) {
        const current = items[row];
        if (current?.kind === "tool") {
          const succeeded = event.type.endsWith(".completed");
          const toolName = (event.payload.result as { toolName?: unknown } | undefined)?.toolName ?? event.payload.toolName;
          const webFailure = event.type === 'tool.failed' && toolName === 'read_author_web'
            ? explainRunFailure({ kind: 'tool', status: 'failed', technicalName: 'read_author_web', errorCode: nestedErrorCode(event.payload) }) : undefined;
          const blockedFact = event.type === 'tool.completed' &&
            (event.payload.result as { toolName?: string } | undefined)?.toolName === 'submit_fact_check' &&
            successfulToolResult(event.payload)?.status !== 'passed';
          const factNeedsWork = blockedFact && !independentFactRunIds.has(event.runId);
          const outputRecovery = event.type === 'request.failed' &&
            (event.payload.recovery as { kind?: string } | undefined)?.kind === 'output_truncation';
          const failureInfo = event.type === 'request.failed' ? latestModelFailures.get(event.runId) : undefined;
          items[row] = {
            ...current,
            ...(webFailure ? { audience: 'conversation', label: webFailure.title } : {}),
            detail: webFailure ? webFailure.detail + webFailure.remediation : outputRecovery ? '回复达到输出上限，正在重新生成完整结果；残缺内容不会保存。' : factNeedsWork ? '核查结果已保存 · 问题待处理，写作暂停'
              : blockedFact ? '核查结果已保存 · 问题待处理，正式导出已关闭'
              : succeeded
              ? "已完成"
              : event.type.endsWith("outcome_unknown")
                ? "外部结果未知，需要用户决定"
                : event.type === "request.failed"
                  ? modelFailureDetail(nestedErrorCode(event.payload), nestedProviderDetail(event.payload), failureInfo?.evidence, failureInfo?.phase, failureInfo?.receivedHeaders)
                  : toolFailureDetail(nestedErrorCode(event.payload)),
            state: outputRecovery ? 'pending' : !factNeedsWork && succeeded ? "success" : "failure",
          };
        }
      }
      const recoveryOf = event.type === 'tool.completed' ? textPayload(event.payload, 'recoveryOfOperationId') : null;
      const recoveredStage = recoveryOf ? successfulToolResult(event.payload)?.stage : null;
      if (recoveryOf && (recoveredStage === 'fact_check' || recoveredStage === 'draft')) {
        const original = operationRows.get(recoveryOf);
        const originalItem = original === undefined ? undefined : items[original];
        if (original !== undefined && originalItem?.kind === 'tool') {
          items[original] = { ...originalItem, state: 'success', detail: '已由恢复完成' };
        }
      }
      continue;
    }
    if (event.type === "run.completed") {
      const versionId = textPayload(event.payload, "artifactVersionId");
      if (versionId !== null && !displayedFactRunIds.has(event.runId) &&
          !(independentFactRunIds.has(event.runId) && factReportRunIds.has(event.runId))) {
        const savedBody = projection.bodyVersions.find((version) => version.id === versionId);
        if (savedBody !== undefined && savedBody.content.trim().length > 0 && !displayedArtifactIds.has(versionId)) {
          items.push({
            id: `${event.id}:draft`,
            kind: "message",
            role: "assistant",
            body: savedBody.content,
            createdAt,
          });
        }
        items.push({
          id: `${event.id}:saved`,
          kind: "message",
          role: "assistant",
          body: deliveryReady(versionId)
            ? factCheckCompletionSummary(projection.factCheck.assessment)
            : '稿件已保存，还有一些核查问题需要处理。请查看当前提示，在这里补充材料或告诉我如何修改。',
          createdAt,
          ...(deliveryReady(versionId) ? savedTiming(event.runId, 'fact_check') : {}),
        });
      }
    }
    if (event.type === "run.waiting_user") {
      if (isPublicationSelectionWait(event.payload) && candidateRowByRun.has(event.runId)) continue;
      if (event.payload.stopReason === 'FACT_CHECK_BLOCKED') continue;
      if (event.payload.stopReason === 'FACT_SEARCH_DECISION_REQUIRED') {
        const request = event.payload.searchRecovery as any;
        items.push({ id: event.id, kind: 'message', role: 'assistant', createdAt,
          body: `事实核查 Agent 暂时无法继续查找来源。${request.kind === 'limit' ? '本轮搜索次数已用完。' : '这次搜索没有取得可用结果。'}\n\n正在查找：${request.query}\n\n你可以使用下方按钮继续搜索，或使用已有资料完成核查。稿件和已取得的来源仍在；缺少依据的内容会单独说明。` });
        continue;
      }
      const inputRequest = writingInputRequest(event.payload);
      if (inputRequest !== null) {
        const pendingQuestions = inputRequest.questions.filter(question => !questionAlreadyCovered(inputRequest.reason, question));
        const questionBlock = pendingQuestions.length === 0 ? '' : `${pendingQuestions.map((question, index) => `${index + 1}. ${question}`).join('\n')}\n\n`;
        items.push({ id: event.id, kind: 'message', role: 'assistant', createdAt,
          ...(event.payload.kind === 'publication_selection' ? { actorLabel: '标题策划', ...savedTiming(event.runId, 'title') } : {}),
          body: `需要补充信息，写作已暂停。\n\n${inputRequest.reason}\n\n${questionBlock}请直接回复下面的问题；收到补充并确认信息充分后才会继续。` });
        continue;
      }
      const reason = textPayload(event.payload, "stopReason");
      if (reason === 'UNKNOWN_EXTERNAL_OUTCOME' && retries.retired.has(event.runId)) continue;
      const stage = textPayload(event.payload, "stage");
      const waitingFailure = latestModelFailures.get(event.runId);
      const service = modelServiceFailure(reason === 'PROVIDER_RETRY_DEFERRED' ? textPayload(event.payload, 'providerCode') : reason, waitingFailure?.phase, waitingFailure?.evidence, waitingFailure?.receivedHeaders);
      if (service) {
        items.push({ id: event.id, kind: 'tool', audience: 'conversation', state: 'failure', label: service.title,
          detail: `${waitingFailure?.actorLabel ? `${waitingFailure.actorLabel}：` : ''}${service.detail}已保存的内容仍在。${reason === 'PROVIDER_RETRY_DEFERRED' ? '请按下方提示的时间重试。' : service.remediation}` });
        continue;
      }
      if (reason === 'TOOL_NO_PROGRESS' || reason === 'PROVIDER_RETRY_DEFERRED') {
        items.push({ id:event.id, kind:'tool', audience:'conversation',
          label:reason === 'TOOL_NO_PROGRESS' ? '这一步暂时停在了这里' : '这一步需要稍后再试',
          detail:reason === 'TOOL_NO_PROGRESS'
            ? '写作助手 Agent 暂时没能完成这一步。已保存内容仍在，可以重试，无需重新提供材料。'
            : '已保存的内容仍在，请按下方提示稍后重试。',
          state:'failure' });
        continue;
      }
      if (reason === 'PARALLEL_TEXT_ALL_FAILED') {
        items.push({ id:event.id, kind:'tool', audience:'conversation', label:'模拟读者未完成',
          detail:'模拟读者 Agent 暂时没能完成反馈。已保存的稿件仍在，可以只重试读者反馈这一步。', state:'failure' });
        continue;
      }
      if (reason === 'STAGE_OUTPUT_NOT_SAVED') {
        items.push({ id:event.id, kind:'tool', audience:'conversation', label:'这一步未能保存',
          detail:'App 未能保存这次生成的成果，上一版稿件仍在。可以重试这一步；具体原因可在运行记录中查看。', state:'failure' });
        continue;
      }
      if (reason === 'MODEL_OUTPUT_TRUNCATED' || reason === 'MODEL_REQUIRED_TOOL_MISSING' || reason === 'DRAFT_SUBMISSION_RECOVERY_REQUIRED') {
        items.push({ id: event.id, kind: 'tool', audience: 'conversation', label: '这一步暂时停在了这里', state: 'failure',
          detail: reason === 'DRAFT_SUBMISSION_RECOVERY_REQUIRED' ? textPayload(event.payload, 'reason') ?? '初稿正文已保存，阶段记录等待恢复。'
            : reason === 'MODEL_OUTPUT_TRUNCATED' ? '这次回复没有完整生成。已保存的成果仍在，可以重试这一步。'
            : '资料员还没有提交成果。已保存的材料仍在，可以重试这一步。' });
        continue;
      }
      if (reason === 'TOOL_FAILURE_LOOP') {
        items.push({ id:event.id, kind:'tool', audience:'conversation', label:'这一步未能完成',
          detail:'写作助手 Agent 遇到问题，暂时停在了这里。已保存内容仍在；请查看下方提示决定如何继续，具体原因可在运行记录中查看。', state:'failure' });
        continue;
      }
      if (reason === 'CO_CREATION_CHECKPOINT') {
        const researchVersionId = stage === 'research' ? textPayload(event.payload, 'artifactVersionId') : null;
        if (researchVersionId) appendSavedStage(event, event.runId, 'research', researchVersionId, createdAt);
        const question = stage === 'research' ? '可以用这版资料开始做提纲吗？想重点写哪件事，也可以直接告诉我。'
          : stage === 'outline' ? '要按这份安排写初稿吗？也可以直接告诉我怎么改。'
          : stage === 'draft' && textPayload(event.payload, 'nextStage') === 'review_reader' ? '确认后交给三位读者分别试读，也可以先说说想改哪里。'
          : stage === 'draft' ? '初稿这样写可以吗？确认后我继续审校，也可以直接告诉我怎么改。'
          : stage === 'review_editor' ? `编辑审校的建议你认可吗？可以先讨论、调整；确认后${textPayload(event.payload, 'nextStage') === 'review_publish' ? '交给发布审校专家' : textPayload(event.payload, 'nextStage') === 'central_revision' ? '由周一稿按意见修订' : '由读者三人组试读'}。`
          : stage === 'review_publish' ? '发布审校的建议你认可吗？可以先讨论、调整，再继续。'
          : stage === 'review_reader' && textPayload(event.payload, 'nextStage') === 'reader_revision' ? '继续后周一稿会参考试读原话自主改稿，再交挑刺姐独立审读。你也可以指定改法。'
          : stage === 'review_reader' ? '试读结束。你可以直接继续，也可以说说你想改哪里。'
          : stage === 'central_revision' ? '集中修订后的全文这样可以吗？确认后交给林顺句润色语句；也可以直接提出修改。'
          : stage === 'language_review' && textPayload(event.payload, 'nextStage') === 'review_publish'
            ? '这一版文字你认可吗？确认后交给陆把关检查前后矛盾和语病。'
          : stage === 'language_review' ? '这一版文字你认可吗？确认后继续下一步，也可以直接说想改哪里。'
          : '这一阶段的结果可以吗？确认后我继续下一步，也可以直接告诉我怎么改。';
        const row = stageMessageRows.get(`${event.runId}:${stage}`);
        const message = row === undefined ? undefined : items[row];
        if (row !== undefined && message?.kind === 'message') {
          if (stage === 'research' || stage === 'review_reader') items[row] = { ...message, checkpointQuestion: question };
          else if (!message.body.endsWith(`**${question}**`)) items[row] = { ...message, body: `${message.body}\n\n**${question}**` };
        } else {
          // Older records can lack a projected artifact. Keep the next action
          // understandable without fabricating or copying a different result.
          items.push({ id: event.id, kind: 'message', role: 'assistant', body: question, createdAt });
        }
        continue;
      }
      items.push({
        id: event.id,
        kind: "tool",
        audience: 'conversation',
        label: "需要你的决定",
        ...(reason === 'UNKNOWN_EXTERNAL_OUTCOME' ? { recoveryRunId: event.runId } : {}),
        detail: "还无法确认上次操作是否完成，请先查看运行记录，再决定是否重试。重试可能重复执行该操作。",
        state: "success",
      });
      continue;
    }
    const terminal: Readonly<Record<string, { label: string; state: "success" | "failure" | "cancelled" }>> = {
      "run.completed": { label: "运行完成", state: "success" },
      "run.cancelled": { label: "本地已停止", state: "cancelled" },
      "run.failed": { label: "这一步没有完成", state: "failure" },
      "run.budget_exhausted": { label: "写作暂时暂停", state: "failure" },
      "run.interrupted": { label: "写作中断，可以继续", state: "failure" },
    };
    const terminalState = terminal[event.type];
    if (terminalState !== undefined) {
      if (event.type === 'run.cancelled' && retries.retired.has(event.runId)) continue;
      // The current failure has a retry card. Once the author moves on,
      // keep this failed attempt in run records without reviving the alert.
      if (event.type === 'run.failed' && (event.runId === directionRetryId || retries.retired.has(event.runId) ||
          (event.runId !== latestRunId && failedDirectionStep(recorded)))) continue;
      const transferred = event.type === 'run.cancelled' && event.payload.stopReason === 'current_body_fact_check_started';
      const code = textPayload(event.payload, 'code') ?? textPayload(event.payload, 'stopReason');
      const modelCode = latestModelFailureCodes.get(event.runId);
      const failureCode = code === 'MODEL_RESPONSE_INVALID' && (modelCode === 'MODEL_OUTPUT_TRUNCATED' || modelCode === 'MODEL_CONTENT_FILTERED' || modelCode === 'PROVIDER_UNAVAILABLE')
        ? modelCode : code;
      const failureInfo = event.type === 'run.failed' ? latestModelFailures.get(event.runId) : undefined;
      const service = event.type === 'run.failed'
        ? modelServiceFailure(failureCode, failureInfo?.phase, failureInfo?.evidence, failureInfo?.receivedHeaders) : undefined;
      items.push({
        id: event.id,
        kind: "tool",
        ...(event.type === 'run.completed' ? {} : { audience: 'conversation' as const }),
        label: service?.title ?? (transferred ? '已转交核查' : event.type === 'run.completed' && !deliveryReady(textPayload(event.payload, 'artifactVersionId')) ? '阶段已保存 · 交付待处理' : terminalState.label),
        detail:
          event.type === "run.failed"
            ? `${failureInfo?.actorLabel ? `${failureInfo.actorLabel}：` : ''}${modelFailureDetail(failureCode, null, failureInfo?.evidence, failureInfo?.phase, failureInfo?.receivedHeaders)}`
            : event.type === "run.budget_exhausted"
              ? intake
                ? savedIntakeReplyRunIds.has(event.runId)
                  ? "本轮回复已保存，你可以直接继续对话。"
                  : "这次回复没有保存成功，写作助手 Agent 已暂停。你的消息仍保留，可以重试；具体原因可在运行记录中查看。"
                : "写作暂时暂停，已保存稿件和已确认选择保留。请点击下方继续按钮，接着完成剩余工作。"
              : event.type === "run.cancelled"
                ? transferred ? '当前稿件的核查结果与进度显示在此对话。' : '本地已停止，可以发送新消息。上游是否停止或计费仍未知；迟到结果不会写入。'
              : event.type === "run.interrupted"
                ? "写作中断了，已保存内容仍在，可以接着继续。"
                : event.type === "run.completed"
                  ? deliveryReady(textPayload(event.payload, 'artifactVersionId')) ? '稿件已保存，当前版本可正式导出' : '尚未达到交付条件，请处理当前问题'
                  : terminalState.label,
        state: transferred ? 'success' : event.type === 'run.completed' && !deliveryReady(textPayload(event.payload, 'artifactVersionId')) ? 'failure' : terminalState.state,
      });
    }
  }
  return items;
}

function runRecordView(
  projection: WritingProjectProjection,
  run: RunRecord,
): RunRecordView {
  const runEvents = projection.events.filter(event => event.runId === run.id);
  const startEvent = runEvents.find(event => event.type === "run.started");
  const displayInstruction =
    (startEvent === undefined
      ? null
      : textPayload(startEvent.payload, "displayInstruction")) ?? "写作任务";
  const purpose = startEvent === undefined ? undefined : textPayload(startEvent.payload, 'purpose') ?? undefined;
  const factCheckOnly = purpose === 'writing-pack:fact-check' || displayInstruction === "重新核查当前稿件";
  const planned: readonly WritingWorkflowStage[] = ['writing-pack:intake', 'writing-pack:author-conversation'].includes(purpose ?? '') ? [] : factCheckOnly
    ? ["fact_check"]
    : workflowStageSequence(projection.project.mode, isPublicationPlan(run.planVersion), run.planVersion === READER_FIRST_PLAN);
  const state = new Map<WorkflowStageView['id'], WorkflowStageView["status"]>();
  const rework = new Map<WritingWorkflowStage, NonNullable<WorkflowStageView['rework']>>();
  const carriedStages = new Set<WritingWorkflowStage>();
  const operationStages = new Map<string, WorkflowStageView['id']>();
  const receipt = projection.authorApprovedStages?.[run.id];
  const approval = recordedWorkflowStage(receipt?.stage);
  let stageAction: RunRecordView['stageAction'] = receipt && approval && approval !== 'title'
    ? { stage: approval, label: `作者已确认${WORKFLOW_STAGE_LABELS[approval]}`, occurredAt: receipt.occurredAt } : undefined;
  let passedFactSnapshotId: string | null = null;
  const invalidate = (stages: readonly unknown[]) => {
    for (const stage of planned) {
      if (!stages.includes(stage)) continue;
      if (state.has(stage) && state.get(stage) !== 'pending' && !rework.has(stage)) rework.set(stage, 'required');
      state.set(stage, 'pending');
      carriedStages.delete(stage);
      if (stage === 'fact_check') passedFactSnapshotId = null;
    }
  };

  for (const event of projection.events) {
    if (event.type === 'artifact.version_committed' && event.payload.kind === 'report' &&
      event.actor.kind === 'agent' && event.actor.runId === run.id) {
      const stage = planned.find(item => event.payload.logicalKey === `workflow:${run.id}:${item}`);
      if (stage && stage !== 'fact_check') {
        if (event.payload.reason === `workflow-stage-carried:${stage}`) {
          carriedStages.add(stage);
          state.set(stage, 'completed');
          rework.delete(stage);
        } else if (event.payload.reason === `workflow-stage-complete:${stage}` ||
            (stage === 'central_revision' && event.payload.reason === RESTORED_APPROVED_CENTRAL_REVISION)) {
          carriedStages.delete(stage);
          state.set(stage, 'completed');
          rework.delete(stage);
        }
      }
    }
    if (event.runId !== run.id) continue;
    if (event.type === 'tool.completed') {
      if (purpose === 'writing-pack:author-conversation') {
        const result = successfulToolResult(event.payload, 'choose_publication');
        if (typeof result?.titleVersionId === 'string' && typeof result.title === 'string' && result.title)
          stageAction = { stage: 'title', label: `选定标题「${result.title}」`, occurredAt: event.occurredAt };
      }
      const collaboration = collaborationResult(event.payload);
      const invalidated = collaboration?.invalidatedStages ?? event.payload.invalidatedStages;
      if (Array.isArray(invalidated)) invalidate(invalidated);
      const assigned = recordedWorkflowStage(collaboration?.stage);
      if (collaboration?.status === 'dispatched' && assigned === 'title' && planned.length > 1) state.set('title', 'running');
    }
    if (event.type === 'request.dispatch_attempted') {
      const stage = recordedActorStage(event.payload.actor);
      if (stage && stage !== 'title' && planned.includes(stage)) {
        state.set(stage, mergeWorkflowStageStatus(state.get(stage), 'running'));
      }
    }
    if (event.type === "tool.requested") {
      const stage = submittedStage(event.payload);
      if (stage && (stage === 'title' ? planned.length > 1 : planned.includes(stage))) {
        operationStages.set(event.operationId, stage);
        state.set(stage, mergeWorkflowStageStatus(state.get(stage), "running"));
      }
      continue;
    }
    const recoveredOperation = textPayload(event.payload, 'recoveryOfOperationId');
    const stage = operationStages.get(event.operationId) ??
      (recoveredOperation === null ? undefined : operationStages.get(recoveredOperation));
    if (stage === undefined) continue;
    if (event.type === "tool.completed") {
      const result = successfulToolResult(event.payload);
      if (stage === 'fact_check') {
        passedFactSnapshotId = result?.status === 'passed' ? textPayload(result, 'snapshotId') : null;
      }
      const handoff = result?.handoff as { kind?: string } | undefined;
      if (handoff?.kind === 'revision_required' || handoff?.kind === 'prewriting_required') {
        if (stage !== 'title') rework.set(stage, 'returned');
        state.set(stage, 'pending');
        continue;
      }
      if (result === null) continue;
      state.set(stage, stage === 'fact_check' && result?.status !== 'passed'
        ? 'failed'
        : mergeWorkflowStageStatus(state.get(stage), "completed"));
      if (stage !== 'title' && state.get(stage) === 'completed') rework.delete(stage);
    }
    if (event.type === "tool.failed" || event.type === "tool.outcome_unknown") {
      state.set(stage, mergeWorkflowStageStatus(state.get(stage), "failed"));
    }
  }

  const activity = runStageActivity(runEvents, run.id, planned, planned.length > 1);
  const active = ACTIVE_STATUSES.has(run.status);
  const ended = ['completed', 'cancelled', 'failed'].includes(run.status);
  const titleOrder = activity.stageWorkOrder.get('title') ?? activity.firstTitleOrder;
  const withTitle: WorkflowStageView['id'][] = [...planned];
  if (titleOrder !== undefined) {
    const nextIndex = planned.findIndex(stage => (activity.stageWorkOrder.get(stage) ?? -1) > titleOrder);
    const lastWorkedIndex = planned.findLastIndex(stage => activity.stageWorkOrder.has(stage) || carriedStages.has(stage));
    withTitle.splice(nextIndex === -1 ? lastWorkedIndex + 1 : nextIndex, 0, 'title');
    if (!state.has('title')) state.set('title', active ? 'running' : run.status === 'failed' ? 'failed' : 'pending');
  }
  if (active && !withTitle.some(stage => state.get(stage) === "running")) {
    const next = withTitle.find((stage) => state.get(stage) !== "completed");
    if (next !== undefined) state.set(next, "running");
  }
  const showStages = planned.length > 1 || state.size > 0 || activity.stageWorkOrder.size > 0 || active;
  const stages: WorkflowStageView[] = showStages
    ? withTitle.map((stage) => {
        const savedStatus = state.get(stage) ?? "pending";
        const status = savedStatus === 'running' && ended ? 'failed' : savedStatus;
        const metrics = activity.stages.get(stage);
        const priorResult = stage === 'title' ? undefined : rework.get(stage);
        return {
          id: stage,
          label: stage === 'title' ? '标题策划' : WORKFLOW_STAGE_LABELS[stage],
          status,
          countsTowardsProgress: stage !== 'title',
          ...(metrics === undefined ? {} : { metrics }),
          ...(priorResult ? { rework: priorResult } : {}),
          activeDurationMs: metrics?.activeDurationMs ?? null,
          detail:
            status === "completed"
              ? stage !== 'title' && carriedStages.has(stage) ? "沿用已保存成果" : "已保存"
              : status === "running"
                ? priorResult ? '正在处理修改后的稿件' : "正在处理"
                : status === "failed"
                  ? run.status === 'cancelled' ? '已停止' : stage === 'fact_check' ? '核查问题待处理；正文问题需返回集中修订后重新核查（返工）' : "未完成"
                  : priorResult === 'returned' ? '上轮已退回修改，等待重新处理'
                    : priorResult ? '前序成果已调整，本阶段需要重新处理'
                      : ended ? (activity.stageWorkOrder.has(stage) ? '未完成' : '未执行') : "等待前序阶段",
        };
      })
    : [];
  const formalStages = stages.filter(stage => stage.countsTowardsProgress !== false);
  const completedStages = formalStages.filter(stage => stage.status === "completed").length;
  const reply = runEvents.filter(event => event.type === 'tool.completed')
    .map(event => successfulToolResult(event.payload)?.reply).findLast(value => typeof value === 'string');
  const replyText = typeof reply === 'string' ? reply.replace(/\s+/gu, ' ').trim() : '';
  const budgetUsage = loopBudgetUsage(run, runEvents);
  return {
    id: run.id,
    ...(stageAction ? { stageAction } : {}),
    diagnostics: runDiagnostics(projection, run),
    ...(activity.total.traceStepIds.length > 0 ? { activityTotals: activity.total } : {}),
    ...(activity.unassigned.traceStepIds.length > 0 ? { unassignedActivity: activity.unassigned } : {}),
    ...(replyText ? { replyPreview: replyText.length > 240 ? `${replyText.slice(0, 240)}…` : replyText } : {}),
    ...(purpose === undefined ? {} : { purpose }),
    ...(run.status === 'waiting_user' && checkpointStages(projection, run.id).inputRequest?.kind === 'publication_selection'
      ? { waitingFor: 'publication_selection' as const } : {}),
    status: run.status,
    displayInstruction,
    startedAt: run.startedAt,
    completedAt: run.completedAt,
    stopReason: run.stopReason,
    modelRequests: budgetUsage.modelRequests,
    maxModelRequests: run.budget.maxModelRequests,
    toolCalls: budgetUsage.toolCalls,
    maxToolCalls: run.budget.maxToolCalls,
    totalTokens: run.usage.totalTokens,
    stages,
    completedStages,
    totalStages: formalStages.length,
    publicationReady:
      run.status === "completed" &&
      state.get("fact_check") === "completed" &&
      passedFactSnapshotId !== null && passedFactSnapshotId === projection.factCheck.currentSnapshotId &&
      projection.factCheck.status === "passed",
  };
}

function conversationRetryStaleness(
  projection: WritingProjectProjection,
  run: RunRecord,
): { readonly stale: boolean; readonly message?: string } {
  const start = projection.events.find(event => event.runId === run.id && event.type === 'run.started');
  if (!start) {
    return { stale: true, message: '缺少原始启动记录，已拦截旧重试以保护当前稿件，请重新确认目标。' };
  }
  const purpose = start.payload.purpose;
  const startSeq = start.projectSeq;
  if (purpose === 'writing-pack:author-conversation') {
    const expectedFromStart = typeof start.payload.expectedBodyVersionId === 'string'
      ? start.payload.expectedBodyVersionId
      : start.payload.expectedBodyVersionId === null
        ? null
        : undefined;
    const baselineBodyVersion = expectedFromStart !== undefined
      ? (expectedFromStart === null ? null : projection.bodyVersions.find(v => v.id === expectedFromStart) ?? null)
      : projection.bodyVersions.filter(v => v.createdEventSeq <= startSeq).at(-1) ?? null;
    const baselineBodyId = expectedFromStart !== undefined ? expectedFromStart : (baselineBodyVersion?.id ?? null);
    const currentBodyVersion = projection.bodyVersions.at(-1) ?? null;
    const currentBodyId = projection.currentBody?.id ?? currentBodyVersion?.id ?? null;
    if (baselineBodyId !== currentBodyId) {
      // Distinguish A7 (this exact failed turn already committed its own body version)
      // from A1 (the author or another operation saved a newer body version afterward).
      const committedByThisRun = currentBodyVersion?.actor.kind === 'agent' && currentBodyVersion.actor.runId === run.id;
      if (!committedByThisRun) {
        const baseOrdinal = baselineBodyId ? projection.bodyVersions.findIndex(v => v.id === baselineBodyId) + 1 : 0;
        const currentOrdinal = currentBodyId ? projection.bodyVersions.findIndex(v => v.id === currentBodyId) + 1 : 0;
        const detail = baseOrdinal > 0 && currentOrdinal > 0
          ? `当前正文已更新为第 ${currentOrdinal} 版（原请求发于第 ${baseOrdinal} 版）`
          : '当前正文已发生变化';
        return {
          stale: true,
          message: `${detail}，已拦截旧重试以保护新稿。原指令仍保留在对话中，请确认目标后重新说明。`,
        };
      }
    }
    if (projection.brief && projection.brief.createdEventSeq > startSeq &&
        !(projection.brief.actor.kind === 'agent' && projection.brief.actor.runId === run.id)) {
      return {
        stale: true,
        message: '写作简报在本次失败后已更新，已拦截旧重试。原指令仍保留在对话中，请按最新简报重新确认。',
      };
    }
    const publicationChange = !independentOfPublicationChoice(textPayload(start.payload, 'displayInstruction') ?? '') &&
      projection.events.findLast(event =>
        event.projectSeq > startSeq && event.runId !== run.id &&
        (event.type === 'artifact.version_committed' || event.type === 'artifact.rolled_back') &&
        (event.payload.kind === 'title' ||
          (event.payload.kind === 'report' && event.payload.logicalKey === 'author-publication-candidates')));
    if (publicationChange) {
      return {
        stale: true,
        message: publicationChange.payload.kind === 'title'
          ? '发布标题已在本次失败后变更，已拦截旧重试。请按当前标题状态重新操作。'
          : '候选标题已换成新的一组，原来的序号可能指向另一条标题。请从新列表里重新选择。',
      };
    }
    const sessionRuns = new Set(projection.runs.filter(candidate => candidate.sessionId === run.sessionId).map(candidate => candidate.id));
    const priorWait = projection.events.findLast(event =>
      event.projectSeq < startSeq && event.runId !== undefined && event.runId !== null && sessionRuns.has(event.runId) &&
      event.type === 'run.waiting_user' && event.payload.stopReason === 'CO_CREATION_CHECKPOINT');
    if (priorWait?.runId) {
      const checkpointAdvancedLater = projection.events.some(event =>
        event.projectSeq > startSeq && event.runId === priorWait.runId &&
        ((event.type === 'run.resumed' && event.payload.decision !== 'retry_unknown') ||
          event.type === 'run.completed' || event.type === 'run.cancelled'));
      if (checkpointAdvancedLater) {
        return {
          stale: true,
          message: '原待确认阶段已经推进，已拦截旧重试，未改动当前进度。',
        };
      }
    }
    return { stale: false };
  }
  if (purpose === 'writing-pack:intake') {
    if (projection.brief?.brief.confirmationStatus === 'confirmed') {
      return { stale: true, message: '写作简报已确认，已拦截旧的选题重试。' };
    }
    if (projection.brief && projection.brief.createdEventSeq > startSeq &&
        !(projection.brief.actor.kind === 'agent' && projection.brief.actor.runId === run.id)) {
      return { stale: true, message: '写作方案在本次失败后已更新，已拦截旧重试。原要求仍保留在对话中。' };
    }
    return { stale: false };
  }
  return { stale: false };
}

function initialConversation(projection: WritingProjectProjection, operationId: string) {
  const event = projection.events.find(e => e.type === 'run.started' && e.operationId === operationId);
  if (!event || typeof event.payload.runId !== 'string' || typeof event.payload.sessionId !== 'string') return undefined;
  return { runId: event.payload.runId, sessionId: event.payload.sessionId };
}

function commandInput(kind: string, values: readonly string[]): string {
  return JSON.stringify([kind, ...values]);
}

// Only a standalone continuation can retry a stopped assignment. A qualified
// request still goes to the contextual author turn, as do actual decisions.
function plainContinuation(text: string): boolean {
  return /^(?:请|麻烦)?(?:继续(?:下去|下一步|往下(?:写)?|写(?:下去)?|处理)?|接着(?:写|往下写|继续)|重试(?:这一步)?)(?:吧|一下)?[。！!\s]*$/u.test(text.trim());
}

// Older clients could start a separate discussion on "continue" after a
// failed assignment. Its exhausted tool loop has no decision of its own.
function redundantContinuation(projection: WritingProjectProjection, run: RunRecord): boolean {
  if (run.status !== 'budget_exhausted') return false;
  const start = projection.events.find(e => e.runId === run.id && e.type === 'run.started');
  if (!start || start.payload.purpose !== 'writing-pack:author-conversation' ||
      !plainContinuation(textPayload(start.payload, 'displayInstruction') ?? '')) return false;
  const before = projection.events.findLast(e => e.projectSeq < start.projectSeq && e.runId !== null);
  if (before?.type !== 'run.failed') return false;
  const draft = projection.runs.find(r => r.id === before.runId && r.sessionId === run.sessionId);
  if (!draft || !retryableWritingFailure({ ...draft, status: 'failed', stopReason: textPayload(before.payload, 'stopReason') },
      projection.events.filter(e => e.runId === draft.id && e.projectSeq <= before.projectSeq))) return false;
  return !projection.events.some(e => e.runId === run.id && e.type === 'tool.completed' &&
    typeof successfulToolResult(e.payload)?.reply === 'string');
}

function savedMessageReceipt(projection: WritingProjectProjection, owner: MessageOwner, body: string, operationId: string): MessageReceipt | null {
  const event = projection.events.find(event =>
    (event.type === 'run.started' && event.operationId === operationId) ||
    (event.type === 'run.resumed' && event.operationId === `${operationId}:answer`));
  if (!event) return null;
  const run = projection.runs.find(run => run.id === event.runId);
  if (!run || (owner.sessionId && run.sessionId !== owner.sessionId) || (event.payload.resumeMessage ?? event.payload.displayInstruction) !== body) {
    throw new Error('IDEMPOTENCY_KEY_REUSED');
  }
  return { runId: run.id, sessionId: run.sessionId };
}

function mutationValue<T>(result: MutationResult<T>): T {
  if (result.ok) return result.result;
  return throwMutation(result);
}

function throwMutation<T>(
  result: Extract<MutationResult<T>, { ok: false }>,
): never {
  const blockId = result.code === 'LOCK_CONFLICT' && typeof result.details?.blockId === 'string'
    ? result.details.blockId
    : undefined;
  throw Object.assign(new Error(result.message), { code: result.code }, blockId === undefined ? {} : { blockId });
}

function actorLabel(actor: WritingProjectProjection["bodyVersions"][number]["actor"]): string {
  if (actor.kind === "user") return "用户";
  if (actor.kind === "agent") return "Writing Agent";
  if (actor.kind === "legacy_import") return "旧数据导入";
  return "本地运行时";
}

function readableEvidenceContent(content: string): string {
  try {
    const parsed = JSON.parse(content) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return content;
    }
    const ledger = parsed as Readonly<Record<string, unknown>>;
    const sections: string[] = [];
    if (typeof ledger.notes === "string" && ledger.notes.trim().length > 0) {
      sections.push(ledger.notes.trim());
    }
    if (Array.isArray(ledger.claims) && ledger.claims.length > 0) {
      const lines = ledger.claims.map((entry, index) => {
        if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
          return `- 证据 ${index + 1}：${String(entry)}`;
        }
        const claim = entry as Readonly<Record<string, unknown>>;
        const statement = [claim.claimText, claim.claim, claim.statement, claim.summary]
          .find((value) => typeof value === "string" && value.trim().length > 0);
        const source = [claim.sourceReference, claim.source, claim.url]
          .find((value) => typeof value === "string" && value.trim().length > 0);
        const statementText = typeof statement === "string"
          ? statement.trim()
          : `证据 ${index + 1}`;
        return typeof source === "string"
          ? `- ${statementText}\n  来源：${source.trim()}`
          : `- ${statementText}`;
      });
      sections.push(`已整理证据\n${lines.join("\n")}`);
    }
    return sections.length > 0 ? sections.join("\n\n") : "本次研究没有形成外部事实条目。";
  } catch {
    return content;
  }
}

function savedResearchLedger(artifact: WritingProjectProjection['workflowArtifacts'][number], events: WritingProjectProjection['events']): ResearchLedgerView | null {
  try {
    const data = JSON.parse(artifact.content) as Readonly<Record<string, unknown>> | null;
    if (!data || !Array.isArray(data.claims)) return null;
    type Claim = ResearchLedgerView['sources'][number]['claims'][number];
    const sources = new Map<string, Omit<ResearchLedgerView['sources'][number], 'claims'> & { claims: Claim[] }>();
    for (const value of data.claims) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      const rawTitle = textPayload(value, 'source_title') ?? '';
      const rawPublisher = textPayload(value, 'source_publisher') ?? '';
      const point = researchSourceDisplayText(textPayload(value, 'claim_text') ?? textPayload(value, 'claimText') ?? '');
      const quote = researchSourceDisplayText(textPayload(value, 'source_quote') ?? '');
      const { titleZh, quoteZh } = readResearchDisplayTranslation({
        titleZh: researchSourceDisplayText(textPayload(value, 'titleZh') ?? ''),
        quoteZh: researchSourceDisplayText(textPayload(value, 'quoteZh') ?? ''),
      });
      if (!point && !quote) continue;
      const rawUrl = textPayload(value, 'source_url') ?? textPayload(value, 'sourceReference') ?? textPayload(value, 'url');
      const url = sourceWebAddress(rawUrl);
      const title = researchSourceDisplayText(rawTitle) || (url ? new URL(url).hostname : '未记录来源标题');
      const publisher = researchSourceDisplayText(rawPublisher);
      const key = url ?? JSON.stringify([rawTitle, rawPublisher]);
      const source = sources.get(key) ?? { title, publisher, url, claims: [] };
      if (titleZh && !source.titleZh) source.titleZh = titleZh;
      source.claims.push({ id: textPayload(value, 'evidence_id') ?? String(source.claims.length + 1),
        point, quote, ...(quoteZh ? { quoteZh } : {}), boundary: researchSourceDisplayText(textPayload(value, 'use_boundary') ?? ''),
        ...(url && textPayload(value, 'verification_status') === 'search_excerpt' ? { isPublicSearchExcerpt: true as const } : {}) });
      sources.set(key, source);
    }
    const searches = researchSearchesForLedger(events, artifact);
    return { versionId: artifact.id, sources: [...sources.values()], notes: textPayload(data, 'notes') ?? '', ...(searches.length ? { searches } : {}) };
  } catch {
    return null;
  }
}

const PROCESS_ARTIFACT_LABELS = {
  research: "研究与证据",
  outline: "文章提纲",
  review_editor: "编辑审校",
  review_publish: "发布审校",
  review_reader: "读者试读",
} as const;

function workflowArtifactView(
  artifact: WritingProjectProjection["workflowArtifacts"][number],
): WorkflowArtifactView | null {
  const runId = artifact.actor.kind === "agent" ? artifact.actor.runId : null;
  if (artifact.kind === "evidence") {
    return {
      id: artifact.id,
      kind: "evidence",
      stage: "research",
      label: PROCESS_ARTIFACT_LABELS.research,
      content: readableEvidenceContent(artifact.content),
      createdAt: artifact.createdAt,
      runId,
      bodyVersionId: null,
    };
  }
  if (artifact.kind === "outline") {
    return {
      id: artifact.id,
      kind: "outline",
      stage: "outline",
      label: PROCESS_ARTIFACT_LABELS.outline,
      content: artifact.displayContent ?? artifact.content,
      createdAt: artifact.createdAt,
      runId,
      bodyVersionId: null,
    };
  }
  if (artifact.kind !== "review") return null;

  const logicalStage = artifact.logicalKey.split(":", 1)[0];
  const fallbackStage = logicalStage === "review_editor" ||
    logicalStage === "review_publish" ||
    logicalStage === "review_reader"
    ? logicalStage
    : null;
  try {
    const parsed = JSON.parse(artifact.content) as Readonly<Record<string, unknown>>;
    const reviewType = parsed.reviewType;
    const stage = reviewType === "review_editor" ||
      reviewType === "review_publish" ||
      reviewType === "review_reader"
      ? reviewType
      : fallbackStage;
    if (stage === null) return null;
    return {
      id: artifact.id,
      kind: "review",
      stage,
      label: PROCESS_ARTIFACT_LABELS[stage],
      content: typeof parsed.content === "string" ? parsed.content : artifact.content,
      createdAt: artifact.createdAt,
      runId: typeof parsed.runId === "string" ? parsed.runId : runId,
      bodyVersionId:
        typeof parsed.bodyVersionId === "string" ? parsed.bodyVersionId : null,
    };
  } catch {
    if (fallbackStage === null) return null;
    return {
      id: artifact.id,
      kind: "review",
      stage: fallbackStage,
      label: PROCESS_ARTIFACT_LABELS[fallbackStage],
      content: artifact.content,
      createdAt: artifact.createdAt,
      runId,
      bodyVersionId: null,
    };
  }
}

function deliveryExportView(
  record: WritingProjectProjection["exports"][number],
): DeliveryExportView {
  return {
    id: record.id,
    operationId: record.operationId,
    mode: record.mode,
    format: record.format,
    state: record.state,
    bodyVersionId: record.bodyVersionId,
    factSnapshotId: record.factSnapshotId,
    gateStatus: record.gateStatus,
    relativePath: record.relativePath,
    manifestRelativePath: record.manifestRelativePath,
    contentHash: record.contentHash,
    createdAt: record.createdAt,
    completedAt: record.completedAt,
  };
}

export class ApplicationClientBridge implements ClientBridge {
  readonly #service: WritingApplicationService;
  readonly #workspaceId: string;
  readonly #model: ApplicationBridgeModelConfig;
  readonly #clientBuild: string;
  readonly #runtimeBuild: string;
  readonly #pollIntervalMs: number;
  readonly #operationIdFactory: () => string;
  readonly #uiSettingsPersistence: UiSettingsPersistence | null;
  readonly #startupNotices: readonly string[];
  readonly #listeners = new Set<() => void>();
  readonly #commands = new Map<string, CachedCommand<unknown>>();
  #snapshot: BridgeSnapshot;
  #pollTimer: ReturnType<typeof setInterval> | null = null;
  #navigationByProject = new Map<string, ProjectNavigation>();
  #lastWorkspaceToken: string | undefined;
  #lastLiveRefreshAt = 0;
  #disposed = false;
  #handoffError: { projectId: string; error: NonNullable<BridgeSnapshot['lastError']> } | null = null;

  constructor(options: ApplicationBridgeOptions) {
    this.#service = options.service;
    this.#workspaceId = options.workspaceId.trim();
    if (this.#workspaceId.length === 0) throw new Error("WORKSPACE_ID_REQUIRED");
    this.#model = options.model;
    this.#clientBuild = options.clientBuild ?? "wa-web-v4";
    this.#runtimeBuild = options.runtimeBuild ?? "writing-runtime-v1";
    this.#pollIntervalMs = options.pollIntervalMs ?? 100;
    this.#operationIdFactory =
      options.operationIdFactory ?? (() => globalThis.crypto.randomUUID());
    this.#uiSettingsPersistence = options.uiSettingsPersistence ?? null;
    this.#startupNotices = options.startupNotices ?? [];
    const persistedSettings = this.#uiSettingsPersistence?.load() ?? null;
    const initialTheme = persistedSettings?.theme ?? "paper";
    const initialContentFontSize = persistedSettings?.contentFontSize ?? 14;
    if (!(["light", "dark", "system", "paper"] as const).includes(initialTheme)) {
      throw new Error("THEME_INVALID");
    }
    if (![13, 14, 16].includes(initialContentFontSize)) {
      throw new Error("CONTENT_FONT_SIZE_INVALID");
    }
    this.#snapshot = this.#buildSnapshot(
      options.initialProjectId ?? "",
      options.initialSessionId,
      options.initialGeneration ?? 1,
      1,
      {
        theme: initialTheme,
        language: "zh-CN",
        contentFontSize: initialContentFontSize,
        providerLabel: this.#model.providerLabel,
        credentialReference: this.#model.credentialReference,
      },
      null,
    );
    // Recover committed decisions even when the previous page/process disappeared.
    // Keep this command outside the pure snapshot projection.
    if (!options.deferHandoffsUntilRefresh) this.#service.continuePendingHandoffs(this.#model);
  }

  async handshake(): Promise<BridgeHandshake> {
    return {
      protocolVersion: UI_BRIDGE_PROTOCOL_VERSION,
      clientBuild: this.#clientBuild,
      runtimeBuild: this.#runtimeBuild,
      capabilities: [
        "snapshot.persisted",
        "run.trace-detail",
        "events.project-seq-replay",
        "project.select",
        "session.select",
        "project.create",
        "brief.update",
        "run.start",
        "run.cancel",
        "run.resume",
        "fact-check.run",
        "revision.propose",
        "revision.accept",
        "revision.reject",
        "body.save",
        "body.block-lock",
        "body.rollback",
        "fact-check.current-snapshot",
        "provenance.query",
        "export.working-copy",
        "export.publication.txt",
        "export.publication.html",
        "settings.persisted",
      ],
      mock: false,
      persistsUserProjects: true,
      workspaceId: this.#workspaceId,
    };
  }

  getSnapshot = (): BridgeSnapshot => this.#snapshot;

  readonly #researchTranslations = new Map<string, Promise<ResearchTranslationResult>>();

  async translateResearchLedger(input: ResearchTranslationRequest): Promise<ResearchTranslationResult> {
    const { selectedSessionId, timelineBySession } = this.#snapshot;
    if (this.#disposed || !selectedSessionId || typeof input?.versionId !== 'string' || !input.versionId || input.versionId.length > 512 ||
        (input.evidenceId !== undefined && (typeof input.evidenceId !== 'string' || !input.evidenceId || input.evidenceId.length > 512))) {
      throw new Error('RESEARCH_DISPLAY_TRANSLATION_INVALID');
    }
    const { versionId, evidenceId } = input;
    const ledger = timelineBySession[selectedSessionId]?.flatMap(item => item.kind === 'message' && item.researchLedger ? [item.researchLedger] : [])
      .find(item => item.versionId === versionId);
    if (!ledger || (evidenceId && !ledger.sources.some(source => source.claims.some(claim => claim.id === evidenceId)))) {
      throw new Error('RESEARCH_DISPLAY_TRANSLATION_INVALID');
    }
    const originals = ledger.sources.flatMap(source => {
      const eligible = source.claims.filter(claim => evidenceId ? claim.id === evidenceId : claim.isPublicSearchExcerpt);
      return eligible.map((claim, index) => ({
        id: claim.id,
        ...(!index && !source.titleZh && needsResearchTranslation(source.title) ? { title: source.title.slice(0, 320) } : {}),
        ...(!claim.quoteZh && needsResearchTranslation(claim.quote) ? { quote: claim.quote.slice(0, RESEARCH_DISPLAY_SOURCE_MAX) } : {}),
      })).filter(row => row.title || row.quote);
    }).slice(0, 12);
    if (!originals.length) return {};
    const key = JSON.stringify([versionId, evidenceId ?? null]);
    const existing = this.#researchTranslations.get(key);
    if (existing) return existing;
    if (this.#researchTranslations.size >= 80) this.#researchTranslations.delete(this.#researchTranslations.keys().next().value!);
    const result = this.#service.translateResearchLedger(originals, this.#model.model)
      .catch(error => { if (this.#researchTranslations.get(key) === result) this.#researchTranslations.delete(key); throw error; });
    this.#researchTranslations.set(key, result);
    return result;
  }

  async getRunTraceDetail(input: RunTraceDetailInput): Promise<RunTraceDetail> {
    if (this.#disposed) throw new Error('BRIDGE_DISPOSED');
    if (!input || [input.projectId, input.sessionId, input.runId, input.stepId].some(value => typeof value !== 'string' || !value || value.length > 512)) {
      throw new Error('TRACE_SELECTION_INVALID');
    }
    if (input.projectId !== this.#snapshot.selectedProjectId || input.sessionId !== this.#snapshot.selectedSessionId) {
      throw new Error('TRACE_SCOPE_MISMATCH');
    }
    return runTraceDetail(this.#service.getRunTraceSource(input));
  }

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    if (this.#pollTimer === null) {
      this.#pollTimer = setInterval(() => {
        void this.#refreshWhenDirty();
      }, this.#pollIntervalMs);
    }
    return () => {
      this.#listeners.delete(listener);
      if (this.#listeners.size === 0 && this.#pollTimer !== null) {
        clearInterval(this.#pollTimer);
        this.#pollTimer = null;
      }
    };
  };

  // Idle ticks only probe for changes. A changed project refreshes its sidebar
  // summary, and the selected project supplies the full conversation.
  //
  async #refreshWhenDirty(): Promise<void> {
    if (this.#disposed) return;
    try {
      if (this.#snapshot.connection === "offline") {
        await this.refresh();
        return;
      }
      const token = this.#service.getWorkspaceChangeToken();
      if (token === undefined || token !== this.#lastWorkspaceToken) {
        const projects = this.#service.listProjects();
        if (projects.length !== this.#navigationByProject.size || projects.some(project => {
          const known = this.#navigationByProject.get(project.id);
          return !known || known.summary.revision !== project.revision ||
            this.#service.hasProjectEventsAfter(project.id, known.eventSequence);
        })) {
          await this.refresh();
          return;
        }
        this.#lastWorkspaceToken = token;
      }
      // The model preview can change without a write to SQLite.
      const snapshot = this.#snapshot;
      const runId = snapshot.activeRunId;
      const now = Date.now();
      if (runId === null || !snapshot.selectedProjectId || !snapshot.selectedSessionId || now - this.#lastLiveRefreshAt < 200) return;
      this.#lastLiveRefreshAt = now;
      const liveReply = this.#service.getLiveReply(snapshot.selectedProjectId, snapshot.selectedSessionId, runId);
      const liveActivity = this.#service.getLiveActivity(snapshot.selectedProjectId, snapshot.selectedSessionId, runId);
      if (JSON.stringify([liveReply, liveActivity]) === JSON.stringify([snapshot.liveReply, snapshot.liveActivity])) return;
      // A change to the live preview doesn't change any saved project data.
      this.#replace({ ...snapshot, revision: snapshot.revision + 1, liveReply, liveActivity }, true);
    } catch {
      await this.refresh();
    }
  }

  async recheckProject(projectId: string): Promise<void> {
    this.#ensureLive();
    if (projectId !== this.#snapshot.selectedProjectId) throw new Error('PROJECT_SELECTION_REQUIRED');
    this.#service.recheckProject(projectId);
    await this.refresh();
  }

  async selectProject(projectId: string): Promise<void> {
    this.#ensureLive();
    const normalizedProjectId = projectId.trim();
    if (normalizedProjectId.length === 0) throw new Error("PROJECT_SELECTION_REQUIRED");
    if (!this.#service.listProjects().some(project => project.id === normalizedProjectId)) throw new Error("PROJECT_NOT_FOUND");
    this.#replace(
      this.#buildSnapshot(
        normalizedProjectId,
        null,
        this.#snapshot.generation + 1,
        this.#snapshot.revision + 1,
        this.#snapshot.settings,
        null,
      ),
      true,
    );
  }

  async selectSession(projectId: string, sessionId: string): Promise<void> {
    this.#ensureLive();
    const projection = this.#service.getProjectProjection(projectId);
    if (!projection.sessions.some((session) => session.id === sessionId)) {
      throw new Error("SESSION_SCOPE_MISMATCH");
    }
    this.#replace(
      this.#buildSnapshot(
        projectId,
        sessionId,
        this.#snapshot.generation + 1,
        this.#snapshot.revision + 1,
        this.#snapshot.settings,
        null,
        projection,
      ),
      true,
    );
  }

  async updateSettings(
    patch: Partial<Pick<UiSettings, "theme" | "contentFontSize">>,
  ): Promise<void> {
    this.#ensureLive();
    const contentFontSize =
      patch.contentFontSize ?? this.#snapshot.settings.contentFontSize;
    if (![13, 14, 16].includes(contentFontSize)) {
      throw new Error("CONTENT_FONT_SIZE_INVALID");
    }
    const theme = patch.theme ?? this.#snapshot.settings.theme;
    if (!(["light", "dark", "system", "paper"] as const).includes(theme)) {
      throw new Error("THEME_INVALID");
    }
    this.#uiSettingsPersistence?.save({ theme, contentFontSize });
    this.#replace(
      {
        ...this.#snapshot,
        revision: this.#snapshot.revision + 1,
        settings: { ...this.#snapshot.settings, theme, contentFontSize },
      },
      true,
    );
  }

  async createProject(
    input: CreateProjectInput,
    options: BridgeCommandOptions = {},
  ): Promise<{ projectId: string }> {
    this.#ensureLive();
    const operationId = options.operationId ?? this.#operationIdFactory();
    const projectId = `project:${operationId}`;
    return this.#once(
      operationId,
      "project.create",
      commandInput("project.create", [JSON.stringify(input)]),
      async () => {
        const actor = { kind: "user", id: "local-ui" } as const;
        mutationValue(this.#service.createProject({
          operationId: `${operationId}:project`,
          projectId,
          name: input.name,
          nameSource: "manual",
          mode: input.mode,
          actor,
        }));
        let projectRevision = 0;
        const materialIds: string[] = [];
        const firsthandMaterialIds: string[] = [];
        for (const [index, material] of input.materials.entries()) {
          const materialId = `material:${operationId}:${index + 1}`;
          const imported = this.#service.importMaterial({
            operationId: `${operationId}:material:${index + 1}`,
            projectId,
            expectedProjectRevision: projectRevision,
            materialId,
            displayName: material.name,
            sourceKind: material.sourceKind,
            sourceReference: material.sourceReference,
            role: material.role,
            trustLabel:
              material.sourceKind === "web_snapshot"
                ? "external_untrusted"
                : "user_provided_untrusted",
            permissionScope: "project_only",
            content: material.content,
            actor,
          });
          if (!imported.ok) throwMutation(imported);
          const importedValue = imported.result;
          projectRevision = imported.projectRevision;
          materialIds.push(materialId);
          if (material.role === "user_firsthand") {
            firsthandMaterialIds.push(materialId);
          }
          void importedValue;
        }
        const savedBrief = this.#service.saveWritingBrief({
          operationId: `${operationId}:brief`,
          projectId,
          expectedProjectRevision: projectRevision,
          baseVersionId: null,
          brief: {
            schemaVersion: 1,
            topic: input.topic,
            genre: input.genre,
            audience: input.audience,
            lengthTarget: { targetCharacters: input.targetCharacters },
            materialIds,
            constraints: [...input.constraints],
            interactionMode: input.interactionMode,
            authorAuthorization: {
              voice: input.authorVoice,
              styleReference: input.styleReference,
              styleDecision: input.styleDecision,
              directionDecision: input.directionDecision,
              firsthandMaterialIds,
            },
            platform: input.platform,
            publicationGoal: input.publicationGoal,
            confirmationStatus: "tentative",
          },
          actor,
        });
        if (!savedBrief.ok) mutationValue(savedBrief);
        mutationValue(this.#service.recordDecision({
          operationId: `${operationId}:decision`,
          projectId,
          expectedProjectRevision: savedBrief.ok ? savedBrief.projectRevision : 0,
          decisionId: `decision:${operationId}`,
          type: "brief",
          value: {
            confirmationStatus: "tentative",
            styleDecision: input.styleDecision,
            directionDecision: input.directionDecision,
          },
          scope: "current_article",
          sourceEventId: null,
          actor,
        }));
        this.#replace(
          this.#buildSnapshot(
            projectId,
            "",
            this.#snapshot.generation + 1,
            this.#snapshot.revision + 1,
            this.#snapshot.settings,
            null,
          ),
          true,
        );
        return { projectId };
      },
    );
  }

  async renameProject(
    projectId: string,
    name: string,
    options: BridgeCommandOptions = {},
  ): Promise<void> {
    this.#ensureLive();
    if (!this.#service.tryProjectProjection(projectId) || this.#service.getProjectReadIssue(projectId)) {
      throw Object.assign(new Error('当前会话数据无法读取，请先导出原始数据并修复。'), { code: 'PROJECT_DATA_UNREADABLE' });
    }
    const normalizedName = name.trim();
    if (!normalizedName || Array.from(normalizedName).length > 60) throw new Error("PROJECT_NAME_INVALID");
    const operationId = options.operationId ?? this.#operationIdFactory();
    await this.#once(
      operationId,
      "project.rename",
      commandInput("project.rename", [projectId, normalizedName]),
      async () => {
        mutationValue(this.#service.renameProject({
          operationId: `${operationId}:project-name`,
          projectId,
          name: normalizedName,
          source: "manual",
          actor: { kind: "user", id: "local-ui" },
        }));
        this.#replace(this.#buildSnapshot(
          this.#snapshot.selectedProjectId,
          this.#snapshot.selectedSessionId,
          this.#snapshot.generation + 1,
          this.#snapshot.revision + 1,
          this.#snapshot.settings,
          null,
        ), true);
      },
    );
  }

  async updateBrief(
    input: UpdateBriefInput,
    options: BridgeCommandOptions = {},
  ): Promise<void> {
    this.#ensureLive();
    const operationId = options.operationId ?? this.#operationIdFactory();
    await this.#once(
      operationId,
      "brief.update",
      commandInput("brief.update", [this.#snapshot.selectedProjectId, JSON.stringify(input)]),
      async () => {
        const projectId = this.#snapshot.selectedProjectId;
        if (projectId.length === 0) throw new Error("PROJECT_SELECTION_REQUIRED");
        const projection = this.#service.getProjectProjection(projectId);
        if (projection.brief === null) throw new Error("WRITING_BRIEF_REQUIRED");
        if (projection.runs.some((run) => ACTIVE_STATUSES.has(run.status))) {
          throw new Error("RUN_ALREADY_ACTIVE");
        }
        const current = projection.brief.brief;
        const actor = { kind: "user", id: "local-ui" } as const;
        const saved = this.#service.saveWritingBrief({
          operationId: `${operationId}:brief`,
          projectId,
          expectedProjectRevision: projection.project.revision,
          baseVersionId: projection.brief.id,
          brief: {
            ...current,
            topic: input.topic,
            genre: input.genre,
            audience: input.audience,
            lengthTarget: { targetCharacters: input.targetCharacters },
            constraints: [...input.constraints],
            interactionMode: input.interactionMode,
            authorAuthorization: {
              ...current.authorAuthorization,
              voice: input.authorVoice,
              styleReference: input.styleReference,
              styleDecision: input.styleDecision,
              directionDecision: input.directionDecision,
            },
            platform: input.platform,
            publicationGoal: input.publicationGoal,
            confirmationStatus: "tentative",
          },
          actor,
        });
        if (!saved.ok) throwMutation(saved);
        mutationValue(this.#service.recordDecision({
          operationId: `${operationId}:decision`,
          projectId,
          expectedProjectRevision: saved.projectRevision,
          decisionId: `decision:${operationId}`,
          type: "brief",
          value: {
            confirmationStatus: "tentative",
            styleDecision: input.styleDecision,
            directionDecision: input.directionDecision,
          },
          scope: "current_article",
          sourceEventId: null,
          actor,
        }));
        this.#replace(
          this.#buildSnapshot(
            projectId,
            this.#snapshot.selectedSessionId,
            this.#snapshot.generation + 1,
            this.#snapshot.revision + 1,
            this.#snapshot.settings,
            null,
          ),
          true,
        );
      },
    );
  }

  async confirmBrief(options: BridgeCommandOptions = {}): Promise<void> {
    this.#ensureLive();
    const operationId = options.operationId ?? this.#operationIdFactory();
    await this.#once(
      operationId,
      "brief.confirm",
      commandInput("brief.confirm", [this.#snapshot.selectedProjectId]),
      async () => {
        const projectId = this.#snapshot.selectedProjectId;
        if (projectId.length === 0) throw new Error("PROJECT_SELECTION_REQUIRED");
        const projection = this.#service.getProjectProjection(projectId);
        if (projection.brief === null) throw new Error("WRITING_BRIEF_REQUIRED");
        const current = projection.brief.brief;
        const directionDecision =
          current.authorAuthorization.directionDecision === "tentative"
            ? "user_confirmed"
            : current.authorAuthorization.directionDecision;
        const actor = { kind: "user", id: "local-ui" } as const;
        const saved = this.#service.saveWritingBrief({
          operationId: `${operationId}:brief`,
          projectId,
          expectedProjectRevision: projection.project.revision,
          baseVersionId: projection.brief.id,
          brief: {
            ...current,
            authorAuthorization: {
              ...current.authorAuthorization,
              directionDecision,
            },
            confirmationStatus: "confirmed",
          },
          actor,
        });
        if (!saved.ok) throwMutation(saved);
        mutationValue(this.#service.recordDecision({
          operationId: `${operationId}:decision`,
          projectId,
          expectedProjectRevision: saved.projectRevision,
          decisionId: `decision:${operationId}`,
          type: "brief",
          value: {
            confirmationStatus: "confirmed",
            styleDecision: current.authorAuthorization.styleDecision,
            directionDecision,
          },
          scope: "current_article",
          sourceEventId: null,
          actor,
        }));
        this.#replace(
          this.#buildSnapshot(
            projectId,
            this.#snapshot.selectedSessionId,
            this.#snapshot.generation + 1,
            this.#snapshot.revision + 1,
            this.#snapshot.settings,
            null,
          ),
          true,
        );
      },
    );
  }

  async readerLibrary(command: ReaderLibraryCommand) {
    this.#ensureLive();
    return this.#service.readerLibrary(command);
  }

  readonly rolePrompts = rolePromptLibrary(async command => {
    this.#ensureLive();
    if (command.action === 'usage' && (command.projectId !== this.#snapshot.selectedProjectId ||
      command.sessionId !== this.#snapshot.selectedSessionId)) throw new Error('TRACE_SCOPE_MISMATCH');
    return this.#service.rolePromptLibrary(command);
  });

  async startConversation(text: string, options: BridgeCommandOptions = {}): Promise<{ runId: string }> {
    this.#ensureLive();
    const body = text.trim();
    if (!body) throw new Error('EMPTY_MESSAGE');
    if (body.length > 20_000) throw new Error('MESSAGE_TOO_LONG');
    const operationId = options.operationId ?? this.#operationIdFactory();
    const style = options.styleSelection;
    const readerSelection = ReaderGroupIdSchema.optional().safeParse(options.readerGroupId);
    if (!readerSelection.success) throw new Error('READER_GROUP_INPUT_INVALID');
    const readerGroupId = readerSelection.data;
    const input = commandInput('conversation.start', [body, JSON.stringify(style ? { id: style.id, version: style.version } : null),
      ...(readerGroupId === undefined ? [] : [readerGroupId])]);
    return this.#once(operationId, 'conversation.start', input, async () => {
      const projectId = `project:${operationId}`;
      const conversationInputHash = createHash('sha256').update(input).digest('hex');
      if (this.#service.listProjects().some(project => project.id === projectId)) {
        const projection = this.#service.getProjectProjection(projectId);
        const created = projection.events.find(event => event.type === 'project.created');
        const receipt = initialConversation(projection, operationId);
        if (created?.payload.conversationInputHash && created.payload.conversationInputHash !== conversationInputHash) throw new Error('IDEMPOTENCY_KEY_REUSED');
        if (!receipt) throw new Error('PROJECT_CREATE_ALREADY_SAVED');
        const started = projection.events.find(event => event.type === 'run.started' && event.operationId === operationId);
        if (started?.payload.displayInstruction !== body) throw new Error('IDEMPOTENCY_KEY_REUSED');
        await this.selectSession(projectId, receipt.sessionId);
        return { runId: receipt.runId };
      }
      this.#requireModelConfiguration();
      if (options.styleSelection !== undefined) this.#service.resolveStyleSelection(options.styleSelection);
      mutationValue(this.#service.createProject({ operationId: `${operationId}:project`, projectId,
        name: '新创作', nameSource: 'placeholder', conversationInputHash, mode: 'deep', actor: { kind: 'user', id: 'local-ui' },
        ...(readerGroupId === undefined ? {} : { readerGroupId }) }));
      if (options.styleSelection !== undefined) this.#service.selectProjectStyle(projectId, options.styleSelection, `${operationId}:style`);
      this.#replace(this.#buildSnapshot(projectId, null, this.#snapshot.generation + 1,
        this.#snapshot.revision + 1, this.#snapshot.settings, null), true);
      return this.#startIntake(projectId, undefined, body, operationId);
    });
  }

  async confirmConversation(proposalVersionId: string, options: BridgeCommandOptions = {}): Promise<{ runId: string }> {
    this.#ensureLive();
    const projectId = this.#snapshot.selectedProjectId;
    const operationId = options.operationId ?? this.#operationIdFactory();
    return this.#once(operationId, 'conversation.confirm', commandInput('conversation.confirm', [projectId, proposalVersionId]), async () => {
      if (!projectId) throw new Error('PROJECT_SELECTION_REQUIRED');
      this.#requireModelConfiguration();
      const projection = this.#service.getProjectProjection(projectId);
      if (projection.runs.some(run => ACTIVE_STATUSES.has(run.status))) throw new Error('RUN_ALREADY_ACTIVE');
      const state = this.#service.confirmConversationBrief(projectId, proposalVersionId, operationId);
      const handoff = this.#service.continuePendingHandoffs(this.#model).find(item => item.sourceId === state.stateArtifactVersionId);
      await this.refresh();
      if (!handoff) throw new Error(this.#service.getHandoffError(projectId, state.sessionId ?? this.#snapshot.selectedSessionId)?.code ?? 'CONVERSATION_HANDOFF_FAILED');
      return { runId: handoff.runId };
    });
  }

  #startConfirmedWriting(projectId: string, sessionId: string, instruction: string, operationId: string): { runId: string } {
    const projection = this.#service.getProjectProjection(projectId);
    if (projection.brief?.brief.confirmationStatus !== 'confirmed') throw new Error('WRITING_BRIEF_NOT_CONFIRMED');
    const budget = budgetForProject(this.#model.budget, projection.project.mode);
    const handle = this.#service.startDraft({ projectId, sessionId, expectedProjectRevision: projection.project.revision,
      expectedBriefVersionId: projection.brief.id, model: this.#model.model, parameters: this.#model.parameters,
      userInstruction: `按刚才确认的方向继续：${instruction}`, operationId, ...(budget === undefined ? {} : { budget }) });
    this.#handoffError = null;
    if (this.#snapshot.selectedSessionId === sessionId || this.#snapshot.selectedSessionId === '') this.#refreshStartedRun(projectId, handle.sessionId);
    void handle.result.finally(() => this.refresh()).catch(() => undefined);
    return { runId: handle.runId };
  }

  #refreshStartedRun(projectId: string, sessionId: string): void {
    if (this.#disposed || this.#snapshot.selectedProjectId !== projectId) return;
    this.#replace(this.#buildSnapshot(projectId, sessionId, this.#snapshot.generation,
      this.#snapshot.revision + 1, this.#snapshot.settings, null), true);
  }

  #startIntake(projectId: string, sessionId: string | undefined, body: string, operationId: string, retryDirectionRunId?: string, reuseLastUserTurn?: boolean): { runId: string } {
    const handle = this.#service.startConversationTurn({ projectId,
      ...(retryDirectionRunId ? { retryDirectionRunId } : {}),
      ...(reuseLastUserTurn ? { reuseLastUserTurn: true } : {}),
      ...(sessionId === undefined ? {} : { sessionId }), model: this.#model.model, parameters: this.#model.parameters,
      userInstruction: body, operationId });
    this.#handoffError = null;
    this.#refreshStartedRun(projectId, handle.sessionId);
    void handle.result.finally(() => this.refresh()).catch(() => undefined);
    return { runId: handle.runId };
  }

  #startAuthorReply(projectId: string, sessionId: string, body: string, operationId: string): { runId: string } {
    const handle = this.#service.startAuthorTurn({ projectId, ...(sessionId ? { sessionId } : {}),
      model: this.#model.model, parameters: this.#model.parameters, userInstruction: body, operationId });
    this.#handoffError = null;
    this.#refreshStartedRun(projectId, handle.sessionId);
    void handle.result.finally(() => this.refresh()).catch(() => undefined);
    return { runId: handle.runId };
  }

  async findMessageReceipt(text: string, owner: MessageOwner, operationId: string): Promise<MessageReceipt | null> {
    this.#ensureLive();
    assertMessageProject(this.#snapshot, owner);
    const projection = this.#service.tryProjectProjection(owner.projectId);
    if (!projection || this.#service.getProjectReadIssue(owner.projectId)) throw new Error('PROJECT_DATA_UNREADABLE');
    return savedMessageReceipt(projection, owner, text.trim(), operationId);
  }

  async sendMessage(
    text: string,
    options: BridgeCommandOptions = {},
  ): Promise<{ runId: string }> {
    const owner = options.owner ?? messageOwner(this.#snapshot);
    assertPossibleMessageReplay(this.#snapshot, owner, options.operationId);
    this.#ensureLive();
    const body = text.trim();
    if (body.length === 0) throw new Error("EMPTY_MESSAGE");
    if (body.length > 20_000) throw new Error('MESSAGE_TOO_LONG');
    if (this.#snapshot.selectedProjectId.length === 0) return this.startConversation(body, options);
    const operationId = options.operationId ?? this.#operationIdFactory();
    if (owner.sessionId !== this.#snapshot.selectedSessionId) {
      // The first message may have created a session before the sender saw its acknowledgement.
      const receipt = await this.findMessageReceipt(body, owner, operationId);
      if (receipt?.sessionId === this.#snapshot.selectedSessionId && owner.projectId === this.#snapshot.selectedProjectId) {
        return { runId: receipt.runId };
      }
      assertMessageOwner(this.#snapshot, owner);
    }
    return this.#once(
      operationId,
      "run.start",
      commandInput("run.start", [owner.workspaceId, owner.projectId, options.owner === undefined ? 'legacy-session' : owner.sessionId, body, options.styleSelection === undefined ? 'unchanged' : JSON.stringify(options.styleSelection)]),
      async () => {
        assertMessageOwner(this.#snapshot, owner);
        const generation = this.#snapshot.generation;
        const projectId = owner.projectId;
        if (projectId.length === 0) throw new Error("PROJECT_SELECTION_REQUIRED");
        let projection = this.#service.getProjectProjection(projectId);
        const receipt = savedMessageReceipt(projection, owner, body, operationId);
        if (receipt) return { runId: receipt.runId };
        this.#requireModelConfiguration();
        const active = projection.runs.find((run) => ACTIVE_STATUSES.has(run.status));
        if (active !== undefined) throw new Error("RUN_ALREADY_ACTIVE");
        if (options.styleSelection !== undefined) {
          this.#service.selectProjectStyle(projectId, options.styleSelection, `${operationId}:style`);
          projection = this.#service.getProjectProjection(projectId);
        }
        if (projection.brief?.brief.confirmationStatus !== 'confirmed') {
          return this.#startIntake(projectId, owner.sessionId || undefined, body, operationId);
        }
        const pending = this.#snapshot.recoverableRuns.filter(item => item.sessionId === owner.sessionId);
        const retry = pending.length === 1 ? pending[0] : undefined;
        if (retry?.canResumeByMessage && plainContinuation(body)) {
          await this.#resumeRun(retry.runId, 'resume', { operationId: `${operationId}:answer` }, body);
          return { runId: retry.runId };
        }
        const waitingTitle = projection.runs.findLast(run => run.sessionId === owner.sessionId && run.status === 'waiting_user' &&
          isPublicationSelectionWait(projection.events.filter(event => event.runId === run.id && event.type === 'run.waiting_user').at(-1)?.payload));
        const waitingForMaterial = projection.runs.some(run => run.sessionId === owner.sessionId && run.status === 'waiting_user' && run.stopReason === 'WRITING_INPUT_REQUIRED');
        // Backward-compatible start shortcuts used by existing clients. These
        // never confirm a pending checkpoint; every other wording has the same
        // semantic route below instead of being rejected by a whitelist.
        const startShortcut = !projection.runs.some(run => run.sessionId === owner.sessionId && run.status === 'waiting_user') &&
          /^(?:请)?(?:开始(?:吧|写作)?|按已确认简报生成草稿|先生成完整稿件|按确认方向开始完整写作|基于同一简报重新生成一版)[。！!\s]*$/u.test(body);
        // No language whitelist here. The contextual intent tool interprets all
        // stage approvals, title choices, objections and requests to write.
        if (!startShortcut && (!waitingForMaterial || (waitingTitle && !projection.publicationSelectionCurrent))) {
          return this.#startAuthorReply(projectId, owner.sessionId, body, operationId);
        }
        const awaitingInput = projection.runs.findLast(run =>
          run.sessionId === owner.sessionId &&
          run.status === 'waiting_user' && run.stopReason === 'WRITING_INPUT_REQUIRED');
        if (awaitingInput !== undefined) {
          await this.resumeRun(awaitingInput.id, 'resume', { feedback: body, operationId: `${operationId}:answer` });
          return { runId: awaitingInput.id };
        }
        const budget = budgetForProject(this.#model.budget, projection.project.mode);
        const handle = this.#service.startDraft({
          projectId,
          expectedProjectRevision: projection.project.revision,
          expectedBriefVersionId: projection.brief.id,
          model: this.#model.model,
          parameters: this.#model.parameters,
          userInstruction: body,
          operationId,
          ...(owner.sessionId.length === 0
            ? {}
            : { sessionId: owner.sessionId }),
          ...(budget === undefined ? {} : { budget }),
        });
        this.#handoffError = null;
        if (
          this.#snapshot.generation === generation &&
          this.#snapshot.selectedProjectId === projectId
        ) {
          this.#replace(
            this.#buildSnapshot(
              projectId,
              handle.sessionId,
              generation,
              this.#snapshot.revision + 1,
              this.#snapshot.settings,
              null,
            ),
            true,
          );
        }
        void handle.result.finally(() => this.refresh()).catch(() => undefined);
        return { runId: handle.runId };
      },
      false,
    );
  }

  async runFactCheck(
    options: BridgeCommandOptions = {},
  ): Promise<{ runId: string }> {
    this.#ensureLive();
    const operationId = options.operationId ?? this.#operationIdFactory();
    return this.#once(
      operationId,
      "fact-check.run",
      commandInput("fact-check.run", [this.#snapshot.selectedProjectId]),
      async () => {
        const generation = this.#snapshot.generation;
        const projectId = this.#snapshot.selectedProjectId;
        if (projectId.length === 0) throw new Error("PROJECT_SELECTION_REQUIRED");
        const projection = this.#service.getProjectProjection(projectId);
        const budget = this.#model.budget === undefined
          ? undefined
          : { ...this.#model.budget, maxMajorRevisions: 0 };
        const input = {
          projectId,
          expectedProjectRevision: projection.project.revision,
          model: this.#model.model,
          parameters: this.#model.parameters,
          operationId,
          ...(this.#snapshot.selectedSessionId.length === 0
            ? {}
            : { sessionId: this.#snapshot.selectedSessionId }),
          ...(budget === undefined ? {} : { budget }),
        };
        const entry = this.#service.enterFactCheck({ ...input, mode: 'recheck', requireModelConfiguration: () => this.#requireModelConfiguration() });
        if (!entry) {
          this.#requireModelConfiguration();
          if (projection.runs.some(run => ACTIVE_STATUSES.has(run.status))) throw new Error('RUN_ALREADY_ACTIVE');
        }
        const handle = entry ? entry.handle : this.#service.startFactCheck(input);
        const run = entry?.run ?? handle!;
        if (
          this.#snapshot.generation === generation &&
          this.#snapshot.selectedProjectId === projectId
        ) {
          this.#replace(
            this.#buildSnapshot(
              projectId,
              run.sessionId,
              generation,
              this.#snapshot.revision + 1,
              this.#snapshot.settings,
              null,
            ),
            true,
          );
        }
        void handle?.result.finally(() => this.refresh()).catch(() => undefined);
        return { runId: entry?.run.id ?? handle!.runId };
      },
    );
  }

  async cancelRun(
    runId: string,
    options: BridgeCommandOptions = {},
  ): Promise<void> {
    this.#ensureLive();
    const operationId = options.operationId ?? this.#operationIdFactory();
    return this.#once(
      operationId,
      "run.cancel",
      commandInput("run.cancel", [this.#snapshot.selectedProjectId, runId]),
      async () => {
        const projectId = this.#snapshot.selectedProjectId;
        const projection = this.#service.getProjectProjection(projectId);
        const run = projection.runs.find((candidate) => candidate.id === runId);
        if (run === undefined) throw new Error("RUN_SCOPE_INVALID");
        this.#service.cancelDraft({ projectId, runId, operationId });
        await this.refresh();
      },
    );
  }

  async resumeRun(
    runId: string,
    decision: ResumeDraftInput["decision"],
    options: ResumeRunOptions = {},
  ): Promise<void> {
    this.#ensureLive();
    return this.#resumeRun(runId, decision, options);
  }

  async #resumeRun(runId: string, decision: ResumeDraftInput['decision'], options: ResumeRunOptions, resumeMessage?: string): Promise<void> {
    const feedback = options.feedback?.trim() ?? "";
    if (feedback.length > 4_000) throw new Error("CHECKPOINT_FEEDBACK_TOO_LONG");
    const operationId = options.operationId ?? this.#operationIdFactory();
    return this.#once(
      operationId,
      "run.resume",
      commandInput("run.resume", [
        this.#snapshot.selectedProjectId,
        runId,
        decision,
        feedback,
        resumeMessage ?? '',
        JSON.stringify(options.checkpointApproval ?? null),
        JSON.stringify(options.factSearchDecision ?? null),
      ]),
      async () => {
        const projectId = this.#snapshot.selectedProjectId;
        const projection = this.#service.getProjectProjection(projectId);
        const run = projection.runs.find((candidate) => candidate.id === runId);
        if (run === undefined) throw new Error("RUN_SCOPE_INVALID");
        const start = projection.events.find(event => event.runId === runId && event.type === 'run.started');
        if (run.status === 'failed' && start?.payload.purpose === 'writing-pack:intake') {
          const failed = failedDirectionSelection(projection.events, this.#snapshot.selectedSessionId,
            this.#service.getConversationIntake(projectId, projection), projection.project);
          if (failed?.runId === run.id) {
            if (decision !== 'resume' || feedback || options.checkpointApproval || options.factSearchDecision) {
              throw new Error('RUN_NOT_RECOVERABLE');
            }
            this.#requireModelConfiguration();
            this.#startIntake(projectId, run.sessionId, failed.message, operationId, run.id);
            return;
          }
          const sessionRuns = projection.runs.filter(candidate => candidate.sessionId === run.sessionId);
          const retries = conversationRetries(projection.events, sessionRuns);
          const savedInstruction = textPayload(start.payload, 'displayInstruction')?.trim();
          const hasSavedReply = projection.events.some(event => event.runId === run.id && event.type === 'tool.completed' &&
            typeof successfulToolResult(event.payload)?.reply === 'string');
          if (sessionRuns.at(-1)?.id !== run.id || retries.retired.has(run.id) || hasSavedReply || !savedInstruction ||
              projection.brief?.brief.confirmationStatus === 'confirmed' ||
              decision !== 'resume' || options.checkpointApproval || options.factSearchDecision) {
            throw new Error('RUN_NOT_RECOVERABLE');
          }
          const staleness = conversationRetryStaleness(projection, run);
          if (staleness.stale) {
            throw Object.assign(new Error(staleness.message ?? 'STALE_RETRY_CONTEXT'), { code: 'STALE_RETRY_CONTEXT' });
          }
          if (projection.runs.some(candidate => ACTIVE_STATUSES.has(candidate.status))) throw new Error('RUN_ALREADY_ACTIVE');
          this.#requireModelConfiguration();
          await this.selectSession(projectId, run.sessionId);
          this.#startIntake(projectId, run.sessionId, feedback || savedInstruction, intakeTurnRetryOperation(run.id), undefined, !feedback);
          return;
        }
        if (run.status === 'failed' && start?.payload.purpose === 'writing-pack:author-conversation') {
          const sessionRuns = projection.runs.filter(candidate => candidate.sessionId === run.sessionId);
          const retries = conversationRetries(projection.events, sessionRuns);
          const savedInstruction = textPayload(start.payload, 'displayInstruction')?.trim();
          const hasSavedReply = projection.events.some(event => event.runId === run.id && event.type === 'tool.completed' &&
            typeof successfulToolResult(event.payload)?.reply === 'string');
          const staleness = conversationRetryStaleness(projection, run);
          if (staleness.stale) {
            throw Object.assign(new Error(staleness.message ?? 'STALE_RETRY_CONTEXT'), { code: 'STALE_RETRY_CONTEXT' });
          }
          if (sessionRuns.at(-1)?.id !== run.id || retries.retired.has(run.id) || hasSavedReply || !savedInstruction ||
              decision !== 'resume' || options.checkpointApproval || options.factSearchDecision) {
            throw new Error('RUN_NOT_RECOVERABLE');
          }
          if (projection.runs.some(candidate => ACTIVE_STATUSES.has(candidate.status))) throw new Error('RUN_ALREADY_ACTIVE');
          this.#requireModelConfiguration();
          await this.selectSession(projectId, run.sessionId);
          this.#startAuthorReply(projectId, run.sessionId, feedback || savedInstruction, authorTurnRetryOperation(run.id));
          return;
        }
        if (!feedback && !options.checkpointApproval) {
          const independent = start?.payload.purpose === 'writing-pack:fact-check';
          const entry = this.#service.enterFactCheck({ projectId, runId, sessionId: run.sessionId, operationId,
            mode: independent ? 'resume' : 'continue', decision, expectedProjectRevision: projection.project.revision,
            model: this.#model.model, parameters: this.#model.parameters,
            ...(options.factSearchDecision ? { factSearchDecision: options.factSearchDecision } : {}),
            ...(this.#model.budget === undefined ? {} : { budget: { ...this.#model.budget, maxMajorRevisions: 0 } }),
            requireModelConfiguration: () => this.#requireModelConfiguration() });
          if (entry) {
            await this.selectSession(projectId, entry.run.sessionId);
            void entry.handle?.result.finally(() => this.refresh()).catch(() => undefined);
            return;
          }
        }
        this.#requireModelConfiguration();
        if ((run.stopReason === 'FACT_SEARCH_DECISION_REQUIRED' || options.factSearchDecision) &&
          (decision !== 'resume' || feedback || options.checkpointApproval)) throw new Error('FACT_SEARCH_DECISION_REQUIRED');
        if (options.checkpointApproval) {
          if (decision !== 'resume' || feedback) throw new Error('CHECKPOINT_DECISION_REQUIRED');
          await this.#service.approveStageCheckpoint({ projectId, runId, operationId,
            approval: options.checkpointApproval,
            // The paired action explicitly promises to skip the edit and keep the draft.
            keepTrialDraft: this.#snapshot.recoverableRuns.some(item => item.sessionId === run.sessionId &&
              item.stopReason === 'CONVERSATION_TURN_RETRY') });
          await this.refresh();
          return;
        }
        const waitingEvent = projection.events.filter(event => event.runId === runId && event.type === 'run.waiting_user').at(-1);
        if (run.status === 'waiting_user' && run.stopReason === 'CO_CREATION_CHECKPOINT') {
          const latestCheckpoint = projection.runs.findLast(candidate => candidate.sessionId === run.sessionId &&
            candidate.status === 'waiting_user' && candidate.stopReason === 'CO_CREATION_CHECKPOINT');
          if (latestCheckpoint?.id !== run.id) throw new Error('CHECKPOINT_DECISION_REQUIRED');
          if (projection.runs.some(candidate => candidate.id !== runId && ACTIVE_STATUSES.has(candidate.status))) throw new Error('RUN_ALREADY_ACTIVE');
          await this.selectSession(projectId, run.sessionId);
          this.#startAuthorReply(projectId, run.sessionId, feedback || '继续下一步', `${operationId}:checkpoint-reply`);
          return;
        }
        if (run.status === 'waiting_user' && isPublicationSelectionWait(waitingEvent?.payload) && !projection.publicationSelectionCurrent) {
          if (!feedback) throw new Error('EMPTY_MESSAGE');
          if (projection.runs.some(candidate => ACTIVE_STATUSES.has(candidate.status))) throw new Error('RUN_ALREADY_ACTIVE');
          await this.selectSession(projectId, run.sessionId);
          await this.sendMessage(feedback, { operationId: `${operationId}:title-discussion` });
          return;
        }
        if (start?.payload.purpose === 'writing-pack:author-conversation') {
          if (!['interrupted', 'waiting_user', 'budget_exhausted'].includes(run.status)) throw new Error('RUN_NOT_RECOVERABLE');
          if (run.stopReason === 'UNKNOWN_EXTERNAL_OUTCOME' && decision !== 'retry_unknown') throw new Error('UNKNOWN_OUTCOME_REQUIRES_CONFIRMATION');
          const staleness = conversationRetryStaleness(projection, run);
          if (staleness.stale) {
            throw Object.assign(new Error(staleness.message ?? 'STALE_RETRY_CONTEXT'), { code: 'STALE_RETRY_CONTEXT' });
          }
          if (projection.runs.some(candidate => candidate.id !== runId && ACTIVE_STATUSES.has(candidate.status))) throw new Error('RUN_ALREADY_ACTIVE');
          const instruction = feedback || textPayload(start.payload, 'displayInstruction');
          if (!instruction) throw new Error('EMPTY_MESSAGE');
          // Retry the scoped author request, never resume it as a full-writing run.
          this.#service.cancelConversationTurn({ projectId, runId, operationId: `${operationId}:retire`, reason: 'author_retry_authorized' });
          await this.selectSession(projectId, run.sessionId);
          this.#startAuthorReply(projectId, run.sessionId, instruction, `${operationId}:author-retry`);
          return;
        }
        if (start?.payload.purpose === 'writing-pack:intake') {
          if (!['interrupted', 'waiting_user', 'budget_exhausted'].includes(run.status)) throw new Error('RUN_NOT_RECOVERABLE');
          if (run.stopReason === 'UNKNOWN_EXTERNAL_OUTCOME' && decision !== 'retry_unknown') throw new Error('UNKNOWN_OUTCOME_REQUIRES_CONFIRMATION');
          const staleness = conversationRetryStaleness(projection, run);
          if (staleness.stale) {
            throw Object.assign(new Error(staleness.message ?? 'STALE_RETRY_CONTEXT'), { code: 'STALE_RETRY_CONTEXT' });
          }
          if (projection.runs.some(candidate => candidate.id !== runId && ACTIVE_STATUSES.has(candidate.status))) throw new Error('RUN_ALREADY_ACTIVE');
          // Intake has no draft prerequisites. Retire the interrupted attempt,
          // preserve its audit trail, and retry only after this user decision.
          this.#service.cancelConversationTurn({ projectId, runId, operationId: `${operationId}:retire`, reason: 'conversation_retry_authorized' });
          const state = this.#service.getConversationIntake(projectId);
          if (state.phase === 'confirmed') {
            this.#startConfirmedWriting(projectId, run.sessionId, state.summary,
              state.stateArtifactVersionId ? `workflow-handoff:${state.stateArtifactVersionId}` : `${operationId}:writing`);
          } else {
            this.#startIntake(projectId, run.sessionId, feedback || textPayload(start.payload, 'displayInstruction') || '请继续刚才的交流。', `${operationId}:intake`);
          }
          return;
        }
        if (start?.payload.purpose === 'writing-pack:fact-check') {
          if (!['interrupted', 'waiting_user', 'budget_exhausted'].includes(run.status)) throw new Error('RUN_NOT_RECOVERABLE');
          if (run.stopReason === 'UNKNOWN_EXTERNAL_OUTCOME' && decision !== 'retry_unknown') throw new Error('UNKNOWN_OUTCOME_REQUIRES_CONFIRMATION');
          if (projection.runs.some(candidate => candidate.id !== runId && ACTIVE_STATUSES.has(candidate.status))) throw new Error('RUN_ALREADY_ACTIVE');
          const handle = this.#service.resumeFactCheck({ projectId, runId, sessionId: run.sessionId, operationId,
            ...(options.factSearchDecision ? { factSearchDecision: options.factSearchDecision } : {}),
            decision, expectedProjectRevision: projection.project.revision, model: this.#model.model,
            parameters: this.#model.parameters,
            ...(this.#model.budget === undefined ? {} : { budget: { ...this.#model.budget, maxMajorRevisions: 0 } }),
          });
          await this.selectSession(projectId, run.sessionId);
          await this.refresh();
          void handle.result.finally(() => this.refresh()).catch(() => undefined);
          return;
        }
        if (feedback.length > 0 && run.stopReason !== "CO_CREATION_CHECKPOINT" && run.stopReason !== 'WRITING_INPUT_REQUIRED') {
          throw new Error("CHECKPOINT_FEEDBACK_NOT_ALLOWED");
        }
        if (run.stopReason === 'WRITING_INPUT_REQUIRED' && feedback.length === 0) {
          throw new Error('WRITING_INPUT_ANSWER_REQUIRED');
        }
        if (
          projection.runs.some(
            (candidate) =>
              candidate.id !== runId && ACTIVE_STATUSES.has(candidate.status),
          )
        ) {
          throw new Error("RUN_ALREADY_ACTIVE");
        }
        if (projection.brief === null) throw new Error("WRITING_BRIEF_REQUIRED");
        const budget = budgetForProject(this.#model.budget, projection.project.mode);
        const runEvents = projection.events.filter(event => event.runId === runId);
        const recovery = this.#snapshot.recoverableRuns.find(item => item.runId === runId);
        if (resumeMessage && !recovery?.canResumeByMessage) throw new Error('STALE_RETRY_CONTEXT');
        const handle = this.#service.resumeDraft({
          ...(resumeMessage ? { resumeMessage } : {}),
          ...(recovery?.retryBodyVersionId ? { retryBodyVersionId: recovery.retryBodyVersionId } : {}),
          projectId,
          runId,
          operationId,
          decision,
          ...(options.factSearchDecision ? { factSearchDecision: options.factSearchDecision } : {}),
          expectedProjectRevision: projection.project.revision,
          expectedBriefVersionId: projection.brief.id,
          model: this.#model.model,
          parameters: this.#model.parameters,
          // Retrying transport is not a new author instruction. A synthetic
          // instruction would invalidate the still-pending expert assignment.
          ...((decision === 'retry_unknown' || hasPendingFixedFactAssignment(runEvents) ||
            (run.stopReason === 'PROCESS_INTERRUPTED' && hasPendingEarlyWritingAssignment(runEvents)) ||
            retryableWritingFailure(run, runEvents) !== null ||
            preservesWritingAssignmentOnRetry(run.stopReason)) && feedback.length === 0 ? {} : {
            userInstruction: feedback.length > 0
              ? feedback
              : run.stopReason === "CO_CREATION_CHECKPOINT"
                ? "认可当前阶段，继续下一步"
                : "从已保存状态继续写作",
          }),
          sessionId: run.sessionId,
          ...(budget === undefined ? {} : { budget }),
        });
        await this.refresh();
        void handle.result.finally(() => this.refresh()).catch(() => undefined);
      },
      !operationId.endsWith(':answer'),
    );
  }

  async proposeRevision(
    input: {
      baseBodyVersionId: string;
      instruction: string;
      constraints?: readonly string[];
      edits: readonly import("./protocol.js").RevisionEditRequest[];
    },
    options: BridgeCommandOptions = {},
  ): Promise<{ proposalId: string }> {
    this.#ensureLive();
    const operationId = options.operationId ?? this.#operationIdFactory();
    const proposalId = `proposal:${operationId}`;
    return this.#once(
      operationId,
      "revision.propose",
      commandInput("revision.propose", [
        this.#snapshot.selectedProjectId,
        input.baseBodyVersionId,
        input.instruction,
        JSON.stringify(input.constraints ?? []),
        JSON.stringify(input.edits),
      ]),
      async () => {
        const projectId = this.#snapshot.selectedProjectId;
        if (projectId.length === 0) throw new Error("PROJECT_SELECTION_REQUIRED");
        const edits = input.edits.map((edit): RevisionEdit => {
          if (edit.type === "delete") {
            return {
              type: "delete",
              targetBlockId: edit.targetBlockId,
              baseBlockHash: edit.baseBlockHash,
            };
          }
          if (edit.content === undefined) throw new Error("REVISION_CONTENT_REQUIRED");
          return {
            type: edit.type,
            targetBlockId: edit.targetBlockId,
            baseBlockHash: edit.baseBlockHash,
            content: edit.content,
          };
        });
        const result = mutationValue(this.#service.proposeRevision({
          operationId,
          proposalId,
          projectId,
          expectedProjectRevision: this.#snapshot.revisionWorkspace.projectRevision,
          baseBodyVersionId: input.baseBodyVersionId,
          instruction: input.instruction,
          constraints: [...(input.constraints ?? [])],
          edits,
          actor: { kind: "user", id: "local-ui" },
        }));
        await this.refresh();
        return { proposalId: result.proposalId };
      },
    );
  }

  async acceptRevision(
    proposalId: string,
    options: BridgeCommandOptions = {},
  ): Promise<{ versionId: string; status: "created" | "no_change" }> {
    this.#ensureLive();
    const operationId = options.operationId ?? this.#operationIdFactory();
    return this.#once(
      operationId,
      "revision.accept",
      commandInput("revision.accept", [this.#snapshot.selectedProjectId, proposalId]),
      async () => {
        const outcome = this.#service.acceptRevisionProposal({
          operationId,
          proposalId,
          projectId: this.#snapshot.selectedProjectId,
          expectedProjectRevision: this.#snapshot.revisionWorkspace.projectRevision,
          actor: { kind: "user", id: "local-ui" },
        });
        await this.refresh();
        const result = mutationValue(outcome);
        return {
          versionId: result.versionId,
          status: result.status === "no_change" ? "no_change" : "created",
        };
      },
    );
  }

  async rejectRevision(
    proposalId: string,
    reason: string,
    options: BridgeCommandOptions = {},
  ): Promise<void> {
    this.#ensureLive();
    const operationId = options.operationId ?? this.#operationIdFactory();
    return this.#once(
      operationId,
      "revision.reject",
      commandInput("revision.reject", [this.#snapshot.selectedProjectId, proposalId, reason]),
      async () => {
        const outcome = this.#service.rejectRevisionProposal({
          operationId,
          proposalId,
          projectId: this.#snapshot.selectedProjectId,
          expectedProjectRevision: this.#snapshot.revisionWorkspace.projectRevision,
          reason,
          actor: { kind: "user", id: "local-ui" },
        });
        await this.refresh();
        mutationValue(outcome);
      },
    );
  }

  async saveBody(
    baseBodyVersionId: string,
    content: string,
    reason: string,
    options: BridgeCommandOptions = {},
  ): Promise<{ versionId: string; status: "created" | "no_change" }> {
    this.#ensureLive();
    const operationId = options.operationId ?? this.#operationIdFactory();
    return this.#once(
      operationId,
      "body.save",
      commandInput("body.save", [this.#snapshot.selectedProjectId, baseBodyVersionId, content, reason]),
      async () => {
        const result = mutationValue(this.#service.saveBody({
          operationId,
          projectId: this.#snapshot.selectedProjectId,
          expectedProjectRevision: this.#snapshot.revisionWorkspace.projectRevision,
          baseBodyVersionId,
          content,
          reason,
          actor: { kind: "user", id: "local-ui" },
        }));
        await this.refresh();
        return {
          versionId: result.versionId,
          status: result.status === "no_change" ? "no_change" : "created",
        };
      },
    );
  }

  async setBlockLock(
    baseBodyVersionId: string,
    blockId: string,
    blockHash: string,
    action: "lock" | "unlock",
    options: BridgeCommandOptions = {},
  ): Promise<void> {
    this.#ensureLive();
    const operationId = options.operationId ?? this.#operationIdFactory();
    return this.#once(
      operationId,
      "body.block-lock",
      commandInput("body.block-lock", [
        this.#snapshot.selectedProjectId,
        baseBodyVersionId,
        blockId,
        blockHash,
        action,
      ]),
      async () => {
        mutationValue(this.#service.setBodyBlockLock({
          operationId,
          projectId: this.#snapshot.selectedProjectId,
          expectedProjectRevision: this.#snapshot.revisionWorkspace.projectRevision,
          baseBodyVersionId,
          blockId,
          blockHash,
          action,
          actor: { kind: "user", id: "local-ui" },
        }));
        await this.refresh();
      },
    );
  }

  async rollbackBody(
    targetVersionId: string,
    reason: string,
    options: BridgeCommandOptions = {},
  ): Promise<{ versionId: string }> {
    this.#ensureLive();
    const operationId = options.operationId ?? this.#operationIdFactory();
    return this.#once(
      operationId,
      "body.rollback",
      commandInput("body.rollback", [this.#snapshot.selectedProjectId, targetVersionId, reason]),
      async () => {
        const baseVersionId = this.#snapshot.revisionWorkspace.bodyVersionId;
        if (baseVersionId === null) throw new Error("BODY_VERSION_REQUIRED");
        const result = mutationValue(this.#service.rollbackBody({
          operationId,
          projectId: this.#snapshot.selectedProjectId,
          expectedProjectRevision: this.#snapshot.revisionWorkspace.projectRevision,
          baseVersionId,
          targetVersionId,
          reason,
          requestSnapshotId: null,
          actor: { kind: "user", id: "local-ui" },
        }));
        await this.refresh();
        return { versionId: result.versionId };
      },
    );
  }

  async saveWorkingCopy(
    options: BridgeCommandOptions = {},
  ): Promise<DeliveryExportView> {
    this.#ensureLive();
    const operationId = options.operationId ?? this.#operationIdFactory();
    return this.#once(
      operationId,
      "export.working-copy",
      commandInput("export.working-copy", [this.#snapshot.selectedProjectId]),
      async () => {
        const projectId = this.#snapshot.selectedProjectId;
        if (projectId.length === 0) throw new Error("PROJECT_SELECTION_REQUIRED");
        const projection = this.#service.getProjectProjection(projectId);
        const prior = projection.exports.find(
          (record) => record.operationId === operationId,
        );
        const bodyVersionId = prior?.bodyVersionId ?? projection.currentBody?.id;
        if (bodyVersionId === undefined) throw new Error("BODY_VERSION_REQUIRED");
        const result = mutationValue(this.#service.saveWorkingCopy({
          operationId,
          projectId,
          expectedProjectRevision:
            prior?.expectedProjectRevision ?? projection.project.revision,
          bodyVersionId,
          actor: { kind: "user", id: "local-ui" },
        }));
        await this.refresh();
        return deliveryExportView(result);
      },
    );
  }

  async exportPublication(
    format: "txt" | "html",
    options: ExportPublicationOptions = {},
  ): Promise<DeliveryExportView> {
    this.#ensureLive();
    if (format !== "txt" && format !== "html") {
      throw new Error("EXPORT_FORMAT_INVALID");
    }
    const operationId = options.operationId ?? this.#operationIdFactory();
    return this.#once(
      operationId,
      "export.publication",
      commandInput("export.publication", [
        this.#snapshot.selectedProjectId,
        format,
        options.layoutPreset ?? "clean",
      ]),
      async () => {
        const projectId = this.#snapshot.selectedProjectId;
        if (projectId.length === 0) throw new Error("PROJECT_SELECTION_REQUIRED");
        const projection = this.#service.getProjectProjection(projectId);
        const prior = projection.exports.find(
          (record) => record.operationId === operationId,
        );
        const bodyVersionId = prior?.bodyVersionId ?? projection.currentBody?.id;
        if (bodyVersionId === undefined) throw new Error("BODY_VERSION_REQUIRED");
        const factSnapshotId =
          prior?.factSnapshotId ?? projection.factCheck.currentSnapshotId;
        if (factSnapshotId === null) throw new Error("FACT_GATE_NOT_PASSED");
        const result = mutationValue(this.#service.exportPublication({
          operationId,
          projectId,
          expectedProjectRevision:
            prior?.expectedProjectRevision ?? projection.project.revision,
          bodyVersionId,
          factSnapshotId,
          format,
          layoutPreset: options.layoutPreset ?? "clean",
          actor: { kind: "user", id: "local-ui" },
        }));
        await this.refresh();
        return deliveryExportView(result);
      },
    );
  }

  async refresh(): Promise<void> {
    if (this.#disposed) return;
    try {
      this.#service.continuePendingHandoffs(this.#model);
      // Re-read isolated projects on refresh so a local repair is visible even
      // when the repaired data carries the same revision and event sequence.
      for (const [id, project] of this.#navigationByProject) {
        if (project.summary.readIssue) this.#navigationByProject.delete(id);
      }
      const next = this.#buildSnapshot(
        this.#snapshot.selectedProjectId,
        this.#snapshot.selectedSessionId,
        this.#snapshot.generation,
        this.#snapshot.revision + 1,
        this.#snapshot.settings,
        null,
      );
      this.#replace(next, false);
    } catch (error) {
      const nextError = {
        code:
          typeof error === "object" && error !== null && "code" in error
            ? String(error.code)
            : error instanceof Error
              ? error.name
              : "BRIDGE_REFRESH_FAILED",
        message: error instanceof Error ? error.message : "Bridge refresh failed",
      };
      if (
        this.#snapshot.connection !== "offline" ||
        this.#snapshot.lastError?.code !== nextError.code
      ) {
        this.#replace(
          {
            ...this.#snapshot,
            revision: this.#snapshot.revision + 1,
            connection: "offline",
            lastError: nextError,
          },
          true,
        );
      }
    }
  }

  dispose(): void {
    this.#disposed = true;
    if (this.#pollTimer !== null) clearInterval(this.#pollTimer);
    this.#pollTimer = null;
    this.#listeners.clear();
    this.#commands.clear();
  }

  async #once<T>(
    operationId: string,
    kind: string,
    input: string,
    action: () => Promise<T>,
    keepFailure = true,
  ): Promise<T> {
    const existing = this.#commands.get(operationId);
    if (existing !== undefined) {
      if (existing.kind !== kind || existing.input !== input) {
        throw new Error("IDEMPOTENCY_KEY_REUSED");
      }
      return existing.result as Promise<T>;
    }
    if (!['project.create', 'project.rename', 'conversation.start'].includes(kind) && this.#snapshot.selectedProjectId &&
        (!this.#service.tryProjectProjection(this.#snapshot.selectedProjectId) || this.#service.getProjectReadIssue(this.#snapshot.selectedProjectId))) {
      await this.refresh();
      throw Object.assign(new Error('当前会话数据无法读取，请先导出原始数据并修复。'), { code: 'PROJECT_DATA_UNREADABLE' });
    }
    const result = action();
    this.#commands.set(operationId, { kind, input, result });
    if (!keepFailure) void result.catch(() => {
      if (this.#commands.get(operationId)?.result === result) this.#commands.delete(operationId);
    });
    return result;
  }

  #requireModelConfiguration(): void {
    if (this.#model.credentialReference === null) throw new Error('MODEL_CONFIGURATION_REQUIRED');
  }

  #ensureLive(): void {
    if (this.#disposed) throw new Error("BRIDGE_DISPOSED");
  }

  #replace(next: BridgeSnapshot, force: boolean): void {
    const turn = nextPromptTurn(this.#snapshot, next);
    if (turn) next.nextPromptTurnId = turn;
    else delete next.nextPromptTurnId;
    if (!force && JSON.stringify({ ...this.#snapshot, revision: 0 }) === JSON.stringify({ ...next, revision: 0 })) return;
    this.#snapshot = next;
    for (const listener of this.#listeners) listener();
  }

  #buildSnapshot(
    requestedProjectId: string,
    requestedSessionId: string | null | undefined,
    generation: number,
    revision: number,
    settings: UiSettings,
    lastError: BridgeSnapshot["lastError"],
    loadedProjection?: WritingProjectProjection,
  ): BridgeSnapshot {
    // Sample before reading so a concurrent commit can't be mistaken for one
    // already represented by the snapshot.
    const workspaceToken = this.#service.getWorkspaceChangeToken();
    const projects = this.#service.listProjects();
    const hasRequestedProject = projects.some(project => project.id === requestedProjectId);
    let selectedProjection: WritingProjectProjection | undefined;
    const navigation = new Map<string, ProjectNavigation>();
    for (const project of projects) {
      const needsConversation = hasRequestedProject ? project.id === requestedProjectId : selectedProjection === undefined;
      const known = this.#navigationByProject.get(project.id);
      const eventSequence = this.#service.getProjectEventSequence(project.id);
      const readIssue = this.#service.getProjectReadIssue(project.id);
      if (!needsConversation && known?.eventSequence === eventSequence && known.summary.revision === project.revision &&
          known.summary.readIssue === readIssue) {
        // A session can be created before its first run records a project event.
        const sessions = readIssue ? [] : this.#service.listProjectSessions(project.id);
        if (sessions.length === known.summary.sessionIds.length && sessions.every((session, index) => session.id === known.summary.sessionIds[index])) {
          navigation.set(project.id, known);
          continue;
        }
      }

      const projection = this.#service.tryProjectProjection(project.id, loadedProjection);
      const currentIssue = this.#service.getProjectReadIssue(project.id);
      const readable = currentIssue ? null : projection;
      if (needsConversation && readable) selectedProjection = readable;
      const first = readable && project.id.startsWith('project:') ? initialConversation(readable, project.id.slice(8)) : undefined;
      navigation.set(project.id, {
        eventSequence: this.#service.getProjectEventSequence(project.id),
        summary: { id: project.id, name: project.name, revision: project.revision, updatedAt: project.updatedAt,
          ...(first ? { initialConversation: first } : {}),
          sessionIds: readable?.sessions.map(session => session.id) ?? [], latestProjectSeq: readable?.latestProjectSeq ?? 0,
          ...(currentIssue ? { readIssue: currentIssue } : {}) },
        sessions: readable?.sessions.map(session => ({
          id: session.id,
          projectId: session.projectId,
          title: session.purpose === 'writing-pack:draft' ? '写作草稿'
            : ['writing-pack:intake', 'writing-pack:author-conversation'].includes(session.purpose) ? '共创对话' : session.purpose,
          relativeTime: relativeTime(session.createdAt),
          status: sessionStatus(readable.runs.filter(run => run.sessionId === session.id)),
        })) ?? [],
      });
    }
    this.#navigationByProject = navigation;
    this.#lastWorkspaceToken = workspaceToken;
    // A selected unreadable project must stay selected: never route its commands to a healthy sibling.
    const selectedProjectId = hasRequestedProject ? requestedProjectId : selectedProjection?.project.id ?? projects[0]?.id ?? '';
    const selectedIssue = this.#service.getProjectReadIssue(selectedProjectId);
    const selectedSession = (() => {
      if (!selectedProjection || requestedSessionId === null || requestedSessionId === '') return undefined;
      const { sessions, runs } = selectedProjection;
      const explicit = sessions.find(session => session.id === requestedSessionId);
      if (explicit) return explicit;
      const running = runs.findLast(run => ACTIVE_STATUSES.has(run.status));
      if (running) return sessions.find(session => session.id === running.sessionId);
      return sessions.findLast(session => ['waiting_user', 'interrupted'].includes(
        sessionStatus(runs.filter(run => run.sessionId === session.id)),
      )) ?? sessions.at(-1);
    })();
    const selectedSessionId = selectedSession?.id ?? "";
    const selectedRuns = selectedProjection?.runs.filter(run => run.sessionId === selectedSessionId) ?? [];
    const retries = conversationRetries(selectedProjection?.events ?? [], selectedRuns);
    const intakeState = selectedProjection ? this.#service.getConversationIntake(selectedProjectId, selectedProjection) : null;
    const directionRetry = selectedProjection && intakeState && selectedRuns.at(-1)?.status === 'failed'
      ? failedDirectionSelection(selectedProjection.events, selectedSessionId, intakeState, selectedProjection.project) : undefined;
    const savedMessages = selectedProjection && selectedSessionId
      ? timelineForSession(selectedProjection, selectedSessionId, retries, directionRetry?.runId) : [];
    const savedReplies = new Map<string, NonNullable<RunRecordView['successfulRetry']>>();
    if (retries.successors.size) {
      const visibleMessages = new Set(savedMessages.filter(item => item.kind === 'message').map(item => item.id));
      const retryRuns = new Set(retries.successors.values());
      const completedRetries = new Set(selectedRuns.filter(run => run.status === 'completed' && retryRuns.has(run.id)).map(run => run.id));
      for (const event of selectedProjection?.events ?? []) {
        if (!event.runId || !completedRetries.has(event.runId)) continue;
        const messageId = event.type === 'tool.completed' ? `${event.id}:reply` : event.type === 'run.completed' ? event.id : null;
        if (messageId && visibleMessages.has(messageId)) savedReplies.set(event.runId, { occurredAt: event.occurredAt, messageId });
      }
      // Events are chronological. Walk backwards so each superseded attempt inherits
      // the saved reply from the same authorized retry chain.
      for (const [previous, next] of [...retries.successors].reverse()) {
        const reply = savedReplies.get(next);
        if (reply) savedReplies.set(previous, reply);
      }
    }
    const activeRun = [...selectedRuns]
      .reverse()
      .find((run) => ACTIVE_STATUSES.has(run.status));
    const currentBody = selectedProjection?.currentBody ?? null;
    const fallbackTitle = selectedProjection?.brief?.brief.topic ?? "尚未生成稿件";
    const processArtifacts = selectedProjection?.workflowArtifacts
      .map(workflowArtifactView)
      .filter((artifact): artifact is WorkflowArtifactView => artifact !== null) ?? [];
    const selectedRunViews = selectedProjection === undefined
      ? []
      : selectedRuns.map((run) => {
        const view = runRecordView(selectedProjection, run);
        const reply = retries.successors.has(run.id) ? savedReplies.get(run.id) : undefined;
        return reply ? { ...view, successfulRetry: reply } : view;
      });
    const runViews = new Map(selectedRunViews.map(run => [run.id, run]));
    const latestWritingRunId = [...selectedRunViews]
      .reverse()
      .find((run) => run.displayInstruction !== "重新核查当前稿件")?.id ?? null;
    const savedHandoffError = selectedProjection ? this.#service.getHandoffError(selectedProjectId, selectedSessionId, selectedProjection) : null;

    return {
      revision,
      generation,
      workspaceId: this.#workspaceId,
      mode: "application",
      connection: activeRun === undefined ? "ready" : "running",
      selectedProjectId,
      selectedSessionId,
      projects: [...navigation.values()].map(project => project.summary),
      sessions: [...navigation.values()].flatMap(project => project.sessions),
      timelineBySession: selectedProjection && selectedSessionId
        ? { [selectedSessionId]: savedMessages }
        : {},
      runRecords: selectedRunViews,
      materialProcessWorkspace: {
        materials: selectedProjection?.materials.map((material) => ({
          id: material.id,
          displayName: material.displayName,
          sourceKind: material.sourceKind,
          role: material.role,
          trustLabel: material.trustLabel,
          importedAt: material.importedAt,
        })) ?? [],
        evidence:
          processArtifacts.filter((artifact) => artifact.kind === "evidence").at(-1) ?? null,
        outline:
          processArtifacts.filter((artifact) => artifact.kind === "outline").at(-1) ?? null,
        reviews: processArtifacts.filter((artifact) =>
          artifact.kind === "review" &&
          (latestWritingRunId === null || artifact.runId === latestWritingRunId)
        ),
        notice:
          "这里展示写作实际使用的材料目录和已保存过程产物；本机源文件路径与材料正文不会作为目录信息外发。",
      },
      previewDocument: {
        id: currentBody?.id ?? null,
        title:
          selectedProjection?.publicationTitle ?? (currentBody === null
            ? fallbackTitle
            : titleFromBody(currentBody.content, fallbackTitle)),
        version: selectedProjection?.bodyVersionCount ?? 0,
        status: currentBody === null ? "empty" : "draft",
        body:
          currentBody && selectedProjection?.publicationTitle
            ? `# ${selectedProjection.publicationTitle.replace(/([\\`*_{}\[\]<>])/gu, '\\$1')}\n\n${withoutFirstMarkdownHeading(withoutPrivatePostscript(currentBody.content))}`
            : currentBody?.content ?? "尚无已保存稿件。确认简报并提交写作指令后，已持久保存的正文会显示在这里。",
      },
      liveReply: activeRun ? this.#service.getLiveReply(selectedProjection!.project.id, selectedSessionId, activeRun.id) : null,
      liveActivity: activeRun ? this.#service.getLiveActivity(selectedProjection!.project.id, selectedSessionId, activeRun.id) : null,
      revisionWorkspace: {
        bodyVersionId: currentBody?.id ?? null,
        projectRevision: selectedProjection?.project.revision ?? 0,
        blocks:
          currentBody?.document.blocks.map((block) => ({
            ...block,
            locked:
              selectedProjection?.blockLocks.some(
                (lock) => lock.blockId === block.id,
              ) ?? false,
          })) ?? [],
        versions:
          selectedProjection?.bodyVersions.map((version, index) => ({
            id: version.id,
            ordinal: index + 1,
            reason: version.reason,
            actorLabel: actorLabel(version.actor),
            createdAt: version.createdAt,
            current: version.id === currentBody?.id,
          })) ?? [],
        proposals:
          selectedProjection?.revisionProposals.map((proposal) => ({
            id: proposal.id,
            baseBodyVersionId: proposal.baseBodyVersionId,
            instruction: proposal.instruction,
            status: proposal.status,
            conflictCode: proposal.conflictCode,
            diff: proposal.diff,
            createdAt: proposal.createdAt,
          })) ?? [],
      },
      factCheckWorkspace: {
        status: selectedProjection?.factCheck.status ?? "not_checked",
        snapshot:
          selectedProjection?.factCheck.snapshot === null ||
          selectedProjection?.factCheck.snapshot === undefined
            ? null
            : {
                id: selectedProjection.factCheck.snapshot.snapshotId,
                policyVersion: selectedProjection.factCheck.snapshot.policyVersion,
                bodyVersionId: selectedProjection.factCheck.snapshot.bodyVersionId,
                bodyHash: selectedProjection.factCheck.snapshot.bodyHash,
                titleVersionId: selectedProjection.factCheck.snapshot.titleVersionId,
                titleHash: selectedProjection.factCheck.snapshot.titleHash,
                distributionCopyHash:
                  selectedProjection.factCheck.snapshot.distributionCopyHash,
                evidenceVersionId:
                  selectedProjection.factCheck.snapshot.evidenceVersionId,
                evidenceHash: selectedProjection.factCheck.snapshot.evidenceHash,
              },
        assessment:
          selectedProjection?.factCheck.assessment === null ||
          selectedProjection?.factCheck.assessment === undefined
            ? null
            : {
                status: selectedProjection.factCheck.assessment.status,
                claimsHash: selectedProjection.factCheck.assessment.claimsHash,
                reportHash: selectedProjection.factCheck.assessment.reportHash,
                blockers: selectedProjection.factCheck.assessment.blockers,
                claims: selectedProjection.factCheck.assessment.payload.claims.map(
                  (claim) => ({
                    claimId: claim.claimId,
                    claimText: claim.claimText,
                    ...(claim.articleQuote ? { articleQuote: claim.articleQuote } : {}),
                    ...(claim.priorBlocker ? { priorBlocker: claim.priorBlocker } : {}),
                    location: claim.location,
                    status: claim.status,
                    risk: blocksPublication(claim) ? 'red' : claim.risk,
                    supportScope: claim.supportScope,
                    evidenceId: claim.matchedEvidenceId,
                    sourceReference: claim.sourceReference,
                    evidenceSummary: claim.evidenceSummary,
                    recommendedAction: claim.recommendedAction,
                    ...(claim.checkReason ? { checkReason: claim.checkReason } : {}),
                    ...(claim.verificationMethod ? { verificationMethod: claim.verificationMethod } : {}),
                    ...(claim.verificationRecordIds ? { verificationRecordIds: claim.verificationRecordIds } : {}),
                  }),
                ),
              },
        invalidations:
          selectedProjection?.factCheck.invalidations.map((invalidation) => ({
            reason: invalidation.reason,
            changedVersionId: invalidation.changedVersionId,
            createdAt: invalidation.createdAt,
          })) ?? [],
        provenance:
          selectedProjection?.provenance.map((edge) => ({
            fromId: edge.fromId,
            relation: edge.relation,
            toId: edge.toId,
            evidenceRef: edge.evidenceRef,
          })) ?? [],
        notice:
          "来源关系仅说明产物如何形成；核查通过表示该输入快照通过既定流程，不承诺事实绝对正确。",
      },
      deliveryWorkspace: {
        bodyVersionId: currentBody?.id ?? null,
        projectRevision: selectedProjection?.project.revision ?? 0,
        gateStatus: selectedProjection?.factCheck.status ?? "not_checked",
        formalExportEnabled:
          currentBody !== null && selectedProjection?.factCheck.status === "passed",
        exports: selectedProjection?.exports.map(deliveryExportView) ?? [],
        notice:
          "工作备份不代表可发布；正式 TXT/HTML 仅在当前正文、标题、证据与核查快照一致时生成。",
      },
      settings,
      activeRunId: activeRun?.id ?? null,
      ...(this.#startupNotices.length ? { startupNotices: [...this.#startupNotices] } : {}),
      ...(selectedProjection === undefined ? {} : (() => {
        const selection = this.#service.getProjectStyleSelection(selectedProjectId);
        return selection === undefined ? {} : { projectStyle: selection ? { id: selection.id, version: selection.version, name: selection.name } : null };
      })()),
      conversationIntake: intakeState === null ? null : {
        phase: intakeState.phase, summary: intakeState.summary, proposalVersionId: intakeState.proposalVersionId,
      },
      // A superseded proposal remains available to the revision tool, not
      // to the composer's legacy confirmation button or the run status.
      brief:
        selectedProjection?.brief == null || selectedProjection.brief.id === intakeState?.invalidatedProposalVersionId
          ? null
          : {
              versionId: selectedProjection.brief.id,
              ...(() => {
                const selection = this.#service.getProjectStyleSelection(selectedProjectId);
                return selection === undefined ? {} : { styleName: selection?.name ?? null };
              })(),
              topic: selectedProjection.brief.brief.topic,
              genre: selectedProjection.brief.brief.genre,
              audience: selectedProjection.brief.brief.audience,
              targetCharacters:
                selectedProjection.brief.brief.lengthTarget.targetCharacters,
              constraints: selectedProjection.brief.brief.constraints,
              interactionMode: selectedProjection.brief.brief.interactionMode,
              authorVoice:
                selectedProjection.brief.brief.authorAuthorization.voice,
              styleReference:
                selectedProjection.brief.brief.authorAuthorization.styleReference,
              styleDecision:
                selectedProjection.brief.brief.authorAuthorization.styleDecision,
              confirmationStatus:
                selectedProjection.brief.brief.confirmationStatus,
              directionDecision:
                selectedProjection.brief.brief.authorAuthorization
                  .directionDecision,
              platform: selectedProjection.brief.brief.platform,
              publicationGoal: selectedProjection.brief.brief.publicationGoal,
              materialCount: selectedProjection.materials.length,
            },
      recoverableRuns: selectedRuns
        .flatMap((run): RecoverableRunSummary[] => {
          const failureStep = runViews.get(run.id)?.diagnostics?.trace?.findLast(step => step.kind === 'model');
          const modelFailure = failureStep?.status === 'failed' &&
            (modelServiceFailure(failureStep.errorCode, failureStep.transport?.phase, failureStep.modelFailureEvidence) || failureStep.errorCode)
            ? { ...(failureStep.connectionTarget ? { connectionTarget: failureStep.connectionTarget } : {}),
                ...(failureStep.modelFailureEvidence ? { evidence: failureStep.modelFailureEvidence } : {}),
                ...(failureStep.actorLabel ? { actorLabel: failureStep.actorLabel } : {}),
                ...(failureStep.errorCode ? { errorCode: failureStep.errorCode } : {}) } : undefined;
          if (directionRetry?.runId === run.id) return [{
            runId: run.id, sessionId: run.sessionId, status: 'waiting_user' as const,
            stopReason: directionRetry.stopReason, checkpointStage: null, nextStage: null,
            ...(modelFailure ? { modelFailure } : {}),
          }];
          if (run.status === 'failed' && selectedRuns.at(-1)?.id === run.id && !retries.retired.has(run.id) && selectedProjection) {
            const startEvent = selectedProjection.events.find(event => event.runId === run.id && event.type === 'run.started');
            const purpose = startEvent?.payload.purpose;
            const savedInstruction = textPayload(startEvent?.payload ?? {}, 'displayInstruction')?.trim();
            const hasSavedReply = selectedProjection.events.some(event => event.runId === run.id && event.type === 'tool.completed' &&
              typeof successfulToolResult(event.payload)?.reply === 'string');
            const retryableConversation = (purpose === 'writing-pack:author-conversation' ||
              (purpose === 'writing-pack:intake' && selectedProjection.brief?.brief.confirmationStatus !== 'confirmed')) &&
              !hasSavedReply && Boolean(savedInstruction) && !conversationRetryStaleness(selectedProjection, run).stale;
            if (retryableConversation && savedInstruction) {
              return [{
                runId: run.id, sessionId: run.sessionId, status: 'waiting_user' as const,
                stopReason: 'CONVERSATION_TURN_RETRY', checkpointStage: null, nextStage: null,
                preservedMessage: savedInstruction,
                ...(modelFailure ? { modelFailure } : {}),
              }];
            }
          }
          if (selectedProjection && redundantContinuation(selectedProjection, run)) return [];
          const writingRetry = (run.status === 'failed' || (run.status === 'waiting_user' && modelServiceFailure(run.stopReason))) &&
            selectedProjection?.events.some(e =>
            e.runId === run.id && e.type === 'run.started' && e.payload.purpose === 'writing-pack:draft')
            ? this.#service.writingRetry(selectedProjectId, run.id) : null;
          const historicalFailure = run.status === 'failed' ? writingRetry : null;
          if (!(historicalFailure || ['interrupted', 'waiting_user', 'budget_exhausted'].includes(run.status)) ||
            !(run.stopReason !== 'FACT_CHECK_BLOCKED' || (selectedProjection?.factCheck.status === 'blocked' &&
              selectedProjection.factCheck.assessment?.actor.kind === 'agent' && selectedProjection.factCheck.assessment.actor.runId === run.id))) return [];
          if (selectedProjection && !historicalFailure && ['interrupted', 'waiting_user', 'budget_exhausted'].includes(run.status)) {
            const startPurpose = selectedProjection.events.find(event => event.runId === run.id && event.type === 'run.started')?.payload.purpose;
            if ((startPurpose === 'writing-pack:author-conversation' || startPurpose === 'writing-pack:intake') &&
                conversationRetryStaleness(selectedProjection, run).stale) {
              return [];
            }
          }
          const checkpoint = historicalFailure ? { checkpointStage: null, nextStage: historicalFailure.stage } : selectedProjection === undefined || run.status === 'budget_exhausted'
            ? { checkpointStage: null, nextStage: null }
            : checkpointStages(selectedProjection, run.id);
          const interruption = selectedProjection === undefined ? undefined : recoveryInterruption(selectedProjection, run);
          const emptyReplies = retries.emptyReplies.get(run.id) ?? 0;
          const approval = this.#service.getCheckpointApproval(selectedProjectId, run.id);
          const canResumeByMessage = !approval && !checkpoint.checkpointStage && !checkpoint.inputRequest &&
            (historicalFailure || (run.status === 'waiting_user' && modelServiceFailure(run.stopReason) &&
              selectedProjection?.events.some(event => event.runId === run.id && event.type === 'run.started' &&
                event.payload.purpose === 'writing-pack:draft')));
          return [{
            runId: run.id,
            sessionId: run.sessionId,
            status: historicalFailure ? 'waiting_user' as const : run.status as "interrupted" | "waiting_user" | "budget_exhausted",
            stopReason: historicalFailure?.stopReason ?? run.stopReason,
            ...(canResumeByMessage ? { canResumeByMessage: true } : {}),
            ...(writingRetry?.retryBody ? { retryBodyVersionId: writingRetry.retryBody.bodyVersionId } : {}),
            ...(modelFailure ? { modelFailure } : {}),
            ...(interruption === undefined ? {} : { interruption: interruption.source === 'model' && emptyReplies > 0
              ? { ...interruption, emptyReplies } : interruption }),
            ...checkpoint,
            ...(approval ? { checkpointApproval: approval } : {}),
          }];
        }),
      lastError: lastError ?? selectedIssue ?? (savedHandoffError ? { code: 'CONVERSATION_HANDOFF_FAILED', message: savedHandoffError.message } : null) ?? (this.#handoffError?.projectId === selectedProjectId ? this.#handoffError.error : null),
      environmentNotice:
        selectedIssue ? "当前会话需要修复，原始数据仍在。其他会话可以继续使用。" : activeRun === undefined
          ? "本地保存已就绪"
          : "正在写作；已保存的内容会自动保留",
      composerHint:
        "Enter 发送 · Shift+Enter 换行 · 对话和稿件保存在这台电脑上",
    };
  }
}

export function createApplicationBridge(
  options: ApplicationBridgeOptions,
): ClientBridge {
  return new ApplicationClientBridge(options);
}
