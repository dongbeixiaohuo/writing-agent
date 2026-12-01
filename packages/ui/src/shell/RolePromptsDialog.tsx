import { useEffect, useRef, useState } from 'react'
import type { RolePromptLibrary } from '../../../client-bridge/src/protocol.ts'
import { rolePromptTextLimit } from '../../../writing-core/src/role-prompts.js'
import { CloseIcon } from './Icons.tsx'
import css from './StyleLibraryDialog.module.css'
import dialogCss from './ReaderLibrary.module.css'

type Role = Awaited<ReturnType<RolePromptLibrary['list']>>['roles'][number]

export function RolePromptsDialog({ api, onClose, onOpenReaders }: { api?: RolePromptLibrary; onClose: () => void; onOpenReaders?: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [roles, setRoles] = useState<Role[]>([])
  const [roleId, setRoleId] = useState('')
  const [versionId, setVersionId] = useState('builtin')
  const [name, setName] = useState('')
  const [text, setText] = useState('')
  const [dirty, setDirty] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const role = roles.find(item => item.id === roleId)
  const versions = role ? [{ id: 'builtin', name: '内置版本', text: role.text }, ...role.versions] : []
  const selected = versions.find(item => item.id === versionId)
  useEffect(() => { const node = dialog.current!; node.showModal(); return () => node.close() }, [])
  useEffect(() => {
    let active = true
    if (!api) return
    setBusy(true)
    void api.list().then(result => {
      if (!active) return
      setRoles(result.roles)
      const first = result.roles[0]
      if (first) { const id = first.defaultId; const version = id === 'builtin' ? { name: '内置版本', text: first.text } : first.versions.find(item => item.id === id); setRoleId(first.id); setVersionId(version ? id : 'builtin'); setName(version?.name ?? '内置版本'); setText(version?.text ?? first.text) }
    }).catch(() => { if (active) setError('角色提示词读取失败，请关闭后重试。') }).finally(() => { if (active) setBusy(false) })
    return () => { active = false }
  }, [api])
  const discard = () => !dirty || window.confirm('放弃尚未保存的提示词修改？')
  const close = () => { if (!busy && discard()) onClose() }
  const choose = (nextRole: Role, id: string) => {
    if (!discard()) return
    const version = id === 'builtin' ? { name: '内置版本', text: nextRole.text } : nextRole.versions.find(item => item.id === id)
    if (!version) return
    setRoleId(nextRole.id); setVersionId(id); setName(version.name); setText(version.text); setDirty(false); setError(''); setNotice('')
  }
  const save = async () => {
    if (!api || !role || !name.trim() || !text.trim()) return
    setBusy(true); setError(''); setNotice('')
    try {
      const savedId = await api.save({ roleId: role.id, ...(versionId === 'builtin' ? {} : { id: versionId }), name: name.trim(), text })
      const result = await api.list(); setRoles(result.roles)
      const updated = result.roles.find(item => item.id === role.id)
      const saved = updated?.versions.find(item => item.id === savedId)
      if (!saved) throw new Error('saved version missing')
      setVersionId(saved.id); setName(saved.name); setText(saved.text); setDirty(false); setNotice('版本已保存。')
    } catch { setError('保存或刷新失败，请检查后重试。') } finally { setBusy(false) }
  }
  const setDefault = async () => {
    if (!api || !role || dirty) return
    setBusy(true); setError(''); setNotice('')
    try { await api.setDefault({ roleId: role.id, id: versionId }); const result = await api.list(); setRoles(result.roles); setNotice('默认版本已切换。') }
    catch { setError('切换默认版本失败，请重试。') } finally { setBusy(false) }
  }
  return <dialog ref={dialog} className={dialogCss.dialog} aria-labelledby="role-prompts-title" onCancel={event => { event.preventDefault(); close() }}>
    <header className={css.header}><div><h2 id="role-prompts-title">角色提示词</h2><p>按用途查看和调整角色提示词。新稿使用当前默认；已开始的稿件沿用原版本。独立使用的工具在下次调用时生效。</p></div><button type="button" className={css.iconButton} aria-label="关闭角色提示词" disabled={busy} onClick={close}><CloseIcon /></button></header>
    <div className={dialogCss.layout}><aside className={css.library} aria-label="角色和用途">
      {Array.from(new Set(roles.map(item => item.group))).map(group => { const first = roles.find(item => item.group === group)!; return <button type="button" key={group} disabled={busy} className={css.profileRow} aria-current={role?.group === group} onClick={() => choose(first, first.defaultId)}><strong>{group}</strong></button> })}
      {onOpenReaders && <button type="button" className={css.profileRow} disabled={busy} onClick={() => { if (discard()) onOpenReaders() }}><strong>读者三人组</strong><span>管理试读的读者和提示词</span></button>}
    </aside><form className={css.editor} onSubmit={event => { event.preventDefault(); void save() }}>
      {error && <div className={css.error} role="alert">{error}</div>}
      {!api && <p>当前环境不支持角色提示词管理。</p>}
      {api && !role && !busy && !error && <p>暂无角色提示词。</p>}
      {role && <><div className={css.editorTitle}><h3>{role.group}</h3><span>{selected?.id === role.defaultId ? '当前默认' : ''}</span></div>
        {roles.filter(item => item.group === role.group).length > 1 && <label className={css.field}>用途 / 阶段<select aria-label="用途 / 阶段" value={role.id} disabled={busy} onChange={event => { const next = roles.find(item => item.id === event.target.value); if (next) choose(next, next.defaultId) }}>{roles.filter(item => item.group === role.group).map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>}
        {roles.filter(item => item.group === role.group).length === 1 && <p>{role.name}</p>}
        <label className={css.field}>版本<select aria-label="提示词版本" value={versionId} disabled={busy} onChange={event => choose(role, event.target.value)}>{versions.map(item => <option key={item.id} value={item.id}>{item.name}{item.id === role.defaultId ? '（默认）' : ''}</option>)}</select></label>
        <label className={css.field}>版本名称<input required maxLength={100} value={name} disabled={busy} onChange={event => { setName(event.target.value); setDirty(true) }} /></label>
        <label className={css.field}>提示词<textarea aria-label="提示词" rows={18} required maxLength={rolePromptTextLimit(role.id)} value={text} disabled={busy} onChange={event => { setText(event.target.value); setDirty(true) }} /></label>
        <div className={css.actions}><button type="submit" className={css.primaryButton} disabled={busy || !name.trim() || !text.trim() || !dirty}>{versionId === 'builtin' ? '另存为新版本' : '保存当前版本'}</button><button type="button" className={css.secondaryButton} disabled={busy || dirty || versionId === role.defaultId} onClick={() => void setDefault()}>设为默认</button>{notice && <span role="status">{notice}</span>}</div>
        <button type="button" className={css.textButton} disabled={busy} onClick={() => { if (discard()) { setVersionId('builtin'); setName(role.name + ' 新版本'); setText(selected?.text ?? role.text); setDirty(true); setNotice('') } }}>基于当前版本新建</button>
      </>}
    </form></div>
  </dialog>
}
