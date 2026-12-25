#!/usr/bin/env node
// M1 zh-search bigram benchmark on a real PostgreSQL instance.
// Corpus is fully synthetic clinical terminology (same fixed vocabulary + seeded PRNG
// as bench-zh-search.mjs); no project data is read or written.
//
// Scheme D: application-level bigram, no PG extension beyond pg_trgm.
//   docs.body_bigrams text[]  -- every adjacent 2-char group of body  GIN(body_bigrams)
//   docs.body_chars   text[]  -- every 1-char of body                GIN(body_chars)
//   docs_blen_idx             -- char_length(body) expression index (length-first early stop)
//   filter: 1 char -> body_chars @> ARRAY[q]
//           2 chars-> body_bigrams @> ARRAY[q]
//           3+     -> body ILIKE '%q%'  (gin_trgm_ops already proven by bench-zh-search.mjs)
//   ranking candidates measured: similarity / occurrence+length / length-first
//
// Single-char (the hard case) is measured as three explicit attempts, same query text:
//   (a) no trgm index, body LIKE '%q%'           -> expect seq scan
//   (b) gin(body gin_trgm_ops) present, same LIKE -> does trigram help at all?
//   (c) body_chars @> ARRAY[q] + GIN(body_chars)  -> bigram-side answer
//
// Two corpora to separate methodology artifacts:
//   V1 target rows are short (identical to bench-zh-search.mjs, kept for comparability)
//   V2 target rows are drawn at typical length (20-120 chars) -> ranking not rigged
//
// Usage: node scripts/pg-schema/zh-bigram.mjs
// Env: PGHOST/PGPORT/PGUSER/PGPASSWORD/PGDATABASE (defaults localhost/5432/postgres/123456/eczh_bigram)
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PSQL = process.env.PSQL_BIN ?? 'C:\\Program Files\\PostgreSQL\\18\\bin\\psql.exe';
const HOST = process.env.PGHOST ?? 'localhost';
const PORT = process.env.PGPORT ?? '5432';
const USER = process.env.PGUSER ?? 'postgres';
const DB = process.env.PGDATABASE ?? 'eczh_bigram';
const PASSWORD = process.env.PGPASSWORD;
if (!PASSWORD) {
  console.error('缺少 PGPASSWORD 环境变量（基准脚本不做默认口令回退）');
  process.exit(2);
}

const ROWS = 30000;
const ROUNDS = 3;
const SEED = 0x20261211;
const TARGET_BASE = 100000;

const TERMS = [
  '受试者', '访视', '不良事件', '知情同意', '合并用药', '实验室检查', '心电图', '剂量调整',
  '方案偏离', '入组', '筛选', '随访', '研究者', '监查员', '伦理审查', '病历', '数据录入',
  '稽查', '脱落', '依从性',
];
const SUFFIXES = [
  '记录已归档', '需研究者复核', '按方案执行', '于第2周期采集', '由监查员确认',
  '存在方案偏离', '已提交伦理审查', '未见异常', '需剂量调整', '完成随访评估',
];
const QUERIES = {
  single: ['访', '受', '剂', '检', '心', '药', '筛', '随', '偏', '组'],
  double: ['访视', '受试', '不良', '知情', '合并', '实验', '心电', '剂量', '方案', '随访'],
  multi: [
    '不良事件', '知情同意书', '实验室检查', '心电图检查', '剂量调整',
    '方案偏离', '受试者入组', '筛选失败', '随访计划', '合并用药记录',
  ],
};

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = (rnd, arr) => arr[Math.floor(rnd() * arr.length)];

function buildBody(rnd) {
  const target = 20 + Math.floor(rnd() * 101); // 20..120 chars
  const clauses = [];
  let len = 0;
  while (len < target) {
    const clause = pick(rnd, TERMS) + pick(rnd, SUFFIXES);
    if (len + clause.length + 1 > 120) break;
    clauses.push(clause);
    len += clause.length + 1;
  }
  while (len < 20) {
    const clause = pick(rnd, TERMS) + pick(rnd, SUFFIXES);
    if (len + clause.length + 1 > 120) break;
    clauses.push(clause);
    len += clause.length + 1;
  }
  return clauses.join('，') + '。';
}

function runPsql(scriptPath) {
  return execFileSync(PSQL, ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '-U', USER, '-h', HOST, '-p', PORT, '-d', DB, '-f', scriptPath], {
    env: { ...process.env, PGPASSWORD: PASSWORD, PGCLIENTENCODING: 'UTF8' },
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
}
// SQL goes through stdin: psql on Windows mangles non-ASCII bytes passed via -c argv.
function runSql(sql, db = DB) {
  return execFileSync(PSQL, ['-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-U', USER, '-h', HOST, '-p', PORT, '-d', db, '-f', '-'], {
    input: sql,
    env: { ...process.env, PGPASSWORD: PASSWORD, PGCLIENTENCODING: 'UTF8' },
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  }).trim();
}

const dir = mkdtempSync(join(tmpdir(), 'eczh-bigram-'));
const q = (s) => `$q$${s}$q$`;
const qOuter = (s) => `$qq$${s}$qq$`;
const esc = (s) => s.replace(/'/g, "''");
const pset = "\\pset tuples_only on\n\\pset format unaligned\n";

// ---------- corpus ----------
const rnd = mulberry32(SEED);
const lines = [];
for (let i = 1; i <= ROWS; i += 1) lines.push(`${i},"${buildBody(rnd)}"`);
writeFileSync(join(dir, 'corpus.csv'), lines.join('\n') + '\n', 'utf8');

const allQueries = [];
for (const [cls, list] of Object.entries(QUERIES)) {
  list.forEach((term, i) => allQueries.push({ cls, tag: `${cls}${i + 1}`, term, target: TARGET_BASE + allQueries.length + 1 }));
}
// V1: short planted row (same shape as bench-zh-search.mjs)
const v1Inserts = allQueries
  .map((x) => `insert into docs(id, body) values (${x.target}, '${esc(`${x.term}：${x.term}相关记录已归档，研究者确认。`)}');`)
  .join('\n');
// V2: planted row at typical length, term embedded once
const v2Inserts = allQueries
  .map((x) => `insert into docs(id, body) values (${x.target + 500}, '${esc(`${buildBody(rnd).slice(0, -1)}，${x.term}。`)}');`)
  .join('\n');

const grants = `create extension if not exists pg_trgm;
create or replace function zh_bigrams(t text) returns text[] language sql immutable as $fn$
  select coalesce(array_agg(substr(t, i, 2)), '{}'::text[])
  from generate_series(1, char_length(t) - 1) i
$fn$;
create or replace function zh_chars(t text) returns text[] language sql immutable as $fn$
  select coalesce(array_agg(substr(t, i, 1)), '{}'::text[])
  from generate_series(1, char_length(t)) i
$fn$;
create or replace function bench_count(q text) returns table(ms double precision, n bigint) language plpgsql as $fn$
declare t0 timestamptz := clock_timestamp(); c bigint;
begin
  execute format('select count(*) from (%s) s', q) into c;
  ms := extract(epoch from clock_timestamp() - t0) * 1000;
  n := c;
  return next;
end $fn$;
create or replace function bench_top(q text) returns table(ms double precision, n bigint, ids bigint[]) language plpgsql as $fn$
declare t0 timestamptz := clock_timestamp(); a bigint[];
begin
  execute format('select array_agg(id) from (%s) s', q) into a;
  ms := extract(epoch from clock_timestamp() - t0) * 1000;
  ids := a;
  n := coalesce(array_length(a, 1), 0);
  return next;
end $fn$;
`;

// NOTE: docs_body_trgm_gin is created *after* the (a) pass, so (a) has no trgm index
// and (b) measures the identical query with the index present.
const buildVariant = (name, inserts) => `${pset}
${grants}
drop table if exists docs;
create table docs(id bigint primary key, body text not null);
\\copy docs(id, body) from '${join(dir, 'corpus.csv').replace(/\\/g, '/')}' with (format csv, quote '"')
${inserts}
alter table docs add column body_bigrams text[];
alter table docs add column body_chars text[];
update docs set body_bigrams = zh_bigrams(body), body_chars = zh_chars(body);
alter table docs alter column body_bigrams set not null, alter column body_chars set not null;
alter table docs add constraint docs_body_bigrams_chk check (cardinality(body_bigrams) = greatest(char_length(body) - 1, 0));
create index docs_body_bigrams_gin on docs using gin (body_bigrams);
create index docs_body_chars_gin on docs using gin (body_chars);
create index docs_blen_idx on docs (char_length(body));
analyze docs;
select 'CORPUS|${name}|' || count(*) || '|' || min(length(body)) || '|' || max(length(body)) from docs;
select 'IMG|${name}|' || count(*) || '|' || min(length(body)) || '|' || max(length(body)) || '|' || min(cardinality(body_bigrams)) || '|' || max(cardinality(body_bigrams)) from docs where id >= ${TARGET_BASE};
`;
writeFileSync(join(dir, 'setup-v1.sql'), buildVariant('V1', v1Inserts), 'utf8');
writeFileSync(join(dir, 'setup-v2.sql'), buildVariant('V2', v2Inserts), 'utf8');

// ---------- SQL builders ----------
const occExpr = (term) => `(char_length(body) - char_length(replace(body, ${q(term)}, ''))) / ${term.length}`;
const FILTER = {
  single: (t) => `body_chars @> ARRAY[${q(t)}]::text[]`,
  double: (t) => `body_bigrams @> ARRAY[${q(t)}]::text[]`,
  multi: (t) => `body ilike '%${esc(t)}%'`,
};
const RANK = {
  sim: (t) => `similarity(body, ${q(t)}) desc, id`,
  occ: (t) => `${occExpr(t)} desc, char_length(body), id`,
  blen: (t) => `char_length(body), ${occExpr(t)} desc, id`,
};
const topSql = (cls, rank, t) => `select id from docs where ${FILTER[cls](t)} order by ${RANK[rank](t)} limit 20`;
const countSql = (cls, t) => `select 1 from docs where ${FILTER[cls](t)}`;
// (a)/(b): identical single-char query text, only index presence differs
const likeTop = (t) => `select id from docs where body like '%${esc(t)}%' limit 20`;
const likeCount = (t) => `select 1 from docs where body like '%${esc(t)}%'`;
const ctrlTop = (cls, t) => `select id from docs where body ilike '%${esc(t)}%' limit 20`;

// plan -> (cls, term) => { top, count }
const PLAN_Q = {
  'S-a': (cls, t) => ({ top: likeTop(t), count: likeCount(t) }),
  'S-b': (cls, t) => ({ top: likeTop(t), count: likeCount(t) }),
  'D-sim': (cls, t) => ({ top: topSql(cls, 'sim', t), count: countSql(cls, t) }),
  'D-occ': (cls, t) => ({ top: topSql(cls, 'occ', t), count: countSql(cls, t) }),
  'D-blen': (cls, t) => ({ top: topSql(cls, 'blen', t), count: countSql(cls, t) }),
  'C-ilike': (cls, t) => ({ top: ctrlTop(cls, t), count: `select 1 from docs where body ilike '%${esc(t)}%'` }),
};
const VARIANT_PLANS = {
  V1: ['S-a', 'S-b', 'D-sim', 'D-occ', 'D-blen', 'C-ilike'],
  V2: ['D-occ', 'D-blen'],
};
const planApplies = (plan, cls) => (plan === 'S-a' || plan === 'S-b' ? cls === 'single' : true);
const targetOf = (variant, base) => base + (variant === 'V2' ? 500 : 0);

// ---------- execute ----------
const dbExists = runSql(`select 1 from pg_database where datname = '${DB}'`, 'postgres') === '1';
if (!dbExists) runSql(`create database ${DB}`, 'postgres');
const envOut = runSql("select version() || ' | ' || current_setting('server_encoding') || ' | ' || datcollate from pg_database where datname = current_database()");

const results = [];
const hitMap = new Map();
const filterHit = new Map();
const candRows = [];
const setupLines = [];
const explainParts = { a: '', b: '' };

const runPlan = (variant, plan) => {
  for (let round = 1; round <= ROUNDS; round += 1) {
    const stmts = [];
    for (const { cls, tag, term } of allQueries) {
      if (!planApplies(plan, cls)) continue;
      const { top, count } = PLAN_Q[plan](cls, term);
      if (round === 1) stmts.push(`select 'R|${variant}|${plan}|1|${tag}|count|' || round(ms::numeric, 3) || '|' || n from bench_count(${qOuter(count)});`);
      stmts.push(`select 'R|${variant}|${plan}|${round}|${tag}|top|' || round(ms::numeric, 3) || '|' || n || '|' || coalesce(array_to_string(ids, ','), '') from bench_top(${qOuter(top)});`);
    }
    const p = join(dir, `plan-${variant}-${plan}-${round}.sql`);
    writeFileSync(p, `${pset}${stmts.join('\n')}\n`, 'utf8');
    const out = runPsql(p);
    for (const line of out.split(/\r?\n/)) {
      if (!line.startsWith('R|')) continue;
      const [, vr, pl, rd, tag, kind, ms, n, ids] = line.split('|');
      results.push({ variant: vr, plan: pl, round: Number(rd), tag, kind, ms: Number(ms), n: Number(n), ids: ids ?? '' });
    }
  }
};
const explainOf = (sql) => {
  const p = join(dir, `ex-${Math.random().toString(36).slice(2)}.sql`);
  writeFileSync(p, `${pset}explain (costs off) ${sql};\n`, 'utf8');
  return runPsql(p).split(/\r?\n/).filter((l) => /Scan|Sort|Limit/.test(l)).map((l) => l.trim()).join(' / ');
};

for (const variant of ['V1', 'V2']) {
  const setupOut = runPsql(join(dir, `setup-${variant}.sql`));
  for (const line of setupOut.split(/\r?\n/)) if (/^(CORPUS|IMG)\|/.test(line)) setupLines.push(line);
  // filter cardinality per query, measured once per variant with the filter only
  const fcPath = join(dir, `fhits-${variant}.sql`);
  const fcStmts = allQueries.map(({ cls, tag, term }) => `select 'FH|${variant}|${tag}|' || (select count(*) from docs where ${FILTER[cls](term)});`);
  writeFileSync(fcPath, `${pset}${fcStmts.join('\n')}\n`, 'utf8');
  for (const line of runPsql(fcPath).split(/\r?\n/)) {
    if (!line.startsWith('FH|')) continue;
    const [, vr, tg, n] = line.split('|');
    filterHit.set(`${vr}|${tg}`, Number(n));
  }
  const colCheck = runSql("select count(*) from information_schema.columns where table_name = 'docs' and column_name in ('body_bigrams','body_chars')");
  if (colCheck !== '2') throw new Error(`setup ${variant}: body_bigrams/body_chars missing (${colCheck})`);

  if (variant === 'V1') {
    explainParts.a = explainOf(likeTop('访'));
    runPlan('V1', 'S-a'); // (a) no trgm index
  }
  const idxSql = `${pset}
create index docs_body_trgm_gin on docs using gin (body gin_trgm_ops);
analyze docs;
select 'IDX|${variant}|trgm|' || pg_size_pretty(pg_relation_size('docs_body_trgm_gin'));
select 'IDX|${variant}|bigrams|' || pg_size_pretty(pg_relation_size('docs_body_bigrams_gin'));
select 'IDX|${variant}|chars|' || pg_size_pretty(pg_relation_size('docs_body_chars_gin'));
`;
  const idxPath = join(dir, `idx-${variant}.sql`);
  writeFileSync(idxPath, idxSql, 'utf8');
  const idxOut = runPsql(idxPath);
  setupLines.push(...idxOut.split(/\r?\n/).filter((l) => l.startsWith('IDX|')));
  if (variant === 'V1') {
    explainParts.b = explainOf(likeTop('访'));
    runPlan('V1', 'S-b'); // (b) with trgm index
  }
  for (const plan of VARIANT_PLANS[variant].filter((p) => p !== 'S-a' && p !== 'S-b')) runPlan(variant, plan);

  for (const plan of VARIANT_PLANS[variant]) {
    for (const { cls, tag } of allQueries) {
      if (!planApplies(plan, cls)) continue;
      const rows = results.filter((r) => r.variant === variant && r.plan === plan && r.tag === tag && r.kind === 'count');
      if (rows.length) hitMap.set(`${variant}|${plan}|${tag}`, rows[0].n);
    }
  }

  // candidate-set containment + target rank under each ordering. Runs while this
  // variant's corpus is loaded (top20 recall alone conflates filter and ranking).
  const candSql = [];
  for (const { cls, tag, term, target } of allQueries) {
    const tgt = targetOf(variant, target);
    const filt = FILTER[cls](term);
    candSql.push(`select 'K|${variant}|${tag}|contained|' || (select count(*) from docs where ${filt} and id = ${tgt});`);
    for (const rank of ['blen', 'occ']) {
      candSql.push(`select 'K|${variant}|${tag}|rank-${rank}|' || coalesce((select rn from (select id, row_number() over (order by ${RANK[rank](term)}) rn from docs where ${filt}) s where s.id = ${tgt}), 0);`);
    }
  }
  // selectivity sanity: a char/bigram absent from the synthetic vocabulary must return 0
  for (const [cls, term] of [['single', '醛'], ['double', '醛固酮']]) {
    candSql.push(`select 'K|${variant}|rare-${term}|hits|' || (select count(*) from docs where ${FILTER[cls](term)});`);
    candSql.push(`select 'K|${variant}|rare-${term}|contained|' || (select count(*) from docs where ${FILTER[cls](term)} and id = ${targetOf(variant, allQueries[0].target)});`);
  }
  const candPath = join(dir, `cand-${variant}.sql`);
  writeFileSync(candPath, `${pset}${candSql.join('\n')}\n`, 'utf8');
  for (const line of runPsql(candPath).split(/\r?\n/)) {
    if (line.startsWith('K|')) candRows.push(line);
  }
}

// ---------- DDL / equivalence / explain ----------
const eqPath = join(dir, 'eq.sql');
writeFileSync(eqPath, `${pset}select 'EQ|single|' || ((select count(*) from docs where body_chars @> ARRAY['访']::text[]) = (select count(*) from docs where body ilike '%访%')) || '|double|' || ((select count(*) from docs where body_bigrams @> ARRAY['访视']::text[]) = (select count(*) from docs where body ilike '%访视%')) || '|falsepos|' || (select count(*) from docs where body_bigrams @> ARRAY['访视']::text[] and body not ilike '%访视%') || '|falseneg|' || (select count(*) from docs where body ilike '%访视%' and not (body_bigrams @> ARRAY['访视']::text[]));
`, 'utf8');
const eqLine = (runPsql(eqPath).match(/^EQ\|.*$/m) ?? [''])[0];
const indexDdl = runSql("select string_agg(pg_get_indexdef(indexrelid), ' ;; ' order by indexrelid::regclass::text) from pg_index where indrelid = 'docs'::regclass");
const indexSizes = runSql("select string_agg(indexrelid::regclass::text || '=' || pg_size_pretty(pg_relation_size(indexrelid)), ', ' order by indexrelid::regclass::text) from pg_index where indrelid = 'docs'::regclass");
const colDdl = runSql("select string_agg(column_name || ' ' || data_type, ', ' order by ordinal_position) from information_schema.columns where table_name = 'docs'");
// candidate-set containment + target rank are collected per variant inside the loop above
// (top20 recall alone conflates "filter found it" with "ranking put it first")
const explainRest = [
  explainOf(topSql('single', 'blen', '访')),
  explainOf(topSql('double', 'occ', '访视')),
  explainOf(topSql('multi', 'occ', '不良事件')),
  explainOf(topSql('double', 'blen', '访视')),
  explainOf("select id from docs where body_bigrams @> ARRAY['访视']::text[] limit 20"),
  explainOf("select id from docs where body_chars @> ARRAY['访']::text[] limit 20"),
];

// ---------- aggregate ----------
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};
const pct = (xs, p) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.max(0, Math.ceil((p / 100) * s.length) - 1)];
};
const byKey = new Map();
for (const r of results) {
  const key = `${r.variant}|${r.plan}|${r.tag}|${r.kind}`;
  if (!byKey.has(key)) byKey.set(key, []);
  byKey.get(key).push(r);
}
const stats = {};
for (const { cls, tag, target } of allQueries) {
  for (const variant of ['V1', 'V2']) {
    for (const plan of VARIANT_PLANS[variant]) {
      if (!planApplies(plan, cls)) continue;
      const tops = byKey.get(`${variant}|${plan}|${tag}|top`) ?? [];
      if (!tops.length) continue;
      const key = `${variant}|${cls}|${plan}`;
      if (!stats[key]) stats[key] = { n: 0, topMs: [], countMs: [], hits: 0, recalled: 0, consistent: 0 };
      const s = stats[key];
      const idSeqs = tops.map((x) => x.ids);
      const firstIds = idSeqs[0] ? idSeqs[0].split(',').map(Number) : [];
      s.n += 1;
      s.topMs.push(median(tops.map((x) => x.ms)));
      const counts = byKey.get(`${variant}|${plan}|${tag}|count`) ?? [];
      if (counts.length) s.countMs.push(median(counts.map((x) => x.ms)));
      s.hits += hitMap.get(`${variant}|${plan}|${tag}`) ?? 0;
      s.recalled += firstIds.includes(targetOf(variant, target)) ? 1 : 0;
      s.consistent += idSeqs.every((x) => x === idSeqs[0]) ? 1 : 0;
    }
  }
}

const out = [];
out.push(`ENV|${envOut.replace(/\s+/g, ' ')}`);
out.push(...setupLines);
out.push(`COLUMNS|${colDdl}`);
out.push(`DDL|${indexDdl}`);
out.push(`INDEX|${indexSizes}`);
out.push('TABLE|variant|class|plan|queries|avg_hits|top20_ms|recall|order_consistency');
for (const variant of ['V1', 'V2']) {
  for (const cls of ['single', 'double', 'multi']) {
    for (const plan of VARIANT_PLANS[variant]) {
      if (!planApplies(plan, cls)) continue;
      const s = stats[`${variant}|${cls}|${plan}`];
      if (!s) continue;
      out.push(`TABLE|${variant}|${cls}|${plan}|${s.n}|${(s.hits / s.n).toFixed(1)}|${median(s.topMs).toFixed(2)}|${((s.recalled / s.n) * 100).toFixed(0)}%|${((s.consistent / s.n) * 100).toFixed(0)}%`);
    }
  }
}
out.push('LAT|variant|plan|n|p50_ms|p95_ms|max_ms');
for (const variant of ['V1', 'V2']) {
  for (const plan of VARIANT_PLANS[variant]) {
    const vals = [];
    for (const { cls, tag } of allQueries) {
      if (!planApplies(plan, cls)) continue;
      const tops = byKey.get(`${variant}|${plan}|${tag}|top`) ?? [];
      if (tops.length) vals.push(median(tops.map((x) => x.ms)));
    }
    if (vals.length) out.push(`LAT|${variant}|${plan}|${vals.length}|${pct(vals, 50).toFixed(2)}|${pct(vals, 95).toFixed(2)}|${Math.max(...vals).toFixed(2)}`);
  }
}
out.push('LATCLS|variant|class|plan|n|p50_ms|p95_ms|max_ms');
for (const variant of ['V1', 'V2']) {
  for (const cls of ['single', 'double', 'multi']) {
    for (const plan of VARIANT_PLANS[variant]) {
      if (!planApplies(plan, cls)) continue;
      const vals = [];
      for (const { tag } of allQueries.filter((x) => x.cls === cls)) {
        const tops = byKey.get(`${variant}|${plan}|${tag}|top`) ?? [];
        if (tops.length) vals.push(median(tops.map((x) => x.ms)));
      }
      if (vals.length) out.push(`LATCLS|${variant}|${cls}|${plan}|${vals.length}|${pct(vals, 50).toFixed(2)}|${pct(vals, 95).toFixed(2)}|${Math.max(...vals).toFixed(2)}`);
    }
  }
}
out.push('COUNT|variant|class|plan|n|p50_ms|p95_ms|max_ms');
for (const variant of ['V1', 'V2']) {
  for (const cls of ['single', 'double', 'multi']) {
    for (const plan of VARIANT_PLANS[variant]) {
      if (!planApplies(plan, cls)) continue;
      const s = stats[`${variant}|${cls}|${plan}`];
      if (!s || !s.countMs.length) continue;
      out.push(`COUNT|${variant}|${cls}|${plan}|${s.countMs.length}|${pct(s.countMs, 50).toFixed(2)}|${pct(s.countMs, 95).toFixed(2)}|${Math.max(...s.countMs).toFixed(2)}`);
    }
  }
}
out.push('SINGLE|variant|attempt|class|recall|top_p50_ms|top_p95_ms|count_p50_ms|count_p95_ms|hits');
for (const plan of ['S-a', 'S-b', 'D-blen', 'D-occ', 'D-sim']) {
  for (const variant of ['V1', 'V2']) {
    const s = stats[`${variant}|single|${plan}`];
    if (!s) continue;
    const label = plan === 'S-a' ? 'a-noindex-like' : plan === 'S-b' ? 'b-trgm-like' : plan === 'D-blen' ? 'c-blen' : plan === 'D-occ' ? 'c-occ' : 'c-sim';
    out.push(`SINGLE|${variant}|${label}|single|${((s.recalled / s.n) * 100).toFixed(0)}%|${pct(s.topMs, 50).toFixed(2)}|${pct(s.topMs, 95).toFixed(2)}|${s.countMs.length ? pct(s.countMs, 50).toFixed(2) : '-'}|${s.countMs.length ? pct(s.countMs, 95).toFixed(2) : '-'}|${(s.hits / s.n).toFixed(0)}`);
  }
}
out.push(eqLine);
// candidate containment: filter found target; rank-* = target's row_number in full candidate set
const cand = new Map();
for (const line of candRows) {
  const [, vr, tag, kind, val] = line.split('|');
  cand.set(`${vr}|${tag}|${kind}`, Number(val));
}
out.push('CAND|variant|class|n|contained|rank_blen_le20|rank_blen_p50|rank_occ_le20|rank_occ_p50');
for (const variant of ['V1', 'V2']) {
  for (const cls of ['single', 'double', 'multi']) {
    const tags = allQueries.filter((x) => x.cls === cls).map((x) => x.tag);
    const contained = tags.filter((t) => cand.get(`${variant}|${t}|contained`) === 1).length;
    const blen = tags.map((t) => cand.get(`${variant}|${t}|rank-blen`)).filter((v) => v !== undefined);
    const occ = tags.map((t) => cand.get(`${variant}|${t}|rank-occ`)).filter((v) => v !== undefined);
    if (!blen.length) continue;
    out.push(`CAND|${variant}|${cls}|${tags.length}|${contained}|${blen.filter((v) => v >= 1 && v <= 20).length}|${median(blen)}|${occ.filter((v) => v >= 1 && v <= 20).length}|${median(occ)}`);
  }
}
for (const variant of ['V1', 'V2']) {
  for (const t of ['醛', '醛固酮']) {
    out.push(`SELCHECK|${variant}|${t}|hits|${cand.get(`${variant}|rare-${t}|hits`)}|contained|${cand.get(`${variant}|rare-${t}|contained`)}`);
  }
}
// selectivity spread over the 30 queries: 1-2 char candidate sets are ~31.6% of the table,
// so no length/occurrence ordering can surface one target row into top20 without a real signal
for (const variant of ['V1', 'V2']) {
  for (const cls of ['single', 'double', 'multi']) {
    const tags = allQueries.filter((x) => x.cls === cls).map((x) => x.tag);
    const hs = tags.map((t) => filterHit.get(`${variant}|${t}`)).filter((n) => n !== undefined);
    if (!hs.length) continue;
    out.push(`SEL|${variant}|${cls}|n|${hs.length}|min|${Math.min(...hs)}|p50|${median(hs)}|max|${Math.max(...hs)}|pct_of_table|${((median(hs) / 30030) * 100).toFixed(1)}%`);
  }
}
out.push(`SQL|double|${topSql('double', 'occ', '访视')}`);
out.push(`SQL|single|${topSql('single', 'blen', '访')}`);
out.push(`SQL|single-a|${likeTop('访')}`);
out.push(`EXPLAIN|a|${explainParts.a}`);
out.push(`EXPLAIN|b|${explainParts.b}`);
explainRest.forEach((e, i) => out.push(`EXPLAIN|d${i + 1}|${e}`));
out.push(`DETAIL|${allQueries.map((x) => `${x.tag}=${x.term}`).join(',')}`);
console.log(out.join('\n'));
