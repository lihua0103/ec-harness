// ISO-01/ISO-02 取证生产装配：由 store 的 db 兼容视图构造取证服务——容器试点经它落库；
// 拿不到 db 的 store（{} 或 undefined）不装配。PG 与 SQLite 共用同一写路径（db 兼容视图）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PlatformStore } from '../src/store.js';
import { applyIsolationSchema } from '../src/isolation/isolation-schema.js';
import { createIsolationEvidenceWiring } from '../src/isolation/isolation-evidence-wiring.js';

const AT = '2026-01-01T00:00:00.000Z';

test('装配：有 db 就返回取证服务，recordContainerPilot 落库可读回', () => {
  const dir = mkdtempSync(join(tmpdir(), 'iso-evidence-wiring-'));
  const store = new PlatformStore(join(dir, 'control.sqlite'));
  try {
    applyIsolationSchema(store.db);
    const wiring = createIsolationEvidenceWiring(store, () => AT);
    assert.ok(wiring !== undefined);
    wiring.recordContainerPilot({ outcome: 'PASS', detail: 'x', evidenceRef: 'isolation_evidence:container-pilot' });
    // isolationEvidenceList 只回三项固定名（缺项不在结果里），container-pilot 直查表读回。
    const rows = store.db.prepare(
      'SELECT evidence_name, ok, measured_at FROM isolation_evidence WHERE evidence_name = ?',
    ).all('container-pilot') as Array<{ evidence_name: string; ok: number; measured_at: string }>;
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.ok, 1);
    assert.equal(rows[0]!.measured_at, AT);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('装配：同一条试点重复记 FAIL 覆盖写，仍只有一行', () => {
  const dir = mkdtempSync(join(tmpdir(), 'iso-evidence-wiring-'));
  const store = new PlatformStore(join(dir, 'control.sqlite'));
  try {
    applyIsolationSchema(store.db);
    const wiring = createIsolationEvidenceWiring(store, () => AT)!;
    wiring.recordContainerPilot({ outcome: 'PASS', detail: 'x', evidenceRef: 'isolation_evidence:container-pilot' });
    wiring.recordContainerPilot({ outcome: 'FAIL', detail: 'docker 试点失败', evidenceRef: 'isolation_evidence:container-pilot' });
    const rows = store.db.prepare(
      'SELECT ok, measured_at FROM isolation_evidence WHERE evidence_name = ?',
    ).all('container-pilot') as Array<{ ok: number; measured_at: string }>;
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.ok, 0);
    assert.equal(rows[0]!.measured_at, AT);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('装配：拿不到 db（{} 或 undefined）返回 undefined，不装配', () => {
  assert.equal(createIsolationEvidenceWiring({}), undefined);
  assert.equal(createIsolationEvidenceWiring(undefined), undefined);
});
