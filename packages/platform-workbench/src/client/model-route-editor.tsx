/** 模型路由编辑面（平台设置 · 执行模型）。
 *
 *  与官方 WebUI 的 Models 页一致：配置单位是**完整 provider 路由**——协议（api）、端点（baseURL）、
 *  API key、模型清单。保存时写凭据 + 写宿主 llm-pi-ai providers + 派生目录回控制面，
 *  原生会话菜单与工作台「执行模型」选择因此一致。
 *
 *  失败一律照实说：控制面拒绝、宿主拒绝、凭据缺失都原样显示，绝不谎报成功。
 */
import { useEffect, useState } from 'react'
import type { ModelRouteDraft, WorkbenchApi } from '../api.js'
import { errorText } from '../api.js'

/** 线协议选项（与官方 WebUI 的 protocolLabel 一致）。 */
const PROTOCOLS: ReadonlyArray<{ value: string; label: string }> = [
  { value: 'openai-completions', label: 'OpenAI Completions' },
  { value: 'openai-responses', label: 'OpenAI Responses' },
  { value: 'anthropic-messages', label: 'Anthropic Messages' },
  { value: 'google-generative-ai', label: 'Google Gemini' },
]

interface ModelRow {
  id: string
  name: string
  contextWindow: string
  maxTokens: string
}

interface RouteForm {
  provider: string
  displayName: string
  api: string
  baseURL: string
  apiKey: string
  /** 保存后同时把首个模型设为宿主默认模型（agent-default-model）。 */
  setAsDefault: boolean
  models: ModelRow[]
}

const emptyModel = (): ModelRow => ({ id: '', name: '', contextWindow: '', maxTokens: '' })

const emptyForm = (): RouteForm => ({
  provider: '',
  displayName: '',
  api: 'openai-completions',
  baseURL: '',
  apiKey: '',
  setAsDefault: true,
  models: [emptyModel()],
})

const toForm = (draft: ModelRouteDraft): RouteForm => ({
  provider: draft.provider,
  displayName: draft.displayName,
  api: draft.api ?? 'openai-completions',
  baseURL: draft.baseURL ?? '',
  apiKey: '',
  setAsDefault: true,
  models: draft.models.length > 0
    ? draft.models.map((m) => ({
      id: m.id,
      name: m.name ?? '',
      contextWindow: m.contextWindow ? String(m.contextWindow) : '',
      maxTokens: m.maxTokens ? String(m.maxTokens) : '',
    }))
    : [emptyModel()],
})

const fromForm = (form: RouteForm): ModelRouteDraft => ({
  provider: form.provider.trim(),
  displayName: form.displayName.trim() || form.provider.trim(),
  api: form.api.trim() || undefined,
  baseURL: form.baseURL.trim() || undefined,
  models: form.models
    .filter((m) => m.id.trim())
    .map((m) => ({
      id: m.id.trim(),
      ...(m.name.trim() ? { name: m.name.trim() } : {}),
      ...(m.contextWindow.trim() ? { contextWindow: Number(m.contextWindow) } : {}),
      ...(m.maxTokens.trim() ? { maxTokens: Number(m.maxTokens) } : {}),
    })),
})

export function ModelRouteEditor({ api, onSaved }: {
  api: WorkbenchApi
  onSaved(): Promise<void>
}) {
  const [form, setForm] = useState<RouteForm>(emptyForm)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')

  const patch = (change: Partial<RouteForm>): void => setForm((prev) => ({ ...prev, ...change }))
  const patchModel = (index: number, change: Partial<ModelRow>): void => {
    setForm((prev) => ({
      ...prev,
      models: prev.models.map((m, i) => (i === index ? { ...m, ...change } : m)),
    }))
  }

  const save = async (): Promise<void> => {
    setMessage('')
    if (!form.provider.trim()) { setMessage('provider 路由键不能为空。'); return }
    const draft = fromForm(form)
    if (draft.models.length === 0) { setMessage('至少填写一个模型（model id）。'); return }
    // model id 会派生进控制面 selectionId（`provider.model`，不允许 `/` 等字符），
    // 在提交前显式拒绝，避免写宿主路由后才在目录校验阶段失败、留下部分写入。
    const illegal = draft.models.find((m) => !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/.test(m.id))
    if (illegal) {
      setMessage(`模型 id 含非法字符（只允许字母数字与 . _ : -，且不以 . _ : - 开头）：${illegal.id}`)
      return
    }
    setBusy(true)
    try {
      const result = await api.saveModelRoute(draft, form.apiKey.trim() || undefined, undefined, form.setAsDefault)
      await onSaved()
      const parts = [`路由 ${result.providers.join('、')} 已保存，派生 ${result.catalogEntries} 个目录条目。`]
      if (result.invalidModels.length > 0) parts.push(`无效模型：${result.invalidModels.join('；')}`)
      if (result.unmappable.length > 0) parts.push(`无法映射：${result.unmappable.join('；')}`)
      setMessage(parts.join(' '))
      setForm((prev) => ({ ...prev, apiKey: '' }))
    } catch (reason) {
      setMessage(`保存失败：${errorText(reason)}`)
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="ec-wb-card" aria-labelledby="ec-wb-model-route">
      <div className="ec-wb-card-head">
        <h2 id="ec-wb-model-route">模型路由</h2>
      </div>
      <p className="ec-wb-muted">
        与官方 WebUI 的模型设置一致：配置完整 provider 路由（协议、端点、API key、模型清单）。保存后写入本宿主模型配置并派生平台目录，原生会话菜单与工作台「执行模型」选择据此生效。
      </p>
      <label className="ec-wb-field">
        <span>provider（路由键）</span>
        <input value={form.provider} onChange={(e) => patch({ provider: e.target.value })} disabled={busy} placeholder="zai-coding-cn" />
      </label>
      <label className="ec-wb-field">
        <span>显示名</span>
        <input value={form.displayName} onChange={(e) => patch({ displayName: e.target.value })} disabled={busy} placeholder="智谱直连" />
      </label>
      <label className="ec-wb-field">
        <span>协议（api）</span>
        <select value={form.api} onChange={(e) => patch({ api: e.target.value })} disabled={busy}>
          {PROTOCOLS.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}
        </select>
      </label>
      <label className="ec-wb-field">
        <span>端点（baseURL）</span>
        <input value={form.baseURL} onChange={(e) => patch({ baseURL: e.target.value })} disabled={busy} placeholder="https://open.bigmodel.cn/api/anthropic" />
      </label>
      <label className="ec-wb-field">
        <span>API key（留空表示不修改已有凭据）</span>
        <input type="password" value={form.apiKey} onChange={(e) => patch({ apiKey: e.target.value })} disabled={busy} placeholder="sk-…" autoComplete="off" />
      </label>
      <div className="ec-wb-subform">
        <strong className="ec-wb-field-label">模型清单</strong>
        {form.models.map((m, i) => (
          <div className="ec-wb-model-edit" key={i}>
            <label className="ec-wb-field">
              <span>model id</span>
              <input value={m.id} onChange={(e) => patchModel(i, { id: e.target.value })} disabled={busy} placeholder="glm-5.3-flash" />
            </label>
            <label className="ec-wb-field">
              <span>显示名</span>
              <input value={m.name} onChange={(e) => patchModel(i, { name: e.target.value })} disabled={busy} placeholder="GLM-5.3-Flash" />
            </label>
            <label className="ec-wb-field">
              <span>上下文窗口</span>
              <input type="number" value={m.contextWindow} onChange={(e) => patchModel(i, { contextWindow: e.target.value })} disabled={busy} placeholder="1000000" />
            </label>
            <label className="ec-wb-field">
              <span>最大输出</span>
              <input type="number" value={m.maxTokens} onChange={(e) => patchModel(i, { maxTokens: e.target.value })} disabled={busy} placeholder="32768" />
            </label>
            <button type="button" className="ec-wb-button" disabled={busy} onClick={() => setForm((prev) => ({ ...prev, models: prev.models.filter((_, idx) => idx !== i) }))}>
              删除
            </button>
          </div>
        ))}
        <div className="ec-wb-form-actions">
          <button type="button" className="ec-wb-button" disabled={busy} onClick={() => setForm((prev) => ({ ...prev, models: [...prev.models, emptyModel()] }))}>
            新增模型
          </button>
        </div>
      </div>
      <div className="ec-wb-form-actions">
        <label className="ec-wb-toggle">
          <input
            type="checkbox"
            checked={form.setAsDefault}
            disabled={busy}
            onChange={(e) => patch({ setAsDefault: e.target.checked })}
          />
          <span>保存后把第一个模型设为宿主默认（原生会话与执行端生效）</span>
        </label>
      </div>
      <div className="ec-wb-form-actions">
        <button type="button" className="ec-wb-button" disabled={busy} onClick={() => void save()}>保存路由</button>
      </div>
      {message ? <p className="ec-wb-muted" role="status">{message}</p> : null}
    </section>
  )
}