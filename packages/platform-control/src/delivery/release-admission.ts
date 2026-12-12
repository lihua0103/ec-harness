/** 放行准入：把部署配置的五个入参、场景声明的独立评审与运行时战绩拼成内核的放行档位输入，
 *  交内核判定并生成回执。本模块只做接线与错误码翻译，不判定档位、不写库、不读系统时钟
 *  （decidedAt 由调用方给）；回执落库仍走 release-receipt-store，调用方自行决定。 */
import {
  buildReleaseReceipt,
  decideReleaseTier,
  type IndependenceMethod,
  type ReleaseReceipt,
  type ReleaseTierInput,
  type ReleaseTierVerdict,
} from '@ec-clinical/platform-runtime';
import type { ReleaseTierConfig } from '../config-autonomy.js';
import { PlatformError } from '../registry.js';
import type { Scenario } from '../scenarios/scenario-schema.js';

/** QCP-05：模型审阅记录。与确定性验证、独立人工复核并列留存，不替代任何既有门禁；
 *  family 为模型族，evidenceRefs 为审阅依据的引用，verdict 由调用方按其审阅合同给出
 *  （本模块只记录，不解释 verdict 语义）。 */
export interface ModelReview {
  modelId: string;
  family: string;
  verdict: string;
  evidenceRefs: readonly string[];
  at: string;
}

/** 拼装放行档位输入的入参：部署配置给环境、数据类别、监管、租户上限与签署规则；
 *  场景声明给独立性（声明了独立评审才算独立 QC）；战绩由运行时计算后传入。
 *  modelReview 为可选模型审阅记录：给出时随回执留存；缺省时按既有门禁判定，不新增硬门。 */
export interface ReleaseAdmissionInput {
  config: ReleaseTierConfig;
  /** 只看合著结构里的独立评审声明与独立性约束，其余场景字段与本判定无关。 */
  scenario: Pick<Scenario, 'coauthorStructure'> & Pick<Partial<Scenario>, 'independenceConstraints'>;
  /** 运行时战绩是否达标；缺省按 false 处理，不假设未计算出的战绩已达标。 */
  trackRecordMet?: boolean;
  /** QCP-05：可选模型审阅记录；只为留存与并列，不改变独立性判定。 */
  modelReview?: ModelReview;
}

/** 一次放行准入的结果：判定结论与按当时输入快照生成的回执；回执在运行时既有字段之上
 *  附带可选的模型审阅记录（QCP-05）。 */
export interface ReleaseAdmission {
  verdict: ReleaseTierVerdict;
  receipt: ReleaseReceipt & { modelReview?: ModelReview };
}

/** 内核错误按 code 映射成控制面 PlatformError（码不变，消息保留）；没有字符串 code 的原样抛出。
 *  不按类名或 instanceof 判断：内核与控制面各有同名错误类，判类会漏掉跨包错误。 */
const platformErrorOf = (error: unknown): unknown => {
  if (error instanceof Error && 'code' in error && typeof error.code === 'string') {
    return new PlatformError(error.code, error.message);
  }
  return error;
};

/** 合著结构里已占用的编写岗位：主笔岗位与各供稿行的供稿岗位；主笔信息缺失时返回 undefined
 *  （调用方按「无法确认独立」处理，不给 human-review）。 */
const writingRoleIds = (structure: NonNullable<Scenario['coauthorStructure']>): string[] | undefined => {
  const leadAuthor = structure.leadAuthor as { roleId: string } | undefined;
  if (leadAuthor === undefined) return undefined;
  const roles = [leadAuthor.roleId];
  for (const contribution of structure.contributions ?? []) roles.push(...contribution.contributorRoles);
  return roles;
};

/** 拼装放行档位输入：五入参取部署配置；独立性由场景是否声明「独立」评审推出（声明了、主笔信息在、
 *  且复核岗位不落在编写岗位上，按 `human-review`；未声明、主笔缺失、同岗自审或场景的独立性约束
 *  明确声明「复核不必与编写岗位分离」，按 `none`，不把模型审阅算作独立 QC）；trackRecordMet 缺省
 *  false。纯函数，不改入参、不读时钟、无副作用。 */
export function releaseTierInputOf(input: ReleaseAdmissionInput): ReleaseTierInput {
  const structure = input.scenario.coauthorStructure;
  const reviewer = structure?.independentReview;
  const writingRoles = structure === undefined ? undefined : writingRoleIds(structure);
  const constraintsAllowSeparation = input.scenario.independenceConstraints?.reviewerMustDifferFromWritingRoles !== false;
  const independent = reviewer !== undefined
    && writingRoles !== undefined
    && constraintsAllowSeparation
    && !writingRoles.includes(reviewer.roleId);
  const independence: IndependenceMethod = independent ? 'human-review' : 'none';
  return {
    environment: input.config.environment,
    dataClass: input.config.dataClass,
    regulated: input.config.regulated,
    trackRecordMet: input.trackRecordMet ?? false,
    ...(input.config.tenantCap !== undefined ? { tenantCap: input.config.tenantCap } : {}),
    independence,
    signingRulesKnown: input.config.signingRulesKnown,
  };
}

/** 放行准入：调内核 decideReleaseTier 判定档位，再按同一输入与 meta 生成回执。入参是拼好的
 *  完整 ReleaseTierInput；返回 { verdict, receipt }。modelReview 给出时只并进回执留存
 *  （QCP-05），不参与档位判定，缺省时回执与既有形态一致。
 *  内核以带 code 的错误拒绝时抛控制面 PlatformError（码不变）；本函数不写库、无副作用。 */
export function admitRelease(
  input: ReleaseTierInput,
  meta: { decidedAt: string; actor: string },
  modelReview?: ModelReview,
): ReleaseAdmission {
  try {
    const verdict = decideReleaseTier(input);
    const receipt = buildReleaseReceipt(verdict, input, meta);
    return {
      verdict,
      receipt: modelReview === undefined ? receipt : { ...receipt, modelReview },
    };
  } catch (error) {
    throw platformErrorOf(error);
  }
}
