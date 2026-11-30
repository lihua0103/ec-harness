/** F10：设置页分别显示「已保存设置」「待重新加载」「执行端已确认」，不再把保存值写成生效中。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const pageSource = readFileSync(fileURLToPath(new URL('../src/client/WorkbenchPage.tsx', import.meta.url)), 'utf8');
const apiSource = readFileSync(fileURLToPath(new URL('../src/api.ts', import.meta.url)), 'utf8');

test('the data-boundary card shows saved / pending / consumer-confirmed as separate facts', () => {
  assert.equal(pageSource.includes('脱敏边界：生效中'), false, 'saved value is no longer labelled 生效中');
  assert.match(pageSource, /已保存设置：/, 'saved value has its own line');
  assert.match(pageSource, /boundaryConsumerText\(state\)/, 'the consumer line is derived from the confirmation');
  for (const reason of [
    'CONSUMER_STATUS_MISSING',
    'CONSUMER_FILE_MISMATCH',
    'CONSUMER_RELOAD_REQUIRED',
    'CONSUMER_MODE_MISMATCH',
  ]) {
    assert.ok(pageSource.includes(reason), `${reason} has a user-readable explanation`);
  }
  assert.match(pageSource, /data-ec-boundary-consumer=/, 'the consumer state is addressable for host acceptance');
  assert.match(pageSource, /执行端：/, 'the confirmed row is present');
});

test('the boundary API type carries the consumer status and confirmation', () => {
  assert.match(apiSource, /consumer: DataBoundaryConsumer \| null/, 'consumer status is part of the response');
  assert.match(apiSource, /confirmation: \{ confirmed: boolean; reason: string \| null \}/, 'confirmation is explicit');
  assert.match(apiSource, /digest: string \| null/, 'the saved file digest is exposed for comparison');
});
