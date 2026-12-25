// CODE-REVIEW-20261221 定向守护（无 PG 环境也可跑的源码级回归护栏）：
// - S-14：pg-schema 基准脚本不再内置默认口令回退（?? '123456'）；zh-simple-fts 自建库名
//   不再是固定裸名（此前 drop database if exists eczh_fts 固定库名）。
// - S-11：retention-report 只解码连接串口令，不误解码 PGPASSWORD 环境变量。
// - S-10：retention-report 类别顺序不一致时按失败退出，不再无条件 return 0。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const read = (relative) => readFileSync(join(root, relative), 'utf8');

test('S-14: pg-schema 基准脚本不再有默认口令回退', () => {
  for (const file of [
    'scripts/pg-schema/bench-zh-search.mjs',
    'scripts/pg-schema/zh-bigram.mjs',
    'scripts/pg-schema/zh-simple-fts.mjs',
  ]) {
    const source = read(file);
    assert.doesNotMatch(source, /\?\?\s*'123456'/, file);
    assert.match(source, /缺少 PGPASSWORD 环境变量/, file);
  }
});

test('S-14: zh-simple-fts 自建库名带隔离前缀，drop 不再针对固定裸库名', () => {
  const source = read('scripts/pg-schema/zh-simple-fts.mjs');
  assert.doesNotMatch(source, /drop database if exists eczh_fts;/);
  assert.match(source, /drop database if exists \$\{DB\};/);
  assert.match(source, /eczh_fts_probe_\$\{process\.pid\}_\$\{Date\.now\(\)\}/);
});

test('S-11: retention-report 不再对 PGPASSWORD 做 decodeURIComponent', () => {
  const source = read('scripts/retention-report.mjs');
  assert.doesNotMatch(source, /decodeURIComponent\(url\.password \|\| process\.env\.PGPASSWORD/);
  assert.match(source, /url\.password !== '' \? decodeURIComponent\(url\.password\) : \(process\.env\.PGPASSWORD \?\? ''\)/);
});

test('S-10: retention-report 类别顺序不一致按失败退出（不再无条件 return 0）', () => {
  const source = read('scripts/retention-report.mjs');
  assert.match(source, /mismatches \+= 1/);
  assert.match(source, /return mismatches > 0 \? 1 : 0;/);
});
