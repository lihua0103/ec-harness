/** ENG-04 / REG-15 接线用例：三类出口接到真实调用点后的开关两态。
 *  关：审计写入、审计导出、日志输出与接线前逐字一致（零行为变更）。
 *  开：受保护字段等长原位替换，非敏感字段、结构与分隔符位置不变。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService, type RunExecutor } from '../src/service.js';
import { createLogger } from '../src/observability.js';
import type { Principal } from '../src/policy.js';
import type { AuditEntry } from '../src/store.js';

const operator: Principal = { actorId: 'session:data-security', kind: 'operator' };

class NoopExecutor implements RunExecutor {
  readonly kind = 'noop';
  async dispatch(input: { launchId?: string; fencingToken?: number }) {
    return { launchId: input.launchId ?? 'launch-noop', fencingToken: input.fencingToken ?? 1 };
  }
  async cancel(): Promise<boolean> {
    return true;
  }
}

/** 服务私有审计出口与 store 的结构视图：直接驱动通用审计点，验证开关两态。 */
type AuditSeam = {
  auditRunCommandEvent: (owner: Principal, event: Record<string, unknown>) => void;
  store: { audit: (actor: string, action: string, target: string, details: unknown) => void };
};

const setup = async (desensitize: boolean) => {
  const root = await mkdtemp(join(tmpdir(), 'platform-data-security-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), new NoopExecutor(), undefined, {
    dataSecurity: { desensitize },
  });
  const seam = service as unknown as AuditSeam;
  const cleanup = async () => {
    service.close();
    await rm(root, { recursive: true, force: true });
  };
  return { service, seam, cleanup };
};

const findEntry = (service: PlatformControlService, action: string): AuditEntry => {
  const entry = service.audit(0, 50, operator).items.find((item) => item.action === action);
  assert.ok(entry, `audit entry ${action} written`);
  return entry;
};

test('audit outlet: switch off writes the exact details object (zero behaviour change)', async () => {
  const { service, seam, cleanup } = await setup(false);
  try {
    const details = { patientId: 'S-0001-2345', subjectName: '张三', visitCount: 3, note: 'stable' };
    seam.auditRunCommandEvent(operator, { event: 'TEST_AUDIT_EVENT', runId: 'run-1', ...details });
    assert.deepEqual(findEntry(service, 'TEST_AUDIT_EVENT').details, details);
  } finally {
    await cleanup();
  }
});

test('audit outlet: switch on replaces protected fields in place, others untouched', async () => {
  const { service, seam, cleanup } = await setup(true);
  try {
    const details = { patientId: 'S-0001-2345', subjectName: '张三', visitCount: 3, note: 'stable' };
    seam.auditRunCommandEvent(operator, { event: 'TEST_AUDIT_EVENT', runId: 'run-1', ...details });
    const stored = findEntry(service, 'TEST_AUDIT_EVENT').details as Record<string, unknown>;
    assert.notEqual(stored.patientId, details.patientId);
    assert.equal((stored.patientId as string).length, details.patientId.length);
    assert.notEqual(stored.subjectName, details.subjectName);
    assert.equal((stored.subjectName as string).length, details.subjectName.length);
    assert.doesNotMatch(String(stored.patientId), /[[\](){}*#]/, 'no markers added');
    assert.equal(stored.visitCount, 3);
    assert.equal(stored.note, 'stable');
  } finally {
    await cleanup();
  }
});

test('export outlet: switch off exports the stored entry verbatim', async () => {
  const { service, seam, cleanup } = await setup(false);
  try {
    seam.store.audit('operator', 'SEEDED_EXPORT_EVENT', 'target-off', { patientId: 'S-9', note: 'ok' });
    const exported = service.auditExport(operator, { target: 'target-off', limit: 10 });
    assert.equal(exported.count, 1);
    const line = JSON.parse(exported.lines[0] as string) as { details: unknown; target: string };
    assert.deepEqual(line.details, { patientId: 'S-9', note: 'ok' });
    assert.equal(line.target, 'target-off');
  } finally {
    await cleanup();
  }
});

test('export outlet: switch on redacts protected fields before the export line is chained', async () => {
  const { service, seam, cleanup } = await setup(true);
  try {
    seam.store.audit('operator', 'SEEDED_EXPORT_EVENT', 'target-on', { patientId: 'S-9', note: 'ok' });
    const exported = service.auditExport(operator, { target: 'target-on', limit: 10 });
    assert.equal(exported.count, 1);
    const line = JSON.parse(exported.lines[0] as string) as { details: Record<string, unknown> };
    assert.notEqual(line.details.patientId, 'S-9');
    assert.equal((line.details.patientId as string).length, 'S-9'.length);
    assert.equal(line.details.note, 'ok');
  } finally {
    await cleanup();
  }
});

test('log outlet: switch off emits fields unchanged, switch on redacts protected fields', () => {
  const collect = () => {
    const lines: string[] = [];
    return { lines, sink: (line: string) => lines.push(line) };
  };
  const off = collect();
  createLogger(off.sink, { desensitize: false }).error('test.event', { patientId: 'S-1', visitCount: 2 });
  const offEntry = JSON.parse(off.lines[0] as string) as Record<string, unknown>;
  assert.equal(offEntry.patientId, 'S-1');
  assert.equal(offEntry.visitCount, 2);

  const on = collect();
  createLogger(on.sink, { desensitize: true }).error('test.event', {
    patientId: 'S-0001',
    subjectName: '张三',
    visitCount: 2,
  });
  const onEntry = JSON.parse(on.lines[0] as string) as Record<string, unknown>;
  assert.notEqual(onEntry.patientId, 'S-0001');
  assert.equal((onEntry.patientId as string).length, 'S-0001'.length);
  assert.notEqual(onEntry.subjectName, '张三');
  assert.equal((onEntry.subjectName as string).length, '张三'.length);
  assert.equal(onEntry.visitCount, 2);
});
