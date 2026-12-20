import type { DesktopProviderStatusView } from '../../../client-bridge/src/desktop-bridge.ts'
import { DEFAULT_MODEL_GROUPS, DEFAULT_NEXT_PROMPT_SETTINGS, MODEL_GROUPS, NEXT_PROMPT_BUDGET, type GroupModelSelection, type ModelGroupSelections, type NextPromptSettings } from '../../../client-bridge/src/model-groups.ts'
import css from './WritingAgentShell.module.css'

const selectionKey = (selection: GroupModelSelection | null) => selection ? JSON.stringify([selection.profileId, selection.model]) : ''

function verifiedChoices(status: DesktopProviderStatusView) {
  return (status.profiles ?? []).flatMap(profile => {
    const verified = profile.verifiedModels ?? (profile.verifiedAt ? { [profile.model]: profile.verifiedAt } : {})
    if (profile.tools !== 'supported' || (profile.credentialChecked === true && !profile.configured)) return []
    return profile.models.filter(model => Object.hasOwn(verified, model)).map(model => ({
      value: { profileId: profile.profileId, model }, label: `${profile.displayName} / ${model}`,
    }))
  })
}

export function NextPromptModelSettings({ status, busy, onChange }: {
  status: DesktopProviderStatusView; busy: boolean; onChange: (settings: NextPromptSettings) => void
}) {
  const settings = status.nextPrompt ?? DEFAULT_NEXT_PROMPT_SETTINGS
  const choices = verifiedChoices(status)
  const balanced = status.modelGroups?.planning ?? null
  const following = choices.find(choice => selectionKey(choice.value) === selectionKey(balanced))
  const selected = selectionKey(settings.selection)
  const unavailable = settings.selection && !choices.some(choice => selectionKey(choice.value) === selected)
  return <section className={css.modelGroups} aria-label="下一步指令预测">
    <div className={css.providerTitleRow}>
      <h3 className={css.settingsSectionTitle}>下一步指令预测</h3>
      <label className={css.promptToggle}>
        <span>{settings.enabled ? '已开启' : '已关闭'}</span>
        <input type="checkbox" role="switch" aria-label="开启下一步指令预测" checked={settings.enabled} disabled={busy}
          onChange={event => onChange({ ...settings, enabled: event.target.checked })} />
      </label>
    </div>
    <p className={css.settingHint}>全知之眼会在空白输入框里提示你可能想说的话。按 Tab 填入，编辑后由你发送。可在「角色提示词」里调整它的写法。</p>
    <label className={css.formField}><span>预测模型</span>
      <select aria-label="指令预测模型" value={selected} disabled={busy || (!choices.length && !selected)}
        onChange={event => {
          const selection = choices.find(choice => selectionKey(choice.value) === event.target.value)?.value ?? null
          onChange({ ...settings, selection })
        }}>
        <option value="">跟随均衡模型 · {following?.label ?? (balanced ? '当前不可用' : '尚未分配')}</option>
        {unavailable && <option disabled value={selected}>{settings.selection?.model} · 不可用，请重新验证或选择</option>}
        {choices.map(choice => <option key={selectionKey(choice.value)} value={selectionKey(choice.value)}>{choice.label}</option>)}
      </select>
    </label>
    <p className={css.settingHint}>预测会使用本篇的近期对话、写作偏好和稿件片段。每次最多输出 {NEXT_PROMPT_BUDGET.maxOutputTokens} Token，整轮最多等待 {NEXT_PROMPT_BUDGET.timeoutMs / 1000} 秒。仅在回复被截断时精简内容重试 1 次，两次请求都可能计费。可在「运行记录」查看结果和用量。</p>
  </section>
}

export function ModelGroupSettings({ status, busy, onChange }: {
  status: DesktopProviderStatusView; busy: boolean; onChange: (groups: ModelGroupSelections) => void
}) {
  const groups = status.modelGroups ?? DEFAULT_MODEL_GROUPS
  const choices = verifiedChoices(status)
  return <section className={css.modelGroups} aria-label="角色模型分配">
    <h3 className={css.settingsSectionTitle}>角色模型分配</h3>
    <p className={css.settingHint}>给三档各选一个已验证的模型，可以三档都选同一个。</p>
    {choices.length === 1 && MODEL_GROUPS.some(({ id }) => selectionKey(groups[id]) !== selectionKey(choices[0]!.value)) &&
      <button type="button" className={css.secondaryAction} disabled={busy} onClick={() => {
        const model = choices[0]!.value
        onChange({ writing: model, planning: model, review: model })
      }}>三档都用 {choices[0]!.label}</button>}
    {MODEL_GROUPS.map(group => {
      const selection = groups[group.id]
      const value = selectionKey(selection)
      const unavailable = selection && !choices.some(choice => selectionKey(choice.value) === value)
      return <div className={css.modelGroupRow} key={group.id}>
        <label className={css.formField}><span>{group.label}</span>
          <select aria-label={`${group.label}模型`} aria-describedby={`model-group-${group.id}-hint`} value={value} disabled={busy || choices.length === 0}
            onChange={event => {
              const selected = choices.find(choice => selectionKey(choice.value) === event.target.value)?.value
              if (selected) onChange({ ...groups, [group.id]: selected })
            }}>
            <option value="" disabled>请选择模型</option>
            {unavailable && <option value={value} disabled>{selection.model} · 不可用，请重新验证或选择</option>}
            {choices.map(choice => <option key={selectionKey(choice.value)} value={selectionKey(choice.value)}>{choice.label}</option>)}
          </select>
        </label>
        <p className={css.settingHint} id={`model-group-${group.id}-hint`}>{group.advice}</p>
        <ul className={css.modelGroupRoles} aria-label={`${group.label}档角色`}>
          {group.roles.map(([name, role]) => <li key={name}><strong>{name}</strong>（{role}）</li>)}
        </ul>
      </div>
    })}
    <p className={css.settingHint}>在下方供应商中点击「验证连接」，通过后即可分配。三档配齐后可以开始或继续写作。</p>
  </section>
}
