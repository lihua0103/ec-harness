/** 控制面 schema 第 7 级（recovery-fence）：给「恢复代次栅栏」落库侧硬约束。
 *  三张外发随表各补一列 recovery_epoch：行签发时记下当时代次，回执/派发/外发判定用它与
 *  已安装代次比对，旧代次的晚到回执只作对账、旧代次的外发物一律作废（R10）。
 *  两张新表：recovery_fence 是库内已安装代次的单行状态（fence_id 恒为 1）；recovery_fence_events
 *  是栅栏安装的追加事件账（from/to 代次与各项计数），仅作审计证据、不参与判定。
 *  第 7 级已挂进 CONTROL_SCHEMA_STEPS，user_version 由阶梯统一推进；本文件只动库侧结构、可重复执行。
 *  recovery_fence_events.sequence 去掉 AUTOINCREMENT（SQLite 专有），PG 侧自增由 pg/control-schema.sql 的 IDENTITY 提供。 */
import { DatabaseSync } from 'node:sqlite';

/** 一条存量表补列：column 是目标列名，statement 是列缺失时执行的 ALTER 原文。 */
interface ColumnAddition {
  table: string;
  column: string;
  statement: string;
}

/** 三张外发随表的代次列：存量行缺省 0（从未标注代次，视为第 0 代）。 */
const RECOVERY_FENCE_COLUMNS: ColumnAddition[] = [
  {
    table: 'outbox_messages',
    column: 'recovery_epoch',
    statement: 'ALTER TABLE outbox_messages ADD COLUMN recovery_epoch INTEGER NOT NULL DEFAULT 0',
  },
  {
    table: 'launch_attempts',
    column: 'recovery_epoch',
    statement: 'ALTER TABLE launch_attempts ADD COLUMN recovery_epoch INTEGER NOT NULL DEFAULT 0',
  },
  {
    table: 'spawn_permits',
    column: 'recovery_epoch',
    statement: 'ALTER TABLE spawn_permits ADD COLUMN recovery_epoch INTEGER NOT NULL DEFAULT 0',
  },
];

/** 栅栏相位全集，与 platform-runtime/src/operations/recovery-fence.ts 的 RecoveryPhase 一一对应：
 *  SERVING 在役、DRAINING 已停发、FENCED 写入口已装栅栏、RECOVERING 核对与新代次验权中。
 *  recovery_fence.phase 的 CHECK 由本数组拼出，库侧接受的相位不多不少。 */
export const RECOVERY_FENCE_PHASES = ['SERVING', 'DRAINING', 'FENCED', 'RECOVERING'] as const;

/** 栅栏两张新表的 DDL 原文：单行状态表 + 追加事件表；STRICT 已去掉（SQLite 专有，PG 不支持）。 */
export const RECOVERY_FENCE_SCHEMA_DDL = `
    -- 库内已安装代次的单行状态：fence_id 恒为 1，全库至多一行。
    CREATE TABLE IF NOT EXISTS recovery_fence(
      fence_id INTEGER PRIMARY KEY CHECK(fence_id = 1),
      installed_epoch INTEGER NOT NULL,
      phase TEXT NOT NULL,
      installed_at TEXT NOT NULL,
      actor TEXT NOT NULL,
      reason TEXT,
      CHECK(phase IN (${RECOVERY_FENCE_PHASES.map((phase) => `'${phase}'`).join(',')}))
    );
    -- 栅栏安装事件的追加账：每次安装一行，from_epoch 为安装前的代次（首装为 0）。
    CREATE TABLE IF NOT EXISTS recovery_fence_events(
      sequence INTEGER PRIMARY KEY,
      at TEXT NOT NULL,
      actor TEXT NOT NULL,
      action TEXT NOT NULL,
      from_epoch INTEGER NOT NULL,
      to_epoch INTEGER NOT NULL,
      detail TEXT
    );
`;

/** 列不存在才执行 ALTER；table_info 顺序即列序，存在与否只看列名。副作用：可能执行一条 ALTER TABLE。 */
function addColumnIfMissing(db: DatabaseSync, entry: ColumnAddition): void {
  const columns = db.prepare(`PRAGMA table_info(${JSON.stringify(entry.table)})`).all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === entry.column)) db.exec(entry.statement);
}

/** 第 7 级整体入口：三张外发随表补 recovery_epoch 列、建栅栏两张表；已处于第 7 级形态的库
 *  重复执行无副作用。只动库侧结构，user_version 由阶梯推进。
 *  副作用：可能执行 ALTER TABLE 与 CREATE TABLE。 */
export function applyLevel7Schema(db: DatabaseSync): void {
  for (const entry of RECOVERY_FENCE_COLUMNS) addColumnIfMissing(db, entry);
  db.exec(RECOVERY_FENCE_SCHEMA_DDL);
}
