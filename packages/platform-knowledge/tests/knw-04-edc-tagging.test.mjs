/** KNW-04（02:212）：沉淀时写入源 EDC——edc 标签与 appliesTo 只从 Run 绑定带入，kind 可为 edc_method。
 *
 *  验收要点「一条 EDC 相关经验落库后 edc 标签非空（现 edc 恒空）」。
 *  这里两条证据：纯函数按绑定归一（含去空白/小写/去重/保序），以及 KnowledgeService.capture
 *  真实落库后读回的 kind=edc_method 且 edc 非空；空绑定仍写空标签（不伪造）。全部合成数据。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService } from '../src/service.ts';
import { edcTagsFromBinding } from '../src/learning/edc-tagging.ts';
import { safeChecker, safeSeed } from './fixtures/safe-catalogue.mjs';

const rig = (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pk-knw04-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), { safetyChecker: safeChecker });
  t.after(() => { service.close(); rmSync(root, { recursive: true, force: true }); });
  return service;
};

const tenant = { pluginId: 'dm-dvp', orgId: 'org-a', region: 'cn' };

test('edcTagsFromBinding: 绑定 EDC 归一为小写去重标签，kind=edc_method', () => {
  const tags = edcTagsFromBinding({ edc: [' Medidata-Rave ', 'medidata-rave', 'Veeva'], edcFamilies: ['Rave'] });
  assert.deepEqual(tags.edc, ['medidata-rave', 'veeva', 'rave'], '小写、去重、保序');
  assert.equal(tags.kind, 'edc_method');
});

test('edcTagsFromBinding: appliesTo 落成 edc:/page: 前缀形态', () => {
  const tags = edcTagsFromBinding({ appliesTo: { edcFamilies: ['Rave'], pageSet: ['Visits'] } });
  assert.deepEqual(tags.appliesTo, ['edc:rave', 'page:visits']);
  assert.equal(tags.kind, 'edc_method');
});

test('edcTagsFromBinding: 空绑定不伪造标签与 kind', () => {
  assert.deepEqual(edcTagsFromBinding(undefined), { edc: [], appliesTo: [] });
  assert.equal(edcTagsFromBinding({}).kind, undefined);
});

test('capture: EDC 相关经验落库后 edc 非空且 kind=edc_method', (t) => {
  const service = rig(t);
  const record = service.capture(
    { ...tenant, edc: 'medidata-rave', appliesTo: { edcFamilies: ['rave'], pageSet: ['visits'] } },
    safeSeed('k.knw04.edc', 'generic'),
  );
  assert.equal(record.kind, 'edc_method');
  assert.deepEqual(record.edc, ['medidata-rave', 'rave'], 'edc 与绑定族取并集');
  assert.ok(record.preconditions.includes('edc:rave') && record.preconditions.includes('page:visits'), 'appliesTo 落库');
  assert.deepEqual(service.get(tenant, 'k.knw04.edc').edc, ['medidata-rave', 'rave'], '读回非空');
});

test('capture: 无 EDC 绑定时保持 technical_method 且 edc 为空', (t) => {
  const service = rig(t);
  const record = service.capture(tenant, safeSeed('k.knw04.plain', 'generic'));
  assert.equal(record.kind, 'technical_method');
  assert.deepEqual(record.edc, []);
});

test('capture: 非白名单捕获上下文键仍拒绝', (t) => {
  const service = rig(t);
  assert.throws(
    () => service.capture({ ...tenant, body: 'x' }, safeSeed('k.knw04.bad', 'generic')),
    /KNOWLEDGE_SAFE_SHAPE_INVALID/,
  );
});
