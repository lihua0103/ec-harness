/** 控制面决定包服务：决定包的查询、待办、开包、裁决、撤回、人工分派与到期推进的编排层。
 *
 *  只依赖注入的最小端口（决定包流转端口、鉴权、分页读口、按 Run 读口与时钟），不持 PlatformStore、
 *  不碰 db；状态机、校验与内核错误码全部由 autonomy/decision-package-flow.ts 透传，本模块只做
 *  「鉴权 → 取行/开包 → 调流转 → 转视图/回调」。http.ts 与 service.ts 的接线由后续任务完成。 */
import { randomUUID } from 'node:crypto';
import type {
  BuildDecisionPackageInput,
  DecisionPackage,
  DecisionPackageOption,
  EvidenceRef,
  WaitPolicy,
} from '@ec-clinical/platform-runtime';
import { PlatformError } from '../registry.js';
import type { PlatformAction, Principal, ResourceScope } from '../policy.js';
import type {
  DecisionPackagePage,
  DecisionPackageQuery,
  DecisionPackageRecord,
} from '../decision-package-store.js';
import {
  advanceDueDecisionPackages,
  decideDecisionPackage,
  openDecisionPackage,
  reassignDecisionPackage,
  toDecisionPackage,
  withdrawDecisionPackage,
  type DecisionPackageFlowPorts,
} from './decision-package-flow.js';

/** 本模块使用的授权动作；接线时并入 PlatformAction，本文件不改 policy.ts。 */
export type DecisionPackageAction =
  | 'decision.read'
  | 'decision.open'
  | 'decision.decide'
  | 'decision.withdraw'
  | 'decision.reassign'
  | 'work.read';

/** 决定结论：与内核 DecidePackageInput.outcome 同口径。 */
export type DecisionOutcome = 'approve' | 'reject';

/** 决定包视图：记录字段原样保留，document 换成解析后的内核对象。 */
export interface DecisionPackageView extends Omit<DecisionPackageRecord, 'document'> {
  document: DecisionPackage;
}

/** 一页视图：total 是忽略窗口后的命中总数。 */
export interface DecisionPackageViewPage {
  items: DecisionPackageView[];
  total: number;
}

/** 开包入参：内核建包字段 + 归属；createdAt 取 deps.now()，处理人未给时取开包主体。 */
export interface OpenDecisionPackageInput {
  packageId: string;
  subject: string;
  scenarioId: string;
  evidence: readonly EvidenceRef[];
  options: readonly DecisionPackageOption[];
  recommendation: string;
  counterEvidence: readonly EvidenceRef[];
  rejectedOptions?: readonly string[];
  validUntil: string;
  waitPolicy: WaitPolicy;
  routing: { postId: string; assignees?: readonly string[] };
  runId: string;
  workId?: string | null;
}

/** 裁决入参：结论与备注；决定人取主体、时刻取 deps.now()。 */
export interface DecideRequest {
  outcome: DecisionOutcome;
  note: string;
}

/** 撤回入参：原因只供调用方记操作审计，内核撤回入参不含原因。 */
export interface WithdrawRequest {
  reason?: string;
}

/** PLT-10：撤回影响面——受影响 Run + 同 Run 仍存活的交付包 + 接收者（与 FAL-10 交付撤回同口径）。 */
export interface DecisionPackageWithdrawalImpact {
  runId: string;
  packageIds: string[];
  recipients: string[];
}

/** 撤回结果：视图 + 影响面；影响面随调用方审计落库。 */
export interface DecisionPackageWithdrawalView extends DecisionPackageView {
  withdrawalImpact: DecisionPackageWithdrawalImpact;
}

/** 影响面事实输入：交付包的最小只读形状（packageId/state/recipients）。 */
export interface DeliveryPackageImpactFact {
  packageId: string;
  state: string;
  recipients?: readonly string[];
}

/** 仍算「存活」的交付状态，与 FAL-10 交付撤回的 ACTIVE_STATES 同口径。 */
const LIVE_DELIVERY_STATES: readonly string[] = ['SEALED', 'DELIVERED', 'RECEIVED'];

/** 按 FAL-10 同口径计算影响面：只取仍存活的交付包，接收者去重排序。纯函数。 */
export function decisionWithdrawalImpactOf(
  runId: string,
  facts: readonly DeliveryPackageImpactFact[],
): DecisionPackageWithdrawalImpact {
  const live = facts.filter((fact) => LIVE_DELIVERY_STATES.includes(fact.state));
  return {
    runId,
    packageIds: [...new Set(live.map((fact) => fact.packageId))].sort(),
    recipients: [...new Set(live.flatMap((fact) => fact.recipients ?? []))].sort(),
  };
}

/** 人工分派入参：指定处理人与备注；备注不进内核分派记录（内核固定记 MANUAL_DISPATCH）。 */
export interface ReassignRequest {
  assignee: string;
  note?: string;
}

/** 决策门拒绝时的幂等开包请求：同一 Run 已有未决包即复用，否则按 A1 待签包开一个。 */
export interface OpenForDecisionRequest {
  runId: string;
  workId?: string | null;
  scenarioId: string;
  subject: string;
  /** 被拒绝的动作名，写进正方证据的说明。 */
  action: string;
  /** 拒绝原因，写进反方证据。 */
  reason: string;
  /** 拒绝依据，写进反方证据。 */
  basis: string;
  waitPolicy?: WaitPolicy;
}

/** 到期推进结果：三项计数即内核计数，expiredPackages 是本次转入 EXPIRED 的包视图。 */
export interface AdvanceDueResult {
  advanced: number;
  expired: number;
  unchanged: number;
  expiredPackages: DecisionPackageView[];
}

/** 决定包服务的依赖：端口、鉴权、两个读口、时钟与可选钩子。 */
export interface DecisionPackageServiceDeps {
  ports(): DecisionPackageFlowPorts;
  authorize(principal: Principal, action: PlatformAction, resource?: ResourceScope): void;
  query(query: DecisionPackageQuery): DecisionPackagePage;
  listForAssignee(assignee: string, limit: number, offset: number): DecisionPackagePage;
  listByRun(runId: string): DecisionPackageRecord[];
  now(): string;
  /** 系统开包未带等待策略时的部署缺省；再没有就用模块内置缺省。 */
  defaultWaitPolicy?: WaitPolicy;
  /** 裁决成功后的钩子（接线方在这里落后续动作）。 */
  onDecided?(pkg: DecisionPackage, outcome: DecisionOutcome, principal: Principal): void;
  /** 到期推进把包转入 EXPIRED 后的钩子。 */
  onExpired?(pkg: DecisionPackage, principal: Principal): void;
  /** PLT-10：撤回影响面的事实来源（同 Run 的交付包）；未注入时影响面只含 Run 本身。 */
  deliveryPackagesForRun?(runId: string): readonly DeliveryPackageImpactFact[];
  /** PLT-10：撤回影响面落库钩子（接线方写操作审计）；异常不影响撤回结果。 */
  onWithdrawn?(packageId: string, impact: DecisionPackageWithdrawalImpact, principal: Principal): void;
}

/** 单页上限：人工翻页入口，超过直接拒绝而不截断。 */
const PAGE_LIMIT_MAX = 100;

/** 到期推进的单轮上限，与调度器的单批处理量一致。 */
const ADVANCE_LIMIT = 100;

/** 系统开包的有效期：七天后到期，按等待策略处置（hold 即扣住不发）。 */
const DEFAULT_VALIDITY_SECONDS = 7 * 24 * 60 * 60;

/** 模块内置的系统开包等待策略：三级各一小时后升级到下一级，最高一级一直等到有人裁决，
 *  不自动通过；内核对空超时表一律拒绝，所以这里必须给非空三级。 */
export const DEFAULT_SYSTEM_WAIT_POLICY: WaitPolicy = {
  levelTimeoutSeconds: [3600, 3600, 3600],
  onExpiry: 'hold',
};

/** 系统开包声明的岗位：第 0 级岗位占位，逐级升级仍按内核链条走。 */
const SYSTEM_PACKAGE_POST_ID = 'post';

const APPROVE_OPTION = 'approve';
const REJECT_OPTION = 'reject';

/** 未决状态：只有 PENDING/ESCALATED 算未决，与内核和存储的口径一致。 */
const isOpen = (record: DecisionPackageRecord): boolean =>
  record.status === 'PENDING' || record.status === 'ESCALATED';

/** 终态清单里的 EXPIRED 判断，供到期回调筛选用。 */
const isExpired = (record: DecisionPackageRecord): boolean => record.status === 'EXPIRED';

/** 页窗口校验：limit 必须是 1..100 的整数，越界抛 DECISION_PAGE_INVALID（message 为 limit）。 */
const assertPageLimit = (limit: number): void => {
  if (!Number.isInteger(limit) || limit < 1 || limit > PAGE_LIMIT_MAX) {
    throw new PlatformError('DECISION_PAGE_INVALID', 'limit');
  }
};

/** 行 → 视图：document 解析失败或字段不合契约时由 toDecisionPackage 抛 DECISION_PACKAGE_DOCUMENT_INVALID。 */
export const toDecisionPackageView = (record: DecisionPackageRecord): DecisionPackageView => ({
  ...record,
  document: toDecisionPackage(record),
});

/** 一页行 → 一页视图。 */
const pageView = (page: DecisionPackagePage): DecisionPackageViewPage => ({
  items: page.items.map(toDecisionPackageView),
  total: page.total,
});

/** 取行，不存在抛 DECISION_PACKAGE_NOT_FOUND。 */
const requireRecord = (ports: DecisionPackageFlowPorts, packageId: string): DecisionPackageRecord => {
  const record = ports.get(packageId);
  if (record === undefined) throw new PlatformError('DECISION_PACKAGE_NOT_FOUND', packageId);
  return record;
};

/** 决定包服务：每个方法先鉴权再动作，写操作的成功/失败口径以内核为准。 */
export class DecisionPackageService {
  constructor(private readonly deps: DecisionPackageServiceDeps) {}

  /** 分页查询：authorize decision.read → query → 视图页；limit 越界抛 DECISION_PAGE_INVALID。 */
  list(query: DecisionPackageQuery, principal: Principal): DecisionPackageViewPage {
    this.deps.authorize(principal, 'decision.read');
    assertPageLimit(query.limit);
    return pageView(this.deps.query(query));
  }

  /** 待办：authorize decision.read → 按主体 actorId 取未决包；窗口规则同 list。 */
  todo(principal: Principal, limit: number, offset: number): DecisionPackageViewPage {
    this.deps.authorize(principal, 'decision.read');
    assertPageLimit(limit);
    return pageView(this.deps.listForAssignee(principal.actorId, limit, offset));
  }

  /** 单个视图：authorize decision.read → 取行 → 视图；不存在抛 DECISION_PACKAGE_NOT_FOUND。 */
  get(packageId: string, principal: Principal): DecisionPackageView {
    this.deps.authorize(principal, 'decision.read');
    return toDecisionPackageView(requireRecord(this.deps.ports(), packageId));
  }

  /** 开包：authorize decision.open（带 workId 时再 authorize work.read）→ 内核建包落库 → 视图。
   *  决定人取主体，createdAt 取 deps.now()；未指定处理人时以开包主体为处理人。 */
  open(input: OpenDecisionPackageInput, principal: Principal): DecisionPackageView {
    this.deps.authorize(principal, 'decision.open');
    if (input.workId !== undefined && input.workId !== null) {
      this.deps.authorize(principal, 'work.read', { workId: input.workId });
    }
    const buildInput: BuildDecisionPackageInput & { runId: string | null; workId: string | null } = {
      packageId: input.packageId,
      subject: input.subject,
      scenarioId: input.scenarioId,
      evidence: input.evidence,
      options: input.options,
      recommendation: input.recommendation,
      counterEvidence: input.counterEvidence,
      rejectedOptions: input.rejectedOptions ?? [],
      validUntil: input.validUntil,
      waitPolicy: input.waitPolicy,
      routing: { postId: input.routing.postId, assignees: input.routing.assignees ?? [principal.actorId] },
      createdAt: this.deps.now(),
      runId: input.runId,
      workId: input.workId ?? null,
    };
    const pkg = openDecisionPackage(this.deps.ports(), buildInput);
    return toDecisionPackageView(requireRecord(this.deps.ports(), pkg.packageId));
  }

  /** 裁决：authorize decision.decide → 内核裁决落库 → 视图；成功后调 onDecided。 */
  decide(packageId: string, request: DecideRequest, principal: Principal): DecisionPackageView {
    this.deps.authorize(principal, 'decision.decide');
    const pkg = decideDecisionPackage(this.deps.ports(), packageId, {
      outcome: request.outcome,
      actor: principal.actorId,
      note: request.note,
      at: this.deps.now(),
    });
    this.deps.onDecided?.(pkg, request.outcome, principal);
    return toDecisionPackageView(requireRecord(this.deps.ports(), packageId));
  }

  /** 撤回：authorize decision.withdraw → 内核撤回落库 → 视图 + 影响面（PLT-10：受影响 Run +
   *  同 Run 仍存活的交付包 + 接收者）；reason 只供调用方记操作审计。影响面经 onWithdrawn
   *  由接线方落库，落库失败不影响撤回结果。 */
  withdraw(packageId: string, _request: WithdrawRequest, principal: Principal): DecisionPackageWithdrawalView {
    this.deps.authorize(principal, 'decision.withdraw');
    withdrawDecisionPackage(this.deps.ports(), packageId, { actor: principal.actorId, at: this.deps.now() });
    const record = requireRecord(this.deps.ports(), packageId);
    const impact = decisionWithdrawalImpactOf(
      record.runId,
      this.deps.deliveryPackagesForRun?.(record.runId) ?? [],
    );
    try {
      this.deps.onWithdrawn?.(packageId, impact, principal);
    } catch {
      // 影响面落库失败不改变撤回已落库的事实；调用方的审计通道自行记录失败。
    }
    return { ...toDecisionPackageView(record), withdrawalImpact: impact };
  }

  /** 人工分派：authorize decision.reassign → 内核分派落库 → 视图；note 不进内核分派记录。 */
  reassign(packageId: string, request: ReassignRequest, principal: Principal): DecisionPackageView {
    this.deps.authorize(principal, 'decision.reassign');
    reassignDecisionPackage(this.deps.ports(), packageId, {
      actor: principal.actorId,
      at: this.deps.now(),
      assignee: request.assignee,
    });
    return toDecisionPackageView(requireRecord(this.deps.ports(), packageId));
  }

  /** 决策门拒绝时的幂等开包：authorize decision.open → 该 Run 的未决包 → 有就复用（reused: true），
   *  否则开一个 A1 待签包（选项 approve/reject、推荐 approve、反方证据为 reason 与 basis、
   *  证据指向该 Run、等待策略取 request → deps.defaultWaitPolicy → DEFAULT_SYSTEM_WAIT_POLICY）。 */
  openForDecision(
    request: OpenForDecisionRequest,
    principal: Principal,
  ): { package: DecisionPackageView; reused: boolean } {
    this.deps.authorize(principal, 'decision.open');
    const existing = this.deps.listByRun(request.runId).find(isOpen);
    if (existing !== undefined) return { package: toDecisionPackageView(existing), reused: true };
    const createdAt = this.deps.now();
    const waitPolicy = request.waitPolicy ?? this.deps.defaultWaitPolicy ?? DEFAULT_SYSTEM_WAIT_POLICY;
    const pkg = openDecisionPackage(this.deps.ports(), {
      packageId: `pkg-${randomUUID()}`,
      subject: request.subject,
      scenarioId: request.scenarioId,
      evidence: [{ ref: `run:${request.runId}/decision-gate`, label: request.action }],
      options: [
        { id: APPROVE_OPTION, summary: '批准执行被挡的动作' },
        { id: REJECT_OPTION, summary: '维持拒绝，不执行该动作' },
      ],
      recommendation: APPROVE_OPTION,
      counterEvidence: [
        { ref: `run:${request.runId}/decision-gate/reason`, label: request.reason },
        { ref: `run:${request.runId}/decision-gate/basis`, label: request.basis },
      ],
      rejectedOptions: [],
      validUntil: new Date(Date.parse(createdAt) + DEFAULT_VALIDITY_SECONDS * 1000).toISOString(),
      waitPolicy,
      routing: { postId: SYSTEM_PACKAGE_POST_ID, assignees: [principal.actorId] },
      createdAt,
      runId: request.runId,
      workId: request.workId ?? null,
    });
    return { package: toDecisionPackageView(requireRecord(this.deps.ports(), pkg.packageId)), reused: false };
  }

  /** 到期推进：authorize decision.decide → 内核按 now 推进一批 → 本次转入 EXPIRED 的包逐个调 onExpired。
   *  到期集合取推进前候选行与推进后状态的交集，只回调真正转终态的行。 */
  advanceDue(principal: Principal): AdvanceDueResult {
    this.deps.authorize(principal, 'decision.decide');
    const ports = this.deps.ports();
    const now = this.deps.now();
    const candidates = ports.due(now, ADVANCE_LIMIT);
    const counts = advanceDueDecisionPackages(ports, now, ADVANCE_LIMIT);
    const expiredPackages: DecisionPackageView[] = [];
    for (const candidate of candidates) {
      const record = ports.get(candidate.packageId);
      if (record === undefined || !isExpired(record)) continue;
      const view = toDecisionPackageView(record);
      expiredPackages.push(view);
      // 存储行的 runId 是 NOT NULL，到期包必然能归属到某个 Run。
      this.deps.onExpired?.(view.document, principal);
    }
    return { ...counts, expiredPackages };
  }
}

/** 决定包服务工厂：与其它数据服务同形，返回持有依赖的实例。 */
export function createDecisionPackageService(deps: DecisionPackageServiceDeps): DecisionPackageService {
  return new DecisionPackageService(deps);
}
