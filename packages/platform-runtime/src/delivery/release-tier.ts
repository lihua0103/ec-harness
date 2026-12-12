/** 放行档位判定（ADR-0012）：组合环境、数据类别、监管属性、战绩、租户上限与独立性，
 *  给出 A1/A2 档位、是否可自动放行与判定依据；纯函数，不改入参。 */
import type { AutonomyLevel } from '../decision/decision-policy.js';

/** 独立性方法分类：确定性验证、独立人工复核、仅模型审阅、无审阅。 */
export type IndependenceMethod = 'deterministic' | 'human-review' | 'model-review-only' | 'none';

/** 判定独立性方法是否构成独立 QC：仅确定性验证与独立人工复核被接受，模型审阅一律不算。 */
export function independenceAccepted(method: IndependenceMethod): boolean {
  return method === 'deterministic' || method === 'human-review';
}

/** 放行档位判定的输入：环境、数据类别、是否受监管、战绩、租户上限、独立性与签署规则是否已知。 */
export interface ReleaseTierInput {
  environment: 'development' | 'production';
  dataClass: 'synthetic' | 'real';
  regulated: boolean;
  trackRecordMet: boolean;
  tenantCap?: AutonomyLevel;
  independence: IndependenceMethod;
  signingRulesKnown: boolean;
}

/** 放行档位判定结论：档位 A1/A2、是否可自动放行与依据码列表。 */
export interface ReleaseTierVerdict {
  tier: 'A1' | 'A2';
  autoReleasable: boolean;
  basis: string[];
}

/** 放行档位判定：独立 QC 缺失或受监管恒 A1（签署规则未知再加注）；开发合成 A2；
 *  真实项目达战绩且租户上限允许 A2 才升档；其余组合 A1；autoReleasable 等于升到 A2。 */
export function decideReleaseTier(input: ReleaseTierInput): ReleaseTierVerdict {
  const hold = (basis: string[]): ReleaseTierVerdict => ({ tier: 'A1', autoReleasable: false, basis });
  if (!independenceAccepted(input.independence)) return hold(['INDEPENDENT_QC_MISSING']);
  if (input.regulated) {
    const basis = ['REGULATED_ALWAYS_A1'];
    if (!input.signingRulesKnown) basis.push('SIGNING_RULES_UNKNOWN_HOLD_A1');
    return hold(basis);
  }
  if (input.environment === 'development' && input.dataClass === 'synthetic') {
    return { tier: 'A2', autoReleasable: true, basis: ['DEVELOPMENT_SYNTHETIC_A2'] };
  }
  if (input.environment === 'production' && input.dataClass === 'real') {
    const capAllowsA2 = input.tenantCap === 'A2' || input.tenantCap === 'A3';
    if (input.trackRecordMet && capAllowsA2) {
      return { tier: 'A2', autoReleasable: true, basis: ['TRACK_RECORD_MET_TENANT_CAP_ALLOWS'] };
    }
    return hold(['REAL_PROJECT_DEFAULT_A1']);
  }
  return hold(['ENVIRONMENT_DATA_MISMATCH_A1']);
}

/** 放行回执：判定结论加上判定时的输入快照（环境、数据、监管、战绩、上限、独立性）与判定人时间。 */
export interface ReleaseReceipt {
  tier: 'A1' | 'A2';
  autoReleasable: boolean;
  basis: string[];
  environment: 'development' | 'production';
  dataClass: 'synthetic' | 'real';
  regulated: boolean;
  trackRecordMet: boolean;
  tenantCap?: AutonomyLevel;
  independence: IndependenceMethod;
  decidedAt: string;
  actor: string;
  /** QCP-05：确定性验证回执绑定的制品修订；只有 deterministic 独立性要求。 */
  artifactRevision?: number;
  /** QCP-05：确定性验证回执绑定的测试集摘要；只有 deterministic 独立性要求。 */
  testSetDigest?: string;
}

/** 构造放行回执：把判定结论与当时的输入快照合为一份新回执对象，basis 复制副本供审计留存。
 *  binding 给出时把确定性回执的制品修订与测试集摘要一并写入（QCP-05）。 */
export function buildReleaseReceipt(
  verdict: ReleaseTierVerdict,
  input: ReleaseTierInput,
  meta: { decidedAt: string; actor: string },
  binding?: { artifactRevision: number; testSetDigest: string },
): ReleaseReceipt {
  return {
    tier: verdict.tier,
    autoReleasable: verdict.autoReleasable,
    basis: [...verdict.basis],
    environment: input.environment,
    dataClass: input.dataClass,
    regulated: input.regulated,
    trackRecordMet: input.trackRecordMet,
    tenantCap: input.tenantCap,
    independence: input.independence,
    decidedAt: meta.decidedAt,
    actor: meta.actor,
    ...(binding !== undefined
      ? { artifactRevision: binding.artifactRevision, testSetDigest: binding.testSetDigest }
      : {}),
  };
}
