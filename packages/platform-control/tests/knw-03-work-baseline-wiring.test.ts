/** KNW-03：Work 基线登记与投影校验已接到控制面服务——基线/绑定引用/摘要落控制面存储，
 *  投影按库内事实逐字段校验，改过的投影一律 PROJECTION_MISMATCH；重开服务仍可读回。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService } from '../src/service.js';

const setup = async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-knw03-'));
  const path = join(root, 'control.sqlite');
  return { root, path, service: new PlatformControlService(path, null) };
};

const baselineInput = () => ({
  workId: 'work-1',
  sourceRunId: 'run-1',
  edcDeclaration: 'EDC-A',
  bindings: [
    { roleId: 'clinical.dm', bindingRef: 'bind:dm-1', context: { role: 'clinical.dm', scenario: 'S1' } },
    { roleId: 'clinical.ma', bindingRef: 'bind:ma-1', context: { role: 'clinical.ma', scenario: 'S1' } },
  ],
  createdAt: '2026-12-11T00:00:00.000Z',
});

test('KNW-03：控制面登记 Work 基线并按库内事实校验不可变投影', async () => {
  const { root, service } = await setup();
  try {
    const baseline = service.recordWorkBaseline(baselineInput());
    assert.equal(baseline.baselineVersion, 1);
    assert.match(baseline.projectionDigest, /^[a-f0-9]{64}$/);
    const read = service.workBaseline('work-1');
    assert.equal(read.baseline?.projectionDigest, baseline.projectionDigest);
    assert.equal(read.baseline?.edcDeclaration, 'EDC-A');
    assert.equal(read.bindings.length, 2);
    const projection = {
      workId: baseline.workId,
      baselineVersion: baseline.baselineVersion,
      sourceRunId: baseline.sourceRunId,
      edcDeclaration: baseline.edcDeclaration,
      bindings: read.bindings.map((binding) => ({
        roleId: binding.roleId,
        bindingRef: binding.bindingRef,
        contextDigest: binding.contextDigest,
      })),
    };
    assert.deepEqual(service.verifyWorkBaselineProjection(projection), { ok: true });
    // 改过的投影（角色自报 EDC 变化）必须拒绝，不回落自报字段。
    assert.deepEqual(
      service.verifyWorkBaselineProjection({ ...projection, edcDeclaration: 'EDC-B' }),
      { ok: false, code: 'PROJECTION_MISMATCH', detail: 'projection digest differs' },
    );
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('KNW-03：基线随控制面存储持久化，重开服务仍能读回', async () => {
  const { root, path, service } = await setup();
  service.recordWorkBaseline(baselineInput());
  service.close();
  const reopened = new PlatformControlService(path, null);
  try {
    const read = reopened.workBaseline('work-1');
    assert.equal(read.baseline?.baselineVersion, 1);
    assert.equal(read.baseline?.sourceRunId, 'run-1');
    assert.equal(read.bindings.length, 2);
  } finally {
    reopened.close();
    await rm(root, { recursive: true, force: true });
  }
});
