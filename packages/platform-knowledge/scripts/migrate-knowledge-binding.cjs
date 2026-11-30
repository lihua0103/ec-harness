#!/usr/bin/env node
'use strict';
/** D17 知识固定绑定迁移工具（K 泳道）——本地快照 → 中心服务幂等导入。
 *
 *  迁移的是【固定修订集合的引用】而不是正文：知识库的唯一写者始终是中心 KnowledgeService（D05 §4.2），
 *  本工具只把本地库当前发布的固定集合按 scope 逐条登记为中心绑定（B-01 /binding/bind，幂等键含本地摘要），
 *  并用本地摘要与中心返回的 snapshotDigest/records 做逐字节对账。任何不一致都停止切换并给出回退步骤，
 *  不以“重建 ACTIVE 列表”把正文搬进中心（那会绕过验证与撤回台账，D05 §4.2 明令禁止）。
 *
 *  单写者：本工具对本地库只读（readOnly），对中心只写绑定元数据一个方向，不双写、不写记录正文。
 *  默认 --dry-run：只读本地、算摘要、打印计划与 cutover/rollback 清单；真写中心必须显式 --commit。
 *
 *  用法：
 *    node scripts/migrate-knowledge-binding.cjs --dry-run --fixture <合成库目录|knowledge.sqlite>
 *    node scripts/migrate-knowledge-binding.cjs --commit --fixture <库> --backup <备份文件> \
 *      --center http://127.0.0.1:3095 --token <svc-token> --actor svc:migration --org acme --region eu
 *  夹具目录可带 migration-fixture.json（{"orgId","region","scopes":[{pluginId,projectId?}]}）提供租户/范围。
 *
 *  退出码：0=dry-run/全部对账一致；1=用法或前置检查失败；2=摘要不一致或导入失败（必须回退）。
 */
const { existsSync, readFileSync, statSync, writeFileSync } = require('node:fs');
const { dirname, join, resolve } = require('node:path');
const { pathToFileURL } = require('node:url');
const { DatabaseSync } = require('node:sqlite');

const TOOL = 'migrate-knowledge-binding';
const VERSION = '0.1.0';
const APP_ID = 'ec-platform-knowledge-migrate';
const APP_VERSION = VERSION;

const USAGE = [
  'migrate-knowledge-binding.cjs --dry-run|--commit --fixture <dir|knowledge.sqlite> [--backup <file>]',
  '  [--center <baseUrl>] [--token <service-token>] [--actor <subject>] [--org <orgId>] [--region <region>]',
  '  [--report <json path>] [--project <id>] [--plugin <id>]',
].join('\n');

function parseArgs(argv) {
  const args = { mode: 'dry-run', fixture: undefined, backup: undefined, center: undefined, token: undefined, actor: 'svc:migration', org: undefined, region: undefined, report: undefined, plugins: [], projects: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    const [flag, inline] = raw.includes('=') ? [raw.slice(0, raw.indexOf('=')), raw.slice(raw.indexOf('=') + 1)] : [raw, undefined];
    const value = () => {
      if (inline !== undefined) return inline;
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) throw new UsageError(`${flag} 需要参数值`);
      i += 1;
      return next;
    };
    switch (flag) {
      case '--dry-run': args.mode = 'dry-run'; break;
      case '--commit': args.mode = 'commit'; break;
      case '--fixture': args.fixture = value(); break;
      case '--backup': args.backup = value(); break;
      case '--center': args.center = value(); break;
      case '--token': args.token = value(); break;
      case '--actor': args.actor = value(); break;
      case '--org': args.org = value(); break;
      case '--region': args.region = value(); break;
      case '--report': args.report = value(); break;
      case '--plugin': args.plugins.push(value()); break;
      case '--project': args.projects.push(value()); break;
      case '--help': case '-h': args.help = true; break;
      default: throw new UsageError(`未知参数 ${flag}`);
    }
  }
  return args;
}

class UsageError extends Error {}
class MigrationError extends Error {
  constructor(code, message) {
    super(`${code}: ${message}`);
    this.code = code;
  }
}

function resolveSource(fixture) {
  if (!fixture) throw new MigrationError('MIGRATION_FIXTURE_REQUIRED', `缺少 --fixture\n${USAGE}`);
  const path = resolve(fixture);
  if (!existsSync(path)) throw new MigrationError('MIGRATION_SOURCE_MISSING', `本地知识库不存在：${path}`);
  const stat = statSync(path);
  const source = stat.isDirectory() ? join(path, 'knowledge.sqlite') : path;
  if (!existsSync(source)) throw new MigrationError('MIGRATION_SOURCE_MISSING', `目录下没有 knowledge.sqlite：${source}`);
  return { source, fixtureDir: stat.isDirectory() ? path : dirname(source) };
}

function fixtureMeta(fixtureDir) {
  const metaPath = join(fixtureDir, 'migration-fixture.json');
  if (!existsSync(metaPath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(metaPath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    throw new MigrationError('MIGRATION_FIXTURE_INVALID', `夹具元数据不可解析：${metaPath}`);
  }
}

/** 只读前置检查（M0 基线冻结）：库可读、integrity_check=ok、记录计数与发布/撤回台账计数。 */
function preflight(source) {
  let db;
  try {
    db = new DatabaseSync(source, { readOnly: true, allowExtension: false });
  } catch (error) {
    throw new MigrationError('MIGRATION_SOURCE_UNREADABLE', `无法只读打开本地知识库：${error.message}`);
  }
  try {
    const check = db.prepare('PRAGMA integrity_check').get();
    const integrity = check ? String(Object.values(check)[0]) : 'unknown';
    if (integrity !== 'ok') throw new MigrationError('MIGRATION_INTEGRITY_FAILED', `integrity_check=${integrity}`);
    const table = (name) => db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name) !== undefined;
    const count = (name, where = '') =>
      table(name) ? Number(db.prepare(`SELECT COUNT(*) AS n FROM ${name} ${where}`).get().n) : 0;
    const userVersion = table('knowledge_revisions')
      ? Number(db.prepare('PRAGMA user_version').get().user_version ?? 0)
      : undefined;
    return {
      integrity,
      userVersion,
      counts: {
        revisions: count('knowledge_revisions'),
        active: count('knowledge_revisions', "WHERE state='ACTIVE'"),
        releases: count('knowledge_releases'),
        withdrawals: count('knowledge_release_withdrawals'),
        releasePointers: count('knowledge_release_pointers'),
      },
    };
  } finally {
    db.close();
  }
}

/** 枚举待迁移 scope。绑定必须落在具体项目（B-01 要求 projectId），所以：
 *  - 有 --project：按发现的插件 × 指定项目展开；
 *  - 否则用库内 (plugin, project) 组合；只有 plugin 记录的 combo 记为 NO_PROJECT_SCOPE（不导入，
 *    plugin/shared 记录会通过每个项目快照自然带入）。 */
function discoverScopes(source, only) {
  const db = new DatabaseSync(source, { readOnly: true, allowExtension: false });
  try {
    const pluginRows = db
      .prepare("SELECT DISTINCT plugin_id AS pluginId FROM knowledge_revisions WHERE state='ACTIVE' AND plugin_id IS NOT NULL ORDER BY plugin_id")
      .all();
    const pairRows = db
      .prepare(
        `SELECT DISTINCT plugin_id AS pluginId, project_id AS projectId FROM knowledge_revisions
          WHERE state='ACTIVE' AND plugin_id IS NOT NULL AND project_id IS NOT NULL ORDER BY plugin_id, project_id`,
      )
      .all();
    const projectPluginRows = db
      .prepare(
        `SELECT DISTINCT plugin_id AS pluginId FROM knowledge_revisions
          WHERE state='ACTIVE' AND plugin_id IS NOT NULL AND project_id IS NOT NULL`,
      )
      .all();
    const projectPlugins = new Set(projectPluginRows.map((row) => String(row.pluginId)));
    const plugins = pluginRows.map((row) => String(row.pluginId)).filter((id) => !only.plugins.length || only.plugins.includes(id));
    const pairs = pairRows
      .map((row) => ({ pluginId: String(row.pluginId), projectId: String(row.projectId) }))
      .filter(
        (scope) =>
          (!only.plugins.length || only.plugins.includes(scope.pluginId)) &&
          (!only.projects.length || only.projects.includes(scope.projectId)),
      );
    if (only.projects.length) {
      const expanded = [];
      for (const pluginId of plugins) for (const projectId of only.projects) expanded.push({ pluginId, projectId });
      return expanded;
    }
    const scopes = [...pairs];
    for (const pluginId of plugins) if (!projectPlugins.has(pluginId)) scopes.push({ pluginId });
    return scopes;
  } finally {
    db.close();
  }
}

function sameRecords(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
  const key = (ref) => `${ref.knowledgeId}@${ref.revision}=${ref.contentDigest}`;
  const a = left.map(key).sort();
  const b = right.map(key).sort();
  return a.every((value, index) => value === b[index]);
}

async function importScope({ baseUrl, token, actor, org, region, scope, localSnapshot }) {
  const idempotencyKey = `migrate:${org}:${region}:${scope.pluginId}:${scope.projectId}:${localSnapshot.snapshotDigest}`;
  const body = {
    pluginId: scope.pluginId,
    projectId: scope.projectId,
    appId: APP_ID,
    appVersion: APP_VERSION,
    releaseDigest: 'migration-local-snapshot-v1',
    idempotencyKey,
  };
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  headers['x-dsh-subject'] = actor;
  headers['x-dsh-org'] = org;
  headers['x-dsh-region'] = region;
  let response;
  try {
    response = await fetch(new URL('/binding/bind', baseUrl), { method: 'POST', headers, body: JSON.stringify(body) });
  } catch (error) {
    return { idempotencyKey, ok: false, error: 'KNOWLEDGE_BIND_SERVICE_UNAVAILABLE', detail: error.message };
  }
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || !payload.ok) {
    return { idempotencyKey, ok: false, error: String(payload.error ?? `KNOWLEDGE_HTTP_STATUS_${response.status}`) };
  }
  const bind = payload.result;
  const { verifySnapshotDigest } = await import(pathToFileURL(join(__dirname, '..', 'lib', 'index.js')).href);
  const checks = {
    bindId: bind.bindId,
    bindDigest: bind.bindDigest,
    duplicate: bind.duplicate === true,
    scopeMatches:
      bind.scope?.orgId === org &&
      bind.scope?.region === region &&
      bind.scope?.pluginId === scope.pluginId &&
      bind.scope?.projectId === scope.projectId,
    digestMatches: bind.snapshot?.snapshotDigest === localSnapshot.snapshotDigest,
    recordsMatch: sameRecords(localSnapshot.records, bind.snapshot?.records),
    snapshotSelfConsistent: verifySnapshotDigest({ ...bind.snapshot, context: bind.snapshot?.context ?? { pluginId: scope.pluginId } }),
    localRecords: localSnapshot.records.length,
    centerRecords: Array.isArray(bind.snapshot?.records) ? bind.snapshot.records.length : -1,
  };
  const reconciled = checks.scopeMatches && checks.digestMatches && checks.recordsMatch && checks.snapshotSelfConsistent;
  return {
    idempotencyKey,
    ok: true,
    reconciled,
    ...checks,
    ...(reconciled ? {} : { error: 'MIGRATION_DIGEST_MISMATCH' }),
  };
}

const CUTOVER_STEPS = [
  '1. 公告停写窗口（发布/撤回/候选写入），记录开始时间与操作人。',
  '2. 在线备份本地知识库并校验 integrity_check；本工具已做只读核验，备份文件由 --backup 登记。',
  '3. 核对每个 scope 的本地 snapshotDigest 与中心绑定 snapshotDigest 逐字节一致（不一致即停止并回退）。',
  '4. Worker profile 增加 consume 段（baseUrl/token/principal/knowledgePluginId），本机 knowledge.sqlite 移出可达路径或只读保留。',
  '5. 重新创建 Run 以生成中心绑定；历史 Run 仅在中心已有 Run→绑定关联时才能跨 home 读固定修订。',
  '6. 只读观察一个窗口，核对 evidence.status（BOUND/EMPTY/DEGRADED）与排除项，确认不回落活库。',
];
const ROLLBACK_STEPS = [
  '1. 停止 consume 配置下发；Worker profile 移除 consume 段（回到显式开发态本地快照路径）。',
  '2. 恢复 --backup 登记的备份到原路径，重新打开原写入者写权限；保留旧库只读审计入口。',
  '3. 不合并两库：撤回台账优先于任何重建；已切换期产生的中心写入按幂等键重放或作废，逐条登记。',
  '4. 记录回退人与时间，并把本次对账报告存档。',
];
const NOT_RUN = [
  '真跨机/跨 home 实际切换（需目标执行域与 IT 隔离资源）',
  '真实临床知识数据迁移（本工具只读结构，不读正文）',
  '中心服务停机窗口演练与备份恢复演练',
];

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const { source, fixtureDir } = resolveSource(args.fixture);
  const meta = fixtureMeta(fixtureDir);
  const org = args.org ?? meta.orgId;
  const region = args.region ?? meta.region;
  if (!org || !region) throw new MigrationError('MIGRATION_TENANT_REQUIRED', '需要 --org/--region，或夹具 migration-fixture.json 提供租户');
  const { readSnapshot } = await import(pathToFileURL(join(__dirname, '..', 'lib', 'index.js')).href);

  const baseline = preflight(source);
  const backup = args.backup === undefined ? undefined : resolve(args.backup);
  const backupOk = backup !== undefined && existsSync(backup) && statSync(backup).isFile() && backup !== source;
  if (args.mode === 'commit' && !backupOk) {
    throw new MigrationError('MIGRATION_BACKUP_REQUIRED', '--commit 需要 --backup 指向一个存在且不同于源库的备份文件');
  }
  if (args.mode === 'commit') {
    if (!args.center) throw new MigrationError('MIGRATION_CENTER_REQUIRED', '--commit 需要 --center');
    if (!org || !region) throw new MigrationError('MIGRATION_TENANT_REQUIRED', '--commit 需要 --org/--region');
  }

  const scopes = discoverScopes(source, { plugins: args.plugins, projects: args.projects });
  const entries = [];
  for (const scope of scopes) {
    const context = { pluginId: scope.pluginId, ...(scope.projectId !== undefined ? { projectId: scope.projectId } : {}), orgId: org, region };
    const localSnapshot = readSnapshot(source, context);
    if (!localSnapshot) throw new MigrationError('MIGRATION_SOURCE_UNREADABLE', `scope 快照不可读：${scope.pluginId}/${scope.projectId ?? '-'}`);
    entries.push({ scope, localSnapshot: { snapshotDigest: localSnapshot.snapshotDigest, records: localSnapshot.records, total: localSnapshot.total } });
  }

  const report = {
    tool: TOOL,
    version: VERSION,
    mode: args.mode,
    source,
    tenant: { orgId: org, region },
    backup: { path: backup ?? null, present: backupOk },
    baseline,
    scopes: [],
    status: args.mode === 'dry-run' ? 'DRY_RUN' : 'UNKNOWN',
    writes: { local: 0, center: args.mode === 'commit' ? 'binding-metadata-only' : 0 },
    cutover: CUTOVER_STEPS,
    rollback: ROLLBACK_STEPS,
    notRun: NOT_RUN,
  };

  let failed = 0;
  let imported = 0;
  for (const entry of entries) {
    const record = {
      pluginId: entry.scope.pluginId,
      projectId: entry.scope.projectId ?? null,
      localSnapshotDigest: entry.localSnapshot.snapshotDigest,
      localRecords: entry.localSnapshot.records.length,
    };
    if (entry.scope.projectId === undefined) {
      // 绑定必须落在具体项目；plugin/shared 记录会通过每个项目快照自然带入，不单独伪造成项目绑定。
      record.skipped = 'NO_PROJECT_SCOPE';
      record.note = '只有插件级记录：不单独导入；为具体项目生成绑定后自动包含这些记录。';
      report.scopes.push(record);
      continue;
    }
    if (args.mode === 'commit') {
      const result = await importScope({
        baseUrl: args.center, token: args.token, actor: args.actor, org, region,
        scope: entry.scope, localSnapshot: entry.localSnapshot,
      });
      Object.assign(record, result);
      imported += 1;
      if (!result.ok || !result.reconciled) failed += 1;
    } else {
      record.idempotencyKey = `migrate:${org}:${region}:${entry.scope.pluginId}:${entry.scope.projectId}:${entry.localSnapshot.snapshotDigest}`;
      record.center = args.center ? 'NOT_RUN(dry-run 不写中心)' : 'NOT_RUN(未提供 --center)';
    }
    report.scopes.push(record);
  }
  if (args.mode === 'commit') report.status = failed > 0 ? 'MISMATCH' : imported > 0 ? 'OK' : 'OK_EMPTY';

  const summary = {
    tool: TOOL,
    mode: report.mode,
    status: report.status,
    source,
    tenant: report.tenant,
    preflight: { integrity: baseline.integrity, counts: baseline.counts, backupOk },
    scopes: report.scopes.length,
    skippedNoProject: report.scopes.filter((scope) => scope.skipped === 'NO_PROJECT_SCOPE').length,
    reconciled: report.scopes.filter((scope) => scope.reconciled === true).length,
    failed,
    writes: report.writes,
    cutover: report.cutover.length,
    rollback: report.rollback.length,
    notRun: report.notRun,
  };
  if (args.report) {
    writeFileSync(resolve(args.report), `${JSON.stringify(report, null, 2)}\n`);
  }
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  if (args.mode === 'commit' && failed > 0) {
    process.stdout.write('停止切换：摘要不一致或导入失败 → 按 rollback 步骤回退（不合并两库）。\n');
    return 2;
  }
  return 0;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    const code = error instanceof MigrationError ? error.code : error instanceof UsageError ? 'MIGRATION_USAGE' : 'MIGRATION_FAILED';
    process.stdout.write(`${JSON.stringify({ tool: TOOL, status: 'FAILED', error: code, message: error.message })}\n`);
    if (error instanceof UsageError || error instanceof MigrationError) {
      // 用法/前置检查失败：本地库只读、中心零写入。
      process.exitCode = 1;
      return;
    }
    process.exitCode = 1;
  });