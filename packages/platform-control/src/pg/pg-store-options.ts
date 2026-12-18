/** PgPlatformStore 的连接与写权配置。连接串优先取显式参数，其次环境变量；不内置任何凭据。 */

export interface PgWriterLeaseOptions {
  /** 租约有效期（毫秒，默认 30000）。 */
  ttlMs?: number;
  /** 心跳间隔（毫秒，默认 ttlMs/3；0 关闭心跳）。 */
  heartbeatMs?: number;
}

export interface PgStoreOptions {
  /** 显式连接串；缺省时按环境变量解析。 */
  connectionString?: string;
  /** 仅可信部署装配传入。启用固定机构的受限写者会话，拒绝未迁移的库。 */
  deploymentOrgId?: string;
  /** 单写者租约（PLT-02/NFR-03）：部署路径（bootstrap）默认开启，raw 构造器显式传入才开启；
   *  显式 false 关闭。SQLite 侧仍保持 opt-in（文件锁兜底）。 */
  writerLease?: boolean | PgWriterLeaseOptions;
}

const ENV_URL = 'EC_CLINICAL_PG_URL';

/** 解析连接串：显式参数 > EC_CLINICAL_PG_URL > 标准 PG* 变量拼装。都没有就拒绝启动，不猜默认库。 */
export function resolvePgConnectionString(options: PgStoreOptions = {}): string {
  if (options.connectionString) return options.connectionString;
  const url = process.env[ENV_URL];
  if (url) return url;
  const user = process.env.PGUSER;
  const database = process.env.PGDATABASE;
  if (!user || !database) throw new Error('PG_CONNECTION_STRING_REQUIRED');
  const host = process.env.PGHOST ?? 'localhost';
  const port = process.env.PGPORT ?? '5432';
  const password = process.env.PGPASSWORD;
  const credentials = password === undefined
    ? encodeURIComponent(user)
    : `${encodeURIComponent(user)}:${encodeURIComponent(password)}`;
  return `postgresql://${credentials}@${host}:${port}/${encodeURIComponent(database)}`;
}
