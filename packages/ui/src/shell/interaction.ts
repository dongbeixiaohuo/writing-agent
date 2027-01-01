import type {
  BridgeSnapshot,
  RecoverableRunSummary,
  RunRecordView,
  WorkflowStageView,
} from '../../../client-bridge/src/protocol.ts'
import { modelConnectionLabel, modelServiceFailure } from '../../../client-bridge/src/run-failure-explanation.ts'

import { agentPersonas, personaForActor, type AgentPersona } from './agent-personas.ts'

interface WorkingCopy { title: string; detail: string }

const workingTasks: Readonly<Record<string, WorkingCopy>> = {
  intake: { title: '在琢磨选题', detail: '你刚才有几句话值得展开，我把能写的方向理一理，你来挑。' },
  author: { title: '在看你的改稿意见', detail: '我对着稿子看看，你想改的是这一句，还是这一段的意思。' },
  director: { title: '在安排下一步', detail: '到哪一步了我来盯。轮到你拍板，我就来喊你。' },
  research: { title: '在翻手头的材料', detail: '我挑挑里面有哪些人、哪些事，能让这个题写得更具体。' },
  outline: { title: '在排文章顺序', detail: '从哪儿讲起，哪件事放后面读着更有劲，我先排一版给你看。' },
  draft: { title: '在写第一版', detail: '按你选的路子落笔。写到哪儿，你就能看到哪儿。' },
  review_editor: { title: '在独立审稿', detail: '我看看这个角度有没有新意，读到哪里会想继续，还有哪段最值得留住。' },
  review_publish: { title: '在复核成稿', detail: '我检查前后有没有矛盾、有没有容易让人误解结论的地方。' },
  review_reader: { title: '在各看各的', detail: '看看谁读到哪儿想划走，谁看到哪儿又想往下翻。' },
  reader_revision: { title: '在看读者的反应', detail: '主笔根据试读原话决定哪里值得改，保留读者想看下去的细节。' },
  central_revision: { title: '在回头改稿', detail: '按你定下来的改法，先动那几处最影响阅读的地方。' },
  language_review: { title: '在读修订稿', detail: '我只顺一顺句子里的措辞和语序，保留你的意思和语气。' },
  title: { title: '在憋标题', detail: '我拟几个给你挑。得让人想点开，点开后也得是这么回事。' },
  fact_extract: { title: '在挑需要核对的句子', detail: '我把稿子里的年份、数字、引语和具体说法挑出来，看看哪些还拿不准。' },
  fact_check: { title: '在对材料', detail: '手头的原文先对一遍。还有哪句存疑，就接着查哪句。' },
}

const workingTools: Readonly<Record<string, WorkingCopy & { persona: AgentPersona }>> = {
  search_research_sources: { persona: 'research', title: '在找一条新线索', detail: '就看眼下缺的这件事有没有更具体的例子。够写了，就回来接着写。' },
  search_fact_sources: { persona: 'fact-check', title: '在查一句话的来历', detail: '这句光靠现有材料还说不准，我去看看能不能找到出处。' },
  read_fact_source: { persona: 'fact-check', title: '在翻原文', detail: '摘要就那么几行，我去看看原文前后到底怎么说。' },
}

const fallbackWorking: WorkingCopy = { title: '在看你的消息', detail: '收到了，有回复就接在这里。' }

export function conversationWorkingCopy(activity: BridgeSnapshot['liveActivity'], now: number) {
  const actor = activity?.actor ?? ''
  const assigned = personaForActor(actor)
  const task = assigned === 'readers' ? workingTasks.review_reader : Object.hasOwn(workingTasks, actor) ? workingTasks[actor] : undefined
  const toolName = activity?.activeTool?.name ?? ''
  const tool = Object.hasOwn(workingTools, toolName) ? workingTools[toolName] : undefined
  const persona = toolName === 'read_fact_source' && (assigned === 'research' || assigned === 'outline')
    ? 'research'
    : tool?.persona ?? assigned ?? 'assistant'
  const current = tool ?? task ?? fallbackWorking
  const elapsedSeconds = activity ? Math.max(0, Math.floor((now - (activity.segmentStartedAt ?? activity.startedAt)) / 1000)) : 0
  const lastUpdate = activity?.activeTool?.startedAt ?? activity?.lastActivityAt ?? activity?.startedAt
  const waiting = lastUpdate !== undefined && now - lastUpdate >= 30_000
  return {
    persona,
    title: agentPersonas[persona] + current.title,
    detail: waiting ? current.detail + ' 这一步还在等回复。你可以再等一会儿，也可以点「停止」。' : current.detail,
    elapsedSeconds,
  }
}

export function runRecordsTabLabel(count: number, activeRunId: string | null, activity?: BridgeSnapshot['liveActivity']) {
  return activeRunId ? '运行记录（进行中）' : '运行记录'
}

export interface StageRoleCopy {
  readonly role: string
  readonly action: string
}

const STAGE_ROLE_COPY: Readonly<Record<WorkflowStageView['id'], StageRoleCopy>> = {
  research: { role: '资料研究', action: '整理参考资料与写作依据' },
  outline: { role: '选题策划', action: '形成文章方向与提纲' },
  draft: { role: '内容主笔', action: '完成第一版全文' },
  review_editor: { role: '编辑审校', action: '看文章的角度、特色和读感' },
  review_publish: { role: '发布审校', action: '核对前后矛盾和歧义' },
  review_reader: { role: '读者三人组', action: '各自试读，留下当时的感受' },
  reader_revision: { role: '内容主笔', action: '根据试读自主改稿' },
  central_revision: { role: '内容主笔', action: '集中处理审校意见' },
  language_review: { role: '终审与文字打磨', action: '润色句内措辞，保留作者声音' },
  title: { role: '标题策划', action: '为成稿拟定标题与发布文案' },
  fact_check: { role: '事实核查', action: '核对文章中的重要事实' },
}

export function stageRoleCopy(stage: WorkflowStageView['id']): StageRoleCopy {
  return STAGE_ROLE_COPY[stage]
}

export interface CheckpointCopy {
  readonly persona: AgentPersona
  readonly eyebrow: string
  readonly title: string
  readonly description: string
  readonly feedbackPlaceholder: string
  readonly primaryAction: string
}

export function isDirectionRetry(stopReason: RecoverableRunSummary['stopReason']): boolean {
  return stopReason === 'INTAKE_SELECTION_INVALID' || stopReason === 'INTAKE_PROPOSAL_MISSING' || stopReason === 'INTAKE_REVISION_NOT_SAVED'
}

export function isConversationTurnRetry(stopReason: RecoverableRunSummary['stopReason']): boolean {
  return stopReason === 'CONVERSATION_TURN_RETRY'
}

export interface VisibleSessionRecovery {
  readonly recovery: RecoverableRunSummary
  readonly skipCheckpoint?: RecoverableRunSummary
}

export function resolveVisibleSessionRecoveries(
  recoveries: readonly RecoverableRunSummary[],
): readonly VisibleSessionRecovery[] {
  const activeTurnRetry = recoveries.findLast(run => isConversationTurnRetry(run.stopReason))
  const coexistingCheckpoint = activeTurnRetry
    ? recoveries.findLast(run =>
        run.runId !== activeTurnRetry.runId &&
        (run.stopReason === 'CO_CREATION_CHECKPOINT' || !!run.checkpointApproval) &&
        run.inputRequest?.kind !== 'publication_selection',
      )
    : undefined
  if (!activeTurnRetry || !coexistingCheckpoint) {
    return recoveries.map(recovery => ({ recovery }))
  }
  return recoveries.flatMap(recovery => {
    if (recovery.runId === coexistingCheckpoint.runId) return []
    if (recovery.runId === activeTurnRetry.runId) return [{ recovery, skipCheckpoint: coexistingCheckpoint }]
    return [{ recovery }]
  })
}

export function checkpointCopy(
  recovery: RecoverableRunSummary,
  run: RunRecordView | undefined,
  saved?: { body: boolean; brief: boolean },
  options?: { readonly coexistingCheckpoint?: RecoverableRunSummary | undefined },
): CheckpointCopy {
  if (isDirectionRetry(recovery.stopReason)) {
    const model = run?.diagnostics?.trace?.findLast(step => step.kind === 'model')?.connectionTarget?.model
    if (recovery.stopReason === 'INTAKE_REVISION_NOT_SAVED') return {
      persona: 'assistant', eyebrow: '调整写作方案', title: '修改要求已收到，新方案还没保存',
      description: `${model ?? '模型'} 没有返回可保存的新方案。你的修改要求和原方案都在，可以接着改，也可以在下方补充。确认新方案前不会开始写作。`,
      feedbackPlaceholder: '', primaryAction: '继续修改方案',
    }
    if (recovery.stopReason === 'INTAKE_PROPOSAL_MISSING') return {
      persona: 'assistant', eyebrow: '整理写作方案', title: '方向已选好，写作方案还没生成',
      description: `${model ?? '模型'} 没有返回可保存的方案。你的选择和写作要求都在，可以直接重新生成，也可以在下方改选。`,
      feedbackPlaceholder: '', primaryAction: '重新生成方案',
    }
    return {
      persona: 'director', eyebrow: '选择写作方向', title: '写作方向还没保存',
      description: `${model ?? '模型'} 返回的选项编号无法识别。你的原话已保存，可以用原话重新生成方案，也可以在下方改选。`,
      feedbackPlaceholder: '', primaryAction: '用原话重试',
    }
  }
  if (isConversationTurnRetry(recovery.stopReason)) {
    const actor = recovery.modelFailure?.actorLabel
    const retryPersona = personaForActor(actor) ?? (run?.purpose === 'writing-pack:intake' ? 'assistant' : 'director')
    const diagnosis = modelServiceFailure(recovery.modelFailure?.errorCode ?? null, undefined, recovery.modelFailure?.evidence)
    const snippet = recovery.preservedMessage
      ? `你的原话「${recovery.preservedMessage.length > 48 ? `${recovery.preservedMessage.slice(0, 48)}…` : recovery.preservedMessage}」`
      : '你的这条消息'
    const coexisting = options?.coexistingCheckpoint
    const stageName = coexisting?.checkpointStage ? stageRoleCopy(coexisting.checkpointStage).role : null
    const preserved = coexisting
      ? `${snippet}、已保存的稿件${stageName ? `和「${stageName}」确认进度` : '和当前确认进度'}都还在，无需重新输入。`
      : `${snippet}、已保存的稿件和当前进度都还在，无需重新输入。`
    return {
      persona: retryPersona,
      eyebrow: `${actor ? `${actor} · ` : ''}刚才这一步未完成`,
      title: diagnosis?.title ?? '这一轮回复未能完成',
      description: [
        modelConnectionLabel(recovery.modelFailure?.connectionTarget),
        diagnosis?.detail ?? '模型这次没有返回可用结果，App 未改动已有内容。',
        preserved,
        coexisting
          ? '点「按刚才的要求重试」会按你刚才的要求重新执行；如果不想再改，点「跳过本次修改，按原稿继续」会直接进入下一步，不采用这次失败的修改要求。'
          : '点「重试这一步」可直接按原话重试，也可以在下方补充或改写要求。',
      ].filter(Boolean).join(' '),
      feedbackPlaceholder: '',
      primaryAction: coexisting ? '按刚才的要求重试' : '重试这一步',
    }
  }
  if (recovery.stopReason === 'FACT_CHECK_BLOCKED') return { persona: 'fact-check', eyebrow: '核查报告已保存',
    title: '稿件还有事实问题待处理', description: '查看这次核查指出的原句，你可以在主对话说明怎么修改。',
    feedbackPlaceholder: '', primaryAction: '查看核查报告' };
  if (recovery.inputRequest?.kind === 'search_recovery') return { persona: 'fact-check', eyebrow: '搜索等待你的决定',
    title: recovery.inputRequest.searchRecovery?.kind === 'limit' ? '搜索已到本轮上限' : '搜索服务未取得结果',
    description: '这次没找到可用的来源。可以再搜一次，也可以先用手头的资料核对，拿不准的地方我会告诉你。', feedbackPlaceholder: '', primaryAction: '选择搜索处理方式' };
  const segment = run?.diagnostics?.segments.at(-1)
  const recentActor = run?.diagnostics?.trace?.findLast(step =>
    step.segmentId === segment?.id && (step.kind === 'model' || step.kind === 'tool') && step.actorLabel)?.actorLabel
  const activeStage = run?.stages.findLast(stage => stage.status === 'running' || stage.status === 'failed')?.id
  const persona = personaForActor(recovery.interruption?.actorLabel) ?? personaForActor(recentActor)
    ?? personaForActor(activeStage ?? recovery.checkpointStage ?? recovery.nextStage) ?? 'assistant'
  const completedStage = recovery.checkpointStage ?? run?.stages
    .filter(stage => stage.countsTowardsProgress !== false && stage.status === 'completed')
    .at(-1)?.id ?? null
  const nextStage = recovery.nextStage ?? run?.stages
    .find(stage => stage.countsTowardsProgress !== false && (stage.status === 'pending' || stage.status === 'running'))?.id ?? null
  const titleBeforeFacts = nextStage === 'fact_check' && (completedStage === 'language_review' || completedStage === 'review_publish')

  if (recovery.checkpointStage === 'research' && recovery.stopReason === 'CO_CREATION_CHECKPOINT') return {
    persona: 'research', eyebrow: '资料已保存 · 等待你的确认', title: '确认这版写作资料',
    description: '确认后，段小纲会按选定的方向做提纲。想调整写作重点，可以直接在对话里说。',
    feedbackPlaceholder: '', primaryAction: '确认资料，开始提纲',
  }
  if (recovery.stopReason === 'TOOL_NO_PROGRESS') return {
    persona, eyebrow: '已暂停 · 已保存内容保留', title: '这一步暂时没跑完',
    description: '你的材料和已保存的成果都还在，可以重试这一步。如果再次遇到问题，可查看运行记录了解原因。',
    feedbackPlaceholder: '', primaryAction: '重试这一步',
  }
  if (recovery.stopReason === 'PROVIDER_RETRY_DEFERRED') {
    const timestamp = recovery.retryNotBefore;
    const retryTime = timestamp !== undefined && Number.isSafeInteger(timestamp) && timestamp >= 0 && timestamp <= 8_640_000_000_000_000
      ? new Date(timestamp).toLocaleString('zh-CN', { hour12: false }) : null;
    return { persona, eyebrow: '已暂停 · 已保存内容保留', title: '这一步需要稍后再试',
      description: `${retryTime ? `请在 ${retryTime} 后重试。` : '请稍后重试，或在设置中选择其他可用模型。'}你的材料和已保存的成果都还在。`,
      feedbackPlaceholder: '', primaryAction: '稍后重试这一步' };
  }
  if (recovery.stopReason === 'PARALLEL_TEXT_ALL_FAILED') return {
    persona: 'readers', eyebrow:'读者反馈未完成', title:'三位读者的反馈还没凑齐',
    description:'之前保存的稿件还在。你可以只重试读者反馈这一步，收到反馈后再决定怎么改稿。',
    feedbackPlaceholder:'', primaryAction:'重试模拟读者',
  }
  if (recovery.stopReason === 'TOOL_FAILURE_LOOP' && recovery.checkpointApproval) return {
    persona, eyebrow: '当前成果已保存 · 需要确认', title: '请确认这一版是否可以继续',
    description: `认可当前成果后，点击下方按钮继续；需要修改，也可以在对话中说明。${titleBeforeFacts
      ? '下一步请何起名拟几个标题。你选好后，查有据再来核对稿件。'
      : recovery.nextStage ? `下一步由${agentPersonas[personaForActor(recovery.nextStage) ?? 'assistant']}${stageRoleCopy(recovery.nextStage).action}。` : ''}`,
    feedbackPlaceholder: '', primaryAction: titleBeforeFacts ? '认可当前阶段，交给标题策划'
      : recovery.nextStage ? `认可当前阶段，交给${stageRoleCopy(recovery.nextStage).role}` : '认可当前阶段，继续',
  }
  if (recovery.stopReason === 'STAGE_OUTPUT_NOT_SAVED') return {
    persona, eyebrow: '本地保存 · 上一版内容保留', title: '这一步未能保存，上一版稿件仍在',
    description: 'App 未能保存这次生成的成果。可以重试这一步，无需重新提供材料；具体原因可在运行记录中查看。',
    feedbackPlaceholder: '', primaryAction: '重试这一步',
  }
  if (recovery.stopReason === 'MODEL_OUTPUT_TRUNCATED' || recovery.stopReason === 'MODEL_REQUIRED_TOOL_MISSING') return {
    persona, eyebrow: '已暂停 · 已保存内容保留',
    title: recovery.stopReason === 'MODEL_OUTPUT_TRUNCATED' ? '这次回复没有完整生成' : '资料员还没有提交成果',
    description: '已保存的材料和成果仍在。点「重试这一步」可以继续当前任务。',
    feedbackPlaceholder: '', primaryAction: '重试这一步',
  }
  const serviceFailure = modelServiceFailure(recovery.stopReason, undefined, recovery.modelFailure?.evidence)
  if (serviceFailure) return {
    persona,
    eyebrow: `${recovery.modelFailure?.actorLabel ? `${recovery.modelFailure.actorLabel} · ` : ''}模型请求 · 已保存内容保留`,
    title: serviceFailure.title,
    description: [modelConnectionLabel(recovery.modelFailure?.connectionTarget), serviceFailure.detail,
      serviceFailure.remediation, recovery.canResumeByMessage
        ? `点「重试这一步」或输入“继续”，${recovery.retryBodyVersionId ? '用你刚接受修改的稿件' : '从已保存的进度'}接着完成${recovery.modelFailure?.actorLabel ?? '这一步'}。`
        : '已保存的成果和确认仍会沿用。'].filter(Boolean).join(' '),
    feedbackPlaceholder: '', primaryAction: '重试这一步',
  }
  if (recovery.stopReason === 'DRAFT_SUBMISSION_RECOVERY_REQUIRED') return {
    persona: 'writer', eyebrow: '正文已保存 · 阶段记录待恢复', title: '初稿阶段还需要恢复',
    description: recovery.validationFailure?.code === 'BASE_VERSION_CONFLICT' ? recovery.validationFailure.explanation
      : '可以重试恢复阶段记录。程序会保留当前稿件。',
    feedbackPlaceholder: '', primaryAction: '重试这一步',
  }
  if (recovery.stopReason === 'TOOL_FAILURE_LOOP') return {
    persona, eyebrow: '已暂停 · 已保存内容保留', title: '这一步未能完成，已保存内容仍在',
    description: '我在这一步停住了。之前保存的内容都还在，点「重试这一步」可以接着来，材料不用重传。想看原因，可以打开运行记录。',
    feedbackPlaceholder: '', primaryAction: '重试这一步',
  }
  if (recovery.stopReason === 'BUDGET_EXHAUSTED') {
    return { persona, eyebrow: '自动处理已暂停 · 已保存内容保留', title: '这一步还没有完成，可以从这里继续',
      description: '这一轮已经处理了一段时间，先暂停在这里。已保存稿件和已确认标题保留，继续后会接着完成剩余工作。继续可能产生额外模型费用。',
      feedbackPlaceholder: '', primaryAction: '继续未完成步骤' }
  }
  if (recovery.inputRequest?.kind === 'publication_selection') {
    return { persona: 'title', eyebrow: '一起确定标题 · 正文已保存', title: '这些标题合适吗？可以选择，也可以继续讨论',
      description: recovery.inputRequest.reason, feedbackPlaceholder: '例如：都不满意，换一批更克制的；或：就用第二个吧', primaryAction: '发送意见' }
  }
  if (recovery.stopReason === 'WRITING_INPUT_REQUIRED') {
    return {
      persona, eyebrow: '等待你补充信息',
      title: '需要补充信息，写作已暂停',
      description: recovery.inputRequest?.reason ?? '当前信息不足以继续，请补充主题或相关材料。',
      feedbackPlaceholder: '回答上面的问题，也可以直接在主对话输入框回复',
      primaryAction: '补充并继续',
    }
  }
  const completed = completedStage === null ? null : stageRoleCopy(completedStage)
  const next = nextStage === null ? null : stageRoleCopy(nextStage)

  if (recovery.stopReason !== 'CO_CREATION_CHECKPOINT') {
    const interruption = recovery.interruption
    if (recovery.stopReason === 'UNKNOWN_EXTERNAL_OUTCOME' && interruption?.source === 'model') {
      const count = interruption.emptyReplies ?? 0
      const empty = count > 0 || interruption.receivedText === false || interruption.timeoutPhase === 'first_response'
      const partial = interruption.receivedText === true || (!empty && interruption.timeoutPhase === 'stream_idle')
      const message = run?.purpose === 'writing-pack:intake' || run?.purpose === 'writing-pack:author-conversation'
      const savedText = message ? '你的消息已保存在这段对话里，不用再输入。'
        : saved?.body ? '已保存的稿件仍可在「稿件与版本」查看。'
        : saved?.brief ? '写作简报已保存，可以从这一步继续。' : '可以从这一步重试。'
      const diagnosis = modelServiceFailure(interruption.cause === 'timeout' ? 'TIMEOUT'
        : interruption.cause === 'network' ? 'NETWORK_ERROR' : null, interruption.timeoutPhase, interruption.evidence, interruption.receivedHeaders)
      return {
        persona, eyebrow: interruption.replyAccepted ? '已收到你的回复 · 已暂停' : '已暂停',
        title: interruption.evidence?.connectionIssue || interruption.evidence?.httpStatus === 504 ? diagnosis?.title ?? '这次没有收到完整回复'
          : partial ? '模型回复到一半停了' : empty
          ? (message && persona === 'assistant' ? '还没收到汤大姆的回复' : '还没收到模型回复')
          : interruption.cause === 'timeout' ? '等待模型回复超时' : '这次没有收到完整回复',
        description: [modelConnectionLabel(interruption.connectionTarget), diagnosis?.detail, savedText,
          count > 1 ? `连续 ${count} 次没有收到回复。` : ''].filter(Boolean).join(' '),
        feedbackPlaceholder: '', primaryAction: message ? '重新发送这条消息' : '重试这一步',
      }
    }
    return {
      persona,
      eyebrow: '需要你的决定',
      title: recovery.stopReason === 'UNKNOWN_EXTERNAL_OUTCOME'
        ? '还无法确认上次操作是否完成'
        : '上次写作中断，可以接着继续',
      description: recovery.stopReason === 'UNKNOWN_EXTERNAL_OUTCOME'
        ? '无法确定上次操作是否完成，系统已暂停自动执行。请先在运行记录中检查，再决定是否重试；重试可能重复执行该操作。'
        : '已保存的材料、稿件和决定都还在，可以从当前状态继续。',
      feedbackPlaceholder: '可补充本次恢复时需要注意的事项（可选）',
      primaryAction: recovery.stopReason === 'UNKNOWN_EXTERNAL_OUTCOME'
        ? '确认重试并继续'
        : '从已保存状态继续',
    }
  }

  return {
    persona: personaForActor(completedStage) ?? persona,
    eyebrow: '阶段成果已保存 · 等待你的决定',
    title: completedStage === 'outline'
      ? '提纲已经形成，方向对吗？'
      : completedStage === 'draft'
        ? '第一版全文已经完成，要按这个方向审校吗？'
        : completedStage === 'review_reader'
          ? '读者试读结束'
        : completedStage?.startsWith('review_')
          ? `${completed?.role}已经完成，先核对这一轮建议好吗？`
          : '当前阶段已经完成，是否继续？',
    description: titleBeforeFacts
      ? '下一步请何起名拟几个标题。你选好后，查有据再来核对稿件。还想改哪里，可以告诉周一稿。'
      : completedStage === 'review_reader'
      ? '三位读者各自的原话在上面。你可以直接继续，也可以说说你想改哪里。'
      : next === null
      ? '请先查看当前成果；确认后继续下一步。'
      : `下一步由${agentPersonas[personaForActor(nextStage) ?? 'assistant']}${next.action}。你可以直接认可，也可以先提出修改要求。`,
    feedbackPlaceholder: completedStage === 'outline'
      ? '例如：保留前两部分，把第三部分改成案例拆解，不要写趋势预测'
      : completedStage === 'draft'
        ? '例如：压到 3000 字，开头更直接，结尾不要喊口号'
        : completedStage === 'review_reader'
          ? '有想改的地方，可以告诉我。'
        : '例如：优先处理事实边界和结构问题，保留现在的语气',
    primaryAction: titleBeforeFacts ? '认可当前阶段，交给标题策划'
      : completedStage === 'review_reader' ? '继续下一步'
      : next ? `认可当前阶段，交给${next.role}` : '认可当前阶段，继续',
  }
}

export function checkpointResumeInstruction(feedback: string): string {
  const normalized = feedback.trim()
  return normalized.length === 0
    ? '认可当前阶段，继续下一步'
    : normalized
}

export type RecoveryContinueAction =
  | { readonly kind: 'message'; readonly text: string }
  | { readonly kind: 'resume'; readonly decision: 'resume' | 'retry_unknown' }

export function recoveryContinueAction(recovery: RecoverableRunSummary): RecoveryContinueAction {
  if (recovery.checkpointApproval) return { kind: 'resume', decision: 'resume' }
  if (recovery.stopReason === 'CO_CREATION_CHECKPOINT') {
    return { kind: 'message', text: checkpointResumeInstruction('') }
  }
  return {
    kind: 'resume',
    decision: recovery.stopReason === 'UNKNOWN_EXTERNAL_OUTCOME' ? 'retry_unknown' : 'resume',
  }
}

export function composerRecoveryMode(runs: readonly RecoverableRunSummary[], sessionId: string): 'answer' | 'decision' | null {
  const pending = runs.filter(run => run.sessionId === sessionId && run.stopReason !== 'FACT_CHECK_BLOCKED' &&
    !isDirectionRetry(run.stopReason) && !isConversationTurnRetry(run.stopReason))
  if (runs.filter(run => run.sessionId === sessionId).length === 1 && pending[0]?.canResumeByMessage) return 'answer'
  if (pending.some(run => run.stopReason === 'WRITING_INPUT_REQUIRED' || run.stopReason === 'CO_CREATION_CHECKPOINT' || run.checkpointApproval)) return 'answer'
  return pending.length > 0 ? 'decision' : null
}
