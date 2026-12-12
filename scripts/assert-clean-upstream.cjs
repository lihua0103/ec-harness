// ENG-05 坏检出守卫：构建入口拒绝让 upstream 残留参与构建。
// 识别口径见 docs/clinical-doc/01-系统架构设计.md「坏检出识别与构建守卫」：
//  - upstream/ 下目录名含 `download-`：rc.1 取得记录的归档残留，不是检出；
//  - upstream/ 根出现 `commit-response.json`：GitHub commit API 响应体，不是检出。
// 只看 upstream/ 顶层名字，不递归、不读文件内容，upstream/ 全程只读，本守卫不删除任何文件。
// 用法：node scripts/assert-clean-upstream.cjs [--allow-missing] [--root <dir>]
// 发现残留即打印并退出 2；干净退出 0。--allow-missing：upstream/ 不存在时也退出 0。
const { existsSync, readdirSync, statSync } = require('node:fs');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..');
const UPSTREAM_DIRECTORY = 'upstream';
const ARCHIVE_DIRECTORY_MARK = 'download-';
const STRAY_FILES = ['commit-response.json'];

/** 扫描 upstream/ 顶层，返回坏检出残留清单；干净返回空数组。 */
function findDirtyUpstream(root = repoRoot) {
  const upstreamPath = path.join(root, UPSTREAM_DIRECTORY);
  if (!existsSync(upstreamPath)) return [];
  const problems = [];
  for (const name of readdirSync(upstreamPath).sort()) {
    if (!name.includes(ARCHIVE_DIRECTORY_MARK)) continue;
    if (statSync(path.join(upstreamPath, name)).isDirectory())
      problems.push({ path: `${UPSTREAM_DIRECTORY}/${name}`, detail: `目录名含 ${ARCHIVE_DIRECTORY_MARK}，是取得残留而非检出，不得参与构建` });
  }
  for (const name of STRAY_FILES) {
    if (existsSync(path.join(upstreamPath, name)))
      problems.push({ path: `${UPSTREAM_DIRECTORY}/${name}`, detail: '根级残留文件（GitHub commit API 响应），不是检出，不得参与构建' });
  }
  return problems;
}

/** 构建入口调用：发现残留即打印并终止（退出码 2）。
 *  构建只读各包自己的 src，不消费 upstream，故 allowMissing 时 upstream/ 缺失不算坏检出。 */
function assertCleanUpstream({ root = repoRoot, allowMissing = false } = {}) {
  if (!existsSync(path.join(root, UPSTREAM_DIRECTORY))) {
    if (allowMissing) return true;
    console.error(`upstream hygiene: FAIL — ${UPSTREAM_DIRECTORY}/ 不存在，无法确认上游检出；无 upstream 的环境请加 --allow-missing`);
    process.exit(2);
  }
  const problems = findDirtyUpstream(root);
  if (problems.length === 0) return true;
  console.error(`upstream hygiene: FAIL — upstream/ 有 ${problems.length} 项坏检出残留，构建已拒绝：`);
  for (const problem of problems) console.error(`- ${problem.path}：${problem.detail}`);
  console.error('清理残留后重跑；upstream/ 只读，本守卫不删除任何文件。');
  process.exit(2);
}

function parseArguments(argv) {
  const options = { allowMissing: false, root: repoRoot };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--allow-missing') options.allowMissing = true;
    else if (argument === '--root' && argv[index + 1]) {
      options.root = path.resolve(argv[index + 1]);
      index += 1;
    }
  }
  return options;
}

if (require.main === module) {
  const options = parseArguments(process.argv.slice(2));
  assertCleanUpstream(options);
  console.log(`upstream hygiene: clean（${UPSTREAM_DIRECTORY}/ 无 download-* 目录与 commit-response.json）`);
}

module.exports = { findDirtyUpstream, assertCleanUpstream };
