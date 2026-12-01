import { useEffect, useRef, useState } from 'react'
import type { ClientBridge } from '../../../client-bridge/src/protocol.ts'
import { DEFAULT_READER_GROUP, type ReaderGroup, type ReaderLibraryCommand, type ReaderLibraryResult } from '../../../writing-core/src/reader-group.js'
import { CloseIcon, PlusIcon } from './Icons.tsx'
import css from './StyleLibraryDialog.module.css'
import pickerCss from './StylePicker.module.css'
import readerCss from './ReaderLibrary.module.css'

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

type Library = ReturnType<typeof useReaderLibrary>

export function ReaderPicker({ library, disabled, onManage }: { library: Library; disabled: boolean; onManage: () => void }) {
  return <div className={pickerCss.picker}>
    <label>读者三人组 <select aria-label="读者三人组" value={library.selectedId} disabled={disabled || library.pending || !library.ready}
      onChange={event => event.target.value === '__manage__' ? onManage() : void library.select(event.target.value)}>
      {library.groups.map(group => <option key={group.id} value={group.id}>{group.name}</option>)}
      <option value="__manage__">管理读者库…</option>
    </select></label>
    {library.error && <span role="alert">{library.error} <button type="button" onClick={library.retry}>刷新</button></span>}
  </div>
}

type Draft = Extract<ReaderLibraryCommand, { action: 'save' }>['group']
const slotNames = ['A', 'B', 'C']

export function ReaderLibraryDialog({ library, canSelect, newProject, onClose }: {
  library: Library; canSelect: boolean; newProject: boolean; onClose: () => void
}) {
  const [viewId, setViewId] = useState<string | null>(null)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [notice, setNotice] = useState('')
  const dialog = useRef<HTMLDialogElement>(null)
  const viewed = library.groups.find(group => group.id === (viewId ?? library.selectedId))
    ?? library.groups.find(group => group.id === defaultGroupId) ?? DEFAULT_READER_GROUP
  const editing = draft !== null
  const group = draft ?? viewed
  const busy = library.pending || !library.ready

  useEffect(() => {
    const node = dialog.current!
    node.showModal()
    return () => node.close()
  }, [])

  const discard = () => !draft || window.confirm('放弃这次尚未保存的修改？')
  const close = () => { if (!library.pending && discard()) onClose() }
  const newDraft = (copy: boolean) => {
    if (!discard()) return
    setNotice('')
    setDraft(copy ? { name: viewed.name + ' 副本', readers: viewed.readers } :
      { name: '', readers: slotNames.map(() => ({ name: '', prompt: '' })) })
  }
  const changeReader = (index: number, key: 'name' | 'prompt', value: string) => {
    if (draft) setDraft({ ...draft, readers: draft.readers.map((reader, i) => i === index ? { ...reader, [key]: value } : reader) })
  }
  const save = async () => {
    if (!draft) return
    const result = await library.perform({ action: 'save', group: draft })
    if (result?.savedId) { setViewId(result.savedId); setDraft(null); setNotice('读者组已保存。') }
  }
  const remove = async () => {
    if (!window.confirm('删除「' + viewed.name + '」？选用它的稿件下次试读将使用默认读者组。')) return
    if (await library.perform({ action: 'delete', id: viewed.id })) { setViewId(defaultGroupId); setNotice('读者组已删除。') }
  }

  return <dialog ref={dialog} className={readerCss.dialog} aria-labelledby="reader-library-title"
    onCancel={event => { event.preventDefault(); close() }}>
    <header className={css.header}><div><h2 id="reader-library-title">读者库</h2><p>每组三位读者。试读时，每位只收到自己的提示词和同一份稿件。</p></div>
      <button type="button" className={css.iconButton} aria-label="关闭读者库" disabled={library.pending} onClick={close}><CloseIcon /></button>
    </header>
    <div className={readerCss.layout}>
      <aside className={css.library} aria-label="已保存的读者组">
        <div className={css.libraryHead}><strong>读者组</strong><button type="button" className={css.textButton} disabled={busy} onClick={() => newDraft(false)}><PlusIcon size={14} />新建</button></div>
        {library.groups.map(item => <button type="button" key={item.id} disabled={busy} className={css.profileRow} aria-current={group.id === item.id}
          onClick={() => { if (discard()) { setDraft(null); setViewId(item.id); setNotice('') } }}>
          <strong>{item.name}{item.id === library.defaultId ? ' · 新稿默认' : ''}</strong><span>{item.id === library.selectedId ? (newProject ? '新创作选用' : '本篇选用') : item.readers.map(reader => reader.name).join('、')}</span>
        </button>)}
      </aside>
      <form className={css.editor} onSubmit={event => { event.preventDefault(); void save() }}>
        {library.error && <div className={css.error} role="alert">{library.error} <button type="button" onClick={library.retry}>刷新</button></div>}
        <div className={css.editorTitle}><h3>{editing ? (draft.id ? '编辑读者组' : '新建读者组') : viewed.name}</h3>
          {!editing && <div className={css.actions}>
            <button type="button" className={css.textButton} disabled={busy} onClick={() => newDraft(true)}>复制为新组</button>
            <button type="button" className={css.textButton} disabled={busy} onClick={() => { setNotice(''); setDraft(viewed) }}>编辑</button>
          </div>}
        </div>
        {editing && <label className={css.field}>组名<input autoFocus required maxLength={100} value={draft.name} disabled={busy}
          onChange={event => setDraft({ ...draft, name: event.target.value })} /></label>}
        {group.readers.map((reader, index) => <section className={readerCss.member} key={index} aria-label={'读者 ' + slotNames[index]}>
          <h4>读者 {slotNames[index]}{editing ? '' : ' · ' + reader.name}</h4>
          {editing ? <>
            <label className={css.field}>读者名称<input aria-label={'读者 ' + slotNames[index] + ' 名称'} required maxLength={100} value={reader.name} disabled={busy} onChange={event => changeReader(index, 'name', event.target.value)} /></label>
            <label className={css.field}>提示词<textarea aria-label={'读者 ' + slotNames[index] + ' 提示词'} rows={3} required maxLength={12000} value={reader.prompt} disabled={busy} onChange={event => changeReader(index, 'prompt', event.target.value)} /></label>
          </> : <p>{reader.prompt}</p>}
        </section>)}
        <div className={css.actions}>
          {editing ? <>
            <button className={css.primaryButton} type="submit" disabled={busy || !group.name.trim() || group.readers.some(reader => !reader.name.trim() || !reader.prompt.trim())}>保存读者组</button>
            <button className={css.secondaryButton} type="button" disabled={busy} onClick={() => { if (discard()) setDraft(null) }}>取消</button>
          </> : <>
            <button className={css.primaryButton} type="button" disabled={busy || !canSelect || viewed.id === library.selectedId}
              onClick={async () => { if (await library.select(viewed.id)) onClose() }}>{viewed.id === library.selectedId ? '已选用' : newProject ? '用于新创作' : '用于本篇'}</button>
            <button type="button" className={css.secondaryButton} disabled={busy || viewed.id === library.defaultId} onClick={async () => { if (await library.perform({ action: 'setDefault', groupId: viewed.id })) setNotice('新稿默认读者组已更新。') }}>{viewed.id === library.defaultId ? '新稿默认' : '设为新稿默认'}</button>
            {viewed.id !== defaultGroupId && <button type="button" className={css.dangerButton} disabled={busy} onClick={() => void remove()}>删除读者组</button>}
          </>}
          {notice && <span role="status">{notice}</span>}
        </div>
      </form>
    </div>
  </dialog>
}
