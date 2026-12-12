/** 录制型 DDL 生成器：在临时 SQLite 库上真实跑一遍两包的建表链，抓取每一条 exec 语句，
 *  再用 ddl-transform 机械转译成 PostgreSQL DDL，写出：
 *    packages/platform-control/pg/control-schema.sql
 *    packages/platform-knowledge/pg/knowledge-schema.sql
 *
 *  录制方式：临时替换 DatabaseSync.prototype.exec 记录语句原文并原样委托，建表链走的仍是
 *  两包真实构造函数（条件迁移按真实库状态走 no-op 分支），不伪造 prepare 返回值。
 *  用法（仓库根）：node packages/platform-control/node_modules/tsx/dist/cli.mjs scripts/pg-schema/emit-pg-ddl.ts
 */
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HELPER_SQLITE_JSON_EXTRACT, transformScript } from './ddl-transform.js';
import { PlatformStore, CONTROL_SCHEMA_VERSION } from '../../packages/platform-control/src/store.js';
import { KnowledgeStore } from '../../packages/platform-knowledge/src/store.js';
// 这些模块的建表函数尚未挂进 store.ts 的建表阶梯，生成时需单独补跑（均为 CREATE TABLE IF NOT EXISTS，幂等）。
import { applyCandidateProvenanceSchema } from '../../packages/platform-control/src/delivery/candidate-provenance-schema.js';
import { applyContextBudgetSchema } from '../../packages/platform-control/src/orchestration/context-budget-schema.js';
import { applyDecisionPolicySchema } from '../../packages/platform-control/src/autonomy/decision-policy-schema.js';
import { applyFaultCatalogSchema } from '../../packages/platform-control/src/fault/fault-catalog-schema.js';
import { applyScenarioCatalogSchema } from '../../packages/platform-control/src/scenario-catalog-schema.js';
import { applyTenantChannelSchema } from '../../packages/platform-control/src/identity/tenant-channel-schema.js';
import { applyIsolationSchema } from '../../packages/platform-control/src/isolation/isolation-schema.js';
import { applyPeerReviewSchema } from '../../packages/platform-control/src/review/peer-review-schema.js';
import { applyProjectProfileSchema } from '../../packages/platform-control/src/project/profile-schema.js';
import { applyReadinessSchema } from '../../packages/platform-control/src/delivery/readiness-schema.js';
import { applyDefaultPointerSchema } from '../../packages/platform-control/src/release/default-pointer-schema.js';
import { applyRoleModelRoutingSchema } from '../../packages/platform-control/src/model/role-model-routing-schema.js';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../..');

/** 录制缓冲：exec 被调用时按当前标签收集。 */
let recording: string[] | null = null;
const originalExec = DatabaseSync.prototype.exec;
DatabaseSync.prototype.exec = function recordedExec(this: DatabaseSync, sql: string): void {
  if (recording !== null) recording.push(sql);
  return originalExec.call(this, sql);
};

/** 读出临时库的 user_version（生成时实际建到的版本号）。 */
function readUserVersion(path: string): number {
  const db = new DatabaseSync(path, { readOnly: true, allowExtension: false });
  try {
    return Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
  } finally {
    db.close();
  }
}

/** 录制一段建表链：label 只用于日志。 */
function record(label: string, run: () => void): { statements: string[]; count: number } {
  const statements: string[] = [];
  recording = statements;
  try {
    run();
  } finally {
    recording = null;
  }
  console.log(`[emit] ${label}: recorded exec statements=${statements.length}`);
  return { statements, count: statements.length };
}

function header(source: string, version: number, needsJsonHelper: boolean): string {
  return [
    `-- 由 scripts/pg-schema/emit-pg-ddl.ts 生成，勿手改，源=SQLite 建表链（${source}）`,
    `-- 生成时读到的 user_version=${version}；SQLite STRICT/INTEGER 已转译为 PostgreSQL 类型，FTS5 虚拟表未转译。`,
    ...(needsJsonHelper
      ? ['-- 部分索引里的 SQLite json_extract(CASE WHEN json_valid(...)...) 改写为下列兼容函数调用。', HELPER_SQLITE_JSON_EXTRACT, '']
      : ['']),
  ].join('\n');
}

const workDir = mkdtempSync(join(tmpdir(), 'pg-schema-'));
try {
  const controlPath = join(workDir, 'control.sqlite');
  const control = record('platform-control', () => {
    const store = new PlatformStore(controlPath);
    store.close();
    const db = new DatabaseSync(controlPath);
    // 未挂进 store.ts 建表阶梯的模块，在 store 建表链之后补跑（各自幂等）。
    for (const apply of [applyCandidateProvenanceSchema, applyContextBudgetSchema, applyDecisionPolicySchema,
      applyFaultCatalogSchema, applyScenarioCatalogSchema, applyTenantChannelSchema, applyIsolationSchema,
      applyPeerReviewSchema, applyProjectProfileSchema, applyReadinessSchema, applyDefaultPointerSchema,
      applyRoleModelRoutingSchema]) apply(db);
    db.close();
  });
  const controlVersion = readUserVersion(controlPath);
  const controlReport = transformScript(control.statements.join(';\n'));

  const knowledgePath = join(workDir, 'knowledge.sqlite');
  const knowledge = record('platform-knowledge', () => {
    const store = new KnowledgeStore(knowledgePath);
    store.close();
  });
  const knowledgeVersion = readUserVersion(knowledgePath);
  const knowledgeReport = transformScript(knowledge.statements.join(';\n'));

  const controlOut = join(repoRoot, 'packages/platform-control/pg/control-schema.sql');
  const knowledgeOut = join(repoRoot, 'packages/platform-knowledge/pg/knowledge-schema.sql');
  mkdirSync(dirname(controlOut), { recursive: true });
  mkdirSync(dirname(knowledgeOut), { recursive: true });
  writeFileSync(
    controlOut,
    header(`CONTROL_SCHEMA_VERSION=${CONTROL_SCHEMA_VERSION}`, controlVersion, controlReport.sql.includes('sqlite_json_extract')) + controlReport.sql + '\n',
  );
  writeFileSync(
    knowledgeOut,
    header(`SCHEMA_VERSION=${knowledgeVersion}`, knowledgeVersion, knowledgeReport.sql.includes('sqlite_json_extract')) + knowledgeReport.sql + '\n',
  );

  for (const [label, report] of [['control', controlReport], ['knowledge', knowledgeReport]] as const) {
    console.log(`[emit] ${label}: keptDdl=${report.keptDdl} droppedPragma=${report.droppedPragma} droppedSqlite=${report.droppedSqlite} droppedOther=${report.droppedOther}`);
    console.log(`[emit] ${label}: fts5=${JSON.stringify(report.fts5)}`);
  }
  console.log(`[emit] wrote ${controlOut}`);
  console.log(`[emit] wrote ${knowledgeOut}`);
} finally {
  DatabaseSync.prototype.exec = originalExec;
  rmSync(workDir, { recursive: true, force: true });
}
