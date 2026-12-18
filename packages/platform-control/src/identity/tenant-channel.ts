/** 受信 IdP / 网关接入契约与成员撤权通道（IDN-02/03）。
 *
 *  IDN-02：真实多人、真实租户或项目试点开放前，须接入受信 IdP/网关，并关闭 DEV-D03
 *  B1–B8 的对应阻断；企业模式只接受受信断言——缺断言、错误受众、过期断言、本地身份
 *  回落都必须拒绝。IDN-03：项目成员与撤权通道来自企业项目目录，撤权立即影响后续取用，
 *  在途 Run 做完当前步骤后停止、产物封存但不放行。
 *
 *  本文件只给契约、阻断清单与判定函数；真实 SSO/目录适配器由部署提供，测试用内存替身。
 *  自带独立落库入口，不改 store.ts / projects.ts。 */
import type { PgConnection } from '../pg/pg-connection.js';
import { PlatformError } from '../registry.js';
import { applyTenantChannelSchema } from './tenant-channel-schema.js';

/** DEV-D03 §4.1 的 B1–B8 阻断项（原文名称）。八项逐项有关闭证据才允许真实员工准入。 */
export interface IdentityBlocker {
  readonly id: string;
  readonly name: string;
  readonly blocks: string;
}

export const B1_B8_BLOCKERS: readonly IdentityBlocker[] = [
  { id: 'B1', name: 'IdP 测试租户、2 名测试身份、Ed25519 签发能力与密钥托管', blocks: 'ID-01 正向的真实断言；GOV-01' },
  { id: 'B2', name: '项目成员/数据位置 API 与撤权事件通道', blocks: 'ID-01/ID-02 企业级' },
  { id: 'B3', name: '目标 Windows 执行账户与 ACL 下发权限', blocks: 'ISO-01 文件隔离' },
  { id: 'B4', name: '防火墙/出口代理策略', blocks: 'ISO-01 网络隔离' },
  { id: 'B5', name: 'Job Object 监督器部署点', blocks: 'ISO-01 进程树' },
  { id: 'B6', name: 'STS/网关短期凭据签发', blocks: 'ISO-01 凭据最小化' },
  { id: 'B7', name: '撤权时限、留存、驻留、RTO/RPO 冻结', blocks: 'ID-02 判定' },
  { id: 'B8', name: '密钥托管与轮换责任人', blocks: 'P10 轮换演练（D27）' },
];

/** 逐项关闭证据：只有 closed=true 且带非空证据才计为已关闭。 */
export interface BlockerClosure {
  readonly blockerId: string;
  readonly closed: boolean;
  readonly evidenceRef?: string;
}

/** 受信断言：只由已接入的 IdP/网关签发；主体、组织、受众、有效期不得由请求体提供。 */
export interface TrustedAssertion {
  readonly subject: string;
  readonly orgId: string;
  readonly issuer: string;
  readonly audience: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly assertionId: string;
}

/** 受信 IdP/网关端口：部署实现（远端 OIDC/JWKS）或测试替身。任何取不到答案都是失败关闭。 */
export interface TrustedIdpPort {
  /** 签发方白名单；不在白名单的签发方一律拒绝。 */
  readonly issuerAllowlist: readonly string[];
  /** 验签并解出断言；缺 token、验签失败、无法刷新密钥都抛错。 */
  verifyToken(token: string | undefined): TrustedAssertion;
  /** 刷新签发方公钥（轮换）；取不到答案时抛错而非沿用旧密钥。 */
  refreshKeys(): void;
}

/** 断言受理条件：企业模式只接受受信断言，且受众与有效期都必须匹配。 */
export interface AssertionExpectation {
  readonly audience: string;
  /** 判定时刻（epoch ms）；缺省取当前时间。 */
  readonly now?: number;
}

const LOCAL_PREFIX = /^(local|dev|test):/i;

/** IDN-02：受理受信断言。缺断言、本地身份回落、签发方不在白名单、错误受众、过期断言
 *  都拒绝；企业模式不允许静默回落到本地主体。成功返回断言，调用方据此派生 Principal。 */
export function acceptTrustedAssertion(
  port: TrustedIdpPort,
  token: string | undefined,
  expectation: AssertionExpectation,
): TrustedAssertion {
  if (typeof token !== 'string' || token.trim() === '') {
    throw new PlatformError('IDENTITY_ASSERTION_MISSING', 'enterprise mode requires a trusted assertion');
  }
  if (LOCAL_PREFIX.test(token.trim())) {
    throw new PlatformError('IDENTITY_LOCAL_FALLBACK_REJECTED', 'enterprise mode rejects local identity');
  }
  let assertion: TrustedAssertion;
  try {
    assertion = port.verifyToken(token);
  } catch (error) {
    throw new PlatformError('IDENTITY_ASSERTION_INVALID', error instanceof Error ? error.message : 'verify failed');
  }
  if (!port.issuerAllowlist.includes(assertion.issuer)) {
    throw new PlatformError('IDENTITY_ISSUER_UNTRUSTED', assertion.issuer);
  }
  if (assertion.audience !== expectation.audience) {
    throw new PlatformError('IDENTITY_AUDIENCE_MISMATCH', assertion.audience);
  }
  const now = expectation.now ?? Date.now();
  if (now >= assertion.expiresAt) throw new PlatformError('IDENTITY_ASSERTION_EXPIRED', assertion.assertionId);
  if (now < assertion.issuedAt) throw new PlatformError('IDENTITY_ASSERTION_NOT_YET_VALID', assertion.assertionId);
  return assertion;
}

/** 成员与撤权事件（来源为企业项目目录）。 */
export interface MembershipEvent {
  readonly eventId: string;
  readonly kind: 'granted' | 'revoked';
  readonly projectId: string;
  readonly subjectId: string;
  /** 生效时刻（epoch ms）；撤权在该时刻起立即影响后续取用。 */
  readonly effectiveAt: number;
  readonly source: string;
}

export type MembershipEventHandler = (event: MembershipEvent) => void;

/** 成员与撤权通道：来自企业项目目录；订阅撤权事件后，后续取用按生效时刻判定。 */
export interface MembershipChannelPort {
  /** 订阅成员与撤权事件，返回取消订阅函数。 */
  subscribe(handler: MembershipEventHandler): () => void;
  /** 已收到的全部事件（含历史来源记录），按到达顺序。 */
  events(): readonly MembershipEvent[];
}

/** 内存版成员通道替身（企业目录未接时只证明语义，不构成企业验收）。 */
export class InMemoryMembershipChannel implements MembershipChannelPort {
  private readonly listeners = new Set<MembershipEventHandler>();
  private readonly backlog: MembershipEvent[] = [];

  subscribe(handler: MembershipEventHandler): () => void {
    if (typeof handler !== 'function') throw new PlatformError('MEMBERSHIP_CHANNEL_INVALID', 'handler');
    this.listeners.add(handler);
    return () => {
      this.listeners.delete(handler);
    };
  }

  events(): readonly MembershipEvent[] {
    return this.backlog.map((event) => ({ ...event }));
  }

  /** 企业目录推送一个事件：先落历史，再广播给订阅者。 */
  publish(event: MembershipEvent): void {
    if (!event.eventId.trim() || !event.projectId.trim() || !event.subjectId.trim()) {
      throw new PlatformError('MEMBERSHIP_CHANNEL_INVALID', 'event identity');
    }
    if (event.kind !== 'granted' && event.kind !== 'revoked') {
      throw new PlatformError('MEMBERSHIP_CHANNEL_INVALID', 'kind');
    }
    const copy = { ...event };
    this.backlog.push(copy);
    for (const listener of this.listeners) listener({ ...copy });
  }
}

/** IDN-03：不抛错的成员状态判定。通道未注入视为在册（无门禁）；其余规则与 assertMembershipActive
 *  相同：生效时刻不晚于 now 的撤销事件且没有更晚的重新授予即判已撤权，只看时序。 */
export function isMembershipActive(
  channel: MembershipChannelPort | undefined,
  input: { projectId: string; subjectId: string; now: number },
): boolean {
  if (channel === undefined) return true;
  let revokedAt: number | undefined;
  let grantedAt: number | undefined;
  for (const event of channel.events()) {
    if (event.projectId !== input.projectId || event.subjectId !== input.subjectId) continue;
    if (event.effectiveAt > input.now) continue;
    if (event.kind === 'revoked') revokedAt = Math.max(revokedAt ?? -Infinity, event.effectiveAt);
    else grantedAt = Math.max(grantedAt ?? -Infinity, event.effectiveAt);
  }
  return !(revokedAt !== undefined && (grantedAt === undefined || revokedAt >= grantedAt));
}

/** IDN-03：撤权立即影响后续取用。若该主体在该项目有生效时刻不晚于 now 的撤销事件，
 *  且没有更晚的重新授予，则判定为已撤权。历史来源记录保留，判定只看时序。 */
export function assertMembershipActive(
  channel: MembershipChannelPort,
  input: { projectId: string; subjectId: string; now: number },
): void {
  if (!isMembershipActive(channel, input)) {
    throw new PlatformError('ACCESS_REVOKED', `${input.subjectId}@${input.projectId}`);
  }
}

/** IDN-03：在途 Run 发起人被撤权时的处置：做完当前原子步骤后停止，产物封存但不放行。 */
export interface InFlightRunDecision {
  readonly stopAfterCurrentStep: true;
  readonly sealArtifacts: true;
  readonly release: false;
}

/** 仅当发起人确已撤权时给出停止/封存/不放行的处置；未撤权返回 undefined，Run 照常继续。 */
export function inFlightRunPolicy(revoked: boolean): InFlightRunDecision | undefined {
  return revoked ? { stopAfterCurrentStep: true, sealArtifacts: true, release: false } : undefined;
}

/** IDN-02：真实员工准入门。B1–B8 必须逐项有关闭证据，缺一项即拒绝准入。 */
export function assertBlockersClosed(closure: readonly BlockerClosure[]): void {
  const closedIds = new Set(
    closure
      .filter((entry) => entry.closed === true && typeof entry.evidenceRef === 'string' && entry.evidenceRef.trim() !== '')
      .map((entry) => entry.blockerId),
  );
  const missing = B1_B8_BLOCKERS.filter((blocker) => !closedIds.has(blocker.id)).map((blocker) => blocker.id);
  if (missing.length > 0) {
    throw new PlatformError('IDENTITY_BLOCKERS_OPEN', missing.join(','));
  }
}

interface BlockerRow {
  blocker_id: string;
  closed: number;
  evidence_ref: string | null;
  updated_at: string;
}

interface EventRow {
  event_id: string;
  kind: 'granted' | 'revoked';
  project_id: string;
  subject_id: string;
  effective_at: string;
  source: string;
  document: string;
}

/** 身份接入的持久化入口：阻断关闭证据与成员撤权事件都落库，供准入前取证与历史回读。
 *  独立建表，不触碰控制面 store.ts。 */
export class TenantChannelStore {
  constructor(private readonly db: PgConnection, options: { migrated?: boolean } = {}) {
    // 正式环境使用迁移后的表，运行角色不需要建表权限。
    if (!options.migrated) applyTenantChannelSchema(db);
  }

  /** 登记一项阻断的关闭状态；closed=1 时必须带证据（库侧 CHECK 同样约束）。 */
  recordBlocker(blockerId: string, closed: boolean, evidenceRef: string | undefined, now: Date = new Date()): void {
    if (!B1_B8_BLOCKERS.some((blocker) => blocker.id === blockerId)) {
      throw new PlatformError('IDENTITY_BLOCKER_UNKNOWN', blockerId);
    }
    if (closed && (evidenceRef === undefined || evidenceRef.trim() === '')) {
      throw new PlatformError('IDENTITY_BLOCKER_EVIDENCE_MISSING', blockerId);
    }
    this.db
      .prepare('INSERT INTO identity_blocker_state(blocker_id, closed, evidence_ref, updated_at) VALUES (?, ?, ?, ?) '
        + 'ON CONFLICT(blocker_id) DO UPDATE SET closed = excluded.closed, evidence_ref = excluded.evidence_ref, updated_at = excluded.updated_at')
      .run(blockerId, closed ? 1 : 0, evidenceRef ?? null, now.toISOString());
  }

  /** 已登记的全部关闭状态（供 assertBlockersClosed 使用）。 */
  closures(): BlockerClosure[] {
    const rows = this.db
      .prepare('SELECT blocker_id, closed, evidence_ref, updated_at FROM identity_blocker_state ORDER BY blocker_id ASC')
      .all() as unknown as BlockerRow[];
    return rows.map((row) => ({
      blockerId: row.blocker_id,
      closed: row.closed === 1,
      ...(row.evidence_ref === null ? {} : { evidenceRef: row.evidence_ref }),
    }));
  }

  /** 追加一条成员/撤权事件并返回其序号；事件只追加，来源记录永久保留。 */
  appendEvent(event: MembershipEvent): void {
    this.db
      .prepare('INSERT INTO membership_channel_events(event_id, kind, project_id, subject_id, effective_at, source, document) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(event.eventId, event.kind, event.projectId, event.subjectId, new Date(event.effectiveAt).toISOString(), event.source, JSON.stringify(event));
  }

  /** 读回某项目某主体的全部历史事件（含已被后续事件覆盖的旧记录）。 */
  historyOf(projectId: string, subjectId: string): MembershipEvent[] {
    const rows = this.db
      .prepare('SELECT event_id, kind, project_id, subject_id, effective_at, source, document FROM membership_channel_events WHERE project_id = ? AND subject_id = ? ORDER BY sequence ASC')
      .all(projectId, subjectId) as unknown as EventRow[];
    return rows.map(toMembershipEvent);
  }

  /** 读回全部成员/撤权事件（跨项目跨主体），按写入顺序（sequence 升序）；给了 source 只读该来源，
   *  供目录同步做差异比对。 */
  history(source?: string): MembershipEvent[] {
    const rows = (source === undefined
      ? this.db.prepare('SELECT event_id, kind, project_id, subject_id, effective_at, source, document FROM membership_channel_events ORDER BY sequence ASC').all()
      : this.db.prepare('SELECT event_id, kind, project_id, subject_id, effective_at, source, document FROM membership_channel_events WHERE source = ? ORDER BY sequence ASC').all(source)) as unknown as EventRow[];
    return rows.map(toMembershipEvent);
  }
}

/** 事件行 → MembershipEvent 的共用映射（historyOf 与 history 共用）。 */
function toMembershipEvent(row: EventRow): MembershipEvent {
  return {
    eventId: row.event_id,
    kind: row.kind,
    projectId: row.project_id,
    subjectId: row.subject_id,
    effectiveAt: Date.parse(row.effective_at),
    source: row.source,
  };
}

/** 持久版成员通道（IDN-03）：事件经 TenantChannelStore 落库（SQLite/PG 同一表），append 落库
 *  成功后广播给本实例的订阅者；events() 即落库历史，重启后仍可回读。 */
export class PersistentMembershipChannel implements MembershipChannelPort {
  private readonly listeners = new Set<MembershipEventHandler>();

  constructor(private readonly store: TenantChannelStore) {}

  subscribe(handler: MembershipEventHandler): () => void {
    if (typeof handler !== 'function') throw new PlatformError('MEMBERSHIP_CHANNEL_INVALID', 'handler');
    this.listeners.add(handler);
    return () => {
      this.listeners.delete(handler);
    };
  }

  events(): readonly MembershipEvent[] {
    return this.store.history();
  }

  /** 企业目录同步追加一个事件：先落库（event_id 唯一约束挡重复），成功后通知本实例的订阅者。 */
  append(event: MembershipEvent): void {
    this.store.appendEvent(event);
    for (const listener of this.listeners) listener({ ...event });
  }
}
