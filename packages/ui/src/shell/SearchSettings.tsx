import { useEffect, useState } from 'react'
import type {
  DesktopHostConfiguration,
  SearchSettingsView,
} from '../../../client-bridge/src/desktop-bridge.ts'
import css from './WritingAgentShell.module.css'
import { DEFAULT_SEARCH_LIMIT, MIN_SEARCH_LIMIT, MAX_SEARCH_LIMIT, MAX_RESEARCH_BATCH_QUERIES, type SearchLimits } from '../../../writing-core/src/search-limits.ts'
import { enabledSearchProviders, searchProviderName, type SearchProvider, type SearchProviderFlags } from '../../../writing-core/src/search-providers.ts'
import {
  searchSettingsInput,
  searchSettingsValidation,
  searchSettingsRoute,
} from './search-settings.ts'

export function SearchSettings({ host }: { host: DesktopHostConfiguration | undefined }) {
  const [settings, setSettings] = useState<SearchSettingsView | null>(null)
  const [apiKey, setApiKey] = useState('')
  const [deepseekApiKey, setDeepseekApiKey] = useState('')
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [testing, setTesting] = useState<SearchProvider | null>(null)
  const [verificationErrors, setVerificationErrors] = useState<Partial<Record<SearchProvider, string>>>({})
  const [dirty, setDirty] = useState(false)
  const busy = saving || testing !== null
  const available = host?.searchStatus !== undefined && host.configureSearch !== undefined

  useEffect(() => {
    if (!available) return
    let active = true
    setLoading(true)
    setError(null)
    void host.searchStatus!().then(result => {
      if (active) setSettings(result)
    }).catch(() => {
      if (active) setError('暂时无法读取搜索设置，请稍后重试。')
    }).finally(() => {
      if (active) setLoading(false)
    })
    return () => { active = false }
  }, [available, host])

  if (!available) {
    return <section className={css.searchSettings}>
      <h3 className={css.settingsSectionTitle}>搜索</h3>
      <p className={css.aboutCopy}>外部搜索设置仅在支持该功能的桌面版中可用。当前环境不会读取或保存搜索凭据。</p>
    </section>
  }

  const validation = settings === null ? null : searchSettingsValidation(settings, apiKey, deepseekApiKey)
  const route = settings === null ? [] : searchSettingsRoute(settings)
  const update = (patch: Partial<SearchProviderFlags> & SearchLimits): void => {
    setSettings(current => current === null ? current : { ...current, ...patch })
    setNotice(null)
    setError(null)
    setDirty(true)
  }
  const verify = async (provider: SearchProvider): Promise<SearchSettingsView | undefined> => {
    if (!host.testSearchConnection) return undefined
    setTesting(provider)
    setVerificationErrors(previous => ({ ...previous, [provider]: '' }))
    setSettings(current => current === null ? current : {
      ...current, verification: { ...current.verification, [provider]: undefined },
    })
    try {
      const result = await host.testSearchConnection(provider)
      setSettings(result)
      return result
    } catch {
      setVerificationErrors(previous => ({ ...previous, [provider]: `暂时无法确认 ${searchProviderName(provider)} 是否可用，可以点「验证连接」重试。` }))
      return undefined
    } finally { setTesting(null) }
  }
  const connection = (provider: SearchProvider) => {
    const result = dirty || testing === provider ? undefined : settings?.verification?.[provider]
    return <div className={css.searchConnection}>
      <span className={result?.status === 'available' ? css.searchConnectionAvailable : css.settingHint} role="status">
        {testing === provider ? '正在发送公开测试查询…' : result?.status === 'available' ? '● 已验证可用' : result?.status === 'failed' ? '验证未通过' : '未验证'}
      </span>
      {result && <small className={css.settingHint}>{new Date(result.checkedAt).toLocaleString('zh-CN', { hour12: false })} · {(result.elapsedMs / 1000).toFixed(1)} 秒 · {result.message}</small>}
      {!dirty && verificationErrors[provider] && <small role="alert">{verificationErrors[provider]}</small>}
      <button type="button" className={css.secondaryAction} disabled={busy || dirty || !host.testSearchConnection || (provider === 'tavily' && !settings?.tavilyKeyConfigured) || (provider === 'deepseek' && !settings?.deepseekKeyConfigured)} onClick={() => void verify(provider)}>验证 {searchProviderName(provider)} 连接{provider === 'deepseek' ? '（1次搜索）' : ''}</button>
    </div>
  }
  const save = async (): Promise<void> => {
    if (settings === null || validation !== null) return
    try {
      setSaving(true)
      setError(null)
      setNotice(null)
      const result = await host.configureSearch!(searchSettingsInput(settings, apiKey, deepseekApiKey))
      setSettings(result)
      setDirty(false)
      setApiKey('')
      setDeepseekApiKey('')
      setNotice('搜索设置已保存；已保存不代表服务可用。')
      for (const provider of enabledSearchProviders(result)) await verify(provider)
      if (!result.tavilyEnabled && apiKey.trim()) await verify('tavily')
    } catch (reason) {
      setError(reason instanceof Error && reason.message.length > 0
        ? `搜索设置保存失败：${reason.message}`
        : '搜索设置保存失败，请稍后重试。')
    } finally {
      setSaving(false)
    }
  }

  return <section className={css.searchSettings}>
    <div className={css.searchHeading}>
      <div><h3 className={css.settingsSectionTitle}>搜索</h3><p>查找写作素材和核对公开事实。按下列顺序使用已启用的服务。</p></div>
      <span className={css.searchPrivacyBadge}>凭据不回显</span>
    </div>
    {loading && <p className={css.settingHint} role="status">正在读取搜索设置…</p>}
    {error !== null && <div className={css.editorError} role="alert">{error}</div>}
    {settings !== null && <>
      <div className={css.searchProviderList}>
        <div className={css.searchProviderCard}>
          <label className={css.searchProviderToggle}>
            <span className={css.searchProviderCopy}><strong>Parallel</strong><small>无需 Key，默认启用，优先搜索。有服务限额。</small></span>
            <input type="checkbox" role="switch" aria-label="启用 Parallel 搜索" checked={settings.parallelEnabled} disabled={busy} onChange={event => update({ parallelEnabled: event.target.checked })} />
          </label>
          {connection('parallel')}
        </div>
        <div className={css.searchProviderCard}>
          <label className={css.searchProviderToggle}>
            <span className={css.searchProviderCopy}><strong>Keenable</strong><small>无需 Key，按 IP 共享服务限额。默认关闭。</small></span>
            <input type="checkbox" role="switch" aria-label="启用 Keenable 搜索" checked={settings.keenableEnabled ?? false} disabled={busy} onChange={event => update({ keenableEnabled: event.target.checked })} />
          </label>
          {connection('keenable')}
        </div>
        <div className={css.searchProviderCard}>
          <label className={css.searchProviderToggle}>
            <span className={css.searchProviderCopy}><strong>DeepSeek</strong><small>使用独立的搜索 API Key，按成功搜索请求计费。</small></span>
            <input type="checkbox" role="switch" aria-label="启用 DeepSeek 搜索" checked={settings.deepseekEnabled ?? false} disabled={busy} onChange={event => update({ deepseekEnabled: event.target.checked })} />
          </label>
          <label className={css.formField}><span>DeepSeek 搜索 API Key</span><input aria-label="DeepSeek 搜索 API Key" type="password" autoComplete="new-password" value={deepseekApiKey} disabled={busy} onChange={event => { setDeepseekApiKey(event.target.value); setNotice(null); setError(null); setDirty(true) }} placeholder={settings.deepseekKeyConfigured ? '已配置，留空保留现有 Key' : '输入 DeepSeek 官方 API Key'} />
            <small className={css.settingHint}>{settings.deepseekKeyConfigured ? '已保存独立搜索凭据，不回显密钥。' : '默认关闭，不自动复用或读取写作模型的 Key。'}</small></label>
          {connection('deepseek')}
        </div>
        <div className={css.searchProviderCard}>
          <label className={css.searchProviderToggle}>
            <span className={css.searchProviderCopy}><strong>Tavily</strong><small>需要 API Key，用量按账户套餐计费。</small></span>
            <input type="checkbox" role="switch" aria-label="启用 Tavily 搜索" checked={settings.tavilyEnabled} disabled={busy} onChange={event => update({ tavilyEnabled: event.target.checked })} />
          </label>
          <label className={css.formField}><span>Tavily API Key</span><input aria-label="Tavily API Key" type="password" autoComplete="new-password" value={apiKey} disabled={busy} onChange={event => { setApiKey(event.target.value); setNotice(null); setError(null); setDirty(true) }} placeholder={settings.tavilyKeyConfigured ? '已配置，留空保留现有 Key' : '输入 Tavily API Key'} />
            <small className={css.settingHint}>{settings.tavilyKeyConfigured ? '已保存 Key；页面不会读回密钥原文。' : '尚未配置 Key。'}</small></label>
          {connection('tavily')}
        </div>
      </div>

      {route.length > 0 && <div className={css.searchRouteNotice} role="status"><strong>搜索顺序</strong><span>{route.join(' → ')}。请求失败或没有结果时，尝试下一个已启用的服务。</span></div>}
      <p className={css.settingHint}>连接验证会向所选服务发送固定公开查询“中华人民共和国成立日期 1949年10月1日”，不读取你的文章；DeepSeek 每次成功验证消耗一次计费搜索请求，Tavily 每次验证消耗一次 basic 搜索用量。点击“保存并验证”会测试已启用服务，价格和额度以官方账户为准。DeepSeek 检索词最多128个字符，默认只取5条摘要，不额外调用付费 Fetch。可用标记仅代表本次启动中最近一次验证，修改配置或重启后需重新验证。</p>
      <fieldset className={css.searchLimits}>
        <legend>查询次数</legend>
        {([['researchSearchLimit', '写前研究'], ['supplementSearchLimit', '写前补查'], ['searchLimit', '终稿事实核查']] as const).map(([key, label]) =>
          <label className={css.formField} key={key}><span>{label}</span><input aria-label={label} type="number"
            min={MIN_SEARCH_LIMIT} max={key === 'researchSearchLimit' ? MAX_RESEARCH_BATCH_QUERIES : MAX_SEARCH_LIMIT} step={1} disabled={busy}
            value={Number.isNaN(settings[key]) ? '' : Math.min(settings[key] ?? DEFAULT_SEARCH_LIMIT, key === 'researchSearchLimit' ? MAX_RESEARCH_BATCH_QUERIES : MAX_SEARCH_LIMIT)}
            onChange={event => update({ [key]: event.target.value === '' ? NaN : Math.min(Number(event.target.value), key === 'researchSearchLimit' ? MAX_RESEARCH_BATCH_QUERIES : MAX_SEARCH_LIMIT) })} /></label>
        )}
        <small className={css.settingHint}>写前研究最多并行查 4 个词，已有材料够用时可少查。90 秒内用已有摘录交台账，未查到的内容记入备注。写前补查的次数供安排批次。缓存、重复词和重试不增加独立查询数。</small>
      </fieldset>
      <p className={css.settingHint}>查询已发出但没有结果或响应超时，仍记为一次实际查询。服务回退和 Parallel 握手产生的额外 HTTP 请求不增加独立次数。单 HTTP 最多 20 秒、单服务最多 30 秒、整次检索含回退最多 60 秒。</p>
      <p className={css.settingHint}>启用搜索后，写作任务可以自动发送公开检索词。请勿将私人或客户机密作为检索内容。具体检索词、服务、耗时与结果可在运行记录查看。关闭全部服务后，任务仅使用已有材料与模型复核。公开 HTTP 和 HTTPS 来源均可读取。已保存的历史核查结果不会自动更新。</p>
      {route.length === 0 && <div className={css.searchWarning} role="status"><strong>未启用外部搜索</strong><span>仅由大模型结合已有材料和自身知识再做一次事实性核查，未联网验证。文章仍可能存在事实性错误，请注意核对重要信息。</span></div>}
      {settings.credentialPersistence === 'session' && (settings.tavilyKeyConfigured || settings.deepseekKeyConfigured) && <div className={css.searchWarning} role="status"><strong>搜索 Key 仅本次启动可用</strong><span>部分搜索凭据未能保存至系统凭据库，重启桌面应用后可能需重新填写。</span></div>}
      {validation !== null && <p className={css.searchValidation} role="alert">{validation}</p>}
      {notice !== null && <p className={css.providerNotice} role="status">{notice}</p>}
      <div className={css.searchActions}><span className={css.settingHint}>API Key 留空会保留已有凭据，不会从桌面端读回。</span><button className={css.primaryAction} type="button" disabled={busy || validation !== null} onClick={() => void save()}>{testing ? '正在验证连接…' : saving ? '正在保存…' : '保存并验证搜索设置'}</button></div>
    </>}
  </section>
}
