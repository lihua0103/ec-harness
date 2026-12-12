/** KNW-22：读取面消费许可校验——只对「已登记消费许可的修订」生效。
 *
 *  纯函数，不碰库：修订有没有许可、许可判定全部经入参端口与 decideConsumption。
 *  没有许可记录的修订不受消费许可约束，照常放行；有许可而请求未带消费身份一律拒绝。
 */
import { decideConsumption } from './license.js';
import type { ConsumptionDenyCode, ConsumptionLicense } from './license.js';
import { decideCrossRegionConsumption, type CrossRegionConsumptionRequest } from '../residency/cross-region-barrier.js';
import type { RevisionLifecycleRecord } from './consumption-store.js';
import type { KnowledgeRecord, State } from '../schema.js';

/** 消费身份：读取请求声明的主体、角色与用途；区域与项目由服务端从上下文派生，不由请求自报。 */
export interface ConsumptionConsumer {
  subject: string;
  role: string;
  purpose: string;
}

/** 一条被消费许可挡下的记录：稳定拒绝码随结果返回（不抛异常）。 */
export interface ConsumptionDenial {
  knowledgeId: string;
  revision: number;
  code: ConsumptionDenyCode | 'KNOWLEDGE_CONSUMER_REQUIRED' | 'KNOWLEDGE_CROSS_REGION_DENIED';
  /** KNW-25：跨区屏障拒绝时的屏障原因码（LOG_INVALID / NOT_APPROVED / …）。 */
  reason?: string;
}

/** 记录状态 → 生命周期值（KNW-22 口径）：ACTIVE → ACTIVE、REVOKED → WITHDRAWN、其余 → CANDIDATE。 */
function stateToLifecycle(state: State): 'ACTIVE' | 'WITHDRAWN' | 'CANDIDATE' {
  if (state === 'ACTIVE') return 'ACTIVE';
  if (state === 'REVOKED') return 'WITHDRAWN';
  return 'CANDIDATE';
}

/** 逐条记录判定消费许可：
 *  - licensesOf 为空 → 直接放行（该修订从未登记消费许可，不受约束）；
 *  - 有许可而 consumer 为 undefined → 拒绝 KNOWLEDGE_CONSUMER_REQUIRED（不泄露正文）；
 *  - 否则对每份许可调 decideConsumption（consumer 补上服务端派生的 region、projectId；
 *    state 由 lifecycleOf 的现行裁定、记录状态映射与 audiencePublishedOf 拼出）：
 *    任一份许可允许即放行，全部拒绝时取第一份许可的拒绝码。
 *  不修改入参；返回的数组均为新建。 */
export function consumableRecords<T extends { knowledgeId: string; revision: number; record: KnowledgeRecord }>(input: {
  records: readonly T[];
  consumer: ConsumptionConsumer | undefined;
  at: string;
  region: string | undefined;
  projectId: string | undefined;
  lifecycleOf(knowledgeId: string, revision: number): RevisionLifecycleRecord | undefined;
  licensesOf(knowledgeId: string, revision: number): readonly ConsumptionLicense[];
  audiencePublishedOf(knowledgeId: string, revision: number): boolean;
  /** KNW-25：跨区屏障端口——对获准跨区副本返回条目/台账/策略/权威水位；未接线或非跨区条目不返回。 */
  barrierOf?(knowledgeId: string, revision: number): Omit<CrossRegionConsumptionRequest, 'at'> | undefined;
}): { allowed: readonly T[]; denied: readonly ConsumptionDenial[] } {
  const allowed: T[] = [];
  const denied: ConsumptionDenial[] = [];
  for (const entry of input.records) {
    // KNW-25：放行前先过跨区屏障；未获准副本直接拒绝并记录屏障原因（失败关闭）。
    const barrier = input.barrierOf?.(entry.knowledgeId, entry.revision);
    if (barrier) {
      const verdict = decideCrossRegionConsumption({ ...barrier, at: input.at });
      if (!verdict.ok) {
        denied.push({ knowledgeId: entry.knowledgeId, revision: entry.revision, code: 'KNOWLEDGE_CROSS_REGION_DENIED', reason: verdict.code });
        continue;
      }
    }
    const licenses = input.licensesOf(entry.knowledgeId, entry.revision);
    // 无许可记录：不在消费许可约束范围内。
    if (licenses.length === 0) {
      allowed.push(entry);
      continue;
    }
    // 有许可就必须声明消费身份；区域与项目由上下文派生补齐。
    if (input.consumer === undefined) {
      denied.push({ knowledgeId: entry.knowledgeId, revision: entry.revision, code: 'KNOWLEDGE_CONSUMER_REQUIRED' });
      continue;
    }
    const lifecycleRow = input.lifecycleOf(entry.knowledgeId, entry.revision);
    // 业务裁定通道不产生技术验证口径；license.ts 的判定不读 validationScope，按最小口径补齐形状。
    const state = {
      knowledgeId: entry.knowledgeId,
      revision: entry.revision,
      lifecycle: lifecycleRow?.lifecycle ?? stateToLifecycle(entry.record.state),
      validationScope: 'TOOL_REGRESSION' as const,
      audiencePublished: input.audiencePublishedOf(entry.knowledgeId, entry.revision),
      activation: lifecycleRow?.activation ?? null,
    };
    const consumer = {
      ...input.consumer,
      ...(input.region !== undefined ? { region: input.region } : { region: '' }),
      projectId: input.projectId,
    };
    let firstCode: ConsumptionDenial['code'] | undefined;
    let permitted = false;
    for (const license of licenses) {
      const decision = decideConsumption({ consumer, at: input.at, license, state });
      if (decision.allowed) {
        permitted = true;
        break;
      }
      if (firstCode === undefined) firstCode = decision.code;
    }
    if (permitted) allowed.push(entry);
    else denied.push({ knowledgeId: entry.knowledgeId, revision: entry.revision, code: firstCode ?? 'KNOWLEDGE_CONSUMER_REQUIRED' });
  }
  return { allowed, denied };
}
