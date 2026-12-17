// ISO-01 基线隔离取证：三项证据（低权账户 / NTFS ACL / Job Object）各自判定，三项全 ok 才整体
// 通过；任一探针缺失或判否即 fail；取证结果按 evidence_name 落库并可重复覆盖写。
import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';
import {
  applyIsolationSchema,
  ISOLATION_SCHEMA_ID,
} from '../src/isolation/isolation-schema.js';
import {
  ISOLATION_EVIDENCE_NAMES,
  collectIsolationEvidence,
  isolationEvidenceFailure,
  isolationEvidenceList,
  isolationEvidenceUpsert,
  judgeJobObject,
  judgeLowPrivilegeAccount,
  judgeNtfsAcl,
  shellProbes,
  type IsolationProbes,
} from '../src/isolation/isolation-evidence.js';

/** 一个典型的非管理员 whoami /groups 片段（组名 + SID + 属性）。 */
const NON_ADMIN_GROUPS = [
  'GROUP INFORMATION',
  '-----------------',
  '组名                           类型            SID                                           属性',
  '========================================================',
  'BUILTIN\\Users                  Alias           S-1-5-32-545                                  Mandatory group, Enabled by default, Enabled group',
  'NT AUTHORITY\\Authenticated Users Group  S-1-5-11                                  Mandatory group, Enabled by default, Enabled group',
].join('\r\n');

/** 管理员令牌：Administrators 组正常启用。 */
const ADMIN_GROUPS = [
  'BUILTIN\\Administrators        Alias           S-1-5-32-544                                  Mandatory group, Enabled by default, Enabled group, Group owner',
].join('\r\n');

/** 收紧后的 icacls：只给 SYSTEM 与管理员，Everyone 不在其中。 */
const TIGHT_ACL = [
  'C:\\data NT AUTHORITY\\SYSTEM:(OI)(CI)(F)',
  '        BUILTIN\\Administrators:(OI)(CI)(F)',
  '        CREATOR OWNER:(OI)(CI)(IO)(F)',
  '',
  'Successfully processed 1 files; Failed processing 0 files',
].join('\r\n');

/** 松散的 icacls：Everyone 完全控制。 */
const LOOSE_ACL = [
  'C:\\data Everyone:(OI)(CI)(F)',
  '        NT AUTHORITY\\SYSTEM:(OI)(CI)(F)',
].join('\r\n');

const allOkProbes = (): IsolationProbes => ({
  lowPrivilegeAccount: () => judgeLowPrivilegeAccount(NON_ADMIN_GROUPS),
  ntfsAcl: () => judgeNtfsAcl(TIGHT_ACL),
  jobObject: () => judgeJobObject({ jobAssigned: true, activeProcessLimit: 4, killOnJobClose: true }),
});

test('三项隔离证据全 ok 才整体通过，逐项留下判据原文', (t) => {
  const report = collectIsolationEvidence(allOkProbes(), '2026-12-11T00:00:00.000Z');
  assert.equal(report.ok, true);
  assert.deepEqual(report.items.map((item) => item.name), [...ISOLATION_EVIDENCE_NAMES]);
  assert.ok(report.items.every((item) => item.ok && item.measuredAt === '2026-12-11T00:00:00.000Z'));
  assert.match(report.items[0].evidence, /不含 Administrators/);
  assert.match(report.items[1].evidence, /无 Everyone ACE/);
  assert.match(report.items[2].evidence, /jobAssigned=true/);
});

test('低权账户判定：管理员令牌被拒，deny-only 视为低权', (t) => {
  assert.equal(judgeLowPrivilegeAccount(ADMIN_GROUPS).ok, false);
  assert.match(judgeLowPrivilegeAccount(ADMIN_GROUPS).evidence, /令牌含 Administrators/);
  const denyOnly = 'BUILTIN\\Administrators        Alias           S-1-5-32-544                                  Group used for deny only';
  assert.equal(judgeLowPrivilegeAccount(denyOnly).ok, true);
  assert.equal(judgeLowPrivilegeAccount('').ok, false, '无可解析组行按无证据判否');
});

test('NTFS ACL 判定：Everyone 完全控制被拒，有限权限放行', (t) => {
  assert.equal(judgeNtfsAcl(LOOSE_ACL).ok, false);
  assert.match(judgeNtfsAcl(LOOSE_ACL).evidence, /Everyone 拥有完全控制/);
  const readOnly = 'C:\\data Everyone:(OI)(CI)(RX)';
  assert.equal(judgeNtfsAcl(readOnly).ok, true, 'Everyone 只有读权限不拦');
  assert.equal(judgeNtfsAcl('').ok, false);
});

test('任一探针缺失或判否则整体 fail，错误码列出未通过项', (t) => {
  const probes = allOkProbes();
  const missing: IsolationProbes = { lowPrivilegeAccount: probes.lowPrivilegeAccount, ntfsAcl: probes.ntfsAcl };
  const report = collectIsolationEvidence(missing, '2026-12-11T00:00:00.000Z');
  assert.equal(report.ok, false);
  const job = report.items.find((item) => item.name === 'job-object');
  assert.equal(job?.ok, false);
  assert.match(job?.evidence ?? '', /未注入 Job Object 探针/);
  assert.throws(
    () => { throw isolationEvidenceFailure(report); },
    (error: unknown) => error instanceof PlatformError && error.code === 'ISOLATION_EVIDENCE_INCOMPLETE',
  );
  const badJob = collectIsolationEvidence({ ...probes, jobObject: () => judgeJobObject({ jobAssigned: false }) }, '2026-12-11T00:00:00.000Z');
  assert.equal(badJob.ok, false, '独立进程不算沙箱');
});

test('取证结果落库：建表可重复执行，按 evidence_name 覆盖写', (t) => {
  const db = openFixtureDb(t);
  applyIsolationSchema(db);
  applyIsolationSchema(db);
  assert.equal(ISOLATION_SCHEMA_ID, 'dsh.isolation-evidence/1');
  const report = collectIsolationEvidence(allOkProbes(), '2026-12-11T00:00:00.000Z');
  isolationEvidenceUpsert(db, report);
  const first = isolationEvidenceList(db);
  assert.equal(first.length, 3);
  assert.ok(first.every((item) => item.ok));
  isolationEvidenceUpsert(db, { ok: false, items: report.items.map((item) => ({ ...item, ok: false, measuredAt: '2026-12-12T00:00:00.000Z' })) });
  const second = isolationEvidenceList(db);
  assert.equal(second.length, 3, '覆盖写不新增行');
  assert.ok(second.every((item) => !item.ok && item.measuredAt === '2026-12-12T00:00:00.000Z'));
});

test('shellProbes 用真实命令输出构造两项探针，Job 探针留待注入', (t) => {
  const probes = shellProbes({ whoamiGroups: NON_ADMIN_GROUPS, icacls: TIGHT_ACL });
  assert.equal(probes.lowPrivilegeAccount?.().ok, true);
  assert.equal(probes.ntfsAcl?.().ok, true);
  const report = collectIsolationEvidence(probes, '2026-12-11T00:00:00.000Z');
  assert.equal(report.ok, false, '缺 Job Object 探针不得整体通过');
});
