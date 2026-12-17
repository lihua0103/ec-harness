// PgKnowledgeStore.backup 合同测试：连真实 PostgreSQL（统一建库入口 createFixtureDatabase 建 ecpknw_ 族临时库）。
// 覆盖：文件目标 → custom 归档、目录目标 → directory 归档；两者都用 pg_restore --list 校验含 TABLE DATA。
// 夹具为合成数据。运行：node scripts/run-tests.mjs tests/pg-knowledge-backup.test.ts
import test from 'node:test';
import { isolatedPgTarget } from './deferred-drop.mjs';
import { createFixtureDatabase } from '../../platform-control/tests/pg-fixture.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PgKnowledgeStore } from '../src/pg/index.ts';

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// 隔离实例标记：集中校验包装器注入的真实 PG 配置（绝不回落硬编码 PSQL 路径/缺省口令）。
const PG = isolatedPgTarget();
const PG_READY = PG !== null;
const SKIP_REASON = '只在隔离自建实例运行（EC_TEST_PG_RUN 未设置）';
// pg_restore 与包装器定位的 psql 同目录（不探测 PATH/默认安装路径），Windows 下带 .exe 后缀。
const PG_RESTORE = PG ? join(dirname(PG.psqlBin), process.platform === 'win32' ? 'pg_restore.exe' : 'pg_restore') : '';
const SCHEMA = join(PACKAGE_ROOT, 'pg', 'knowledge-schema.sql');
const PG_MODULE = join(PACKAGE_ROOT, '..', 'platform-control', 'node_modules', 'pg');
const env = { ...process.env };

function draft(knowledgeId: string) {
  return {
    knowledgeId,
    scope: 'shared' as const,
    kind: 'technical_method' as const,
    title: `${knowledgeId} 标题`,
    problemSignal: '问题信号',
    cause: '原因',
    method: '方法',
    scenarios: ['场景A'],
    edc: ['EDC-A'],
    topics: ['主题A'],
    preconditions: [],
    notApplicable: [],
    counterexamples: [],
    sources: [],
  };
}

test('KA16: backup 生成可读的 pg_dump 归档（文件 custom / 目录 directory）', (t) => {
  if (!PG_READY) return t.skip(SKIP_REASON);
  const root = mkdtempSync(join(tmpdir(), 'knwbk-'));
  let store: PgKnowledgeStore | undefined;
  try {
    // 统一建库入口：建库 + 灌 schema + 记账延迟删库一次完成（运行期零 DROP）。
    const { url: DATABASE_URL } = createFixtureDatabase({ prefix: 'ecpknw_', schemaFiles: [SCHEMA] });
    store = new PgKnowledgeStore({ connectionString: DATABASE_URL, pgModulePath: PG_MODULE, auditRetryLimit: 10 });
    store.insert(draft('knwbk-basic'), 0);

    const archive = join(root, 'knowledge.pgdump');
    store.backup(archive);
    assert.ok(statSync(archive).size > 0, 'custom archive is empty');
    const customList = spawnSync(PG_RESTORE, ['--list', archive], { env, encoding: 'utf8' });
    assert.equal(customList.status, 0, customList.stderr);
    assert.match(customList.stdout, /TABLE DATA/);

    const directory = join(root, 'knowledge.dir');
    mkdirSync(directory);
    store.backup(directory);
    assert.ok(statSync(join(directory, 'toc.dat')).size > 0, 'directory archive has no toc.dat');
    const directoryList = spawnSync(PG_RESTORE, ['--list', directory], { env, encoding: 'utf8' });
    assert.equal(directoryList.status, 0, directoryList.stderr);
    assert.match(directoryList.stdout, /TABLE DATA/);
  } finally {
    store?.close();
    // 运行期零 DROP：库名已由统一建库入口记账进延迟删库清单。
    rmSync(root, { recursive: true, force: true });
  }
});
