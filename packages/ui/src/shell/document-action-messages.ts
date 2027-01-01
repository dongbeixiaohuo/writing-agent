import type { BridgeSnapshot, RevisionProposalSummary } from '../../../client-bridge/src/protocol.ts'

export function documentActionCode(reason: unknown): string | null {
  if (typeof reason !== 'object' || reason === null) return null
  if ('code' in reason && typeof reason.code === 'string') return reason.code
  return 'message' in reason && typeof reason.message === 'string' ? reason.message : null
}

export function bodyVersionLabel(snapshot: BridgeSnapshot, versionId = snapshot.revisionWorkspace.bodyVersionId): string | null {
  if (versionId === null) return null
  const ordinal = snapshot.revisionWorkspace.versions.find(version => version.id === versionId)?.ordinal
  return ordinal === undefined ? null : `正文 v${ordinal}`
}

export function acceptedRevisionMessage(snapshot: BridgeSnapshot, result: { status: 'created' | 'no_change'; versionId: string }): string {
  const version = bodyVersionLabel(snapshot, result.versionId)
  const pending = snapshot.recoverableRuns?.find(item => item.sessionId === snapshot.selectedSessionId &&
    item.canResumeByMessage && item.retryBodyVersionId === result.versionId)
  if (pending && result.status === 'created') return `修改已保存为${version ?? '新版本'}。点「重试这一步」或输入“继续”，从这一版接着完成${pending.modelFailure?.actorLabel ?? '当前步骤'}。`
  return result.status === 'no_change'
    ? `这次建议与原稿相同，继续使用${version ?? '原来的正文版本'}。`
    : `修改已保存为${version ?? '新版本'}。正式导出前，请到「核查与来源」重新核查。`
}

export function keptBodyMessage(snapshot: BridgeSnapshot): string {
  return `已记录你的选择，保留${bodyVersionLabel(snapshot) ?? '当前正文'}。`
}

export function outdatedProposalMessage(snapshot: BridgeSnapshot, proposal: RevisionProposalSummary): string {
  const base = bodyVersionLabel(snapshot, proposal.baseBodyVersionId)
  const current = bodyVersionLabel(snapshot)
  return `稿件已变化。这份建议基于${base ?? '旧版本'}，请查看${current ?? '当前正文'}后重新提出修改。`
}

type RevisionAction = 'accept' | 'keep' | 'propose' | 'lock' | 'rollback'

const revisionLabels: Record<RevisionAction, { failure: string; next: string }> = {
  accept: { failure: '这次修改未能保存', next: '点这条建议的接受按钮' },
  keep: { failure: '未能记录「保留原稿」的选择', next: '点「保留原稿」' },
  propose: { failure: '差异预览未能生成', next: '点「生成差异预览」' },
  lock: { failure: '段落锁定状态未能更新', next: '点该段的锁定或解锁按钮' },
  rollback: { failure: '稿件未能回退', next: '点「回退到此版」' },
}

function lockedPassage(snapshot: BridgeSnapshot, blockId: string | null): string {
  const block = snapshot.revisionWorkspace.blocks.find(candidate => candidate.id === blockId)
  if (!block) return '受保护的段落'
  return block.kind === 'heading' && block.ordinal === 0 ? '标题' : `正文的第 ${block.ordinal + 1} 个内容块`
}

export function revisionErrorMessage(reason: unknown, action: RevisionAction, snapshot: BridgeSnapshot, proposal?: RevisionProposalSummary): string {
  const code = documentActionCode(reason)
  const { failure, next } = revisionLabels[action]
  const current = bodyVersionLabel(snapshot) ?? '当前正文'
  const draft = action === 'propose' ? '已输入的修改文字仍在编辑框。' : ''
  if (code === 'LOCK_CONFLICT') {
    const blockId = typeof reason === 'object' && reason !== null && 'blockId' in reason && typeof reason.blockId === 'string'
      ? reason.blockId
      : proposal?.diff.find(edit => edit.type !== 'insert_before' && edit.type !== 'insert_after' &&
        snapshot.revisionWorkspace.blocks.some(block => block.id === edit.targetBlockId && block.locked))?.targetBlockId ?? null
    const retry = action === 'accept' ? '重新生成修改建议' : next
    return `${failure}。${lockedPassage(snapshot, blockId)}已锁定，${current}未被覆盖。${draft}请在「稿件与差异」查看锁定状态，确认要修改后解锁，再${retry}。`
  }
  if (code === 'REVISION_CONFLICT' || code === 'PROJECT_REVISION_CONFLICT' || code === 'BASE_VERSION_CONFLICT') {
    if (action === 'accept' && proposal && proposal.baseBodyVersionId !== snapshot.revisionWorkspace.bodyVersionId)
      return outdatedProposalMessage(snapshot, proposal)
    const recovery = action === 'accept' ? '重新提出修改' : next
    return `${failure}，稿件或项目状态已更新。${draft}请先在「稿件与差异」查看当前正文，再${recovery}。`
  }
  if (code === 'PROPOSAL_NOT_FOUND' || code === 'PROPOSAL_NOT_PENDING')
    return '这份建议已处理或失效。本次没有改动正文，请在「稿件与差异」查看当前稿件和建议状态。'
  if (code === 'DOCUMENT_WRITE_BUSY' || code === 'RUN_ALREADY_ACTIVE')
    return `当前有任务正在运行，本次未改动${current}。${draft}请等待完成或先停止任务，再${next}。`
  if (code === 'DOCUMENT_WRITE_OFFLINE' || code === 'DOCUMENT_WRITE_READ_ONLY' || code === 'STORAGE_READ_ONLY')
    return `${failure}，当前工作区无法写入。${current}仍保留。${draft}请恢复本地连接或打开可写的工作区后再试。`
  if (code === 'DOCUMENT_SELECTION_CHANGED' || code === 'PROJECT_NOT_FOUND' || code === 'PROJECT_SELECTION_REQUIRED')
    return `稿件或项目已切换，本次未改动正文。${draft}请回到原项目确认当前正文后再试。`
  if (code === 'STORAGE_WRITE_FAILED')
    return `${failure}。保留了${current}。${draft}请确认存放稿件的文件夹能保存文件、磁盘还有空间，再${next}。`
  if (code === 'LOCK_NOT_FOUND')
    return `这段正文已经解锁。${current}仍保留，请在「稿件与差异」查看当前锁定状态。`
  if (code === 'BODY_DOCUMENT_MISSING' || code === 'BODY_VERSION_REQUIRED')
    return `${failure}，暂时无法读取需要的正文。${draft}请到「版本历史」查看已保存的稿件。`
  if (code === 'ROLLBACK_TARGET_NOT_FOUND')
    return '找不到要回退的旧版本。本次未改动正文，请到「版本历史」重新选择。'
  return `暂时无法确认${action === 'keep' ? '「保留原稿」是否已记录' : '这次操作是否完成'}。${draft}请先在「稿件与差异」查看当前正文和建议状态，再决定是否重试。`
}

export function workingCopyErrorMessage(reason: unknown, snapshot: BridgeSnapshot): string {
  const code = documentActionCode(reason)
  const retained = `${bodyVersionLabel(snapshot) ?? '已保存的正文'}仍在本机。`
  if (code === 'EXPORT_WRITE_FAILED' || code === 'STORAGE_WRITE_FAILED')
    return `这次未写出工作备份。${retained}请检查工作区 exports 目录的写入权限和磁盘空间，再点「保存工作备份」。`
  if (code === 'WORKING_COPY_INCOMPLETE')
    return `有文件已写出，工作备份尚未确认完整。${retained}请检查工作区 exports 目录的写入权限和磁盘空间，再点「保存工作备份」。`
  if (code === 'EXPORT_TARGET_CONFLICT' || code === 'EXPORT_FILE_MISMATCH')
    return `这次未确认有完整的工作备份。${retained}请检查工作区 exports 目录中已有的文件、写入权限和磁盘空间，再点「保存工作备份」。`
  if (code === 'DOCUMENT_WRITE_BUSY' || code === 'RUN_ALREADY_ACTIVE')
    return `当前有任务正在运行，尚未生成工作备份。${retained}请等任务结束后再点「保存工作备份」。`
  if (code === 'EXPORT_BODY_NOT_CURRENT' || code === 'PROJECT_REVISION_CONFLICT' || code === 'DOCUMENT_SELECTION_CHANGED' || code === 'PROJECT_NOT_FOUND')
    return '稿件或项目已更新，这次未生成工作备份。请到「阅读稿件」核对当前正文，再点「保存工作备份」。'
  if (code === 'DOCUMENT_WRITE_OFFLINE' || code === 'DOCUMENT_WRITE_READ_ONLY' || code === 'STORAGE_READ_ONLY')
    return `工作区当前无法写入，尚未生成工作备份。${retained}请恢复本地连接或打开可写的工作区，再点「保存工作备份」。`
  if (code === 'BODY_VERSION_REQUIRED' || code === 'PROJECT_SELECTION_REQUIRED')
    return '当前没有可备份的已保存正文。请到「阅读稿件」确认稿件已保存，再点「保存工作备份」。'
  return `暂时无法确认工作备份是否写出。${retained}请先检查工作区 exports 目录，再决定是否重试。`
}

export function factCheckStartErrorMessage(reason: unknown, snapshot: BridgeSnapshot): string {
  const code = documentActionCode(reason)
  const retained = `${bodyVersionLabel(snapshot) ?? '已保存的正文'}仍在本机。`
  if (code === 'PUBLICATION_SELECTION_REQUIRED') return `核查尚未开始。${retained}请在主对话确认当前稿件的发布标题，再重新核查。`
  if (code === 'FACT_INPUTS_INCOMPLETE') return `核查尚未开始。${retained}请到「材料与过程」确认当前稿件的证据台账，再重新核查。`
  if (code === 'MODEL_CONFIGURATION_REQUIRED' || code === 'MODEL_PROVIDER_REQUIRED' || code === 'MODEL_GROUP_UNAVAILABLE' || code === 'MODEL_TOOLS_UNVERIFIED')
    return `核查尚未开始。${retained}请到「设置 → 模型」验证连接，再重新核查。`
  if (code === 'RUN_ALREADY_ACTIVE') return `已有任务正在运行。${retained}请等待当前任务完成后再重新核查。`
  return `暂时无法确认核查是否已开始。${retained}请打开「核查与来源」查看核查状态，再决定是否重试。`
}

export function workspaceBackupErrorMessage(reason: unknown): string {
  const retained = '工作区里的会话和稿件版本仍在。'
  const code = documentActionCode(reason)
  if (code === 'BACKUP_DESTINATION_EXISTS')
    return `目标文件已存在，本次未写入。${retained}请点「选择位置并备份」，换一个文件名。`
  if (code === 'BACKUP_TARGET_IS_LIVE_DATABASE')
    return `本次未生成备份。${retained}请点「选择位置并备份」，选择正在使用的工作区数据库之外的位置。`
  if (code === 'BACKUP_VERIFICATION_FAILED')
    return `新备份未通过校验，没有生成可用的备份文件。${retained}请点「选择位置并备份」重试。`
  if (code === 'ACTIVE_RUNS_PRESENT')
    return `有写作任务正在运行，本次未生成工作区备份。${retained}请等待任务完成或先停止任务，再点「选择位置并备份」。`
  if (code === 'WORKSPACE_BACKUP_WRITE_FAILED')
    return `本次未生成新的工作区备份文件。${retained}请检查所选目录的写入权限、文件占用和剩余空间，再点「选择位置并备份」另选位置。`
  return `暂时无法确认工作区备份是否写出。${retained}请检查所选位置，也可以点「选择位置并备份」另选目录。`
}
