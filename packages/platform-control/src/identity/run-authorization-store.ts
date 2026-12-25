/** DEC1C3RB2AR：Run 执行授权原件（el-09 run_authorizations）与撤回追加账（run_authorization_revocations）
 *  的 PG 存储层（按总监 CR01-03 原人返工）。口径（产品/架构/QA 已定）：
 *  - 签发唯一路径是组合入口 runInsertAndAuthorize：内部先以真实构造绑定（pg-platform-store 私有
 *    WeakMap 派生的只读窗口）直调原型原始 runInsert 真实 INSERT，插前缺席 + 插后恰一行可见才可
 *    签发原件 + 审计（同一构造绑定事务内闭环）；旧 run（含历史未授权 run）在插前即拒，真实 INSERT
 *    主键冲突兜底。RB2AR2X 信任边界：RA1 受信读者与项目解析由组合根在可信初始化时一次性绑定
 *    （bindPgRunAuthorizationWriter），不可换、不可每请求传 deps/authorize/snapshot/issue；组合
 *    事务内部从真实插入 run + 已鉴权主体直调 createRunAuthorizer 签发，请求侧无回调无快照入口；
 *    仅明确 NO_QUALIFICATION 保留新建 run（零授权零签发审计），受信读者异常、契约错、伪造等
 *    真实异常一律显式上抛由事务整体回滚；独立签发原子函数不导出（CR02 补签洞保持关闭）。
 *  - 不借终稿写端（CR03）：连接经 pgRunAuthorizationInsertBinding（构造绑定 WeakMap 派生）获取，
 *    与 pgFinalReceiptIssueWriter 无关；非真实构造器绑定的对象一律拒绝。
 *  - 不收快照：只按 el-09 封闭列存九字段 + 受信签发元数据 + 可信域/审计元数据，不存 run 正文。
 *  - 撤回是独立操作：撤回追加行 + 审计在同一个事务内提交；一 run 至多一条（先查后插显式拒绝，
 *    DB 唯一约束兜底），追加行落库后整行冻结（DB 守卫触发器）。
 *  - 重验必传真实 Run：调用方必须传服务端读出的 RunRecord，本层按 runId 交叉核对；只认库内冻结
 *    原件（不读 run 正文里可被覆盖的授权信息），role_version 非空（verified 版本必非空）。
 *  - 无资格（NO_QUALIFICATION）仅拒学习消费，不阻旧业务（阻断与否由消费侧裁决，本层绝不连坐、
 *    不产生副作用）；非资格实错（契约破坏/受信读者异常/存储冲突）显式抛出并回滚。
 *  - 不授予权限、不改 RLS、不触碰现有表契约；固定文案不泄露目录细节；一律不吞错。 */
import { randomUUID } from 'node:crypto';
import type { PgConnection } from '../pg/pg-connection.js';
import { appendControlAuditInTransaction } from '../pg/control-audit.js';
import { pgRunAuthorizationInsertBinding } from '../pg/pg-platform-store.js';
import { canonical } from '../canonical.js';
import { currentCorrelation } from '../observability.js';
import {
  RunAuthorizationError,
  createRunAuthorizer,
  type AuthorizationPrincipal,
  type FrozenRoleSelection,
  type RunAuthorizationDenial,
  type RunAuthorizationSnapshot,
  type RunAuthorizerDeps,
} from './run-authorization.js';
import type { RunRecord } from '../store.js';

const nonBlank = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;

/** 受信时钟读取：读者抛错/返回不可解析时刻一律 UNAVAILABLE，细节不外泄（仿 RA1 trustedNowMs）。 */
const trustedIsoNow = (deps: RunAuthorizerDeps): string => {
  let iso: unknown;
  try {
    iso = deps.now();
  } catch {
    throw new RunAuthorizationError('UNAVAILABLE', undefined, 'trusted authorization reader failed');
  }
  if (typeof iso !== 'string' || Number.isNaN(Date.parse(iso))) {
    throw new RunAuthorizationError('UNAVAILABLE', undefined, 'trusted clock returned an invalid timestamp');
  }
  return iso;
};

const deny: (denial: RunAuthorizationDenial) => never = (denial) => {
  throw new RunAuthorizationError('NO_QUALIFICATION', denial, `run authorization denied: ${denial}`);
};

/** el-09 封闭列清单（照 run_authorizations 表定义原序；不收快照、不多列不少列）。 */
const RUN_AUTHORIZATION_INSERT_COLUMNS = [
  'run_id', 'actor_id', 'project_id', 'org_id', 'region_id', 'kind', 'role', 'role_version',
  'evidence_ref', 'issued_at', 'source', 'valid_until', 'tenant_id', 'recorded_at', 'recorded_by',
] as const;

/** 库行形状（pg 驱动按列名回读 snake_case）。 */
interface RunAuthorizationDbRow {
  run_id: string;
  actor_id: string;
  project_id: string;
  org_id: string;
  region_id: string;
  kind: string;
  role: string;
  role_version: string;
  evidence_ref: string;
  issued_at: string;
  source: string;
  valid_until: string;
  tenant_id: string;
  recorded_at: string;
  recorded_by: string;
}

/** 库行 → RA1 冻结快照：org/region 的 default 归一回 undefined（与签发时的缺席语义一致）。 */
const decodeRow = (row: RunAuthorizationDbRow): RunAuthorizationSnapshot => Object.freeze({
  runId: row.run_id,
  actorId: row.actor_id,
  projectId: row.project_id,
  kind: 'operator' as const,
  role: row.role,
  roleVersion: row.role_version,
  ...(row.org_id !== 'default' ? { orgId: row.org_id } : {}),
  ...(row.region_id !== 'default' ? { region: row.region_id } : {}),
  evidenceRef: row.evidence_ref,
  issuedAt: row.issued_at,
  source: row.source,
  validUntil: row.valid_until,
});

/** 库行参数序（与 RUN_AUTHORIZATION_INSERT_COLUMNS 一一对应）。recorded_at 取快照受信签发时刻。 */
const encodeRow = (snapshot: RunAuthorizationSnapshot, tenantId: string): ReadonlyArray<string> => [
  snapshot.runId,
  snapshot.actorId,
  snapshot.projectId,
  snapshot.orgId ?? 'default',
  snapshot.region ?? 'default',
  snapshot.kind,
  snapshot.role,
  snapshot.roleVersion,
  snapshot.evidenceRef,
  snapshot.issuedAt,
  snapshot.source,
  snapshot.validUntil,
  tenantId,
  snapshot.issuedAt,
  snapshot.actorId,
];

const loadOriginal = (conn: PgConnection, runId: string): RunAuthorizationDbRow | undefined =>
  conn.prepare('SELECT * FROM run_authorizations WHERE run_id=?').get(runId) as RunAuthorizationDbRow | undefined;

const hasRevocation = (conn: PgConnection, scope: RunAuthorizationDbRow): boolean =>
  conn.prepare(
    'SELECT 1 AS one FROM run_authorization_revocations WHERE tenant_id=? AND project_id=? AND org_id=? AND region_id=? AND run_id=?',
  ).get(scope.tenant_id, scope.project_id, scope.org_id, scope.region_id, scope.run_id) !== undefined;

/** 审计追加：只负责在当前事务内追加（调用方持事务；本函数不开事务、不吞错）。 */
const appendAudit = (
  conn: PgConnection,
  entry: { readonly actor: string; readonly action: string; readonly target: string; readonly details: Record<string, unknown>; readonly createdAt: string },
): void => {
  const correlation = currentCorrelation();
  appendControlAuditInTransaction(conn, () => ({
    actor: entry.actor,
    action: entry.action,
    target: entry.target,
    details: canonical(entry.details),
    createdAt: entry.createdAt,
    correlationId: correlation?.correlationId ?? null,
  }));
};

/** DEC1C3RB2AR2X 可信初始化绑定物（组合根一次性绑定，不可换）：RA1 受信读者 + 可信域 + 服务端
 *  项目解析。请求体没有对应入口，每请求只允许传真实 Run 与已鉴权主体。 */
export interface PgRunAuthorizationIssueTrusted {
  /** 可信域（租户）范围；固定契约（测试/单租户），非空必填；与 tenantIdOf 至少给其一。 */
  readonly tenantId?: string;
  /** RB3C 生产：每次按已鉴权主体（principal.orgId）解析租户，不回退 default、不以部署单值串租户；
   *  给定时优先于固定 tenantId。 */
  readonly tenantIdOf?: (principal: AuthorizationPrincipal) => string;
  /** RA1 受信读者集合（受信时钟/目录岗位授权/受信岗位版本）。 */
  readonly deps: RunAuthorizerDeps;
  /** 服务端项目解析（Work/知识绑定归属确证），从真实 Run 读出，不取自请求体。 */
  readonly projectIdOf: (run: RunRecord) => string;
}

const pgRunAuthorizationIssueTrusted = new WeakMap<object, PgRunAuthorizationIssueTrusted>();

/** RB3B：仅真 PG 且可信读者已装配才走组合事务；否则调用方原样旧路径（未装配零行为变化）。 */
export function pgRunAuthorizationReadyForIssue(store: unknown): boolean {
  if (store === null || typeof store !== 'object') return false;
  return pgRunAuthorizationIssueTrusted.has(store);
}

/** 签发结论（RB3B）：issued=已签发冻结原件；denied=仅无资格——新建 run 已在本事务内保留，
 *  结论由调用方在外层冻结事务内分流（如记拒学审计），绝不在事务内抛、不回滚已建 run。 */
export interface RunInsertAuthorizationOutcome {
  readonly kind: 'issued' | 'denied';
  readonly snapshot?: RunAuthorizationSnapshot;
  readonly denial?: RunAuthorizationError;
}

/** RB3B 签发选项（仅服务端已核事实；请求体没有对应入口）。 */
export interface RunInsertAuthorizationOptions {
  /** 服务端已核编排步骤岗位或可信复核岗位；缺省走唯一选岗路径。 */
  readonly formationRoleId?: string;
}

/** RB3C：每次签发解析租户——生产按已鉴权主体走 tenantIdOf（不回退 default；缺按 blank-input 只拒学习，
 *  run 保留）；固定契约走 tenantId。reader 异常原样上抛回滚。 */
const resolveTrustedTenantId = (trusted: PgRunAuthorizationIssueTrusted, principal: AuthorizationPrincipal): string => {
  if (trusted.tenantIdOf !== undefined) {
    const resolved = nonBlank(trusted.tenantIdOf(principal));
    if (resolved === undefined) deny('blank-input');
    return resolved;
  }
  const fixed = nonBlank(trusted.tenantId);
  if (fixed === undefined) {
    throw new Error('pg run authorization trusted binding contract violated: tenant missing at issue');
  }
  return fixed;
};

/** DEC1C3RB2AR 组合入口（签发唯一写库路径）：同一构造绑定事务内
 *  ①插前守卫——runs 行已存在（旧 run/历史 run 重插）即契约错误，绝不 INSERT、绝不补签；
 *  ②真实原始插入——直调原型 runInsert（构造绑定连接，实例/子类覆盖无效）；
 *  ③恰一守卫——插后行必须可见（主键唯一 ⇒ 恰一行；不可见即插入未生效，拒绝签发）；
 *  ④签发判定——可信初始化绑定的 RA1 受信读者直调 issue：事实取自真实插入 run + 已鉴权主体 +
 *    服务端确证项目与已核岗位；请求侧无回调/快照入口（RB2AR2X 信任边界）；
 *  ⑤原件 + 审计同事务落库（封闭列，UNIQUE 兜底）。
 *  仅明确 NO_QUALIFICATION：结论以 denied 返回，新建 run 保留（零授权零签发审计），由调用方
 *  在外层冻结事务内分流——绝不在事务内抛，保证外层不回滚；受信读者异常（UNAVAILABLE）、
 *  契约错、伪造等真实异常显式上抛，事务整体回滚。 */
export const runInsertAndAuthorize = (
  store: unknown,
  run: RunRecord,
  principal: AuthorizationPrincipal,
  options?: RunInsertAuthorizationOptions,
): RunInsertAuthorizationOutcome => {
  const binding = pgRunAuthorizationInsertBinding(store);
  if (binding === undefined) {
    throw new Error('pg run insert+authorize requires a real PgPlatformStore instance bound at construction');
  }
  const trusted = store === null || typeof store !== 'object'
    ? undefined
    : pgRunAuthorizationIssueTrusted.get(store);
  if (trusted === undefined) {
    throw new Error('pg run insert+authorize requires trusted RA1 readers bound once at initialization');
  }
  if (run === null || typeof run !== 'object' || nonBlank(run.runId) === undefined) {
    throw new Error('pg run insert+authorize contract violated: run must carry a non-blank runId');
  }
  if (principal === null || typeof principal !== 'object'
    || nonBlank(principal.actorId) === undefined) {
    throw new Error('pg run insert+authorize contract violated: principal must carry a non-blank authenticated actorId');
  }
  const runId = run.runId;
  let denial: RunAuthorizationError | undefined;
  const snapshot = binding.transaction((): RunAuthorizationSnapshot | undefined => {
    const before = binding.connection.prepare('SELECT 1 AS one FROM runs WHERE run_id=?').get(runId);
    if (before !== undefined) {
      throw new Error('pg run insert+authorize rejected: run already exists; re-insert and backfill are forbidden');
    }
    binding.runInsertOriginal(run);
    const after = binding.connection.prepare('SELECT 1 AS one FROM runs WHERE run_id=?').get(runId);
    if (after === undefined) {
      throw new Error('pg run insert+authorize rejected: run insert did not persist exactly one row');
    }
    try {
      const authorizer = createRunAuthorizer(trusted.deps);
      const issued = authorizer.issue(
        {
          runId,
          projectId: trusted.projectIdOf(run),
          orgId: principal.orgId,
          region: principal.region,
          clinicalRoleSelection:
            (run as { readonly clinicalRoleSelection?: FrozenRoleSelection }).clinicalRoleSelection,
          formationRoleId: options?.formationRoleId,
        },
        principal,
      );
      // 签发产物必须是 RA1 冻结原件且主体 run 一致；不一致即内部契约破坏（整体回滚）。
      if (Object.isFrozen(issued) !== true || nonBlank(issued.runId) !== runId) {
        throw new Error('pg run insert+authorize rejected: issued authorization does not belong to the inserted run');
      }
      return persistRunAuthorizationOriginal(binding.connection, issued, resolveTrustedTenantId(trusted, principal));
    } catch (error) {
      // 仅明确无资格：结论交调用方分流（新建 run 保留）；其余真实异常原样上抛回滚。
      if (error instanceof RunAuthorizationError && error.code === 'NO_QUALIFICATION') {
        denial = error;
        return undefined;
      }
      throw error;
    }
  });
  if (denial !== undefined) return { kind: 'denied', denial };
  if (snapshot === undefined) {
    throw new Error('pg run insert+authorize failed without an issuance verdict');
  }
  return { kind: 'issued', snapshot };
};

/** 原件落库 + 审计（模块私有，仅组合入口可及——外部无独立签发入口，CR02 补签洞关闭）。 */
const persistRunAuthorizationOriginal = (
  conn: PgConnection,
  snapshot: RunAuthorizationSnapshot,
  tenantId: string,
): RunAuthorizationSnapshot => {
  if (nonBlank(snapshot.roleVersion) === undefined) deny('version-missing');
  // 组合入口已保证真实新插入，理论不可达；防御性保留（UNIQUE run_id 兜底同判）。
  if (loadOriginal(conn, snapshot.runId) !== undefined) deny('already-issued');
  conn.prepare(
    `INSERT INTO run_authorizations(${RUN_AUTHORIZATION_INSERT_COLUMNS.join(',')}) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(...encodeRow(snapshot, tenantId));
  appendAudit(conn, {
    actor: snapshot.actorId,
    action: 'run.authorization.issue',
    target: `run:${snapshot.runId}`,
    details: {
      runId: snapshot.runId,
      projectId: snapshot.projectId,
      role: snapshot.role,
      roleVersion: snapshot.roleVersion,
      evidenceRef: snapshot.evidenceRef,
    },
    createdAt: snapshot.issuedAt,
  });
  return snapshot;
};

export interface RunAuthorizationStoreRevokeInput {
  readonly runId: string;
  /** 可信域（租户）；必须与原件同域，跨租户拒绝。 */
  readonly tenantId: string;
  /** 撤回人（已验证主体）；非空必填。 */
  readonly revokedBy: string;
  readonly reason?: string;
  /** 受信时钟：revoked_at 与审计 createdAt 的唯一来源。 */
  readonly deps: RunAuthorizerDeps;
}

/** 撤回原子操作：独立事务（本函数自开）内先核原件、再追加撤回行、同事务追加审计；一 run 至多
 *  一条，重复撤回显式拒绝；任何失败上抛，本事务整体回滚（撤回行与审计要么都在、要么都不在）。 */
export const runAuthorizationRevoke = (conn: PgConnection, input: RunAuthorizationStoreRevokeInput): void => {
  const runId = nonBlank(input.runId);
  const tenantId = nonBlank(input.tenantId);
  const revokedBy = nonBlank(input.revokedBy);
  if (runId === undefined || tenantId === undefined || revokedBy === undefined) {
    throw new Error('run authorization revoke contract violated: run/tenant/revokedBy must be non-blank');
  }
  const revokedAt = trustedIsoNow(input.deps);
  conn.transaction(() => {
    const original = loadOriginal(conn, runId);
    if (original === undefined) {
      throw new Error('run authorization revoke requires an existing frozen original');
    }
    if (original.tenant_id !== tenantId) {
      throw new Error('run authorization revoke tenant scope mismatch');
    }
    if (hasRevocation(conn, original)) {
      throw new Error('run authorization already revoked');
    }
    conn.prepare(
      'INSERT INTO run_authorization_revocations(revocation_id,run_id,tenant_id,project_id,org_id,region_id,reason,revoked_by,revoked_at) VALUES(?,?,?,?,?,?,?,?,?)',
    ).run(
      randomUUID(),
      runId,
      original.tenant_id,
      original.project_id,
      original.org_id,
      original.region_id,
      input.reason ?? null,
      revokedBy,
      revokedAt,
    );
    appendAudit(conn, {
      actor: revokedBy,
      action: 'run.authorization.revoke',
      target: `run:${runId}`,
      details: { runId, reason: input.reason ?? null },
      createdAt: revokedAt,
    });
  });
};

export interface RunAuthorizationStoreRecheckInput {
  /** 必传真实 Run（服务端读出）；本层按 runId 交叉核对，绝不改用调用方自报快照。 */
  readonly run: RunRecord;
  readonly tenantId: string;
  readonly principal: AuthorizationPrincipal;
  /** 调用侧可信运行项目；给定时随 RA1 交叉核对快照归属。 */
  readonly projectId?: string;
  readonly deps: RunAuthorizerDeps;
}

/** 重验（只读，零写入）：无原件（历史 run 不补）或已撤回 → NO_QUALIFICATION/grant-missing；
 *  跨租户/串用 → snapshot-mismatch；资格与版本判定全交 RA1 recheck（当前实权 + 受信版本）。
 *  无资格仅返回拒绝，本层不产生任何业务阻断副作用。 */
export const runAuthorizationRecheckForRun = (
  conn: PgConnection,
  input: RunAuthorizationStoreRecheckInput,
): RunAuthorizationSnapshot => {
  const tenantId = nonBlank(input.tenantId);
  if (tenantId === undefined || input.run === null || typeof input.run !== 'object'
    || nonBlank(input.run.runId) === undefined) {
    throw new Error('run authorization recheck contract violated: run/tenant must be non-blank');
  }
  const row = loadOriginal(conn, input.run.runId);
  if (row === undefined) deny('grant-missing');
  if (row.tenant_id !== tenantId || row.run_id !== input.run.runId) deny('snapshot-mismatch');
  if (hasRevocation(conn, row)) deny('grant-missing');
  const snapshot = decodeRow(row);
  const authorizer = createRunAuthorizer(input.deps);
  return authorizer.recheck({
    snapshot,
    principal: input.principal,
    run: {
      runId: row.run_id,
      ...(input.projectId !== undefined ? { projectId: input.projectId } : { projectId: row.project_id }),
    },
  });
};

export interface RunAuthorizationTrustedRecheckInput {
  /** 必传真实 runId；真实 Run 由本层固定同连接直读，不接受调用方快照/项目/租户/deps。 */
  readonly runId: string;
  readonly principal: AuthorizationPrincipal;
}

/** DEC1C3D2B1 可信重验：仅从已绑定的真 PG 固定连接读真实 Run，租户/项目/受信读者只取首绑 trusted；
 *  在固定连接事务内重验原件 actor、当前版本、撤销与项目归属，项目缺失绝不回退原件 project_id。
 *  未绑/契约破坏显式抛错；无资格拒（NO_QUALIFICATION）；旧 runAuthorizationRecheckForRun 不变。 */
export const runAuthorizationRecheckTrusted = (
  store: unknown,
  input: RunAuthorizationTrustedRecheckInput,
): RunAuthorizationSnapshot => {
  const binding = pgRunAuthorizationInsertBinding(store);
  if (binding === undefined) {
    throw new Error('pg run trusted recheck requires a real PgPlatformStore instance bound at construction');
  }
  const trusted = store === null || typeof store !== 'object'
    ? undefined
    : pgRunAuthorizationIssueTrusted.get(store);
  if (trusted === undefined) {
    throw new Error('pg run trusted recheck requires trusted RA1 readers bound once at initialization');
  }
  if (input === null || typeof input !== 'object') {
    throw new Error('pg run trusted recheck contract violated: input must be an object');
  }
  const runId = nonBlank(input.runId);
  if (runId === undefined || input.principal === null || typeof input.principal !== 'object'
    || nonBlank(input.principal.actorId) === undefined) {
    throw new Error('pg run trusted recheck contract violated: runId/principal must be non-blank');
  }
  const principal = input.principal;
  return binding.transaction((): RunAuthorizationSnapshot => {
    const run = binding.runGetOriginal(runId);
    if (run === undefined || run.runId !== runId) deny('grant-missing');
    const tenantId = resolveTrustedTenantId(trusted, principal);
    const projectId = nonBlank(trusted.projectIdOf(run));
    if (projectId === undefined) deny('blank-input');
    const row = loadOriginal(binding.connection, runId);
    if (row === undefined) deny('grant-missing');
    if (row.tenant_id !== tenantId || row.run_id !== runId) deny('snapshot-mismatch');
    if (row.actor_id !== principal.actorId) deny('proxy');
    if (hasRevocation(binding.connection, row)) deny('grant-missing');
    const authorizer = createRunAuthorizer(trusted.deps);
    return authorizer.recheck({
      snapshot: decodeRow(row),
      principal,
      run: { runId: row.run_id, projectId },
    });
  });
};

/** DEC1C3RB2AR 私有绑定（不借终稿写端，CR03）：撤回/重验写入器按 store 身份只读缓存，连接固定
 *  取构造绑定窗口派生的那条；外部不可注册、不可替换，普通对象/伪原型返回 undefined。 */
export interface PgRunAuthorizationWriter {
  readonly connection: PgConnection;
  revoke(input: RunAuthorizationStoreRevokeInput): void;
  recheckForRun(input: RunAuthorizationStoreRecheckInput): RunAuthorizationSnapshot;
}

const pgRunAuthorizationWriters = new WeakMap<object, PgRunAuthorizationWriter>();

/** 只读查询：仅返回已绑定的不可变写入器；普通对象/伪原型返回 undefined。 */
export function pgRunAuthorizationWriter(store: unknown): PgRunAuthorizationWriter | undefined {
  if (store === null || typeof store !== 'object') return undefined;
  return pgRunAuthorizationWriters.get(store);
}

/** 绑定：仅当 store 是真实 PgPlatformStore（构造绑定窗口可证）时返回写入器；固定连接 + 连接自身
 *  事务（仿 pg-platform-store :405-418 绑定事务纪律），伪对象一律 undefined（fail-closed）。
 *  trusted（RB2AR2X 可信初始化物）只能在首次绑定时随组合根一次性写入，此后不可换；重复绑定
 *  幂等返回同一写入器，后传 trusted 一律忽略；trusted 形状不合规在首次绑定即显式抛错。 */
export function bindPgRunAuthorizationWriter(
  store: unknown,
  trusted?: PgRunAuthorizationIssueTrusted,
): PgRunAuthorizationWriter | undefined {
  if (store === null || typeof store !== 'object') return undefined;
  const cached = pgRunAuthorizationWriters.get(store);
  if (cached !== undefined) {
    // RB3CR：首绑未带 trusted 的空绑（旧路径兼容）可原样重取；此后组合根若带 trusted 装配必须显式拒启动，
    // 绝不静默返回或替换既有绑定；已受信首绑维持“首绑不可替换”语义（后传 trusted 一律忽略）。
    if (trusted !== undefined && !pgRunAuthorizationIssueTrusted.has(store)) {
      throw new Error('pg run authorization trusted binding contract violated: writer already bound without trusted readers; configure before first bind');
    }
    return cached;
  }
  const connection = pgRunAuthorizationInsertBinding(store)?.connection;
  if (connection === undefined) return undefined;
  if (trusted !== undefined) {
    if ((nonBlank(trusted.tenantId) === undefined && typeof trusted.tenantIdOf !== 'function')
      || trusted.deps === null || typeof trusted.deps !== 'object'
      || typeof trusted.deps.now !== 'function' || typeof trusted.deps.grantOf !== 'function'
      || typeof trusted.deps.roleVersionOf !== 'function'
      || typeof trusted.projectIdOf !== 'function') {
      throw new Error('pg run authorization trusted binding contract violated: tenant/deps/projectIdOf must be fixed once at initialization');
    }
    pgRunAuthorizationIssueTrusted.set(store, trusted);
  }
  const writer: PgRunAuthorizationWriter = Object.freeze({
    connection,
    revoke: (input: RunAuthorizationStoreRevokeInput) => runAuthorizationRevoke(connection, input),
    recheckForRun: (input: RunAuthorizationStoreRecheckInput) => runAuthorizationRecheckForRun(connection, input),
  });
  pgRunAuthorizationWriters.set(store, writer);
  return writer;
}
