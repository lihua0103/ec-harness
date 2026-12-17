/** 适配器注册表合同：rave 可用；其余已注册族 fail-closed（EDC_ADAPTER_NOT_IMPLEMENTED）；
 *  未知族 EDC_FAMILY_UNKNOWN；别名归一走平台九族注册表。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { edcBuildAdapterFor } from '../src/edc/registry.ts';

test('rave adapter is implemented and carries familyId rave', () => {
  const adapter = edcBuildAdapterFor('rave');
  assert.equal(adapter.familyId, 'rave');
  assert.equal(adapter.isImplemented, true);
});

test('family alias normalizes through the platform nine-family registry', () => {
  assert.equal(edcBuildAdapterFor('Medidata Rave').familyId, 'rave');
});

test('registered but unimplemented families fail closed with EDC_ADAPTER_NOT_IMPLEMENTED', async () => {
  const adapter = edcBuildAdapterFor('taimei');
  assert.equal(adapter.isImplemented, false);
  await assert.rejects(adapter.parseTemplate(Buffer.from('<Workbook/>')), /EDC_ADAPTER_NOT_IMPLEMENTED/);
  await assert.rejects(adapter.emit({} as never), /EDC_ADAPTER_NOT_IMPLEMENTED/);
  assert.throws(() => adapter.dimensions({} as never, {} as never), /EDC_ADAPTER_NOT_IMPLEMENTED/);
});

test('unknown families fail closed with EDC_FAMILY_UNKNOWN', () => {
  assert.throws(() => edcBuildAdapterFor('medidata-x'), /EDC_FAMILY_UNKNOWN/);
  assert.throws(() => edcBuildAdapterFor(''), /EDC_FAMILY_UNKNOWN/);
});
