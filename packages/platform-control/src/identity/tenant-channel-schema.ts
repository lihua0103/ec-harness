/** 企业身份接入的存表（IDN-02/03）：B1–B8 阻断关关闭状态与成员撤权事件通道。
 *
 *  B1–B8 是开发侧身份隔离设计的 BLOCKED 清单（docs/DEV-D03-IDENTITY-ISOLATION-DESIGN.md §4.1）：
 *  真实员工准入前须逐项有关闭证据。成员与撤权通道来自企业项目目录，事件只追加、可回读。
 *  DDL 风格与 store.ts 一致：状态域用 CHECK 封闭；STRICT 已去掉（SQLite 专有，PG 不支持），
 *  membership_channel_events.sequence 去掉 AUTOINCREMENT，PG 侧自增由 pg/control-schema.sql 的 IDENTITY 提供。 */
import { DatabaseSync } from 'node:sqlite';

/** 两张身份接入表的 DDL 原文，由 applyTenantChannelSchema 执行。 */
export const TENANT_CHANNEL_SCHEMA_DDL = `
    -- 八项阻断逐项留关闭证据：缺证据即未关，准入保持拒绝。
    CREATE TABLE IF NOT EXISTS identity_blocker_state(
      blocker_id TEXT PRIMARY KEY,
      closed INTEGER NOT NULL CHECK (closed IN (0,1)),
      evidence_ref TEXT,
      updated_at TEXT NOT NULL,
      CHECK (closed = 0 OR evidence_ref IS NOT NULL)
    );
    -- 企业项目目录的成员与撤权事件：只追加，保留历史来源记录。
    CREATE TABLE IF NOT EXISTS membership_channel_events(
      sequence INTEGER PRIMARY KEY,
      event_id TEXT NOT NULL UNIQUE,
      kind TEXT NOT NULL CHECK (kind IN ('granted','revoked')),
      project_id TEXT NOT NULL,
      subject_id TEXT NOT NULL,
      effective_at TEXT NOT NULL,
      source TEXT NOT NULL,
      document TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS membership_channel_events_lookup ON membership_channel_events(project_id, subject_id, effective_at);
`;

/** 在事务内执行两张身份接入表与索引。已建过的库重复执行无副作用。 */
export function applyTenantChannelSchema(db: DatabaseSync): void {
  db.exec(TENANT_CHANNEL_SCHEMA_DDL);
}
