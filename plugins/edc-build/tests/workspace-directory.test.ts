/** resolveWorkspaceDirectory 合同：基准目录必须已存在且落在进程工作目录内（词法+真实路径），
 *  模型可控绝对路径与 `..` 上跳一律拒绝，防越界读取/覆盖。夹具全部合成。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve as resolvePath } from 'node:path';
import { EdcBuildError } from '../src/errors.ts';
import { resolveWorkspaceDirectory } from '../src/kernel/tools/input-source.ts';

test('工作目录内的相对目录被接受并返回真实路径', () => {
  const dir = mkdtempSync(join(process.cwd(), '.edc-wsdir-'));
  try {
    const resolved = resolveWorkspaceDirectory(dir, 'DIR_MISSING', 'DIR_OUTSIDE');
    assert.equal(resolvePath(resolved), resolvePath(dir));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('上一级目录（`..` 上跳）被拒：INPUT_PATH_OUTSIDE_WORKSPACE', () => {
  assert.throws(() => resolveWorkspaceDirectory('..', 'DIR_MISSING', 'INPUT_PATH_OUTSIDE_WORKSPACE'), (error: unknown) =>
    error instanceof EdcBuildError && error.code === 'INPUT_PATH_OUTSIDE_WORKSPACE');
});

test('工作目录外的绝对路径被拒：INPUT_PATH_OUTSIDE_WORKSPACE', () => {
  const outside = mkdtempSync(join(tmpdir(), 'edc-wsdir-out-'));
  try {
    assert.throws(() => resolveWorkspaceDirectory(outside, 'DIR_MISSING', 'INPUT_PATH_OUTSIDE_WORKSPACE'), (error: unknown) =>
      error instanceof EdcBuildError && error.code === 'INPUT_PATH_OUTSIDE_WORKSPACE');
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
});

test('工作目录内不存在的目录保持 missing code：DIRECTORY_NOT_FOUND', () => {
  const dir = mkdtempSync(join(process.cwd(), '.edc-wsdir-'));
  try {
    assert.throws(() => resolveWorkspaceDirectory(join(dir, 'absent-sub'), 'DIRECTORY_NOT_FOUND', 'DIR_OUTSIDE'), (error: unknown) =>
      error instanceof EdcBuildError && error.code === 'DIRECTORY_NOT_FOUND');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
