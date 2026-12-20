import { useEffect, useRef, useState } from 'react'
import clsx from 'clsx'
import type { RolePromptLibrary, RolePromptSet, RolePromptSetGroup } from '../../../client-bridge/src/protocol.ts'
import { DEFAULT_READER_GROUP, type ReaderGroup } from '../../../writing-core/src/reader-group.js'
import { ROLE_PROMPT_LIBRARY_MESSAGES, rolePromptTextLimit } from '../../../writing-core/src/role-prompts.js'
import { getRolePromptUsage } from '../../../writing-core/src/role-prompt-usage.js'
import { BrandMark } from '../brand/BrandMark.tsx'
import { AgentAvatar } from './AgentAvatar.tsx'
import { agentPersonas, type AgentPersona } from './agent-personas.ts'
import { CheckIcon, CloseIcon, EditIcon, PlusIcon, SearchIcon } from './Icons.tsx'
import type { ReaderLibrary } from './ReaderLibrary.tsx'
import { RolePromptUsageHistory } from './RolePromptUsageHistory.tsx'
import css from './RolePromptsDialog.module.css'

type PromptSet = RolePromptSet & { readerNames?: readonly string[] }
type Role = Omit<RolePromptSetGroup, 'sets'> & { sets: PromptSet[] }
type Draft = Omit<PromptSet, 'id'> & { id?: string }
type SaveKind = 'manual' | 'automatic'
type SaveStatus = { kind: 'saved' | 'dirty' | 'saving' | 'error'; text: string }
type NameEditor = { mode: 'create' | 'rename'; value: string; copy: boolean; error: string }

export const readerRoleGroup = agentPersonas.readers
export const initialRoleGroup = agentPersonas.assistant

const portraits: { persona: AgentPersona; name: string; job: string }[] = [
  { persona: 'assistant', name: '汤大姆', job: '写作助手' },
  { persona: 'director', name: '托尼老师', job: '写作导演' },
  { persona: 'research', name: '包打听', job: '资料员' },
  { persona: 'outline', name: '段小纲', job: '提纲师' },
  { persona: 'writer', name: '周一稿', job: '主笔' },
  { persona: 'editor', name: '挑刺姐', job: '编辑' },
  { persona: 'publisher', name: '陆把关', job: '发布编辑' },
  { persona: 'readers', name: '读者三人组', job: '模拟读者' },
  { persona: 'final-review', name: '林顺句', job: '终审' },
  { persona: 'title', name: '何起名', job: '标题策划' },
  { persona: 'fact-check', name: '查有据', job: '核查员' },
  { persona: 'style', name: '苏小样', job: '风格分析员' },
  { persona: 'next-prompt', name: '全知之眼', job: '指令预测' },
]
const portraitByGroup = new Map<string, typeof portraits[number]>(portraits.map(person => [agentPersonas[person.persona], person]))
const portraitOrder = new Map([...portraitByGroup.keys()].map((group, index) => [group, index]))
const readerUses = DEFAULT_READER_GROUP.readers.map((reader, index) => ({
  id: 'reader.' + index,
  name: '读者 ' + ['A', 'B', 'C'][index],
  group: readerRoleGroup,
  text: reader.prompt,
}))
const writerMainUses: Readonly<Record<string, string>> = {
  'workflow.reading_draft': '写初稿',
  'workflow.focused_revision': '集中修订',
}
const savedStatus: SaveStatus = { kind: 'saved', text: '已保存' }
const dirtyStatus: SaveStatus = { kind: 'dirty', text: '有待保存的修改' }

function rolePerson(group: string): { persona?: AgentPersona; name: string; job: string } {
  return portraitByGroup.get(group) ?? { name: group === '应用工具' ? '报错分析助手' : group, job: '专项角色' }
}

function Avatar({ group }: { group: string }) {
  const { persona, name } = rolePerson(group)
  return <span className={css.avatar} aria-hidden="true">{persona ? <AgentAvatar persona={persona} /> : name.slice(0, 1)}</span>
}

function readerPromptSet(group: ReaderGroup): PromptSet {
  return {
    id: group.id,
    name: group.name,
    values: Object.fromEntries(group.readers.map((reader, index) => ['reader.' + index, reader.prompt])),
    readerNames: group.readers.map(reader => reader.name),
  }
}

function readerBook(library: ReaderLibrary): Role {
  return { group: readerRoleGroup, uses: readerUses, defaultId: library.defaultId, sets: library.groups.map(readerPromptSet) }
}

function savedAt(kind: SaveKind): SaveStatus {
  const time = new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
  return { kind: 'saved', text: (kind === 'manual' ? '已保存' : '已自动保存') + ' · ' + time }
}

export function RolePromptsDialog({ api, readerLibrary, readerSelection, usageContext, initialGroup, productName, onClose }: {
  api?: RolePromptLibrary
  readerLibrary?: ReaderLibrary
  readerSelection: { canSelect: boolean; newProject: boolean }
  usageContext?: { projectId: string; sessionId: string }
  initialGroup: string
  productName: string
  onClose: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const page = useRef<HTMLElement>(null)
  const nameInput = useRef<HTMLInputElement>(null)
  const renameButton = useRef<HTMLButtonElement>(null)
  const [groups, setGroups] = useState<Role[]>([])
  const [activeGroup, setActiveGroup] = useState(initialGroup)
  const [selections, setSelections] = useState<Record<string, string>>({})
  const [query, setQuery] = useState('')
  const [specialistsOpen, setSpecialistsOpen] = useState<boolean | null>(null)
  const [reload, setReload] = useState(0)
  const [loading, setLoading] = useState(Boolean(api))
  const [loadError, setLoadError] = useState('')
  const [status, setStatus] = useState<SaveStatus>(savedStatus)
  const [nameEditor, setNameEditor] = useState<NameEditor | null>(null)
  const [draft, setDraft] = useState<Draft | null>(null)
  const draftRef = useRef<Draft | null>(null)
  const inFlight = useRef<Promise<boolean> | null>(null)
  const transitioning = useRef(false)
  const [transitionPending, setTransitionPending] = useState(false)
  const autoSave = useRef(() => {})

  const readers = readerLibrary ? readerBook(readerLibrary) : undefined
  const books = [...groups, ...(readers ? [readers] : [])].sort(
    (a, b) => (portraitOrder.get(a.group) ?? portraits.length) - (portraitOrder.get(b.group) ?? portraits.length),
  )
  const role = books.find(book => book.group === activeGroup) ?? (!loading && !loadError ? books[0] : undefined)
  const group = role?.group
  const isReaders = group === readerRoleGroup
  const isWriter = group === agentPersonas.writer
  const ready = Boolean(role && (!isReaders || readerLibrary?.ready))
  const person = group ? rolePerson(group) : undefined
  const selectedId = group ? selections[group] ?? (isReaders ? readerLibrary?.selectedId : role?.defaultId) : undefined
  const selected = role?.sets.find(item => item.id === selectedId) ?? role?.sets.find(item => item.id === role.defaultId) ?? role?.sets[0]
  const shownSet: Draft | undefined = draft ?? selected

  useEffect(() => {
    const node = dialog.current!
    node.showModal()
    return () => node.close()
  }, [])

  useEffect(() => {
    if (!api) return
    let active = true
    setLoading(true)
    setLoadError('')
    void api.listSets().then(result => {
      if (!active) return
      setGroups(result.groups)
    }).catch(() => {
      if (active) setLoadError('角色提示词读取失败，请重试。')
    }).finally(() => {
      if (active) setLoading(false)
    })
    return () => { active = false }
  }, [api, reload])

  useEffect(() => {
    if (nameEditor && nameInput.current) {
      nameInput.current.focus()
      nameInput.current.select()
    }
  }, [nameEditor?.mode])

  function replaceDraft(next: Draft | null) {
    draftRef.current = next
    setDraft(next)
  }

  function changeDraft(next: Draft) {
    replaceDraft(next)
    if (!inFlight.current) setStatus(dirtyStatus)
  }

  function selectSet(id: string) {
    if (group) setSelections(previous => ({ ...previous, [group]: id }))
  }

  function saveDraft(kind: SaveKind): Promise<boolean> {
    if (inFlight.current) return inFlight.current
    const snapshot = draftRef.current
    if (!snapshot) {
      if (kind === 'manual' && status.kind === 'saved') setStatus(savedAt(kind))
      return Promise.resolve(true)
    }
    if (!role || !ready) return Promise.resolve(false)
    if (role.uses.some(use => !snapshot.values[use.id]?.trim()) || snapshot.readerNames?.some(name => !name.trim())) {
      setStatus({ kind: 'error', text: isReaders ? '请填写三位读者的姓名和提示词。' : '请填写每项用途的提示词。' })
      return Promise.resolve(false)
    }

    setStatus({ kind: 'saving', text: '保存中…' })
    const operation = Promise.resolve().then(async () => {
      const id = snapshot.id === undefined ? {} : { id: snapshot.id }
      let savedId: string | undefined
      if (isReaders) {
        const result = await readerLibrary?.perform({
          action: 'save',
          group: {
            ...id,
            name: snapshot.name,
            readers: readerUses.map((use, index) => ({
              name: snapshot.readerNames?.[index] ?? '',
              prompt: snapshot.values[use.id] ?? '',
            })),
          },
        })
        savedId = result?.savedId
      } else {
        savedId = await api?.saveSet({ group: role.group, ...id, name: snapshot.name, values: snapshot.values })
        if (savedId) {
          const saved = { id: savedId, name: snapshot.name, values: snapshot.values }
          setGroups(previous => previous.map(book => book.group !== role.group ? book : {
            ...book,
            sets: book.sets.some(item => item.id === saved.id)
              ? book.sets.map(item => item.id === saved.id ? saved : item)
              : [...book.sets, saved],
          }))
        }
      }
      if (!savedId) throw new Error('Prompt set save did not return an id')
      selectSet(savedId)
      // A response can arrive after another edit. Confirm only the draft sent with this request.
      const latest = draftRef.current
      if (latest === snapshot) {
        replaceDraft(null)
        setStatus(savedAt(kind))
      } else if (latest) {
        if (latest.id === undefined) replaceDraft({ ...latest, id: savedId })
        setStatus(dirtyStatus)
      }
      return true
    }).catch((error: unknown) => {
      const code = error instanceof Error ? ('code' in error ? error.code : error.message) : null
      const reason = typeof code === 'string' && Object.hasOwn(ROLE_PROMPT_LIBRARY_MESSAGES, code)
        ? ROLE_PROMPT_LIBRARY_MESSAGES[code as keyof typeof ROLE_PROMPT_LIBRARY_MESSAGES] : '保存没完成，可以点「保存」再试。'
      setStatus({ kind: 'error', text: `${reason}修改仍在编辑器中。` })
      return false
    }).finally(() => { inFlight.current = null })
    inFlight.current = operation
    return operation
  }

  async function flush(kind: SaveKind) {
    while (draftRef.current || inFlight.current) {
      if (!await saveDraft(kind)) return false
    }
    return true
  }

  async function transition(action: () => void | Promise<void>) {
    if (transitioning.current) return
    transitioning.current = true
    setTransitionPending(true)
    try {
      await action()
    } finally {
      transitioning.current = false
      setTransitionPending(false)
    }
  }

  useEffect(() => {
    autoSave.current = () => {
      if (!transitioning.current && !inFlight.current && draftRef.current) void saveDraft('automatic')
    }
  })

  useEffect(() => {
    const save = () => autoSave.current()
    const saveWhenHidden = () => { if (document.hidden) save() }
    const timer = window.setInterval(save, 5_000)
    window.addEventListener('pagehide', save)
    document.addEventListener('visibilitychange', saveWhenHidden)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('pagehide', save)
      document.removeEventListener('visibilitychange', saveWhenHidden)
    }
  }, [])

  function close() {
    void transition(async () => { if (await flush('automatic')) onClose() })
  }

  function switchRole(next: string) {
    if (next === group) return
    void transition(async () => {
      if (!await flush('automatic')) return
      setNameEditor(null)
      setStatus(savedStatus)
      setActiveGroup(next)
      setSpecialistsOpen(null)
      if (page.current) page.current.scrollTop = 0
    })
  }

  function switchSet(id: string) {
    if (id === shownSet?.id) return
    void transition(async () => {
      if (!await flush('automatic')) return
      setNameEditor(null)
      setStatus(savedStatus)
      selectSet(id)
    })
  }

  function openName(mode: NameEditor['mode']) {
    setNameEditor({ mode, value: mode === 'rename' ? shownSet?.name ?? '' : '', copy: true, error: '' })
  }

  function submitName() {
    if (!nameEditor || !shownSet || !role) return
    const { mode, copy } = nameEditor
    const name = nameEditor.value.trim()
    if (!name || role.sets.some(item => item.name === name && (mode === 'create' || item.id !== shownSet.id))) {
      setNameEditor({ ...nameEditor, error: name ? '该角色已有同名提示词组' : '请填写组名' })
      return
    }
    void transition(async () => {
      if (mode === 'rename') {
        setNameEditor(null)
        changeDraft({ ...(draftRef.current ?? shownSet), name })
        await flush('manual')
        return
      }
      // The existing draft can gain another edit during the flush. Copy its last version before selecting the new set.
      let source = draftRef.current ?? shownSet
      while (draftRef.current || inFlight.current) {
        source = draftRef.current ?? source
        if (!await saveDraft('automatic')) return
      }
      setNameEditor(null)
      changeDraft({
        name,
        values: copy ? source.values : Object.fromEntries(readerUses.map(use => [use.id, ''])),
        ...(source.readerNames ? { readerNames: copy ? source.readerNames : readerUses.map(() => '') } : {}),
      })
      if (copy) await flush('manual')
    })
  }

  function setDefault() {
    if (!role || !shownSet?.id) return
    const id = shownSet.id
    void transition(async () => {
      if (!await flush('automatic')) return
      setStatus({ kind: 'saving', text: '正在更新默认组…' })
      try {
        if (isReaders) {
          if (!await readerLibrary?.perform({ action: 'setDefault', groupId: id })) throw new Error('Reader default was not updated')
        } else {
          await api!.setDefaultSet({ group: role.group, id })
          setGroups(previous => previous.map(book => book.group === role.group ? { ...book, defaultId: id } : book))
        }
        setStatus(draftRef.current ? dirtyStatus : { kind: 'saved', text: '默认组已更新' })
      } catch {
        setStatus({ kind: 'error', text: '默认组更新失败，请重试。' })
      }
    })
  }

  function selectReaders() {
    if (!shownSet?.id || !readerLibrary) return
    const id = shownSet.id
    void transition(async () => {
      if (!await flush('automatic')) return
      if (await readerLibrary.select(id)) {
        if (await flush('automatic')) onClose()
      } else setStatus({ kind: 'error', text: '读者组选用失败，请重试。' })
    })
  }

  function deleteReaders() {
    if (!shownSet?.id || !readerLibrary) return
    const { id, name } = shownSet
    if (!window.confirm('删除「' + name + '」？选用它的稿件下次试读将使用默认读者组。')) return
    void transition(async () => {
      if (!await flush('automatic')) return
      if (await readerLibrary.perform({ action: 'delete', id })) {
        setNameEditor(null)
        selectSet(DEFAULT_READER_GROUP.id)
        setStatus({ kind: 'saved', text: '读者组已删除' })
      } else setStatus({ kind: 'error', text: '读者组删除失败，请重试。' })
    })
  }

  function discardDraft() {
    if (!window.confirm('放弃当前提示词组尚未保存的修改？')) return
    replaceDraft(null)
    setStatus(savedStatus)
  }

  const matchingBooks = books.filter(book => {
    const { name, job } = rolePerson(book.group)
    return (book.group + name + job).includes(query.trim())
  })
  const featured = matchingBooks.filter(book => portraitByGroup.has(book.group))
  const specialists = matchingBooks.filter(book => !portraitByGroup.has(book.group))
  const expandSpecialists = specialistsOpen ?? Boolean(query.trim() || (group && !portraitByGroup.has(group)))
  const renderRole = (book: Role) => {
    const { name, job, persona } = rolePerson(book.group)
    return <button type="button" key={book.group} className={css.roleRow} aria-label={book.group}
      aria-current={book.group === group} disabled={transitionPending} onClick={() => switchRole(book.group)}>
      <Avatar group={book.group} /><span className={css.roleName}>{name}</span>
      {persona && <span className={css.roleJob}>{job}</span>}
    </button>
  }

  const displayedSetId = shownSet?.id
  const controlsLocked = transitionPending || !ready
  // Until the first save returns its id, another edit could create a second group.
  const fieldsLocked = status.kind === 'saving' ? !shownSet?.id : transitionPending
  const readerLoadError = isReaders && !ready ? readerLibrary?.error : undefined
  const mainUses = role?.uses.filter(use => !isWriter || Object.hasOwn(writerMainUses, use.id)) ?? []
  const otherUses = isWriter ? role?.uses.filter(use => !Object.hasOwn(writerMainUses, use.id)) ?? [] : []
  const workspaceOnly = role?.uses.every(use => getRolePromptUsage(use.id)?.scope === 'workspace')
  const isDefaultSet = displayedSetId === role?.defaultId
  let activation = isDefaultSet
    ? '新项目创建时采用届时保存的默认写作提示词。切换默认只影响之后新建的项目。'
    : '把这套设为默认后，之后新建的项目会采用这套写作提示词。'
  if (isReaders) activation = '已选用这套的项目会在下次试读或重测时读取保存后的内容。设为默认用于之后的新创作。'
  else if (group === agentPersonas['next-prompt']) activation = isDefaultSet
    ? '保存后，从下一次预测开始使用。已打开的会话也会生效。'
    : '设为默认后，从下一次预测开始使用。已打开的会话也会生效。'
  else if (workspaceOnly) activation = isDefaultSet
    ? '下次调用此工具时会读取保存后的默认组。'
    : '把这套设为默认后，下次调用此工具时会使用。'
  const renderUse = (use: Role['uses'][number], index: number) => {
    if (!shownSet) return null
    const compact = use.id === 'conversation.proposal' || use.id === 'conversation.intake_save'
    const fieldId = 'role-prompt-entry-' + use.id
    const usage = getRolePromptUsage(use.id)
    const describedBy = usage && fieldId + '-usage'
    return <section key={use.id} className={clsx(css.block, !compact && css.full)}>
      {isReaders && <label className={css.readerName}>{use.name}姓名<input value={shownSet.readerNames?.[index] ?? ''} disabled={fieldsLocked}
        maxLength={100} onChange={event => {
          const current = draftRef.current ?? shownSet
          changeDraft({ ...current, readerNames: (current.readerNames ?? []).map((name, slot) => slot === index ? event.target.value : name) })
        }} /></label>}
      <label htmlFor={fieldId}>{isWriter ? writerMainUses[use.id] ?? use.name : use.name}{isReaders ? '提示词' : ''}</label>
      {usage && <p className={css.whenUsed} id={describedBy}>
        <strong>什么时候用</strong> {usage.whenUsed}
        {usage.scope === 'workspace' && !workspaceOnly && ' 下次调用时读取当前默认组的内容。'}
      </p>}
      <textarea id={fieldId} aria-describedby={describedBy} value={shownSet.values[use.id] ?? use.text} disabled={fieldsLocked} spellCheck={false}
        rows={compact ? 2 : workspaceOnly && role?.uses.length === 1 && use.text.length > 200 ? 10 : use.text.length > 200 ? 4 : 3}
        maxLength={isReaders ? 12_000 : rolePromptTextLimit(use.id)}
        onChange={event => {
          const current = draftRef.current ?? shownSet
          changeDraft({ ...current, values: { ...current.values, [use.id]: event.target.value } })
        }} />
    </section>
  }
  return <dialog ref={dialog} className={css.dialog} aria-labelledby="role-prompts-title"
    onCancel={event => {
      event.preventDefault()
      if (nameEditor) {
        setNameEditor(null)
        renameButton.current?.focus()
      } else close()
    }}
    onKeyDown={event => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault()
        if (!controlsLocked) void saveDraft('manual')
      }
    }}>
    <header className={css.chrome}>
      <span className={css.brand}><BrandMark />{productName}</span>
      <h2 id="role-prompts-title" className={css.crumb}>角色提示词</h2>
      <button type="button" className={css.close} aria-label="关闭角色提示词" disabled={transitionPending} onClick={close}><CloseIcon /></button>
    </header>
    <div className={css.workspace}>
      <aside className={css.side}>
        <h3 className={css.sideHeading}>写作角色</h3>
        <label className={css.filter}><SearchIcon /><input type="search" value={query} placeholder="查找角色" aria-label="查找角色"
          onChange={event => { setQuery(event.target.value); setSpecialistsOpen(null) }} /></label>
        <nav className={css.roster} aria-label="角色列表">
          {featured.map(renderRole)}
          {specialists.length > 0 && <div className={css.specialists}>
            <button type="button" className={css.specialistsToggle} aria-expanded={expandSpecialists}
              onClick={() => setSpecialistsOpen(!expandSpecialists)}>专项角色</button>
            {expandSpecialists && specialists.map(renderRole)}
          </div>}
          {!matchingBooks.length && !loading && <p className={css.empty}>{query ? '没有找到这个角色' : '暂无角色提示词'}</p>}
        </nav>
        <label className={css.mobilePick}>角色<select aria-label="选择角色" value={group ?? ''} disabled={transitionPending} onChange={event => switchRole(event.target.value)}>
          {books.map(book => <option key={book.group} value={book.group}>{rolePerson(book.group).name} · {rolePerson(book.group).job}</option>)}
        </select></label>
      </aside>
      <section className={css.work}>
        <section className={css.page} ref={page}>
          <div className={css.inner}>
            {!api && !readerLibrary && <p className={css.empty}>当前环境不支持角色提示词管理。</p>}
            {loadError && <p className={css.problem} role="alert">{loadError} <button className={css.makeDefault} type="button" onClick={() => setReload(value => value + 1)}>重试</button></p>}
            {readerLoadError && <p className={css.problem} role="alert">{readerLoadError} <button className={css.makeDefault} type="button" onClick={readerLibrary?.retry}>重试</button></p>}
            {person && role && <header className={css.roleHeading}>
              <Avatar group={role.group} /><div className={css.person}><h3>{person.name}</h3><p>{person.job}</p></div>
            </header>}
            {((loading && !role) || (isReaders && !ready && !readerLoadError)) && <p className={css.empty} role="status">正在读取提示词…</p>}
            {ready && role && shownSet && <>
              <section className={css.setZone} aria-label="提示词组">
                <h4 className={css.setHeading}>提示词组</h4>
                <div className={css.setRow}>
                  {role.sets.map(set => <div key={set.id} className={clsx(css.setItem, displayedSetId === set.id && css.selected)}>
                    <button type="button" className={css.setButton} aria-pressed={displayedSetId === set.id} disabled={controlsLocked} onClick={() => switchSet(set.id)}>
                      <span className={css.setLabel}>{displayedSetId === set.id ? shownSet.name : set.name}</span>
                      {set.id === role.defaultId && <span className={css.defaultMark}>默认</span>}
                    </button>
                    {displayedSetId === set.id && <button ref={renameButton} type="button" className={css.iconButton} aria-label="修改组名" title="修改组名" disabled={controlsLocked} onClick={() => openName('rename')}><EditIcon size={13} /></button>}
                  </div>)}
                  {displayedSetId === undefined && <div className={clsx(css.setItem, css.selected)}>
                    <span className={css.setButton}>{shownSet.name}</span>
                    <button ref={renameButton} type="button" className={css.iconButton} aria-label="修改组名" title="修改组名" disabled={controlsLocked} onClick={() => openName('rename')}><EditIcon size={13} /></button>
                  </div>}
                  <button type="button" className={css.newSet} disabled={controlsLocked || displayedSetId === undefined} onClick={() => openName('create')}><PlusIcon size={14} />新建一套</button>
                  {displayedSetId !== undefined && displayedSetId !== role.defaultId && <button type="button" className={css.makeDefault} disabled={controlsLocked} onClick={setDefault}>设为默认</button>}
                </div>
                {nameEditor && <form noValidate className={css.nameEditor} onSubmit={event => { event.preventDefault(); submitName() }}>
                  <label htmlFor="role-prompt-set-name">组名</label>
                  <input ref={nameInput} id="role-prompt-set-name" maxLength={nameEditor.mode === 'rename' ? 100 : 50} autoComplete="off"
                    value={nameEditor.value} disabled={controlsLocked} placeholder="为这套提示词取个名字"
                    onChange={event => setNameEditor({ ...nameEditor, value: event.target.value, error: '' })} />
                  <button type="submit" className={css.smallButton} disabled={controlsLocked}>{nameEditor.mode === 'create' ? '创建' : '确定'}</button>
                  <button type="button" className={clsx(css.smallButton, css.quietButton)} onClick={() => setNameEditor(null)}>取消</button>
                  {isReaders && nameEditor.mode === 'create' && <label className={css.copyOption}>
                    <input type="checkbox" checked={nameEditor.copy} disabled={controlsLocked} onChange={event => setNameEditor({ ...nameEditor, copy: event.target.checked })} />复制当前提示词
                  </label>}
                  {nameEditor.error && <span className={css.problem} role="alert">{nameEditor.error}</span>}
                </form>}
                {isReaders && displayedSetId !== undefined && <div className={css.readerActions}>
                  <span>{displayedSetId === readerLibrary?.selectedId ? (readerSelection.newProject ? '新创作选用' : '本篇选用') : ''}</span>
                  {displayedSetId !== readerLibrary?.selectedId && readerSelection.canSelect && <button className={css.newSet} type="button" disabled={controlsLocked} onClick={selectReaders}>{readerSelection.newProject ? '用于新创作' : '用于本篇'}</button>}
                  {displayedSetId !== DEFAULT_READER_GROUP.id && <button className={css.newSet} type="button" disabled={controlsLocked} onClick={deleteReaders}>删除读者组</button>}
                </div>}
                <p className={css.activation}><strong>生效时间</strong> {activation}</p>
                {usageContext && workspaceOnly && <p className={css.whenUsed}>这项工具单独运行。稿件的模型请求记录只包含本次写作会话。</p>}
                {usageContext && !workspaceOnly && api?.usage && <RolePromptUsageHistory
                  key={JSON.stringify([usageContext.projectId, usageContext.sessionId, role.group])} {...usageContext}
                  group={role.group} load={api.usage} />}
              </section>
              <div className={css.blocksHeading}><h4>{isWriter ? '常用提示词' : '各用途提示词'}</h4>
                {!isWriter && <span>{role.uses.length} 项用途</span>}</div>
              <div className={css.blocks}>{mainUses.map(renderUse)}</div>
              {otherUses.length > 0 && <details className={css.otherUses}>
                <summary>其他用途 <span>{otherUses.length} 项</span></summary>
                <div className={css.blocks}>{otherUses.map(renderUse)}</div>
              </details>}
            </>}
          </div>
        </section>
        <footer className={css.footer}>
          <div className={css.saveInfo}>
            {status.kind === 'saved' && ready && <CheckIcon />}
            <span className={status.kind === 'error' ? css.problem : undefined} role="status">{ready ? status.text : ''}</span>
            {ready && <span className={css.saveNote}>每 5 秒自动保存修改</span>}
            {draft && !inFlight.current && (status.kind === 'error' || !draft.id) && <button type="button" className={css.newSet}
              disabled={transitionPending} onClick={discardDraft}>放弃修改</button>}
          </div>
          <button type="button" className={css.save} disabled={controlsLocked || status.kind === 'saving' || !shownSet || (!draft && status.kind === 'error')}
            onClick={() => void saveDraft('manual')}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M5 3h12l3 3v15H4V3zM8 3v6h8V3M8 20v-7h8v7" /></svg>保存
          </button>
        </footer>
      </section>
    </div>
  </dialog>
}
