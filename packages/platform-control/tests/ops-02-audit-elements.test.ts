/** OPS-02 回归：自治审计检索视图补齐「依据（basis）」与「档位（level，列 autonomy_level）」，
 *  四要素 actor/basis/level/outcome 恒在；旧记录（basis 列为 NULL）按 null 如实给出，其余字段不变。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { AutonomyAuditRow } from '../src/autonomy-audit-store.js';
import {
  handleAuditRequest,
  type AuditRouteDeps,
  type AuditRouteRequest,
} from '../src/autonomy/audit-routes.js';
import type { Principal } from '../src/policy.js';

const operator: Principal = { actorId: 'session:ops-02-audit', kind: 'operator', orgId: 'tenant-a' };

/** 一条完整四要素的自治审计读回行。 */
const auditRow = (overrides: Partial<AutonomyAuditRow> = {}): AutonomyAuditRow => ({
  sequence: 7,
  eventId: 'evt-1',
  traceId: 'trace-1',
  eventType: 'AUTO_RELEASE',
  tenantId: 'tenant-a',
  actor: 'runtime-agent-1',
  action: 'vital.signs.log',
  autonomyLevel: 'A2',
  basis: '["POLICY:P-1"]',
  outcome: 'ALLOWED',
  at: '2026-12-10T00:00:00.000Z',
  document: JSON.stringify({ type: 'AUTO_RELEASE' }),
  ...overrides,
});

/** 端口适配：只让自治检索返回给定行，其余端口给空结论。 */
const deps = (items: readonly AutonomyAuditRow[]): AuditRouteDeps => ({
  authorize: () => undefined,
  auditList: () => ({ items: [], total: 0 }),
  integrity: () => ({ count: 0, headDigest: '0'.repeat(64), chainConsistent: true, breaks: [], gaps: [], anchor: 'UNCONFIRMED' }),
  autonomyQuery: () => ({ items, total: items.length }),
  completeness: () => ({ total: 0, complete: 0, ratio: 0, corrupted: 0 }),
});

const requestOf = (path: string): AuditRouteRequest => {
  const url = new URL(`http://127.0.0.1${path}`);
  return {
    method: 'GET',
    segments: url.pathname.split('/').filter(Boolean),
    query: url.searchParams,
    readJsonBody: async () => undefined,
    principal: operator,
  };
};

/** 调一次自治审计检索，返回视图条目。 */
const autonomyItems = async (items: readonly AutonomyAuditRow[]): Promise<Array<Record<string, unknown>>> => {
  const result = await handleAuditRequest(deps(items), requestOf('/api/audit/autonomy'));
  assert.ok(result !== null);
  assert.equal(result.status, 200);
  return (result.body as { items: Array<Record<string, unknown>> }).items;
};

test('自治审计视图带 basis 与 level，四要素齐全且旧字段保留', async () => {
  const [item] = await autonomyItems([auditRow()]);
  assert.equal(item.basis, '["POLICY:P-1"]');
  assert.equal(item.level, 'A2');
  // 向后兼容：库列名对应的 autonomyLevel 仍在，不被 level 别名替换。
  assert.equal(item.autonomyLevel, 'A2');
  assert.equal(item.actor, 'runtime-agent-1');
  assert.equal(item.outcome, 'ALLOWED');
  for (const key of ['actor', 'basis', 'level', 'outcome']) {
    assert.notEqual(item[key], null, `${key} 是 OPS-02 四要素之一`);
    assert.notEqual(item[key], undefined, `${key} 是 OPS-02 四要素之一`);
  }
});

test('旧记录 basis 列为 NULL：视图给 basis:null，level 仍取自 autonomy_level', async () => {
  const [item] = await autonomyItems([auditRow({ eventId: 'evt-legacy', basis: undefined, autonomyLevel: 'A1' })]);
  assert.equal(Object.hasOwn(item, 'basis'), true);
  assert.equal(item.basis, null);
  assert.equal(item.level, 'A1');
  assert.equal(item.autonomyLevel, 'A1');
});
