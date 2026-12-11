import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PlatformStore } from '../src/store.js';
import { globalStopGet, globalStopSet } from '../src/global-stop-store.js';

test('reading the global stop before any write returns the all-zero record without writing a row', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-global-stop-store-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    try {
      const db = new DatabaseSync(path, { allowExtension: false });
      try {
        assert.deepEqual(globalStopGet(db), {
          active: false, epoch: 0, triggeredBy: null, triggeredAt: null, releasedBy: null, releasedAt: null,
        });
        assert.equal(db.prepare('SELECT COUNT(*) AS count FROM global_stop').get()?.count, 0);
        // 再读一次仍是全零值：读路径不落库。
        assert.equal(globalStopGet(db).active, false);
      } finally {
        db.close();
      }
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the triggered state survives a store reopen and reads back as a boolean', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-global-stop-store-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    try {
      const db = new DatabaseSync(path, { allowExtension: false });
      try {
        globalStopSet(db, {
          active: true,
          epoch: 7,
          triggeredBy: 'operator-1',
          triggeredAt: '2026-01-01T00:00:00.000Z',
          releasedBy: null,
          releasedAt: null,
        });
      } finally {
        db.close();
      }
    } finally {
      store.close();
    }
    const reopened = new PlatformStore(path);
    try {
      const db = new DatabaseSync(path, { readOnly: true, allowExtension: false });
      try {
        const read = globalStopGet(db);
        assert.equal(read.active, true);
        assert.equal(read.epoch, 7);
        assert.equal(read.triggeredBy, 'operator-1');
        // 库内仍是 0/1 整型，模块边界才转 boolean。
        assert.equal(db.prepare('SELECT active FROM global_stop WHERE id=1').get()?.active, 1);
      } finally {
        db.close();
      }
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('setting the global stop inserts the single row and a second set overwrites it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-global-stop-store-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    try {
      const db = new DatabaseSync(path, { allowExtension: false });
      try {
        const triggered = {
          active: true,
          epoch: 1,
          triggeredBy: 'operator-1',
          triggeredAt: '2026-01-01T00:00:00.000Z',
          releasedBy: null,
          releasedAt: null,
        };
        globalStopSet(db, triggered);
        assert.deepEqual(globalStopGet(db), triggered);
        assert.equal(db.prepare('SELECT COUNT(*) AS count FROM global_stop').get()?.count, 1);

        const released = {
          active: false,
          epoch: 2,
          triggeredBy: 'operator-1',
          triggeredAt: '2026-01-01T00:00:00.000Z',
          releasedBy: 'operator-2',
          releasedAt: '2026-01-02T00:00:00.000Z',
        };
        globalStopSet(db, released);
        assert.deepEqual(globalStopGet(db), released);
        assert.equal(db.prepare('SELECT COUNT(*) AS count FROM global_stop').get()?.count, 1);
        assert.equal(db.prepare('SELECT active FROM global_stop WHERE id=1').get()?.active, 0);
      } finally {
        db.close();
      }
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
