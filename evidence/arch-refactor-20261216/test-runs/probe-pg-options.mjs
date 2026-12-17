import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../../..');
function loadPg() {
  for (const pkg of ['packages/platform-control', 'packages/platform-knowledge', '.']) {
    try { return createRequire(path.join(root, pkg, 'package.json'))('pg'); } catch (e) { /* try next */ }
  }
  throw new Error('pg not resolvable');
}
const pg = loadPg();
const names = Object.keys(process.env).filter((k) => /^(EC_CLINICAL_PG|EC_PG|EC_TEST|PG)/.test(k));
console.log('env names:', names.join(', '));
console.log('cwd:', process.cwd());
const base = process.env.EC_CLINICAL_PG_URL;
if (!base) { console.log('NO EC_CLINICAL_PG_URL'); process.exit(2); }
const schema = 'ecctls_probe_' + Math.random().toString(36).slice(2, 10);
const url = base + '?options=' + encodeURIComponent('-c search_path=' + schema);
(async () => {
  const a = new pg.Client({ connectionString: url });
  await a.connect();
  const sp = await a.query('show search_path');
  console.log('A search_path:', JSON.stringify(sp.rows[0].search_path));
  await a.query('create schema ' + schema);
  await a.query('create table t_probe(a int)');
  await a.query('insert into t_probe values (1)');
  const cs = await a.query('select current_schema() s, count(*)::int n from t_probe');
  console.log('A current_schema:', cs.rows[0].s, 'rows:', cs.rows[0].n);
  const b = new pg.Client({ connectionString: base });
  await b.connect();
  const sp2 = await b.query('show search_path');
  console.log('B search_path:', JSON.stringify(sp2.rows[0].search_path));
  const vis = await b.query("select count(*)::int n from pg_tables where schemaname = 'public' and tablename = 't_probe'");
  console.log('B t_probe in public:', vis.rows[0].n);
  const ver = await b.query('show server_version');
  console.log('server:', ver.rows[0].server_version);
  const dbs = await b.query('select count(*)::int n from pg_database where not datistemplate');
  console.log('non-template databases:', dbs.rows[0].n);
  await a.query('drop schema ' + schema + ' cascade');
  await a.end(); await b.end();
  console.log('PROBE DONE');
})().catch((e) => { console.error('PROBE ERROR:', e.message); process.exit(1); });
