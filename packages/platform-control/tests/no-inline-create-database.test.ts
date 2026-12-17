/** 不变量测试：测试源码不得出现「内联建库语句」（大小写不敏感，注释也算）——测试库一律由
 *  pg-fixture 的隔离 PG 供给，任何测试自建库都会绕开租户围栏与 host lease。扫描根：control 的
 *  tests、storage-contract 的 control-pg 适配层、知识包 tests 与已确认的各插件 tests 目录。
 *  例外：pg-fixture.ts（供给方自身）与本文件（扫描器实现）。在迁移完成前本不变量预期为红，
 *  属预期，不得为转绿改动其它测试文件。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const TEST_EXTENSIONS = ['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs'];
const EXEMPT_BASENAME = 'pg-fixture.ts';
// 正则源写成 create\\s+database，避免本文件自身出现该短语的字面形式（本文件也在扫描范围内）。
const INLINE_BUILD_PATTERN = new RegExp('create\\s+database', 'i');

/** tests 目录由本文件位置推导；仓库根 = 本文件目录向上三级，均不依赖 process.cwd()。 */
const testsDir = (): string => dirname(fileURLToPath(import.meta.url));
const repoRoot = (): string => join(testsDir(), '..', '..', '..');

/** 扫描根：label 用于命中归属标注（相对仓库根的路径形式）。知识包与插件 tests 按目录显式
 *  列出（已逐目录核对除待迁的 psql 建库文件外无其它命中）。 */
const scanRoots = (): { label: string; dir: string }[] => [
  { label: 'tests', dir: testsDir() },
  {
    label: 'scripts/storage-contract/adapters/control-pg',
    dir: join(repoRoot(), 'scripts', 'storage-contract', 'adapters', 'control-pg'),
  },
  { label: 'packages/platform-knowledge/tests', dir: join(repoRoot(), 'packages', 'platform-knowledge', 'tests') },
  { label: 'plugins/dm-dvp/tests', dir: join(repoRoot(), 'plugins', 'dm-dvp', 'tests') },
  { label: 'plugins/dm-listing/tests', dir: join(repoRoot(), 'plugins', 'dm-listing', 'tests') },
  { label: 'plugins/dm-participants/tests', dir: join(repoRoot(), 'plugins', 'dm-participants', 'tests') },
  { label: 'plugins/dm-viz/tests', dir: join(repoRoot(), 'plugins', 'dm-viz', 'tests') },
];

const toPosix = (p: string): string => p.split(/[\\/]/).join('/');

/** 递归收集一个根下全部测试源文件，按 basename 排除 pg-fixture.ts、按绝对路径排除本文件。 */
const collectTestSources = (dir: string, selfPath: string): string[] => {
  const files: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      files.push(...collectTestSources(full, selfPath));
    } else if (TEST_EXTENSIONS.includes(extname(name)) && name !== EXEMPT_BASENAME && full !== selfPath) {
      files.push(full);
    }
  }
  return files;
};

/** 单文件命中行：`<根label>/<相对该根路径>:行号: 去首尾空白的原文`。 */
const hitLinesOf = (root: { label: string; dir: string }, file: string): string[] => {
  const hits: string[] = [];
  readFileSync(file, 'utf8').split(/\r?\n/).forEach((line, index) => {
    if (INLINE_BUILD_PATTERN.test(line)) {
      const rel = toPosix(relative(root.dir, file));
      hits.push(`${root.label}/${rel}:${index + 1}: ${line.trim()}`);
    }
  });
  return hits;
};

/** 扫描一个根：文件数与全部命中行。 */
const scanOneRoot = (
  root: { label: string; dir: string },
  selfPath: string,
): { label: string; scannedCount: number; hits: string[] } => {
  const files = collectTestSources(root.dir, selfPath);
  return { label: root.label, scannedCount: files.length, hits: files.flatMap((file) => hitLinesOf(root, file)) };
};

/** 失败信息：逐行列出全部命中（带根归属）并给出总数。 */
const failureMessage = (hits: string[]): string =>
  `测试源码出现内联建库语句（共 ${hits.length} 处）：\n${hits.join('\n')}`;

/** 通过信息：各根各自的扫描文件数。 */
const passMessage = (scanned: { label: string; scannedCount: number }[]): string =>
  `未发现内联建库语句。已扫描：${scanned.map((r) => `${r.label} ${r.scannedCount} 个`).join('，')}。`;

test('测试源码不含内联建库语句（pg-fixture 与本文件除外，扫描 control tests、control-pg 适配层、知识包与插件 tests）', () => {
  const selfPath = fileURLToPath(import.meta.url);
  const results = scanRoots().map((root) => scanOneRoot(root, selfPath));
  const hits = results.flatMap((r) => r.hits);
  assert.equal(hits.length, 0, failureMessage(hits));
  console.log(passMessage(results));
});
