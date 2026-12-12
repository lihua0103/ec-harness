// TRN-04：EDC 适配器契约回归——九族注册表、zelta 第二族、未知族拒绝、按族收窄、档案/上下文解析。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EDC_FAMILIES_V1,
  createEdcAdapterRegistry,
} from '../lib/applicability/index.js';
import { resolveNarrowingContext } from '../lib/applicability/profile-guard.js';

const throwsCode = (fn, code) => {
  assert.throws(fn, (error) => error.code === code);
};

const high = (value) => ({ value, confidence: 'high', evidence: [{ kind: 'protocol', locator: 'p.1', digest: 'digest-1' }] });
const low = (value) => ({ value, confidence: 'low', evidence: [] });
const profile = (edcFamily) => ({
  edcFamily,
  edcVersion: high('v1'),
  studyType: high('interventional'),
  phase: high('II'),
  design: high('parallel'),
  visitStructureSummary: high('V1-V6'),
  therapeuticArea: high('oncology'),
  deliveryLanguage: high('zh-CN'),
  protocolVersion: high('proto-1'),
  alsVersion: high('als-1'),
});

const cards = () => [
  { id: 'rave-only', appliesTo: { edcFamilies: ['rave'] } },
  { id: 'zelta-only', appliesTo: { edcFamilies: ['zelta'] } },
  { id: 'wildcard', appliesTo: { edcFamilies: ['any'] } },
];

test('TRN-04: families() 列出 KNW-02 九族且含第二族 zelta', () => {
  const registry = createEdcAdapterRegistry();
  assert.deepEqual(registry.families(), EDC_FAMILIES_V1.map((family) => family.id));
  assert.equal(registry.families().length, 9);
  assert.equal(registry.families().includes('zelta'), true);
});

test('TRN-04: adapterFor 归一 id/别名/大小写，并绑定族名', () => {
  const registry = createEdcAdapterRegistry();
  const zelta = registry.adapterFor('zelta');
  assert.equal(zelta.familyId, 'zelta');
  assert.deepEqual(zelta.names, { zh: 'Zelta', en: 'Zelta' });
  assert.equal(zelta.normalizeFamily(' ZELTA '), 'zelta');
  assert.equal(registry.adapterFor('Medidata Rave').familyId, 'rave');
  assert.equal(registry.adapterFor(' 太美 ').familyId, 'taimei');
});

test('TRN-04: 未知族按 EDC_FAMILY_UNKNOWN 拒绝', () => {
  const registry = createEdcAdapterRegistry();
  throwsCode(() => registry.adapterFor('zelta-edc'), 'EDC_FAMILY_UNKNOWN');
  throwsCode(() => registry.adapterFor('veeva'), 'EDC_FAMILY_UNKNOWN');
  throwsCode(() => registry.adapterFor('zelta').normalizeFamily('veeva'), 'EDC_FAMILY_UNKNOWN');
});

test('TRN-04: narrow 按族过滤，通配保留、他族排除', () => {
  const result = createEdcAdapterRegistry().adapterFor('zelta').narrow(cards(), { edcFamily: 'zelta' });
  assert.deepEqual(result.kept.map((card) => card.id), ['zelta-only', 'wildcard']);
  assert.deepEqual(result.excluded.map((entry) => [entry.record.id, entry.reason]), [['rave-only', 'EDC_NOT_APPLICABLE']]);
});

test('TRN-04: adapterForProfile 走档案（高置信族），低置信与空上下文返回 null', () => {
  const registry = createEdcAdapterRegistry();
  const zeltaProfile = profile(high('zelta'));
  assert.deepEqual(resolveNarrowingContext(zeltaProfile, {}), { edcFamily: 'zelta' });
  assert.equal(registry.adapterForProfile(zeltaProfile, {}).familyId, 'zelta');
  assert.equal(registry.adapterForProfile(profile(low('zelta')), {}), null);
  assert.equal(registry.adapterForProfile(null, {}), null);
  assert.equal(registry.adapterForProfile(null, { edc: 'rave' }).familyId, 'rave');
});
