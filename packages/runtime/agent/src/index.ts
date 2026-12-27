import { randomUUID } from "node:crypto";
import { loopBudgetUsage, recoverableRejectedReply } from '../../session/src/index.js';
import { EMPTY_TOOL_FINISH, MODEL_CONTENT_FILTER_MESSAGE } from '../../llm/src/model-service-failures.js';
import { formatToolSchemaCorrectionHint } from '../../llm/src/tool-argument-normalization.js';

import { canonicalJson, contentHash } from "../../../writing-core/src/index.js";
import type {
  CompletedToolCall,
  JsonValue,
  ModelError,
  ModelEvent,
  ModelMessage,
  ModelParameters,
  ModelProvider,
  ModelRoute, ModelRouteResolver,
  ModelRequest,
  TokenUsage,
} from "../../llm/src/index.js";
import type {
  RequestContentReference,
  RunBudget,
  RunRecord,
  SessionStore,
} from "../../session/src/index.js";
import {
  createToolPermissionGrant,
  type CreateToolPermissionGrantInput,
} from "../../tools/src/permission-grant.js";
import type {
  ToolEffect,
  ToolExecutionResult,
  ToolPermissionGrant,
  ToolRegistry,
} from "../../tools/src/index.js";
import { ToolExecutionFault } from "../../tools/src/types.js";

export type { RunBudget, RunUsage } from "../../session/src/index.js";

const REQUEST_ASSEMBLY_VERSION = "agent-request-v1";
export const RUN_PLAN_VERSION = "bounded-writing-loop-v2";
const MAX_INTERACTIVE_RETRY_WAIT_MS = 30_000;
export const MAX_FIXED_FACT_MODEL_REQUESTS = 4;
// 可选的只读辅助工具：连续格式出错时允许安全降级跳过，不因此中断核心写作或回复任务
const DEFAULT_OPTIONAL_HELPER_TOOLS: ReadonlySet<string> = new Set([
  "read_conversation_history",
  "read_author_fact_check",
  "read_legacy_style",
  "read_style_methodology",
  "read_review_discussion",
  "read_fact_record",
  "read_fact_article",
  "read_fact_evidence",
]);

export interface FinalOutputCommitInput {
  readonly projectId: string;
  readonly sessionId: string;
  readonly runId: string;
  readonly requestSnapshotId: string;
  readonly content: string;
}

export interface FinalOutputCommitter {
  commit(
    input: FinalOutputCommitInput,
  ): Promise<{ readonly artifactVersionId: string }>;
}

export class FinalOutputContinuationRequiredError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly instruction: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "FinalOutputContinuationRequiredError";
  }
}

export interface StageOutputPreview {
  readonly id: string;
  readonly stage: import('../../../writing-core/src/public-stage-output.js').PublicStageOutput;
}

export interface ResearchModelInterruption {
  readonly scopeId: string;
  readonly code: string;
}

export interface AgentRuntimeOptions {
  /** Local dispatch metadata. Never included in the provider request or its hash. */
  readonly tracePolicy?: (policy: NonNullable<AgentRuntimeOptions['requestPolicy']>) => NonNullable<AgentRuntimeOptions['requestPolicy']>;
  readonly onModelStream?: (input: { projectId: string; sessionId: string; runId: string; requestId: string; actor?: string; lifecycle?: 'started' | 'finished'; textAudience?: 'conversation'; outputPreview?: StageOutputPreview; parallelTextProgress?: { readonly requests:number; readonly completed:number; readonly failed:number; readonly total:number }; event: ModelEvent | null }) => void;
  readonly provider: ModelProvider;
  readonly resolveModel?: ModelRouteResolver;
  readonly tools: ToolRegistry;
  readonly sessions: SessionStore;
  readonly requestPolicy?: (runId: string, researchInterruption?: ResearchModelInterruption) => AgentRequestPolicy;
  readonly idFactory?: () => string;
  readonly createPermissionGrant?: (
    input: CreateToolPermissionGrantInput,
  ) => ReturnType<typeof createToolPermissionGrant>;
  readonly finalOutputCommitter?: FinalOutputCommitter;
  // Only application-owned policy may declare a durably committed tool result terminal.
  readonly completeBeforeRequest?: (runId: string) => { readonly content: string; readonly artifactVersionId: string } | null;
  readonly completeAfterTool?: (
    result: ToolExecutionResult,
  ) => { readonly content: string; readonly artifactVersionId: string } | null;
  readonly pauseAfterTool?: (
    result: ToolExecutionResult,
  ) => {
    readonly reason: string;
    readonly payload?: Readonly<Record<string, JsonValue>>;
  } | null;
  readonly pauseBeforeRequest?: (runId: string) => { readonly reason: string; readonly payload?: Readonly<Record<string, JsonValue>> } | null;
  readonly waitBeforeRetry?: (
    milliseconds: number,
    signal: AbortSignal,
  ) => Promise<void>;
}

interface RoleToolFields {
  readonly allowed?: readonly string[];
  readonly required?: readonly string[];
  readonly stringFields?: readonly string[];
}

type TextOutputTool = { readonly name: string; readonly arguments: Readonly<Record<string, JsonValue>> } & (
  { readonly format?: 'text'; readonly contentArgument: string } | { readonly format: 'json_object';
    /** A recovery attempt must not start another automatic generation loop. */
    readonly singleAttempt?: boolean;
    readonly completeArguments?: (submitted: Readonly<Record<string, JsonValue>>) => Readonly<Record<string, JsonValue>> | null;
    readonly recoverJson?: (text: string) => unknown;
    readonly formatRepairInstruction?: string }
);

export interface AgentRequestPolicy {
  readonly promptUses?: JsonValue;
  /** Runtime-owned diagnostic identity; never taken from tool arguments. */
  readonly actor?: string;
  /** Limits actual provider dispatches, including retries across restarts, for this fact-check binding. */
  readonly fixedFactBinding?: string;
  readonly fixedFactMaxModelRequests?: number;
  /** Provenance for excerpts in this request snapshot, kept on the local dispatch event. */
  readonly fixedFactEvidence?: JsonValue;
  /** Absolute deadline and local fallback on model failure for bounded research. */
  readonly researchDeadlineAt?: number;
  /** Absolute deadline for material-only research with its existing error handling. */
  readonly materialResearchDeadlineAt?: number;
  readonly textAudience?: 'conversation';
  /** Application-authorized public deliverable, not model reasoning or tool authority. */
  readonly outputPreview?: StageOutputPreview;
  /** Application-owned binding: save a complete text response through the normal
   * tool pipeline, without asking the model to reproduce it as JSON. */
  readonly textOutputTool?: TextOutputTool;
  /** One optional, tool-free pass over a validated text submission. The
   * application can replace only the fields it has independently checked. */
  readonly refineTextOutput?: (args: CompletedToolCall['arguments']) => {
    readonly messages: readonly ModelMessage[];
    readonly accept: (text: string) => CompletedToolCall['arguments'] | undefined;
  } | undefined;
  /** Opt in to a different submission format before retrying a rejected
   * single-tool response. No operation from the rejected batch was executed. */
  readonly recoverSubmission?: (feedback: NonNullable<ModelError['toolSchemaFeedback']> | 'empty') => boolean;
  /** Optional read-only helper tools that may be degraded safely if schema errors repeat. */
  readonly optionalHelperTools?: readonly string[];
  readonly expectedBodyVersionId?: string | null;
  readonly scopeId: string;
  /** Replace stale model history on a narrower correction without replenishing the assignment's retry budget. */
  readonly contextId?: string;
  /** Optional application-owned semantic task state for progress detection.
   * Include author instructions and bound input versions, excluding changing
   * receipt IDs/counters. Without it the complete user message is compared. */
  readonly progressKey?: string;
  readonly systemPrompt: string;
  readonly userMessage: string;
  readonly allowedTools: readonly string[];
  /** Tools offered to the model may be narrower than local harness save authority. */
  readonly modelTools?: readonly string[];
  /** The writer already has bound excerpts; local paging is optional on a text-only model. */
  readonly optionalMaterialRead?: boolean;
  /** When offered, reserve one model request and tool call for the submission;
   * a following workflow step may need one more of each after the scope changes. */
  readonly submissionWithinBudget?: { readonly tool: string; readonly instruction: string; readonly followingStep?: boolean };
  /** Role-specific subsets of registered fields. Tool permissions still apply. */
  readonly roleToolFields?: Readonly<Record<string, RoleToolFields>>;
  readonly toolChoice?: ModelParameters['toolChoice'];
  /** Known model output failures that allow an explicit retry of this assignment. */
  readonly pauseOnModelFailure?: readonly string[];
  /** Let a local receipt reconcile a durable result before counting a failed submission against corrections. */
  readonly recoverAfterToolFailure?: (operationId: string) => boolean;
  /** Per-stage override; never mutates the run or the stored provider profile. */
  readonly disableConfiguredThinking?: boolean;
  readonly lightReasoning?: boolean;
  /** An application decision executed through the same permissions and receipts as model tools. */
  readonly localTool?: { readonly name: string; readonly arguments: Readonly<Record<string, JsonValue>>;
    readonly recoveryOfOperationId?: string; readonly failurePauseReason?: string };
  /** Program-owned fact searches only. Reserve the subsequent local workflow operations. */
  readonly factSearchBatch?: {
    readonly calls: readonly Pick<CompletedToolCall, 'id' | 'name' | 'arguments'>[];
    readonly reservedToolCalls: number;
    readonly supplemental?: true;
  };
  readonly authorizeTool?: (call: CompletedToolCall) => boolean;
  /** Business preconditions are not role permissions; return precise correction details. */
  readonly toolValidationError?: (call: CompletedToolCall) => Extract<ToolExecutionResult, { ok: false }>['error'] | null;
  /** A trusted policy can name the same target on success and failure.
   * Unscoped failures keep the default tool-and-code grouping. */
  readonly toolFailureLoopKey?: (call: CompletedToolCall, outcome: ToolExecutionResult) => string | undefined;
  /** Request-only projection of already recorded tool output. Full events and
   * in-memory history stay intact; applications must retain errors and provenance. */
  readonly projectToolResult?: (message: ModelMessage, context: { readonly messages: readonly ModelMessage[]; readonly index: number }) => string;
  /** Request-only retirement of superseded failed submissions. The application
   * must preserve current feedback and assistant/tool pairing. Durable history
   * and recovery messages are not rewritten. */
  readonly projectHistory?: (messages: readonly ModelMessage[]) => readonly ModelMessage[];
  /** Bounded, isolated text-only children owned by this parent run. No tools,
   * cross-child history or automatic retries. Results use the normal save tool. */
  readonly parallelTextTasks?: {
    readonly tasks: readonly { readonly id: string; readonly actor: string; readonly messages: readonly ModelMessage[]; readonly promptUses?: JsonValue }[];
    /** Explicit actions only. Closing can ask once for a response without revealing the next message. */
    readonly followUp?: {
      readonly reply: string; readonly userMessages: readonly string[];
      readonly close?: { readonly reply: string; readonly userMessage: string };
    };
    /** Optional task-specific parsing of an explicit control. Persist the raw reply. */
    readonly followUpChoice?: (text: string) => string | undefined;
    readonly timeoutMs: number;
    readonly maxOutputTokens?: number;
    readonly validate: (text: string) => boolean;
    readonly combine: (results: readonly ParallelTextResult[]) => string;
  };
}

type ParallelTurn = { readonly turn: number; readonly closing?: boolean };
export type ParallelTextResult = Partial<ParallelTurn> & { readonly id: string; readonly actor: string; readonly requestId: string; readonly snapshotId: string } &
  ({ readonly ok: true; readonly text: string } | { readonly ok: false; readonly code: string });

export interface AgentRunInput {
  readonly planVersion?: string;
  readonly projectId: string;
  readonly sessionId?: string;
  readonly purpose: string;
  readonly factCheckProtocol?: 'fixed-v1';
  readonly model: string;
  readonly systemPrompt: string;
  readonly userMessage: string;
  readonly parameters: ModelParameters;
  readonly grantedPermissions: readonly string[];
  readonly expectedBodyVersionId: string | null;
  readonly budget?: RunBudget;
  readonly signal?: AbortSignal;
  readonly displayInstruction?: string;
  readonly requiredArtifactVersionIds?: readonly string[];
  readonly operationId?: string;
}

interface AgentRunFacts {
  readonly projectId: string;
  readonly sessionId: string;
  readonly runId: string;
  readonly modelRequestCount: number;
  readonly toolCallCount: number;
}

interface AgentRunError {
  readonly code: string;
  readonly message: string;
  readonly retryable: boolean;
}

export type AgentRunResult =
  | (AgentRunFacts & {
      readonly ok: true;
      readonly content: string;
      readonly finalRequestSnapshotId: string | null;
      readonly artifactVersionId: string | null;
    })
  | (AgentRunFacts & {
      readonly ok: false;
      readonly error: AgentRunError;
    });

export interface AgentRunHandle {
  readonly projectId: string;
  readonly sessionId: string;
  readonly runId: string;
  readonly result: Promise<AgentRunResult>;
  cancel(reason?: string, operationId?: string): RunRecord;
}

interface ActiveRun {
  readonly projectId: string;
  readonly sessionId: string;
  readonly runId: string;
  readonly controller: AbortController;
}

interface CollectedModelAttempt {
  readonly stream: {
    headersMs: number | null;
    firstReasoningMs: number | null;
    lastReasoningMs: number | null;
    reasoningEvents: number;
    firstContentMs: number | null;
    lastContentMs: number | null;
    contentEvents: number;
  };
  readonly text: string;
  readonly completedToolCalls: readonly CompletedToolCall[];
  readonly finishReason:
    | "stop"
    | "tool_calls"
    | "max_tokens"
    | "content_filter"
    | null;
  readonly usage: TokenUsage | null;
  readonly error: ModelError | null;
  readonly researchDeadlineExceeded?: true;
}

const researchDeadlineFailure: AgentRunError = {
  code: 'RESEARCH_DEADLINE_EXCEEDED',
  message: 'Research model request reached the stage deadline',
  retryable: false,
};
const researchBudgetFailure: AgentRunError = {
  code: 'BUDGET_EXHAUSTED',
  message: 'The remaining run budget is reserved for workflow completion',
  retryable: false,
};

function requireText(value: string, field: string): string {
  const normalized = value.trim();
  if (normalized.length === 0) throw new TypeError(`${field} must not be empty`);
  return normalized;
}

function projectRoleToolSchema(schema: Readonly<Record<string, unknown>>, fields: RoleToolFields): Readonly<Record<string, unknown>> | null {
  const registered = schema.properties;
  if (!registered || typeof registered !== 'object' || Array.isArray(registered)) return null;
  const allowed = fields.allowed;
  const required = [...new Set([...(Array.isArray(schema.required) ? schema.required as string[] : []), ...(fields.required ?? [])])];
  const stringFields = fields.stringFields ?? [];
  const properties = Object.fromEntries(Object.entries(registered).filter(([field]) => !allowed || allowed.includes(field)));
  if (allowed?.some(field => !Object.hasOwn(registered, field)) ||
      [...required, ...stringFields].some(field => !Object.hasOwn(properties, field))) return null;
  for (const field of stringFields) {
    const definition = properties[field];
    if (!definition || typeof definition !== 'object' || Array.isArray(definition)) return null;
    const { anyOf, description: _description, ...constraints } = definition as Readonly<Record<string, unknown>>;
    if (constraints.type === 'string') continue;
    if (!Array.isArray(anyOf)) return null;
    const branches = anyOf.filter(branch => branch && typeof branch === 'object' && branch.type === 'string');
    if (branches.length !== 1) return null;
    properties[field] = { ...constraints, anyOf: branches };
  }
  return { ...schema, required, properties, ...(allowed ? { additionalProperties: false } : {}) };
}

function textOutputCall(tool: TextOutputTool, text: string, requestId: string): CompletedToolCall | 'STAGE_OUTPUT_JSON_INVALID' | 'STAGE_OUTPUT_FIXED_ARGUMENT_CHANGED' {
  try {
    let args: Readonly<Record<string, JsonValue>>;
    if (tool.format === 'json_object') {
      const trimmed = text.trim();
      const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/iu.exec(trimmed);
      const jsonText = fenced?.[1] ?? trimmed;
      let parsed: unknown;
      try {
        parsed = JSON.parse(jsonText);
      } catch {
        parsed = tool.recoverJson?.(jsonText);
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 'STAGE_OUTPUT_JSON_INVALID';
      const submitted = parsed as Readonly<Record<string, JsonValue>>;
      for (const [field, value] of Object.entries(tool.arguments)) {
        if (Object.hasOwn(submitted, field) && canonicalJson(submitted[field]) !== canonicalJson(value)) {
          return 'STAGE_OUTPUT_FIXED_ARGUMENT_CHANGED';
        }
      }
      const completed = tool.completeArguments ? tool.completeArguments(submitted) : submitted;
      if (!completed) return 'STAGE_OUTPUT_JSON_INVALID';
      args = { ...completed, ...tool.arguments };
    } else {
      args = { ...tool.arguments, [tool.contentArgument]: text };
    }
    return { id: `text-output:${requestId}`, name: tool.name, rawArguments: canonicalJson(args), arguments: args };
  } catch (error) {
    if (tool.format !== 'json_object') throw error;
    return 'STAGE_OUTPUT_JSON_INVALID';
  }
}

function contentReferences(
  messages: readonly ModelMessage[],
): RequestContentReference[] {
  const references: RequestContentReference[] = [];
  messages.forEach((message, messageIndex) => {
    if (message.role !== "tool") return;
    references.push({
      kind: "tool_result",
      id: message.toolCallId,
      messageIndex,
      contentHash: contentHash(message.content),
    });
  });
  return references;
}

function usagePayload(usage: TokenUsage | null): Record<string, unknown> {
  return usage === null ? {} : { usage };
}

function failureFromModel(error: ModelError): AgentRunError {
  return {
    code: error.code,
    message: error.message,
    retryable: error.retryable,
  };
}

function failureFromRouteResolver(error: unknown): AgentRunError {
  const record = typeof error === 'object' && error !== null ? error as { code?: unknown; message?: unknown } : null;
  return {
    code: typeof record?.code === 'string' && record.code.length > 0 ? record.code : 'MODEL_ROUTE_RESOLUTION_FAILED',
    message: error instanceof Error ? error.message : typeof record?.message === 'string' ? record.message : 'Model route could not be resolved',
    retryable: false,
  };
}

function isUnknownExternalModelOutcome(error: ModelError): boolean {
  return (
    error.code === "NETWORK_ERROR" ||
    error.code === "TIMEOUT" ||
    error.code === "UNKNOWN_PROVIDER_ERROR"
  );
}

function isSafeModelRetry(error: ModelError): boolean {
  return (
    error.retryable &&
    (error.code === "RATE_LIMITED" || error.code === "PROVIDER_UNAVAILABLE")
  );
}

function validRetryDelay(delay: number | undefined): delay is number {
  return delay !== undefined && Number.isSafeInteger(Math.ceil(delay)) && delay >= 0;
}

function isUnknownExternalToolOutcome(
  effect: ToolEffect,
  result: ToolExecutionResult,
): boolean {
  if (effect !== "external_side_effect" || result.ok) return false;
  return ![
    "ABORTED",
    "TOOL_INPUT_INVALID",
    "TOOL_NOT_FOUND",
    "TOOL_PERMISSION_DENIED",
    "TOOL_TARGET_INVALID",
  ].includes(result.error.code);
}

function jsonValue(value: unknown): JsonValue {
  return JSON.parse(canonicalJson(value)) as JsonValue;
}

async function waitBeforeRetry(
  milliseconds: number,
  signal: AbortSignal,
): Promise<void> {
  if (milliseconds <= 0 || signal.aborted) return;
  await new Promise<void>((resolve) => {
    const timeout = setTimeout(done, milliseconds);
    function done(): void {
      clearTimeout(timeout);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

export class AgentRuntime {
  readonly #provider: ModelProvider;
  readonly #resolveModel: ModelRouteResolver | undefined;
  readonly #tools: ToolRegistry;
  readonly #sessions: SessionStore;
  readonly #requestPolicy: AgentRuntimeOptions["requestPolicy"];
  readonly #idFactory: () => string;
  readonly #createPermissionGrant: NonNullable<
    AgentRuntimeOptions["createPermissionGrant"]
  >;
  readonly #finalOutputCommitter: FinalOutputCommitter | undefined;
  readonly #completeBeforeRequest: NonNullable<AgentRuntimeOptions["completeBeforeRequest"]>;
  readonly #completeAfterTool: NonNullable<AgentRuntimeOptions["completeAfterTool"]>;
  readonly #onModelStream: AgentRuntimeOptions['onModelStream'];
  readonly #pauseAfterTool: NonNullable<AgentRuntimeOptions["pauseAfterTool"]>;
  readonly #pauseBeforeRequest: NonNullable<AgentRuntimeOptions["pauseBeforeRequest"]>;
  readonly #waitBeforeRetry: NonNullable<
    AgentRuntimeOptions["waitBeforeRetry"]
  >;

  constructor(options: AgentRuntimeOptions) {
    this.#onModelStream = options.onModelStream;
    this.#provider = options.provider;
    this.#resolveModel = options.resolveModel;
    this.#tools = options.tools;
    this.#sessions = options.sessions;
    this.#requestPolicy = options.requestPolicy && options.tracePolicy ? options.tracePolicy(options.requestPolicy) : options.requestPolicy;
    this.#idFactory = options.idFactory ?? randomUUID;
    this.#createPermissionGrant =
      options.createPermissionGrant ?? createToolPermissionGrant;
    this.#finalOutputCommitter = options.finalOutputCommitter;
    this.#completeBeforeRequest = options.completeBeforeRequest ?? (() => null);
    this.#completeAfterTool = options.completeAfterTool ?? (() => null);
    this.#pauseAfterTool = options.pauseAfterTool ?? (() => null);
    this.#pauseBeforeRequest = options.pauseBeforeRequest ?? (() => null);
    this.#waitBeforeRetry = options.waitBeforeRetry ?? waitBeforeRetry;
  }

  #modelBinding(input: AgentRunInput, actor: string | undefined): ModelRoute {
    return this.#resolveModel?.(actor ?? 'intake') ?? { provider: this.#provider, model: input.model };
  }

  start(input: AgentRunInput): AgentRunHandle {
    const projectId = requireText(input.projectId, "projectId");
    const purpose = requireText(input.purpose, "purpose");
    requireText(input.model, "model");
    requireText(input.systemPrompt, "systemPrompt");
    requireText(input.userMessage, "userMessage");

    let sessionId: string;
    if (input.sessionId === undefined) {
      sessionId = this.#idFactory();
      this.#sessions.createSession({ sessionId, projectId, purpose });
    } else {
      sessionId = requireText(input.sessionId, "sessionId");
      const existing = this.#sessions.getSession(sessionId);
      if (existing === null) {
        this.#sessions.createSession({ sessionId, projectId, purpose });
      } else if (existing.projectId !== projectId) {
        throw new TypeError("sessionId belongs to another project");
      }
    }

    const runId = this.#idFactory();
    this.#sessions.startRun({
      expectedBodyVersionId: input.expectedBodyVersionId,
      runId,
      sessionId,
      projectId,
      planVersion: input.planVersion ?? RUN_PLAN_VERSION,
      purpose: input.purpose,
      ...(input.factCheckProtocol === undefined ? {} : { factCheckProtocol: input.factCheckProtocol }),
      ...(input.budget === undefined ? {} : { budget: input.budget }),
      ...(input.displayInstruction === undefined
        ? {}
        : { displayInstruction: input.displayInstruction }),
      ...(input.requiredArtifactVersionIds === undefined
        ? {}
        : { requiredArtifactVersionIds: input.requiredArtifactVersionIds }),
      ...(input.operationId === undefined
        ? {}
        : { operationId: input.operationId }),
    });
    return this.#launch(input, {
      projectId,
      sessionId,
      runId,
      controller: new AbortController(),
    });
  }

  resume(input: AgentRunInput, runIdInput: string): AgentRunHandle {
    const projectId = requireText(input.projectId, "projectId");
    const runId = requireText(runIdInput, "runId");
    const run = this.#sessions.getRun(runId);
    if (run === null || run.projectId !== projectId || run.status !== "running") {
      throw new TypeError("runId is not ready for runtime resume");
    }
    if (input.sessionId !== undefined && input.sessionId !== run.sessionId) {
      throw new TypeError("sessionId does not match the recovered run");
    }
    requireText(input.purpose, "purpose");
    requireText(input.model, "model");
    requireText(input.systemPrompt, "systemPrompt");
    requireText(input.userMessage, "userMessage");
    return this.#launch(
      { ...input, sessionId: run.sessionId },
      {
        projectId,
        sessionId: run.sessionId,
        runId,
        controller: new AbortController(),
      },
    );
  }

  #launch(input: AgentRunInput, active: ActiveRun): AgentRunHandle {
    const { projectId, sessionId, runId } = active;
    let resolveCancelled!: (result: AgentRunResult) => void;
    const cancelledResult = new Promise<AgentRunResult>(resolve => { resolveCancelled = resolve; });
    const cancel = (reason = "user_stop", operationId = this.#idFactory()): RunRecord => {
      const cancelled = this.#sessions.cancelRun({
        projectId,
        runId,
        operationId,
        reason,
      });
      // Local authority is revoked durably before any provider is notified.
      // Settling the public handle never waits for an uncooperative provider.
      resolveCancelled(this.#cancelledResult(active));
      active.controller.abort(reason);
      return cancelled;
    };

    if (input.signal?.aborted) {
      cancel("external_abort");
      return {
        projectId,
        sessionId,
        runId,
        result: Promise.resolve(this.#cancelledResult(active)),
        cancel,
      };
    }
    input.signal?.addEventListener(
      "abort",
      () => {
        const current = this.#sessions.getRun(runId);
        if (
          current !== null &&
          !["completed", "failed", "cancelled", "budget_exhausted"].includes(
            current.status,
          )
        ) {
          cancel("external_abort");
        }
      },
      { once: true },
    );

    const result = Promise.race([this.#execute(input, active), cancelledResult]).finally(() => {
      try { this.#onModelStream?.({ projectId, sessionId, runId, requestId: '', event: null }); } catch { /* optional observer */ }
    });
    return { projectId, sessionId, runId, result, cancel };
  }

  async run(input: AgentRunInput): Promise<AgentRunResult> {
    return this.start(input).result;
  }

  #facts(active: ActiveRun): AgentRunFacts {
    const run = this.#sessions.getRun(active.runId);
    return {
      projectId: active.projectId,
      sessionId: active.sessionId,
      runId: active.runId,
      modelRequestCount: run?.usage.modelRequests ?? 0,
      toolCallCount: run?.usage.toolCalls ?? 0,
    };
  }

  #cancelledResult(active: ActiveRun): AgentRunResult {
    return {
      ok: false,
      ...this.#facts(active),
      error: {
        code: "CANCELLED",
        message: "Run was cancelled",
        retryable: false,
      },
    };
  }

  #completeRun(active: ActiveRun, snapshotId: string | null, content: string, artifactVersionId: string | null): AgentRunResult {
    if (this.#sessions.getRun(active.runId)?.status === "cancelled") return this.#cancelledResult(active);
    this.#sessions.finishRun({
      projectId: active.projectId,
      runId: active.runId,
      operationId: this.#idFactory(),
      status: "completed",
      stopReason: null,
      payload: { finalRequestSnapshotId: snapshotId, artifactVersionId, outputHash: contentHash(content) },
    });
    return { ok: true, ...this.#facts(active), content, finalRequestSnapshotId: snapshotId, artifactVersionId };
  }

  #budgetResult(active: ActiveRun): AgentRunResult {
    return {
      ok: false,
      ...this.#facts(active),
      error: {
        code: "BUDGET_EXHAUSTED",
        message: "Run budget was exhausted before the next operation",
        retryable: false,
      },
    };
  }

  #unknownOutcomeResult(active: ActiveRun): AgentRunResult {
    return {
      ok: false,
      ...this.#facts(active),
      error: {
        code: "UNKNOWN_EXTERNAL_OUTCOME",
        message: "External operation outcome is unknown and requires reconciliation",
        retryable: false,
      },
    };
  }

  async #runFactSearchBatch(active: ActiveRun, input: AgentRunInput, policy: AgentRequestPolicy,
    batch: NonNullable<AgentRequestPolicy['factSearchBatch']>, permissionGrant: ToolPermissionGrant): Promise<AgentRunResult | null> {
    const { projectId, runId } = active;
    if (policy.actor !== 'fact_check' || !Number.isSafeInteger(batch.reservedToolCalls) || batch.reservedToolCalls < 1 ||
        this.#tools.effectFor('search_fact_sources') !== 'read_only' || batch.calls.some(call => call.name !== 'search_fact_sources') ||
        new Set(batch.calls.map(call => call.id)).size !== batch.calls.length) {
      return this.#failRun(active, 'FACT_SEARCH_BATCH_INVALID', 'Invalid fixed fact search batch policy', false);
    }
    const run = this.#sessions.getRun(runId)!;
    const events = this.#sessions.listRunEvents(runId);
    const used = loopBudgetUsage(run, events);
    const remaining = run.budget.maxToolCalls - used.toolCalls;
    if (remaining < batch.reservedToolCalls && !batch.supplemental) {
      this.#sessions.finishRun({ projectId, runId, operationId: this.#idFactory(), status: 'budget_exhausted', stopReason: 'BUDGET_EXHAUSTED',
        payload: { actor: policy.actor, remainingToolCalls: remaining, neededToolCalls: batch.reservedToolCalls } });
      return this.#budgetResult(active);
    }
    const requestId = this.#idFactory();
    const canRejudge = !batch.supplemental || used.modelRequests < run.budget.maxModelRequests &&
      (!policy.fixedFactBinding || events.filter(event => event.type === 'request.dispatch_attempted' &&
        event.payload.fixedFactBinding === policy.fixedFactBinding).length < (policy.fixedFactMaxModelRequests ?? MAX_FIXED_FACT_MODEL_REQUESTS));
    const admitted = canRejudge ? Math.max(0, remaining - batch.reservedToolCalls) : 0;
    const skipReason = canRejudge ? 'TOOL_BUDGET_EXHAUSTED' : 'MODEL_BUDGET_EXHAUSTED';
    for (const call of batch.calls.slice(admitted)) {
      this.#sessions.recordRunEvent({ projectId, runId, operationId: this.#idFactory(), type: 'search.skipped',
        payload: { requestId, callId: call.id, query: call.arguments.query, claimIds: call.arguments.claimIds,
          actor: policy.actor, origin: 'harness_workflow', fixedFactSearch: true, reason: skipReason, queryDispatched: false, quotaCharged: false } });
    }
    const plans: { operationId: string; call: CompletedToolCall }[] = [];
    let preparationError: unknown;
    try {
      for (const item of batch.calls.slice(0, admitted)) {
        const call = { ...item, rawArguments: canonicalJson(item.arguments) };
        const operationId = this.#idFactory();
        const operation = { requestId, callId: call.id, toolName: call.name, arguments: call.arguments,
          origin: 'harness_workflow', fixedFactSearch: true };
        this.#sessions.prepareRuntimeOperation({ operationId, projectId, runId, kind: 'tool_call', effect: 'read_only', input: operation });
        const dispatched = this.#sessions.dispatchRuntimeOperation({ operationId, projectId, runId, eventType: 'tool.requested',
          eventPayload: { ...operation, actor: policy.actor }, budgetUse: { toolCalls: 1 } });
        if (!dispatched.dispatched) break;
        plans.push({ operationId, call });
      }
    } catch (error) {
      preparationError = error;
    }
    const outcomes = await Promise.allSettled(plans.map(async ({ operationId, call }) => {
      // Permission checks use the owning policy for every word. Sibling search
      // receipts can advance planning but cannot change who authorized this batch.
      const failure = (error: Extract<ToolExecutionResult, { ok: false }>['error']): ToolExecutionResult =>
        ({ ok: false, operationId, runId, toolName: call.name, callId: call.id, error });
      let result: ToolExecutionResult;
      try {
        const allowed = policy.allowedTools.includes(call.name) && (policy.authorizeTool?.(call) ?? true);
        const error = allowed ? policy.toolValidationError?.(call) : { code: 'TOOL_PERMISSION_DENIED',
          message: "Tool or target is outside this actor's assigned scope", retryable: false, details: {} };
        const searchArguments = { query: call.arguments.query ?? null };
        result = error ? failure(error) : await this.#tools.execute({ ...call, arguments: searchArguments, rawArguments: canonicalJson(searchArguments) },
          { projectId, runId, operationId, abortSignal: active.controller.signal, permissionGrant,
            expectedBodyVersionId: policy.expectedBodyVersionId === undefined ? input.expectedBodyVersionId : policy.expectedBodyVersionId,
            fixedFactSearch: true });
      } catch {
        result = failure({ code: 'TOOL_EXECUTION_FAILED', message: 'The fixed search tool could not complete', retryable: false, details: {} });
      }
      if (this.#sessions.getRun(runId)?.status === 'budget_exhausted') return;
      this.#sessions.settleRuntimeOperation({ operationId, projectId, runId, state: result.ok ? 'completed' : 'failed',
        eventType: result.ok ? 'tool.completed' : 'tool.failed',
        eventPayload: { requestId, callId: call.id, fixedFactSearch: true, result },
        ...(result.ok ? { result: jsonValue(result) } : { error: jsonValue(result) }) });
    }));
    if (this.#sessions.getRun(runId)?.status === 'cancelled') return this.#cancelledResult(active);
    if (this.#sessions.getRun(runId)?.status === 'budget_exhausted') return this.#budgetResult(active);
    const rejected = outcomes.find(outcome => outcome.status === 'rejected');
    if (rejected) throw rejected.reason;
    if (preparationError) throw preparationError;
    return null;
  }

  #waitingUserResult(active: ActiveRun): AgentRunResult {
    return {
      ok: false,
      ...this.#facts(active),
      error: {
        code: "USER_CONFIRMATION_REQUIRED",
        message: "The run reached a user confirmation checkpoint",
        retryable: false,
      },
    };
  }

  #deferProviderRetry(active: ActiveRun, payload: Readonly<Record<string, JsonValue>>): AgentRunResult {
    const reason = payload.invalidRetryAfter === true
      ? '模型服务返回的重试时间无效，已保存进度并暂停自动重试；请检查服务状态后继续。'
      : '模型服务要求稍后重试，已保存进度并暂停等待；请在建议时间后继续。';
    this.#sessions.pauseRun({ projectId: active.projectId, runId: active.runId, operationId: this.#idFactory(),
      reason: 'PROVIDER_RETRY_DEFERRED', payload: { ...payload, reason } });
    return { ok: false, ...this.#facts(active), error: { code: 'PROVIDER_RETRY_DEFERRED', message: reason, retryable: true } };
  }

  #failRun(
    active: ActiveRun,
    code: string,
    message: string,
    retryable: boolean,
    outputPolicy?: AgentRequestPolicy,
    pauseRejectedReply = false,
  ): AgentRunResult {
    const current = this.#sessions.getRun(active.runId);
    if (current?.status === "cancelled") return this.#cancelledResult(active);
    if (current?.status === "budget_exhausted") return this.#budgetResult(active);
    if (current?.status === "waiting_user") {
      return this.#unknownOutcomeResult(active);
    }
    if (outputPolicy && (pauseRejectedReply || outputPolicy.pauseOnModelFailure?.includes(code))) {
      this.#sessions.pauseRun({ projectId: active.projectId, runId: active.runId, operationId: this.#idFactory(),
        reason: code, payload: { code, actor: outputPolicy.actor, nextStage: outputPolicy.fixedFactBinding ? 'fact_check' : outputPolicy.actor } });
      return { ok: false, ...this.#facts(active), error: { code, message, retryable: true } };
    }
    this.#sessions.finishRun({
      projectId: active.projectId,
      runId: active.runId,
      operationId: this.#idFactory(),
      status: "failed",
      stopReason: code,
      payload: { code },
    });
    return {
      ok: false,
      ...this.#facts(active),
      error: { code, message, retryable },
    };
  }

  async #collectModelAttempt(
    request: ModelRequest,
    provider: ModelProvider,
    active: ActiveRun,
    textAudience?: 'conversation',
    actor?: string,
    outputPreview?: StageOutputPreview,
    observe = true,
    researchDeadlineAt?: number,
  ): Promise<CollectedModelAttempt> {
    let text = "";
    const completedToolCalls: CompletedToolCall[] = [];
    let finishReason: CollectedModelAttempt["finishReason"] = null;
    let usage: TokenUsage | null = null;
    let error: ModelError | null = null;
    const began = performance.now();
    const stream: CollectedModelAttempt['stream'] = {
      headersMs: null,
      firstReasoningMs: null,
      lastReasoningMs: null,
      reasoningEvents: 0,
      firstContentMs: null,
      lastContentMs: null,
      contentEvents: 0,
    };
    const deadlineController = researchDeadlineAt === undefined ? undefined : new AbortController();
    const signal = deadlineController ? AbortSignal.any([active.controller.signal, deadlineController.signal]) : request.signal;
    const providerRequest = deadlineController
      ? Object.defineProperty({ ...request }, 'signal', { value: signal, enumerable: false })
      : request;
    const expireIfDue = (): boolean => {
      if (researchDeadlineAt === undefined || Date.now() < researchDeadlineAt) return false;
      deadlineController?.abort(researchDeadlineFailure.code);
      return true;
    };
    const preview = (event: ModelEvent | null, lifecycle?: 'started' | 'finished'): void => {
      if (!observe || active.controller.signal.aborted || this.#sessions.getRun(active.runId)?.status !== 'running') return;
      // Presentation must not affect model execution, persistence or cancellation.
      try { this.#onModelStream?.({ projectId: active.projectId, sessionId: active.sessionId, runId: active.runId, requestId: request.requestId, ...(actor ? { actor } : {}), ...(!signal?.aborted && lifecycle ? { lifecycle } : {}), ...(textAudience ? { textAudience } : {}), ...(outputPreview ? { outputPreview } : {}), event: signal?.aborted ? null : event }); } catch { /* optional observer */ }
    };
    let stopWaiting: (() => void) | undefined;
    const consume = async (): Promise<void> => {
      // Check again immediately before calling the provider. Snapshot writes and
      // presentation callbacks may have used the last of the stage's time.
      if (signal?.aborted || expireIfDue()) return;
      try {
        for await (const event of provider.stream(providerRequest)) {
          if (signal?.aborted || expireIfDue() || active.controller.signal.aborted || this.#sessions.getRun(active.runId)?.status !== 'running') break;
          const elapsed = Math.round(performance.now() - began);
          if (event.type === 'response_activity' && event.phase === 'headers') stream.headersMs ??= elapsed;
          if (event.type === 'response_activity' && event.phase === 'reasoning') {
            stream.firstReasoningMs ??= elapsed; stream.lastReasoningMs = elapsed; stream.reasoningEvents++;
          }
          if ((event.type === 'response_activity' && event.phase === 'content') || (event.type === 'text_delta' && event.delta.length > 0)
            || (event.type === 'tool_call_delta' && event.argumentsDelta.length > 0)) {
            stream.firstContentMs ??= elapsed; stream.lastContentMs = elapsed; stream.contentEvents++;
          }
          preview(event);
          switch (event.type) {
            case "text_delta":
              text += event.delta;
              break;
            case "tool_call_complete":
              completedToolCalls.push(event.call);
              break;
            case "usage":
              usage = event.usage;
              break;
            case "completed":
              finishReason = event.finishReason;
              if (event.finishReason === 'content_filter') {
                error = { code: 'MODEL_CONTENT_FILTERED', message: MODEL_CONTENT_FILTER_MESSAGE, retryable: false };
              }
              break;
            case "error":
              error = event.error;
              break;
            case "tool_call_delta":
              break;
          }
          if (stopWaiting && (event.type === 'completed' || event.type === 'error')) {
            // The terminal event is authoritative even when adapter cleanup
            // needs more time to close its iterator.
            stopWaiting();
            break;
          }
        }
      } catch {
        if (!signal?.aborted) error = {
          code: "UNKNOWN_PROVIDER_ERROR",
          message: "Model provider failed after dispatch",
          retryable: false,
        };
      }
    };
    preview(null, 'started');
    if (researchDeadlineAt !== undefined && signal) {
      const deadlineAt = researchDeadlineAt;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const stopped = new Promise<void>(resolve => { stopWaiting = resolve; });
      const stop = () => stopWaiting?.();
      const schedule = () => {
        if (!expireIfDue()) timer = setTimeout(schedule, Math.min(deadlineAt - Date.now(), 2 ** 31 - 1));
      };
      signal.addEventListener('abort', stop, { once: true });
      try {
        if (!signal.aborted) {
          schedule();
          // A provider that ignores AbortSignal can neither hold the stage
          // open past its deadline nor publish events or tools after it.
          await Promise.race([consume(), stopped]);
          if (!signal.aborted) expireIfDue();
        }
      } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', stop);
      }
    } else {
      await consume();
    }
    preview(null, !error && finishReason !== null ? 'finished' : undefined);
    return { text, completedToolCalls, finishReason, usage, error, stream,
      ...(deadlineController?.signal.aborted ? { researchDeadlineExceeded: true } : {}) };
  }

  async #refineTextOutput(active: ActiveRun, policy: AgentRequestPolicy, binding: ModelRoute,
    primary: ModelRequest, call: CompletedToolCall): Promise<CompletedToolCall> {
    const { projectId, sessionId, runId } = active;
    const run = this.#sessions.getRun(runId);
    if (!run || run.status !== 'running' || !policy.refineTextOutput || !policy.textOutputTool) return call;
    const events = this.#sessions.listRunEvents(runId);
    const used = loopBudgetUsage(run, events);
    if (used.modelRequests >= run.budget.maxModelRequests || used.toolCalls >= run.budget.maxToolCalls ||
        events.some(e => e.type === 'request.dispatch_attempted' && e.payload.refinementScope === policy.scopeId)) return call;
    const refinement = policy.refineTextOutput(call.arguments);
    if (!refinement) return call;
    const requestId = this.#idFactory(), snapshotId = this.#idFactory(), operationId = this.#idFactory();
    const request: ModelRequest = { requestId, model: primary.model, parameters: structuredClone(primary.parameters),
      messages: [...refinement.messages] };
    Object.defineProperty(request, 'signal', { value: active.controller.signal, enumerable: false });
    let snapshot;
    try { snapshot = binding.provider.snapshotRequest(request); } catch { return call; }
    this.#sessions.saveRequestSnapshot({ snapshotId, projectId, sessionId, runId, request,
      ...(binding.connectionProfile ? { connectionProfile: binding.connectionProfile } : {}),
      provider: { id: binding.provider.id, adapterVersion: binding.provider.adapterVersion, ...snapshot },
      toolSchemas: [], assemblyVersion: REQUEST_ASSEMBLY_VERSION, contentReferences: contentReferences(request.messages) });
    const meta = { requestId, snapshotId, attemptIndex: 0, refinementOf: primary.requestId,
      refinementScope: policy.scopeId, ...(policy.actor ? { actor: policy.actor } : {}) };
    this.#sessions.prepareRuntimeOperation({ projectId, runId, operationId, kind: 'model_request', effect: 'external_side_effect', input: meta });
    const dispatched = this.#sessions.dispatchRuntimeOperation({ projectId, runId, operationId,
      eventType: 'request.dispatch_attempted', eventPayload: meta, budgetUse: { modelRequests: 1 } });
    if (!dispatched.dispatched) return call;
    const reply = await this.#collectModelAttempt(request, binding.provider, active, undefined, policy.actor);
    if (this.#sessions.getRun(runId)?.status !== 'running') return call;
    const ok = !reply.error && reply.finishReason === 'stop' && !reply.completedToolCalls.length;
    const args = ok ? refinement.accept(reply.text) : undefined;
    const checked = args && textOutputCall(policy.textOutputTool, canonicalJson(args), primary.requestId);
    const revised = checked && typeof checked !== 'string' ? checked : undefined;
    const error = { code: reply.error?.code ?? 'MODEL_RESPONSE_INVALID',
      message: '局部改写没有完成，已保留本次原有修改。', retryable: false };
    const responseTextHash = contentHash(reply.text);
    this.#sessions.settleRuntimeOperation({ projectId, runId, operationId, state: ok ? 'completed' : 'failed',
      eventType: ok ? 'request.completed' : 'request.failed', tokenUsage: reply.usage,
      eventPayload: { ...meta, stream: reply.stream, ...usagePayload(reply.usage), refinementApplied: !!revised,
        ...(ok ? { finishReason: 'stop', responseText: reply.text, responseTextHash, toolCallIds: [] } : { error }) },
      ...(ok ? { result: { responseTextHash } } : { error }) });
    return revised ?? call;
  }

  async #collectParallelText(input: AgentRunInput, active: ActiveRun, policy: AgentRequestPolicy): Promise<
    { readonly ok: true; readonly attempt: CollectedModelAttempt; readonly requestId: string; readonly snapshotId: string } |
    { readonly ok: false; readonly result: AgentRunResult }> {
    const batch = policy.parallelTextTasks!;
    const followUp = batch.followUp;
    if (batch.tasks.length < 1 || batch.tasks.length > 3 || new Set(batch.tasks.map(t => t.id)).size !== batch.tasks.length ||
        (followUp && (!followUp.reply.trim() || followUp.userMessages.length > 3 ||
          (followUp.close && (!followUp.close.reply.trim() || followUp.reply === followUp.close.reply)))) ||
        !Number.isFinite(batch.timeoutMs) || batch.timeoutMs < 1 || batch.timeoutMs > 180000 || !policy.textOutputTool) {
      return { ok:false, result:this.#failRun(active, 'PARALLEL_TEXT_POLICY_INVALID', 'Invalid bounded text task policy', false) };
    }
    const { projectId, sessionId, runId } = active;
    // The exact assignment, body, personas, model and output cap bind reuse.
    // Completed children survive process replacement; only explicit resume
    // permits another attempt at children that failed in an earlier segment.
    let bindings: Map<string, ModelRoute>;
    try {
      bindings = new Map(batch.tasks.map(task => [task.id, this.#modelBinding(input, task.actor)]));
    } catch (error) {
      const failure = failureFromRouteResolver(error);
      return { ok:false, result:this.#failRun(active, failure.code, failure.message, failure.retryable) };
    }
    const batchId = contentHash(canonicalJson({ scope:policy.scopeId, model:input.model, bindings:batch.tasks.map(task => {
      const binding = bindings.get(task.id)!;
      return { id:task.id, actor:task.actor, provider:binding.provider.id, model:binding.model };
    }), tasks:batch.tasks, ...(followUp ? { followUp } : {}),
      parameters:input.parameters, maxOutputTokens:batch.maxOutputTokens ?? null }));
    const events = this.#sessions.listRunEvents(runId);
    const resumeSeq = events.findLast(e => e.type === 'run.resumed')?.projectSeq ?? 0;
    const cached = new Map<string, ParallelTextResult>();
    const pendingTurns = new Map<string, ParallelTurn>();
    // Rebuild the same private context from a durable control reply on resume.
    const nextTurn = (text: string, {turn, closing}: ParallelTurn): ParallelTurn | undefined => {
      if (!followUp || closing || turn > followUp.userMessages.length) return;
      const reply = batch.followUpChoice ? batch.followUpChoice(text) : text.trim();
      if (reply === followUp.reply) return {turn:turn + 1};
      if (followUp.close && reply === followUp.close.reply) return {turn, closing:true};
    };
    for (const task of batch.tasks) {
      const event = events.findLast(e => e.payload.parallelBatchId === batchId && e.payload.parallelTaskId === task.id &&
        (e.type === 'request.completed' || e.type === 'request.failed' && e.projectSeq > resumeSeq));
      if (!event) continue;
      const step = { turn:Number(event.payload.parallelTurn ?? 1), closing:event.payload.parallelClosing === true };
      const identity = { id:task.id, actor:task.actor, requestId:String(event.payload.requestId), snapshotId:String(event.payload.snapshotId), ...step };
      if (event.type === 'request.completed' && typeof event.payload.responseText === 'string') {
        const next = nextTurn(event.payload.responseText, step);
        if (next) pendingTurns.set(task.id, next);
        else if (batch.validate(event.payload.responseText)) cached.set(task.id, { ...identity, ok:true, text:event.payload.responseText });
      } else if (event.type === 'request.failed') cached.set(task.id, { ...identity, ok:false,
        code:String((event.payload.error as { code?:string } | undefined)?.code ?? 'PARALLEL_TEXT_INVALID') });
    }
    const needed = batch.tasks.filter(t => !cached.has(t.id));
    const run = this.#sessions.getRun(runId)!;
    const used = loopBudgetUsage(run, events);
    // Pre-admit the whole fan-out AND its local save before any paid request.
    // Otherwise one sibling exhausting the run prevents the others settling.
    if (used.modelRequests + needed.length > run.budget.maxModelRequests || used.toolCalls + 1 > run.budget.maxToolCalls) {
      this.#sessions.finishRun({ projectId, runId, operationId:this.#idFactory(), status:'budget_exhausted', stopReason:'BUDGET_EXHAUSTED',
        payload:{ parallelBatchId:batchId, neededModelRequests:needed.length, neededToolCalls:1 } });
      return { ok:false, result:this.#budgetResult(active) };
    }
    const prepare = (task: typeof batch.tasks[number], step: ParallelTurn) => {
      const requestId = this.#idFactory(), snapshotId = this.#idFactory(), operationId = this.#idFactory();
      const binding = bindings.get(task.id)!;
      const messages = structuredClone([...task.messages]);
      if (followUp) {
        for (const content of followUp.userMessages.slice(0, step.turn - 1)) {
          messages.push({ role:'assistant', content:followUp.reply }, { role:'user', content });
        }
        if (step.closing && followUp.close) {
          messages.push({ role:'assistant', content:followUp.close.reply }, { role:'user', content:followUp.close.userMessage });
        }
      }
      const request: ModelRequest = { requestId, model:binding.model, messages, parameters:{ ...input.parameters,
        toolChoice:'none', ...(batch.maxOutputTokens === undefined ? {} : { maxOutputTokens:Math.min(input.parameters.maxOutputTokens ?? batch.maxOutputTokens, batch.maxOutputTokens) }) } };
      const providerSnapshot = binding.provider.snapshotRequest(request);
      this.#sessions.saveRequestSnapshot({ snapshotId, projectId, sessionId, runId, request,
        ...(binding.connectionProfile ? { connectionProfile: binding.connectionProfile } : {}),
        provider:{ id:binding.provider.id, adapterVersion:binding.provider.adapterVersion, ...providerSnapshot }, toolSchemas:[],
        assemblyVersion:REQUEST_ASSEMBLY_VERSION, contentReferences:contentReferences(request.messages) });
      return { task, step, request, requestId, snapshotId, operationId, provider:binding.provider, providerSnapshot };
    };
    // Persist every initial snapshot before launching. Follow-ups are prepared
    // only after this child has explicitly requested the next message.
    let plans;
    try {
      plans = needed.map(task => prepare(task, pendingTurns.get(task.id) ?? {turn:1}));
    } catch {
      return { ok:false, result:this.#failRun(active, 'REQUEST_ASSEMBLY_FAILED', 'Parallel text request could not be assembled', false) };
    }
    let completed = [...cached.values()].filter(r => r.ok).length;
    let failed = cached.size - completed;
    let requests = needed.length;
    const progress = (lifecycle?: 'started' | 'finished') => {
      if (active.controller.signal.aborted || this.#sessions.getRun(runId)?.status !== 'running') return;
      try { this.#onModelStream?.({ projectId, sessionId, runId, requestId:`parallel:${batchId}`, ...(policy.actor ? { actor:policy.actor } : {}),
        ...(lifecycle ? { lifecycle } : {}), event:null,
        parallelTextProgress:{ requests, completed, failed, total:batch.tasks.length } }); } catch { /* observer */ }
    };
    progress('started');
    const deadline = performance.now() + batch.timeoutMs;
    const collect = async (plan: ReturnType<typeof prepare>): Promise<ParallelTextResult> => {
      const { task, step, request, requestId, snapshotId, operationId } = plan;
      const identity = { id:task.id, actor:task.actor, requestId, snapshotId, ...step };
      const parallel = { parallelBatchId:batchId, parallelTaskId:task.id, parallelTurn:step.turn, ...(step.closing ? {parallelClosing:true} : {}) };
      this.#sessions.prepareRuntimeOperation({ projectId, runId, operationId, kind:'model_request', effect:'external_side_effect',
        input:{ requestId, snapshotId, attemptIndex:0, ...parallel } });
      const dispatched = this.#sessions.dispatchRuntimeOperation({ projectId, runId, operationId, eventType:'request.dispatch_attempted',
        eventPayload:{ actor:task.actor, requestId, snapshotId, attemptIndex:0, ...parallel,
          ...(task.promptUses ? { promptUses: task.promptUses } : {}) }, budgetUse:{ modelRequests:1 } });
      if (!dispatched.dispatched) return { ...identity, ok:false as const, code:'BUDGET_EXHAUSTED' };
      const controller = new AbortController();
      let stop!: () => void;
      const stopped = new Promise<null>(resolve => { stop = () => { controller.abort(active.controller.signal.reason); resolve(null); }; });
      active.controller.signal.addEventListener('abort', stop, { once:true });
      if (active.controller.signal.aborted) stop();
      Object.defineProperty(request, 'signal', { value:controller.signal, enumerable:false });
      const began = performance.now();
      let timedOut = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const expired = new Promise<null>(resolve => { timer = setTimeout(() => { timedOut = true; controller.abort('parallel_task_timeout'); resolve(null); }, Math.max(1, deadline - began)); });
      // Race also protects the parent from providers that ignore AbortSignal.
      const attempt = await Promise.race([this.#collectModelAttempt(request, plan.provider, { ...active, controller }, undefined, task.actor, undefined, false), expired, stopped]);
      clearTimeout(timer);
      active.controller.signal.removeEventListener('abort', stop);
      if (this.#sessions.getRun(runId)?.status !== 'running') return { ...identity, ok:false as const, code:'ABORTED' };
      const valid = !timedOut && attempt && !attempt.error && attempt.finishReason === 'stop' && attempt.completedToolCalls.length === 0 &&
        (!!nextTurn(attempt.text, step) || batch.validate(attempt.text));
      const code = timedOut ? 'PARALLEL_TASK_TIMEOUT' : attempt?.error?.code ?? 'PARALLEL_TEXT_INVALID';
      const eventPayload = { actor:task.actor, requestId, snapshotId, attemptIndex:0, ...parallel,
        stream:attempt?.stream ?? { totalMs:Math.round(performance.now() - began) }, ...usagePayload(attempt?.usage ?? null),
        ...(valid ? { finishReason:'stop', responseText:attempt.text, responseTextHash:contentHash(attempt.text), toolCallIds:[] }
          : { error:{ code, message:attempt?.error?.message ?? 'This simulated reader did not return a usable complete reaction', retryable:false },
              ...(attempt?.error?.transport ? { transport:attempt.error.transport } : {}),
              ...(attempt?.error?.status ? { providerHttpStatus:attempt.error.status } : {}),
              ...(attempt?.error?.providerDetail ? { providerDetail:attempt.error.providerDetail } : {}),
              ...(attempt?.error?.providerRequestId ? { providerRequestId:attempt.error.providerRequestId } : {}),
              ...(attempt?.error?.connectionIssue ? { connectionIssue:attempt.error.connectionIssue } : {}),
              ...(validRetryDelay(attempt?.error?.retryAfterMs) ? { retryAfterMs:attempt.error.retryAfterMs } : {}),
              ...(attempt?.text ? { responseText:attempt.text, responseTextHash:contentHash(attempt.text) } : {}),
              ...(plan.providerSnapshot.outputTokenLimit ? { outputTokenLimit:plan.providerSnapshot.outputTokenLimit } : {}) }) };
      // Text-only children cannot change external business state. An uncertain
      // response is missing feedback, not an unknown article write that freezes
      // the parent. Preserve the exact transport error, never fabricate text.
      this.#sessions.settleRuntimeOperation({ projectId, runId, operationId, state:valid ? 'completed' : 'failed',
        eventType:valid ? 'request.completed' : 'request.failed', eventPayload, tokenUsage:attempt?.usage ?? null,
        ...(valid ? { result:{ responseTextHash:contentHash(attempt.text) } } : { error:{ code } }) });
      return valid ? { ...identity, ok:true as const, text:attempt.text } : { ...identity, ok:false as const, code };
    };
    const children = plans.map(async plan => {
      let result = await collect(plan);
      let step = plan.step;
      while (result.ok) {
        const next = nextTurn(result.text, step);
        if (!next) break;
        if (active.controller.signal.aborted) return { ...result, ok:false as const, code:'ABORTED' };
        if (performance.now() >= deadline) {
          result = { ...result, ok:false, code:'PARALLEL_TASK_TIMEOUT' };
          break;
        }
        if (used.modelRequests + requests >= run.budget.maxModelRequests) return { ...result, ok:false as const, code:'BUDGET_EXHAUSTED' };
        step = next;
        const nextPlan = prepare(plan.task, step);
        requests++;
        progress();
        result = await collect(nextPlan);
      }
      if (result.ok) completed++; else failed++;
      progress();
      return result;
    });
    const settled = await Promise.allSettled(children);
    if (this.#sessions.getRun(runId)?.status === 'cancelled') return { ok:false, result:this.#cancelledResult(active) };
    // Persistence/programming errors are NOT missing reader feedback.
    const rejected = settled.find(r => r.status === 'rejected');
    if (rejected?.status === 'rejected') throw rejected.reason;
    settled.forEach(r => { if (r.status === 'fulfilled') cached.set(r.value.id, r.value); });
    const results = batch.tasks.map(t => cached.get(t.id)!);
    const successful = results.find(r => r.ok);
    progress('finished');
    if (results.some(result => !result.ok && result.code === 'BUDGET_EXHAUSTED')) {
      this.#sessions.finishRun({ projectId, runId, operationId:this.#idFactory(), status:'budget_exhausted', stopReason:'BUDGET_EXHAUSTED',
        payload:{ parallelBatchId:batchId, neededModelRequests:1, neededToolCalls:1 } });
      return { ok:false, result:this.#budgetResult(active) };
    }
    if (!successful) {
      // This stage failed, but retain its assignment for an explicit retry;
      // terminal failure would force a new workflow and lose this entry point.
      this.#sessions.pauseRun({ projectId, runId, operationId:this.#idFactory(), reason:'PARALLEL_TEXT_ALL_FAILED',
        payload:{ parallelBatchId:batchId, failedTaskIds:results.map(r => r.id) } });
      return { ok:false, result:{ ok:false, ...this.#facts(active), error:{ code:'PARALLEL_TEXT_ALL_FAILED',
        message:'All simulated readers failed; no reader report was saved', retryable:true } } };
    }
    return { ok:true, requestId:successful.requestId, snapshotId:successful.snapshotId,
      attempt:{ text:batch.combine(results), completedToolCalls:[], finishReason:'stop', usage:null, error:null, stream:{} as CollectedModelAttempt['stream'] } };
  }

  async #execute(
    input: AgentRunInput,
    active: ActiveRun,
  ): Promise<AgentRunResult> {
    const { projectId, sessionId, runId } = active;
    const permissionGrant = this.#createPermissionGrant({
      projectId,
      runId,
      permissions: input.grantedPermissions,
    });
    let messages: ModelMessage[] = [
      { role: "system", content: input.systemPrompt },
      { role: "user", content: input.userMessage },
    ];
    let scopeId: string | undefined;
    let contextId: string | undefined;
    let outputRecoveryCount = 0;
    let schemaCorrectionCount = 0;
    let emptyToolFinishRetries = 0;
    const optionalHelperSchemaFailures = new Map<string, number>();
    const degradedOptionalTools = new Set<string>();
    let requireToolOnContinuation = false;
    let pendingOutputRecoveryAttempt = 0;
    let pendingOutputTokenLimit: number | null = null;
    let textSaveFailures = 0;
    const rejectedTextHashes = new Set<string>();
    const rejectTextOutput = (policy: AgentRequestPolicy | undefined, code: string, text: string, automaticCorrections = 2): AgentRunResult | null => {
      if (policy?.textOutputTool?.format === 'json_object' && policy.textOutputTool.singleAttempt) {
        return this.#failRun(active, 'STAGE_OUTPUT_NOT_SAVED', code, true);
      }
      const actor = policy?.actor;
      textSaveFailures++;
      const failureKey = `${code}:${contentHash(text.trim())}`;
      const repeated = rejectedTextHashes.has(failureKey);
      rejectedTextHashes.add(failureKey);
      // Local validation feedback is not a provider retry. Bound it per expert assignment.
      if (!repeated && textSaveFailures <= automaticCorrections) return null;
      this.#sessions.pauseRun({ projectId, runId, operationId: this.#idFactory(), reason: 'STAGE_OUTPUT_NOT_SAVED',
        payload: { actor, validationCode: code, rejectedAttempts: textSaveFailures } });
      return { ok: false, ...this.#facts(active), error: { code: 'STAGE_OUTPUT_NOT_SAVED',
        message: 'Automatic regeneration stopped after repeated local save rejection; the saved manuscript is unchanged', retryable: true } };
    };
    const toolFailureCounts = new Map<string, Map<string, number>>();
    const successfulReadCounts = new Map<string, { count: number; requestId: string }>();
    let remindProgress = false;
    const failedLocalScopes = new Set<string>();
    let interruption: { context: ResearchModelInterruption; failure: AgentRunError } | undefined;
    const interruptResearch = (scopeId: string, failure: AgentRunError): void => {
      interruption = { context: { scopeId, code: failure.code }, failure };
    };
    const refreshPolicy = () => this.#requestPolicy?.(runId, interruption?.context);

    executionLoop: for (;;) {
      if (this.#sessions.getRun(runId)?.status === "cancelled") {
        return this.#cancelledResult(active);
      }
      const savedCompletion = this.#completeBeforeRequest(runId);
      if (savedCompletion) {
        return this.#completeRun(active, null, savedCompletion.content, savedCompletion.artifactVersionId);
      }
      const pendingPause = this.#pauseBeforeRequest(runId);
      if (pendingPause) {
        this.#sessions.pauseRun({ projectId, runId, operationId: this.#idFactory(), ...pendingPause });
        return this.#waitingUserResult(active);
      }
      let requestId = this.#idFactory();
      let policy: AgentRequestPolicy | undefined;
      try {
        policy = refreshPolicy();
      } catch (error) {
        if (!(error instanceof ToolExecutionFault)) throw error;
        return this.#failRun(active, error.code, error.message, error.retryable);
      }
      if (policy?.actor !== undefined && policy.actor !== 'research') interruption = undefined;
      if (policy?.factSearchBatch) {
        const stopped = await this.#runFactSearchBatch(active, input, policy, policy.factSearchBatch, permissionGrant);
        if (stopped) return stopped;
        continue executionLoop;
      }
      const jsonTextOutput = policy?.textOutputTool?.format === 'json_object';
      const outputPreview = jsonTextOutput ? undefined : policy?.outputPreview;
      const localTool = policy?.localTool && !failedLocalScopes.has(policy.scopeId) ? policy.localTool : undefined;
      const deadlineAt = policy?.researchDeadlineAt ?? policy?.materialResearchDeadlineAt;
      const research = !localTool && policy && deadlineAt !== undefined
        ? { scopeId: policy.scopeId, deadlineAt, strict: policy.researchDeadlineAt !== undefined } : undefined;
      if (!localTool && interruption && policy?.scopeId === interruption.context.scopeId) {
        const { code, message, retryable } = interruption.failure;
        return this.#failRun(active, code, message, retryable, policy);
      }
      const researchDeadlinePassed = () => research !== undefined && !(Date.now() < research.deadlineAt);
      if (research && researchDeadlinePassed()) {
        interruptResearch(research.scopeId, researchDeadlineFailure);
        continue executionLoop;
      }
      const priorEvents = localTool ? undefined : this.#sessions.listRunEvents(runId);
      const policyTools = policy?.modelTools ?? policy?.allowedTools;
      const submission = policy?.submissionWithinBudget && policyTools?.includes(policy.submissionWithinBudget.tool)
        ? policy.submissionWithinBudget : undefined;
      const run = submission || research?.strict ? this.#sessions.getRun(runId)! : undefined;
      const used = run ? loopBudgetUsage(run, priorEvents ?? this.#sessions.listRunEvents(runId)) : undefined;
      let remainingToolCalls = run && used ? run.budget.maxToolCalls - used.toolCalls : Infinity;
      let remainingModelRequests = run && used ? run.budget.maxModelRequests - used.modelRequests : Infinity;
      const reserved = submission?.followingStep ? 2 : 1;
      // A rejected research result can spend one tool slot before the local save.
      if (research?.strict && (remainingModelRequests < reserved || remainingToolCalls <= reserved)) {
        interruptResearch(research.scopeId, researchBudgetFailure);
        continue executionLoop;
      }
      let binding: ModelRoute | null = null;
      if (!localTool) {
        try {
          binding = this.#modelBinding(input, policy?.actor);
        } catch (error) {
          const failure = failureFromRouteResolver(error);
          if (research?.strict) {
            interruptResearch(research.scopeId, failure);
            continue executionLoop;
          }
          return this.#failRun(active, failure.code, failure.message, failure.retryable);
        }
      }
      const previousDelay = priorEvents?.findLast(event =>
        event.type === 'run.waiting_user' && event.payload.stopReason === 'PROVIDER_RETRY_DEFERRED');
      if (binding && previousDelay?.payload.provider === binding.provider.id && previousDelay.payload.model === binding.model &&
          typeof previousDelay.payload.retryNotBefore === 'number' && previousDelay.payload.retryNotBefore > Date.now()) {
        if (research?.strict) {
          interruptResearch(research.scopeId, { code: 'PROVIDER_RETRY_DEFERRED', message: 'Research model is still under a provider retry delay', retryable: false });
          continue executionLoop;
        }
        return this.#deferProviderRetry(active, { provider: binding.provider.id, model: binding.model,
          retryNotBefore: previousDelay.payload.retryNotBefore,
          ...(typeof previousDelay.payload.providerCode === 'string' ? { providerCode: previousDelay.payload.providerCode } : {}),
          ...(typeof previousDelay.payload.retryAfterMs === 'number' ? { retryAfterMs: previousDelay.payload.retryAfterMs } : {}) });
      }
      if (policy !== undefined && policy.scopeId !== scopeId) {
        scopeId = policy.scopeId;
        outputRecoveryCount = 0;
        schemaCorrectionCount = 0;
        emptyToolFinishRetries = 0;
        optionalHelperSchemaFailures.clear();
        degradedOptionalTools.clear();
        requireToolOnContinuation = false;
        pendingOutputRecoveryAttempt = 0;
        pendingOutputTokenLimit = null;
        textSaveFailures = 0;
        rejectedTextHashes.clear();
        toolFailureCounts.clear();
        successfulReadCounts.clear();
        remindProgress = false;
        messages = [{ role: "system", content: policy.systemPrompt }, { role: "user", content: policy.userMessage }];
        contextId = policy.contextId;
      } else if (policy !== undefined && contextId !== policy.contextId) {
        contextId = policy.contextId;
        messages = [{ role: "system", content: policy.systemPrompt }, { role: "user", content: policy.userMessage }];
      } else if (policy !== undefined) {
        // Refresh authoritative state after each tool without sharing another
        // actor's history or discarding this actor's own tool feedback.
        messages[0] = { role: "system", content: policy.systemPrompt };
        messages[1] = { role: "user", content: policy.userMessage };
      }
      if (remindProgress) {
        // Keep tool-result pairing and the active read as the last history
        // item; projections use that position to retain the complete source.
        messages[1] = { role: 'user', content: `${messages[1]!.content}\n程序检测到重复获取了完全相同的信息，当前任务没有进展。不要再次读取同一内容或重复确认 ready；使用已获得的信息执行下一步，确有必要信息缺口时提交具体问题。再次重复将暂停本轮。` };
        remindProgress = false;
      }
      const submissionOnly = !!submission && (remainingToolCalls <= reserved || remainingModelRequests <= reserved);
      const omitMaterialRead = policy?.optionalMaterialRead === true && binding &&
        binding.provider.capabilitiesFor(binding.model).tools !== 'supported';
      const baseOfferedTools = submissionOnly ? [submission.tool] : omitMaterialRead ? policyTools?.filter(name => name !== 'read_material') : policyTools;
      const offeredTools = degradedOptionalTools.size > 0 && baseOfferedTools !== undefined
        ? (() => {
            const filtered = baseOfferedTools.filter(name => !degradedOptionalTools.has(name));
            return filtered.length > 0 || policy?.textOutputTool !== undefined ? filtered : baseOfferedTools;
          })()
        : baseOfferedTools;
      const toolSchemas = this.#tools.schemaSnapshots().filter((tool) =>
        (offeredTools === undefined || offeredTools.includes(tool.name)) &&
        !(offeredTools === undefined && degradedOptionalTools.has(tool.name)));
      for (const [index, tool] of toolSchemas.entries()) {
        const fields = policy?.roleToolFields?.[tool.name];
        if (!fields) continue;
        const inputSchema = projectRoleToolSchema(tool.inputSchema, fields);
        if (!inputSchema) return this.#failRun(active, 'TOOL_SCHEMA_POLICY_INVALID', 'The role cannot narrow its registered tool fields as configured.', false);
        const projected = { name: tool.name, version: tool.version, description: tool.description, inputSchema };
        toolSchemas[index] = { ...projected, schemaHash: contentHash(canonicalJson(projected)) };
      }
      const tools = toolSchemas.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
      // Application preflight may not know which role will execute next. Check
      // the binding actually selected for this request so routed profiles cannot
      // bypass the tool-calling requirement, while text-only reader children
      // remain valid on models without tools.
      if (binding && tools.length > 0 && binding.provider.capabilitiesFor(binding.model).tools !== 'supported') {
        if (research?.strict) {
          interruptResearch(research.scopeId, { code: 'MODEL_TOOLS_UNVERIFIED', message: 'Selected research model has not been verified for tool calling', retryable: false });
          continue executionLoop;
        }
        return this.#failRun(active, 'MODEL_TOOLS_UNVERIFIED', 'Selected model has not been verified for tool calling', false);
      }
      // A truncation recovery escalates the output cap once (x2, capped);
      // retrying with the same exhausted budget can only truncate again.
      const escalatedOutputTokens = pendingOutputTokenLimit;
      pendingOutputTokenLimit = null;
      const originalHistory = structuredClone(messages);
      const requestHistory = policy?.projectHistory?.(originalHistory) ?? originalHistory;
      const parameters = structuredClone(input.parameters);
      if (policy?.fixedFactBinding) delete (parameters as { toolChoice?: unknown }).toolChoice;
      const request: ModelRequest = {
        requestId,
        model: binding?.model ?? input.model,
        messages: requestHistory.map((message, index) => message.role === 'tool' && policy?.projectToolResult
          ? { ...message, content: policy.projectToolResult(message, { messages: requestHistory, index }) }
          : submissionOnly && index === 0 && message.role === 'system' ? { ...message, content: `${message.content}\n${submission.instruction}` } : message),
        ...(tools.length === 0 ? {} : { tools }),
        parameters: { ...parameters,
          ...(policy?.disableConfiguredThinking === undefined ? {} : { disableConfiguredThinking: policy.disableConfiguredThinking }),
          ...(policy?.lightReasoning === undefined ? {} : { lightReasoning: policy.lightReasoning }),
          ...(escalatedOutputTokens === null ? {} : { maxOutputTokens: escalatedOutputTokens }),
          ...(omitMaterialRead && !tools.length ? { toolChoice: 'none' as const } : policy?.toolChoice === undefined ? {} : { toolChoice: policy.toolChoice }),
          ...((submissionOnly || requireToolOnContinuation) && tools.length > 0 ? { toolChoice: 'required' as const } : {}),
        },
      };
      Object.defineProperty(request, "signal", {
        value: active.controller.signal,
        enumerable: false,
      });
      let snapshotId: string | null;
      let attempt: CollectedModelAttempt | null = null;
      let parsedResearchTextOutput: CompletedToolCall | undefined;
      let fixedFactOutput: ReturnType<typeof textOutputCall> | null = null;
      if (localTool) {
        const previous = this.#sessions.listRunEvents(runId).findLast(event => event.type === 'request.completed');
        snapshotId = typeof previous?.payload.snapshotId === 'string' ? previous.payload.snapshotId : null;
        attempt = { text: '', finishReason: 'tool_calls', completedToolCalls: [{
          id: this.#idFactory(), name: localTool.name, arguments: localTool.arguments, rawArguments: canonicalJson(localTool.arguments),
        }], error: null, usage: null, stream: {
          headersMs: null, firstReasoningMs: null, lastReasoningMs: null, reasoningEvents: 0,
          firstContentMs: null, lastContentMs: null, contentEvents: 0,
        } };
      } else if (policy?.parallelTextTasks) {
        const parallel = await this.#collectParallelText(input, active, policy);
        if (!parallel.ok) return parallel.result;
        ({ requestId, snapshotId, attempt } = parallel);
      } else if (binding) {
        let providerSnapshot;
        try {
          providerSnapshot = binding.provider.snapshotRequest(request);
        } catch (error) {
          const failure = { code: 'REQUEST_ASSEMBLY_FAILED', retryable: false,
            message: error instanceof Error ? error.message : 'Model request could not be assembled' };
          if (research?.strict) {
            interruptResearch(research.scopeId, failure);
            continue executionLoop;
          }
          return this.#failRun(active, failure.code, failure.message, failure.retryable);
        }
        if (research && researchDeadlinePassed()) {
          interruptResearch(research.scopeId, researchDeadlineFailure);
          continue executionLoop;
        }
        snapshotId = this.#idFactory();
        try {
          this.#sessions.saveRequestSnapshot({
            snapshotId,
            projectId,
            sessionId,
            runId,
            request,
            ...(binding.connectionProfile ? { connectionProfile: binding.connectionProfile } : {}),
            provider: {
              id: binding.provider.id,
              adapterVersion: binding.provider.adapterVersion,
              ...providerSnapshot,
            },
            toolSchemas,
            assemblyVersion: REQUEST_ASSEMBLY_VERSION,
            contentReferences: contentReferences(request.messages),
          });
        } catch (error) {
          if (this.#sessions.getRun(runId)?.status === "cancelled") {
            return this.#cancelledResult(active);
          }
          throw error;
        }

        const outputRecoveryAttempt = pendingOutputRecoveryAttempt;
        const firstMessage = request.messages[0];
        const promptUses = firstMessage?.role === 'system' && firstMessage.content === policy?.systemPrompt ? policy?.promptUses : undefined;
        pendingOutputRecoveryAttempt = 0;
        let attemptIndex = 0;
        for (;;) {
          if (this.#sessions.getRun(runId)?.status === "cancelled") {
            return this.#cancelledResult(active);
          }
          if (research && researchDeadlinePassed()) {
            interruptResearch(research.scopeId, researchDeadlineFailure);
            continue executionLoop;
          }
          const operationId = this.#idFactory();
          const fixedFactRequestLimit = policy?.fixedFactMaxModelRequests ?? MAX_FIXED_FACT_MODEL_REQUESTS;
          if (policy?.fixedFactBinding && this.#sessions.listRunEvents(runId).filter(event =>
            event.type === 'request.dispatch_attempted' && event.payload.fixedFactBinding === policy.fixedFactBinding).length >= fixedFactRequestLimit) {
            return this.#failRun(active, 'FACT_REQUEST_LIMIT', `本稿已达到 ${fixedFactRequestLimit} 次核查模型请求上限，请查看本轮记录。`, false);
          }
          this.#sessions.prepareRuntimeOperation({
            operationId,
            projectId,
            runId,
            kind: "model_request",
            effect: "external_side_effect",
            input: { requestId, snapshotId, attemptIndex },
          });
          const dispatched = this.#sessions.dispatchRuntimeOperation({
            operationId,
            projectId,
            runId,
            eventType: "request.dispatch_attempted",
            eventPayload: { ...(policy?.actor ? { actor: policy.actor } : {}), ...(policy?.fixedFactBinding ? { fixedFactBinding:policy.fixedFactBinding } : {}),
              ...(promptUses ? { promptUses } : {}),
              ...(policy?.fixedFactEvidence ? { fixedFactEvidence: policy.fixedFactEvidence } : {}),
              ...(research ? { researchScopeId: research.scopeId, researchDeadlineAt: research.deadlineAt } : {}),
              requestId, snapshotId, attemptIndex, outputRecoveryAttempt },
            budgetUse: {
              modelRequests: 1,
              ...(attemptIndex + outputRecoveryAttempt === 0 ? {} : { retries: 1 }),
            },
            retryAttempt: attemptIndex + outputRecoveryAttempt,
          });
          if (!dispatched.dispatched) return this.#budgetResult(active);
          remainingModelRequests--;

          attempt = await this.#collectModelAttempt(request, binding.provider, active, jsonTextOutput ? undefined : policy?.textAudience, policy?.actor, outputPreview, true, research?.deadlineAt);
          if (this.#sessions.getRun(runId)?.status === "cancelled") {
            return this.#cancelledResult(active);
          }
          const modelError = attempt.error;
          let failure = modelError ? failureFromModel(modelError) : null;
          if (research) {
            if (attempt.researchDeadlineExceeded || researchDeadlinePassed()) {
              failure = researchDeadlineFailure;
            } else if (research.strict && failure === null) {
              if (attempt.finishReason === null) {
                failure = { code: 'MODEL_TERMINAL_MISSING', message: 'Model stream ended without a terminal event', retryable: false };
              } else if ((attempt.finishReason === 'stop' && !policy?.textOutputTool) ||
                  (attempt.finishReason === 'tool_calls' && attempt.completedToolCalls.length === 0)) {
                failure = { code: 'MODEL_REQUIRED_TOOL_MISSING', message: 'Research model did not submit an operation', retryable: true };
              } else if (attempt.finishReason !== 'stop' && attempt.finishReason !== 'tool_calls') {
                failure = { code: `MODEL_${attempt.finishReason.toUpperCase()}`, message: `Model stopped with ${attempt.finishReason}`, retryable: false };
              } else if (attempt.finishReason === 'stop' && policy?.textOutputTool) {
                const plannedCall = textOutputCall(policy.textOutputTool, attempt.text, requestId);
                if (typeof plannedCall === 'string') {
                  failure = { code: plannedCall, message: 'Research model output failed local validation', retryable: false };
                } else {
                  parsedResearchTextOutput = plannedCall;
                }
              }
            }
          }
          if (failure !== null) {
            const researchFallback = research && (research.strict || failure.code === researchDeadlineFailure.code) ? research : undefined;
            const run = this.#sessions.getRun(runId)!;
            // A complete new response is safe to request: this batch has not
            // executed any tool. Never concatenate partial JSON or raise an
            // explicit token ceiling, and never exceed the existing run budget.
            const recoverOutput = !researchFallback && modelError?.code === "MODEL_OUTPUT_TRUNCATED"
              && outputRecoveryCount < 1 && loopBudgetUsage(run, this.#sessions.listRunEvents(runId)).modelRequests < run.budget.maxModelRequests
              && attemptIndex + outputRecoveryAttempt < run.budget.maxRetriesPerRequest;
            const eventPayload = {
              requestId,
              snapshotId,
              attemptIndex,
              error: failure,
              stream: attempt.stream,
              ...(researchFallback ? { researchDeadlineAt: researchFallback.deadlineAt, researchInterruption: { scopeId: researchFallback.scopeId, code: failure.code } } : {}),
              ...(modelError?.transport === undefined ? {} : { transport: modelError.transport }),
              ...(modelError?.status === undefined ? {} : { providerHttpStatus: modelError.status }),
              ...(modelError?.providerDetail === undefined ? {} : { providerDetail: modelError.providerDetail }),
              ...(providerSnapshot.outputTokenLimit === undefined ? {} : { outputTokenLimit: providerSnapshot.outputTokenLimit }),
              ...(modelError?.providerRequestId === undefined ? {} : { providerRequestId: modelError.providerRequestId }),
              ...(modelError?.connectionIssue === undefined ? {} : { connectionIssue: modelError.connectionIssue }),
              ...(validRetryDelay(modelError?.retryAfterMs) ? { retryAfterMs: modelError.retryAfterMs } : {}),
              ...(modelError?.code === "MODEL_OUTPUT_TRUNCATED" ? {
                partialTextLength: attempt.text.length, partialTextHash: contentHash(attempt.text),
              } : {}),
              ...(recoverOutput ? { recovery: { kind: "output_truncation", attempt: outputRecoveryCount + 1,
                nextOutputTokenLimit: (() => { const current = providerSnapshot.outputTokenLimit?.value ?? input.parameters.maxOutputTokens ?? null; return current === null ? null : Math.min(current * 2, 65536); })() } } : {}),
              ...(modelError?.toolSchemaFeedback === undefined ? {} : { toolSchemaFeedback: modelError.toolSchemaFeedback }),
              ...usagePayload(attempt.usage),
            };
            if (!researchFallback && modelError && isUnknownExternalModelOutcome(modelError)) {
              this.#sessions.settleRuntimeOperation({
                operationId,
                projectId,
                runId,
                state: "unknown_outcome",
                eventType: "request.outcome_unknown",
                eventPayload,
                error: jsonValue(failure),
                tokenUsage: attempt.usage,
              });
              return this.#unknownOutcomeResult(active);
            }
            this.#sessions.settleRuntimeOperation({
              operationId,
              projectId,
              runId,
              state: "failed",
              eventType: "request.failed",
              eventPayload,
              error: jsonValue(failure),
              tokenUsage: attempt.usage,
            });
            if (researchFallback) {
              // Model output has no authority to mutate sources or artifacts
              // until the tool pipeline accepts a complete call.
              interruptResearch(researchFallback.scopeId, failure);
              continue executionLoop;
            }
            if (recoverOutput) {
              outputRecoveryCount += 1;
              pendingOutputRecoveryAttempt = attemptIndex + outputRecoveryAttempt + 1;
              const currentOutputLimit = providerSnapshot.outputTokenLimit?.value ?? input.parameters.maxOutputTokens ?? null;
              pendingOutputTokenLimit = currentOutputLimit === null ? null : Math.min(currentOutputLimit * 2, 65536);
              messages.push({ role: "user", content: "上次回复达到单次输出长度上限而被截断，本批工具全部未执行，残缺文本没有保存。请重新完整提交当前任务结果，不续接残缺JSON，不重复已完成的阶段。保持要求的正文、研究和事实完整；工具内容直接放入参数，不先在聊天中重复全文，省略重复过程说明。不要为了精简删掉必要事实或伪称任务完成；真实业务缺口仍按原规则提问。" });
              continue executionLoop;
            }
            if (policy?.recoverSubmission && tools.length === 1 && !attempt.completedToolCalls.length &&
                modelError?.code === 'MODEL_RESPONSE_INVALID') {
              const rejected = modelError.message === EMPTY_TOOL_FINISH && attempt.stream.contentEvents === 0 && !attempt.text
                ? 'empty' : modelError.toolSchemaFeedback;
              if (rejected && policy.recoverSubmission(rejected)) continue executionLoop;
            }
            // 通用 EMPTY_TOOL_FINISH 有界恢复：模型仅结束思考却漏发工具调用时，在既有预算内自动提醒重发一次
            if (
              modelError?.code === 'MODEL_RESPONSE_INVALID' &&
              modelError.message === EMPTY_TOOL_FINISH &&
              attempt.stream.contentEvents === 0 &&
              !attempt.text &&
              tools.length > 0 &&
              emptyToolFinishRetries < 1 &&
              loopBudgetUsage(run, this.#sessions.listRunEvents(runId)).modelRequests < run.budget.maxModelRequests
            ) {
              emptyToolFinishRetries += 1;
              requireToolOnContinuation = true;
              messages.push({
                role: 'user',
                content: `上次模型回复结束了思考过程，但未返回任何工具调用，整批未执行。请直接调用当前可用工具（${tools.map(tool => tool.name).join('、')}），提交完整合法的 JSON 参数，不要空回复。`,
              });
              continue executionLoop;
            }
            if (modelError?.code === "MODEL_RESPONSE_INVALID" && modelError.toolSchemaFeedback !== undefined) {
              const feedback = modelError.toolSchemaFeedback;
              const toolUnavailable = feedback.issues.some(issue => issue.rule === 'allowed_tools');
              const isOptionalHelper =
                !toolUnavailable &&
                this.#tools.effectFor(feedback.toolName) === 'read_only' &&
                (DEFAULT_OPTIONAL_HELPER_TOOLS.has(feedback.toolName) || policy?.optionalHelperTools?.includes(feedback.toolName) === true) &&
                tools.some(tool => tool.name === feedback.toolName) &&
                (tools.length > 1 || policy?.textOutputTool !== undefined);

              if (isOptionalHelper) {
                const helperFailures = (optionalHelperSchemaFailures.get(feedback.toolName) ?? 0) + 1;
                optionalHelperSchemaFailures.set(feedback.toolName, helperFailures);
                const hint = formatToolSchemaCorrectionHint(feedback);
                const remainingNames = tools.filter(tool => tool.name !== feedback.toolName).map(tool => tool.name);
                if (helperFailures >= 2 && loopBudgetUsage(run, this.#sessions.listRunEvents(runId)).modelRequests < run.budget.maxModelRequests) {
                  // 可选只读工具连续格式失败时安全跳过，保留已有上下文完成核心任务
                  degradedOptionalTools.add(feedback.toolName);
                  requireToolOnContinuation = !policy?.textOutputTool;
                  messages.push({
                    role: 'user',
                    content: `可选只读工具 ${feedback.toolName} 连续参数格式有误，本次已跳过该读取且未影响已保存成果。请勿再调用 ${feedback.toolName}，直接使用当前上下文完成主要任务${remainingNames.length ? `（可用工具：${remainingNames.join('、')}）` : ''}。`,
                  });
                  continue executionLoop;
                }
                if (loopBudgetUsage(run, this.#sessions.listRunEvents(runId)).modelRequests < run.budget.maxModelRequests) {
                  // Per-tool optional helper retry does not burn unrelated tools' schema correction budget.
                  requireToolOnContinuation = !policy?.textOutputTool;
                  messages.push({
                    role: 'user',
                    content: `可选只读工具 ${feedback.toolName} 的参数未通过格式校验，本次未读取。\n${hint}\n如果当前上下文信息已足够，可直接完成主要任务，不必重复调用 ${feedback.toolName}；确需读取时请只修正上述字段并重新提交完整参数（不是差异补丁）。校验反馈：${canonicalJson(feedback)}`,
                  });
                  continue executionLoop;
                }
              }

              schemaCorrectionCount += 1;
              if (schemaCorrectionCount <= 2) {
                // Correct within this actor's existing scope/budget. Do not ask
                // for another prose answer before the corrected tool submission.
                requireToolOnContinuation = true;
                const invalidJson = feedback.issues.some(issue => issue.rule === 'json_syntax');
                const hint = formatToolSchemaCorrectionHint(feedback);
                messages.push({ role: "user", content: toolUnavailable
                  ? `本批工具全部未执行。请求了当前任务未开放的工具 ${feedback.toolName}，请按当前状态先完成必要读取和信息检查，仅使用 allowedTools 中的工具，不得跳过前提或越权。校验反馈：${canonicalJson(feedback)}`
                  : invalidJson
                  ? `本批工具全部未执行。工具 ${feedback.toolName} 的参数不是合法 JSON；请直接重新调用同一工具，提交完整参数（不是差异补丁）。字符串内的双引号、反斜杠和换行必须正确转义，不加 Markdown 代码围栏、注释或尾逗号。不要在聊天中重写或重复全文，不拼接上次残缺参数，不新增用户确认或授权。校验反馈：${canonicalJson(feedback)}`
                  : `本次响应的工具 ${feedback.toolName} 参数未通过schema校验，整批工具均未执行。\n${hint}\n请仅修正上述出错字段后重新提交完整工具参数（不是差异补丁），保留全部内容及每项所有 required 字段，不删除主张或改用其他工具绕过。校验反馈：${canonicalJson(feedback)}` });
                continue executionLoop;
              }
            }
            if (modelError && isSafeModelRetry(modelError)) {
              const retryDelay = modelError.retryAfterMs ?? 0;
              if (!Number.isFinite(retryDelay) || retryDelay < 0 || retryDelay > MAX_INTERACTIVE_RETRY_WAIT_MS) {
                const retryNotBefore = Date.now() + Math.ceil(retryDelay);
                const validDate = Number.isSafeInteger(retryNotBefore) && retryNotBefore <= 8_640_000_000_000_000 && retryDelay >= 0;
                return this.#deferProviderRetry(active, { provider: binding.provider.id, model: binding.model,
                  providerCode: modelError.code,
                  ...(validRetryDelay(retryDelay) ? { retryAfterMs: retryDelay } : {}),
                  ...(validDate ? { retryNotBefore } : { invalidRetryAfter: true }) });
              }
              if (policy?.pauseOnModelFailure?.includes(failure.code) &&
                  (attemptIndex + outputRecoveryAttempt >= run.budget.maxRetriesPerRequest || remainingModelRequests <= 0)) {
                return this.#failRun(active, failure.code, failure.message, failure.retryable, policy);
              }
              await this.#waitBeforeRetry(
                research ? Math.min(retryDelay, Math.max(0, research.deadlineAt - Date.now())) : retryDelay,
                active.controller.signal,
              );
              if (this.#sessions.getRun(runId)?.status === "cancelled") {
                return this.#cancelledResult(active);
              }
              if (submission && !submissionOnly && remainingModelRequests === reserved && attemptIndex + outputRecoveryAttempt < run.budget.maxRetriesPerRequest) {
                // Reassemble the final request with the submission schema.
                continue executionLoop;
              }
              attemptIndex += 1;
              continue;
            }
            const pauseRejected = policy && recoverableRejectedReply(policy, failure, attempt.stream.contentEvents);
            return this.#failRun(active, failure.code, failure.message, failure.retryable, policy, pauseRejected);
          }
          if (attempt.finishReason === null) {
            this.#sessions.settleRuntimeOperation({
              operationId,
              projectId,
              runId,
              state: "failed",
              eventType: "request.failed",
              eventPayload: {
                requestId,
                snapshotId,
                attemptIndex,
                code: "MODEL_TERMINAL_MISSING",
              },
              error: { code: "MODEL_TERMINAL_MISSING" },
              tokenUsage: attempt.usage,
            });
            return this.#failRun(
              active,
              "MODEL_TERMINAL_MISSING",
              "Model stream ended without a terminal event",
              false,
            );
          }
          fixedFactOutput = policy?.fixedFactBinding && attempt.finishReason === 'stop' && policy.textOutputTool
            ? textOutputCall(policy.textOutputTool, attempt.text, requestId) : null;
          this.#sessions.settleRuntimeOperation({
            operationId,
            projectId,
            runId,
            state: "completed",
            eventType: "request.completed",
            eventPayload: {
              requestId,
              snapshotId,
              attemptIndex,
              finishReason: attempt.finishReason,
              stream: attempt.stream,
              responseText: attempt.text,
              responseTextHash: contentHash(attempt.text),
              toolCallIds: attempt.completedToolCalls.map((call) => call.id),
              ...(typeof fixedFactOutput === 'string' ? { fixedFactValidationCode: fixedFactOutput } : {}),
              ...usagePayload(attempt.usage),
            },
            result: {
              finishReason: attempt.finishReason,
              responseTextHash: contentHash(attempt.text),
            },
            tokenUsage: attempt.usage,
          });
          break;
        }
      } else {
        return this.#failRun(active, 'REQUEST_ASSEMBLY_FAILED', 'No model binding for this request', false);
      }

      if (attempt && attempt.completedToolCalls.length === 0 && !policy?.textOutputTool &&
          (submissionOnly || requireToolOnContinuation || policy?.toolChoice === 'required')) {
        if (tools.length === 1 && attempt.finishReason === 'stop' && attempt.stream.contentEvents === 0 &&
            !attempt.text && policy?.recoverSubmission?.('empty')) {
          continue executionLoop;
        }
        schemaCorrectionCount += 1;
        if (schemaCorrectionCount > 2) return this.#failRun(active, 'MODEL_REQUIRED_TOOL_MISSING',
          'Model did not submit the required operation; no result was saved', true, policy);
        requireToolOnContinuation = true;
        messages.push({ role: 'user', content: `尚未执行所需操作，不能以道歉、承诺或完成说明结束。请调用当前可用工具（${tools.map(tool => tool.name).join('、')}）中符合本轮任务的工具，提交完整合法参数；不要调用未提供的工具，不要重新生成已保存的阶段。` });
        continue executionLoop;
      }
      if (attempt && attempt.completedToolCalls.length > 0) requireToolOnContinuation = false;

      if (attempt === null) {
        return this.#failRun(
          active,
          "MODEL_TERMINAL_MISSING",
          "Model attempt was not collected",
          false,
        );
      }
      const textOutputTool = policy?.textOutputTool;
      if (policy?.fixedFactBinding && !localTool && attempt.completedToolCalls.length) {
        return this.#failRun(active, 'FACT_TEXT_RESPONSE_REQUIRED', '核查模型返回了未提供的工具调用，请检查该角色的模型设置。', true);
      }
      let localCall = attempt.finishReason === 'stop' && textOutputTool !== undefined
        ? parsedResearchTextOutput ?? fixedFactOutput ?? textOutputCall(textOutputTool, attempt.text, requestId) : null;
      if (typeof localCall === 'string') {
        if (this.#sessions.getRun(runId)?.status === 'cancelled') return this.#cancelledResult(active);
        const stopped = rejectTextOutput(policy, localCall, attempt.text);
        if (stopped) return stopped;
        if (localCall === 'STAGE_OUTPUT_JSON_INVALID' && textOutputTool?.format === 'json_object' &&
            textOutputTool.formatRepairInstruction && attempt.text) {
          const previous = attempt.text.length <= 20_000 ? attempt.text :
            attempt.text.slice(0, 2_000) + '\n[…中段省略…]\n' + attempt.text.slice(-18_000);
          messages.push({ role: 'assistant', content: previous }, { role: 'user', content: textOutputTool.formatRepairInstruction });
        } else {
          messages.push({ role: 'user', content: localCall === 'STAGE_OUTPUT_FIXED_ARGUMENT_CHANGED'
            ? '程序未保存本次结果。不要更改程序绑定的字段。请用普通回复重新输出一个完整的 JSON 对象。'
            : '程序未保存本次结果。请用普通回复重新输出一个完整、合法的 JSON 对象，不加 Markdown 代码围栏、前后说明或工具调用。' });
        }
        continue executionLoop;
      }
      if (localCall && policy?.refineTextOutput && binding && !request.tools?.length && !attempt.completedToolCalls.length) {
        localCall = await this.#refineTextOutput(active, policy, binding, request, localCall);
      }
      const harnessTextOutput = localCall !== null;
      const origin = localTool ? 'harness_workflow' : harnessTextOutput ? 'harness_text_output' : undefined;
      const recovery = localTool?.recoveryOfOperationId ? { recoveryOfOperationId: localTool.recoveryOfOperationId } : {};
      const calls = localCall ? [localCall] : attempt.completedToolCalls;
      if (attempt.finishReason === "tool_calls" || harnessTextOutput) {
        if (!localTool) messages.push({
          role: "assistant",
          content: attempt.text,
          ...(harnessTextOutput ? {} : { toolCalls: calls }),
        });
        for (const call of calls) {
          if (this.#sessions.getRun(runId)?.status === "cancelled") {
            return this.#cancelledResult(active);
          }
          if (research && researchDeadlinePassed()) {
            interruptResearch(research.scopeId, researchDeadlineFailure);
            continue executionLoop;
          }
          if (research?.strict && remainingToolCalls <= reserved) {
            interruptResearch(research.scopeId, researchBudgetFailure);
            continue executionLoop;
          }
          // A completed read can close collection in the middle of a provider batch.
          // A new scope builds fresh history; discard the unstarted tail before charging any calls.
          if (submission && call !== calls[0]) {
            try {
              if (refreshPolicy()?.scopeId !== policy?.scopeId) continue executionLoop;
            } catch (error) {
              if (!(error instanceof ToolExecutionFault)) throw error;
              return this.#failRun(active, error.code, error.message, error.retryable);
            }
          }
          if (submission && call.name !== submission.tool && (submissionOnly || remainingToolCalls <= reserved)) {
            // Keep each assistant call paired in model history. No operation was dispatched.
            messages.push({ role: 'tool', toolCallId: call.id, name: call.name, content: canonicalJson({ ok: false,
              error: { code: 'TOOL_RESERVED_FOR_SUBMISSION', message: '本次调用未执行。当前执行段剩余的工具额度留给结果提交。', retryable: false } }) });
            continue;
          }
          const operationId = this.#idFactory();
          const effect = this.#tools.effectFor(call.name) ?? "external_side_effect";
          this.#sessions.prepareRuntimeOperation({
            operationId,
            projectId,
            runId,
            kind: "tool_call",
            effect,
            input: {
              requestId,
              callId: call.id,
              toolName: call.name,
              arguments: call.arguments,
              ...recovery,
              ...(origin ? { origin } : {}),
            },
          });
          const dispatched = this.#sessions.dispatchRuntimeOperation({
            operationId,
            projectId,
            runId,
            eventType: "tool.requested",
            eventPayload: {
              ...(policy?.actor ? { actor: policy.actor } : {}),
              ...(outputPreview ? { previewId: outputPreview.id } : {}),
              requestId,
              callId: call.id,
              toolName: call.name,
              arguments: call.arguments,
              ...recovery,
              ...(origin ? { origin } : {}),
            },
            budgetUse: { toolCalls: 1 },
          });
          if (!dispatched.dispatched) return this.#budgetResult(active);
          remainingToolCalls--;
          let currentPolicy: AgentRequestPolicy | undefined;
          try {
            currentPolicy = refreshPolicy();
          } catch (error) {
            if (!(error instanceof ToolExecutionFault)) throw error;
            const failure = { code: error.code, message: error.message, retryable: error.retryable, details: error.details };
            const result = { ok: false, operationId, runId, toolName: call.name, callId: call.id, error: failure };
            this.#sessions.settleRuntimeOperation({ projectId, runId, operationId, state: 'failed',
              eventType: 'tool.failed', eventPayload: { requestId, callId: call.id, result }, error: jsonValue(failure) });
            return this.#failRun(active, error.code, error.message, error.retryable);
          }
          const allowed = policy === undefined || (
            policy.scopeId === currentPolicy?.scopeId && policy.allowedTools.includes(call.name) &&
            (policy.authorizeTool?.(call) ?? true)
          );
          const fields = policy?.roleToolFields?.[call.name];
          const allowedFields = fields?.allowed;
          const argumentsByField = fields && call.arguments && typeof call.arguments === 'object' && !Array.isArray(call.arguments)
            ? call.arguments as Readonly<Record<string, JsonValue>> : {};
          const suppliedFields = Object.keys(argumentsByField);
          const missingFields = (fields?.required ?? []).filter(field => !suppliedFields.includes(field));
          const unexpectedFields = allowedFields ? suppliedFields.filter(field => !allowedFields.includes(field)) : [];
          const invalidStringFields = (fields?.stringFields ?? []).filter(field => Object.hasOwn(argumentsByField, field) && typeof argumentsByField[field] !== 'string');
          const validationError = !allowed ? null : missingFields.length || unexpectedFields.length || invalidStringFields.length ? { code: 'TOOL_INPUT_INVALID',
            message: 'Resubmit complete tool arguments using this role’s fields and required value types.',
            retryable: true, details: { missingFields, unexpectedFields, invalidStringFields } } : policy?.toolValidationError?.(call);
          const result: ToolExecutionResult = allowed && validationError ? { ok: false, operationId, runId, toolName: call.name, callId: call.id, error: validationError } : allowed ? await this.#tools.execute(call, {
            projectId,
            runId,
            operationId,
            abortSignal: active.controller.signal,
            expectedBodyVersionId: policy?.expectedBodyVersionId === undefined ? input.expectedBodyVersionId : policy.expectedBodyVersionId,
            permissionGrant,
          }) : { ok: false, operationId, runId, toolName: call.name, callId: call.id, error: { code: "TOOL_PERMISSION_DENIED", message: "Tool or target is outside this actor's assigned scope", retryable: false, details: {} } };
          if (this.#sessions.getRun(runId)?.status === "budget_exhausted") {
            return this.#budgetResult(active);
          }
          if (this.#sessions.getRun(runId)?.status === "cancelled") {
            return this.#cancelledResult(active);
          }
          if (isUnknownExternalToolOutcome(effect, result)) {
            this.#sessions.settleRuntimeOperation({
              operationId,
              projectId,
              runId,
              state: "unknown_outcome",
              eventType: "tool.outcome_unknown",
              eventPayload: { requestId, callId: call.id, result },
              error: jsonValue(result),
            });
            return this.#unknownOutcomeResult(active);
          }
          const rejectedResearchSubmission = research?.strict && !result.ok && (harnessTextOutput || call.name === submission?.tool)
            ? result.error : null;
          this.#sessions.settleRuntimeOperation({
            operationId,
            projectId,
            runId,
            state: result.ok ? "completed" : "failed",
            eventType: result.ok ? "tool.completed" : "tool.failed",
            eventPayload: { requestId, callId: call.id, ...recovery, result,
              ...(research && rejectedResearchSubmission ? { researchInterruption: { scopeId: research.scopeId, code: rejectedResearchSubmission.code } } : {}) },
            ...(result.ok
              ? { result: jsonValue(result) }
              : { error: jsonValue(result) }),
          });
          if (research && rejectedResearchSubmission) {
            interruptResearch(research.scopeId, rejectedResearchSubmission);
            continue executionLoop;
          }
          if (localTool && policy && !result.ok) {
            if (localTool.failurePauseReason) {
              this.#sessions.pauseRun({ projectId, runId, operationId: this.#idFactory(), reason: localTool.failurePauseReason,
                payload: { actor: policy.actor, ...recovery, validationCode: result.error.code, reason: result.error.message } });
              return this.#waitingUserResult(active);
            }
            if (policy.fixedFactBinding) return this.#failRun(active, result.error.code, result.error.message, result.error.retryable);
            failedLocalScopes.add(policy.scopeId);
            continue executionLoop;
          }
          if (!result.ok && policy?.recoverAfterToolFailure?.(operationId)) continue executionLoop;
          if (harnessTextOutput && !result.ok) {
            const stopped = rejectTextOutput(policy, result.error.code, attempt.text,
              result.error.details?.automaticCorrections === 1 ? 1 : undefined);
            if (stopped) return stopped;
          }
          if (!harnessTextOutput) {
            const target = policy?.toolFailureLoopKey?.(call, result);
            const failureGroup = canonicalJson([call.name, target ?? null]);
            if (result.ok) {
              optionalHelperSchemaFailures.delete(call.name);
              if (target !== undefined) toolFailureCounts.delete(failureGroup);
            } else {
              const counts = toolFailureCounts.get(failureGroup) ?? new Map<string, number>();
              toolFailureCounts.set(failureGroup, counts);
              const failures = (counts.get(result.error.code) ?? 0) + 1;
              counts.set(result.error.code, failures);
              // A gate rejection that keeps repeating cannot be fixed by another
              // blind resubmit; pause instead of burning more model round-trips.
              if (failures >= 3) {
                this.#sessions.pauseRun({ projectId, runId, operationId: this.#idFactory(), reason: 'TOOL_FAILURE_LOOP',
                  payload: { actor: policy?.actor, tool: call.name, validationCode: result.error.code, attempts: failures } });
                return { ok: false, ...this.#facts(active), error: { code: 'TOOL_FAILURE_LOOP',
                  message: `${call.name} failed ${failures} times with ${result.error.code}; automatic retry stopped`, retryable: true } };
              }
            }
          }
          let repeatedRead = false;
          if (result.ok && harnessTextOutput) {
            successfulReadCounts.clear();
            remindProgress = false;
          } else if (result.ok) {
            const readiness = call.name === 'assess_writing_readiness' &&
              typeof result.result === 'object' && result.result !== null && !Array.isArray(result.result) &&
              (result.result as Readonly<Record<string, JsonValue>>).status === 'ready';
            if (effect === 'read_only' || readiness) {
              // Operation/call IDs are receipts, not progress. Compare only the
              // bound task, requested slice and business result. Different
              // slices, versions or results therefore never share a counter.
              const key = contentHash(canonicalJson({ scopeId: policy?.scopeId ?? null,
                systemPrompt: policy?.systemPrompt ?? input.systemPrompt,
                taskInput: policy?.progressKey ?? policy?.userMessage ?? input.userMessage,
                expectedBodyVersionId: policy?.expectedBodyVersionId === undefined ? input.expectedBodyVersionId : policy.expectedBodyVersionId,
                tool: call.name, arguments: call.arguments, result: result.result }));
              const previous = successfulReadCounts.get(key);
              // Several duplicates in one submitted batch have not had a
              // chance to see feedback; count model turns, not batch size.
              const newTurn = previous?.requestId !== requestId;
              const count = (previous?.count ?? 0) + (newTurn ? 1 : 0);
              successfulReadCounts.set(key, { count, requestId });
              repeatedRead = newTurn && count === 2;
              if (count >= 3) {
                const reason = '连续重复读取或确认相同信息，尚未推进当前任务，已暂停以避免继续消耗请求。请查看当前成果后继续。';
                this.#sessions.pauseRun({ projectId, runId, operationId: this.#idFactory(), reason: 'TOOL_NO_PROGRESS',
                  payload: { ...(policy?.actor ? { actor: policy.actor } : {}), tool: call.name, attempts: count, reason } });
                return { ok: false, ...this.#facts(active), error: { code: 'TOOL_NO_PROGRESS', message: reason, retryable: true } };
              }
            } else {
              successfulReadCounts.clear(); // A successful write/dispatch is actual task progress.
              remindProgress = false;
            }
          }
          const pause = result.ok ? this.#pauseAfterTool(result) : null;
          if (pause !== null) {
            this.#sessions.pauseRun({
              projectId,
              runId,
              operationId: this.#idFactory(),
              reason: pause.reason,
              ...(pause.payload === undefined ? {} : { payload: pause.payload }),
            });
            return this.#waitingUserResult(active);
          }
          const completion = result.ok ? this.#completeAfterTool(result) : null;
          if (completion !== null) {
            return this.#completeRun(active, snapshotId, completion.content, completion.artifactVersionId);
          }
          if (submission?.followingStep && call.name === submission.tool && result.ok) {
            // Start the next workflow scope before dispatching more calls from this batch.
            continue executionLoop;
          }
          // Do not invent a model tool call in the conversation. A failed local
          // save is feedback to this same expert; successful stages change scope.
          if (localTool) continue;
          if (harnessTextOutput) messages.push({ role: 'user', content: `程序保存结果（不是作者确认）：${canonicalJson(result)}。${jsonTextOutput
            ? '失败时按校验反馈，用普通回复重新输出一个完整 JSON 对象，不调用保存工具。'
            : '失败时根据校验反馈重新完整输出本阶段文本，不输出工具参数。'}` });
          else messages.push({
            role: "tool",
            toolCallId: call.id,
            name: call.name,
            content: canonicalJson(result),
          });
          if (repeatedRead) remindProgress = true;
        }
        continue;
      }

      if (attempt.finishReason !== "stop") {
        return this.#failRun(
          active,
          `MODEL_${attempt.finishReason?.toUpperCase() ?? "UNKNOWN"}`,
          `Model stopped with ${String(attempt.finishReason)}`,
          false,
        );
      }
      if (this.#sessions.getRun(runId)?.status === "cancelled") {
        return this.#cancelledResult(active);
      }

      if (snapshotId === null) return this.#failRun(active, 'MODEL_TERMINAL_MISSING', 'Final model response has no saved request', false);
      let artifactVersionId: string | null = null;
      if (this.#finalOutputCommitter !== undefined) {
        try {
          const committed = await this.#finalOutputCommitter.commit({
            projectId,
            sessionId,
            runId,
            requestSnapshotId: snapshotId,
            content: attempt.text,
          });
          artifactVersionId = committed.artifactVersionId;
        } catch (error) {
          if (error instanceof FinalOutputContinuationRequiredError) {
            requireToolOnContinuation = outputPreview !== undefined;
            messages.push({ role: "assistant", content: attempt.text });
            messages.push({ role: "user", content: error.instruction });
            continue;
          }
          return this.#failRun(
            active,
            "FINAL_OUTPUT_COMMIT_FAILED",
            "Final model output could not be committed",
            true,
          );
        }
      }
      return this.#completeRun(active, snapshotId, attempt.text, artifactVersionId);
    }
  }
}
