/** 平台模型路由 → 宿主 `llm-pi-ai` 路由与扁平目录的纯映射。
 *
 *  不做任何 I/O：把一份完整的模型路由配置（协议/端点/凭据引用名/模型清单）映射成
 *  宿主可直接落盘的结构，以及控制面扁平目录（工作台「执行模型」选择用）。
 *  映射只做结构转换，不猜测端点、不伪造可用性、不编造凭据。
 */

/** 宿主 `llm-pi-ai` 的一条 provider 路由（`PiAiProviderProfile` 子集）。 */
export interface SyncedProviderRoute {
  /** 路由键，也是 `providers` 字典的键；宿主按此注册到 `ctx.llm`。 */
  provider: string;
  /** 路由显示名。 */
  displayName?: string;
  /** 端点。缺省时宿主使用已装目录的端点。 */
  baseURL?: string;
  /** 线协议。缺省时每个模型保留已装目录的协议。 */
  api?: string;
  /** 凭据引用名（环境变量名），由宿主 `ctx.credentials` 逐请求解析。 */
  apiKeyEnv?: string;
  /** 该路由下的模型清单；缺省时宿主服用已装目录。 */
  models?: SyncedModel[];
}

/** 宿主 `llm-pi-ai` 的一条模型项（`PiAiModelProfile` 子集）。 */
export interface SyncedModel {
  id: string;
  name?: string;
  contextWindow?: number;
  maxTokens?: number;
  input?: string[];
}

/** 平台提交的一条完整模型路由（编辑器表单提交的结构）。 */
export interface ModelRouteDraft {
  provider: string;
  displayName: string;
  api?: string;
  baseURL?: string;
  apiKeyEnv?: string;
  models: RouteModelDraft[];
}

/** 路由下的一个模型。 */
export interface RouteModelDraft {
  id: string;
  name?: string;
  contextWindow?: number;
  maxTokens?: number;
  modalities?: string[];
  enabled?: boolean;
}

/** 一次同步计划：要写入的路由，与必须如实报告的跳过原因。 */
export interface SyncPlan {
  routes: SyncedProviderRoute[];
  /** 缺少 provider 键的条目，不予写入。 */
  unmappable: string[];
  /** 路由下缺少模型 id 的条目，不予写入。 */
  invalidModels: string[];
}

/** 控制面选择项 id 的合法形状（镜像 platform-control `SELECTION_ID`，不含 `/`）。
 *  model id 派生进 selectionId 前必须逐字符匹配，含 `/` 等非法字符要显式拒绝。 */
export const SELECTION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;

/** 单个模型 id 派生 selectionId 的合法性：非空、首字符合法、且整体匹配控制面选择项文法。
 *  含 `/`、空格、以分隔符开头等都判为非法——这类 id 拼进 `provider.model` 会违反控制面正则。 */
export function isValidSelectionId(selectionId: string): boolean {
  return SELECTION_ID_PATTERN.test(selectionId);
}

/** 模型 id 是否可安全派生进 selectionId（`provider.model` 的 model 段）。 */
export function isValidModelId(id: string): boolean {
  return typeof id === 'string' && id.length > 0 && isValidSelectionId(id);
}

/** 把一份平台路由草稿映射成宿主可写的路由列表。 */
export function planRouteSync(draft: ModelRouteDraft | null | undefined): SyncPlan {
  const unmappable: string[] = [];
  const invalidModels: string[] = [];
  const routes: SyncedProviderRoute[] = [];

  if (!draft || typeof draft.provider !== 'string' || !draft.provider.trim()) {
    unmappable.push('<缺少 provider 路由键>');
    return { routes, unmappable, invalidModels };
  }

  const provider = draft.provider.trim();
  const models: SyncedModel[] = [];
  for (const m of draft.models ?? []) {
    if (!m || typeof m.id !== 'string' || !m.id.trim()) {
      invalidModels.push(`${provider}：缺少模型 id`);
      continue;
    }
    const id = m.id.trim();
    // 含 `/` 等非法字符的 id 不能拼进 selectionId（控制面 `SELECTION_ID` 不含 `/`），
    // 在派生前显式拒绝，避免写宿主路由后才在目录校验阶段失败、留下部分写入。
    if (!isValidModelId(id)) {
      invalidModels.push(`${provider}：模型 id 含非法字符（只允许字母数字与 . _ : -，且不以 . _ : - 开头）：${id}`);
      continue;
    }
    const next: SyncedModel = { id };
    if (m.name?.trim()) next.name = m.name.trim();
    if (typeof m.contextWindow === 'number' && Number.isSafeInteger(m.contextWindow) && m.contextWindow > 0) {
      next.contextWindow = m.contextWindow;
    }
    if (typeof m.maxTokens === 'number' && Number.isSafeInteger(m.maxTokens) && m.maxTokens > 0) {
      next.maxTokens = m.maxTokens;
    }
    if (Array.isArray(m.modalities)) {
      const kept = m.modalities.filter((x): x is string => typeof x === 'string' && (x === 'text' || x === 'image'));
      if (kept.length > 0) next.input = [...new Set(kept)];
    }
    models.push(next);
  }

  routes.push({
    provider,
    ...(draft.displayName?.trim() ? { displayName: draft.displayName.trim() } : {}),
    ...(draft.baseURL?.trim() ? { baseURL: draft.baseURL.trim() } : {}),
    ...(draft.api?.trim() ? { api: draft.api.trim() } : {}),
    ...(draft.apiKeyEnv?.trim() ? { apiKeyEnv: draft.apiKeyEnv.trim() } : {}),
    ...(models.length > 0 ? { models } : {}),
  });

  return { routes, unmappable, invalidModels };
}

/** 控制面扁平目录条目（`ModelCatalogEntry` 子集，写控制面用）。 */
export interface CatalogEntryDraft {
  selectionId: string;
  provider: string;
  model: string;
  displayName: string;
  enabled: boolean;
  adapter: string;
  capabilities?: { contextWindow?: number; maxOutputTokens?: number; modalities?: string[] };
}

/** 把路由清单派生成控制面扁平目录。同一 provider 下同一 model id 只保留第一条。
 *  能力派生：`maxTokens` → `capabilities.maxOutputTokens`（控制面「最大输出」口径），
 *  `contextWindow` → `capabilities.contextWindow`，模态缺省 `['text']`。 */
export function deriveCatalog(routes: SyncedProviderRoute[]): CatalogEntryDraft[] {
  const entries: CatalogEntryDraft[] = [];
  const seen = new Set<string>();
  for (const route of routes) {
    for (const model of route.models ?? []) {
      const key = `${route.provider}:${model.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const capabilities: Array<[string, number | string[]]> = [];
      if (model.contextWindow) capabilities.push(['contextWindow', model.contextWindow]);
      if (model.maxTokens) capabilities.push(['maxOutputTokens', model.maxTokens]);
      capabilities.push(['modalities', model.input ?? ['text']]);
      entries.push({
        // selectionId 统一为 `model.<id>`：与 .runtime/sync-model-routes.cjs 和
        // scripts/workbench-deployment.cjs 一致。用 `provider.model` 会让同一模型出现两个
        // 目录条目（model.glm-5.3-flash 与 zai-coding-cn.glm-5.3-flash）。
        selectionId: `model.${model.id}`,
        provider: route.provider,
        model: model.id,
        displayName: model.name ?? model.id,
        enabled: true,
        adapter: 'pi-ai',
        capabilities: Object.fromEntries(capabilities) as { contextWindow?: number; maxOutputTokens?: number; modalities?: string[] },
      });
    }
  }
  return entries;
}

/** 一次写回的口径（与测试共享）。 */
export interface SyncOutcome {
  providers: string[];
  unmappable: string[];
  invalidModels: string[];
}

export function summarizeSync(plan: SyncPlan): SyncOutcome {
  return {
    providers: plan.routes.map((r) => r.provider),
    unmappable: [...plan.unmappable],
    invalidModels: [...plan.invalidModels],
  };
}
