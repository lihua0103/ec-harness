/** 回答并发：两条连接同时提交同一发现项、同一 expectedRevision 的回答，只有一条落库成功，
 *  另一条得 ISSUE_REVISION_STALE（零写入）；回答表里最终只有一行。全部合成数据与临时目录。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService } from '../src/service.js';
import { PlatformStore } from '../src/store.js';
import { answersForRun, appendAnswer } from '../src/api-data/issue-answer-store.js';
import type { Principal } from '../src/policy.js';
import { draft } from './helpers.js';

const operator: Principal = { actorId: 'dev:issue-concurrency', kind: 'operator' };
const AT = '2026-12-10T00:00:00.000Z';

const isPlatformError = (code: string) => (error: unknown) =>
  error instanceof Error && (error as Error & { code?: unknown }).code === code;

/** 建库并放一条业务复核 A1 发现项；返回库路径，供两条独立连接并发提交。 */
const setup = async (): Promise<{ root: string; path: string; service: PlatformControlService; runId: string }> => {
  const root = await mkdtemp(join(tmpdir(), 'platform-issue-concurrency-'));
  const path = join(root, 'control.sqlite');
  const service = new PlatformControlService(path, null, undefined, { requireArtifacts: false });
  service.registerApp(draft(), operator);
  service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
  const project = service.createProject({ name: '并发合成项目', code: 'SYN-CONC' }, operator);
  const work = service.createWork({
    projectId: project.projectId, appId: 'listing', appVersion: '1.0.0', title: '并发工作',
  }, operator);
  const run = service.createWorkRun(work.workId, { goal: '上报业务复核事项' }, operator);
  const store = (service as unknown as { store: PlatformStore }).store;
  store.findingsReplace(run.runId, [{ key: 'k-1', kind: 'business-review', severity: 'error', summary: '并发复核' }]);
  return { root, path, service, runId: run.runId };
};

test('两个并发回答同一发现项：仅一个成功，另一个 ISSUE_REVISION_STALE，且只落一条答案', async () => {
  const ctx = await setup();
  const first = new PlatformStore(ctx.path);
  const second = new PlatformStore(ctx.path);
  try {
    // 两条连接都在同一轮里提交，谁也不先读到对方的写入：修订号 CAS 由写口自己裁决。
    const submit = (store: PlatformStore, answer: string) => new Promise<string>((resolve) => {
      setImmediate(() => {
        try {
          appendAnswer(store.db, {
            runId: ctx.runId,
            findingKey: 'k-1',
            expectedRevision: 0,
            answer,
            answeredBy: operator.actorId,
            answeredAt: AT,
          });
          resolve('OK');
        } catch (error) {
          resolve(isPlatformError('ISSUE_REVISION_STALE')(error) ? 'ISSUE_REVISION_STALE' : 'UNEXPECTED');
        }
      });
    });
    const outcomes = await Promise.all([submit(first, '第一条'), submit(second, '第二条')]);
    assert.deepEqual([...outcomes].sort(), ['ISSUE_REVISION_STALE', 'OK']);

    const grouped = answersForRun(first.db, ctx.runId);
    assert.equal(grouped['k-1']?.length, 1, '并发回答只落一条');
    assert.equal(grouped['k-1']?.[0].sequence, 1);
  } finally {
    first.close();
    second.close();
    ctx.service.close();
    await rm(ctx.root, { recursive: true, force: true });
  }
});
