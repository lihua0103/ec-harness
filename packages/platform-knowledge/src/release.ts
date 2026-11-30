/** L3 发布清单（§4 KnowledgeRelease / §5 release.* 行为合同）。
 *  从 KnowledgeService 抽出的内聚簇：发布/撤回/回滚/列举/指针/单读。
 *  仅依赖 KnowledgeStore 与调用方主体，不触碰 capture 等核心写入路径；类方法委托到此处，行为不变。 */
import { randomUUID } from 'node:crypto';
import type { KnowledgeStore } from './store.js';
import type { KnowledgePrincipal } from './identity-scope.js';
import type { KnowledgeReleaseEntry, KnowledgeReleasePointer, KnowledgeReleaseRecord } from './learning.js';
import { validateRevocationCode, type RevocationCode } from './feedback.js';
import { digest, identifier } from './schema.js';

const TRUSTED_EVAL_REFERENCE = /^(?:sha256[:/-])?[a-f0-9]{64}$/i;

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

export function publishRelease(
  store: KnowledgeStore,
  principal: KnowledgePrincipal,
  input: {
    pluginId: string;
    audience: string;
    entries: Array<{ knowledgeId: string; revision: number }>;
    evalReportRef?: string;
    expectedVersion: number;
  },
): { release: KnowledgeReleaseRecord; pointer: KnowledgeReleasePointer } {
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
  for (const raw of input.entries) {
    if (typeof raw?.knowledgeId !== 'string' || !Number.isSafeInteger(raw?.revision) || raw.revision < 1)
      throw new Error('RELEASE_ENTRIES_INVALID');
    if (seen.has(raw.knowledgeId)) throw new Error('RELEASE_ENTRY_DUPLICATE');
    seen.add(raw.knowledgeId);
    const record = store.get(raw.knowledgeId, raw.revision);
    if (!record || record.state !== 'ACTIVE') throw new Error('RELEASE_ENTRY_NOT_ACTIVE');
    if (record.scope !== 'plugin' || record.pluginId !== input.pluginId) throw new Error('RELEASE_ENTRY_PLUGIN_MISMATCH');
    if ((record.orgId ?? '') !== (principal.orgId ?? '') || (record.region ?? '') !== (principal.region ?? ''))
      throw new Error('RELEASE_ENTRY_TENANT_MISMATCH');
    entries.push({ knowledgeId: record.knowledgeId, revision: record.revision, contentDigest: record.contentDigest });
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
    releaseId: randomUUID(),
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
    createdAt: new Date().toISOString(),
  };
  return store.transaction(() => {
    store.releaseInsert(release);
    const pointer = store.releasePointerSwitch(input.pluginId, tenant, release.releaseId, manifestDigest, input.expectedVersion);
    return { release, pointer };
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
  identifier(principal.actorId);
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
  store.releaseWithdraw(releaseId, release.entries, reason, parsedCode);
  const withdrawnKeys = new Set(release.entries.map((entry) => `${entry.knowledgeId}@${entry.revision}`));
  const affectedReleases = store
    .releasesList({ orgId: principal.orgId, region: principal.region }, release.pluginId, { state: 'CURRENT' })
    .filter((other) => other.releaseId !== releaseId && other.entries.some((entry) => withdrawnKeys.has(`${entry.knowledgeId}@${entry.revision}`)))
    .map((other) => other.releaseId);
  return { releaseId, entries: release.entries, affectedReleases, code: parsedCode };
}

/** 回滚：只切换到仍获准（CURRENT）的清单；撤回条目不因回滚复活（台账继续生效）。 */
export function rollbackRelease(
  store: KnowledgeStore,
  principal: KnowledgePrincipal,
  input: { pluginId: string; expectedVersion: number; toReleaseId?: string; reason: string },
): { pointer: KnowledgeReleasePointer; release: KnowledgeReleaseRecord } {
  principalTenant(principal);
  identifier(input.pluginId);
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
  input: { pluginId: string; state?: KnowledgeReleaseRecord['state']; limit?: number },
): KnowledgeReleaseRecord[] {
  identifier(input.pluginId);
  if (input.state !== undefined && !['CURRENT', 'WITHDRAWN'].includes(input.state)) throw new Error('RELEASE_STATE_INVALID');
  return store.releasesList({ orgId: principal.orgId, region: principal.region }, input.pluginId, {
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
  const release = store.releaseGet(releaseId);
  if (!release || release.orgId !== (principal.orgId ?? '') || release.region !== (principal.region ?? '')) return undefined;
  return release;
}