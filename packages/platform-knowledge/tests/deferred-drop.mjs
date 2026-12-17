/** REG-风暴根治（2026-12-13 用户裁定）：测试运行期间零 DROP——「用完即 DROP」改为「记录库名清单，
 *  套件结束由跑批方按清单批量 DROP」。清单落在系统临时目录 knowledge-deferred-drops.txt（追加写）。 */
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

export const DEFERRED_DROP_LIST = join(tmpdir(), 'knowledge-deferred-drops.txt');

/** 登记一个待 DROP 的库名（套件结束后批量执行；运行期间绝不执行 DROP）。 */
export function deferDrop(database) {
  appendFileSync(DEFERRED_DROP_LIST, `${database}\n`);
}

// —— 真实 PG 目标集中校验（只认隔离包装器 scripts/lib/isolated-pg.cjs 注入的环境，只读解析其默认值）——
// 真实 PG 用例绝不回落缺省口令/连接串/PSQL 路径，也绝不探测既有实例：此前 testPgUrl 在无配方时
// 回落 postgres/123456@PGPORT??5432、多个测试硬编码 C:/Program Files/.../psql.exe 并「先探测再
// skip」——共享/既有实例正是这样被误连的。现在统一从本模块取经过校验的目标。

/** 隔离包装器源码里的临时端口范围常量（PORT_RANGE=[lo,hi]，只读解析；解析不到就抛错交人工同步）。 */
const WRAPPER_SOURCE = new URL('../../../scripts/lib/isolated-pg.cjs', import.meta.url);
const PORT_RANGE_PATTERN = /const PORT_RANGE = \[(\d+),\s*(\d+)\]/;
let wrapperPortRangeCache = null;

export function wrapperPortRange() {
  if (!wrapperPortRangeCache) {
    const match = PORT_RANGE_PATTERN.exec(readFileSync(WRAPPER_SOURCE, 'utf8'));
    if (!match) throw new Error('无法从 scripts/lib/isolated-pg.cjs 解析 PORT_RANGE=[lo,hi]（包装器默认值已变更，请同步本模块）');
    wrapperPortRangeCache = [Number(match[1]), Number(match[2])];
  }
  return wrapperPortRangeCache;
}

/** 逐项校验包装器注入的隔离 PG 环境，返回 { recipeUrl, psqlBin, runId }：
 *  - EC_TEST_PG_RUN 未设置：未宣称隔离 → 返回 null，真实用例据此显式 skip，绝不探测/连接；
 *  - 已设置但环境不完整或不一致：宣称了隔离就必须给全 → 抛错，不得吞成 skip。
 *  校验项：12 位小写 hex 轮次标记、仅回环 host、包装器临时端口范围、固定角色/库、非空口令、
 *  PG* 与 PG_TEST_* 同源、无发现类重定向键、PG_PSQL_BIN 在场、三连接串与包装器配方同一来源。
 *  错误信息只含键名与固定常量，绝不携带口令/连接串。 */
export function isolatedPgTarget(env = process.env) {
  if (!env.EC_TEST_PG_RUN) return null;
  const problems = [];
  if (!/^[0-9a-f]{12}$/.test(env.EC_TEST_PG_RUN)) problems.push('EC_TEST_PG_RUN 必须是本轮 12 位小写 hex 轮次标记');
  if (env.PG_TEST_HOST !== '127.0.0.1') problems.push('PG_TEST_HOST 必须是 127.0.0.1（仅回环）');
  const [lo, hi] = wrapperPortRange();
  const port = Number(env.PG_TEST_PORT);
  if (!Number.isInteger(port) || port < lo || port > hi) problems.push(`PG_TEST_PORT 必须落在包装器临时端口范围 ${lo}-${hi} 内`);
  if (env.PG_TEST_USER !== 'ec_dsh_test') problems.push('PG_TEST_USER 必须是包装器固定角色 ec_dsh_test');
  if (env.PG_TEST_DATABASE !== 'ec_clinical_test') problems.push('PG_TEST_DATABASE 必须是包装器固定应用库 ec_clinical_test');
  if (env.PG_TEST_ADMIN_DATABASE !== 'postgres') problems.push('PG_TEST_ADMIN_DATABASE 必须是固定管理库 postgres');
  if (!env.PG_TEST_PASSWORD) problems.push('PG_TEST_PASSWORD 必须是本轮非空口令');
  for (const [runtime, declared] of [
    ['PGHOST', 'PG_TEST_HOST'], ['PGPORT', 'PG_TEST_PORT'], ['PGUSER', 'PG_TEST_USER'],
    ['PGPASSWORD', 'PG_TEST_PASSWORD'], ['PGDATABASE', 'PG_TEST_DATABASE'],
  ]) {
    if (env[runtime] !== env[declared]) problems.push(`${runtime} 与 ${declared} 不同源`);
  }
  for (const key of Object.keys(env)) {
    // 与包装器同一发现类键清单：它们都能绕过/改写 host、port、口令、证书的解析路径，只认本轮隔离值
    if (/^PG(HOSTADDR|SERVICE|PASSFILE|SSL)/i.test(key)) problems.push(`发现类重定向键 ${key} 不允许出现`);
  }
  if (!env.PG_PSQL_BIN) problems.push('PG_PSQL_BIN 必须指向本轮包装器定位的 psql');
  const expected = {
    protocol: 'postgres:',
    username: env.PG_TEST_USER,
    password: env.PG_TEST_PASSWORD,
    hostname: env.PG_TEST_HOST,
    port: String(port),
  };
  for (const name of ['EC_CLINICAL_PG_URL', 'KNOWLEDGE_PG_URL', 'DATABASE_URL']) {
    const mismatch = urlSourceMismatch(env[name], expected);
    if (mismatch) problems.push(`${name} ${mismatch}`);
  }
  if (problems.length > 0) {
    throw new Error(`隔离 PG 环境不完整（run=${env.EC_TEST_PG_RUN}），拒绝跑真实 PG 用例：\n- ${problems.join('\n- ')}`);
  }
  return { recipeUrl: env.KNOWLEDGE_PG_URL, psqlBin: env.PG_PSQL_BIN, runId: env.EC_TEST_PG_RUN };
}

/** 连接串必须与包装器配方同一来源：逐段比较（percent-decode 后），任何一段不符都算不同源。 */
function urlSourceMismatch(value, expected) {
  if (!value) return '缺失（三连接串必须由包装器同源注入）';
  let url;
  try { url = new URL(value); } catch { return '不是可解析的连接串'; }
  const actual = {
    protocol: url.protocol,
    username: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    hostname: url.hostname,
    port: url.port,
  };
  for (const key of Object.keys(expected)) {
    if (actual[key] !== expected[key]) return `的 ${key} 与包装器配方不同源`;
  }
  return null;
}

/** 测试 PG 连接串派生：与 src/authority-store.ts 同序取运行配方（KNOWLEDGE_PG_URL ?? EC_CLINICAL_PG_URL），
 *  只把 pathname 换成目标库。无配方时显式抛错——绝不回落缺省口令/连接串；派生后逐段自检
 *  「除 pathname 外与配方完全一致」。 */
export function testPgUrl(database, env = process.env) {
  const recipe = env.KNOWLEDGE_PG_URL ?? env.EC_CLINICAL_PG_URL;
  if (!recipe) {
    throw new Error('KNOWLEDGE_PG_URL_REQUIRED：无运行配方，拒绝回落缺省连接（真实 PG 配置必须由隔离包装器注入）');
  }
  const base = new URL(recipe);
  base.pathname = `/${encodeURIComponent(database)}`;
  const derived = base.toString();
  const check = new URL(derived);
  for (const key of ['protocol', 'username', 'password', 'hostname', 'port', 'search', 'hash']) {
    if (check[key] !== base[key]) throw new Error(`testPgUrl 派生自检失败：${key} 相对运行配方被改动`);
  }
  if (check.pathname !== `/${encodeURIComponent(database)}`) throw new Error('testPgUrl 派生自检失败：pathname 未换成目标库');
  return derived;
}
