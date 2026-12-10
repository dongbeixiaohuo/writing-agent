import React, { Suspense, lazy, useCallback, useEffect, useId, useMemo, useReducer, useRef, useState, type KeyboardEvent } from 'react'
import type { DesktopFailureAnalysisResult } from '../../../client-bridge/src/desktop-bridge.ts'
import type { BridgeSnapshot, DiagnosticOperationStatus, ModelConnectionTarget, RunDiagnosticTraceStep, RunRecordView, RunTraceDetail } from '../../../client-bridge/src/protocol.ts'
import { explainRunFailure, modelConnectionLabel } from '../../../client-bridge/src/run-failure-explanation.ts'
import { recordedActorLabel, TOOL_PRESENTATION } from '../../../client-bridge/src/tool-presentation.ts'
import { agentPersonas, personaForActor } from './agent-personas.ts'

const MarkdownContent = lazy(async () => ({ default: (await import('./MarkdownContent.tsx')).MarkdownContent }))

const INITIAL_ROWS = 60
const PAGE_ROWS = 60

const STATUS: Readonly<Record<DiagnosticOperationStatus, string>> = {
  pending: '进行中', completed: '已完成', failed: '失败', outcome_unknown: '结果未知',
}

const TABS = [
  { id: 'overview', label: '概览' }, { id: 'input', label: '输入' }, { id: 'output', label: '输出' },
  { id: 'schema', label: '工具格式' }, { id: 'timing', label: '时序' },
] as const

function stepFailure(step: RunDiagnosticTraceStep | null) {
  if (!step || (step.status !== 'failed' && step.status !== 'outcome_unknown')) return null
  return explainRunFailure({ kind: step.kind, status: step.status, technicalName: step.technicalName,
    errorCode: step.errorCode, transportPhase: step.transport?.phase, httpStatus: step.providerHttpStatus ?? step.httpStatus,
    modelFailureEvidence: step.modelFailureEvidence, receivedHeaders: step.stream ? step.stream.headersMs !== null : undefined })
}

function FailureSummary({ failure, target, resolvedAt, compact = false, actionable = true }: { failure: ReturnType<typeof explainRunFailure>
  target?: ModelConnectionTarget | undefined; resolvedAt?: string | undefined; compact?: boolean; actionable?: boolean }) {
  return <span className="run-trace-failure"><strong>{failure.title}</strong>
    {target && <span>{modelConnectionLabel(target)}</span>}
    {resolvedAt && <span>{new Date(resolvedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })} 重试成功，回复已保存。</span>}
    {!compact && <span>{failure.detail}</span>}
    {!compact && !resolvedAt && actionable && <span><b>可以怎么做</b>{failure.remediation}</span>}</span>
}

type InspectorTab = typeof TABS[number]['id']
type RunTraceLiveActivity = NonNullable<BridgeSnapshot['liveActivity']>

export interface DetailLoadState {
  key: string | null
  request: number
  status: 'idle' | 'loading' | 'ready' | 'missing' | 'error' | 'unavailable'
  detail: RunTraceDetail | null
  message: string | null
}

type DetailLoadAction =
  | { type: 'start'; key: string; request: number }
  | { type: 'resolve'; key: string; request: number; detail: RunTraceDetail }
  | { type: 'reject'; key: string; request: number; message: string }
  | { type: 'not_persisted'; key: string; request: number }
  | { type: 'unavailable'; key: string; request: number }

export const INITIAL_DETAIL_LOAD_STATE: DetailLoadState = {
  key: null, request: 0, status: 'idle', detail: null, message: null,
}

export function reduceDetailLoadState(state: DetailLoadState, action: DetailLoadAction): DetailLoadState {
  if (action.type === 'start') return { key: action.key, request: action.request, status: 'loading', detail: null, message: null }
  if (action.key !== state.key || action.request !== state.request) return state
  if (action.type === 'resolve') return {
    ...state, status: action.detail.sections.length === 0 ? 'missing' : 'ready', detail: action.detail, message: null,
  }
  if (action.type === 'reject') return { ...state, status: 'error', detail: null, message: action.message }
  if (action.type === 'not_persisted') return { ...state, status: 'missing', detail: null, message: '尚未保存步骤详情' }
  return { ...state, status: 'unavailable', detail: null, message: null }
}

export function traceDuration(ms: number | null): string {
  if (ms === null) return '耗时未确定'
  if (ms < 1000) return `${ms} 毫秒`
  const seconds = Math.round(ms / 100) / 10
  if (seconds < 60) return `${seconds.toFixed(seconds % 1 === 0 ? 0 : 1)} 秒`
  const wholeSeconds = Math.round(seconds)
  const minutes = Math.floor(wholeSeconds / 60)
  const remainder = wholeSeconds % 60
  return `${minutes} 分${remainder ? ` ${remainder} 秒` : ''}`
}

export function traceActorName(actor: string | undefined, includeReaderPerspective = false): string | undefined {
  const role = actor?.trim().replace(/（按运行类型）$/u, '')
  if (!role || role === 'unknown' || role === '未记录调用者') return undefined
  const persona = personaForActor(role)
  const recordedLabel = recordedActorLabel(role) ?? role
  if (!persona) return recordedLabel
  if (includeReaderPerspective && persona === 'readers' && recordedLabel.startsWith('模拟读者 ')) {
    return `${agentPersonas.readers} · ${recordedLabel.slice('模拟读者 '.length)}`
  }
  return agentPersonas[persona]
}

function clock(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.valueOf())) return '时间未记录'
  const day = [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-')
  return `${day} ${date.toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' })}`
}

function metric(ms: number | null): string {
  return ms === null ? '未收到' : traceDuration(ms)
}

function liveModelLabel(activity: RunTraceLiveActivity): string {
  if (activity.lastEventKind === 'reasoning') return '模型正在处理'
  if (activity.lastEventKind === 'content') return '正在接收结果'
  if (activity.lastEventKind === 'tool_arguments') return '正在准备工具调用'
  if (activity.phase === 'waiting') return '等待模型响应'
  if (activity.phase === 'connected') return '已连接，等待结果'
  return '模型正在返回响应'
}

export function liveTraceLabel(activity: RunTraceLiveActivity): string {
  if (!activity.activeTool) return liveModelLabel(activity)
  const toolName = activity.activeTool.name
  return Object.hasOwn(TOOL_PRESENTATION, toolName) ? TOOL_PRESENTATION[toolName]!.label : '工具执行中'
}

function liveStep(activity: RunTraceLiveActivity): RunDiagnosticTraceStep {
  return {
    id: `live:${activity.requestId}`, segmentId: `live:${activity.runId}`, occurredAt: new Date(activity.startedAt).toISOString(),
    completedAt: null, kind: 'model', status: 'pending', label: liveModelLabel(activity), requestId: activity.requestId,
    actorLabel: activity.actor, durationMs: null, inputPreview: `第 ${activity.requestOrdinal ?? 1} 次模型请求`, errorCode: null,
  }
}

function liveToolStep(activity: RunTraceLiveActivity): RunDiagnosticTraceStep {
  const tool = activity.activeTool!
  return {
    id: `live-tool:${activity.requestId}:${tool.name}`, segmentId: `live:${activity.runId}`, occurredAt: new Date(tool.startedAt).toISOString(),
    completedAt: null, kind: ['director_decide', 'delegate_author_expert'].includes(tool.name) ? 'agent' : 'tool', status: 'pending',
    label: liveTraceLabel(activity), technicalName: tool.name, requestId: activity.requestId, actorLabel: activity.actor,
    durationMs: null, errorCode: null,
  }
}

export function matchingLiveTraceStep(steps: readonly RunDiagnosticTraceStep[], live: RunTraceLiveActivity): RunDiagnosticTraceStep | undefined {
  const tool = live.activeTool
  if (tool) return steps.findLast(step => step.kind !== 'model' && step.status === 'pending' && step.technicalName === tool.name &&
    (step.requestId === live.requestId || Date.parse(step.occurredAt) >= live.startedAt))
  return steps.findLast(step => step.kind === 'model' && step.requestId === live.requestId)
}

function traceStepsWithLive(record: RunRecordView, live: RunTraceLiveActivity | null): RunDiagnosticTraceStep[] {
  const persisted = [...(record.diagnostics?.trace ?? [])]
  if (!live) return persisted
  const current = matchingLiveTraceStep(persisted, live)
  const modelIndex = persisted.findLastIndex(step => step.kind === 'model' && step.requestId === live.requestId)
  const model = persisted[modelIndex] ?? liveStep(live)
  const activeTool = live.activeTool
  const modelWithActor = { ...model, actorLabel: model.actorLabel ?? live.actor }
  const modelStep = activeTool && model.status === 'pending'
    ? { ...modelWithActor, status: 'completed' as const, label: '模型响应', completedAt: new Date(activeTool.startedAt).toISOString(),
      durationMs: Math.max(0, activeTool.startedAt - Date.parse(model.occurredAt)), outputPreview: model.outputPreview ?? '已发起工具调用' }
    : modelWithActor
  if (modelIndex < 0) persisted.push(modelStep)
  else persisted[modelIndex] = modelStep
  if (activeTool && !current) persisted.push(liveToolStep(live))
  return persisted.map(step => step.id === current?.id && !step.actorLabel ? { ...step, actorLabel: live.actor } : step)
}

function compactTask(value: string): string {
  const compact = value.replace(/\s+/gu, ' ').trim()
  return compact.length > 36 ? `${compact.slice(0, 36)}…` : compact
}

function selectionKey(runId: string, stepId: string): string {
  return JSON.stringify([runId, stepId])
}

function displayStatus(record: RunRecordView, step: RunDiagnosticTraceStep): 'pending' | 'settled' {
  return step.status === 'pending' && (record.status === 'running' || record.status === 'queued') ? 'pending' : 'settled'
}

export function isNearTraceTail(metrics: Pick<HTMLElement, 'scrollHeight' | 'scrollTop' | 'clientHeight'>, threshold = 48): boolean {
  return metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight <= threshold
}

export function SectionContent({ detail, sectionId }: { detail: RunTraceDetail | null; sectionId: 'input' | 'output' | 'schema' }) {
  const section = detail?.sections.find(item => item.id === sectionId)
  if (!section) return <p className="run-trace-missing">这一步没有留下{sectionId === 'input' ? '详细输入' : sectionId === 'output' ? '详细结果' : '当时的工具格式'}。</p>
  return <div className="run-trace-payload">
    {sectionId === 'input' && detail?.inputBreakdown && <section aria-label="请求输入构成" className="run-trace-overview-summary">
      <strong>输入构成 · 共 {detail.inputBreakdown.totalCharacters.toLocaleString('zh-CN')} 字符</strong>
      <dl>{detail.inputBreakdown.parts.map(part => <div key={part.key}><dt>{part.label}</dt><dd>{part.characters.toLocaleString('zh-CN')} 字符</dd></div>)}</dl>
      <p>{detail.inputBreakdown.basis}</p>
    </section>}
    <div className="run-trace-payload-heading"><strong>{section.label}</strong><span>{section.totalCharacters.toLocaleString('zh-CN')} 字符{section.truncated ? ' · 已截断展示' : ''}</span></div>
    {section.format === 'json' ? <pre><code>{section.text}</code></pre> : <Suspense fallback={<pre><code>{section.text}</code></pre>}><MarkdownContent content={section.text} className="run-trace-markdown" /></Suspense>}
    {section.truncated && <p className="run-trace-notice">这是持久化详情的安全截断版本；界面不会自动请求未展示部分。</p>}
  </div>
}

export interface RunTraceProps {
  records: readonly RunRecordView[]
  activeRunId?: string | null | undefined
  liveActivity?: RunTraceLiveActivity | null | undefined
  loadDetail?: ((runId: string, stepId: string) => Promise<RunTraceDetail>) | undefined
  analyzeFailure?: ((runId: string, stepId: string) => Promise<DesktopFailureAnalysisResult>) | undefined
  openFailureSettings?: (() => void) | undefined
  verifyModel?: ((target: ModelConnectionTarget) => void) | undefined
  continueFromConversation?: (() => void) | undefined
  openSavedReply?: ((id: string) => void) | undefined
  recoveryRunId?: string | undefined
  scope?: { stepIds: readonly string[]; includeLive: boolean } | {
    stepIdsByRun: ReadonlyMap<string, readonly string[]>
    liveRunId: string | null
  }
  /** Test/SSR clock override; the interactive view refreshes once a second when omitted. */
  now?: number
}

function FailureAnalysis({ analyze, openSettings }: { analyze: () => Promise<DesktopFailureAnalysisResult>; openSettings?: (() => void) | undefined }) {
  const [pending, setPending] = useState(false)
  const [result, setResult] = useState<DesktopFailureAnalysisResult | null>(null)
  const [error, setError] = useState<string | null>(null)

  async function analyzeOnce() {
    if (pending) return
    setPending(true)
    setError(null)
    try {
      setResult(await analyze())
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '分析暂未完成，请稍后重试。')
    } finally {
      setPending(false)
    }
  }

  return <section className="run-trace-analysis" aria-label="报错分析">
    <header>
      <strong>报错分析</strong>
      <button type="button" onClick={() => void analyzeOnce()} disabled={pending}>
        {pending ? '正在分析…' : result ? '重新分析' : '分析这次报错'}
      </button>
    </header>
    {!result && !error && <p role={pending ? 'status' : undefined}>{pending ? '正在等待所选模型返回结果。' : '只发送这一步附近的脱敏状态。'}</p>}
    {result && <dl aria-live="polite">
      <div><dt>卡在哪一步</dt><dd>{result.problem}</dd></div>
      <div><dt>记录能确认什么</dt><dd>{result.finding}</dd></div>
      <div><dt>接下来怎么做</dt><dd>{result.nextStep}</dd></div>
    </dl>}
    {error && <div className="run-trace-analysis-error" role="alert">
      <p>{error}</p>
      {openSettings && <button type="button" onClick={openSettings}>选择分析模型</button>}
    </div>}
  </section>
}

export function RunTrace({ records, activeRunId = null, liveActivity = null, loadDetail, analyzeFailure, openFailureSettings,
  verifyModel, continueFromConversation, openSavedReply, recoveryRunId, scope, now }: RunTraceProps) {
  const panelId = useId()
  const [currentTime, setCurrentTime] = useState(() => now ?? Date.now())
  const [query, setQuery] = useState('')
  const [visibleRows, setVisibleRows] = useState(INITIAL_ROWS)
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const [activeTab, setActiveTab] = useState<InspectorTab>('overview')
  const [detailState, dispatchDetail] = useReducer(reduceDetailLoadState, INITIAL_DETAIL_LOAD_STATE)
  const detailRequest = useRef(0)
  const selectedStatus = useRef<{ key: string; status: 'pending' | 'settled'; outputPreview?: string | undefined } | null>(null)
  const selectedIdentity = useRef<{ key: string; runId: string; requestId: string | undefined; kind: RunDiagnosticTraceStep['kind']; technicalName: string | undefined } | null>(null)
  const ledgerRef = useRef<HTMLElement | null>(null)
  const followingTail = useRef(true)
  const positionedScope = useRef<string | null>(null)
  const previousLatestKey = useRef<string | null>(null)
  const pendingScrollRestore = useRef<{ scrollHeight: number; scrollTop: number } | null>(null)
  const [showJumpLatest, setShowJumpLatest] = useState(false)

  useEffect(() => {
    if (now !== undefined) { setCurrentTime(now); return }
    if (activeRunId === null) return
    const timer = setInterval(() => setCurrentTime(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [activeRunId, now])

  const timeline = useMemo(() => records.flatMap(record => {
    const live = activeRunId === record.id && liveActivity?.runId === record.id ? liveActivity : null
    const steps = traceStepsWithLive(record, live)
    const segmentLabels = new Map(record.diagnostics?.segments.map(segment => [segment.id, segment.label]) ?? [])
    const latestPendingId = (live ? matchingLiveTraceStep(steps, live) : steps.findLast(step => step.status === 'pending'))?.id
    const scopedIds = scope ? new Set('stepIdsByRun' in scope ? scope.stepIdsByRun.get(record.id) : scope.stepIds) : null
    const includeLive = scope && ('stepIdsByRun' in scope ? scope.liveRunId === record.id : scope.includeLive)
    return steps.filter(step => !scopedIds || scopedIds.has(step.id) || (includeLive && step.segmentId === `live:${record.id}`))
      .map(step => ({ record, live, step, latestPendingId, segmentLabel: segmentLabels.get(step.segmentId) ?? '执行段未记录', key: selectionKey(record.id, step.id) }))
  }).map((entry, order) => ({ ...entry, order }))
    .sort((left, right) => Date.parse(left.step.occurredAt) - Date.parse(right.step.occurredAt) || left.order - right.order),
  [records, activeRunId, liveActivity, scope])

  const filteredTimeline = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase('zh-CN')
    if (!needle) return timeline
    return timeline.filter(({ record, step, segmentLabel }) => [record.displayInstruction, segmentLabel, step.label, step.actorLabel, traceActorName(step.actorLabel, true), step.technicalName, step.inputPreview, step.outputPreview, step.errorCode, step.requestId]
      .some(value => value?.toLocaleLowerCase('zh-CN').includes(needle)))
  }, [timeline, query])

  useEffect(() => setVisibleRows(INITIAL_ROWS), [query])

  const shownTimeline = filteredTimeline.slice(Math.max(0, filteredTimeline.length - visibleRows))
  const hiddenRows = Math.max(0, filteredTimeline.length - shownTimeline.length)
  const selectedEntry = timeline.find(entry => entry.key === selectedKey) ?? null
  const selectionIsShown = shownTimeline.some(entry => entry.key === selectedKey)
  const latestShownKey = shownTimeline.at(-1)?.key ?? null
  const ledgerScope = records[0]?.id ?? ''

  useEffect(() => {
    const ledger = ledgerRef.current
    if (!ledger) return
    const restore = pendingScrollRestore.current
    if (restore) {
      pendingScrollRestore.current = null
      ledger.scrollTop = restore.scrollTop + ledger.scrollHeight - restore.scrollHeight
      followingTail.current = isNearTraceTail(ledger)
      setShowJumpLatest(!followingTail.current)
      previousLatestKey.current = latestShownKey
      return
    }
    if (positionedScope.current !== ledgerScope) {
      positionedScope.current = ledgerScope
      ledger.scrollTop = ledger.scrollHeight
      followingTail.current = true
      setShowJumpLatest(false)
    } else if (previousLatestKey.current !== latestShownKey) {
      if (followingTail.current) ledger.scrollTop = ledger.scrollHeight
      else setShowJumpLatest(true)
    }
    previousLatestKey.current = latestShownKey
  }, [ledgerScope, latestShownKey, shownTimeline.length])

  const requestDetail = useCallback((runId: string, stepId: string, key: string) => {
    const request = ++detailRequest.current
    dispatchDetail({ type: 'start', key, request })
    if (stepId.startsWith('live:') || stepId.startsWith('live-tool:')) {
      dispatchDetail({ type: 'not_persisted', key, request })
      return
    }
    if (!loadDetail) { dispatchDetail({ type: 'unavailable', key, request }); return }
    void loadDetail(runId, stepId).then(
      detail => dispatchDetail({ type: 'resolve', key, request, detail }),
      () => dispatchDetail({ type: 'reject', key, request, message: '可以重试读取。左侧的步骤摘要仍能查看。' }),
    )
  }, [loadDetail])

  const selectEntry = useCallback((entry: typeof timeline[number]) => {
    setSelectedKey(entry.key)
    setActiveTab('overview')
    selectedStatus.current = { key: entry.key, status: displayStatus(entry.record, entry.step), outputPreview: entry.step.outputPreview }
    selectedIdentity.current = { key: entry.key, runId: entry.record.id, requestId: entry.step.requestId, kind: entry.step.kind, technicalName: entry.step.technicalName }
    requestDetail(entry.record.id, entry.step.id, entry.key)
  }, [requestDetail])

  useEffect(() => {
    const identity = selectedIdentity.current
    if (selectedEntry || !selectedKey || identity?.key !== selectedKey || !identity.requestId) return
    const replacement = timeline.find(entry => entry.record.id === identity.runId
      && !entry.step.id.startsWith('live:') && !entry.step.id.startsWith('live-tool:')
      && entry.step.kind === identity.kind && entry.step.requestId === identity.requestId
      && entry.step.technicalName === identity.technicalName)
    if (!replacement) return
    selectedIdentity.current = { ...identity, key: replacement.key }
    selectedStatus.current = { key: replacement.key, status: displayStatus(replacement.record, replacement.step) }
    setSelectedKey(replacement.key)
    requestDetail(replacement.record.id, replacement.step.id, replacement.key)
  }, [requestDetail, selectedEntry, selectedKey, timeline])

  useEffect(() => {
    if (!selectedEntry) return
    const next = displayStatus(selectedEntry.record, selectedEntry.step)
    const previous = selectedStatus.current
    const searchProgressChanged = ['search_fact_sources', 'search_research_sources'].includes(selectedEntry.step.technicalName ?? '') && previous?.outputPreview !== selectedEntry.step.outputPreview
    if (previous?.key === selectedEntry.key && previous.status === 'pending' && (next === 'settled' || searchProgressChanged)) requestDetail(selectedEntry.record.id, selectedEntry.step.id, selectedEntry.key)
    selectedStatus.current = { key: selectedEntry.key, status: next, outputPreview: selectedEntry.step.outputPreview }
  }, [requestDetail, selectedEntry])

  function moveSelection(event: KeyboardEvent<HTMLButtonElement>, currentIndex: number) {
    let nextIndex: number | null = null
    if (event.key === 'ArrowDown') nextIndex = Math.min(shownTimeline.length - 1, currentIndex + 1)
    if (event.key === 'ArrowUp') nextIndex = Math.max(0, currentIndex - 1)
    if (event.key === 'Home') nextIndex = 0
    if (event.key === 'End') nextIndex = shownTimeline.length - 1
    if (nextIndex === null || nextIndex === currentIndex) return
    event.preventDefault()
    const next = shownTimeline[nextIndex]
    if (!next) return
    selectEntry(next)
    requestAnimationFrame(() => [...document.querySelectorAll<HTMLButtonElement>('[data-trace-key]')].find(element => element.dataset.traceKey === next.key)?.focus())
  }

  function trackLedgerScroll() {
    const ledger = ledgerRef.current
    if (!ledger) return
    const nearTail = isNearTraceTail(ledger)
    followingTail.current = nearTail
    setShowJumpLatest(!nearTail)
  }

  function loadOlderRows() {
    const ledger = ledgerRef.current
    if (ledger) pendingScrollRestore.current = { scrollHeight: ledger.scrollHeight, scrollTop: ledger.scrollTop }
    setVisibleRows(value => value + PAGE_ROWS)
  }

  function jumpToLatest() {
    const ledger = ledgerRef.current
    if (!ledger) return
    followingTail.current = true
    setShowJumpLatest(false)
    if (typeof ledger.scrollTo === 'function') ledger.scrollTo({ top: ledger.scrollHeight, behavior: 'smooth' })
    else ledger.scrollTop = ledger.scrollHeight
  }

  if (timeline.length === 0) return <p className="run-trace-empty">还没有可显示的模型、Agent 或工具执行记录。</p>

  const selectedStep = selectedEntry?.step ?? null
  const selectedRecord = selectedEntry?.record ?? null
  const selectedActor = selectedStep ? traceActorName(selectedStep.actorLabel, true) : undefined
  const selectedFailure = stepFailure(selectedStep)
  const isCurrentFailure = selectedFailure && selectedRecord?.id === recoveryRunId && selectedStep?.kind === 'model' &&
    selectedRecord?.diagnostics?.trace?.findLast(step => step.kind === 'model')?.id === selectedStep.id
  const selectedLive = selectedEntry?.live && selectedStep?.kind === 'model' && selectedStep.status === 'pending' && selectedEntry.live.requestId === selectedStep.requestId ? selectedEntry.live : null
  const selectedRunOngoing = selectedRecord?.status === 'running' || selectedRecord?.status === 'queued'
  const selectedStopped = selectedStep?.status === 'pending' && !selectedRunOngoing
  const selectedIsCurrent = Boolean(selectedEntry && selectedRunOngoing && activeRunId === selectedRecord?.id && selectedStep?.status === 'pending' && selectedStep.id === selectedEntry.latestPendingId)
  const selectedElapsed = selectedStep ? Math.max(0, currentTime - Date.parse(selectedStep.occurredAt)) : 0
  const detail = detailState.key === selectedKey ? detailState.detail : null

  return <div className="run-trace" aria-label="运行轨迹">
    <div className="run-trace-toolbar">
      <label><span className="run-trace-visually-hidden">搜索运行轨迹</span><input type="search" value={query} onChange={event => setQuery(event.target.value)} placeholder="在输入与结果摘要中搜索" /></label>
      <span>{query ? `找到 ${filteredTimeline.length} 条` : `显示最近 ${shownTimeline.length} 条，共 ${filteredTimeline.length} 条`}</span>
    </div>
    <div className="run-trace-direction"><span>较早记录在上 <b aria-hidden="true">↓</b> 最新记录在下 · 本机当地时间</span><button type="button" onClick={jumpToLatest}>到最新步骤 ↓</button></div>

    <div className="run-trace-workspace">
      <section className="run-trace-ledger" aria-label="运行步骤账本" ref={ledgerRef} onScroll={trackLedgerScroll}>
        {hiddenRows > 0 && <button type="button" className="run-trace-load-older" onClick={loadOlderRows}>加载更早 {Math.min(PAGE_ROWS, hiddenRows)} 条</button>}
        {shownTimeline.length === 0 ? <p className="run-trace-search-empty">没有匹配的输入、结果或步骤。</p> : <ol className="run-trace-list" role="listbox" aria-label="可选择的运行步骤">
          {shownTimeline.map((entry, index) => {
            const { record, live, step, latestPendingId, segmentLabel, key } = entry
            const liveModel = live !== null && step.kind === 'model' && live.requestId === step.requestId && step.status === 'pending' ? live : null
            const runOngoing = record.status === 'running' || record.status === 'queued'
            const stoppedPending = step.status === 'pending' && !runOngoing
            const isActivePending = runOngoing && activeRunId === record.id && step.status === 'pending' && step.id === latestPendingId
            const activeElapsed = Math.max(0, currentTime - Date.parse(step.occurredAt))
            const label = liveModel ? liveModelLabel(liveModel) : step.label
            const activeDuration = `${step.kind === 'model' && liveModel?.phase !== 'receiving' ? '已等待' : '已进行'} ${Math.floor(activeElapsed / 1000)} 秒`
            const stoppedDetail = stoppedPending ? `运行已结束，未记录${step.kind === 'model' ? '模型响应' : step.kind === 'tool' ? '工具完成' : 'Agent 调度完成'}结果。` : ''
            const stoppedElapsed = record.completedAt ? traceDuration(Math.max(0, Date.parse(record.completedAt) - Date.parse(step.occurredAt))) : '结束耗时未记录'
            const actor = traceActorName(step.actorLabel, true)
            const isSelected = key === selectedKey
            const failure = stepFailure(step)
            return <li className={`run-trace-step run-trace-${step.kind} run-trace-${stoppedPending ? 'stopped' : step.status}${isActivePending ? ' run-trace-current' : ''}${isSelected ? ' run-trace-selected' : ''}`}
              key={key} role="presentation" data-run-id={record.id} data-step-id={step.id}>
              <button type="button" className="run-trace-select" role="option" aria-selected={isSelected} tabIndex={isSelected || (!selectionIsShown && index === 0) ? 0 : -1}
                aria-current={isActivePending ? 'step' : undefined} data-trace-key={key} onClick={() => selectEntry(entry)} onKeyDown={event => moveSelection(event, index)}>
                <time dateTime={step.occurredAt}>{clock(step.occurredAt)}{key === timeline.at(-1)?.key && <small className="run-trace-latest">最新记录</small>}</time><span className="run-trace-marker" aria-hidden="true" />
                <span className="run-trace-content">
                  <span className="run-trace-context" title={record.displayInstruction}>任务：{compactTask(record.displayInstruction)} · {segmentLabel}</span>
                  <span className="run-trace-summary"><strong>{actor ? `${actor} · ` : ''}{label}</strong><span className="run-trace-status">{stoppedPending ? '已停止等待' : STATUS[step.status]}</span>
                    {isActivePending && <span className="run-trace-current-label">当前活动</span>}<span>{stoppedPending ? stoppedElapsed : isActivePending ? activeDuration : traceDuration(step.durationMs)}</span></span>
                  {stoppedDetail && <span className="run-trace-live-detail">{stoppedDetail}</span>}
                  {step.inputPreview && <span className="run-trace-preview"><b>输入</b>{step.inputPreview}</span>}{step.outputPreview && !failure && <span className="run-trace-preview"><b>输出</b>{step.outputPreview}</span>}
                  {step.stream?.firstContentMs != null && <span className="run-trace-stream">开始返回内容 {metric(step.stream.firstContentMs)}</span>}
                  {failure && <FailureSummary failure={failure} target={step.connectionTarget} resolvedAt={step.kind === 'model' ? record.successfulRetry?.occurredAt : undefined}
                    compact={step.kind === 'model' && Boolean(step.connectionTarget)} />}
                </span>
              </button>
            </li>
          })}
        </ol>}
        {showJumpLatest && <button type="button" className="run-trace-jump-latest" onClick={jumpToLatest}>回到最新步骤 <span aria-hidden="true">↓</span></button>}
      </section>

      <aside className="run-trace-inspector" aria-label="步骤详情">
        <header><span>步骤详情</span><h3>{selectedStep ? `${selectedActor ? `${selectedActor} · ` : ''}${selectedLive ? liveModelLabel(selectedLive) : selectedStep.label}` : '选择一个步骤查看请求与结果'}</h3>
          {selectedEntry && <p>{selectedEntry.segmentLabel} · {clock(selectedStep!.occurredAt)}</p>}</header>
        <div className="run-trace-tabs" role="tablist" aria-label="详情分类">
          {TABS.map(tab => <button type="button" role="tab" key={tab.id} aria-selected={activeTab === tab.id} aria-controls={panelId} disabled={!selectedEntry} onClick={() => setActiveTab(tab.id)}>{tab.label}</button>)}
        </div>
        <div id={panelId} className="run-trace-panel" role="tabpanel">
          {!selectedEntry && <div className="run-trace-inspector-empty"><span aria-hidden="true">↳</span><p>选择一次模型请求、工具调用或 Agent 调度。详情只在选择后读取，不会批量加载历史载荷。</p></div>}
          {selectedEntry && activeTab === 'overview' && <div className="run-trace-overview">
            {selectedStep!.inputPreview && <div className="run-trace-overview-summary"><span>输入摘要</span><p>{selectedStep!.inputPreview}</p></div>}
            {selectedFailure ? <FailureSummary failure={selectedFailure} target={selectedStep!.connectionTarget}
              resolvedAt={selectedStep!.kind === 'model' ? selectedRecord!.successfulRetry?.occurredAt : undefined}
              actionable={selectedStep!.kind !== 'model' || Boolean(isCurrentFailure)} /> : selectedStep!.outputPreview &&
              <div className="run-trace-overview-summary"><span>结果摘要</span><p>{selectedStep!.outputPreview}</p></div>}
            {selectedStep!.searchServiceResults?.map(result => <p key={result}>{result}</p>)}
            {selectedFailure && selectedStep!.kind === 'model' && selectedRecord!.successfulRetry?.messageId && openSavedReply &&
              <button type="button" className="run-trace-detail-button" onClick={() => openSavedReply(selectedRecord!.successfulRetry!.messageId!)}>查看成功回复</button>}
            {isCurrentFailure && !selectedRecord!.successfulRetry &&
              <div className="run-trace-recovery-actions">
                {verifyModel && selectedStep!.connectionTarget && <button type="button" onClick={() => verifyModel(selectedStep!.connectionTarget!)}>验证这个模型</button>}
                {continueFromConversation && <button type="button" onClick={continueFromConversation}>回到对话重试</button>}
              </div>}
            {selectedFailure && !selectedRecord!.successfulRetry && analyzeFailure && <FailureAnalysis key={selectedKey}
              analyze={() => analyzeFailure(selectedRecord!.id, selectedStep!.id)} openSettings={openFailureSettings} />}
            <dl className="run-trace-meta">
              <div><dt>状态</dt><dd>{selectedStopped ? '已停止等待' : STATUS[selectedStep!.status]}{selectedIsCurrent ? ' · 当前活动' : ''}</dd></div><div><dt>类型</dt><dd>{selectedStep!.kind === 'model' ? '模型请求' : selectedStep!.kind === 'tool' ? '工具调用' : 'Agent 调度'}</dd></div>
              <div><dt>耗时</dt><dd>{selectedStopped ? '运行结束前未完成' : selectedIsCurrent ? `${Math.floor(selectedElapsed / 1000)} 秒，仍在进行` : traceDuration(selectedStep!.durationMs)}</dd></div>
            </dl>
            {detailState.key === selectedKey && detailState.status === 'loading' && <p className="run-trace-notice" role="status">正在读取本机记录…</p>}
            {detailState.key === selectedKey && detailState.status === 'error' && <div className="run-trace-load-error" role="alert"><strong>没能打开这一步的详细记录</strong><p>{detailState.message}</p><button type="button" onClick={() => requestDetail(selectedRecord!.id, selectedStep!.id, selectedKey!)}>重试</button></div>}
            {detailState.key === selectedKey && detailState.status === 'unavailable' && <p className="run-trace-notice">当前页面无法打开详细记录。你仍可查看步骤摘要和耗时。</p>}
            {detailState.key === selectedKey && detailState.status === 'missing' && <div className="run-trace-missing-history"><strong>{detailState.message ?? '这一步没有留下详细记录'}</strong><p>{detailState.message ? '可以等这一步完成后再查看。' : '你仍可在左侧查看这一步的摘要。'}</p></div>}
            <details className="run-trace-technical" key={selectedKey}>
              <summary>技术详情</summary>
              <dl className="run-trace-identifiers">
                {selectedFailure && <div><dt>错误代码</dt><dd>{selectedStep!.errorCode ?? '未记录'}</dd></div>}
                {selectedStep!.technicalName && <div><dt>技术名称</dt><dd>{selectedStep!.technicalName}</dd></div>}
                {(selectedStep!.httpStatus ?? selectedStep!.providerHttpStatus) !== undefined && <div><dt>HTTP 状态</dt><dd>{selectedStep!.httpStatus ?? selectedStep!.providerHttpStatus}</dd></div>}
                <div><dt>模型服务</dt><dd>{selectedStep!.connectionTarget?.provider ?? detail?.provider ?? '未记录'}</dd></div><div><dt>模型</dt><dd>{selectedStep!.connectionTarget?.model ?? detail?.model ?? '未记录'}</dd></div>
                <div><dt>本地请求编号</dt><dd>{detail?.requestId ?? selectedStep!.requestId ?? '未记录'}</dd></div>
                {selectedStep!.providerRequestId && <div><dt>服务方请求编号</dt><dd>{selectedStep!.providerRequestId}</dd></div>}
                <div><dt>调用编号</dt><dd>{detail?.callId ?? '未记录'}</dd></div>
              </dl>
              {detail && detail.notes.length > 0 && <ul className="run-trace-notes">{detail.notes.map((note, index) => <li key={`${String(index)}:${note}`}>{note}</li>)}</ul>}
            </details>
          </div>}
          {selectedEntry && (activeTab === 'input' || activeTab === 'output' || activeTab === 'schema') && <>{detailState.key === selectedKey && detailState.status === 'loading'
            ? <p className="run-trace-notice" role="status">正在读取{TABS.find(tab => tab.id === activeTab)?.label}…</p>
            : detailState.key === selectedKey && detailState.status === 'error'
              ? <div className="run-trace-load-error" role="alert"><strong>没能打开这一步的详细记录</strong><p>{detailState.message}</p><button type="button" onClick={() => requestDetail(selectedRecord!.id, selectedStep!.id, selectedKey!)}>重试</button></div>
              : detailState.key === selectedKey && detailState.status === 'unavailable' ? <p className="run-trace-notice">当前页面无法打开详细记录。你仍可查看步骤摘要和耗时。</p> : <SectionContent detail={detail} sectionId={activeTab} />}</>}
          {selectedEntry && activeTab === 'timing' && <div className="run-trace-timing"><dl className="run-trace-meta">
            <div><dt>开始</dt><dd>{new Date(selectedStep!.occurredAt).toLocaleString('zh-CN', { hour12: false })}</dd></div><div><dt>完成</dt><dd>{selectedStep!.completedAt ? new Date(selectedStep!.completedAt).toLocaleString('zh-CN', { hour12: false }) : selectedStopped ? '运行已结束，步骤未完成' : '仍在进行'}</dd></div>
            <div><dt>总耗时</dt><dd>{selectedIsCurrent ? `${traceDuration(selectedElapsed)}（进行中）` : traceDuration(selectedStep!.durationMs)}</dd></div><div><dt>HTTP 状态</dt><dd>{selectedStep!.providerHttpStatus ?? '未报告'}</dd></div></dl>
            {selectedStep!.stream && <dl className="run-trace-waterfall"><div><dt>连接（响应头）</dt><dd>{metric(selectedStep!.stream.headersMs)}</dd></div>
              {selectedStep!.stream.reasoningEvents !== undefined && <><div><dt>首次推理活动</dt><dd>{metric(selectedStep!.stream.firstReasoningMs ?? null)}</dd></div><div><dt>最后推理活动</dt><dd>{metric(selectedStep!.stream.lastReasoningMs ?? null)}</dd></div><div><dt>推理活动</dt><dd>{selectedStep!.stream.reasoningEvents} 次</dd></div></>}
              <div><dt>首个有效内容</dt><dd>{metric(selectedStep!.stream.firstContentMs)}</dd></div><div><dt>最后有效内容</dt><dd>{metric(selectedStep!.stream.lastContentMs)}</dd></div><div><dt>有效内容事件</dt><dd>{selectedStep!.stream.contentEvents} 次</dd></div></dl>}
            {selectedLive?.receivedEvents != null && <dl className="run-trace-waterfall"><div><dt>响应事件</dt><dd>{selectedLive.receivedEvents} 次</dd></div></dl>}
            {selectedStep!.transport && <div className="run-trace-transport"><strong>等待停止</strong><p>{selectedStep!.transport.phase === 'first_response' ? '首次有效响应超时' : '流式内容停滞'} · 本地时限 {traceDuration(selectedStep!.transport.timeoutMs)}</p></div>}
            {!selectedStep!.stream && !selectedStep!.transport && selectedLive?.receivedEvents == null && <p className="run-trace-missing">该步骤没有更细的流式时序。</p>}
          </div>}
        </div>
      </aside>
    </div>

  </div>
}
