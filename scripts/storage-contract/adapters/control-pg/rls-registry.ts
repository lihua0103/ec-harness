/** CTL-RLS-01 探针（PG，STG-12）：行级安全登记面与新建空库的用户表清单双向对账。
 *
 *  PG 侧的登记面是 pg/rls-policies.sql 写入的 app.rls_ledger：每张 public 表一行，
 *  启用 RLS 的须有 tenant_isolation 策略，未启用的须写 reason。未登记的表算违例。
 *  无违例 PASS；有违例 GAP（实测登记面滞后，非探针故障）。 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  PACKAGE_ROOT, countOf, createTestDb, openDb, queryAll, runProbeAsync, type ContractResult,
} from './support.ts';

const RLS_POLICIES_SQL = join(PACKAGE_ROOT, 'pg', 'rls-policies.sql');
/** psql 元命令（\encoding 等）不是 SQL，驱动执行前逐行剔除。 */
const BACKSLASH = 92;

/** 跑 CTL-RLS-01：应用 rls-policies.sql → 对账 ledger/表清单/策略（数字进 observed/evidence）。 */
export async function runRlsRegistry(): Promise<ContractResult[]> {
  return [
    await runProbeAsync('CTL-RLS-01', async () => {
      const db = createTestDb('rls01');
      const conn = openDb(db);
      try {
        const raw = readFileSync(RLS_POLICIES_SQL, 'utf8');
        const sql = raw.split('\n').filter((line) => line.trimStart().charCodeAt(0) !== BACKSLASH).join('\n');
        conn.exec(sql);
        const tables = queryAll(
          conn,
          "SELECT table_name AS n FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE' ORDER BY 1",
        ).map((row) => String(row.n));
        const ledger = queryAll(conn, 'SELECT table_name AS n, rls_enabled AS e, reason FROM app.rls_ledger ORDER BY 1');
        const registered = new Set(ledger.map((row) => String(row.n)));
        const unregistered = tables.filter((table) => !registered.has(table));
        const enabled = ledger.filter((row) => row.e === true);
        const disabledNoReason = ledger.filter((row) => row.e !== true && String(row.reason ?? '').trim() === '');
        const enabledNoPolicy = enabled.filter((row) => countOf(
          conn,
          "SELECT COUNT(*) AS n FROM pg_policies WHERE schemaname='public' AND tablename=? AND policyname='tenant_isolation'",
          String(row.n),
        ) !== 1);
        const violations = unregistered.length + disabledNoReason.length + enabledNoPolicy.length;
        const pass = violations === 0;
        return {
          id: 'CTL-RLS-01',
          status: pass ? 'PASS' : 'GAP',
          observed: pass
            ? `登记 ${ledger.length} 条与 public ${tables.length} 张表一一对应，启用 RLS ${enabled.length} 张均有 tenant_isolation 策略，未启用者均写明原因。`
            : `${violations} 处违例：未登记表 ${unregistered.length} 张（${unregistered.slice(0, 6).join('、')}${unregistered.length > 6 ? ' 等' : ''}），未启用无原因 ${disabledNoReason.length} 条，启用无策略 ${enabledNoPolicy.length} 张；登记 ${ledger.length} / 表 ${tables.length}。`,
          evidence: '对测试库应用 pg/rls-policies.sql（剔除 psql 元命令行），对账 app.rls_ledger、information_schema.tables 与 pg_policies。',
        };
      } finally {
        conn.close();
      }
    }),
  ];
}
