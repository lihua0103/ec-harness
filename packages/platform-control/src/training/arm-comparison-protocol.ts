/** 合著 vs 单 Run 对照协议（TRN-05）：B1b 服务绑定上线后，在同一批合成项目上比较合著与既有
 *  单 Run 贴帽方式，每臂不少于 20 轮；锁数据、应用、预算、模型策略与知识版本，评分端隔离母本
 *  及臂标识。另有第三臂：预写固定规则脚本参照（FIXED_SCRIPT），与单角色 AI、多角色 AI 使用同
 *  输入、同工具版本与同交付标准，单独报告，不并进 AI 臂分母。本模块只做协议门槛校验与按臂
 *  汇总，不跑 Run、不读夹具、不读时钟。
 *
 *  门槛（写成可机械核对的判据）：
 *  - 臂数至少 2，且必须同时含 coauthor 与 single-run 两臂；同类型重复不算两臂。
 *  - 每臂轮次 rounds ≥ 20；不足即拒（需求原文「每臂不少于 20 轮」）。
 *  - 五类锁定字段（数据版本/应用版本/预算/模型策略/知识版本）缺任一项即拒绝开轮。
 *  - 样本不足、证据缺失时不得宣称改善：summarizeArms 只给原始指标，
 *    buildArmComparisonReport 的结论在证据不足时只能是 NO_IMPROVEMENT_CLAIM。 */
import { PlatformError } from '../registry.js';

/** 对照协议允许的三类臂；合著编排、既有单 Run 贴帽与预写固定脚本参照。 */
export const ARM_KINDS = ['coauthor', 'single-run', 'fixed-script'] as const;

/** 一臂的声明：类型、臂标识与该臂计划轮次。 */
export type ArmKind = (typeof ARM_KINDS)[number];

/** AI 臂（单角色 AI 与多角色 AI）：只有这两类进 AI 臂分母。 */
export const AI_ARM_KINDS = ['coauthor', 'single-run'] as const;

/** 预写固定规则脚本参照臂（需求原文的 FIXED_SCRIPT）：单独报告，不进 AI 臂分母。 */
export const FIXED_SCRIPT_ARM_KIND = 'fixed-script' as const;

/** 五类锁定字段：一次联验内所有臂共用同一组锁定标识/摘要。 */
export const ARM_PROTOCOL_LOCK_FIELDS = [
  'dataVersion',
  'appVersion',
  'budget',
  'modelPolicy',
  'knowledgeVersion',
] as const;
export type ArmProtocolLockField = (typeof ARM_PROTOCOL_LOCK_FIELDS)[number];

/** 锁定字段取值只记标识或摘要（版本号、预算标识、策略标识、知识版本），不记正文。 */
export type ArmProtocolLocks = Record<ArmProtocolLockField, string>;

/** 对照协议的臂声明。 */
export interface ArmDeclaration {
  armId: string;
  kind: ArmKind;
  /** 该臂的样本轮次；协议要求 ≥ 20。 */
  rounds: number;
}

/** 协议校验入参：臂清单、每臂轮次门槛（缺省 20，需求原文的最低值）与五类锁定字段。 */
export interface ArmProtocolInput {
  arms: ArmDeclaration[];
  roundsPerArm: number;
  /** 数据版本/应用版本/预算/模型策略/知识版本；缺任一项拒绝开轮。 */
  locks: ArmProtocolLocks;
}

/** 每臂最低轮次；需求原文写死「不少于 20 轮」，调用方可提高不可降低。 */
export const MIN_ROUNDS_PER_ARM = 20;

/** 校验五类锁定字段：逐项要求非空文本，缺项即抛 ARM_COMPARISON_LOCK_MISSING:<字段>。
 *  返回原样锁定字段，便于调用方接着用。 */
export function validateArmLocks(locks: ArmProtocolLocks | undefined): ArmProtocolLocks {
  const missing = ARM_PROTOCOL_LOCK_FIELDS.filter(
    (field) => typeof locks?.[field] !== 'string' || (locks[field] as string).trim() === '',
  );
  if (missing.length > 0) {
    throw new PlatformError(
      `ARM_COMPARISON_LOCK_MISSING:${missing.join(',')}`,
      `联验锁定字段缺项 ${missing.join(',')}，拒绝开轮`,
    );
  }
  return { ...(locks as ArmProtocolLocks) };
}

/** 校验对照协议：锁定字段缺项、臂数 < 2、缺任一 AI 类型、或任一臂轮次低于门槛即抛错。
 *  门槛取 max(入参, 20)，入参给小于 20 的值不会放宽需求。返回臂清单（原样）便于调用方接着用。
 *  固定脚本参照臂可选，但一旦声明就与其他臂同样受 ≥20 轮门槛约束。 */
export function validateArmProtocol(input: ArmProtocolInput): ArmDeclaration[] {
  validateArmLocks(input.locks);
  if (!Number.isSafeInteger(input.roundsPerArm) || input.roundsPerArm < 1 ||
      input.arms.some((arm) => !ARM_KINDS.includes(arm.kind) || !arm.armId?.trim() || arm.armId !== arm.armId.trim())) {
    throw new PlatformError('ARM_COMPARISON_INVALID_PROTOCOL', '联验轮次或臂声明无效');
  }
  const minimum = Math.max(input.roundsPerArm, MIN_ROUNDS_PER_ARM);
  if (input.arms.length < 2) {
    throw new PlatformError('ARM_COMPARISON_TOO_FEW_ARMS', `至少需要 2 臂，实际 ${String(input.arms.length)} 臂`);
  }
  for (const kind of AI_ARM_KINDS) {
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
  /** 旧记录仍能作描述统计，但没有独立执行和盲评证据时不能进入对照。 */
  runId?: string;
  caseId?: string;
  receiptId?: string;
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

/** 一次联验的对照报告：AI 臂与固定脚本参照臂分开报，结论只在证据齐备时才可宣称可比。 */
export interface ArmComparisonReport {
  /** AI 两臂汇总（分母只含 coauthor 与 single-run 的样本）。 */
  aiArms: ArmSummary[];
  /** 参照臂单独报告（预写固定脚本）。 */
  referenceArms: ArmSummary[];
  /** 本次校验用的每臂最低轮次。 */
  roundsPerArm: number;
  /** 不得宣称改善的原因清单；空数组才可进入改善/收回判定。 */
  improvementBlockers: string[];
  /** ELIGIBLE = 三臂样本与证据齐备，可交预登记判据；NO_IMPROVEMENT_CLAIM = 不得宣称改善。 */
  conclusion: 'ELIGIBLE' | 'NO_IMPROVEMENT_CLAIM';
  /** 固定脚本参照臂样本是否被并进 AI 臂分母：恒为 false（需求原文「不改变原每臂样本量」）。 */
  referenceInAiDenominator: false;
}

/* 由评分端提供的独立回执。调用方负责从受控评测集和盲评账中读取，禁止用待评输出自证。 */
export interface ArmEvidence {
  evaluationSetId: string;
  locks: ArmProtocolLocks;
  caseIds: readonly string[];
  receipts: readonly (Required<ArmRoundRecord> & {
    evaluationSetId: string;
    blind: boolean;
    heldOut: boolean;
    locks: ArmProtocolLocks;
  })[];
}

function validKey(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && value.trim() === value;
}

function evaluateRounds(records: readonly ArmRoundRecord[], arms: readonly ArmDeclaration[], evidence: ArmEvidence | undefined) {
  const blockers = new Set<string>();
  const accepted: ArmRoundRecord[] = [];
  if (!evidence || !validKey(evidence.evaluationSetId) || !Array.isArray(evidence.caseIds) || !Array.isArray(evidence.receipts)) {
    return { accepted, blockers: ['缺少独立评测集或盲评回执'] };
  }
  const samples = new Set(evidence.caseIds);
  if (samples.size !== evidence.caseIds.length || !evidence.caseIds.every(validKey)) {
    return { accepted, blockers: ['评测集样本标识重复或无效'] };
  }
  const receipts = new Map(evidence.receipts.map((row) => [row.receiptId, row]));
  if (receipts.size !== evidence.receipts.length) {
    return { accepted, blockers: ['盲评回执重复'] };
  }
  const runs = new Set<string>();
  const used = new Set<string>();
  const cases = new Map(arms.map((arm) => [arm.armId, new Set<string>()]));
  for (const row of records) {
    const arm = cases.get(row.armId);
    if (!arm) {
      blockers.add('存在未声明臂');
      continue;
    }
    const { runId, caseId, receiptId } = row;
    const receipt = receiptId ? receipts.get(receiptId) : undefined;
    if (!validKey(runId) || !validKey(caseId) || !validKey(receiptId) || !samples.has(caseId) ||
        !receipt || receipt.blind !== true || receipt.heldOut !== true || receipt.evaluationSetId !== evidence.evaluationSetId ||
        !ARM_PROTOCOL_LOCK_FIELDS.every((key) => validKey(evidence.locks?.[key]) && receipt.locks?.[key] === evidence.locks[key]) ||
        receipt.armId !== row.armId || receipt.caseId !== caseId || receipt.runId !== runId ||
        typeof row.humanCorrected !== 'boolean' || typeof row.failed !== 'boolean' ||
        receipt.humanCorrected !== row.humanCorrected || receipt.failed !== row.failed ||
        !(['tokens', 'elapsedMs', 'qcDefects'] as const).every((key) =>
          Number.isSafeInteger(row[key]) && row[key] >= 0 && receipt[key] === row[key])) {
      blockers.add('运行、样本、锁定条件或盲评回执不匹配');
      continue;
    }
    if (runs.has(runId) || used.has(receiptId) || arm.has(caseId)) {
      blockers.add('运行、回执或臂内样本被重复使用');
      continue;
    }
    runs.add(runId);
    used.add(receiptId);
    arm.add(caseId);
    accepted.push(row);
  }
  for (const arm of arms) {
    const actual = cases.get(arm.armId)?.size;
    if ((actual ?? 0) >= MIN_ROUNDS_PER_ARM && (actual !== samples.size || actual !== arm.rounds)) blockers.add(arm.armId + ' 未按预登记集完整配对');
  }
  return { accepted, blockers: [...blockers] };
}

/** 按臂分组汇总并给出结论：AI 臂与参照臂分开算，参照臂样本绝不并进 AI 臂分母。
 *
 *  @param input arms：协议声明的臂（决定某条记录属于 AI 臂还是参照臂）；
 *               records：联验轮次记录；roundsPerArm：每臂最低轮次。
 *  @returns 冻结前的报告对象。未声明臂上的记录不参与任何分组（不静默并入分母）。 */
export function buildArmComparisonReport(input: {
  arms: readonly ArmDeclaration[];
  records: readonly ArmRoundRecord[];
  evidence?: ArmEvidence;
  roundsPerArm: number;
}): ArmComparisonReport {
  const minimum = Math.max(input.roundsPerArm, MIN_ROUNDS_PER_ARM);
  const aiIds = input.arms.filter((arm) => (AI_ARM_KINDS as readonly string[]).includes(arm.kind)).map((arm) => arm.armId);
  const referenceIds = input.arms.filter((arm) => arm.kind === FIXED_SCRIPT_ARM_KIND).map((arm) => arm.armId);
  const result = evaluateRounds(input.records, input.arms, input.evidence);
  const aiArms = summarizeArms(result.accepted.filter((record) => aiIds.includes(record.armId)));
  const referenceArms = summarizeArms(result.accepted.filter((record) => referenceIds.includes(record.armId)));

  const blockers: string[] = [];
  for (const armId of aiIds) {
    const summary = aiArms.find((entry) => entry.armId === armId);
    if (!summary) blockers.push(`${armId} 无联验记录（证据缺失），不得宣称改善`);
    else if (summary.samples < minimum) {
      blockers.push(`${armId} 样本 ${String(summary.samples)} 低于 ${String(minimum)}，不得宣称改善`);
    }
  }
  if (referenceIds.length === 0) {
    blockers.push('缺少 fixed-script 参照臂（预写固定脚本），不得宣称改善');
  }
  for (const armId of referenceIds) {
    const summary = referenceArms.find((entry) => entry.armId === armId);
    if (!summary) blockers.push(`${armId} 参照臂无联验记录（证据缺失），不得宣称改善`);
    else if (summary.samples < minimum) {
      blockers.push(`${armId} 参照臂样本 ${String(summary.samples)} 低于 ${String(minimum)}，不得宣称改善`);
    }
  }
  try {
    validateArmProtocol({ ...input, arms: [...input.arms], locks: validateArmLocks(input.evidence?.locks) });
  } catch {
    blockers.push('协议、锁定条件或 AI 臂声明不完整');
  }
  blockers.push(...result.blockers);
  return {
    aiArms,
    referenceArms,
    roundsPerArm: minimum,
    improvementBlockers: blockers,
    conclusion: blockers.length === 0 ? 'ELIGIBLE' : 'NO_IMPROVEMENT_CLAIM',
    referenceInAiDenominator: false,
  };
}
