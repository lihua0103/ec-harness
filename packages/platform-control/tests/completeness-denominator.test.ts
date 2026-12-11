import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COMPLETENESS_INVALID, completenessOf, readinessOf,
  type CompletenessAxes, type DenominatorSource, type ReadinessCondition, type ReadinessException,
} from '../src/delivery/completeness-denominator.js';

/** 构造四轴：默认全部已知且相互独立，便于各用例只改需要的一轴。 */
const axes = (overrides: Partial<CompletenessAxes> = {}): CompletenessAxes => ({
  receivable: 10,
  received: 4,
  reviewed: 2,
  uncoveredReasons: { 'no-submission': 3, 'out-of-scope': 1 },
  ...overrides,
});

const source: DenominatorSource = 'target-and-source-contract';

/** 构造就绪条件。 */
const condition = (id: string, version: string, met: boolean): ReadinessCondition => ({ id, version, met });

/** 构造获准例外。 */
const exception = (id: string, version: string): ReadinessException => ({ id, version, approvedBy: 'reviewer.clinical' });

test('四轴独立读取：只改已查不影响百分比，只改已收才影响百分比', () => {
  const base = completenessOf(axes(), source);
  const reviewedChanged = completenessOf(axes({ reviewed: 9 }), source);
  const receivedChanged = completenessOf(axes({ received: 5 }), source);
  assert.deepEqual(reviewedChanged, base);
  assert.equal(base.percent, 40);
  assert.equal(receivedChanged.percent, 50);
});

test('未覆盖原因不参与百分比计算，只单独汇总', () => {
  const base = completenessOf(axes(), source);
  const reasonsChanged = completenessOf(axes({ uncoveredReasons: { 'no-submission': 7 } }), source);
  assert.equal(reasonsChanged.percent, base.percent);
  assert.equal(reasonsChanged.uncoveredTotal, 7);
});

test('来源未知时分母与百分比为 null，不当作 100% 也不显示 0%', () => {
  const summary = completenessOf(axes({ received: 10 }), 'unknown');
  assert.equal(summary.denominator, null);
  assert.equal(summary.percent, null);
  assert.equal(summary.complete, false);
});

test('应收为 0 时分母与百分比为 null', () => {
  const summary = completenessOf(axes({ receivable: 0, received: 0 }), source);
  assert.equal(summary.denominator, null);
  assert.equal(summary.percent, null);
  assert.equal(summary.complete, false);
});

test('正常分母按已收除以应收算百分比并保留两位小数', () => {
  assert.equal(completenessOf(axes({ receivable: 8, received: 2 }), source).percent, 25);
  const thirds = completenessOf(axes({ receivable: 3, received: 1 }), source);
  assert.equal(thirds.denominator, 3);
  assert.equal(thirds.percent, 33.33);
});

test('百分比为 100 时 complete 为真，99.x 时为假', () => {
  const full = completenessOf(axes({ receivable: 1000, received: 1000 }), source);
  const nearly = completenessOf(axes({ receivable: 1000, received: 999 }), source);
  assert.equal(full.percent, 100);
  assert.equal(full.complete, true);
  assert.equal(nearly.percent, 99.9);
  assert.equal(nearly.complete, false);
});

test('uncoveredTotal 为各未覆盖原因条数之和', () => {
  const summary = completenessOf(axes({ uncoveredReasons: { a: 2, b: 3, c: 0 } }), source);
  assert.equal(summary.uncoveredTotal, 5);
  assert.equal(completenessOf(axes({ uncoveredReasons: {} }), source).uncoveredTotal, 0);
});

/** 断言抛出以 COMPLETENESS_INVALID: 开头的错误。 */
const assertInvalid = (run: () => unknown): void => {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.ok(
      error.message.startsWith(`${COMPLETENESS_INVALID}:`),
      `错误信息应以 ${COMPLETENESS_INVALID}: 开头，实际为 ${error.message}`,
    );
    return true;
  });
};

test('非法轴与非法来源抛 COMPLETENESS_INVALID', () => {
  for (const bad of [
    axes({ receivable: -1 }),
    axes({ received: 1.5 }),
    axes({ reviewed: Number.NaN }),
    axes({ uncoveredReasons: { 'no-submission': -2 } }),
    axes({ uncoveredReasons: { 'no-submission': 0.5 } }),
  ]) {
    assertInvalid(() => completenessOf(bad, source));
  }
  assertInvalid(() => completenessOf(axes(), 'signed-contract' as DenominatorSource));
});

test('条件全部满足且都带版本时就绪', () => {
  const summary = readinessOf(
    [condition('qc', 'v1', true), condition('approval', 'v2', true)],
    [],
  );
  assert.equal(summary.ready, true);
  assert.deepEqual(summary.unmetConditionIds, []);
  assert.deepEqual(summary.coveredByExceptionIds, []);
  assert.deepEqual(summary.missingVersionIds, []);
});

test('未满足条件被同 id 且带版本的例外覆盖时就绪', () => {
  const summary = readinessOf(
    [condition('qc', 'v1', true), condition('approval', 'v2', false)],
    [exception('approval', 'v2')],
  );
  assert.equal(summary.ready, true);
  assert.deepEqual(summary.coveredByExceptionIds, ['approval']);
  assert.deepEqual(summary.unmetConditionIds, []);
});

test('未满足条件只有同 id 例外才被覆盖，不同 id 的例外无效', () => {
  const summary = readinessOf(
    [condition('approval', 'v2', false)],
    [exception('other', 'v2')],
  );
  assert.equal(summary.ready, false);
  assert.deepEqual(summary.unmetConditionIds, ['approval']);
  assert.deepEqual(summary.coveredByExceptionIds, []);
});

test('条件缺版本时不就绪，且 id 进入 missingVersionIds', () => {
  const summary = readinessOf(
    [condition('qc', 'v1', true), condition('approval', '', false)],
    [exception('approval', 'v2')],
  );
  assert.equal(summary.ready, false);
  assert.deepEqual(summary.missingVersionIds, ['approval']);
});

test('例外缺版本时不就绪，且 id 进入 missingVersionIds', () => {
  const summary = readinessOf(
    [condition('approval', 'v2', false)],
    [exception('approval', '')],
  );
  assert.equal(summary.ready, false);
  assert.deepEqual(summary.missingVersionIds, ['approval']);
  assert.deepEqual(summary.unmetConditionIds, ['approval']);
});
