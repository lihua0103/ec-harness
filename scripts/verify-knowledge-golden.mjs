// KA15 package-level synthetic retrieval checks. This is not the clinical plugin gold-standard dataset.
// The default entry continues to require the official isolated PG runner.
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';

const here = dirname(fileURLToPath(import.meta.url));
const cwd = join(here, '..', 'packages', 'platform-knowledge');
const target = 'tests/golden.test.mjs';
const command = ['scripts/run-tests.mjs', target];

async function linuxGolden() {
  try {
    const { requireLinuxDrillPg } = await import('./lib/linux-drill-pg.mjs');
    const { validGoldenOutput } = await import('./lib/clinical-qc-linux.mjs');
    if (!['qc', 'golden'].includes(requireLinuxDrillPg().operation)) throw new Error();
    // Get package-owned loader arguments and check the requested file and loader identities.
    const print = spawnSync(process.execPath, [...command, '--print-args'], { cwd, encoding: 'utf8', timeout: 30_000 });
    if (print.status !== 0 || print.error) throw new Error();
    const plan = JSON.parse(print.stdout);
    const tsx = createRequire(join(cwd, 'package.json')).resolve('tsx');
    const [imp, loader, hook, src, test, concurrency, file] = plan.args;
    if (plan.command !== process.execPath || plan.args.length !== 7 ||
        imp !== '--import' || loader !== pathToFileURL(tsx).href ||
        hook !== '--loader' || src !== pathToFileURL(join(cwd, 'tests/src-loader.mjs')).href ||
        test !== '--test' || !/^--test-concurrency=[1-6]$/.test(concurrency) || file !== target) throw new Error();
    if (!['qc', 'golden'].includes(requireLinuxDrillPg().operation)) throw new Error();
    const result = spawnSync(process.execPath,
      [imp, loader, hook, src, test, concurrency, '--test-reporter=tap', file],
      { cwd, encoding: 'utf8', timeout: 180_000, maxBuffer: 2 * 1024 * 1024 });
    // Forward test counts, never enclosing SQL messages, locations or credentials.
    const summary = result.stdout?.split(/\r?\n/).filter(line =>
      /^# (tests|suites|pass|fail|cancelled|skipped|todo) \d+$/.test(line)) ?? [];
    console.log('LINUX_ENGINEERING_ONLY KA15 synthetic golden. No release authorization.');
    for (const line of summary) console.log(line);
    if (result.status !== 0 || result.error || !validGoldenOutput(summary)) {
      console.error('KA15 Linux engineering replay failed or incomplete.');
      return 1;
    }
    return 0;
  } catch {
    console.error('KA15 Linux drill requires the live isolated engineering launcher and the pinned test plan.');
    return 2;
  }
}

const args = process.argv.slice(2);
if (args.length === 1 && args[0] === '--linux-drill') {
  process.exitCode = await linuxGolden();
} else {
  const result = spawnSync(process.execPath, command, { cwd, stdio: 'inherit', env: process.env });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
