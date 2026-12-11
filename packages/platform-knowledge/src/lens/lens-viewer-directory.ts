/** KNW-10：验证镜头查看者名册——部署用只读 JSON 文件声明谁可以透过验证镜头读取候选。
 *
 *  文件形状（`dsh.lens-viewers/1`）：`{ schema, generatedAt, validUntilDays, viewers }`。
 *  装配方在知识服务启动时经 `loadLensViewerDirectory` 读入并 `parseLensViewerDirectory`
 *  校验，再把 `lensViewerResolverOf(directory)` 注入 `service.setLensViewerResolver`；
 *  名册未装配时镜头读取一律 KNOWLEDGE_LENS_VIEWER_UNRESOLVED（见 lens-read-service.ts）。
 *
 *  匹配与判定语义以镜头内核为准：
 *  - 名册主体按已验证主体的 `KnowledgePrincipal.actorId` 匹配（identity-scope.ts:18），
 *    不是 orgId——租户归属另由内核比对（见下条），名册不负责租户。
 *  - `role` 必须是 validation-lens.ts:61 的镜头角色之一（knowledge-engineer / independent-validator / qc）；
 *  - `caseAuthorizations` 是该主体获本案授权的知识 ID 清单，每一项就是一条知识的 knowledgeId；
 *    内核与被读记录的 `record.knowledgeId` 精确比对，不支持通配
 *    （validation-lens.ts:108-109 `if (!viewer.caseAuthorizations.includes(record.knowledgeId))`）；
 *  - 主体归属（租户）由内核另行比对：viewer.subject 取 `principal.orgId ?? ''`
 *    （lens-read-service.ts:77），与记录归属 `ownerSubject = record.orgId ?? ''`
 *    （lens-read.ts:45）必须一致，否则 KNOWLEDGE_LENS_TENANT_MISMATCH。
 *
 *  名册带有效期：`generatedAt + validUntilDays` 天后过期；过期后任何镜头读取都显式抛
 *  KNOWLEDGE_LENS_VIEWER_DIRECTORY_EXPIRED——配置失效要显式报错，不静默拒绝。
 */
import { readFileSync } from 'node:fs';
import type { KnowledgePrincipal } from '../identity-scope.js';
import type { LensViewerResolver } from './lens-read-service.js';
import type { LensRole } from './validation-lens.js';

/** 名册文件的 schema 标识；不匹配即拒绝（防错装别的配置文件）。 */
export const LENS_VIEWER_DIRECTORY_SCHEMA = 'dsh.lens-viewers/1';

/** 名册中的一名查看者：主体标识、镜头角色与获本案授权的知识 ID 清单（逐项为 knowledgeId，精确比对）。 */
export interface LensViewerEntry {
  subject: string;
  role: LensRole;
  caseAuthorizations: readonly string[];
}

/** 查看者名册：schema、生成时间、自生成起的有效天数与查看者清单。 */
export interface LensViewerDirectory {
  schema: string;
  generatedAt: string;
  validUntilDays: number;
  viewers: readonly LensViewerEntry[];
}

/** 允许进入验证镜头的角色清单（与 validation-lens.ts:61 的 LENS_ROLES 保持一致）。 */
const LENS_VIEWER_ROLES: readonly LensRole[] = ['knowledge-engineer', 'independent-validator', 'qc'];

/** 名册解析与校验：形状不符/字段非法/主体重复一律 KNOWLEDGE_LENS_VIEWER_DIRECTORY_INVALID 带字段路径。
 *  @param raw 名册文件 JSON 解析后的值。
 *  @returns 校验通过的只读名册（数组复制，切断与输入的引用）。 */
export function parseLensViewerDirectory(raw: unknown): LensViewerDirectory {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('KNOWLEDGE_LENS_VIEWER_DIRECTORY_INVALID: 根必须是对象');
  }
  const record = raw as Record<string, unknown>;
  if (record.schema !== LENS_VIEWER_DIRECTORY_SCHEMA) {
    throw new Error(`KNOWLEDGE_LENS_VIEWER_DIRECTORY_INVALID: schema 必须是 ${LENS_VIEWER_DIRECTORY_SCHEMA}`);
  }
  if (typeof record.generatedAt !== 'string' || !Number.isFinite(Date.parse(record.generatedAt))) {
    throw new Error('KNOWLEDGE_LENS_VIEWER_DIRECTORY_INVALID: generatedAt 必须是可解析的时间字符串');
  }
  if (typeof record.validUntilDays !== 'number' || !Number.isSafeInteger(record.validUntilDays) || record.validUntilDays < 1) {
    throw new Error('KNOWLEDGE_LENS_VIEWER_DIRECTORY_INVALID: validUntilDays 必须是正整数');
  }
  if (!Array.isArray(record.viewers) || record.viewers.length === 0) {
    throw new Error('KNOWLEDGE_LENS_VIEWER_DIRECTORY_INVALID: viewers 必须是非空数组');
  }
  const seen = new Set<string>();
  const viewers = record.viewers.map((entry: unknown, index: number): LensViewerEntry => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new Error(`KNOWLEDGE_LENS_VIEWER_DIRECTORY_INVALID: viewers[${index}] 必须是对象`);
    }
    const viewer = entry as Record<string, unknown>;
    if (typeof viewer.subject !== 'string' || !viewer.subject) {
      throw new Error(`KNOWLEDGE_LENS_VIEWER_DIRECTORY_INVALID: viewers[${index}].subject 必须是非空字符串`);
    }
    if (seen.has(viewer.subject)) {
      throw new Error(`KNOWLEDGE_LENS_VIEWER_DIRECTORY_INVALID: viewers[${index}].subject 重复（${viewer.subject}）`);
    }
    seen.add(viewer.subject);
    if (!LENS_VIEWER_ROLES.some((role) => role === viewer.role)) {
      throw new Error(`KNOWLEDGE_LENS_VIEWER_DIRECTORY_INVALID: viewers[${index}].role 必须是 ${LENS_VIEWER_ROLES.join('/')} 之一`);
    }
    if (!Array.isArray(viewer.caseAuthorizations) || viewer.caseAuthorizations.length === 0
      || !viewer.caseAuthorizations.every((id) => typeof id === 'string' && id !== '')) {
      throw new Error(`KNOWLEDGE_LENS_VIEWER_DIRECTORY_INVALID: viewers[${index}].caseAuthorizations 必须是非空字符串数组`);
    }
    return { subject: viewer.subject, role: viewer.role as LensRole, caseAuthorizations: [...viewer.caseAuthorizations] };
  });
  return { schema: record.schema, generatedAt: record.generatedAt, validUntilDays: record.validUntilDays, viewers };
}

/** 名册有效期判定：generatedAt 加 validUntilDays 天早于 now 即过期。
 *  @param directory 已通过校验的名册。
 *  @param now 当前时刻毫秒数（缺省取系统时钟）。
 *  @returns 已过期时为 true。 */
export function lensViewerDirectoryIsExpired(directory: LensViewerDirectory, now: number = Date.now()): boolean {
  return Date.parse(directory.generatedAt) + directory.validUntilDays * 86_400_000 < now;
}

/** 构造查看者解析器：按 `principal.actorId` 查名册，查到返回 `{ role, caseAuthorizations }`，查不到返回 undefined。
 *  时钟在每次查找时求值：名册过期后任何读取都显式抛 KNOWLEDGE_LENS_VIEWER_DIRECTORY_EXPIRED，
 *  不静默拒绝、也不在长期运行的服务里把过期判定冻结在注入时刻。
 *  @param directory 已通过校验的名册。
 *  @param now 时钟（缺省系统时钟；测试注入固定时钟）。 */
export function lensViewerResolverOf(directory: LensViewerDirectory, now: () => number = Date.now): LensViewerResolver {
  const bySubject = new Map(directory.viewers.map((viewer) => [viewer.subject, {
    role: viewer.role,
    caseAuthorizations: viewer.caseAuthorizations,
  }]));
  return (principal: KnowledgePrincipal) => {
    if (lensViewerDirectoryIsExpired(directory, now())) throw new Error('KNOWLEDGE_LENS_VIEWER_DIRECTORY_EXPIRED');
    return bySubject.get(principal.actorId);
  };
}

/** 读名册文件并解析校验：文件不可读或 JSON 不可解析直接抛（启动失败关闭，不吞错）。
 *  @param path 名册 JSON 文件路径。
 *  @returns 校验通过的名册。 */
export function loadLensViewerDirectory(path: string): LensViewerDirectory {
  return parseLensViewerDirectory(JSON.parse(readFileSync(path, 'utf8')));
}
