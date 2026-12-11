/** 决定包的路由内核：按「岗位现任 ∩ 项目目录成员」求解当前层级的合格处理人，沿岗位→项目负责人→平台负责人逐级升级，
 *  按时间推进（已过有效期即过期、层级等待超时即升级）并支持人工分派；纯函数不改入参；本文件不碰包内容校验。 */
import { DecisionPackageError, toEpochMs, type DecisionPackage } from './decision-package.js';

/** 等待策略：各层级等待超时秒数（层级越界取数组最后一项）与到期处置（hold 扣住不发、reject 视为否决）；
 *  超时表须至少一级且每级为有限正数秒，构建时校验，空数组不接受。 */
export interface WaitPolicy {
  levelTimeoutSeconds: readonly number[];
  onExpiry: 'hold' | 'reject';
}

/** 岗位现任目录条目：postId 岗位、holders 现任、transitional 是否过渡映射、expiresAt 过渡映射到期时间。 */
export interface PostHolderDirectory {
  postId: string;
  holders: string[];
  transitional: boolean;
  expiresAt?: string;
}

/** 升级链条：第 0 级是包声明的岗位，第 1 级项目负责人，第 2 级平台负责人。 */
export const ESCALATION_POSTS: readonly string[] = ['post', 'project-owner', 'platform-owner'];

/** 路由求解结果：ok 为当前层级有合格处理人；否则返回人工分派标记（过渡映射到期，带 reason）或无合格对象（带 level）。 */
export type RouteResolution =
  | { ok: true; level: number; postId: string; assignees: string[] }
  | { ok: false; code: 'NO_QUALIFIED_ROUTE'; level: number }
  | { ok: false; code: 'ROUTE_MANUAL_DISPATCH'; reason: string };

/** 路由求解、逐级升级与按时间推进共用的环境入参：岗位现任目录、项目目录成员与当前时间。 */
export interface RoutingInput {
  directory: readonly PostHolderDirectory[];
  projectMembers: readonly string[];
  now: string;
}

/** 人工分派入参：分派操作者、操作时间与被指派的处理人。 */
export interface ReassignManualInput { actor: string; at: string; assignee: string }

/** 求解指定层级的路由：level 0 用包声明的岗位，1/2 用升级链条（与声明岗位同名与否无关）；过渡映射已到期改判人工分派；
 *  合格对象为现任 ∩ 项目成员。 */
const resolveAtLevel = (level: number, declaredPostId: string, input: RoutingInput): RouteResolution => {
  const postId: string | undefined = level === 0 ? declaredPostId : ESCALATION_POSTS[level];
  if (postId === undefined) return { ok: false, code: 'NO_QUALIFIED_ROUTE', level };
  const entry = input.directory.find((candidate) => candidate.postId === postId);
  if (entry !== undefined && entry.transitional && entry.expiresAt !== undefined
    && toEpochMs(entry.expiresAt) <= toEpochMs(input.now)) {
    return { ok: false, code: 'ROUTE_MANUAL_DISPATCH', reason: 'TRANSITIONAL_MAPPING_EXPIRED' };
  }
  const members = new Set(input.projectMembers);
  const assignees = (entry?.holders ?? []).filter((holder) => members.has(holder));
  if (assignees.length === 0) return { ok: false, code: 'NO_QUALIFIED_ROUTE', level };
  return { ok: true, level, postId, assignees };
};

/** 求解决定包当前层级的路由对象；无合格对象返回 NO_QUALIFIED_ROUTE（带层级），过渡映射到期返回 ROUTE_MANUAL_DISPATCH。 */
export function resolveRoute(pkg: DecisionPackage, input: RoutingInput): RouteResolution {
  return resolveAtLevel(pkg.routing.level, pkg.routing.postId, input);
}

/** 把包置为 EXPIRED 并清空处理人：有效期已过与无处可升两条路共用的终态，不抛错。 */
const expirePackage = (pkg: DecisionPackage): DecisionPackage =>
  ({ ...pkg, status: 'EXPIRED', routing: { ...pkg.routing, assignees: [] } });

/** 包是否已到有效期：now 达到 validUntil 即到期，口径与 advancePackage 的到期判断一致。 */
const reachedValidUntil = (pkg: DecisionPackage, now: string): boolean =>
  toEpochMs(now) >= toEpochMs(pkg.validUntil);

/** 逐级升级：从下一级起向上逐级求解，跳过没有合格对象的层级，落在第一个有合格对象的层级（层级严格加一以上、
 *  escalatedAt 追加 now、状态置 ESCALATED、处理人换成该层级对象）；层级只按升级链递进，与声明岗位是否同名无关；
 *  途中遇过渡映射到期即停（不逐级再找）置 EXPIRED；直到最高级仍无合格对象时置 EXPIRED，均不抛错。 */
export function escalatePackage(pkg: DecisionPackage, input: RoutingInput): DecisionPackage {
  for (let level = pkg.routing.level + 1; level < ESCALATION_POSTS.length; level += 1) {
    const resolution = resolveAtLevel(level, pkg.routing.postId, input);
    if (resolution.ok) {
      return {
        ...pkg,
        status: 'ESCALATED',
        routing: {
          ...pkg.routing,
          level,
          assignees: [...resolution.assignees],
          escalatedAt: [...pkg.routing.escalatedAt, input.now],
        },
      };
    }
    if (resolution.code === 'ROUTE_MANUAL_DISPATCH') return expirePackage(pkg);
  }
  return resolveAtLevel(pkg.routing.level, pkg.routing.postId, input).ok ? { ...pkg } : expirePackage(pkg);
}

/** 按时间推进：终态原样返回内容相等的新对象；已到 validUntil 置 EXPIRED 并清空处理人；当前层级等待超时
 *  （escalatedAt[level]（第 0 级即 createdAt）+ levelTimeoutSeconds[level]（越界取最后一项）不晚于 now）则升级；否则原样返回。 */
export function advancePackage(pkg: DecisionPackage, input: RoutingInput): DecisionPackage {
  if (pkg.status === 'DECIDED' || pkg.status === 'EXPIRED' || pkg.status === 'WITHDRAWN') return { ...pkg };
  if (reachedValidUntil(pkg, input.now)) return expirePackage(pkg);
  const timeouts = pkg.waitPolicy.levelTimeoutSeconds;
  const timeoutSeconds: number | undefined = timeouts[pkg.routing.level] ?? timeouts[timeouts.length - 1];
  const waitStartedAt: string = pkg.routing.escalatedAt[pkg.routing.level] ?? pkg.createdAt;
  if (timeoutSeconds !== undefined && toEpochMs(input.now) >= toEpochMs(waitStartedAt) + timeoutSeconds * 1000) {
    return escalatePackage(pkg, input);
  }
  return { ...pkg };
}

/** 人工分派：已到期（状态 EXPIRED 或操作时刻 at 已达 validUntil）抛 DECISION_PACKAGE_EXPIRED；仅 PENDING/ESCALATED 可分派
 *  （否则抛 DECISION_PACKAGE_CLOSED）；成功后处理人置为指定一人、状态回到 PENDING、记录 manualDispatch，
 *  并把该级等待计时从分派时刻重新起算（改写 escalatedAt[当前层级]）；返回新包。 */
export function reassignManual(pkg: DecisionPackage, input: ReassignManualInput): DecisionPackage {
  if (pkg.status === 'EXPIRED' || reachedValidUntil(pkg, input.at)) {
    throw new DecisionPackageError('DECISION_PACKAGE_EXPIRED', '已到期的决定包不能再人工分派');
  }
  if (pkg.status !== 'PENDING' && pkg.status !== 'ESCALATED') {
    throw new DecisionPackageError('DECISION_PACKAGE_CLOSED', '决定包已关闭，不能人工分派');
  }
  const level = pkg.routing.level;
  const escalatedAt = [...pkg.routing.escalatedAt];
  escalatedAt[level] = input.at;
  return {
    ...pkg,
    status: 'PENDING',
    routing: {
      ...pkg.routing,
      assignees: [input.assignee],
      escalatedAt,
      manualDispatch: { actor: input.actor, at: input.at, reason: 'MANUAL_DISPATCH' },
    },
  };
}
