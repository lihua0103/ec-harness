/** 控制面 schema 第 6 级追加项（formation-initiator）：formations 记住队形发起人。
 *  契约：队形内所有步骤 Run 的创建主体以 initiated_by 为准（服务主体过不了创建决策门，
 *  必须以发起人身份建 Run）；initiator_kind 与平台 Principal 的 kind 同域，存量行缺省 operator。
 *  补列按 PRAGMA table_info 判断后逐条 ALTER，老库升级与新库建表走同一入口。 */
import type { PgConnection } from './pg/pg-connection.js';

/** 一条存量表补列：column 是目标列名，statement 是列缺失时执行的 ALTER 原文。 */
interface ColumnAddition {
  table: string;
  column: string;
  statement: string;
}

/** formations 的 2 个发起人列；initiated_by 允许 NULL（存量行读回空串），kind 缺省 operator。 */
const FORMATION_INITIATOR_COLUMNS: ColumnAddition[] = [
  { table: 'formations', column: 'initiated_by', statement: 'ALTER TABLE formations ADD COLUMN initiated_by TEXT' },
  { table: 'formations', column: 'initiator_kind', statement: "ALTER TABLE formations ADD COLUMN initiator_kind TEXT NOT NULL DEFAULT 'operator'" },
];

/** 列不存在才执行 ALTER；information_schema 顺序即列序，存在与否只看列名。副作用：可能执行一条 ALTER TABLE。 */
function addColumnIfMissing(db: PgConnection, entry: ColumnAddition): void {
  const columns = db
    .prepare('SELECT column_name FROM information_schema.columns WHERE table_schema=current_schema() AND table_name=?')
    .all(entry.table) as Array<{ column_name: string }>;
  if (!columns.some((column) => column.column_name === entry.column)) db.exec(entry.statement);
}

/** 给 formations 补发起人两列；已存在的列跳过，重复执行无副作用。
 *  副作用：可能执行 ALTER TABLE。 */
export function applyFormationInitiatorSchema(db: PgConnection): void {
  for (const entry of FORMATION_INITIATOR_COLUMNS) addColumnIfMissing(db, entry);
}
