// D17 迁移工具自测（合成库）：本地快照 → 中心服务幂等导入，摘要逐字节对账，
// 不一致必须停止切换（退出码 2）并给出回退步骤；本地库全程只读、中心只写绑定元数据（单写者）。
import test from 'node:test';
import assert from 'node:assert/strict';
// 必须用异步 execFile：spawnSync 会阻塞本进程事件循环，使中心 HTTP 服务无法应答子进程请求。
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { KnowledgeService, createKnowledgeServiceServer, headerIdentityAuthenticator } from '../src/index.ts';
import { DRAFTS, TENANT, buildFixture } from './fixtures/build-knowledge-migration-fixture.mjs';
import { safeChecker, safeSeed } from './fixtures/safe-catalogue.mjs';

const exec = promisify(execFile);
const script = join(import.meta.dirname, '..', 'scripts', 'migrate-knowledge-binding.cjs');
const run = async (args) => {
  try {
    const { stdout, stderr } = await exec(process.execPath, [script, ...args], { timeout: 120_000 });
    return { status: 0, stdout, stderr };
  } catch (error) {
    return { status: typeof error.code === 'number' ? error.code : 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' };
  }
};
const summaryOf = (result) => {
  const text = result.stdout;
  return JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
};

/** 中心库=本地存量库的同一份合成数据（复制夹具库文件，保证摘要逐字节一致），再按需追加记录。
 *  中心库只能由“复制夹具库”得到：不凭空造库，也不让迁移工具自己写正文。 */
const startCenter = async (dir, { fixture, alter } = {}) => {
  if (!fixture) throw new Error('中心库必须从夹具库复制（缺 fixture）');
  mkdirSync(dir, { recursive: true });
  const centerPath = join(dir, 'center-knowledge.sqlite');
  copyFileSync(join(fixture, 'knowledge.sqlite'), centerPath);
  const service = new KnowledgeService(centerPath, { safetyChecker: safeChecker });
  if (alter) await alter(service);
  const server = createKnowledgeServiceServer({
    service,
    authenticator: headerIdentityAuthenticator({ token: 'emp-token' }),
    serviceAuthenticator: headerIdentityAuthenticator({ token: 'svc-token' }),
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    service, server, port: server.address().port,
    teardown: () => { server.close(); service.close(); },
  };
};

/** L01 之后写入只接受受限合成抽象：追加记录走 SafeSeed（目录审定抽象 + 审定 topics），
 *  且只带租户上下文（capture 不接受 projectId）。 */
const appendCheckedSeed = async (service, knowledgeId, name) => {
	const context = { pluginId: 'demo', orgId: TENANT.orgId, region: TENANT.region };
	const validator = { actorId: 'exec-1', kind: 'validator', orgId: TENANT.orgId, region: TENANT.region };
  const seed = safeSeed(knowledgeId, name);
  const captured = service.capture(context, seed);
  service.registerValidator('demo', {
    id: `suite-${knowledgeId}`, version: '1', knowledgeIds: [knowledgeId],
    coverage: [{ knowledgeId, candidateDigest: captured.contentDigest, claims: captured.claims }],
    cases: [
      { id: 'pos', group: 'positive', input: 1, expected: 1 },
      { id: 'neg', group: 'negative', input: 2, expected: 2 },
      { id: 'bnd', group: 'boundary', input: 3, expected: 3 },
    ],
    execute: async (_record, testCase) => testCase.input,
  });
  await service.validate(context, knowledgeId, captured.revision, `suite-${knowledgeId}`, validator);
  return captured;
};

const commitArgs = (fixture, center, backup) => [
  '--commit', '--fixture', fixture, '--backup', backup,
  '--center', `http://127.0.0.1:${center.port}`, '--token', 'svc-token',
  '--actor', 'svc:migration', '--org', TENANT.orgId, '--region', TENANT.region,
];

test('--dry-run 在合成库上只读：列计划 + 幂等键 + cutover/rollback，自身零写入', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-migrate-dry-'));
  try {
    const fixture = await buildFixture(join(root, 'fixture'));
    const before = `${join(fixture, 'knowledge.sqlite')}`;
    const result = await run(['--dry-run', '--fixture', fixture]);
    assert.equal(result.status, 0, result.stderr);
    const summary = summaryOf(result);
    assert.equal(summary.status, 'DRY_RUN');
    assert.equal(summary.mode, 'dry-run');
    assert.equal(summary.preflight.integrity, 'ok');
    assert.equal(summary.preflight.counts.active, 2);
    assert.equal(summary.scopes, 1, '一个可绑定项目 scope');
    assert.equal(summary.skippedNoProject, 0);
    assert.equal(summary.writes.local, 0);
    assert.equal(summary.cutover, 6);
    assert.equal(summary.rollback, 4);
    assert.ok(summary.notRun.some((item) => /跨机/.test(item)));
    assert.ok(existsSync(before), '干跑不删除/不搬移源库');

    // 纯插件记录（没有项目域记录）不伪造成项目绑定：如实记为 NO_PROJECT_SCOPE。
    const pluginOnly = await buildFixture(join(root, 'plugin-only'), [DRAFTS[0]]);
    const onlyResult = await run(['--dry-run', '--fixture', pluginOnly]);
    assert.equal(onlyResult.status, 0);
    const onlySummary = summaryOf(onlyResult);
    assert.equal(onlySummary.scopes, 1);
    assert.equal(onlySummary.skippedNoProject, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('--commit：幂等导入中心绑定、摘要对账一致；重跑同键返回同一绑定', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-migrate-commit-'));
  const fixture = await buildFixture(join(root, 'fixture'));
  const center = await startCenter(join(root, 'center'), { fixture });
  try {
    const backup = join(root, 'knowledge.backup.sqlite');
    copyFileSync(join(fixture, 'knowledge.sqlite'), backup);
    const first = await run(commitArgs(fixture, center, backup));
    assert.equal(first.status, 0, `stdout=${first.stdout}\nstderr=${first.stderr}`);
    const firstSummary = summaryOf(first);
    assert.equal(firstSummary.status, 'OK');
    assert.equal(firstSummary.reconciled, 1);
    assert.equal(firstSummary.failed, 0);
    assert.equal(firstSummary.writes.local, 0);
    assert.equal(firstSummary.writes.center, 'binding-metadata-only');

    const reportPath = join(root, 'report.json');
    const second = await run([...commitArgs(fixture, center, backup), '--report', reportPath]);
    assert.equal(second.status, 0);
    const report = JSON.parse(readFileSync(reportPath, 'utf8'));
    const projectScope = report.scopes.find((scope) => scope.projectId === 'P-1');
    assert.equal(projectScope.reconciled, true);
    assert.equal(projectScope.duplicate, true, '重跑同幂等键复用原绑定');
    assert.equal(projectScope.localRecords, 2, '项目快照含 plugin + project 两条');
    assert.equal(projectScope.centerRecords, 2);
    assert.match(projectScope.idempotencyKey, /^migrate:acme:eu:demo:P-1:[a-f0-9]{64}$/);

    // 中心侧确实存了绑定，且摘要即本地摘要（可独立复核）。
    const bound = center.service.getBinding({ actorId: 'svc:migration', orgId: TENANT.orgId, region: TENANT.region }, { bindId: projectScope.bindId });
    assert.equal(bound.snapshot.snapshotDigest, projectScope.localSnapshotDigest);
    assert.equal(bound.snapshot.records.length, 2);
  } finally {
    center.teardown();
    rmSync(root, { recursive: true, force: true });
  }
});

test('摘要不一致 → 退出码 2、状态 MISMATCH，提示按 rollback 回退（不合并两库）', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-migrate-mismatch-'));
  const fixture = await buildFixture(join(root, 'fixture'));
  // 中心多一条 ACTIVE 记录（经审定 SafeSeed 写入并激活）：同一 scope 的固定集合必然与本地不同。
  const center = await startCenter(join(root, 'center'), {
    fixture,
    alter: (service) => appendCheckedSeed(service, 'demo.plugin.extra', 'extraClaim'),
  });
  try {
    const backup = join(root, 'knowledge.backup.sqlite');
    copyFileSync(join(fixture, 'knowledge.sqlite'), backup);
    const result = await run(commitArgs(fixture, center, backup));
    assert.equal(result.status, 2, `stdout=${result.stdout}\nstderr=${result.stderr}`);
    const summary = summaryOf(result);
    assert.equal(summary.status, 'MISMATCH');
    assert.equal(summary.failed, 1);
    assert.match(result.stdout, /按 rollback 步骤回退/);
  } finally {
    center.teardown();
    rmSync(root, { recursive: true, force: true });
  }
});

test('前置检查失败关闭：缺备份/缺租户/源库不存在都退出码 1 且不触网', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-migrate-preflight-'));
  try {
    const fixture = await buildFixture(join(root, 'fixture'));
    const noBackup = await run(['--commit', '--fixture', fixture, '--center', 'http://127.0.0.1:1', '--org', TENANT.orgId, '--region', TENANT.region]);
    assert.equal(noBackup.status, 1);
    assert.match(noBackup.stdout, /MIGRATION_BACKUP_REQUIRED/);

    const noTenant = await run(['--dry-run', '--fixture', join(root, 'no-meta')]);
    assert.equal(noTenant.status, 1);
    assert.match(noTenant.stdout, /MIGRATION_SOURCE_MISSING/);

    rmSync(join(fixture, 'migration-fixture.json'));
    const noTenantDir = await run(['--dry-run', '--fixture', fixture]);
    assert.equal(noTenantDir.status, 1);
    assert.match(noTenantDir.stdout, /MIGRATION_TENANT_REQUIRED/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});