/** 决策门：控制面四个写入口（创建 Run、派发 Run、批准发布、设默认发布）共用的自治档位判定。
 *  组装备注输入 → 调 runtime 内核 decideAutonomy → 按档位与人工批准事实执行判定
 *  （拒绝 / 需人工批准 / 放行）→ 经端口写 decision_audit。策略加载与审计追加都经
 *  DecisionGatePorts 注入（调用方在事务内提供），本文件不直接读 db；拒绝时默认先写
 *  rejected 审计再抛错，审计与业务写入同成同败；调用方事务会在抛错后回滚的，可经
 *  deferRejectedAudit 端口让被拒审计先缓冲、由调用方在回滚后落库。不存在「等待后默认通过」。 */
import {
  LEVEL_ORDER,
  decideAutonomy,
  stopAdjustedLevel,
  type AutonomyCatalog,
  type AutonomyLevel,
  type DecisionPolicy,
  type DecisionRecord,
  type GlobalStopState,
} from '@ec-clinical/platform-runtime';
import { PlatformError } from './registry.js';
import { builtinScenarioDefaultAutonomy } from './scenarios/scenarios.v1.js';
import type { DecisionAuditRecord } from './decision-store.js';
import type { Principal } from './policy.js';
import { DEFAULT_DECISION_SWITCHES, type DecisionSwitches } from './config.js';
import { decisionSwitchViolation, type DecisionSwitchFacts } from './autonomy/decision-policy.js';

/** 决策门看守的四个控制面写入口；动作名即目录清单与策略规则里的 action 键。 */
export type DecisionGateAction = 'run.create' | 'run.dispatch' | 'release.approve' | 'release.default.set';

/** 部署未注入目录时的缺省目录：无禁用动作；发布两项不可逆且需人担责（上限 A1）；
 *  四个动作全部在批准清单。 */
export const DEFAULT_AUTONOMY_CATALOG: AutonomyCatalog = {
  forbidden: [],
  irreversibleRequiringSignoff: ['release.approve', 'release.default.set'],
  humanAccountability: ['release.approve', 'release.default.set'],
  approved: ['run.create', 'run.dispatch', 'release.approve', 'release.default.set'],
};

/** 一次决策门判定的完整请求：动作、生效场景、主体、人工批准与独立证据事实，及审计归属字段。 */
export interface DecisionGateRequest {
  action: DecisionGateAction;
  appId: string;
  scenarioId: string;
  principal: Principal;
  /** 人工是否已批准；内核不用它翻案拒绝结论，但它是 A1 档位门与审计依据的事实输入。 */
  humanApproved: boolean;
  /** 是否存在独立证据；false 时内核把档位上限压到 A1。 */
  independentEvidence: boolean;
  uncertainSituations?: readonly string[];
  runId?: string;
  workId?: string;
  correlationId?: string;
  now: string;
  catalog?: AutonomyCatalog;
  /** WP-03 七个决策开关的部署取值；缺省全部 off（与 decision-switches.json 的 default 一致）。 */
  switches?: DecisionSwitches;
  /** WP-03 开关判定所需的部署事实；缺省字段按对应开关的关闭语义处理。 */
  switchFacts?: DecisionSwitchFacts;
}

/** 决策门端口：策略按场景加载与审计追加由调用方注入；策略解析失败抛 DECISION_POLICY_INVALID。
 *  deferRejectedAudit 可选：调用方在事务内过门且事务会随抛错回滚时，用它在事务外缓冲被拒
 *  审计（回滚会吞掉 appendAudit 的行），并在回滚后自行落库；不提供时 rejected 审计仍走 appendAudit。 */
export interface DecisionGatePorts {
  policyFor(scenarioId: string): DecisionPolicy | undefined;
  appendAudit(record: DecisionAuditRecord): number;
  /** 可选：被拒审计改走此缓冲（不再走 appendAudit），由调用方在事务回滚后落库。 */
  deferRejectedAudit?(record: DecisionAuditRecord): void;
  /** 可选：全局停止状态提供方；激活时档位压到 A1 并补 GLOBAL_STOP 依据码。
   *  未装配时按未激活处理（本部署没有停止开关来源，不伪造状态）。 */
  stopStateOf?(): GlobalStopState;
  /** 可选：角色×场景的档位上限覆盖来源；查到且比当前档位更严格时把档位压到覆盖值。
   *  未装配或查不到记录时不影响判定。 */
  autonomyOverrideOf?(roleId: string, scenarioId: string): { maxLevel: string } | undefined;
  /** 可选：场景声明的默认档位来源（含部署注入的自定义场景）；未装配或查不到时回退内置声明，
   *  再没有则由内核回退保守默认 A1。 */
  scenarioDefaultAutonomy?(scenarioId: string): AutonomyLevel | undefined;
}

/** 决策门放行结果：档位、内核依据、是否保守默认、策略版本与本次审计行序号。 */
export interface DecisionGateOutcome {
  level: AutonomyLevel;
  basis: string[];
  conservativeDefault: boolean;
  policyVersion?: number;
  auditSequence: number;
}

/** 审计依据固定格式：内核依据 + 人工批准事实 + 独立证据事实，存 JSON 数组字符串。 */
const auditBasisText = (kernelBasis: readonly string[], humanApproved: boolean, independentEvidence: boolean): string =>
  JSON.stringify([
    ...kernelBasis,
    humanApproved ? 'HUMAN_APPROVED' : 'HUMAN_APPROVAL_ABSENT',
    ...(independentEvidence ? ['INDEPENDENT_EVIDENCE_PRESENT'] : []),
  ]);

/** 把 basis 字符串安全解析回代码数组：不是合法的 JSON 数组（或含非字符串项）就返回空数组。只读。 */
export function auditBasisCodes(basis: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(basis);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const codes: string[] = [];
  for (const item of parsed) {
    if (typeof item !== 'string') return [];
    codes.push(item);
  }
  return codes;
}

/** 写一条 rejected 决策审计（reason 与固定格式 basis 齐全）并抛出指定错误码的平台错误。永不返回。 */
const rejectWithAudit = (
  request: DecisionGateRequest,
  ports: DecisionGatePorts,
  errorCode: string,
  reason: string,
  level: AutonomyLevel,
  kernelBasis: readonly string[],
  policyVersion: number | undefined,
): never => {
  const basis = auditBasisText(kernelBasis, request.humanApproved, request.independentEvidence);
  const record: DecisionAuditRecord = {
    ...(request.runId !== undefined ? { runId: request.runId } : {}),
    ...(request.workId !== undefined ? { workId: request.workId } : {}),
    action: request.action,
    scenarioId: request.scenarioId,
    ...(request.principal.role !== undefined ? { roleId: request.principal.role } : {}),
    autonomyLevel: level,
    rejected: true,
    reason,
    basis,
    ...(policyVersion !== undefined ? { policyVersion } : {}),
    ...(request.correlationId !== undefined ? { correlationId: request.correlationId } : {}),
    createdAt: request.now,
  };
  // 被拒审计默认与调用方写入同事务（同成同败）；调用方声明 deferRejectedAudit 时改为先缓冲，
  // 由其在事务回滚后落库，保证拒绝事实不随回滚丢失。
  if (ports.deferRejectedAudit) ports.deferRejectedAudit(record);
  else ports.appendAudit(record);
  throw new PlatformError(errorCode, `${reason} basis=${basis}`);
};

/** 放行路径的审计行：rejected=false，档位与依据取内核结论。 */
const allowAudit = (request: DecisionGateRequest, record: DecisionRecord): DecisionAuditRecord => ({
  ...(request.runId !== undefined ? { runId: request.runId } : {}),
  ...(request.workId !== undefined ? { workId: request.workId } : {}),
  action: request.action,
  scenarioId: request.scenarioId,
  ...(request.principal.role !== undefined ? { roleId: request.principal.role } : {}),
  autonomyLevel: record.level,
  rejected: false,
  basis: auditBasisText(record.basis, request.humanApproved, request.independentEvidence),
  ...(record.policyVersion !== undefined ? { policyVersion: record.policyVersion } : {}),
  ...(request.correlationId !== undefined ? { correlationId: request.correlationId } : {}),
  createdAt: request.now,
});

/** 控制面写入口共用的自治档位决策门：调内核后按序判定——内核拒绝→抛 AUTONOMY_DECISION_REJECTED
 *  （reason 记内核原因码）；策略把动作关到 A0→同样拒绝（reason=LEVEL_A0）；档位被压到 A1 且
 *  无人工批准→抛 AUTONOMY_HUMAN_APPROVAL_REQUIRED；其余放行。每种结论都先写 decision_audit
 *  （与调用方业务写入同事务）；策略加载抛 DECISION_POLICY_INVALID 时也先写 rejected 审计再原样重抛。 */
export function runDecisionGate(request: DecisionGateRequest, ports: DecisionGatePorts): DecisionGateOutcome {
  let policy: DecisionPolicy | undefined;
  try {
    policy = ports.policyFor(request.scenarioId);
  } catch (error) {
    rejectWithAudit(request, ports, 'DECISION_POLICY_INVALID', 'DECISION_POLICY_INVALID', 'A0',
      ['DECISION_POLICY_INVALID'], undefined);
  }
  // WP-03：七个决策开关在自治内核之前先执行，越界即按 A0 拒绝并写 rejected 审计；
  // 关闭的开关不改变既有放行路径（缺省与 decision-switches.json 的 default=off 一致）。
  const switchViolation = decisionSwitchViolation(
    request.switches ?? DEFAULT_DECISION_SWITCHES,
    { ...request.switchFacts, humanApproved: request.humanApproved },
  );
  if (switchViolation !== undefined) {
    rejectWithAudit(request, ports, 'AUTONOMY_DECISION_REJECTED', switchViolation.code, 'A0',
      [switchViolation.code], undefined);
  }
  // 场景声明的默认档位（AUT-07）随场景事实传入内核：优先取部署注入的场景清单（含自定义场景），
  // 未装配或查不到时回退内置声明；都没有时内核回退保守默认 A1。
  const scenarioDefaultAutonomy = ports.scenarioDefaultAutonomy?.(request.scenarioId)
    ?? builtinScenarioDefaultAutonomy(request.scenarioId);
  const kernelRecord: DecisionRecord = decideAutonomy({
    action: request.action,
    humanApproved: request.humanApproved,
    ...(request.principal.role !== undefined ? { roleId: request.principal.role } : {}),
    ...(policy !== undefined ? { policy } : {}),
    scenario: {
      id: request.scenarioId,
      ...(scenarioDefaultAutonomy !== undefined ? { defaultAutonomy: scenarioDefaultAutonomy } : {}),
    },
    catalog: request.catalog ?? DEFAULT_AUTONOMY_CATALOG,
    independentEvidence: request.independentEvidence,
    uncertainSituations: request.uncertainSituations ?? [],
  });
  // 全局停止激活时档位只往下压：内核已拒绝的结论不翻案，A0（策略关掉该动作）也不抬到 A1，
  // 其余档位按内核 stopAdjustedLevel 压到 A1 并补 GLOBAL_STOP 依据码（已是 A1 时只补依据）。
  const stopState = ports.stopStateOf?.();
  const record = stopState !== undefined && !kernelRecord.rejected && kernelRecord.level !== 'A0'
    ? stopAdjustedLevel(stopState, kernelRecord)
    : kernelRecord;
  // 角色×场景的档位上限覆盖只往下压：内核已拒绝、A0（策略关掉该动作）不参与，覆盖值更宽松或
  // 相等时保持当前档位；压档时补一条可读依据，保守默认标记不变。
  const override = request.principal.role !== undefined
    ? ports.autonomyOverrideOf?.(request.principal.role, request.scenarioId)
    : undefined;
  const overrideLevel = override !== undefined && LEVEL_ORDER.includes(override.maxLevel as AutonomyLevel)
    ? override.maxLevel as AutonomyLevel
    : undefined;
  const capped = overrideLevel !== undefined && !record.rejected && record.level !== 'A0'
    && String(record.level) > String(overrideLevel)
    ? { ...record, level: overrideLevel, basis: [...record.basis, `autonomy override cap ${overrideLevel}`] }
    : record;
  if (capped.rejected) {
    rejectWithAudit(request, ports, 'AUTONOMY_DECISION_REJECTED', capped.reason ?? 'DECISION_REJECTED',
      capped.level, capped.basis, capped.policyVersion);
  }
  if (capped.level === 'A0') {
    rejectWithAudit(request, ports, 'AUTONOMY_DECISION_REJECTED', 'LEVEL_A0',
      capped.level, capped.basis, capped.policyVersion);
  }
  if (capped.level === 'A1' && !request.humanApproved) {
    rejectWithAudit(request, ports, 'AUTONOMY_HUMAN_APPROVAL_REQUIRED', 'HUMAN_APPROVAL_REQUIRED',
      capped.level, capped.basis, capped.policyVersion);
  }
  const auditSequence = ports.appendAudit(allowAudit(request, capped));
  return {
    level: capped.level,
    basis: [...capped.basis],
    conservativeDefault: capped.conservativeDefault,
    ...(capped.policyVersion !== undefined ? { policyVersion: capped.policyVersion } : {}),
    auditSequence,
  };
}
