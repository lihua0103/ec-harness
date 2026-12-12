/** KNW-12 持久化权威登记：把 bindId → runId 台账从进程内 Map 落到 `knowledge_bindings` 表。
 *
 *  与 authoritative-binding.ts 的接口与不变量一致（登记即 active、同一 runId 最多一个 active、
 *  重复 bindId 拒绝、supersede 后不可再被派发命中）；差别只在存储：连接由调用方注入，本模块
 *  不打开连接、不读系统时钟，登记时刻仍由调用方给出。
 *
 *  表结构复用 authoritative-binding-schema.ts 已声明的 DDL/部分唯一索引——本模块只执行既有
 *  建表语句，不新增列、不改状态枚举，也不自带迁移。
 */
import type { DatabaseSync } from 'node:sqlite';
import {
  KNOWLEDGE_BINDINGS_ACTIVE_RUN_INDEX,
  KNOWLEDGE_BINDINGS_DDL,
  validateRegisterInput,
  type KnowledgeBindingRecord,
  type KnowledgeBindingStatus,
  type RegisterKnowledgeBindingInput,
} from './authoritative-binding-schema.js';
import {
  KNOWLEDGE_BINDING_DUPLICATE,
  KNOWLEDGE_BINDING_NOT_ACTIVE,
  KNOWLEDGE_BINDING_RUN_ALREADY_ACTIVE,
  KNOWLEDGE_RUN_BINDING_UNAVAILABLE,
} from './authoritative-binding.js';

const decode = (row: Record<string, unknown>): KnowledgeBindingRecord => ({
  bindId: String(row.bind_id),
  runId: String(row.run_id),
  pluginId: String(row.plugin_id),
  orgId: String(row.org_id),
  region: String(row.region),
  digest: String(row.digest),
  registeredAt: String(row.registered_at),
  status: String(row.status) as KnowledgeBindingStatus,
});

const copy = (record: KnowledgeBindingRecord): KnowledgeBindingRecord => ({ ...record });

/** 权威登记台账（SQLite 持久化）：registerBinding / resolveBindingForRun / supersedeBinding。
 *  构造时执行既有 DDL（CREATE TABLE IF NOT EXISTS + 部分唯一索引），已有表原样复用。 */
export class SqliteAuthoritativeBindingRegistry {
  constructor(private readonly db: DatabaseSync) {
    this.db.exec(KNOWLEDGE_BINDINGS_DDL);
    this.db.exec(KNOWLEDGE_BINDINGS_ACTIVE_RUN_INDEX);
  }

  /** 登记绑定（固定 active）。重复 bindId、同 runId 双 active、字段非法一律拒绝，零写入。 */
  registerBinding(input: RegisterKnowledgeBindingInput): KnowledgeBindingRecord {
    validateRegisterInput(input);
    if (this.getBinding(input.bindId) !== undefined) {
      throw new Error(`${KNOWLEDGE_BINDING_DUPLICATE}:${input.bindId}`);
    }
    const existing = this.findActiveByRun(input.runId);
    if (existing !== undefined) {
      throw new Error(`${KNOWLEDGE_BINDING_RUN_ALREADY_ACTIVE}:${input.runId}/${existing.bindId}`);
    }
    this.db.prepare(
      `INSERT INTO knowledge_bindings(bind_id,run_id,plugin_id,org_id,region,digest,registered_at,status)
       VALUES(?,?,?,?,?,?,?,'active')`,
    ).run(input.bindId, input.runId, input.pluginId, input.orgId, input.region, input.digest, input.registeredAt);
    return copy({ ...input, status: 'active' });
  }

  /** 派发前取绑定：只认 active；取不到即抛 KNOWLEDGE_RUN_BINDING_UNAVAILABLE，绝不返回空。 */
  resolveBindingForRun(runId: string): KnowledgeBindingRecord {
    const record = this.findActiveByRun(runId);
    if (record === undefined) throw new Error(`${KNOWLEDGE_RUN_BINDING_UNAVAILABLE}:${runId}`);
    return copy(record);
  }

  /** 用新绑定取代旧绑定：旧绑定置 superseded（此后不可被 resolve 命中），新绑定须另一次登记。 */
  supersedeBinding(bindId: string, supersededAt: string): KnowledgeBindingRecord {
    const record = this.getBinding(bindId);
    if (record === undefined) throw new Error(`${KNOWLEDGE_BINDING_NOT_ACTIVE}:${bindId}`);
    if (record.status !== 'active') throw new Error(`${KNOWLEDGE_BINDING_NOT_ACTIVE}:${bindId}`);
    if (!Number.isFinite(Date.parse(supersededAt))) {
      throw new Error('KNOWLEDGE_BINDING_FIELD_INVALID:supersededAt');
    }
    this.db.prepare("UPDATE knowledge_bindings SET status='superseded' WHERE bind_id=?").run(bindId);
    return copy({ ...record, status: 'superseded' });
  }

  /** 按 bindId 读一条（含非 active）：审计/排障用；取不到返回 undefined。 */
  getBinding(bindId: string): KnowledgeBindingRecord | undefined {
    const row = this.db.prepare('SELECT * FROM knowledge_bindings WHERE bind_id=?').get(bindId);
    return row === undefined ? undefined : decode(row as Record<string, unknown>);
  }

  /** 当前 active 绑定条数（测试与运维读数）。 */
  activeCount(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS count FROM knowledge_bindings WHERE status='active'")
      .get() as { count?: number } | undefined;
    return Number(row?.count ?? 0);
  }

  private findActiveByRun(runId: string): KnowledgeBindingRecord | undefined {
    const row = this.db.prepare(
      "SELECT * FROM knowledge_bindings WHERE run_id=? AND status='active' LIMIT 1",
    ).get(runId);
    return row === undefined ? undefined : decode(row as Record<string, unknown>);
  }
}

/** 便捷工厂：注入已打开的控制面/知识服务连接。 */
export const createSqliteAuthoritativeBindingRegistry = (
  db: DatabaseSync,
): SqliteAuthoritativeBindingRegistry => new SqliteAuthoritativeBindingRegistry(db);
