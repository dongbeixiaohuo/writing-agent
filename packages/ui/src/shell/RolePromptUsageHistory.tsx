import { useEffect, useState } from 'react'
import type { RolePromptLibrary } from '../../../client-bridge/src/protocol.ts'
import css from './RolePromptsDialog.module.css'

type LoadUsage = NonNullable<RolePromptLibrary['usage']>
type UsageInput = Parameters<LoadUsage>[0]
type UsageRecords = Awaited<ReturnType<LoadUsage>>['records']
type LoadState = { kind: 'loading' } | { kind: 'error' } | { kind: 'ready'; records: UsageRecords }

const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })

function UsageResults({ load, projectId, sessionId, group }: UsageInput & { load: LoadUsage }) {
  const [state, setState] = useState<LoadState>({ kind: 'loading' })
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    let active = true
    void load({ projectId, sessionId, group }).then(({ records }) => {
      if (active) setState({ kind: 'ready', records })
    }).catch(() => {
      if (active) setState({ kind: 'error' })
    })
    return () => { active = false }
  }, [load, projectId, sessionId, group, retry])

  if (state.kind === 'loading') return <p className={css.usageNotice} role="status">正在读取本会话的角色使用记录…</p>
  if (state.kind === 'error') return <p className={css.usageNotice} role="alert">
    使用记录读取失败。 <button className={css.makeDefault} type="button" onClick={() => {
      setState({ kind: 'loading' })
      setRetry(value => value + 1)
    }}>重试</button>
  </p>
  if (!state.records.length) return <p className={css.usageNotice}>本会话暂无该角色的可查使用记录。</p>

  return <ul className={css.usageList}>
    {state.records.map(record => <li key={JSON.stringify([record.runId, record.stepId, record.requestId, record.roleId])}>
      <details className={css.usageRecord}>
        <summary>
          <strong>{record.useName}</strong>
          <span>{record.setName ?? '当时组名未记录'}{record.basis === 'matched' ? ' · 用途按当时的指令识别' : ''}</span>
          <time dateTime={record.occurredAt}>{dateFormat.format(new Date(record.occurredAt))}</time>
        </summary>
        {record.instruction ? <>
          <p>当时发送的指令</p>
          <pre className={css.usageInstruction}>{record.instruction}</pre>
        </> : <p>历史未记录实际指令</p>}
      </details>
    </li>)}
  </ul>
}

export function RolePromptUsageHistory(props: UsageInput & { load: LoadUsage }) {
  const [open, setOpen] = useState(false)
  return <section className={css.usageHistory} aria-label="本会话实际使用">
    <button className={css.makeDefault} type="button" aria-expanded={open} aria-controls="role-prompt-usage-results"
      onClick={() => setOpen(previous => !previous)}>{open ? '收起本会话实际使用' : '查看本会话实际使用'}</button>
    <div id="role-prompt-usage-results" hidden={!open}>{open && <UsageResults {...props} />}</div>
  </section>
}
