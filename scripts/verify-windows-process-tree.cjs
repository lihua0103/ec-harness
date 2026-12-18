'use strict';
// From the repository root on Windows: node scripts/verify-windows-process-tree.cjs
// stdout is a single JSON record. 0 = exactly three passes, 1 = failed or
// incomplete evidence, 2 = unavailable OS or Node. No QA signature or PG access.
const { run } = require('node:test');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { release } = require('node:os');
const { join } = require('node:path');
const { supportedNode } = require('./verify-all.cjs');

const expected = [
  'orphan containment terminates a real descendant chain while the root is still alive (Windows)',
  'killing only the root leaves deeper descendants alive — why containment must precede the root kill (Windows)',
  'budget abort tree-kills the whole descendant chain and settles on the direct child close, not a lost grandchild (Windows)',
];
const files = ['verify-all.test.cjs', 'verify-all.cjs', 'lib/owned-linux-process-group.cjs', 'verify-windows-process-tree.cjs'];
const sha = input => createHash('sha256').update(input).digest('hex');
const fingerprint = () => Object.fromEntries(files.map(file => [file, sha(readFileSync(join(__dirname, file)))]));

function allPassed(results) {
  return results.length === expected.length
    && new Set(results.map(r => r.name)).size === expected.length
    && results.every(r => expected.includes(r.name) && r.status === 'PASS');
}

async function main() {
  const report = {
    scope: 'windows-process-tree', startedAt: new Date().toISOString(),
    platform: process.platform, arch: process.arch, osRelease: release(), node: process.version,
    required: expected, sha256: fingerprint(), results: [], status: 'BLOCKED',
  };
  if (process.platform !== 'win32' || !supportedNode(process.versions.node)) {
    report.reason = 'Windows and Node >= 24.9 required';
    process.exitCode = 2;
  } else {
    const stream = run({
      files: [join(__dirname, files[0])], concurrency: 1, isolation: 'process',
      testNamePatterns: [/\(Windows\)$/],
    });
    for await (const { type, data } of stream) {
      if (type !== 'test:pass' && type !== 'test:fail') continue;
      const status = type === 'test:fail' ? 'FAIL'
        : data.skip !== undefined || data.todo !== undefined ? 'SKIP' : 'PASS';
      report.results.push({ name: data.name, status, durationMs: data.details?.duration_ms });
    }
    const consistent = JSON.stringify(fingerprint()) === JSON.stringify(report.sha256);
    const passed = consistent && allPassed(report.results);
    report.status = passed ? 'PASS' : 'FAIL';
    if (!consistent) report.reason = 'Source changed during execution';
    process.exitCode = passed ? 0 : 1;
  }
  report.finishedAt = new Date().toISOString();
  console.log(JSON.stringify({ report, reportSha256: sha(JSON.stringify(report)) }));
}

if (require.main === module) {
  main().catch(() => {
    console.error('Windows process-tree verification did not complete.');
    process.exitCode = 1;
  });
}

module.exports = { allPassed, expected: Object.freeze(expected) };
