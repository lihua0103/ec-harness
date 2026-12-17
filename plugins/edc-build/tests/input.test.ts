/** 工具入参解码合同：空输入与非法 base64 分专用 code；合法 base64 原样解码（回读比对）。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeInput } from '../src/input.ts';

test('empty input fails with INPUT_EMPTY, garbage fails with INPUT_BASE64_INVALID', () => {
  assert.throws(() => decodeInput('', 'MATRIX_INPUT_TOO_LARGE'), /INPUT_EMPTY/);
  assert.throws(() => decodeInput('   ', 'MATRIX_INPUT_TOO_LARGE'), /INPUT_EMPTY/);
  assert.throws(() => decodeInput('abc!!not-base64', 'MATRIX_INPUT_TOO_LARGE'), /INPUT_BASE64_INVALID/);
});

test('valid base64 decodes and is content-faithful; bad padding fails closed', () => {
  const buffer = decodeInput(Buffer.from('CRF 矩阵').toString('base64'), 'MATRIX_INPUT_TOO_LARGE');
  assert.equal(buffer.toString('utf8'), 'CRF 矩阵');
  // 长度不合法（5 字符、余数丢弃后回读变短）会被回读比对拦下。
  assert.throws(() => decodeInput('QUJDR', 'MATRIX_INPUT_TOO_LARGE'), /INPUT_BASE64_INVALID/);
});
