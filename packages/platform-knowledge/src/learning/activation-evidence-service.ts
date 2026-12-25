/** EL13S3C4B2AX 按案激活服务内核（只读，不写存储、不产临床正文；HTTP 接线另案）：
 *  - 受信认证服务主体之外的独立服务内核：只读授权核同域 run/项目/插件；租户域只取
 *    认证主体（kind=service），插件只取真实 Run 绑定，不信请求自报，不伪 operator。
 *  - 所有模式缺拒：授权端口未装配、绑定缺失、域/项目/插件/run 不等一律给固定非 VALID
 *    码，无开发态回落、不降级；授权端口异常原样上抛，不吞错。
 *  - 直接调用真 readActivationByProposal 重算既有事实链，仅返回最小响应：VALID 只带
 *    activationAt（无临床正文/岗位/正文摘要），NOT_FOUND/INVALID/UNAVAILABLE 原样透传
 *    固定码；未知存储异常原样上抛。
 *  - 另导出 createAggregateActivationReader，形状对齐 PC 制品学习态聚合层
 *    （EL13S3C4B1）的 ActivationProposalReader；聚合层传入的 scope 仍逐项核对。 */
import {
  readActivationByProposal,
  type ActivationEvidenceKnowledge,
  type ActivationEvidenceStore,
} from './activation-evidence.js';

/** 受信认证服务主体：仅 service 种类，租户域取自认证结果，非请求自报。 */
export interface ActivationServicePrincipal {
  readonly actorId: string;
  readonly kind: 'service';
  readonly orgId: string;
  readonly region: string;
}

/** 受信调用上下文域：插件号由服务端只读授权与真实 Run 绑定核对，不直接采信。 */
export interface ActivationServiceScope {
  readonly orgId: string;
  readonly region: string;
  readonly pluginId: string;
}

export interface ActivationServiceRequest {
  readonly projectId: string;
  readonly runId: string;
  readonly correctionId: string;
  readonly artifactRef: string;
  readonly artifactDigest: string;
  readonly knowledge: ActivationEvidenceKnowledge;
}

/** 只读授权端口：按认证主体域与 runId 读真实 Run 绑定；由受信宿主装配，非请求体。 */
export interface ActivationRunBinding {
  readonly runId: string;
  readonly orgId: string;
  readonly region: string;
  readonly pluginId: string;
  readonly projectId: string;
}

export type ActivationRunBindingReader = (
  principal: ActivationServicePrincipal,
  runId: string,
) => ActivationRunBinding | undefined | null;

/** 最小响应：VALID 只带激活时刻，不回传角色、临床正文或正文摘要。 */
export type ActivationServiceVerdict =
  | { readonly kind: 'VALID'; readonly evidence: { readonly activationAt: string } }
  | { readonly kind: 'NOT_FOUND' | 'INVALID' | 'UNAVAILABLE'; readonly reason: string };

export interface ActivationProposalService {
  read(principal: unknown, scope: unknown, request: unknown): Promise<ActivationServiceVerdict>;
}

export interface ActivationProposalServiceDeps {
  readonly store: ActivationEvidenceStore;
  /** 只读授权端口；缺省即拒（所有模式），不设开发态回落。 */
  readonly readRunBinding?: ActivationRunBindingReader;
}

const bounded = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.trim() !== '' && value.length <= max && !value.includes('\0');

const plainRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** 主体契约：只接受受信认证服务主体（kind=service），不伪 operator/agent。 */
function requirePrincipal(principal: unknown): ActivationServicePrincipal {
  if (!plainRecord(principal) || principal['kind'] !== 'service')
    throw new Error('ACTIVATION_SERVICE_PRINCIPAL_INVALID');
  const actorId = principal['actorId'];
  const orgId = principal['orgId'];
  const region = principal['region'];
  if (!bounded(actorId, 200) || !bounded(orgId, 160) || !bounded(region, 160))
    throw new Error('ACTIVATION_SERVICE_PRINCIPAL_INVALID');
  return Object.freeze({ actorId, kind: 'service' as const, orgId, region });
}

function requireScope(scope: unknown): ActivationServiceScope {
  if (!plainRecord(scope)) throw new Error('ACTIVATION_SERVICE_SCOPE_INVALID');
  const orgId = scope['orgId'];
  const region = scope['region'];
  const pluginId = scope['pluginId'];
  if (!bounded(orgId, 160) || !bounded(region, 160) || !bounded(pluginId, 160))
    throw new Error('ACTIVATION_SERVICE_SCOPE_INVALID');
  return Object.freeze({ orgId, region, pluginId });
}

/** 仅取查询所需键；其余形状由真 readActivationByProposal 契约边界校验。 */
function requireRequestKeys(request: unknown): { projectId: string; runId: string } {
  if (!plainRecord(request)) throw new Error('ACTIVATION_EVIDENCE_INPUT_INVALID');
  const projectId = request['projectId'];
  if (!bounded(projectId, 160)) throw new Error('ACTIVATION_EVIDENCE_INPUT_INVALID');
  const runId = request['runId'];
  if (!bounded(runId, 160)) throw new Error('LEARNING_RUN_ID_INVALID');
  return { projectId, runId };
}

function validBinding(value: unknown): ActivationRunBinding | undefined {
  if (!plainRecord(value)) return undefined;
  const runId = value['runId'];
  const orgId = value['orgId'];
  const region = value['region'];
  const pluginId = value['pluginId'];
  const projectId = value['projectId'];
  if (!bounded(runId, 160) || !bounded(orgId, 160) || !bounded(region, 160) ||
      !bounded(pluginId, 160) || !bounded(projectId, 160)) return undefined;
  return { runId, orgId, region, pluginId, projectId };
}

/** 构造按案激活服务：固定受信 store 与只读授权端口；每次调用不写存储、不缓存判定。 */
export function createActivationProposalService(deps: ActivationProposalServiceDeps): ActivationProposalService {
  if (!deps || typeof deps !== 'object' || !deps.store || typeof deps.store !== 'object')
    throw new Error('ACTIVATION_SERVICE_DEPS_INVALID');
  const store = deps.store;
  const readRunBinding = deps.readRunBinding;

  const read = async (principalInput: unknown, scopeInput: unknown, requestInput: unknown): Promise<ActivationServiceVerdict> => {
    const principal = requirePrincipal(principalInput);
    const scope = requireScope(scopeInput);
    const { projectId, runId } = requireRequestKeys(requestInput);
    // 调用方域须与认证主体同域；不等即拒，且不触达存储或授权端口。
    if (scope.orgId !== principal.orgId || scope.region !== principal.region)
      return { kind: 'INVALID', reason: 'authz.domain' };
    // 所有模式缺拒：授权端口未装配直接不可用，无开发态回落。
    if (typeof readRunBinding !== 'function') return { kind: 'UNAVAILABLE', reason: 'authz.missing' };
    // 只读授权：按认证主体域与 runId 读真实 Run 绑定；端口异常原样上抛（不吞错、不降级）。
    const raw = readRunBinding(principal, runId);
    if (raw === undefined || raw === null) return { kind: 'INVALID', reason: 'authz.denied' };
    const binding = validBinding(raw);
    if (!binding) return { kind: 'UNAVAILABLE', reason: 'authz.binding' };
    // 同域 run/项目/插件全等：错物、跨域、请求自报项目一律拒。
    if (binding.runId !== runId || binding.orgId !== principal.orgId || binding.region !== principal.region ||
        binding.pluginId !== scope.pluginId || binding.projectId !== projectId)
      return { kind: 'INVALID', reason: 'authz.domain' };
    const request = requestInput as Record<string, unknown>;
    // 直接调真 readActivationByProposal：scope 只取认证主体域 + 真实绑定插件。
    const verdict = readActivationByProposal(
      store,
      { orgId: principal.orgId, region: principal.region, pluginId: binding.pluginId },
      {
        projectId,
        runId,
        correctionId: request['correctionId'] as string,
        artifactRef: request['artifactRef'] as string,
        artifactDigest: request['artifactDigest'] as string,
        knowledge: request['knowledge'] as ActivationEvidenceKnowledge,
      },
    );
    if (verdict.kind !== 'VALID') return { kind: verdict.kind, reason: verdict.reason };
    const activationAt = verdict.evidence.activationAt;
    if (typeof activationAt !== 'string' || !activationAt.trim() || !Number.isFinite(Date.parse(activationAt)))
      return { kind: 'INVALID', reason: 'activation.time' };
    // 仅最小响应：只带激活时刻，无临床正文/岗位/正文摘要。
    return { kind: 'VALID', evidence: { activationAt } };
  };

  return { read };
}

/** 适配 PC 制品学习态聚合层的 ActivationProposalReader 形状：认证主体在构造期固定，
 *  聚合层传入的 scope 仍由服务内核与真实 Run 绑定逐项核对（不信调用方自报）。 */
export function createAggregateActivationReader(
  service: ActivationProposalService,
  principal: unknown,
): (scope: unknown, input: unknown) => Promise<ActivationServiceVerdict> {
  if (!service || typeof service !== 'object' || typeof service.read !== 'function')
    throw new Error('ACTIVATION_SERVICE_DEPS_INVALID');
  const trustedPrincipal = requirePrincipal(principal);
  return (scope: unknown, input: unknown) => service.read(trustedPrincipal, scope, input);
}
