#!/usr/bin/env node
// ENT-01 本机合成演练：两个租户、同名项目/修订、多岗用户与四类主体（员工/服务/外部协作人/运维代理）
// 走完整生命周期，并验证撤权后读缓存、排队请求与在途 Run 的处置。
// 全部对象为合成夹具，不读真实目录/IdP/项目数据或 .runtime；真实目录试点见证据 targetEnv。
// 用法：node scripts/ent-01-tenant-lifecycle-drill.mjs [--out <json 路径>]
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const opt = (name) => {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : undefined;
};
const outPath = opt('--out') ? resolve(process.cwd(), opt('--out')) : null;

createRequire(join(REPO, 'packages', 'platform-identity', 'package.json'))('tsx/esm/api').register();
createRequire(join(REPO, 'packages', 'platform-control', 'package.json'))('tsx/esm/api').register();
const identity = await import(pathToFileURL(join(REPO, 'packages', 'platform-identity', 'src', 'enterprise', 'index.ts')).href);
const channelMod = await import(pathToFileURL(join(REPO, 'packages', 'platform-control', 'src', 'identity', 'tenant-channel.ts')).href);

const {
  createTenantDirectory, registerTenant, applyTenantChange, tenantRecord, tenantAuditTrail,
  tenantScopedKey, bindExternalProjectId, externalProjectBindings, registerWorkspace, owningWorkspace,
  createRevocationLedger, recordRevocation, assertNotRevoked, history,
} = identity;
const { InMemoryMembershipChannel, assertMembershipActive, inFlightRunPolicy: channelInFlightPolicy } = channelMod;

const NOW = Date.parse('2026-12-13T00:00:00.000Z');
const PROJECT = 'PROJ-ALPHA';
const REVISION = 'R1';
const results = [];
const failures = [];

/** 深比较断言：expected/actual 先规范 JSON 再比，失败即记 FAIL 并累计。 */
function check(name, expected, actual) {
  const ok = JSON.stringify(expected) === JSON.stringify(actual);
  results.push({ name, expected, actual, ok });
  if (!ok) failures.push(name);
  return ok;
}

/** 运行一段预期抛错的调用，返回错误码；未抛错记 NO_ERROR。 */
function codeOf(fn) {
  try {
    fn();
    return 'NO_ERROR';
  } catch (error) {
    return String(error?.code ?? error?.message ?? 'UNKNOWN_ERROR');
  }
}

const dir = createTenantDirectory();

// ── 1. 两个租户登记：六要素齐备、重复与缺项都拒 ─────────────────────────────
const tenantA = registerTenant(dir, {
  tenantId: 'tenant-a', owner: 'owner-a', dataClassification: 'CONFIDENTIAL',
  region: 'cn-north', budget: 100000, authorizationSource: 'enterprise-directory',
});
const tenantB = registerTenant(dir, {
  tenantId: 'tenant-b', owner: 'owner-b', dataClassification: 'INTERNAL',
  region: 'cn-north', budget: 80000, authorizationSource: 'enterprise-directory',
});
check('租户 A 初始版本', 1, tenantA.version);
check('租户 B 初始版本', 1, tenantB.version);
check('重复登记被拒', 'TENANT_ALREADY_REGISTERED', codeOf(() => registerTenant(dir, {
  tenantId: 'tenant-a', owner: 'owner-a', dataClassification: 'CONFIDENTIAL',
  region: 'cn-north', budget: 100000, authorizationSource: 'enterprise-directory',
})));
check('缺授权来源被拒', 'TENANT_REGISTRATION_INCOMPLETE', codeOf(() => registerTenant(dir, {
  tenantId: 'tenant-c', owner: 'owner-c', dataClassification: 'INTERNAL',
  region: 'cn-north', budget: 1,
})));

// ── 2. 同名项目/修订：复合键区分，互不串租户 ─────────────────────────────────
const keyA = tenantScopedKey('tenant-a', 'project', `${PROJECT}@${REVISION}`);
const keyB = tenantScopedKey('tenant-b', 'project', `${PROJECT}@${REVISION}`);
check('同名项目/修订的复合键不同', true, keyA !== keyB);
check('复合键含租户维度', true, keyA.includes('tenant-a') && !keyA.includes('tenant-b'));

bindExternalProjectId(dir, { tenantId: 'tenant-a', projectId: PROJECT, externalId: 'ext-a-001' });
bindExternalProjectId(dir, { tenantId: 'tenant-b', projectId: PROJECT, externalId: 'ext-b-001' });
check('A 的外部项目绑定只属 A', ['ext-a-001'], externalProjectBindings(dir, 'tenant-a', PROJECT).map((entry) => entry.externalId));
check('B 的外部项目绑定只属 B', ['ext-b-001'], externalProjectBindings(dir, 'tenant-b', PROJECT).map((entry) => entry.externalId));
bindExternalProjectId(dir, { tenantId: 'tenant-a', projectId: PROJECT, externalId: 'ext-a-002' });
const rebound = externalProjectBindings(dir, 'tenant-a', PROJECT);
check('重绑保留历史且末条为当前', ['ext-a-001', 'ext-a-002'], rebound.map((entry) => entry.externalId));
check('未登记租户不能绑定', 'TENANT_NOT_REGISTERED', codeOf(() => bindExternalProjectId(
  dir, { tenantId: 'tenant-x', projectId: PROJECT, externalId: 'ext-x' },
)));

// ── 3. 工作区重登记不移动历史 Work 的归属 ────────────────────────────────────
registerWorkspace(dir, { tenantId: 'tenant-a', projectId: PROJECT, directory: 'fs-a-1', node: 'node-a1', effectiveFrom: 1000 });
registerWorkspace(dir, { tenantId: 'tenant-b', projectId: PROJECT, directory: 'fs-b-1', node: 'node-b1', effectiveFrom: 1000 });
registerWorkspace(dir, { tenantId: 'tenant-a', projectId: PROJECT, directory: 'fs-a-2', node: 'node-a2', effectiveFrom: 2000 });
check('A 早于重登记时刻的 Work 仍归旧工作区', 'fs-a-1', owningWorkspace(dir, 'tenant-a', PROJECT, 1500)?.directory);
check('A 重登记后的 Work 归新工作区', 'fs-a-2', owningWorkspace(dir, 'tenant-a', PROJECT, 2500)?.directory);
check('B 工作区不受 A 重登记影响', 'fs-b-1', owningWorkspace(dir, 'tenant-b', PROJECT, 2500)?.directory);
check('工作区缺节点被拒', 'WORKSPACE_REGISTRATION_INVALID', codeOf(() => registerWorkspace(
  dir, { tenantId: 'tenant-a', projectId: PROJECT, directory: 'fs-a-3' },
)));

// ── 4. 租户生命周期：六种动作逐次升版并留责任人/原因 ─────────────────────────
const lifecycle = ['enable', 'transfer', 'revoke', 'disable', 'export', 'delete'];
for (const [index, op] of lifecycle.entries()) {
  applyTenantChange(dir, { op, tenantId: 'tenant-a', responsible: `post-${index + 1}`, reason: `drill-${op}` });
}
check('六次变更后版本为 7', 7, tenantRecord(dir, 'tenant-a')?.version);
check('生命周期审计六条', lifecycle, tenantAuditTrail(dir).filter((entry) => entry.tenantId === 'tenant-a').map((entry) => entry.op));
check('审计逐次记版本 2..7', [2, 3, 4, 5, 6, 7], tenantAuditTrail(dir).filter((entry) => entry.tenantId === 'tenant-a').map((entry) => entry.version));
check('审计留责任人', true, tenantAuditTrail(dir).every((entry) => entry.responsible.startsWith('post-')));
check('未登记租户不能变更', 'TENANT_NOT_REGISTERED', codeOf(() => applyTenantChange(
  dir, { op: 'enable', tenantId: 'tenant-x', responsible: 'post-x', reason: 'drill' },
)));
check('非法动作被拒', 'TENANT_CHANGE_INVALID', codeOf(() => applyTenantChange(
  dir, { op: 'archive', tenantId: 'tenant-b', responsible: 'post-x', reason: 'drill' },
)));

// ── 5. 四类主体与多岗用户：成员授予/撤权按生效时刻判定 ───────────────────────
const channel = new InMemoryMembershipChannel();
const subjects = [
  { subjectId: 'emp-01', roles: ['DM', 'PM'], kind: 'employee' },
  { subjectId: 'svc-01', roles: ['service'], kind: 'service' },
  { subjectId: 'ext-01', roles: ['external-collaborator'], kind: 'external' },
  { subjectId: 'ops-01', roles: ['ops-agent'], kind: 'ops' },
];
for (const [index, subject] of subjects.entries()) {
  channel.publish({
    eventId: `grant-${subject.subjectId}`, kind: 'granted', projectId: PROJECT,
    subjectId: subject.subjectId, effectiveAt: 1000, source: 'synthetic-directory',
  });
  check(`${subject.kind} 授权事件入库`, index + 1, channel.events().length);
}
check('四类主体授权后均可取用', [true, true, true, true], subjects.map((subject) => {
  try {
    assertMembershipActive(channel, { projectId: PROJECT, subjectId: subject.subjectId, now: 1500 });
    return true;
  } catch {
    return false;
  }
}));

channel.publish({
  eventId: 'revoke-emp-01', kind: 'revoked', projectId: PROJECT,
  subjectId: 'emp-01', effectiveAt: 2000, source: 'synthetic-directory',
});
check('撤权前一刻仍可取用', 'NO_ERROR', codeOf(() => assertMembershipActive(channel, {
  projectId: PROJECT, subjectId: 'emp-01', now: 1999,
})));
check('撤权生效即拒取用', 'ACCESS_REVOKED', codeOf(() => assertMembershipActive(channel, {
  projectId: PROJECT, subjectId: 'emp-01', now: 2000,
})));
check('撤权前排队请求仍被拒', 'ACCESS_REVOKED', codeOf(() => assertMembershipActive(channel, {
  projectId: PROJECT, subjectId: 'emp-01', now: 2500, requestCreatedAt: 1500, cacheHit: false,
})));
check('撤权后读缓存命中仍被拒', 'ACCESS_REVOKED', codeOf(() => assertMembershipActive(channel, {
  projectId: PROJECT, subjectId: 'emp-01', now: 2500, requestCreatedAt: 1500, cacheHit: true,
})));
check('撤权不影响其他主体', [true, true, true], ['svc-01', 'ext-01', 'ops-01'].map((subjectId) => {
  try {
    assertMembershipActive(channel, { projectId: PROJECT, subjectId, now: 2500 });
    return true;
  } catch {
    return false;
  }
}));
channel.publish({
  eventId: 'regrant-emp-01', kind: 'granted', projectId: PROJECT,
  subjectId: 'emp-01', effectiveAt: 3000, source: 'synthetic-directory',
});
check('重新授予后恢复取用', 'NO_ERROR', codeOf(() => assertMembershipActive(channel, {
  projectId: PROJECT, subjectId: 'emp-01', now: 3000,
})));
check('撤权事件历史永久保留', 3, channel.events().filter((event) => event.subjectId === 'emp-01').length);

// ── 6. 在途 Run 与撤权账本：做完当前步骤、封存、不放行 ───────────────────────
check('在途 Run 撤权处置', { stopAfterCurrentStep: true, sealArtifacts: true, release: false }, channelInFlightPolicy(true));
check('未撤权 Run 照常继续', undefined, channelInFlightPolicy(false));

const ledger = createRevocationLedger();
recordRevocation(ledger, { subjectId: 'emp-01', projectId: PROJECT, revokedAt: 2000, reason: 'drill-revoke' });
check('账本撤权后取用被拒', 'ACCESS_REVOKED', codeOf(() => assertNotRevoked(ledger, {
  subjectId: 'emp-01', projectId: PROJECT, now: 2000,
})));
check('账本撤权前取用不受影响', 'NO_ERROR', codeOf(() => assertNotRevoked(ledger, {
  subjectId: 'emp-01', projectId: PROJECT, now: 1999,
})));
check('账本缓存命中不豁免', 'ACCESS_REVOKED', codeOf(() => assertNotRevoked(ledger, {
  subjectId: 'emp-01', projectId: PROJECT, now: 2500, cacheHit: true,
})));
check('账本来源历史保留', 1, history(ledger).length);

const passed = results.filter((entry) => entry.ok).length;
const evidence = {
  schema: 'dsh.ent-01.tenant-lifecycle-drill/1',
  capturedAt: '2026-12-13',
  scope: '本机合成演练：两租户、同名项目/修订、多岗用户与四类主体走完整生命周期；不是企业目录试点，不能替代 ENT-01 的环境取证。',
  synthetic: true,
  fixture: {
    tenants: ['tenant-a', 'tenant-b'],
    project: PROJECT,
    revision: REVISION,
    subjects,
    lifecycle,
    now: new Date(NOW).toISOString(),
  },
  totals: { checks: results.length, passed, failed: results.length - passed },
  checks: results,
  targetEnv: {
    status: 'ENV_BLOCKED',
    reason: '真实企业目录/IdP 试点未接：服务账户、运维分权、权限收回与异常身份恢复需在真实目录上验证。',
    requires: ['企业 SSO/成员目录测试租户', 'B1 测试身份与受信签发', '撤权事件通道上线', '试点项目与获准受众'],
  },
};

console.log(JSON.stringify({ totals: evidence.totals, failed: failures }, null, 2));
if (outPath) {
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
  console.log(`ENT-01_EVIDENCE_WRITTEN=${outPath}`);
}
console.log(`ENT-01_DRILL_EXIT=${passed === results.length ? 0 : 1}`);
process.exitCode = passed === results.length ? 0 : 1;
