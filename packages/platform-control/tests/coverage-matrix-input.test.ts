/** 覆盖矩阵入参映射：四轴去重升序、同格聚合计数、验证器 ACTIVE 并集、分母按组组合数。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { coverageMatrixInputOf } from '../src/api-data/coverage-matrix-input.js';
import type { CoverageFact } from '../src/api-data/coverage-matrix-input.js';

const fact = (overrides: Partial<CoverageFact> = {}): CoverageFact => ({
  pluginId: 'plugin-a',
  scenarioFamily: 'cohort',
  pageSet: 'EC',
  edcFamily: 'Rave',
  state: 'ACTIVE',
  knowledgeId: 'kn-1',
  validators: [],
  ...overrides,
});

test('没有任何事实时四轴与 facts 都是空数组', () => {
  assert.deepEqual(coverageMatrixInputOf({ facts: [], skipped: 2 }), {
    pluginIds: [], scenarioFamilies: [], pageSets: [], edcFamilies: [], facts: [],
  });
});

test('四轴取事实中出现过的去重值并升序', () => {
  const input = coverageMatrixInputOf({
    facts: [
      fact({ pageSet: 'MR', edcFamily: 'Inform' }),
      fact({ pluginId: 'plugin-b', scenarioFamily: 'admE', pageSet: 'EC', edcFamily: 'Rave' }),
      fact({ pageSet: 'EC', edcFamily: 'Inform' }),
    ],
    skipped: 0,
  });
  assert.deepEqual(input.pluginIds, ['plugin-a', 'plugin-b']);
  assert.deepEqual(input.scenarioFamilies, ['admE', 'cohort']);
  assert.deepEqual(input.pageSets, ['EC', 'MR']);
  assert.deepEqual(input.edcFamilies, ['Inform', 'Rave']);
});

test('同一格多条 ACTIVE 事实：active 计数，验证器取并集去重升序', () => {
  const input = coverageMatrixInputOf({
    facts: [
      fact({ validators: ['schema-check', 'range-check'] }),
      fact({ knowledgeId: 'kn-2', validators: ['range-check', 'unit-check'] }),
    ],
    skipped: 0,
  });
  assert.equal(input.facts?.length, 1);
  assert.deepEqual(input.facts?.[0], {
    pluginId: 'plugin-a', scenarioFamily: 'cohort', pageSet: 'EC', edcFamily: 'Rave',
    active: 2, candidate: 0, validators: ['range-check', 'schema-check', 'unit-check'], denominator: 1,
  });
});

test('同一格混合状态：ACTIVE 与 CANDIDATE 分别计数，验证器只收 ACTIVE 行', () => {
  const input = coverageMatrixInputOf({
    facts: [
      fact({ validators: ['range-check'] }),
      fact({ state: 'CANDIDATE', knowledgeId: 'kn-2', validators: ['ghost-validator'] }),
    ],
    skipped: 0,
  });
  assert.equal(input.facts?.[0].active, 1);
  assert.equal(input.facts?.[0].candidate, 1);
  assert.deepEqual(input.facts?.[0].validators, ['range-check']);
});

test('同一 (插件, 场景族) 跨页集合与 EDC 族：分母为组合数', () => {
  const input = coverageMatrixInputOf({
    facts: [
      fact({ pageSet: 'EC', edcFamily: 'Rave' }),
      fact({ pageSet: 'FEC', edcFamily: 'Rave' }),
      fact({ pageSet: 'FEC', edcFamily: 'Inform', state: 'CANDIDATE' }),
    ],
    skipped: 0,
  });
  assert.equal(input.facts?.length, 3);
  for (const cell of input.facts ?? []) assert.equal(cell.denominator, 4); // 2 页集合 × 2 EDC 族
});

test('不同 (插件, 场景族) 各自算分母', () => {
  const input = coverageMatrixInputOf({
    facts: [
      fact({ pluginId: 'plugin-a', scenarioFamily: 'cohort', pageSet: 'EC', edcFamily: 'Rave' }),
      fact({ pluginId: 'plugin-b', scenarioFamily: 'cohort', pageSet: 'EC', edcFamily: 'Rave' }),
      fact({ pluginId: 'plugin-b', scenarioFamily: 'cohort', pageSet: 'FEC', edcFamily: 'Rave' }),
    ],
    skipped: 0,
  });
  assert.equal(input.facts?.[0].denominator, 1);
  assert.equal(input.facts?.[1].denominator, 2);
});

test('单元没有 ACTIVE 行时不给验证器', () => {
  const input = coverageMatrixInputOf({
    facts: [fact({ state: 'CANDIDATE', validators: ['range-check'] })],
    skipped: 0,
  });
  const cell = input.facts?.[0];
  assert.equal(cell?.candidate, 1);
  assert.equal('validators' in (cell ?? {}), false);
});
