#!/usr/bin/env node
// H04-02（P 泳道）· 原子提交组归集与干净安装前置证据。
//
// 用途：把当前工作树按「身份/运行、知识迁移、验证、发布、插件/工作台、测试与配置」分成
// 可独立回滚的原子组，逐组给出文件清单、归属包、摘要与组内依赖；不执行任何 git 写操作
// （不 add/commit/push/reset），只读 `git status --porcelain=v1` 与文件内容。
//
// 模式：
//   node scripts/atomic-commit-groups.cjs            # 生成分组报告（JSON 到 stdout，摘要到 stderr）
//   node scripts/atomic-commit-groups.cjs --out <f>  # 同时写入文件
//   node scripts/atomic-commit-groups.cjs --verify   # 复算摘要并与上次报告比对（不放行不一致）
//   node scripts/atomic-commit-groups.cjs --range <base>..<head> [--out <f>] [--verify]
//                                                  # REG-11：按**已提交历史**归集（git diff --name-status），
//                                                  # 摘要用 git blob OID；冻结提交之后分组机制仍可复算
//
// 数据边界：只读源码/配置文件；不读 .runtime 真实项目目录、真实知识库、凭据或临床正文。

const { createHash } = require('node:crypto');
const { readFileSync, writeFileSync, existsSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

/** 原子组定义：按路径前缀归集。顺序即建议提交顺序（依赖前者）。 */
const GROUPS = [
  {
    id: 'G1-identity-runtime',
    title: '身份/运行：主体、绑定、退出屏障、Worker 隔离',
    prefixes: [
      'packages/platform-control/src/policy.ts',
      'packages/platform-control/src/dev-accounts.ts',
      'packages/platform-control/src/knowledge-binding.ts',
      'packages/platform-control/src/child-worker.ts',
      'packages/platform-control/src/worker.ts',
      'packages/platform-control/src/config.ts',
      'packages/platform-control/src/cordis.ts',
      'packages/platform-control/src/api-cli.ts',
      'packages/platform-control/src/http.ts',
      'packages/platform-control/src/models.ts',
      'packages/platform-control/src/model-route',
      'packages/platform-knowledge/src/identity-scope.ts',
      'packages/platform-knowledge/src/run-binding-file.ts',
      'packages/platform-knowledge/src/cordis.ts',
      'packages/platform-knowledge/package.json',
      'packages/platform-workbench/package.json',
      // D-002：长路径控制记录改用 Win32 句柄，属 worker 隔离/运行时面。
      'packages/platform-control/native/',
    ],
    tests: [
      'packages/platform-control/tests/run-binding-cross-run.test.ts',
      'packages/platform-control/tests/worker-isolation.test.ts',
      'packages/platform-control/tests/worker-close-proof.test.ts',
    ],
  },
  {
    id: 'G2-knowledge-migration',
    title: '知识迁移：schema、审计链、模板资产、outbox',
    prefixes: [
      'packages/platform-knowledge/src/store.ts',
      'packages/platform-knowledge/src/snapshot-readonly.ts',
      'packages/platform-knowledge/src/audit',
      // REG-07：审计链库外锚点写入面。
      'packages/platform-knowledge/src/audit-anchor-file.ts',
    ],
    tests: [
      'packages/platform-knowledge/tests/audit-chain.test.mjs',
      'packages/platform-knowledge/tests/audit-chain-hardening.test.mjs',
      'packages/platform-knowledge/tests/audit-anchor-external.test.mjs',
      'packages/platform-knowledge/tests/scope-and-pointer.test.mjs',
      'packages/platform-control/tests/outbox-claim-fence.test.ts',
    ],
  },
  {
    id: 'G3-validation',
    title: '验证：可执行断言、独立 Validator、回执 CAS',
    prefixes: [
      'packages/platform-knowledge/src/validation.ts',
      'packages/platform-knowledge/src/validation-protocol.ts',
      'packages/platform-knowledge/src/acceptance.ts',
      'packages/platform-knowledge/src/schema.ts',
      'packages/platform-knowledge/src/feedback-ledger.ts',
      // H03-04 审核面（候选清单 + 操作者验收）及其访问面扩展。
      'packages/platform-knowledge/src/review.ts',
      'packages/platform-knowledge/src/access.ts',
      // 学习个案投递面（T04）。
      'packages/platform-knowledge/src/learning.ts',
      'scripts/knowledge-accept.mjs',
    ],
    tests: [
      'packages/platform-knowledge/tests/activation-bypass.test.mjs',
      'packages/platform-knowledge/tests/executable-claims.test.mjs',
      'packages/platform-knowledge/tests/validation-receipt-identity.test.mjs',
      // H03-04 审核面回归（清单/证据闸/CAS/租户掩蔽 + 控制面路由）。
      'packages/platform-knowledge/tests/review-candidates.test.mjs',
      'packages/platform-control/tests/knowledge-review-http.test.ts',
    ],
  },
  {
    id: 'G4-release',
    title: '发布：策略、阶段推进、缩减与撤回',
    prefixes: [
      'packages/platform-knowledge/src/release.ts',
      'packages/platform-knowledge/src/service.ts',
      'packages/platform-knowledge/src/http.ts',
      'packages/platform-knowledge/src/index.ts',
      'packages/platform-control/src/service.ts',
      'packages/platform-control/src/store.ts',
      'packages/platform-control/src/training.ts',
      'packages/platform-control/src/validation.ts',
      'packages/platform-control/src/knowledge-case-payload.ts',
      'packages/platform-control/src/delivery.ts',
      'packages/platform-control/src/works.ts',
      'packages/platform-control/src/execution-domain.ts',
      'packages/platform-control/src/controlled-files.ts',
      'packages/platform-control/src/runtime-adapter.ts',
      'packages/platform-control/src/runtime-adapter-secondary.ts',
      'packages/platform-control/src/index.ts',
      'packages/platform-control/src/backup.ts',
      'packages/platform-control/src/backup-cli.ts',
      // schema/migrate/writer-lease/doctor 与 store.ts 互相引用，必须同提交。
      'packages/platform-control/src/schema-ladder.ts',
      'packages/platform-control/src/schema-tables.ts',
      'packages/platform-control/src/schema-legacy-columns.ts',
      'packages/platform-control/src/schema-snapshot.ts',
      'packages/platform-control/src/migrate-cli.ts',
      'packages/platform-control/src/writer-lease.ts',
      'packages/platform-control/src/writer-lease-schema.ts',
      'packages/platform-control/src/doctor.ts',
    ],
    tests: [
      'packages/platform-knowledge/tests/release-policy.test.mjs',
      'packages/platform-knowledge/tests/releases.test.mjs',
      'packages/platform-control/tests/project-ledger.test.ts',
      'packages/platform-control/tests/training.test.ts',
      'packages/platform-control/tests/schema-ladder.test.ts',
      'packages/platform-control/tests/writer-lease.test.ts',
      'packages/platform-control/tests/migrate-cli.test.ts',
      'packages/platform-control/tests/writer-lease-worker.ts',
    ],
  },
  {
    id: 'G5-plugins-workbench',
    title: '插件/工作台：受管消费、审核面、员工入口',
    prefixes: [
      'plugins/dm-dvp/src',
      'plugins/dm-listing/src',
      'plugins/dm-participants/src',
      'plugins/dm-viz/src',
      'plugins/dm-viz/package.json',
      'plugins/dm-viz/pnpm-lock.yaml',
      'packages/platform-viz/src',
      'packages/platform-viz/package.json',
      'packages/platform-viz/tests/',
      'packages/platform-viz/README.md',
      'packages/platform-viz/assets/',
      'packages/platform-workbench/src',
    ],
    tests: [
      'plugins/dm-listing/tests/knowledge-loop.test.ts',
      'plugins/dm-participants/tests/knowledge.test.ts',
      'packages/platform-workbench/tests/knowledge-review.test.ts',
    ],
  },
  {
    id: 'G6-tests-config',
    title: '测试与配置：夹具、套件、构建脚本',
    prefixes: [
      'packages/platform-knowledge/tests/',
      'packages/platform-control/tests/',
      'packages/platform-workbench/tests/',
      'fixtures/',
      'plugins/',
      'scripts/',
      'package.json',
      'pnpm-lock.yaml',
      // 各包独立锁文件（依赖配置，随包一起提交）。
      'packages/platform-control/pnpm-lock.yaml',
      'packages/platform-identity/pnpm-lock.yaml',
      'packages/platform-runtime/pnpm-lock.yaml',
      'packages/platform-viz/pnpm-lock.yaml',
      'packages/platform-knowledge/build.mjs',
      'packages/platform-control/build.mjs',
      'packages/platform-workbench/build.mjs',
      // 各包 package.json / 工作台锁文件（依赖配置，随包一起提交）。
      'apps/enterprise-workbench/package.json',
      'packages/platform-identity/package.json',
      'packages/platform-runtime/package.json',
      'packages/platform-workbook/package.json',
      'packages/platform-control/package.json',
      'packages/platform-workbench/pnpm-lock.yaml',
      '.gitignore',
      '.claude/',
    ],
    tests: [],
  },
  {
    id: 'G7-build-outputs',
    title: '构建产物：lib/*.js 与 sourcemap（由各自 build 重新生成，不手工编辑）',
    prefixes: ['packages/platform-knowledge/lib/', 'packages/platform-control/lib/', 'packages/platform-workbench/lib/', 'packages/platform-viz/lib/'],
    tests: [],
  },
  {
    id: 'G8-docs-evidence',
    title: '文档与证据：计划、ADR、缺陷报告、验收证据（不参与运行时）',
    prefixes: [
      'docs/',
      'evidence/',
      'packages/platform-knowledge/README.md',
      'packages/platform-control/README.md',
      'packages/platform-workbench/README.md',
    ],
    tests: [],
  },
];

const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
/** 目录条目（git 报告未跟踪目录）：递归按 [[相对路径, sha256]] 求摘要，与文件条目同构。 */
function digestPath(absPath) {
  const stat = require('node:fs').statSync(absPath);
  if (!stat.isDirectory()) return sha256(absPath);
  const { readdirSync } = require('node:fs');
  const files = [];
  const walk = (dir, base) => {
    for (const name of readdirSync(dir).sort()) {
      const abs = path.join(dir, name);
      const rel = base ? `${base}/${name}` : name;
      const s = require('node:fs').statSync(abs);
      if (s.isDirectory()) walk(abs, rel);
      else files.push([rel, sha256(abs)]);
    }
  };
  walk(absPath, '');
  files.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return createHash('sha256').update(JSON.stringify(files)).digest('hex');
}
const posix = (value) => value.split(path.sep).join('/');

function gitStatus() {
  const result = spawnSync('git', ['status', '--porcelain=v1', '-z'], { cwd: ROOT, encoding: 'utf8' });
  if (result.status !== 0) return [];
  // -z：条目以 NUL 分隔，无引号转义；重命名/复制条目紧随旧路径，跳过。
  const parts = result.stdout.split('\0').filter(Boolean);
  const entries = [];
  for (let i = 0; i < parts.length; i += 1) {
    const raw = parts[i];
    if (raw.length < 4) continue;
    const status = raw.slice(0, 2).trim();
    const file = raw.slice(3);
    if (status.startsWith('R') || status.startsWith('C')) i += 1;
    entries.push({ status, file: posix(file) });
  }
  return entries;
}

function headRevision() {
  const result = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : 'UNKNOWN';
}

/** 已提交范围（<base>..<head>）的变更条目：路径 + git blob OID（内容寻址，由 git 保证）。 */
function gitRange(range) {
  const match = /^(\S+)\.\.(\S+)$/.exec(range ?? '');
  if (!match) return { error: `RANGE_INVALID: ${range}` };
  const diff = spawnSync('git', ['diff', '--name-status', '--no-renames', '-z', match[1], match[2]], { cwd: ROOT, encoding: 'utf8' });
  if (diff.status !== 0) return { error: `RANGE_INVALID: ${range}（${(diff.stderr ?? '').trim()}）` };
  const parts = diff.stdout.split('\0').filter(Boolean);
  const entries = [];
  for (let i = 0; i < parts.length; i += 2) {
    const status = parts[i];
    const file = posix(parts[i + 1] ?? '');
    if (!file) continue;
    entries.push({ status, file });
  }
  const tree = spawnSync('git', ['ls-tree', '-r', '-z', match[2]], { cwd: ROOT, encoding: 'utf8' });
  const blobs = new Map();
  for (const item of tree.stdout.split('\0').filter(Boolean)) {
    const [meta, file] = item.split('\t', 2);
    const [, type, oid] = meta.split(/\s+/);
    if (type === 'blob') blobs.set(posix(file), oid);
  }
  for (const entry of entries) entry.gitBlob = blobs.get(entry.file) ?? null;
  return { base: match[1], head: match[2], entries };
}

function groupOf(file) {
  // 精确文件优先；否则按目录前缀（'x/y' 同时匹配 'x/y/<...>'）。最长前缀胜。
  let best;
  let bestLen = -1;
  for (const group of GROUPS) {
    for (const prefix of group.prefixes) {
      const matches = prefix.endsWith('/')
        ? file.startsWith(prefix)
        : file === prefix || file.startsWith(`${prefix}/`);
      if (matches && prefix.length > bestLen) {
        best = group;
        bestLen = prefix.length;
      }
    }
  }
  return best;
}

/** 分组报告。工作树模式：条目来自 git status，摘要 = 文件内容 sha256；范围模式：条目来自
 *  git diff --name-status，摘要 = git blob OID。两种模式都不执行任何 git 写操作。 */
function buildReport({ range } = {}) {
  // 本工具自身、报告自身与证据目录始终排除：它们随每次运行变化，不代表交付内容。
  const excludeSelf = (list) => list.filter((entry) => entry.file !== 'evidence/h04/atomic-commit-groups.json'
    && entry.file !== 'evidence/h04'
    && (range !== undefined || entry.file !== 'scripts/atomic-commit-groups.cjs'));
  let entries;
  let source;
  if (range !== undefined) {
    const committed = gitRange(range);
    if (committed.error) return { error: committed.error };
    entries = excludeSelf(committed.entries);
    source = { kind: 'range', base: committed.base, head: committed.head };
  } else {
    entries = excludeSelf(gitStatus());
    source = { kind: 'working-tree' };
  }
  const groups = GROUPS.map((group) => ({ id: group.id, title: group.title, files: [], tests: group.tests, unowned: [] }));
  const byId = new Map(groups.map((group) => [group.id, group]));
  const unassigned = [];

  for (const entry of entries) {
    const group = groupOf(entry.file);
    const target = group ? byId.get(group.id) : undefined;
    const record = {
      path: entry.file,
      status: entry.status,
      sha256: range !== undefined
        ? entry.gitBlob
        : (existsSync(path.join(ROOT, entry.file)) ? digestPath(path.join(ROOT, entry.file)) : null),
    };
    if (target) target.files.push(record);
    else unassigned.push(record);
  }

  return {
    schema: 'dsh.atomic-commit-groups/2',
    head: range !== undefined ? source.head : headRevision(),
    source,
    generatedAt: new Date().toISOString(),
    totalChanged: entries.length,
    groups: groups.map((group) => ({
      ...group,
      fileCount: group.files.length,
      groupDigest: createHash('sha256').update(JSON.stringify(group.files.map((file) => [file.path, file.sha256]))).digest('hex'),
    })),
    unassigned,
  };
}

function compareReports(report, previous) {
  const mismatch = [];
  for (const group of report.groups) {
    // 工作树模式下证据目录随报告自身变化，不参与复算；范围模式下条目来自提交历史，全部参与。
    if (report.source.kind === 'working-tree' && group.id === 'G8-docs-evidence') continue;
    const before = previous.groups?.find((item) => item.id === group.id);
    if (!before || before.groupDigest !== group.groupDigest || before.fileCount !== group.fileCount) {
      mismatch.push(group.id);
    }
  }
  const countable = report.groups
    .filter((group) => !(report.source.kind === 'working-tree' && group.id === 'G8-docs-evidence'))
    .reduce((sum, group) => sum + group.fileCount, 0);
  const countableBefore = (previous.groups ?? [])
    .filter((group) => !(report.source.kind === 'working-tree' && group.id === 'G8-docs-evidence'))
    .reduce((sum, group) => sum + (group.fileCount ?? 0), 0);
  if (countableBefore !== countable) mismatch.push('TOTAL_CHANGED');
  return mismatch;
}

function main() {
  const args = process.argv.slice(2);
  const outIndex = args.indexOf('--out');
  const outPath = outIndex >= 0 ? path.resolve(ROOT, args[outIndex + 1]) : undefined;
  const verify = args.includes('--verify');
  const rangeIndex = args.indexOf('--range');
  const range = rangeIndex >= 0 ? args[rangeIndex + 1] : undefined;

  const report = buildReport({ ...(range !== undefined ? { range } : {}) });
  if (report.error) {
    console.error(report.error);
    process.exit(2);
  }

  if (verify) {
    const previous = outPath && existsSync(outPath) ? JSON.parse(readFileSync(outPath, 'utf8')) : undefined;
    if (!previous) {
      console.error('ATOMIC_GROUPS_NO_BASELINE');
      process.exit(2);
    }
    if (previous.source?.kind !== report.source.kind || (report.source.kind === 'range'
      && (previous.source?.base !== report.source.base || previous.source?.head !== report.source.head))) {
      console.error(`ATOMIC_GROUPS_MISMATCH: source（基线 ${JSON.stringify(previous.source)} ≠ 当前 ${JSON.stringify(report.source)}）`);
      process.exit(1);
    }
    const mismatch = compareReports(report, previous);
    if (mismatch.length) {
      console.error(`ATOMIC_GROUPS_MISMATCH: ${mismatch.join(',')}`);
      process.exit(1);
    }
    console.log(report.source.kind === 'range' ? 'ATOMIC_GROUPS_VERIFIED (range)' : 'ATOMIC_GROUPS_VERIFIED');
    return;
  }

  const text = JSON.stringify(report, null, 2);
  if (outPath) writeFileSync(outPath, text + '\n');
  console.log(text);
  console.error(
    [
      `HEAD ${report.head}`,
      `changed ${report.totalChanged} (assigned ${report.totalChanged - report.unassigned.length}, unassigned ${report.unassigned.length})`,
      ...report.groups.map((group) => `${group.id}: ${group.fileCount} files ${group.groupDigest.slice(0, 12)}`),
    ].join('\n'),
  );
  if (report.unassigned.length) {
    console.error('UNASSIGNED:');
    for (const file of report.unassigned) console.error(`  ${file.status} ${file.path}`);
  }
}

if (require.main === module) main();

module.exports = { GROUPS, groupOf, gitStatus, gitRange, buildReport, compareReports };
