import test from 'node:test';
import assert from 'node:assert/strict';
import { assessRestore } from '../src/recovery/restore-guard.js';
import type { FactWatermarks } from '../src/recovery/fact-watermarks.js';

const marks = (overrides: Partial<FactWatermarks> = {}): FactWatermarks => ({
  auditEvents: 0,
  decisionAudit: 0,
  autonomyAuditEvents: 0,
  runEvents: 0,
  writerHandoffs: 0,
  ...overrides,
});

test('守卫：目标不存在或读不出（current undefined）→ 允许', () => {
  const result = assessRestore({ backup: { facts: marks({ auditEvents: 5 }) }, current: undefined });
  assert.equal(result.allowed, true);
  assert.equal(result.code, undefined);
});

test('守卫：备份没有水位而目标已有事实 → 拒绝 BACKUP_WATERMARK_UNKNOWN；目标全零则允许', () => {
  const refused = assessRestore({ backup: {}, current: marks({ auditEvents: 1 }) });
  assert.deepEqual(
    { allowed: refused.allowed, code: refused.code },
    { allowed: false, code: 'BACKUP_WATERMARK_UNKNOWN' },
  );
  const spared = assessRestore({ backup: {}, current: marks() });
  assert.equal(spared.allowed, true);
});

test('守卫：目标任一序号大于备份 → 拒绝 BACKUP_STALE_OVER_NEW_FACTS', () => {
  const result = assessRestore({ backup: { facts: marks({ auditEvents: 2 }) }, current: marks({ auditEvents: 3 }) });
  assert.equal(result.allowed, false);
  assert.equal(result.code, 'BACKUP_STALE_OVER_NEW_FACTS');
  assert.match(result.detail, /auditEvents/);
  // 领先的不是审计表而是交接表时同样拒绝
  const other = assessRestore({ backup: { facts: marks() }, current: marks({ writerHandoffs: 1 }) });
  assert.equal(other.code, 'BACKUP_STALE_OVER_NEW_FACTS');
});

test('守卫：目标水位全部不超过备份 → 允许（相等或更旧）', () => {
  const equal = assessRestore({
    backup: { facts: marks({ auditEvents: 3, runEvents: 1 }) },
    current: marks({ auditEvents: 3 }),
  });
  assert.equal(equal.allowed, true);
  const older = assessRestore({
    backup: { facts: marks({ auditEvents: 3 }) },
    current: marks({ auditEvents: 2 }),
  });
  assert.equal(older.allowed, true);
});
