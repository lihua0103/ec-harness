import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PlatformStore } from '../src/store.js';
import {
  orchestrationPlanActive,
  orchestrationPlanGet,
  orchestrationPlanInsert,
  orchestrationPlanList,
  orchestrationPlanStatusSet,
  type OrchestrationPlanRecord,
} from '../src/orchestration-plan-store.js';

/** 独立写连接：PlatformStore 负责建表，模块函数直接收这条连接。 */
const writable = (path: string): DatabaseSync => new DatabaseSync(path, { allowExtension: false });

const planRecord = (
  version: number,
  overrides: Partial<OrchestrationPlanRecord> = {},
): OrchestrationPlanRecord => ({
  workId: 'work-1',
  planId: 'plan-1',
  version,
  parentVersion: version === 1 ? null : version - 1,
  scenarioId: 'scenario.a',
  triggerObservationRef: null,
  changeReason: null,
  status: 'ACTIVE',
  digest: `digest-${version}`,
  document: JSON.stringify({ version }),
  createdAt: '2026-01-01T00:00:00.000Z',
  ...overrides,
});

test('plans round-trip with nullable columns and list in ascending version order', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-orchestration-plan-store-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    const db = writable(path);
    try {
      orchestrationPlanInsert(db, planRecord(2, { parentVersion: 1, changeReason: '扩半步' }));
      orchestrationPlanInsert(db, planRecord(1));
      const first = orchestrationPlanGet(db, 'plan-1', 1);
      assert.deepEqual(first, planRecord(1));
      assert.equal(first?.triggerObservationRef, null);
      assert.equal(first?.changeReason, null);
      const second = orchestrationPlanGet(db, 'plan-1', 2);
      assert.equal(second?.parentVersion, 1);
      assert.equal(second?.changeReason, '扩半步');
      assert.equal(orchestrationPlanGet(db, 'plan-1', 3), undefined);
      assert.deepEqual(orchestrationPlanList(db, 'work-1').map((plan) => plan.version), [1, 2]);
      assert.deepEqual(orchestrationPlanList(db, 'work-absent'), []);
    } finally {
      db.close();
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the active plan is the highest ACTIVE version and ignores other statuses', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-orchestration-plan-store-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    const db = writable(path);
    try {
      orchestrationPlanInsert(db, planRecord(1, { status: 'SUPERSEDED' }));
      orchestrationPlanInsert(db, planRecord(2));
      orchestrationPlanInsert(db, planRecord(3, { status: 'CONSERVATIVE' }));
      orchestrationPlanInsert(db, planRecord(1, { planId: 'plan-2', workId: 'work-2', version: 9 }));
      // work-1 的最高 ACTIVE 是第 2 版：第 3 版是保守回退，不参与调度。
      assert.equal(orchestrationPlanActive(db, 'work-1')?.version, 2);
      assert.equal(orchestrationPlanActive(db, 'work-2')?.version, 9);
      assert.equal(orchestrationPlanActive(db, 'work-absent'), undefined);
    } finally {
      db.close();
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a duplicate (planId, version) is rejected by the primary key', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-orchestration-plan-store-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    const db = writable(path);
    try {
      orchestrationPlanInsert(db, planRecord(1));
      assert.throws(() => orchestrationPlanInsert(db, planRecord(1)), /UNIQUE/);
      assert.equal(orchestrationPlanList(db, 'work-1').length, 1);
    } finally {
      db.close();
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('status CAS only applies when the current status equals the expectation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-orchestration-plan-store-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    const db = writable(path);
    try {
      orchestrationPlanInsert(db, planRecord(1));
      // 期望值不符（当前 ACTIVE，期望 SUPERSEDED）时不改，返回 false。
      assert.equal(orchestrationPlanStatusSet(db, 'plan-1', 1, 'CONSERVATIVE', 'SUPERSEDED'), false);
      assert.equal(orchestrationPlanGet(db, 'plan-1', 1)?.status, 'ACTIVE');
      // 期望值相符时改成 SUPERSEDED。
      assert.equal(orchestrationPlanStatusSet(db, 'plan-1', 1, 'SUPERSEDED', 'ACTIVE'), true);
      assert.equal(orchestrationPlanGet(db, 'plan-1', 1)?.status, 'SUPERSEDED');
      // 现状已是 SUPERSEDED，再次按 ACTIVE 期望改就不成立；不存在的版本同样 false。
      assert.equal(orchestrationPlanStatusSet(db, 'plan-1', 1, 'ACTIVE', 'ACTIVE'), false);
      assert.equal(orchestrationPlanStatusSet(db, 'plan-1', 2, 'ACTIVE', 'ACTIVE'), false);
    } finally {
      db.close();
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
