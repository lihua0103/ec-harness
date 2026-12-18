/** 绑定命令的端口装配层（bind-knowledge-wiring）：把部署给的服务身份配置、绑定执行器与
 *  存储写回适配成 bind-knowledge-handler 需要的端口。只做形状映射、缺省补齐与透传，不做
 *  任何判定；判定都在 handler 与身份内核里。 */
import type { ServicePresentation, ServiceTrust } from '@ec-clinical/platform-identity/enterprise';
import type { RunCommandMessage } from '../command-outbox-store.js';
import { assertDomainWrite, RUN_EXECUTION_DOMAIN_VIOLATION, type ExecutionDomain } from '../execution-domain.js';
import type { RunKnowledgeBindingRequest, RunKnowledgeBindingResult } from '../service.js';
import type { BindApplyResult, BindAttempt, BindKnowledgeHandlerPorts, BindKnowledgeSweepPorts } from './bind-knowledge-handler.js';

/** 本方调用绑定服务的用途声明；认证器与信任配置缺省都以它对齐。 */
export const BIND_PURPOSE = 'knowledge.bind';

/** 部署给出的本方服务身份配置。delegation 是身份内核的硬要求（null 判
 *  SERVICE_DELEGATION_SUBJECT_MISSING），未配置时命令持续重试而不触碰绑定服务，部署必须给出。 */
export interface ServiceIdentityConfig {
  subjectService: string;
  audience: string;
  keyId: string;
  purposes?: readonly string[];
  notBefore?: string;
  notAfter?: string;
  trustedUpstreams?: readonly string[];
  acceptedPurposes?: readonly string[];
  delegation?: { subject: string; kind: 'operator' | 'service'; projectId?: string };
}

/** 异步写回 Run 的结果（runs.applyKnowledgeBinding 的返回）。 */
export type BindApplyOutcome = 'APPLIED' | 'SAME' | 'CONFLICT' | 'RUN_NOT_FOUND' | 'RUN_NOT_QUEUED';

/** createBindKnowledgeHandlerPorts 需要的部署侧依赖：取绑定、写回、关闭与审计。 */
export interface BindKnowledgeWiringDeps {
  bind(request: RunKnowledgeBindingRequest): BindAttempt | Promise<BindAttempt>;
  apply(runId: string, binding: RunKnowledgeBindingResult): BindApplyOutcome;
  failRun(runId: string, code: string, expectedRevision: number): void;
  audit(event: Record<string, unknown>): void;
  /** RUN-07：本次写回所属的执行域，缺省 managed（控制面命令拍）。原生会话侧的写回必须显式声明
   *  native，守卫据此拒绝写受管 Run 事实。 */
  executionDomain?: ExecutionDomain;
  /** RUN-07：Run 事实所属的执行域，缺省 managed（控制面创建的 Run）。 */
  runDomain?(runId: string): ExecutionDomain;
  serviceIdentity?: ServiceIdentityConfig;
  backoffMs(attempts: number): number;
  now(): string;
}

/** 身份未配置时信任端口的占位值；正常路径 presentation() 为 undefined 先短路，取不到它。 */
const UNCONFIGURED_IDENTITY: ServiceIdentityConfig = { subjectService: '', audience: '', keyId: '' };

/** 身份配置 → 认证器：用途缺省只有绑定命令；窗口缺省取全开区间（内核必须拿到可解析时刻）；
 *  delegation 原样映射、未配置为 null（内核会拒，命令按重试处理，不触碰绑定服务）。 */
function presentationOf(identity: ServiceIdentityConfig): ServicePresentation {
  return {
    subjectService: identity.subjectService,
    audience: identity.audience,
    keyId: identity.keyId,
    purposes: identity.purposes ?? [BIND_PURPOSE],
    notBefore: identity.notBefore ?? '1970-01-01T00:00:00.000Z',
    notAfter: identity.notAfter ?? '9999-12-31T23:59:59.999Z',
    delegation: identity.delegation ?? null,
  };
}

/** 身份配置 → 信任配置：上游缺省只信本方、接受用途缺省与认证器用途一致。 */
function trustOf(identity: ServiceIdentityConfig): ServiceTrust {
  return {
    trustedUpstreams: identity.trustedUpstreams ?? [identity.subjectService],
    audience: identity.audience,
    acceptedPurposes: identity.acceptedPurposes ?? identity.purposes ?? [BIND_PURPOSE],
  };
}

/** 写回结果 → 内核结果：SAME 说明绑定与派发意图均已就位（重复投递），折算 APPLIED；
 *  CONFLICT 是修订竞争或绑定不一致，折算 STALE 交审计如实记录。 */
function applyResultOf(outcome: BindApplyOutcome): BindApplyResult {
  switch (outcome) {
    case 'APPLIED':
    case 'SAME':
      return 'APPLIED';
    case 'CONFLICT':
      return 'STALE';
    case 'RUN_NOT_FOUND':
      return 'RUN_NOT_FOUND';
    case 'RUN_NOT_QUEUED':
      return 'RUN_NOT_QUEUED';
  }
}

/** 把部署依赖接成绑定命令处理器端口；serviceIdentity 未配置时认证器返回 undefined，
 *  handler 对每条命令按服务不可用重试。 */
export function createBindKnowledgeHandlerPorts(deps: BindKnowledgeWiringDeps): BindKnowledgeHandlerPorts {
  const writerDomain = deps.executionDomain ?? 'managed';
  return {
    bind: (request) => deps.bind(request),
    presentation: () => (deps.serviceIdentity === undefined ? undefined : presentationOf(deps.serviceIdentity)),
    trust: () => trustOf(deps.serviceIdentity ?? UNCONFIGURED_IDENTITY),
    purpose: () => BIND_PURPOSE,
    applyBinding: (runId, _expectedRevision, binding) => {
      // RUN-07：绑定写回是写 Run 事实。原生会话域不得写受管 Run；越界拒绝并留审计，绝不落库。
      const runDomain = deps.runDomain?.(runId) ?? 'managed';
      try {
        assertDomainWrite({ executionDomain: runDomain }, writerDomain);
      } catch (error) {
        deps.audit({ event: RUN_EXECUTION_DOMAIN_VIOLATION, runId, domain: writerDomain, runDomain });
        throw error;
      }
      return applyResultOf(deps.apply(runId, binding));
    },
    failRun: (runId, code, expectedRevision) => deps.failRun(runId, code, expectedRevision),
    audit: (event) => deps.audit(event),
    backoffMs: (attempts) => deps.backoffMs(attempts),
    now: () => deps.now(),
  };
}

/** createBindSweepPorts 需要的部署侧依赖：死信查询、Run 状态读、关闭与审计。 */
export interface BindSweepWiringDeps {
  deadBindCommands(limit: number): RunCommandMessage[];
  runStateAndRevision(runId: string): { state: string; revision: number } | undefined;
  failRun(runId: string, code: string, expectedRevision: number): void;
  audit(event: Record<string, unknown>): void;
}

/** 把部署依赖接成失败关闭清理端口；全部原样透传。 */
export function createBindSweepPorts(deps: BindSweepWiringDeps): BindKnowledgeSweepPorts {
  return {
    deadBindCommands: (limit) => deps.deadBindCommands(limit),
    runStateAndRevision: (runId) => deps.runStateAndRevision(runId),
    failRun: (runId, code, expectedRevision) => deps.failRun(runId, code, expectedRevision),
    audit: (event) => deps.audit(event),
  };
}
