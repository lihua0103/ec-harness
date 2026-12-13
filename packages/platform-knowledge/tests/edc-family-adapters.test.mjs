// TRN-04：具体 EDC 族适配器（rave 第一族、taimei 第二族）字段映射与适用性规则；
// 夹具驱动的一轮一致性训练，全部为合成记录。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  EdcFamilyAdapterError,
  createConcreteAdapterRegistry,
  narrowByEdc,
} from '../lib/applicability/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(readFileSync(join(here, '..', '..', '..', 'fixtures', 'trn-04', 'edc-family-adapter-cases.json'), 'utf8'));

const registry = createConcreteAdapterRegistry();

test('TRN-04: 具体适配器注册表只列已落地族，未落地族与未知族分别拒绝', () => {
  assert.deepEqual(registry.families(), ['rave', 'taimei']);
  assert.equal(registry.adapterFor('Medidata Rave').familyId, 'rave');
  assert.equal(registry.adapterFor(' 太美 ').familyId, 'taimei');
  assert.throws(
    () => registry.adapterFor('veeva'),
    (error) => error.code === 'EDC_FAMILY_UNKNOWN',
  );
  assert.throws(
    () => registry.adapterFor('zelta'),
    (error) => error instanceof EdcFamilyAdapterError && error.code === 'EDC_ADAPTER_NOT_IMPLEMENTED',
  );
});

test('TRN-04: 族特有归一名收拢本族写法，跨族写法仍可被九族注册表识别', () => {
  const taimei = registry.adapterFor('taimei');
  assert.equal(taimei.normalizeFamily(' 太美 EDC '), 'taimei');
  assert.equal(taimei.normalizeFamily('TAIMEI'), 'taimei');
  // 其他族只认九族注册表的规范写法；他族的专有后缀写法不猜。
  assert.equal(taimei.normalizeFamily('Medidata Rave'), 'rave');
  assert.equal(taimei.normalizeFamily('any'), 'any');
  assert.throws(
    () => taimei.normalizeFamily('Rave EDC'),
    (error) => error.code === 'EDC_ADAPTER_FAMILY_VALUE_UNKNOWN',
  );
  assert.throws(
    () => taimei.normalizeFamily('Veeva'),
    (error) => error.code === 'EDC_ADAPTER_FAMILY_VALUE_UNKNOWN',
  );
});

test('TRN-04: taimei 的旧值写出「太美 EDC」时按本族归一后命中（通用收窄会排除）', () => {
  const record = { id: 'rec-legacy', systemName: '太美', 旧系统: '太美 EDC' };
  const project = { edcFamily: 'taimei' };
  // 通用收窄只做字面比较，旧值「太美 edc」不等于规范 id「taimei」→ 排除。
  assert.equal(narrowByEdc({ legacyEdc: '太美 EDC' }, project).applicable, false);
  // 具体适配器先按族归一名收拢，再走同一收窄判定 → 命中。
  const adapted = registry.adapterFor('taimei').narrow([record], project);
  assert.deepEqual(adapted.kept.map((entry) => entry.id), ['rec-legacy']);
  assert.deepEqual(adapted.excluded, []);
});

test('TRN-04: 夹具驱动的一轮训练全部一致（合成记录）', () => {
  const results = fixture.cases.map((entry) => {
    const adapter = registry.adapterFor(entry.family);
    try {
      const { kept, excluded } = adapter.narrow([entry.record], entry.project);
      const keptId = kept.map((record) => record.id);
      const excludedReason = excluded.map((item) => item.reason);
      return {
        id: entry.id,
        pass: keptId.includes(entry.record.id) === entry.expect.kept
          && (entry.expect.kept ? excludedReason.length === 0 : excludedReason[0] === entry.expect.reason),
        actual: keptId.includes(entry.record.id) ? 'kept' : excludedReason[0],
      };
    } catch (error) {
      return {
        id: entry.id,
        pass: error instanceof EdcFamilyAdapterError && error.code === entry.expect.error,
        actual: error.code ?? error.message,
      };
    }
  });
  assert.deepEqual(results.filter((entry) => !entry.pass), []);
  assert.equal(results.length, fixture.cases.length);
});

test('TRN-04: 字段映射报告命中的族内字段与未识别字段', () => {
  const { mapping } = registry.adapterFor('taimei').toApplicabilityCard({
    id: 'rec-map',
    systemName: '太美',
    applicability: ['太美'],
    title: '合成记录',
  });
  assert.deepEqual(mapping, {
    familyField: 'systemName',
    appliesToField: 'applicability',
    legacyField: null,
    unmappedFields: ['title'],
  });
});
