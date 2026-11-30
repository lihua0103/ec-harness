// DP04 regression: the worker profile is generated from the resolved plan closure. Synthetic
// packages only; the script writes into a temporary home and never touches a real deployment.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { GOVERNANCE_PATCH } = require('./setup-worker-profile.cjs');

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const script = join(root, 'scripts', 'setup-worker-profile.cjs');
const digestOf = (character) => character.repeat(64);

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
/** Mirrors release-manifest.directoryDigest: recursive, sorted, POSIX-relative paths. */
const directoryDigest = (directory) => {
  const files = [];
  const walk = (current) => {
    for (const name of readdirSync(current).sort()) {
      const full = join(current, name);
      if (statSync(full).isDirectory()) walk(full);
      else files.push([relative(directory, full).replaceAll('\\', '/'), sha256(readFileSync(full))]);
    }
  };
  walk(directory);
  return sha256(Buffer.from(JSON.stringify(files), 'utf8'));
};

function fixture(t) {
  const rootDir = mkdtempSync(join(tmpdir(), 'worker-profile-'));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const plugin = (name, id, version = '1.0.0') => {
    const directory = join(rootDir, 'plugins', name);
    mkdirSync(join(directory, 'lib'), { recursive: true });
    writeFileSync(join(directory, 'package.json'), JSON.stringify({ name, version }));
    writeFileSync(join(directory, 'cordis.patch.yml'), `- id: ${id}\n  disabled: false\n`);
    writeFileSync(join(directory, 'lib', 'index.js'), `export const ${name.replace(/[^a-z]/g, '')} = '${id}';\n`);
    return directory;
  };
  return { rootDir, plugin, home: (name) => join(rootDir, name) };
}

const capability = (id, pluginId, pluginVersion, artifactDigest) => ({
  capabilityId: id,
  version: pluginVersion,
  pluginId,
  pluginVersion,
  artifactDigest,
  protocolVersion: '1',
  inputSchemaVersion: '1',
  outputSchemaVersion: '1',
  dependencies: [],
});

const run = (args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', windowsHide: true });

test('DP04: the profile is generated from the plan closure, deterministically and without unrelated bundles', (t) => {
  const f = fixture(t);
  const listing = f.plugin('@synthetic/dsh-listing', 'plugin-listing');
  const workbook = f.plugin('@synthetic/dsh-workbook', 'plugin-workbook');
  const plan = {
    appId: 'synthetic-app', appVersion: '1.0.0', runtimeBundleDigest: digestOf('b'),
    planDigest: digestOf('d'),
    requirements: [{ capabilityId: 'listing', version: '1.0.0' }, { capabilityId: 'workbook', version: '1.0.0' }],
    capabilities: [
      capability('listing', 'plugin-listing', '1.0.0', directoryDigest(join(listing, 'lib'))),
      capability('workbook', 'plugin-workbook', '1.0.0', directoryDigest(join(workbook, 'lib'))),
    ],
  };
  const planPath = join(f.rootDir, 'plan.json');
  writeFileSync(planPath, JSON.stringify(plan));

  const homeA = f.home('home-a');
  const first = run(['--home', homeA, '--plan', planPath, '--plugin', listing, '--plugin', workbook]);
  assert.equal(first.status, 0, first.stderr);
  const manifestA = JSON.parse(readFileSync(join(homeA, 'profiles', 'worker', 'package.json'), 'utf8'));
  assert.deepEqual(manifestA.dsh.profile.bundles, [
    '@deepseek-ai/dsh-base', '@deepseek-ai/dsh-sdk-app', '@ec-clinical/platform-knowledge',
    '@synthetic/dsh-listing', '@synthetic/dsh-workbook',
  ]);
  assert.ok(manifestA.dependencies['@synthetic/dsh-listing']);
  assert.ok(manifestA.dependencies['@synthetic/dsh-workbook']);
  const evidence = JSON.parse(readFileSync(join(homeA, 'worker-assembly.json'), 'utf8'));
  assert.equal(evidence.planDigest, plan.planDigest);
  assert.match(first.stdout, new RegExp(`closureDigest=${evidence.closureDigest}`));

  // Argument order is not install order: the same closure produces byte-identical profile facts.
  const homeB = f.home('home-b');
  const second = run(['--home', homeB, '--plan', planPath, '--plugin', workbook, '--plugin', listing]);
  assert.equal(second.status, 0, second.stderr);
  const manifestB = JSON.parse(readFileSync(join(homeB, 'profiles', 'worker', 'package.json'), 'utf8'));
  assert.deepEqual(manifestB, manifestA);
  const evidenceB = JSON.parse(readFileSync(join(homeB, 'worker-assembly.json'), 'utf8'));
  assert.equal(evidenceB.closureDigest, evidence.closureDigest);
});

test('DP04: a missing provider or a byte mismatch writes no profile', (t) => {
  const f = fixture(t);
  const listing = f.plugin('@synthetic/dsh-listing', 'plugin-listing');
  const workbook = f.plugin('@synthetic/dsh-workbook', 'plugin-workbook');
  const plan = {
    appId: 'synthetic-app', appVersion: '1.0.0', runtimeBundleDigest: digestOf('b'),
    planDigest: digestOf('d'),
    capabilities: [
      capability('listing', 'plugin-listing', '1.0.0', directoryDigest(join(listing, 'lib'))),
      capability('workbook', 'plugin-workbook', '1.0.0', directoryDigest(join(workbook, 'lib'))),
    ],
  };
  const planPath = join(f.rootDir, 'plan.json');
  writeFileSync(planPath, JSON.stringify(plan));

  const missingHome = f.home('home-missing');
  const missing = run(['--home', missingHome, '--plan', planPath, '--plugin', listing]);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /ASSEMBLY_PROVIDER_MISSING/);
  assert.equal(existsSync(join(missingHome, 'profiles', 'worker')), false);

  const tampered = JSON.parse(JSON.stringify(plan));
  tampered.capabilities[0].artifactDigest = digestOf('e');
  const tamperedPath = join(f.rootDir, 'tampered.json');
  writeFileSync(tamperedPath, JSON.stringify(tampered));
  const mismatchHome = f.home('home-mismatch');
  const mismatch = run(['--home', mismatchHome, '--plan', tamperedPath, '--plugin', listing, '--plugin', workbook]);
  assert.equal(mismatch.status, 1);
  assert.match(mismatch.stderr, /ASSEMBLY_ARTIFACT_MISMATCH/);
  assert.equal(existsSync(join(mismatchHome, 'profiles', 'worker')), false);
});

test('DP04: the baseline generator still writes the locked governance rows', (t) => {
  const f = fixture(t);
  const home = f.home('home-baseline');
  const result = run(['--home', home]);
  assert.equal(result.status, 0, result.stderr);
  const manifest = JSON.parse(readFileSync(join(home, 'profiles', 'worker', 'package.json'), 'utf8'));
  assert.deepEqual(manifest.dsh.profile.bundles.slice(0, 3), [
    '@deepseek-ai/dsh-base', '@deepseek-ai/dsh-sdk-app', '@ec-clinical/platform-knowledge',
  ]);
  const patch = readFileSync(join(home, 'profiles', 'worker', 'cordis.patch.yml'), 'utf8');
  for (const id of ['tool-plugin-manager', 'schedule', 'tool-schedule', 'goal', 'command-goal', 'tool-goal', 'hmr']) {
    assert.match(patch, new RegExp(`- id: ${id}\\n  disabled: true`));
  }
  assert.equal(existsSync(join(home, 'worker-assembly.json')), false);
});

// D08: the generated profile is an envelope input. The release envelope seals these exact bytes
// and must recompute identically from any install path, so the profile has to be byte-stable and
// free of credential-shaped keys before it can be sealed.
test('D08: the generated profile is a stable, path-independent envelope input', (t) => {
  const f = fixture(t);
  const homeA = f.home('home-envelope-a');
  const first = run(['--home', homeA]);
  assert.equal(first.status, 0, first.stderr);
  const patchA = readFileSync(join(homeA, 'profiles', 'worker', 'cordis.patch.yml'), 'utf8');
  assert.equal(patchA, GOVERNANCE_PATCH, 'the profile patch must be exactly the declared governance bytes');
  const manifestA = readFileSync(join(homeA, 'profiles', 'worker', 'package.json'), 'utf8');
  const credentialKey = /(api[_-]?key|secret|token|password|credential)/i;
  const walk = (value) => {
    if (Array.isArray(value)) {
      value.forEach(walk);
      return;
    }
    if (!value || typeof value !== 'object') return;
    for (const [key, nested] of Object.entries(value)) {
      assert.equal(credentialKey.test(key), false, `credential-shaped key in profile: ${key}`);
      walk(nested);
    }
  };
  walk(JSON.parse(manifestA));

  // A second install path holds identical profile bytes: the envelope seals logical facts only.
  const homeB = f.home('home-envelope-b');
  const second = run(['--home', homeB]);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(readFileSync(join(homeB, 'profiles', 'worker', 'cordis.patch.yml'), 'utf8'), patchA);
  assert.equal(readFileSync(join(homeB, 'profiles', 'worker', 'package.json'), 'utf8'), manifestA);
});