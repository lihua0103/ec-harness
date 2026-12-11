import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import { createWriteLedger } from '../src/integration/write-ledger.js';

test('a queued write is not external confirmation', () => {
  const ledger = createWriteLedger();
  ledger.recordQueued('evt-1', 'connector.siem-export', 'siem.ops.internal');
  assert.deepEqual(ledger.state('evt-1'), { status: 'QUEUED', externallyConfirmed: false, receipts: 0 });
});

test('an external receipt confirms the write exactly once', () => {
  const ledger = createWriteLedger();
  ledger.recordQueued('evt-1', 'connector.siem-export', 'siem.ops.internal');
  ledger.recordExternalReceipt('evt-1', 'receipt-1');
  assert.deepEqual(ledger.state('evt-1'), { status: 'CONFIRMED', externallyConfirmed: true, receipts: 1 });
});

test('a duplicate receipt is idempotent: state and count do not move', () => {
  const ledger = createWriteLedger();
  ledger.recordQueued('evt-1', 'connector.siem-export', 'siem.ops.internal');
  ledger.recordExternalReceipt('evt-1', 'receipt-1');
  ledger.recordExternalReceipt('evt-1', 'receipt-1');
  assert.deepEqual(ledger.state('evt-1'), { status: 'CONFIRMED', externallyConfirmed: true, receipts: 1 });
});

test('distinct receipts keep counting while the status stays CONFIRMED', () => {
  const ledger = createWriteLedger();
  ledger.recordQueued('evt-1', 'connector.siem-export', 'siem.ops.internal');
  ledger.recordExternalReceipt('evt-1', 'receipt-1');
  ledger.recordExternalReceipt('evt-1', 'receipt-2');
  assert.deepEqual(ledger.state('evt-1'), { status: 'CONFIRMED', externallyConfirmed: true, receipts: 2 });
});

test('manual reconciliation settles a write even without any receipt', () => {
  const ledger = createWriteLedger();
  ledger.recordQueued('evt-1', 'connector.siem-export', 'siem.ops.internal');
  ledger.recordManualReconciliation('evt-1', 'ops-audit', '对端确认已入库');
  assert.deepEqual(ledger.state('evt-1'), { status: 'RECONCILED', externallyConfirmed: true, receipts: 0 });
});

test('reconciliation after a receipt stays RECONCILED and later receipts cannot regress it', () => {
  const ledger = createWriteLedger();
  ledger.recordQueued('evt-1', 'connector.siem-export', 'siem.ops.internal');
  ledger.recordExternalReceipt('evt-1', 'receipt-1');
  ledger.recordManualReconciliation('evt-1', 'ops-audit', '人工复核通过');
  ledger.recordExternalReceipt('evt-1', 'receipt-2');
  assert.deepEqual(ledger.state('evt-1'), { status: 'RECONCILED', externallyConfirmed: true, receipts: 2 });
});

test('re-queueing the same key and redelivery after a disconnect stay one record', () => {
  const ledger = createWriteLedger();
  ledger.recordQueued('evt-1', 'connector.siem-export', 'siem.ops.internal');
  ledger.recordExternalReceipt('evt-1', 'receipt-1');
  // 断连后同键重投：仍是同一条记录，不产生第二条、不回退状态。
  ledger.recordQueued('evt-1', 'connector.siem-export', 'siem.ops.internal');
  assert.deepEqual(ledger.state('evt-1'), { status: 'CONFIRMED', externallyConfirmed: true, receipts: 1 });
});

test('a receipt or reconciliation for an unknown key is refused', () => {
  const ledger = createWriteLedger();
  assert.throws(
    () => ledger.recordExternalReceipt('ghost', 'receipt-x'),
    (error: unknown) => error instanceof PlatformError && error.code === 'INTEGRATION_WRITE_UNKNOWN',
  );
  // 对账同样不允许凭空造出确认。
  assert.throws(
    () => ledger.recordManualReconciliation('ghost', 'ops-audit', '无入队记录'),
    (error: unknown) => error instanceof PlatformError && error.code === 'INTEGRATION_WRITE_UNKNOWN',
  );
});

test('an unknown key reads as undefined', () => {
  assert.equal(createWriteLedger().state('ghost'), undefined);
});

test('a queued write without a scope records the default none scope', () => {
  const ledger = createWriteLedger();
  ledger.recordQueued('evt-1', 'connector.siem-export', 'siem.ops.internal');
  // 未声明范围按「不共享」记录：同键随后声明更宽的范围属于原地放宽，必须被拒。
  assert.throws(
    () => ledger.recordQueued('evt-1', 'connector.siem-export', 'siem.ops.internal', 'project'),
    (error: unknown) => error instanceof PlatformError && error.code === 'INTEGRATION_SHARED_SCOPE_WIDENING',
  );
  assert.deepEqual(ledger.state('evt-1'), { status: 'QUEUED', externallyConfirmed: false, receipts: 0 });
});

test('a declared project scope is recorded and repeating it stays allowed', () => {
  const ledger = createWriteLedger();
  ledger.recordQueued('evt-1', 'connector.siem-export', 'siem.ops.internal', 'project');
  // 同一范围重复声明（含大小写与空白归一）不算放宽，记录保持首见值。
  ledger.recordQueued('evt-1', 'connector.siem-export', 'siem.ops.internal', ' Project ');
  assert.deepEqual(ledger.state('evt-1'), { status: 'QUEUED', externallyConfirmed: false, receipts: 0 });
});

test('widening the scope of an existing key in place is refused', () => {
  const ledger = createWriteLedger();
  ledger.recordQueued('evt-1', 'connector.siem-export', 'siem.ops.internal', 'project');
  assert.throws(
    () => ledger.recordQueued('evt-1', 'connector.siem-export', 'siem.ops.internal', 'organization'),
    (error: unknown) => error instanceof PlatformError && error.code === 'INTEGRATION_SHARED_SCOPE_WIDENING',
  );
  // 拒绝后条目与状态都不变，范围仍为首见的 project。
  assert.deepEqual(ledger.state('evt-1'), { status: 'QUEUED', externallyConfirmed: false, receipts: 0 });
});

test('narrowing the scope of an existing key is allowed and keeps the original scope', () => {
  const ledger = createWriteLedger();
  ledger.recordQueued('evt-1', 'connector.siem-export', 'siem.ops.internal', 'project');
  // 收窄不抛；原范围保留为 project（若被改成 none，下面这次声明就不会被判为放宽）。
  ledger.recordQueued('evt-1', 'connector.siem-export', 'siem.ops.internal', 'none');
  assert.throws(
    () => ledger.recordQueued('evt-1', 'connector.siem-export', 'siem.ops.internal', 'organization'),
    (error: unknown) => error instanceof PlatformError && error.code === 'INTEGRATION_SHARED_SCOPE_WIDENING',
  );
  assert.deepEqual(ledger.state('evt-1'), { status: 'QUEUED', externallyConfirmed: false, receipts: 0 });
});
