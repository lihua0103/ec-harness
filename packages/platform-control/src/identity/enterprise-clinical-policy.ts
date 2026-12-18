/** 企业平台角色决定动作上限。个人岗位只能取自受控项目目录的最新完整快照。
 *  目录增量事件仍保存审计历史，但过期、遗漏及撤权的成员不能凭旧事件取得访问权。 */
import { loadRoleDictionary } from '@ec-clinical/platform-knowledge/role-cards';
import { isPlatformRole } from '../dev-accounts.js';
import {
  AuthorizationError, LocalOperatorPolicy, type ClinicalGrant, type PlatformAction, type PlatformPolicy,
  type Principal, type ResourceScope,
} from '../policy.js';
import { createDirectorySyncGuard, parseDirectorySnapshot, type DirectorySnapshot } from './directory-membership.js';
import type { MembershipEvent } from './tenant-channel.js';

const clinicalRoles = new Set(loadRoleDictionary().roles
  .filter(role => role.id.startsWith('clinical.') && role.phase !== 'excluded').map(role => role.id));
const subjectPattern = /^user:[A-Za-z0-9][A-Za-z0-9._:@/-]{0,159}$/;
const key = (projectId: string, subjectId: string) => JSON.stringify([projectId, subjectId]);
const named = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value === value.trim() && !value.includes('\0');
const deny = (): never => { throw new AuthorizationError('PLATFORM_AUTHORIZATION_DENIED'); };
const instant = (text: string): number => {
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(text)) return deny();
  const date = Date.parse(text);
  if (!Number.isFinite(date) || new Date(date).toISOString().slice(0, 19) !== text.slice(0, 19)) return deny();
  return date;
};

export interface EnterpriseClinicalPolicyOptions {
  orgId: string;
  region: string;
  intervalMs?: number;
  now?: () => number;
  allowedApps?: string[];
  /** 仅供部署登记的进程内对象。外部登录不可能构造同一对象。 */
  registration?: Principal;
}

export class EnterpriseClinicalPolicy implements PlatformPolicy {
  private readonly base: LocalOperatorPolicy;
  private readonly orgId: string;
  private readonly region: string;
  private readonly registration?: Principal;
  private readonly guard: ReturnType<typeof createDirectorySyncGuard>;
  private readonly now: () => number;
  private grants = new Map<string, ClinicalGrant>();
  private revoked = new Map<string, number>();

  constructor(options: EnterpriseClinicalPolicyOptions) {
    const interval = options.intervalMs ?? 5000;
    if (!named(options.orgId) || !named(options.region)
      || !Number.isSafeInteger(interval) || interval < 1000 || interval > 600000) deny();
    this.orgId = options.orgId;
    this.region = options.region;
    this.registration = options.registration;
    this.now = options.now ?? Date.now;
    this.base = new LocalOperatorPolicy({ allowedApps: options.allowedApps });
    this.guard = createDirectorySyncGuard(interval, this.now);
  }

  invalidate(): void { this.guard.invalidate(); }

  /** 先关闭上次授权，完成全部校验以及部署侧事务后再切换，重复采集不能延长有效期。 */
  sync(raw: unknown, apply?: (snapshot: DirectorySnapshot) => void): void {
    this.invalidate();
    const parsed = parseDirectorySnapshot(JSON.stringify(raw));
    if (!parsed.ok) return deny();
    const snapshot = parsed.value;
    if (snapshot.orgId !== this.orgId || snapshot.region !== this.region) deny();
    const capturedAt = instant(snapshot.capturedAt);
    const next = new Map<string, ClinicalGrant>();
    const revoked = new Map(this.revoked);
    for (const { projectId, members } of snapshot.projects) {
      if (!named(projectId)) deny();
      for (const { subjectId, state, effectiveAt, expiresAt, clinicalRoles: roles } of members) {
        const id = key(projectId, subjectId);
        const since = instant(effectiveAt);
        if (!subjectPattern.test(subjectId) || since > capturedAt) deny();
        if (state === 'revoked') {
          revoked.set(id, Math.max(revoked.get(id) ?? -Infinity, since));
          continue;
        }
        if (!expiresAt || !roles?.length || instant(expiresAt) <= since
          || since <= (revoked.get(id) ?? -Infinity) || roles.some(role => !clinicalRoles.has(role))
          || new Set(roles).size !== roles.length) return deny();
        next.set(id, Object.freeze({
          subjectId, projectId, orgId: this.orgId, region: this.region,
          clinicalRoles: Object.freeze([...roles]), source: snapshot.source,
          capturedAt: snapshot.capturedAt, expiresAt,
        }));
      }
    }
    this.guard.sync(snapshot, () => { apply?.(snapshot); });
    this.grants = next;
    this.revoked = revoked;
  }

  private operator(principal: Principal): void {
    if (principal.kind !== 'operator' || !isPlatformRole(principal.role)
      || !subjectPattern.test(principal.actorId) || principal.orgId !== this.orgId
      || principal.region !== this.region) deny();
  }

  clinicalGrant(principal: Principal, projectId: string): ClinicalGrant {
    this.operator(principal);
    return this.clinicalMember(principal.actorId, projectId);
  }

  clinicalMember(subjectId: string, projectId: string): ClinicalGrant {
    const grant = this.grants.get(key(projectId, subjectId));
    if (!this.guard.current() || !grant || Date.parse(grant.expiresAt) <= this.now()) {
      throw new AuthorizationError('PLATFORM_PROJECT_ACCESS_DENIED');
    }
    return grant;
  }

  visibleProjects(principal: Principal): string[] | null {
    if (principal.kind === 'service') return null;
    this.operator(principal);
    if (!this.guard.current()) return [];
    const now = this.now();
    return [...this.grants.values()]
      .filter(g => g.subjectId === principal.actorId && Date.parse(g.expiresAt) > now)
      .map(g => g.projectId);
  }

  authorize(principal: Principal, action: PlatformAction, resource?: ResourceScope): void {
    if (principal.kind === 'service' || (principal === this.registration
      && (action === 'app.register' || action === 'model.register'))) {
      return this.base.authorize(principal, action, resource);
    }
    this.operator(principal);
    // 读取权限含应用和机构检查。只有企业专用审批门能在此基础上批准或拒绝。
    if (action === 'run.review') {
      this.base.authorize(principal, 'run.read', resource);
      if ((principal.role !== 'qc' && principal.role !== 'reviewer') || !resource?.projectId
        || !this.clinicalGrant(principal, resource.projectId).clinicalRoles.includes('clinical.qc')) deny();
      return;
    }
    this.base.authorize(principal, action, resource);
    if (action === 'run.review.request' && !resource?.projectId) deny();
    if (resource?.projectId !== undefined) this.clinicalGrant(principal, resource.projectId);
  }

  /** 调度、封包等只接收成员事件的旧入口同样看当前目录。仅投影，不篡改持久事件。 */
  membershipView(history: readonly MembershipEvent[]): readonly MembershipEvent[] {
    if (!this.guard.current()) return deny();
    const now = this.now();
    return history.map(event => {
      if (event.kind !== 'granted') return event;
      const grant = this.grants.get(key(event.projectId, event.subjectId));
      return grant && Date.parse(grant.expiresAt) > now ? event : { ...event, kind: 'revoked' as const };
    });
  }
}
