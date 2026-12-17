// owned-dir 自测：无标记/他人标记/普通文件一律拒绝且一个字节不删；自己建的目录按 recreate 语义重建或保留。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isOwnedDir, OwnedDirError, OWNED_DIR_MARKER, prepareOwnedDir } from './owned-dir.mjs';

/** 每个用例一个 mkdtemp 根，finally 里整根清理，不碰 tmpdir 之外的任何路径。 */
function withRoot(run) {
  const root = mkdtempSync(join(tmpdir(), 'owned-dir-'));
  try {
    return run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('不存在的目录：被创建、标记文件存在且 owner 正确、created 为 true', () => {
  withRoot((root) => {
    const dir = join(root, 'a', 'b');
    const result = prepareOwnedDir(dir, { owner: 'me' });
    assert.equal(result.created, true);
    assert.equal(result.dir, dir);
    assert.equal(JSON.parse(readFileSync(join(dir, OWNED_DIR_MARKER), 'utf8')).owner, 'me');
  });
});

test('自己的目录 recreate：旧文件被清掉、标记还在、created 为 true', () => {
  withRoot((root) => {
    const dir = join(root, 'd');
    prepareOwnedDir(dir, { owner: 'me' });
    writeFileSync(join(dir, 'stale.ndjson'), 'old');
    const result = prepareOwnedDir(dir, { owner: 'me' });
    assert.equal(result.created, true);
    assert.equal(existsSync(join(dir, 'stale.ndjson')), false);
    assert.equal(JSON.parse(readFileSync(join(dir, OWNED_DIR_MARKER), 'utf8')).owner, 'me');
  });
});

test('自己的目录 recreate:false：旧文件保留、created 为 false', () => {
  withRoot((root) => {
    const dir = join(root, 'd');
    prepareOwnedDir(dir, { owner: 'me' });
    writeFileSync(join(dir, 'kept.ndjson'), 'keep');
    const result = prepareOwnedDir(dir, { owner: 'me', recreate: false });
    assert.equal(result.created, false);
    assert.equal(readFileSync(join(dir, 'kept.ndjson'), 'utf8'), 'keep');
  });
});

test('已存在但无标记的目录：抛 OWNED_DIR_REFUSED，里面文件原样还在', () => {
  withRoot((root) => {
    const dir = join(root, 'foreign');
    mkdirSync(dir);
    writeFileSync(join(dir, 'precious.txt'), 'data');
    assert.throws(() => prepareOwnedDir(dir, { owner: 'me' }), (error) => {
      assert.ok(error instanceof OwnedDirError);
      assert.equal(error.code, 'OWNED_DIR_REFUSED');
      assert.ok(error.message.includes('无归属标记'));
      return true;
    });
    assert.equal(readFileSync(join(dir, 'precious.txt'), 'utf8'), 'data');
  });
});

test('标记属于另一个 owner 的目录：抛出，内容原样', () => {
  withRoot((root) => {
    const dir = join(root, 'other');
    prepareOwnedDir(dir, { owner: 'someone-else' });
    writeFileSync(join(dir, 'data.txt'), 'data');
    assert.throws(() => prepareOwnedDir(dir, { owner: 'me' }), (error) => {
      assert.ok(error instanceof OwnedDirError);
      assert.equal(error.code, 'OWNED_DIR_REFUSED');
      assert.ok(error.message.includes('someone-else'));
      return true;
    });
    assert.equal(readFileSync(join(dir, 'data.txt'), 'utf8'), 'data');
  });
});

test('路径是已存在的普通文件：抛出，文件原样', () => {
  withRoot((root) => {
    const file = join(root, 'plain.json');
    writeFileSync(file, '{}');
    assert.throws(() => prepareOwnedDir(file, { owner: 'me' }), (error) => {
      assert.ok(error instanceof OwnedDirError);
      assert.equal(error.code, 'OWNED_DIR_REFUSED');
      return true;
    });
    assert.equal(readFileSync(file, 'utf8'), '{}');
  });
});

test('isOwnedDir：自己的返回 true；无标记、别人的返回 false', () => {
  withRoot((root) => {
    const mine = join(root, 'mine');
    prepareOwnedDir(mine, { owner: 'me' });
    const bare = join(root, 'bare');
    mkdirSync(bare);
    const theirs = join(root, 'theirs');
    prepareOwnedDir(theirs, { owner: 'other' });
    assert.equal(isOwnedDir(mine, 'me'), true);
    assert.equal(isOwnedDir(bare, 'me'), false);
    assert.equal(isOwnedDir(theirs, 'me'), false);
    assert.equal(isOwnedDir(join(root, 'missing'), 'me'), false);
  });
});
