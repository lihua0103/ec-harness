/** 消费型宿主的最小接口。文件只限制当前作业；每次调用仍要通过中心授予的凭据和绑定。
 * 业务插件不可访问凭据、安装能力、完整服务或本地数据库。 */
import { readFileSync } from 'node:fs';
import { HttpKnowledgeAccess, type KnowledgeAccess } from './access.js';
import type { KnowledgeConsumeConfig } from './consume.js';
import type { KnowledgeRef } from './evidence.js';
import { parseRunBindingFile } from './run-binding-file.js';
import type { KnowledgeContext } from './schema.js';
import { deriveContext, type KnowledgeScopeDeclaration } from './scope.js';
import type { KnowledgeService, SearchOptions } from './service.js';
import { verifySnapshotDigest } from './snapshot-readonly.js';

type Page = ReturnType<KnowledgeService['readPinned']>;
type Reference = KnowledgeRef & { state?: string };
const key = (ref: Reference) => JSON.stringify([ref.knowledgeId, ref.revision, ref.contentDigest]);

/** 仅由部署代码装配。提交前须由中心按服务主体、Run 及绑定重查岗位、撤回和检索记录，
 * 同一事务追加引用和使用事实。调用者不能提交岗位或签发回执。 */
export type PinnedCitationAuthority = (input: {
  runId: string; pluginId: string; bindId: string; bindDigest: string; bindingEpoch: number;
  snapshotDigest: string; refs: readonly KnowledgeRef[];
}) => Promise<{ runId: string; bindId: string; roleId: string; actorId: string; accepted: readonly KnowledgeRef[] }>;

function unavailable(): never { throw new Error('KNOWLEDGE_RUN_BINDING_UNAVAILABLE'); }

export function openClinicalConsumer(
  config: KnowledgeConsumeConfig, path: string, scopes: readonly KnowledgeScopeDeclaration[],
  authority?: PinnedCitationAuthority,
  access: Pick<KnowledgeAccess, 'readPinned'>
    & Partial<Pick<KnowledgeAccess, 'recordFeedback' | 'retrievalCalls' | 'unifiedPluginSearch'>> =
    new HttpKnowledgeAccess(config.baseUrl, config.token),
) {
  const pluginId = config.knowledgePluginId;
  if (!pluginId) return unavailable();
  const principal = Object.freeze({ ...config.principal });
  let initial: string;
  let runId: string;
  try {
    initial = readFileSync(path, 'utf8');
    runId = JSON.parse(initial).runId;
  } catch { return unavailable(); }
  const check = () => {
    if (readFileSync(path, 'utf8') !== initial) return unavailable();
    const fixed = parseRunBindingFile(JSON.parse(initial), runId, true);
    if (!fixed || !('snapshot' in fixed) || !('bindId' in fixed) || !verifySnapshotDigest(fixed.snapshot)) return unavailable();
    const context = fixed.context;
    if (context.pluginId !== pluginId || !context.projectId ||
        context.orgId !== principal.orgId || context.region !== principal.region) return unavailable();
    const allowed = scopes.filter(scope => scope.pluginId === pluginId);
    // K-20：scopes 为空 = 未声明任何作用域，作用域校验不得 fail-open——直接不可用（fail-closed）。
    if (!allowed.length) return unavailable();
    for (const grant of allowed) deriveContext(grant, context);
    return fixed;
  };
  try { check(); } catch { return unavailable(); }

  /** KNW-23 消费面只读检索调用账（绑定-only，提升以便 reader 与 retrievalContext 共享）：
   *  仅本绑定 runId；绑定失效/文件被改 → check() 失败关闭；通道未装配/形状非法显式报错。 */
  const boundRetrievalCalls = async (expectedRun: string): Promise<unknown> => {
    check();
    if (expectedRun !== runId) throw new Error('KNOWLEDGE_RETRIEVAL_CALLS_FORBIDDEN');
    const readCalls = (access as { retrievalCalls?: unknown }).retrievalCalls;
    if (typeof readCalls !== 'function') throw new Error('KNOWLEDGE_RETRIEVAL_CHANNEL_UNAVAILABLE');
    const items = await readCalls.call(access, expectedRun);
    if (!Array.isArray(items)) throw new Error('KNOWLEDGE_RETRIEVAL_CALLS_UNAVAILABLE');
    return items;
  };
  const observed = new Map<string, KnowledgeRef>();
  async function search(request: KnowledgeContext, expectedRun: string, options: SearchOptions = {}) {
    try {
      const fixed = check();
      if (expectedRun !== runId || request.pluginId !== pluginId || options.states?.some(state => state !== 'ACTIVE'))
        return unavailable();
      for (const field of ['orgId','region','projectId','scenario','edc','locale'] as const) {
        if (request[field] !== undefined && request[field] !== fixed.context[field]) return unavailable();
      }
      const { topics, query, offset, limit, scenarioFamilies } = options;
      const page = await access.readPinned(principal, {
        runId, pluginId: request.pluginId, projectId: fixed.context.projectId, scenario: fixed.context.scenario,
        query, topics, offset, limit, scenarioFamilies,
      }) as Page;
      check();
      if (page?.bind?.bindId !== fixed.bindId || page.bind.bindDigest !== fixed.bindDigest ||
          page.bind.bindingEpoch !== fixed.bindingEpoch || page.bind.snapshotDigest !== fixed.snapshotDigest ||
          page.evidence?.snapshot?.digest !== fixed.snapshotDigest || page.searchMode !== 'PINNED_SNAPSHOT' ||
          !Array.isArray(page.items) || !Array.isArray(page.evidence.returned) ||
          page.offset !== (offset ?? 0) || (page.nextOffset !== null &&
           (!Number.isSafeInteger(page.nextOffset) || page.nextOffset <= page.offset))) return unavailable();
      const bound = new Set(fixed.snapshot.records.map(key));
      const returned = new Set(page.evidence.returned.filter(r => r.state === 'ACTIVE').map(key));
      // 统一知识库（设计 6.9）：知识经验不设访问授权，接受所有处于生效状态的条目（含共享范围与其他插件）；
      // 仅拒绝非生效状态的条目。绑定集合仍以本 Run 冻结修订为限。
      if (page.items.some(item => item.state !== 'ACTIVE' ||
          !(item.scope === 'shared' || item.scope === 'plugin'
            || (item.scope === 'project' && item.projectId === fixed.context.projectId)) ||
          !bound.has(key(item)) || !returned.has(key(item)))) return unavailable();
      return page;
    } catch { return unavailable(); }
  }
  function remember(items: readonly KnowledgeRef[]) {
    for (const item of items) {
      const { knowledgeId, revision, contentDigest } = item;
      observed.set(key(item), { knowledgeId, revision, contentDigest });
    }
  }
  const reader = Object.freeze({
    mode: 'PINNED_SERVICE' as const, pluginId,
    /** REV-DSH r7-C7 CR01：暴露来自已校验 worker 绑定文件的真实 runId（open 时由 parseRunBindingFile 验证，
     *  非请求自授、非 callId 推断）；每次读取重验绑定文件未被改动/失效，失效时按 getter 合同返回空串
     *  （fail-closed，插件据此拒绝跨 run/无 run 对齐）。 */
    get runId(): string {
      try {
        check();
        return runId;
      } catch {
        return '';
      }
    },
    search(..._args: unknown[]): never { throw new Error('KNOWLEDGE_CONSUME_LIVE_LIBRARY_DISABLED'); },
    /** Phase 0 反馈账（消费面）：插件回执经既定 HTTP 反馈路由落账，租户由服务端按连接凭据盖章。
     *  只接受绑定插件与绑定 Run 的反馈；访问实现未装配 recordFeedback 时显式报
     *  KNOWLEDGE_FEEDBACK_CHANNEL_UNAVAILABLE（调用方留痕），不静默吞。 */
    recordFeedback(
      context: { pluginId: string; projectId?: string },
      principal: { actorId: string; kind: 'service' },
      input: { knowledgeId: string; revision: number; kind: 'RETRIEVED' | 'USED'; runId: string },
    ) {
      const writeFeedback = (access as { recordFeedback?: unknown }).recordFeedback;
      if (typeof writeFeedback !== 'function') throw new Error('KNOWLEDGE_FEEDBACK_CHANNEL_UNAVAILABLE');
      if (context.pluginId !== pluginId) throw new Error('KNOWLEDGE_SCOPE_ESCALATION');
      if (input.runId !== runId) throw new Error('KNOWLEDGE_RUN_BINDING_UNAVAILABLE');
      return writeFeedback.call(access, principal, input);
    },
    /** KNW-23 消费面只读检索调用账（A01-01 r8）：仅本绑定 runId，不开放任意 id 查询；
     *  绑定失效/文件被改 → check() 失败关闭（KNOWLEDGE_RUN_BINDING_UNAVAILABLE）；账通道未装配
     *  或返回形状非法显式报错，供插件写簿/应写清单门禁核实「本 Run 已检索」，不静默降级。 */
    retrievalCalls: boundRetrievalCalls,
    /** A01-01 r8 裁决：consume 显式声明检索上下文——身份取 reader.runId getter 同款
     *  fail-closed 语义（每次重验绑定，失效返回空串，由插件门禁按 UNVERIFIED 拒绝）；
     *  账读取复用绑定-only retrievalCalls，读取异常拒绝，绝不静默降级为非 Run。 */
    retrievalContext() {
      let current: string;
      try {
        check();
        current = runId;
      } catch {
        current = '';
      }
      return {
        status: 'BOUND' as const,
        runId: current,
        retrievalCalls: (expectedRun: string) => boundRetrievalCalls(expectedRun),
      };
    },
    async searchPinnedForRun(request: KnowledgeContext, expectedRun: string, options: SearchOptions) {
      const { bind: _bind, ...page } = await search(request, expectedRun, options);
      remember(page.items);
      return page;
    },
    /** M3/D04：统一知识适配（消费面）——固定绑定校验后经服务端统一库检索，不回落旧库/活库。 */
    async unifiedPluginSearch(request: KnowledgeContext, expectedRun: string, options: SearchOptions = {}) {
      try {
        const fixed = check();
        if (expectedRun !== runId || request.pluginId !== pluginId || options.states?.some(state => state !== 'ACTIVE'))
          return unavailable();
        for (const field of ['orgId', 'region', 'projectId', 'scenario', 'edc', 'locale'] as const) {
          if (request[field] !== undefined && request[field] !== fixed.context[field]) return unavailable();
        }
        const callSearch = access.unifiedPluginSearch;
        if (typeof callSearch !== 'function') return unavailable();
        const page = await callSearch.call(access, principal, {
          runId,
          pluginId: request.pluginId,
          ...(fixed.context.projectId !== undefined ? { projectId: fixed.context.projectId } : {}),
          ...(fixed.context.scenario !== undefined ? { scenario: fixed.context.scenario } : {}),
          options: {
            ...(options.topics !== undefined ? { topics: options.topics } : {}),
            ...(options.scenarioFamilies !== undefined ? { scenarioFamilies: options.scenarioFamilies } : {}),
            ...(options.query !== undefined ? { query: options.query } : {}),
            ...(options.offset !== undefined ? { offset: options.offset } : {}),
            ...(options.limit !== undefined ? { limit: options.limit } : {}),
          },
        }) as { searchMode?: unknown; items?: unknown; snapshotDigest?: unknown } | undefined;
        check();
        if (!page || page.searchMode !== 'UNIFIED_SNAPSHOT' || !Array.isArray(page.items)
            || typeof page.snapshotDigest !== 'string' || !page.snapshotDigest) return unavailable();
        return page;
      } catch { return unavailable(); }
    },
    async review(requestPlugin: string, topics: string[], family: string) {
      const page = await search({ pluginId: requestPlugin }, runId, { topics, limit: 32 });
      const blocked = new Set(page.missingSlots.map(row => row.knowledgeId));
      for (const pair of page.conflicts) {
        blocked.add(pair.knowledgeId);
        blocked.add(pair.with);
      }
      const result = page.items.filter(row => !blocked.has(row.knowledgeId)).map(
        ({ knowledgeId, revision, contentDigest, method, preconditions, notApplicable, cardMeta }) => ({
          knowledgeId, revision, contentDigest, method, preconditions, notApplicable,
          edcFamilies: cardMeta?.appliesTo.edcFamilies ?? [],
        }),
      ).filter(row => (row.edcFamilies.includes(family) || row.edcFamilies.includes('any')) &&
        JSON.stringify(row).length <= 4096).slice(0, 5);
      remember(result);
      return result;
    },
  });
  return {
    reader,
    async searchRun(request: KnowledgeContext, expectedRun: string, options: SearchOptions) {
      const page = await search(request, expectedRun, options);
      remember(page.items);
      return { ...page, ok: true, applicable: true, mode: reader.mode };
    },
    async cite(expectedRun: string, payload: string) {
      if (!authority) throw new Error('KNOWLEDGE_CITATION_AUTHORITY_REQUIRED');
      try {
        const fixed = check();
        if (expectedRun !== runId) return unavailable();
        const parsed = JSON.parse(payload);
        if (!Array.isArray(parsed) || !parsed.length || parsed.length > 100) return unavailable();
        const refs = parsed.map(ref => {
          if (!ref || Object.keys(ref).some(k => !['knowledgeId','revision','contentDigest'].includes(k))) return unavailable();
          const seen = observed.get(key(ref));
          if (!seen) return unavailable();
          return { ...seen };
        });
        const expected = new Set(refs.map(key));
        if (expected.size !== refs.length) return unavailable();
        const { bindId, bindDigest, bindingEpoch, snapshotDigest } = fixed;
        const receipt = await authority({ runId, pluginId, bindId, bindDigest, bindingEpoch, snapshotDigest, refs });
        if (receipt?.runId !== runId || receipt.bindId !== bindId || !receipt.actorId?.trim() ||
            !receipt.roleId?.trim() || receipt.roleId === pluginId || !Array.isArray(receipt.accepted) ||
            receipt.accepted.length !== expected.size || !receipt.accepted.every(ref => expected.delete(key(ref)))) return unavailable();
        return { ok: true, recorded: receipt.accepted.map(({ knowledgeId, revision, contentDigest }) =>
          ({ knowledgeId, revision, contentDigest })) };
      } catch { throw new Error('KNOWLEDGE_CITATION_UNVERIFIED'); }
    },
  };
}
// 声明禁止安装成员，既有按键提取的宿主类型仍可判别两类能力。
export type ClinicalConsumer = ReturnType<typeof openClinicalConsumer>['reader'] & {
  readonly registerContribution?: never;
  readonly registerAgentManifest?: never;
  readonly importSeeds?: never;
};

/** 只能由已认证的受信宿主据固定 Run 解出。不得接受模型参数映射的岗位、账号或项目。
 * 每次提交重查，不持久缓存授权。若未配置 resolver，消费端仅有读能力。 */
export interface RegisteredRunGrant {
  runId: string;
  actorId: string;
  roleId: string;
  orgId: string;
  region: string;
  projectId: string;
  pluginId: string;
  bindId: string;
  bindDigest: string;
  bindingEpoch: number;
}

export function createPinnedCitationAuthority(
  service: KnowledgeService, resolveAuthorizedRun: (runId: string) => RegisteredRunGrant | undefined,
): PinnedCitationAuthority {
  return async input => {
    const grant = resolveAuthorizedRun(input.runId);
    if (!grant || grant.runId !== input.runId || !grant.actorId?.trim() || !/^clinical\.[a-z0-9.-]+$/.test(grant.roleId) ||
        grant.pluginId !== input.pluginId || grant.bindId !== input.bindId || grant.bindDigest !== input.bindDigest ||
        grant.bindingEpoch !== input.bindingEpoch || !input.refs.length || input.refs.length > 100 ||
        new Set(input.refs.map(key)).size !== input.refs.length) return unavailable();
    const { runId, actorId, roleId, orgId, region, bindId, bindDigest, bindingEpoch } = grant;
    return service.runInLearningTenant(orgId, () => {
      const principal = { actorId, orgId, region };
      const binding = service.getBinding(principal, { bindId, bindDigest });
      const snapshot = binding.snapshot;
      if (binding.bindingEpoch !== bindingEpoch || binding.scope.pluginId !== grant.pluginId ||
          binding.scope.projectId !== grant.projectId || snapshot.snapshotDigest !== input.snapshotDigest ||
          !service.revalidateBinding(principal, { bindId, bindDigest }).valid) return unavailable();
      const calls = service.retrievalCalls(runId).filter(call =>
        call.bindId === bindId && call.snapshotDigest === snapshot.snapshotDigest);
      for (const ref of input.refs) {
        if (!snapshot.records.some(row => key(row) === key(ref)) ||
            !calls.some(call => call.hits.some(hit =>
              hit.knowledgeId === ref.knowledgeId && hit.revision === ref.revision))) return unavailable();
        const current = service.get(snapshot.context, ref.knowledgeId, ref.revision);
        if (current.state !== 'ACTIVE' || current.contentDigest !== ref.contentDigest) return unavailable();
      }
      const result = service.cite(snapshot.context, runId, snapshot, input.refs, actorId, roleId);
      const accepted = [...result.recorded, ...result.existing];
      if (result.rejected.length || accepted.length !== input.refs.length) return unavailable();
      return { runId, bindId, roleId, actorId, accepted };
    });
  };
}
