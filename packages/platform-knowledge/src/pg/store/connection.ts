/** 知识包 PG store 分批函数的连接契约。
 *
 *  知识包不依赖 `@ec-clinical/platform-control`（见 pg-store-options.ts 文件头），故不复用其
 *  PgConnection；这里只声明分批函数真正用到的三个能力，口径与 PgKnowledgeStore 的私有
 *  query / execute / transaction 一致。主类在构造时用箭头函数把自身实例包成该契约下发。
 */
import type { AnchorState } from './anchors.js';

export type PgRow = Record<string, unknown>;

export interface PgKnowledgeConn {
  /** 查询：`?` 占位符由主类转换成 PostgreSQL 的 $1..$n。 */
  query(sql: string, params?: unknown[]): PgRow[];
  /** 执行写语句，返回受影响行数（rowCount）。 */
  execute(sql: string, params?: unknown[]): number;
  /** 可重入事务：外层 BEGIN，内层 SAVEPOINT。 */
  transaction<T>(action: () => T): T;
  /** store 级配置：审计链 prev_hash 唯一冲突（并发分叉）的重试次数。 */
  readonly auditRetryLimit: number;
  /** 物理库经 DBA 验证并与服务端固定配置核对后的唯一组织。 */
  readonly instanceOrgId?: string;
  /** 锚点面实例状态（sink 引用/装配结论/库标识缓存）；周期锚点写前见证经它下发给分批函数。 */
  readonly anchorState: AnchorState;
}
