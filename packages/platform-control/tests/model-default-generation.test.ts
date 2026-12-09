/** H01-03：模型路由代际——员工偏好仅本人记录；管理员按代际变更默认+审计。
 *
 *  合同（计划 §1/§3/§4）：员工偏好（model.preference）只写本人记录，不改 catalog.defaultSelectionId
 *  与宿主有效配置；管理员（model.default.set，operator 专属）按 expectedGeneration CAS 变更默认、
 *  代际 +1、审计 MODEL_DEFAULT_SET；员工/服务主体无管理权 → 403（PLATFORM_AUTHORIZATION_DENIED）。
 *  全部合成数据。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService } from '../src/service.js';
import { LocalOperatorPolicy } from '../src/policy.js';
import { draft } from './helpers.js';

const operator = { actorId: 'session:admin', kind: 'operator' as const };
const employee = { actorId: 'session:employee', kind: 'operator' as const };
const servicePrincipal = { actorId: 'service:worker', kind: 'service' as const };

async function rig(t: { after: (fn: () => void | Promise<void>) => void }) {
  const root = await mkdtemp(join(tmpdir(), 'model-gen-'));
  t.after(async () => { try { service.close(); } catch { } await rm(root, { recursive: true, force: true }); });
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, new LocalOperatorPolicy(), {
    requireArtifacts: false,
  });
  service.registerApp(draft(), operator);
  service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
  // 两个可用模型条目。
  service.registerModelCatalog({
    catalogId: 'platform.test',
    runtimeBundleDigest: 'b'.repeat(64),
    defaultSelectionId: 'model.deepseek-chat',
    entries: [
      { selectionId: 'model.deepseek-chat', provider: 'deepseek-official', model: 'deepseek-v4', displayName: 'DeepSeek V4', adapter: 'dsh-llm-deepseek', enabled: true, verification: 'provider-declared' },
      { selectionId: 'model.deepseek-pro', provider: 'deepseek-official', model: 'deepseek-v4-pro', displayName: 'DeepSeek V4 Pro', adapter: 'dsh-llm-deepseek', enabled: true, verification: 'provider-declared' },
    ],
  }, operator);
  return { service };
}

test('H01-03：员工偏好只写本人记录——catalog.defaultSelectionId 与 defaultGeneration 不变', async (t) => {
  const { service } = await rig(t);
  const before = service.modelCatalog(operator)!;
  service.setModelPreference('model.deepseek-pro', employee);
  const after = service.modelCatalog(operator)!;
  assert.equal(after.defaultSelectionId, before.defaultSelectionId, 'defaultSelectionId 不变');
  assert.equal(after.defaultGeneration ?? 0, before.defaultGeneration ?? 0, 'defaultGeneration 不变');
  // 员工本人偏好已写。
  const pref = service.modelPreference(employee);
  assert.equal(pref.selectionId, 'model.deepseek-pro');
});

test('H01-03：服务主体（无管理权）setModelDefault → 403，零变更', async (t) => {
  const { service } = await rig(t);
  const before = service.modelCatalog(operator)!;
  assert.throws(
    () => service.setModelDefault('model.deepseek-pro', servicePrincipal, undefined),
    (error: any) => error.code === 'PLATFORM_AUTHORIZATION_DENIED',
  );
  const after = service.modelCatalog(operator)!;
  assert.equal(after.defaultSelectionId, before.defaultSelectionId, '默认不变');
  assert.equal(after.defaultGeneration ?? 0, before.defaultGeneration ?? 0, '代际不变');
});

test('H01-03：管理员 setModelDefault 代际 +1 并审计；代际 CAS 冲突 → 409', async (t) => {
  const { service } = await rig(t);
  const before = service.modelCatalog(operator)!;
  const gen0 = before.defaultGeneration ?? 0;
  const updated = service.setModelDefault('model.deepseek-pro', operator, gen0);
  assert.equal(updated.defaultSelectionId, 'model.deepseek-pro');
  assert.equal(updated.defaultGeneration, gen0 + 1, '代际 +1');
  // 陈旧代际 → 409 语义（MODEL_DEFAULT_GENERATION_STALE）。
  assert.throws(
    () => service.setModelDefault('model.deepseek-chat', operator, gen0),
    (error: any) => error.code === 'MODEL_DEFAULT_GENERATION_STALE',
  );
  // 审计留痕。
  const audits = (service as any).store.auditList?.(0, 50)?.items ?? [];
  assert.ok(audits.some((a: any) => a.action === 'MODEL_DEFAULT_SET'), 'MODEL_DEFAULT_SET 审计存在');
});

test('H01-03：authorizeModelRouteWrite 预检——服务主体 403，operator 通过', async (t) => {
  const { service } = await rig(t);
  assert.throws(
    () => service.authorizeModelRouteWrite(servicePrincipal),
    (error: any) => error.code === 'PLATFORM_AUTHORIZATION_DENIED',
  );
  assert.doesNotThrow(() => service.authorizeModelRouteWrite(operator));
});