/** 工具入参解码合同：空输入与非法 base64 分专用 code；合法 base64 原样解码（回读比对）。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodeInput } from '../src/input.ts';
import { resolveInputSource } from '../src/kernel/tools/input-source.ts';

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

// P-30：文件路径输入先按 stat 大小拦截，超限文件不整读进内存（fail-closed）。
test('file input above the byte ceiling fails closed via stat before reading (P-30)', (t) => {
  const originalCwd = process.cwd();
  const dir = mkdtempSync(join(tmpdir(), 'edc-input-cap-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  process.chdir(dir);
  try {
    writeFileSync(join(dir, 'big.bin'), Buffer.alloc(16 * 1024 * 1024 + 1));
    assert.throws(() => resolveInputSource('big.bin', 'als', 'ALS_INPUT_TOO_LARGE'), /ALS_INPUT_TOO_LARGE/);
    // 上限内的小文件照常按路径读出。
    writeFileSync(join(dir, 'small.bin'), 'CRF');
    const resolved = resolveInputSource('small.bin', 'als', 'ALS_INPUT_TOO_LARGE');
    assert.equal(resolved.bytes.toString('utf8'), 'CRF');
    assert.equal(resolved.fileName, 'small.bin');
  } finally {
    process.chdir(originalCwd);
  }
});
