/** 合著 vs 单 Run 对照协议（TRN-05）：B1b 服务绑定上线后，在同一批合成项目上比较合著与既有
 *  单 Run 贴帽方式，每臂不少于 20 轮；锁数据、应用、预算、模型策略与知识版本，评分端隔离母本
 *  及臂标识。本模块只做协议门槛校验与按臂汇总，不跑 Run、不读夹具、不读时钟。
 *
 *  门槛（写成可机械核对的判据）：
 *  - 臂数至少 2，且必须同时含 coauthor 与 single-run 两臂；同类型重复不算两臂。
 *  - 每臂轮次 rounds ≥ 20；不足即拒（需求原文「每臂不少于 20 轮」）。
 *  - 样本不足、证据缺失时不得宣称改善：summarizeArms 只给原始指标，不给改善结论。 */
import { PlatformError } from '../registry.js';

/** 对照协议允许的两臂类型；合著编排与既有单 Run 贴帽。 */
export const ARM_KINDS = ['coauthor', 'single-run'] as const;

/** 一臂的声明：类型、臂标识与该臂计划轮次。 */
export type ArmKind = (typeof ARM_KINDS)[number];

/** 对照协议的臂声明。 */
export interface ArmDeclaration {
  armId: string;
  kind: ArmKind;
  /** 该臂的样本轮次；协议要求 ≥ 20。 */
  rounds: number;
}

/** 协议校验入参：臂清单与每臂轮次门槛（缺省 20，需求原文的最低值）。 */
export interface ArmProtocolInput {
  arms: ArmDeclaration[];
  roundsPerArm: number;
}

/** 每臂最低轮次；需求原文写死「不少于 20 轮」，调用方可提高不可降低。 */
export const MIN_ROUNDS_PER_ARM = 20;

/** 校验对照协议：臂数 < 2、缺任一类型、或任一臂轮次低于门槛即抛错。门槛取 max(入参, 20)，
 *  入参给小于 20 的值不会放宽需求。返回臂清单（原样）便于调用方接着用。 */
export function validateArmProtocol(input: ArmProtocolInput): ArmDeclaration[] {
  const minimum = Math.max(input.roundsPerArm, MIN_ROUNDS_PER_ARM);
  if (input.arms.length < 2) {
    throw new PlatformError('ARM_COMPARISON_TOO_FEW_ARMS', `至少需要 2 臂，实际 ${String(input.arms.length)} 臂`);
  }
  for (const kind of ARM_KINDS) {
    if (!input.arms.some((arm) => arm.kind === kind)) {
      throw new PlatformError('ARM_COMPARISON_MISSING_KIND', `缺少 ${kind} 臂，无法形成对照`);
    }
  }
  const ids = input.arms.map((arm) => arm.armId);
  if (new Set(ids).size !== ids.length) {
    throw new PlatformError('ARM_COMPARISON_DUPLICATE_ARM', '臂标识必须唯一');
  }
  for (const arm of input.arms) {
    if (!Number.isInteger(arm.rounds) || arm.rounds < minimum) {
      throw new PlatformError(
        'ARM_COMPARISON_TOO_FEW_ROUNDS',
        `${arm.armId} 轮次 ${String(arm.rounds)} 低于门槛 ${String(minimum)}`,
      );
    }
  }
  return input.arms;
}

/** 一轮 Run 的记录：臂标识、QC 缺陷数、人工纠正、token、耗时与是否失败。评分端不把臂标识
 *  带进评分输入，这里只用于事后按臂汇总。 */
export interface ArmRoundRecord {
  armId: string;
  /** 该轮发现的 QC 缺陷数。 */
  qcDefects: number;
  /** 该轮是否发生人工纠正。 */
  humanCorrected: boolean;
  tokens: number;
  /** 耗时毫秒。 */
  elapsedMs: number;
  /** 该轮是否失败；失败轮计入样本与失败数，不计入均值分母的「成功轮」。 */
  failed: boolean;
}

/** 一臂的汇总指标；只给事实，不给改善/收回结论（那是预登记判据的事）。 */
export interface ArmSummary {
  armId: string;
  samples: number;
  failures: number;
  /** 平均 QC 缺陷数（按全部样本，含失败轮）。 */
  meanQcDefects: number;
  /** 人工纠正率 = 纠正轮 / 样本数。 */
  humanCorrectionRate: number;
  /** 平均 token（按全部样本）。 */
  meanTokens: number;
  /** 平均耗时毫秒（按全部样本）。 */
  meanElapsedMs: number;
}

/** 按臂汇总记录：先按出现顺序收集臂标识，再逐臂算指标；空记录返回空数组。
 *  除零时均值给 0，不抛错（空臂由协议校验拦，这里只做算术）。 */
export function summarizeArms(records: readonly ArmRoundRecord[]): ArmSummary[] {
  const armIds: string[] = [];
  for (const record of records) if (!armIds.includes(record.armId)) armIds.push(record.armId);
  return armIds.map((armId) => {
    const rows = records.filter((record) => record.armId === armId);
    const count = rows.length;
    const failures = rows.filter((row) => row.failed).length;
    const sum = (pick: (row: ArmRoundRecord) => number): number => rows.reduce((total, row) => total + pick(row), 0);
    return {
      armId,
      samples: count,
      failures,
      meanQcDefects: count === 0 ? 0 : sum((row) => row.qcDefects) / count,
      humanCorrectionRate: count === 0 ? 0 : rows.filter((row) => row.humanCorrected).length / count,
      meanTokens: count === 0 ? 0 : sum((row) => row.tokens) / count,
      meanElapsedMs: count === 0 ? 0 : sum((row) => row.elapsedMs) / count,
    };
  });
}

/** 校验汇总后的样本是否够宣称改善：任一臂样本低于门槛即不得宣称改善，返回原因清单；
 *  空清单表示两臂样本都达标。纯函数，不改入参。 */
export function insufficientEvidenceReasons(summaries: readonly ArmSummary[], roundsPerArm: number): string[] {
  const minimum = Math.max(roundsPerArm, MIN_ROUNDS_PER_ARM);
  const reasons: string[] = [];
  for (const summary of summaries) {
    if (summary.samples < minimum) {
      reasons.push(`${summary.armId} 样本 ${String(summary.samples)} 低于 ${String(minimum)}，不得宣称改善`);
    }
  }
  return reasons;
}
