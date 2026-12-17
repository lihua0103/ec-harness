/** 同步单 store 集成测试的回滚式 PG 夹具：本轮隔离运行器的唯一应用库上复用一个本进程共享的
 *  专属 schema（围栏合同形状 ecctlx_r_<8 位 hex>_t_rollback_<10 位 hex>，随机 hex 每进程一枚，
 *  不在进程内删除，隔离实例停止时随自建数据目录统一回收），整组测试只初始化一次权威控制 DDL
 *  （与生产 store.ts 同一物理文件的 pg/control-schema.sql，运行时读入）；每例用真实
 *  PgPlatformStore（原门面同款 writerLease 语义：真取租约、真心跳、直写围栏全开，不空壳、
 *  不 mock、不禁用）在一个外层事务里跑，正常走完后用私有标识异常让事务走 ROLLBACK，例间只
 *  回滚写入，预建表与 schema 保留。search_path 经连接串 options 固定到共享 schema（桥级断连
 *  重建后由连接串重放，绝不回落 public），连接后显式核实 current_schema。并发同一 schema 由
 *  PG 会话级 advisory lock 保证初始化与整例排他；收尾 finally 关 store 与锁连接。仅允许在
 *  隔离运行器内运行：任何连接前经统一入口 requireIsolatedPg（./isolated-pg-config.ts）校验
 *  本轮环境，缺失或不一致直接拒绝并提示隔离启动命令。绝不 DROP/TRUNCATE/DELETE。 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PgConnection } from '../src/pg/pg-connection.js';
import { PgPlatformStore } from '../src/pg/pg-platform-store.js';
import { requireIsolatedPg, type IsolatedPgConfig } from './isolated-pg-config.js';

/** 本进程共享 schema 名：围栏合同第三种形状（ecctlx_r_<8 位小写 hex>_t_rollback_<10 位小写
 *  hex>，hex 随机自 crypto.randomBytes）。每进程一枚：同 schema 的初始化与整例排他由 advisory
 *  lock 保证，不同进程天然隔离；不在进程内删除，隔离实例停止时随自建数据目录统一回收。 */
const slotSchemaName = `ecctlx_r_${randomBytes(4).toString('hex')}_t_rollback_${randomBytes(5).toString('hex')}`;

/** 带固定 search_path 的共享 schema 连接串：单个 options=-c search_path=<schema> query（W2
 *  围栏唯一放行形态），桥级断连重建后由连接串重放，不落 public。 */
const slotUrl = (config: IsolatedPgConfig, schema: string): string =>
  `${config.url}?options=${encodeURIComponent(`-c search_path=${schema}`)}`;

/** slot schema 的会话级 advisory lock 键：整例排他（含首次初始化），同串同锁，跨进程串行。 */
const slotLockSql = (schema: string): string =>
  `SELECT pg_advisory_lock(hashtext('ec-clinical/rollback-platform-store/${schema}'))`;
const slotUnlockSql = (schema: string): string =>
  `SELECT pg_advisory_unlock(hashtext('ec-clinical/rollback-platform-store/${schema}'))`;

/** 权威控制 DDL：与生产 store.ts 同一物理文件（store.ts 从 src/store.ts 以
 *  '../pg/control-schema.sql' 解析；本夹具从 tests/ 用同一相对路径，落在同一个文件上），
 *  进程内读一次，运行时加载。 */
const CONTROL_PG_SCHEMA_PATH = fileURLToPath(new URL('../pg/control-schema.sql', import.meta.url));
let controlSchemaSql: string | null = null;
const controlSchemaSqlText = (): string => (controlSchemaSql ??= readFileSync(CONTROL_PG_SCHEMA_PATH, 'utf8'));

/** 本进程已确认 DDL 在场的 slot schema：初始化仅一次（表在场双检，advisory lock 排除并发初始化）。 */
const initializedSchemas = new Set<string>();

/** 建好共享 schema 并保证权威 DDL 在场（自动提交，不删除任何对象）：schema 缺才建；核心表
 *  缺才灌完整 DDL（CREATE TABLE IF NOT EXISTS 系幂等语句，与生产模板库同源）。 */
const ensureSlotSchema = (lock: PgConnection, schema: string): void => {
  lock.exec(`CREATE SCHEMA IF NOT EXISTS ${schema}`);
  if (initializedSchemas.has(schema)) return;
  const seeded = lock.prepare('SELECT to_regclass(?) AS oid').get(`${schema}.app_releases`) as
    { oid: string | number | null } | undefined;
  if (seeded?.oid != null) {
    initializedSchemas.add(schema);
    return;
  }
  lock.exec(controlSchemaSqlText());
  initializedSchemas.add(schema);
};

/** 连接后显式核实 current_schema 落在共享 schema：绝不静默回落 public。 */
const assertSlotSearchPath = (conn: PgConnection, schema: string): void => {
  const row = conn.prepare('SELECT current_schema()::text AS s').get() as { s: string | null } | undefined;
  if (row?.s !== schema) {
    throw new Error(`withRollbackPlatformStore: current_schema=${String(row?.s)} ≠ 共享 schema ${schema}（search_path 不在共享 schema 上）`);
  }
};

/** 私有回滚标识：回调正常走完后抛出，让外层 store.transaction 走 ROLLBACK；夹具只捕获这一个值。 */
const ROLLBACK_MARKER = Symbol('withRollbackPlatformStore 例末回滚标识');

const isThenable = (value: unknown): boolean =>
  typeof value === 'object' && value !== null && typeof (value as { then?: unknown }).then === 'function';

/**
 * 在共享 slot schema 的外层事务里跑一例：先过统一入口 requireIsolatedPg；advisory lock 拿到
 * 整例排他后建 schema/灌 DDL（仅一次）；构造真实 PgPlatformStore（writerLease 同原门面语义）；
 * fn 在 store.transaction 里跑，正常结束抛私有标识触发整体 ROLLBACK（写入不落盘，预建表与
 * schema 保留），断言错误原样透传（事务已回滚），异步回调直接拒绝；finally 关 store、放锁、
 * 断开锁连接。
 */
export function withRollbackPlatformStore(fn: (store: PgPlatformStore) => unknown): void {
  const config = requireIsolatedPg();
  const schema = slotSchemaName;
  const lock = new PgConnection(slotUrl(config, schema));
  try {
    lock.exec(slotLockSql(schema));
    ensureSlotSchema(lock, schema);
    const store = new PgPlatformStore({
      connectionString: slotUrl(config, schema),
      writerLease: true, // 原门面 writerLease 语义：真取租约 + 直写围栏，不空壳、不 mock、不禁用。
    });
    try {
      assertSlotSearchPath(store.db, schema);
      try {
        store.transaction(() => {
          const result = fn(store);
          if (isThenable(result)) {
            throw new Error('withRollbackPlatformStore: 回调必须是同步函数，异步回调被拒绝');
          }
          throw ROLLBACK_MARKER;
        });
      } catch (error) {
        if (error !== ROLLBACK_MARKER) throw error; // 断言失败等原样透传（事务已回滚）
      }
    } finally {
      store.close();
    }
  } finally {
    try {
      lock.exec(slotUnlockSql(schema));
    } catch {
      // 锁连接已不可用：会话结束即释放 advisory lock。
    }
    try {
      lock.close();
    } catch {
      // 已断连：整例排他目标已达成。
    }
  }
}
