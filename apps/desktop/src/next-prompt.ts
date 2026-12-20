import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { NEXT_PROMPT, NEXT_PROMPT_LIMIT } from '../../../packages/application/src/next-prompt-instruction.js';
import { NEXT_PROMPT_BUDGET, type NextPromptOutcome, type NextPromptUsage } from '../../../packages/client-bridge/src/model-groups.js';
import { WORKFLOW_STAGE_LABELS, type BridgeSnapshot, type ChatMessage } from '../../../packages/client-bridge/src/protocol.js';
import type { ModelProvider } from '../../../packages/runtime/llm/src/index.js';

const privateText = /(?:\b(?:api[_-]?key|authorization|password|token|secret)\s*[:=]\s*\S+|\bbearer\s+\S+|\b(?:sk|tvly)-[a-z0-9_-]{8,}|(?:[a-z]:[\\/]|\\\\|\/(?:Users|home|private|tmp)\/)\S+|https?:\/\/\S+)/giu;

function excerpt(input: string | null | undefined, limit: number): string {
  const text = (input ?? '').replace(privateText, '…').replace(/\s+/gu, ' ').trim();
  if (text.length <= limit) return text;
  const split = Math.ceil(limit * 0.6);
  return text.slice(0, split) + '…' + text.slice(split - limit);
}

// A topic can itself be a question. Only an explicit request to research it
// gives a suggestion permission to send the writer back to source collection.
const sourceObject = /出处|信源|来源|原文|资料|报道|链接|引文|数字|数据|证据|事实|文献|注脚|脚注|参考信息/u;
const sourceAction = /查一下|查查|查找|查清|搜索|搜一下|找出|找找|核实|核验|核对|核查|查证|复核|追溯|注明|标明|标注|提供|附上|加上|待补|补(?:上|回|齐|充|全|出处|证据|信源|来源|资料)/u;
const explicitLookup = /补查|查清楚?再写|联网(?:查|搜)|查证|查资料|查原文|搜资料|事实核查|(?:先|再|继续|帮我|请|逐一|重新)去?(?:查一下|查查|查清|核实|核查|核验|搜索)|\b(?:fact[- ]?check|verify (?:the )?(?:sources?|facts?)|add citations?|look up|search the web)\b/iu;
const noLookup = /(?:不(?:要|用|必|需要)|别|无需|停止|暂停|不再).{0,12}(?:查|核|搜|找|出处|来源|资料|证据)|(?:查不到|没查到|未见|未找到).{0,16}(?:就|按|写|即可|可以|跳过|算了)/u;

function asksForResearch(text: string): boolean {
  return text.split(/[。！？；，,\n]/u).some(clause => !noLookup.test(clause) &&
    (explicitLookup.test(clause) || (sourceObject.test(clause) && sourceAction.test(clause))));
}

// Describing a gap in a source is also different from an author asking to look it up.
function repeatsSourceGap(text: string) {
  return /(?:待补|没查到|未查到|尚未找到|仍未确认|公开信息未见|暂无出处)/u.test(text) &&
    /(?:写清|写明|标记|标注|注明|补进|标出|只标|说明|标为)/u.test(text);
}
const automaticTurn = /^(?:### 写作方向\s|认可当前阶段，继续下一步$|从已保存状态继续写作$)/u;

function writingReply(last: ChatMessage) {
  // Checkpoint controls and the outline's source appendix are UI, not author intent.
  let body = last.body;
  if (last.stage === 'fact_check') body = body.split('\n', 1)[0]!;
  if (last.stage === 'outline') body = body.split(/^## 选用的原文片段\s*$/mu, 1)[0]!;
  if (body.startsWith('待你确认的写作方案')) body = body.split(/^### 配合方式与材料边界\s*$/mu, 1)[0]!;
  if (last.stage) body = body.replace(/\n+\*\*[^*\n]*[吗？][^*\n]*\*\*\s*$/u, '');
  return excerpt(body, 700);
}

function draftExcerpt(body: string) {
  const cleaned = body.replace(privateText, '…');
  if (cleaned.length <= 1100) return excerpt(cleaned, 1100);
  // Keep some of the middle of the piece, not just the hook and the ending.
  const middle = Math.floor(cleaned.length / 2);
  return [cleaned.slice(0, 420), cleaned.slice(middle - 150, middle + 150), cleaned.slice(-380)]
    .map(part => excerpt(part, 420)).join(' … ');
}

function predictionTurn(snapshot: BridgeSnapshot) {
  const messages = (snapshot.timelineBySession[snapshot.selectedSessionId] ?? []).filter(
    (item): item is ChatMessage => item.kind === 'message' && item.audience !== 'diagnostic' && !item.streaming);
  const tail = messages.at(-1);
  const previous = messages.at(-2);
  // A trailing director receipt can follow the actual deliverable. Never look
  // back across a user message or use an unrelated earlier stage.
  const last = tail?.role === 'assistant' && tail.id.endsWith(':director') && previous?.role === 'assistant' &&
    (previous.stage || previous.publicationBatch) ? previous : tail;
  const pending = snapshot.recoverableRuns.findLast(run => run.sessionId === snapshot.selectedSessionId && run.status === 'waiting_user');
  return { messages, last, pending };
}

export function predictionStage(snapshot: BridgeSnapshot): string {
  const { last, pending } = predictionTurn(snapshot);
  if (last?.publicationBatch || pending?.inputRequest?.kind === 'publication_selection') return '标题与导语';
  if (last?.stage) return WORKFLOW_STAGE_LABELS[last.stage];
  if (last?.id.endsWith(':saved') || pending?.stopReason === 'FACT_CHECK_BLOCKED') return WORKFLOW_STAGE_LABELS.fact_check;
  if (pending?.checkpointStage) return WORKFLOW_STAGE_LABELS[pending.checkpointStage];
  return snapshot.brief ? '改稿与讨论' : '需求交流';
}

// Only include the current session and explicitly approved writing preferences.
export function nextPromptContext(snapshot: BridgeSnapshot, approvedRules: readonly string[] = []) {
  const { brief, previewDocument: document, factCheckWorkspace: facts } = snapshot;
  const { messages, last, pending } = predictionTurn(snapshot);
  if (last?.role !== 'assistant') return null;
  if (pending?.inputRequest?.kind === 'search_recovery') return null;
  const requests = messages.filter(item => item.role === 'user');
  const latest = requests.at(-1)?.body.trim() ?? '';
  // A completed stage has already acted on the preceding instruction. In
  // particular, asking to credit a source in a draft doesn't request a new search.
  const allowSourceFollowUp = !last.stage && !last.researchLedger && !pending?.checkpointStage &&
    !automaticTurn.test(latest) && !noLookup.test(latest) &&
    (explicitLookup.test(latest) || (sourceObject.test(latest) && /查|核实|核对|核验|搜索|找找|找出|追溯/u.test(latest))) &&
    !/(?:已|已经|本轮).{0,12}(?:查过|查到|核实|核查|补查|检索)|未查到|没有找到/u.test(last.body);
  const author = requests.filter(item => !automaticTurn.test(item.body.trim())).slice(-4).map(item => {
    if (allowSourceFollowUp && item === requests.at(-1)) return excerpt(item.body, NEXT_PROMPT_LIMIT);
    // Keep the author's writing direction even when a previous turn also
    // asked for a now-completed lookup.
    const writing = item.body.split(/(?<=[，。！？；,\n])/u).filter(piece => !asksForResearch(piece) && !repeatsSourceGap(piece)).join('');
    return excerpt(writing, NEXT_PROMPT_LIMIT);
  }).filter(Boolean);
  const proposal = snapshot.revisionWorkspace.proposals.findLast(item =>
    item.status === 'proposed' && item.baseBodyVersionId === snapshot.revisionWorkspace.bodyVersionId);
  return {
    goal: excerpt(brief?.topic || snapshot.conversationIntake?.summary, 240),
    preferences: {
      audience: excerpt(brief?.audience, 80), platform: excerpt(brief?.platform, 50), length: brief?.targetCharacters,
      voice: excerpt(brief?.authorVoice, 100), style: excerpt(snapshot.projectStyle?.name ?? brief?.styleName ?? brief?.styleReference, 80),
      constraints: brief?.constraints.slice(0, 4).map(value => excerpt(value, 90)),
      ...(approvedRules.length ? { approved: approvedRules.slice(0, 4).map(rule => excerpt(rule, 90)) } : {}),
    },
    recentAuthorRequests: author,
    allowSourceFollowUp,
    article: document.id ? {
      title: excerpt(document.title, 90), text: draftExcerpt(document.body),
      headings: snapshot.revisionWorkspace.blocks.filter(block => block.kind === 'heading').slice(0, 6)
        .map(block => excerpt(block.content, 42)),
    } : undefined,
    latestResult: {
      stage: last.stage ?? pending?.checkpointStage ?? snapshot.conversationIntake?.phase,
      availableAction: pending?.stopReason === 'CO_CREATION_CHECKPOINT' ? '认可当前阶段，继续下一步'
        : pending?.inputRequest?.kind === 'publication_selection' ? '选择标题' : undefined,
      reply: writingReply(last),
      titles: (last.publicationBatch?.candidates ?? pending?.inputRequest?.candidates)?.slice(0, 6).map(item => excerpt(item.title, 55)),
      storyDetails: last.researchLedger?.sources.slice(0, 2).map(source => excerpt(source.claims[0]?.point, 110)),
      questions: pending?.stopReason === 'WRITING_INPUT_REQUIRED' ?
        pending.inputRequest?.questions.slice(0, 3).map(text => excerpt(text, 90)) : undefined,
      pendingRevision: proposal && excerpt(proposal.instruction, 120),
      factCheck: facts.status,
      unresolved: facts.status === 'blocked' ? facts.assessment?.claims
        .filter(claim => facts.assessment?.blockers.includes(claim.claimId)).slice(0, 3)
        .map(claim => ({ claim: excerpt(claim.claimText, 90), location: excerpt(claim.location, 50) })) : undefined,
    },
  };
}

const response = z.object({ suggestion: z.string().trim().min(2).refine(s => Array.from(s).length <= NEXT_PROMPT_LIMIT).nullable() }).strict();
const normalized = (text: string) => text.toLowerCase().replace(/[\p{P}\s]/gu, '');

type Answer = { outcome: 'suggested'; text: string } | { outcome: Exclude<NextPromptOutcome, 'suggested'> };

function decodeNextPrompt(raw: string, recent: readonly string[], allowSourceFollowUp: boolean): Answer {
  let value: unknown;
  try { value = JSON.parse(raw.trim().replace(/^\x60{3}(?:json)?\s*([\s\S]*?)\s*\x60{3}$/iu, '$1')); }
  catch { return { outcome: 'invalid' }; }
  const parsed = response.safeParse(value);
  if (!parsed.success) return { outcome: 'invalid' };
  const text = parsed.data.suggestion;
  if (text === null) return { outcome: 'empty' };
  if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]|^[#>*•\-]|\d+[、.)]\s*.+\d+[、.)]|^(?:我可以|我会|建议你|你可以|是否需要|下一步[：:])/u.test(text) ||
      text.match(privateText) || !/[\p{L}]/u.test(text)) return { outcome: 'filtered' };
  const key = normalized(text);
  if (!allowSourceFollowUp && (asksForResearch(text) || repeatsSourceGap(text))) return { outcome: 'filtered' };
  if (/^(?:继续|继续优化|继续写作|确认|好的|没有|无|none|null|下一步|继续下一步|认可当前阶段继续下一步|再优化一下)$/u.test(key) ||
      recent.some(item => normalized(item) === key)) return { outcome: 'filtered' };
  return { outcome: 'suggested', text };
}

export function readNextPrompt(raw: string, recent: readonly string[], allowSourceFollowUp = false): string | null {
  const answer = decodeNextPrompt(raw, recent, allowSourceFollowUp);
  return answer.outcome === 'suggested' ? answer.text : null;
}

type Context = NonNullable<ReturnType<typeof nextPromptContext>>;

function compactContext({ goal, preferences, recentAuthorRequests, allowSourceFollowUp, article, latestResult }: Context) {
  return {
    goal, allowSourceFollowUp,
    preferences: { audience: preferences.audience, style: preferences.style, approved: preferences.approved },
    recentAuthorRequests: recentAuthorRequests.slice(-1),
    article: article && { title: article.title, headings: article.headings },
    latestResult: {
      stage: latestResult.stage, availableAction: latestResult.availableAction, reply: excerpt(latestResult.reply, NEXT_PROMPT_LIMIT),
      questions: latestResult.questions, pendingRevision: latestResult.pendingRevision, factCheck: latestResult.factCheck,
    },
  };
}

export async function requestNextPrompt(provider: ModelProvider, model: string, snapshot: BridgeSnapshot, signal: AbortSignal,
  approvedRules: readonly string[], instructions = NEXT_PROMPT.text, attempts: NextPromptUsage[] = []): Promise<Answer> {
  const context = nextPromptContext(snapshot, approvedRules);
  if (!context) return { outcome: 'skipped' };
  const run = async (compact: boolean): Promise<Answer> => {
    if (signal.aborted) return { outcome: 'cancelled' };
    const usage: NextPromptUsage = { outputTokens: null, totalTokens: null };
    attempts.push(usage);
    return predict(provider, model, signal, instructions, context, compact, usage);
  };
  const first = await run(false);
  return first.outcome === 'truncated' ? run(true) : first;
}

async function predict(provider: ModelProvider, model: string, signal: AbortSignal, instructions: string,
  context: Context, compact: boolean, usage: NextPromptUsage): Promise<Answer> {
  let text = '';
  let oversized = false;
  for await (const event of provider.stream({
    requestId: 'desktop-next-prompt-' + randomUUID(), model, signal,
    parameters: { maxOutputTokens: NEXT_PROMPT_BUDGET.maxOutputTokens, disableConfiguredThinking: true, lightReasoning: true },
    // Keep the wire protocol independent of the author's editable instructions.
    messages: [{ role: 'system', content: instructions }, { role: 'user', content: JSON.stringify({
      ...(compact ? compactContext(context) : context),
      output: `最多 ${NEXT_PROMPT_LIMIT} 个字符。只输出 JSON 对象 {"suggestion":"指令"}，留空时输出 {"suggestion":null}。不附解释。`,
    }) }],
  })) {
    if (signal.aborted) return { outcome: 'cancelled' };
    if (event.type === 'usage' && !event.usage.estimated) {
      usage.outputTokens = event.usage.outputTokens;
      usage.totalTokens = event.usage.totalTokens;
    }
    if (event.type === 'error') {
      switch (event.error.code) {
        case 'MODEL_OUTPUT_TRUNCATED': return { outcome: 'truncated' };
        case 'TIMEOUT': return { outcome: 'timeout' };
        case 'ABORTED': return { outcome: 'cancelled' };
        case 'MODEL_RESPONSE_INVALID': return { outcome: 'invalid' };
        default: return { outcome: 'failed' };
      }
    }
    if (event.type === 'tool_call_delta' || event.type === 'tool_call_complete') return { outcome: 'invalid' };
    if (event.type === 'text_delta' && !oversized) {
      // Keep the original JSON bound, but still read the actual finish reason and usage.
      oversized = text.length + event.delta.length > NEXT_PROMPT_LIMIT * 12 + 128;
      if (!oversized) text += event.delta;
    }
    if (event.type === 'completed') {
      if (event.finishReason === 'max_tokens') return { outcome: 'truncated' };
      if (oversized || event.finishReason !== 'stop') return { outcome: 'invalid' };
      return decodeNextPrompt(text, context.recentAuthorRequests, context.allowSourceFollowUp);
    }
  }
  return { outcome: 'failed' };
}
