/** KNW-10：验证镜头读取的服务编排层。
 *
 *  把「解析查看者 → 取记录并核租户 → 内核判定 → 留据」串起来：
 *  - 查看者角色与本案授权由部署装配方注入（viewerResolver），未配置或主体未登记一律拒绝；
 *  - 记录不存在或租户/区域不符一律 KNOWLEDGE_NOT_FOUND，不暴露他租户记录是否存在，也不留据；
 *  - 允许与进入内核后的拒绝都写一条审计事件（内核证据 + 已验证主体的 actorId/kind）；
 *  - 不依赖 KnowledgeService 类：deps 是端口，由调用方用 store 的读与事件写入口装配。
 */

import type { KnowledgeRecord } from '../schema.js';
import type { KnowledgePrincipal } from '../identity-scope.js';
import { readThroughLens, type LensReadEvidence } from './lens-read.js';
import type { LensFinding } from './validation-lens.js';

/** 验证镜头读取的审计事件操作名（跟随 store.event 既有的大写命名约定）。 */
const LENS_READ_OPERATION = 'VALIDATION_LENS_READ';

/** 名册中的一名验证镜头查看者：角色与获本案授权的知识 ID 清单。 */
export interface LensViewerDirectoryEntry {
  role: string;
  caseAuthorizations: readonly string[];
}

/** 查看者名册端口：按已验证主体返回名册条目；未登记返回 undefined。 */
export type LensViewerResolver = (principal: KnowledgePrincipal) => LensViewerDirectoryEntry | undefined;

/** 读取端口与写入口：由 KnowledgeService 用 store 的读与事件写入口装配，测试可用假件替换。 */
export interface LensReadDeps {
  get: (id: string, revision?: number) => KnowledgeRecord | undefined;
  event: (id: string, revision: number, operation: string, details: unknown) => void;
  viewerResolver?: LensViewerResolver;
  now: () => string;
}

/** 一次验证镜头读取的入参：目标知识与可选修订号（缺省取最新修订）。 */
export interface LensReadInput {
  knowledgeId: string;
  revision?: number;
}

/** 一次验证镜头读取的返回：结构化发现与留痕证据，不含候选正文。 */
export interface LensReadResult {
  finding: LensFinding;
  evidence: LensReadEvidence;
}

/** 解析查看者名册：端口未配置或主体未登记一律 KNOWLEDGE_LENS_VIEWER_UNRESOLVED（不留据）。 */
function resolveViewer(deps: LensReadDeps, principal: KnowledgePrincipal): LensViewerDirectoryEntry {
  const entry = deps.viewerResolver?.(principal);
  if (!entry) throw new Error('KNOWLEDGE_LENS_VIEWER_UNRESOLVED');
  return entry;
}

/** 取记录并核对租户（规则同 visible 的租户两行）：不存在或租户/区域不符一律 KNOWLEDGE_NOT_FOUND，
 *  不区分「不存在」与「他租户」，此步不留据。 */
function requireSameTenant(principal: KnowledgePrincipal, record: KnowledgeRecord | undefined): KnowledgeRecord {
  if (!record) throw new Error('KNOWLEDGE_NOT_FOUND');
  if (record.orgId !== undefined && record.orgId !== principal.orgId) throw new Error('KNOWLEDGE_NOT_FOUND');
  if (record.region !== undefined && record.region !== principal.region) throw new Error('KNOWLEDGE_NOT_FOUND');
  return record;
}

/** 留据明细 = 内核证据 + 已验证主体的 actorId 与 kind。 */
function auditDetails(principal: KnowledgePrincipal, evidence: LensReadEvidence): Record<string, unknown> {
  return { ...evidence, actorId: principal.actorId, kind: principal.kind };
}

/** 经验证镜头读取一条候选修订：解析查看者 → 取记录并核租户 → 内核判定 → 留据。
 *
 *  返回只含结构化发现与证据；进入内核后的拒绝（含同租户的角色/本案授权/非候选拒绝）
 *  在留据后以稳定拒绝码抛出。 */
export function readCandidate(deps: LensReadDeps, principal: KnowledgePrincipal, input: LensReadInput): LensReadResult {
  const viewer = resolveViewer(deps, principal);
  const record = requireSameTenant(principal, deps.get(input.knowledgeId, input.revision));
  const outcome = readThroughLens({
    record,
    viewer: { subject: principal.orgId ?? '', role: viewer.role, caseAuthorizations: viewer.caseAuthorizations },
    at: deps.now(),
  });
  deps.event(record.knowledgeId, record.revision, LENS_READ_OPERATION, auditDetails(principal, outcome.evidence));
  if (!outcome.allowed) throw new Error(outcome.code);
  return { finding: outcome.finding, evidence: outcome.evidence };
}
