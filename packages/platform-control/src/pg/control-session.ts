/** 正式控制库每个 worker 独占一个 Client。只从受信部署取机构，连接不跨机构复用。
 *  在首次连接和每次重连、取写者租约之前完成校验。只执行查询与会话设置，不迁移或切换角色。 */
import { identifier, PlatformError } from '../registry.js';
import type { PgRow } from './pg-connection.js';

type QueryOne = (sql: string, ...params: string[]) => PgRow | undefined;

export function requireDeploymentOrgId(value: unknown): string {
  try { return identifier(value); } catch {
    throw new PlatformError('CONTROL_STORE_ORG_REQUIRED', '正式控制库需要部署声明有效的 enterprise knowledgeScope.orgId。');
  }
}

/** 与 pg/identity.sql、rls-policies.sql 的第 11 级控制库合同一致。不能用 SET ROLE
 *  掩盖登录角色特权，也不接受缺表、迁移未完成、策略被关闭或额外放宽的数据库。 */
export function bindControlSession(query: QueryOne, deploymentOrgId: string): void {
  const orgId = requireDeploymentOrgId(deploymentOrgId);
  const access = query(`SELECT current_schema()='public'
      AND pg_catalog.current_setting('row_security')='on'
      AND pg_catalog.pg_has_role(current_user,'ec_control_writer','USAGE')
      AND NOT pg_catalog.has_schema_privilege(current_user,'public','CREATE')
      AND NOT pg_catalog.has_schema_privilege(session_user,'public','CREATE')
      AND NOT pg_catalog.has_schema_privilege(current_user,'app','CREATE')
      AND NOT pg_catalog.has_schema_privilege(session_user,'app','CREATE')
      AND NOT EXISTS (SELECT FROM pg_catalog.pg_roles
        WHERE (rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole)
          AND (rolname IN (session_user,current_user) OR pg_catalog.pg_has_role(session_user,oid,'MEMBER')))
      AS eligible,
      nullif(pg_catalog.current_setting('app.org_id',true),'') AS existing`);
  if (access?.eligible !== true) throw new PlatformError('CONTROL_STORE_RESTRICTED_WRITER_REQUIRED');
  if (access.existing !== null && access.existing !== orgId) throw new PlatformError('CONTROL_STORE_ORG_MISMATCH');

  // 锁定名称解析；pg_catalog 隐式排在首位，临时表不遮蔽 public 的业务表。
  query("SELECT pg_catalog.set_config('search_path','public,pg_temp',false)");
  const identity = query(`SELECT count(*)=1 AND bool_and(store_kind='platform-control' AND schema_version=11)
      AS ready FROM public.store_identity`);
  if (identity?.ready !== true) throw new PlatformError('CONTROL_STORE_IDENTITY_MISMATCH');
  const coverage = query(`SELECT count(*) AS registered, count(c.oid) AS present,
      count(*) FILTER (WHERE l.rls_enabled) AS tenants,
      count(*) FILTER (WHERE l.rls_enabled AND c.relrowsecurity AND c.relforcerowsecurity
        AND pg_catalog.row_security_active(c.oid) AND NOT pg_catalog.pg_has_role(session_user,c.relowner,'MEMBER')
        AND (SELECT count(*)=1 AND bool_and(p.polname='tenant_isolation' AND p.polcmd='*'
          AND pg_catalog.pg_get_expr(p.polqual,c.oid)='(org_id = app.current_tenant())'
          AND pg_catalog.pg_get_expr(p.polwithcheck,c.oid)='(org_id = app.current_tenant())')
          FROM pg_catalog.pg_policy p WHERE p.polrelid=c.oid)) AS secured,
      min(l.table_name) FILTER (WHERE c.oid IS NULL) AS missing
    FROM app.rls_ledger l LEFT JOIN pg_catalog.pg_class c
      ON c.oid=pg_catalog.to_regclass(pg_catalog.format('public.%I',l.table_name)) AND c.relkind='r'
    WHERE l.store_kind='control'`);
  if (Number(coverage?.registered) !== 121 || Number(coverage?.present) !== 121) {
    throw new PlatformError('CONTROL_STORE_MIGRATION_REQUIRED', '控制库缺表或登记不完整，须由迁移账户核对 ' +
      String(coverage?.missing ?? 'app.rls_ledger'));
  }
  if (Number(coverage?.tenants) !== 51 || Number(coverage?.secured) !== 51) {
    throw new PlatformError('CONTROL_STORE_RLS_REQUIRED');
  }
  const migrated = query(`SELECT EXISTS (SELECT FROM app.approval_history_install WHERE version=1)
      AND to_regclass('app.approval_history') IS NOT NULL
      AND to_regclass('public.knowledge_bindings_active_run') IS NOT NULL
      AND to_regclass('public.run_command_outbox_intent_key') IS NOT NULL
      AND to_regclass('public.run_command_outbox_entity_claimed') IS NOT NULL
      AND (SELECT count(*)=5 FROM information_schema.columns WHERE table_schema='public'
        AND (table_name,column_name) IN (('project_profile','applicability'),('delivery_packages','version'),
          ('global_stop','confirmation_by'),('release_approvals','revision'),('autonomy_audit_events','basis'))) AS ready`);
  if (migrated?.ready !== true) throw new PlatformError('CONTROL_STORE_MIGRATION_REQUIRED');
  // is_local=false 只用于本部署独占的连接。事务内的局部绑定仍须核对已有租户，不能覆盖异机构。
  query("SELECT pg_catalog.set_config('app.org_id',$1,false)", orgId);
  if (query('SELECT app.current_tenant() AS org_id')?.org_id !== orgId) {
    throw new PlatformError('CONTROL_STORE_ORG_MISMATCH');
  }
}
