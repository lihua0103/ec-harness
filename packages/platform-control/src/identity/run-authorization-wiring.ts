/** DEC1C3RB3C：Run 授权签名的受控装配（组合根初始化一次）。
 *  - 限真 PgPlatformStore：由构造绑定窗口取同连接；非真 PG / 普通对象不装配，旧路径零变化。
 *  - 只由 service 内部受控无参方法转交 store 与 policy（不公开 policy、不接受请求注入）。
 *  - trusted 只首绑一次：bindPgRunAuthorizationWriter 幂等返回首绑写入器，重复配置不替换、后传忽略。
 *  - 租户每次按已鉴权主体 principal.orgId（service:8258 规则，不回退 default、不以部署单值串租户）；
 *    缺租户/缺项目/无权/无卡/未核签一律只拒学习（NO_QUALIFICATION，run 保留）；真实异常上抛回滚不吞。
 *  - 项目取同连接 run.workId→真实 works.body.projectId（不靠冻结）；Run 上冻结项目仅作比对。
 *  - 岗位版本只取平台知识公开 role-cards 目录逐卡 production 核验通过者；未核签/pending 绝不取版本。 */
import { AuthorizationError, type PlatformPolicy } from '../policy.js';
import type { RunRecord } from '../store.js';
import type { PgConnection } from '../pg/pg-connection.js';
import type { AuthorizationPrincipal, RunAuthorizerDeps } from './run-authorization.js';
import {
  bindPgRunAuthorizationWriter,
  type PgRunAuthorizationIssueTrusted,
} from './run-authorization-store.js';
import { pgRunAuthorizationInsertBinding } from '../pg/pg-platform-store.js';
import {
  ROLE_CARDS_V2,
  assertRoleCardsUsable,
  type ClinicalRoleCardV2,
} from '@ec-clinical/platform-knowledge/role-cards';

const nonBlank = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;

/** 逐卡 production 核验：通过才取版本；未核签/pending 卡一律无版本（绝不冒签）；其他异常不吞。 */
const verifiedRoleVersions = (cards: readonly ClinicalRoleCardV2[]): Map<string, string> => {
  const versions = new Map<string, string>();
  for (const card of cards) {
    try {
      assertRoleCardsUsable([card], 'production');
    } catch (error) {
      // 仅未核签（ROLE_CARD_UNVERIFIED）不取版本；其他真实异常原样上抛。
      if (error instanceof Error && error.message.startsWith('ROLE_CARD_UNVERIFIED')) continue;
      throw error;
    }
    const raw: unknown = card.version;
    const version = typeof raw === 'string' ? nonBlank(raw)
      : typeof raw === 'number' && Number.isFinite(raw) ? String(raw)
        : undefined;
    if (version === undefined) continue;
    versions.set(card.id, version);
  }
  return versions;
};

/** 按同连接读真实 work 项目（works.body.projectId），不靠 Run 冻结；冻结值仅比对，不符即拒学习。 */
const projectIdResolver = (connection: PgConnection): ((run: RunRecord) => string) => (run: RunRecord): string => {
  const workId = nonBlank((run as { workId?: unknown }).workId);
  if (workId === undefined) return '';
  const row = connection.prepare('SELECT body FROM works WHERE work_id=? LIMIT 1').get(workId) as
    | { body?: unknown }
    | undefined;
  if (row === undefined || typeof row.body !== 'string') return '';
  let work: unknown;
  try {
    work = JSON.parse(row.body);
  } catch {
    throw new Error('run authorization project resolution failed: works body is not valid JSON');
  }
  const projectId = nonBlank((work as { projectId?: unknown } | null)?.projectId);
  if (projectId === undefined) return '';
  const frozen = (run as { knowledge?: { projectId?: unknown } }).knowledge;
  if (frozen !== undefined && frozen !== null && typeof frozen === 'object') {
    const frozenProjectId = (frozen as { projectId?: unknown }).projectId;
    if (frozenProjectId !== undefined && frozenProjectId !== null) {
      if (typeof frozenProjectId !== 'string' || frozenProjectId !== projectId) return '';
    }
  }
  return projectId;
};

/** 构造受信绑定（纯函数，不写任何表）；非真 Pg / 普通对象返回 undefined（不装配）。 */
export function buildRunAuthorizationTrusted(
  store: unknown,
  policy: PlatformPolicy,
  cards: readonly ClinicalRoleCardV2[] = ROLE_CARDS_V2,
): PgRunAuthorizationIssueTrusted | undefined {
  if (store === null || typeof store !== 'object') return undefined;
  const binding = pgRunAuthorizationInsertBinding(store);
  if (binding === undefined) return undefined;
  const versions = verifiedRoleVersions(cards);
  const deps: RunAuthorizerDeps = {
    now: () => new Date().toISOString(),
    grantOf: (principal, projectId) => {
      // 真实 policy.clinicalGrant 保留 this；明确无权（目录拒绝）→ undefined 走 grant-missing 只拒学习。
      try {
        return policy.clinicalGrant?.(principal, projectId);
      } catch (error) {
        if (error instanceof AuthorizationError) return undefined;
        throw error;
      }
    },
    roleVersionOf: (role: string) => versions.get(role),
  };
  return {
    tenantIdOf: (principal: AuthorizationPrincipal) =>
      typeof principal.orgId === 'string' ? principal.orgId : '',
    deps,
    projectIdOf: projectIdResolver(binding.connection),
  };
}

/** 受控装配入口：组合根在服务配置早期调用一次；非真 PG 不装配（旧路径）；首绑幂等、重复不替换。 */
export function configureRunAuthorization(store: unknown, policy: PlatformPolicy): void {
  const trusted = buildRunAuthorizationTrusted(store, policy);
  if (trusted === undefined) return;
  bindPgRunAuthorizationWriter(store, trusted);
}
