import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const cli = join(root, 'src', 'csvsum.js');
function fixture(t, text) {
  const dir = mkdtempSync(join(root, 'tests', 'tmp-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const input = join(dir, 'input.csv'), output = join(dir, 'output.csv');
  if (text !== undefined) writeFileSync(input, text, 'utf8');
  const args = ['--in', input, '--out', output, '--key', 'id', '--sum', 'value'];
  return { dir, input, output, args, run(extra = args) {
    const result = spawnSync(process.execPath, [cli, ...extra], { cwd: root, encoding: 'utf8' });
    assert.equal(result.error, undefined);
    return { ...result, csv: existsSync(output) ? readFileSync(output, 'utf8') : null };
  } };
}
test('R1/R2/R3 last occurrence and lexicographic output', t => {
  const r = fixture(t, 'id,value,extra\nz,8,x\n2,4,x\n10,3,x\nz,1,x\n').run();
  assert.equal(r.status, 0); assert.equal(r.csv, 'id,value\n10,3\n2,4\nz,1\n');
  assert.equal(r.stdout, 'retained_rows=3 total=8 error_rows=0\n');
});
test('R4 exact negative fractional and large decimal arithmetic', t => {
  const r = fixture(t, 'id,value\na,0.1\nb,0.2\nc,-.3\nd,9007199254740993.01\ne,-9007199254740993\nf,+1.2300\ng,-0\n').run();
  assert.equal(r.status, 0); assert.match(r.stdout, /total=1\.24 /);
  assert.match(r.csv, /d,9007199254740993\.01\n/); assert.match(r.csv, /g,0\n/);
});
test('R4/R5 rejects non-decimal forms and caps private diagnostics', t => {
  const values = ['NaN', '', 'Infinity', '0x10', '1e3', 'PRIVATE_SECRET', '--2'];
  const r = fixture(t, 'id,value\n' + values.map((v, i) => `secret-key-${i},${v}\n`).join('') + 'ok,-2.5\n').run();
  assert.equal(r.status, 0); assert.equal(r.csv, 'id,value\nok,-2.5\n');
  assert.match(r.stderr, /error_rows=7/);
  assert.equal((r.stderr.match(/^line /gm) || []).length, 5);
  for (let i = 2; i <= 6; i++) assert.match(r.stderr, new RegExp(`line ${i}: column "value": invalid decimal`));
  assert.doesNotMatch(r.stderr, /PRIVATE_SECRET|secret-key|NaN|Infinity/);
});
test('R5 missing/extra fields and blank key continue', t => {
  const r = fixture(t, 'id,value\na\nb,2,extra\n,3\nvalid,4\n').run();
  assert.equal(r.status, 0); assert.equal(r.csv, 'id,value\nvalid,4\n');
  assert.match(r.stderr, /line 2: column count mismatch/);
  assert.match(r.stderr, /line 3: column count mismatch/);
  assert.match(r.stderr, /line 4: column "id": missing key value/);
  assert.match(r.stderr, /error_rows=3/);
});
for (const [name, text, col] of [
  ['missing key header', 'other,value\nsecret,2\nx,3\n', 'id'],
  ['missing sum header', 'id,other\na,2\nb,3\n', 'value'],
  ['ambiguous key header', 'id,id,value\na,b,2\nc,d,3\n', 'id']
]) test(`R5 ${name}`, t => {
  const r = fixture(t, text).run(); assert.equal(r.status, 0);
  assert.equal(r.csv, 'id,value\n'); assert.match(r.stderr, /error_rows=2/);
  assert.ok(r.stderr.includes(`column "${col}":`)); assert.doesNotMatch(r.stderr, /secret/);
});
test('R2 invalid last occurrence does not resurrect stale data', t => {
  const r = fixture(t, 'id,value\na,10\nb,3\na,NaN\nb,4\n').run();
  assert.equal(r.csv, 'id,value\nb,4\n'); assert.match(r.stdout, /total=4 error_rows=1/);
});
test('R2 structurally invalid last row replaces identifiable key', t => {
  const r = fixture(t, 'id,value\na,1\na,2,extra\nb,3\n').run();
  assert.equal(r.csv, 'id,value\nb,3\n'); assert.match(r.stderr, /error_rows=1/);
});
for (const [name, text] of [['empty file', ''], ['BOM only', '﻿'], ['header only', 'id,value\n']]) {
  test(`R8 ${name}`, t => {
    const r = fixture(t, text).run(); assert.equal(r.status, 0); assert.equal(r.csv, 'id,value\n');
    assert.equal(r.stdout, 'retained_rows=0 total=0 error_rows=0\n');
  });
}
test('CSV quoted keys, escaped quote, BOM, CRLF and multiline physical lines', t => {
  const r = fixture(t, '﻿id,value\r\n"z,one",1\r\n"a""b",2\r\n"m\r\nn",3\r\nbad,NaN\r\n').run();
  assert.equal(r.status, 0); assert.equal(r.csv, 'id,value\n"a""b",2\n"m\r\nn",3\n"z,one",1\n');
  assert.match(r.stderr, /line 6: column "value": invalid decimal/);
});
test('CSV malformed quote recovery and EOF error', t => {
  const r = fixture(t, 'id,value\na"oops,1\nvalid,2\n"unfinished,3').run();
  assert.equal(r.status, 0); assert.equal(r.csv, 'id,value\nvalid,2\n');
  assert.match(r.stderr, /line 2: invalid CSV quoting/);
  assert.match(r.stderr, /line 4: unterminated quoted field/); assert.match(r.stderr, /error_rows=2/);
});
test('CSV blank records invalid, final terminator creates no extra row', t => {
  const r = fixture(t, 'id,value\ra,1\r\rb,2\r').run();
  assert.equal(r.csv, 'id,value\na,1\nb,2\n'); assert.match(r.stderr, /error_rows=1/);
});
test('R6 nonexistent input returns 3 and no output', t => {
  const r = fixture(t).run(); assert.equal(r.status, 3); assert.equal(r.csv, null);
});
test('R6 invalid parameters return 2 without output', t => {
  const f = fixture(t, 'id,value\na,1\n');
  const bad = [[], f.args.slice(0, -1), [...f.args, '--wat', 'x'], [...f.args, '--key', 'x'],
    [...f.args.slice(0, -1), ''], ['--in', '--out', 'x'], [...f.args, 'stray']];
  for (const args of bad) {
    const r = f.run(args); assert.equal(r.status, 2); assert.equal(r.csv, null); assert.match(r.stderr, /^Usage:/);
  }
});
test('R1 options may be reordered and column order changed', t => {
  const f = fixture(t, 'value,id\n  +2.50  ,a\n');
  const r = f.run(['--sum', 'value', '--key', 'id', '--out', f.output, '--in', f.input]);
  assert.equal(r.status, 0); assert.equal(r.csv, 'id,value\na,2.5\n');
});
test('Other output I/O errors return 1', t => {
  const f = fixture(t, 'id,value\na,1\n');
  const r = f.run(['--in', f.input, '--out', f.dir, '--key', 'id', '--sum', 'value']);
  assert.equal(r.status, 1); assert.match(r.stderr, /output write failed:/);
});
test('R7 standalone builtin-only implementation and npm script', () => {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  assert.equal(manifest.scripts.test, 'node --test');
  assert.equal(manifest.dependencies, undefined); assert.equal(manifest.devDependencies, undefined);
  const source = readFileSync(cli, 'utf8');
  const imports = [...source.matchAll(/require\(['"]([^'"]+)['"]\)/g)].map(x => x[1]);
  assert.deepEqual(imports, ['node:fs']);
});
