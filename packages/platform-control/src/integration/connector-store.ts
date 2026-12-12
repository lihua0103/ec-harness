/** 企业集成连接器登记（ENT-05）：integration_connectors 一张表的读写。
 *  登记边界复用 validateConnector：非法声明（缺字段、出站无幂等键或外部确认、合同版本非法等）
 *  一律拒绝，不落库。同一 connector_id 重复登记幂等，以首见声明为准。
 *  全部函数收连接参数（PgConnection 或同形状的同步连接），供服务层一行委托；不自带事务。 */
import { PlatformError } from '../registry.js';
import {
  validateConnector,
  type ConnectorConfirmation,
  type ConnectorDescriptor,
  type ConnectorDirection,
} from './connector-contract.js';

/** 一行查询结果：列名到值。 */
export interface SqlRow {
  [column: string]: unknown;
}

/** 同步 SQL 语句面：与 PgConnection.prepare 和 node:sqlite 的 StatementSync 同形状。 */
export interface SqlStatement {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): SqlRow | undefined;
  all(...params: unknown[]): SqlRow[];
}

/** 同步 SQL 连接面：只要求 prepare；PgConnection 与 DatabaseSync 都满足。 */
export interface SqlConnection {
  prepare(sql: string): SqlStatement;
}

/** 建表只需 exec；DatabaseSync 与 PgConnection 都满足。 */
export interface SchemaExec {
  exec(sql: string): void;
}

/** integration_connectors 的建表 DDL；幂等，可随每次调用重放。 */
export const INTEGRATION_CONNECTOR_SCHEMA_DDL = `
    CREATE TABLE IF NOT EXISTS integration_connectors(
      connector_id TEXT PRIMARY KEY,
      direction TEXT NOT NULL,
      purpose TEXT NOT NULL,
      data_boundary TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      external_confirmation TEXT NOT NULL,
      compensation TEXT,
      status TEXT NOT NULL,
      registered_at TEXT NOT NULL
    );
`;

/** 第 10 级阶梯入口：建 integration_connectors；CREATE TABLE IF NOT EXISTS 可重放。 */
export function applyIntegrationConnectorSchema(store: SchemaExec): void {
  store.exec(INTEGRATION_CONNECTOR_SCHEMA_DDL);
}

/** 登记条目：连接声明的持久化事实；compensation 未声明时为 null。 */
export interface ConnectorRegistration {
  connectorId: string;
  direction: ConnectorDirection;
  purpose: string;
  dataBoundary: string;
  idempotencyKey: string;
  externalConfirmation: ConnectorConfirmation;
  /** 登记状态：目前只有 REGISTERED（登记即生效，停用走后续独立动作）。 */
  status: string;
  compensation: string | null;
  registeredAt: string;
}

/** 连接器登记台账的公开方法面。 */
export interface ConnectorStore {
  /** 校验并登记一条连接声明；非法声明抛 INTEGRATION_CONNECTOR_INVALID（detail 为错误码序列）。 */
  register(descriptor: ConnectorDescriptor): ConnectorRegistration;
  /** 按连接器 ID 读取登记；未知 ID 返回 undefined。 */
  get(connectorId: string): ConnectorRegistration | undefined;
  /** 全部登记，按 registered_at、connector_id 排序。 */
  list(): ConnectorRegistration[];
}

/** 解码 integration_connectors 一行；可空列如实给 null。 */
const decodeRow = (row: SqlRow): ConnectorRegistration => ({
  connectorId: String(row.connector_id),
  direction: String(row.direction) as ConnectorDirection,
  purpose: String(row.purpose),
  dataBoundary: String(row.data_boundary),
  idempotencyKey: String(row.idempotency_key),
  externalConfirmation: String(row.external_confirmation) as ConnectorConfirmation,
  status: String(row.status),
  compensation: row.compensation === null || row.compensation === undefined ? null : String(row.compensation),
  registeredAt: String(row.registered_at),
});

/** 创建 PG 版登记台账。输入：同步连接、可选时钟；返回：ConnectorStore；无外部副作用。 */
export function createPgConnectorStore(
  connection: SqlConnection,
  now: () => string = () => new Date().toISOString(),
): ConnectorStore {
  const selectOne = () =>
    connection.prepare(
      'SELECT connector_id, direction, purpose, data_boundary, idempotency_key, external_confirmation,'
      + ' status, compensation, registered_at FROM integration_connectors WHERE connector_id = ?',
    );
  return {
    /** 校验后登记：非法声明零写入；同 ID 重复登记返回首见行，不产生第二行。
     *  输入：连接声明；返回：登记行；失败抛 PlatformError；副作用：首见时插入一行。 */
    register(descriptor) {
      const verdict = validateConnector(descriptor);
      if (!verdict.ok) throw new PlatformError('INTEGRATION_CONNECTOR_INVALID', verdict.codes.join(','));
      const existing = selectOne().get(descriptor.id);
      if (existing) return decodeRow(existing);
      connection
        .prepare(
          'INSERT INTO integration_connectors(connector_id, direction, purpose, data_boundary,'
          + ' idempotency_key, external_confirmation, compensation, status, registered_at)'
          + ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (connector_id) DO NOTHING',
        )
        .run(
          descriptor.id,
          descriptor.direction,
          descriptor.purpose,
          descriptor.dataBoundary,
          descriptor.idempotencyKey,
          descriptor.externalConfirmation,
          descriptor.compensation ?? null,
          'REGISTERED',
          now(),
        );
      return decodeRow(selectOne().get(descriptor.id)!);
    },
    get(connectorId) {
      const row = selectOne().get(connectorId);
      return row ? decodeRow(row) : undefined;
    },
    list() {
      return connection
        .prepare(
          'SELECT connector_id, direction, purpose, data_boundary, idempotency_key, external_confirmation,'
          + ' status, compensation, registered_at FROM integration_connectors'
          + ' ORDER BY registered_at, connector_id',
        )
        .all()
        .map(decodeRow);
    },
  };
}
