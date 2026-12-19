import { useEffect, useRef, useState } from 'react'
import clsx from 'clsx'
import type { DesktopHostConfiguration, DesktopProviderConnectionResultView, DesktopProviderSetupInput, DesktopProviderStatusView, DesktopSavedProviderView } from '../../../client-bridge/src/desktop-bridge.ts'
import { PROVIDER_PRESETS, PREFERRED_PROVIDER_PRESETS, PROVIDER_PROTOCOL_LABELS, PROVIDER_CHANNELS, providerRegionLabel, providerProductLabel, applyProviderPreset, identifyProviderPreset, RESPONSES_PREFERRED_OVER_CHAT, type ProviderPreset } from '../../../client-bridge/src/provider-presets.ts'
import { commandErrorMessage, normalizeProviderSetup, providerConnectionMessage, setupErrorMessage } from './onboarding.ts'
import { PlusIcon, TrashIcon } from './Icons.tsx'
import css from './WritingAgentShell.module.css'
import { ModelGroupSettings, NextPromptModelSettings } from './ModelGroupSettings.tsx'
import type { GroupModelSelection, ModelGroupSelections, NextPromptSettings } from '../../../client-bridge/src/model-groups.ts'
import type { RecoverableRunSummary } from '../../../client-bridge/src/protocol.ts'

const emptyForm = (): DesktopProviderSetupInput => ({ profileId: null, displayName: '',
  kind: 'openai_compatible', providerId: 'custom', baseURL: '', model: '', tools: 'supported',
  usage: 'reported', apiKey: '', persistence: 'system' })

const connectionKey = (profileId: string, model: string) => JSON.stringify([profileId, model])

// Static catalog grouping for the provider dropdown; never depends on state.
const presetGroups: [string, ProviderPreset[]][] = []
for (const item of PREFERRED_PROVIDER_PRESETS) {
  const existing = presetGroups.find(group => group[0] === item.offering.provider)
  if (existing) existing[1].push(item)
  else presetGroups.push([item.offering.provider, [item]])
}

export function ProviderSettings({ host, connectionTarget }: { host: DesktopHostConfiguration | undefined;
  connectionTarget?: NonNullable<RecoverableRunSummary['interruption']>['connectionTarget'] }) {
  const [status, setStatus] = useState<DesktopProviderStatusView | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [editing, setEditing] = useState(false)
  const [mode, setMode] = useState<'preset' | 'custom'>('preset')
  const [presetId, setPresetId] = useState('')
  const [form, setForm] = useState(emptyForm)
  const [models, setModels] = useState<string[]>([''])
  const [selectedModel, setSelectedModel] = useState(0)
  const [catalog, setCatalog] = useState<readonly string[]>([])
  const [choices, setChoices] = useState<Record<string, string>>({})
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [promptError, setPromptError] = useState<string | null>(null)
  const [connectionResults, setConnectionResults] = useState<Record<string, DesktopProviderConnectionResultView>>({})
  const [checkingKey, setCheckingKey] = useState(false)
  const [changePreset, setChangePreset] = useState(false)
  const editRequest = useRef(0)
  const editorRef = useRef<HTMLFieldSetElement>(null)
  const connectionButton = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    let active = true
    if (!host) { setLoading(false); return }
    void host.providerStatus('summary').then(value => { if (active) setStatus(value) })
      .catch(() => { if (active) setError('模型配置读取失败，请重新打开设置。') })
      .finally(() => { if (active) setLoading(false) })
    return () => { active = false; editRequest.current++ }
  }, [host])

  // The editor renders inline below the saved-profile list; bring it into view.
  useEffect(() => {
    if (editing) editorRef.current?.scrollIntoView({ block: 'start' })
  }, [editing])

  const profiles = status?.profiles ?? []
  const matches = connectionTarget ? profiles.filter(profile => profile.providerId === connectionTarget.provider &&
    profile.models.includes(connectionTarget.model) && (!connectionTarget.profileId || profile.profileId === connectionTarget.profileId)) : []
  const targetId = matches.length === 1 ? matches[0]?.profileId : undefined
  useEffect(() => {
    if (targetId) {
      connectionButton.current?.focus({ preventScroll: true })
      connectionButton.current?.scrollIntoView({ block: 'nearest' })
    }
  }, [targetId])
  const existing = profiles.find(profile => profile.profileId === form.profileId)
  const preset = PROVIDER_PRESETS.find(item => item.id === presetId)
  const matchesPreset = preset?.kind === form.kind && preset.baseURL === form.baseURL.trim().replace(/\/+$/u, '')
  const presetModels = mode === 'preset' && matchesPreset ? preset?.modelExamples ?? [] : []
  const suggestedModels = [...new Set([...catalog, ...presetModels])]
  const canReuseKey = existing?.configured === true && existing.kind === form.kind &&
    existing.baseURL.replace(/\/+$/u, '') === form.baseURL.trim().replace(/\/+$/u, '')
  const update = (patch: Partial<DesktopProviderSetupInput>) => { setForm(current => ({ ...current, ...patch })); setError(null) }

  const openEditor = (profile?: DesktopSavedProviderView) => {
    const request = ++editRequest.current
    setCheckingKey(false)
    setChangePreset(false)
    setError(null); setNotice(null); setCatalog([]); setEditing(true)
    if (!profile) {
      setForm(emptyForm()); setModels(['']); setSelectedModel(0); setMode('preset'); setPresetId(''); return
    }
    setForm({ profileId: profile.profileId, displayName: profile.displayName, providerId: profile.providerId,
      baseURL: profile.baseURL, kind: profile.kind, model: profile.model, tools: profile.tools,
      usage: profile.usage, apiKey: '', persistence: profile.credentialPersistence === 'session' ? 'session' : 'system' })
    setModels([...profile.models]); setSelectedModel(Math.max(0, profile.models.indexOf(profile.model)))
    const id = identifyProviderPreset(profile)
    setPresetId(id === 'custom' ? '' : id); setMode(id === 'custom' ? 'custom' : 'preset')
    if (host) {
      setCheckingKey(true)
      void host.providerDetails(profile.profileId).then(detail => {
        if (editRequest.current !== request) return
        setStatus(current => current ? { ...current, profiles: (current.profiles ?? []).map(p => p.profileId === detail.profileId ? detail : p) } : current)
        setForm(current => ({ ...current, persistence: detail.credentialPersistence === 'session' ? 'session' : 'system' }))
      }).catch(reason => {
        if (editRequest.current === request) setError(explain(reason, '已保存的 Key 检查失败，可以重新填写 Key 后保存。'))
      }).finally(() => { if (editRequest.current === request) setCheckingKey(false) })
    }
  }

  const choosePreset = (id: string) => {
    const next = applyProviderPreset(form, id)
    setForm({ ...next, displayName: PROVIDER_PRESETS.find(item => item.id === id)?.offering.provider ?? '' })
    setPresetId(id); setModels(['']); setSelectedModel(0); setCatalog([]); setError(null)
  }

  const explain = (reason: unknown, fallback: string) => {
    const copy = commandErrorMessage(reason, '')
    return copy || setupErrorMessage(reason, fallback)
  }

  const save = async () => {
    if (!host) return
    setError(null); setNotice(null)
    let savedModel: string | null = null
    try {
      const input = normalizeProviderSetup({ ...form, models, model: models[selectedModel] ?? '' })
      setBusy(true)
      editRequest.current++; setCheckingKey(false)
      const saved = await host.configureProvider(input)
      savedModel = input.model
      setStatus(saved); setChoices({}); setConnectionResults({}); setEditing(false); setForm(emptyForm())
      setNotice(`配置已保存，正在验证 ${input.model}…`)
      if (!saved.activeProfileId) throw Error('PROVIDER_PROFILE_NOT_FOUND')
      const result = await host.testProviderConnection({ profileId: saved.activeProfileId, model: input.model })
      setConnectionResults({ [connectionKey(saved.activeProfileId, input.model)]: result })
      setStatus(await host.providerStatus('summary'))
      if (result.ok && result.tools === 'supported') {
        setNotice(`${input.model} 已通过验证，可在上方选择。`)
      } else {
        setNotice(`已保存 ${input.model} 的配置。`)
        setError(`配置已保存。${providerConnectionMessage(result).text}`)
      }
    } catch (reason) {
      setNotice(savedModel ? `已保存 ${savedModel} 的配置。` : null)
      setError(explain(reason, savedModel ? '暂未确认连接是否通过验证，请点「验证连接」再试。' : '模型配置未保存，请重试。'))
    }
    finally { setBusy(false) }
  }

  const testConnection = async (target: GroupModelSelection) => {
    if (!host) return
    setBusy(true); setError(null); setNotice(null)
    try {
      const result = await host.testProviderConnection(target)
      setConnectionResults(current => ({ ...current, [connectionKey(target.profileId, target.model)]: result }))
      setStatus(await host.providerStatus('summary'))
      if (result.ok && result.tools === 'supported') setNotice(`${target.model} 已通过验证，可在上方选择。`)
      else setError(providerConnectionMessage(result).text)
    } catch (reason) { setError(explain(reason, '连接验证失败')) }
    finally { setBusy(false) }
  }

  const saveGroups = async (groups: ModelGroupSelections) => {
    if (!host?.configureModelGroups) return
    setBusy(true); setError(null); setNotice(null)
    try {
      setStatus(await host.configureModelGroups(groups))
      setNotice('分组模型已保存，下次启动或继续任务时生效。')
    } catch (reason) { setError(explain(reason, '分组模型未保存，请重新选择已验证的模型。')) }
    finally { setBusy(false) }
  }

  const savePrediction = async (settings: NextPromptSettings) => {
    if (!host?.configureNextPrompt) return
    setBusy(true); setPromptError(null); setNotice(null); setError(null)
    try {
      const nextPrompt = await host.configureNextPrompt(settings)
      setStatus(current => current && { ...current, nextPrompt })
    } catch (reason) { setPromptError(commandErrorMessage(reason, '指令预测设置未保存，仍沿用原设置。请稍后重试。')) }
    finally { setBusy(false) }
  }

  const loadModels = async () => {
    if (!host) return
    setBusy(true); setError(null); setNotice(null)
    try {
      const items = await host.listProviderModels({ ...form, model: models[selectedModel]?.trim() || 'catalog-probe' })
      setCatalog(items)
      const first = items[0]
      if (first === undefined) {
        setNotice('服务商没有返回可用模型列表，请手动填写模型 ID。')
      } else {
        const autoFill = !models[selectedModel]?.trim()
        if (autoFill) setModels(current => current.map((value, i) => i === selectedModel ? first : value))
        setNotice(autoFill
          ? `已获取 ${items.length} 个模型，已填入 ${first}。点击下方模型标签可直接换用。`
          : `已获取 ${items.length} 个模型。点击下方模型标签可填入当前选中的模型行，也可以手动填写。`)
      }
    } catch (reason) { setError(explain(reason, '模型目录读取失败，可以手动填写模型 ID。')) }
    finally { setBusy(false) }
  }

  return <div className={css.providerSettings}>
    <div className={css.providerTitleRow}><h3 className={css.settingsSectionTitle}>模型</h3>
      {host && <button type="button" className={css.secondaryAction} onClick={() => { void host.revealProviderConfig().catch(() => setError('无法打开配置文件位置')) }}>打开配置文件</button>}
    </div>
    <p className={css.providerLead}>{editing
      ? (existing ? `编辑 ${existing.displayName} 的连接、Key 和模型。` : '添加供应商和 API Key，再验证需要使用的模型。')
      : '从已验证的模型里，为三档角色各选一个。'}</p>
    <p className={css.settingHint}>已有会话下次继续时使用新配置。请在任务结束或停止后调整。</p>
    {!host ? <p className={css.aboutCopy}>请在桌面版中添加和切换模型。</p> : <>
      {connectionTarget && status && <p className={css.settingHint}>{targetId
        ? `已定位到刚才使用的模型 ${connectionTarget.model}。点击「验证连接」可单独测试。`
        : `刚才使用的模型是 ${connectionTarget.model}。请从当前配置中选择要验证的连接。`}</p>}
      {loading && <p role="status">正在读取模型配置…</p>}
      {status && host.configureModelGroups && <ModelGroupSettings status={status} busy={busy || loading} onChange={groups => void saveGroups(groups)} />}
      {status && host.configureNextPrompt && <NextPromptModelSettings status={status} busy={busy || loading} onChange={settings => void savePrediction(settings)} />}
      {promptError && <div className={css.editorError} role="alert">{promptError}</div>}
      <div className={css.providerList} aria-label="已保存的模型供应商">
        {profiles.map(profile => {
          const identity = PROVIDER_PRESETS.find(item => item.id === identifyProviderPreset(profile))
          const model = choices[profile.profileId] ?? (profile.profileId === targetId && connectionTarget ? connectionTarget.model : profile.model)
          const connectionResult = connectionResults[connectionKey(profile.profileId, model)]
          const failedVerification = connectionResult?.ok === false
          const verified = !failedVerification && !(profile.credentialChecked === true && !profile.configured) && Boolean(profile.verifiedModels?.[model] ?? (model === profile.model ? profile.verifiedAt : null))
          return <section className={css.providerCard} key={profile.profileId}>
            <div className={css.providerCardHeading}>
              <div className={css.providerIdentity}><strong>{profile.displayName}</strong>
                <span className={clsx(css.providerDot, verified && css.providerDotReady)} aria-label={failedVerification ? '连接验证未通过' : verified ? '连接已验证' : profile.credentialChecked === false ? '配置已保存，Key 尚未检查' : profile.configured ? '已保存 Key' : '需要填写 Key'} />
              </div>
              <button type="button" className={css.secondaryAction} disabled={busy} onClick={() => openEditor(profile)} aria-label={`编辑 ${profile.displayName}`}>编辑</button>
            </div>
            <p className={css.settingHint} aria-label={`${profile.displayName} 的配置类型`}>{identity
              ? `预设参考：${providerRegionLabel(identity.offering)} · ${providerProductLabel(identity.offering)} · ${PROVIDER_CHANNELS[identity.offering.channel]}`
              : '自定义连接 · 地区 / 套餐未确认'} · {PROVIDER_PROTOCOL_LABELS[profile.kind]}</p>
            {identity && ['shared', 'token', 'coding', 'agent', 'step', 'subscription'].includes(identity.offering.product) && <p className={css.settingHint}>套餐与扣费方式以 Key 的实际权益为准，未通过连接验证核实。</p>}
            <div className={css.providerModelChoice}>
              <label className={css.formField}><span>模型</span><select aria-label={`${profile.displayName} 的模型`} value={model}
                onChange={event => { setChoices(current => ({ ...current, [profile.profileId]: event.target.value })); setNotice(null); setError(null) }} disabled={busy}>
                {profile.models.map(id => <option value={id} key={id}>{id}</option>)}
              </select></label>
              <button type="button" ref={profile.profileId === targetId ? connectionButton : undefined} className={css.providerCustomize} disabled={busy} onClick={() => void testConnection({ profileId: profile.profileId, model })}>验证连接</button>
            </div>
            <p className={css.settingHint}>{failedVerification ? `${model} · ${providerConnectionMessage(connectionResult).text}` : verified ? `${model} · 已验证通过` : profile.credentialChecked === false ? `${model} · 尚未验证，可点击验证连接` : !profile.configured ? '未找到可用 Key，请点击编辑补充。' : 'Key 已保存 · 此模型连接尚未验证'}{profile.credentialPersistence === 'session' ? ' · Key 仅本次启动可用' : ''}</p>
          </section>
        })}
      </div>
      {notice && <p className={css.providerNotice} role="status">{notice}</p>}
      {error && !editing && <div className={css.editorError} role="alert">{error}</div>}
      {!editing && <button type="button" className={css.addProviderButton} disabled={busy || loading} onClick={() => openEditor()}><PlusIcon />添加模型供应商</button>}
      {editing && <>
        {error && <div className={css.editorError} role="alert">{error}</div>}
        <fieldset ref={editorRef} className={css.providerEditor} disabled={busy}>
          <legend className={css.srOnly}>{existing ? '编辑模型供应商' : '添加模型供应商'}</legend>
          <div className={css.providerTabs} role="tablist" aria-label="供应商配置方式">
            <button type="button" role="tab" aria-selected={mode === 'preset'} onClick={() => setMode('preset')}>预置模型供应商</button>
            <button type="button" role="tab" aria-selected={mode === 'custom'} onClick={() => setMode('custom')}>自定义模型 API</button>
          </div>
          <p className={css.providerIntro}>{mode === 'preset' ? '先按购买页面核对国内 / 国际站和套餐，再选择接口协议，填写该账号的 Key 和模型 ID。' : '连接中转服务或自部署模型，填写服务地址、协议和模型 ID。'}</p>
          {mode === 'preset' && <>{form.profileId !== null && !changePreset
            ? <div className={css.providerPresetInfo} aria-label="当前供应商预设">
                <strong>{preset ? preset.label : '自定义连接'}</strong>
                <p className={css.settingHint}>正在编辑已保存的配置，直接修改下面的 Key、模型和显示名称即可；只有更换供应商时才需要展开预设目录。</p>
                <button type="button" className={css.secondaryAction} onClick={() => setChangePreset(true)}>更换供应商预设</button>
              </div>
            : <label className={css.formField}><span>供应商</span>
                <select aria-label="选择预置供应商" value={presetId} onChange={event => { if (event.target.value !== '') choosePreset(event.target.value) }}>
                  <option value="" disabled={presetId !== ''}>请选择供应商…</option>
                  {presetGroups.map(([provider, items]) => <optgroup key={provider} label={provider}>
                    {items.map(item => <option key={item.id} value={item.id}>{item.label} · {PROVIDER_PROTOCOL_LABELS[item.kind]}</option>)}
                  </optgroup>)}
                </select></label>}
          {preset && <div className={css.providerPresetInfo} aria-label="预设连接信息">
            <p className={css.settingHint}>当前配置 · 切换上面的供应商下拉框才会更改下面的配置。</p>
            {Object.hasOwn(RESPONSES_PREFERRED_OVER_CHAT, preset.id) && <p className={css.settingHint}>此配置使用已保存的 Chat Completions 协议，继续保留；不会自动迁移到 Responses。</p>}
            {matchesPreset ? <><strong>{preset.offering.provider}</strong><dl>
              <div><dt>账号地区</dt><dd>{providerRegionLabel(preset.offering)}</dd></div>
              <div><dt>服务 / 套餐</dt><dd>{providerProductLabel(preset.offering)}</dd></div>
              <div><dt>接入渠道</dt><dd>{PROVIDER_CHANNELS[preset.offering.channel]}</dd></div>
            </dl></> : <strong>已自定义连接，地区与套餐归属未确认</strong>}
            <dl><div><dt>API 协议</dt><dd>{PROVIDER_PROTOCOL_LABELS[form.kind]}</dd></div>
              <div><dt>请求地址</dt><dd>{form.baseURL}</dd></div></dl>
            <p className={css.settingHint}>{matchesPreset ? preset.note : '当前地址已不同于所选预设。请自行核对协议与 Key，不再使用该预设的套餐说明和模型目录。'}</p>
          </div>}
          <details className={css.advancedSettings}><summary>通用 API、套餐和协议有什么区别？</summary>
            <p className={css.settingHint}>通用 API 通常按用量或平台额度计费；Coding Plan、Token Plan 等按各自套餐权益计费，不能把网页会员当作 API 额度。Chat Completions、Responses、Messages 是请求格式，不是套餐名称。</p>
            <p className={css.settingHint}>国内 / 国际标识用于区分账号入口，不承诺数据存储位置。套餐可能限制应用范围，请核对官方规则；连接成功不代表一定扣套餐额度。未列出的地区、业务空间或专属网关请用自定义配置，不会自动切换到其他地址。</p>
            <p className={css.settingHint}>KAT-Coder 需要账号专属接入点 ID，目前未做一键预设；Azure 资源模板与 OAuth 登录也不等同于普通 API Key 配置。</p>
          </details></>}
          <label className={css.formField}><span>显示名称</span><input aria-label="供应商显示名称" value={form.displayName ?? ''} placeholder="例如：我的 MiniMax" onChange={event => update({ displayName: event.target.value })} /></label>
          {mode === 'custom' && <div className={css.providerTransport}>
            <label className={css.formField}><span>API 地址</span><input aria-label="API 地址" value={form.baseURL} placeholder="填写 HTTP 或 HTTPS 基础地址" onChange={event => update({ baseURL: event.target.value, apiKey: '' })} /></label>
            <label className={css.formField}><span>API 协议</span><select aria-label="API 协议" value={form.kind} onChange={event => update({ kind: event.target.value as DesktopProviderSetupInput['kind'], apiKey: '' })}>
              <option value="openai_compatible">OpenAI Chat Completions</option><option value="openai_responses">OpenAI Responses</option><option value="anthropic_compatible">Anthropic Messages</option>
            </select></label>
          </div>}
          <label className={css.formField}><span>API Key</span><input aria-label="API Key" type="password" autoComplete="new-password" value={form.apiKey} onChange={event => update({ apiKey: event.target.value })}
            placeholder={canReuseKey ? '已保存，留空可继续使用；输入新 Key 可替换' : matchesPreset && preset?.id === 'magpie' ? '本机填写 magpie；共享网关填写网关 Key' : '输入此供应商的 API Key'} />
            <small className={css.settingHint}>{canReuseKey ? '修改模型名称不需要重新填写 Key。' : 'Key 优先保存在 Windows 凭据管理器，不会显示在配置文件中。'}</small></label>
          {checkingKey && <p className={css.settingHint} role="status">正在检查此供应商已保存的 Key，其他设置可以先编辑…</p>}
          <details className={css.advancedSettings}>
            <summary>自定义设置</summary>
            <div className={css.providerTransport}>
              <label className={css.formField}><span>配置标识</span><input aria-label="配置标识" value={form.providerId} placeholder="例如：my-provider" onChange={event => update({ providerId: event.target.value })} /></label>
              {mode === 'preset' && <><label className={css.formField}><span>API 地址</span><input aria-label="API 地址" value={form.baseURL} onChange={event => update({ baseURL: event.target.value, apiKey: '' })} /></label>
                <button type="button" className={css.providerCustomize} onClick={() => setMode('custom')}>修改协议或使用自定义 API</button></>}
            </div>
          </details>
          <div className={css.providerModelsHeader}><div><strong>模型目录</strong><p className={css.settingHint}>填写完整模型 ID，再勾选保存时要验证的模型。</p></div>
            <button type="button" className={css.providerCustomize} disabled={!form.baseURL || (!canReuseKey && !form.apiKey)} onClick={() => void loadModels()}>获取可用模型</button></div>
          {presetModels.length > 0 && <p className={css.settingHint}>输入框提供收录时的模型 ID 示例，可直接填写其他 ID；示例不代表你的账号已开通，不会自动选中。</p>}
          {catalog.length > 0 && <div className={css.providerModelChips} aria-label="服务商返回的可用模型">
            {catalog.slice(0, 8).map(id => <button type="button" key={id} className={css.providerModelChip}
              onClick={() => { setModels(current => current.map((value, i) => i === selectedModel ? id : value)); setError(null) }}>{id}</button>)}
          </div>}
          <datalist id="provider-model-catalog">{suggestedModels.map(id => <option key={id} value={id} />)}</datalist>
          <div className={css.providerModelRows}>{models.map((id, index) => <div className={css.providerModelRow} key={index}>
            <input type="radio" name="provider-current-model" aria-label={`保存时验证第 ${index + 1} 个模型`} checked={selectedModel === index} onChange={() => setSelectedModel(index)} />
            <input aria-label={`模型 ID ${index + 1}`} list="provider-model-catalog" value={id} placeholder={preset?.modelHint ?? '例如：服务商控制台中的模型 ID'}
              onChange={event => setModels(current => current.map((value, i) => i === index ? event.target.value : value))} />
            <button type="button" className={css.miniButton} aria-label={`移除第 ${index + 1} 个模型`} disabled={models.length === 1} onClick={() => {
              setModels(current => current.filter((_, i) => i !== index)); setSelectedModel(current => current === index ? 0 : current > index ? current - 1 : current)
            }}><TrashIcon /></button>
          </div>)}</div>
          <button type="button" className={clsx(css.secondaryAction, css.providerAddModel)} onClick={() => setModels(current => [...current, ''])} disabled={models.length >= 100}><PlusIcon />添加模型</button>
          <p className={css.settingHint}>保存后会发送一条最小请求来验证连接，可能产生少量模型费用。正在生成回复时，请先停止或等本轮结束再切换。</p>
          {checkingKey && !form.apiKey && <p className={css.settingHint} role="status">正在检查已保存的 Key，完成后才能保存；输入新 Key 可立即保存。</p>}
          <div className={css.providerEditorActions}><button type="button" className={css.secondaryAction} onClick={() => { editRequest.current++; setCheckingKey(false); setEditing(false); setForm(emptyForm()); setError(null) }}>取消</button>
            <button type="button" className={css.primaryAction} disabled={checkingKey && !form.apiKey} onClick={() => void save()}>{busy ? '正在保存并验证连接…' : '保存并验证连接'}</button></div>
        </fieldset></>}
      {busy && <p className={css.settingHint} role="status">正在处理模型配置，请稍候…</p>}
    </>}
  </div>
}
