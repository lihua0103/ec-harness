import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PlatformStore } from '../src/store.js';
import {
  launchExitEvidenceGet,
  launchExitEvidenceListByRun,
  launchExitEvidencePut,
  type LaunchExitEvidenceRecord,
} from '../src/exit-evidence-store.js';

const evidenceRecord = (launchId: string, patch: Partial<LaunchExitEvidenceRecord> = {}): LaunchExitEvidenceRecord => ({
  launchId,
  runId: 'run-1',
  exitScope: 'process-tree',
  processTreeExited: true,
  evidenceRef: 'sha256:abc',
  observedAt: '2026-01-01T00:00:00.000Z',
  ...patch,
});

test('exit evidence round-trips with the three-state process tree column', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-exit-evidence-store-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    try {
      const db = new DatabaseSync(path, { allowExtension: false });
      try {
        launchExitEvidencePut(db, evidenceRecord('launch-exited', { processTreeExited: true }));
        launchExitEvidencePut(db, evidenceRecord('launch-running', {
          processTreeExited: false, evidenceRef: null, observedAt: '2026-01-01T00:00:01.000Z',
        }));
        launchExitEvidencePut(db, evidenceRecord('launch-unknown', {
          processTreeExited: null, observedAt: '2026-01-01T00:00:02.000Z',
        }));

        assert.deepEqual(launchExitEvidenceGet(db, 'launch-exited'), evidenceRecord('launch-exited'));
        assert.deepEqual(launchExitEvidenceGet(db, 'launch-running'), evidenceRecord('launch-running', {
          processTreeExited: false, evidenceRef: null, observedAt: '2026-01-01T00:00:01.000Z',
        }));
        assert.deepEqual(launchExitEvidenceGet(db, 'launch-unknown'), evidenceRecord('launch-unknown', {
          processTreeExited: null, observedAt: '2026-01-01T00:00:02.000Z',
        }));
        assert.equal(launchExitEvidenceGet(db, 'launch-missing'), undefined);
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

test('putting the same launch id overwrites the row instead of adding a second one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-exit-evidence-store-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    try {
      const db = new DatabaseSync(path, { allowExtension: false });
      try {
        launchExitEvidencePut(db, evidenceRecord('launch-1', { processTreeExited: null, evidenceRef: null }));
        launchExitEvidencePut(db, evidenceRecord('launch-1', {
          processTreeExited: true, evidenceRef: 'sha256:def', observedAt: '2026-01-02T00:00:00.000Z',
        }));

        assert.deepEqual(launchExitEvidenceGet(db, 'launch-1'), evidenceRecord('launch-1', {
          processTreeExited: true, evidenceRef: 'sha256:def', observedAt: '2026-01-02T00:00:00.000Z',
        }));
        assert.equal(db.prepare('SELECT COUNT(*) AS count FROM launch_exit_evidence').get()?.count, 1);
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

test('run listing returns only that run in observed_at order', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-exit-evidence-store-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    try {
      const db = new DatabaseSync(path, { allowExtension: false });
      try {
        launchExitEvidencePut(db, evidenceRecord('launch-b', {
          runId: 'run-2', observedAt: '2026-01-03T00:00:00.000Z',
        }));
        launchExitEvidencePut(db, evidenceRecord('launch-a', {
          runId: 'run-2', observedAt: '2026-01-02T00:00:00.000Z',
        }));
        launchExitEvidencePut(db, evidenceRecord('launch-other', { runId: 'run-1' }));

        assert.deepEqual(
          launchExitEvidenceListByRun(db, 'run-2').map((row) => row.launchId),
          ['launch-a', 'launch-b'],
        );
        assert.deepEqual(launchExitEvidenceListByRun(db, 'run-missing'), []);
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
