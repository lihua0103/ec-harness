/** S8 生产持久读取统一权威复验（非 PG）：
 *  - 损坏的评测闸回执（带 kind/gate 标记但结构坏）或开关开启时的旧口径记录一律最小拒绝；
 *  - 关态仅无闸标记的合法旧记录可回退旧 publicVerdict（保留原有生产复验回调）；
 *  - 合法闸回执必须先过纯结构校验（必要非充分），再凭受信 set 与 tenant/project 绑定回查
 *    sealed 预登记留档（摘要/δ/B/seed/α/层）、受信 attempt（首试完整、重试不替换）与现行安全闸，
 *    由评测闸按运行期同一纯只读逻辑复算存储结论；缺端口/缺绑定/旧坏记录不得回落结构通过。 */
import type { PromotionVerdict } from './evaluation-set.js';
import type { RoleEvaluationRunRecord, RoleEvaluationSetRecord } from './role-evaluation-store.js';
import {
  classifyStoredVerdictJson,
  recheckStoredGateVerdict,
  type GatePublicVerdict,
  type RoleEvaluationGatePort,
} from './role-evaluation-gate.js';
import { publicVerdict } from './promotion-evidence.js';
import { evalPreregV1Enabled } from './preregistration.js';
import {
  requireSealedPreregistration,
  type RoleEvaluationPreregistrationRecord,
} from './role-evaluation-preregistration.js';

export type PersistedRecheckVerdict = PromotionVerdict | GatePublicVerdict;

/** 持久读取权威复验入参：set/run 来自受信存储读取，gate/preregistrationGet 来自组合根装配。 */
export interface PersistedVerdictRecheckInput {
  readonly set: RoleEvaluationSetRecord;
  readonly run: RoleEvaluationRunRecord;
  readonly gate?: RoleEvaluationGatePort;
  readonly preregistrationGet?: (preregistrationId: string) => RoleEvaluationPreregistrationRecord | undefined;
  /** 关态旧记录的回退复验（如生产 recheckPromotion）；缺省走旧 publicVerdict。 */
  readonly legacy?: () => PromotionVerdict;
}

const MINIMAL_FAILED: PersistedRecheckVerdict = Object.freeze({
  ok: false,
  code: 'EVALUATION_EVIDENCE_REQUIRED',
});

/** 统一持久判词复验：异常一律按证据不足最小拒绝，不吞错放行、不代签。 */
export function recheckPersistedRunVerdict(input: PersistedVerdictRecheckInput): PersistedRecheckVerdict {
  const failure = MINIMAL_FAILED;
  try {
    const { set, run } = input;
    if (run.setId !== set.setId || run.roleId !== set.roleId || run.scenarioId !== set.scenarioId) return failure;
    // S10：setRevision 非法（非整数/非数）或与受信 set 修订不一致一律最小拒绝，不放行绕过。
    if (typeof run.setRevision !== 'number' || !Number.isSafeInteger(run.setRevision)
        || run.setRevision !== set.revision) return failure;
    const classified = classifyStoredVerdictJson(run.verdict);
    if (classified.kind === 'damaged') return failure;
    if (classified.kind === 'legacy') {
      if (evalPreregV1Enabled()) return failure;
      return input.legacy === undefined ? publicVerdict(run.verdict) : input.legacy();
    }
    const { stored } = classified;
    // 纯结构校验是必要非充分条件；结构不符不进入权威复验，直接最小拒绝。
    const structural = recheckStoredGateVerdict(stored);
    if (structural.ok !== true) return failure;
    const { gate } = input;
    if (gate === undefined || typeof gate.recheckStored !== 'function') return failure;
    const preregGet = input.preregistrationGet;
    if (typeof preregGet !== 'function') return failure;
    const preregistrationId = stored.gate.preregistrationId;
    if (typeof preregistrationId !== 'string' || preregistrationId === '') return failure;
    const record = preregGet(preregistrationId);
    if (record === undefined) return failure;
    const binding = stored.gate.binding;
    if (binding === null || typeof binding !== 'object'
        || typeof binding.tenantId !== 'string' || binding.tenantId === ''
        || typeof binding.projectId !== 'string' || binding.projectId === '') return failure;
    // 凭受信留档绑定与 set 绑定核对：历史缺绑定/跨集复用/换租户项目一律拒绝。
    if (record.tenantId !== binding.tenantId || record.projectId !== binding.projectId) return failure;
    if (record.setId !== set.setId || record.roleId !== set.roleId || record.scenarioId !== set.scenarioId) {
      return failure;
    }
    const sealed = requireSealedPreregistration(record, preregistrationId);
    if (sealed.preregistrationDigest !== stored.gate.preregistrationDigest) return failure;
    return gate.recheckStored({
      stored,
      preregistration: sealed as unknown as Record<string, unknown>,
      preregistrationDigest: sealed.preregistrationDigest,
      preregistrationId,
      evaluationSetId: set.setId,
      setId: set.setId,
      roleId: set.roleId,
      scenarioId: set.scenarioId,
      binding: { tenantId: binding.tenantId, projectId: binding.projectId },
    });
  } catch {
    return failure;
  }
}
