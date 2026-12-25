import { identifier } from '../../schema.js';
import type { PgKnowledgeConn } from './connection.js';

export const AUTHORITY_STORE_SCHEMA_VERSION = '1';

/** RLS 知识实例只有一条全局审计链。启动前 DBA 必须完成全库校验，禁止首次请求认领。
 *  写者能 INSERT 审计元表，故仅凭标记不构成可信绑定，还须逐表核对已验证的 CHECK。 */
export function resolveInstanceOrg(conn: PgKnowledgeConn, configured: string | undefined): string | undefined {
  const invalid = () => new Error('KNOWLEDGE_CONFIG_INVALID:instanceOrg');
  const production = process.env.NODE_ENV === 'production';
  if (production) {
    // SET ROLE 不能掩盖生产登录本身的特权。先验身份、库种类及版本，再访问业务表。
    const [access] = conn.query(`SELECT current_schema()='public'
      AND to_regclass('public.store_identity') IS NOT NULL
      AND EXISTS (SELECT FROM pg_catalog.pg_class WHERE oid=to_regclass('public.knowledge_events')
                  AND relrowsecurity AND relforcerowsecurity)
      AND to_regclass('public.knowledge_audit_meta') IS NOT NULL
      AND NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname IN (session_user,current_user)
                      AND (rolsuper OR rolbypassrls))
      AND pg_catalog.pg_has_role(current_user, 'ec_knowledge_writer', 'USAGE')
      AND current_setting('row_security')='on' AS eligible`);
    if (!access?.eligible || !configured) throw invalid();
    const rows = conn.query('SELECT store_kind,schema_version FROM public.store_identity');
    // 版本钉死与 pg/schema-ladder.sql 末尾抬版同步（v24 embedding 地基迁移后为 24）。
    if (rows.length !== 1 || rows[0].store_kind !== 'platform-knowledge' || Number(rows[0].schema_version) !== 24)
      throw invalid();
  }
  const [state] = conn.query(`SELECT c.relrowsecurity AS secured,
      (SELECT value FROM knowledge_audit_meta WHERE key='audit_instance_org_id') AS pinned,
      nullif(current_setting('app.org_id', true),'') AS current_org
    FROM pg_catalog.pg_class c WHERE c.oid=to_regclass('knowledge_events')`);
  if (!production && state?.secured === false && state.pinned === null && configured === undefined) return undefined;
  if (state?.secured !== true || !configured || configured !== state.pinned ||
      (state.current_org !== null && state.current_org !== configured)) throw invalid();
  try { identifier(configured); } catch { throw invalid(); }
  const [evidence] = conn.query(`SELECT count(*) AS total,
      bool_or(l.table_name='knowledge_events' AND c.oid=to_regclass('knowledge_events')) AS events,
      bool_or(l.table_name='learning_case_decisions' AND c.oid=to_regclass('learning_case_decisions')) AS decisions,
      count(*) FILTER (WHERE c.relrowsecurity AND c.relforcerowsecurity AND k.convalidated
        AND pg_catalog.pg_get_expr(k.conbin, k.conrelid) =
          pg_catalog.format('((org_id IS NOT NULL) AND (org_id = %L::text))', ?::text)) AS checked
    FROM app.rls_ledger l
    LEFT JOIN pg_catalog.pg_class c ON c.oid=to_regclass(pg_catalog.format('public.%I',l.table_name))
    LEFT JOIN pg_catalog.pg_constraint k ON k.conrelid=c.oid AND k.conname='knowledge_instance_org_check' AND k.contype='c'
    WHERE l.store_kind='knowledge' AND l.rls_enabled`, [configured]);
  if (Number(evidence?.total) !== 29 || Number(evidence.checked) !== 29 || evidence.events !== true || evidence.decisions !== true) throw invalid();
  const [identity] = conn.query(`SELECT
      (SELECT value FROM knowledge_audit_meta WHERE key='authority_schema_version') AS version,
      (SELECT value FROM knowledge_audit_meta WHERE key='authority_id') AS id`);
  if (identity?.version !== AUTHORITY_STORE_SCHEMA_VERSION) throw new Error('AUTHORITY_STORE_HANDSHAKE_FAILED:SCHEMA_VERSION_MISMATCH');
  if (typeof identity.id !== 'string' || !identity.id.trim())
    throw new Error('AUTHORITY_STORE_HANDSHAKE_FAILED:AUTHORITY_ID_UNAVAILABLE');
  return configured;
}

/** 审计链头、全局锚点和导出必须使用同一可信组织的可见数据集。 */
export function assertInstanceAuditContext(conn: PgKnowledgeConn): void {
  if (conn.instanceOrgId === undefined) return;
  const [row] = conn.query("SELECT current_setting('app.org_id', true) AS org_id");
  if (row?.org_id !== conn.instanceOrgId) throw new Error('KNOWLEDGE_SCOPE_ESCALATION');
}
