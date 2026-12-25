#!/usr/bin/env node
// STG-06 第三候选：PostgreSQL 内置全文检索（to_tsvector('simple', ...) + GIN）实测。
// 与 bench-zh-search.mjs / zh-bigram.mjs 同一合成语料、同一 30 条查询、同一植入行口径；
// 额外统计「相关集合召回」= FTS 命中数 / ILIKE 真值命中数，用来区分
// 「top20 命中植入行」与「中文自然文本的实际召回」。纯合成数据，不读写任何项目库。
//
// 用法：node scripts/pg-schema/zh-simple-fts.mjs
// Env: PGHOST/PGPORT/PGUSER/PGPASSWORD；数据库默认 eczh_fts_probe_<pid>_<ts>（脚本自建，可用 PGDATABASE 覆盖）。
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PSQL = process.env.PSQL_BIN ?? 'C:\\Program Files\\PostgreSQL\\18\\bin\\psql.exe';
const HOST = process.env.PGHOST ?? 'localhost';
const PORT = process.env.PGPORT ?? '5432';
const USER = process.env.PGUSER ?? 'postgres';
// S-14：库名不再固定，按进程+时间戳隔离，避免并发/重跑互踩与对固定库的 drop；可用 PGDATABASE 覆盖。
const DB = process.env.PGDATABASE ?? `eczh_fts_probe_${process.pid}_${Date.now()}`;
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
  const target = 20 + Math.floor(rnd() * 101);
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

function runPsql(scriptPath, db = DB) {
  return execFileSync(PSQL, ['-X', '-q', '-U', USER, '-h', HOST, '-p', PORT, '-d', db, '-f', scriptPath], {
    env: { ...process.env, PGPASSWORD: PASSWORD, PGCLIENTENCODING: 'UTF8' },
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
}

const dir = mkdtempSync(join(tmpdir(), 'eczh-fts-'));
const q = (s) => `$q$${s}$q$`;
const esc = (s) => s.replace(/'/g, "''");
const pset = "\\pset tuples_only on\n\\pset format unaligned\n";

// ---------- 自建独立库（不触碰项目库） ----------
writeFileSync(join(dir, 'create-db.sql'), `drop database if exists ${DB};\ncreate database ${DB};\n`, 'utf8');
runPsql(join(dir, 'create-db.sql'), 'postgres');

// ---------- 语料 ----------
const rnd = mulberry32(SEED);
const lines = [];
for (let i = 1; i <= ROWS; i += 1) lines.push(`${i},"${buildBody(rnd)}"`);
writeFileSync(join(dir, 'corpus.csv'), lines.join('\n') + '\n', 'utf8');

const allQueries = [];
for (const [cls, list] of Object.entries(QUERIES)) {
  list.forEach((term, i) => allQueries.push({ cls, tag: `${cls}${i + 1}`, term, target: TARGET_BASE + allQueries.length + 1 }));
}
const targetInserts = allQueries
  .map((x) => `insert into docs(id, body) values (${x.target}, '${esc(`${x.term}：${x.term}相关记录已归档，研究者确认。`)}');`)
  .join('\n');

const setupSql = `${pset}
drop table if exists docs;
create table docs(id bigint primary key, body text not null);
\\copy docs(id, body) from '${join(dir, 'corpus.csv').replace(/\\/g, '/')}' with (format csv, quote '"')
${targetInserts}
analyze docs;
create index docs_body_fts on docs using gin (to_tsvector('simple', body));
analyze docs;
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
select 'CORPUS|' || count(*) || '|' || min(length(body)) || '|' || max(length(body)) from docs;
select 'INDEX|' || pg_size_pretty(pg_relation_size('docs_body_fts'));
select 'TOK|vec|' || to_tsvector('simple', '受试者访视记录已归档')::text;
select 'TOK|vec2|' || to_tsvector('simple', '不良事件：不良事件相关记录已归档，研究者确认。')::text;
select 'TOK|q|' || plainto_tsquery('simple', '访视')::text;
select 'TOK|q2|' || plainto_tsquery('simple', '不良事件')::text;
`;
writeFileSync(join(dir, 'setup.sql'), setupSql, 'utf8');
const setupOut = runPsql(join(dir, 'setup.sql'));

// ---------- 真值（ILIKE 相关集合大小）与 FTS 对照 ----------
const truthLines = allQueries.map(({ tag, term }) =>
  `select 'T|${tag}|' || count(*) from docs where body ilike '%${esc(term)}%';`);
writeFileSync(join(dir, 'truth.sql'), `${pset}${truthLines.join('\n')}\n`, 'utf8');
const truthOut = runPsql(join(dir, 'truth.sql'));
const truth = new Map();
for (const line of truthOut.split(/\r?\n/)) {
  if (!line.startsWith('T|')) continue;
  const [, tag, n] = line.split('|');
  truth.set(tag, Number(n));
}

const planSql = (round) => {
  const out = [];
  for (const { tag, term } of allQueries) {
    const match = `to_tsvector('simple', body) @@ plainto_tsquery('simple', '${esc(term)}')`;
    const countQ = `select 1 from docs where ${match}`;
    const topQ = `select id from docs where ${match} order by ts_rank_cd(to_tsvector('simple', body), plainto_tsquery('simple', '${esc(term)}')) desc limit 20`;
    out.push(`select 'R|E|${round}|${tag}|count|' || round(ms::numeric, 3) || '|' || n from bench_count(${q(countQ)});`);
    out.push(`select 'R|E|${round}|${tag}|top|' || round(ms::numeric, 3) || '|' || n || '|' || coalesce(array_to_string(ids, ','), '') from bench_top(${q(topQ)});`);
  }
  return out.join('\n');
};

const results = [];
for (let round = 1; round <= ROUNDS; round += 1) {
  const p = join(dir, `plan-E-${round}.sql`);
  writeFileSync(p, `${pset}${planSql(round)}\n`, 'utf8');
  const out = runPsql(p);
  for (const line of out.split(/\r?\n/)) {
    if (!line.startsWith('R|')) continue;
    const [, plan, rd, tag, kind, ms, n, ids] = line.split('|');
    results.push({ plan, round: Number(rd), tag, kind, ms: Number(ms), n: Number(n), ids: ids ?? '' });
  }
}

const explainSql = `${pset}
explain (costs off) select id from docs where to_tsvector('simple', body) @@ plainto_tsquery('simple', '访视') limit 20;
explain (costs off) select id from docs where to_tsvector('simple', body) @@ plainto_tsquery('simple', '不良事件') order by ts_rank_cd(to_tsvector('simple', body), plainto_tsquery('simple', '不良事件')) desc limit 20;
`;
writeFileSync(join(dir, 'explain.sql'), explainSql, 'utf8');
const explainOut = runPsql(join(dir, 'explain.sql'));

// ---------- 聚合 ----------
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};
const pct = (xs, p) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.max(0, Math.ceil((p / 100) * s.length) - 1)];
};

const byTagKind = new Map();
for (const r of results) {
  const key = `${r.tag}|${r.kind}`;
  if (!byTagKind.has(key)) byTagKind.set(key, []);
  byTagKind.get(key).push(r);
}

const stats = {};
for (const { cls, tag, target } of allQueries) {
  const counts = byTagKind.get(`${tag}|count`) ?? [];
  const tops = byTagKind.get(`${tag}|top`) ?? [];
  if (!counts.length || !tops.length) continue;
  if (!stats[cls]) stats[cls] = { queries: 0, truth: 0, hits: 0, countMs: [], topMs: [], recalled: 0, consistent: 0 };
  const s = stats[cls];
  const idSeqs = tops.map((x) => x.ids);
  const firstIds = idSeqs[0] ? idSeqs[0].split(',').map(Number) : [];
  s.queries += 1;
  s.truth += truth.get(tag) ?? 0;
  s.hits += counts[0].n;
  s.countMs.push(median(counts.map((x) => x.ms)));
  s.topMs.push(median(tops.map((x) => x.ms)));
  s.recalled += firstIds.includes(target) ? 1 : 0;
  s.consistent += idSeqs.every((seq) => seq === idSeqs[0]) ? 1 : 0;
}

const rows = [];
for (const cls of ['single', 'double', 'multi']) {
  const s = stats[cls];
  if (!s) continue;
  rows.push(
    `${cls}|E|${s.queries}|${(s.truth / s.queries).toFixed(1)}|${(s.hits / s.queries).toFixed(1)}|${s.truth === 0 ? 'null' : ((s.hits / s.truth) * 100).toFixed(1)}%|${((s.recalled / s.queries) * 100).toFixed(0)}%|${median(s.countMs).toFixed(2)}|${median(s.topMs).toFixed(2)}|${((s.consistent / s.queries) * 100).toFixed(0)}%`,
  );
}

const latVals = [];
for (const { tag } of allQueries) {
  const tops = byTagKind.get(`${tag}|top`) ?? [];
  if (tops.length) latVals.push(median(tops.map((x) => x.ms)));
}

const out = [];
out.push(`ENV|${execFileSync(PSQL, ['-X', '-q', '-A', '-t', '-U', USER, '-h', HOST, '-p', PORT, '-d', DB, '-c', "select version() || ' | ' || current_setting('server_encoding') || ' | ' || datcollate || ' | ' || datctype from pg_database where datname = current_database()"], {
  env: { ...process.env, PGPASSWORD: PASSWORD, PGCLIENTENCODING: 'UTF8' }, encoding: 'utf8',
}).trim().replace(/\s+/g, ' ')}`);
out.push(...setupOut.split(/\r?\n/).filter((line) => /^(CORPUS|INDEX|TOK)\|/.test(line)));
out.push('TABLE|class|plan|queries|truth_avg|fts_avg|relevant_recall|top20_recall|count_ms|top20_ms|order_consistency');
out.push(...rows.map((r) => `TABLE|${r}`));
if (latVals.length) {
  out.push('LAT|plan|n|p50_ms|p95_ms|max_ms');
  out.push(`LAT|E|${latVals.length}|${pct(latVals, 50).toFixed(2)}|${pct(latVals, 95).toFixed(2)}|${Math.max(...latVals).toFixed(2)}`);
}
out.push(`EXPLAIN|${explainOut.split(/\r?\n/).filter((l) => /Scan|Sort|Limit/.test(l)).map((l) => l.trim()).join(' / ')}`);
out.push(`DETAIL|${allQueries.map((x) => `${x.tag}=${x.term}`).join(',')}`);
console.log(out.join('\n'));
