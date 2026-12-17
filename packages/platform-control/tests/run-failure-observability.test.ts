/** W6/W5 可观测性：Run 失败收口时把失败原因落成 run_findings（此前只进 launch_attempts.detail
 *  与审计，GET /api/runs/:id/findings 为空）；fail 事件带原因进 run_events；新增只读
 *  GET /api/runs/:id/attempts（service.runAttempts）返回 state/ended_at/detail，detail 经审计脱敏。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PlatformControlService,
  failureFindingKindOf,
  type RunExecutor,
  type RunLaunch,
  type RunOutcome,
} from '../src/service.js';
import type { PlatformStore } from '../src/store.js';
import type { Principal } from '../src/policy.js';
import type { RunRepository } from '../src/runs.js';
import { draft } from './helpers.js';

const operator: Principal = { actorId: 'session:obs', kind: 'operator' };
const supervisor: Principal = { actorId: 'service:obs', kind: 'service' };
const probe = (service: PlatformControlService) => service as unknown as { store: PlatformStore };
const repoOf = (service: PlatformControlService) => service as unknown as { runs: RunRepository };

test('failureFindingKindOf：失败原因码按前缀映射发现 kind', () => {
  assert.equal(failureFindingKindOf('WORKER_TIMEOUT:child 60s'), 'environment-failure');
  assert.equal(failureFindingKindOf('WORKER_EXIT_1:x'), 'worker-exit');
  assert.equal(failureFindingKindOf('WORKER_FINISH_MALFORMED:y'), 'worker-finish');
  assert.equal(failureFindingKindOf('SOMETHING_ELSE'), 'run-failed');
});

class FailingExecutor implements RunExecutor {
  readonly kind = 'w6-failure-observability';
  async dispatch(input: { launchId?: string; fencingToken?: number }): Promise<RunLaunch> {
    const outcome: RunOutcome = {
      status: 'failed',
      error: 'WORKER_EXIT_1:worker crashed',
      exitProven: true,
      cleanedUp: true,
    };
    return {
      launchId: input.launchId ?? 'launch-obs',
      fencingToken: input.fencingToken ?? 1,
      outcome: Promise.resolve(outcome),
    };
  }
  async cancel(): Promise<boolean> {
    return true;
  }
}

const waitForState = async (service: PlatformControlService, runId: string, state: string): Promise<void> => {
  for (let attempt = 0; attempt < 300; attempt++) {
    if (service.getRun(runId, operator).snapshot.state === state) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`run did not reach ${state}`);
};

test('W6/W5：failed 收口落 findings / fail 事件 / attempts detail', async () => {
  const root = await mkdtemp(join(tmpdir(), 'w6-obs-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), new FailingExecutor(), undefined, {
    requireArtifacts: false,
  });
  try {
    service.registerApp(draft('ec.obs'), operator);
    service.setDefaultRelease('ec.obs', '1.0.0', { expectedRevision: null }, operator);
    const work = service.createWork(
      { projectId: 'SYN-OBS', appId: 'ec.obs', appVersion: '1.0.0', title: '失败可观测' },
      operator,
    );
    const run = service.createWorkRun(work.workId, { goal: '失败可观测' }, operator);
    const before = service.getRun(run.runId, operator);
    await service.dispatchRun(run.runId, before.snapshot.revision, supervisor);
    await waitForState(service, run.runId, 'FAILED');
    assert.equal(service.getRun(run.runId, operator).snapshot.reason, 'WORKER_EXIT_1:worker crashed');

    // 失败原因发现：一条、kind 按前缀、原始错误码在 fields.code、摘要是脱敏后的原因。
    const findings = service.findings(run.runId, operator);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].kind, 'worker-exit');
    assert.equal(findings[0].severity, 'error');
    assert.ok(String(findings[0].fields?.code).includes('WORKER_EXIT_1'));
    assert.ok(String(findings[0].summary).includes('worker crashed'));

    // fail 事件带原因落 run_events（GET /api/runs/:id/events 可见）。
    const failEvent = service
      .runEvents(run.runId, 0, 50, operator)
      .items.map((row) => (typeof row.event === 'string' ? JSON.parse(row.event) : row.event))
      .find((event) => (event as { type?: string } | undefined)?.type === 'fail');
    assert.ok(failEvent, 'fail 事件已落 run_events');
    assert.ok(String((failEvent as { reason?: string }).reason).includes('WORKER_EXIT_1'));

    // launch 尝试只读出口：state/ended_at/detail（detail 是失败原因诊断码）。
    const attempts = service.runAttempts(run.runId, operator);
    assert.ok(attempts.length >= 1);
    const failed = attempts[attempts.length - 1];
    assert.equal(failed.state, 'FAILED');
    assert.ok(failed.endedAt, 'FAILED 尝试带 ended_at');
    assert.ok(String(failed.detail).includes('WORKER_EXIT_1'));
    const raw = probe(service).store.attempts(run.runId);
    assert.ok(String(raw[raw.length - 1].detail).includes('WORKER_EXIT_1'));
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('W6/W5：直连 runs.apply 的 fail 也落失败原因发现（不经 service 失败收口）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'w6-obs-direct-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), new FailingExecutor(), undefined, {
    requireArtifacts: false,
  });
  try {
    service.registerApp(draft('ec.obs'), operator);
    service.setDefaultRelease('ec.obs', '1.0.0', { expectedRevision: null }, operator);
    const work = service.createWork(
      { projectId: 'SYN-OBS', appId: 'ec.obs', appVersion: '1.0.0', title: '直连失败可观测' },
      operator,
    );
    const run = service.createWorkRun(work.workId, { goal: '直连失败可观测' }, operator);
    const before = service.getRun(run.runId, operator);
    assert.equal(before.snapshot.state, 'QUEUED');
    // 直连 runs.apply 提交 fail 事件（QUEUED、无 launchId），完全绕开 service 层的
    // outcome.failed 收口：findings 仍须由汇聚点补齐，否则 R1 FAILED 后 findings 为空。
    repoOf(service).runs.apply(run.runId, { type: 'fail', reason: 'X' }, before.snapshot.revision, supervisor.actorId);
    assert.equal(service.getRun(run.runId, operator).snapshot.state, 'FAILED');

    const findings = service.findings(run.runId, operator);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].key, `run-failed.${run.runId}`);
    assert.equal(findings[0].kind, 'run-failed');
    assert.equal(findings[0].severity, 'error');
    assert.equal(findings[0].fields?.code, 'X');
    assert.equal(findings[0].summary, 'X');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});
