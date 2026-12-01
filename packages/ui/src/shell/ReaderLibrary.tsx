import { useEffect, useRef, useState } from 'react'
import type { ClientBridge } from '../../../client-bridge/src/protocol.ts'
import { DEFAULT_READER_GROUP, type ReaderGroup, type ReaderLibraryCommand, type ReaderLibraryResult } from '../../../writing-core/src/reader-group.js'
import pickerCss from './StylePicker.module.css'

const defaultGroupId = DEFAULT_READER_GROUP.id

function errorMessage(reason: unknown) {
  if (reason instanceof Error && /READER_GROUP_NOT_FOUND/u.test(reason.message)) return '读者组已删除，请重新选择。'
  return '读者库操作未完成，请重试。'
}

export function useReaderLibrary(bridge: ClientBridge, workspaceId: string, projectId: string) {
  const owner = JSON.stringify([workspaceId, projectId])
  const [snapshot, setSnapshot] = useState({ owner: '', groups: [DEFAULT_READER_GROUP] as readonly ReaderGroup[], selectedId: defaultGroupId, defaultId: defaultGroupId })
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  const [reload, setReload] = useState(0)
  const generation = useRef(0)
  const selecting = useRef(false)
  const manuallySelected = useRef(false)
  const selectionOwner = useRef(owner)
  if (selectionOwner.current !== owner) { selectionOwner.current = owner; manuallySelected.current = false }
  useEffect(() => {
    const turn = ++generation.current
    selecting.current = false
    setError('')
    setPending(false)
    if (!bridge.readerLibrary) return
    void bridge.readerLibrary(projectId ? { action: 'selection', projectId } : { action: 'list' }).then(result => {
      if (turn !== generation.current) return
      setSnapshot(previous => ({
        owner, groups: result.groups, defaultId: result.defaultId ?? defaultGroupId,
        selectedId: result.selectedId ?? (previous.owner === owner && result.groups.some(group => group.id === previous.selectedId) ? previous.selectedId : result.defaultId ?? defaultGroupId),
      }))
    }).catch(reason => { if (turn === generation.current) setError(errorMessage(reason)) })
    return () => { generation.current++ }
  }, [bridge, owner, projectId, reload])

  async function perform(command: ReaderLibraryCommand): Promise<ReaderLibraryResult | undefined> {
    if (!bridge.readerLibrary || selecting.current) return
    const turn = generation.current
    selecting.current = true
    setPending(true)
    setError('')
    try {
      const result = await bridge.readerLibrary(command)
      if (turn !== generation.current) return
      setSnapshot(previous => ({
        owner, groups: result.groups, defaultId: result.defaultId ?? previous.defaultId,
        selectedId: result.selectedId ?? (command.action === 'setDefault' && !projectId && !manuallySelected.current ? result.defaultId ?? previous.selectedId : result.groups.some(group => group.id === previous.selectedId) ? previous.selectedId : defaultGroupId),
      }))
      return result
    } catch (reason) {
      if (turn === generation.current) setError(errorMessage(reason))
    } finally {
      if (turn === generation.current) { selecting.current = false; setPending(false) }
    }
  }

  async function select(groupId: string) {
    if (projectId) return Boolean(await perform({ action: 'select', projectId, groupId }))
    manuallySelected.current = true
    setSnapshot(previous => ({ ...previous, selectedId: groupId }))
    return true
  }

  const ready = snapshot.owner === owner
  return {
    groups: ready ? snapshot.groups : [DEFAULT_READER_GROUP], selectedId: ready ? snapshot.selectedId : defaultGroupId, defaultId: ready ? snapshot.defaultId : defaultGroupId,
    ready, pending, error, retry: () => setReload(value => value + 1), perform, select,
  }
}

export type ReaderLibrary = ReturnType<typeof useReaderLibrary>

export function ReaderPicker({ library, disabled, onManage }: { library: ReaderLibrary; disabled: boolean; onManage: () => void }) {
  return <div className={pickerCss.picker}>
    <label>读者三人组 <select aria-label="读者三人组" value={library.selectedId} disabled={disabled || library.pending || !library.ready}
      onChange={event => event.target.value === '__manage__' ? onManage() : void library.select(event.target.value)}>
      {library.groups.map(group => <option key={group.id} value={group.id}>{group.name}</option>)}
      <option value="__manage__">管理读者库…</option>
    </select></label>
    {library.error && <span role="alert">{library.error} <button type="button" onClick={library.retry}>刷新</button></span>}
  </div>
}
