/** 知识包的 PostgreSQL store：把 KnowledgeStore 的核心方法搬到 PG 上，接口保持同步。
 *
 *  同步性来自 worker_threads：一个 PgKnowledgeStore 实例独占一个 worker（一条 pg 连接），
 *  主线程用 Atomics.wait 阻塞等待 worker 回包——与 platform-control/src/pg 的同步桥同源，
 *  但 control 包的 exports 未暴露 `./pg`、知识包也不依赖它，故在此自建精简实现（避免跨包依赖改造）。
 *  `pg` 驱动未在本包声明，按候选位置探测（见 pg-store-options.ts）。
 *
 *  审计链按 ADR-0007 D7 保持 TEXT 原字节：details/created_at 不转 jsonb/timestamptz。
 *  链头追加用 `SELECT ... ORDER BY sequence DESC LIMIT 1 FOR UPDATE` 锁行；空表首写与并发写靠
 *  prev_hash 唯一索引兜底，冲突重试（架构 :657）。
 *
 *  方法实现按域拆到 ./store/ 下的分批文件（与 platform-control/src/pg/store/ 同一模式）：
 *  每个分批文件导出独立函数、第一参是连接契约 PgKnowledgeConn，主类只保留实例状态与转发。
 *  域文件（anchors/snapshots/search/corpus/events/flags/learning/seeds/templates/
 *  citations/usage/misc/backup）的函数已全量挂载为转发方法。
 */
import { randomUUID } from 'node:crypto';
import { MessageChannel, Worker, receiveMessageOnPort, type MessagePort } from 'node:worker_threads';
import type { KnowledgeDraft, KnowledgeRecord, State } from '../schema.js';
import type { CorpusChunk } from '../corpus.js';
import type { FeedbackKind, FeedbackRecord } from '../feedback.js';
import type {
  LearningCaseProposal,
  LearningCaseRecord,
  LearningCaseStatus,
  KnowledgeReleaseEntry,
  KnowledgeReleasePointer,
  KnowledgeReleaseRecord,
} from '../learning.js';
import type { RetrievalProfile } from '../profile/confirm.js';
import type { ConsumptionStore } from '../consumption/consumption-store.js';
import type {
  AuditAnchorSink,
  CitationRecord,
  ImpactIndexRow,
  ImpactIndexStatus,
  ProjectionOutcome,
  ProjectionRecord,
  ReceiptRecord,
  ReleaseTombstoneRow,
  RunRuleUsageRow,
  RunUsageRow,
  RunUsageSummary,
  TemplateRegistryRecord,
  TemplateRegistrySummary,
  ValidationOutcomeRow,
  ValidationRequestRow,
  ValidationTaskRow,
} from '../store.js';
import type { RevocationCode } from '../feedback.js';
import {
  resolvePgConnectionString,
  resolvePgModulePath,
  toPgPlaceholders,
  type PgKnowledgeStoreOptions,
} from './pg-store-options.js';
import type { PgKnowledgeConn, PgRow } from './store/connection.js';
import * as auditChain from './store/audit-chain.js';
import * as coreCrud from './store/core-crud.js';
import * as validation from './store/validation.js';
import * as release from './store/release.js';
import type { AnchorState } from './store/anchors.js';
import * as anchors from './store/anchors.js';
import * as citations from './store/citations.js';
import * as corpus from './store/corpus.js';
import * as events from './store/events.js';
import * as flags from './store/flags.js';
import * as learning from './store/learning.js';
import * as misc from './store/misc.js';
import * as projections from './store/projections.js';
import * as search from './store/search.js';
import * as seeds from './store/seeds.js';
import * as snapshots from './store/snapshots.js';
import * as sources from './store/sources.js';
import type { SourceChangeImpactSink, SourceRegistration, SourceRegistrationResult } from '../sources/registry.js';
import * as templates from './store/templates.js';
import * as usage from './store/usage.js';
import * as backup from './store/backup.js';

interface PgRunResult { changes: number }
interface PgStatement {
  run(...params: unknown[]): PgRunResult;
  get(...params: unknown[]): PgRow | undefined;
  all(...params: unknown[]): PgRow[];
}
interface BridgeReply { ok: boolean; result?: unknown; error?: { message: string; code?: string; constraint?: string } }

const PROBE_SLICE_MS = 50;
const DEAD_FLAG = -1;

/** worker 源码（CJS eval 模式）：一条 pg 连接，按收到的 op 串行执行。与 control 包 pg-connection-worker.mjs 同源。 */
const WORKER_SOURCE = `
const { workerData } = require('node:worker_threads');
const { createRequire } = require('node:module');
const { Client } = createRequire(workerData.baseFile)(workerData.pgPath);
const port = workerData.port;
let client = null;
function serializeError(error) {
  return {
    message: error instanceof Error ? error.message : String(error),
    code: error && typeof error === 'object' ? error.code : undefined,
    constraint: error && typeof error === 'object' ? error.constraint : undefined,
    detail: error && typeof error === 'object' ? error.detail : undefined,
  };
}
async function run(op, payload) {
  switch (op) {
    case 'connect': {
      client = new Client({ connectionString: payload.connectionString });
      await client.connect();
      return true;
    }
    case 'query': {
      const result = await client.query(payload.sql, payload.params ?? []);
      return { rows: result.rows, rowCount: result.rowCount ?? 0, command: result.command };
    }
    case 'begin': await client.query('BEGIN'); return true;
    case 'commit': await client.query('COMMIT'); return true;
    case 'rollback': await client.query('ROLLBACK'); return true;
    case 'savepoint': await client.query('SAVEPOINT ' + payload.name); return true;
    case 'releaseSavepoint': await client.query('RELEASE SAVEPOINT ' + payload.name); return true;
    case 'rollbackToSavepoint': await client.query('ROLLBACK TO SAVEPOINT ' + payload.name); return true;
    case 'close': if (client) await client.end(); client = null; return true;
    default: throw new Error('unknown pg bridge op: ' + op);
  }
}
let queue = Promise.resolve();
port.on('message', (message) => {
  queue = queue.then(async () => {
    let reply;
    try { reply = { ok: true, result: await run(message.op, message.payload ?? {}) }; }
    catch (error) { reply = { ok: false, error: serializeError(error) }; }
    port.postMessage(reply);
  });
});
port.start();
`;

/** 默认单次调用超时：可经 PG_BRIDGE_TIMEOUT_MS 覆盖，默认 60s（对齐 control 包 pg-sync-bridge.ts）。
 *  全量并发下建库实测 12–23s，原先 30s 上限余量不足，故与 control 包同步提到 60s。 */
const DEFAULT_BRIDGE_TIMEOUT_MS = Number(process.env.PG_BRIDGE_TIMEOUT_MS) || 60000;
/** 写者租约 TTL：接管判据只看 expires_at；本实例不心跳，写路径也不做租约强制。 */
const WRITER_LEASE_TTL_MS = 60_000;

/** 同步桥：主线程阻塞等待 worker 回包；worker 死亡以共享标记感知（对齐 control 包 pg-sync-bridge.ts）。 */
class PgWorkerBridge {
  private readonly worker: Worker;
  private readonly port: MessagePort;
  private readonly flag: Int32Array;
  private dead = false;
  private closed = false;

  constructor(pgPath: string, connectionString: string) {
    const channel = new MessageChannel();
    this.port = channel.port1;
    const shared = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
    this.flag = new Int32Array(shared);
    this.worker = new Worker(WORKER_SOURCE, {
      eval: true,
      workerData: { port: channel.port2, shared, pgPath, baseFile: import.meta.url },
      transferList: [channel.port2],
    });
    this.worker.unref();
    this.worker.on('error', () => this.markDead());
    this.worker.on('exit', () => this.markDead());
    this.call('connect', { connectionString });
  }

  private markDead(): void {
    if (this.dead) return;
    this.dead = true;
    Atomics.store(this.flag, 0, DEAD_FLAG);
    Atomics.notify(this.flag, 0);
  }

  call(op: string, payload: unknown, timeoutMs = DEFAULT_BRIDGE_TIMEOUT_MS): unknown {
    if (this.closed) throw bridgeError('PG_BRIDGE_DEAD', 'pg bridge is closed');
    if (this.dead) throw bridgeError('PG_BRIDGE_DEAD', 'pg worker is no longer running');
    const expected = Atomics.load(this.flag, 0);
    const deadline = Date.now() + timeoutMs;
    this.port.postMessage({ op, payload });
    for (;;) {
      const received = receiveMessageOnPort(this.port);
      if (received) {
        const reply = received.message as BridgeReply;
        if (reply.ok) return reply.result;
        const info = reply.error ?? { message: 'PG_BRIDGE_ERROR' };
        const error = bridgeError(info.code ?? 'PG_ERROR', info.message);
        Object.assign(error, { constraint: info.constraint });
        throw error;
      }
      if (this.dead || this.worker.threadId === -1) {
        this.markDead();
        throw bridgeError('PG_BRIDGE_DEAD', 'pg worker crashed while waiting for a reply');
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        this.terminate();
        throw bridgeError('PG_BRIDGE_TIMEOUT', `pg bridge timed out after ${timeoutMs}ms on op ${op}`);
      }
      Atomics.wait(this.flag, 0, expected, Math.min(remaining, PROBE_SLICE_MS));
    }
  }

  terminate(): void {
    this.markDead();
    void this.worker.terminate();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.terminate();
    this.port.close();
  }
}

type BridgeError = Error & { code?: string; constraint?: string };
function bridgeError(code: string, message: string): BridgeError {
  const error = new Error(message) as BridgeError;
  error.code = code;
  return error;
}

export class PgKnowledgeStore {
  private readonly db: PgWorkerBridge;
  private readonly connectionString: string;
  private readonly auditRetryLimit: number;
  private readonly bridgeTimeoutMs: number;
  private readonly conn: PgKnowledgeConn;
  private closed = false;
  private transactionDepth = 0;
  /** 写者租约：本实例的 owner 标识（writer_lease.owner）与是否持有租约（接管/已释放时不持有）。 */
  private readonly leaseOwner = randomUUID();
  private leaseHeld = false;
  /** 库外锚点面的进程内状态（sink / 装配期问题码 / 库标识缓存），由 anchors 域读写。 */
  private readonly anchorState: AnchorState = {};

  constructor(options: PgKnowledgeStoreOptions = {}) {
    const connectionString = resolvePgConnectionString(options);
    this.connectionString = connectionString;
    const pgPath = resolvePgModulePath(options.pgModulePath);
    // 并发写者各自 FOR UPDATE 锁链头，后到者撞 prev_hash 唯一索引后立即重试（无退避、无 sleep）。
    // 默认 5 在 4 写者 × 25 事件实测下被烧光（链长 94/100），提到 50 后 4×25 全成功、链长 100。
    this.auditRetryLimit = options.auditRetryLimit ?? 50;
    this.bridgeTimeoutMs = options.bridgeTimeoutMs ?? DEFAULT_BRIDGE_TIMEOUT_MS;
    this.db = new PgWorkerBridge(pgPath, connectionString);
    // 分批函数只拿到连接契约：把实例的 query/execute/transaction 与重试配置下发。
    this.conn = {
      query: (sql, params) => this.query(sql, params),
      execute: (sql, params) => this.execute(sql, params),
      transaction: (action) => this.transaction(action),
      auditRetryLimit: this.auditRetryLimit,
    };
    // 审计链元数据基线：空库水位线 0、高水位 0；prev_hash 唯一索引状态按实际索引记。
    this.execute("INSERT INTO knowledge_audit_meta(key,value) VALUES('audit_legacy_watermark','0') ON CONFLICT(key) DO NOTHING");
    this.execute("INSERT INTO knowledge_audit_meta(key,value) VALUES('audit_max_sequence','0') ON CONFLICT(key) DO NOTHING");
    const index = this.query(
      "SELECT 1 AS present FROM pg_indexes WHERE schemaname=current_schema() AND indexname='knowledge_events_prev_hash'",
    );
    this.execute(
      "INSERT INTO knowledge_audit_meta(key,value) VALUES('audit_prev_hash_unique',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      [index.length > 0 ? 'ok' : 'duplicates'],
    );
    // 写者租约（KNW-WR-02）：writer_lease 由 schema-ladder.sql 建出，只应用 knowledge-schema 的库跳过。
    this.acquireWriterLease();
  }

  /** 只读快照/控制面装配用的连接契约（与各域分批函数同一口径；不暴露主类私有 query）。 */
  getConnection(): PgKnowledgeConn {
    return this.conn;
  }

  private query(sql: string, params: unknown[] = []): PgRow[] {
    return (this.db.call('query', { sql: toPgPlaceholders(sql), params }, this.bridgeTimeoutMs) as { rows: PgRow[] }).rows;
  }

  private execute(sql: string, params: unknown[] = []): number {
    const result = this.db.call('query', { sql: toPgPlaceholders(sql), params }, this.bridgeTimeoutMs) as { rowCount: number };
    return result.rowCount;
  }

  close(): void {
    if (this.closed) return;
    // 先释放写者租约并留交接记录，再断开连接；释放失败只记一行日志，不阻断关闭。
    if (this.transactionDepth === 0) this.releaseWriterLease();
    if (this.transactionDepth === 0) {
      try { this.db.call('close', {}, 5000) } catch { /* 关闭失败不阻塞释放 */ }
    }
    this.closed = true;
    this.db.close();
  }

  /** 事务（可重入）：外层 BEGIN，内层 SAVEPOINT——嵌套失败只回滚到保存点，外层可选择继续或整体回滚。
   *  与 KnowledgeStore.transaction / control 包 PgConnection.transaction 同语义。 */
  transaction<T>(action: () => T): T {
    if (this.transactionDepth > 0) {
      const savepoint = `sp_${this.transactionDepth}`;
      this.db.call('savepoint', { name: savepoint });
      this.transactionDepth++;
      try {
        const result = action();
        this.db.call('releaseSavepoint', { name: savepoint });
        return result;
      } catch (error) {
        try {
          this.db.call('rollbackToSavepoint', { name: savepoint });
          this.db.call('releaseSavepoint', { name: savepoint });
        } catch {
          this.db.terminate();
        }
        throw error;
      } finally {
        this.transactionDepth--;
      }
    }
    this.db.call('begin', {});
    this.transactionDepth = 1;
    try {
      const result = action();
      try {
        this.db.call('commit', {});
      } catch (error) {
        // COMMIT 失败时连接状态未知，断开连接由数据库回滚。
        this.db.terminate();
        throw error;
      }
      return result;
    } catch (error) {
      try {
        this.db.call('rollback', {}, 5000);
      } catch {
        this.db.terminate();
      }
      throw error;
    } finally {
      this.transactionDepth = 0;
    }
  }

  /** 取写者租约（writer_lease 单行）：空表取 1 代；已释放接管并 epoch+1；未释放但已过期按接管记 expired。
   *  现租约未过期则不抢（多写者共存，写路径不做租约强制），本实例照常工作。
   *  writer_lease 由 schema-ladder.sql 建出，未应用该文件的库直接跳过。 */
  private acquireWriterLease(): void {
    const present = this.query("SELECT to_regclass('writer_lease') AS present")[0]?.present;
    if (present === null || present === undefined) return;
    const now = Date.now();
    const at = new Date(now).toISOString();
    this.transaction(() => {
      const row = this.query('SELECT owner, epoch, released_at, expires_at FROM writer_lease WHERE lease_id = 1 FOR UPDATE')[0];
      if (row === undefined) {
        this.execute(
          'INSERT INTO writer_lease(lease_id, owner, epoch, acquired_at, heartbeat_at, expires_at, released_at) VALUES(1, ?, 1, ?, ?, ?, NULL)',
          [this.leaseOwner, at, at, now + WRITER_LEASE_TTL_MS],
        );
        this.insertWriterHandoff(null, this.leaseOwner, 1, 'acquired', at);
        this.leaseHeld = true;
        return;
      }
      const released = row.released_at !== null && row.released_at !== undefined;
      if (!released && Number(row.expires_at) >= now) return;
      const epoch = Number(row.epoch) + 1;
      this.execute(
        'UPDATE writer_lease SET owner = ?, epoch = ?, acquired_at = ?, heartbeat_at = ?, expires_at = ?, released_at = NULL WHERE lease_id = 1',
        [this.leaseOwner, epoch, at, at, now + WRITER_LEASE_TTL_MS],
      );
      this.insertWriterHandoff(row.owner === null ? null : String(row.owner), this.leaseOwner, epoch, released ? 'acquired' : 'expired', at);
      this.leaseHeld = true;
    });
  }

  /** 释放写者租约：仅当行仍归本实例且未释放时写 released_at，并记一条 released 交接。 */
  private releaseWriterLease(): void {
    if (!this.leaseHeld) return;
    const at = new Date().toISOString();
    try {
      this.transaction(() => {
        const changed = this.execute(
          'UPDATE writer_lease SET released_at = ? WHERE lease_id = 1 AND owner = ? AND released_at IS NULL',
          [at, this.leaseOwner],
        );
        if (changed === 0) return;
        const row = this.query('SELECT epoch FROM writer_lease WHERE lease_id = 1')[0];
        this.insertWriterHandoff(this.leaseOwner, this.leaseOwner, Number(row?.epoch ?? 1), 'released', at);
      });
    } catch (error) {
      console.error(`writer lease release failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.leaseHeld = false;
    }
  }

  private insertWriterHandoff(fromOwner: string | null, toOwner: string, epoch: number, reason: string, at: string): void {
    this.execute(
      'INSERT INTO writer_handoffs(from_owner, to_owner, epoch, reason, at) VALUES(?, ?, ?, ?, ?)',
      [fromOwner, toOwner, epoch, reason, at],
    );
  }

  /** 转发到 auditChain.event；合同说明见该文件同名函数。 */
  event(id: string, revision: number, operation: string, details: unknown): void {
    return auditChain.event(this.conn, id, revision, operation, details);
  }

  /** 转发到 auditChain.verifyAuditChain；合同说明见该文件同名函数。 */
  verifyAuditChain(): {
    chainValid: boolean;
    total: number;
    breaks: Array<{ sequence: number; id: string; expectedPrevHash: string; actualPrevHash: string | null }>;
    problems: string[];
    genesis: string;
    legacyRows: number;
    watermark: number;
    headSequence: number;
    anchor: { anchorId: number; headSequence: number; headHash: string | null; total: number } | null;
    external: { configured: boolean; entries: number; live: number; missing: number[]; mismatched: number[]; superseded: number[]; problems: string[] };
  } {
    return auditChain.verifyAuditChain(this.conn);
  }

  /** 转发到 auditChain.auditExport；合同说明见该文件同名函数。 */
  auditExport(): Array<{
    sequence: number;
    id: string;
    revision: number;
    operation: string;
    details: unknown;
    createdAt: string;
    prevHash: string | null;
    computedHash: string;
    ok: boolean;
    legacy: boolean;
  }> {
    return auditChain.auditExport(this.conn);
  }

  /** 转发到 auditChain.countEvents；合同说明见该文件同名函数。 */
  countEvents(id: string): number {
    return auditChain.countEvents(this.conn, id);
  }

  /** 转发到 coreCrud.get；合同说明见该文件同名函数。 */
  get(id: string, revision?: number): KnowledgeRecord | undefined {
    return coreCrud.get(this.conn, id, revision);
  }

  /** 转发到 coreCrud.insert；合同说明见该文件同名函数。 */
  insert(value: KnowledgeDraft, expectedRevision: number): KnowledgeRecord {
    return coreCrud.insert(this.conn, value, expectedRevision);
  }

  /** 转发到 coreCrud.setState；合同说明见该文件同名函数。 */
  setState(id: string, revision: number, state: State, details: unknown): void {
    return coreCrud.setState(this.conn, id, revision, state, details);
  }

  /** 转发到 coreCrud.feedbackInsert；合同说明见该文件同名函数。 */
  feedbackInsert(value: FeedbackRecord): { record: FeedbackRecord; duplicate: boolean } {
    return coreCrud.feedbackInsert(this.conn, value);
  }

  /** 转发到 coreCrud.saveSnapshot；合同说明见该文件同名函数。 */
  saveSnapshot(id: string, body: unknown): void {
    return coreCrud.saveSnapshot(this.conn, id, body);
  }

  /** 转发到 validation.validationTaskInsert；合同说明见该文件同名函数。 */
  validationTaskInsert(value: ValidationTaskRow): boolean {
    return validation.validationTaskInsert(this.conn, value);
  }

  /** 转发到 validation.validationTaskClaim；合同说明见该文件同名函数。 */
  validationTaskClaim(executorId: string, now: string, leaseExpiresAt: string): ValidationTaskRow | undefined {
    return validation.validationTaskClaim(this.conn, executorId, now, leaseExpiresAt);
  }

  /** 转发到 validation.validationTaskUpdateLease；合同说明见该文件同名函数。 */
  validationTaskUpdateLease(taskId: string, executorId: string, epoch: number, leaseExpiresAt: string, updatedAt: string): boolean {
    return validation.validationTaskUpdateLease(this.conn, taskId, executorId, epoch, leaseExpiresAt, updatedAt);
  }

  /** 转发到 validation.validationTaskComplete；合同说明见该文件同名函数。 */
  validationTaskComplete(taskId: string, executorId: string, epoch: number, requestId: string, outcome: string, detail: unknown, updatedAt: string): boolean {
    return validation.validationTaskComplete(this.conn, taskId, executorId, epoch, requestId, outcome, detail, updatedAt);
  }

  /** 转发到 validation.validationTasks；合同说明见该文件同名函数。 */
  validationTasks(limit = 100): ValidationTaskRow[] {
    return validation.validationTasks(this.conn, limit);
  }

  /** 转发到 validation.validationOutcomeAppend；合同说明见该文件同名函数。 */
  validationOutcomeAppend(value: ValidationOutcomeRow): boolean {
    return validation.validationOutcomeAppend(this.conn, value);
  }

  /** 转发到 validation.validationOutcomes；合同说明见该文件同名函数。 */
  validationOutcomes(knowledgeId: string, revision?: number): ValidationOutcomeRow[] {
    return validation.validationOutcomes(this.conn, knowledgeId, revision);
  }

  /** 转发到 release.releaseInsert；合同说明见该文件同名函数。 */
  releaseInsert(record: KnowledgeReleaseRecord): void {
    return release.releaseInsert(this.conn, record);
  }

  /** 转发到 release.releaseGet；合同说明见该文件同名函数。 */
  releaseGet(releaseId: string): KnowledgeReleaseRecord | undefined {
    return release.releaseGet(this.conn, releaseId);
  }

  /** 转发到 release.releasePointer；合同说明见该文件同名函数。 */
  releasePointer(pluginId: string, tenant: { orgId?: string; region?: string }): KnowledgeReleasePointer | undefined {
    return release.releasePointer(this.conn, pluginId, tenant);
  }

  /** 转发到 release.releasePointerSwitch；合同说明见该文件同名函数。 */
  releasePointerSwitch(
    pluginId: string,
    tenant: { orgId?: string; region?: string },
    releaseId: string,
    manifestDigest: string,
    expectedVersion: number,
  ): KnowledgeReleasePointer {
    return release.releasePointerSwitch(this.conn, pluginId, tenant, releaseId, manifestDigest, expectedVersion);
  }

  /** 转发到 release.releaseWithdraw；合同说明见该文件同名函数。 */
  releaseWithdraw(releaseId: string, entries: KnowledgeReleaseEntry[], reason: string, code: RevocationCode = 'OTHER'): void {
    return release.releaseWithdraw(this.conn, releaseId, entries, reason, code);
  }

  /** 转发到 release.releaseWithdrawal；合同说明见该文件同名函数。 */
  releaseWithdrawal(knowledgeId: string, revision: number): { releaseId: string; reason: string; code: RevocationCode } | undefined {
    return release.releaseWithdrawal(this.conn, knowledgeId, revision);
  }

  /** 转发到 release.releaseTombstones；合同说明见该文件同名函数（KNW-28）。 */
  releaseTombstones(releaseId?: string): ReleaseTombstoneRow[] {
    return release.releaseTombstones(this.conn, releaseId);
  }

  /** 转发到 release.impactIndexInsert；合同说明见该文件同名函数（KNW-26）。 */
  impactIndexInsert(value: ImpactIndexRow): { record: ImpactIndexRow; duplicate: boolean } {
    return release.impactIndexInsert(this.conn, value);
  }

  /** 转发到 release.impactIndexList；合同说明见该文件同名函数（KNW-26）。 */
  impactIndexList(
    options: { knowledgeId?: string; revision?: number; status?: ImpactIndexStatus; limit?: number } = {},
  ): ImpactIndexRow[] {
    return release.impactIndexList(this.conn, options);
  }

  /** 转发到 sources.linkKnowledgeSource；合同说明见该文件同名函数（KNW-26 来源换版影响）。 */
  linkKnowledgeSource(input: { knowledgeId: string; revision: number; sourceId: string; sourceRevision: number }): void {
    return sources.linkKnowledgeSource(this.conn, input);
  }

  /** 转发到 sources.knowledgeLinkedToSource；合同说明见该文件同名函数（KNW-26 来源换版影响）。 */
  knowledgeLinkedToSource(sourceId: string): Array<{ knowledgeId: string; revision: number }> {
    return sources.knowledgeLinkedToSource(this.conn, sourceId);
  }

  /** 转发到 sources.registerSource；合同说明见该文件同名函数（KNW-26 文控源登记）。 */
  registerSource(source: SourceRegistration, actor: string, impact?: SourceChangeImpactSink): SourceRegistrationResult {
    return sources.registerSource(this.conn, source, actor, impact);
  }

  /** 转发到 anchors.setExternalAuditAnchorSink；实例状态随 sink 一起落进 anchorState。 */
  setExternalAuditAnchorSink(sink: AuditAnchorSink | undefined): void {
    return anchors.setExternalAuditAnchorSink(this.conn, this.anchorState, sink);
  }

  /** 转发到 anchors.auditWitnessState；合同说明见该文件同名函数。 */
  auditWitnessState(): { configured: boolean; problem?: string } {
    return anchors.auditWitnessState(this.anchorState);
  }

  /** 转发到 anchors.auditChainHead；合同说明见该文件同名函数。 */
  auditChainHead(): { headSequence: number; headHash: string | null; total: number } {
    return anchors.auditChainHead(this.conn, this.anchorState);
  }

  /** 转发到 anchors.recordAuditAnchor；合同说明见该文件同名函数。 */
  recordAuditAnchor(reason: string): {
    anchorId: number;
    headSequence: number;
    headHash: string | null;
    total: number;
    recordedAt: string;
    reason: string;
  } {
    return anchors.recordAuditAnchor(this.conn, this.anchorState, reason);
  }

  /** 转发到 anchors.auditAnchorRebaseline；合同说明见该文件同名函数。 */
  auditAnchorRebaseline(reason: string, ticket: string): {
    superseded: number[];
    head: { headSequence: number; headHash: string | null; total: number };
    fileEntries: number;
  } {
    return anchors.auditAnchorRebaseline(this.conn, this.anchorState, reason, ticket);
  }

  /** 转发到 citations.recordCitation；合同说明见该文件同名函数。 */
  recordCitation(value: CitationRecord, tenant: { orgId?: string; region?: string } = {}): 'new' | 'existing' {
    return citations.recordCitation(this.conn, value, tenant);
  }

  /** 转发到 citations.citationsForRun；合同说明见该文件同名函数。 */
  citationsForRun(runId: string, tenant: { orgId?: string; region?: string } = {}): CitationRecord[] {
    return citations.citationsForRun(this.conn, runId, tenant);
  }

  /** 转发到 citations.validationsFor；合同说明见该文件同名函数。 */
  validationsFor(knowledgeId: string, revision: number): Array<{ id: string; digest: string; passed: boolean; scope: string }> {
    return citations.validationsFor(this.conn, knowledgeId, revision);
  }

  /** 转发到 citations.receiptsFor；合同说明见该文件同名函数。 */
  receiptsFor(knowledgeId: string, revision?: number): ReceiptRecord[] {
    return citations.receiptsFor(this.conn, knowledgeId, revision);
  }

  /** 转发到 citations.validationRequest；合同说明见该文件同名函数。 */
  validationRequest(requestId: string): ValidationRequestRow | undefined {
    return citations.validationRequest(this.conn, requestId);
  }

  /** 转发到 corpus.replaceDocChunks；合同说明见该文件同名函数。 */
  replaceDocChunks(
    docPath: string,
    docDigest: string,
    chunks: ReadonlyArray<CorpusChunk>,
  ): { docPath: string; docDigest: string; chunks: number } {
    return corpus.replaceDocChunks(this.conn, docPath, docDigest, chunks);
  }

  /** 转发到 corpus.corpusDocState；合同说明见该文件同名函数。 */
  corpusDocState(docPath: string): { docDigest: string; chunks: number } | undefined {
    return corpus.corpusDocState(this.conn, docPath);
  }

  /** 转发到 corpus.searchChunksFts；合同说明见该文件同名函数。 */
  searchChunksFts(
    match: string,
    offset: number,
    limit: number,
    docPrefixes?: readonly string[],
  ): { items: Array<Record<string, unknown>>; total: number } {
    return corpus.searchChunksFts(this.conn, match, offset, limit, docPrefixes);
  }

  /** 转发到 corpus.searchChunksLike；合同说明见该文件同名函数。 */
  searchChunksLike(
    terms: readonly string[],
    offset: number,
    limit: number,
    docPrefixes?: readonly string[],
  ): { items: Array<Record<string, unknown>>; total: number } {
    return corpus.searchChunksLike(this.conn, terms, offset, limit, docPrefixes);
  }

  /** 转发到 events.recentEvents；合同说明见该文件同名函数。 */
  recentEvents(
    id: string,
    offset: number,
    limit: number,
  ): Array<{ sequence: number; id: string; revision: number; operation: string; details: unknown; createdAt: string }> {
    return events.recentEvents(this.conn, id, offset, limit);
  }

  /** 转发到 events.feedbackCounts；合同说明见该文件同名函数。 */
  feedbackCounts(knowledgeId: string, revision: number): Record<FeedbackKind, number> {
    return events.feedbackCounts(this.conn, knowledgeId, revision);
  }

  /** 转发到 flags.flags；合同说明见该文件同名函数。 */
  flags(key: string): { value: string; code?: string; updatedBy: string; updatedAt: string } | undefined {
    return flags.flags(this.conn, key);
  }

  /** 转发到 flags.flagSet；合同说明见该文件同名函数。 */
  flagSet(key: string, value: 'ENABLED' | 'DISABLED', actor: string, at: string, code?: string): void {
    return flags.flagSet(this.conn, key, value, actor, at, code);
  }

  /** 转发到 flags.flagEvents；合同说明见该文件同名函数。 */
  flagEvents(key: string, limit = 50): Array<{ value: string; code?: string; actor: string; createdAt: string }> {
    return flags.flagEvents(this.conn, key, limit);
  }

  /** 转发到 learning.learningCaseGet；合同说明见该文件同名函数。 */
  learningCaseGet(caseId: string): LearningCaseRecord | undefined {
    return learning.learningCaseGet(this.conn, caseId);
  }

  /** 转发到 learning.learningCaseUpdateStatus；合同说明见该文件同名函数。 */
  learningCaseUpdateStatus(caseId: string, status: LearningCaseStatus, proposal?: LearningCaseProposal): LearningCaseRecord {
    return learning.learningCaseUpdateStatus(this.conn, caseId, status, proposal);
  }

  /** 转发到 learning.learningCaseProjectStats；合同说明见该文件同名函数。 */
  learningCaseProjectStats(
    tenant: { orgId?: string; region?: string },
    pluginId: string,
    status?: LearningCaseStatus,
    projectId?: string,
  ): Array<{ projectId: string; total: number; pending: number }> {
    return learning.learningCaseProjectStats(this.conn, tenant, pluginId, status, projectId);
  }

  /** 转发到 misc.nextBindingEpoch；合同说明见该文件同名函数。 */
  nextBindingEpoch(releaseVersion: number): number {
    return misc.nextBindingEpoch(this.conn, releaseVersion);
  }

  /** 转发到 misc.revalidationOpenTargets；合同说明见该文件同名函数。 */
  revalidationOpenTargets(keys: ReadonlyArray<{ knowledgeId: string; revision: number }>): Set<string> {
    return misc.revalidationOpenTargets(this.conn, keys);
  }

  /** 转发到 misc.releaseSetStage；合同说明见该文件同名函数。 */
  releaseSetStage(releaseId: string, from: string, to: string): boolean {
    return misc.releaseSetStage(this.conn, releaseId, from, to);
  }

  /** 实例路径：SQLite 版是库文件路径（getter），PG 侧返回连接标识（见 misc.path）。 */
  get path(): string {
    return misc.path(this.conn);
  }

  /** 消费数据面：SQLite 版是构造期建好的子库（readonly 字段），PG 侧按连接即时构造（getter）。 */
  get consumption(): ConsumptionStore {
    return misc.consumption(this.conn);
  }

  /** 转发到 search.ftsEnabled；SQLite 版是 readonly 字段，这里用 getter 保持 `store.ftsEnabled` 写法。 */
  get ftsEnabled(): boolean {
    return search.ftsEnabled(this.conn);
  }

  /** 转发到 search.chunksFtsEnabled；SQLite 版是 readonly 字段，这里用 getter 保持调用写法。 */
  get chunksFtsEnabled(): boolean {
    return search.chunksFtsEnabled(this.conn);
  }

  /** 转发到 search.profileForRetrieval；合同说明见该文件同名函数。 */
  profileForRetrieval(projectId: string): RetrievalProfile | undefined {
    return search.profileForRetrieval(this.conn, projectId);
  }

  /** 转发到 search.scoped；合同说明见该文件同名函数。 */
  scoped(pluginId: string, projectId?: string, tenant?: { orgId?: string; region?: string }): KnowledgeRecord[] {
    return search.scoped(this.conn, pluginId, projectId, tenant);
  }

  /** 转发到 search.ftsPage；合同说明见该文件同名函数。 */
  ftsPage(
    match: string,
    states: readonly State[],
    pluginId: string,
    projectId: string | undefined,
    facets: Partial<Record<'scenarios' | 'edc' | 'topics', string[]>>,
    offset: number,
    limit: number,
    tenant?: { orgId?: string; region?: string },
  ): { items: KnowledgeRecord[]; total: number; refs: Array<{ id: string; revision: number; digest: string; state: string }> } {
    return search.ftsPage(this.conn, match, states, pluginId, projectId, facets, offset, limit, tenant);
  }

  /** 转发到 seeds.seedImport；合同说明见该文件同名函数。 */
  seedImport(pluginId: string, version: string, hash: string): 'new' | 'existing' {
    return seeds.seedImport(this.conn, pluginId, version, hash);
  }

  /** 转发到 seeds.seedState；合同说明见该文件同名函数。 */
  seedState(pluginId: string, knowledgeId: string): { digest: string; packageVersion: string } | undefined {
    return seeds.seedState(this.conn, pluginId, knowledgeId);
  }

  /** 转发到 seeds.setSeedState；合同说明见该文件同名函数。 */
  setSeedState(pluginId: string, knowledgeId: string, digest: string, packageVersion: string): void {
    return seeds.setSeedState(this.conn, pluginId, knowledgeId, digest, packageVersion);
  }

  /** 转发到 snapshots.optionalSnapshot；合同说明见该文件同名函数。 */
  optionalSnapshot(id: string): unknown | undefined {
    return snapshots.optionalSnapshot(this.conn, id);
  }

  /** 转发到 snapshots.snapshot；合同说明见该文件同名函数。 */
  snapshot(id: string): unknown {
    return snapshots.snapshot(this.conn, id);
  }

  /** 转发到 templates.templateInsert；合同说明见该文件同名函数。 */
  templateInsert(
    record: Omit<TemplateRegistryRecord, 'version' | 'pinned' | 'orgId' | 'region'> & { orgId: string; region: string; asset: Buffer },
  ): { version: number; duplicate: boolean } {
    return templates.templateInsert(this.conn, record);
  }

  /** 转发到 templates.templateResolveLatest；合同说明见该文件同名函数。 */
  templateResolveLatest(
    tenant: { orgId?: string; region?: string },
    pluginId: string,
  ): { record: TemplateRegistryRecord & { asset: Buffer }; pinnedVersion: number | null } | undefined {
    return templates.templateResolveLatest(this.conn, tenant, pluginId);
  }

  /** 转发到 templates.templateList；合同说明见该文件同名函数。 */
  templateList(tenant: { orgId?: string; region?: string }, pluginId: string): TemplateRegistrySummary[] {
    return templates.templateList(this.conn, tenant, pluginId);
  }

  /** 转发到 templates.templateSetPin；合同说明见该文件同名函数。 */
  templateSetPin(tenant: { orgId?: string; region?: string }, pluginId: string, version: number | null): void {
    return templates.templateSetPin(this.conn, tenant, pluginId, version);
  }

  /** 转发到 usage.runUsageUpsert；合同说明见该文件同名函数。 */
  runUsageUpsert(rows: ReadonlyArray<RunUsageRow>): void {
    return usage.runUsageUpsert(this.conn, rows);
  }

  /** 转发到 usage.runUsageFor；合同说明见该文件同名函数。 */
  runUsageFor(knowledgeId: string, revision: number): RunUsageSummary {
    return usage.runUsageFor(this.conn, knowledgeId, revision);
  }

  /** 转发到 usage.runRuleUsageUpsert；合同说明见该文件同名函数。 */
  runRuleUsageUpsert(rows: ReadonlyArray<RunRuleUsageRow>): void {
    return usage.runRuleUsageUpsert(this.conn, rows);
  }

  /** 转发到 usage.runRuleUsageFor；合同说明见该文件同名函数。 */
  runRuleUsageFor(runId: string): RunRuleUsageRow[] {
    return usage.runRuleUsageFor(this.conn, runId);
  }

  /** 转发到 backup.backup；PG 侧用 pg_dump（文件 → custom，目录 → directory），合同见该文件同名函数。 */
  backup(targetPath: string): void {
    return backup.backup(this.conn, targetPath, this.connectionString);
  }

  /** 转发到 projections.projection；合同说明见该文件同名函数。 */
  projection(key: string): ProjectionRecord | undefined {
    return projections.projection(this.conn, key);
  }

  /** 转发到 projections.projectionsFor；合同说明见该文件同名函数。 */
  projectionsFor(pluginId: string, limit: number, outcome?: ProjectionOutcome): ProjectionRecord[] {
    return projections.projectionsFor(this.conn, pluginId, limit, outcome);
  }

  /** 转发到 projections.recordProjection；合同说明见该文件同名函数。 */
  recordProjection(value: ProjectionRecord): void {
    return projections.recordProjection(this.conn, value);
  }

  /** 转发到 projections.claimProjection；合同说明见该文件同名函数。 */
  claimProjection(projectionKey: string, claimant: string, claimedAt: string): boolean {
    return projections.claimProjection(this.conn, projectionKey, claimant, claimedAt);
  }

  /** 转发到 projections.projectionMetrics；合同说明见该文件同名函数。 */
  projectionMetrics(
    pluginId: string,
  ): { delivered: number; pendingAnalysis: number; claimed: number; candidate: number; noReusable: number } {
    return projections.projectionMetrics(this.conn, pluginId);
  }
}
