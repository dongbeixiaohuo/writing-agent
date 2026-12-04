import { useEffect, useId, useRef, useState } from 'react'
import type { DesktopUpdateAction, DesktopUpdateApi, DesktopUpdateState } from '../../../client-bridge/src/desktop-update.ts'
import { hasUnsavedDrafts } from './draft-storage.ts'
import { MarkdownContent } from './MarkdownContent.tsx'
import css from './WritingAgentShell.module.css'

export function useDesktopUpdates(api?: DesktopUpdateApi) {
  const [state, setState] = useState<DesktopUpdateState>({ phase: 'disabled' })
  const [actionError, setActionError] = useState('')
  useEffect(() => {
    if (!api) return
    let received = false
    let active = true
    const unsubscribe = api.subscribe(next => {
      received = true
      setState(next)
    })
    void api.request('status').then(next => {
      if (active && !received) setState(next)
    }).catch(() => {
      if (active && !received) setActionError('暂时无法读取软件更新状态。')
    })
    return () => { active = false; unsubscribe() }
  }, [api])

  useEffect(() => {
    if (!api || state.phase !== 'ready') return
    const installWhenSaved = () => {
      if (!hasUnsavedDrafts()) void api.request('install').catch(() => setActionError('暂时无法启动更新，请稍后重试。'))
    }
    installWhenSaved()
    const timer = setInterval(installWhenSaved, 2_000)
    return () => clearInterval(timer)
  }, [api, state.phase])

  function act(action: DesktopUpdateAction) {
    setActionError('')
    if (action === 'install' && hasUnsavedDrafts()) {
      setActionError('有草稿还没保存成功。请先复制备份或重试保存。')
      return
    }
    void api?.request(action).catch(() => setActionError(action === 'open-release' ? '暂时打不开 GitHub 下载页。' : '更新服务暂时不可用，请稍后重试。'))
  }

  return { state, act, actionError, enabled: api !== undefined }
}

type Update = ReturnType<typeof useDesktopUpdates>

function versionLabel(version: string): string {
  const rc = /^1\.0\.0-rc\.(\d+)$/u.exec(version)
  return rc ? `RC${rc[1]}` : version
}

export function DesktopUpdateEntry({ update, collapsed = false }: { update: Update; collapsed?: boolean }) {
  const { state, act } = update
  const anchor = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const panelId = useId()
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null)
  const isOpen = position !== null
  const notice = state.phase === 'available' || state.phase === 'downloading' || state.phase === 'ready'
    || state.phase === 'installing' || (state.phase === 'error' && state.operation !== 'check')
  const label = notice ? '有更新' : state.phase === 'checking' ? '检查中' : '检查更新'

  function close() {
    setPosition(null)
    anchor.current?.focus()
  }

  useEffect(() => {
    if (!isOpen) return
    panel.current?.focus()
    const dismissOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && !panel.current?.contains(event.target) && !anchor.current?.contains(event.target)) {
        setPosition(null)
      }
    }
    const dismissOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      event.preventDefault()
      close()
    }
    const dismissOnResize = () => setPosition(null)
    document.addEventListener('pointerdown', dismissOutside)
    document.addEventListener('keydown', dismissOnEscape)
    window.addEventListener('resize', dismissOnResize)
    return () => {
      document.removeEventListener('pointerdown', dismissOutside)
      document.removeEventListener('keydown', dismissOnEscape)
      window.removeEventListener('resize', dismissOnResize)
    }
  }, [isOpen])

  return <>
    <button ref={anchor} type="button" className={`${css.updateTrigger} ${collapsed ? css.updateRailTrigger : ''}`}
      aria-label={label} title={label} aria-expanded={isOpen} aria-controls={isOpen ? panelId : undefined}
      aria-haspopup="dialog" data-available={notice}
      onClick={event => {
        if (isOpen) return close()
        const rect = event.currentTarget.getBoundingClientRect()
        setPosition({ left: Math.max(12, Math.min(rect.left - 12, window.innerWidth - 400)), top: rect.bottom + 8 })
        if (!notice && state.phase !== 'checking') act('check')
      }}>
      {collapsed && <svg aria-hidden="true" width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
        <path d="M16 8a6 6 0 1 0 0 4M16 4v4h-4" />
      </svg>}
      {notice && <span className={css.updateDot} />}
      {!collapsed && label}
    </button>
    {position && <div ref={panel} id={panelId} role="dialog" aria-label="软件更新"
      className={css.updatePopover} style={position} tabIndex={-1}>
      <DesktopUpdates update={update} onClose={close} />
    </div>}
  </>
}

export function DesktopUpdates({ update, onClose }: { update: Update; onClose?: () => void }) {
  const { state, act, actionError } = update
  if (!update.enabled) return null
  const busy = state.phase === 'checking' || state.phase === 'downloading' || state.phase === 'ready' || state.phase === 'installing'
  const button = (label: string, action: DesktopUpdateAction, primary = false) => (
    <button type="button" className={primary ? css.primaryAction : css.secondaryAction} onClick={() => act(action)}>{label}</button>
  )
  return <section className={onClose ? css.updatePanel : css.aboutUpdate} aria-label={onClose ? undefined : '软件更新'}>
    {onClose && <button type="button" className={css.updateClose} aria-label="关闭更新说明" onClick={onClose}>×</button>}
    <div className={css.updateStatus} role="status">
      {state.phase === 'disabled' && !actionError && '正在连接更新服务…'}
      {state.phase === 'idle' && '可检查 GitHub 上是否有桌面新版。'}
      {state.phase === 'current' && '当前已是最新版本。'}
      {state.phase === 'checking' && '正在检查更新…'}
      {state.phase === 'available' && <>
        <strong className={css.updateHeading}>发现新版本 {versionLabel(state.version)}</strong>
        <div className={css.updateInstalledVersion}>当前 {versionLabel(state.currentVersion)} → {versionLabel(state.version)}</div>
      </>}
      {state.phase === 'downloading' && <>正在下载 {state.version} <progress max={100} value={state.percent} aria-label="更新下载进度" /> {state.percent}%</>}
      {state.phase === 'ready' && `${state.version} 已下载。等当前任务结束、草稿保存后，将自动安装并重新打开。`}
      {state.phase === 'installing' && `正在安装 ${state.version}，Writing Agent 将重新打开。`}
      {state.phase === 'error' && state.message}
      {actionError && <p>{actionError}</p>}
    </div>
    {state.phase === 'available' && <>
      <div className={css.updateNotes}>
        <h3>本次更新</h3>
        {state.releaseNotes
          ? <MarkdownContent content={state.releaseNotes} className={css.updateNotesBody} allowLinks={false} />
          : <p>此版本暂无更新说明。</p>}
      </div>
      <div className={css.updateActions}>
        {state.installInApp ? button('立即更新', 'download', true) : button('前往 GitHub 下载', 'open-release', true)}
        {onClose && <button type="button" className={css.secondaryAction} onClick={() => {
          act('defer')
          onClose()
        }}>稍后</button>}
      </div>
    </>}
    {state.phase === 'error' && state.operation !== 'check' && <div className={css.updateActions}>
      {state.operation === 'download' ? button('重试下载', 'download', true) : button('重试安装', 'install', true)}
      {button('打开 GitHub 下载页', 'open-release')}
    </div>}
    {!busy && (!onClose || state.phase !== 'available') && !(state.phase === 'error' && state.operation === 'install') && <div className={css.updateActions}>
      {button('检查更新', 'check')}
    </div>}
  </section>
}
