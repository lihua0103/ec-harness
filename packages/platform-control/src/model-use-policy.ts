/** 正式模型探测的默认时效为五分钟，允许部署调整至一天以内。只用于模型路由。 */
import { isDeepStrictEqual } from 'node:util';
import { PlatformError } from './registry.js';
import type { ModelConfigSnapshot } from './models.js';
import type { ModelApprovalRecord, ModelHealthRecord } from './store.js';

export function productionHealthWindow(env: NodeJS.ProcessEnv): number | undefined {
  if (env.NODE_ENV !== 'production') return undefined;
  const raw = env.EC_CLINICAL_MODEL_HEALTH_MAX_AGE_MS;
  if (raw === undefined) return 300_000;
  if (!/^[1-9][0-9]*$/.test(raw) || Number(raw) > 86_400_000) {
    throw new PlatformError('PLATFORM_CONFIG_INVALID', 'EC_CLINICAL_MODEL_HEALTH_MAX_AGE_MS');
  }
  return Number(raw);
}

export function healthyForUse(
  fact: ModelHealthRecord | undefined, selectionId: string, digest: string, maxAgeMs: number, now: number,
): boolean {
  if (!fact || fact.selectionId !== selectionId || fact.state !== 'healthy' || !digest ||
      fact.catalogDigest !== digest || typeof fact.checkedAt !== 'string') return false;
  const age = now - Date.parse(fact.checkedAt);
  return Number.isFinite(age) && age >= 0 && age < maxAgeMs;
}

export function approvalForUse(
  approval: ModelApprovalRecord | undefined, selectionId: string, digest: string, production: boolean, now: number,
): 'active' | 'required' | 'expired' {
  if (!approval || approval.state !== 'ACTIVE') return 'required';
  if (production && (!digest || approval.catalogDigest !== digest || approval.selectionId !== selectionId ||
      typeof approval.approvedBy !== 'string' || !approval.approvedBy.trim() || approval.revokedAt !== undefined ||
      typeof approval.approvedAt !== 'string' || !(Date.parse(approval.approvedAt) <= now))) return 'required';
  if (approval.expiresAt !== undefined &&
      (typeof approval.expiresAt !== 'string' || !(Date.parse(approval.expiresAt) > now))) return 'expired';
  return 'active';
}

/** 服务负责目录、健康与审批。执行器在任何副作用前核对 Run 的固定快照，并持有独立副本。 */
export function workerModelSnapshot(
  bound: ModelConfigSnapshot | null | undefined,
  supplied: ModelConfigSnapshot | null | undefined,
  production = process.env.NODE_ENV === 'production',
): ModelConfigSnapshot | null {
  if (!production) return supplied ?? null;
  if (!bound || !supplied) throw new PlatformError('MODEL_SELECTION_REQUIRED');
  const keys = [bound.selectionId, bound.provider, bound.model, bound.adapter, bound.catalogId,
    bound.catalogDigest, bound.runtimeBundleDigest];
  if (keys.some(value => typeof value !== 'string' || !value || value.trim() !== value) ||
      !bound.options || typeof bound.options !== 'object' || Array.isArray(bound.options) ||
      !Number.isFinite(Date.parse(bound.selectedAt)) || !isDeepStrictEqual(bound, supplied)) {
    throw new PlatformError('WORKER_MODEL_ROUTE_MISMATCH');
  }
  return structuredClone(bound);
}
