/** L3 发布清单（§4 KnowledgeRelease / §5 release.* 行为合同）。
 *  从 KnowledgeService 抽出的内聚簇：发布/撤回/回滚/列举/指针/单读。
 *  仅依赖 KnowledgeStore 与调用方主体，不触碰 capture 等核心写入路径；类方法委托到此处，行为不变。 */
import { randomUUID } from 'node:crypto';
import { hasClinicalReview, reviewSource } from './learning/clinical-review.js';
import type { ImpactIndexScope, KnowledgeStore } from './store.js';
import type { KnowledgeContext } from './schema.js';
import type { KnowledgePrincipal } from './identity-scope.js';
import type { KnowledgeReleaseEntry, KnowledgeReleasePointer, KnowledgeReleaseRecord } from './learning.js';
import { validateRevocationCode, type RevocationCode } from './feedback.js';
import { requestRevalidation, type FeedbackDeps } from './feedback-ledger.js';
import { digest, identifier } from './schema.js';
import { decideFormPromotion, formOfRecord, type KnowledgeForm } from './consumption/form-promotion.js';

const TRUSTED_EVAL_REFERENCE = /^(?:sha256[:/-])?[a-f0-9]{64}$/i;

/** 可信摘要句柄：接受 64-hex 或 sha256: 前缀形式，归一为纯小写 hex；形状不符返回 undefined。
 *  策略文件封印（releasePolicyDigest）与发布评测引用共用同一摘要口径。 */
export function trustedDigestRef(value: string): string | undefined {
  const match = TRUSTED_EVAL_REFERENCE.exec(value.trim());
  return match ? match[0].toLowerCase().replace(/^sha256[:/-]/i, '') : undefined;
}

/** 主体归属：校验 actor/org/region 标识并归一为租户键（与 KnowledgeService.principalTenant 同逻辑）。 */
export function principalTenant(principal: KnowledgePrincipal): { orgId?: string; region?: string } {
  identifier(principal.actorId);
  if (principal.orgId !== undefined) identifier(principal.orgId);
  if (principal.region !== undefined) identifier(principal.region);
  return {
    ...(principal.orgId !== undefined ? { orgId: principal.orgId } : {}),
    ...(principal.region !== undefined ? { region: principal.region } : {}),
  };
}

/** H04-01：自动发布策略（组织签署的版本化策略）。缺省 = 未签署 → 自动晋级一律失败关闭。
 *  A4（shadow/canary 到限定受众）与 A5（默认受众晋级）分开授权；缩减阈值与最小保留覆盖在此冻结。 */
export interface ReleasePolicy {
  policyVersion: string;
  /** A4：允许 shadow/canary 与限定受众 ACTIVE。 */
  allowAudienceRelease: boolean;
  /** A5：允许对默认受众自动晋级。 */
  allowDefaultPromote: boolean;
  /** 相对当前清单允许缩减的最大条目数/比例（超限拒绝）。 */
  maxShrinkEntries?: number;
  maxShrinkRatio?: number;
  /** 晋级前要求的最低观测窗口（毫秒）与 canary 最低样本数。 */
  minObservationMs?: number;
  minCanarySamples?: number;
  /** 组织策略签署主体（与执行发布的 agent 分离）。 */
  approvedBy: string;
  /** 到期时间（ISO）；过期策略不再授权。 */
  expiresAt?: string;
}
export type ReleaseStage = 'STAGED' | 'SHADOW' | 'CANARY' | 'ACTIVE';
export interface ReleaseStageInput {
  stage: ReleaseStage;
  /** shadow/canary 观测事实：样本数与观测时长（由发布方提供，服务端只按策略核对）。 */
  samples?: number;
  observedMs?: number;
  /** 指标退化标记：任一为 true 即拒绝晋级。 */
  regression?: boolean;
}
/** 策略是否可用：存在、未过期、A4/A5 授权位符合本次动作。 */
export function releasePolicyUsable(
  policy: ReleasePolicy | undefined,
  need: 'audience' | 'default',
  nowMs: number = Date.now(),
): { ok: boolean; reason?: string } {
  if (!policy) return { ok: false, reason: 'RELEASE_POLICY_MISSING' };
  if (typeof policy.policyVersion !== 'string' || !policy.policyVersion.trim()) return { ok: false, reason: 'RELEASE_POLICY_INVALID' };
  if (typeof policy.approvedBy !== 'string' || !policy.approvedBy.trim()) return { ok: false, reason: 'RELEASE_POLICY_UNAPPROVED' };
  if (policy.expiresAt !== undefined) {
    const expires = Date.parse(policy.expiresAt);
    if (!Number.isFinite(expires) || nowMs >= expires) return { ok: false, reason: 'RELEASE_POLICY_EXPIRED' };
  }
  if (need === 'audience' && policy.allowAudienceRelease !== true) return { ok: false, reason: 'RELEASE_POLICY_DENIED' };
  if (need === 'default' && policy.allowDefaultPromote !== true) return { ok: false, reason: 'RELEASE_POLICY_DENIED' };
  return { ok: true };
}

/** 组织签署策略的封闭形状校验：cordis 装配（KNOWLEDGE_CONFIG_INVALID:releasePolicy.*）与
 *  authority-cli 受管供给（KNOWLEDGE_AUTHORITY_CONFIG_INVALID:releasePolicy.*）共用同一判定，
 *  只由 fail 回调决定部署面错误码。部署写错就启动失败，绝不静默不生效。 */
export function validateReleasePolicyShape(value: unknown, fail: (field: string) => never): ReleasePolicy {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail('shape');
  const p = value as Record<string, unknown>;
  if (typeof p.policyVersion !== 'string' || !p.policyVersion.trim()) return fail('policyVersion');
  if (typeof p.approvedBy !== 'string' || !p.approvedBy.trim()) return fail('approvedBy');
  for (const flag of ['allowAudienceRelease', 'allowDefaultPromote'] as const) {
    if (typeof p[flag] !== 'boolean') return fail(flag);
  }
  for (const num of ['maxShrinkEntries', 'maxShrinkRatio', 'minObservationMs', 'minCanarySamples'] as const) {
    if (p[num] !== undefined && (typeof p[num] !== 'number' || !Number.isFinite(p[num]))) return fail(num);
  }
  if (p.expiresAt !== undefined && (typeof p.expiresAt !== 'string' || Number.isNaN(Date.parse(p.expiresAt)))) return fail('expiresAt');
  return p as unknown as ReleasePolicy;
}
/** 缩减检查：新清单相对当前指针清单的减少必须在上限内（条目数与比例双闸）。 */
export function releaseShrinkAllowed(
  policy: ReleasePolicy | undefined,
  currentCount: number,
  nextCount: number,
): { ok: boolean; reason?: string; removed?: number } {
  if (currentCount === 0) return { ok: true, removed: 0 };
  const removed = Math.max(currentCount - nextCount, 0);
  if (removed === 0) return { ok: true, removed: 0 };
  const maxEntries = policy?.maxShrinkEntries;
  if (maxEntries !== undefined && removed > maxEntries) return { ok: false, reason: 'RELEASE_SHRINK_BLOCKED', removed };
  const maxRatio = policy?.maxShrinkRatio;
  if (maxRatio !== undefined && removed / currentCount > maxRatio) return { ok: false, reason: 'RELEASE_SHRINK_BLOCKED', removed };
  // 未签策略时任何缩减都拒绝（失败关闭）。
  if (maxEntries === undefined && maxRatio === undefined) return { ok: false, reason: 'RELEASE_SHRINK_BLOCKED', removed };
  return { ok: true, removed };
}

/** H04-01：发布阶段推进（STAGED→SHADOW→CANARY→ACTIVE）。shadow 只读不写业务；
 *  canary 需满足最低样本/观测窗口且无回归标记；任一门不满足即失败关闭，阶段不推进。
 *  同一指针只用 CAS（expectedVersion）竞争，唯一赢家；不在此函数里改指针，由 publish/promote 完成。 */
export function advanceReleaseStage(
  release: KnowledgeReleaseRecord,
  from: ReleaseStage,
  input: ReleaseStageInput,
  policy?: ReleasePolicy,
): { release: KnowledgeReleaseRecord; stage: ReleaseStage } {
  const order: ReleaseStage[] = ['STAGED', 'SHADOW', 'CANARY', 'ACTIVE'];
  // QA P0-4：以库内持久阶段为准，不信任调用方自报的 from（否则可直接 from=CANARY 跳到 ACTIVE）。
  const persisted = (release.stage ?? 'STAGED') as ReleaseStage;
  if (persisted !== from) throw new Error(`RELEASE_STAGE_STALE:persisted=${persisted},declared=${from}`);
  const fromIndex = order.indexOf(from);
  const toIndex = order.indexOf(input.stage);
  if (fromIndex < 0) throw new Error('RELEASE_STAGE_INVALID');
  if (toIndex !== fromIndex + 1) throw new Error('RELEASE_STAGE_ORDER_INVALID');
  const usable = releasePolicyUsable(policy, input.stage === 'ACTIVE' ? 'default' : 'audience');
  if (!usable.ok) throw new Error(usable.reason!);
  if (input.regression === true) throw new Error('RELEASE_METRICS_REGRESSED');
  if (input.stage === 'CANARY') {
    const minSamples = policy?.minCanarySamples;
    if (minSamples !== undefined && (input.samples ?? 0) < minSamples) throw new Error('RELEASE_CANARY_SAMPLES_INSUFFICIENT');
    const minWindow = policy?.minObservationMs;
    if (minWindow !== undefined && (input.observedMs ?? 0) < minWindow) throw new Error('RELEASE_OBSERVATION_WINDOW_SHORT');
  }
  return { release, stage: input.stage };
}

/** 发布/撤回/回滚/阶段推进是治理动作：只允许 operator 主体。计划 §3 明确要求「发布策略主体」
 *  「发布/安全撤回角色」；此前实现只校验 actorId 形状，agent/employee/validator 均可发布与撤回，
 *  而撤回会写全局失效台账（影响所有受众）。此处统一收口。 */
export function assertReleaseAuthority(principal: KnowledgePrincipal, action: string): void {
  if (!principal || typeof principal !== 'object') throw new Error('RELEASE_POLICY_DENIED');
  identifier(principal.actorId);
  if (principal.kind !== 'operator') throw new Error(`RELEASE_AUTHORITY_REQUIRED:${action}`);
}

export function publishRelease(
  store: KnowledgeStore,
  principal: KnowledgePrincipal,
  input: {
    pluginId: string;
    audience: string;
    /** KNW-18：条目可显式声明目标形态；高于记录派生形态的升级必须带 changeRef 走本发布路径。 */
    entries: Array<{ knowledgeId: string; revision: number; form?: KnowledgeForm }>;
    evalReportRef?: string;
    /** KNW-18：形态升级对应的软件变更引用（升级必填）。 */
    changeRef?: string;
    expectedVersion: number;
  },
  /** H04-01：组织发布策略；缺省时按未签署处理（自动晋级失败关闭，缩减一律拒绝）。 */
  policy?: ReleasePolicy,
  /** H04-01：强制策略模式；false 时保留旧兼容路径（不启用策略门）。 */
  enforcePolicy = false,
): { release: KnowledgeReleaseRecord; pointer: KnowledgeReleasePointer } {
  assertReleaseAuthority(principal, 'publish');
  const tenant = principalTenant(principal);
  identifier(input.pluginId);
  if (typeof input.audience !== 'string' || !input.audience.trim() || input.audience.length > 160)
    throw new Error('RELEASE_AUDIENCE_INVALID');
  identifier(input.audience);
  if (input.evalReportRef !== undefined) {
    if (typeof input.evalReportRef !== 'string' || !input.evalReportRef.trim() || input.evalReportRef.length > 512)
      throw new Error('RELEASE_EVAL_REF_INVALID');
    // Only an opaque, digest-shaped reference is a trusted handle. Free text (request metadata,
    // incident fragments, markers) is refused before any ledger row is written.
    if (!TRUSTED_EVAL_REFERENCE.test(input.evalReportRef.trim())) throw new Error('RELEASE_EVAL_REF_UNTRUSTED');
  }
  if (!Array.isArray(input.entries) || !input.entries.length || input.entries.length > 256)
    throw new Error('RELEASE_ENTRIES_INVALID');
  if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 0)
    throw new Error('RELEASE_VERSION_INVALID');
  const entries: KnowledgeReleaseEntry[] = [];
  const seen = new Set<string>();
  const releaseId = randomUUID();
  for (const raw of input.entries) {
    if (typeof raw?.knowledgeId !== 'string' || !Number.isSafeInteger(raw?.revision) || raw.revision < 1)
      throw new Error('RELEASE_ENTRIES_INVALID');
    if (seen.has(raw.knowledgeId)) throw new Error('RELEASE_ENTRY_DUPLICATE');
    seen.add(raw.knowledgeId);
    // v21（STG-08）：条目读取按发布主体租户命名空间限定——跨租户同 id@rev 各自成行时，
    // 无租户的全局读会取到先插入的他租户行，:200 的租户一致性校验因此误伤合法发布。
    // 缺省 undefined 字段按 coreCrud.get 契约不加过滤，保持旧读口径。
    const record = store.get(raw.knowledgeId, raw.revision, { orgId: principal.orgId, region: principal.region });
    if (!record || record.state !== 'ACTIVE') throw new Error('RELEASE_ENTRY_NOT_ACTIVE');
    if (record.scope !== 'plugin' || record.pluginId !== input.pluginId) throw new Error('RELEASE_ENTRY_PLUGIN_MISMATCH');
    if ((record.orgId ?? '') !== (principal.orgId ?? '') || (record.region ?? '') !== (principal.region ?? ''))
      throw new Error('RELEASE_ENTRY_TENANT_MISMATCH');
    const origin = reviewSource(store, record);
    if (origin.clinical && !hasClinicalReview(store, record, origin.source)) throw new Error('RELEASE_ENTRY_NOT_ACTIVE');
    // KNW-18：形态随清单记录；请求形态高于记录派生形态时必须经软件发布 + 变更引用，模型一律拒绝。
    const recordedForm = formOfRecord(record);
    let form: KnowledgeForm = recordedForm;
    if (raw.form !== undefined) {
      if (raw.form !== recordedForm) {
        const promotion = decideFormPromotion({
          knowledgeId: record.knowledgeId,
          revision: record.revision,
          from: recordedForm,
          to: raw.form,
          requester: principal.kind === 'operator' ? 'operator' : 'model',
          releaseId,
          ...(input.changeRef !== undefined ? { changeRef: input.changeRef } : {}),
        });
        if (!promotion.ok) throw new Error(`RELEASE_FORM_PROMOTION_DENIED:${promotion.code}`);
      }
      form = raw.form;
    }
    entries.push({ knowledgeId: record.knowledgeId, revision: record.revision, contentDigest: record.contentDigest, form });
  }
  // evalReportRef 的语义核验：形状合法只是第一层；引用必须命中本插件、本清单某条目已应用的
  // ACTIVATED 验证回执，否则只是一个无法核对的 64 位句柄。
  if (input.evalReportRef !== undefined) {
    const normalized = input.evalReportRef.trim().replace(/^sha256[:/-]/i, '').toLowerCase();
    const receipt = store.receiptByDigest(normalized);
    if (!receipt || receipt.pluginId !== input.pluginId || receipt.outcome !== 'ACTIVATED')
      throw new Error('RELEASE_EVAL_REF_UNKNOWN');
    if (!entries.some((entry) => entry.knowledgeId === receipt.knowledgeId && entry.revision === receipt.revision))
      throw new Error('RELEASE_EVAL_REF_TARGET_MISMATCH');
  }
  const currentPointer = store.releasePointer(input.pluginId, tenant);
  const prevReleaseId = currentPointer?.releaseId;
  // H04-01：强制模式下组织策略必须可用（A4 受众发布 / A5 默认晋级分开授权）；无策略即拒绝。
  if (enforcePolicy) {
    const need: 'audience' | 'default' = input.audience === 'default' ? 'default' : 'audience';
    const policyCheck = releasePolicyUsable(policy, need);
    if (!policyCheck.ok) throw new Error(policyCheck.reason!);
    // 缩减保护——相对当前指针清单的减少必须在策略上限内。
    if (currentPointer) {
      const current = store.releaseGet(currentPointer.releaseId);
      const shrink = releaseShrinkAllowed(policy, current?.entries.length ?? 0, entries.length);
      if (!shrink.ok) throw new Error(shrink.reason!);
    }
  }
  const manifestBody = {
    schemaVersion: 1,
    pluginId: input.pluginId,
    orgId: principal.orgId ?? '',
    region: principal.region ?? '',
    audience: input.audience,
    entries,
    ...(prevReleaseId !== undefined ? { prevReleaseId } : {}),
  };
  const manifestDigest = digest(manifestBody);
  const release: KnowledgeReleaseRecord = {
    releaseId,
    pluginId: input.pluginId,
    orgId: principal.orgId ?? '',
    region: principal.region ?? '',
    audience: input.audience,
    entries,
    manifestDigest,
    ...(input.evalReportRef !== undefined ? { evalReportRef: input.evalReportRef } : {}),
    approver: principal.actorId,
    ...(prevReleaseId !== undefined ? { prevReleaseId } : {}),
    state: 'CURRENT',
    // QA P0-4：阶段持久化从发布即开始（内存对象与库一致，否则调用方拿到的 release.stage 为 undefined）。
    stage: 'STAGED',
    createdAt: new Date().toISOString(),
  };
  return store.transaction(() => {
    store.releaseInsert(release);
    const pointer = store.releasePointerSwitch(input.pluginId, tenant, release.releaseId, manifestDigest, input.expectedVersion);
    return { release, pointer };
  });
}

/** KNW-26：变更事件后持久化影响索引（有范围 + 待验证），并复用 feedback-ledger 的
 *  REVALIDATION_REQUESTED 队列对受影响知识发重评请求——不新造第二条队列。
 *  deps 只做存在性判定：条目在发布时已通过 ACTIVE/租户校验，撤回不改变其可见范围。 */
function recordWithdrawalImpact(
  store: KnowledgeStore,
  principal: KnowledgePrincipal,
  release: KnowledgeReleaseRecord,
  byEntry: Map<string, Set<string>>,
): void {
  const context: KnowledgeContext = {
    pluginId: release.pluginId,
    orgId: release.orgId,
    region: release.region,
  };
  const deps: FeedbackDeps = {
    // v21（STG-08）：撤回影响链的修订读取按 release 租户命名空间限定——跨租户同 id@rev 各自成行时，
    // 无租户的全局读会取到先插入的他租户行，把复评请求/影响范围套错租户。
    get: (_context, id, revision) => {
      const record = revision === undefined
        ? store.get(id, undefined, { orgId: release.orgId, region: release.region })
        : store.get(id, revision, { orgId: release.orgId, region: release.region });
      if (!record) throw new Error('KNOWLEDGE_NOT_FOUND');
      return record;
    },
    visible: () => true,
    ensureLearningEnabled: () => {},
    autoRecallThreshold: undefined,
  };
  const createdAt = new Date().toISOString();
  store.transaction(() => {
    for (const entry of release.entries) {
      const record = store.get(entry.knowledgeId, entry.revision, { orgId: release.orgId, region: release.region });
      // 每个受影响知识的影响清单按「仍 CURRENT 且引用同一 knowledge@revision」逐条计算，
      // 不能把清单级的并集平摊给所有条目。
      const affectedReleaseIds = [...(byEntry.get(`${entry.knowledgeId}@${entry.revision}`) ?? [])];
      const scope: ImpactIndexScope = {
        audiences: [release.audience],
        regions: [release.region],
        projects: record?.projectId !== undefined && record.projectId !== '' ? [record.projectId] : [],
      };
      store.impactIndexInsert({
        impactId: randomUUID(),
        knowledgeId: entry.knowledgeId,
        revision: entry.revision,
        changeKind: 'RELEASE_WITHDRAWN',
        scope,
        affectedReleaseIds,
        status: 'PENDING_VALIDATION',
        createdAt,
      });
      requestRevalidation(store, deps, context, principal, {
        knowledgeId: entry.knowledgeId,
        revision: entry.revision,
        reasonCode: 'OUTDATED',
        note: 'RELEASE_WITHDRAWN',
      });
    }
  });
}

/** 撤回：先阻止新取用（台账逐条失效），返回影响范围供控制面列出待复核 Run；不改写历史事实。 */
export function withdrawRelease(
  store: KnowledgeStore,
  principal: KnowledgePrincipal,
  releaseId: string,
  reason: string,
  code: RevocationCode = 'OTHER',
): {
  releaseId: string;
  entries: KnowledgeReleaseEntry[];
  affectedReleases: string[];
  code: RevocationCode;
} {
  assertReleaseAuthority(principal, 'withdraw');
  if (typeof reason !== 'string' || !reason.trim() || reason.length > 2000) throw new Error('RELEASE_REASON_INVALID');
  // P2 fix: withdraw reason is operator audit text, not free-form knowledge content.
  // Reject obvious sensitive markers (long digit runs, likely IDs) to keep the audit log clean.
  if (/\d{12,}/.test(reason)) throw new Error('RELEASE_REASON_INVALID');
  const parsedCode = validateRevocationCode(code);
  const release = store.releaseGet(releaseId);
  // 跨租户与不存在对无权限方不可区分。
  if (!release || release.orgId !== (principal.orgId ?? '') || release.region !== (principal.region ?? ''))
    throw new Error('RELEASE_NOT_FOUND');
  if (release.state !== 'CURRENT') throw new Error('RELEASE_ALREADY_WITHDRAWN');
  // 撤回、受影响索引、复核任务同一事务。按键集分页遍历一次，按条目聚合并复用同一份结果。
  return store.transaction(() => {
    store.releaseWithdraw(releaseId, release.entries, reason, parsedCode);
    const tenant = { orgId: principal.orgId, region: principal.region };
    const byEntry = new Map(release.entries.map(e => [`${e.knowledgeId}@${e.revision}`, new Set<string>()]));
    const affected = new Set<string>();
    let after: { createdAt: string; releaseId: string } | undefined;
    const limit = 200;
    for (;;) {
      const page = store.releasesList(tenant, release.pluginId, { state: 'CURRENT', limit, after });
      for (const other of page) {
        if (other.releaseId === releaseId) continue;
        for (const entry of other.entries) {
          const matches = byEntry.get(`${entry.knowledgeId}@${entry.revision}`);
          if (!matches) continue;
          matches.add(other.releaseId);
          affected.add(other.releaseId);
        }
      }
      if (page.length < limit) break;
      const last = page[page.length - 1]!;
      if (last.releaseId === after?.releaseId) throw new Error('RELEASE_CURSOR_STALLED');
      after = { createdAt: last.createdAt, releaseId: last.releaseId };
    }
    recordWithdrawalImpact(store, principal, release, byEntry);
    return { releaseId, entries: release.entries, affectedReleases: [...affected], code: parsedCode };
  });
}

/** 回滚：只切换到仍获准（CURRENT）的清单；撤回条目不因回滚复活（台账继续生效）。 */
export function rollbackRelease(
  store: KnowledgeStore,
  principal: KnowledgePrincipal,
  input: { pluginId: string; expectedVersion: number; toReleaseId?: string; reason: string },
): { pointer: KnowledgeReleasePointer; release: KnowledgeReleaseRecord } {
  principalTenant(principal);
  identifier(input.pluginId);
  assertReleaseAuthority(principal, 'rollback');
  if (typeof input.reason !== 'string' || !input.reason.trim()) throw new Error('RELEASE_REASON_INVALID');
  if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 0) throw new Error('RELEASE_VERSION_INVALID');
  const tenant = { orgId: principal.orgId, region: principal.region };
  const current = store.releasePointer(input.pluginId, tenant);
  if (!current) throw new Error('RELEASE_POINTER_MISSING');
  if (current.version !== input.expectedVersion) throw new Error('RELEASE_VERSION_STALE');
  let target: KnowledgeReleaseRecord | undefined;
  if (input.toReleaseId !== undefined) {
    identifier(input.toReleaseId);
    target = store.releaseGet(input.toReleaseId);
    if (!target || target.pluginId !== input.pluginId || target.orgId !== (principal.orgId ?? '') || target.region !== (principal.region ?? ''))
      throw new Error('RELEASE_NOT_FOUND');
  } else {
    const currentRelease = store.releaseGet(current.releaseId);
    target = currentRelease?.prevReleaseId !== undefined ? store.releaseGet(currentRelease.prevReleaseId) : undefined;
  }
  if (!target) throw new Error('RELEASE_ROLLBACK_TARGET_MISSING');
  if (target.state !== 'CURRENT') throw new Error('RELEASE_ROLLBACK_TARGET_WITHDRAWN');
  const pointer = store.releasePointerSwitch(input.pluginId, tenant, target.releaseId, target.manifestDigest, input.expectedVersion);
  return { pointer, release: target };
}

export function releasesList(
  store: KnowledgeStore,
  principal: KnowledgePrincipal,
  input: { pluginId: string; state?: KnowledgeReleaseRecord['state']; limit?: number; after?: { createdAt: string; releaseId: string } },
): KnowledgeReleaseRecord[] {
  identifier(input.pluginId);
  if (input.state !== undefined && !['CURRENT', 'WITHDRAWN'].includes(input.state)) throw new Error('RELEASE_STATE_INVALID');
  if (input.after !== undefined && (typeof input.after?.createdAt !== 'string'
    || !input.after.createdAt || input.after.createdAt.length > 64 || typeof input.after.releaseId !== 'string'
    || !input.after.releaseId || input.after.releaseId.length > 256)) throw new Error('RELEASE_CURSOR_INVALID');
  return store.releasesList({ orgId: principal.orgId, region: principal.region }, input.pluginId, {
    ...(input.after !== undefined ? { after: input.after } : {}),
    ...(input.state !== undefined ? { state: input.state } : {}),
    ...(input.limit !== undefined ? { limit: input.limit } : {}),
  });
}

export function releasePointerInfo(
  store: KnowledgeStore,
  principal: KnowledgePrincipal,
  pluginId: string,
): KnowledgeReleasePointer | undefined {
  identifier(pluginId);
  return store.releasePointer(pluginId, { orgId: principal.orgId, region: principal.region });
}

/** 读取单个发布（租户掩蔽：跨租户与不存在对无权限方不可区分）。 */
export function getRelease(
  store: KnowledgeStore,
  principal: KnowledgePrincipal,
  releaseId: string,
): KnowledgeReleaseRecord | undefined {
  identifier(principal.actorId);
  const release = store.releaseGet(releaseId, true);
  if (!release || release.orgId !== (principal.orgId ?? '') || release.region !== (principal.region ?? '')) return undefined;
  // 支持只提供逐条台账读取的注入端。清单仍可为 CURRENT，条目撤回不改写其历史状态。
  const withdrawnEntries = release.withdrawnEntries ?? release.entries
    .filter(entry => store.releaseWithdrawal(entry.knowledgeId, entry.revision, { orgId: release.orgId, region: release.region }))
    .map(({ knowledgeId, revision }) => ({ knowledgeId, revision }));
  return { ...release, withdrawnEntries };
}