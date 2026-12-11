import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PlatformStore } from '../src/store.js';
import {
  releaseReceiptGet,
  releaseReceiptInsert,
  releaseReceiptLatest,
  type ReleaseTierReceiptRecord,
} from '../src/release-receipt-store.js';

const receiptRecord = (receiptId: string, patch: Partial<ReleaseTierReceiptRecord> = {}): ReleaseTierReceiptRecord => ({
  receiptId,
  appId: 'app.clinical',
  appVersion: '1.2.0',
  releaseDigest: 'sha256:release',
  tier: 'A1',
  autoReleasable: true,
  environment: 'staging',
  dataClass: 'synthetic',
  independence: 'independent',
  decidedAt: '2026-01-01T00:00:00.000Z',
  actor: 'release-bot',
  document: '{"tier":"A1"}',
  ...patch,
});

test('a release receipt round-trips with tier and boolean columns intact', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-release-receipt-store-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    try {
      const db = new DatabaseSync(path, { allowExtension: false });
      try {
        releaseReceiptInsert(db, receiptRecord('receipt-a1'));
        releaseReceiptInsert(db, receiptRecord('receipt-a2', {
          tier: 'A2', autoReleasable: false, environment: 'production', dataClass: 'personal',
        }));

        assert.deepEqual(releaseReceiptGet(db, 'receipt-a1'), receiptRecord('receipt-a1'));
        assert.deepEqual(releaseReceiptGet(db, 'receipt-a2'), receiptRecord('receipt-a2', {
          tier: 'A2', autoReleasable: false, environment: 'production', dataClass: 'personal',
        }));
        assert.equal(releaseReceiptGet(db, 'receipt-missing'), undefined);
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

test('the latest receipt is chosen by the maximum decided_at among the matching release only', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-release-receipt-store-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    try {
      const db = new DatabaseSync(path, { allowExtension: false });
      try {
        releaseReceiptInsert(db, receiptRecord('receipt-old', { tier: 'A2', autoReleasable: false }));
        releaseReceiptInsert(db, receiptRecord('receipt-new', {
          tier: 'A1', decidedAt: '2026-01-03T00:00:00.000Z', autoReleasable: true,
        }));
        // 同应用不同版本、同版本不同摘要都不算同一发布，不得混入。
        releaseReceiptInsert(db, receiptRecord('receipt-other-version', {
          appVersion: '1.3.0', decidedAt: '2026-02-01T00:00:00.000Z',
        }));
        releaseReceiptInsert(db, receiptRecord('receipt-other-digest', {
          releaseDigest: 'sha256:other', decidedAt: '2026-02-01T00:00:00.000Z',
        }));

        assert.equal(releaseReceiptLatest(db, 'app.clinical', '1.2.0', 'sha256:release')?.receiptId, 'receipt-new');
        assert.equal(releaseReceiptLatest(db, 'app.clinical', '1.3.0', 'sha256:release')?.receiptId, 'receipt-other-version');
        assert.equal(releaseReceiptLatest(db, 'app.clinical', '9.9.9', 'sha256:release'), undefined);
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

test('a duplicate receipt id is rejected by the primary key', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-release-receipt-store-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    try {
      const db = new DatabaseSync(path, { allowExtension: false });
      try {
        releaseReceiptInsert(db, receiptRecord('receipt-a1'));
        assert.throws(() => releaseReceiptInsert(db, receiptRecord('receipt-a1', { tier: 'A2' })), /UNIQUE/);
        assert.equal(releaseReceiptGet(db, 'receipt-a1')?.tier, 'A1');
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
