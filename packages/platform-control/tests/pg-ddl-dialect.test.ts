/** DDL 方言回归：连真实 PostgreSQL（测试库 ecpgddl_test），逐个执行 schema 模块的
 *  applyXxxSchema / openXxxStore，断言不再含 SQLite 专有语法（STRICT / AUTOINCREMENT）
 *  且建表语句在 PG 上原样通过、目标表存在。
 *  仅 SQLite 阶梯路径上的补列函数（PRAGMA table_info / sqlite_master）不在本测试范围内：
 *  PG 的建表由 pg/control-schema.sql 负责，这些函数不会被 PG 连接调用。 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { PgConnection } from '../src/pg/pg-connection.js';
import { createFixtureDatabase } from './pg-fixture.js';
import { requireIsolatedPg } from './isolated-pg-config.js';
import { applyCandidateProvenanceSchema, CANDIDATE_PROVENANCE_SCHEMA_DDL } from '../src/delivery/candidate-provenance-schema.js';
import { openCandidateProvenanceStore } from '../src/delivery/candidate-provenance-store.js';
import { applyReadinessSchema, READINESS_SCHEMA_DDL } from '../src/delivery/readiness-schema.js';
import { openReadinessStore } from '../src/delivery/readiness-store.js';
import { applyTenantChannelSchema, TENANT_CHANNEL_SCHEMA_DDL } from '../src/identity/tenant-channel-schema.js';
import { TenantChannelStore } from '../src/identity/tenant-channel.js';
import { applyProjectProfileSchema, PROJECT_PROFILE_SCHEMA_DDL } from '../src/project/profile-schema.js';
import { ProjectProfileStore } from '../src/project/profile.js';
import { applyIssueAnswerSchema, ISSUE_ANSWER_SCHEMA_DDL } from '../src/api-data/issue-answer-schema.js';
import { applyIdempotencySchema, IDEMPOTENCY_SCHEMA_DDL } from '../src/api-data/idempotency-schema.js';
import { applyWorkCommentSchema, WORK_COMMENT_SCHEMA_DDL } from '../src/collaboration/work-comment-schema.js';
import { applyDeliveryFactsSchema, DELIVERY_FACT_SCHEMA_DDL } from '../src/delivery/delivery-facts-schema.js';
import { applyFaultCatalogSchema, FAULT_CATALOG_SCHEMA_DDL } from '../src/fault/fault-catalog-schema.js';
import { applyIsolationSchema, ISOLATION_SCHEMA_DDL } from '../src/isolation/isolation-schema.js';
import { applyRoleModelRoutingSchema, ROLE_MODEL_ROUTING_SCHEMA_DDL } from '../src/model/role-model-routing-schema.js';
import { applyDefaultPointerSchema, DEFAULT_POINTER_SCHEMA_DDL } from '../src/release/default-pointer-schema.js';
import { applyContextBudgetSchema, CONTEXT_BUDGET_SCHEMA_DDL } from '../src/orchestration/context-budget-schema.js';
import { applyPeerReviewSchema, PEER_REVIEW_SCHEMA_DDL } from '../src/review/peer-review-schema.js';
import { applyTaskStateSchema, TASK_STATE_SCHEMA_DDL } from '../src/task-state/task-state-schema.js';
import { applyScenarioCatalogSchema, SCENARIO_CATALOG_SCHEMA_DDL } from '../src/scenario-catalog-schema.js';
import { applyDecisionPolicySchema, DECISION_POLICY_SCHEMA_DDL } from '../src/autonomy/decision-policy-schema.js';
import { applyIssueLedgerSchema, ISSUE_LEDGER_SCHEMA_DDL } from '../src/review/issue-ledger-schema.js';
import { applyDefectLedgerSchema, DEFECT_LEDGER_SCHEMA_DDL } from '../src/ops/defect-ledger.js';
import { applyAutonomySchema, AUTONOMY_SCHEMA_DDL } from '../src/autonomy-schema.js';
import { applyDecisionSchema, DECISION_SCHEMA_DDL } from '../src/decision-schema.js';
import { applyWriterLeaseSchema, WRITER_LEASE_DDL } from '../src/writer-lease-schema.js';
import { applyRoleEvaluationSchema, ROLE_EVALUATION_SCHEMA_DDL } from '../src/training/role-evaluation-schema.js';
import { SPOT_CHECK_SCHEMA_DDL } from '../src/autonomy/spot-check-schema.js';
import { EXTERNAL_HANDOFF_SCHEMA_DDL } from '../src/delivery/handoff-schema.js';
import { USAGE_REPORT_SCHEMA_DDL } from '../src/integration/usage-report-schema.js';
import { ORCHESTRATION_SCHEMA_DDL } from '../src/orchestration-schema.js';
import { FORMATION_SCHEMA_DDL } from '../src/formation-schema.js';
import { RUN_ADMISSION_SCHEMA_DDL } from '../src/run-admission-schema.js';

const TEST_DB = `ecctlx_ddl_${randomBytes(4).toString('hex')}`;
const NOW = '2026-01-01T00:00:00.000Z';

/** 隔离实例连接串：先经统一入口 requireIsolatedPg 校验本轮隔离环境（缺失/不一致在任何连接/探测前
 *  直接抛错失败、不被 skip 捕获，绝不回落共享实例），再复用校验过的 adminUrl 改 pathname 指向目标库
 *  （口令沿用运行器注入且已 URL 编码）。连接串惰性求值：模块加载不校验、不连库。 */
const connectionString = (database: string): string => {
  const url = new URL(requireIsolatedPg().adminUrl);
  url.pathname = `/${database}`;
  return url.toString();
};
const DB_URL = (): string => connectionString(TEST_DB);

/** schema 模块的参数类型是 PgConnection；运行时传 PgConnection（与 PgPlatformStore.db 同一断言方式）。 */
const pgDb = (conn: PgConnection): PgConnection => conn as unknown as PgConnection;

let conn: PgConnection;

const resetDatabase = (): void => {
  // 库名本轮随机唯一，只建不删：延迟删除由统一建库入口记账。
  createFixtureDatabase({ prefix: 'ddl', name: TEST_DB });
  const fresh = new PgConnection(DB_URL());
  try {
    fresh.exec(readFileSync(join(process.cwd(), 'pg/control-schema.sql'), 'utf8'));
  } finally {
    fresh.close();
  }
  conn = new PgConnection(DB_URL());
};

/** 表存在即返回其限定名，否则 null。 */
const relationOf = (table: string): string | null => {
  const row = conn.prepare("SELECT to_regclass('public.'||?) AS reg").get(table) as { reg: string | null };
  return row.reg;
};

before(() => {
  resetDatabase();
});

after(() => {
  conn?.close();
});

/** 全部 DDL 原文的静态检查：STRICT 与 AUTOINCREMENT 都是 SQLite 专有，PG 解析期直接报错。 */
test('DDL 原文不再含 SQLite 专有的 STRICT / AUTOINCREMENT', () => {
  const ddls: Array<[string, string]> = [
    ['candidate-provenance', CANDIDATE_PROVENANCE_SCHEMA_DDL],
    ['readiness', READINESS_SCHEMA_DDL],
    ['tenant-channel', TENANT_CHANNEL_SCHEMA_DDL],
    ['project-profile', PROJECT_PROFILE_SCHEMA_DDL],
    ['issue-answer', ISSUE_ANSWER_SCHEMA_DDL],
    ['idempotency', IDEMPOTENCY_SCHEMA_DDL],
    ['work-comment', WORK_COMMENT_SCHEMA_DDL],
    ['delivery-facts', DELIVERY_FACT_SCHEMA_DDL],
    ['fault-catalog', FAULT_CATALOG_SCHEMA_DDL],
    ['isolation', ISOLATION_SCHEMA_DDL],
    ['role-model-routing', ROLE_MODEL_ROUTING_SCHEMA_DDL],
    ['default-pointer', DEFAULT_POINTER_SCHEMA_DDL],
    ['context-budget', CONTEXT_BUDGET_SCHEMA_DDL],
    ['peer-review', PEER_REVIEW_SCHEMA_DDL],
    ['task-state', TASK_STATE_SCHEMA_DDL],
    ['scenario-catalog', SCENARIO_CATALOG_SCHEMA_DDL],
    ['decision-policy', DECISION_POLICY_SCHEMA_DDL],
    ['issue-ledger', ISSUE_LEDGER_SCHEMA_DDL],
    ['autonomy', AUTONOMY_SCHEMA_DDL],
    ['decision', DECISION_SCHEMA_DDL],
    ['writer-lease', WRITER_LEASE_DDL],
    ['role-evaluation', ROLE_EVALUATION_SCHEMA_DDL],
    ['spot-check', SPOT_CHECK_SCHEMA_DDL],
    ['external-handoff', EXTERNAL_HANDOFF_SCHEMA_DDL],
    ['usage-report', USAGE_REPORT_SCHEMA_DDL],
    ['orchestration', ORCHESTRATION_SCHEMA_DDL],
    ['formation', FORMATION_SCHEMA_DDL],
    ['run-admission', RUN_ADMISSION_SCHEMA_DDL],
  ];
  for (const [name, ddl] of ddls) {
    assert.doesNotMatch(ddl, /\)\s*STRICT\b/i, `${name} 仍含 ) STRICT`);
    assert.doesNotMatch(ddl, /\bAUTOINCREMENT\b/i, `${name} 仍含 AUTOINCREMENT`);
  }
});

/** 纯 DDL apply：PG 上原样执行不抛错，目标表存在。 */
test('纯 DDL 的 applyXxxSchema 在 PG 上原样执行且表存在', () => {
  const cases: Array<[string, (db: PgConnection) => void, readonly string[]]> = [
    ['applyCandidateProvenanceSchema', applyCandidateProvenanceSchema, ['artifact_provenance']],
    ['applyReadinessSchema', applyReadinessSchema, ['ready_conditions', 'readiness_observations']],
    ['applyTenantChannelSchema', applyTenantChannelSchema, ['identity_blocker_state', 'membership_channel_events']],
    ['applyProjectProfileSchema', applyProjectProfileSchema, ['project_profile']],
    ['applyIssueAnswerSchema', applyIssueAnswerSchema, ['finding_answers']],
    ['applyIdempotencySchema', applyIdempotencySchema, ['idempotency_records']],
    ['applyWorkCommentSchema', applyWorkCommentSchema, ['work_comments']],
    ['applyDeliveryFactsSchema', applyDeliveryFactsSchema, ['delivery_facts', 'delivery_fact_records']],
    ['applyFaultCatalogSchema', applyFaultCatalogSchema, ['fault_catalog']],
    ['applyIsolationSchema', applyIsolationSchema, ['isolation_evidence']],
    ['applyRoleModelRoutingSchema', applyRoleModelRoutingSchema, ['role_model_routing']],
    ['applyDefaultPointerSchema', applyDefaultPointerSchema, ['release_default_pointer']],
    ['applyContextBudgetSchema', applyContextBudgetSchema, ['context_budgets']],
    ['applyPeerReviewSchema', applyPeerReviewSchema, ['peer_review_runs']],
    ['applyTaskStateSchema', applyTaskStateSchema, ['task_state_events', 'task_state_latest']],
    ['applyScenarioCatalogSchema', applyScenarioCatalogSchema, ['scenario_catalog', 'formation_declaration']],
    ['applyDecisionPolicySchema', applyDecisionPolicySchema, ['decision_policy']],
    ['applyIssueLedgerSchema', applyIssueLedgerSchema, ['issue_ledgers']],
    ['applyDefectLedgerSchema', applyDefectLedgerSchema, ['defect_ledger']],
    ['applyAutonomySchema', applyAutonomySchema,
      ['global_stop', 'decision_packages', 'autonomy_audit_events', 'launch_exit_evidence', 'release_tier_receipts']],
    ['applyDecisionSchema', applyDecisionSchema, ['decision_policies', 'decision_audit']],
    ['applyWriterLeaseSchema', applyWriterLeaseSchema, ['writer_lease', 'writer_handoffs']],
    ['applyRoleEvaluationSchema', applyRoleEvaluationSchema, ['role_evaluation_sets', 'role_evaluation_runs']],
  ];
  for (const [name, apply, tables] of cases) {
    assert.doesNotThrow(() => apply(pgDb(conn)), `${name} 在 PG 上抛错`);
    for (const table of tables) {
      assert.notEqual(relationOf(table), null, `${name} 未建出 ${table}`);
    }
  }
});

/** 关键结论：candidate-provenance store 原样 open（自身 DDL 直发 PG）即可工作。 */
test('openCandidateProvenanceStore 在 PG 上原样 open 并可登记/读回', () => {
  const store = openCandidateProvenanceStore(pgDb(conn));
  const record = {
    runId: 'run-pg-1',
    artifactName: 'report.md',
    segments: {},
    completeness: { present: 0, total: 8, missing: [] },
  } as unknown as Parameters<typeof store.register>[2];
  const written = store.register('run-pg-1', 'report.md', record, 'alice', NOW);
  assert.equal(written.revision, 1);
  assert.deepEqual(store.revisionsForRun('run-pg-1'), { 'report.md': '1' });
  assert.deepEqual(store.get('run-pg-1', 'report.md')?.registeredBy, 'alice');
});

test('openReadinessStore 在 PG 上原样 open 并可登记条件/追加观察', () => {
  const store = openReadinessStore(pgDb(conn));
  const condition = store.registerCondition({
    appId: 'app-pg', required: ['a'], exceptions: [], registeredBy: 'alice', registeredAt: NOW,
  });
  assert.equal(condition.version, 1);
  const observation = store.appendObservation({
    workId: 'work-pg', item: 'a', state: 'RECEIVED', reason: null, actor: 'alice', recordedAt: NOW,
  });
  assert.equal(observation.sequence, 1);
  assert.deepEqual(store.latestObservations('work-pg').map((row) => row.item), ['a']);
});

test('TenantChannelStore / ProjectProfileStore 构造即建表，且可写入读回', () => {
  const channel = new TenantChannelStore(pgDb(conn));
  channel.recordBlocker('B1', false, undefined);
  channel.appendEvent({
    eventId: 'evt-pg-1', kind: 'granted', projectId: 'proj-pg', subjectId: 'sub-pg',
    effectiveAt: Date.parse(NOW), source: 'directory',
  });
  assert.deepEqual(channel.closures().map((row) => row.blockerId).includes('B1'), true);
  assert.equal(channel.historyOf('proj-pg', 'sub-pg').length, 1);

  const profile = new ProjectProfileStore(pgDb(conn));
  assert.equal(profile.latest('proj-pg'), undefined);
});
