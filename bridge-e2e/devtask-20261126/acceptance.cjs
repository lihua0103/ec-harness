'use strict';
// Parent black-box acceptance for csvsum. Uses new synthetic data and does not import the
// implementation or the child's tests. Writes PARENT-ACCEPTANCE.md beside this file.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = __dirname;
const cli = path.join(root, 'src', 'csvsum.js');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'csvsum-accept-'));
const results = [];
function run(args) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
}
function write(name, text) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, text, 'utf8');
  return file;
}
function check(id, requirement, ok, detail) {
  results.push({ id, requirement, ok, detail });
}
function file(name) { return path.join(dir, name); }

// A: R1-R4 basic dedupe, last occurrence wins, sorted keys, negatives and decimals.
{
  const input = write('a.csv', 'id,amount\nb,1.5\na,-2\nb,3\nc,0.25\nc,-0.05\n');
  const r = run(['--in', input, '--out', file('a.out'), '--key', 'id', '--sum', 'amount']);
  const out = fs.readFileSync(file('a.out'), 'utf8');
  check('A1', 'R1 CLI runs and exits 0', r.status === 0, `exit=${r.status}`);
  check('A2', 'R2 last occurrence retained per key', out === 'id,amount\na,-2\nb,3\nc,-0.05\n', JSON.stringify(out));
  check('A3', 'R3 output sorted ascending by key', out.split('\n').slice(1).filter(Boolean).map(l => l.split(',')[0]).join() === 'a,b,c', out);
  check('A4', 'R4 decimals and negatives preserved', /a,-2/.test(out) && /b,3/.test(out) && /c,-0.05/.test(out), out);
}

// B: R5 invalid rows are tolerated, summarised, capped at 5, without echoing whole rows.
{
  const rows = ['k,v'];
  for (let i = 1; i <= 6; i++) rows.push(`SECRET_ROW_${i},oops${i}`);
  rows.splice(3, 0, 'ok,1');
  const input = write('b.csv', rows.join('\n') + '\n');
  const r = run(['--in', input, '--out', file('b.out'), '--key', 'k', '--sum', 'v']);
  const diagnostics = r.stderr.split('\n').filter(l => /^line \d+: /.test(l));
  check('B1', 'R5 invalid rows do not abort the run', r.status === 0, `exit=${r.status}`);
  check('B2', 'R5 error count reported', /error_rows=6\b/.test(r.stderr), r.stderr.split('\n').slice(-2).join(' | '));
  check('B3', 'R5 at most 5 diagnostics with line numbers and reasons', diagnostics.length === 5 && diagnostics.every(l => /^line \d+: column "v": invalid decimal or empty value$/.test(l)), diagnostics.join(' | '));
  check('B4', 'R5 whole rows are not echoed', !/SECRET_ROW/.test(r.stderr) && !/oops/.test(r.stderr), r.stderr.split('\n').slice(0, 2).join(' | '));
  check('B5', 'R2 valid row survives alongside invalid ones', fs.readFileSync(file('b.out'), 'utf8') === 'k,v\nok,1\n', fs.readFileSync(file('b.out'), 'utf8'));
}

// C/D: R6 exit codes.
{
  const input = write('c.csv', 'id,amount\nx,1\n');
  const usage = run(['--in', input, '--out', file('c.out'), '--key', 'id']);
  check('C1', 'R6 usage error exits 2', usage.status === 2, `exit=${usage.status}`);
  const missing = run(['--in', path.join(dir, 'absent.csv'), '--out', file('d.out'), '--key', 'id', '--sum', 'amount']);
  check('D1', 'R6 missing input exits 3', missing.status === 3, `exit=${missing.status}`);
}

// E: missing declared column is reported per row and produces no data rows.
{
  const input = write('e.csv', 'id,amount\nx,1\ny,2\n');
  const r = run(['--in', input, '--out', file('e.out'), '--key', 'name', '--sum', 'amount']);
  check('E1', 'R5 missing key column reported, not silently ignored', /missing header column/.test(r.stderr) && /error_rows=2\b/.test(r.stderr), r.stderr.trim().split('\n').slice(0, 2).join(' | '));
  check('E2', 'R3 no data rows for unusable input', fs.readFileSync(file('e.out'), 'utf8') === 'name,amount\n', fs.readFileSync(file('e.out'), 'utf8'));
}

// F: quoting, embedded commas/quotes and CRLF.
{
  const input = write('f.csv', 'id,amount\r\n"x,1",2\r\n"he said ""hi""",3.5\r\n');
  const r = run(['--in', input, '--out', file('f.out'), '--key', 'id', '--sum', 'amount']);
  const out = fs.readFileSync(file('f.out'), 'utf8');
  check('F1', 'R1/R3 quoted keys with commas and quotes survive round trip', out === 'id,amount\n"he said ""hi""",3.5\n"x,1",2\n', JSON.stringify(out));
  check('F2', 'R5 no false errors on valid quoted CSV with CRLF', r.status === 0 && /error_rows=0\b/.test(r.stderr), `exit=${r.status} ${r.stderr.trim().split('\n').slice(-1)}`);
}

// G: empty input.
{
  const input = write('g.csv', '');
  const r = run(['--in', input, '--out', file('g.out'), '--key', 'id', '--sum', 'amount']);
  check('G1', 'R8 empty file does not crash', r.status === 0 && fs.readFileSync(file('g.out'), 'utf8') === 'id,amount\n', `exit=${r.status}`);
}

// H: malformed quoting is counted, not silently accepted.
{
  const input = write('h.csv', 'id,amount\n"unterminated,1\nok,2\n');
  const r = run(['--in', input, '--out', file('h.out'), '--key', 'id', '--sum', 'amount']);
  check('H1', 'R5 unterminated quote is an error row', /error_rows=[1-9]/.test(r.stderr) && r.status === 0, r.stderr.trim().split('\n').slice(0, 2).join(' | '));
}

// I: no third-party dependencies.
{
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
  check('I1', 'R7 no third-party dependencies declared', Object.keys(deps).length === 0, JSON.stringify(deps));
  const banners = ['src', 'tests'].flatMap(d => fs.readdirSync(path.join(root, d)).filter(n => n.endsWith('.js') || n.endsWith('.mjs')).map(n => fs.readFileSync(path.join(root, d, n), 'utf8')));
  check('I2', 'R7 only node: builtins imported', banners.every(s => !/require\(['"](?!node:)|from ['"](?!node:)/.test(s)), 'checked src and tests');
}

// J: an identifiable but invalid last record removes the earlier value for that key.
{
  const input = write('j.csv', 'id,amount\nx,5\nx,bad\n');
  const r = run(['--in', input, '--out', file('j.out'), '--key', 'id', '--sum', 'amount']);
  check('J1', 'R2 invalid last record removes earlier value for that key', fs.readFileSync(file('j.out'), 'utf8') === 'id,amount\n' && /error_rows=1\b/.test(r.stderr), fs.readFileSync(file('j.out'), 'utf8'));
}

// K: stdout total is the exact sum of retained values; exponent notation is rejected.
{
  const input = write('k.csv', 'id,amount\na,0.1\nb,0.2\nc,1e3\n');
  const r = run(['--in', input, '--out', file('k.out'), '--key', 'id', '--sum', 'amount']);
  check('K1', 'R4 stdout total is exact decimal sum of retained values', /total=0\.3\b/.test(r.stdout) && /error_rows=1\b/.test(r.stderr), r.stdout.trim());
  check('K2', 'R4 exponent notation is rejected as invalid decimal', /error_rows=1\b/.test(r.stderr) && fs.readFileSync(file('k.out'), 'utf8') === 'id,amount\na,0.1\nb,0.2\n', r.stderr.trim().split('\n').slice(0, 2).join(' | '));
}

// L: npm test mapping exists and points at node --test.
{
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  check('L1', 'R8 npm test maps to node --test', /node --test/.test(pkg.scripts?.test || ''), pkg.scripts?.test || '');
}

const failed = results.filter(r => !r.ok);
const lines = [
  '# Parent Black-Box Acceptance — csvsum', '', `Run: ${new Date().toISOString()}`, '',
  `Cases: ${results.length}  Passed: ${results.length - failed.length}  Failed: ${failed.length}`, '',
  '| Case | Requirement | Result | Detail |', '|---|---|---|---|',
  ...results.map(r => `| ${r.id} | ${r.requirement} | ${r.ok ? 'PASS' : 'FAIL'} | ${String(r.detail).replace(/\|/g, '\\|').replace(/\n/g, ' ').slice(0, 160)} |`),
  '', 'This file was produced by the parent session, using data written to a temporary directory; it does not import the implementation or the child tests.', '',
];
fs.writeFileSync(path.join(root, 'PARENT-ACCEPTANCE.md'), lines.join('\n'), 'utf8');
fs.rmSync(dir, { recursive: true, force: true });
console.log(JSON.stringify({ cases: results.length, passed: results.length - failed.length, failed: failed.map(f => f.id) }));
if (failed.length) process.exitCode = 1;