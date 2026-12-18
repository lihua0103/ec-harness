// Portable H07-01 engineering evidence only. The original D31 manifest and executable stay frozen.
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

function checkD31(ok) {
  if (!ok) throw new Error('D31 portable verifier no longer matches the reviewed inputs');
}

function pinned(path, digest) {
  checkD31(lstatSync(path).isFile() && realpathSync(path) === path);
  const bytes = readFileSync(path);
  checkD31(createHash('sha256').update(bytes).digest('hex') === digest);
  return bytes.toString('utf8');
}

// No generated source is ever executed. Compare the checked-in mirror line by line
// with the approved original. Only fixture location and the TSX startup are portable.
export function checkedListingRoot(url) {
  const mirror = fileURLToPath(url);
  const root = dirname(dirname(mirror));
  const fixtures = join(root, 'fixtures', 's1-listing-rerun');
  const listing = join(root, 'plugins', 'dm-listing', 'src');
  const manifest = JSON.parse(pinned(join(fixtures, 'MANIFEST.json'),
    'd349930f6f3eae289317057f75a94f9c5333eb5af504b9a3974095f171446fe6'));
  for (const file of manifest.files) pinned(join(fixtures, file.path), file.sha256);
  pinned(join(root, 'fixtures', 's1-pilot', 'MANIFEST.json'),
    '2d4860d92b38de81b6e40839009279d7d65c6791ce2400aa54ec44bff1f7a229');
  pinned(join(listing, 'comparison.ts'), '851189b766a37bd21afe7d1c0fb628fdfe17ceafc1702bcf34cd435815480b0a');
  pinned(join(listing, 'comparison-methods.ts'), 'b2f8818f6a6a747bc931a0bc116de828f4459a92e70e4fffb5944f91b4629a31');
  pinned(join(listing, 'knowledge-validators.ts'), 'cc81567a0380e939f232f357f4d7faddb3cc85514c1f2b7bd450117b75f443f2');
  const exceptions = new Map([
    [18, "const ROOT = (await import('./lib/clinical-qc-linux.mjs')).checkedListingRoot(import.meta.url);"],
    [376, "const tsx = join(REPO, 'plugins', 'dm-listing', 'node_modules', 'tsx', 'dist', 'loader.mjs');"],
    [381, "  const run = spawnSync(process.execPath, ['--import', pathToFileURL(tsx).href, runner], { encoding: 'utf8' });"],
  ]);
  const original = readFileSync(join(fixtures, 'verify.mjs'), 'utf8').split('\n');
  const portable = readFileSync(mirror, 'utf8').split('\n');
  checkD31(original.length === portable.length &&
    original.every((line, i) => portable[i] === (exceptions.get(i + 1) ?? line)));
  if (process.argv[1] === mirror) {
    checkD31(process.platform === 'linux' && process.env.NODE_ENV !== 'production');
    process.stdout.write('D31 Linux engineering replay, frozen verifier parity checked. No release authorization.\n');
  }
  return fixtures;
}

// Only a fresh QC directory beneath the launcher's private output is eligible.
// Reject pre-existing paths, including symlinks, before the first tool runs.
function parentCheck(root, base, output) {
  if (!/^linux-drill-[A-Za-z0-9]{6}$/.test(base) || output !== join(root, base, 'qc'))
    throw new Error('Unexpected QC evidence path');
  const parent = join(root, base);
  const info = lstatSync(parent);
  if (!info.isDirectory() || realpathSync(parent) !== parent || info.uid !== process.getuid() || (info.mode & 0o077))
    throw new Error('QC evidence parent not private');
}

export function createLinuxQcDirectory(root, base, output) {
  parentCheck(root, base, output);
  mkdirSync(output, { mode: 0o700 });
}

// Child tools may include connection details on failure. Never persist the lease secret.
export function cleanLinuxEvidence(contents, secret = process.env.PGPASSWORD) {
  const redacted = contents.replace(/postgres(?:ql)?:\/\/[^\s"'\\]+/gi, '[connection]');
  return secret ? redacted.replaceAll(secret, '[redacted]') : redacted;
}

export function writeLinuxEvidence(root, base, output, name, contents) {
  parentCheck(root, base, output);
  const dir = lstatSync(output);
  if (!dir.isDirectory() || realpathSync(output) !== output || dir.uid !== process.getuid() || (dir.mode & 0o077)
      || !['qc-readiness.json', 'qc-matrix.md', 'tool-runs.json'].includes(name)) throw new Error('QC evidence target invalid');
  writeFileSync(join(output, name), cleanLinuxEvidence(contents), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
}

export function validD31Output(lines) {
  return lines.filter(line => /^\s*\[PASS\] /.test(line)).length === 65 &&
    !lines.some(line => line.includes('[FAIL]')) &&
    lines.some(line => line.trim() === '[PASS] 实装验证套件 9/9 通过') &&
    lines.at(-1) === 'RESULT: PASS (65 项检查全绿)';
}

export function validGoldenOutput(lines) {
  return ['tests', 'pass', 'fail', 'cancelled', 'skipped', 'todo'].every(key => {
    const found = lines.filter(line => line.startsWith('# ' + key + ' '));
    return found.length === 1 && found[0] === '# ' + key + (key === 'tests' || key === 'pass' ? ' 2' : ' 0');
  });
}
