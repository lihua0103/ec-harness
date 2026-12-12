/** 批次 2 ORC-05：死锁仲裁范围限一条发现 + 候选修订只改发现位置、未涉部分与原版本一致、
 *  复核回执绑新工件。内核用例覆盖判定，服务用例只打真实入口并核对留痕与审计。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService, type RunExecutor, type RunLaunch, type RunOutcome } from '../src/service.js';
import { PlatformError } from '../src/registry.js';
import type { Principal } from '../src/policy.js';
import { arbitrateOneFinding } from '../src/review/arbitration-scope.js';
import { bindRevisionReceipt, verifyRevisionScope } from '../src/review/revision-scope.js';
import { draft } from './helpers.js';

const operator: Principal = { actorId: 'session:orc05', kind: 'operator' };
const supervisor: Principal = { actorId: 'service:orc05', kind: 'service' };

const codeOf = (action: () => unknown): string => {
  try {
    action();
  } catch (error) {
    assert.ok(error instanceof PlatformError);
    return error.code;
  }
  throw new Error('expected PlatformError');
};

class DeadlockExecutor implements RunExecutor {
  readonly kind = 'b2-orc05-deadlock';
  async dispatch(input: { launchId?: string; fencingToken?: number }): Promise<RunLaunch> {
    const outcome: RunOutcome = {
      status: 'succeeded',
      exitProven: true,
      cleanedUp: true,
      finishReason: 'completed',
      descendantsDone: true,
      consumedThrough: 1,
      findings: [
        {
          key: 'DVP.R07',
          kind: 'issue',
          severity: 'error',
          summary: '规则 7 的判定双方各执一词',
          escalationLevel: 'producer-reviewer-deadlock',
        },
        {
          key: 'DVP.R09',
          kind: 'issue',
          severity: 'warning',
          summary: '规则 9 表述不清',
          escalationLevel: 'producer-reviewer-deadlock',
        },
      ],
    };
    return {
      launchId: input.launchId ?? 'launch-orc05',
      fencingToken: input.fencingToken ?? 1,
      outcome: Promise.resolve(outcome),
    };
  }
  async cancel(): Promise<boolean> {
    return true;
  }
}

const waitForTerminal = async (service: PlatformControlService, runId: string): Promise<void> => {
  for (let attempt = 0; attempt < 300; attempt++) {
    const state = service.getRun(runId, operator).snapshot.state;
    if (state === 'SUCCEEDED') return;
    assert.ok(!['FAILED', 'CANCELLED', 'UNKNOWN'].includes(state), `unexpected run state: ${state}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('run did not succeed');
};

test('ORC-05: 仲裁一次只裁一条发现，越界/多裁/无证据都拒绝', () => {
  const ruled = arbitrateOneFinding({
    pending: ['A', 'B'],
    arbitrated: [{ findingKey: 'A', verdict: 'producer', evidenceRefs: ['spec#L10'] }],
  });
  assert.deepEqual(ruled, {
    ruledKey: 'A', verdict: 'producer', evidenceRefs: ['spec#L10'], remaining: ['B'],
  });
  assert.equal(codeOf(() => arbitrateOneFinding({
    pending: ['A', 'B'],
    arbitrated: [
      { findingKey: 'A', verdict: 'producer', evidenceRefs: ['r'] },
      { findingKey: 'B', verdict: 'reviewer', evidenceRefs: ['r'] },
    ],
  })), 'ARBITRATION_SCOPE_VIOLATION');
  assert.equal(codeOf(() => arbitrateOneFinding({
    pending: ['A', 'B'],
    arbitrated: [{ findingKey: 'C', verdict: 'producer', evidenceRefs: ['r'] }],
  })), 'ARBITRATION_SCOPE_VIOLATION');
  assert.equal(codeOf(() => arbitrateOneFinding({
    pending: ['A'],
    arbitrated: [{ findingKey: 'A', verdict: 'producer', evidenceRefs: [] }],
  })), 'ARBITRATION_EVIDENCE_REQUIRED');
  assert.equal(codeOf(() => arbitrateOneFinding({ pending: [], arbitrated: [] })), 'ARBITRATION_NO_PENDING');
});

test('ORC-05: 修订只改发现位置，未涉部分不一致或发现未改都拒绝', () => {
  const originalLines = ['头', '旧规则7', '中间', '尾'];
  const revisedLines = ['头', '新规则7', '中间', '尾'];
  const result = verifyRevisionScope({
    originalLines,
    revisedLines,
    changes: [{ findingKey: 'DVP.R07', originalRange: { from: 2, to: 2 }, revisedRange: { from: 2, to: 2 } }],
    changeNote: '按发现修订规则 7',
  });
  assert.equal(result.ok, true);
  assert.equal(result.changedLines, 1);
  assert.equal(codeOf(() => verifyRevisionScope({
    originalLines,
    revisedLines: ['头', '新规则7', '中间被顺手改了', '尾'],
    changes: [{ findingKey: 'DVP.R07', originalRange: { from: 2, to: 2 }, revisedRange: { from: 2, to: 2 } }],
    changeNote: '按发现修订规则 7',
  })), 'REVISION_SCOPE_VIOLATION');
  assert.equal(codeOf(() => verifyRevisionScope({
    originalLines,
    revisedLines: originalLines,
    changes: [{ findingKey: 'DVP.R07', originalRange: { from: 2, to: 2 }, revisedRange: { from: 2, to: 2 } }],
    changeNote: '按发现修订规则 7',
  })), 'REVISION_UNCHANGED_FINDING');
  assert.equal(codeOf(() => verifyRevisionScope({
    originalLines,
    revisedLines,
    changes: [{ findingKey: 'DVP.R07', originalRange: { from: 2, to: 9 }, revisedRange: { from: 2, to: 2 } }],
    changeNote: '按发现修订规则 7',
  })), 'REVISION_RANGE_INVALID');
  assert.equal(codeOf(() => verifyRevisionScope({
    originalLines, revisedLines, changes: [], changeNote: '说明',
  })), 'REVISION_FINDINGS_REQUIRED');
  assert.equal(codeOf(() => verifyRevisionScope({
    originalLines,
    revisedLines,
    changes: [{ findingKey: 'DVP.R07', originalRange: { from: 2, to: 2 }, revisedRange: { from: 2, to: 2 } }],
    changeNote: ' ',
  })), 'REVISION_CHANGE_NOTE_REQUIRED');
});

test('ORC-05: 回执必须通过并绑到新修订的引用与摘要', () => {
  const digestOld = 'a'.repeat(64);
  const digestNew = 'b'.repeat(64);
  bindRevisionReceipt({
    revisedRef: 'dvp@rev2',
    revisedDigest: digestNew,
    receipt: { artifactRef: 'dvp@rev2', artifactDigest: digestNew, verdict: 'passed' },
  });
  assert.equal(codeOf(() => bindRevisionReceipt({
    revisedRef: 'dvp@rev2',
    revisedDigest: digestNew,
    receipt: { artifactRef: 'dvp@rev1', artifactDigest: digestOld, verdict: 'passed' },
  })), 'REVISION_RECEIPT_MISMATCH');
  assert.equal(codeOf(() => bindRevisionReceipt({
    revisedRef: 'dvp@rev2',
    revisedDigest: digestNew,
    receipt: { artifactRef: 'dvp@rev2', artifactDigest: digestNew, verdict: 'failed' },
  })), 'REVISION_RECEIPT_MISMATCH');
});

test('ORC-05: 服务仲裁落留痕、修订校验过账并留审计', async () => {
  const root = await mkdtemp(join(tmpdir(), 'b2-orc05-'));
  const service = new PlatformControlService(
    join(root, 'control.sqlite'),
    new DeadlockExecutor(),
    undefined,
    { requireArtifacts: false },
  );
  try {
    service.registerApp(draft(), operator);
    service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
    const work = service.createWork(
      { projectId: 'SYN-B2', appId: 'listing', appVersion: '1.0.0', title: '修订回流' },
      operator,
    );
    const run = service.createWorkRun(work.workId, { goal: '产出待裁发现' }, operator);
    await service.dispatchRun(run.runId, run.snapshot.revision, supervisor);
    await waitForTerminal(service, run.runId);
    const arbitration = service.arbitrateDeadlockFinding(run.runId, {
      findingKey: 'DVP.R07',
      verdict: 'producer',
      evidenceRefs: ['spec#L10'],
    }, operator);
    assert.equal(arbitration.ruledKey, 'DVP.R07');
    assert.deepEqual(arbitration.remaining, ['DVP.R09']);
    assert.equal(service.deadlockArbitrations(run.runId, operator).length, 1);
    assert.ok(service.audit(0, 100, operator).items.some((item) => item.action === 'DEADLOCK_ARBITRATION_RULED'));
    // 范围限一条：再裁第二条已不在待裁清单（第一条已裁掉，剩余 R09 可裁一次）。
    const second = service.arbitrateDeadlockFinding(run.runId, {
      findingKey: 'DVP.R09', verdict: 'reviewer', evidenceRefs: ['spec#L22'],
    }, operator);
    assert.deepEqual(second.remaining, []);
    const verified = service.verifyRevision(run.runId, {
      findingKeys: ['DVP.R07'],
      original: { ref: 'dvp@rev1', digest: '1'.repeat(64), lines: ['头', '旧规则7', '尾'] },
      revised: { ref: 'dvp@rev2', digest: '2'.repeat(64), lines: ['头', '新规则7', '尾'] },
      changes: [{ findingKey: 'DVP.R07', originalRange: { from: 2, to: 2 }, revisedRange: { from: 2, to: 2 } }],
      changeNote: '按发现修订规则 7',
      receipt: { artifactRef: 'dvp@rev2', artifactDigest: '2'.repeat(64), verdict: 'passed' },
    }, operator);
    assert.equal(verified.changedLines, 1);
    assert.ok(service.audit(0, 100, operator).items.some((item) => item.action === 'REVISION_VERIFIED'));
    const row = service.database.prepare('SELECT revised_ref, changed_lines FROM revision_verifications WHERE verification_id=?')
      .get(verified.verificationId);
    assert.equal(String(row?.revised_ref), 'dvp@rev2');
    assert.equal(Number(row?.changed_lines), 1);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});
