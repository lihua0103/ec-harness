#!/usr/bin/env node
// M1 zh-search selection benchmark on a real PostgreSQL instance.
// Corpus is fully synthetic clinical terminology (fixed vocabulary + seeded PRNG);
// no project data is read or written. Requires a local PG reachable via psql.
//
// Schemes (ADR-0007 D9 candidates that are installable on this PG):
//   A: gin(body gin_trgm_ops) + body ILIKE '%q%'
//   B: gin(body gin_trgm_ops) + ILIKE candidate set ordered by similarity() top20
//   C: no index + body ILIKE '%q%' full scan (control)
// pg_bigm / PGroonga / zhparser cannot be installed on this Windows PG (no
// prebuilt packages; zhparser/scws need a source build), so they stay
// probe-reported only: EXT probe + BLOCKED section with the concrete blocker.
// They are never benchmarked and never estimated.
// The CONTRACT section measures server_encoding/datcollate/datctype on the
// connected database and fixes them into the deployment contract
// (docs/PLATFORM-OPERATIONS-RUNBOOK.md §14.1, STG-06); without a DB the
// section degrades to source=contract-default and fabricates nothing.
//
// Usage: node scripts/pg-schema/bench-zh-search.mjs
// Env: PGHOST/PGPORT/PGUSER/PGPASSWORD/PGDATABASE (defaults localhost/5432/postgres/123456/eczh_bench)
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PSQL = process.env.PSQL_BIN ?? 'C:\\Program Files\\PostgreSQL\\18\\bin\\psql.exe';
const HOST = process.env.PGHOST ?? 'localhost';
const PORT = process.env.PGPORT ?? '5432';
const USER = process.env.PGUSER ?? 'postgres';
const DB = process.env.PGDATABASE ?? 'eczh_bench';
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

// STG-06 deployment-contract baseline: the values fixed in
// docs/PLATFORM-OPERATIONS-RUNBOOK.md §14.1; drift against them is reported,
// never silently accepted.
const CONTRACT_BASELINE = { server_encoding: 'UTF8', datcollate: 'Chinese (Simplified)_China.936', datctype: 'Chinese (Simplified)_China.936' };
const BLOCKED_CANDIDATES = [
  ['pg_bigm', 'Windows PG 无预编译包，需源码编译（选型报告 §2）'],
  ['pgroonga', '需另装 Windows 构建，本机未安装（选型报告 §2/§10.4）'],
  ['zhparser', '需源码编译 scws+zhparser，Windows PG 无预编译包（选型报告 §2）'],
];
const CONTRACT_DOC = 'docs/PLATFORM-OPERATIONS-RUNBOOK.md §14.1';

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
  return execFileSync(PSQL, ['-X', '-q', '-U', USER, '-h', HOST, '-p', PORT, '-d', DB, '-f', scriptPath], {
    env: { ...process.env, PGPASSWORD: PASSWORD, PGCLIENTENCODING: 'UTF8' },
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
}

function runSql(sql, db = DB) {
  return execFileSync(PSQL, ['-X', '-q', '-A', '-t', '-U', USER, '-h', HOST, '-p', PORT, '-d', db, '-c', sql], {
    env: { ...process.env, PGPASSWORD: PASSWORD, PGCLIENTENCODING: 'UTF8' },
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  }).trim();
}

const dir = mkdtempSync(join(tmpdir(), 'eczh-bench-'));
const q = (s) => `$q$${s}$q$`;
const esc = (s) => s.replace(/'/g, "''");
const pset = "\\pset tuples_only on\n\\pset format unaligned\n";

// ---------- corpus ----------
const rnd = mulberry32(SEED);
const lines = [];
for (let i = 1; i <= ROWS; i += 1) lines.push(`${i},"${buildBody(rnd)}"`);
writeFileSync(join(dir, 'corpus.csv'), lines.join('\n') + '\n', 'utf8');

const allQueries = [];
for (const [cls, list] of Object.entries(QUERIES)) list.forEach((term, i) => allQueries.push({ cls, tag: `${cls}${i + 1}`, term, target: TARGET_BASE + allQueries.length + 1 }));
const targetInserts = allQueries
  .map((x) => `insert into docs(id, body) values (${x.target}, '${esc(`${x.term}：${x.term}相关记录已归档，研究者确认。`)}');`)
  .join('\n');

const setupSql = `${pset}
create extension if not exists pg_trgm;
drop table if exists docs;
create table docs(id bigint primary key, body text not null);
\\copy docs(id, body) from '${join(dir, 'corpus.csv').replace(/\\/g, '/')}' with (format csv, quote '"')
${targetInserts}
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
`;
writeFileSync(join(dir, 'setup.sql'), setupSql, 'utf8');

const planSql = (plan, round) => {
  const out = [];
  for (const { tag, term } of allQueries) {
    const like = `body ilike '%${esc(term)}%'`;
    const countQ = `select 1 from docs where ${like}`;
    const topQ = plan === 'B'
      ? `select id from docs where ${like} order by similarity(body, '${esc(term)}') desc limit 20`
      : `select id from docs where ${like} limit 20`;
    out.push(`select 'R|${plan}|${round}|${tag}|count|' || round(ms::numeric, 3) || '|' || n from bench_count(${q(countQ)});`);
    out.push(`select 'R|${plan}|${round}|${tag}|top|' || round(ms::numeric, 3) || '|' || n || '|' || coalesce(array_to_string(ids, ','), '') from bench_top(${q(topQ)});`);
  }
  return out.join('\n');
};

const explainSql = `${pset}
explain (costs off) select id from docs where body ilike '%访%' limit 20;
explain (costs off) select id from docs where body ilike '%访视%' limit 20;
explain (costs off) select id from docs where body ilike '%不良事件%' limit 20;
explain (costs off) select id from docs where body ilike '%不良事件%' order by similarity(body, '不良事件') desc limit 20;
`;

// ---------- execute ----------
const envOut = runSql("select version() || ' | ' || current_setting('server_encoding') || ' | ' || datcollate || ' | ' || datctype from pg_database where datname = current_database()");
const extOut = runSql("select string_agg(name || '=' || default_version, ', ' order by name) from pg_available_extensions where name in ('pg_trgm','zhparser','scws','unaccent','btree_gin','pg_bigm','pgroonga')");
// Deployment contract fields (STG-06): measured on the connected database;
// degrade to source=contract-default with no fabricated values if unavailable.
const contractOut = (() => {
  try {
    return runSql("select current_setting('server_encoding') || '|' || datcollate || '|' || datctype from pg_database where datname = current_database()");
  } catch {
    return '';
  }
})();
const setupOut = runPsql(join(dir, 'setup.sql'));
const corpusLine = (setupOut.match(/^CORPUS\|.*$/m) ?? [''])[0];

const results = [];
function runPlan(plan) {
  for (let round = 1; round <= ROUNDS; round += 1) {
    const p = join(dir, `plan-${plan}-${round}.sql`);
    writeFileSync(p, `${pset}${planSql(plan, round)}\n`, 'utf8');
    const out = runPsql(p);
    for (const line of out.split(/\r?\n/)) {
      if (!line.startsWith('R|')) continue;
      const [, pl, rd, tag, kind, ms, n, ids] = line.split('|');
      results.push({ plan: pl, round: Number(rd), tag, kind, ms: Number(ms), n: Number(n), ids: ids ?? '' });
    }
  }
}

runPlan('C'); // no index first (control)
const indexSql = `${pset}
create index docs_body_trgm on docs using gin (body gin_trgm_ops);
analyze docs;
select 'INDEX|' || pg_size_pretty(pg_relation_size('docs_body_trgm'));
${explainSql}
`;
writeFileSync(join(dir, 'index.sql'), indexSql, 'utf8');
const indexOut = runPsql(join(dir, 'index.sql'));
const indexLine = (indexOut.match(/^INDEX\|.*$/m) ?? [''])[0];
runPlan('A');
runPlan('B');

// ---------- aggregate ----------
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};
const pct = (xs, p) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.max(0, Math.ceil((p / 100) * s.length) - 1)];
};
const byPlanTagKind = new Map();
for (const r of results) {
  const key = `${r.plan}|${r.tag}|${r.kind}`;
  if (!byPlanTagKind.has(key)) byPlanTagKind.set(key, []);
  byPlanTagKind.get(key).push(r);
}
const stats = {};
const PLANS = ['A', 'B', 'C'];
for (const { cls, tag, target } of allQueries) {
  for (const plan of PLANS) {
    const counts = byPlanTagKind.get(`${plan}|${tag}|count`) ?? [];
    const tops = byPlanTagKind.get(`${plan}|${tag}|top`) ?? [];
    if (!counts.length || !tops.length) continue;
    const countMs = median(counts.map((x) => x.ms));
    const topMs = median(tops.map((x) => x.ms));
    const hits = counts[0].n;
    const idSeqs = tops.map((x) => x.ids);
    const consistent = idSeqs.every((s) => s === idSeqs[0]);
    const firstIds = idSeqs[0] ? idSeqs[0].split(',').map(Number) : [];
    const recalled = firstIds.includes(target);
    if (!stats[`${cls}|${plan}`]) stats[`${cls}|${plan}`] = { n: 0, countMs: [], topMs: [], hits: 0, recalled: 0, consistent: 0 };
    const s = stats[`${cls}|${plan}`];
    s.n += 1;
    s.countMs.push(countMs);
    s.topMs.push(topMs);
    s.hits += hits;
    s.recalled += recalled ? 1 : 0;
    s.consistent += consistent ? 1 : 0;
  }
}

const rows = [];
for (const cls of ['single', 'double', 'multi']) {
  for (const plan of PLANS) {
    const s = stats[`${cls}|${plan}`];
    if (!s) continue;
    rows.push(
      `${cls}|${plan}|${s.n}|${(s.hits / s.n).toFixed(1)}|${median(s.countMs).toFixed(2)}|${median(s.topMs).toFixed(2)}|${((s.recalled / s.n) * 100).toFixed(0)}%|${((s.consistent / s.n) * 100).toFixed(0)}%`,
    );
  }
}

// latency percentiles per plan over all 30 queries (top20 path)
const latRows = [];
for (const plan of PLANS) {
  const vals = [];
  for (const { cls, tag } of allQueries) {
    const s = stats[`${cls}|${plan}`];
    if (!s) continue;
    const tops = byPlanTagKind.get(`${plan}|${tag}|top`) ?? [];
    if (tops.length) vals.push(median(tops.map((x) => x.ms)));
  }
  if (vals.length) latRows.push(`${plan}|${vals.length}|${pct(vals, 50).toFixed(2)}|${pct(vals, 95).toFixed(2)}|${Math.max(...vals).toFixed(2)}`);
}

const out = [];
out.push(`ENV|${envOut.replace(/\s+/g, ' ')}`);
out.push(`EXT|${extOut}`);
out.push(...contractSection(extOut, contractOut));
out.push(corpusLine);
out.push(indexLine);
out.push('TABLE|class|plan|queries|avg_hits|count_ms|top20_ms|recall|order_consistency');
out.push(...rows.map((r) => `TABLE|${r}`));
out.push('LAT|plan|n|p50_ms|p95_ms|max_ms');
out.push(...latRows.map((r) => `LAT|${r}`));
out.push(`EXPLAIN|${explainOutClean(indexOut)}`);
out.push(`DETAIL|${allQueries.map((x) => `${x.tag}=${x.term}`).join(',')}`);
console.log(out.join('\n'));

function explainOutClean(s) {
  return s
    .split(/\r?\n/)
    .filter((l) => /Scan|Sort|Limit/.test(l))
    .map((l) => l.trim())
    .join(' / ');
}

function parseExtAvail(avail) {
  const map = new Map();
  for (const part of avail.split(',')) {
    const idx = part.indexOf('=');
    if (idx > 0) map.set(part.slice(0, idx).trim(), part.slice(idx + 1).trim());
  }
  return map;
}

function contractSection(extAvail, measured) {
  const lines = [];
  const [se, collate, ctype] = measured.split('|').map((x) => x.trim());
  if (se && collate && ctype) {
    lines.push(`CONTRACT|server_encoding=${se}|datcollate=${collate}|datctype=${ctype}|source=measured-conn`);
    const drift = Object.entries(CONTRACT_BASELINE).filter(([k, v]) => ({ server_encoding: se, datcollate: collate, datctype: ctype })[k] !== v);
    if (!drift.length) {
      lines.push(`CONTRACT-CONCLUSION|编码与 locale 已固定写入部署合同：${CONTRACT_DOC}（server_encoding=${se} / datcollate=${collate} / datctype=${ctype}）；任一项变化即新基线，须按变更处置重跑三份实测并重新落证据`);
    } else {
      lines.push(`CONTRACT-CONCLUSION|实测值偏离合同基线（${drift.map(([k, v]) => `${k}: 实测=${({ server_encoding: se, datcollate: collate, datctype: ctype })[k]}, 合同=${v}`).join('; ')}）：按 ${CONTRACT_DOC} 变更处置重跑三份实测并更新合同后，方可宣称「已固定写入」`);
    }
  } else {
    lines.push('CONTRACT|status=DEGRADED|source=contract-default|reason=no-db 或 pg_database 查询不可用，未实测');
    lines.push(`CONTRACT-CONCLUSION|降级：无实测值，不得冒充；合同值见 ${CONTRACT_DOC}`);
  }
  const extMap = parseExtAvail(extAvail);
  const parts = BLOCKED_CANDIDATES.map(([name, reason]) => {
    const v = extMap.get(name);
    return v
      ? `${name}=available:${v}（可安装；若采用须用同一脚本同口径复测后才能改选型）`
      : `${name}=blocked:探测未列入 pg_available_extensions——${reason}（未实测）`;
  });
  lines.push(`BLOCKED|${parts.join('|')}`);
  return lines;
}
