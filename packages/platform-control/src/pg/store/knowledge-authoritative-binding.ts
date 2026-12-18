/** KNW-12 持久化权威登记（PG 移植）：把 bindId → runId 台账落到 `knowledge_bindings` 表。
 *
 *  从 knowledge 包 SQLite 口（binding/authoritative-binding-store.ts）真移植：接口与不变量一致
 *  （登记即 active、同一 runId 最多一个 active、重复 bindId 拒绝、supersede 后不可再被派发命中）；
 *  差别只在存储方言——连接由控制面注入（store.db 的 PgConnection 兼容视图，`?` 占位符统一转 $n），
 *  本模块不打开连接、不读系统时钟，登记时刻仍由调用方给出。
 *
 *  DDL 与错误码原文本地承载（与 knowledge binding/authoritative-binding-schema.ts 同文）：那两个
 *  常量面随 knowledge 删除 SQLite 口后不再从包出口暴露，控制面自持同一文本保证表结构不漂移。
 *  字段类型（KnowledgeBindingRecord/RegisterKnowledgeBindingInput）仍从 knowledge `./binding`
 *  入口引用，保持与知识侧单一出处。 */
import type { PgConnection } from '../pg-connection.js';
import type {
  KnowledgeBindingRecord,
  KnowledgeBindingStatus,
  RegisterKnowledgeBindingInput,
} from '@ec-clinical/platform-knowledge/binding';

/** 错误码（与 knowledge authoritative-binding.ts 同值：跨包语义不漂移）。 */
const KNOWLEDGE_BINDING_DUPLICATE = 'KNOWLEDGE_BINDING_DUPLICATE';
const KNOWLEDGE_BINDING_NOT_ACTIVE = 'KNOWLEDGE_BINDING_NOT_ACTIVE';
const KNOWLEDGE_BINDING_RUN_ALREADY_ACTIVE = 'KNOWLEDGE_BINDING_RUN_ALREADY_ACTIVE';
const KNOWLEDGE_RUN_BINDING_UNAVAILABLE = 'KNOWLEDGE_RUN_BINDING_UNAVAILABLE';

/** 建表 DDL：状态有 CHECK 约束；同一 run_id 的 active 由部分唯一索引保证最多一条（幂等可重放）。 */
const KNOWLEDGE_BINDINGS_DDL = `CREATE TABLE IF NOT EXISTS knowledge_bindings (
  bind_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  plugin_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  region TEXT NOT NULL,
  digest TEXT NOT NULL,
  registered_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'superseded', 'revoked'))
)`;
const KNOWLEDGE_BINDINGS_ACTIVE_RUN_INDEX = `CREATE UNIQUE INDEX IF NOT EXISTS knowledge_bindings_active_run
  ON knowledge_bindings (run_id) WHERE status = 'active'`;

/** 登记输入封闭校验：字段缺失或空串一律拒绝，绝不带半条记录进表（与 knowledge 口同规则）。 */
function validateBindingInput(input: RegisterKnowledgeBindingInput): RegisterKnowledgeBindingInput {
  for (const field of ['bindId', 'runId', 'pluginId', 'orgId', 'region', 'digest', 'registeredAt'] as const) {
    const value = input[field];
    if (typeof value !== 'string' || value === '') throw new Error(`KNOWLEDGE_BINDING_FIELD_INVALID:${field}`);
  }
  if (!Number.isFinite(Date.parse(input.registeredAt))) {
    throw new Error('KNOWLEDGE_BINDING_FIELD_INVALID:registeredAt');
  }
  return input;
}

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

/** 权威登记台账（PG 持久化）：registerBinding / resolveBindingForRun / supersedeBinding。
 *  控制库由迁移提供表与部分唯一索引，独立夹具沿用建表入口。 */
export class PgAuthoritativeBindingRegistry {
  private readonly conn: PgConnection;
  constructor(conn: PgConnection) {
    this.conn = conn;
    if (!conn.migratedControlSchema) {
      this.conn.exec(KNOWLEDGE_BINDINGS_DDL);
      this.conn.exec(KNOWLEDGE_BINDINGS_ACTIVE_RUN_INDEX);
    }
  }

  /** 登记绑定（固定 active）。重复 bindId、同 runId 双 active、字段非法一律拒绝，零写入。 */
  registerBinding(input: RegisterKnowledgeBindingInput): KnowledgeBindingRecord {
    validateBindingInput(input);
    if (this.getBinding(input.bindId) !== undefined) {
      throw new Error(`${KNOWLEDGE_BINDING_DUPLICATE}:${input.bindId}`);
    }
    const existing = this.findActiveByRun(input.runId);
    if (existing !== undefined) {
      throw new Error(`${KNOWLEDGE_BINDING_RUN_ALREADY_ACTIVE}:${input.runId}/${existing.bindId}`);
    }
    this.conn.prepare(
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
    this.conn.prepare("UPDATE knowledge_bindings SET status='superseded' WHERE bind_id=?").run(bindId);
    return copy({ ...record, status: 'superseded' });
  }

  /** 按 bindId 读一条（含非 active）：审计/排障用；取不到返回 undefined。 */
  getBinding(bindId: string): KnowledgeBindingRecord | undefined {
    const row = this.conn.prepare('SELECT * FROM knowledge_bindings WHERE bind_id=?').get(bindId);
    return row === undefined ? undefined : decode(row as Record<string, unknown>);
  }

  /** 当前 active 绑定条数（测试与运维读数）。 */
  activeCount(): number {
    const row = this.conn.prepare("SELECT COUNT(*) AS count FROM knowledge_bindings WHERE status='active'")
      .get() as { count?: number | string } | undefined;
    return Number(row?.count ?? 0);
  }

  private findActiveByRun(runId: string): KnowledgeBindingRecord | undefined {
    const row = this.conn.prepare(
      "SELECT * FROM knowledge_bindings WHERE run_id=? AND status='active' LIMIT 1",
    ).get(runId);
    return row === undefined ? undefined : decode(row as Record<string, unknown>);
  }
}

/** 便捷工厂：注入已打开的控制面连接（store.db 的 PgConnection 兼容视图）。 */
export const createPgAuthoritativeBindingRegistry = (
  conn: PgConnection,
): PgAuthoritativeBindingRegistry => new PgAuthoritativeBindingRegistry(conn);
