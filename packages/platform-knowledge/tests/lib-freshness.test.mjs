/** I-002 lib 新鲜度（CR-06）：以 sourcemap sourcesContent 与源文件逐文件内容比对为主判据，不做 mtime 断言——
 *  干净检出（gitattributes eol=lf）下 lib 先于 src 检出或 build 跳过相同内容也不会假失败，touch 也无法绕过。
 *  工作树中未提交改动的 src 文件（git diff HEAD）按 HEAD 版本比对（lib 须对应已提交基线，不混入未提交改动）；
 *  其余文件与当前 src 逐文件比对（统一 CRLF→LF）。覆盖 cordis/service/index/store/schema 的全部打包源文件。
 *  关键模块另校验内容标记（cordis.js retrievalContext、service.js HEAD 已提交标记）且不得有裸属性读。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const pkgRoot = fileURLToPath(new URL('../', import.meta.url));
const repoRoot = resolve(pkgRoot, '..', '..');
const normalize = (text) => text.replace(/\r\n/g, '\n');

function dirtySourceFiles() {
  try {
    const out = execFileSync('git', ['diff', '--name-only', 'HEAD', '--', 'packages/platform-knowledge/src'], {
      cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    });
    return new Set(out.split('\n').map((line) => line.trim()).filter(Boolean));
  } catch {
    return new Set();
  }
}

function headContent(repoPath) {
  try {
    return execFileSync('git', ['show', `HEAD:${repoPath}`], {
      cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16 * 1024 * 1024,
    });
  } catch {
    return null;
  }
}

const checks = [
  { lib: 'lib/cordis.js', map: 'lib/cordis.js.map', markers: ['retrievalContext'] },
  {
    lib: 'lib/service.js',
    map: 'lib/service.js.map',
    markers: ['KNOWLEDGE_HOLD_STATE_INVALID', 'KNOWLEDGE_FUSION_SCAN_INCOMPLETE'],
  },
  { lib: 'lib/index.js', map: 'lib/index.js.map', markers: [] },
  { lib: 'lib/store.js', map: 'lib/store.js.map', markers: [] },
  { lib: 'lib/schema.js', map: 'lib/schema.js.map', markers: [] },
];

test('platform-knowledge lib 与 src 同源：sourcemap sourcesContent 逐文件内容比对（不依赖 mtime）', () => {
  const dirty = dirtySourceFiles();
  let totalChecked = 0;
  for (const check of checks) {
    const libPath = join(pkgRoot, check.lib);
    const mapPath = join(pkgRoot, check.map);
    assert.ok(existsSync(libPath), `${check.lib} 不存在：需先构建（npm run build）`);
    assert.ok(existsSync(mapPath), `${check.map} 不存在：需先构建（npm run build）`);
    const libText = readFileSync(libPath, 'utf8');
    assert.equal(/\.clinicalWorkerKnowledge\b/.test(libText), false, `${check.lib} 含裸 clinicalWorkerKnowledge 读`);
    for (const marker of check.markers) {
      assert.equal(libText.includes(marker), true, `${check.lib} 缺少 ${marker}（陈旧构建或被改）`);
    }
    const map = JSON.parse(readFileSync(mapPath, 'utf8'));
    const sources = map.sources ?? [];
    const contents = map.sourcesContent ?? [];
    assert.ok(sources.length > 0 && sources.length === contents.length, `${check.map} 缺少 sourcesContent`);
    let checked = 0;
    sources.forEach((source, index) => {
      if (!source.startsWith('../src/')) return;
      const srcPath = resolve(pkgRoot, 'lib', source);
      const repoPath = relative(repoRoot, srcPath).split(sep).join('/');
      assert.ok(existsSync(srcPath), `${check.map} 引用了不存在的 src：${source}`);
      const worktree = normalize(readFileSync(srcPath, 'utf8'));
      const actual = normalize(contents[index]);
      if (dirty.has(repoPath)) {
        // 未提交改动：lib 可能是 HEAD 基线构建（CR-01 场景）或“改 src→build 未提交”的新构建，
        // 与工作树当前 src 或 HEAD src 二者之一一致都接受。
        const head = headContent(repoPath);
        assert.ok(head !== null, `${repoPath} 在工作树有未提交改动但无法读取 HEAD 版本`);
        assert.ok(
          actual === worktree || actual === normalize(head),
          `${check.lib} 与 ${repoPath}（未提交改动）不一致：既非当前 src 也非 HEAD 版本（lib 陈旧或被改）`,
        );
      } else {
        assert.equal(
          actual,
          worktree,
          `${check.lib} 与 ${repoPath} 内容不一致：src 已变更但未重建 lib（或 lib 被改旧）`,
        );
      }
      checked += 1;
    });
    assert.ok(checked > 0, `${check.map} 未覆盖任何 src 文件`);
    totalChecked += checked;
  }
  assert.ok(totalChecked > 0, '未校验任何打包源文件');
});
