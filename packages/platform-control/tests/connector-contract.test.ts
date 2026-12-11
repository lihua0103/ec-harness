import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import {
  assertOpenForTarget,
  validateConnector,
  type ConnectorDescriptor,
} from '../src/integration/connector-contract.js';

const connector = (patch: Partial<ConnectorDescriptor> = {}): ConnectorDescriptor => ({
  id: 'connector.siem-export',
  kind: 'siem',
  direction: 'outbound',
  purpose: '把审计事件推送至运维 SIEM',
  dataBoundary: '仅审计元数据，不含报告原文',
  idempotencyKey: 'audit-event-id',
  schemaVersion: 1,
  externalConfirmation: 'receipt',
  compensation: '对端按幂等键去重，误推事件由运维撤回',
  approvedTargets: ['siem.ops.internal'],
  clinicalWriteApproved: false,
  ...patch,
});

/** 校验失败的错误码序列；意外通过时让测试显式失败。 */
const codesOf = (descriptor: ConnectorDescriptor): string[] => {
  const result = validateConnector(descriptor);
  if (result.ok) throw new Error('expected validation failure but got ok');
  return result.codes;
};

/** 抛出 PlatformError 的错误码；未抛或抛错类型时让测试显式失败。 */
const codeOf = (run: () => void): string => {
  try {
    run();
  } catch (error) {
    if (error instanceof PlatformError) return error.code;
    throw error;
  }
  throw new Error('expected PlatformError but nothing was thrown');
};

test('a well-formed descriptor passes validation in both outbound and inbound shapes', () => {
  assert.deepEqual(validateConnector(connector()), { ok: true });
  assert.deepEqual(validateConnector(connector({
    id: 'connector.directory-import',
    kind: 'identity',
    direction: 'inbound',
    externalConfirmation: 'none',
    approvedTargets: [],
  })), { ok: true });
});

test('missing required fields are reported as INTEGRATION_FIELD_MISSING', () => {
  assert.ok(codesOf(connector({ purpose: undefined, dataBoundary: undefined })).includes('INTEGRATION_FIELD_MISSING'));
  // 入站连接的幂等键同样是接口必填字段，只是不触发出站专用码。
  assert.ok(codesOf(connector({ direction: 'inbound', idempotencyKey: undefined })).includes('INTEGRATION_FIELD_MISSING'));
});

test('outbound and bidirectional connectors require an idempotency key', () => {
  assert.ok(codesOf(connector({ idempotencyKey: undefined })).includes('INTEGRATION_IDEMPOTENCY_REQUIRED'));
  assert.ok(codesOf(connector({ direction: 'bidirectional', idempotencyKey: '' })).includes('INTEGRATION_IDEMPOTENCY_REQUIRED'));
});

test('outbound and bidirectional connectors reject externalConfirmation none', () => {
  assert.ok(codesOf(connector({ externalConfirmation: 'none' })).includes('INTEGRATION_CONFIRMATION_REQUIRED'));
  assert.ok(codesOf(connector({ direction: 'bidirectional', externalConfirmation: 'none' })).includes('INTEGRATION_CONFIRMATION_REQUIRED'));
  // 入站只读连接允许 none。
  assert.deepEqual(validateConnector(connector({ direction: 'inbound', externalConfirmation: 'none' })), { ok: true });
});

test('schemaVersion must be a positive integer', () => {
  const codes = codesOf(connector({ schemaVersion: 0 }));
  assert.ok(codes.includes('INTEGRATION_SCHEMA_VERSION_INVALID'));
  assert.ok(codesOf(connector({ schemaVersion: 1.5 })).includes('INTEGRATION_SCHEMA_VERSION_INVALID'));
  assert.ok(codesOf(connector({ schemaVersion: -2 })).includes('INTEGRATION_SCHEMA_VERSION_INVALID'));
});

test('clinicalWriteApproved without approved targets is rejected', () => {
  const codes = codesOf(connector({ kind: 'business', clinicalWriteApproved: true, approvedTargets: [] }));
  assert.ok(codes.includes('INTEGRATION_TARGETS_REQUIRED'));
});

test('all problems are returned together in one validation pass', () => {
  assert.deepEqual(codesOf(connector({
    purpose: undefined,
    idempotencyKey: undefined,
    externalConfirmation: 'none',
    schemaVersion: 0,
    kind: 'business',
    clinicalWriteApproved: true,
    approvedTargets: [],
  })), [
    'INTEGRATION_FIELD_MISSING',
    'INTEGRATION_IDEMPOTENCY_REQUIRED',
    'INTEGRATION_CONFIRMATION_REQUIRED',
    'INTEGRATION_SCHEMA_VERSION_INVALID',
    'INTEGRATION_TARGETS_REQUIRED',
  ]);
});

test('read operations are always allowed, even without approved targets or clinical approval', () => {
  const closed = connector({ kind: 'business', clinicalWriteApproved: false, approvedTargets: [] });
  assert.doesNotThrow(() => assertOpenForTarget(closed, 'ehr.production', 'read'));
});

test('a write to an approved target is allowed', () => {
  assert.doesNotThrow(() => assertOpenForTarget(connector(), 'siem.ops.internal', 'write'));
});

test('a write to an unapproved target is refused', () => {
  assert.equal(codeOf(() => assertOpenForTarget(connector(), 'ehr.production', 'write')), 'INTEGRATION_TARGET_NOT_APPROVED');
});

test('clinical write stays closed for business connectors without approval, before the target check', () => {
  const closed = connector({ kind: 'business', clinicalWriteApproved: false, approvedTargets: ['ehr.production'] });
  assert.equal(codeOf(() => assertOpenForTarget(closed, 'ehr.production', 'write')), 'INTEGRATION_CLINICAL_WRITE_CLOSED');
  // 目标也未获准时同样先抛关闭码，而不是目标码。
  const closedNoTargets = connector({ kind: 'business', clinicalWriteApproved: false, approvedTargets: [] });
  assert.equal(codeOf(() => assertOpenForTarget(closedNoTargets, 'ehr.production', 'write')), 'INTEGRATION_CLINICAL_WRITE_CLOSED');
});

test('a business connector with clinical approval and an approved target may write', () => {
  const open = connector({ kind: 'business', clinicalWriteApproved: true, approvedTargets: ['ehr.production'] });
  assert.doesNotThrow(() => assertOpenForTarget(open, 'ehr.production', 'write'));
});
