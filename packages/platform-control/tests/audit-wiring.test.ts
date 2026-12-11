/** 审计接线用例：真实临时库（PlatformStore 建表 + 同一句柄注入接线），覆盖四个端口的路由
 *  成功路径、completeness 多带的 corrupted、完整性结构，以及无 audit.read 时的授权错误。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AutonomyAuditEvent } from '@ec-clinical/platform-runtime';
import { PlatformStore } from '../src/store.js';
import { AuthorizationError, LocalOperatorPolicy, type Principal } from '../src/policy.js';
import { autonomyAuditRecordOf } from '../src/autonomy/audit-recorder.js';
import { createAuditWiring } from '../src/wiring/audit-wiring.js';

const operator: Principal = { actorId: 'session:audit-wiring', kind: 'operator' };
/** 服务主体没有 audit.read，用来验证鉴权拦截。 */
const servicePrincipal: Principal = { actorId: 'svc-1', kind: 'service' };

const baseEvent: AutonomyAuditEvent = {
  type: 'AUTO_RELEASE',
  tenantId: 'tenant-a',
  actor: 'runtime-agent-1',
  assertionDigest: 'digest-1',
  role: 'physician',
  basis: ['POLICY_RULE_MATCHED'],
  level: 'A2',
  action: 'vital.signs.log',
  object: { kind: 'run', id: 'run-1', version: '1' },
  epoch: 1,
  outcome: 'ALLOWED',
  evidenceRefs: ['run:run-1/evidence.json'],
  traceId: 'trace-1',
  at: '2026-12-10T00:00:00.000Z',
};

/** 临时库 + 接线；用例结束关闭连接并删目录。 */
const fixture = (t: import('node:test').TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), 'ctrl-audit-wiring-'));
  const store = new PlatformStore(join(dir, 'control.sqlite'));
  const policy = new LocalOperatorPolicy();
  const wiring = createAuditWiring({
    db: store.db,
    authorize: (principal, action, resource) => policy.authorize(principal, action, resource),
    now: () => '2026-12-10T00:00:00.000Z',
  });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { store, wiring };
};

const requestOf = (path: string, principal: Principal = operator) => {
  const url = new URL(`http://127.0.0.1${path}`);
  return {
    method: 'GET',
    segments: url.pathname.split('/').filter(Boolean),
    query: url.searchParams,
    principal,
  };
};

test('操作审计列表：返回 { items, total }，条目只带工作台合同字段', async (t) => {
  const { store, wiring } = fixture(t);
  store.audit('clinical.dm', 'PROJECT_CREATED', 'project-1', { note: 'first' });
  store.audit('clinical.dm', 'RUN_STARTED', 'run-1', { note: 'second' });

  const result = await wiring.handle(
    'GET',
    ['api', 'audit'],
    new URL('http://127.0.0.1/api/audit').searchParams,
    operator,
  );
  assert.equal(result?.status, 200);
  const body = result?.body as { items: Array<Record<string, unknown>>; total: number };
  assert.equal(body.total, 2);
  assert.equal(body.items.length, 2);
  assert.deepEqual(Object.keys(body.items[0]).sort(), ['action', 'actor', 'createdAt', 'details', 'sequence', 'target']);
});

test('completeness：total 含损坏行，corrupted 为数字且按损坏行数计', async (t) => {
  const { store, wiring } = fixture(t);
  // 一条可解析事件 + 一条 document 解析失败的损坏行（走 store 的追加口写原样文本）。
  store.autonomyAuditAppend(autonomyAuditRecordOf(baseEvent));
  store.autonomyAuditAppend({ ...autonomyAuditRecordOf({ ...baseEvent, traceId: 'trace-2' }), eventId: 'broken-1', document: 'not-json' });

  const result = await wiring.handle(
    'GET',
    ['api', 'audit', 'completeness'],
    new URL('http://127.0.0.1/api/audit/completeness').searchParams,
    operator,
  );
  assert.equal(result?.status, 200);
  const body = result?.body as { total: number; complete: number; ratio: number | null; corrupted?: number };
  assert.equal(body.total, 2);
  assert.equal(body.complete, 1);
  assert.equal(body.ratio, 0.5);
  // 端口直接调用才能看到 corrupted：路由合同只映射 total / complete / ratio。
  const stats = wiring.ports.completeness({});
  assert.equal(typeof stats.corrupted, 'number');
  assert.equal(stats.corrupted, 1);
  assert.equal(stats.total, 2);
});

test('integrity：返回结构完整的五个字段，锚点如实为未确认', async (t) => {
  const { store, wiring } = fixture(t);
  store.audit('clinical.dm', 'PROJECT_CREATED', 'project-1', { note: 'first' });

  const result = await wiring.handle(
    'GET',
    ['api', 'audit', 'integrity'],
    new URL('http://127.0.0.1/api/audit/integrity').searchParams,
    operator,
  );
  assert.equal(result?.status, 200);
  const body = result?.body as Record<string, unknown>;
  assert.deepEqual(
    Object.keys(body).sort(),
    ['anchorConfirmed', 'continuous', 'entries', 'firstBrokenSequence', 'headDigest'],
  );
  assert.equal(body.entries, 1);
  assert.equal(body.continuous, true);
  assert.equal(body.anchorConfirmed, false);
  assert.equal(body.firstBrokenSequence, null);
  assert.match(String(body.headDigest), /^[0-9a-f]{64}$/);
});

test('无 audit.read 的主体：四个 op 都抛授权错误，未匹配路径返回 null', async (t) => {
  const { wiring } = fixture(t);
  for (const path of ['/api/audit', '/api/audit/integrity', '/api/audit/autonomy', '/api/audit/completeness']) {
    const request = requestOf(path, servicePrincipal);
    await assert.rejects(
      () => wiring.handle(request.method, request.segments, request.query, request.principal),
      (error: unknown) => error instanceof AuthorizationError && error.code === 'PLATFORM_AUTHORIZATION_DENIED',
      `${path} 应被鉴权拦下`,
    );
  }

  const unmatched = await wiring.handle(
    'GET',
    ['api', 'works'],
    new URL('http://127.0.0.1/api/works').searchParams,
    operator,
  );
  assert.equal(unmatched, null);
});
