/** 时间规则回执测试：混合组类别/统计、两条记录限定（.RN）、防原文与额外键泄漏、fail-closed 形状异常。
 *  纪律：夹具全部合成（假 OID/字段名），窗口数值为测试自定样例值，不是项目常量。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { temporalReceipt, TEMPORAL_RECEIPT_UNKNOWN_REASON, type TemporalReceiptEntry } from '../src/als-temporal-receipt.js';
import type { AlsDateWindow } from '../src/als-date-window.js';

/** 夹具助手：允许塞入类型外的杂键（模拟抽取对象携带的原文/路径等），验证投影白名单确实丢弃。 */
const asWindow = (value: Record<string, unknown>): AlsDateWindow => value as unknown as AlsDateWindow;

const SPEC = { start: 'V1.VSDAT', end: 'SV.VISDAT', min: 21, max: 35, minInclusive: true, maxInclusive: true };
const CLOCK = { kind: 'clockRange' as const, field: 'Draw Time', min: 720, max: 1440, minInclusive: false, maxInclusive: false };

test('混合组：三类共存、统计与未核码计数、动作坐标投影、固定 notice、无 status/PASS', () => {
  const receipt = temporalReceipt([
    asWindow({ ref: 'CK_DATE_01', sourceRow: 5, spec: SPEC, actionRow: 9, actionTarget: 'EV_VISIT.F_SV.SV_VISDAT', actionEvent: 'EV_VISIT' }),
    asWindow({ ref: 'CK_TIME_02', sourceRow: 7, temporal: CLOCK, actionRow: 11, actionTarget: 'UNSPECIFIED.F_AE.AE_STDTC' }),
    asWindow({ ref: 'CK_03', sourceRow: 9, reason: 'EXTRA_CONDITION:SecretExpr & More（守卫 3 个，含义未核不入窗界）' }),
    asWindow({ ref: 'CK_04', sourceRow: 11, spec: SPEC, temporal: CLOCK }), // 形状异常：并存
    asWindow({ ref: 'CK_05', sourceRow: 13, reason: 'VAR_MAP_UNRESOLVED:SomeVarName' }),
    asWindow({ ref: 'CK_06', sourceRow: 15, reason: 'MYSTERY:topsecret' }), // 白名单外码
  ]);
  assert.equal(receipt.entries.length, 6);
  assert.deepEqual(receipt.stats, {
    total: 6, dateWindows: 1, temporal: 1, unverified: 4,
    unverifiedByReason: { EXTRA_CONDITION: 1, UNKNOWN_REASON: 2, VAR_MAP_UNRESOLVED: 1 },
    withAction: 2, withRecordNumber: 0,
  });
  const [dateEntry, timeEntry, extraEntry, anomalyEntry, varMapEntry, mysteryEntry] = receipt.entries;
  assert.deepEqual(dateEntry.spec, SPEC, '日窗 spec 逐字段投影');
  assert.equal(Object.keys(dateEntry).join(','), 'ref,sourceRow,category,spec,actionRow,actionTarget,actionEvent', '白名单键且不在场不出键');
  assert.deepEqual(timeEntry.temporal, CLOCK, '时间谓词结构化投影');
  assert.equal(extraEntry.category, 'unverified');
  assert.equal(extraEntry.reason, 'EXTRA_CONDITION', '只取冒号前合法码');
  assert.equal(anomalyEntry.reason, TEMPORAL_RECEIPT_UNKNOWN_REASON, 'spec/temporal 并存 fail-closed 归 UNKNOWN_REASON');
  assert.equal('spec' in anomalyEntry, false, '形状异常不投影任何谓词');
  assert.equal(varMapEntry.reason, 'VAR_MAP_UNRESOLVED', 'VAR_MAP_ 前缀族放行');
  assert.equal(mysteryEntry.reason, TEMPORAL_RECEIPT_UNKNOWN_REASON, '白名单外码归一');
  assert.match(receipt.notice, /不表示写簿放行、写簿使用或任何临床验证结论/);
  const whole = JSON.stringify(receipt);
  assert.equal(whole.includes('"status"'), false, '回执无 status 字段');
  assert.equal(/"PASS"|"pass"/.test(whole), false, '回执无 PASS 结论');
  assert.equal(temporalReceipt([]).stats.total, 0, '空输入返回 0 计数回执，无源提示由入口负责');
});

test('两记录：第 4 段 R 编码提取记录限定；ItemOID=R2、旧 .2 数字末段、R0 不提取', () => {
  const receipt = temporalReceipt([
    asWindow({ ref: 'CK_R1', sourceRow: 3, temporal: CLOCK, actionRow: 4, actionTarget: 'EV1.F1.ITEM7.R2', actionEvent: 'EV1' }),
    asWindow({ ref: 'CK_R2', sourceRow: 5, temporal: CLOCK, actionRow: 6, actionTarget: 'UNSPECIFIED.F2.ITEM9.R12', actionEvent: '' }),
    asWindow({ ref: 'CK_R3', sourceRow: 7, temporal: CLOCK, actionRow: 8, actionTarget: 'EV1.F1.ITEM7' }),
    asWindow({ ref: 'CK_R4', sourceRow: 9, temporal: CLOCK, actionRow: 10, actionTarget: 'EV1.F1.R2', actionEvent: 'EV1' }),
    asWindow({ ref: 'CK_R5', sourceRow: 11, temporal: CLOCK, actionRow: 12, actionTarget: 'EV1.F1.ITEM7.2', actionEvent: 'EV1' }),
    asWindow({ ref: 'CK_R6', sourceRow: 13, temporal: CLOCK, actionRow: 14, actionTarget: 'EV1.F1.ITEM7.R0', actionEvent: 'EV1' }),
  ]);
  const entries = receipt.entries as (TemporalReceiptEntry & { recordNumber?: number })[];
  assert.equal(entries[0].recordNumber, 2, '第 4 段 .R2 → 记录号 2');
  assert.equal(entries[1].recordNumber, 12, "第 4 段 .R12 → 记录号 12；访视 '' 保留为 ''");
  assert.equal('recordNumber' in entries[2], false, '无记录段不出键');
  assert.equal('recordNumber' in entries[3], false, '第 3 段普通 ItemOID=R2 不误判（非 4 段）');
  assert.equal('recordNumber' in entries[4], false, '旧 .2 数字末段不是编码记录段，不提取');
  assert.equal('recordNumber' in entries[5], false, 'R0 不合 ^R[1-9][0-9]*$ 不提取');
  assert.equal(receipt.stats.withRecordNumber, 2);
  assert.equal(receipt.stats.withAction, 6);
});

test('防原文泄漏：输入对象额外键与 reason 冒号后值一律不进回执', () => {
  const receipt = temporalReceipt([
    asWindow({
      ref: 'CK_01', sourceRow: 5, temporal: CLOCK,
      expression: 'compareDateTime(DrawTime, 12:00)==0 原文表达式', path: 'D:/secret/als.xlsx', note: '模型自述',
      actionRow: 4, actionTarget: 'EV1.F1.ITEM7.R2',
    }),
    asWindow({ ref: '', sourceRow: 0, reason: 'UNRECOGNIZED_WINDOW_SYNTAX:left | right 原文', unknownJunk: { nested: 'leak-me' } }),
  ]);
  const whole = JSON.stringify(receipt);
  for (const secret of ['compareDateTime', 'als.xlsx', '模型自述', '原文表达式', '原文', 'leak-me', 'topsecret']) {
    assert.equal(whole.includes(secret), false, `不得泄漏：${secret}`);
  }
  assert.equal(receipt.entries[0].ref, 'CK_01');
  assert.equal(receipt.entries[1].sourceRow, 0, '非法行号归一为 0');
  assert.equal(receipt.entries[1].reason, 'UNRECOGNIZED_WINDOW_SYNTAX', '固定码放行，冒号后原文不透传');
  assert.equal('unknownJunk' in receipt.entries[1], false, '额外键不入回执');
});
