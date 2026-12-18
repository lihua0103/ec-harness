/** 正式夹具及 Linux 独立工程演练的共同边界。工程分支只使用本租约新建的库，
 *  不写共享清理清单，不执行 DROP；运行结束由外层启动器整体回收专属数据目录。 */
import { randomBytes } from 'node:crypto';
import { basename, dirname } from 'node:path';
import { requireDrillPg } from '../../../lib/clinical-drill-pg.mjs';
import { requireLinuxDrillPg } from '../../../lib/linux-drill-pg.mjs';
import { engineeringScope, ENGINEERING_FLAG } from '../../lib/engineering.mjs';
import { createFixtureDatabase } from '../../../../packages/platform-control/tests/pg-fixture.ts';
import { PgConnection } from '../../../../packages/platform-control/src/pg/pg-connection.ts';

const worker = process.argv[2] === '--pg-worker';
const drill = process.argv.at(-1) === ENGINEERING_FLAG ? engineeringScope() : undefined;
if (!drill && requireDrillPg() !== 'ISOLATED_RUNNER') throw new Error('CONTROL_PG_ISOLATED_RUNNER_REQUIRED');
if (drill && !worker && (process.argv.length !== 4 || dirname(process.argv[2]) !== drill.dir ||
    !/^storage-contract-control-pg-[0-9]+-[0-9]+\.json$/.test(basename(process.argv[2])))) {
  throw new Error('工程控制库结果只能写入本次独立目录');
}

const created = new Set<string>();
const namespace = drill && `ecctlx_${drill.runId}_${worker ? process.ppid : process.pid}_`;
const liveLease = () => {
  const lease = requireLinuxDrillPg();
  if (lease.runId !== drill?.runId) throw new Error('控制库工程租约已变更');
  return lease;
};

export const engineeringOnly = !!drill;
export const workerFlags = () => drill ? [ENGINEERING_FLAG] : [];

export function allocatePhysicalFixture(prefix: string, originalName: string, template?: string): string {
  if (!drill) {
    createFixtureDatabase({ prefix, name: originalName, template });
    return originalName;
  }
  if (worker || (template !== undefined && !created.has(template))) throw new Error('临时模板不属于本次工程演练');
  const name = namespace + randomBytes(8).toString('hex');
  const conn = new PgConnection(liveLease().adminUrl);
  try {
    // name 只含固定前缀、本轮 hex、进程号与随机 hex；template 只能是本进程已建的同形库名。
    conn.exec(`CREATE DATABASE ${name}${template ? ' TEMPLATE ' + template : ''}`);
    created.add(name);
    return name;
  } finally {
    conn.close();
  }
}

export function databaseUrl(database: string): string {
  if (drill) {
    if (!namespace || !database.startsWith(namespace) || !/^[a-f0-9]{16}$/.test(database.slice(namespace.length)) ||
        (!worker && !created.has(database))) throw new Error('控制库不属于本次工程演练');
    const url = new URL(liveLease().adminUrl);
    url.pathname = '/' + database;
    return url.href;
  }
  if (requireDrillPg() !== 'ISOLATED_RUNNER') throw new Error('CONTROL_PG_ISOLATED_RUNNER_REQUIRED');
  const { PGUSER, PGPASSWORD, PGHOST, PGPORT } = process.env;
  return `postgresql://${encodeURIComponent(PGUSER!)}:${encodeURIComponent(PGPASSWORD!)}@${PGHOST}:${PGPORT}/${encodeURIComponent(database)}`;
}
