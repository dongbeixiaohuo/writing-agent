import clsx from 'clsx'
import { draftKey, readDraft, saveDraft, removeProjectDrafts } from './draft-storage.ts'
import { useConversationCreation } from './conversation-creation.js'
import { useNextPrompt } from './useNextPrompt.ts'
import { forgetMessage, messageDraftKey, messageRejectedBeforeSend, notifyMessageDelivered, readPendingMessage, reserveMessage, subscribeToMessageDelivery, type PendingMessage } from './message-submission.js'
import { FailureAnalysisSettings } from './FailureAnalysisSettings.tsx'
import { DesktopUpdateEntry, DesktopUpdates, useDesktopUpdates } from './DesktopUpdates.tsx'
import { RunRecords } from './RunRecords.tsx'
import './RunRecords.css'
import './RunTrace.css'
import { ConversationWorking } from './ConversationWorking.tsx'
import { conversationWithPreview } from './conversation-stream.ts'
import './RunDiagnostics.css'
import {
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import type {
  BriefSummary,
  BridgeHandshake,
  BridgeSnapshot,
  ClientBridge,
  PublicationChoiceView,
  RecoverableRunSummary,
  ResearchLedgerView,
  RunRecordView,
  TimelineItem,
} from '../../../client-bridge/src/protocol.ts'
import type {
  DesktopHostConfiguration,
  DesktopWorkspaceBackupResultView,
  DesktopWorkspaceRestorePreviewView,
  DesktopWorkspaceRestoreResultView,
} from '../../../client-bridge/src/desktop-bridge.ts'
import { BrandMark } from '../brand/BrandMark.tsx'
import {
  WRITING_AGENT_BRAND,
  type WritingAgentBrand,
} from '../brand/config.ts'
import {
  panelInstanceKey,
  type WritingUiRegistry,
} from '../extensions/contracts.ts'
import {
  applyThemeMode,
  createThemeStyle,
  THEME_MODE_OPTIONS,
  WRITING_AGENT_LAYOUT,
  WRITING_AGENT_THEME,
  type WritingAgentLayoutConfig,
  type WritingAgentThemeConfig,
} from '../theme/config.ts'
import appFrameCss from '../upstream/layout/AppFrame.module.css'
import { computeColumns } from '../upstream/layout/columns.ts'
import { Button } from '../upstream/primitives/Button.tsx'
import inputCss from '../upstream/conversation/InputBar.module.css'
import sidebarCss from '../upstream/sidebar/SidebarRoot.module.css'
import {
  ArrowUpIcon,
  CheckIcon,
  CloseIcon,
  ConversationIcon,
  EditIcon,
  FolderIcon,
  MonitorIcon,
  MoonIcon,
  PanelIcon,
  PlusIcon,
  ReadersIcon,
  SearchIcon,
  SettingsIcon,
  StopIcon,
  SunIcon,
  TrashIcon,
  ToolIcon,
} from './Icons.tsx'
import css from './WritingAgentShell.module.css'
import { ABOUT_DATA_DESCRIPTION, ABOUT_PRODUCT_DESCRIPTION, aboutVersionView } from './about.ts'
import { conversationFollowTarget, isNearConversationBottom } from './conversation-follow.ts'
import { ConversationNavigator } from './ConversationNavigator.tsx'
import { checkpointCopy, composerRecoveryMode, isConversationTurnRetry, isDirectionRetry, recoveryContinueAction, resolveVisibleSessionRecoveries, stageRoleCopy, runRecordsTabLabel } from './interaction.ts'
import { AgentAvatar } from './AgentAvatar.tsx'
import { agentPersonas, personaForActor } from './agent-personas.ts'
import { MarkdownContent } from './MarkdownContent.tsx'
import { removeDuplicateDirectionOptions } from '../../../writing-core/src/direction-options.ts'
import { runProgressSummary, runDisplayStatus, runSavedStageLabel } from './run-records.ts'
import { publicationGateNotice, factVerificationNotice } from './publication-gate.ts'
import { ConversationExportCard } from './ConversationExportCard.tsx'
import { workspaceBackupErrorMessage } from './document-action-messages.ts'
import { ConversationRevisionCard } from './ConversationRevisionCard.tsx'
import { conversationDateLabel, projectNavigationTarget } from './project-navigation.ts'
import { ProviderSettings } from './ProviderSettings.tsx'
import { SearchSettings } from './SearchSettings.tsx'
import { StyleLibraryDialog, supportsStyleLibrary } from './StyleLibraryDialog.tsx'
import { StylePicker } from './StylePicker.tsx'
import { ReaderPicker, useReaderLibrary } from './ReaderLibrary.tsx'
import { initialRoleGroup, readerRoleGroup, RolePromptsDialog } from './RolePromptsDialog.tsx'
import type { StyleProfile } from '../../../writing-core/src/style-profile.js'
import type { StyleSelectionInput } from '../../../writing-core/src/style-package.js'
import { needsResearchTranslation, RESEARCH_DISPLAY_SOURCE_MAX, type ResearchDisplayTranslation } from '../../../writing-core/src/research-display-language.js'
import {
  commandErrorMessage,
  dataActionErrorMessage,
  normalizeBriefUpdate,
  setupErrorMessage,
  styleReferenceFromFile,
  type BriefUpdateForm,
} from './onboarding.ts'

export interface WritingAgentShellProps {
  bridge: ClientBridge
  extensions: WritingUiRegistry
  brand?: WritingAgentBrand
  themeConfig?: WritingAgentThemeConfig
  layout?: WritingAgentLayoutConfig
  hostConfiguration?: DesktopHostConfiguration
}

type SettingsSection = 'general' | 'models' | 'search' | 'data' | 'about'

function useFrameWidth(ref: RefObject<HTMLElement>): number {
  const [width, setWidth] = useState(() => typeof window === 'undefined' ? 1280 : window.innerWidth)

  useEffect(() => {
    const element = ref.current
    if (element === null) return
    const observer = new ResizeObserver(entries => {
      const next = entries[0]?.contentRect.width
      if (next !== undefined) setWidth(next)
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [ref])

  return width
}

const DIALOG_FOCUSABLE = [
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[href]',
  '[tabindex]:not([tabindex="-1"])',
].join(',')

const GANZHI_STEMS = '甲乙丙丁戊己庚辛壬癸'
const GANZHI_BRANCHES = '子丑寅卯辰巳午未申酉戌亥'
const WEEKDAY_LABELS = '日一二三四五六'

function heroDateLine(today = new Date()): string {
  const year = today.getFullYear()
  const ganzhi = `${GANZHI_STEMS[(year - 4) % 10]}${GANZHI_BRANCHES[(year - 4) % 12]}`
  return `${ganzhi}年 · ${today.getMonth() + 1}月${today.getDate()}日 · 周${WEEKDAY_LABELS[today.getDay()]}`
}

function formatBytes(value: number): string {
  if (value < 1024) return `${value.toLocaleString('zh-CN')} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
  if (value < 1024 * 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`
  return `${(value / 1024 / 1024 / 1024).toFixed(1)} GB`
}

function useModalDialog(onClose: () => void): RefObject<HTMLElement> {
  const dialogRef = useRef<HTMLElement>(null)
  const onCloseRef = useRef(onClose)

  useEffect(() => {
    onCloseRef.current = onClose
  }, [onClose])

  useEffect(() => {
    const dialog = dialogRef.current
    if (dialog === null) return
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const focusable = (): HTMLElement[] => Array.from(dialog.querySelectorAll<HTMLElement>(DIALOG_FOCUSABLE))
      .filter(element => !element.hasAttribute('hidden') && element.getAttribute('aria-hidden') !== 'true')
    const initialFocus = dialog.querySelector<HTMLElement>('[data-initial-focus]') ?? focusable()[0]
    initialFocus?.focus()

    const handleKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onCloseRef.current()
        return
      }
      if (event.key !== 'Tab') return
      const elements = focusable()
      if (elements.length === 0) {
        event.preventDefault()
        return
      }
      const first = elements[0]
      const last = elements[elements.length - 1]
      const active = document.activeElement
      if (!dialog.contains(active)) {
        event.preventDefault()
        first?.focus()
      } else if (event.shiftKey && active === first) {
        event.preventDefault()
        last?.focus()
      } else if (!event.shiftKey && active === last) {
        event.preventDefault()
        first?.focus()
      }
    }

    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('keydown', handleKeyDown)
      previousFocus?.focus()
    }
  }, [])

  return dialogRef
}

function PublicationChoices({ candidates }: { candidates: readonly PublicationChoiceView[] }) {
  return <ol className={css.publicationChoices} aria-label="标题候选">{candidates.map((candidate, index) =>
    <li key={index}><strong>{candidate.title}</strong>
      <details><summary>查看标题说明与分发文案</summary><p>{candidate.rationale}</p>{candidate.distributionCopy && <p>分发文案：{candidate.distributionCopy}</p>}</details>
    </li>)}</ol>
}

function ResearchSourceAddress({ url }: { url: string }) {
  const [response, setResponse] = useState('')
  return <div className={css.researchAddress}><span>{url}</span>
    <button type="button" className={css.textActionNeutral} onClick={async () => {
      try { await navigator.clipboard.writeText(url); setResponse('已复制') }
      catch { setResponse('可选中上方网址复制') }
    }}>复制网址</button>{response && <small role="status">{response}</small>}
  </div>
}

export function ResearchLedger({ ledger, translate, autoTranslate = false }: {
  ledger: ResearchLedgerView; translate?: ClientBridge['translateResearchLedger']; autoTranslate?: boolean
}) {
  const [translations, setTranslations] = useState<Record<string, ResearchDisplayTranslation | 'pending' | 'failed'>>({})

  const [batch, setBatch] = useState<'idle' | 'pending' | 'done' | 'failed'>('idle')
  const [batchError, setBatchError] = useState('')
  const [excerptErrors, setExcerptErrors] = useState<Record<string, string>>({})
  const translationError = (reason: unknown) => reason instanceof Error && reason.message.startsWith('资料')
    ? reason.message : '没能生成译文，仍可查看外文原文。'
  const needsPublicTranslation = ledger.sources.some(source => source.claims.some(claim => claim.isPublicSearchExcerpt &&
    ((!source.titleZh && needsResearchTranslation(source.title)) || (!claim.quoteZh && needsResearchTranslation(claim.quote)))))
  const translatePublicSources = useCallback(async () => {
    if (!translate) return
    setBatch('pending')
    try {
      const result = await translate({ versionId: ledger.versionId })
      setTranslations(previous => ({ ...previous, ...result }))
      setBatch('done')
    } catch (reason) {
      setBatchError(translationError(reason))
      setBatch('failed')
    }
  }, [ledger.versionId, translate])

  useEffect(() => {
    if (autoTranslate && needsPublicTranslation) void translatePublicSources()
  }, [autoTranslate, needsPublicTranslation, translatePublicSources])

  function translateExcerpt(id: string) {
    if (!translate) return
    setTranslations(previous => ({ ...previous, [id]: 'pending' }))
    void translate({ versionId: ledger.versionId, evidenceId: id }).then(value => {
      setTranslations(previous => ({ ...previous, [id]: value[id] ?? 'failed' }))
    }).catch(reason => {
      setTranslations(previous => ({ ...previous, [id]: 'failed' }))
      setExcerptErrors(previous => ({ ...previous, [id]: translationError(reason) }))
    })
  }

  return <div className={css.researchLedger}>
    {ledger.sources.length > 0 && <ul aria-label="本次调研来源">{ledger.sources.map(source => {
      const englishTitle = needsResearchTranslation(source.title)
      const titleZh = source.titleZh ?? source.claims.map(claim => translations[claim.id])
        .find((value): value is ResearchDisplayTranslation => Boolean(value && typeof value === 'object' && value.titleZh))?.titleZh
      const missingTitleId = !titleZh && englishTitle ? source.claims[0]?.id : undefined
      const preview = source.claims.map(claim => claim.point).find(point => point && !needsResearchTranslation(point))
      const shortPreview = preview && (preview.length > 42 ? preview.slice(0, 42) + '…' : preview)
      return <li key={source.url ?? JSON.stringify([source.title, source.publisher])}>
        <details>
          <summary>{titleZh || (englishTitle ? shortPreview || '外文资料' : source.title)}{source.publisher && <span> · {source.publisher}</span>}</summary>
          {source.claims.map((claim, index) => {
            const translation = translations[claim.id]
            const englishQuote = needsResearchTranslation(claim.quote)
            const quoteZh = claim.quoteZh ?? (typeof translation === 'object' ? translation.quoteZh : undefined)
            const needsTranslation = missingTitleId === claim.id || englishQuote && !quoteZh
            const englishPoint = needsResearchTranslation(claim.point)
            const englishBoundary = needsResearchTranslation(claim.boundary)
            const originalTitle = englishTitle && index === 0
            return <div className={css.researchClaim} key={claim.id}>
              {claim.point && !englishPoint && <p>{claim.point}</p>}
              {quoteZh ? <><p className={css.researchBoundary}>{!claim.quoteZh && claim.quote.length > RESEARCH_DISPLAY_SOURCE_MAX ? '部分摘录译文' : '摘录译文'}</p><blockquote>{quoteZh}</blockquote></>
                : claim.quote && !englishQuote && claim.quote !== claim.point && <blockquote>{claim.quote}</blockquote>}
              {claim.boundary && !englishBoundary && <p className={css.researchBoundary}>使用范围 · {claim.boundary}</p>}
              {needsTranslation && !(batch === 'pending' && claim.isPublicSearchExcerpt) && (translate ? <button type="button" className={css.textActionNeutral} disabled={translation === 'pending'}
                onClick={() => translateExcerpt(claim.id)}>{translation === 'pending' ? '正在翻译…' : translation === 'failed' ? '翻译失败，重试' : '补译这条资料'}</button>
                : <p className={css.researchBoundary}>这条资料暂无译文</p>)}
              {translation === 'failed' && <p className={css.researchBoundary}>{excerptErrors[claim.id] ?? '没能生成译文，仍可查看外文原文。'}</p>}
              {(originalTitle || englishQuote || englishPoint || englishBoundary) && <details>
                <summary>查看外文原文</summary>
                {originalTitle && <p>{source.title}</p>}
                {englishQuote && <blockquote>{claim.quote}</blockquote>}
                {englishPoint && claim.point && !claim.quote.startsWith(claim.point) && <p>{claim.point}</p>}
                {englishBoundary && <p className={css.researchBoundary}>使用范围 · {claim.boundary}</p>}
              </details>}
            </div>
          })}
          {source.url && <ResearchSourceAddress url={source.url} />}
        </details>
      </li>
    })}</ul>}
    {batch === 'pending' && <p className={css.researchBoundary} role="status">正在翻译资料…</p>}
    {batch === 'failed' && <><p className={css.researchBoundary} role="status">{batchError}</p><button type="button" className={css.textActionNeutral}
      onClick={() => void translatePublicSources()}>重试翻译资料</button></>}
    {ledger.notes && <div className={css.researchNotes}><strong>资料缺口与使用限制</strong><p>{ledger.notes}</p></div>}
    {ledger.searches && ledger.searches.length > 0 && <details className={css.researchResults}>
      <summary>查看搜索结果 · {ledger.searches.length} 个搜索词 · {ledger.searches.reduce((n, s) => n + s.results.length, 0)} 条候选</summary>
      {ledger.searches.map(search => <details key={search.query}>
        <summary>{search.query}<span> · {search.status === 'reused' ? '复用已有结果 · ' : ''}{search.reason ?? (search.status === 'skipped' ? '未发出搜索' : search.status === 'failed' ? '未取得结果' : search.results.length + ' 条')}</span></summary>
        {search.serviceResults?.map(result => <p key={result}>{result}</p>)}
        <ol>{search.results.map((row, index) => <li key={index}>
          <strong>{row.title}</strong>{row.excerpt && <p>{row.excerpt}</p>}<ResearchSourceAddress url={row.url} />
        </li>)}</ol>
      </details>)}
    </details>}
  </div>
}

function Timeline({ items, brand, titleDecision, footer, translateResearch, diagnostic = false }: { items: readonly TimelineItem[]; brand: WritingAgentBrand;
  titleDecision?: { versionId: string; controls: ReactNode } | undefined; footer?: ReactNode; translateResearch?: ClientBridge['translateResearchLedger']; diagnostic?: boolean }) {
  const latestResearch = items.findLast(item => item.kind === 'message' && item.researchLedger !== undefined)
  if (items.length === 0 && footer === undefined) return <p className={css.emptyTimeline}>此会话还没有内容。</p>
  return (
    <div className={css.timeline} aria-live="polite" data-conversation-timeline>
      {items.filter(item => diagnostic || (item.kind === 'message' ? item.audience !== 'diagnostic' : item.audience === 'conversation')).map(item => {
        if (item.kind === 'tool') return (
          <div className={css.toolRow} key={item.id}>
            <span className={clsx(css.toolState, item.state === 'pending' && css.toolPending, item.state === 'failure' && css.toolFailure)}>
              {item.state === 'success' ? <CheckIcon /> : <ToolIcon />}
            </span>
            <strong>{item.label}</strong>
            <span>· {item.detail}</span>
          </div>
        )
        const genericAssistant = !diagnostic && !item.streaming && !item.actorLabel &&
          brand.assistantName === WRITING_AGENT_BRAND.assistantName ? 'assistant' : undefined
        const persona = personaForActor(item.stage) ?? personaForActor(item.actorLabel) ?? genericAssistant
        const author = item.role === 'user' ? '你' : persona ? agentPersonas[persona] : item.actorLabel ?? brand.assistantName
        const body = item.role === 'assistant' && !item.streaming && !diagnostic
          ? removeDuplicateDirectionOptions(item.body)
          : item.body
        const batch = item.publicationBatch
        return (
          <article
            className={clsx(css.message, item.role === 'user' ? css.userMessage : css.assistantMessage)}
            data-conversation-message={item.role}
            data-message-id={item.id}
            aria-label={item.streaming ? '正在生成的回复' : undefined}
            aria-busy={item.streaming ? true : undefined}
            key={item.id}
          >
            {item.role === 'assistant' && (persona || item.actorLabel) && (
              <header className={css.expertHeading} data-expert-stage={item.stage} data-actor-label={item.stage ? undefined : item.actorLabel}>
                {persona ? <AgentAvatar persona={persona} /> : <span className={css.expertBadge} aria-hidden="true">{author.slice(0, 1)}</span>}
                <div><strong>{author}</strong>{item.stage && <span>{stageRoleCopy(item.stage).action}</span>}</div>
              </header>
            )}
            <MarkdownContent content={body.replace(/^按刚才确认的方向继续：(#+\s)/u, '按刚才确认的方向继续：\n\n$1')} className={css.messageBody} />
            {batch && (batch.candidates.every(candidate => item.body.includes(candidate.title))
              ? <details><summary>查看已保存的标题与说明</summary><PublicationChoices candidates={batch.candidates} /></details>
              : <PublicationChoices candidates={batch.candidates} />)}
            {item.researchLedger && <ResearchLedger key={item.researchLedger.versionId} ledger={item.researchLedger} translate={translateResearch} autoTranslate={item === latestResearch} />}
            {item.checkpointQuestion && <p className={css.messageBody}><strong>{item.checkpointQuestion}</strong></p>}
            <div className={css.messageMeta}>{item.streaming ? `${item.streaming === 'saving' ? '正在保存' : '正在生成'} · 尚未保存` : `${author} · ${item.createdAt}`}
              {!item.streaming && item.role === 'assistant' && item.activeDurationMs != null && ` · 处理用时 ${Math.round(item.activeDurationMs / 1000)} 秒`}
            </div>
            {batch && titleDecision?.versionId === batch.versionId && titleDecision.controls}
          </article>
        )
      })}
      {footer}
    </div>
  )
}

function WorkflowProgress({ run }: { run: RunRecordView }) {
  return <section className={css.workflowProgress} aria-label="写作工作流进度">
    <div className={css.workflowProgressHeader}>
      <div><span className={css.runStatus} data-run-status={run.status}>{runDisplayStatus(run)}</span><strong>{runProgressSummary(run)}</strong></div>
      {run.totalStages > 0 && <span>{runSavedStageLabel(run)}</span>}
    </div>
    {run.stages.length > 0 && <ol className={css.workflowStages}>
      {run.stages.map(stage => {
        const persona = personaForActor(stage.id)
        return <li key={stage.id} data-stage-status={stage.status}>
          <span className={css.workflowStageIcon}>{stage.status === 'completed' ? <CheckIcon /> : <ToolIcon />}</span>
          <div><strong>{stage.label}</strong>{persona && <small>{agentPersonas[persona]}</small>}
            {stage.activeDurationMs != null && <small>处理用时 {Math.round(stage.activeDurationMs / 1000)} 秒</small>}
          </div>
        </li>
      })}
    </ol>}
  </section>
}

export function CheckpointDecisionCard({
  bridge,
  recovery,
  saved,
  run,
  onInspect,
  onVerifyConnection,
  onContinued,
  runActive,
  inlineTitle = false,
  canApproveCheckpoint,
  skipCheckpoint,
}: {
  bridge: ClientBridge
  recovery: RecoverableRunSummary
  saved?: { body: boolean; brief: boolean }
  run: RunRecordView | undefined
  onInspect: () => void
  onVerifyConnection?: (() => void) | undefined
  onContinued: () => void
  runActive: boolean
  inlineTitle?: boolean
  canApproveCheckpoint: boolean
  skipCheckpoint?: RecoverableRunSummary | undefined
}) {
  const effectiveSkip = canApproveCheckpoint ? skipCheckpoint : undefined
  const copy = checkpointCopy(recovery, run, saved, { coexistingCheckpoint: effectiveSkip })
  const modelInterrupted = recovery.interruption?.source === 'model'
  const preferVerify = modelInterrupted && !!onVerifyConnection && (recovery.interruption?.emptyReplies ?? 0) >= 3
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const isCheckpoint = recovery.stopReason === 'CO_CREATION_CHECKPOINT' || !!recovery.checkpointApproval
  const needsInput = recovery.stopReason === 'WRITING_INPUT_REQUIRED'
  const directionRetry = isDirectionRetry(recovery.stopReason)
  const conversationRetry = directionRetry || isConversationTurnRetry(recovery.stopReason)
  const isTitleDiscussion = recovery.inputRequest?.kind === 'publication_selection'
  const searchRecovery = recovery.inputRequest?.kind === 'search_recovery' ? recovery.inputRequest.searchRecovery : undefined

  const decideSearch = async (action: 'retry' | 'extend' | 'continue'): Promise<void> => {
    if (busy || !searchRecovery) return
    try {
      setBusy(true); setError(null)
      await bridge.resumeRun(recovery.runId, 'resume', { factSearchDecision: { requestId: searchRecovery.requestId, action } })
      onContinued()
    } catch (reason) { setError(commandErrorMessage(reason, '搜索决定未能保存，请重试。')) }
    finally { setBusy(false) }
  }

  const resume = async (): Promise<void> => {
    if (busy) return
    try {
      setBusy(true)
      setError(null)
      const action = recoveryContinueAction(recovery)
      if (recovery.checkpointApproval) await bridge.resumeRun(recovery.runId, 'resume', { checkpointApproval: recovery.checkpointApproval })
      else if (action.kind === 'message') await bridge.sendMessage(action.text)
      else await bridge.resumeRun(recovery.runId, action.decision)
      onContinued()
    } catch (reason) {
      setError(commandErrorMessage(reason, '继续运行失败，请重试。'))
    } finally {
      setBusy(false)
    }
  }

  const skipAndContinue = async (): Promise<void> => {
    if (busy || !effectiveSkip) return
    try {
      setBusy(true)
      setError(null)
      const action = recoveryContinueAction(effectiveSkip)
      if (effectiveSkip.checkpointApproval) await bridge.resumeRun(effectiveSkip.runId, 'resume', { checkpointApproval: effectiveSkip.checkpointApproval })
      else if (action.kind === 'message') await bridge.sendMessage(action.text)
      else await bridge.resumeRun(effectiveSkip.runId, action.decision)
      onContinued()
    } catch (reason) {
      setError(commandErrorMessage(reason, '跳过并继续失败，请重试。'))
    } finally {
      setBusy(false)
    }
  }

  const stop = async (): Promise<void> => {
    if (busy) return
    try {
      setBusy(true)
      setError(null)
      await bridge.cancelRun(recovery.runId)
    } catch (reason) {
      setError(commandErrorMessage(reason, '结束本轮失败，请重试。'))
    } finally {
      setBusy(false)
    }
  }

  // Normal confirmation is asked once, at the end of the saved timeline result.
  // Keep cancellation available without creating a second conversation card.
  if (isCheckpoint && !isTitleDiscussion) return <div className={css.checkpointActions} data-conversation-recovery="true"
    aria-label={recovery.checkpointStage === 'research' ? '研究资料确认操作' : '共创确认操作'}>
    <p className={css.checkpointGuide}><AgentAvatar persona={copy.persona} /><span>{copy.description}</span></p>
    <button className={css.textActionNeutral} type="button" disabled={busy || runActive} onClick={() => void stop()}>结束本轮</button>
    {canApproveCheckpoint && <button className={css.primaryAction} type="button" disabled={busy || runActive} onClick={() => void resume()}>
      {busy ? '正在继续…' : copy.primaryAction}
    </button>}
    {error !== null && <p className={css.checkpointError} role="alert">{error}</p>}
  </div>

  return <section className={css.checkpointCard} data-conversation-recovery="true"
    aria-label={searchRecovery ? '搜索恢复决定' : isTitleDiscussion ? '待选标题' : needsInput ? '待补充信息' : isCheckpoint ? '共创决策' : '写作暂停'}>
    {!inlineTitle && <div className={css.checkpointHeader}>
      <AgentAvatar persona={copy.persona} />
      <div><span>{agentPersonas[copy.persona]} · {copy.eyebrow}</span><h2>{copy.title}</h2></div>
    </div>}
    <p className={css.checkpointDescription}>{copy.description}</p>
    {modelInterrupted && <p className={css.settingHint}>{preferVerify ? '建议先验证模型连接。' : ''}重试会再请求一次模型，服务商可能另行计费。</p>}
    {searchRecovery && <p>正在查找：{searchRecovery.query}</p>}
    {needsInput && !!recovery.inputRequest?.questions.length && <ol>{recovery.inputRequest.questions.map((question, index) => <li key={index}>{question}</li>)}</ol>}
    {!inlineTitle && isTitleDiscussion && !!recovery.inputRequest?.candidates?.length && <PublicationChoices candidates={recovery.inputRequest.candidates} />}
    {(isCheckpoint || needsInput) && <p className={css.checkpointReplyHint}>
      {isTitleDiscussion ? '你想用哪一个？在下方主对话中告诉我，例如“就用第二个吧”；也可以继续提意见。确认标题后继续核查，正文不重写。'
        : needsInput ? '在下方主对话中回答或补充即可；有疑问也可以直接问我。'
          : '在下方主对话中告诉我是否继续，或直接提出修改意见。'}
    </p>}
    {error !== null && <p className={css.checkpointError} role="alert">{error}</p>}
    <div className={css.checkpointActions}>
      {!conversationRetry && <button className={css.textActionNeutral} type="button" disabled={busy || runActive} onClick={() => void stop()}>结束本轮</button>}
      <div>
        {(modelInterrupted || recovery.modelFailure) && onVerifyConnection
          ? <button className={preferVerify ? css.primaryAction : css.secondaryAction} type="button" disabled={busy} onClick={onVerifyConnection}>验证模型连接</button>
          : !conversationRetry && (!modelInterrupted || saved?.body) && <button className={css.secondaryAction} type="button" disabled={busy} onClick={onInspect}>打开稿件与过程</button>}
        {searchRecovery && <><button className={css.secondaryAction} type="button" disabled={busy || runActive} onClick={() => void decideSearch('continue')}>不再搜索，继续核查</button>
          <button className={css.primaryAction} type="button" disabled={busy || runActive} onClick={() => void decideSearch(searchRecovery.kind === 'limit' ? 'extend' : 'retry')}>{searchRecovery.kind === 'limit' ? '追加3次搜索' : '重试本次搜索'}</button></>}
        {!searchRecovery && !isCheckpoint && !needsInput && !isTitleDiscussion && effectiveSkip && <button className={css.secondaryAction} type="button" disabled={busy || runActive} onClick={() => void skipAndContinue()}>
          跳过本次修改，按原稿继续
        </button>}
        {!searchRecovery && !isCheckpoint && !needsInput && !isTitleDiscussion && <button className={preferVerify ? css.secondaryAction : css.primaryAction} type="button" disabled={busy || runActive} onClick={() => void resume()}>
          {busy ? '正在继续…' : copy.primaryAction}
        </button>}
      </div>
    </div>
  </section>
}

function PublicationGateNoticeCard({
  snapshot,
  onInspect,
}: {
  snapshot: BridgeSnapshot
  onInspect: () => void
}) {
  if (snapshot.previewDocument.status === 'empty') return null
  const hasQuestion = snapshot.recoverableRuns.some(run => run.sessionId === snapshot.selectedSessionId && run.status === 'waiting_user' && (run.stopReason === 'WRITING_INPUT_REQUIRED' || run.stopReason === 'CO_CREATION_CHECKPOINT'))
  const notice = publicationGateNotice(snapshot.factCheckWorkspace, snapshot.connection === 'running' ? 'agent_handling' : hasQuestion ? 'author_question' : 'idle')
  if (notice === null) return null
  return <section
    className={clsx(css.publicationGateNotice, notice.tone === 'danger' ? css.publicationGateDanger : css.publicationGateWarning)}
    data-gate-status={snapshot.factCheckWorkspace.status}
    role="alert"
  >
    <div className={css.publicationGateHeader}>
      <div><span>{notice.eyebrow}</span><h2>{notice.title}</h2></div>
      <button type="button" onClick={onInspect}>查看并处理</button>
    </div>
    <p>{notice.description}</p>
    {notice.items.length > 0 && <ul className={css.publicationGateItems}>
      {notice.items.map(item => <li key={item.id}>
        <strong>{item.summary}</strong>
        <span>建议：{item.action}</span>
      </li>)}
    </ul>}
  </section>
}

interface ComposerSubmission {
  restoreFocus: boolean
  pendingDraft: string
}

function Composer({ bridge, startConversation, hero = false, newConversation = false, initialDraft = '', focusRequest = 0, contextChips, onSubmitted, onHandoffConsumed, onConfigureModel, onOpenStyleLibrary, styleInsertion, onStyleInserted, styleLibraryOpen, hostConfiguration, readerLibrary, onOpenReaderLibrary, settingsOpen }: {
  bridge: ClientBridge
  startConversation: ClientBridge['startConversation']
  hero?: boolean
  settingsOpen?: boolean
  newConversation?: boolean
  initialDraft?: string
  focusRequest?: number
  contextChips?: readonly string[]
  onSubmitted?: (submission: ComposerSubmission) => void
  onHandoffConsumed?: () => void
  onConfigureModel?: () => void
  onOpenStyleLibrary?: () => void
  onStyleInserted?: () => void
  styleInsertion?: StyleProfile
  styleLibraryOpen?: boolean
  readerLibrary: ReturnType<typeof useReaderLibrary>
  onOpenReaderLibrary: () => void
  hostConfiguration?: DesktopHostConfiguration | undefined
}) {
  const snapshot = useSyncExternalStore(bridge.subscribe, bridge.getSnapshot, bridge.getSnapshot)
  const editorRef = useRef<HTMLDivElement>(null)
  const draftOwner = { workspaceId: snapshot.workspaceId, projectId: snapshot.selectedProjectId, sessionId: snapshot.selectedSessionId }
  const createsConversation = newConversation || !snapshot.selectedProjectId
  const storageKey = createsConversation
    ? draftKey('new', snapshot.workspaceId)
    : messageDraftKey(draftOwner)
  const ownerRef = useRef({ key: storageKey, owner: draftOwner })
  const [draftStatus, setDraftStatus] = useState<string | null>(null)
  const draftRef = useRef(initialDraft)
  const submittingRef = useRef(false)
  // The editable DOM owns the text and IME composition. React only needs the
  // two button/placeholder flags, not a rerender for every character.
  const [draftEmpty, setDraftEmpty] = useState(initialDraft.length === 0)
  const [draftSendable, setDraftSendable] = useState(initialDraft.trim().length > 0)
  const [composing, setComposing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [pendingMessage, setPendingMessage] = useState<PendingMessage | null>(null)
  const [checkingMessage, setCheckingMessage] = useState(false)
  const [styleSelection, setStyleSelection] = useState<StyleSelectionInput | undefined>(undefined)
  const [styleBusy, setStyleBusy] = useState(false)
  const running = !newConversation && snapshot.activeRunId !== null
  const recoveryMode = composerRecoveryMode(snapshot.recoverableRuns, snapshot.selectedSessionId)
  const waitingForRecovery = !newConversation && recoveryMode === 'decision'
  const modelConfigured = snapshot.settings.credentialReference !== null
  const writable = snapshot.connection !== 'offline' && modelConfigured && (newConversation || !waitingForRecovery)
  const online = snapshot.connection !== 'offline'
  const trackMessage = snapshot.mode === 'application' && !createsConversation && !!bridge.findMessageReceipt
  const suggestion = useNextPrompt(hostConfiguration, createsConversation || hero ? undefined : snapshot.nextPromptTurnId,
    draftEmpty && writable && !composing && !running && !submitting && !checkingMessage && !pendingMessage && !error && !settingsOpen)

  function showDraft(text: string, notice: string | null) {
    draftRef.current = text
    if (editorRef.current) editorRef.current.textContent = text
    setDraftEmpty(text.length === 0)
    setDraftSendable(text.trim().length > 0)
    setDraftStatus(notice)
  }

  useLayoutEffect(() => {
    const restored = readDraft(storageKey, initialDraft)
    const text = typeof restored.value === 'string' ? restored.value : initialDraft
    ownerRef.current = { key: storageKey, owner: draftOwner }
    showDraft(text, restored.error ?? (text ? '草稿已保存' : null))
    setPendingMessage(null)
    setError(null)
  }, [storageKey])

  useLayoutEffect(() => {
    if (focusRequest > 0 && document.activeElement === document.body) editorRef.current?.focus({ preventScroll: true })
    onHandoffConsumed?.()
  }, [focusRequest])

  useLayoutEffect(() => subscribeToMessageDelivery((pending, draftError) => {
    if (messageDraftKey(pending.owner) !== storageKey) return
    updateSentDraft(storageKey, pending.record.text, draftError)
    setPendingMessage(current => current?.record.operationId === pending.record.operationId ? null : current)
    setError(null)
  }), [storageKey])

  function updateSentDraft(key: string, text: string, saveError: string | null) {
    if (ownerRef.current.key !== key || !editorRef.current?.isConnected) return
    if (draftRef.current === text) showDraft('', saveError)
    else setDraftStatus(saveError ?? (draftRef.current ? '草稿已保存' : null))
  }

  function clearSentDraft(key: string, text: string): string | null {
    // A reply can arrive after this editor unmounts and its draft is reopened.
    const saved = readDraft(key, '')
    return saved.value === text ? saveDraft(key, '') : saved.error
  }

  function readMessageReceipt({ owner, record }: PendingMessage) {
    if (!bridge.findMessageReceipt) throw Error('MESSAGE_RECEIPT_UNAVAILABLE')
    return bridge.findMessageReceipt(record.text.trim(), owner, record.operationId)
  }

  async function completeMessage(pending: PendingMessage) {
    let draftError = clearSentDraft(messageDraftKey(pending.owner), pending.record.text)
    try {
      if (!draftError) await forgetMessage(pending)
    } catch {
      draftError = '消息已发送，发送记录清理失败。'
    }
    notifyMessageDelivered(pending, draftError)
  }

  useEffect(() => {
    if (!trackMessage) return
    let active = true
    const owner = ownerRef.current.owner
    void (async () => {
      const pending = await readPendingMessage(owner) ??
        (owner.sessionId ? await readPendingMessage({ ...owner, sessionId: '' }) : null)
      if (!active || submittingRef.current || !pending) return
      const sameDraft = messageDraftKey(pending.owner) === storageKey
      if (!online) {
        if (sameDraft) setPendingMessage(pending)
        return
      }
      if (sameDraft) setPendingMessage(pending)
      if (await readMessageReceipt(pending)) {
        if (!active) return
        await completeMessage(pending)
        return
      }
      if (!active || submittingRef.current || !sameDraft) return
      const saved = readDraft<string | null>(storageKey, null)
      if (saved.value === null && draftRef.current === '') {
        showDraft(pending.record.text, saveDraft(storageKey, pending.record.text) ?? '草稿已恢复')
      }
    })().catch(() => {
      if (active && !submittingRef.current) setError('暂时无法核对消息发送结果。')
    })
    return () => { active = false }
  }, [bridge, storageKey, trackMessage, online])

  async function checkPendingMessage() {
    if (!pendingMessage || submittingRef.current) return
    const key = ownerRef.current.key
    submittingRef.current = true
    setCheckingMessage(true)
    setError(null)
    try {
      if (await readMessageReceipt(pendingMessage)) await completeMessage(pendingMessage)
      else if (ownerRef.current.key === key) setDraftStatus('未找到发送记录，可按原消息重试。')
    } catch {
      if (ownerRef.current.key === key) setError('暂时无法核对消息发送结果，请稍后再试。')
    } finally {
      submittingRef.current = false
      setCheckingMessage(false)
    }
  }

  async function sendExistingMessage(text: string, owner: PendingMessage['owner'], retry: PendingMessage | null) {
    const body = text.trim()
    if (body.length > 20_000) throw Error('MESSAGE_TOO_LONG')
    const { pending, replay } = retry ? { pending: retry, replay: true } :
      await reserveMessage(owner, text).catch(() => { throw Error('MESSAGE_RECEIPT_UNAVAILABLE') })
    if (pending.record.text !== text) {
      if (ownerRef.current.key === messageDraftKey(owner)) setPendingMessage(pending)
      throw Error('MESSAGE_SEND_NEEDS_CHECK')
    }
    if (ownerRef.current.key === messageDraftKey(owner)) setPendingMessage(pending)
    try {
      if (!replay || !await readMessageReceipt(pending)) {
        await bridge.sendMessage(body, { owner: pending.owner, operationId: pending.record.operationId })
      }
    } catch (reason) {
      const persisted = await readMessageReceipt(pending).catch(() => undefined)
      if (!persisted) {
        if (persisted === null && messageRejectedBeforeSend(reason)) {
          await forgetMessage(pending)
          setPendingMessage(current => current?.record.operationId === pending.record.operationId ? null : current)
        }
        throw reason
      }
    }
    await completeMessage(pending)
  }

  const submit = async (retry: PendingMessage | null = null): Promise<void> => {
    const submittedDraft = retry?.record.text ?? draftRef.current
    if (submittedDraft.trim().length === 0 || running || submittingRef.current || styleBusy || readerLibrary.pending || !writable) return
    const submittedOwner = ownerRef.current
    const editor = editorRef.current
    const editorWasFocused = document.activeElement === editor
    try {
      setError(null)
      submittingRef.current = true
      setSubmitting(true)
      if (createsConversation) {
        await startConversation(submittedDraft, {
          ...(styleSelection === undefined ? {} : { styleSelection }),
          ...(bridge.readerLibrary ? { readerGroupId: readerLibrary.selectedId } : {}),
        })
        updateSentDraft(submittedOwner.key, submittedDraft, clearSentDraft(submittedOwner.key, submittedDraft))
      } else if (trackMessage) await sendExistingMessage(submittedDraft, submittedOwner.owner, retry)
      else {
        await bridge.sendMessage(submittedDraft, { owner: submittedOwner.owner })
        updateSentDraft(submittedOwner.key, submittedDraft, clearSentDraft(submittedOwner.key, submittedDraft))
      }
      if (ownerRef.current.key !== submittedOwner.key || !editorRef.current?.isConnected) return
      const activeElement = document.activeElement
      const restoreFocus = editorWasFocused && (
        activeElement === editor || activeElement === document.body || activeElement === null || !activeElement.isConnected
      )
      // Text stays in its origin draft; only focus crosses the hero handoff.
      onSubmitted?.({ restoreFocus, pendingDraft: '' })
      requestAnimationFrame(() => {
        const currentEditor = editorRef.current
        const currentActive = document.activeElement
        if (restoreFocus && currentEditor !== null && (
          currentActive === currentEditor || currentActive === document.body || currentActive === null || !currentActive.isConnected
        )) currentEditor.focus()
      })
    } catch (reason) {
      if (ownerRef.current.key === submittedOwner.key && editorRef.current?.isConnected) {
        if (reason instanceof Error && reason.message === 'MESSAGE_RECEIPT_UNAVAILABLE') {
          setError('本机无法保存发送记录。请检查本机存储后重试。')
        } else if (reason instanceof Error && reason.message === 'MESSAGE_SEND_NEEDS_CHECK') {
          setError('请先核对上次发送结果。当前草稿已保留。')
        } else setError(commandErrorMessage(reason, '暂未确认写作消息是否发送，请稍后重试。'))
      }
    } finally {
      submittingRef.current = false
      setSubmitting(false)
    }
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.defaultPrevented || composing || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
    if (suggestion.text && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
      if (event.key === 'Escape') { suggestion.dismiss(); return }
      if (event.key === 'Tab' && !draftRef.current && !event.currentTarget.textContent &&
          bridge.getSnapshot().nextPromptTurnId === snapshot.nextPromptTurnId) {
        event.preventDefault()
        const text = suggestion.text
        suggestion.dismiss()
        showDraft(text, saveDraft(ownerRef.current.key, text) ?? '草稿已保存')
        const editor = event.currentTarget
        editor.ownerDocument.getSelection()?.collapse(editor, editor.childNodes.length)
        return
      }
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      void submit()
    }
  }

  const stop = async (): Promise<void> => {
    if (snapshot.activeRunId === null) return
    try {
      setError(null)
      await bridge.cancelRun(snapshot.activeRunId)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '停止运行失败')
    }
  }

  return (
    <div className={clsx(inputCss.root, hero && inputCss.hero, hero && css.heroComposer)}>
      <div className={clsx(inputCss.card, css.composerCard)}>
        {contextChips !== undefined && contextChips.length > 0 && (
          <div className={css.composerChips}>
            {contextChips.map((chip, index) => (
              <span className={css.composerChip} key={chip}>{index === 0 && <span className={css.composerChipDot} aria-hidden="true" />}{chip}</span>
            ))}
          </div>
        )}
        <div className={inputCss.scroll}>
          <div className={clsx(inputCss.grow, suggestion.text && css.promptLayer)}>
            <div
              ref={editorRef}
              className={clsx(inputCss.input, css.composerInput)}
              contentEditable={writable}
              role="textbox"
              aria-label="写作指令"
              data-hero-input={hero ? '' : undefined}
              aria-describedby={suggestion.text ? 'next-prompt-hint' : undefined}
              aria-multiline="true"
              data-composer-composing={composing ? '' : undefined}
              suppressContentEditableWarning
              onCompositionStart={() => setComposing(true)}
              onCompositionEnd={() => setComposing(false)}
              onInput={event => {
                suggestion.dismiss()
                const nextDraft = event.currentTarget.textContent ?? ''
                draftRef.current = nextDraft
                setDraftStatus(saveDraft(ownerRef.current.key, nextDraft) ?? '草稿已保存')
                setDraftEmpty(nextDraft.length === 0)
                setDraftSendable(nextDraft.trim().length > 0)
              }}
              onKeyDown={onKeyDown}
            />
            {suggestion.text ? <div id="next-prompt-hint" className={css.promptHint}>
              <span>{suggestion.text}</span>
              <span className={css.promptShortcut}><kbd>Tab</kbd> 填入</span>
            </div> : draftEmpty && <div className={inputCss.placeholder}>
              {!modelConfigured
                  ? '先为三档选择模型，再开始写作'
                  : !newConversation && waitingForRecovery
                    ? snapshot.recoverableRuns.some(run => run.sessionId === snapshot.selectedSessionId && run.interruption?.source === 'model')
                      ? '请用上方按钮继续，无需重新输入。'
                      : '写作暂时暂停，请先选择上方的恢复操作'
                  : newConversation || snapshot.brief?.confirmationStatus !== 'confirmed'
                    ? '说说你的想法，或直接粘贴材料，我们一起把文章想清楚…'
                  : recoveryMode === 'answer'
                    ? '在这里回答问题、确认方向或提出修改意见…'
                  : '描述想写的内容，或说明要处理的材料…'}
            </div>}
          </div>
        </div>
        <div className={inputCss.row}>
          <div className={clsx(inputCss.tools, css.composerTools)}>
            <span className={css.composerContext}>{newConversation || snapshot.brief?.confirmationStatus !== 'confirmed' ? '从一句想法开始，边聊边完善' : '可随时补充材料、调整方向或提出修改'}</span>
            {onOpenStyleLibrary && supportsStyleLibrary(hostConfiguration) && <StylePicker host={hostConfiguration} projectId={newConversation ? '' : snapshot.selectedProjectId} disabled={running || submitting || waitingForRecovery} onChange={setStyleSelection} onBusyChange={setStyleBusy} onManage={onOpenStyleLibrary} refreshKey={`${styleLibraryOpen}:${newConversation ? '' : JSON.stringify(snapshot.projectStyle)}`} requested={styleInsertion} onRequestedApplied={onStyleInserted} />}
            {bridge.readerLibrary && <ReaderPicker library={readerLibrary} disabled={running || submitting || waitingForRecovery} onManage={onOpenReaderLibrary} />}
          </div>
          <div className={inputCss.trailing}>
            {!modelConfigured && <button className={css.secondaryAction} type="button" onClick={onConfigureModel}>设置分组模型</button>}
            <button
              className={inputCss.primary}
              type="button"
              aria-label={running ? '停止生成' : submitting ? '正在启动写作' : '发送'}
              disabled={!running && (submitting || checkingMessage || styleBusy || readerLibrary.pending || !draftSendable || !writable)}
              onClick={() => running ? void stop() : void submit()}
            >
              {running ? <StopIcon /> : <ArrowUpIcon />}
            </button>
          </div>
        </div>
      </div>
      {draftStatus && <p role={draftStatus.includes('失败') ? 'alert' : 'status'}>{draftStatus}</p>}
      {pendingMessage && !submitting && (
        <div className={css.statusLine}>
          <details>
            <summary>上次发送结果待确认</summary>
            <p>{pendingMessage.record.text}</p>
          </details>
          <button type="button" className={css.secondaryAction} disabled={!online || checkingMessage} onClick={() => void checkPendingMessage()}>
            {checkingMessage ? '正在核对…' : '核对发送结果'}
          </button>
          <button type="button" className={css.secondaryAction} disabled={!writable || running || checkingMessage || styleBusy || readerLibrary.pending} onClick={() => void submit(pendingMessage)}>
            按原消息重试
          </button>
        </div>
      )}
      {(!hero || submitting || error !== null) && (
        <div
          className={css.statusLine}
          role={error === null ? 'status' : 'alert'}
          aria-live="polite"
        >
          {error ?? (submitting ? '正在启动写作…' : snapshot.composerHint)}
        </div>
      )}
    </div>
  )
}

const GENRE_LABELS: Readonly<Record<BriefSummary['genre'], string>> = {
  argument_commentary: '观点评论',
  explanatory_analysis: '解释分析',
  narrative_observation: '叙事观察',
  practical_experience: '实用经验',
}

function BriefEditDialog({ bridge, brief, hostConfiguration, onClose }: {
  bridge: ClientBridge
  brief: BriefSummary
  hostConfiguration?: DesktopHostConfiguration
  onClose: () => void
}) {
  const [form, setForm] = useState<BriefUpdateForm>({
    topic: brief.topic,
    genre: brief.genre,
    audience: brief.audience,
    targetCharacters: String(brief.targetCharacters),
    constraints: brief.constraints.join('\n'),
    interactionMode: brief.interactionMode,
    authorVoice: brief.authorVoice ?? '',
    styleReference: brief.styleReference ?? '',
    styleDecision: brief.styleDecision,
    directionDecision: brief.directionDecision,
    platform: brief.platform ?? '',
    publicationGoal: brief.publicationGoal,
  })
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [styleLibraryOpen, setStyleLibraryOpen] = useState(false)
  const dialogRef = useModalDialog(onClose)

  const importStyleFile = async (file: File): Promise<void> => {
    try {
      setError(null)
      const styleReference = await styleReferenceFromFile(file)
      setForm(current => ({ ...current, styleReference, styleDecision: 'user_confirmed' }))
    } catch (reason) {
      setError(setupErrorMessage(reason, '风格文件读取失败'))
    }
  }

  const save = async (): Promise<void> => {
    try {
      setSaving(true)
      setError(null)
      await bridge.updateBrief(normalizeBriefUpdate(form))
      onClose()
    } catch (reason) {
      setError(setupErrorMessage(reason, '写作简报保存失败'))
    } finally {
      setSaving(false)
    }
  }

  return <div className={css.overlay} role="presentation" onMouseDown={event => event.target === event.currentTarget && onClose()}>
    <section ref={dialogRef} className={css.setupDialog} role="dialog" aria-modal="true" aria-labelledby="brief-edit-title">
      <div className={css.setupHeader}><div><h2 id="brief-edit-title">修改写作简报</h2><p>材料保持不变；修改后的简报需要再次确认，才会进入写作。</p></div><button className={css.miniButton} type="button" aria-label="关闭修改简报" onClick={onClose}><CloseIcon /></button></div>
      {error !== null && <div className={css.editorError} role="alert">{error}</div>}
      <div className={css.formGrid}>
        <label className={clsx(css.formField, css.formWide)}><span>写作主题</span><input data-initial-focus placeholder="这篇内容要解决什么问题？" value={form.topic} onChange={event => setForm(current => ({ ...current, topic: event.target.value }))} /></label>
        <label className={css.formField}><span>文体</span><select value={form.genre} onChange={event => setForm(current => ({ ...current, genre: event.target.value as BriefUpdateForm['genre'] }))}><option value="explanatory_analysis">解释分析</option><option value="argument_commentary">观点评论</option><option value="narrative_observation">叙事观察</option><option value="practical_experience">实用经验</option></select></label>
        <label className={css.formField}><span>目标读者</span><input value={form.audience} onChange={event => setForm(current => ({ ...current, audience: event.target.value }))} /></label>
        <label className={css.formField}><span>目标字符数</span><input inputMode="numeric" value={form.targetCharacters} onChange={event => setForm(current => ({ ...current, targetCharacters: event.target.value }))} /></label>
        <label className={css.formField}><span>协作方式</span><select value={form.interactionMode} onChange={event => setForm(current => ({ ...current, interactionMode: event.target.value as BriefUpdateForm['interactionMode'] }))}><option value="autonomous">自主推进</option><option value="co_creation">逐步共创</option></select></label>
        <label className={css.formField}><span>发布平台（可选）</span><input value={form.platform} onChange={event => setForm(current => ({ ...current, platform: event.target.value }))} /></label>
        <label className={css.formField}><span>发布目标</span><select value={form.publicationGoal} onChange={event => setForm(current => ({ ...current, publicationGoal: event.target.value as BriefUpdateForm['publicationGoal'] }))}><option value="not_applicable">工作稿 / 暂不发布</option><option value="primary">主要发布渠道</option><option value="secondary">二次分发</option></select></label>
        <label className={css.formField}><span>作者声音（可选）</span><input value={form.authorVoice} onChange={event => setForm(current => ({ ...current, authorVoice: event.target.value }))} /></label>
        {supportsStyleLibrary(hostConfiguration) && <div className={css.formField}><StylePicker host={hostConfiguration} projectId={bridge.getSnapshot().selectedProjectId} disabled={saving} onChange={() => {}} onManage={() => setStyleLibraryOpen(true)} refreshKey={styleLibraryOpen} /><span className={css.settingHint}>选择后立即保存，用于后续写作。</span></div>}
        <details className={css.formField}><summary>手动风格补充（可选）</summary>
        <label className={css.formField}><span>表达偏好或旧版风格参考</span><textarea rows={3} value={form.styleReference} onChange={event => setForm(current => ({ ...current, styleReference: event.target.value }))} /></label>
        <div className={css.formField}><span>导入现有风格</span><label className={css.filePicker}><input type="file" accept=".txt,.md,.markdown,text/plain,text/markdown" onChange={event => {
          const file = event.currentTarget.files?.[0]
          if (file !== undefined) void importStyleFile(file)
          event.currentTarget.value = ''
        }} /><span>选择 TXT / MD 风格文件</span></label></div>
        <label className={css.formField}><span>风格决定</span><select value={form.styleDecision} onChange={event => setForm(current => ({ ...current, styleDecision: event.target.value as BriefUpdateForm['styleDecision'] }))}><option value="unspecified">尚未指定</option><option value="user_confirmed">使用我指定的风格</option><option value="user_delegated">授权 Agent 选择</option></select></label>
        </details>
        <label className={css.formField}><span>方向决定</span><select value={form.directionDecision} onChange={event => setForm(current => ({ ...current, directionDecision: event.target.value as BriefUpdateForm['directionDecision'] }))}><option value="tentative">继续待确认</option><option value="user_confirmed">方向已经明确</option><option value="user_delegated">授权 Agent 选择方向</option></select></label>
        <label className={clsx(css.formField, css.formWide)}><span>本篇约束（每行一条）</span><textarea rows={4} value={form.constraints} onChange={event => setForm(current => ({ ...current, constraints: event.target.value }))} /></label>
      </div>
      <div className={css.setupActions}><span className={css.settingHint}>保存后回到简报确认页。</span><div className={css.connectionActions}><button type="button" className={css.secondaryAction} onClick={onClose}>取消</button><button type="button" className={css.primaryAction} disabled={saving} onClick={() => void save()}>{saving ? '正在保存…' : '保存修改'}</button></div></div>
    </section>
    {styleLibraryOpen && hostConfiguration !== undefined && supportsStyleLibrary(hostConfiguration) && <StyleLibraryDialog host={hostConfiguration} onClose={() => setStyleLibraryOpen(false)} />}
  </div>
}

function BriefConfirmationCard({ brief, confirming, error, onConfirm, onEdit }: {
  brief: BriefSummary
  confirming: boolean
  error: string | null
  onConfirm: () => void
  onEdit: () => void
}) {
  const gaps = [
    brief.directionDecision === 'tentative' ? '写作方向将在确认后锁定' : null,
    brief.styleName === undefined && brief.styleDecision === 'unspecified' ? '尚未指定风格，主笔将以作者声音和文体为准' : null,
    brief.authorVoice === null ? '尚未提供作者声音，不会虚构作者亲历' : null,
    brief.materialCount === 0 ? '没有参考材料，系统不得声称已核验外部资料' : null,
  ].filter((value): value is string => value !== null)

  return <section className={css.briefReview} aria-label="待确认写作简报">
    <div className={css.briefReviewHeader}><div><span>写作简报 · 待确认</span><h2>{brief.topic}</h2></div><span className={css.briefMode}>{brief.interactionMode === 'autonomous' ? '自主推进' : '逐步共创'}</span></div>
    <dl className={css.briefGrid}>
      <div><dt>目标读者</dt><dd>{brief.audience}</dd></div>
      <div><dt>文体与篇幅</dt><dd>{GENRE_LABELS[brief.genre]} · 约 {brief.targetCharacters} 字符</dd></div>
      <div><dt>平台</dt><dd>{brief.platform ?? '暂未指定'}</dd></div>
      <div><dt>材料</dt><dd>{brief.materialCount} 份已授权材料</dd></div>
      <div><dt>作者声音</dt><dd>{brief.authorVoice ?? '暂未指定'}</dd></div>
      <div><dt>风格</dt><dd>{brief.styleName !== undefined ? brief.styleName ?? '不指定风格' : brief.styleReference?.match(/^个人风格卡 · (.*?) · /u)?.[1] ?? brief.styleReference?.slice(0, 80) ?? (brief.styleDecision === 'user_delegated' ? '已授权 Agent 选择' : '暂未指定')}</dd></div>
    </dl>
    {brief.constraints.length > 0 && <div className={css.briefConstraints}><strong>本篇约束</strong><span>{brief.constraints.join(' · ')}</span></div>}
    {gaps.length > 0 && <div className={css.briefGaps}><strong>确认前请留意</strong><ul>{gaps.slice(0, 2).map(gap => <li key={gap}>{gap}</li>)}</ul></div>}
    {error !== null && <div className={css.editorError} role="alert">{error}</div>}
    <div className={css.briefActions}><span>确认后 Writing Agent 才会按这份简报启动工作流。</span><div className={css.connectionActions}><button className={css.secondaryAction} type="button" disabled={confirming} onClick={onEdit}>返回修改</button><button className={css.primaryAction} type="button" disabled={confirming} onClick={onConfirm}>{confirming ? '正在确认…' : '确认简报并开始'}</button></div></div>
  </section>
}

function DeleteProjectDialog({
  project,
  hostConfiguration,
  onClose,
  onDeleted,
}: {
  project: BridgeSnapshot['projects'][number]
  hostConfiguration: DesktopHostConfiguration
  onClose: () => void
  onDeleted: (projectName: string) => void
}) {
  const [confirmation, setConfirmation] = useState('')
  const [deleting, setDeleting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const dialogRef = useModalDialog(onClose)
  const confirmed = confirmation.trim() === project.name

  const remove = async (): Promise<void> => {
    if (!confirmed || deleting) return
    try {
      setDeleting(true)
      setError(null)
      await hostConfiguration.deleteProject(project.id, confirmation)
      onDeleted(project.name)
    } catch (reason) {
      setError(dataActionErrorMessage(reason, '会话删除失败，数据仍在。'))
    } finally {
      setDeleting(false)
    }
  }

  return <div className={css.overlay} role="presentation" onMouseDown={event => event.target === event.currentTarget && !deleting && onClose()}>
    <section ref={dialogRef} className={clsx(css.setupDialog, css.deleteProjectDialog)} role="dialog" aria-modal="true" aria-labelledby="delete-project-title">
      <div className={css.setupHeader}>
        <div><h2 id="delete-project-title">删除会话“{project.name}”？</h2><p>这会永久删除此会话的材料、稿件、版本、核查与运行记录，包括旧对话记录。其他会话不受影响。</p></div>
        <button className={css.miniButton} type="button" aria-label="关闭删除会话确认" disabled={deleting} onClick={onClose}><CloseIcon /></button>
      </div>
      <div className={css.deleteProjectWarning}>此操作无法撤销。如需保留数据，请先在“设置 → 备份与排障”中备份工作区。</div>
      {error !== null && <div className={css.editorError} role="alert">{error}</div>}
      <label className={css.formField}><span>输入完整会话名称 <strong>{project.name}</strong> 以确认</span><input data-initial-focus aria-label="输入会话名称确认删除" value={confirmation} onChange={event => setConfirmation(event.target.value)} autoComplete="off" /></label>
      <div className={css.setupActions}>
        <span className={css.settingHint}>只有名称完全一致后才能删除。</span>
        <div className={css.connectionActions}><button className={css.secondaryAction} type="button" disabled={deleting} onClick={onClose}>取消</button><button className={css.dangerAction} type="button" disabled={!confirmed || deleting} onClick={() => void remove()}>{deleting ? '正在删除…' : '永久删除会话'}</button></div>
      </div>
    </section>
  </div>
}

function RenameProjectDialog({ project, bridge, onClose, onRenamed }: {
  project: BridgeSnapshot['projects'][number]
  bridge: ClientBridge
  onClose: () => void
  onRenamed: (name: string) => void
}) {
  const [name, setName] = useState(project.name)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const dialogRef = useModalDialog(onClose)
  const normalizedName = name.trim()
  const save = async (): Promise<void> => {
    if (!normalizedName || Array.from(normalizedName).length > 60 || saving) return
    try {
      setSaving(true)
      setError(null)
      if (bridge.renameProject === undefined) throw new Error('PROJECT_RENAME_UNSUPPORTED')
      await bridge.renameProject(project.id, normalizedName)
      onRenamed(normalizedName)
      onClose()
    } catch (reason) {
      setError(commandErrorMessage(reason, '会话重命名失败，请重试。'))
    } finally {
      setSaving(false)
    }
  }
  return <section ref={dialogRef} className={css.setupDialog} role="dialog" aria-modal="true" aria-labelledby="rename-project-title">
    <header className={css.setupHeader}>
      <div><h2 id="rename-project-title">重命名会话</h2><p>这个名称用于侧栏识别，稿件发布标题独立设置。</p></div>
      <button className={css.miniButton} type="button" aria-label="关闭会话重命名" onClick={onClose}><CloseIcon /></button>
    </header>
    <label className={css.formField}><span>会话名称</span><input data-initial-focus aria-label="会话名称" value={name} maxLength={60} onChange={event => setName(event.target.value)} onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) void save() }} /></label>
    {error !== null && <div className={css.setupError} role="alert">{error}</div>}
    <footer className={css.setupFooter}>
      <button className={css.secondaryAction} type="button" disabled={saving} onClick={onClose}>取消</button>
      <button className={css.primaryAction} type="button" disabled={saving || !normalizedName || normalizedName === project.name || Array.from(normalizedName).length > 60} onClick={() => void save()}>{saving ? '保存中…' : '保存名称'}</button>
    </footer>
  </section>
}

function SettingsDialog({
  bridge,
  brand,
  hostConfiguration,
  update,
  initialSection,
  connectionTarget,
  onClose,
}: {
  bridge: ClientBridge
  brand: WritingAgentBrand
  hostConfiguration?: DesktopHostConfiguration
  update: ReturnType<typeof useDesktopUpdates>
  initialSection: SettingsSection
  connectionTarget?: NonNullable<RecoverableRunSummary['interruption']>['connectionTarget']
  onClose: () => void
}) {
  const snapshot = useSyncExternalStore(bridge.subscribe, bridge.getSnapshot, bridge.getSnapshot)
  const [section, setSection] = useState<SettingsSection>(initialSection)
  const [settingsError, setSettingsError] = useState<string | null>(null)
  const [backupResult, setBackupResult] = useState<DesktopWorkspaceBackupResultView | null>(null)
  const [backupBusy, setBackupBusy] = useState(false)
  const [restorePreview, setRestorePreview] = useState<DesktopWorkspaceRestorePreviewView | null>(null)
  const [restoreResult, setRestoreResult] = useState<DesktopWorkspaceRestoreResultView | null>(null)
  const [restoreConfirmation, setRestoreConfirmation] = useState('')
  const [restoreBusy, setRestoreBusy] = useState(false)
  const [aboutHandshake, setAboutHandshake] = useState<BridgeHandshake | null>(null)
  const [aboutError, setAboutError] = useState<string | null>(null)
  const dialogRef = useModalDialog(onClose)

  useEffect(() => {
    if (section !== 'about') return
    let active = true
    setAboutError(null)
    void bridge.handshake().then(handshake => {
      if (active) setAboutHandshake(handshake)
    }).catch(() => {
      if (active) setAboutError('暂时无法读取版本信息；重新打开设置后再试。')
    })
    return () => { active = false }
  }, [bridge, section])

  const themeOptions: readonly { value: typeof THEME_MODE_OPTIONS[number]['value']; label: string; icon: ReactNode }[] = THEME_MODE_OPTIONS.map(option => ({
    ...option,
    icon: option.value === 'system'
      ? <MonitorIcon size={22} />
      : option.value === 'paper'
        ? <EditIcon size={22} />
        : option.value === 'light'
          ? <SunIcon size={22} />
          : <MoonIcon size={22} />,
  }))

  const updateAppearance = async (
    patch: Parameters<ClientBridge['updateSettings']>[0],
  ): Promise<void> => {
    try {
      setSettingsError(null)
      await bridge.updateSettings(patch)
    } catch (reason) {
      setSettingsError(reason instanceof Error ? reason.message : '外观设置保存失败')
    }
  }

  const backupWorkspace = async (): Promise<void> => {
    if (hostConfiguration === undefined) return
    try {
      setBackupBusy(true)
      setBackupResult(null)
      setSettingsError(null)
      setBackupResult(await hostConfiguration.backupWorkspace())
    } catch (reason) {
      setSettingsError(workspaceBackupErrorMessage(reason))
    } finally {
      setBackupBusy(false)
    }
  }

  const selectWorkspaceRestoreBackup = async (): Promise<void> => {
    if (hostConfiguration === undefined) return
    try {
      setRestoreBusy(true)
      setRestorePreview(null)
      setRestoreResult(null)
      setRestoreConfirmation('')
      setSettingsError(null)
      setRestorePreview(await hostConfiguration.selectWorkspaceRestoreBackup())
    } catch (reason) {
      setSettingsError(dataActionErrorMessage(reason, '备份检查失败；当前工作区没有变化。'))
    } finally {
      setRestoreBusy(false)
    }
  }

  const applyWorkspaceRestore = async (): Promise<void> => {
    if (hostConfiguration === undefined || restorePreview === null) return
    try {
      setRestoreBusy(true)
      setRestoreResult(null)
      setSettingsError(null)
      setRestoreResult(await hostConfiguration.applyWorkspaceRestore(
        restorePreview.confirmationHash,
        restoreConfirmation,
      ))
    } catch (reason) {
      setSettingsError(dataActionErrorMessage(reason, '工作区恢复失败；程序将重启并保留恢复前数据。'))
    } finally {
      setRestoreBusy(false)
    }
  }

  const aboutVersion = aboutHandshake === null ? null : aboutVersionView(aboutHandshake)
  return (
    <div className={clsx(css.overlay, css.settingsOverlay)} role="presentation" onMouseDown={event => event.target === event.currentTarget && onClose()}>
      <section ref={dialogRef} className={css.settingsDialog} role="dialog" aria-modal="true" aria-labelledby="settings-title">
        <nav className={css.settingsNav} aria-label="设置分类">
          <h2 className={css.settingsHeading} id="settings-title">设置</h2>
          {([['general', '通用'], ['models', '模型'], ['search', '搜索'], ['data', '备份与排障'], ['about', '关于']] as const).map(([value, label]) => (
            <button
              className={clsx(css.settingsNavButton, section === value && css.settingsNavActive)}
              key={value}
              type="button"
              onClick={() => setSection(value)}
            >
              {value === 'general' ? <SettingsIcon /> : value === 'models' ? <ToolIcon /> : value === 'search' ? <SearchIcon /> : value === 'data' ? <FolderIcon /> : <BrandMark size={16} />}
              {label}
            </button>
          ))}
        </nav>
        <div className={css.settingsMain}>
          <div className={css.settingsToolbar}>
            <button className={css.miniButton} type="button" aria-label="关闭设置" data-initial-focus onClick={onClose}><CloseIcon /></button>
          </div>
          <div className={css.settingsContent}>
            {settingsError !== null && <div className={css.editorError} role="alert">{settingsError}</div>}
            {section === 'general' && <>
              <h3 className={css.settingsSectionTitle}>通用</h3>
              <div className={css.settingRow}>
                <div><div className={css.settingLabel}>外观</div><div className={css.settingHint}>立即应用到当前界面</div></div>
                <div className={css.themeOptions}>
                  {themeOptions.map(option => (
                    <button
                      className={clsx(css.themeButton, snapshot.settings.theme === option.value && css.themeSelected)}
                      type="button"
                      key={option.value}
                      aria-pressed={snapshot.settings.theme === option.value}
                      onClick={() => void updateAppearance({ theme: option.value })}
                    >
                      {option.icon}{option.label}
                    </button>
                  ))}
                </div>
              </div>
              <div className={css.settingRow}>
                <div><div className={css.settingLabel}>正文字号</div><div className={css.settingHint}>聊天与预览区域</div></div>
                <select
                  className={inputCss.select}
                  aria-label="正文字号"
                  value={snapshot.settings.contentFontSize}
                  onChange={event => void updateAppearance({ contentFontSize: Number(event.target.value) })}
                >
                  <option value="13">小</option><option value="14">标准</option><option value="16">大</option>
                </select>
              </div>
            </>}
            <div hidden={section !== 'models'}><ProviderSettings host={hostConfiguration} connectionTarget={connectionTarget} /></div>
            {section === 'search' && <SearchSettings host={hostConfiguration} />}
            {section === 'data' && <>
              <h3 className={css.settingsSectionTitle}>备份与排障</h3>
              {hostConfiguration === undefined ? (
                <p className={css.aboutCopy}>工作区备份、恢复和报错分析可在桌面版使用。</p>
              ) : <div className={css.dataTools}>
                <section className={css.dataCard} aria-label="备份与恢复">
                  <div className={css.dataCardHeader}>
                    <div><strong>工作区备份</strong><p>保存全部会话、素材、稿件版本和运行记录。换电脑后请重新配置 API Key。</p></div>
                    <button className={css.secondaryAction} type="button" disabled={backupBusy} onClick={() => void backupWorkspace()}>{backupBusy ? '正在备份…' : '选择位置并备份'}</button>
                  </div>
                  {backupResult !== null && <div className={css.dataResult} role="status">{backupResult.cancelled
                    ? '已取消备份，没有写入文件。'
                    : `工作区备份已完成：${backupResult.fileName} · ${formatBytes(backupResult.byteLength)} · schema v${backupResult.schemaVersion} · SHA-256 ${backupResult.sha256.slice(0, 12)}…`}</div>}
                  <div className={clsx(css.dataCardHeader, css.restoreRow)}>
                    <div><strong>从整库备份恢复</strong><p>先检查备份。确认后会保留当前工作区的副本，再替换整库并重启。</p></div>
                    <button className={css.secondaryAction} type="button" disabled={restoreBusy} onClick={() => void selectWorkspaceRestoreBackup()}>{restoreBusy ? '正在检查…' : '选择备份并检查'}</button>
                  </div>
                  {restorePreview !== null && <div className={css.dataPreview}>
                    <strong>将恢复：{restorePreview.fileName}</strong>
                    <p>{restorePreview.projectCount} 条会话 · {formatBytes(restorePreview.byteLength)} · schema v{restorePreview.schemaVersion}</p>
                    <small>备份校验：SHA-256 {restorePreview.sha256.slice(0, 12)}…</small>
                    <ul>
                      <li>当前完整工作区会先自动保存到本机 restore-backups 目录。</li>
                      <li>恢复会用备份替换当前工作区的会话、稿件、版本与运行记录。</li>
                      <li>只使用当前预览的同一份备份；文件变化后必须重新检查。</li>
                    </ul>
                    <div className={css.deleteControls}>
                      <label className={css.formField}><span>输入“{restorePreview.confirmationPhrase}”确认替换并重启</span><input aria-label="恢复工作区确认" value={restoreConfirmation} onChange={event => setRestoreConfirmation(event.target.value)} placeholder={restorePreview.confirmationPhrase} /></label>
                      <button className={css.dangerAction} type="button" disabled={restoreBusy || restoreConfirmation.trim() !== restorePreview.confirmationPhrase} onClick={() => void applyWorkspaceRestore()}>{restoreBusy ? '正在创建安全备份并恢复…' : '恢复工作区并重启'}</button>
                    </div>
                  </div>}
                  {restoreResult !== null && <div className={css.dataResult} role="status">已恢复 {restoreResult.restoredProjectCount} 条会话。恢复前的安全备份为 {restoreResult.safetyBackupFileName}。程序正在重启…</div>}
                </section>

                <FailureAnalysisSettings host={hostConfiguration} />
              </div>}
            </>}
            {section === 'about' && <>
              <h3 className={css.settingsSectionTitle}>{brand.aboutTitle}</h3>
              <section className={css.aboutProductCard} aria-label="版本信息">
                <BrandMark size={48} />
                <div className={css.aboutProductIdentity}>
                  <strong className={css.aboutProductName}>{brand.productName}</strong>
                  <span className={css.aboutVersion} data-testid="about-version">版本 {aboutVersion?.version ?? '读取中…'}</span>
                  <span className={css.aboutReleaseBadge}>{aboutVersion?.releaseLabel ?? '正在读取版本'}</span>
                </div>
              </section>
              <p className={css.aboutCopy}>{ABOUT_PRODUCT_DESCRIPTION}</p>
              <DesktopUpdates update={update} />
              {aboutVersion?.releaseExplanation && <p className={css.aboutReleaseExplanation}>{aboutVersion.releaseExplanation}</p>}
              {aboutError !== null && <div className={css.editorError} role="alert">{aboutError}</div>}
              <p className={css.aboutCopy}>{snapshot.mode === 'mock'
                ? '当前是隔离的界面演示环境，不读取或保存真实用户会话。'
                : ABOUT_DATA_DESCRIPTION}</p>
              {aboutVersion !== null && <details className={css.aboutDetails}>
                <summary>反馈问题时使用</summary>
                <dl>
                  <div><dt>应用构建</dt><dd>{aboutVersion.buildLabel}</dd></div>
                  <div><dt>写作运行时</dt><dd>{aboutVersion.runtimeLabel}</dd></div>
                  <div><dt>界面协议</dt><dd>{aboutVersion.protocolLabel}</dd></div>
                </dl>
              </details>}
            </>}
          </div>
        </div>
      </section>
    </div>
  )
}

export function WritingAgentShell({
  bridge,
  extensions,
  brand = WRITING_AGENT_BRAND,
  themeConfig = WRITING_AGENT_THEME,
  layout = WRITING_AGENT_LAYOUT,
  hostConfiguration,
}: WritingAgentShellProps) {
  const translateResearch = useCallback((input: Parameters<NonNullable<ClientBridge['translateResearchLedger']>>[0]) =>
    bridge.translateResearchLedger!(input), [bridge])
  const snapshot = useSyncExternalStore(bridge.subscribe, bridge.getSnapshot, bridge.getSnapshot)
  const update = useDesktopUpdates(hostConfiguration?.updates)
  const frameRef = useRef<HTMLDivElement>(null)
  const conversationScrollRef = useRef<HTMLDivElement>(null)
  const followLatestRef = useRef(true)
  const automaticScrollTop = useRef<number | null>(null)
  const streamedMessageIdRef = useRef<string | null>(null)
  const visibleConversationRef = useRef<string | null>(null)
  const frameWidth = useFrameWidth(frameRef)
  const [sidebarClosed, setSidebarClosed] = useState(false)
  const [narrowExpanded, setNarrowExpanded] = useState(false)
  const [activePanelId, setActivePanelId] = useState<string | null>(null)
  const [activePanelView, setActivePanelView] = useState<string | undefined>(undefined)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settingsSection, setSettingsSection] = useState<SettingsSection>('general')
  const [connectionTarget, setConnectionTarget] = useState<NonNullable<RecoverableRunSummary['interruption']>['connectionTarget']>()
  const [briefEditOpen, setBriefEditOpen] = useState(false)
  const [styleLibraryOpen, setStyleLibraryOpen] = useState(false)
  const [styleComposerInsertion, setStyleComposerInsertion] = useState<StyleProfile | undefined>(undefined)
  const [hero, setHero] = useState(() => snapshot.selectedSessionId.length === 0)
  const [newConversationIntent, setNewConversationIntent] = useState(() => snapshot.selectedProjectId.length === 0)
  const readerProjectId = newConversationIntent ? '' : snapshot.selectedProjectId
  const readerLibrary = useReaderLibrary(bridge, snapshot.workspaceId, readerProjectId)
  const [rolePromptsGroup, setRolePromptsGroup] = useState<string | null>(null)
  const openReaderLibrary = () => setRolePromptsGroup(readerRoleGroup)
  const creation = useConversationCreation(bridge, snapshot)
  const [activeTab, setActiveTab] = useState<'conversation' | 'runs'>('conversation')
  const [replyToShow, setReplyToShow] = useState<string | null>(null)
  const loadTraceDetail = useCallback((runId: string, stepId: string) => bridge.getRunTraceDetail({
    projectId: snapshot.selectedProjectId, sessionId: snapshot.selectedSessionId, runId, stepId,
  }), [bridge, snapshot.selectedProjectId, snapshot.selectedSessionId])
  const analyzeFailure = hostConfiguration?.analyzeRunFailure
    ? (runId: string, stepId: string) => hostConfiguration.analyzeRunFailure!({
      projectId: snapshot.selectedProjectId, sessionId: snapshot.selectedSessionId, runId, stepId,
    })
    : undefined
  const [showJumpLatest, setShowJumpLatest] = useState(false)
  const [briefConfirming, setBriefConfirming] = useState(false)
  const [briefConfirmationError, setBriefConfirmationError] = useState<string | null>(null)
  const [navigationError, setNavigationError] = useState<string | null>(null)
  const [projectActionNotice, setProjectActionNotice] = useState<string | null>(null)
  const [recoveryBusy, setRecoveryBusy] = useState(false)
  const [deleteProjectTarget, setDeleteProjectTarget] = useState<BridgeSnapshot['projects'][number] | null>(null)
  const [renameProjectTarget, setRenameProjectTarget] = useState<BridgeSnapshot['projects'][number] | null>(null)
  const [composerHandoff, setComposerHandoff] = useState<{ id: number, draft: string, restoreFocus: boolean } | null>(null)
  const activePanel = activePanelId === null ? undefined : extensions.getPanel(activePanelId)
  const rightOpen = activePanel !== undefined
  const narrow = frameWidth < layout.sidebarAutoCollapseWidth
  const sidebarCollapsed = sidebarClosed || (narrow && !narrowExpanded)
  const columns = computeColumns(
    frameWidth,
    sidebarCollapsed ? 0 : layout.sidebarWidth,
    rightOpen ? layout.rightPanelWidth : 0,
  )
  const selectedProject = snapshot.projects.find(project => project.id === snapshot.selectedProjectId)
  const [historyView, setHistoryView] = useState<{ projectId: string, sessionId: string, returnSessionId: string } | null>(null)
  const viewingHistory = historyView?.projectId === snapshot.selectedProjectId && historyView.sessionId === snapshot.selectedSessionId
  const historyDraft = viewingHistory
    ? readDraft(draftKey('composer', snapshot.workspaceId, snapshot.selectedProjectId, snapshot.selectedSessionId), '')
    : null
  const historySessions = snapshot.sessions.filter(session => session.projectId === selectedProject?.id &&
    session.id !== snapshot.selectedSessionId && session.status !== 'running')
  const otherRunningSession = snapshot.sessions.find(session => session.projectId === snapshot.selectedProjectId &&
    session.id !== snapshot.selectedSessionId && session.status === 'running')
  const timeline = conversationWithPreview(snapshot.timelineBySession[snapshot.selectedSessionId] ?? [], snapshot.liveReply, snapshot.activeRunId)
  const latestMessage = snapshot.conversationIntake?.phase === 'proposal'
    ? timeline.findLast(item => item.kind === 'message' && item.audience !== 'diagnostic') : undefined
  if (snapshot.liveReply?.id && snapshot.liveReply.runId === snapshot.activeRunId) streamedMessageIdRef.current = snapshot.liveReply.id
  const selectedRecoveries = snapshot.recoverableRuns.filter(run => run.sessionId === snapshot.selectedSessionId)
  const visibleRecoveries = resolveVisibleSessionRecoveries(selectedRecoveries)
  const selectedRecoveryKey = selectedRecoveries.map(run => `${run.runId}:${run.status}:${run.stopReason ?? ''}:${run.inputRequest?.candidateVersionId ?? ''}`).join('|')
  const titleWait = selectedRecoveries.findLast(run => run.inputRequest?.kind === 'publication_selection')
  const batchId = titleWait?.inputRequest?.candidateVersionId
  const anchoredTitle = batchId && timeline.some(item => item.kind === 'message' && item.publicationBatch?.versionId === batchId)
  const lastMessage = timeline.findLast(item => item.kind === 'message' && item.audience !== 'diagnostic')
  const checkpointApprovalRunId = selectedRecoveries.some(run => run.stopReason === 'WRITING_INPUT_REQUIRED')
    ? null
    : selectedRecoveries.findLast(run => run.stopReason === 'CO_CREATION_CHECKPOINT' || run.checkpointApproval)?.runId ?? null
  const latestRun = snapshot.runRecords.at(-1)

  const latestMessageTarget = (scrollBody: HTMLDivElement, intent: 'follow' | 'jump'): number => {
    const messages = scrollBody.querySelectorAll<HTMLElement>('[data-conversation-message], [data-conversation-recovery]')
    const message = messages.item(messages.length - 1)
    const top = message === null ? null : message.getBoundingClientRect().top - scrollBody.getBoundingClientRect().top + scrollBody.scrollTop - 12
    // Saving removes aria-busy, not the reader's place in the streamed article.
    const streamed = message?.getAttribute('aria-busy') === 'true' || (streamedMessageIdRef.current !== null && message?.dataset.messageId === streamedMessageIdRef.current)
    const liveBottom = message && (streamed || message.hasAttribute('data-conversation-recovery')) ? message.getBoundingClientRect().bottom - scrollBody.getBoundingClientRect().top + scrollBody.scrollTop + 12 : undefined
    return conversationFollowTarget(scrollBody, top, liveBottom, intent)
  }

  const scrollToLatest = (jump = false): void => {
    const scrollBody = conversationScrollRef.current
    if (!scrollBody || !followLatestRef.current) return
    scrollBody.scrollTop = latestMessageTarget(scrollBody, jump ? 'jump' : 'follow')
    automaticScrollTop.current = scrollBody.scrollTop
  }

  const forceFollowLatest = (): void => {
    followLatestRef.current = true
    setShowJumpLatest(false)
    requestAnimationFrame(() => scrollToLatest(true))
  }

  const handleConversationScroll = (): void => {
    if (activeTab !== 'conversation') return
    const scrollBody = conversationScrollRef.current
    if (scrollBody === null || (automaticScrollTop.current !== null && Math.abs(scrollBody.scrollTop - automaticScrollTop.current) < 1)) return
    automaticScrollTop.current = null
    followLatestRef.current = isNearConversationBottom(scrollBody, 1)
    setShowJumpLatest(!followLatestRef.current)
  }

  const openSettings = (section: SettingsSection, target?: typeof connectionTarget): void => {
    setConnectionTarget(target)
    setSettingsSection(section)
    setSettingsOpen(true)
  }

  async function recoverSelectedProject(action: 'export' | 'repair') {
    if (!selectedProject?.readIssue || !hostConfiguration || recoveryBusy) return
    setRecoveryBusy(true)
    setProjectActionNotice(null)
    try {
      if (action === 'export' && hostConfiguration.exportProjectRecovery) {
        const result = await hostConfiguration.exportProjectRecovery(selectedProject.id)
        setProjectActionNotice(result.cancelled ? '已取消原始数据导出。' : `“${selectedProject.name}”的原始数据已保存到 ${result.fileName}。`)
      } else if (action === 'repair' && hostConfiguration.repairProjectFromBackup) {
        const result = await hostConfiguration.repairProjectFromBackup(selectedProject.id)
        setProjectActionNotice(result.cancelled ? '已取消会话修复。' : `“${selectedProject.name}” · ${result.message}`)
      }
    } catch (error) {
      setProjectActionNotice(commandErrorMessage(error, '操作未完成，请检查备份或保存位置后重试。'))
    } finally { setRecoveryBusy(false) }
  }

  const openWritingPanel = (panelId: string, initialView?: string): void => {
    setActivePanelView(initialView)
    setActivePanelId(panelId)
  }

  const openSession = async (projectId: string, sessionId: string, returnToSessionId: string | null = null): Promise<void> => {
    try {
      setNavigationError(null)
      await bridge.selectSession(projectId, sessionId)
      setHistoryView(returnToSessionId === null ? null : { projectId, sessionId, returnSessionId: returnToSessionId })
      if (returnToSessionId !== null) setActivePanelId(null)
      setNewConversationIntent(false)
      setActiveTab('conversation')
      setHero(false)
      forceFollowLatest()
    } catch (reason) {
      setNavigationError(commandErrorMessage(reason, '无法打开这个写作会话，请重试。'))
    }
  }

  const openUnstartedConversation = async (projectId: string): Promise<void> => {
    try {
      setNavigationError(null)
      setProjectActionNotice(null)
      await bridge.selectProject(projectId)
      setHistoryView(null)
      setActivePanelId(null)
      setNewConversationIntent(false)
      setActiveTab('conversation')
      setHero(true)
    } catch (reason) {
      setNavigationError(commandErrorMessage(reason, '无法打开这条会话，请重试。'))
    }
  }

  const openConversation = async (project: BridgeSnapshot['projects'][number]): Promise<void> => {
    const target = projectNavigationTarget(project, snapshot.sessions, viewingHistory ? historyView.returnSessionId : snapshot.selectedSessionId)
    if (target.kind === 'new_conversation') {
      await openUnstartedConversation(target.projectId)
      return
    }
    await openSession(target.projectId, target.sessionId)
  }

  const confirmBrief = async (): Promise<void> => {
    try {
      setBriefConfirming(true)
      setBriefConfirmationError(null)
      const proposalId = snapshot.conversationIntake?.proposalVersionId
      if (proposalId) {
        await bridge.confirmConversation(proposalId)
        forceFollowLatest()
      } else {
        await bridge.confirmBrief()
      }
    } catch (reason) {
      setBriefConfirmationError(commandErrorMessage(reason, '写作简报确认失败，请重试。'))
    } finally {
      setBriefConfirming(false)
    }
  }

  const openNewComposer = (): void => {
    setActivePanelId(null)
    setHistoryView(null)
    setNewConversationIntent(true)
    setHero(true)
    setActiveTab('conversation')
    setNavigationError(null)
    setBriefConfirmationError(null)
  }

  useEffect(() => applyThemeMode(snapshot.settings.theme), [snapshot.settings.theme])
  const beginNewConversation = async (): Promise<void> => {
    if (creation.pending) { await creation.recheck(false); return }
    if (await creation.canOpenNew()) openNewComposer()
  }
  useEffect(() => {
    // Desktop handshake arrives after the first render; do not hide a restored
    // waiting conversation behind the welcome screen with a disabled composer.
    if (snapshot.selectedSessionId.length > 0) {
      // The session snapshot can replace the welcome editor before startConversation
      // resolves. Preserve keyboard focus only if the user was still in that editor.
      if (document.activeElement?.hasAttribute('data-hero-input')) {
        setComposerHandoff(current => current ?? { id: 1, draft: '', restoreFocus: true })
      }
      setHero(false)
      setNewConversationIntent(false)
    }
  }, [snapshot.selectedSessionId])
  // A creation may have committed only its project, before the first session existed.
  useEffect(() => {
    if (creation.project?.id === snapshot.selectedProjectId && !creation.project.initialConversation &&
        !snapshot.selectedSessionId) {
      setNewConversationIntent(false)
      setHero(true)
    }
  }, [creation.project, snapshot.selectedProjectId, snapshot.selectedSessionId])
  useEffect(() => {
    document.title = brand.productName
  }, [brand.productName])
  useEffect(() => {
    if (activePanelId !== null && extensions.getPanel(activePanelId) === undefined) {
      setActivePanelId(null)
      setActivePanelView(undefined)
    }
  }, [activePanelId, extensions])
  useEffect(() => {
    if (!narrow) setNarrowExpanded(false)
  }, [narrow])
  useLayoutEffect(() => {
    if (replyToShow && activeTab === 'conversation') {
      followLatestRef.current = false
      conversationScrollRef.current?.querySelector(`[data-message-id="${CSS.escape(replyToShow)}"]`)?.scrollIntoView({ block: 'center' })
      setShowJumpLatest(true)
      setReplyToShow(null)
      return
    }
    if (hero) {
      visibleConversationRef.current = null
      return
    }
    const changedSession = visibleConversationRef.current !== snapshot.selectedSessionId
    if (changedSession) {
      visibleConversationRef.current = snapshot.selectedSessionId
      followLatestRef.current = true
      setShowJumpLatest(false)
    }
    scrollToLatest(changedSession)
  }, [hero, activeTab, replyToShow, snapshot.selectedSessionId, lastMessage?.id, lastMessage?.kind === 'message' && lastMessage.body,
    snapshot.liveReply?.phase, snapshot.activeRunId, snapshot.connection, selectedRecoveryKey, snapshot.deliveryWorkspace.gateStatus])

  const renderDecision = (recovery: RecoverableRunSummary, inlineTitle = false, skipCheckpoint?: RecoverableRunSummary) => <CheckpointDecisionCard
    saved={{ body: !!snapshot.deliveryWorkspace.bodyVersionId, brief: !!snapshot.brief }}
    key={recovery.runId} bridge={bridge} recovery={recovery} inlineTitle={inlineTitle}
    skipCheckpoint={skipCheckpoint}
    onVerifyConnection={hostConfiguration?.testProviderConnection ? () => openSettings('models', recovery.interruption?.connectionTarget ?? recovery.modelFailure?.connectionTarget) : undefined}
    run={snapshot.runRecords.find(run => run.id === recovery.runId)} runActive={snapshot.activeRunId !== null}
    canApproveCheckpoint={recovery.runId === checkpointApprovalRunId || (skipCheckpoint !== undefined && skipCheckpoint.runId === checkpointApprovalRunId)} onContinued={forceFollowLatest}
    onInspect={() => {
      const launcher = extensions.listLaunchers('conversation.actions')[0]
      if (launcher !== undefined) openWritingPanel(launcher.panelId, 'process')
    }} />

  return (
    <main
      ref={frameRef}
      className={clsx(css.shell, appFrameCss.frame)}
      style={{
        ...createThemeStyle(themeConfig, snapshot.settings.contentFontSize),
        gridTemplateColumns: `${columns.sidebar}px minmax(0, ${columns.center}px) ${columns.rightbar}px`,
      }}
    >
      <aside className={appFrameCss.sidebarCol} aria-label="会话列表">
        <div className={clsx(sidebarCss.root, sidebarCollapsed && sidebarCss.collapsed)}>
          <div className={clsx(sidebarCss.logoRow, update.enabled && !sidebarCollapsed && css.brandUpdateRow)}>
            {!sidebarCollapsed && <button className={clsx(sidebarCss.brand, update.enabled && css.updateBrand)} type="button" onClick={beginNewConversation}>
              <span className={clsx(sidebarCss.brandIdentity, update.enabled && css.updateBrandIdentity)}>
                <span className={sidebarCss.brandMark}><BrandMark /></span>
                <span className={clsx(sidebarCss.brandName, css.brandText, update.enabled && css.updateBrandText)}>
                  {brand.productName}
                  {!update.enabled && <span className={css.brandTag}>{snapshot.mode === 'mock' ? '演示' : '本地'}</span>}
                </span>
              </span>
            </button>}
            {update.enabled && !sidebarCollapsed && <DesktopUpdateEntry update={update} />}
            <button
              className={clsx(sidebarCss.iconButton, sidebarCss.toggle, update.enabled && !sidebarCollapsed && css.updateCollapseToggle)}
              type="button"
              aria-label={sidebarCollapsed ? '展开侧边栏' : '收起侧边栏'}
              onClick={() => narrow ? setNarrowExpanded(value => !value) : setSidebarClosed(value => !value)}
            >
              {sidebarCollapsed && <span className={sidebarCss.railMark}><BrandMark /></span>}
              <span className={sidebarCss.panelIcon}><PanelIcon /></span>
            </button>
          </div>
          <button className={sidebarCss.newSession} type="button" aria-label="新建创作" onClick={beginNewConversation}>
            <PlusIcon /><span className={sidebarCss.newSessionLabel}>新建创作</span>
          </button>
          {update.enabled && sidebarCollapsed && <DesktopUpdateEntry update={update} collapsed />}
          <div className={sidebarCss.panelList}>
            {extensions.listLaunchers('sidebar.primary').map(launcher => (
              <button
                className={sidebarCss.panelRow}
                type="button"
                key={launcher.id}
                aria-label={launcher.label}
                onClick={() => openWritingPanel(launcher.panelId)}
              >
                <span className={sidebarCss.panelGlyph}>{launcher.icon ?? <PanelIcon />}</span>
                {!sidebarCollapsed && <span className={sidebarCss.panelTitle}>{launcher.label}</span>}
              </button>
            ))}
          </div>
          <div className={clsx(sidebarCss.regionArea, css.historyScroll)} role="navigation" aria-label="历史会话">
            {!sidebarCollapsed && snapshot.projects.map(project => {
              const dateLabel = conversationDateLabel(project.updatedAt)
              return (
                <div className={css.conversationRowFrame} data-conversation-row key={project.id}>
                  <button
                    className={clsx(css.conversationRow, !newConversationIntent && project.id === snapshot.selectedProjectId && css.conversationActive)}
                    type="button"
                    aria-label={project.name}
                    aria-current={!newConversationIntent && project.id === snapshot.selectedProjectId ? 'true' : undefined}
                    title={project.name}
                    onClick={() => void openConversation(project)}
                  >
                    <ConversationIcon />
                    <span>{project.name}{project.readIssue ? ' · 需要修复' : ''}</span>
                  </button>
                  {dateLabel !== null && <time className={css.conversationDate} dateTime={project.updatedAt}
                    aria-label={`最后更新 ${dateLabel}`}>{dateLabel}</time>}
                  <button
                    className={css.projectRenameButton}
                    type="button"
                    aria-label={`重命名会话“${project.name}”`}
                    disabled={!!project.readIssue}
                    title="重命名会话"
                    onClick={() => {
                      setProjectActionNotice(null)
                      setRenameProjectTarget(project)
                    }}
                  ><EditIcon /></button>
                  {hostConfiguration !== undefined && <button
                    className={css.projectDeleteButton}
                    type="button"
                    aria-label={`删除会话“${project.name}”`}
                    title="删除会话"
                    onClick={() => {
                      setProjectActionNotice(null)
                      setDeleteProjectTarget(project)
                    }}
                  ><TrashIcon /></button>}
                </div>
              )
            })}
            {!sidebarCollapsed && navigationError !== null && <p className={css.navigationError} role="alert">{navigationError}</p>}
            {!sidebarCollapsed && projectActionNotice !== null && <p className={css.projectActionNotice} role="status">{projectActionNotice}</p>}
          </div>
          <div className={clsx(sidebarCss.footArea, css.sidebarTools)}>
            <div className={clsx(sidebarCss.settingsArea, css.sidebarToolList)}>
              <button className={sidebarCss.panelRow} type="button" aria-label="角色提示词" title="角色提示词" onClick={() => setRolePromptsGroup(initialRoleGroup)}>
                <span className={sidebarCss.panelGlyph}><ReadersIcon /></span>{!sidebarCollapsed && <span className={sidebarCss.panelTitle}>角色提示词</span>}
              </button>
              {supportsStyleLibrary(hostConfiguration) && <button className={sidebarCss.panelRow} type="button" aria-label="风格库" title="风格库" onClick={() => setStyleLibraryOpen(true)}>
                <span className={sidebarCss.panelGlyph}><EditIcon /></span>{!sidebarCollapsed && <span className={sidebarCss.panelTitle}>风格库</span>}
              </button>}
              <button className={sidebarCss.panelRow} type="button" aria-label="设置" title="设置" onClick={() => openSettings('general')}>
                <span className={sidebarCss.panelGlyph}><SettingsIcon /></span>{!sidebarCollapsed && <span className={sidebarCss.panelTitle}>设置</span>}
              </button>
            </div>
          </div>
        </div>
      </aside>

      <section className={clsx(appFrameCss.centerCol, css.center)} aria-label="写作会话">
        <div className={clsx(css.previewBanner, snapshot.mode === 'application' && css.applicationBanner)}>
          <span className={css.previewDot} />
          {snapshot.connection === 'offline'
            ? `本地服务连接已中断${snapshot.lastError === null ? '' : `：${snapshot.lastError.code}`}`
            : snapshot.environmentNotice}
        </div>
        {snapshot.startupNotices?.map(notice => <div key={notice} className={css.modelSetupNotice} role="status">{notice}</div>)}
        {(creation.pending || creation.notice) && <div className={css.modelSetupNotice} role="status" aria-label="新建回执">
          {creation.pending && <span>{creation.project
            ? creation.project.initialConversation ? '已找回上次新建的会话。重复提交已拦截。' : '已找回上次保存的会话。请打开它查看首条消息是否已发送。'
            : '上次新建尚未收到回执。请先核对会话。重试会沿用上次的请求编号，首条消息尚未发出时才会请求模型。'}</span>}
          {creation.notice && <span>{creation.notice}</span>}
          {creation.pending && !creation.project && <>
            <button type="button" disabled={creation.checking} onClick={() => void creation.recheck(false)}>核对已有会话</button>
            <button type="button" disabled={creation.checking} onClick={() => void creation.recheck(true)}>按原编号重试新建</button>
          </>}
          {creation.project && <button type="button" onClick={() => void openConversation(creation.project!)}>打开已建会话</button>}
          {(creation.project || !creation.pending) && <button type="button" onClick={() => creation.acknowledge()}>知道了</button>}
          <button type="button" disabled={creation.checking} onClick={async () => { if (await creation.acknowledge()) openNewComposer() }}>另起一篇</button>
        </div>}
        {sidebarCollapsed && !selectedProject?.readIssue && projectActionNotice && <div className={css.modelSetupNotice} role="status">{projectActionNotice}</div>}
        {!hero && <header className={css.header}>
          <div className={css.titleRow}>
            <div className={css.conversationTitle}>{selectedProject?.name}</div>
            <div className={css.headerActions}>
              {viewingHistory && selectedProject !== undefined && <Button size="sm" variant="toolbar" onClick={() => void openConversation(selectedProject)}>返回当前会话</Button>}
              {!viewingHistory && selectedProject !== undefined && historySessions.length > 0 && <details className={css.conversationHistory}>
                <summary>旧对话记录</summary>
                <div className={css.conversationHistoryList}>
                  {historySessions.map((session, index) => <button className={css.secondaryAction} type="button" key={session.id}
                    onClick={() => void openSession(selectedProject.id, session.id, snapshot.selectedSessionId)}>
                    旧对话 {index + 1} · {session.relativeTime}
                  </button>)}
                </div>
              </details>}
              {!viewingHistory && extensions.listLaunchers('conversation.actions').map(launcher => (
                <Button
                  size="sm"
                  variant="toolbar"
                  icon={launcher.icon ?? <PanelIcon />}
                  aria-label={launcher.label}
                  key={launcher.id}
                  onClick={() => {
                    if (activePanelId === launcher.panelId) {
                      setActivePanelId(null)
                      setActivePanelView(undefined)
                    } else {
                      openWritingPanel(launcher.panelId)
                    }
                  }}
                >
                  {launcher.label}
                </Button>
              ))}
            </div>
          </div>
          <div className={css.tabs}><button className={clsx(css.tab, activeTab === 'conversation' && css.tabActive)} type="button" onClick={() => {
            setActiveTab('conversation')
            if (composerRecoveryMode(snapshot.recoverableRuns, snapshot.selectedSessionId) === 'decision') forceFollowLatest()
          }}>对话</button><button className={clsx(css.tab, activeTab === 'runs' && css.tabActive)} type="button" onClick={() => setActiveTab('runs')}>{runRecordsTabLabel(snapshot.runRecords.length, snapshot.activeRunId, snapshot.liveActivity)}</button></div>
        </header>}
        {!hero && viewingHistory && <div className={css.modelSetupNotice} role="status">正在查看旧对话记录。返回当前会话可继续写作。</div>}
        {!hero && !viewingHistory && otherRunningSession && <div className={css.modelSetupNotice} role="status">
          <span>这篇稿件还有一步正在执行。</span>
          <button type="button" onClick={() => void openSession(otherRunningSession.projectId, otherRunningSession.id)}>查看运行进度</button>
        </div>}
        {!newConversationIntent && selectedProject?.readIssue ? <section className={css.heroStage} aria-label="会话修复" role="status">
          <h1>“{selectedProject.name}”需要修复</h1>
          <p>{selectedProject.readIssue.message}</p>
          <p>{hostConfiguration?.exportProjectRecovery ? '可导出这条会话的材料、简报、正文和运行记录。损坏字段也会保留，便于在副本中排查。' : '在桌面客户端打开此工作区，可导出这条会话的原始记录，并从备份修复。'}</p>
          {hostConfiguration?.exportProjectRecovery && <button type="button" className={css.secondaryAction} disabled={recoveryBusy} onClick={() => void recoverSelectedProject('export')}>导出此会话原始数据</button>}
          {hostConfiguration?.repairProjectFromBackup && <>
            <p>选择含同一版本的工作区备份，可单独修复这篇稿件的简报或正文记录。修复前会保留原始记录。</p>
            <button type="button" className={css.secondaryAction} disabled={recoveryBusy} onClick={() => void recoverSelectedProject('repair')}>从备份修复此会话</button>
          </>}
          {projectActionNotice && <p role="status">{projectActionNotice}</p>}
          <p>如有完好的工作区备份，可打开备份恢复。还原会替换整个工作区，影响所有会话。请先备份当前工作区。</p>
          {hostConfiguration && <button type="button" className={css.secondaryAction} onClick={() => openSettings('data')}>打开备份恢复</button>}
          <button type="button" className={css.secondaryAction} onClick={() => { void (bridge.recheckProject ? bridge.recheckProject(selectedProject.id) : bridge.refresh()).catch(error => setProjectActionNotice(commandErrorMessage(error, '重新检查未完成，请稍后重试。'))) }}>重新检查会话</button>
          <button type="button" className={css.secondaryAction} onClick={beginNewConversation}>新建创作</button>
        </section> : hero ? <div className={css.heroStage}>
          <div className={css.heroCopy}><p className={css.heroKicker}>{heroDateLine()}</p><h1>{!newConversationIntent && selectedProject !== undefined ? selectedProject.name : '今天，写点什么？'}</h1><p>一句想法、一段材料，或者一个还没想清楚的问题，都可以从这里开始。</p></div>
          <Composer bridge={bridge} startConversation={creation.start} hero newConversation={newConversationIntent} onSubmitted={submission => {
            setComposerHandoff(current => ({ id: (current?.id ?? 0) + 1, draft: submission.pendingDraft, restoreFocus: submission.restoreFocus }))
            setNewConversationIntent(false)
            setActiveTab('conversation')
            setHero(false)
            forceFollowLatest()
          }} readerLibrary={readerLibrary} onOpenReaderLibrary={openReaderLibrary} onConfigureModel={() => openSettings('models')} {...(supportsStyleLibrary(hostConfiguration) ? { onOpenStyleLibrary: () => setStyleLibraryOpen(true) } : {})} {...(styleComposerInsertion === undefined ? {} : { styleInsertion: styleComposerInsertion, onStyleInserted: () => setStyleComposerInsertion(undefined) })} styleLibraryOpen={styleLibraryOpen} hostConfiguration={hostConfiguration} />
          {!newConversationIntent && snapshot.brief !== null && <details className={css.optionalSetup}><summary>高级设置（可选）</summary>
            <p>可查看和调整这条会话的写作要求，也可以直接在对话中说明。</p>
            <button className={css.secondaryAction} type="button" onClick={() => setBriefEditOpen(true)}>查看写作设置</button>
            {snapshot.brief.confirmationStatus === 'tentative' && snapshot.conversationIntake?.phase !== 'proposal' && <BriefConfirmationCard brief={snapshot.brief} confirming={briefConfirming} error={briefConfirmationError} onConfirm={() => void confirmBrief()} onEdit={() => setBriefEditOpen(true)} />}
          </details>}
        </div> : activeTab === 'conversation' ? <>
          <div className={css.conversationWrap}>
          <div ref={conversationScrollRef} className={css.scrollBody} data-conversation-feed="true" onScroll={handleConversationScroll}>
            {snapshot.lastError?.code === 'CONVERSATION_HANDOFF_FAILED' && <p className={css.navigationError} role="alert">{snapshot.lastError.message}</p>}
            {latestRun !== undefined && latestRun.stages.length > 0 && <WorkflowProgress run={latestRun} />}
            <Timeline items={viewingHistory ? timeline : timeline.filter(item => item.kind !== 'tool' || !item.recoveryRunId ||
              !selectedRecoveries.some(recovery => recovery.runId === item.recoveryRunId && recovery.interruption))} brand={brand} translateResearch={bridge.translateResearchLedger ? translateResearch : undefined} titleDecision={anchoredTitle && titleWait && !viewingHistory && snapshot.connection !== 'running'
              ? { versionId: batchId, controls: renderDecision(titleWait, true) } : undefined} footer={viewingHistory ? <>
              {historyDraft?.error && <p className={css.navigationError} role="alert">{historyDraft.error}</p>}
              {typeof historyDraft?.value === 'string' && historyDraft.value.length > 0 && <details className={css.manuscriptLink}>
                <summary>这段旧对话的未发送草稿</summary>
                <p className={css.historyDraft}>{historyDraft.value}</p>
              </details>}
            </> : <>
              {visibleRecoveries.filter(item => item.recovery.inputRequest?.kind !== 'publication_selection' ||
                (item.recovery === titleWait && !anchoredTitle && snapshot.connection !== 'running')).map(item => renderDecision(item.recovery, false, item.skipCheckpoint))}
              {snapshot.connection === 'running' && <ConversationWorking snapshot={snapshot} bridge={bridge} />}
            {snapshot.conversationIntake?.phase === 'proposal' && <section className={css.intakeConfirmation} aria-label="确认写作方向">
              {!(latestMessage?.kind === 'message' && latestMessage.role === 'assistant' && !latestMessage.streaming &&
                latestMessage.body.includes(snapshot.conversationIntake.summary)) &&
                <MarkdownContent content={snapshot.conversationIntake.summary} />}
              <p>这个方向符合你的想法吗？也可以直接在下方告诉我怎么调整。</p>
              <button className={css.primaryAction} type="button" disabled={briefConfirming || snapshot.connection === 'running'} onClick={() => void confirmBrief()}>{briefConfirming ? '正在确认…' : '按这个方向继续'}</button>
              {briefConfirmationError !== null && <p role="alert">{briefConfirmationError}</p>}
            </section>}
            <PublicationGateNoticeCard snapshot={snapshot} onInspect={() => {
              const launcher = extensions.listLaunchers('conversation.actions')[0]
              if (launcher !== undefined) openWritingPanel(launcher.panelId, 'facts')
            }} />
            <ConversationRevisionCard key={`${snapshot.selectedProjectId}:${snapshot.selectedSessionId}:revisions`} bridge={bridge} snapshot={snapshot} onContentChange={forceFollowLatest} />
            {snapshot.deliveryWorkspace.bodyVersionId !== null && snapshot.previewDocument.body.trim().length > 0 && <section className={css.manuscriptLink} aria-label="当前稿件">
              <div><strong>当前稿件</strong><p>{snapshot.deliveryWorkspace.gateStatus === 'passed' ? '已通过核查流程 · 可阅读或导出' : '工作稿已保存 · 尚未完成核查'}</p>{snapshot.deliveryWorkspace.gateStatus === 'passed' && <p>{factVerificationNotice(snapshot.factCheckWorkspace)}</p>}</div>
              <button className={css.primaryAction} type="button" onClick={() => {
                const launcher = extensions.listLaunchers('conversation.actions')[0]
                if (launcher !== undefined) openWritingPanel(launcher.panelId, 'read')
              }}>查看当前稿件</button>
            </section>}
            </>} />
          </div>
          <ConversationNavigator scrollRef={conversationScrollRef} conversationKey={snapshot.selectedSessionId} />
          </div>
          {showJumpLatest && <button className={css.jumpLatest} type="button" onClick={forceFollowLatest}>回到最新进度 ↓</button>}
          {!viewingHistory && <div className={css.composerSeat}><Composer
            bridge={bridge}
            settingsOpen={settingsOpen}
            startConversation={creation.start}
            initialDraft={composerHandoff?.draft ?? ''}
            focusRequest={composerHandoff?.restoreFocus ? composerHandoff.id : 0}
            contextChips={[
              ...(selectedProject !== undefined ? [selectedProject.name] : []),
              ...(snapshot.brief !== null ? [snapshot.brief.confirmationStatus === 'confirmed' ? '简报已确认' : '简报待确认'] : []),
            ]}
            onHandoffConsumed={() => setComposerHandoff(null)}
            onSubmitted={forceFollowLatest}
            readerLibrary={readerLibrary}
            onOpenReaderLibrary={openReaderLibrary}
            onConfigureModel={() => openSettings('models')}
            {...(supportsStyleLibrary(hostConfiguration) ? { onOpenStyleLibrary: () => setStyleLibraryOpen(true) } : {})}
            {...(styleComposerInsertion === undefined ? {} : { styleInsertion: styleComposerInsertion, onStyleInserted: () => setStyleComposerInsertion(undefined) })}
            styleLibraryOpen={styleLibraryOpen}
            hostConfiguration={hostConfiguration}
          /></div>}
        </> : <div className={css.runRecordsScroll}><RunRecords key={`${snapshot.selectedProjectId}:${snapshot.selectedSessionId}`} records={snapshot.runRecords} taskName={selectedProject?.name} activeRunId={snapshot.activeRunId} liveActivity={snapshot.liveActivity} workflowContext={snapshot}
          loadPredictions={hostConfiguration?.nextPromptHistory}
          loadDetail={loadTraceDetail} analyzeFailure={analyzeFailure} openFailureSettings={() => openSettings('data')}
          recoveryRunId={selectedRecoveries.findLast(run => run.modelFailure || run.interruption?.source === 'model')?.runId}
          verifyModel={hostConfiguration?.testProviderConnection ? target => openSettings('models', target) : undefined}
          continueFromConversation={() => { setActiveTab('conversation'); forceFollowLatest() }}
          openSavedReply={id => { setReplyToShow(id); setActiveTab('conversation') }} /></div>}
      </section>

      <aside className={appFrameCss.rightbarCol} aria-label={activePanel?.label ?? '扩展面板'}>
        {activePanel !== undefined && columns.rightbar > 0 && (
          <div key={panelInstanceKey(activePanel.id, snapshot.selectedProjectId)} className={css.extensionPanelHost}>
            <Suspense fallback={<div className={css.emptyDocument}>正在加载面板…</div>}>
              {activePanel.render({
                bridge,
                snapshot,
                exportControls: <ConversationExportCard key={`${snapshot.selectedProjectId}:${snapshot.deliveryWorkspace.bodyVersionId}`} bridge={bridge} snapshot={snapshot} hostConfiguration={hostConfiguration} onContentChange={() => {}} onInspect={() => setActivePanelView('facts')} />,
                closePanel: () => {
                  setActivePanelId(null)
                  setActivePanelView(undefined)
                },
                ...(activePanelView === undefined ? {} : { initialView: activePanelView }),
              })}
            </Suspense>
          </div>
        )}
      </aside>
      {settingsOpen && <div className={appFrameCss.overlayLayer}><SettingsDialog bridge={bridge} brand={brand} update={update} initialSection={settingsSection} connectionTarget={connectionTarget} {...(hostConfiguration === undefined ? {} : { hostConfiguration })} onClose={() => setSettingsOpen(false)} /></div>}
      {briefEditOpen && snapshot.brief !== null && <div className={appFrameCss.overlayLayer}><BriefEditDialog bridge={bridge} brief={snapshot.brief} {...(hostConfiguration === undefined ? {} : { hostConfiguration })} onClose={() => setBriefEditOpen(false)} /></div>}
      {styleLibraryOpen && supportsStyleLibrary(hostConfiguration) && <StyleLibraryDialog host={hostConfiguration} onClose={() => setStyleLibraryOpen(false)} onSelect={(profile: StyleProfile) => {
        setStyleComposerInsertion(profile)
      }} />}
      {rolePromptsGroup !== null && <RolePromptsDialog key={JSON.stringify([snapshot.workspaceId, readerProjectId])}
        initialGroup={rolePromptsGroup} productName={brand.productName}
        {...(bridge.rolePrompts ? { api: bridge.rolePrompts } : {})} {...(bridge.readerLibrary ? { readerLibrary } : {})}
        {...(readerProjectId && snapshot.selectedSessionId ? { usageContext: { projectId: readerProjectId, sessionId: snapshot.selectedSessionId } } : {})}
        readerSelection={{
          newProject: !readerProjectId,
          canSelect: !readerProjectId || (!snapshot.activeRunId && !viewingHistory && composerRecoveryMode(snapshot.recoverableRuns, snapshot.selectedSessionId) !== 'decision'),
        }}
        onClose={() => setRolePromptsGroup(null)} />}
      {deleteProjectTarget !== null && hostConfiguration !== undefined && <div className={appFrameCss.overlayLayer}><DeleteProjectDialog
        project={deleteProjectTarget}
        hostConfiguration={hostConfiguration}
        onClose={() => setDeleteProjectTarget(null)}
        onDeleted={projectName => {
          setDeleteProjectTarget(null)
          setNavigationError(null)
          const cleanupError = removeProjectDrafts(snapshot.workspaceId, deleteProjectTarget.id)
          setProjectActionNotice(cleanupError ?? `已删除会话“${projectName}”。`)
          if (deleteProjectTarget.id === snapshot.selectedProjectId && !newConversationIntent) {
            const next = bridge.getSnapshot()
            setHistoryView(null)
            setNewConversationIntent(next.selectedProjectId.length === 0)
            setHero(next.selectedSessionId.length === 0)
          }
        }}
      /></div>}
      {renameProjectTarget !== null && <div className={appFrameCss.overlayLayer}><RenameProjectDialog
        project={renameProjectTarget}
        bridge={bridge}
        onClose={() => setRenameProjectTarget(null)}
        onRenamed={name => setProjectActionNotice(`会话已重命名为“${name}”。`)}
      /></div>}
    </main>
  )
}
