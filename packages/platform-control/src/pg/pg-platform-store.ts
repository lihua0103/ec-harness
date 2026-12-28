/** PostgreSQL 版 PlatformStore：同步签名不变，底层走 PgConnection（worker 线程里的 pg 客户端）。
 *
 *  只实现合同用例覆盖的方法；SQL 文本尽量与 SQLite 版同口径，差异集中在：
 *  - `INSERT OR IGNORE` → `INSERT ... ON CONFLICT DO NOTHING`；
 *  - BIGINT 列经 pg 驱动回读为字符串，解码处统一 Number()；
 *  - 审计链追加用事务级排他咨询锁串行化，并在独立事务里做冲突重试（架构 §6 :657/:783）。 */
import { hostname } from 'node:os';
import { randomUUID } from 'node:crypto';
import { PgConnection, type PgStatement } from './pg-connection.js';
import { requireDeploymentOrgId } from './control-session.js';
import { appendControlAuditInTransaction } from './control-audit.js';
import { logger } from '../observability.js';
import { applyScenarioAutonomySchema } from '../scenario-autonomy-schema.js';
import { seedScenarioCatalog } from '../scenario-catalog.js';
import { resolvePgConnectionString, type PgStoreOptions, type PgWriterLeaseOptions } from './pg-store-options.js';
import * as workCrud from './store/work-crud.js';
import * as runArtifacts from './store/run-artifacts.js';
import * as deliveryOutbox from './store/delivery-outbox.js';
import * as recallRequests from './store/recall-requests.js';
import type { RecallRequestKey, RecallRequestRecord, RecallRequestRow } from './store/recall-requests.js';
import * as formationDecision from './store/formation-decision.js';
import * as autonomyAttempts from './store/autonomy-attempts.js';
import * as knowledgeTraining from './store/knowledge-training.js';
import * as miscCrud from './store/misc-crud.js';
import * as domainBindingSubmission from './store/domain-binding-submission.js';
import * as runCommand from './store/run-command.js';
import {
  commandQueueClaim, commandQueueDue, commandQueueEnqueue, commandQueueReclaimExpired, commandQueueSettle,
  type CommandQueueReclaimResult, type CommandQueueVerdict,
} from './store/command-queue.js';
import * as formationSteps from './store/formation-steps.js';
import * as learningEpisodes from './store/learning-episodes.js';
import * as roleEvaluation from './store/role-evaluation.js';
import * as releaseReceipt from './store/release-receipt.js';
import * as deliveryFinalReceipt from './store/delivery-final-receipt.js';
import type {
  DeliveryEligibilityRow,
  DeliveryFinalReceiptIdentity,
  DeliveryFinalReceiptIssueInput,
  DeliveryFinalReceiptIssueOutput,
  DeliveryOutboxRow,
  StoredDeliveryFinalReceipt,
} from '../delivery/final-receipt-store.js';
import type { ReceiptStateChange } from '../delivery/final-receipt.js';
import {
  bannedStepSettleFactOfInTransaction,
  bannedStepSettleRegisterInTransaction,
  createEmergencyBanAuthorityReader,
  emergencyBanBlockedAuditInTransaction,
  emergencyBanFactOfInTransaction,
  emergencyBanFactsInTransaction,
  emergencyBanRegisterInTransaction,
  type BannedStepSettleRegisterInput,
  type BannedStepSettleRegisterResult,
  type EmergencyBanAuthorityAccess,
  type EmergencyBanAuthorityFact,
  type EmergencyBanAuthorityReader,
  type EmergencyBanBlockedAuditInput,
} from '../release/emergency-ban-authority.js';
import type { EmergencyBanRecord } from '../release/emergency-ban.js';
import * as handoffIssueRecovery from './store/handoff-issue-recovery.js';
import * as clinicalCorrections from './store/clinical-corrections.js';
import type {
  ClinicalCorrectionPgStorePort,
  CorrectionAuditAppendInput,
  CorrectionConfirmPgInput,
  CorrectionConfirmPgOutcome,
  CorrectionDecisionOutboxMessage,
  CorrectionPreviewStoredRow,
  CorrectionSlaAlertDedupeInput,
} from '../learning/correction-pg.js';
import { canonical } from '../canonical.js';
import type { AppDefaultReleaseRecord, AppRecord, ArtifactRecord,
  AttemptState, AuditEntry, DeliveryPackageRecord, EvaluationRunRecord,
  EvaluationSetRecord, InputBaselineRecord, InputCommit, InteractionRecord, InteractionState,
  KnowledgeOutboxMessage, LaunchAttempt, LearningEpisodeRecord,
  ModelApprovalRecord, ModelHealthRecord, OutboxMessage, ProjectLedgerEntry,
  ProjectLedgerRecord, ProjectLedgerState, ProjectRecord, ReleaseApprovalRecord,
  ReviewRecord, ReleaseWithdrawalRecord, RunRecord, SpawnPermit, WorkDraftRecord, WorkFacets,
  WorkRecord, WorkState, WorkspaceRecord,
  AppState, ExecutionDomainRecord, GovernedSessionSubjectRecord, InputState, LearningEpisodeState,
  SubmissionRecord, SubmissionState, WorkFilter, WorkSessionBindingRecord } from '../store.js';
import type {
  FormationHandoffRecord, FormationRecord, FormationSnapshot, FormationStepPatch, FormationStepRecord,
} from '../formation-store.js';
import type { FormationAttemptOutcome, FormationStepAttemptRecord } from '../formation-attempt-store.js';
import type { DecisionAuditRecord, DecisionPolicyRecord, DecisionPolicyScope } from '../decision-store.js';
import type { DecisionPackagePage, DecisionPackageQuery, DecisionPackageRecord,
  DecisionPackageStatus } from '../decision-package-store.js';
import type { DecisionPolicy, RunEvent, RunSnapshot } from '@ec-clinical/platform-runtime';
import type { GlobalStopRecord } from '../global-stop-store.js';
import type { AutonomyAuditQuery, AutonomyAuditRecord, AutonomyAuditRow } from '../autonomy-audit-store.js';
import type { LaunchExitEvidenceRecord } from '../exit-evidence-store.js';
import type { ReleaseTierReceiptRecord } from '../release-receipt-store.js';
import type { RunKnowledgeApplyResult } from '../run-knowledge-apply-store.js';
import type { HandoffRow } from '../delivery/handoff-store.js';
import type { IssueLedgerRow } from '../review/issue-ledger-store.js';
import type { RoleEvaluationRunRecord, RoleEvaluationSetRecord } from '../training/role-evaluation-store.js';
import type { OrchestrationPlanRecord, OrchestrationPlanStatus } from '../orchestration-plan-store.js';
import type { FenceInstallInput, FenceInstallReport, RecoveryFenceState } from '../recovery/epoch-fence.js';
import type { ReadReceipt } from '../controlled-files.js';
import type { RunCommandMessage, RunCommandRecord } from '../command-outbox-store.js';
import type { UsageReportRecord } from '../integration/usage-report-store.js';
import type { WorkCommentInsertInput, WorkCommentPage, WorkCommentRecord } from '../collaboration/work-comment-store.js';
import type { RunFinding, RunKnowledgeBindingResult } from '../service.js';
import type { ModelCatalogRecord } from '../models.js';
import { currentCorrelation } from '../observability.js';
import { PlatformError } from '../registry.js';
import { parseKnowledgeCaseEvent } from '../knowledge-case-payload.js';

/** EL03B5：模块私有签发写入器绑定（PgPlatformStore 真实构造器按 this 身份写入，外部不可注册）。
 *  写入固定走真实 atomic + 构造时捕获的基类事务/连接，不读取 store 上可替换的写方法。 */
interface PgFinalReceiptIssueWriter {
  readonly connection: PgConnection;
  issue(input: DeliveryFinalReceiptIssueInput): DeliveryFinalReceiptIssueOutput;
}

const pgFinalReceiptIssueWriters = new WeakMap<object, PgFinalReceiptIssueWriter>();
/** 真实构造器绑定的连接与事务函数；实例/子类事后替换 this.connection 或 connection.transaction
 *  不改变事务与签发路径。 */
const pgPlatformBoundConnections = new WeakMap<object, PgConnection>();
const pgPlatformBoundTransactions = new WeakMap<object, <T>(action: () => T) => T>();

/** 只读查询：仅返回真实构造器为自身绑定的不可变写入器；普通对象/伪原型返回 undefined。 */
export function pgPlatformFinalReceiptIssueWriter(store: unknown): PgFinalReceiptIssueWriter | undefined {
  if (store === null || typeof store !== 'object') return undefined;
  return pgFinalReceiptIssueWriters.get(store);
}

/** DEC1C3RB2AR：Run 授权签发绑定（只读窗口，非终稿写端）：连接与事务固定取真实构造器已按 this
 *  写入的 pgPlatformBoundConnections/pgPlatformBoundTransactions，原始插入固定直调 PgPlatformStore
 *  原型 runInsert（实例/子类覆盖不生效）。本 WeakMap 只缓存派生绑定，无注册入口。 */
export interface PgRunAuthorizationInsertBinding {
  readonly connection: PgConnection;
  readonly transaction: <T>(action: () => T) => T;
  /** 原始插入：绕过实例/子类可覆盖版本，直调原型 runInsert。 */
  readonly runInsertOriginal: (run: RunRecord) => void;
  /** 原始读取（DEC1C3D2B1）：固定构造绑定连接直读 runs，绕过实例/子类可覆盖的 runGet/connection。 */
  readonly runGetOriginal: (runId: string) => RunRecord | undefined;
}

const pgRunAuthorizationInsertBindings = new WeakMap<object, PgRunAuthorizationInsertBinding>();

/** 只读查询：仅真实 PgPlatformStore（真实构造器已完成连接/事务绑定）返回冻结绑定；伪对象、
 *  普通对象与未构造实例一律 undefined（fail-closed）。绑定惰性派生，幂等返回同一对象。 */
export function pgRunAuthorizationInsertBinding(store: unknown): PgRunAuthorizationInsertBinding | undefined {
  if (store === null || typeof store !== 'object') return undefined;
  const cached = pgRunAuthorizationInsertBindings.get(store);
  if (cached !== undefined) return cached;
  const connection = pgPlatformBoundConnections.get(store);
  const transaction = pgPlatformBoundTransactions.get(store);
  if (connection === undefined || transaction === undefined) return undefined;
  const binding: PgRunAuthorizationInsertBinding = Object.freeze({
    connection,
    transaction,
    runInsertOriginal: (run: RunRecord): void => {
      PgPlatformStore.prototype.runInsert.call(store as PgPlatformStore, run);
    },
    runGetOriginal: (runId: string): RunRecord | undefined => {
      // 原型 runGet 用 this.connection 与 this.decodeRun；视图只挂固定绑定连接，不取实例可变字段。
      const view = Object.create(PgPlatformStore.prototype) as PgPlatformStore;
      (view as unknown as { connection: PgConnection }).connection = connection;
      return PgPlatformStore.prototype.runGet.call(view, runId);
    },
  });
  pgRunAuthorizationInsertBindings.set(store, binding);
  return binding;
}

/** 审计链追加冲突重试：最多 3 次，间隔 25/50/100ms 递增。 */
const AUDIT_APPEND_ATTEMPTS = 3;
/** 可重试的冲突类：唯一冲突、序列化失败、死锁。 */
const RETRYABLE_CONFLICT_CODES = new Set(['23505', '40001', '40P01']);

const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));
/** 同步退避：阻塞当前线程但不占 CPU（worker 线程的 pg 调用本身也是同步等待）。 */
function sleepSync(ms: number): void {
  Atomics.wait(sleepBuffer, 0, 0, ms);
}

function isRetryableConflict(error: unknown): boolean {
  const code = error instanceof Error ? (error as Error & { code?: string }).code : undefined;
  return code !== undefined && RETRYABLE_CONFLICT_CODES.has(code);
}

interface PgWriterLeaseHandle {
  owner: string;
  epoch: number;
  timer?: NodeJS.Timeout;
}

/** 写语句识别：直写围栏只看会改数据的语句，SELECT/PRAGMA 等读语句不触发校验。 */
const WRITE_STATEMENT = /^\s*(?:insert|update|delete|merge|truncate)\b/i;

/** 带直写围栏的连接：非事务上下文里的写语句先过 `fence` 回调，事务内与租约自维护语句不走围栏。
 *  SQLite 版在引擎层用 TEMP 触发器拦全部写入；PG 无会话身份可比对，改在连接收口处做同样的拦截，
 *  使 modelCatalogPut 等不经 transaction() 的直写方法也受租约约束。 */
class FencedPgConnection extends PgConnection {
  override get migratedControlSchema(): boolean { return true; }
  fence?: () => void;
  private fenceDepth = 0;

  /** 租约自维护语句（取租约/心跳/释放）本身就是租约的一部分，执行时豁免围栏。 */
  runUnfenced<T>(action: () => T): T {
    this.fenceDepth++;
    try {
      return action();
    } finally {
      this.fenceDepth--;
    }
  }

  private fenceWrite(sql: string): void {
    if (this.fenceDepth > 0 || !this.fence) return;
    if (!WRITE_STATEMENT.test(sql)) return;
    this.fence();
  }

  override prepare(sql: string): PgStatement {
    this.fenceWrite(sql);
    return super.prepare(sql);
  }

  override exec(sql: string): void {
    this.fenceWrite(sql);
    super.exec(sql);
  }

  /** 连接层事务：入口校验一次（不逐语句），事务体内豁免围栏——租约校验已由入口/外层承担。 */
  override transaction<T>(action: () => T): T {
    if (this.fenceDepth === 0 && this.fence) this.fence();
    return super.transaction(() => this.runUnfenced(action));
  }
}

/** 项目账本记录体：只有这几个字段进 body，其余是列。 */
type LedgerBody = Pick<ProjectLedgerRecord, 'ledgerId' | 'entries' | 'createdBy' | 'reviewedBy'>;

/** PG 侧的存储位置标签：只留协议、主机、端口与库名，绝不含凭据（服务用它做存储拓扑披露）。 */
function pgLocationLabel(connectionString: string): string {
  try {
    const url = new URL(connectionString);
    const database = url.pathname.slice(1);
    return `pg://${url.hostname}${url.port ? `:${url.port}` : ''}/${database}`;
  } catch {
    return 'pg://<unparsed>';
  }
}

/** PLT-02/NFR-03：PG 部署路径的写者租约默认开启，显式 false（或 EC_CLINICAL_PG_WRITER_LEASE=off）才关闭；
 *  SQLite 侧仍保持 opt-in。bootstrap 用本函数决定传给 PgPlatformStore 的选项。 */
export function pgWriterLeaseEnabled(options: PgStoreOptions = {}): boolean {
  if (options.writerLease !== undefined) return Boolean(options.writerLease);
  return process.env.EC_CLINICAL_PG_WRITER_LEASE !== 'off';
}

export class PgPlatformStore {
  private readonly connection: FencedPgConnection;
  private closed = false;
  private transactionDepth = 0;
  private readonly leaseEnabled: boolean;
  private readonly leaseOptions: PgWriterLeaseOptions;
  private writerLease?: PgWriterLeaseHandle;
  private readonly locationLabel: string;

  constructor(connectionStringOrOptions: string | PgStoreOptions = {}) {
    const options: PgStoreOptions = typeof connectionStringOrOptions === 'string'
      ? { connectionString: connectionStringOrOptions }
      : connectionStringOrOptions;
    const deploymentOrgId = process.env.NODE_ENV === 'production' || options.deploymentOrgId !== undefined
      ? requireDeploymentOrgId(options.deploymentOrgId) : undefined;
    const connectionString = resolvePgConnectionString(options);
    this.connection = new FencedPgConnection(connectionString, { deploymentOrgId });
    this.locationLabel = pgLocationLabel(connectionString);
    this.leaseEnabled = Boolean(options.writerLease);
    this.leaseOptions = typeof options.writerLease === 'object' ? options.writerLease : {};
    // 直写围栏：非事务上下文里的写语句先校验租约（事务入口已有校验，不重复）；不可事后替换。
    Object.defineProperty(this.connection, 'fence', {
      value: () => {
        if (this.transactionDepth > 0) return;
        this.assertWriterLeaseCurrent();
      },
      writable: false,
      configurable: false,
    });
    // EL03B5：真实构造器为自身绑定同连接固定签发写入器（真实 atomic + 捕获的基类原生事务）。
    // 不暴露注册入口；子类/实例覆盖写方法不生效，正常 PlatformStore 子类继承仍走同一写入器。
    const baseTransaction = PgPlatformStore.prototype.transaction as <T>(action: () => T) => T;
    const boundConnection = this.connection;
    const boundTransaction = boundConnection.transaction.bind(boundConnection) as <T>(action: () => T) => T;
    pgPlatformBoundConnections.set(this, boundConnection);
    pgPlatformBoundTransactions.set(this, boundTransaction);
    pgFinalReceiptIssueWriters.set(this, Object.freeze({
      connection: boundConnection,
      issue: (input: DeliveryFinalReceiptIssueInput): DeliveryFinalReceiptIssueOutput => {
        const result = baseTransaction.call(
          this, () => deliveryFinalReceipt.deliveryFinalReceiptIssueAtomic(boundConnection, input),
        );
        return result as DeliveryFinalReceiptIssueOutput;
      },
    }));
    try {
      if (this.leaseEnabled) this.acquireWriterLease();
      // PLT-02：启动日志写明写者租约状态（PG 默认开启；显式关闭也如实记录）。
      logger.info('writer_lease_startup', { engine: 'postgresql', enabled: this.leaseEnabled });
      // SCN-02/03/04：store 初始化即应用场景目录/决策策略两套表，并把内置目录与队形声明
      // 幂等 seed 落库（全为 IF NOT EXISTS / 只补缺：重复启动不报错、不重复、不复活已退役版本）。
      applyScenarioAutonomySchema(this.connection);
      seedScenarioCatalog(this.connection, new Date().toISOString());
    } catch (error) {
      this.connection.close();
      throw error;
    }
  }

  /** 存储位置标签：连接串脱敏后的 pg://host:port/db，不含用户与密码。 */
  get location(): string {
    return this.locationLabel;
  }

  /** store 模块共用的连接视图：prepare 已把问号占位符转成 $n，所以按 SQLite 风格写下的
   *  单语句查询与 exec 可原样工作；SQLite 专有的 BEGIN IMMEDIATE 之类语句不在方言改写
   *  范围内，调用方需自行保证。 */
  get db(): PgConnection {
    return this.connection;
  }
  close(): void {
    if (this.closed) return;
    if (this.writerLease?.timer) clearInterval(this.writerLease.timer);
    if (this.writerLease) {
      try { this.releaseWriterLease(); } catch { /* best effort: closing anyway */ }
    }
    this.connection.close();
    this.closed = true;
  }

  /** PG 版完整性检查（SQLite 版 PRAGMA quick_check + application_id 校验的对应物）：连接活性
   *  加权威 schema 的核心表在场核对；表缺失或查询失败如实记入 messages，不做任何修复。 */
  integrityCheck(): { ok: boolean; messages: string[] } {
    const messages: string[] = [];
    let ok = true;
    try {
      for (const table of ['app_releases', 'runs', 'works', 'audit_events']) {
        const row = this.connection
          // 连接自身 schema（clone/生产为 public，隔离 schema 策略为门面专属 schema）解析表名。
          .prepare('SELECT to_regclass(current_schema() || ?) AS oid')
          .get(`.${table}`) as { oid: string | null } | undefined;
        if (!row || row.oid === null) { ok = false; messages.push(`missing core table ${table}`); }
      }
    } catch (error) {
      ok = false;
      messages.push(error instanceof Error ? error.message : 'INTEGRITY_CHECK_FAILED');
    }
    return { ok, messages };
  }

  /** 单写者租约状态；未启用租约时返回 null（与 SQLite 版同语义）。 */
  writerLeaseStatus(): { owner: string; epoch: number; expiresAt: number } | null {
    if (!this.leaseEnabled) return null;
    const row = this.connection
      .prepare('SELECT owner, epoch, expires_at FROM writer_lease WHERE lease_id=1')
      .get() as { owner: string | null; epoch: string | number; expires_at: string | number } | undefined;
    return row ? { owner: String(row.owner), epoch: Number(row.epoch), expiresAt: Number(row.expires_at) } : null;
  }

  private acquireWriterLease(): void {
    const ttlMs = this.leaseOptions.ttlMs ?? 30_000;
    const heartbeatMs = this.leaseOptions.heartbeatMs ?? Math.floor(ttlMs / 3);
    const owner = `${hostname()}|${process.pid}|${randomUUID()}`;
    const now = Date.now();
    // 取租约走底层连接事务：transaction() 入口会先校验 writerLeaseHeld()，而此刻 this.writerLease 尚未赋值，
    // 必然误判 WRITER_LEASE_LOST（构造期自锁）。接管时按 SQLite 版口径写 writer_handoffs。
    const epoch = this.connection.runUnfenced(() => this.connection.transaction(() => {
      const row = this.connection
        .prepare('SELECT owner, epoch, expires_at FROM writer_lease WHERE lease_id=1 FOR UPDATE')
        .get() as { owner: string | null; epoch: string | number; expires_at: string | number } | undefined;
      if (row && row.owner && Number(row.expires_at) > now) {
        throw new PlatformError('WRITER_LEASE_HELD', `${row.owner} 持有写权，到期时间 ${row.expires_at}`);
      }
      const nextEpoch = row ? Number(row.epoch) + 1 : 1;
      const previous = row?.owner ?? null;
      const at = new Date(now).toISOString();
      this.connection
        .prepare(
          `INSERT INTO writer_lease(lease_id,owner,epoch,acquired_at,heartbeat_at,expires_at,released_at)
           VALUES(1,?,?,?,?,?,NULL)
           ON CONFLICT(lease_id) DO UPDATE SET owner=excluded.owner, epoch=excluded.epoch,
             acquired_at=excluded.acquired_at, heartbeat_at=excluded.heartbeat_at,
             expires_at=excluded.expires_at, released_at=NULL`,
        )
        .run(owner, nextEpoch, at, at, now + ttlMs);
      // 接管前任（TTL 过期或进程已死）时记一条 owner_dead 交接；首次取租约不写（PG 合同 WR-02 期望 0 行）。
      if (previous !== null) {
        this.connection
          .prepare("INSERT INTO writer_handoffs(from_owner,to_owner,epoch,reason,at) VALUES(?,?,?,'owner_dead',?)")
          .run(previous, owner, nextEpoch, at);
      }
      return nextEpoch;
    }));
    this.writerLease = { owner, epoch };
    if (heartbeatMs > 0) {
      const timer = setInterval(() => {
        try {
          const at = new Date().toISOString();
          const result = this.connection.runUnfenced(() => this.connection
            .prepare('UPDATE writer_lease SET heartbeat_at=?, expires_at=? WHERE lease_id=1 AND owner=? AND epoch=? AND released_at IS NULL')
            .run(at, Date.now() + ttlMs, owner, epoch));
          if (Number(result.changes) !== 1) { clearInterval(timer); this.writerLease = undefined; }
        } catch {
          // 心跳失败不抛：下一次事务开头会以 WRITER_LEASE_LOST 拒绝写入。
        }
      }, heartbeatMs);
      timer.unref();
      this.writerLease.timer = timer;
    }
  }

  private writerLeaseHeld(): boolean {
    if (!this.writerLease) return false;
    const row = this.connection
      .prepare('SELECT owner, epoch, expires_at, released_at FROM writer_lease WHERE lease_id=1')
      .get() as { owner: string | null; epoch: string | number; expires_at: string | number; released_at: string | null } | undefined;
    return Boolean(row)
      && row!.owner === this.writerLease.owner
      && Number(row!.epoch) === this.writerLease.epoch
      && row!.released_at === null
      && Number(row!.expires_at) > Date.now();
  }

  /** 直写围栏：启用租约时，非事务上下文的每条写语句先确认本实例仍持租约（与 transaction() 入口同判据）。
   *  未启用租约（this.leaseEnabled=false）时不校验，保持无租约部署零开销。 */
  private assertWriterLeaseCurrent(): void {
    if (!this.leaseEnabled) return;
    if (!this.writerLeaseHeld()) {
      throw new PlatformError('WRITER_LEASE_LOST', 'writer lease is no longer held by this process');
    }
  }

  private releaseWriterLease(): void {
    const lease = this.writerLease;
    if (!lease) return;
    // 与 SQLite 版对齐：行 owner/epoch 匹配才清 owner、写 released_at，并记一条 released 交接；
    // 租约已被接管时不动任何行（不误写他人租约）。
    const at = new Date().toISOString();
    this.connection.runUnfenced(() => this.connection.transaction(() => {
      const result = this.connection
        .prepare('UPDATE writer_lease SET owner=NULL, released_at=? WHERE lease_id=1 AND owner=? AND epoch=?')
        .run(at, lease.owner, lease.epoch);
      if (Number(result.changes) === 1) {
        this.connection
          .prepare("INSERT INTO writer_handoffs(from_owner,to_owner,epoch,reason,at) VALUES(?,?,?,'released',?)")
          .run(lease.owner, lease.owner, lease.epoch, at);
      }
    }));
    this.writerLease = undefined;
  }

  /** 与 SQLite 版同语义：嵌套用 SAVEPOINT，顶层 BEGIN/COMMIT/ROLLBACK。
   *  启用租约时事务开头的写权校验由 FencedPgConnection.transaction 入口承担（与直写共用同一判据，
   *  顶层只校验一次，嵌套与外层语句不重复查库）。 */
  transaction<T>(action: () => T): T {
    const bound = pgPlatformBoundConnections.get(this);
    const boundTransaction = pgPlatformBoundTransactions.get(this);
    const connection = bound ?? this.connection;
    const runTransaction = boundTransaction ?? ((callback: () => T): T => connection.transaction(callback));
    return runTransaction(() => {
      this.transactionDepth++;
      try {
        return action();
      } finally {
        this.transactionDepth--;
      }
    });
  }

  /** 审计追加：同一事务中的排他咨询锁串行化；独立事务里遇唯一/序列化冲突按递增间隔重试。
   *  已在事务内时直接追加（锁由外层事务持有），错误交给外层回滚。 */
  audit(actor: string, action: string, target: string, details: unknown): void {
    const correlation = currentCorrelation();
    const append = (): void => {
      appendControlAuditInTransaction(this.connection, () => ({
        actor, action, target, details: canonical(details), createdAt: new Date().toISOString(),
        correlationId: correlation?.correlationId ?? null,
      }));
    };
    if (this.transactionDepth > 0) { append(); return; }
    for (let attempt = 1; ; attempt++) {
      try {
        this.transaction(append);
        return;
      } catch (error) {
        if (attempt >= AUDIT_APPEND_ATTEMPTS || !isRetryableConflict(error)) throw error;
        sleepSync(25 * 2 ** (attempt - 1));
      }
    }
  }

  auditRowsAfter(after: number, limit: number): AuditEntry[] {
    const rows = this.connection
      .prepare('SELECT * FROM audit_events WHERE sequence>? ORDER BY sequence ASC LIMIT ?')
      .all(after, limit) as Array<Record<string, unknown>>;
    return rows.map(decodeAuditRow);
  }

  auditList(offset: number, limit: number): { items: AuditEntry[]; total: number } {
    const rows = this.connection
      .prepare('SELECT * FROM audit_events ORDER BY sequence DESC LIMIT ? OFFSET ?')
      .all(limit, offset) as Array<Record<string, unknown>>;
    const total = Number(
      (this.connection.prepare('SELECT COUNT(*) AS count FROM audit_events').get() as { count: string | number }).count,
    );
    return { total, items: rows.map(decodeAuditRow) };
  }

  /** REL-05 R3-B r1（窄口先行）：持久封禁/结案事实的窄业务法。受信事务访问面（transaction +
   *  connection）封装在本 store 内部（ARCH-01：锁、checkpoint 门、判重、审计追加与回读共用
   *  this.connection 同一物理连接同一事务），对服务只暴露事实读写与只读 reader，绝不暴露
   *  连接、SQL 或可传回调（主控裁决）。
   *  读：先锁再查（action+target 等值各取最近，生效判定 safety>normal、同级精确优先 `*` 通配），
   *  未封禁/未结案 undefined；权威读故障显式外抛，不静默放行、不回退内存。
   *  写：同事务锁+checkpoint 门+判重（结案同 run 同判同证同 app 幂等重放不重复审计、冲突拒绝；
   *  派发首拍拒绝审计按 action+requestKind='dispatch'+reason 原子去重），
   *  审计经 store.audit 恰好一次同连接直追加并自动继承 currentCorrelation，回读校验后返回；
   *  任何失败外抛由事务整体回滚，写不出半行。 */
  emergencyBanFactOf(appId: string, appVersion: string): EmergencyBanAuthorityFact | undefined {
    return this.transaction(() => emergencyBanFactOfInTransaction(this.connection, appId, appVersion));
  }

  /** 持久封禁清单（每 target 最近一条，按 target 稳定排序）：同事务锁+checkpoint 门。 */
  emergencyBanList(): EmergencyBanAuthorityFact[] {
    return this.transaction(() => emergencyBanFactsInTransaction(this.connection));
  }

  /** 派发首拍封禁拒绝审计（同 run 同 dispatch reason 原子去重）：同审计链锁事务内判定并追加。 */
  emergencyBanBlockedAudit(
    runId: string,
    actor: string,
    details: EmergencyBanBlockedAuditInput['details'],
  ): boolean {
    return this.transaction(() => emergencyBanBlockedAuditInTransaction(
      this.connection,
      { runId, actor, details },
      (append) => {
        this.audit(actor, append.action, append.target, append.details);
      },
    ));
  }

  emergencyBanRegister(record: EmergencyBanRecord): EmergencyBanAuthorityFact {
    return this.transaction(() => emergencyBanRegisterInTransaction(this.connection, record, (append) => {
      this.audit(record.actor, append.action, append.target, append.details);
    }));
  }

  bannedStepSettleFactOf(runId: string): BannedStepSettleRegisterResult | undefined {
    return this.transaction(() => bannedStepSettleFactOfInTransaction(this.connection, runId));
  }

  bannedStepSettleRegister(input: BannedStepSettleRegisterInput): BannedStepSettleRegisterResult {
    return this.transaction(() => bannedStepSettleRegisterInTransaction(this.connection, input, (append) => {
      this.audit(input.settledBy, append.action, append.target, append.details);
    }));
  }

  /** registry 注入用的只读权威读（banFactOf/banFacts 面；无连接、无 SQL、无回调入参）。
   *  服务装配：new EmergencyBanRegistry(undefined, store.emergencyBanAuthorityReader())，
   *  注入后判定/清单只走持久事实源，ban 写侧以 store.emergencyBanRegister 作为 persist。 */
  emergencyBanAuthorityReader(): EmergencyBanAuthorityReader {
    const store = this;
    return createEmergencyBanAuthorityReader({
      transaction: <T>(action: () => T): T => store.transaction(action),
      connection: store.connection,
    } satisfies EmergencyBanAuthorityAccess);
  }

  modelCatalogGet(): ModelCatalogRecord | undefined {
    const row = this.connection.prepare('SELECT body FROM model_catalog WHERE singleton=1').get() as { body: string } | undefined;
    return row ? (JSON.parse(row.body) as ModelCatalogRecord) : undefined;
  }

  modelCatalogPut(record: ModelCatalogRecord): void {
    this.connection
      .prepare(
        `INSERT INTO model_catalog(singleton,catalog_id,catalog_digest,body,created_at,updated_at)
         VALUES(1,?,?,?,?,?)
         ON CONFLICT(singleton) DO UPDATE SET
           catalog_id=excluded.catalog_id,
           catalog_digest=excluded.catalog_digest,
           body=excluded.body,
           updated_at=excluded.updated_at`,
      )
      .run(record.catalogId, record.catalogDigest, JSON.stringify(record), record.createdAt, record.updatedAt);
  }

  runInsert(run: RunRecord): void {
    this.connection
      .prepare(
        `INSERT INTO runs(run_id,work_id,idempotency_key,dispatched_through,result_body,app_id,app_version,release_digest,plan_digest,state,revision,input_digest,input_body,body,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        run.runId,
        run.workId,
        run.idempotencyKey ?? null,
        run.dispatchedThrough,
        run.result === null ? null : JSON.stringify(run.result),
        run.appId,
        run.appVersion,
        run.releaseDigest,
        run.planDigest,
        run.snapshot.state,
        run.snapshot.revision,
        run.inputDigest,
        canonical(run.input),
        canonical(run),
        run.createdAt,
        run.updatedAt,
      );
  }

  runGet(runId: string): RunRecord | undefined {
    const row = this.connection.prepare('SELECT * FROM runs WHERE run_id=?').get(runId);
    return row ? this.decodeRun(row as Record<string, unknown>) : undefined;
  }

  runByIdempotencyKey(appId: string, idempotencyKey: string): RunRecord | undefined {
    const row = this.connection.prepare('SELECT * FROM runs WHERE app_id=? AND idempotency_key=?').get(appId, idempotencyKey);
    return row ? this.decodeRun(row as Record<string, unknown>) : undefined;
  }

  private decodeRun(row: Record<string, unknown>): RunRecord {
    const body = JSON.parse(String(row.body)) as RunRecord;
    if (body.runId !== String(row.run_id) || body.snapshot.revision !== Number(row.revision)) {
      throw new Error('RUN_RECORD_CHANGED');
    }
    return {
      ...body,
      workId: body.workId ?? (row.work_id ? String(row.work_id) : null),
      ...(body.idempotencyKey === undefined && row.idempotency_key
        ? { idempotencyKey: String(row.idempotency_key) }
        : {}),
      model: body.model ?? null,
    anchor: body.anchor ?? null,
      dispatchedThrough:
        row.dispatched_through === null || row.dispatched_through === undefined
          ? body.dispatchedThrough ?? null
          : Number(row.dispatched_through),
      result:
        row.result_body === null || row.result_body === undefined
          ? body.result ?? null
          : (JSON.parse(String(row.result_body)) as RunRecord['result']),
    };
  }

  /** DP07：先删过期认领再插入；PG 用 ON CONFLICT DO NOTHING 取代 INSERT OR IGNORE，changes=1 即抢到。 */
  dispatchClaimAcquire(runId: string, launchId: string, fencingToken: number, nowIso: string, ttlMs: number): boolean {
    return this.transaction(() => {
      this.connection.prepare('DELETE FROM dispatch_claims WHERE run_id=? AND expires_at<=?').run(runId, nowIso);
      const result = this.connection
        .prepare(
          'INSERT INTO dispatch_claims(run_id,launch_id,fencing_token,claimed_at,expires_at) VALUES(?,?,?,?,?) ON CONFLICT(run_id) DO NOTHING',
        )
        .run(runId, launchId, fencingToken, nowIso, new Date(Date.parse(nowIso) + ttlMs).toISOString());
      return Number(result.changes) === 1;
    });
  }

  dispatchClaimRelease(runId: string, launchId: string): void {
    this.connection.prepare('DELETE FROM dispatch_claims WHERE run_id=? AND launch_id=?').run(runId, launchId);
  }

  inputInsert(commit: InputCommit): void {
    this.connection
      .prepare('INSERT INTO run_inputs(commit_id,run_id,sequence,content_digest,body,state,created_at) VALUES(?,?,?,?,?,?,?)')
      .run(commit.commitId, commit.runId, commit.sequence, commit.contentDigest, canonical(commit.body), commit.state, commit.createdAt);
  }

  // ── Durable dispatch outbox ────────────────────────────────────────────────
  outboxEnqueue(runId: string, at: string): OutboxMessage {
    const message: OutboxMessage = {
      messageId: `dispatch-${runId}`,
      runId,
      kind: 'run.dispatch',
      state: 'PENDING',
      attempts: 0,
      nextAttemptAt: at,
      createdAt: at,
      updatedAt: at,
    };
    this.connection
      .prepare(
        'INSERT INTO outbox_messages(message_id,run_id,kind,state,attempts,next_attempt_at,created_at,updated_at,recovery_epoch) VALUES(?,?,?,?,?,?,?,?,?)',
      )
      .run(message.messageId, message.runId, message.kind, message.state, message.attempts, message.nextAttemptAt, at, at, this.recoveryEpoch());
    return message;
  }

  outboxGet(messageId: string): OutboxMessage | undefined {
    const row = this.connection.prepare('SELECT * FROM outbox_messages WHERE message_id=?').get(messageId) as
      | Record<string, unknown>
      | undefined;
    return row ? decodeOutbox(row) : undefined;
  }

  /** 原子认领：过期租约回池后，用 `FOR UPDATE SKIP LOCKED` 选出到期 PENDING 行并原地更新。
   *  并发的第二个认领者跳过已被锁住的行，不会重复领取（PG 下比 SQLite 的逐行 CAS 更直接）。 */
  outboxClaim(owner: string, nowIso: string, limit: number, claimTtlMs: number): OutboxMessage[] {
    return this.transaction(() => {
      this.connection
        .prepare(
          "UPDATE outbox_messages SET state='PENDING', claimed_by=NULL, claim_expires_at=NULL, updated_at=? WHERE state='CLAIMED' AND claim_expires_at IS NOT NULL AND claim_expires_at<=?",
        )
        .run(nowIso, nowIso);
      const expires = new Date(Date.parse(nowIso) + claimTtlMs).toISOString();
      const rows = this.connection
        .prepare(
          `UPDATE outbox_messages
             SET state='CLAIMED', claimed_by=?, claim_expires_at=?, attempts=attempts+1, updated_at=?
           WHERE message_id IN (
             SELECT message_id FROM outbox_messages
              WHERE state='PENDING' AND next_attempt_at<=?
              ORDER BY next_attempt_at, created_at
              LIMIT ?
              FOR UPDATE SKIP LOCKED
           )
           RETURNING *`,
        )
        .all(owner, expires, nowIso, nowIso, limit) as Array<Record<string, unknown>>;
      return rows.map(decodeOutbox);
    });
  }

  /** 完成投递：带持有者时只完成自己仍持有的认领（甲晚到时 claimed_by 已被乙覆盖，按 0 行处理，
   *  不覆盖他人认领）；不带持有者时只完成未被 CLAIMED 持有的行。0 行都写一条拒绝审计。 */
  outboxComplete(messageId: string, claimedBy?: string): void {
    const now = new Date().toISOString();
    const result = claimedBy === undefined
      ? this.connection
        .prepare(
          "UPDATE outbox_messages SET state='DONE', claimed_by=NULL, claim_expires_at=NULL, updated_at=? WHERE message_id=? AND state<>'CLAIMED'",
        )
        .run(now, messageId)
      : this.connection
        .prepare(
          "UPDATE outbox_messages SET state='DONE', claimed_by=NULL, claim_expires_at=NULL, updated_at=? WHERE message_id=? AND state='CLAIMED' AND claimed_by=?",
        )
        .run(now, messageId, claimedBy);
    if (Number(result.changes) === 0) {
      this.audit(claimedBy ?? 'outbox', 'OUTBOX_LATE_RECEIPT_REJECTED', messageId, { claimedBy: claimedBy ?? null });
    }
  }

  /** EL06J：dispatch outbox 同步事务围栏。按 message_id+CLAIMED+本拍 claimed_by 用 FOR UPDATE 锁行；
   *  原持有者失效时零写 outbox、不记成功，只在本事务内补一条迟到审计。锁内只允许同步结算与审计，
   *  不允许 await/派发；结算原语必须恰好命中一次，否则抛错回滚（不得二次结算）。 */
  outboxSettleFenced(
    messageId: string,
    claimedBy: string,
    actorId: string,
    settle: (fence: {
      complete(): boolean;
      retry(error: string, nextAttemptAt: string): boolean;
      release(reason: string): boolean;
      dead(error: string): boolean;
      park(reason: string, nextAttemptAt: string): boolean;
      audit(actorId: string, action: string, target: string, details: Record<string, unknown>): void;
      emergencyBanBlockedAudit(
        actorId: string,
        runId: string,
        details: { appId: string; appVersion: string; state?: string; requestKind: 'dispatch'; reason: string },
      ): boolean;
    }) => void,
  ): boolean {
    let settled = false;
    this.transaction(() => {
      const locked = this.connection
        .prepare("SELECT message_id FROM outbox_messages WHERE message_id=? AND state='CLAIMED' AND claimed_by=? FOR UPDATE")
        .get(messageId, claimedBy) as { message_id?: unknown } | undefined;
      if (!locked) {
        this.audit(actorId, 'OUTBOX_LATE_RECEIPT_REJECTED', messageId, { claimedBy });
        return;
      }
      let writes = 0;
      const apply = (write: () => boolean): boolean => {
        if (writes > 0) throw new Error('OUTBOX_SETTLEMENT_DUPLICATE_WRITE');
        if (!write()) throw new Error('OUTBOX_SETTLEMENT_FENCE_MISMATCH');
        writes++;
        return true;
      };
      settle({
        complete: () => apply(() => deliveryOutbox.outboxCompleteFenced(this.connection, messageId, claimedBy)),
        retry: (error, nextAttemptAt) => apply(() => deliveryOutbox.outboxRetryFenced(this.connection, messageId, claimedBy, error, nextAttemptAt)),
        release: (reason) => apply(() => deliveryOutbox.outboxReleaseFenced(this.connection, messageId, claimedBy, reason)),
        dead: (error) => apply(() => deliveryOutbox.outboxDeadLetterFenced(this.connection, messageId, claimedBy, error)),
        park: (reason, nextAttemptAt) => apply(() => deliveryOutbox.outboxParkFenced(this.connection, messageId, claimedBy, reason, nextAttemptAt)),
        audit: (actor, action, target, details) => this.audit(actor, action, target, details),
        emergencyBanBlockedAudit: (actor, runId, details) => emergencyBanBlockedAuditInTransaction(
          this.connection,
          { runId, actor, details },
          (append) => this.audit(actor, append.action, append.target, append.details),
        ),
      });
      if (writes !== 1) throw new Error('OUTBOX_SETTLEMENT_MISSING_WRITE');
      settled = true;
    });
    return settled;
  }

  private recoveryEpoch(): number {
    const row = this.connection.prepare('SELECT installed_epoch FROM recovery_fence WHERE fence_id=1').get() as
      | { installed_epoch: string | number }
      | undefined;
    return row ? Number(row.installed_epoch) : 0;
  }

  // ── Knowledge capture outbox（ADR-0005 D2）────────────────────────────────
  knowledgeOutboxEnqueue(kind: string, eventId: string, payload: unknown, at: string): 'new' | 'existing' | 'done' {
    if (!parseKnowledgeCaseEvent(payload)) throw new PlatformError('KNOWLEDGE_CASE_PAYLOAD_INVALID');
    const messageId = `kcap:${kind}:${eventId}`;
    const result = this.connection
      .prepare(
        "INSERT INTO knowledge_capture_outbox(message_id,kind,event_id,state,attempts,next_attempt_at,payload,created_at,updated_at) VALUES(?,?,?,'PENDING',0,?,?,?,?) ON CONFLICT(message_id) DO NOTHING",
      )
      .run(messageId, kind, eventId, at, JSON.stringify(payload ?? null), at, at);
    if (Number(result.changes) === 1) return 'new';
    const row = this.connection.prepare('SELECT state FROM knowledge_capture_outbox WHERE message_id=?').get(messageId) as
      | { state: string }
      | undefined;
    return row && row.state === 'DONE' ? 'done' : 'existing';
  }

  knowledgeOutboxCounts(scope?: knowledgeTraining.CaptureScope): Record<string, number> {
    const { condition, args } = knowledgeTraining.captureFilter(scope);
    try {
      const rows = this.connection
        .prepare('SELECT state, COUNT(*) AS count FROM knowledge_capture_outbox WHERE TRUE' + condition + ' GROUP BY state')
        .all(...args) as Array<{ state: string; count: string | number }>;
      return Object.fromEntries(rows.map((row) => [String(row.state), Number(row.count)]));
    } catch {
      return {};
    }
  }

  // ── H03-03 项目经验账本 ───────────────────────────────────────────────────
  projectLedgerOpenIdempotent(input: {
    ledgerId: string;
    projectId: string;
    runId: string;
    inputRevision: string;
    entries: ProjectLedgerEntry[];
    createdBy: string;
    at: string;
  }): { record: ProjectLedgerRecord; created: boolean } {
    return this.transaction(() => {
      const existing = this.projectLedgerByRunRevision(input.runId, input.inputRevision);
      if (existing) {
        const sameEntries = existing.status !== 'OPEN' || existing.version !== 1
          ? true
          : canonical(existing.entries) === canonical(input.entries);
        const sameBody = existing.ledgerId === input.ledgerId
          && existing.projectId === input.projectId
          && existing.createdBy === input.createdBy
          && sameEntries;
        if (!sameBody) throw new PlatformError('IDEMPOTENCY_KEY_CONFLICT', input.ledgerId);
        return { record: existing, created: false };
      }
      const record: ProjectLedgerRecord = {
        ledgerId: input.ledgerId,
        projectId: input.projectId,
        runId: input.runId,
        inputRevision: input.inputRevision,
        status: 'OPEN',
        version: 1,
        entries: input.entries,
        createdBy: input.createdBy,
        createdAt: input.at,
        updatedAt: input.at,
      };
      this.connection
        .prepare(
          `INSERT INTO project_experience_ledgers(ledger_id,project_id,run_id,input_revision,status,version,body,created_by,created_at,updated_at)
           VALUES(?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          record.ledgerId, record.projectId, record.runId, record.inputRevision,
          record.status, record.version, encodeProjectLedger(record), record.createdBy,
          record.createdAt, record.updatedAt,
        );
      return { record, created: true };
    });
  }

  projectLedgerGet(ledgerId: string): ProjectLedgerRecord | undefined {
    const row = this.connection.prepare('SELECT * FROM project_experience_ledgers WHERE ledger_id=?').get(ledgerId) as
      | Record<string, unknown>
      | undefined;
    return row ? decodeProjectLedgerRow(row) : undefined;
  }

  projectLedgerByRunRevision(runId: string, inputRevision: string): ProjectLedgerRecord | undefined {
    const row = this.connection
      .prepare('SELECT * FROM project_experience_ledgers WHERE run_id=? AND input_revision=?')
      .get(runId, inputRevision) as Record<string, unknown> | undefined;
    return row ? decodeProjectLedgerRow(row) : undefined;
  }

  // ── H03-03 学习个案 ───────────────────────────────────────────────────────
  learningEpisodeOpenIdempotent(input: {
    episodeId: string;
    sourceEventId: string;
    contributor: string;
    projectionVersion: string;
    runId: string;
    pluginId: string;
    projectId?: string;
    budget: { max: number; used: number };
    at: string;
  }): { record: LearningEpisodeRecord; created: boolean } {
    return this.transaction(() => {
      const existing = this.learningEpisodeByEvent(input.sourceEventId, input.contributor, input.projectionVersion);
      if (existing) {
        const sameBody = existing.episodeId === input.episodeId
          && existing.runId === input.runId
          && existing.pluginId === input.pluginId
          && (existing.projectId ?? null) === (input.projectId ?? null)
          && canonical({ max: existing.budget.max }) === canonical({ max: input.budget.max });
        if (!sameBody) throw new PlatformError('IDEMPOTENCY_KEY_CONFLICT', input.episodeId);
        return { record: existing, created: false };
      }
      const record: LearningEpisodeRecord = {
        episodeId: input.episodeId,
        sourceEventId: input.sourceEventId,
        contributor: input.contributor,
        projectionVersion: input.projectionVersion,
        runId: input.runId,
        pluginId: input.pluginId,
        ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
        state: 'PENDING_ANALYSIS',
        budget: input.budget,
        claimEpoch: 0,
        createdAt: input.at,
        updatedAt: input.at,
      };
      this.connection
        .prepare(
          `INSERT INTO learning_episodes(episode_id,source_event_id,contributor,projection_version,run_id,plugin_id,project_id,state,budget,claim_epoch,created_at,updated_at)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          record.episodeId, record.sourceEventId, record.contributor, record.projectionVersion,
          record.runId, record.pluginId, record.projectId ?? null, record.state,
          canonical(record.budget), record.claimEpoch, record.createdAt, record.updatedAt,
        );
      return { record, created: true };
    });
  }

  learningEpisodeGet(episodeId: string): LearningEpisodeRecord | undefined {
    const row = this.connection.prepare('SELECT * FROM learning_episodes WHERE episode_id=?').get(episodeId) as
      | Record<string, unknown>
      | undefined;
    return row ? decodeLearningEpisodeRow(row) : undefined;
  }

  learningEpisodeByEvent(sourceEventId: string, contributor: string, projectionVersion: string): LearningEpisodeRecord | undefined {
    const row = this.connection
      .prepare('SELECT * FROM learning_episodes WHERE source_event_id=? AND contributor=? AND projection_version=?')
      .get(sourceEventId, contributor, projectionVersion) as Record<string, unknown> | undefined;
    return row ? decodeLearningEpisodeRow(row) : undefined;
  }

  /** 转发到 workCrud.workGet；合同说明见该文件同名函数。 */
  workGet(workId: string): WorkRecord | undefined {
    return workCrud.workGet(this.connection, workId);
  }

  /** 转发到 workCrud.workQuery；合同说明见该文件同名函数。 */
  workQuery(filter: { projectId?: string; projectIds?: string[]; appId?: string; batch?: string; workspaceId?: string;
    state?: WorkState; q?: string; assignee?: string | null }, cursor: string | null, limit: number): { items: WorkRecord[]; nextCursor: string | null } {
    return workCrud.workQuery(this.connection, filter, cursor, limit);
  }

  /** 转发到 workCrud.workUpdate；合同说明见该文件同名函数。 */
  workUpdate(work: WorkRecord, expectedRevision?: number): void {
    return workCrud.workUpdate(this.connection, work, expectedRevision);
  }

  /** 转发到 workCrud.workFacets；合同说明见该文件同名函数。 */
  workFacets(projectIds: string[] | null): WorkFacets {
    return workCrud.workFacets(this.connection, projectIds);
  }

  /** 转发到 workCrud.workCommentInsert；合同说明见该文件同名函数。 */
  workCommentInsert(input: WorkCommentInsertInput): WorkCommentRecord {
    return workCrud.workCommentInsert(this.connection, input);
  }

  /** 转发到 workCrud.workCommentsForWork；合同说明见该文件同名函数。 */
  workCommentsForWork(workId: string, limit = 100, offset = 0): WorkCommentPage {
    return workCrud.workCommentsForWork(this.connection, workId, limit, offset);
  }

  /** 转发到 workCrud.appGet；合同说明见该文件同名函数。 */
  appGet(appId: string, appVersion?: string): AppRecord | undefined {
    return workCrud.appGet(this.connection, appId, appVersion);
  }

  /** 转发到 workCrud.reviewGet；合同说明见该文件同名函数。 */
  reviewGet(reviewId: string): ReviewRecord | undefined {
    return workCrud.reviewGet(this.connection, reviewId);
  }

  /** 转发到 workCrud.reviewsForRun；合同说明见该文件同名函数。 */
  reviewsForRun(runId: string): ReviewRecord[] {
    return workCrud.reviewsForRun(this.connection, runId);
  }

  /** 转发到 workCrud.openReviewForRun；合同说明见该文件同名函数。 */
  openReviewForRun(runId: string): ReviewRecord | undefined {
    return workCrud.openReviewForRun(this.connection, runId);
  }

  /** 转发到 workCrud.reviewInsert；合同说明见该文件同名函数。 */
  reviewInsert(record: ReviewRecord): void {
    return workCrud.reviewInsert(this.connection, record);
  }

  /** 转发到 workCrud.reviewUpdate；合同说明见该文件同名函数。 */
  reviewUpdate(record: ReviewRecord, expectedRevision: number): boolean {
    return workCrud.reviewUpdate(this.connection, record, expectedRevision);
  }

  /** 转发到 workCrud.draftGet；合同说明见该文件同名函数。 */
  draftGet(workId: string, actorId: string): WorkDraftRecord {
    return workCrud.draftGet(this.connection, workId, actorId);
  }

  /** 转发到 workCrud.draftPut；合同说明见该文件同名函数。 */
  draftPut(workId: string, actorId: string, text: string, expectedRevision: number): WorkDraftRecord | null {
    return workCrud.draftPut(this.connection, workId, actorId, text, expectedRevision);
  }

  /** 转发到 runArtifacts.artifactInsert；合同说明见该文件同名函数。 */
  artifactInsert(runId: string, artifact: ArtifactRecord): void {
    return runArtifacts.artifactInsert(this.connection, runId, artifact);
  }

  /** 转发到 runArtifacts.artifacts；合同说明见该文件同名函数。 */
  artifacts(runId: string): ArtifactRecord[] {
    return runArtifacts.artifacts(this.connection, runId);
  }

  /** 转发到 runArtifacts.artifactCount；合同说明见该文件同名函数。 */
  artifactCount(): number {
    return runArtifacts.artifactCount(this.connection);
  }

  /** 转发到 runArtifacts.findingsReplace；合同说明见该文件同名函数。 */
  findingsReplace(runId: string, findings: RunFinding[]): void {
    return runArtifacts.findingsReplace(this.connection, runId, findings);
  }

  /** 转发到 runArtifacts.findings；合同说明见该文件同名函数。 */
  findings(runId: string): RunFinding[] {
    return runArtifacts.findings(this.connection, runId);
  }

  /** 转发到 runArtifacts.clinicalJudgmentsReplace；合同说明见该文件同名函数。 */
  clinicalJudgmentsReplace(runId: string, body: unknown): void {
    return runArtifacts.clinicalJudgmentsReplace(this.connection, runId, body);
  }

  /** 转发到 runArtifacts.clinicalJudgmentsGet；合同说明见该文件同名函数。 */
  clinicalJudgmentsGet(runId: string): unknown {
    return runArtifacts.clinicalJudgmentsGet(this.connection, runId);
  }

  /** 转发到 runArtifacts.insertReadReceipt；合同说明见该文件同名函数。 */
  insertReadReceipt(receipt: ReadReceipt): boolean {
    return runArtifacts.insertReadReceipt(this.connection, receipt);
  }

  /** 转发到 runArtifacts.readReceipts；合同说明见该文件同名函数。 */
  readReceipts(runId: string): ReadReceipt[] {
    return runArtifacts.readReceipts(this.connection, runId);
  }

  /** 转发到 runArtifacts.runList；合同说明见该文件同名函数。 */
  runList(appId: string | undefined, offset: number, limit: number, projectIds?: string[]): { items: RunRecord[]; total: number } {
    return runArtifacts.runList(this.connection, appId, offset, limit, projectIds);
  }

  /** 转发到 runArtifacts.runQuery；合同说明见该文件同名函数。 */
  runQuery(filter: { appId?: string; workId?: string; projectId?: string; projectIds?: string[]; state?: string; q?: string }, cursor: string | null, limit: number): { items: RunRecord[]; nextCursor: string | null } {
    return runArtifacts.runQuery(this.connection, filter, cursor, limit);
  }

  /** 转发到 runArtifacts.runCounts；合同说明见该文件同名函数。 */
  runCounts(): Record<string, number> {
    return runArtifacts.runCounts(this.connection);
  }

  /** 转发到 runArtifacts.runCountForProjectDay；合同说明见该文件同名函数。 */
  runCountForProjectDay(projectId: string, dayPrefix: string): number {
    return runArtifacts.runCountForProjectDay(this.connection, projectId, dayPrefix);
  }

  /** 转发到 runArtifacts.runSetResult；合同说明见该文件同名函数。 */
  runSetResult(runId: string, result: RunRecord['result']): void {
    return runArtifacts.runSetResult(this.connection, runId, result);
  }

  /** 转发到 runArtifacts.runMarkReconciled；合同说明见该文件同名函数。 */
  runMarkReconciled(runId: string, at: string): void {
    return runArtifacts.runMarkReconciled(this.connection, runId, at);
  }

  /** 转发到 runArtifacts.runEventsAfter；合同说明见该文件同名函数。 */
  runEventsAfter(runId: string, after: number, limit: number): Array<{ sequence: number; revision: number; event: unknown; actor: string; createdAt: string }> {
    return runArtifacts.runEventsAfter(this.connection, runId, after, limit);
  }

  /** 转发到 runArtifacts.queuedRuns；合同说明见该文件同名函数。 */
  queuedRuns(limit: number): RunRecord[] {
    return runArtifacts.queuedRuns(this.connection, limit);
  }

  /** 转发到 runArtifacts.runCommandList；合同说明见该文件同名函数。 */
  runCommandList(runId: string): RunCommandMessage[] {
    return runArtifacts.runCommandList(this.connection, runId);
  }

  /** 转发到 deliveryOutbox.outboxForRun；合同说明见该文件同名函数。 */
  outboxForRun(runId: string): OutboxMessage | undefined {
    return deliveryOutbox.outboxForRun(this.connection, runId);
  }

  /** 转发到 deliveryOutbox.outboxRetry；合同说明见该文件同名函数。 */
  outboxRetry(messageId: string, error: string, nextAttemptAt: string): void {
    return deliveryOutbox.outboxRetry(this.connection, messageId, error, nextAttemptAt);
  }

  /** 转发到 deliveryOutbox.outboxRelease；合同说明见该文件同名函数。 */
  outboxRelease(messageId: string, reason: string): void {
    return deliveryOutbox.outboxRelease(this.connection, messageId, reason);
  }

  /** 转发到 deliveryOutbox.outboxDeadLetter；合同说明见该文件同名函数。 */
  outboxDeadLetter(messageId: string, error: string): void {
    return deliveryOutbox.outboxDeadLetter(this.connection, messageId, error);
  }

  /** 转发到 deliveryOutbox.outboxRearmByLastError；合同说明见该文件同名函数。 */
  outboxRearmByLastError(lastError: string, limit = 100): number {
    return deliveryOutbox.outboxRearmByLastError(this.connection, lastError, limit);
  }

  /** 转发到 deliveryOutbox.outboxPark；合同说明见该文件同名函数。 */
  outboxPark(messageId: string, reason: string, nextAttemptAt: string): boolean {
    return deliveryOutbox.outboxPark(this.connection, messageId, reason, nextAttemptAt);
  }

  /** 转发到 deliveryOutbox.outboxCounts；合同说明见该文件同名函数。 */
  outboxCounts(): Record<string, number> {
    return deliveryOutbox.outboxCounts(this.connection);
  }

  /** 转发到 deliveryOutbox.spawnPermitGrant；合同说明见该文件同名函数。 */
  spawnPermitGrant(value: { permitId: string; runId: string; launchId: string; fencingToken: number; grantedAt: string }): void {
    return deliveryOutbox.spawnPermitGrant(this.connection, value);
  }

  /** 转发到 deliveryOutbox.spawnPermit；合同说明见该文件同名函数。 */
  spawnPermit(launchId: string): SpawnPermit | undefined {
    return deliveryOutbox.spawnPermit(this.connection, launchId);
  }

  /** 转发到 deliveryOutbox.spawnPermitForRun；合同说明见该文件同名函数。 */
  spawnPermitForRun(runId: string): SpawnPermit | undefined {
    return deliveryOutbox.spawnPermitForRun(this.connection, runId);
  }

  /** 转发到 deliveryOutbox.spawnPermitConsume；合同说明见该文件同名函数。 */
  spawnPermitConsume(launchId: string, at: string): boolean {
    return deliveryOutbox.spawnPermitConsume(this.connection, launchId, at);
  }

  /** 转发到 deliveryOutbox.spawnPermitRevoke；合同说明见该文件同名函数。 */
  spawnPermitRevoke(launchId: string, at: string, reason: string): boolean {
    return deliveryOutbox.spawnPermitRevoke(this.connection, launchId, at, reason);
  }

  /** 转发到 deliveryOutbox.spawnPermitAbort；合同说明见该文件同名函数。 */
  spawnPermitAbort(launchId: string, at: string, reason: string): boolean {
    return deliveryOutbox.spawnPermitAbort(this.connection, launchId, at, reason);
  }

  /** 转发到 deliveryOutbox.spawnPermitExpire；合同说明见该文件同名函数。 */
  spawnPermitExpire(launchId: string, at: string, reason: string): boolean {
    return deliveryOutbox.spawnPermitExpire(this.connection, launchId, at, reason);
  }

  /** 带租户的入队走 command-queue 的意图判定（同键重复兼容、异摘要/异 hash 明确抛冲突），
   *  无租户的旧口径仍走 deliveryOutbox；UNKNOWN（幂等键缺失，行以 DEAD+UNKNOWN 阻塞同实体）
   *  对旧契约折算为 DUPLICATE——无可派发的新消息。 */
  runCommandEnqueue(record: RunCommandRecord): 'ENQUEUED' | 'DUPLICATE' {
    if (record.tenantId !== undefined) {
      const verdict = this.transaction(() => commandQueueEnqueue(this.connection, record.tenantId as string, record));
      return verdict.status === 'ENQUEUED' ? 'ENQUEUED' : 'DUPLICATE';
    }
    return deliveryOutbox.runCommandEnqueue(this.connection, record);
  }

  /** 转发到 commandQueue.commandQueueEnqueue；合同说明见该文件同名函数（冲突抛
   *  RUN_COMMAND_INTENT_CONFLICT）。 */
  commandQueueEnqueue(tenantId: string, record: RunCommandRecord): CommandQueueVerdict {
    return this.transaction(() => commandQueueEnqueue(this.connection, tenantId, record));
  }

  /** 转发到 commandQueue.commandQueueDue；合同说明见该文件同名函数（实体串行单源）。只读。 */
  commandQueueDue(now: string, limit: number): RunCommandMessage[] {
    return commandQueueDue(this.connection, now, limit);
  }

  /** 转发到 commandQueue.commandQueueClaim；合同说明见该文件同名函数（行锁 + 部分唯一索引）。 */
  commandQueueClaim(
    messageId: string,
    claimedBy: string,
    now: string,
    leaseMs: number,
  ): RunCommandMessage | undefined {
    return this.transaction(() => commandQueueClaim(this.connection, messageId, claimedBy, now, leaseMs));
  }

  /** 转发到 commandQueue.commandQueueSettle；合同说明见该文件同名函数（APPLIED/SAME 结 DONE）。 */
  commandQueueSettle(messageId: string, claimEpoch: number, effectResult: 'APPLIED' | 'SAME'): boolean {
    return this.transaction(() => commandQueueSettle(this.connection, messageId, claimEpoch, effectResult));
  }

  /** 转发到 commandQueue.commandQueueReclaimExpired；合同说明见该文件同名函数（按效果结果结算）。 */
  commandQueueReclaimExpired(now: string): CommandQueueReclaimResult {
    return this.transaction(() => commandQueueReclaimExpired(this.connection, now));
  }

  /** 转发到 deliveryOutbox.runCommandDead；合同说明见该文件同名函数。 */
  runCommandDead(kind: string, limit: number): RunCommandMessage[] {
    return deliveryOutbox.runCommandDead(this.connection, kind, limit);
  }

  /** 转发到 deliveryOutbox.usageReportInsert；合同说明见该文件同名函数。 */
  usageReportInsert(record: UsageReportRecord): 'INSERTED' | 'SAME' | 'CONFLICT' {
    return deliveryOutbox.usageReportInsert(this.connection, record);
  }

  /** 转发到 deliveryOutbox.usageReportsForWork；合同说明见该文件同名函数。 */
  usageReportsForWork(workId: string): UsageReportRecord[] {
    return deliveryOutbox.usageReportsForWork(this.connection, workId);
  }

  /** 转发到 deliveryOutbox.usageReportsForProject；合同说明见该文件同名函数。 */
  usageReportsForProject(projectId: string, limit = 500, offset = 0): UsageReportRecord[] {
    return deliveryOutbox.usageReportsForProject(this.connection, projectId, limit, offset);
  }

  /** 转发到 deliveryOutbox.packagesByState；合同说明见该文件同名函数。 */
  packagesByState(state: DeliveryPackageRecord['state'], limit = 200): DeliveryPackageRecord[] {
    return deliveryOutbox.packagesByState(this.connection, state, limit);
  }

  /** 转发到 deliveryOutbox.packagesForRuns；合同说明见该文件同名函数。 */
  packagesForRuns(runIds: readonly string[]): DeliveryPackageRecord[] {
    return deliveryOutbox.packagesForRuns(this.connection, runIds);
  }

  /** 转发到 formationDecision.formationInsert；合同说明见该文件同名函数。 */
  formationInsert(formation: FormationRecord, steps: readonly FormationStepRecord[]): void {
    return formationDecision.formationInsert(this.connection, formation, steps);
  }

  /** 转发到 formationDecision.formationStepsList；合同说明见该文件同名函数。 */
  formationStepsList(formationId: string): FormationStepRecord[] {
    return formationDecision.formationStepsList(this.connection, formationId);
  }

  /** 转发到 formationDecision.formationGet；合同说明见该文件同名函数。
   *  options.lockSteps（可选，默认不传/false 不加锁、零额外查询）：要求当前已在绑定事务内
   *  （transactionDepth>0，与 transaction()/audit() 同判据），否则显式抛错；随后同连接参数化
   *  按 step_id 固定序对该队形 formation_steps 命中行取行锁后再读——只锁 WHERE 命中的步骤
   *  行，不锁全表；查询同步执行、不跨 await，锁随外层事务提交/回滚释放。
   *  true 取 FOR SHARE 共享锁；'update' 取 FOR UPDATE 排他锁（供建单认领事务在取审计锁前
   *  先锁步骤，避免两个并发泵共享锁升级死锁）。空/缺步骤不在此拒绝，由调用者拒绝。 */
  formationGet(formationId: string, options?: { lockSteps?: boolean | 'update' }): FormationSnapshot | undefined {
    if (options?.lockSteps) {
      if (this.transactionDepth <= 0) {
        throw new Error('formationGet(lockSteps) requires an active transaction on this store');
      }
      // lockClause 只取本方法内部的固定字面量（'update'→FOR UPDATE，其余→FOR SHARE），无任何外部输入参与拼接。
      const lockClause = options.lockSteps === 'update' ? 'FOR UPDATE' : 'FOR SHARE';
      this.connection
        .prepare(`SELECT step_id FROM formation_steps WHERE formation_id=? ORDER BY step_id ${lockClause}`)
        .all(formationId);
    }
    return formationDecision.formationGet(this.connection, formationId);
  }

  /** 转发到 formationDecision.formationLatestByWork；合同说明见该文件同名函数。 */
  formationLatestByWork(workId: string): FormationSnapshot | undefined {
    return formationDecision.formationLatestByWork(this.connection, workId);
  }

  /** 转发到 formationDecision.formationListActive；合同说明见该文件同名函数。 */
  formationListActive(): FormationSnapshot[] {
    return formationDecision.formationListActive(this.connection);
  }

  /** 转发到 formationDecision.formationStepUpdate；合同说明见该文件同名函数。 */
  formationStepUpdate(formationId: string, stepId: string, patch: FormationStepPatch): boolean {
    return formationDecision.formationStepUpdate(this.connection, formationId, stepId, patch);
  }

  /** 转发到 formationDecision.formationHandoffAppend；合同说明见该文件同名函数。 */
  formationHandoffAppend(handoff: FormationHandoffRecord): void {
    return formationDecision.formationHandoffAppend(this.connection, handoff);
  }

  /** 转发到 formationDecision.formationAttemptInsert；合同说明见该文件同名函数。 */
  formationAttemptInsert(record: FormationStepAttemptRecord): void {
    return formationDecision.formationAttemptInsert(this.connection, record);
  }

  /** 转发到 formationDecision.formationAttemptSettle；合同说明见该文件同名函数。 */
  formationAttemptSettle(formationId: string, stepId: string, attempt: number, outcome: FormationAttemptOutcome, settledAt: string): boolean {
    return formationDecision.formationAttemptSettle(this.connection, formationId, stepId, attempt, outcome, settledAt);
  }

  /** 转发到 formationDecision.formationAttemptByRun；合同说明见该文件同名函数。 */
  formationAttemptByRun(runId: string): FormationStepAttemptRecord | undefined {
    return formationDecision.formationAttemptByRun(this.connection, runId);
  }

  /** 转发到 formationDecision.decisionPolicyPut；合同说明见该文件同名函数。 */
  decisionPolicyPut(record: DecisionPolicyRecord): void {
    return formationDecision.decisionPolicyPut(this.connection, record);
  }

  /** 转发到 formationDecision.decisionPolicyGetActive；合同说明见该文件同名函数。 */
  decisionPolicyGetActive(scope: DecisionPolicyScope, scenarioId?: string): DecisionPolicyRecord | undefined {
    return formationDecision.decisionPolicyGetActive(this.connection, scope, scenarioId);
  }

  /** 转发到 formationDecision.decisionAuditAppend；合同说明见该文件同名函数。 */
  decisionAuditAppend(record: DecisionAuditRecord): number {
    return formationDecision.decisionAuditAppend(this.connection, record);
  }

  /** 转发到 formationDecision.decisionAuditLatestForRun；合同说明见该文件同名函数。 */
  decisionAuditLatestForRun(runId: string, action: string): DecisionAuditRecord | undefined {
    return formationDecision.decisionAuditLatestForRun(this.connection, runId, action);
  }

  /** 转发到 formationDecision.decisionPolicyForScenario；合同说明见该文件同名函数。 */
  decisionPolicyForScenario(scenarioId: string): DecisionPolicy | undefined {
    return formationDecision.decisionPolicyForScenario(this.connection, scenarioId);
  }

  /** 转发到 formationDecision.decisionPackageGet；合同说明见该文件同名函数。 */
  decisionPackageGet(packageId: string): DecisionPackageRecord | undefined {
    return formationDecision.decisionPackageGet(this.connection, packageId);
  }

  /** 转发到 formationDecision.decisionPackageListByRun；合同说明见该文件同名函数。 */
  decisionPackageListByRun(runId: string): DecisionPackageRecord[] {
    return formationDecision.decisionPackageListByRun(this.connection, runId);
  }

  /** 转发到 formationDecision.decisionPackageQuery；合同说明见该文件同名函数。 */
  decisionPackageQuery(query: DecisionPackageQuery): DecisionPackagePage {
    return formationDecision.decisionPackageQuery(this.connection, query);
  }

  /** 转发到 formationDecision.decisionPackageListForAssignee；合同说明见该文件同名函数。 */
  decisionPackageListForAssignee(assignee: string, limit: number, offset: number): DecisionPackagePage {
    return formationDecision.decisionPackageListForAssignee(this.connection, assignee, limit, offset);
  }

  /** 转发到 autonomyAttempts.attemptInsert；合同说明见该文件同名函数。 */
  attemptInsert(attempt: LaunchAttempt): void {
    return autonomyAttempts.attemptInsert(this.connection, attempt);
  }

  /** 转发到 autonomyAttempts.attemptSetProcess；合同说明见该文件同名函数。 */
  attemptSetProcess(launchId: string, process: {
  pid?: number;
  identity?: string;
  mode?: 'in-process' | 'child-process';
  domainControlPath?: string;
}): void {
    return autonomyAttempts.attemptSetProcess(this.connection, launchId, process);
  }

  /** 转发到 autonomyAttempts.attemptGet；合同说明见该文件同名函数。 */
  attemptGet(launchId: string): LaunchAttempt | undefined {
    return autonomyAttempts.attemptGet(this.connection, launchId);
  }

  /** 转发到 autonomyAttempts.attemptUpdate；合同说明见该文件同名函数。 */
  attemptUpdate(launchId: string, state: AttemptState, detail?: string): void {
    return autonomyAttempts.attemptUpdate(this.connection, launchId, state, detail);
  }

  /** 转发到 autonomyAttempts.attemptSetLease；合同说明见该文件同名函数。 */
  attemptSetLease(launchId: string, owner: string, expiresAt: string): boolean {
    return autonomyAttempts.attemptSetLease(this.connection, launchId, owner, expiresAt);
  }

  /** 转发到 autonomyAttempts.attemptHeartbeat；合同说明见该文件同名函数。 */
  attemptHeartbeat(launchId: string, owner: string, expiresAt: string): boolean {
    return autonomyAttempts.attemptHeartbeat(this.connection, launchId, owner, expiresAt);
  }

  /** 转发到 autonomyAttempts.attemptClearLease；合同说明见该文件同名函数。 */
  attemptClearLease(launchId: string): void {
    return autonomyAttempts.attemptClearLease(this.connection, launchId);
  }

  /** 转发到 autonomyAttempts.attemptSetExitProven；合同说明见该文件同名函数。 */
  attemptSetExitProven(launchId: string, proven: boolean): void {
    return autonomyAttempts.attemptSetExitProven(this.connection, launchId, proven);
  }

  /** 转发到 autonomyAttempts.attemptExitProven；合同说明见该文件同名函数。 */
  attemptExitProven(launchId: string): boolean | null {
    return autonomyAttempts.attemptExitProven(this.connection, launchId);
  }

  /** 转发到 autonomyAttempts.attemptUpdateOpenByRun；合同说明见该文件同名函数。 */
  attemptUpdateOpenByRun(runId: string, state: AttemptState, detail: string): void {
    return autonomyAttempts.attemptUpdateOpenByRun(this.connection, runId, state, detail);
  }

  /** 转发到 autonomyAttempts.attempts；合同说明见该文件同名函数。 */
  attempts(runId: string): LaunchAttempt[] {
    return autonomyAttempts.attempts(this.connection, runId);
  }

  /** 转发到 autonomyAttempts.expiredAttempts；合同说明见该文件同名函数。 */
  expiredAttempts(now: string, limit = 100): LaunchAttempt[] {
    return autonomyAttempts.expiredAttempts(this.connection, now, limit);
  }

  /** 转发到 autonomyAttempts.openAttempts；合同说明见该文件同名函数。 */
  openAttempts(limit = 100): LaunchAttempt[] {
    return autonomyAttempts.openAttempts(this.connection, limit);
  }

  /** 转发到 autonomyAttempts.activeRunCountForProject；合同说明见该文件同名函数。 */
  activeRunCountForProject(projectId: string): number {
    return autonomyAttempts.activeRunCountForProject(this.connection, projectId);
  }

  /** 转发到 autonomyAttempts.activeRunForWork；合同说明见该文件同名函数。 */
  activeRunForWork(workId: string): RunRecord | undefined {
    return autonomyAttempts.activeRunForWork(this.connection, workId);
  }

  /** 转发到 autonomyAttempts.pendingInteractions；合同说明见该文件同名函数。 */
  pendingInteractions(limit = 200): InteractionRecord[] {
    return autonomyAttempts.pendingInteractions(this.connection, limit);
  }

  /** 转发到 autonomyAttempts.openReviews；合同说明见该文件同名函数。 */
  openReviews(limit = 200): ReviewRecord[] {
    return autonomyAttempts.openReviews(this.connection, limit);
  }

  /** 转发到 autonomyAttempts.globalStopGet；合同说明见该文件同名函数。 */
  globalStopGet(): GlobalStopRecord {
    return autonomyAttempts.globalStopGet(this.connection);
  }

  /** 转发到 autonomyAttempts.recoveryFenceRead；合同说明见该文件同名函数。 */
  recoveryFenceRead(): RecoveryFenceState | undefined {
    return autonomyAttempts.recoveryFenceRead(this.connection);
  }

  /** 转发到 autonomyAttempts.orchestrationPlanInsert；合同说明见该文件同名函数。 */
  orchestrationPlanInsert(record: OrchestrationPlanRecord): void {
    return autonomyAttempts.orchestrationPlanInsert(this.connection, record);
  }

  /** 转发到 autonomyAttempts.orchestrationPlanGet；合同说明见该文件同名函数。 */
  orchestrationPlanGet(planId: string, version: number): OrchestrationPlanRecord | undefined {
    return autonomyAttempts.orchestrationPlanGet(this.connection, planId, version);
  }

  /** 转发到 autonomyAttempts.orchestrationPlanActive；合同说明见该文件同名函数。 */
  orchestrationPlanActive(workId: string): OrchestrationPlanRecord | undefined {
    return autonomyAttempts.orchestrationPlanActive(this.connection, workId);
  }

  /** 转发到 autonomyAttempts.orchestrationPlanList；合同说明见该文件同名函数。 */
  orchestrationPlanList(workId: string): OrchestrationPlanRecord[] {
    return autonomyAttempts.orchestrationPlanList(this.connection, workId);
  }

  /** 转发到 autonomyAttempts.orchestrationPlanStatusSet；合同说明见该文件同名函数。 */
  orchestrationPlanStatusSet(planId: string, version: number, status: OrchestrationPlanStatus, expected: OrchestrationPlanStatus): boolean {
    return autonomyAttempts.orchestrationPlanStatusSet(this.connection, planId, version, status, expected);
  }

  /** 转发到 autonomyAttempts.projectLedgersByProject；合同说明见该文件同名函数。 */
  projectLedgersByProject(projectId: string): ProjectLedgerRecord[] {
    return autonomyAttempts.projectLedgersByProject(this.connection, projectId);
  }

  /** 转发到 autonomyAttempts.projectLedgerAdvance；合同说明见该文件同名函数。 */
  projectLedgerAdvance(ledgerId: string, expectedVersion: number, next: { status: ProjectLedgerState; entries?: ProjectLedgerEntry[]; reviewedBy?: string; at: string }): ProjectLedgerRecord | null {
    return autonomyAttempts.projectLedgerAdvance(this.connection, ledgerId, expectedVersion, next);
  }

  /** 转发到 knowledgeTraining.knowledgeOutboxClaim；合同说明见该文件同名函数。 */
  knowledgeOutboxClaim(nowIso: string, limit: number, claimTtlMs: number, scope?: knowledgeTraining.CaptureScope): KnowledgeOutboxMessage[] {
    return knowledgeTraining.knowledgeOutboxClaim(this.connection, nowIso, limit, claimTtlMs, scope);
  }

  /** 转发到 knowledgeTraining.knowledgeOutboxComplete；合同说明见该文件同名函数。 */
  knowledgeOutboxComplete(messageId: string, claimToken: string | undefined): boolean {
    return knowledgeTraining.knowledgeOutboxComplete(this.connection, messageId, claimToken);
  }

  /** 转发到 knowledgeTraining.knowledgeOutboxRetry；合同说明见该文件同名函数。 */
  knowledgeOutboxRetry(messageId: string, claimToken: string | undefined, error: string, nextAttemptAt: string): boolean {
    return knowledgeTraining.knowledgeOutboxRetry(this.connection, messageId, claimToken, error, nextAttemptAt);
  }

  // ── EL-11 临床纠错（correction_previews / clinical_corrections / correction_receipts /
  //    correction_audit / correction_target_versions / correction_decision_outbox；合同说明见
  //    store/clinical-corrections.ts 同名函数；确认四写由 transaction 包成单事务）────────────

  clinicalCorrectionPreviewInsert(row: CorrectionPreviewStoredRow): void {
    this.transaction(() => clinicalCorrections.clinicalCorrectionPreviewInsert(this.connection, row));
  }

  clinicalCorrectionPreviewGet(previewId: string): CorrectionPreviewStoredRow | undefined {
    return clinicalCorrections.clinicalCorrectionPreviewGet(this.connection, previewId);
  }

  clinicalCorrectionTargetVersionGet(key: Parameters<typeof clinicalCorrections.clinicalCorrectionTargetVersionGet>[1]): ReturnType<typeof clinicalCorrections.clinicalCorrectionTargetVersionGet> {
    return clinicalCorrections.clinicalCorrectionTargetVersionGet(this.connection, key);
  }

  clinicalCorrectionTargetVersionSet(key: Parameters<typeof clinicalCorrections.clinicalCorrectionTargetVersionSet>[1], version: Parameters<typeof clinicalCorrections.clinicalCorrectionTargetVersionSet>[2], at: string): void {
    clinicalCorrections.clinicalCorrectionTargetVersionSet(this.connection, key, version, at);
  }

  clinicalCorrectionTargetVersionEnsure(key: Parameters<typeof clinicalCorrections.clinicalCorrectionTargetVersionEnsure>[1], version: Parameters<typeof clinicalCorrections.clinicalCorrectionTargetVersionEnsure>[2], at: string): void {
    clinicalCorrections.clinicalCorrectionTargetVersionEnsure(this.connection, key, version, at);
  }

  /** 确认原子写：纠错记录 + 唯一幂等回执 + 审计 + 决策证据 outbox（显式 PENDING）单事务。 */
  clinicalCorrectionConfirmAtomic(input: CorrectionConfirmPgInput): CorrectionConfirmPgOutcome {
    return this.transaction(() => clinicalCorrections.clinicalCorrectionConfirmAtomic(this.connection, input));
  }

  clinicalCorrectionGet(correctionId: string): ReturnType<typeof clinicalCorrections.clinicalCorrectionGet> {
    return clinicalCorrections.clinicalCorrectionGet(this.connection, correctionId);
  }

  clinicalCorrectionList(): ReturnType<typeof clinicalCorrections.clinicalCorrectionList> {
    return clinicalCorrections.clinicalCorrectionList(this.connection);
  }

  clinicalCorrectionReceiptGet(receiptId: string): ReturnType<typeof clinicalCorrections.clinicalCorrectionReceiptGet> {
    return clinicalCorrections.clinicalCorrectionReceiptGet(this.connection, receiptId);
  }

  clinicalCorrectionReceiptGetByIdempotencyKey(idempotencyKey: string): ReturnType<typeof clinicalCorrections.clinicalCorrectionReceiptGetByIdempotencyKey> {
    return clinicalCorrections.clinicalCorrectionReceiptGetByIdempotencyKey(this.connection, idempotencyKey);
  }

  clinicalCorrectionReceiptList(): ReturnType<typeof clinicalCorrections.clinicalCorrectionReceiptList> {
    return clinicalCorrections.clinicalCorrectionReceiptList(this.connection);
  }

  clinicalCorrectionEffectView(): ReturnType<typeof clinicalCorrections.clinicalCorrectionEffectView> {
    return clinicalCorrections.clinicalCorrectionEffectView(this.connection);
  }

  clinicalCorrectionAuditAppend(row: CorrectionAuditAppendInput): void {
    clinicalCorrections.clinicalCorrectionAuditAppend(this.connection, row);
  }

  clinicalCorrectionAuditList(): ReturnType<typeof clinicalCorrections.clinicalCorrectionAuditList> {
    return clinicalCorrections.clinicalCorrectionAuditList(this.connection);
  }

  clinicalCorrectionDecisionOutboxClaim(
    nowIso: string, limit: number, claimTtlMs: number, ownerRef?: string,
  ): readonly CorrectionDecisionOutboxMessage[] {
    return clinicalCorrections.clinicalCorrectionDecisionOutboxClaim(this.connection, nowIso, limit, claimTtlMs, ownerRef);
  }

  clinicalCorrectionDecisionOutboxComplete(messageId: string, claimedBy: string, claimToken: string): void {
    clinicalCorrections.clinicalCorrectionDecisionOutboxComplete(this.connection, messageId, claimedBy, claimToken);
  }

  clinicalCorrectionDecisionOutboxRetry(messageId: string, claimedBy: string, claimToken: string, error: string, nextAttemptAt: string): void {
    clinicalCorrections.clinicalCorrectionDecisionOutboxRetry(this.connection, messageId, claimedBy, claimToken, error, nextAttemptAt);
  }

  clinicalCorrectionDecisionOutboxCounts(): ReturnType<typeof clinicalCorrections.clinicalCorrectionDecisionOutboxCounts> {
    return clinicalCorrections.clinicalCorrectionDecisionOutboxCounts(this.connection);
  }

  // ── CR04：认领/SLA/重开持久化委托（合同说明见 store/clinical-corrections.ts 同名函数）──────

  clinicalCorrectionClaimEnsure(correctionId: string, projectId: string, createdAt: string): void {
    clinicalCorrections.clinicalCorrectionClaimEnsure(this.connection, correctionId, projectId, createdAt);
  }

  clinicalCorrectionUnclaimedView(): ReturnType<typeof clinicalCorrections.clinicalCorrectionUnclaimedView> {
    return clinicalCorrections.clinicalCorrectionUnclaimedView(this.connection);
  }

  clinicalCorrectionClaimReopen(input: Parameters<typeof clinicalCorrections.clinicalCorrectionClaimReopen>[1]): ReturnType<typeof clinicalCorrections.clinicalCorrectionClaimReopen> {
    return clinicalCorrections.clinicalCorrectionClaimReopen(this.connection, input);
  }

  clinicalCorrectionAttemptsOf(correctionId: string): ReturnType<typeof clinicalCorrections.clinicalCorrectionAttemptsOf> {
    return clinicalCorrections.clinicalCorrectionAttemptsOf(this.connection, correctionId);
  }

  clinicalCorrectionIntakeAuditList(): ReturnType<typeof clinicalCorrections.clinicalCorrectionIntakeAuditList> {
    return clinicalCorrections.clinicalCorrectionIntakeAuditList(this.connection);
  }

  /** E5/CR07：SLA 原子去重占位委托；合同说明见 store/clinical-corrections.ts 同名函数。 */
  clinicalCorrectionSlaAlertInsertAtomic(input: CorrectionSlaAlertDedupeInput): boolean {
    return clinicalCorrections.clinicalCorrectionSlaAlertInsertAtomic(this.connection, input);
  }

  /** EL-11 PG 纠错存储端口视图（供 createCorrectionPgLedger 装配；非 PG 替身无这些成员）。 */
  get clinicalCorrectionPgPort(): ClinicalCorrectionPgStorePort {
    const store = this;
    return {
      transaction: (action) => store.transaction(action),
      clinicalCorrectionPreviewInsert: (row) => store.clinicalCorrectionPreviewInsert(row),
      clinicalCorrectionPreviewGet: (previewId) => store.clinicalCorrectionPreviewGet(previewId),
      clinicalCorrectionTargetVersionGet: (key) => store.clinicalCorrectionTargetVersionGet(key),
      clinicalCorrectionTargetVersionSet: (key, version, at) => store.clinicalCorrectionTargetVersionSet(key, version, at),
      clinicalCorrectionTargetVersionEnsure: (key, version, at) => store.clinicalCorrectionTargetVersionEnsure(key, version, at),
      clinicalCorrectionConfirmAtomic: (input) => store.clinicalCorrectionConfirmAtomic(input),
      clinicalCorrectionGet: (correctionId) => store.clinicalCorrectionGet(correctionId),
      clinicalCorrectionList: () => store.clinicalCorrectionList(),
      clinicalCorrectionReceiptGet: (receiptId) => store.clinicalCorrectionReceiptGet(receiptId),
      clinicalCorrectionReceiptGetByIdempotencyKey: (idempotencyKey) => store.clinicalCorrectionReceiptGetByIdempotencyKey(idempotencyKey),
      clinicalCorrectionReceiptList: () => store.clinicalCorrectionReceiptList(),
      clinicalCorrectionEffectView: () => store.clinicalCorrectionEffectView(),
      clinicalCorrectionAuditAppend: (row) => store.clinicalCorrectionAuditAppend(row),
      clinicalCorrectionAuditList: () => store.clinicalCorrectionAuditList(),
      clinicalCorrectionClaimEnsure: (correctionId, projectId, createdAt) => store.clinicalCorrectionClaimEnsure(correctionId, projectId, createdAt),
      clinicalCorrectionUnclaimedView: () => store.clinicalCorrectionUnclaimedView(),
      clinicalCorrectionClaimReopen: (input) => store.clinicalCorrectionClaimReopen(input),
      clinicalCorrectionAttemptsOf: (correctionId) => store.clinicalCorrectionAttemptsOf(correctionId),
      clinicalCorrectionIntakeAuditList: () => store.clinicalCorrectionIntakeAuditList(),
      clinicalCorrectionSlaAlertInsertAtomic: (input) => store.clinicalCorrectionSlaAlertInsertAtomic(input),
    };
  }

  /** 转发到 knowledgeTraining.knowledgeOutboxDeadLetter；合同说明见该文件同名函数。 */
  knowledgeOutboxDeadLetter(messageId: string, claimToken: string | undefined, error: string): boolean {
    return knowledgeTraining.knowledgeOutboxDeadLetter(this.connection, messageId, claimToken, error);
  }

  /** 转发到 knowledgeTraining.knowledgeOutboxReplayDead；合同说明见该文件同名函数。 */
  knowledgeOutboxReplayDead(nowIso: string, scope?: knowledgeTraining.CaptureScope): number {
    return knowledgeTraining.knowledgeOutboxReplayDead(this.connection, nowIso, scope);
  }

  /** 转发到 knowledgeTraining.knowledgeUsageEnqueue；合同说明见该文件同名函数。 */
  knowledgeUsageEnqueue(value: { messageId: string; runId: string; payload: unknown; at: string }): void {
    return knowledgeTraining.knowledgeUsageEnqueue(this.connection, value);
  }

  /** 转发到 knowledgeTraining.knowledgeUsageReclaimStale；合同说明见该文件同名函数。 */
  knowledgeUsageReclaimStale(nowIso: string): number {
    return knowledgeTraining.knowledgeUsageReclaimStale(this.connection, nowIso);
  }

  /** 转发到 knowledgeTraining.knowledgeUsageClaim；合同说明见该文件同名函数。 */
  knowledgeUsageClaim(nowIso: string, limit: number, claimTtlMs: number): Array<{ messageId: string; runId: string; payload: string; attempts: number; claimToken: string }> {
    return knowledgeTraining.knowledgeUsageClaim(this.connection, nowIso, limit, claimTtlMs);
  }

  /** 转发到 knowledgeTraining.knowledgeUsageComplete；合同说明见该文件同名函数。 */
  knowledgeUsageComplete(messageId: string, claimToken: string, at: string): void {
    return knowledgeTraining.knowledgeUsageComplete(this.connection, messageId, claimToken, at);
  }

  /** 转发到 knowledgeTraining.knowledgeUsageRetry；合同说明见该文件同名函数。 */
  knowledgeUsageRetry(messageId: string, claimToken: string, error: string, nextAttemptAt: string, at: string): void {
    return knowledgeTraining.knowledgeUsageRetry(this.connection, messageId, claimToken, error, nextAttemptAt, at);
  }

  /** 转发到 knowledgeTraining.knowledgeUsageDeadLetter；合同说明见该文件同名函数。 */
  knowledgeUsageDeadLetter(messageId: string, claimToken: string, error: string, at: string): void {
    return knowledgeTraining.knowledgeUsageDeadLetter(this.connection, messageId, claimToken, error, at);
  }

  /** 转发到 knowledgeTraining.evaluationSetGet；合同说明见该文件同名函数。 */
  evaluationSetGet(evaluationSetId: string): EvaluationSetRecord | undefined {
    return knowledgeTraining.evaluationSetGet(this.connection, evaluationSetId);
  }

  /** 转发到 knowledgeTraining.evaluationSetsByApp；合同说明见该文件同名函数。 */
  evaluationSetsByApp(appId: string | undefined): EvaluationSetRecord[] {
    return knowledgeTraining.evaluationSetsByApp(this.connection, appId);
  }

  /** 转发到 knowledgeTraining.evaluationSetInsert；合同说明见该文件同名函数。 */
  evaluationSetInsert(record: EvaluationSetRecord): void {
    return knowledgeTraining.evaluationSetInsert(this.connection, record);
  }

  /** 转发到 knowledgeTraining.evaluationSetUpdate；合同说明见该文件同名函数。 */
  evaluationSetUpdate(record: EvaluationSetRecord): void {
    return knowledgeTraining.evaluationSetUpdate(this.connection, record);
  }

  /** 转发到 knowledgeTraining.evaluationRunGet；合同说明见该文件同名函数。 */
  evaluationRunGet(evaluationRunId: string): EvaluationRunRecord | undefined {
    return knowledgeTraining.evaluationRunGet(this.connection, evaluationRunId);
  }

  /** 转发到 knowledgeTraining.evaluationRunsBySet；合同说明见该文件同名函数。 */
  evaluationRunsBySet(evaluationSetId: string): EvaluationRunRecord[] {
    return knowledgeTraining.evaluationRunsBySet(this.connection, evaluationSetId);
  }

  /** 转发到 knowledgeTraining.evaluationRunInsert；合同说明见该文件同名函数。 */
  evaluationRunInsert(record: EvaluationRunRecord): void {
    return knowledgeTraining.evaluationRunInsert(this.connection, record);
  }

  /** 转发到 knowledgeTraining.learningEpisodeReclaimExpired；合同说明见该文件同名函数。 */
  learningEpisodeReclaimExpired(nowIso: string): number {
    return knowledgeTraining.learningEpisodeReclaimExpired(this.connection, nowIso);
  }

  /** 转发到 knowledgeTraining.learningEpisodeClaim；合同说明见该文件同名函数。 */
  learningEpisodeClaim(episodeId: string, holder: string, expiresAt: string, at: string, budgetCost: number): { record: LearningEpisodeRecord | null; claimed: boolean; reason?: 'LEASE_NOT_AVAILABLE' | 'BUDGET_EXHAUSTED' } {
    return knowledgeTraining.learningEpisodeClaim(this.connection, episodeId, holder, expiresAt, at, budgetCost);
  }

  /** 转发到 knowledgeTraining.learningEpisodeAdvance；合同说明见该文件同名函数。 */
  learningEpisodeAdvance(episodeId: string, claimEpoch: number, next: { state: LearningEpisodeRecord['state']; decisionDigest?: string; at: string }): { record: LearningEpisodeRecord | null; advanced: boolean } {
    return knowledgeTraining.learningEpisodeAdvance(this.connection, episodeId, claimEpoch, next);
  }

  /** 转发到 miscCrud.projectGet；合同说明见该文件同名函数。 */
  projectGet(projectId: string): ProjectRecord | undefined {
    return miscCrud.projectGet(this.connection, projectId);
  }

  /** 转发到 miscCrud.projectList；合同说明见该文件同名函数。 */
  projectList(): ProjectRecord[] {
    return miscCrud.projectList(this.connection);
  }

  /** 转发到 miscCrud.projectInsert；合同说明见该文件同名函数。 */
  projectInsert(project: ProjectRecord): void {
    return miscCrud.projectInsert(this.connection, project);
  }

  /** 转发到 miscCrud.workspaceGet；合同说明见该文件同名函数。 */
  workspaceGet(workspaceId: string): WorkspaceRecord | undefined {
    return miscCrud.workspaceGet(this.connection, workspaceId);
  }

  /** 转发到 miscCrud.workspaceList；合同说明见该文件同名函数。 */
  workspaceList(projectId: string): WorkspaceRecord[] {
    return miscCrud.workspaceList(this.connection, projectId);
  }

  /** 转发到 miscCrud.workspaceInsert；合同说明见该文件同名函数。 */
  workspaceInsert(workspace: WorkspaceRecord): void {
    return miscCrud.workspaceInsert(this.connection, workspace);
  }

  /** 转发到 miscCrud.auditRowsForTarget；合同说明见该文件同名函数。 */
  auditRowsForTarget(target: string, limit = 1000): AuditEntry[] {
    return miscCrud.auditRowsForTarget(this.connection, target, limit);
  }

  /** 转发到 miscCrud.auditRowsByAction；合同说明见该文件同名函数。 */
  auditRowsByAction(action: string, limit = 1000): AuditEntry[] {
    return miscCrud.auditRowsByAction(this.connection, action, limit);
  }

  /** 转发到 miscCrud.defaultReleaseGet；合同说明见该文件同名函数。 */
  defaultReleaseGet(appId: string): AppDefaultReleaseRecord | undefined {
    return miscCrud.defaultReleaseGet(this.connection, appId);
  }

  /** 转发到 miscCrud.defaultReleaseList；合同说明见该文件同名函数。 */
  defaultReleaseList(): AppDefaultReleaseRecord[] {
    return miscCrud.defaultReleaseList(this.connection);
  }

  /** 转发到 miscCrud.defaultReleaseSet；合同说明见该文件同名函数。 */
  defaultReleaseSet(appId: string, appVersion: string, releaseDigest: string, updatedBy: string, updatedAt: string, expectedRevision: number | null): AppDefaultReleaseRecord | null {
    return miscCrud.defaultReleaseSet(this.connection, appId, appVersion, releaseDigest, updatedBy, updatedAt, expectedRevision);
  }

  /** 转发到 miscCrud.modelPreferenceGet；合同说明见该文件同名函数。 */
  modelPreferenceGet(actorId: string): { selectionId: string; updatedAt: string } | undefined {
    return miscCrud.modelPreferenceGet(this.connection, actorId);
  }

  /** 转发到 miscCrud.modelPreferenceSet；合同说明见该文件同名函数。 */
  modelPreferenceSet(actorId: string, selectionId: string, updatedAt: string): void {
    return miscCrud.modelPreferenceSet(this.connection, actorId, selectionId, updatedAt);
  }

  /** 转发到 miscCrud.runAttachIdempotencyKey；合同说明见该文件同名函数。 */
  runAttachIdempotencyKey(runId: string, idempotencyKey: string): void {
    return miscCrud.runAttachIdempotencyKey(this.connection, runId, idempotencyKey);
  }

  /** 转发到 miscCrud.runsForWork；合同说明见该文件同名函数。 */
  runsForWork(workId: string, offset: number, limit: number): { items: RunRecord[]; total: number } {
    return miscCrud.runsForWork(this.connection, workId, offset, limit);
  }

  /** 转发到 miscCrud.runsBoundToRelease；合同说明见该文件同名函数。 */
  runsBoundToRelease(releaseId: string): string[] {
    return miscCrud.runsBoundToRelease(this.connection, releaseId);
  }

  /** 转发到 miscCrud.releaseWithdrawalUpsert；合同说明见该文件同名函数。 */
  releaseWithdrawalUpsert(orgId: string | undefined, region: string | undefined, releaseId: string, withdrawnAt: string, reason?: string): void {
    this.transaction(() => miscCrud.releaseWithdrawalUpsert(this.connection, orgId, region, releaseId, withdrawnAt, reason));
  }

  /** 转发到 miscCrud.releaseWithdrawalGet；合同说明见该文件同名函数。 */
  releaseWithdrawalGet(orgId: string | undefined, region: string | undefined, releaseId: string): ReleaseWithdrawalRecord | undefined {
    return miscCrud.releaseWithdrawalGet(this.connection, orgId, region, releaseId);
  }

  /** 转发到 miscCrud.releaseWithdrawalGetForUpdate；合同说明见该文件同名函数。 */
  releaseWithdrawalGetForUpdate(orgId: string | undefined, region: string | undefined, releaseId: string): ReleaseWithdrawalRecord | undefined {
    return miscCrud.releaseWithdrawalGetForUpdate(this.connection, orgId, region, releaseId);
  }

  /** 转发到 miscCrud.releaseWithdrawalListByOrg；合同说明见该文件同名函数。 */
  releaseWithdrawalListByOrg(orgId: string | undefined): Array<ReleaseWithdrawalRecord & { region: string }> {
    return miscCrud.releaseWithdrawalListByOrg(this.connection, orgId);
  }

  /** 转发到 miscCrud.interactionInsert；合同说明见该文件同名函数。 */
  interactionInsert(record: InteractionRecord): void {
    return miscCrud.interactionInsert(this.connection, record);
  }

  /** 转发到 miscCrud.interactionGet；合同说明见该文件同名函数。 */
  interactionGet(interactionId: string): InteractionRecord | null {
    return miscCrud.interactionGet(this.connection, interactionId);
  }

  /** 转发到 miscCrud.interactionsForRun；合同说明见该文件同名函数。 */
  interactionsForRun(runId: string): InteractionRecord[] {
    return miscCrud.interactionsForRun(this.connection, runId);
  }

  /** 转发到 miscCrud.interactionResolve；合同说明见该文件同名函数。 */
  interactionResolve(interactionId: string, state: InteractionState, answer: unknown): boolean {
    return miscCrud.interactionResolve(this.connection, interactionId, state, answer);
  }

  /** 转发到 miscCrud.approvalGet；合同说明见该文件同名函数。 */
  approvalGet(appId: string, appVersion: string): ReleaseApprovalRecord | undefined {
    return miscCrud.approvalGet(this.connection, appId, appVersion);
  }

  /** 转发到 miscCrud.approvalList；合同说明见该文件同名函数。 */
  approvalList(): ReleaseApprovalRecord[] {
    return miscCrud.approvalList(this.connection);
  }

  /** 转发到 miscCrud.approvalPut；合同说明见该文件同名函数。 */
  approvalPut(record: ReleaseApprovalRecord, expectedRevision?: number | null): void {
    return miscCrud.approvalPut(this.connection, record, expectedRevision);
  }

  /** 转发到 miscCrud.modelApprovalGet；合同说明见该文件同名函数。 */
  modelApprovalGet(selectionId: string): ModelApprovalRecord | undefined {
    return miscCrud.modelApprovalGet(this.connection, selectionId);
  }

  /** 转发到 miscCrud.modelApprovalList；合同说明见该文件同名函数。 */
  modelApprovalList(): ModelApprovalRecord[] {
    return miscCrud.modelApprovalList(this.connection);
  }

  /** 转发到 miscCrud.modelApprovalPut；合同说明见该文件同名函数。 */
  modelApprovalPut(record: ModelApprovalRecord): void {
    return miscCrud.modelApprovalPut(this.connection, record);
  }

  /** 转发到 miscCrud.modelHealthGet；合同说明见该文件同名函数。 */
  modelHealthGet(selectionId: string): ModelHealthRecord | undefined {
    return miscCrud.modelHealthGet(this.connection, selectionId);
  }

  /** 转发到 miscCrud.modelHealthList；合同说明见该文件同名函数。 */
  modelHealthList(): ModelHealthRecord[] {
    return miscCrud.modelHealthList(this.connection);
  }

  /** 转发到 miscCrud.modelHealthPut；合同说明见该文件同名函数。 */
  modelHealthPut(record: ModelHealthRecord): void {
    return miscCrud.modelHealthPut(this.connection, record);
  }

  /** 转发到 miscCrud.baselinesForWork；合同说明见该文件同名函数。 */
  baselinesForWork(workId: string): InputBaselineRecord[] {
    return miscCrud.baselinesForWork(this.connection, workId);
  }

  /** 转发到 miscCrud.baselineInsert；合同说明见该文件同名函数。 */
  baselineInsert(baseline: InputBaselineRecord): void {
    return miscCrud.baselineInsert(this.connection, baseline);
  }

  /** 转发到 domainBindingSubmission.domainGet；合同说明见该文件同名函数。 */
  domainGet(domainId: string): ExecutionDomainRecord | undefined {
    return domainBindingSubmission.domainGet(this.connection, domainId);
  }

  /** 转发到 domainBindingSubmission.domainList；合同说明见该文件同名函数。 */
  domainList(owner: string): ExecutionDomainRecord[] {
    return domainBindingSubmission.domainList(this.connection, owner);
  }

  /** 转发到 domainBindingSubmission.domainInsert；合同说明见该文件同名函数。 */
  domainInsert(domain: ExecutionDomainRecord): void {
    return domainBindingSubmission.domainInsert(this.connection, domain);
  }

  /** 转发到 domainBindingSubmission.domainUpdate；合同说明见该文件同名函数。 */
  domainUpdate(domain: ExecutionDomainRecord, expectedRevision: number): boolean {
    return domainBindingSubmission.domainUpdate(this.connection, domain, expectedRevision);
  }

  /** 转发到 domainBindingSubmission.bindingsForWork；合同说明见该文件同名函数。 */
  bindingsForWork(workId: string): WorkSessionBindingRecord[] {
    return domainBindingSubmission.bindingsForWork(this.connection, workId);
  }

  /** 转发到 domainBindingSubmission.primaryBindingForWork；合同说明见该文件同名函数。 */
  primaryBindingForWork(workId: string): WorkSessionBindingRecord | undefined {
    return domainBindingSubmission.primaryBindingForWork(this.connection, workId);
  }

  /** 转发到 domainBindingSubmission.bindingForSession；合同说明见该文件同名函数。 */
  bindingForSession(domainId: string, sessionId: string): WorkSessionBindingRecord | undefined {
    return domainBindingSubmission.bindingForSession(this.connection, domainId, sessionId);
  }

  /** 转发到 domainBindingSubmission.bindingInsert；合同说明见该文件同名函数。 */
  bindingInsert(binding: WorkSessionBindingRecord): void {
    return domainBindingSubmission.bindingInsert(this.connection, binding);
  }

  /** 转发到 domainBindingSubmission.bindingUpdate；合同说明见该文件同名函数。 */
  bindingUpdate(binding: WorkSessionBindingRecord, expectedRevision: number): boolean {
    return domainBindingSubmission.bindingUpdate(this.connection, binding, expectedRevision);
  }

  /** 转发到 domainBindingSubmission.submissionGet；合同说明见该文件同名函数。 */
  submissionGet(submissionId: string): SubmissionRecord | undefined {
    return domainBindingSubmission.submissionGet(this.connection, submissionId);
  }

  /** 转发到 domainBindingSubmission.submissionByRequest；合同说明见该文件同名函数。 */
  submissionByRequest(domainId: string, sessionId: string, requestId: string): SubmissionRecord | undefined {
    return domainBindingSubmission.submissionByRequest(this.connection, domainId, sessionId, requestId);
  }

  /** 转发到 domainBindingSubmission.submissionInsert；合同说明见该文件同名函数。 */
  submissionInsert(submission: SubmissionRecord): void {
    return domainBindingSubmission.submissionInsert(this.connection, submission);
  }

  /** 转发到 domainBindingSubmission.submissionUpdate；合同说明见该文件同名函数。 */
  submissionUpdate(submission: SubmissionRecord, expectedState: SubmissionState): boolean {
    return domainBindingSubmission.submissionUpdate(this.connection, submission, expectedState);
  }

  /** 转发到 domainBindingSubmission.submissionsForWork；合同说明见该文件同名函数。 */
  submissionsForWork(workId: string): SubmissionRecord[] {
    return domainBindingSubmission.submissionsForWork(this.connection, workId);
  }
  /** 转发到 domainBindingSubmission.submissionsForSubject；合同说明见该文件同名函数。 */
  submissionsForSubject(submittedBy: string): SubmissionRecord[] {
    return domainBindingSubmission.submissionsForSubject(this.connection, submittedBy);
  }
  /** 转发到 domainBindingSubmission.governedSubjectGet；合同说明见该文件同名函数。 */
  governedSubjectGet(subjectId: string): GovernedSessionSubjectRecord | undefined {
    return domainBindingSubmission.governedSubjectGet(this.connection, subjectId);
  }
  /** 转发到 domainBindingSubmission.governedSubjectList；合同说明见该文件同名函数。 */
  governedSubjectList(): GovernedSessionSubjectRecord[] {
    return domainBindingSubmission.governedSubjectList(this.connection);
  }
  /** 转发到 domainBindingSubmission.governedSubjectInsert；合同说明见该文件同名函数。 */
  governedSubjectInsert(record: GovernedSessionSubjectRecord): void {
    return domainBindingSubmission.governedSubjectInsert(this.connection, record);
  }
  /** 转发到 domainBindingSubmission.governedSubjectUpdate；合同说明见该文件同名函数。 */
  governedSubjectUpdate(record: GovernedSessionSubjectRecord, expectedRevision: number): boolean {
    return domainBindingSubmission.governedSubjectUpdate(this.connection, record, expectedRevision);
  }

  /** 转发到 formationDecision.decisionPackageInsert；合同说明见该文件同名函数。 */
  decisionPackageInsert(record: DecisionPackageRecord): void {
    this.transaction(() => formationDecision.decisionPackageInsert(this.connection, record));
  }

  /** 转发到 formationDecision.decisionPackageSave；合同说明见该文件同名函数。 */
  decisionPackageSave(record: DecisionPackageRecord): boolean {
    return this.transaction(() => formationDecision.decisionPackageSave(this.connection, record));
  }

  /** 转发到 formationDecision.decisionPackageDue；合同说明见该文件同名函数。 */
  decisionPackageDue(now: string, limit: number): DecisionPackageRecord[] {
    return formationDecision.decisionPackageDue(this.connection, now, limit);
  }

  /** 转发到 formationDecision.decisionPackageCompareAndSave；合同说明见该文件同名函数。 */
  decisionPackageCompareAndSave(
    record: DecisionPackageRecord, expected: { status: DecisionPackageStatus; level: number },
  ): 'SAVED' {
    return formationDecision.decisionPackageCompareAndSave(this.connection, record, expected);
  }

  /** 转发到 formationDecision.decisionPackageDueOpen；合同说明见该文件同名函数。 */
  decisionPackageDueOpen(
    staleBefore: string, after: { updatedAt: string; packageId: string } | null, limit: number,
  ): DecisionPackageRecord[] {
    return formationDecision.decisionPackageDueOpen(this.connection, staleBefore, after, limit);
  }

  /** 转发到 autonomyAttempts.globalStopSet；合同说明见该文件同名函数。 */
  globalStopSet(record: GlobalStopRecord): void {
    this.transaction(() => autonomyAttempts.globalStopSet(this.connection, record));
  }

  /** 转发到 autonomyAttempts.autonomyAuditAppend；合同说明见该文件同名函数。 */
  autonomyAuditAppend(record: AutonomyAuditRecord): number {
    return this.transaction(() => autonomyAttempts.autonomyAuditAppend(this.connection, record));
  }

  /** 转发到 autonomyAttempts.launchExitEvidenceGet；合同说明见该文件同名函数。 */
  launchExitEvidenceGet(launchId: string): LaunchExitEvidenceRecord | undefined {
    return autonomyAttempts.launchExitEvidenceGet(this.connection, launchId);
  }

  /** 转发到 autonomyAttempts.decisionPackageListOpen；合同说明见该文件同名函数。 */
  decisionPackageListOpen(): DecisionPackageRecord[] {
    return autonomyAttempts.decisionPackageListOpen(this.connection);
  }

  /** 转发到 autonomyAttempts.autonomyAuditGet；合同说明见该文件同名函数。 */
  autonomyAuditGet(eventId: string): AutonomyAuditRow | undefined {
    return autonomyAttempts.autonomyAuditGet(this.connection, eventId);
  }

  /** 转发到 autonomyAttempts.autonomyAuditList；合同说明见该文件同名函数。 */
  autonomyAuditList(query: AutonomyAuditQuery): AutonomyAuditRow[] {
    return autonomyAttempts.autonomyAuditList(this.connection, query);
  }

  /** 转发到 autonomyAttempts.launchExitEvidencePut；合同说明见该文件同名函数。 */
  launchExitEvidencePut(record: LaunchExitEvidenceRecord): void {
    this.transaction(() => autonomyAttempts.launchExitEvidencePut(this.connection, record));
  }

  /** 转发到 autonomyAttempts.launchExitEvidenceListByRun；合同说明见该文件同名函数。 */
  launchExitEvidenceListByRun(runId: string): LaunchExitEvidenceRecord[] {
    return autonomyAttempts.launchExitEvidenceListByRun(this.connection, runId);
  }

  /** 转发到 workCrud.workInsert；合同说明见该文件同名函数。 */
  workInsert(work: WorkRecord): void {
    return workCrud.workInsert(this.connection, work);
  }

  /** 转发到 workCrud.workList；合同说明见该文件同名函数。 */
  workList(
    state: WorkState | undefined,
    offset: number,
    limit: number,
    projectIds?: string[],
    filter: WorkFilter = {},
  ): { items: WorkRecord[]; total: number } {
    return workCrud.workList(this.connection, state, offset, limit, projectIds, filter);
  }

  /** 转发到 workCrud.appActive；合同说明见该文件同名函数。 */
  appActive(appId: string, appVersion: string): AppRecord | undefined {
    return workCrud.appActive(this.connection, appId, appVersion);
  }

  /** 转发到 workCrud.appList；合同说明见该文件同名函数。 */
  appList(state?: AppState): AppRecord[] {
    return workCrud.appList(this.connection, state);
  }

  /** 转发到 workCrud.appInsert；合同说明见该文件同名函数。 */
  appInsert(app: AppRecord): void {
    return workCrud.appInsert(this.connection, app);
  }

  /** 转发到 workCrud.appRevoke；合同说明见该文件同名函数。 */
  appRevoke(appId: string, appVersion: string, reason: string, revokedAt: string): void {
    return workCrud.appRevoke(this.connection, appId, appVersion, reason, revokedAt);
  }

  /** 转发到 workCrud.appReplaceEnvelope；合同说明见该文件同名函数。 */
  appReplaceEnvelope(app: AppRecord): void {
    return workCrud.appReplaceEnvelope(this.connection, app);
  }

  /** 转发到 runArtifacts.activeRunForDirectory；合同说明见该文件同名函数。 */
  activeRunForDirectory(directory: string): RunRecord | undefined {
    return runArtifacts.activeRunForDirectory(this.connection, directory);
  }

  /** 转发到 runArtifacts.runUpdate；合同说明见该文件同名函数。 */
  runUpdate(snapshot: RunSnapshot, expectedRevision: number, event: RunEvent, actor: string): RunRecord {
    return runArtifacts.runUpdate(this.connection, snapshot, expectedRevision, event, actor);
  }

  /** 转发到 runArtifacts.runSetDispatchedThrough；合同说明见该文件同名函数。 */
  runSetDispatchedThrough(runId: string, through: number): void {
    return runArtifacts.runSetDispatchedThrough(this.connection, runId, through);
  }

  /** 转发到 runArtifacts.inputs；合同说明见该文件同名函数。 */
  inputs(runId: string, offset: number, limit: number): { items: InputCommit[]; total: number } {
    return runArtifacts.inputs(this.connection, runId, offset, limit);
  }

  /** 转发到 runArtifacts.inputNextSequence；合同说明见该文件同名函数。 */
  inputNextSequence(runId: string): number {
    return runArtifacts.inputNextSequence(this.connection, runId);
  }

  /** 转发到 runArtifacts.inputMark；合同说明见该文件同名函数。 */
  inputMark(runId: string, commitId: string, state: InputState): void {
    return runArtifacts.inputMark(this.connection, runId, commitId, state);
  }

  /** 转发到 runArtifacts.runEvents；合同说明见该文件同名函数。 */
  runEvents(
    runId: string,
    offset: number,
    limit: number,
  ): {
    items: Array<{ sequence: number; revision: number; event: unknown; actor: string; createdAt: string }>;
    total: number;
  } {
    return runArtifacts.runEvents(this.connection, runId, offset, limit);
  }

  /** FAL-12：该 Run 已用掉的网关退避重派次数（只数 retry 事件）；合同与 SQLite 侧一致。 */
  runRetryCount(runId: string): number {
    const row = this.connection
      .prepare("SELECT COUNT(*) AS count FROM run_events WHERE run_id=? AND event LIKE '%\"type\":\"retry\"%'")
      .get(runId) as { count: number | string } | undefined;
    return Number(row?.count ?? 0);
  }

  /** 转发到 runCommand.runCommandDue；合同说明见该文件同名函数。 */
  runCommandDue(now: string, limit: number): RunCommandMessage[] {
    return runCommand.runCommandDue(this.connection, now, limit);
  }

  /** 转发到 runCommand.runCommandClaim；合同说明见该文件同名函数。 */
  runCommandClaim(
    messageId: string,
    claimedBy: string,
    now: string,
    leaseMs: number,
  ): RunCommandMessage | undefined {
    return this.transaction(() => runCommand.runCommandClaim(this.connection, messageId, claimedBy, now, leaseMs));
  }

  /** 转发到 runCommand.runCommandAck；合同说明见该文件同名函数。 */
  runCommandAck(messageId: string, claimEpoch: number): boolean {
    return this.transaction(() => runCommand.runCommandAck(this.connection, messageId, claimEpoch));
  }

  /** 转发到 runCommand.runCommandRetry；合同说明见该文件同名函数。 */
  runCommandRetry(
    messageId: string,
    claimEpoch: number,
    nextAttemptAt: string,
    lastError: string,
    maxAttempts: number,
  ): 'PENDING' | 'DEAD' | false {
    return this.transaction(
      () => runCommand.runCommandRetry(this.connection, messageId, claimEpoch, nextAttemptAt, lastError, maxAttempts),
    );
  }

  /** 转发到 runCommand.runCommandReclaimExpired；合同说明见该文件同名函数。 */
  runCommandReclaimExpired(now: string): number {
    return this.transaction(() => runCommand.runCommandReclaimExpired(this.connection, now));
  }

  /** 转发到 deliveryOutbox.packageGet；合同说明见该文件同名函数。 */
  packageGet(packageId: string): DeliveryPackageRecord | undefined {
    return deliveryOutbox.packageGet(this.connection, packageId);
  }

  /** 转发到 deliveryOutbox.packagesForWork；合同说明见该文件同名函数。 */
  packagesForWork(workId: string): DeliveryPackageRecord[] {
    return deliveryOutbox.packagesForWork(this.connection, workId);
  }

  /** 转发到 deliveryOutbox.packagesByStates；合同说明见该文件同名函数。 */
  packagesByStates(
    states: Array<DeliveryPackageRecord['state']>, offset = 0, limit = 200,
  ): DeliveryPackageRecord[] {
    return deliveryOutbox.packagesByStates(this.connection, states, offset, limit);
  }

  /** 转发到 deliveryOutbox.packageInsert；合同说明见该文件同名函数。 */
  packageInsert(record: DeliveryPackageRecord): void {
    return deliveryOutbox.packageInsert(this.connection, record);
  }

  /** 转发到 deliveryOutbox.packageUpdate；合同说明见该文件同名函数。 */
  packageUpdate(record: DeliveryPackageRecord, expectedRevision: number): boolean {
    return this.transaction(() => deliveryOutbox.packageUpdate(this.connection, record, expectedRevision));
  }

  // ── W4 召回请求（recall_requests）────────────────────────────────────────────

  /** 与实际入队同事务登记调度机构键，仅留机构标识，不向调度目录投影请求及影响数据。 */
  recallRequestInsert(record: RecallRequestRecord): 'ENQUEUED' | 'DUPLICATE' | 'CONFLICT' {
    return this.transaction(() => {
      const verdict = recallRequests.recallRequestInsert(this.connection, record);
      if (verdict === 'ENQUEUED') this.audit('service:platform-control', 'RECALL_TENANT_ENQUEUED', record.orgId, {});
      return verdict;
    });
  }

  /** 转发到 recallRequests.recallRequestDue；合同说明见该文件同名函数。只读。 */
  recallRequestDue(limit: number, orgId?: string, region?: string): RecallRequestRow[] {
    return recallRequests.recallRequestDue(this.connection, limit, orgId, region);
  }

  /** 转发到 recallRequests.recallRequestDueTenants；合同说明见该文件同名函数。只读。 */
  recallRequestDueTenants(limit: number): string[] {
    return recallRequests.recallRequestDueTenants(this.connection, limit);
  }

  /** 转发到 recallRequests.recallRequestClaim；合同说明见该文件同名函数（单条 UPDATE 原子）。 */
  recallRequestClaim(key: RecallRequestKey, now: string): RecallRequestRow | undefined {
    return recallRequests.recallRequestClaim(this.connection, key, now);
  }

  /** 转发到 recallRequests.recallRequestAck；合同说明见该文件同名函数（claim_epoch 围栏）。 */
  recallRequestAck(key: RecallRequestKey, claimEpoch: number, now: string): boolean {
    return recallRequests.recallRequestAck(this.connection, key, claimEpoch, now);
  }

  /** 转发到 recallRequests.recallRequestRetry；合同说明见该文件同名函数（超限落 DEAD）。 */
  recallRequestRetry(key: RecallRequestKey, claimEpoch: number, now: string): 'PENDING' | 'DEAD' | false {
    return recallRequests.recallRequestRetry(this.connection, key, claimEpoch, now);
  }

  /** 转发到 miscCrud.spawnPermitsOpen；合同说明见该文件同名函数。 */
  spawnPermitsOpen(): SpawnPermit[] {
    return miscCrud.spawnPermitsOpen(this.connection);
  }

  /** 转发到 miscCrud.attemptSetDomain；合同说明见该文件同名函数。 */
  attemptSetDomain(launchId: string, domainControlPath: string): void {
    return miscCrud.attemptSetDomain(this.connection, launchId, domainControlPath);
  }

  /** 转发到 miscCrud.bindingGet；合同说明见该文件同名函数。 */
  bindingGet(bindingId: string): WorkSessionBindingRecord | undefined {
    return miscCrud.bindingGet(this.connection, bindingId);
  }

  /** 转发到 miscCrud.bindingCount；合同说明见该文件同名函数。 */
  bindingCount(workId: string): number {
    return miscCrud.bindingCount(this.connection, workId);
  }

  /** 转发到 miscCrud.baselineGet；合同说明见该文件同名函数。 */
  baselineGet(baselineId: string): InputBaselineRecord | undefined {
    return miscCrud.baselineGet(this.connection, baselineId);
  }

  /** 转发到 miscCrud.baselineLatestRevision；合同说明见该文件同名函数。 */
  baselineLatestRevision(workId: string): number {
    return miscCrud.baselineLatestRevision(this.connection, workId);
  }

  /** 转发到 miscCrud.outboxCancelRun；合同说明见该文件同名函数。 */
  outboxCancelRun(runId: string, reason: string): number {
    return miscCrud.outboxCancelRun(this.connection, runId, reason);
  }

  /** 转发到 miscCrud.knowledgeOutboxReclaimStale；合同说明见该文件同名函数。 */
  knowledgeOutboxReclaimStale(nowIso: string): void {
    return miscCrud.knowledgeOutboxReclaimStale(this.connection, nowIso);
  }

  /** 转发到 miscCrud.knowledgeUsageCounts；合同说明见该文件同名函数。 */
  knowledgeUsageCounts(): Record<string, number> {
    return miscCrud.knowledgeUsageCounts(this.connection);
  }

  /** 转发到 formationSteps.formationStepClaim；合同说明见该文件同名函数。 */
  formationStepClaim(formationId: string, stepId: string, runId: string): boolean {
    return this.transaction(() => formationSteps.formationStepClaim(this.connection, formationId, stepId, runId));
  }

  /** 转发到 formationSteps.formationStepRelease；合同说明见该文件同名函数。 */
  formationStepRelease(formationId: string, stepId: string, runId: string): boolean {
    return this.transaction(() => formationSteps.formationStepRelease(this.connection, formationId, stepId, runId));
  }

  /** 转发到 formationSteps.formationAttemptList；合同说明见该文件同名函数。 */
  formationAttemptList(formationId: string): FormationStepAttemptRecord[] {
    return formationSteps.formationAttemptList(this.connection, formationId);
  }

  /** 转发到 learningEpisodes.learningEpisodesByProject；合同说明见该文件同名函数。 */
  learningEpisodesByProject(projectId: string): LearningEpisodeRecord[] {
    return learningEpisodes.learningEpisodesByProject(this.connection, projectId);
  }

  /** 转发到 learningEpisodes.learningEpisodesByState；合同说明见该文件同名函数。 */
  learningEpisodesByState(state: LearningEpisodeState): LearningEpisodeRecord[] {
    return learningEpisodes.learningEpisodesByState(this.connection, state);
  }

  /** 转发到 roleEvaluation.roleEvaluationSetGetById；合同说明见该文件同名函数。 */
  roleEvaluationSetGetById(setId: string): RoleEvaluationSetRecord | undefined {
    return roleEvaluation.roleEvaluationSetGetById(this.connection, setId);
  }

  /** 转发到 roleEvaluation.roleEvaluationSetGetByRoleScenario；合同说明见该文件同名函数。 */
  roleEvaluationSetGetByRoleScenario(roleId: string, scenarioId: string): RoleEvaluationSetRecord | undefined {
    return roleEvaluation.roleEvaluationSetGetByRoleScenario(this.connection, roleId, scenarioId);
  }

  /** 转发到 roleEvaluation.roleEvaluationSetInsert；合同说明见该文件同名函数。 */
  roleEvaluationSetInsert(record: RoleEvaluationSetRecord): void {
    this.transaction(() => roleEvaluation.roleEvaluationSetInsert(this.connection, record));
  }

  /** 转发到 roleEvaluation.roleEvaluationSetUpdate；合同说明见该文件同名函数。 */
  roleEvaluationSetUpdate(record: RoleEvaluationSetRecord, expectedRevision: number): number {
    return this.transaction(() => roleEvaluation.roleEvaluationSetUpdate(this.connection, record, expectedRevision));
  }

  /** 转发到 roleEvaluation.roleEvaluationSetMarkLocked；合同说明见该文件同名函数。 */
  roleEvaluationSetMarkLocked(record: RoleEvaluationSetRecord, expectedRevision: number): void {
    this.transaction(() => roleEvaluation.roleEvaluationSetMarkLocked(this.connection, record, expectedRevision));
  }

  /** 转发到 roleEvaluation.roleEvaluationSetList；合同说明见该文件同名函数。 */
  roleEvaluationSetList(filter: { roleId?: string; scenarioId?: string } = {}): RoleEvaluationSetRecord[] {
    return roleEvaluation.roleEvaluationSetList(this.connection, filter);
  }

  /** 转发到 roleEvaluation.roleEvaluationRunInsert；合同说明见该文件同名函数。 */
  roleEvaluationRunInsert(record: RoleEvaluationRunRecord): void {
    this.transaction(() => roleEvaluation.roleEvaluationRunInsert(this.connection, record));
  }

  /** 转发到 roleEvaluation.roleEvaluationRunListFor；合同说明见该文件同名函数。 */
  roleEvaluationRunListFor(setId: string): RoleEvaluationRunRecord[] {
    return roleEvaluation.roleEvaluationRunListFor(this.connection, setId);
  }

  /** 转发到 releaseReceipt.releaseReceiptInsert；合同说明见该文件同名函数。 */
  releaseReceiptInsert(record: ReleaseTierReceiptRecord): void {
    this.transaction(() => releaseReceipt.releaseReceiptInsert(this.connection, record));
  }

  /** 转发到 releaseReceipt.releaseReceiptGet；合同说明见该文件同名函数。 */
  releaseReceiptGet(receiptId: string): ReleaseTierReceiptRecord | undefined {
    return releaseReceipt.releaseReceiptGet(this.connection, receiptId);
  }

  // ── EL-03 权威 FinalReceipt v1 存储端口（合同：src/delivery/final-receipt-store.ts）──

  /** 该制品已分配的最大修订号（无历史为 0）；只读。 */
  deliveryRevisionAllocateMax(identity: DeliveryFinalReceiptIdentity): number {
    return deliveryFinalReceipt.deliveryRevisionAllocateMax(this.connection, identity);
  }

  /** 原子签发：allocation + receipt + outbox 三写在同一事务；幂等重放返回原行；冲突抛
   *  ISSUANCE_CONFLICT / IDEMPOTENCY_KEY_REUSED / FINAL_RECEIPT_CONFLICT。跨重启重签由
   *  唯一约束当场拒绝，修订号永不复用。 */
  deliveryFinalReceiptIssue(input: DeliveryFinalReceiptIssueInput): DeliveryFinalReceiptIssueOutput {
    const writer = pgPlatformFinalReceiptIssueWriter(this);
    if (writer === undefined || writer.connection !== this.connection) {
      throw new PlatformError('FENCE_STALE_WRITE_REJECTED', 'production-issue-writer:unbound (pg-issue)');
    }
    return writer.issue(input);
  }

  deliveryFinalReceiptGet(receiptId: string): StoredDeliveryFinalReceipt | undefined {
    return deliveryFinalReceipt.deliveryFinalReceiptGet(this.connection, receiptId);
  }

  deliveryFinalReceiptGetByIdempotencyKey(idempotencyKey: string): StoredDeliveryFinalReceipt | undefined {
    return deliveryFinalReceipt.deliveryFinalReceiptGetByIdempotencyKey(this.connection, idempotencyKey);
  }

  /** 最新一条（revision 最大，任意状态，含 REVOKED/SUPERSEDED）：撤回后最新状态可查。 */
  deliveryFinalReceiptLatestByArtifact(identity: DeliveryFinalReceiptIdentity): StoredDeliveryFinalReceipt | undefined {
    return deliveryFinalReceipt.deliveryFinalReceiptLatestByArtifact(this.connection, identity);
  }

  /** ACTIVE → REVOKED/SUPERSEDED；写事务内带命中行数核验，并发双迁移落后者拒绝。
   *  迁移成功同事务追加独立审计（actor、动作区分 REVOKED/SUPERSEDED、target 回执、受信 scope、
   *  revision、迁移时间与前后状态），不含自由理由原文（理由只留原行 revoked_reason）；
   *  迁移失败不写审计，审计失败整个事务回滚，成功路径每次迁移恰好写一条。 */
  deliveryFinalReceiptTransition(receiptId: string, change: ReceiptStateChange): StoredDeliveryFinalReceipt {
    return this.transaction(() => {
      const stored = deliveryFinalReceipt.deliveryFinalReceiptTransition(this.connection, receiptId, change);
      this.audit(change.actor, `FINAL_RECEIPT_${change.to}`, stored.receipt.receiptId, {
        scope: stored.receipt.scope,
        revision: stored.receipt.revision,
        previousState: stored.receipt.previousState,
        state: stored.receipt.state,
        stateChangedAt: stored.receipt.stateChangedAt,
      });
      return stored;
    });
  }

  /** 资格冻结留痕：同身份+尝试幂等追加，不覆写旧判定（资格晚到不覆盖）。 */
  deliveryEligibilityAppend(row: DeliveryEligibilityRow): { appended: boolean } {
    return this.transaction(() => deliveryFinalReceipt.deliveryEligibilityAppend(this.connection, row));
  }

  /** 投递意图：与回执同事务（见 deliveryFinalReceiptIssue）或独立幂等追加。 */
  deliveryOutboxAppend(row: DeliveryOutboxRow): { appended: boolean } {
    return this.transaction(() => deliveryFinalReceipt.deliveryOutboxAppend(this.connection, row));
  }

  /** 转发到 releaseReceipt.releaseReceiptLatest；合同说明见该文件同名函数。 */
  releaseReceiptLatest(
    appId: string,
    appVersion: string,
    releaseDigest: string,
  ): ReleaseTierReceiptRecord | undefined {
    return releaseReceipt.releaseReceiptLatest(this.connection, appId, appVersion, releaseDigest);
  }

  /** 转发到 releaseReceipt.outboxDispatchExists；合同说明见该文件同名函数。 */
  outboxDispatchExists(runId: string): boolean {
    return releaseReceipt.outboxDispatchExists(this.connection, runId);
  }

  /** 转发到 releaseReceipt.runApplyKnowledgeBinding；合同说明见该文件同名函数。 */
  runApplyKnowledgeBinding(
    runId: string,
    binding: RunKnowledgeBindingResult,
    now: string,
    enqueueDispatch: () => void,
  ): RunKnowledgeApplyResult {
    return this.transaction(
      () => releaseReceipt.runApplyKnowledgeBinding(this.connection, runId, binding, now, enqueueDispatch),
    );
  }

  /** 转发到 handoffIssueRecovery.handoffUpsert；合同说明见该文件同名函数。 */
  handoffUpsert(row: HandoffRow, expectedRevision?: number | null): void {
    this.transaction(() => handoffIssueRecovery.handoffUpsert(this.connection, row, expectedRevision));
  }

  /** 转发到 handoffIssueRecovery.handoffGet；合同说明见该文件同名函数。 */
  handoffGet(handoffId: string): HandoffRow | undefined {
    return handoffIssueRecovery.handoffGet(this.connection, handoffId);
  }

  /** 转发到 handoffIssueRecovery.handoffsForWork；合同说明见该文件同名函数。 */
  handoffsForWork(workId: string): HandoffRow[] {
    return handoffIssueRecovery.handoffsForWork(this.connection, workId);
  }

  /** 转发到 handoffIssueRecovery.issueLedgerGet；合同说明见该文件同名函数。 */
  issueLedgerGet(appId: string): IssueLedgerRow | undefined {
    return handoffIssueRecovery.issueLedgerGet(this.connection, appId);
  }

  /** 转发到 handoffIssueRecovery.issueLedgerSave；合同说明见该文件同名函数。 */
  issueLedgerSave(
    appId: string,
    ledger: IssueLedgerRow['ledger'],
    expectedRevision: number | null,
    now: string,
  ): number {
    return this.transaction(
      () => handoffIssueRecovery.issueLedgerSave(this.connection, appId, ledger, expectedRevision, now),
    );
  }

  /** 转发到 handoffIssueRecovery.recoveryEpochCurrent；合同说明见该文件同名函数。 */
  recoveryEpochCurrent(): number {
    return handoffIssueRecovery.recoveryEpochCurrent(this.connection);
  }

  /** 转发到 handoffIssueRecovery.recoveryFenceInstall；合同说明见该文件同名函数。 */
  recoveryFenceInstall(input: FenceInstallInput): FenceInstallReport {
    return handoffIssueRecovery.recoveryFenceInstall(this.connection, input);
  }
}

const decodeAuditRow = (row: Record<string, unknown>): AuditEntry => ({
  sequence: Number(row.sequence),
  actor: String(row.actor),
  action: String(row.action),
  target: String(row.target),
  details: JSON.parse(String(row.details)),
  createdAt: String(row.created_at),
  ...(row.correlation_id ? { correlationId: String(row.correlation_id) } : {}),
});

const decodeOutbox = (row: Record<string, unknown>): OutboxMessage => ({
  messageId: String(row.message_id),
  runId: String(row.run_id),
  kind: String(row.kind) as OutboxMessage['kind'],
  state: String(row.state) as OutboxMessage['state'],
  attempts: Number(row.attempts),
  nextAttemptAt: String(row.next_attempt_at),
  ...(row.claimed_by ? { claimedBy: String(row.claimed_by) } : {}),
  ...(row.claim_expires_at ? { claimExpiresAt: String(row.claim_expires_at) } : {}),
  ...(row.last_error ? { lastError: String(row.last_error) } : {}),
  createdAt: String(row.created_at),
  updatedAt: String(row.updated_at),
});

const encodeProjectLedger = (record: ProjectLedgerRecord): string =>
  canonical({
    ledgerId: record.ledgerId,
    entries: record.entries,
    createdBy: record.createdBy,
    ...(record.reviewedBy !== undefined ? { reviewedBy: record.reviewedBy } : {}),
  });

const decodeProjectLedgerRow = (row: Record<string, unknown>): ProjectLedgerRecord => {
  const body = JSON.parse(String(row.body)) as LedgerBody;
  return {
    ledgerId: String(row.ledger_id),
    projectId: String(row.project_id),
    runId: String(row.run_id),
    inputRevision: String(row.input_revision),
    status: String(row.status) as ProjectLedgerState,
    version: Number(row.version),
    entries: body.entries ?? [],
    createdBy: String(row.created_by),
    ...(row.reviewed_by ? { reviewedBy: String(row.reviewed_by) } : {}),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
};

const decodeLearningEpisodeRow = (row: Record<string, unknown>): LearningEpisodeRecord => ({
  episodeId: String(row.episode_id),
  sourceEventId: String(row.source_event_id),
  contributor: String(row.contributor),
  projectionVersion: String(row.projection_version),
  runId: String(row.run_id),
  pluginId: String(row.plugin_id),
  ...(row.project_id ? { projectId: String(row.project_id) } : {}),
  state: String(row.state) as LearningEpisodeRecord['state'],
  budget: row.budget ? JSON.parse(String(row.budget)) : { max: 0, used: 0 },
  ...(row.lease_holder ? { leaseHolder: String(row.lease_holder) } : {}),
  claimEpoch: Number(row.claim_epoch),
  ...(row.expires_at ? { expiresAt: String(row.expires_at) } : {}),
  ...(row.decision_digest ? { decisionDigest: String(row.decision_digest) } : {}),
  createdAt: String(row.created_at),
  updatedAt: String(row.updated_at),
});
