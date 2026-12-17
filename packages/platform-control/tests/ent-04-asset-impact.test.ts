/** ENT-04：资产退役/换版的影响清单逐项处置。
 *  - 在途 Run 发停止请求（不是只拦新派发）；
 *  - 进程内缓存真的清空；
 *  - 应用级影响记「待重做」，每个清单项一行动作，整批一条审计。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService } from '../src/service.js';
import type { Principal } from '../src/policy.js';
import { PlatformError } from '../src/registry.js';
import type { PgConnection } from '../src/pg/pg-connection.js';
import { registerProcessCache } from '../src/cache-registry.js';
import { parseAssetImpact } from '../src/enterprise/asset-impact.js';
import { draft } from './helpers.js';

const operator: Principal = { actorId: 'session:ent04', kind: 'operator' };

test('ENT-04：影响清单形状非法时拒绝登记（非法 kind / 非数组 / 空 id）', () => {
  assert.throws(() => parseAssetImpact('{"a":1}'), (error: unknown) =>
    error instanceof PlatformError && error.code === 'ASSET_IMPACT_INVALID');
  assert.throws(() => parseAssetImpact('["unknown:x"]'), (error: unknown) =>
    error instanceof PlatformError && error.code === 'ASSET_IMPACT_INVALID');
  assert.throws(() => parseAssetImpact('["run:"]'), (error: unknown) =>
    error instanceof PlatformError && error.code === 'ASSET_IMPACT_INVALID');
  assert.deepEqual(parseAssetImpact('["run:r1","cache:binding","app:qa"]').map((item) => item.kind), ['run', 'cache', 'app']);
});

test('ENT-04：退役资产时逐项处置——停止在途 Run、清缓存、记待重做', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ent04-asset-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, undefined, {
    requireArtifacts: false,
  });
  try {
    service.registerApp(draft('ec.ent04'), operator);
    service.setDefaultRelease('ec.ent04', '1.0.0', { expectedRevision: null }, operator);
    const work = service.createWork(
      { projectId: 'SYN-ENT04', appId: 'ec.ent04', appVersion: '1.0.0', title: '受影响工作' },
      operator,
    );
    const run = service.createWorkRun(work.workId, { goal: '在途' }, operator);
    let cacheCleared = 0;
    registerProcessCache(() => { cacheCleared += 1; });

    const asset = service.registerAsset({
      assetId: 'tool.ent04',
      assetType: 'TOOL',
      version: '1.0.0',
      digest: 'd'.repeat(64),
      owner: 'ops',
      purpose: '合成清单',
      source: 'vendor-x',
      region: 'cn-north',
      provider: 'vendor-x',
      dependencies: '[]',
      evaluation: '{"score":0.9}',
      impact: JSON.stringify([`run:${run.runId}`, 'cache:binding', 'app:qa']),
    }, operator);
    assert.equal(asset.status, 'DRAFT');
    service.approveAsset('tool.ent04', operator);

    const retired = await service.retireAsset('tool.ent04', operator);
    assert.equal(retired.asset.status, 'RETIRED');
    assert.deepEqual(
      retired.actions.map((action) => [action.kind, action.disposition, action.status]),
      [['run', 'STOP_REQUESTED', 'APPLIED'], ['cache', 'CACHE_CLEARED', 'APPLIED'], ['app', 'REDO_REQUIRED', 'APPLIED']],
    );
    assert.ok(cacheCleared >= 1, '缓存清空真的执行了');
    assert.equal(service.getRun(run.runId, operator).snapshot.cancelRequested, true, '在途 Run 收到停止请求');
    assert.deepEqual(
      service.assetImpactActions('tool.ent04', operator).map((action) => action.impactRef),
      ['app:qa', 'cache:binding', `run:${run.runId}`],
      '动作行按清单原文可逐项核对',
    );
    const audit = (service as unknown as { store: { db: PgConnection } }).store.db
      .prepare("SELECT details FROM audit_events WHERE action='ASSET_RETIRED' AND target='tool.ent04'").get() as
      { details?: string } | undefined;
    assert.ok(audit?.details !== undefined && audit.details.includes('STOP_REQUESTED'));
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});
