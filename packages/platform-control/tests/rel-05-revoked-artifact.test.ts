/** REL-05：发布被撤权（state='REVOKED'）后，已封存产物的读取/下载必须被阻断；派发入口与 Run
 *  创建处的既有阻断保持不变；发布记录已不在库里的历史 Run 不因查不到发布而不可读。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PlatformControlService,
  type RunExecutor,
  type RunOutcome,
} from '../src/service.js';
import { PlatformError } from '../src/registry.js';
import type { Principal } from '../src/policy.js';
import { draft } from './helpers.js';

const operator: Principal = { actorId: 'session:rel-05', kind: 'operator' };
const supervisor: Principal = { actorId: 'service:rel-05', kind: 'service' };
const isPlatformError = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

class OutcomeExecutor implements RunExecutor {
  readonly kind = 'outcome';
  constructor(private readonly outcome: RunOutcome) {}
  async dispatch(input: { launchId?: string; fencingToken?: number }) {
    return {
      launchId: input.launchId ?? 'launch-rel-05',
      fencingToken: input.fencingToken ?? 1,
      outcome: Promise.resolve(this.outcome),
    };
  }
  async cancel(): Promise<boolean> {
    return true;
  }
}

const waitFor = async (service: PlatformControlService, runId: string): Promise<string> => {
  for (let attempt = 0; attempt < 200; attempt++) {
    const state = service.getRun(runId, operator).snapshot.state;
    if (['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNKNOWN'].includes(state)) return state;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('run did not reach a terminal state');
};

/** Outcome carrying one real file so the control plane seals actual bytes, not claims. */
const succeededWithArtifacts = async (dir: string): Promise<RunOutcome> => {
  const content = 'A,G,nh,po';
  const sourcePath = join(dir, 'listing.xlsx');
  await writeFile(sourcePath, content);
  return {
    status: 'succeeded',
    exitProven: true,
    cleanedUp: true,
    finishReason: 'completed',
    descendantsDone: true,
    consumedThrough: 1,
    artifacts: [{
      name: 'listing.xlsx',
      digest: createHash('sha256').update(content).digest('hex'),
      bytes: Buffer.byteLength(content),
      sourcePath,
    }],
  };
};

const setup = async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-rel05-'));
  const filesDir = join(root, 'worker-out');
  await mkdir(filesDir, { recursive: true });
  const service = new PlatformControlService(
    join(root, 'control.sqlite'),
    new OutcomeExecutor(await succeededWithArtifacts(filesDir)),
    undefined,
    { requireArtifacts: true },
  );
  service.registerApp(draft(), operator);
  service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
  const work = service.createWork(
    { projectId: 'SYN-001', appId: 'listing', appVersion: '1.0.0', title: 'REL-05 工作' },
    operator,
  );
  const run = service.createWorkRun(work.workId, { goal: '产出可下载产物' }, operator);
  await service.dispatchRun(run.runId, run.snapshot.revision, supervisor);
  assert.equal(await waitFor(service, run.runId), 'SUCCEEDED');
  return { root, service, work, run };
};

test('REL-05：撤权前可读，撤权后已封存产物的读取被 APP_RELEASE_REVOKED 阻断', async () => {
  const { root, service, run } = await setup();
  try {
    const before = await service.readArtifact(run.runId, 'listing.xlsx', operator);
    assert.equal(before.data.toString(), 'A,G,nh,po', '撤权前产物可读');

    service.revokeApp('listing', '1.0.0', '合规撤权', operator);

    await assert.rejects(
      service.readArtifact(run.runId, 'listing.xlsx', operator),
      isPlatformError('APP_RELEASE_REVOKED'),
    );
    // 发布状态先于产物存在性判定：撤权后连「文件不存在」的探测也不放行。
    await assert.rejects(
      service.readArtifact(run.runId, 'missing.bin', operator),
      isPlatformError('APP_RELEASE_REVOKED'),
    );
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('REL-05：撤权后派发入口与 Run 创建处仍按既有行为阻断', async () => {
  const { root, service, work } = await setup();
  try {
    // 撤权前先建一个 QUEUED Run，用于验证派发入口的既有阻断。
    const queuedWork = service.createWork(
      { projectId: 'SYN-001', appId: 'listing', appVersion: '1.0.0', title: 'REL-05 派发工作' },
      operator,
    );
    const queued = service.createWorkRun(queuedWork.workId, { goal: '等待派发' }, operator);
    assert.equal(queued.snapshot.state, 'QUEUED');

    service.revokeApp('listing', '1.0.0', '合规撤权', operator);

    await assert.rejects(
      service.dispatchRun(queued.runId, queued.snapshot.revision, supervisor),
      isPlatformError('APP_RELEASE_NOT_ACTIVE'),
    );
    assert.throws(
      () => service.createRun('listing', '1.0.0', {}, operator),
      isPlatformError('APP_RELEASE_NOT_ACTIVE'),
    );
    assert.throws(
      () => service.createWorkRun(work.workId, { goal: '撤权后新 Run' }, operator),
      isPlatformError('APP_RELEASE_NOT_ACTIVE'),
    );
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('REL-05：发布记录已不在库里的历史 Run 保持可读，不因查不到发布而阻断', async () => {
  const { root, service, run } = await setup();
  try {
    // 历史 Run 的发布记录被清理后，读取产物仍放行（查不到发布不构成阻断理由）。
    service.getStorePort().db
      .prepare('DELETE FROM app_releases WHERE app_id=? AND app_version=?')
      .run('listing', '1.0.0');
    const artifact = await service.readArtifact(run.runId, 'listing.xlsx', operator);
    assert.equal(artifact.data.toString(), 'A,G,nh,po');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});
