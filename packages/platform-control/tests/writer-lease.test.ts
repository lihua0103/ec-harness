import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PlatformError } from '../src/registry.js';
import { PlatformStore } from '../src/store.js';

const readonly = (path: string): DatabaseSync => new DatabaseSync(path, { readOnly: true, allowExtension: false });
const handoffRows = (db: DatabaseSync): Array<{ sequence: number; from_owner: string | null; to_owner: string; epoch: number; reason: string; at: string }> =>
  db.prepare('SELECT sequence, from_owner, to_owner, epoch, reason, at FROM writer_handoffs ORDER BY sequence').all() as Array<{ sequence: number; from_owner: string | null; to_owner: string; epoch: number; reason: string; at: string }>;
const count = (db: DatabaseSync, sql: string): number => Number((db.prepare(sql).get() as { count: number }).count);
const modelCatalogRow = () => ({
  catalogId: 'catalog-lease-test',
  runtimeBundleDigest: 'digest-lease-test',
  entries: [],
  catalogDigest: 'digest-lease-test',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
});
const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const spawnWorker = (mode: string, storePath: string): ChildProcess =>
  spawn(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'tests/writer-lease-worker.ts', mode, storePath], { stdio: ['pipe', 'pipe', 'pipe'] });

const waitForLine = async (child: ChildProcess, prefix: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`worker did not print ${prefix} within 30s`));
    }, 30000);
    let buffered = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      buffered += chunk.toString('utf8');
      const line = buffered.split('\n').find((candidate) => candidate.startsWith(prefix));
      if (line !== undefined) {
        clearTimeout(timer);
        resolve(line.trim());
      }
    });
    child.on('exit', () => {
      clearTimeout(timer);
      reject(new Error(`worker exited before printing ${prefix}: ${buffered}`));
    });
  });

const waitExit = async (child: ChildProcess): Promise<void> => {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('worker did not exit within 30s'));
    }, 30000);
    child.on('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
};

test('the writer lease is off by default', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-writer-lease-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    const ro = readonly(path);
    try {
      assert.equal(store.writerLeaseStatus(), null);
      assert.equal(count(ro, 'SELECT COUNT(*) AS count FROM writer_lease'), 0);
    } finally {
      ro.close();
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a second writer is refused while the lease is held', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-writer-lease-'));
  const path = join(dir, 'control.sqlite');
  const child = spawnWorker('hold', path);
  try {
    await waitForLine(child, 'HELD');
    assert.throws(() => new PlatformStore(path, { writerLease: true }), (error: unknown) => {
      assert.ok(error instanceof PlatformError);
      assert.equal(error.code, 'WRITER_LEASE_HELD');
      return true;
    });
    const ro = readonly(path);
    try {
      assert.equal(count(ro, 'SELECT COUNT(*) AS count FROM writer_handoffs'), 1);
    } finally {
      ro.close();
    }
  } finally {
    child.stdin?.end('exit\n');
    await waitExit(child);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a dead holder leaves an owner_dead handoff and the lease can be taken over', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-writer-lease-'));
  const path = join(dir, 'control.sqlite');
  const child = spawnWorker('hold', path);
  try {
    await waitForLine(child, 'HELD');
    const ro = readonly(path);
    const childOwner = String((ro.prepare('SELECT owner FROM writer_lease WHERE lease_id=1').get() as { owner: string }).owner);
    ro.close();
    child.kill('SIGKILL');
    await waitExit(child);

    const store = new PlatformStore(path, { writerLease: true });
    const ro2 = readonly(path);
    try {
      assert.equal(store.writerLeaseStatus()?.epoch, 2);
      const rows = handoffRows(ro2);
      assert.equal(rows.length, 2);
      assert.equal(rows[1].reason, 'owner_dead');
      assert.equal(rows[1].from_owner, childOwner);
    } finally {
      ro2.close();
      store.close();
    }
  } finally {
    if (child.exitCode === null && !child.killed) child.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an old writer whose lease expired is fenced at the engine level', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-writer-lease-'));
  const path = join(dir, 'control.sqlite');
  // 最简单的单语句写方法：modelCatalogPut（单行 upsert，见 store.ts）。
  const a = new PlatformStore(path, { writerLease: { ttlMs: 200, heartbeatMs: 0 } });
  try {
    await delay(600);
    const b = new PlatformStore(path, { writerLease: true });
    try {
      assert.equal(b.writerLeaseStatus()?.epoch, 2);
      assert.throws(
        () => a.transaction(() => { a.modelCatalogPut(modelCatalogRow()); }),
        (error: unknown) => {
          assert.ok(error instanceof PlatformError);
          assert.equal(error.code, 'WRITER_LEASE_LOST');
          return true;
        },
      );
      assert.throws(() => a.modelCatalogPut(modelCatalogRow()), /WRITER_LEASE_LOST/);
      const ro = readonly(path);
      try {
        assert.equal(count(ro, 'SELECT COUNT(*) AS count FROM model_catalog'), 0);
      } finally {
        ro.close();
      }
    } finally {
      b.close();
    }
  } finally {
    a.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a clean close releases the lease and records a released handoff', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-writer-lease-'));
  const path = join(dir, 'control.sqlite');
  try {
    const a = new PlatformStore(path, { writerLease: true });
    a.close();
    const b = new PlatformStore(path, { writerLease: true });
    const ro = readonly(path);
    try {
      const rows = handoffRows(ro);
      assert.equal(rows[rows.length - 1].reason, 'released');
    } finally {
      ro.close();
      b.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
