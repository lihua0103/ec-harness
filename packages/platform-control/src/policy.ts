/** 平台角色账号：开发阶段默认账号见 dev-accounts.ts；生产由企业身份服务映射同名角色。
 *  角色只收敛治理动作，不改变业务读取的授权来源。 */
export type PlatformRole = 'admin' | 'ops' | 'publisher' | 'reviewer' | 'qa' | 'qc' | 'pilot' | 'employee' | 'legal' | 'supply';

/** Local single-operator policy. A deployment replaces this with its identity and project authorization
 *  service; plugin/tool arguments never carry an actor. */
export interface Principal {
  actorId: string;
  kind: 'operator' | 'service';
  /** 开发/企业角色账号；未给时按 kind 走兼容路径（operator=全量，service=服务动作）。 */
  role?: PlatformRole;
  /** Owning organization when the identity source supplies one; used to reject cross-org scope. */
  orgId?: string;
  /** Owning region when the identity source supplies one; bound into knowledge snapshots. */
  region?: string;
}
export type PlatformAction =
  | 'app.register'
  | 'app.approve'
  | 'app.revoke'
  | 'app.default.set'
  | 'app.read'
  | 'run.create'
  | 'run.input'
  | 'run.cancel'
  | 'run.answer'
  | 'run.read'
  | 'run.reconcile'
  | 'run.review.request'
  | 'run.review'
  | 'work.delivery'
  | 'delivery.read'
  | 'conversation.read'
  | 'run.dispatch'
  | 'run.started'
  | 'run.barrier'
  | 'run.finish'
  | 'run.fail'
  | 'run.cancel-settled'
  | 'model.read'
  | 'model.register'
  | 'model.preference'
  | 'model.default.set'
  | 'model.approve'
  | 'work.create'
  | 'formation.start'
  | 'work.read'
  | 'work.input'
  | 'work.archive'
  | 'project.read'
  | 'project.create'
  | 'workspace.read'
  | 'workspace.create'
  | 'work.draft'
  | 'fs.pick'
  | 'audit.read'
  | 'metrics.read'
  | 'domain.register'
  | 'domain.read'
  | 'binding.bind'
  | 'binding.read'
  | 'submission.record'
  | 'submission.read'
  // ADR-0014 §5 原生会话治理：平台侧主体撤权登记/恢复/清单（仅 operator；治理门本身在 service 内部，不经动作）。
  | 'session.governance'
  | 'evaluation.manage'
  | 'evaluation.read'
  // 学习平台（开发设计 §5）：个人偏好读写、学习个案/提案、知识发布清单治理。
  | 'preference.read'
  | 'preference.write'
  | 'learning.case.read'
  | 'learning.case.propose'
  | 'knowledge.release.read'
  | 'knowledge.release.publish'
  | 'knowledge.release.withdraw'
  | 'knowledge.release.rollback'
  // H03-04 审核面：候选只读清单与操作者验收（仅 operator；模型/员工面不可达）。
  | 'knowledge.review.read'
  | 'knowledge.review.accept'
  // WP-13 决定包与全局停止：读动作给读权限底座，开包/裁决/撤回/改派给操作员角色，
  // 停止的触发与解除只给平台负责人（本部署里即 admin 治理集合）。
  | 'decision.read'
  | 'decision.open'
  | 'decision.decide'
  | 'decision.withdraw'
  | 'decision.reassign'
  | 'global-stop.read'
  | 'global-stop.trigger'
  | 'global-stop.release'
  // 工作协作、训练、交付四轴事实与抽检的路由动作：读动作给读权限底座，写动作给操作员集合。
  | 'work.edit'
  | 'work.assign'
  | 'work.comment'
  | 'training.read'
  | 'training.manage'
  | 'delivery.facts.read'
  | 'delivery.facts.record'
  | 'spot-check.read'
  | 'spot-check.verdict'
  // OPS-05：五类对象保留策略的读写（读给读权限底座，写只给平台负责人）。
  | 'retention.read'
  | 'retention.manage'
  // I18-02：区域驻留计划与取证（读给读权限底座，计划写入只给平台负责人）。
  | 'residency.read'
  | 'residency.manage';
export interface ResourceScope {
  appId?: string;
  modelSelectionId?: string;
  projectId?: string;
  workspaceId?: string;
  workId?: string;
  domainId?: string;
  sessionId?: string;
  orgId?: string;
}
/** WP2: the deployment-level knowledge tenant scope, provided by the assembly/identity channel —
 *  never by a model or browser payload. `local` is the explicit standalone scope (single-machine
 *  deployments bind snapshots without tenant columns). `enterprise` declares the deployment's
 *  org/region ceiling; a run for a knowledge-declaring app without any resolvable trusted
 *  org/region fails diagnosably instead of silently binding cross-tenant records. */
export type KnowledgeDeploymentScope =
  | { mode: 'local' }
  | { mode: 'enterprise'; orgId?: string; region?: string };
/** The trusted tenant scope actually bound into a Run knowledge snapshot. */
export interface KnowledgeTenantScope {
  orgId?: string;
  region?: string;
}
/** 一次取用时的受信项目岗位。只从当前目录解析，不能由业务请求提交。 */
export interface ClinicalGrant {
  readonly subjectId: string;
  readonly orgId: string;
  readonly region: string;
  readonly projectId: string;
  readonly clinicalRoles: readonly string[];
  readonly source: string;
  readonly capturedAt: string;
  readonly expiresAt: string;
}
export interface PlatformPolicy {
  authorize(principal: Principal, action: PlatformAction, resource?: ResourceScope): void;
  clinicalGrant?(principal: Principal, projectId: string): ClinicalGrant;
  /** 仅核对历史主体是否仍属项目，绝不为其发起动作或代表其签署。 */
  clinicalMember?(subjectId: string, projectId: string): ClinicalGrant;
  /** R2 (W2): the exact set of project ids this principal may see, or null when the policy
   *  imposes no project restriction. List, search and pagination filters apply it server-side
   *  before any page is built; a policy that omits this is probed per project via authorize. */
  visibleProjects?(principal: Principal): string[] | null;
}
const operatorActions = new Set<PlatformAction>([
  'app.register',
  'app.approve',
  'app.revoke',
  // Default-pointer management (W2/R6): a distinct action from 'app.revoke' so an ordinary
  // default switch or rollback can never ride the security-revocation write path.
  'app.default.set',
  'app.read',
  'run.create',
  'run.input',
  'run.cancel',
  'run.answer',
  'run.read',
  'run.reconcile',
  'run.review.request',
  'run.review',
  'work.delivery',
  'delivery.read',
  'conversation.read',
  'model.read',
  'model.register',
  'model.preference',
  'model.default.set',
  'model.approve',
  'work.create',
  'formation.start',
  'work.read',
  'work.input',
  'work.archive',
  'project.read',
  'project.create',
  'workspace.read',
  'workspace.create',
  'work.draft',
  'fs.pick',
  'audit.read',
  'metrics.read',
  'domain.register',
  'domain.read',
  'binding.bind',
  'binding.read',
  'submission.record',
  'submission.read',
  // 原生会话治理（ADR-0014 §5）：撤权登记/恢复/清单与业务绑定读写分离，平台负责人（admin）承担。
  'session.governance',
  'evaluation.manage',
  'evaluation.read',
  'preference.read',
  'preference.write',
  'learning.case.read',
  'learning.case.propose',
  'knowledge.release.read',
  'knowledge.release.publish',
  'knowledge.release.withdraw',
  'knowledge.release.rollback',
  'knowledge.review.read',
  'knowledge.review.accept',
  // 决定包与全局停止的只读视图：旧 operator 全量集合同样要有（角色账号经 roleReadBase 拿）。
  'decision.read',
  'global-stop.read',
  'decision.open',
  'decision.decide',
  'decision.withdraw',
  'decision.reassign',
  // 全局停止的触发与解除只给平台负责人：本部署里该职责由 admin（旧 operator 全量集合）承担。
  'global-stop.trigger',
  'global-stop.release',
  // 工作协作写动作与训练/交付事实/抽检的读写：独立运维角色（ops）只承担死信重放等运维变更，
  // 这些治理写入仍由 admin 承担。
  'work.edit',
  'work.assign',
  'work.comment',
  'training.read',
  'training.manage',
  'delivery.facts.read',
  'delivery.facts.record',
  'spot-check.read',
  'spot-check.verdict',
  // OPS-05：保留策略读写由平台负责人承担：期限与恢复路径是监管口径，不是日常运维变更。
  'retention.read',
  'retention.manage',
]);
const serviceActions = new Set<PlatformAction>([
  'run.read',
  'run.input',
  'run.dispatch',
  'run.started',
  'run.barrier',
  'run.finish',
  'run.fail',
  'run.cancel',
  'run.cancel-settled',
  'model.read',
  'work.read',
  'binding.read',
  // 调度拍的到期推进用服务主体过 decision.decide；服务主体不参与开包与人工裁决。
  'decision.decide',
]);

/** 独立运维岗位（IDN-05）：只承担死信重放等运维变更与运维观测，业务发布/签署/知识写入不在其职责内。 */
const opsActions = new Set<PlatformAction>([
  'run.reconcile',
  'run.read',
  'work.read',
  'model.read',
  'app.read',
  'audit.read',
  'metrics.read',
]);

/** 只读底座：各角色都能读自己业务域的既有视图，不能借读接口写。 */
const roleReadBase: PlatformAction[] = [
  'app.read',
  'run.read',
  'work.read',
  'delivery.read',
  'conversation.read',
  'model.read',
  'project.read',
  'workspace.read',
  'preference.read',
  'learning.case.read',
  'learning.case.propose',
  'knowledge.release.read',
  'submission.read',
  'evaluation.read',
  'binding.read',
  'domain.read',
  // 决定包与全局停止的只读视图：各角色都能看自己业务域的待办与开关状态，不能借读接口写。
  'decision.read',
  'global-stop.read',
  // 训练、交付四轴事实与抽检的只读视图：各角色都能读，写入与裁决仍留给操作员集合。
  'training.read',
  'delivery.facts.read',
  'spot-check.read',
  // OPS-05：保留期限与恢复路径是成文口径，各角色可读；调整留给平台负责人。
  'retention.read',
];
/** 角色动作集：admin 等价旧 operator 全量；其余角色只拿到职责内动作。 */
const roleActions: Record<PlatformRole, Set<PlatformAction>> = {
  admin: operatorActions,
  ops: opsActions,
  publisher: new Set<PlatformAction>([
    ...roleReadBase,
    'knowledge.release.publish',
    'knowledge.release.withdraw',
    'knowledge.release.rollback',
    'app.default.set',
    'model.default.set',
    'audit.read',
  ]),
  reviewer: new Set<PlatformAction>([
    ...roleReadBase,
    'knowledge.review.read',
    'knowledge.review.accept',
    'audit.read',
  ]),
  qa: new Set<PlatformAction>([...roleReadBase, 'audit.read', 'metrics.read']),
  qc: new Set<PlatformAction>([...roleReadBase, 'submission.record']),
  legal: new Set<PlatformAction>([...roleReadBase, 'audit.read']),
  supply: new Set<PlatformAction>([...roleReadBase, 'audit.read']),
  pilot: new Set<PlatformAction>([
    ...roleReadBase,
    'run.review.request',
    'run.create',
    'run.input',
    'run.answer',
    'run.cancel',
    'preference.write',
  ]),
  employee: new Set<PlatformAction>([
    ...roleReadBase,
    'run.review.request',
    'run.create',
    'run.input',
    'run.answer',
    'run.cancel',
    'work.create',
    'work.input',
    'work.draft',
    'preference.write',
    'fs.pick',
    'submission.record',
    // 员工是能建工作的角色，工作协作的写动作随建工作一起给；训练治理、事实登记与抽检裁决不给。
    'work.edit',
    'work.assign',
    'work.comment',
  ]),
};

export class AuthorizationError extends Error {
  constructor(
    readonly code: string,
    message?: string,
  ) {
    super(message ?? code);
  }
}

export class LocalOperatorPolicy implements PlatformPolicy {
  private readonly allowedApps?: Set<string>;
  private readonly allowedModels?: Set<string>;
  private readonly allowedProjects?: Set<string>;
  constructor(
    options: { allowedApps?: string[]; allowedModels?: string[]; allowedProjects?: string[] } = {},
  ) {
    this.allowedApps = options.allowedApps ? new Set(options.allowedApps) : undefined;
    this.allowedModels = options.allowedModels ? new Set(options.allowedModels) : undefined;
    this.allowedProjects = options.allowedProjects ? new Set(options.allowedProjects) : undefined;
  }
  authorize(principal: Principal, action: PlatformAction, resource?: ResourceScope): void {
    const allowed = principal.kind === 'service'
      ? serviceActions
      : principal.role
        ? roleActions[principal.role] ?? new Set<PlatformAction>()
        : operatorActions;
    if (!allowed.has(action)) throw new AuthorizationError('PLATFORM_AUTHORIZATION_DENIED', action);
    if (this.allowedModels && resource?.modelSelectionId && !this.allowedModels.has(resource.modelSelectionId)) {
      throw new AuthorizationError('MODEL_SELECTION_UNKNOWN');
    }
    if (this.allowedApps && resource?.appId && !this.allowedApps.has(resource.appId)) {
      throw new AuthorizationError('PLATFORM_APP_ACCESS_DENIED', resource.appId);
    }
    // R2 (W2): project membership is resolved server-side from resource ownership. Any scope
    // carrying a projectId outside the allowed set is denied — including workspace-less Works,
    // whose projectId is looked up from the Work row, never from browser parameters.
    if (this.allowedProjects && resource?.projectId !== undefined && !this.allowedProjects.has(resource.projectId)) {
      throw new AuthorizationError('PLATFORM_PROJECT_ACCESS_DENIED', resource.projectId);
    }
    // A principal with an organization may not act on another organization's scope.
    if (principal.orgId !== undefined && resource?.orgId !== undefined && principal.orgId !== resource.orgId) {
      throw new AuthorizationError('PLATFORM_ORG_ACCESS_DENIED', resource.orgId);
    }
  }
  visibleProjects(_principal: Principal): string[] | null {
    return this.allowedProjects ? [...this.allowedProjects] : null;
  }
}
