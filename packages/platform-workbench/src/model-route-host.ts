/** 把平台提交的完整模型路由写进本宿主，并派生控制面扁平目录。
 *
 *  通道依据上游公开契约：
 *  - 凭据：`ctx.get('credentials').set(ref, value)`（`dsh-credentials` 的 `CredentialProvider`）；
 *  - 路由：`ctx.get('settings').mutate('llm-pi-ai', ops)` 写 volatile `providers`（`dsh-settings`）；
 *  - 目录：本半直接 PUT 控制面 `/api/models/catalog`（平台是目录的唯一登记方）。
 *
 *  写入后宿主发 `loader/volatile-update`，`llm-pi-ai` 重新注册路由，原生会话菜单即时生效。
 *  宿主缺 `settings`/`credentials` 时如实失败，绝不谎报成功。
 */

import type { Context } from '@deepseek-ai/cordis'
import {
  deriveCatalog,
  planRouteSync,
  summarizeSync,
  type ModelRouteDraft,
  type SyncOutcome,
} from './model-route-sync.js'

/** `llm-pi-ai` 在 profile 中的条目 id。 */
export const PI_AI_NAMESPACE = 'llm-pi-ai'

/** 宿主设置写入面（`SettingsForms` 子集，按名取用）。 */
interface SettingsWriter {
  mutate(ns: string, ops: readonly { op: 'set'; path: string[]; value: unknown }[], expectedRevision?: number): Promise<void>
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
}

export interface SaveRoutesResult extends SyncOutcome {
  /** 派生并写入控制面的目录条目数。 */
  catalogEntries: number
}

/** 保存一条完整模型路由：写凭据 → 写宿主路由 → 派生目录写控制面。 */
export async function saveModelRoutes(ctx: Context, input: SaveRoutesInput): Promise<SaveRoutesResult> {
  const capability = routeSyncCapability(ctx)
  if (!capability.available) throw new Error(capability.reason)

  const settings = ctx.get('settings') as unknown as SettingsWriter | undefined
  if (settings === undefined) throw new Error('本 profile 未提供设置写入服务（ctx.settings）。')
  const credentials = ctx.get('credentials') as unknown as CredentialWriter | undefined

  const plan = planRouteSync(input.draft)
  const outcome = summarizeSync(plan)
  if (plan.routes.length === 0) {
    throw new Error(plan.unmappable[0] ?? '没有可写入的模型路由。')
  }

  // 1) 凭据：用户输入了 key 就写入派生引用名；空表示保留已有凭据。
  const key = input.apiKey?.trim()
  if (key) {
    if (credentials === undefined) throw new Error('本 profile 未提供凭据写入服务（ctx.credentials），无法保存 API key。')
    const ref = deriveKeyRef(input.draft.provider)
    await credentials.set(ref, key)
    const route = plan.routes[0]
    if (route) route.apiKeyEnv = ref
  }

  // 2) 宿主路由：以 provider 键写入 models（及协议/端点/凭据引用名）。
  const ops = plan.routes.map((route) => ({
    op: 'set' as const,
    path: ['providers', route.provider],
    value: {
      ...(route.displayName ? { displayName: route.displayName } : {}),
      ...(route.baseURL ? { baseURL: route.baseURL } : {}),
      ...(route.api ? { api: route.api } : {}),
      ...(route.apiKeyEnv ? { apiKeyEnv: route.apiKeyEnv } : {}),
      ...(route.models && route.models.length > 0 ? { models: route.models } : {}),
    },
  }))
  await settings.mutate(PI_AI_NAMESPACE, ops)

  // 3) 派生扁平目录写控制面（工作台「执行模型」选择用）。
  const entries = deriveCatalog(plan.routes)
  const catalogId = `platform.${input.draft.provider}`
  // 先读控制面现有目录，沿用其 RuntimeBundle 摘要，避免登记不一致。
  const existing = await fetch(new URL('/api/models', input.controlUrl), {
    method: 'GET',
    headers: { accept: 'application/json' },
  })
  let runtimeBundleDigest = ''
  if (existing.ok) {
    const body = (await existing.json().catch(() => ({}))) as {
      catalog?: { runtimeBundleDigest?: string } | null
    }
    runtimeBundleDigest = body?.catalog?.runtimeBundleDigest ?? ''
  }
  const catalog = {
    catalogId,
    runtimeBundleDigest,
    ...(entries.length > 0 ? { defaultSelectionId: entries[0]!.selectionId } : {}),
    entries: entries.map((e) => ({ ...e, verification: 'provider-declared' as const })),
  }
  const response = await fetch(new URL('/api/models/catalog', input.controlUrl), {
    method: 'PUT',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ catalog }),
  })
  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    throw new Error(`控制面目录写入失败（${String(response.status)}）：${detail}`)
  }

  return { ...outcome, catalogEntries: entries.length }
}