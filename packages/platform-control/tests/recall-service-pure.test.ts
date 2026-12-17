import test from 'node:test';
import assert from 'node:assert/strict';
import { parseDeliveryReferences, parseRecipients } from '../src/delivery/recall-service.js';

/** 纯内存解析边界：只覆盖 parseDeliveryReferences / parseRecipients 的宽容合同，
 *  不触库、不建服务。期望值以源码实际合同为准：缺哪类记哪类缺，不补默认值。 */
test('parseDeliveryReferences：清单整段缺失或类型不对返回空对象', () => {
  assert.deepEqual(parseDeliveryReferences(undefined), {});
  assert.deepEqual(parseDeliveryReferences(null), {});
  assert.deepEqual(parseDeliveryReferences('program:p1'), {});
  assert.deepEqual(parseDeliveryReferences(42), {});
  assert.deepEqual(parseDeliveryReferences(['references']), {});
  assert.deepEqual(parseDeliveryReferences({}), {});
  assert.deepEqual(parseDeliveryReferences({ references: undefined }), {});
  assert.deepEqual(parseDeliveryReferences({ references: null }), {});
  assert.deepEqual(parseDeliveryReferences({ references: 7 }), {});
  assert.deepEqual(parseDeliveryReferences({ references: ['rule:r1'] }), {});
});

test('parseDeliveryReferences：单字段类型不对按缺处理，不补默认值', () => {
  assert.deepEqual(parseDeliveryReferences({ references: { programRef: 42 } }), {});
  assert.deepEqual(parseDeliveryReferences({ references: { programRef: '  ' } }), {});
  assert.deepEqual(parseDeliveryReferences({ references: { ruleRefs: 'rule:r1' } }), {});
  assert.deepEqual(parseDeliveryReferences({ references: { ruleRefs: [] } }), {});
  assert.deepEqual(parseDeliveryReferences({ references: { ruleRefs: [7, null, '  '] } }), {});
  assert.deepEqual(parseDeliveryReferences({ references: { environmentVersion: '' } }), {});
  // 同一段里只给出 ruleRefs，其余两类如实记缺。
  assert.deepEqual(
    parseDeliveryReferences({ references: { programRef: '  ', ruleRefs: ['rule:r1'], environmentVersion: null } }),
    { ruleRefs: ['rule:r1'] },
  );
});

test('parseDeliveryReferences：有效引用原样保留，不裁剪不去重不排序', () => {
  assert.deepEqual(parseDeliveryReferences({ references: { programRef: ' program:p1 ' } }), {
    programRef: ' program:p1 ',
  });
  assert.deepEqual(
    parseDeliveryReferences({ references: { programRef: 'program:p1', environmentVersion: 'env:2026' } }),
    { programRef: 'program:p1', environmentVersion: 'env:2026' },
  );
  // ruleRefs 只 filter(hasText)：过滤后的顺序原样保留，重复项也保留。
  assert.deepEqual(
    parseDeliveryReferences({ references: { ruleRefs: ['rule:r2', 'rule:r1', 'rule:r2'] } }),
    { ruleRefs: ['rule:r2', 'rule:r1', 'rule:r2'] },
  );
});

test('parseRecipients：清单非对象或三个键都缺返回空数组', () => {
  assert.deepEqual(parseRecipients(undefined), []);
  assert.deepEqual(parseRecipients(null), []);
  assert.deepEqual(parseRecipients('team-1'), []);
  assert.deepEqual(parseRecipients(['team-1']), []);
  assert.deepEqual(parseRecipients({}), []);
  assert.deepEqual(parseRecipients({ appId: 'app-1' }), []);
  assert.deepEqual(parseRecipients({ recipients: 'team-1' }), []);
  assert.deepEqual(parseRecipients({ recipients: 42 }), []);
});

test('parseRecipients：recipients 数组滤掉非文本，顺序保留，值不裁剪', () => {
  assert.deepEqual(parseRecipients({ recipients: ['team-a', 7, null, '  ', 'team-b'] }), ['team-a', 'team-b']);
  assert.deepEqual(parseRecipients({ recipients: [] }), []);
  assert.deepEqual(parseRecipients({ recipients: ['', '  '] }), []);
  assert.deepEqual(parseRecipients({ recipients: [' team-a '] }), [' team-a ']);
  assert.deepEqual(parseRecipients({ recipients: ['team-a', 'team-a', 'team-b'] }), ['team-a', 'team-b']);
});

test('parseRecipients：deliveredTo / counterpart 兜底，去重按首现顺序', () => {
  assert.deepEqual(parseRecipients({ deliveredTo: 'team-old' }), ['team-old']);
  assert.deepEqual(parseRecipients({ counterpart: 'team-cp', deliveredTo: '  ' }), ['team-cp']);
  // 三个键按 recipients → deliveredTo → counterpart 收集，Set 去重保留首现位置。
  assert.deepEqual(parseRecipients({ recipients: ['team-a', 'team-b'], counterpart: 'team-a' }), [
    'team-a',
    'team-b',
  ]);
  assert.deepEqual(parseRecipients({ counterpart: 'team-cp', deliveredTo: 'team-cp' }), ['team-cp']);
});
