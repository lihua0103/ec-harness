/** 操作者证据验收（HTTP 面入口）：按调用方提交的验收规格与证据临时构建验证套件、执行、落回执。
 *
 *  为什么需要：验证套件只在插件宿主进程内注册，权威进程没有套件也没有注册入口；运行期沉淀的
 *  候选没有任何已安装套件覆盖，/review/candidates/accept 的证据闸因而报 KNOWLEDGE_REVIEW_EVIDENCE_REQUIRED。
 *  本入口与 scripts/knowledge-accept.mjs 同一进程内流程（buildAcceptanceSuite → registerValidator →
 *  validate → 注销临时套件），只是存储是权威自己的；激活仍走 validate() 的标准事务，回执与事件照常落库。
 *  信任边界：主体必须 operator（kind 来自验证过的身份连接，请求体不得自报身份字段），模型侧工具拿不到，
 *  仍不能自批；证据随请求提交，sha256 由服务端按规范化 JSON 计算（wire 上没有原始字节），随回执
 *  caseDigest 落账。不绕过 requireApprovedValidators：部署配置该闸后，临时套件同样必须先入批准目录。 */
import { createHash } from 'node:crypto';
import { buildAcceptanceSuite, type AcceptanceEvidence, type AcceptanceSpec } from './acceptance.js';
import { canonical, type KnowledgeContext } from './schema.js';
import type { KnowledgePrincipal } from './identity-scope.js';
import type { KnowledgeService } from './service.js';

export interface OperatorAcceptanceResult {
  outcome: 'ACTIVATED' | 'NOT_ACTIVATED';
  knowledgeId: string;
  revision: number;
  suiteId: string;
  candidateDigest: string;
}

/** 操作者验收请求体（经由 HTTP 路由解包后的形状）：evidence 只带已解析文档，摘要服务端算。 */
export interface OperatorAcceptanceInput {
  pluginId: string;
  knowledgeId: string;
  revision?: number;
  spec: AcceptanceSpec;
  evidence: { documents: Record<string, unknown> };
}

/** 操作者证据验收：body 不得自报 orgId/region/actorId/kind；非 operator 主体一律拒绝。
 *  临时套件无论成败都注销；激活与否由 validate() 的标准事务裁决，这里只回读结局。 */
export function operatorAcceptance(
  service: KnowledgeService,
  principal: KnowledgePrincipal,
  body: Record<string, unknown>,
): Promise<OperatorAcceptanceResult> {
  for (const key of ['orgId', 'region', 'actorId', 'kind'] as const) {
    if (body[key] !== undefined) throw new Error('KNOWLEDGE_SCOPE_ESCALATION');
  }
  if ((principal.kind ?? '') !== 'operator') throw new Error('KNOWLEDGE_VALIDATION_FORBIDDEN');
  const pluginId = String(body.pluginId ?? '');
  const knowledgeId = String(body.knowledgeId ?? '');
  const rawEvidence = body.evidence as OperatorAcceptanceInput['evidence'] | undefined;
  if (
    !pluginId.trim() || !knowledgeId.trim() ||
    !rawEvidence || typeof rawEvidence !== 'object' || Array.isArray(rawEvidence) ||
    !rawEvidence.documents || typeof rawEvidence.documents !== 'object' || Array.isArray(rawEvidence.documents)
  ) {
    throw new Error('KNOWLEDGE_OPERATOR_ACCEPTANCE_INPUT_INVALID');
  }
  const documents = rawEvidence.documents;
  // 证据键 → 规范化 JSON 的 sha256：wire 只传已解析文档，摘要由服务端锁定（替代进程内路径的原始字节摘要）。
  const sha256: Record<string, string> = {};
  for (const key of Object.keys(documents)) {
    sha256[key] = createHash('sha256').update(canonical(documents[key])).digest('hex');
  }
  const evidence: AcceptanceEvidence = { documents, sha256 };
  const context: KnowledgeContext = {
    pluginId,
    ...(principal.orgId !== undefined ? { orgId: principal.orgId } : {}),
    ...(principal.region !== undefined ? { region: principal.region } : {}),
  };
  return (async () => {
    const revision = body.revision !== undefined ? Number(body.revision) : service.get(context, knowledgeId).revision;
    const record = service.get(context, knowledgeId, revision);
    const suite = buildAcceptanceSuite({ record, spec: body.spec as AcceptanceSpec, evidence });
    const unregister = service.registerValidator(pluginId, suite);
    try {
      // H03-01：人工入口亦必有独立主体证据——操作者发起的验收以显式 validator 主体提交。
      const operatorValidator = { actorId: `operator:${principal.actorId}`, kind: 'validator' as const };
      const out = await service.validate(context, knowledgeId, revision, suite.id, operatorValidator);
      return {
        outcome: out.state === 'ACTIVE' ? 'ACTIVATED' : 'NOT_ACTIVATED',
        knowledgeId,
        revision,
        suiteId: suite.id,
        candidateDigest: record.contentDigest,
      };
    } finally {
      unregister();
    }
  })();
}
