/** ISO-02 容器隔离试点演练：纯函数部分。参数解析（缺省端口与目录、保留端口拒绝、--tag 后缀、
 *  未知参数拒绝）、summary 组装（字段齐全、limitations 非空）、退出码判定（PASS+落库 ok=1 → 0、
 *  FAIL/UNVERIFIED 或没落库 → 1）、podman 服务端版本解析。只测纯函数：不发网络、不起子进程。 */
import test from 'node:test';
import assert from 'node:assert/strict';
// scripts/lib 下的 .mjs 模块没有 .d.mts 声明；strict tsc 下按仓库惯例用 @ts-expect-error 压制，
// 运行时由 tsx 直接加载。
// @ts-expect-error scripts/lib 下的 .mjs 模块无类型声明
import { ArgError, DEFAULT_PORT, RESERVED_PORTS, parseArgs, todayStamp } from '../../../scripts/lib/iso-02-pilot/cli.mjs';
// @ts-expect-error scripts/lib 下的 .mjs 模块无类型声明
import { buildSummary, determineExitCode, LIMITATIONS } from '../../../scripts/lib/iso-02-pilot/evidence.mjs';
// @ts-expect-error scripts/lib 下的 .mjs 模块无类型声明
import { parsePodmanServerVersion, pilotRunOk } from '../../../scripts/lib/iso-02-pilot/precheck.mjs';

const FIXED_DATE = new Date(2026, 11, 13); // 2026-12-13 本地时区

test('parseArgs：缺省端口 3297、目录按当天日期生成', () => {
  const options = parseArgs([], FIXED_DATE);
  assert.equal(options.port, 3297);
  assert.equal(DEFAULT_PORT, 3297);
  assert.equal(options.outDir, 'evidence/s6/iso-02-container-pilot-20261213');
  assert.equal(options.tag, null);
  assert.equal(options.keep, false);
});

test('parseArgs：显式 --port/--out/--keep 覆盖缺省', () => {
  const options = parseArgs(['--port', '3456', '--out', 'evidence/s6/x', '--keep'], FIXED_DATE);
  assert.equal(options.port, 3456);
  assert.equal(options.outDir, 'evidence/s6/x');
  assert.equal(options.keep, true);
});

test('parseArgs：保留端口被拒（ArgError）', () => {
  for (const port of RESERVED_PORTS) {
    assert.throws(() => parseArgs(['--port', String(port)], FIXED_DATE), ArgError);
  }
});

test('parseArgs：--tag 追加为目录名后缀', () => {
  const options = parseArgs(['--tag', 'r1'], FIXED_DATE);
  assert.equal(options.tag, 'r1');
  assert.equal(options.outDir, 'evidence/s6/iso-02-container-pilot-20261213-r1');
});

test('parseArgs：非法端口与未知参数被拒', () => {
  assert.throws(() => parseArgs(['--port', '0'], FIXED_DATE), ArgError);
  assert.throws(() => parseArgs(['--port', 'not-a-number'], FIXED_DATE), ArgError);
  assert.throws(() => parseArgs(['--nope'], FIXED_DATE), ArgError);
});

test('todayStamp：本地时区 yyyyMMdd，两位月/日补零', () => {
  assert.equal(todayStamp(FIXED_DATE), '20261213');
  assert.equal(todayStamp(new Date(2026, 0, 5)), '20260105');
});

const summaryInput = () => ({
  now: FIXED_DATE,
  platform: { os: 'win32', release: '10.0.26200', arch: 'x64' },
  runtime: { kind: 'podman', clientVersion: '5.4.2', serverVersion: '5.4.2', connection: 'iso02' },
  pilotCommandMs: 1234,
  pilot: { outcome: 'PASS', detail: '输出恰为 1', evidenceRef: 'isolation_evidence:container-pilot' },
  evidenceRows: [{ evidence_name: 'container-pilot', ok: 1, evidence: '...', measured_at: '2026-12-13T00:00:00Z' }],
  scratchDbs: { control: 'iso02_abcdef01', knowledge: 'iso02k_abcdef01' },
  controlPlanePort: 3297,
});

test('buildSummary：字段齐全、limitations 非空且至少三条、adminPrivilege 为 false', () => {
  const summary = buildSummary(summaryInput());
  assert.equal(summary.capturedAt, FIXED_DATE.toISOString());
  assert.deepEqual(summary.platform, { os: 'win32', release: '10.0.26200', arch: 'x64' });
  assert.deepEqual(summary.runtime, { kind: 'podman', clientVersion: '5.4.2', serverVersion: '5.4.2', connection: 'iso02' });
  assert.equal(summary.pilotCommandMs, 1234);
  assert.deepEqual(summary.pilot, { outcome: 'PASS', detail: '输出恰为 1', evidenceRef: 'isolation_evidence:container-pilot' });
  assert.equal(summary.evidenceRows.length, 1);
  assert.deepEqual(summary.scratchDbs, { control: 'iso02_abcdef01', knowledge: 'iso02k_abcdef01' });
  assert.equal(summary.controlPlanePort, 3297);
  assert.equal(summary.adminPrivilege, false);
  assert.ok(Array.isArray(summary.limitations) && summary.limitations.length >= 3);
  assert.deepEqual(summary.limitations, LIMITATIONS);
});

test('buildSummary：缺 platform/runtime/pilot 或 evidenceRows 不是数组就抛错', () => {
  assert.throws(() => buildSummary({ ...summaryInput(), platform: undefined }));
  assert.throws(() => buildSummary({ ...summaryInput(), pilot: undefined }));
  assert.throws(() => buildSummary({ ...summaryInput(), evidenceRows: 'no' }));
});

test('determineExitCode：PASS 且 container-pilot 行 ok=1 → 0（数值与文本都认）', () => {
  assert.equal(determineExitCode('PASS', [{ evidence_name: 'container-pilot', ok: 1 }]), 0);
  assert.equal(determineExitCode('PASS', [{ evidence_name: 'container-pilot', ok: '1' }]), 0);
});

test('determineExitCode：FAIL / UNVERIFIED → 1', () => {
  assert.equal(determineExitCode('FAIL', [{ evidence_name: 'container-pilot', ok: 0 }]), 1);
  assert.equal(determineExitCode('UNVERIFIED', []), 1);
});

test('determineExitCode：PASS 但库里没落 container-pilot 行或 ok 不为 1 → 1', () => {
  assert.equal(determineExitCode('PASS', []), 1);
  assert.equal(determineExitCode('PASS', [{ evidence_name: 'container-pilot', ok: 0 }]), 1);
});

test('parsePodmanServerVersion：取 Server 段版本；没有 Server 段给 null', () => {
  const output = [
    'Client:       Podman Engine',
    'Version:      5.4.2',
    '',
    'Server:       Podman Engine (unix)',
    'Version:      5.4.2',
  ].join('\n');
  assert.equal(parsePodmanServerVersion(output), '5.4.2');
  assert.equal(parsePodmanServerVersion('Client:       Podman Engine\nVersion:      5.4.2'), null);
});

test('pilotRunOk：输出恰为一行 1 才算通过', () => {
  assert.equal(pilotRunOk({ ok: true, stdout: '1\n' }), true);
  assert.equal(pilotRunOk({ ok: true, stdout: '1\n2\n' }), false);
  assert.equal(pilotRunOk({ ok: false, stdout: '1' }), false);
  assert.equal(pilotRunOk(null), false);
});
