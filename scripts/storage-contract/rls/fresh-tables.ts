/** 新建空库取用户表清单（STG-12 行级安全登记对账的「实测」一侧）。
 *  各建一个临时空库：只经 PlatformStore / KnowledgeStore 构造函数建库（与
 *  adapters/<backend>/support.ts 现有做法一致），随后用只读连接读 sqlite_master 里
 *  type='table' 且不以 sqlite_ 开头的表名，按名排序返回；临时目录建在
 *  os.tmpdir 的 mkdtemp 下，用完清理。两个 store 按需动态导入：控制面适配器
 *  不会加载知识库的 store，反之亦然。 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** FTS5 影子表由 SQLite 自动创建，不是业务表，不参与 RLS 登记核对。
 *  影子表名形如 <主表>_fts、<主表>_fts_<后缀>（_config/_content/_data/_docsize/_idx/
 *  _segments/_segdir/_stat），或以 _fts_ 开头的独立表。 */
function isFtsShadowTable(name: string): boolean {
  if (name.startsWith('_fts_')) return true;
  return /_fts(_|$)/.test(name);
}

/** 只读连接读用户表名（type='table' 且不以 sqlite_ 开头），按名排序。 */
function readUserTables(dbPath: string): string[] {
  const db = new DatabaseSync(dbPath, { readOnly: true, allowExtension: false });
  try {
    const rows = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all() as Array<{ name: string }>;
    return rows.map((row) => row.name).filter((name) => !isFtsShadowTable(name));
  } finally {
    db.close();
  }
}

/** 控制面：新建 PlatformStore 空库 → 用户表清单。建库失败原样上抛，由探针降级为 ERROR。 */
export async function freshControlTables(): Promise<string[]> {
  const root = mkdtempSync(join(tmpdir(), 'stg02rls-control-'));
  const dbPath = join(root, 'control.sqlite');
  try {
    const { PlatformStore } = await import('../../../packages/platform-control/src/store.ts');
    const store = new PlatformStore(dbPath);
    store.close();
    return readUserTables(dbPath);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

/** 知识库：新建 KnowledgeStore 空库 → 用户表清单。建库失败原样上抛，由探针降级为 ERROR。 */
export async function freshKnowledgeTables(): Promise<string[]> {
  const root = mkdtempSync(join(tmpdir(), 'stg02rls-knowledge-'));
  const dbPath = join(root, 'knowledge.sqlite');
  try {
    const { KnowledgeStore } = await import('../../../packages/platform-knowledge/src/store.ts');
    const store = new KnowledgeStore(dbPath);
    store.close();
    return readUserTables(dbPath);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}
