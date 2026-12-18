/** STG-08/W4 召回请求租户行级安全负测（连库）：权威 DDL + identity.sql + rls-policies.sql 就位
 *  后，以 ec_control_writer（D2 业务写角色，不绕行级安全）验证——
 *  ① 租户 B 的租户事务里读不到、认领不到、ACK 不了租户 A 的召回请求；
 *  ② 不设租户上下文时任何行不可见（失败关闭）；
 *  ③ 租户 A 的租户事务里可见、可认领、可确认到 DONE（消费拍须走租户事务）；
 *  ④ publishRecallRequests 按到期租户清单逐租户消费：单拍只动 limit 个租户，其他租户留待下一拍。
 *  PG/psql 不可用时明确 skip，不伪造成通过。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PgPlatformStore } from '../src/pg/pg-platform-store.js';
import { runInTenantTransaction } from '../src/tenant-transaction.js';
import { PlatformControlService } from '../src/service.js';
import { requireIsolatedPg } from './isolated-pg-config.js';
import { createFixtureDatabase } from './pg-fixture.js';

const AT = '2026-12-16T00:00:00.000Z';
const DIGEST_A = 'a'.repeat(64);
const DIGEST_B = 'b'.repeat(64);
/** 一条最小合法影响结论：impactedRuns 为空，消费拍只落审计与状态推进（run_findings 的
 *  org_id 归属是另一条改造线，不在本用例范围）。 */
const IMPACT_JSON = JSON.stringify({
  defectKey: 'program:prog-1',
  impacted: [],
  impactedRuns: [],
  recipients: [],
  unknown: [],
  unaddressed: [],
});

const psqlPath = process.env.PG_PSQL_BIN ?? '';

const psql = (database: string, sql: string, file?: string): string => {
  const pg = requireIsolatedPg();
  const args = ['-h', pg.host, '-U', pg.user, '-d', database, '-v', 'ON_ERROR_STOP=1'];
  if (file !== undefined) args.push('-f', file);
  else args.push('-tAc', sql);
  const result = spawnSync(psqlPath, args, { env: { ...process.env, PGPASSWORD: pg.password }, encoding: 'utf8' });
  assert.equal(result.status, 0, `psql failed: ${(result.stderr ?? '').trim()}`);
  return result.stdout;
};

test('recall_requests RLS：受限角色跨租户不可见，租户事务内可见可消费，消费拍按租户推进', (t) => {
  if (psqlPath === '') {
    t.skip('PG_PSQL_BIN 未设置：本用例需要 psql 应用权威 DDL 与 RLS 策略');
    return;
  }
  const pg = requireIsolatedPg();
  const probe = spawnSync(psqlPath, ['-h', pg.host, '-U', pg.user, '-d', pg.adminDatabase, '-tAc', 'select 1'], {
    env: { ...process.env, PGPASSWORD: pg.password }, encoding: 'utf8',
  });
  if (probe.error || probe.status !== 0) {
    t.skip(`隔离实例或 psql 不可用：${probe.error ? probe.error.message : (probe.stderr ?? '').trim()}`);
    return;
  }
  // 库名取 ecctlx_ 前缀（控制库族，过 W2 直跑围栏的本轮库族校验）；随机唯一名，延迟删库由统一建库入口记账。
  const database = `ecctlx_rr_rls_${process.pid}_${randomBytes(3).toString('hex')}`;
  const dbUrl = (() => {
    const url = new URL(pg.url);
    url.pathname = `/${database}`;
    return url.toString();
  })();
  const root = mkdtempSync(join(tmpdir(), 'recall-requests-rls-'));
  let openedStore: PgPlatformStore | undefined;
  try {
    // 运行期零 DROP：统一建库入口建库（随机唯一库名无预删除），延迟删库记账随入口完成。
    createFixtureDatabase({ prefix: 'rr', name: database });
    for (const file of ['control-schema.sql', 'identity.sql', 'rls-policies.sql']) {
      psql(database, '', join(import.meta.dirname, '..', 'pg', file));
    }
    // 存储构造即连库：库与 schema 就位后才建存储实例。
    const store = openedStore = new PgPlatformStore({ connectionString: dbUrl, writerLease: false });
    // 入队租户 A 的一条到期请求（隔离实例属主连接，BYPASSRLS，仅作数据准备）。
    assert.equal(
      store.recallRequestInsert({ orgId: 'org-a', region: 'cn-east', defectDigest: DIGEST_A, impactJson: IMPACT_JSON, excludedCount: 0, createdAt: AT }),
      'ENQUEUED',
    );

    // 会话切到 D2 业务写角色（不绕 RLS）：此后存储语句都在受限角色下执行。
    store.db.exec('SET ROLE ec_control_writer');

    // ② 不设租户上下文：谓词为 NULL，任何行不可见（失败关闭）。
    const invisible = store.db.prepare('SELECT COUNT(*) AS n FROM recall_requests').get() as { n?: unknown };
    assert.equal(Number(invisible.n), 0);

    // ① 租户 B 的租户事务里：读不到、认领不到、ACK 不了租户 A 的行。
    assert.deepEqual(runInTenantTransaction(store, 'org-b', () => store.recallRequestDue(10)), []);
    assert.equal(
      runInTenantTransaction(store, 'org-b', () => store.recallRequestClaim({ orgId: 'org-a', region: 'cn-east', defectDigest: DIGEST_A }, AT)),
      undefined,
    );
    assert.equal(
      runInTenantTransaction(store, 'org-b', () => store.recallRequestAck({ orgId: 'org-a', region: 'cn-east', defectDigest: DIGEST_A }, 0, AT)),
      false,
    );

    // ③ 租户 A 的租户事务里：到期租户清单只含本租户，可见、可认领、可确认到 DONE。
    const claimed = runInTenantTransaction(store, 'org-a', () => {
      assert.deepEqual(store.recallRequestDueTenants(10), ['org-a']);
      const due = store.recallRequestDue(10);
      assert.equal(due.length, 1);
      assert.equal(due[0]?.orgId, 'org-a');
      const claimedRow = store.recallRequestClaim(due[0]!, AT);
      assert.ok(claimedRow !== undefined);
      assert.equal(claimedRow.state, 'CLAIMED');
      // ACK 只在认领方的租户事务里成立（claim_epoch 围栏 + RLS 双重约束）。
      assert.equal(store.recallRequestAck(claimedRow, claimedRow.claimEpoch, AT), true);
      assert.deepEqual(store.recallRequestDue(10), []);
      return claimedRow;
    });
    assert.equal(claimed.attempts, 1);

    // ④ 准备两机构记录后重新切换到受限角色，未预设租户也能按授权目录调度。
    // 单拍只消费 org_id 最小的 org-a，org-b 留待下一拍（返回形状不变）。
    store.db.exec('RESET ROLE');
    assert.equal(
      store.recallRequestInsert({ orgId: 'org-a', region: 'cn-east', defectDigest: DIGEST_B, impactJson: IMPACT_JSON, excludedCount: 0, createdAt: AT }),
      'ENQUEUED',
    );
    assert.equal(
      store.recallRequestInsert({ orgId: 'org-b', region: 'cn-east', defectDigest: DIGEST_A, impactJson: IMPACT_JSON, excludedCount: 0, createdAt: AT }),
      'ENQUEUED',
    );
    store.db.exec('SET ROLE ec_control_writer');
    assert.deepEqual(store.recallRequestDueTenants(10), []);
    const service = new PlatformControlService(join(root, 'service'), null, undefined, { store });
    try {
      assert.deepEqual(service.publishRecallRequests({ actorId: 'service:scheduler', kind: 'service' }, { limit: 1 }), {
        claimed: 1, published: 1, dead: 0,
      });
      // org-a 的第二条已 DONE，org-b 整租户未被本拍触碰。
      assert.deepEqual(store.recallRequestDueTenants(10), []);
      assert.deepEqual(runInTenantTransaction(store, 'org-a', () => store.recallRequestDueTenants(10)), []);
      assert.deepEqual(runInTenantTransaction(store, 'org-b', () => store.recallRequestDueTenants(10)), ['org-b']);
      // 发布审计保留：RECALL_IMPACT_PUBLISHED 落在本租户消费下。
      const audit = store.auditList(0, 50).items.find((entry) => entry.action === 'RECALL_IMPACT_PUBLISHED');
      assert.ok(audit !== undefined);
      assert.equal((audit?.details as { orgId?: string } | undefined)?.orgId, 'org-a');
      assert.deepEqual(service.publishRecallRequests({ actorId: 'service:scheduler', kind: 'service' }, { limit: 1 }),
        { claimed: 1, published: 1, dead: 0 });
      assert.deepEqual(service.publishRecallRequests({ actorId: 'service:scheduler', kind: 'service' }, { limit: 1 }),
        { claimed: 0, published: 0, dead: 0 });
      assert.deepEqual(runInTenantTransaction(store, 'org-b', () => store.recallRequestDueTenants(10)), []);
    } finally {
      // service.close() 会一并关闭注入的 store：此后不再复用存储连接。
      service.close();
    }
  } finally {
    openedStore?.close();
    rmSync(root, { recursive: true, force: true });
  }
});
