/** schema 策略连接串拼装（纯函数）：空查询/sslmode 等正常参数保留、转义、冲突键明确拒绝、
 *  错误不泄露凭据与 URI、fragment 不干扰。不依赖 PG 或隔离入口。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveControlSchemaTarget, withControlSchemaSearchPath } from '../src/pg/control-schema-url.js';

const schema = 'ecctlx_p_0123456789abcdef01234567';
const optionsValue = `-c search_path=${schema}`;

test('无查询串与空查询串：追加唯一 options，转义正确', () => {
  const plain = withControlSchemaSearchPath('postgres://user:pw@localhost:5432/app', schema);
  assert.equal(plain, `postgres://user:pw@localhost:5432/app?options=${encodeURIComponent(optionsValue)}`);
  const emptyQuery = withControlSchemaSearchPath('postgres://user:pw@localhost:5432/app?', schema);
  assert.equal(emptyQuery, `postgres://user:pw@localhost:5432/app?options=${encodeURIComponent(optionsValue)}`);
  const parsed = new URL(plain);
  assert.equal(parsed.searchParams.get('options'), optionsValue);
  assert.equal(parsed.username, 'user');
  assert.equal(parsed.password, 'pw');
  assert.equal(parsed.pathname, '/app');
});

test('sslmode 与重复键/特殊值原样保留，凭据保留', () => {
  const base = 'postgres://u:p%40ss@db.local:5432/app?sslmode=require&application_name=a%20b&tag=x+y&tag=z&empty=';
  const out = withControlSchemaSearchPath(base, schema);
  assert.equal(out, `${base}&options=${encodeURIComponent(optionsValue)}`);
  const parsed = new URL(out);
  assert.equal(parsed.searchParams.get('sslmode'), 'require');
  assert.equal(parsed.searchParams.get('application_name'), 'a b');
  // 原始 query 文本逐字保留（上面的整串相等断言），URLSearchParams 语义下 `+` 解码为空格。
  assert.deepEqual(parsed.searchParams.getAll('tag'), ['x y', 'z']);
  assert.deepEqual(parsed.searchParams.getAll('empty'), ['']);
  assert.equal(parsed.searchParams.get('options'), optionsValue);
  assert.equal(decodeURIComponent(parsed.password), 'p@ss');
});

test('fragment 不干扰 query：options 追加在 # 前并保留 fragment', () => {
  const out = withControlSchemaSearchPath('postgres://u:p@h:5432/app?sslmode=require#frag?options=x&search_path=y', schema);
  assert.equal(out, `postgres://u:p@h:5432/app?sslmode=require&options=${encodeURIComponent(optionsValue)}#frag?options=x&search_path=y`);
  const noQuery = withControlSchemaSearchPath('postgres://u:p@h:5432/app#frag', schema);
  assert.equal(noQuery, `postgres://u:p@h:5432/app?options=${encodeURIComponent(optionsValue)}#frag`);
});

test('已有 options / search_path 的大小写、编码、重复、空值一律明确拒绝且不泄露 URI', () => {
  const cases = [
    'postgres://secretuser:secretpw@db.internal:5432/app?options=-c%20search_path%3Dpublic',
    'postgres://secretuser:secretpw@db.internal:5432/app?Options=x',
    'postgres://secretuser:secretpw@db.internal:5432/app?search_path=public',
    'postgres://secretuser:secretpw@db.internal:5432/app?search%5Fpath=public',
    'postgres://secretuser:secretpw@db.internal:5432/app?opt%69ons=',
    'postgres://secretuser:secretpw@db.internal:5432/app?options&x=1',
    'postgres://secretuser:secretpw@db.internal:5432/app?x=1&options=a&options=b',
  ];
  for (const base of cases) {
    assert.throws(
      () => withControlSchemaSearchPath(base, schema),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        for (const secret of ['secretuser', 'secretpw', 'db.internal', '5432', 'postgres://', 'options=-c', '%20search_path']) {
          assert.equal(err.message.includes(secret), false, `错误信息不得包含「${secret}」`);
        }
        return true;
      },
    );
  }
});

test('同一函数返回 database 与 connectionString：坏 URL/坏 pathname 抛静态错误，无 input/cause/原串', () => {
  const ok = resolveControlSchemaTarget('postgres://user:pw@localhost:5432/app%20name', schema);
  assert.equal(ok.database, 'app name');
  assert.equal(ok.connectionString, `postgres://user:pw@localhost:5432/app%20name?options=${encodeURIComponent(optionsValue)}`);
  const badUrls = [
    'not a url secretuser:secretpw',
    'postgres://secretuser:secretpw@db.internal:5432/app%E0%A4%A?sslmode=require',
    'postgres://secretuser:secretpw@db.internal:5432/app%ZZ',
  ];
  for (const base of badUrls) {
    assert.throws(
      () => resolveControlSchemaTarget(base, schema),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal((err as { input?: unknown }).input, undefined);
        assert.equal((err as { cause?: unknown }).cause, undefined);
        for (const secret of ['secretuser', 'secretpw', 'db.internal', 'postgres://', 'not a url', '%E0%A4%A', '%ZZ']) {
          assert.equal(err.message.includes(secret), false, `错误信息不得包含「${secret}」`);
        }
        return true;
      },
    );
  }
});

test('参数值内含 ?options= / ?search_path= 不误识别为冲突参数', () => {
  const base = 'postgres://u:p@h:5432/app?application_name=a?options=x&note=b?search_path=y';
  const target = resolveControlSchemaTarget(base, schema);
  assert.equal(target.database, 'app');
  assert.equal(target.connectionString, `${base}&options=${encodeURIComponent(optionsValue)}`);
  const parsed = new URL(target.connectionString);
  assert.equal(parsed.searchParams.get('application_name'), 'a?options=x');
  assert.equal(parsed.searchParams.get('note'), 'b?search_path=y');
  assert.equal(parsed.searchParams.get('options'), optionsValue);
});

test('非法基址与非法 schema 拒绝且错误不回显输入', () => {
  assert.throws(
    () => withControlSchemaSearchPath('not a url secretuser:secretpw', schema),
    (err: unknown) => err instanceof Error && !err.message.includes('secretuser') && !err.message.includes('not a url'),
  );
  for (const bad of ['bad schema', 'x;drop table y', '', 'a'.repeat(64)]) {
    assert.throws(() => withControlSchemaSearchPath('postgres://u:p@h/db', bad), /schema 名非法/);
  }
});
