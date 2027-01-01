import { useEffect, useRef, useState } from 'react'
import type { BridgeSnapshot, ClientBridge, RevisionProposalSummary } from '../../../client-bridge/src/protocol.ts'
import { acceptedRevisionMessage, keptBodyMessage, outdatedProposalMessage, revisionErrorMessage } from './document-action-messages.ts'
import css from './WritingAgentShell.module.css'

export function ConversationRevisionCard({ bridge, snapshot, onContentChange }: {
  bridge: ClientBridge; snapshot: BridgeSnapshot; onContentChange: () => void
}) {
  const [busy, setBusy] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<{ kind: 'status' | 'alert'; message: string } | null>(null)
  const inFlight = useRef(false)
  // A previous revision receipt must not look like the result of a later title
  // selection or survive switching to another conversation.
  useEffect(() => { setFeedback(null) }, [snapshot.selectedSessionId, snapshot.activeRunId])
  const proposals = snapshot.revisionWorkspace.proposals.filter(proposal => proposal.status === 'proposed')
  const disabled = busy !== null || snapshot.mode !== 'application' || snapshot.connection === 'offline' ||
    snapshot.connection === 'running' || snapshot.activeRunId !== null
  async function resolve(proposal: RevisionProposalSummary, accept: boolean) {
    if (inFlight.current) return
    inFlight.current = true
    setBusy(proposal.id)
    setFeedback(null)
    const sameProject = (live: BridgeSnapshot) => live.workspaceId === snapshot.workspaceId && live.selectedProjectId === snapshot.selectedProjectId
    try {
      const live = bridge.getSnapshot()
      if (!sameProject(live) || live.selectedSessionId !== snapshot.selectedSessionId) throw new Error('DOCUMENT_SELECTION_CHANGED')
      if (live.activeRunId !== null || live.connection === 'running') throw new Error('DOCUMENT_WRITE_BUSY')
      if (live.mode !== 'application' || live.connection === 'offline') throw new Error('DOCUMENT_WRITE_READ_ONLY')
      if (accept && proposal.baseBodyVersionId !== live.revisionWorkspace.bodyVersionId) throw new Error('REVISION_CONFLICT')
      if (accept) {
        const result = await bridge.acceptRevision(proposal.id)
        const updated = bridge.getSnapshot()
        if (sameProject(updated)) {
          setFeedback({ kind: 'status', message: acceptedRevisionMessage(updated, result) })
          if (result.status === 'created') onContentChange()
        }
      } else {
        await bridge.rejectRevision(proposal.id, '用户选择保留原稿')
        const updated = bridge.getSnapshot()
        if (sameProject(updated)) setFeedback({ kind: 'status', message: keptBodyMessage(updated) })
      }
    } catch (reason) {
      const live = bridge.getSnapshot()
      setFeedback({ kind: 'alert', message: revisionErrorMessage(reason, accept ? 'accept' : 'keep', sameProject(live) ? live : snapshot, proposal) })
    } finally {
      inFlight.current = false
      setBusy(null)
    }
  }
  return <>
    {proposals.map(proposal => {
      const stale = proposal.baseBodyVersionId !== snapshot.revisionWorkspace.bodyVersionId
      const changes = proposal.diff.filter(item => item.before !== item.after)
      if (!changes.length && proposal.diff.length) return <section key={proposal.id} className={css.conversationExport}>
        <p>这份修改建议和原稿相同，无需接受。稿件已保留。</p>
        <button type="button" className={css.secondaryAction} disabled={disabled} onClick={() => void resolve(proposal, false)}>保留原稿</button>
      </section>
      const card = <section className={css.conversationExport} aria-label="稿件修改建议" key={proposal.id}>
        <span className={css.exportEyebrow}>{stale ? '修改建议 · 已过期' : '修改建议 · 尚未应用'}</span>
        <h2>{proposal.instruction}</h2>
        <p>{stale ? outdatedProposalMessage(snapshot, proposal) : '接受后会应用以下段落修改。你也可以继续告诉我怎么调整。'}</p>
        {changes.map((diff, index) => <div key={`${diff.targetBlockId}:${index}`}>
          {diff.before !== null && <p style={{ whiteSpace: 'pre-wrap' }}><strong>修改前</strong><br /><del>{diff.before}</del></p>}
          {diff.after !== null && <p style={{ whiteSpace: 'pre-wrap' }}><strong>修改后</strong><br /><ins>{diff.after}</ins></p>}
        </div>)}
        <div className={css.exportActions}>
          <button type="button" className={css.primaryAction} disabled={disabled || stale} onClick={() => void resolve(proposal, true)}>接受这次修改</button>
          <button type="button" className={css.secondaryAction} disabled={disabled} onClick={() => void resolve(proposal, false)}>保留原稿</button>
        </div>
      </section>
      return stale ? <details key={proposal.id} className={css.olderRevision}>
        <summary>查看旧版修改建议（已过期）</summary>
        {card}
      </details> : card
    })}
    {feedback && <p role={feedback.kind}>{feedback.message}</p>}
  </>
}
