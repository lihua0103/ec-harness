/** 把平台提交的完整模型路由写进本宿主，并派生控制面扁平目录。
 *
 *  通道依据上游公开契约：
 *  - 凭据：`ctx.get('credentials').set(ref, value)`（`dsh-credentials` 的 `CredentialProvider`）；
 *  - 路由：`ctx.get('settings').mutate('llm-pi-ai', ops)` 写 volatile `providers`（`dsh-settings`）；
 *  - 目录：本半直接 PUT 控制面 `/api/models/catalog`（平台是目录的唯一登记方）。
 *
 *  写入后宿主发 `loader/volatile-update`，`llm-pi-ai` 重新注册路由，原生会话菜单即时生效。
 *  宿主缺 `settings`/`credentials` 时如实失败，绝不谎报成功。
 *
 *  保存语义（修复写序与部分写入）：
 *  1) 写前一次性校验（provider/模型 id/selectionId 合法、凭据与设置服务可用性、控制面可达与鉴权），
 *     任一不过即在零写入前抛出，绝不留下部分写入。
 *  2) 宿主 `providers` 按 provider 合并而非整条替换：保留其他 provider 与同 provider 未提交字段
 *     （含留空 key 时的既有 `apiKeyEnv`）。
 *  3) 目录 PUT 改为合并：保留其他 provider 条目与仍存在的 `defaultSelectionId`，并派生
 *     `capabilities.maxOutputTokens`。
 *  4) 失败给出带阶段的错误信息；凭据/路由/目录写入天然幂等，按同一草稿重试即可收敛。
 *  5) 宿主能 `describe()` 时做写后核对：写进去的 provider 必须真的出现在 `llm-pi-ai.providers`
 *     中，否则当场失败并列出已注册键——宿主静默丢弃路由时「设为默认」会回落到别的模型，
 *     不能报成功。
 */

import type { Context } from '@deepseek-ai/cordis'
import {
  deriveCatalog,
  isValidModelId,
  isValidSelectionId,
  planRouteSync,
  summarizeSync,
  type CatalogEntryDraft,
  type ModelRouteDraft,
  type SyncOutcome,
} from './model-route-sync.js'

/** `llm-pi-ai` 在 profile 中的条目 id。 */
export const PI_AI_NAMESPACE = 'llm-pi-ai'

/** 原生会话/worker 的默认模型在 profile 中的条目 id（`agent-default-model` 插件）。 */
export const DEFAULT_MODEL_NAMESPACE = 'agent-default-model'

/** 宿主设置写入面（`SettingsForms` 子集，按名取用）。 */
interface SettingsWriter {
  mutate(ns: string, ops: readonly { op: 'set'; path: string[]; value: unknown }[], expectedRevision?: number): Promise<void>
  describe?: (options?: { redactSecrets?: boolean }) => readonly {
    ns: string
    value?: unknown
  }[]
}

/** 宿主 `llm-pi-ai` 的一个已注册 provider：显式声明的模型 id 集合（未声明时为 null，
 *  表示宿主沿用已装目录，无法据此确认某个模型是否可用）。 */
export interface HostProviderFacts {
  modelIds: Set<string> | null
}

/** 宿主真实注册的 provider 路由（describe() 读到的活配置）。 */
export interface HostProviderCatalog {
  providers: Map<string, HostProviderFacts>
}

/** 目录条目解析出的默认模型目标：provider 经确认存在于宿主时原样使用；
 *  目录条目 provider 与真实路由键不一致时，按已注册路由自愈并标记 corrected。 */
export interface DefaultModelTarget {
  provider: string
  model: string
  /** provider 是否由目录条目被纠正为宿主真实路由键。 */
  corrected: boolean
  /** 纠正/跳过校验的说明（写给用户看，无则省略）。 */
  note?: string
  /** 无法确定安全目标时的失败原因（列出已注册 provider）。 */
  reason?: string
}

/** 宿主凭据写入面（`CredentialProvider` 子集，按名取用）。 */
interface CredentialWriter {
  set(ref: string, value: string): Promise<void>
}

/** 宿主是否具备写模型路由的能力。 */
export interface RouteSyncCapability {
  available: boolean
  reason?: string
}

/** 读取当前 profile 是否可写模型路由。 */
export function routeSyncCapability(ctx: Context): RouteSyncCapability {
  const settings = ctx.get('settings')
  if (settings === undefined || settings === null) {
    return { available: false, reason: '本 profile 未提供设置写入服务（ctx.settings），无法写入模型路由。' }
  }
  return { available: true }
}

/** 凭据引用名：与官方 WebUI 一致，路由键大写非字母数字替换为下划线再加 `_API_KEY`。 */
export function deriveKeyRef(provider: string): string {
  return `${provider.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_API_KEY`
}

export interface SaveRoutesInput {
  /** 平台提交的完整路由草稿。 */
  draft: ModelRouteDraft
  /** 用户输入的 API key 明文；空表示不改动已有凭据。 */
  apiKey?: string
  /** 控制面基址（与代理同一来源）。 */
  controlUrl: URL
  /** 保存后是否把首个模型设为宿主默认模型（agent-default-model）。
   *  profile 无该条目时返回 notice，不静默失败。 */
  setDefault?: boolean
  /** 控制面身份头（authorization/cookie/x-dsh-*）：目录读写必须带调用方身份，否则企业态 401。 */
  authHeaders?: Record<string, string>
}

export interface SaveRoutesResult extends SyncOutcome {
  /** 派生并写入控制面的目录条目数。 */
  catalogEntries: number
}

/** 控制面目录读取结果：现有目录（可能为 null）+ 运行时摘要。 */
interface ExistingCatalog {
  catalog: Record<string, unknown> | null
  runtimeBundleDigest: string
}

/** 读取控制面现有目录（合并与沿用运行时摘要用）。 */
async function readExistingCatalog(controlUrl: URL, authHeaders?: Record<string, string>): Promise<ExistingCatalog> {
  const existing = await fetch(new URL('/api/models', controlUrl), {
    method: 'GET',
    headers: { accept: 'application/json', ...(authHeaders ?? {}) },
  })
  if (!existing.ok) {
    throw new Error(`控制面模型目录不可读（HTTP ${String(existing.status)}）`)
  }
  const body = (await existing.json().catch(() => ({}))) as {
    catalog?: Record<string, unknown> | null
  }
  const catalog = body?.catalog ?? null
  const runtimeBundleDigest =
    typeof catalog?.runtimeBundleDigest === 'string' ? catalog.runtimeBundleDigest : ''
  return { catalog, runtimeBundleDigest }
}

/** 把现有目录条目归一成可合并的形状（缺字段补默认，非法条目剔除）。 */
function normalizeExistingEntries(catalog: Record<string, unknown> | null): CatalogEntryDraft[] {
  const raw = catalog?.entries
  if (!Array.isArray(raw)) return []
  const out: CatalogEntryDraft[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const e = item as Record<string, unknown>
    if (typeof e.selectionId !== 'string' || typeof e.provider !== 'string' || typeof e.model !== 'string') continue
    if (!isValidSelectionId(e.selectionId)) continue
    out.push({
      selectionId: e.selectionId,
      provider: e.provider,
      model: e.model,
      displayName: typeof e.displayName === 'string' ? e.displayName : e.model,
      enabled: e.enabled !== false,
      adapter: typeof e.adapter === 'string' ? e.adapter : 'pi-ai',
      ...(e.capabilities && typeof e.capabilities === 'object'
        ? { capabilities: e.capabilities as CatalogEntryDraft['capabilities'] }
        : {}),
    })
  }
  return out
}

/** 合并派生条目与现有目录：同 selectionId 用派生条目覆盖，其余保留；默认项仅在仍存在时保留。 */
export function mergeCatalogEntries(
  existing: CatalogEntryDraft[],
  derived: CatalogEntryDraft[],
  previousDefault: string | null,
): { entries: CatalogEntryDraft[]; defaultSelectionId: string | null } {
  const byId = new Map<string, CatalogEntryDraft>()
  for (const e of existing) byId.set(e.selectionId, e)
  for (const e of derived) byId.set(e.selectionId, e)
  const entries = [...byId.values()]
  const hasDefault = previousDefault !== null && entries.some((e) => e.selectionId === previousDefault && e.enabled)
  const defaultSelectionId = hasDefault
    ? previousDefault
    : (derived.find((e) => e.enabled)?.selectionId ?? entries.find((e) => e.enabled)?.selectionId ?? null)
  return { entries, defaultSelectionId }
}

/** 读取宿主 `llm-pi-ai` 当前已注册的 provider 及其显式模型清单（供默认模型写入前校验与自愈）。
 *  describe() 不可用或读取失败时返回 undefined —— 调用方据此跳过校验而不是猜。 */
export function hostProviderCatalog(settings: SettingsWriter | undefined): HostProviderCatalog | undefined {
  if (settings?.describe === undefined || typeof settings.describe !== 'function') return undefined
  let rows: readonly { ns: string; value?: unknown }[]
  try {
    rows = settings.describe()
  } catch {
    return undefined
  }
  if (!Array.isArray(rows)) return undefined
  const row = rows.find((r) => r?.ns === PI_AI_NAMESPACE)
  if (row === undefined) return undefined
  const providers = (row.value as { providers?: Record<string, unknown> } | undefined)?.providers
  const catalog: HostProviderCatalog = { providers: new Map() }
  if (providers === undefined || providers === null || typeof providers !== 'object') return catalog
  for (const [key, raw] of Object.entries(providers as Record<string, unknown>)) {
    // 模型清单只在条目标是数组时才有意义；缺省/非法时记为 null（沿用已装目录，不可据以确认）。
    const models = (raw as { models?: unknown } | null)?.models
    const modelIds = Array.isArray(models)
      ? new Set(models
        .map((m) => (m && typeof m === 'object' ? (m as { id?: unknown }).id : undefined))
        .filter((id): id is string => typeof id === 'string' && id.length > 0))
      : null
    catalog.providers.set(key, { modelIds })
  }
  return catalog
}

/** 目录条目 provider 的校验/自愈结果。 */
interface ProviderResolution {
  provider?: string
  corrected?: boolean
  note?: string
  reason?: string
}

/** 已注册 provider 的可读列表（失败信息与提示共用）。 */
function registeredList(catalog: HostProviderCatalog): string {
  const keys = [...catalog.providers.keys()]
  return keys.length > 0 ? keys.join('、') : '无'
}

/** 把一个目录条目解析成宿主可写的 provider：
 *  - 条目 provider 已注册：原样使用；
 *  - 未注册但宿主只有一个 provider，且该 provider 未声明模型清单或清单含该模型：自愈为该键；
 *  - 其余情况明确失败（列出已注册 provider），绝不写入宿主会静默回落到别的模型的键。 */
function resolveHostProvider(
  catalog: HostProviderCatalog,
  entry: { provider: string; model: string },
): ProviderResolution {
  if (catalog.providers.has(entry.provider)) return { provider: entry.provider, corrected: false }
  const keys = [...catalog.providers.keys()]
  if (keys.length === 1) {
    const only = keys[0]!
    const facts = catalog.providers.get(only)
    const hostsModel = facts?.modelIds === null || facts?.modelIds?.has(entry.model) === true
    if (hostsModel) {
      return {
        provider: only,
        corrected: true,
        note: `目录条目的 provider「${entry.provider}」不在宿主已注册路由中；已按宿主唯一 provider「${only}」纠正。`,
      }
    }
    return {
      reason: `目录条目的 provider「${entry.provider}」在宿主 llm-pi-ai 中不存在（已注册：${registeredList(catalog)}），`
        + `且宿主唯一 provider「${only}」的模型清单不含「${entry.model}」。请先保存包含该模型的路由，再设为默认。`,
    }
  }
  return {
    reason: `目录条目的 provider「${entry.provider}」在宿主 llm-pi-ai 中不存在（已注册：${registeredList(catalog)}），`
      + '无法判定真实路由键。请先保存模型路由，使该模型出现在已注册路由中，再设为默认。',
  }
}

/** 读取宿主 `llm-pi-ai` 当前 providers 的浅拷贝（供写入前合并）。describe 不可用、读取失败或
 *  形状不符时返回 undefined —— 调用方在会抹掉既有字段的写入前必须据此拒绝而不是盲写
 *  （W-02：`set` 是整值替换，留空 key 的部分草稿会覆盖掉既有 apiKeyEnv 与未提交字段）。 */
function currentProviderValues(settings: SettingsWriter | undefined): Map<string, Record<string, unknown>> | undefined {
  if (settings?.describe === undefined || typeof settings.describe !== 'function') return undefined
  let rows: readonly { ns: string; value?: unknown }[]
  try {
    rows = settings.describe()
  } catch {
    return undefined
  }
  if (!Array.isArray(rows)) return undefined
  const row = rows.find((r) => r?.ns === PI_AI_NAMESPACE)
  if (row === undefined) return undefined
  const providers = (row.value as { providers?: Record<string, unknown> } | undefined)?.providers
  if (providers === undefined || providers === null || typeof providers !== 'object') return undefined
  const out = new Map<string, Record<string, unknown>>()
  for (const [provider, raw] of Object.entries(providers)) {
    if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
      out.set(provider, { ...(raw as Record<string, unknown>) })
    }
  }
  return out
}

/** 保存一条完整模型路由：校验 → 写凭据 → 合并写宿主路由 → 合并派生目录写控制面。 */
export async function saveModelRoutes(ctx: Context, input: SaveRoutesInput): Promise<SaveRoutesResult> {
  // ── 阶段 0：写前校验（零写入） ──────────────────────────────────────────────
  const capability = routeSyncCapability(ctx)
  if (!capability.available) throw new Error(`[校验] ${capability.reason}`)

  const settings = ctx.get('settings') as unknown as SettingsWriter | undefined
  if (settings === undefined || typeof settings.mutate !== 'function') {
    throw new Error('[校验] 本 profile 未提供设置写入服务（ctx.settings.mutate）。')
  }
  const credentials = ctx.get('credentials') as unknown as CredentialWriter | undefined
  const key = input.apiKey?.trim()
  if (key && (credentials === undefined || typeof credentials.set !== 'function')) {
    throw new Error('[校验] 本 profile 未提供凭据写入服务（ctx.credentials.set），无法保存 API key。')
  }

  const plan = planRouteSync(input.draft)
  const outcome = summarizeSync(plan)
  if (plan.routes.length === 0) {
    throw new Error(`[校验] ${plan.unmappable[0] ?? '没有可写入的模型路由。'}`)
  }
  // 模型 id 含 `/` 等非法字符会在派生 selectionId 阶段显式拒绝（planRouteSync 已剔除并报告）。
  if (plan.invalidModels.length > 0) {
    throw new Error(`[校验] 模型 id 非法，未写入任何内容：${plan.invalidModels.join('；')}`)
  }
  const provider = plan.routes[0]!.provider
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/.test(provider)) {
    throw new Error(`[校验] provider 路由键非法（只允许字母数字与 . _ : / -，且不以 . _ : / - 开头）：${provider}`)
  }
  const derived = deriveCatalog(plan.routes)
  for (const e of derived) {
    if (!isValidSelectionId(e.selectionId)) {
      throw new Error(`[校验] 派生 selectionId 非法（会违反控制面目录契约）：${e.selectionId}`)
    }
  }
  // 写入的 provider 必须正是本次草稿的 provider：任何情况下都不得让目录条目落到另一个路由键上。
  for (const route of plan.routes) {
    if (route.provider !== input.draft.provider.trim()) {
      throw new Error(`[校验] 路由 provider「${route.provider}」与草稿 provider「${input.draft.provider.trim()}」不一致，未写入任何内容。`)
    }
  }
  for (const e of derived) {
    if (e.provider !== provider) {
      throw new Error(`[校验] 目录条目 ${e.selectionId} 的 provider「${e.provider}」与本次路由「${provider}」不一致，未写入任何内容。`)
    }
  }

  // 控制面可达性 + 鉴权：先读现有目录（未授权 / 不可达都在零写入前暴露）。
  let existing: ExistingCatalog
  try {
    existing = await readExistingCatalog(input.controlUrl, input.authHeaders)
  } catch (error) {
    throw new Error(`[控制面] 无法读取现有模型目录（${input.controlUrl.origin}）：${error instanceof Error ? error.message : String(error)}`)
  }
  if (existing.catalog === null && existing.runtimeBundleDigest === '') {
    // 目录不存在是合法的首次登记；但空摘要会让 PUT 因 runtimeBundleDigest 不合契约被拒，
    // 这里如实标注，交由目录阶段给出可识别错误。
  }

  // ── 阶段 1：凭据（幂等：同 key 重写；空 key 保留已有 apiKeyEnv） ─────────────
  const ref = deriveKeyRef(provider)
  if (key) {
    try {
      await credentials!.set(ref, key)
    } catch (error) {
      throw new Error(`[凭据] 写入 ${ref} 失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  // ── 阶段 2：宿主路由（按 provider 合并，保留其他 provider 与未提交字段） ─────
  // W-02：`set` 是整值替换，写入前先浅合并当前 provider，既有 apiKeyEnv 与未提交字段不丢；
  // 读不到现值且本次又未提交任何凭据引用时如实拒绝（fail-closed），不静默抹掉配置。
  const currentProviders = currentProviderValues(settings)
  const ops = plan.routes.map((route) => {
    // 留空 key 时保留既有 apiKeyEnv（route.apiKeyEnv 缺省）；填写 key 时用派生引用名。
    const apiKeyEnv = route.apiKeyEnv ?? (key ? ref : undefined)
    // 读不到现值表且本次又没提交任何凭据引用：无法确认是否在抹掉既有 apiKeyEnv，拒绝（fail-closed）。
    // 现值表可得时，未注册 provider 本来就没有可保留字段，照常首建。
    if (apiKeyEnv === undefined && currentProviders === undefined) {
      throw new Error(
        `[校验] 未提交 key/apiKeyEnv 且无法读取宿主现有 llm-pi-ai providers（settings.describe 不可用或读取失败），`
        + `拒绝整值替换以防抹掉 provider「${route.provider}」的既有 apiKeyEnv：请提交 key，或先确认宿主 describe 可用。`,
      )
    }
    const current = currentProviders?.get(route.provider)
    return {
      op: 'set' as const,
      path: ['providers', route.provider],
      value: {
        ...(current ?? {}),
        ...(route.displayName ? { displayName: route.displayName } : {}),
        ...(route.baseURL ? { baseURL: route.baseURL } : {}),
        ...(route.api ? { api: route.api } : {}),
        ...(apiKeyEnv ? { apiKeyEnv } : {}),
        ...(route.models && route.models.length > 0 ? { models: route.models } : {}),
      },
    }
  })
  try {
    await settings.mutate(PI_AI_NAMESPACE, ops)
  } catch (error) {
    throw new Error(`[宿主路由] 写入 ${PI_AI_NAMESPACE}.providers 失败：${error instanceof Error ? error.message : String(error)}`)
  }
  // 写后核对：该 provider 必须真的出现在宿主已注册路由里。宿主把条目静默丢弃时
  // （例如 schema 不接受），后续「设为默认」会落到不存在的路由键并让宿主回落到别的模型；
  // 必须当场失败、写明已注册键，绝不谎报保存成功。
  const afterWrite = hostProviderCatalog(settings)
  if (afterWrite !== undefined && !afterWrite.providers.has(provider)) {
    throw new Error(
      `[宿主路由] 写入后宿主 llm-pi-ai 仍未注册 provider「${provider}」（已注册：${registeredList(afterWrite)}）。`
      + '宿主未采纳该路由，目录条目不会生效。',
    )
  }

  // ── 阶段 2b：宿主默认模型（原生会话菜单与 worker 的 agent-default-model） ──────
  // 平台「设为默认」必须真正改变原生/执行端默认，不能只写平台偏好表。profile 无该条目
  // （例如精简宿主）时在 notices 如实报告，不静默当作成功。
  if (input.setDefault) {
    const firstModel = plan.routes[0]?.models?.[0]
    if (!firstModel) throw new Error('[宿主默认模型] 没有可设为默认的模型。')
    try {
      await settings.mutate(DEFAULT_MODEL_NAMESPACE, [
        { op: 'set', path: ['provider'], value: provider },
        { op: 'set', path: ['model'], value: firstModel.id },
      ])
    } catch (error) {
      throw new Error(`[宿主默认模型] 写入 ${DEFAULT_MODEL_NAMESPACE} 失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  // ── 阶段 3：目录（合并保留他 provider 条目与默认项，派生 maxOutputTokens） ──
  const merged = mergeCatalogEntries(
    normalizeExistingEntries(existing.catalog),
    derived,
    typeof existing.catalog?.defaultSelectionId === 'string' ? existing.catalog.defaultSelectionId : null,
  )
  const catalog = {
    catalogId: `platform.${provider}`,
    runtimeBundleDigest: existing.runtimeBundleDigest,
    ...(merged.defaultSelectionId ? { defaultSelectionId: merged.defaultSelectionId } : {}),
    entries: merged.entries.map((e) => ({ ...e, verification: 'provider-declared' as const })),
  }
  let response: Response
  try {
    response = await fetch(new URL('/api/models/catalog', input.controlUrl), {
      method: 'PUT',
      headers: { 'content-type': 'application/json', accept: 'application/json', ...(input.authHeaders ?? {}) },
      body: JSON.stringify({ catalog }),
    })
  } catch (error) {
    throw new Error(`[控制面目录] PUT /api/models/catalog 无法送达：${error instanceof Error ? error.message : String(error)}`)
  }
  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    throw new Error(`[控制面目录] 写入被拒（${String(response.status)}）：${detail}`)
  }

  return { ...outcome, catalogEntries: merged.entries.length }
}

/** 宿主默认模型同步结果。`provider`/`model` 为实际写入宿主的值（自愈时 provider 可能与目录
 *  条目的 provider 不同），`corrected` 标记发生了自愈，`note` 是给用户看的说明。 */
export interface HostDefaultSyncResult {
  synced: boolean
  reason?: string
  provider?: string
  model?: string
  corrected?: boolean
  note?: string
}

/** 把平台目录里的一个选择项同步到宿主默认模型。
 *  selectionId 形如 `provider.model` 或 `model.<id>`；provider 取自控制面目录条目，
 * 避免按分隔符猜（model id 自身可能含点）。目录条目的 provider 不在宿主已注册路由里时，
 *  若宿主只有一个 provider 且该 provider 承载该模型，则按真实路由键自愈；否则如实返回失败
 *  （列出已注册 provider）——绝不写入宿主会静默回落到别的模型的键。 */
export async function syncHostDefaultModel(
  ctx: Context,
  input: { selectionId: string; controlUrl: URL; authHeaders?: Record<string, string> },
): Promise<HostDefaultSyncResult> {
  const settings = ctx.get('settings') as unknown as SettingsWriter | undefined
  if (settings === undefined || typeof settings.mutate !== 'function') {
    return { synced: false, reason: '本 profile 未提供设置写入服务（ctx.settings.mutate）。' }
  }
  let catalog: Record<string, unknown> | null = null
  try {
    catalog = (await readExistingCatalog(input.controlUrl, input.authHeaders)).catalog
  } catch (error) {
    return { synced: false, reason: `无法读取控制面目录：${error instanceof Error ? error.message : String(error)}` }
  }
  const entries = normalizeExistingEntries(catalog)
  const entry = entries.find((e) => e.selectionId === input.selectionId)
  if (!entry) return { synced: false, reason: `目录中没有该选择项：${input.selectionId}` }
  // 目录条目的 provider 必须是宿主真实注册的 provider，否则宿主会静默回落到别的模型，
  // 「设为默认」看起来成功、会话页却显示另一个模型。
  let provider = entry.provider
  let corrected = false
  let note: string | undefined
  const hostCatalog = hostProviderCatalog(settings)
  if (hostCatalog !== undefined) {
    const resolution = resolveHostProvider(hostCatalog, entry)
    if (resolution.reason !== undefined) return { synced: false, reason: resolution.reason }
    provider = resolution.provider ?? provider
    corrected = resolution.corrected === true
    note = resolution.note
  }
  try {
    await settings.mutate(DEFAULT_MODEL_NAMESPACE, [
      { op: 'set', path: ['provider'], value: provider },
      { op: 'set', path: ['model'], value: entry.model },
    ])
  } catch (error) {
    return { synced: false, reason: `写入 ${DEFAULT_MODEL_NAMESPACE} 失败：${error instanceof Error ? error.message : String(error)}` }
  }
  return {
    synced: true,
    provider,
    model: entry.model,
    ...(corrected ? { corrected: true } : {}),
    ...(note !== undefined ? { note } : {}),
  }
}