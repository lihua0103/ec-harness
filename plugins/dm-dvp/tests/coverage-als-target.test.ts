/** A01-02 r10-I4C：ALS 实际动作目标物化回归（coverage 模块）。
 *  主控裁决：materializeUniversalRules 第二参传实际 dateWindows；仅 source='ALS' 的 DATE_WINDOW
 *  锚点按归一 ref 匹配唯一窗口并以真实 actionTarget 定物化目标（start/end 任一合法、方向不动）；
 *  有源但缺动作/未核/歧义/端点不符结构化拒（COVERAGE_MANIFEST_INVALID + reason=ALS_TARGET_*），
 *  不准默认、不静默修错；TEMPORAL 显式 field 不被自动替换，仅校验一致；非 ALS 同 ref 不串；
 *  历史无第二参调用默认 start，完全兼容。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCoverageManifest, materializeUniversalRules, type CoverageManifest } from '../src/coverage.js';
import type { AlsDateWindow } from '../src/als-date-window.js';

const DATE_WINDOW_PATTERN = {
  kind: 'DATE_WINDOW', start: 'E1.F1.ITEMA', end: 'E2.F2.ITEMB',
  min: 1, max: 28, minInclusive: true, maxInclusive: true,
};
const alsAnchor = (anchorId: string, ref: string, source = 'ALS', pattern: Record<string, unknown> = DATE_WINDOW_PATTERN) => ({
  anchorId, page: 'EditChecks', source, ref, title: `窗 ${anchorId}`, pattern,
});
const manifestOf = (anchors: unknown[]): CoverageManifest =>
  parseCoverageManifest({ schemaVersion: 1, kind: 'dvp-coverage-manifest', anchors });
const win = (over: Partial<AlsDateWindow> & { ref: string; sourceRow?: number }): AlsDateWindow =>
  ({ sourceRow: 2, ...over } as AlsDateWindow);
const throwsTarget = (fn: () => unknown, reason: string) => {
  assert.throws(fn, (e: unknown) => e instanceof Error && 'code' in e
    && (e as { code: string }).code === 'COVERAGE_MANIFEST_INVALID'
    && (e as Error).message.includes(`reason=${reason}`),
  `应 COVERAGE_MANIFEST_INVALID reason=${reason}`);
};

test('ALS 窗 actionTarget 命中 start 端点：物化目标=start、另一端=relatedFields，方向/logic 与历史默认一致', () => {
  const manifest = manifestOf([alsAnchor('W1', 'CHK1')]);
  const windows = [win({ ref: 'CHK1', actionTarget: 'E1.F1.ITEMA' })];
  const legacy = materializeUniversalRules(manifest);
  const rules = materializeUniversalRules(manifest, windows).rules;
  assert.equal(rules.length, 1);
  assert.equal(rules[0]!.targetField, 'E1.F1.ITEMA');
  assert.deepEqual(rules[0]!.relatedFields, ['E2.F2.ITEMB']);
  assert.equal(rules[0]!.logic, legacy.rules[0]!.logic, '方向不动：logic 与无源历史物化完全一致');
});

test('ALS 窗 actionTarget 命中 end 端点：物化目标=end、relatedFields 取 start；大小写归一匹配', () => {
  const manifest = manifestOf([alsAnchor('W1', 'CHK1')]);
  const rules = materializeUniversalRules(manifest, [win({ ref: 'CHK1', actionTarget: 'e2.f2.itemb' })]).rules;
  assert.equal(rules[0]!.targetField, 'E2.F2.ITEMB');
  assert.deepEqual(rules[0]!.relatedFields, ['E1.F1.ITEMA']);
  assert.equal(rules[0]!.logic, materializeUniversalRules(manifest).rules[0]!.logic);
});

test('有源但未核（窗口 reason 非空或缺 actionTarget）结构化拒 ALS_TARGET_UNVERIFIED，不默认', () => {
  const manifest = manifestOf([alsAnchor('W1', 'CHK1')]);
  throwsTarget(() => materializeUniversalRules(manifest, [win({ ref: 'CHK1', sourceRow: 5, reason: 'ACTION_MISSING:无对应 OpenQuery 动作' })]), 'ALS_TARGET_UNVERIFIED');
  throwsTarget(() => materializeUniversalRules(manifest, [win({ ref: 'CHK1', sourceRow: 5 })]), 'ALS_TARGET_UNVERIFIED');
});

test('有源但动作目标不是窗口端点 → ALS_TARGET_MISMATCH；同 ref 两窗 → ALS_TARGET_AMBIGUOUS；无窗 → ALS_TARGET_NO_WINDOW', () => {
  const manifest = manifestOf([alsAnchor('W1', 'CHK1')]);
  throwsTarget(() => materializeUniversalRules(manifest, [win({ ref: 'CHK1', sourceRow: 7, actionTarget: 'E9.F9.ITEMZ' })]), 'ALS_TARGET_MISMATCH');
  throwsTarget(() => materializeUniversalRules(manifest, [
    win({ ref: 'CHK1', sourceRow: 3, actionTarget: 'E1.F1.ITEMA' }),
    win({ ref: 'CHK1', sourceRow: 9, actionTarget: 'E2.F2.ITEMB' }),
  ]), 'ALS_TARGET_AMBIGUOUS');
  throwsTarget(() => materializeUniversalRules(manifest, [win({ ref: 'OTHER', actionTarget: 'E1.F1.ITEMA' })]), 'ALS_TARGET_NO_WINDOW');
});

test('非 ALS 锚点同 ref 不串匹配：PROTOCOL 锚点默认 start，不被 ALS 窗目标改写、不拒', () => {
  const manifest = manifestOf([alsAnchor('P1', 'CHK1', 'PROTOCOL')]);
  const rules = materializeUniversalRules(manifest, [win({ ref: 'CHK1', actionTarget: 'E2.F2.ITEMB' })]).rules;
  assert.equal(rules[0]!.targetField, 'E1.F1.ITEMA', '默认 start，不受 ALS 窗影响');
  assert.deepEqual(rules[0]!.relatedFields, ['E2.F2.ITEMB']);
});

test('历史兼容：第二参缺省时 ALS 锚点也走默认 start（不要求窗证据），行为与旧版一致', () => {
  const manifest = manifestOf([alsAnchor('W1', 'CHK1')]);
  const rules = materializeUniversalRules(manifest).rules;
  assert.equal(rules[0]!.targetField, 'E1.F1.ITEMA');
  assert.deepEqual(rules[0]!.relatedFields, ['E2.F2.ITEMB']);
});

test('TEMPORAL：ALS 窗目标与显式 field 一致即通过且 field 不被替换；不符拒 MISMATCH；未核窗拒 UNVERIFIED', () => {
  const temporalPattern = { kind: 'TEMPORAL', field: 'E1.F1.ITEMA', temporal: { kind: 'order', left: 'E1.F1.ITEMA', right: 'E2.F2.ITEMB', op: '<' } };
  const manifest = manifestOf([alsAnchor('T1', 'CHK1', 'ALS', temporalPattern)]);
  const rules = materializeUniversalRules(manifest, [win({ ref: 'CHK1', actionTarget: 'E1.F1.ITEMA' })]).rules;
  assert.equal(rules[0]!.targetField, 'E1.F1.ITEMA', '显式 field 不被自动替换');
  throwsTarget(() => materializeUniversalRules(manifest, [win({ ref: 'CHK1', actionTarget: 'E2.F2.ITEMB' })]), 'ALS_TARGET_MISMATCH');
  throwsTarget(() => materializeUniversalRules(manifest, [win({ ref: 'CHK1', sourceRow: 4, reason: 'ACTION_AMBIGUOUS:openquery=2' })]), 'ALS_TARGET_UNVERIFIED');
});

test('TEMPORAL 非 ALS 锚点（UNIVERSAL）同 ref 不串：显式 field 直接物化，不校验 ALS 窗', () => {
  const temporalPattern = { kind: 'TEMPORAL', field: 'E1.F1.ITEMA', temporal: { kind: 'order', left: 'E1.F1.ITEMA', right: 'E2.F2.ITEMB', op: '<' } };
  const manifest = manifestOf([alsAnchor('T1', 'CHK1', 'UNIVERSAL', temporalPattern)]);
  const rules = materializeUniversalRules(manifest, [win({ ref: 'CHK1', actionTarget: 'E9.F9.ITEMZ' })]).rules;
  assert.equal(rules[0]!.targetField, 'E1.F1.ITEMA');
});
