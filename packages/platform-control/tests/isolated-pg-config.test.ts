/** isolated-pg-config 纯单测：只测 requireIsolatedPg 的放行/拒绝与错误内容（不连任何 PG，
 *  全部用例注入显式 env 对象，不依赖真实环境）。覆盖：正向全字段与规范串、缺本轮标志
 *  （含其余全设而 runId 未设）、主机/端口/用户/库/口令各反向项、PG* 与 PG_TEST_* 不一致、
 *  发现类覆盖键、错 URL（含带 query）、特殊字符口令的 URL 编码、所有错误不回显口令。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { requireIsolatedPg } from './isolated-pg-config.js';

/** 含 URL 编码敏感字符的口令（base64 形态，含 + / =）：断言编码与不回显都用它。 */
const PASSWORD = 'aB3+dEf/G+h5+xY9z==';
const RUN_ID = '0123456789ab';
const PORT = '34567';
/** 包装器（isolated-pg-env.cjs pgUrl）按本轮注入值拼出的规范串：口令逐字符 URL 编码。 */
const URL = `postgres://ec_dsh_test:${encodeURIComponent(PASSWORD)}@127.0.0.1:${PORT}/ec_clinical_test`;
const ADMIN_URL = `postgres://ec_dsh_test:${encodeURIComponent(PASSWORD)}@127.0.0.1:${PORT}/postgres`;

/** 一份完整合法的隔离环境（与包装器实际注入一致），overrides 逐键覆盖制造反例。 */
const validEnv = (overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv => ({
  EC_TEST_PG_RUN: RUN_ID,
  PGHOST: '127.0.0.1',
  PGPORT: PORT,
  PGUSER: 'ec_dsh_test',
  PGPASSWORD: PASSWORD,
  PGDATABASE: 'ec_clinical_test',
  PG_TEST_HOST: '127.0.0.1',
  PG_TEST_PORT: PORT,
  PG_TEST_USER: 'ec_dsh_test',
  PG_TEST_PASSWORD: PASSWORD,
  PG_TEST_DATABASE: 'ec_clinical_test',
  PG_TEST_ADMIN_DATABASE: 'postgres',
  EC_CLINICAL_PG_URL: URL,
  KNOWLEDGE_PG_URL: URL,
  DATABASE_URL: URL,
  ...overrides,
});

const errorMessage = (env: NodeJS.ProcessEnv): string => {
  assert.throws(() => requireIsolatedPg(env));
  try {
    requireIsolatedPg(env);
  } catch (error) {
    return (error as Error).message;
  }
  return ''; // 不可达：上面已断言抛错
};

test('正向：返回全字符串字段与无 query 规范串，特殊字符口令被 URL 编码', () => {
  const config = requireIsolatedPg(validEnv());
  assert.deepEqual(
    Object.keys(config).sort(),
    ['adminDatabase', 'adminUrl', 'database', 'host', 'password', 'port', 'url', 'user'],
  );
  for (const value of Object.values(config)) assert.equal(typeof value, 'string');
  assert.equal(config.host, '127.0.0.1');
  assert.equal(config.port, PORT);
  assert.equal(config.user, 'ec_dsh_test');
  assert.equal(config.database, 'ec_clinical_test');
  assert.equal(config.adminDatabase, 'postgres');
  assert.equal(config.url, URL);
  assert.equal(config.adminUrl, ADMIN_URL);
  assert.ok(!config.url.includes('+') && !config.url.includes(PASSWORD), 'url 必须只含编码后的口令');
  assert.ok(config.url.includes('%2B') && config.url.includes('%2F') && config.url.includes('%3D'), '+ / = 必须逐字符编码');
  assert.ok(!config.url.includes('?'), '规范串不带 query');
});

test('缺本轮标志：EC_TEST_PG_RUN 未设（其余全设）直接抛错；大小写/长度/字符越界同样拒绝', () => {
  assert.throws(() => requireIsolatedPg(validEnv({ EC_TEST_PG_RUN: undefined })), /EC_TEST_PG_RUN 缺失或不是/);
  assert.throws(() => requireIsolatedPg(validEnv({ EC_TEST_PG_RUN: '' })), /EC_TEST_PG_RUN 缺失或不是/);
  assert.throws(() => requireIsolatedPg(validEnv({ EC_TEST_PG_RUN: 'ABCDEF123456' })), /12 位小写 hex/);
  assert.throws(() => requireIsolatedPg(validEnv({ EC_TEST_PG_RUN: '0123456789a' })), /12 位小写 hex/);
  assert.throws(() => requireIsolatedPg(validEnv({ EC_TEST_PG_RUN: '0123456789gh' })), /12 位小写 hex/);
});

test('主机只认运行器实际注入的 127.0.0.1：localhost/::1/其它地址一律拒绝', () => {
  for (const host of ['localhost', '::1', '10.0.0.1', '0.0.0.0']) {
    assert.throws(
      () => requireIsolatedPg(validEnv({ PG_TEST_HOST: host, PGHOST: host })),
      new RegExp(`PG_TEST_HOST=${host} 不是隔离运行器主机`),
    );
  }
  assert.throws(() => requireIsolatedPg(validEnv({ PG_TEST_HOST: undefined, PGHOST: undefined })), /PG_TEST_HOST 缺失/);
});

test('端口必须是临时区间整数且绝非 5432：越界/非数字/缺失拒绝', () => {
  const bad = (port: string): Record<string, string> => ({ PG_TEST_PORT: port, PGPORT: port });
  assert.throws(() => requireIsolatedPg(validEnv(bad('5432'))), /5432|临时端口区间/);
  assert.throws(() => requireIsolatedPg(validEnv(bad('19999'))), /临时端口区间/);
  assert.throws(() => requireIsolatedPg(validEnv(bad('45001'))), /临时端口区间/);
  assert.throws(() => requireIsolatedPg(validEnv(bad('abc'))), /临时端口区间/);
  assert.throws(() => requireIsolatedPg(validEnv(bad('080'))), /临时端口区间/);
  assert.throws(() => requireIsolatedPg(validEnv({ PG_TEST_PORT: undefined, PGPORT: undefined })), /PG_TEST_PORT 缺失/);
});

test('用户/应用库/管理库固定，口令非空：偏离运行器固定值或空口令拒绝', () => {
  assert.throws(() => requireIsolatedPg(validEnv({ PG_TEST_USER: 'postgres', PGUSER: 'postgres' })), /不是隔离运行器用户/);
  assert.throws(() => requireIsolatedPg(validEnv({ PG_TEST_DATABASE: 'postgres', PGDATABASE: 'postgres' })), /不是隔离运行器应用库/);
  assert.throws(() => requireIsolatedPg(validEnv({ PG_TEST_ADMIN_DATABASE: 'template1' })), /管理库/);
  assert.throws(() => requireIsolatedPg(validEnv({ PG_TEST_PASSWORD: '', PGPASSWORD: '' })), /PG_TEST_PASSWORD 缺失/);
  assert.throws(() => requireIsolatedPg(validEnv({ PG_TEST_PASSWORD: undefined, PGPASSWORD: undefined })), /PG_TEST_PASSWORD 缺失/);
});

test('PG* 与 PG_TEST_* 必须完全一致：缺失或漂移拒绝，口令不一致的错误不回显值', () => {
  assert.throws(() => requireIsolatedPg(validEnv({ PGHOST: 'localhost' })), /PGHOST 与 PG_TEST_HOST 不一致/);
  assert.throws(() => requireIsolatedPg(validEnv({ PGPORT: undefined })), /PGPORT 与 PG_TEST_PORT 不一致/);
  assert.throws(() => requireIsolatedPg(validEnv({ PGUSER: undefined })), /PGUSER 与 PG_TEST_USER 不一致/);
  assert.throws(() => requireIsolatedPg(validEnv({ PGDATABASE: 'other_db' })), /PGDATABASE 与 PG_TEST_DATABASE 不一致/);
  const leaked = errorMessage(validEnv({ PGPASSWORD: 'stale-password' }));
  assert.match(leaked, /PGPASSWORD 与 PG_TEST_PASSWORD 不一致/);
  assert.ok(!leaked.includes('stale-password') && !leaked.includes(PASSWORD), '不一致错误不得回显任一口令值');
});

test('连接发现类覆盖键（PGHOSTADDR/PGSERVICE*/PGPASSFILE/PGSSL*，大小写兼容）一律拒绝', () => {
  for (const key of ['PGHOSTADDR', 'PGSERVICE', 'PGSERVICEFILE', 'PGPASSFILE', 'PGSSLMODE', 'pgpassfile']) {
    assert.throws(() => requireIsolatedPg(validEnv({ [key]: 'override' })), new RegExp(`覆盖键.*${key}`), key);
  }
});

test('三条连接串必须与本轮规范串完全相等：错实例、缺失、带 query 都拒绝', () => {
  for (const key of ['EC_CLINICAL_PG_URL', 'KNOWLEDGE_PG_URL', 'DATABASE_URL']) {
    assert.throws(() => requireIsolatedPg(validEnv({ [key]: undefined })), new RegExp(`${key} 与本轮规范连接串不一致`));
    assert.throws(
      () => requireIsolatedPg(validEnv({ [key]: URL.replace('ec_clinical_test', 'postgres') })),
      new RegExp(`${key} 与本轮规范连接串不一致`),
    );
    assert.throws(
      () => requireIsolatedPg(validEnv({ [key]: `${URL}?sslmode=disable` })),
      new RegExp(`${key} 与本轮规范连接串不一致`),
    );
    assert.throws(
      () => requireIsolatedPg(validEnv({ [key]: URL.replace('postgres://', 'postgresql://') })),
      new RegExp(`${key} 与本轮规范连接串不一致`),
    );
  }
});

test('所有拒绝错误都不回显口令（含特殊字符口令原文与 URL 编码形态）', () => {
  const envs = [
    validEnv({ EC_TEST_PG_RUN: undefined }),
    validEnv({ EC_TEST_PG_RUN: 'XYZ' }),
    validEnv({ PG_TEST_HOST: 'localhost', PGHOST: 'localhost' }),
    validEnv({ PG_TEST_PORT: '5432', PGPORT: '5432' }),
    validEnv({ PG_TEST_PORT: '70000', PGPORT: '70000' }),
    validEnv({ PG_TEST_USER: 'postgres', PGUSER: 'postgres' }),
    validEnv({ PG_TEST_DATABASE: 'postgres', PGDATABASE: 'postgres' }),
    validEnv({ PG_TEST_PASSWORD: '' }),
    validEnv({ PGPASSWORD: 'stale-password' }),
    validEnv({ PGHOSTADDR: '10.0.0.9' }),
    validEnv({ DATABASE_URL: 'postgres://ec_dsh_test:secret@127.0.0.1:5432/ec_clinical_test' }),
    validEnv({ EC_CLINICAL_PG_URL: undefined }),
    {}, // 全空环境
  ];
  for (const env of envs) {
    const message = errorMessage(env);
    assert.ok(!message.includes(PASSWORD), '错误不得回显口令原文');
    assert.ok(!message.includes(encodeURIComponent(PASSWORD)), '错误不得回显口令编码形态');
    assert.ok(!message.includes('stale-password') && !message.includes('secret'), '错误不得回显反例口令');
  }
});

test('导入 pg-fixture 不要求环境；导入后更换 env 现取现验，连接串随当前 env 且全程零连接', async () => {
  // 纯导入在未配置的裸 env 下不得抛错、不得捕获任何连接常量（夹具只做纯初始化）。
  const fixture = await import('./pg-fixture.js');
  assert.equal(typeof fixture.deferDatabaseDrop, 'function');
  assert.equal(typeof fixture.openFixtureDb, 'function');
  assert.equal(typeof fixture.isRunOwnedSchema, 'function');
  assert.deepEqual(fixture.recycleCandidates(), []);

  // 更换 env（导入之后再换）：统一入口必须读到当前值而不是导入时旧值；断言只比结构
  // （端口段/无 query/口令已编码），失败消息不显示任何值。requireIsolatedPg 纯读 env，零连接。
  const envKeys = ['EC_TEST_PG_RUN', 'PGHOST', 'PGPORT', 'PGUSER', 'PGPASSWORD', 'PGDATABASE',
    'PG_TEST_HOST', 'PG_TEST_PORT', 'PG_TEST_USER', 'PG_TEST_PASSWORD', 'PG_TEST_DATABASE',
    'PG_TEST_ADMIN_DATABASE', 'EC_CLINICAL_PG_URL', 'KNOWLEDGE_PG_URL', 'DATABASE_URL'];
  const saved = new Map(envKeys.map((key) => [key, process.env[key]]));
  const applyEnv = (port: string): void => {
    const url = `postgres://ec_dsh_test:${encodeURIComponent(PASSWORD)}@127.0.0.1:${port}/ec_clinical_test`;
    Object.assign(process.env, {
      EC_TEST_PG_RUN: RUN_ID,
      PGHOST: '127.0.0.1', PGPORT: port, PGUSER: 'ec_dsh_test', PGPASSWORD: PASSWORD,
      PGDATABASE: 'ec_clinical_test', PG_TEST_HOST: '127.0.0.1', PG_TEST_PORT: port,
      PG_TEST_USER: 'ec_dsh_test', PG_TEST_PASSWORD: PASSWORD, PG_TEST_DATABASE: 'ec_clinical_test',
      PG_TEST_ADMIN_DATABASE: 'postgres', EC_CLINICAL_PG_URL: url, KNOWLEDGE_PG_URL: url, DATABASE_URL: url,
    });
  };
  try {
    applyEnv('40001');
    const first = requireIsolatedPg(); // 缺省参数读当前 env
    assert.ok(first.url.includes(':40001/'), '连接串必须取当前 env，而非导入时捕获值');
    applyEnv('40002');
    const second = requireIsolatedPg();
    assert.ok(second.url.includes(':40002/'), '更换 env 后连接串随新值，不得缓存旧目标');
    for (const config of [first, second]) {
      assert.ok(config.url.startsWith('postgres://') && !config.url.includes('?'), '规范串无 query');
      assert.ok(!config.url.includes(PASSWORD) && !config.url.includes('+'), '连接串只含编码后口令');
      assert.ok(config.adminUrl.includes('/postgres'), '管理串指向本轮管理库');
    }
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
