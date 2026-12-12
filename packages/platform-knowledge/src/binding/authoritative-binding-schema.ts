/** KNW-12 知识绑定权威登记表：`knowledge_bindings` 的 DDL、状态枚举与记录形状。
 *
 *  设计边界：本模块只声明权威登记的表结构（供存储层建表/迁移引用）与记录校验，
 *  不打开数据库、不发网络请求、不持有状态。绑定由知识服务在派发前登记，
 *  Run 固定检索凭 bindId 解析，不再回落到文件通道。
 *
 *  不变量：
 *  - bind_id 是主键，一个绑定号只能登记一次；
 *  - 同一 run_id 最多一个 active（部分唯一索引兜底，服务层先查后插）；
 *  - status 只允许 active / superseded / revoked，登记即 active。
 */

/** 权威登记表名。 */
export const KNOWLEDGE_BINDINGS_TABLE = 'knowledge_bindings';

/** 绑定状态：active=当前有效；superseded=被新绑定取代；revoked=显式吊销。 */
export const KNOWLEDGE_BINDING_STATUSES = ['active', 'superseded', 'revoked'] as const;
export type KnowledgeBindingStatus = (typeof KNOWLEDGE_BINDING_STATUSES)[number];

/** 建表 DDL：状态有 CHECK 约束；同一 run_id 的 active 由部分唯一索引保证最多一条。 */
export const KNOWLEDGE_BINDINGS_DDL = `CREATE TABLE IF NOT EXISTS knowledge_bindings (
  bind_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  plugin_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  region TEXT NOT NULL,
  digest TEXT NOT NULL,
  registered_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'superseded', 'revoked'))
)`;
export const KNOWLEDGE_BINDINGS_ACTIVE_RUN_INDEX = `CREATE UNIQUE INDEX IF NOT EXISTS knowledge_bindings_active_run
  ON knowledge_bindings (run_id) WHERE status = 'active'`;

/** 一条权威登记记录（与表列一一对应；服务层返回副本，不暴露可变引用）。 */
export interface KnowledgeBindingRecord {
  bindId: string;
  runId: string;
  pluginId: string;
  orgId: string;
  region: string;
  digest: string;
  registeredAt: string;
  status: KnowledgeBindingStatus;
}

/** 登记输入：status 由登记动作固定为 active，调用方不得自带。 */
export interface RegisterKnowledgeBindingInput {
  bindId: string;
  runId: string;
  pluginId: string;
  orgId: string;
  region: string;
  digest: string;
  registeredAt: string;
}

const isText = (value: unknown): value is string => typeof value === 'string' && value !== '';

export const isKnowledgeBindingStatus = (value: unknown): value is KnowledgeBindingStatus =>
  KNOWLEDGE_BINDING_STATUSES.some((candidate) => candidate === value);

/** 校验登记输入：字段缺失或空串一律拒绝，绝不带半条记录进表。 */
export function validateRegisterInput(input: RegisterKnowledgeBindingInput): RegisterKnowledgeBindingInput {
  for (const field of ['bindId', 'runId', 'pluginId', 'orgId', 'region', 'digest', 'registeredAt'] as const) {
    if (!isText(input[field])) throw new Error(`KNOWLEDGE_BINDING_FIELD_INVALID:${field}`);
  }
  if (!Number.isFinite(Date.parse(input.registeredAt))) {
    throw new Error('KNOWLEDGE_BINDING_FIELD_INVALID:registeredAt');
  }
  return input;
}
