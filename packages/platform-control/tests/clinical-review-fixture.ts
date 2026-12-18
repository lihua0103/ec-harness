/** 合成目录与封存工件，供企业业务复核及撤回测试共同使用。仅在临时测试库生效。 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { EnterpriseClinicalPolicy } from '../src/identity/enterprise-clinical-policy.js';
import type { Principal } from '../src/policy.js';
import type { PlatformControlService, RunExecutor } from '../src/service.js';
import type { DeliveryManifest, RunRecord } from '../src/store.js';

export function reviewDirectory(author: Principal, projectId: string) {
  const reviewer: Principal = { ...author, actorId: 'user:synthetic-independent-qc', role: 'qc' };
  const tenant = { orgId: author.orgId!, region: author.region! };
  const policy = new EnterpriseClinicalPolicy({ ...tenant, intervalMs: 60_000 });
  const capturedAt = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 120_000).toISOString();
  const member = (user: Principal, ...clinicalRoles: string[]) => ({
    state: 'active', subjectId: user.actorId, clinicalRoles, effectiveAt: capturedAt, expiresAt,
  });
  policy.sync({ ...tenant, source: 'synthetic', capturedAt, projects: [{
    projectId, members: [member(author, 'clinical.dm', 'clinical.qc'), member(reviewer, 'clinical.qc')],
  }] });
  return { policy, reviewer };
}

export function reviewExecutor(root: string): RunExecutor {
  return {
    kind: 'synthetic-review',
    async dispatch({ launchId, fencingToken }) {
      const sourcePath = join(root, 'source.csv');
      const data = 'SYN-001,independent-review';
      const digest = createHash('sha256').update(data).digest('hex');
      await writeFile(sourcePath, data);
      return {
        launchId: launchId!, fencingToken: fencingToken!,
        outcome: Promise.resolve({
          status: 'succeeded' as const, exitProven: true, cleanedUp: true, finishReason: 'completed' as const,
          descendantsDone: true, consumedThrough: 1, artifacts: [{ name: 'report.csv', bytes: data.length, digest, sourcePath }],
        }),
      };
    },
    async cancel() { return true; },
  };
}

/** 撤回用例需要固定包 ID 和收件人。先跑真实封存和分人裁决，再由用例补包层字段。 */
export async function reviewedManifest(
  service: PlatformControlService, run: RunRecord, author: Principal, reviewer: Principal,
): Promise<DeliveryManifest> {
  const { runId, appId, appVersion } = run;
  await service.dispatchRun(runId, run.snapshot.revision, { kind: 'service', actorId: 'service:synthetic' });
  for (let i = 0; i < 200; i++) {
    if (service.getRun(runId, author).snapshot.state === 'SUCCEEDED') break;
    await delay(10);
  }
  assert.equal(service.getRun(runId, author).snapshot.state, 'SUCCEEDED');
  const request = service.requestReview(runId, author);
  const { reviewId, updatedAt, state } = service.recordReviewDecision(
    request.reviewId, 'APPROVED', undefined, request.revision, request.deliverable!.manifestDigest, reviewer,
  );
  assert.equal(state, 'APPROVED');
  return { runId, appId, appVersion, artifacts: request.deliverable!.manifest.artifacts, review: { reviewId, updatedAt, state } };
}
