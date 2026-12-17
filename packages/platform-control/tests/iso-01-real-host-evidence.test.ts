/** ISO-01 本机取证：纯函数部分。参数解析（缺省目录、--tag 后缀、未知参数拒绝）、node:test 汇总行
 *  解析（正常、缺行、同名列取最后一次）、summary 组装（字段齐全、limitations 至少四条、合计）、
 *  退出码判定（全 0 fail 且 NTFS 拒写 DENIED → 0，任一不满足 → 1）、输出目录已存在非空时拒绝
 *  覆盖、whoami 输出解析（完整性级别、管理员组、域 SID）。只测纯函数：不发网络、不起子进程。 */
import test from 'node:test';
import assert from 'node:assert/strict';
// scripts/lib 下的 .mjs 模块没有 .d.mts 声明；strict tsc 下按仓库惯例用 @ts-expect-error 压制，
// 运行时由 tsx 直接加载。
// @ts-expect-error scripts/lib 下的 .mjs 模块无类型声明
import { ArgError, EVIDENCE_GRADE, LIMITATIONS, buildSummary, checkOutDirUsable, determineExitCode, parseArgs, todayStamp } from '../../../scripts/lib/iso-01-evidence/summary.mjs';
// @ts-expect-error scripts/lib 下的 .mjs 模块无类型声明
import { TEST_FILES, parseNodeTestSummary } from '../../../scripts/lib/iso-01-evidence/run-tests.mjs';
// @ts-expect-error scripts/lib 下的 .mjs 模块无类型声明
import { extractDomainSid, parseWhoamiGroups } from '../../../scripts/lib/iso-01-evidence/host-probes.mjs';

const FIXED_DATE = new Date(2026, 11, 13); // 2026-12-13 本地时区

test('parseArgs：缺省目录按当天日期、无 tag', () => {
  const options = parseArgs([], FIXED_DATE);
  assert.equal(options.outDir, 'evidence/s6/iso-01-real-host-20261213');
  assert.equal(options.tag, null);
});

test('parseArgs：--tag 追加为目录名后缀、--out 显式覆盖', () => {
  assert.equal(parseArgs(['--tag', 'rerun'], FIXED_DATE).outDir, 'evidence/s6/iso-01-real-host-20261213-rerun');
  assert.equal(parseArgs(['--out', 'evidence/s6/x'], FIXED_DATE).outDir, 'evidence/s6/x');
});

test('parseArgs：未知参数与缺值被拒（ArgError）', () => {
  assert.throws(() => parseArgs(['--nope'], FIXED_DATE), ArgError);
  assert.throws(() => parseArgs(['--tag'], FIXED_DATE), ArgError);
  assert.throws(() => parseArgs(['--out'], FIXED_DATE), ArgError);
});

test('todayStamp：本地时区 yyyyMMdd，两位月/日补零', () => {
  assert.equal(todayStamp(FIXED_DATE), '20261213');
  assert.equal(todayStamp(new Date(2026, 0, 5)), '20260105');
});

test('TEST_FILES：就是 ISO-01 的 4 个既有测试文件（5+4+8+17=34 用例的来源）', () => {
  assert.deepEqual(TEST_FILES, [
    'tests/execution-domain.test.ts',
    'tests/domain-restart.test.ts',
    'tests/hardening-close.test.ts',
    'tests/worker-isolation.test.ts',
  ]);
});

test('parseNodeTestSummary：正常汇总行解析出 tests/pass/fail/skipped', () => {
  const output = ['ℹ some diagnostics', '# tests 5', '# suites 0', '# pass 5', '# fail 0', '# cancelled 0', '# skipped 0', '# todo 0', '# duration_ms 120'].join('\n');
  assert.deepEqual(parseNodeTestSummary(output), { tests: 5, pass: 5, fail: 0, skipped: 0 });
});

test('parseNodeTestSummary：spec 格式（ℹ 前缀，本机实测输出）同样解析', () => {
  const output = ['✔ a (1ms)', 'ℹ tests 18', 'ℹ suites 0', 'ℹ pass 18', 'ℹ fail 0', 'ℹ cancelled 0', 'ℹ skipped 0', 'ℹ todo 0', 'ℹ duration_ms 1643'].join('\n');
  assert.deepEqual(parseNodeTestSummary(output), { tests: 18, pass: 18, fail: 0, skipped: 0 });
});

test('parseNodeTestSummary：同名汇总行取最后一次（日志拼了两次运行时以末次为准）', () => {
  const output = ['# tests 2', '# pass 2', '# fail 0', '# skipped 0', '# tests 5', '# pass 4', '# fail 1', '# skipped 0'].join('\n');
  assert.deepEqual(parseNodeTestSummary(output), { tests: 5, pass: 4, fail: 1, skipped: 0 });
});

test('parseNodeTestSummary：没有 # tests 行返回 null；缺 # pass 等按 0', () => {
  assert.equal(parseNodeTestSummary('not a node:test run'), null);
  assert.deepEqual(parseNodeTestSummary('# tests 4'), { tests: 4, pass: 0, fail: 0, skipped: 0 });
});

test('checkOutDirUsable：不存在或空目录放行，已存在且非空拒绝', () => {
  assert.deepEqual(checkOutDirUsable({ exists: false, entryCount: 0 }), { ok: true });
  assert.deepEqual(checkOutDirUsable({ exists: true, entryCount: 0 }), { ok: true });
  const rejected = checkOutDirUsable({ exists: true, entryCount: 3 });
  assert.equal(rejected.ok, false);
  assert.match(rejected.reason, /--tag|--out/);
});

const summaryInput = () => ({
  now: FIXED_DATE,
  platform: { os: 'win32', release: '10.0.26200', arch: 'x64' },
  testResults: [
    { file: 'tests/execution-domain.test.ts', exitCode: 0, summary: { tests: 5, pass: 5, fail: 0, skipped: 0 } },
    { file: 'tests/domain-restart.test.ts', exitCode: 0, summary: { tests: 4, pass: 4, fail: 0, skipped: 0 } },
  ],
  hostProbes: { ntfsDenyWrite: { writeDenied: true } },
});

test('buildSummary：字段齐全、合计正确、evidenceGrade 固定、limitations 至少四条', () => {
  const summary = buildSummary(summaryInput());
  assert.equal(summary.capturedAt, FIXED_DATE.toISOString());
  assert.deepEqual(summary.platform, { os: 'win32', release: '10.0.26200', arch: 'x64' });
  assert.deepEqual(summary.tests.totals, { files: 2, tests: 9, pass: 9, fail: 0, skipped: 0 });
  assert.equal(summary.tests.files[0].file, 'tests/execution-domain.test.ts');
  assert.equal(summary.evidenceGrade, 'LOCAL_HOST_REAL_RUN');
  assert.equal(EVIDENCE_GRADE, 'LOCAL_HOST_REAL_RUN');
  assert.match(summary.evidenceGradeNote, /不是目标环境/);
  assert.ok(Array.isArray(summary.limitations) && summary.limitations.length >= 4);
  assert.deepEqual(summary.limitations, LIMITATIONS);
});

test('buildSummary：汇总行缺失时该文件记 null 且合计为 null（如实，不改判）', () => {
  const summary = buildSummary({ ...summaryInput(), testResults: [{ file: 'tests/x.test.ts', exitCode: null, summary: null }] });
  assert.equal(summary.tests.files[0].tests, null);
  assert.equal(summary.tests.filesUnparsed, 1);
  assert.equal(summary.tests.totals.tests, null);
});

test('buildSummary：缺 platform/testResults/hostProbes 或类型不对就抛错', () => {
  assert.throws(() => buildSummary({ ...summaryInput(), platform: undefined }));
  assert.throws(() => buildSummary({ ...summaryInput(), testResults: 'no' }));
  assert.throws(() => buildSummary({ ...summaryInput(), hostProbes: undefined }));
});

test('determineExitCode：全 0 fail 且 NTFS 拒写 DENIED → 0', () => {
  assert.equal(determineExitCode(summaryInput().testResults, summaryInput().hostProbes), 0);
});

test('determineExitCode：任一 fail / 退出码非 0 / 汇总行缺失 → 1', () => {
  const withFail = summaryInput().testResults.map((result, index) => (index === 0 ? { ...result, summary: { ...result.summary, fail: 1, pass: 4 } } : result));
  assert.equal(determineExitCode(withFail, summaryInput().hostProbes), 1);
  const withExit = summaryInput().testResults.map((result, index) => (index === 1 ? { ...result, exitCode: 1 } : result));
  assert.equal(determineExitCode(withExit, summaryInput().hostProbes), 1);
  const unparsed = [{ file: 'tests/x.test.ts', exitCode: null, summary: null }];
  assert.equal(determineExitCode(unparsed, summaryInput().hostProbes), 1);
  assert.equal(determineExitCode([], summaryInput().hostProbes), 1);
});

test('determineExitCode：NTFS 拒写未 DENIED → 1', () => {
  assert.equal(determineExitCode(summaryInput().testResults, { ntfsDenyWrite: { writeDenied: false } }), 1);
  assert.equal(determineExitCode(summaryInput().testResults, null), 1);
});

const WHOAMI_GROUPS = [
  'GROUP INFORMATION',
  '-----------------',
  '',
  'Group Name                             Type             SID                                          Attributes',
  '====================================== ================ ============================================ ==================================================',
  'Everyone                               Well-known group S-1-1-0                                      Mandatory group, Enabled by default, Enabled group',
  'BUILTIN\\Users                          Alias            S-1-5-32-545                                 Mandatory group, Enabled by default, Enabled group',
  'Mandatory Label\\Medium Mandatory Level    Label            S-1-16-8192',
].join('\n');

test('parseWhoamiGroups：完整性级别取 S-1-16 行、无管理员组 SID', () => {
  const parsed = parseWhoamiGroups(WHOAMI_GROUPS);
  assert.deepEqual(parsed.integrity, { sid: 'S-1-16-8192', label: 'Medium Mandatory Level' });
  assert.equal(parsed.isAdminGroup, false);
});

test('parseWhoamiGroups：含管理员组 SID 即 true；没有 S-1-16 行 integrity 为 null', () => {
  const withAdmin = parseWhoamiGroups(`${WHOAMI_GROUPS}\nBUILTIN\\Administrators                   Alias            S-1-5-32-544                                 Group used only for deny`);
  assert.equal(withAdmin.isAdminGroup, true);
  assert.equal(parseWhoamiGroups('Everyone S-1-1-0').integrity, null);
});

test('extractDomainSid：用户 SID 去掉最后一节 RID；本机 SID 与无 SID 给 null', () => {
  assert.equal(extractDomainSid('myapp\\dev   S-1-5-21-3623811015-3361044348-30300820-1013'), 'S-1-5-21-3623811015-3361044348-30300820');
  assert.equal(extractDomainSid('SYSTEM          S-1-5-18'), null);
  assert.equal(extractDomainSid('no sid here'), null);
});
