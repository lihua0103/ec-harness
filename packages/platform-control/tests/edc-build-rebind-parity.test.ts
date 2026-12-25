/** REV-DSH r3-C CR05：EDC 插件与平台控制面两份 ALS 部分重绑规则一致性（同一脱敏场景、双包各走公开入口）。
 *  本文件只走 PC 公共规则入口 `validateAlsPartialRebind`（不跨包引用插件源码，见 PC TS2307 约定）；
 *  同一场景在插件包的公开入口（工具 execute）结论由 plugins/edc-build/tests/source-tool-integration.test.ts 覆盖，
 *  两包对同一场景必须得出一致结论：仅目标字段重绑、非目标字段绑定/引用计数/旧条目摘要不变；
 *  越界重绑、改写旧条目、空补丁一律拒绝。全部合成夹具。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  edcCanonicalJson,
  validateAlsPartialRebind,
  type AlsDictionary,
  type AlsPartialRebindPatch,
} from '../src/scenarios/edc-build-roles.ts';

const dictA = { entryId: 'DICT_A', values: ['MILD', 'MODERATE'] };
const dictB = { entryId: 'DICT_B', values: ['YES'] };
const dictAV2 = { entryId: 'DICT_A_V2', values: ['MILD', 'MODERATE', 'SEVERE'] };
const bindingsBefore = { F1: 'DICT_A', F2: 'DICT_A', F3: 'DICT_B' };

const beforeDictionary: AlsDictionary = { entries: [dictA, dictB] };
/** 与插件包同场景的正向产物：仅新增 DICT_A_V2 并重绑 F1；旧条目与非目标字段原样。 */
const afterDictionaryPositive: AlsDictionary = { entries: [dictA, dictB, dictAV2] };
const bindingsAfterPositive = { F1: 'DICT_A_V2', F2: 'DICT_A', F3: 'DICT_B' };

const positivePatch: AlsPartialRebindPatch = {
  changedFields: ['F1'],
  newEntries: [dictAV2],
  rebind: { F1: 'DICT_A_V2' },
};

test('CR05 正向一致：仅目标字段重绑，非目标字段绑定/引用计数/旧条目摘要不变', () => {
  const pc = validateAlsPartialRebind({
    dictionaryBefore: beforeDictionary,
    dictionaryAfter: afterDictionaryPositive,
    patch: positivePatch,
    fieldBindingsBefore: bindingsBefore,
    fieldBindingsAfter: bindingsAfterPositive,
  });
  assert.equal(pc.ok, true, pc.violations.join(','));
  assert.deepEqual(pc.changedFields, ['F1']);
  assert.deepEqual(pc.untouchedFields, ['F2', 'F3']);
  assert.equal(pc.bindingChanged, true);
  assert.equal(pc.dictionaryDigestAfterOldEntries, pc.dictionaryDigestBefore, '旧条目摘要不变');
  assert.equal(pc.untouchedBindingDigestAfter, pc.untouchedBindingDigestBefore, '非目标字段绑定摘要不变');
  assert.deepEqual(pc.untouchedRefCountsBefore, pc.untouchedRefCountsAfter);
  assert.deepEqual(pc.untouchedRefCountsBefore, { DICT_A: 1, DICT_B: 1 });
});

test('CR05 反向一致：越界重绑未声明字段 F2 被拒（PC 规则 violations；插件包同场景抛 REBIND_SCOPE_VIOLATION:F2）', () => {
  const pc = validateAlsPartialRebind({
    dictionaryBefore: beforeDictionary,
    dictionaryAfter: afterDictionaryPositive,
    patch: { ...positivePatch, rebind: { F1: 'DICT_A_V2', F2: 'DICT_A_V2' } },
    fieldBindingsBefore: bindingsBefore,
    fieldBindingsAfter: { F1: 'DICT_A_V2', F2: 'DICT_A_V2', F3: 'DICT_B' },
  });
  assert.equal(pc.ok, false);
  assert.ok(pc.violations.some((violation) => violation.includes('F2')), pc.violations.join(','));
});

test('CR05 反向一致：新条目撞共享旧条目 id（整本覆盖）被拒', () => {
  const pc = validateAlsPartialRebind({
    dictionaryBefore: beforeDictionary,
    dictionaryAfter: beforeDictionary,
    patch: { ...positivePatch, newEntries: [{ entryId: 'DICT_A', values: ['X'] }], rebind: { F1: 'DICT_A' } },
    fieldBindingsBefore: bindingsBefore,
    fieldBindingsAfter: { ...bindingsBefore, F1: 'DICT_A' },
  });
  assert.equal(pc.ok, false);
  assert.ok(pc.violations.includes('DICTIONARY_ENTRY_OVERWRITE:DICT_A'), pc.violations.join(','));
});

test('CR05 反向一致：空补丁两侧均 fail-closed（CHANGED_FIELDS_EMPTY 同码），不产生新版本；摘要对同一输入稳定', () => {
  const empty: AlsPartialRebindPatch = { changedFields: [], newEntries: [], rebind: {} };
  const pc = validateAlsPartialRebind({
    dictionaryBefore: beforeDictionary,
    dictionaryAfter: beforeDictionary,
    patch: empty,
    fieldBindingsBefore: bindingsBefore,
    fieldBindingsAfter: bindingsBefore,
  });
  // 主控裁定（r3-C4）：部分变更须有非空目标，PC 与插件包同码同口径显式拒空，不产生新版本。
  assert.equal(pc.ok, false, '空补丁不得放行');
  assert.ok(pc.violations.includes('CHANGED_FIELDS_EMPTY'), pc.violations.join(','));
  assert.equal(edcCanonicalJson(bindingsBefore), edcCanonicalJson({ F1: 'DICT_A', F2: 'DICT_A', F3: 'DICT_B' }));
});
