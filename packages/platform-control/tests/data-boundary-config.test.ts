/** F03：控制面与执行端共用一条配置链；F10：保存值只有被执行端状态文件的摘要确认后
 *  才算「已采用」。这里锁定解析优先级、摘要，以及未确认原因。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  confirmDataBoundary,
  dataBoundaryStatusFile,
  readDataBoundary,
  readDataBoundaryConsumer,
  resolveDataBoundaryFile,
  writeDataBoundary,
} from '../src/data-boundary.js';

const withBoundaryEnv = async <T>(vars: { ec?: string; dm?: string }, fn: () => Promise<T>): Promise<T> => {
  const previous = { ec: process.env.EC_DATA_BOUNDARY_FILE, dm: process.env.DM_DATA_BOUNDARY_FILE };
  if (vars.ec === undefined) delete process.env.EC_DATA_BOUNDARY_FILE;
  else process.env.EC_DATA_BOUNDARY_FILE = vars.ec;
  if (vars.dm === undefined) delete process.env.DM_DATA_BOUNDARY_FILE;
  else process.env.DM_DATA_BOUNDARY_FILE = vars.dm;
  try {
    return await fn();
  } finally {
    if (previous.ec === undefined) delete process.env.EC_DATA_BOUNDARY_FILE;
    else process.env.EC_DATA_BOUNDARY_FILE = previous.ec;
    if (previous.dm === undefined) delete process.env.DM_DATA_BOUNDARY_FILE;
    else process.env.DM_DATA_BOUNDARY_FILE = previous.dm;
  }
};

test('F03: EC_DATA_BOUNDARY_FILE > DM_DATA_BOUNDARY_FILE > repository default', async () => {
  const root = await mkdtemp(join(tmpdir(), 'boundary-chain-'));
  try {
    const ec = join(root, 'ec.json');
    const dm = join(root, 'dm.json');
    await withBoundaryEnv({ ec, dm }, async () => {
      assert.deepEqual(resolveDataBoundaryFile(), { file: ec, source: 'env:EC_DATA_BOUNDARY_FILE' });
    });
    await withBoundaryEnv({ dm }, async () => {
      assert.deepEqual(resolveDataBoundaryFile(), { file: dm, source: 'env:DM_DATA_BOUNDARY_FILE' });
    });
    await withBoundaryEnv({}, async () => {
      const resolved = resolveDataBoundaryFile();
      assert.equal(resolved.source, 'default');
      assert.match(resolved.file, /[\\/]\.runtime[\\/]data-boundary\.json$/);
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('F03/F10: saved value carries a digest; a consumer status only confirms when file+digest+mode agree', async () => {
  const root = await mkdtemp(join(tmpdir(), 'boundary-confirm-'));
  try {
    const file = join(root, 'data-boundary.json');
    const saved = writeDataBoundary(false, file);
    const bytes = await readFile(file);
    assert.equal(saved.digest, createHash('sha256').update(bytes).digest('hex'));
    assert.equal(saved.exists, true);
    assert.ok(saved.savedAt && Number.isFinite(Date.parse(saved.savedAt)));

    // No status file yet: saving is not adoption.
    assert.equal(readDataBoundaryConsumer(file), null);
    assert.deepEqual(confirmDataBoundary(saved, null), { confirmed: false, reason: 'CONSUMER_STATUS_MISSING' });

    const matching = {
      schemaVersion: 1 as const,
      pluginId: 'ec-clinical-dm-dvp',
      pluginVersion: '0.0.0-test',
      mode: 'full' as const,
      dataSecurity: false,
      source: 'env:EC_DATA_BOUNDARY_FILE',
      file,
      fileDigest: saved.digest,
      fileSavedAt: saved.savedAt,
      loadedAt: new Date().toISOString(),
      modeOverride: null,
    };
    await mkdir(root, { recursive: true });
    await writeFile(dataBoundaryStatusFile(file), JSON.stringify(matching));
    const consumer = readDataBoundaryConsumer(file);
    assert.ok(consumer);
    assert.deepEqual(confirmDataBoundary(saved, consumer), { confirmed: true, reason: null });

    // The file changed after the consumer loaded: the old status must not confirm the new value.
    const changed = writeDataBoundary(true, file);
    assert.notEqual(changed.digest, saved.digest);
    assert.deepEqual(confirmDataBoundary(changed, readDataBoundaryConsumer(file)), {
      confirmed: false,
      reason: 'CONSUMER_RELOAD_REQUIRED',
    });

    // A consumer looking at another file is a different source, not a stale one.
    await writeFile(dataBoundaryStatusFile(file), JSON.stringify({ ...matching, file: join(root, 'other.json') }));
    assert.deepEqual(confirmDataBoundary(changed, readDataBoundaryConsumer(file)), {
      confirmed: false,
      reason: 'CONSUMER_FILE_MISMATCH',
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('F03: malformed consumer status is reported as missing, never guessed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'boundary-status-invalid-'));
  try {
    const file = join(root, 'data-boundary.json');
    const saved = readDataBoundary(file);
    await writeFile(dataBoundaryStatusFile(file), JSON.stringify({ schemaVersion: 1, mode: 'far-too-full' }));
    assert.equal(readDataBoundaryConsumer(file), null);
    assert.deepEqual(confirmDataBoundary(saved, null), { confirmed: false, reason: 'CONSUMER_STATUS_MISSING' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
