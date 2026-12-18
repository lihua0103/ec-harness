'use strict';
// D32 和 H04-03 共用同一份清单。缺项必须报错，不能按本机存在的目录缩小分母。
const { createHash } = require('node:crypto');
const { existsSync, lstatSync, readFileSync, readdirSync } = require('node:fs');
const path = require('node:path');

const SCHEMA = 'dsh.rc-freeze-manifest/3';
const REVERIFY_SCHEMA = 'dsh.h04-03.rc-reverify/3';
const COUNT_PACKAGES = ['platform-control', 'platform-identity', 'platform-knowledge', 'platform-workbench'];
const DIGEST_PACKAGES = [
  ...COUNT_PACKAGES.map((name) => 'packages/' + name),
  'packages/platform-runtime', 'packages/platform-viz', 'packages/platform-workbook', 'packages/plugin-client-common',
  'plugins/dm-dvp', 'plugins/dm-listing', 'plugins/dm-participants', 'plugins/dm-viz', 'plugins/edc-build',
];
const FIXTURES = ['s1-pilot', 's1-qc', 's1-rehearsal', 's1-listing-rerun'];
const PIN_FILE = 'evidence/wp-01/upstream-pin.json';
const UPSTREAM_ENGINE = 'upstream/deepseek-harness-git';

const REQUIRED_FILES = [
  PIN_FILE, 'knowledge-assembly.json', 'knowledge-catalogue.json',
  ...[
    'freeze-rc-manifest.cjs', 'lib/rc-inputs.cjs', 'rc-inputs.test.cjs', 'rc-reverify.mjs', 'verify-all.cjs',
    'accept-enterprise-harness.mjs', 'atomic-commit-groups.cjs', 'freeze-input-report.mjs',
    'check-development-standard.mjs', 'verify-applications.mjs', 'boundary-baseline.json',
    'workbench-deployment.cjs', 'native-workbench-deploy.cjs', 'dsh-web-launcher.cjs',
    'start-all-services.ps1', 'start-control.ps1', 'start-dsh-web.cjs', 'supervise-services.ps1',
    'pg-dump-backup.mjs', 'pg-adapter/rls-probe.mjs', 'lib/isolated-pg.cjs', 'verify-knowledge-coverage.mjs',
    'upgrade-gate.mjs', 'clinical-qc-readiness.mjs', 'release-staging-drill.mjs',
    // 入口逐文件要求存在。目录摘要另覆盖适配器、子进程及其参考数据。
    'linux-pg-drill.mjs', 'linux-pg-drill.test.mjs', 'lib/linux-drill-pg.mjs',
    'lib/linux-drill-close.mjs', 'lib/linux-scenario-suite.mjs',
    'lib/linux-drill-selfcheck.mjs', 'verify-knowledge-golden.mjs', 'verify-listing-linux.mjs',
    'lib/clinical-drill-pg.mjs', 'lib/clinical-qc-linux.mjs', 'clinical-qc-linux.test.mjs',
    'clinical-drill-pg.test.mjs', 'verify-windows-process-tree.cjs', 'verify-process-tree.test.cjs',
    'verify-all.test.cjs', 'lib/owned-linux-process-group.cjs', 'pg-owned-command.test.cjs',
    'storage-contract/adapters/knowledge-pg.ts', 'storage-contract/adapters/knowledge-pg/support.ts',
    'storage-contract/run.mjs', 'storage-contract/contracts/control.mjs', 'storage-contract/contracts/knowledge.mjs',
    'storage-contract/lib/engineering.mjs', 'storage-contract/lib/run-adapter.mjs',
    'storage-contract/adapters/control-pg/pg-fixture.ts', 'storage-contract/engineering.test.mjs',
    'storage-contract/reference/control-pg.json', 'storage-contract/reference/knowledge-pg.json',
    'sdk-acceptance/run-all.mjs', 'sdk-minimal-e2e.mjs', 'sdk-minimal-e2e.overlay.yml',
  ].map((file) => 'scripts/' + file),
  ...['preflight.ps1', 'verify-isolation.ps1', 'profile.example.json'].map((file) => 'deployment/local/' + file),
  ...['package.json', 'pnpm-lock.yaml', 'index.html', 'styles.css', 'verify.mjs'].map((file) => 'apps/enterprise-workbench/' + file),
  'packages/platform-control/CLINICAL-INTENT.md', 'packages/platform-control/src/scenarios/clinical-intent.ts',
  'packages/platform-control/tests/clinical-intent.test.ts',
  'packages/platform-control/native/PlatformJobSupervisor.cs', 'packages/platform-control/scripts/worker-runner.mjs',
  'packages/platform-knowledge/src/authority-cli.ts', 'packages/platform-workbench/employee-web.patch.yml',
  'packages/platform-workbench/operations-web.patch.yml', 'packages/platform-viz/assets/echarts-5.5.1.min.js',
  ...['control-schema', 'identity', 'rls-policies', 'schema-ladder', 'approval-history'].map((name) => 'packages/platform-control/pg/' + name + '.sql'),
  ...['knowledge-schema', 'identity', 'rls-policies', 'schema-ladder', 'asset-bytes', 'search-indexes', 'bind-instance-org']
    .map((name) => 'packages/platform-knowledge/pg/' + name + '.sql'),
  'docs/DEV-D01-BASELINE-FREEZE.md', 'docs/DEV-D30-PRE-RC.md', 'docs/DEV-S1-DECISIONS.md',
  'docs/DSH-CLINICAL-PLATFORM-DELIVERY-BACKLOG.md', 'docs/DEV-D31-LISTING-BATCH-RERUN.md',
  ...FIXTURES.map((fixture) => 'fixtures/' + fixture + '/verify.mjs'),
];
const REQUIRED_DIRECTORIES = [
  'scripts/lib', 'scripts/storage-contract', 'scripts/pg-adapter', 'scripts/pg-schema', 'apps/enterprise-workbench/src', 'apps/enterprise-workbench/tests',
  'packages/platform-control/pg', 'packages/platform-knowledge/pg', 'packages/platform-viz/assets',
  'evidence/s5', ...FIXTURES.map((fixture) => 'fixtures/' + fixture),
];

function requireInput(root, relative, directory = false) {
  const full = path.join(root, relative);
  const info = lstatSync(full, { throwIfNoEntry: false });
  const valid = directory ? info?.isDirectory() && readdirSync(full).length > 0 : info?.isFile() && info.size > 0;
  if (!valid) throw new Error('RC_INPUT_MISSING_OR_INVALID: ' + relative);
}

// 仅校验仓库当前 pnpm 9.0 锁的根 importer 格式。完整解析和可安装性仍由 pnpm install --frozen-lockfile 验证。
function lockFacts(root) {
  const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
  const locks = DIGEST_PACKAGES.map((dir) => {
    const manifest = JSON.parse(readFileSync(path.join(root, dir, 'package.json'), 'utf8'));
    const specs = { ...manifest.dependencies, ...manifest.devDependencies, ...manifest.optionalDependencies };
    const expected = Object.keys({ ...specs, ...manifest.peerDependencies });
    const lock = path.join(root, dir, 'pnpm-lock.yaml');
    const base = { package: dir, declaredDependencies: expected.length };
    if (!existsSync(lock)) return { ...base, present: false, missingFromLock: [], matchesPackageJson: false, bytes: 0, sha256: null };
    const bytes = readFileSync(lock);
    const text = bytes.toString('utf8').replaceAll('\r\n', '\n');
    const lockfileVersion = /^lockfileVersion: ['"]?([\d.]+)['"]?$/m.exec(text)?.[1] ?? null;
    const importer = /^importers:\n+  \.:\n((?: {4}[^\n]*\n|\n)*)/m.exec(text + '\n')?.[1] ?? '';
    const found = new Map();
    for (const match of importer.matchAll(/^ {6}['"]?([^'"\s:]+)['"]?:\n {8}specifier: (.+)\n {8}version: (.+)$/gm)) {
      const [, name, specifier, version] = match;
      if (found.has(name)) throw new Error('RC_DUPLICATE_IMPORTER_DEPENDENCY: ' + dir + '/' + name);
      found.set(name, { specifier, version });
    }
    const missingFromLock = expected.filter((name) => {
      const entry = found.get(name);
      const spec = specs[name] ?? manifest.peerDependencies[name];
      return !entry || spec !== entry.specifier || (spec.startsWith('link:') && spec !== entry.version);
    });
    const matchesPackageJson = lockfileVersion === '9.0' && Boolean(importer)
      && missingFromLock.length === 0 && found.size === expected.length;
    return { ...base, present: true, lockfileVersion, missingFromLock, matchesPackageJson, bytes: bytes.length, sha256: hash(bytes) };
  });
  const rootFile = path.join(root, 'pnpm-lock.yaml');
  const rootLock = existsSync(rootFile) ? { present: true, sha256: hash(readFileSync(rootFile)) } : { present: false };
  return { rootLock, locks, allPresent: locks.every((item) => item.present), allMatch: locks.every((item) => item.matchesPackageJson) };
}

function deliveryPaths(root, { built = true } = {}) {
  const files = new Set(REQUIRED_FILES);
  const directories = new Set(REQUIRED_DIRECTORIES);
  for (const parent of ['packages', 'plugins']) {
    for (const entry of readdirSync(path.join(root, parent), { withFileTypes: true })) {
      if (entry.isDirectory() && !DIGEST_PACKAGES.includes(parent + '/' + entry.name)) {
        throw new Error('RC_UNREGISTERED_PACKAGE: ' + parent + '/' + entry.name);
      }
    }
  }
  for (const dir of DIGEST_PACKAGES) {
    for (const file of ['package.json', 'pnpm-lock.yaml', 'build.mjs', 'tsconfig.json', 'README.md']) files.add(dir + '/' + file);
    for (const area of ['src', 'tests']) directories.add(dir + '/' + area);
    if (built) {
      directories.add(dir + '/lib');
      files.add(dir + '/lib/index.js');
    }
    if (dir.startsWith('plugins/')) files.add(dir + '/application.json');
    if (dir.startsWith('plugins/') || ['packages/platform-control', 'packages/platform-knowledge', 'packages/platform-workbench'].includes(dir)) {
      files.add(dir + '/cordis.patch.yml');
      files.add(dir + '/knowledge/manifest.json');
      directories.add(dir + '/knowledge');
    }
    for (const area of ['scripts', 'licenses']) {
      if (existsSync(path.join(root, dir, area))) directories.add(dir + '/' + area);
    }
    for (const file of ['tsconfig.build.json', 'DEVELOPMENT.md', 'PROJECTION.md', 'LICENSE']) {
      if (existsSync(path.join(root, dir, file))) files.add(dir + '/' + file);
    }
  }
  if (built) files.add('packages/platform-knowledge/lib/authority-cli.js');
  for (const file of files) requireInput(root, file);
  for (const directory of directories) requireInput(root, directory, true);
  const bad = lockFacts(root).locks.filter((lock) => !lock.matchesPackageJson);
  if (bad.length) throw new Error('RC_LOCK_MISMATCH: ' + bad.map((lock) => lock.package).join(', '));
  return { files: [...files], directories: [...directories] };
}

// git checkout、pin、实际 link 包与发布 peer 是四个独立事实，不能用其中一个替代其它项。
function assertPinnedUpstream(root, upstream) {
  const pin = JSON.parse(readFileSync(path.join(root, PIN_FILE), 'utf8'));
  if (!upstream.available || !upstream.clean || pin.repoPath !== UPSTREAM_ENGINE || upstream.checkout !== pin.repoPath
      || !/^[0-9a-f]{40}$/.test(pin.commit) || upstream.commit !== pin.commit || !pin.version || upstream.version !== pin.version) {
    throw new Error('RC_UPSTREAM_PIN_MISMATCH');
  }
  const checkout = path.join(root, UPSTREAM_ENGINE);
  for (const dir of DIGEST_PACKAGES) {
    const pkg = JSON.parse(readFileSync(path.join(root, dir, 'package.json'), 'utf8'));
    if (dir.startsWith('plugins/') && pkg.engines?.dsh !== pin.version) throw new Error('RC_DSH_ENGINE_MISMATCH: ' + dir);
    for (const [name, peer] of Object.entries(pkg.peerDependencies ?? {})) {
      if (!name.startsWith('@deepseek-ai/')) continue;
      const link = pkg.devDependencies?.[name] ?? '';
      const target = path.resolve(root, dir, link.slice(5));
      if (!link.startsWith('link:') || !target.startsWith(checkout + path.sep)) throw new Error('RC_PEER_LINK_INVALID: ' + name);
      const actual = JSON.parse(readFileSync(path.join(target, 'package.json'), 'utf8'));
      if (actual.name !== name || actual.version !== peer) throw new Error('RC_PEER_MISMATCH: ' + dir + '/' + name);
    }
  }
}

function freezeCountsGreen(manifest, expectedTotal) {
  const suite = (counts) => counts?.exit === 0 && counts.fail === 0 && counts.pass > 0 && counts.cancelled === 0
    && counts.todo === 0 && counts.tests === counts.pass + counts.skipped;
  const all = manifest.verifyAll;
  return all?.exit === 0 && all.passed === all.total && all.total > 0 && all.total === expectedTotal
    && FIXTURES.every((key) => {
      const item = manifest.fixtures?.[key];
      return item?.exit === 0 && item.result === 'PASS' && item.checks > 0 && item.passed === item.checks;
    })
    && COUNT_PACKAGES.every((pkg) => suite(manifest.packages?.[pkg]?.counts)) && suite(manifest.rollback);
}

module.exports = {
  SCHEMA, REVERIFY_SCHEMA, COUNT_PACKAGES, DIGEST_PACKAGES, FIXTURES, UPSTREAM_ENGINE,
  lockFacts, deliveryPaths, assertPinnedUpstream, freezeCountsGreen,
};
