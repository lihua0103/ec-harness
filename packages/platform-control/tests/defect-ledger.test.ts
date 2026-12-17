// OPS-04 / REG-08 缺陷台账：PG 表 + store 函数 + service 方法 + HTTP 端点的登记与查询。
// 登记幂等（同编号只写一次，首次为准）、非法输入零写入、可按编号与清单查询；
// 并把门禁挂死（REG-08）已复现修复的根因结论作为一例真实登记进台账（测试内登记）。
// 全部合成夹具与临时目录。
import test from 'node:test';
import assert from 'node:assert/strict';
import type { IncomingMessage } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { applyDefectLedgerSchema, defectOf, listDefects, recordDefect } from '../src/ops/defect-ledger.js';
import { PlatformControlService } from '../src/service.js';
import { startWorkbenchServer, type RunningWorkbenchApi } from '../src/http.js';
import { PlatformError } from '../src/registry.js';
import type { Principal } from '../src/policy.js';
import { PlatformStore } from '../src/store.js';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';
import type { PgConnection } from '../src/pg/pg-connection.js';

const operator: Principal = { actorId: 'dev:ops-registrar', kind: 'operator' };
/** qa 只有 audit.read：能查台账，不能登记（run.reconcile 不在其角色集）。 */
const qa: Principal = { actorId: 'dev:qa', kind: 'operator', role: 'qa' };

const T0 = '2026-01-01T00:00:00.000Z';

const ledgerDb = (t: TestContext): PgConnection => {
  const db = openFixtureDb(t);
  applyDefectLedgerSchema(db);
  return db;
};

const expectInputInvalid = (error: unknown): boolean =>
  error instanceof PlatformError && error.code === 'DEFECT_LEDGER_INPUT_INVALID';

/** REG-08 门禁挂死的真实根因结论（child-worker.ts killTree 的树杀 + 句柄兜底修复），
 *  复现用例引用指向 audit-worker-lifecycle.test.ts 的两个用例。 */
const reg08Record = {
  defectId: 'REG-08-gate-hang-orphan-child',
  rootCause: '门禁挂死根因：子进程不理会 cancel 时 killTree 全额预算只等 taskkill，满载下 taskkill '
    + '自身 spawn 不起且回调无可用原因即返回，孤儿进程持有 stdio 管道使宿主进程永不退出，'
    + '整个测试套件挂到门禁硬超时。修复：树杀先走（趁根进程存活遍历后代）、回调到期后对仍归属'
    + '本执行器的子进程句柄兜底终止（killDirect），worker 绝不比执行器活得更久。',
  reproRefs: [
    'packages/platform-control/tests/audit-worker-lifecycle.test.ts#B02 child late cancellation observes stop branch (domain proof=false)',
    'packages/platform-control/tests/audit-worker-lifecycle.test.ts#B02 executor.close() 兜底终止不退出的子进程（REG-08：孤儿会让宿主进程永不退出）',
    'packages/platform-control/src/child-worker.ts#killTree（taskkill 半预算 + 句柄兜底）',
  ],
  status: 'VERIFIED' as const,
};

test('缺陷登记幂等：同编号重复登记只保留首次，读回字段一致', (t) => {
  const db = ledgerDb(t);
  try {
    const first = recordDefect(db, reg08Record, operator.actorId, T0);
    assert.equal(first.created, true);
    assert.equal(first.entry.defectId, 'REG-08-gate-hang-orphan-child');
    assert.equal(first.entry.status, 'VERIFIED');
    assert.equal(first.entry.recordedBy, operator.actorId);
    assert.deepEqual([...first.entry.reproRefs], reg08Record.reproRefs);

    // 幂等：同编号再登记（内容不同）不覆盖、不写第二行，读回首次登记。
    const replay = recordDefect(db, { ...reg08Record, rootCause: '不应覆盖首次结论', status: 'CLOSED' }, qa.actorId, '2026-01-03T00:00:00.000Z');
    assert.equal(replay.created, false);
    assert.equal(replay.entry.rootCause, reg08Record.rootCause);
    assert.equal(replay.entry.status, 'VERIFIED');
    assert.equal(replay.entry.recordedBy, operator.actorId);
    assert.equal(listDefects(db).length, 1);
  } finally {
    closeFixtureDb(db);
  }
});

test('缺陷登记非法输入零写入：根因结论空、状态越界、复现引用含非字符串', (t) => {
  const db = ledgerDb(t);
  try {
    assert.throws(() => recordDefect(db, { defectId: 'D-1', rootCause: '   ' }, operator.actorId, T0), expectInputInvalid);
    assert.throws(
      () => recordDefect(db, { defectId: 'D-1', rootCause: '结论', status: 'UNKNOWN' as never }, operator.actorId, T0),
      expectInputInvalid,
    );
    assert.throws(
      () => recordDefect(db, { defectId: 'D-1', rootCause: '结论', reproRefs: [42 as never] }, operator.actorId, T0),
      expectInputInvalid,
    );
    assert.throws(
      () => recordDefect(db, { defectId: 'bad id!', rootCause: '结论' }, operator.actorId, T0),
      (error: unknown) => expectInputInvalid(error)
        && (error as { cause?: { code?: string } }).cause?.code === 'PLATFORM_IDENTIFIER_INVALID',
      '非法编号必须是台账输入错误，原始标识错误挂在 cause',
    );
    // 读口同样按台账业务口径拒绝非法编号（只读，零写入）。
    assert.throws(() => defectOf(db, 'bad id!'), expectInputInvalid);
    assert.equal(listDefects(db).length, 0, '非法输入必须零写入');
  } finally {
    closeFixtureDb(db);
  }
});

test('缺陷台账可查询：按编号取单条、全量按编号稳定排序、未登记返回 undefined', (t) => {
  const db = ledgerDb(t);
  try {
    recordDefect(db, { defectId: 'B-2', rootCause: '第二条根因' }, operator.actorId, T0);
    recordDefect(db, reg08Record, operator.actorId, T0);
    const all = listDefects(db);
    assert.deepEqual(all.map((entry) => entry.defectId), ['B-2', 'REG-08-gate-hang-orphan-child']);
    const hit = defectOf(db, 'REG-08-gate-hang-orphan-child');
    assert.equal(hit?.rootCause, reg08Record.rootCause);
    assert.equal(defectOf(db, 'NOT-REGISTERED'), undefined);
  } finally {
    closeFixtureDb(db);
  }
});

/** 真实服务面 + HTTP：登记（201）/ 幂等重放（200）/ 查询（200）/ 无权限 403。 */
const httpSetup = async (): Promise<{ api: RunningWorkbenchApi; close: () => Promise<void> }> => {
  const root = await mkdtemp(join(tmpdir(), 'ops04-defect-ledger-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'));
  const api = await startWorkbenchServer({
    service,
    authenticate: (req: IncomingMessage): Principal =>
      req.headers['x-test-role'] === 'qa' ? qa : operator,
  });
  return {
    api,
    close: async () => {
      await api.close();
      service.close();
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
};

const call = async (api: RunningWorkbenchApi, method: string, path: string, body?: unknown, role?: 'qa') => {
  const response = await fetch(`${api.url}${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(role === undefined ? {} : { 'x-test-role': role }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
};

test('HTTP 缺陷台账：登记 201 → 幂等重放 200 → 清单/单条可查 → 非登记岗 403、可读岗 200', async () => {
  const ctx = await httpSetup();
  try {
    const denied = await call(ctx.api, 'POST', '/api/defects', reg08Record, 'qa');
    assert.equal(denied.status, 403);

    const created = await call(ctx.api, 'POST', '/api/defects', reg08Record);
    assert.equal(created.status, 201);
    assert.equal(created.body?.created, true);
    assert.equal(created.body?.entry?.defectId, 'REG-08-gate-hang-orphan-child');
    assert.equal(created.body?.entry?.status, 'VERIFIED');

    const replay = await call(ctx.api, 'POST', '/api/defects', { ...reg08Record, status: 'CLOSED' });
    assert.equal(replay.status, 200);
    assert.equal(replay.body?.created, false, '同编号重放不覆盖首次登记');
    assert.equal(replay.body?.entry?.status, 'VERIFIED');

    const listed = await call(ctx.api, 'GET', '/api/defects', undefined, 'qa');
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.body?.items?.map((entry: { defectId: string }) => entry.defectId), ['REG-08-gate-hang-orphan-child']);

    const single = await call(ctx.api, 'GET', '/api/defects/REG-08-gate-hang-orphan-child', undefined, 'qa');
    assert.equal(single.status, 200);
    assert.equal(single.body?.item?.rootCause, reg08Record.rootCause);

    const missing = await call(ctx.api, 'GET', '/api/defects/NOT-REGISTERED', undefined, 'qa');
    assert.equal(missing.status, 200);
    assert.equal(missing.body?.item, null);
  } finally {
    await ctx.close();
  }
});

test('服务面 recordDefect：登记写审计，幂等重放不重复写审计', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ops04-defect-audit-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'));
  try {
    const db = (service as unknown as { store: PlatformStore }).store.db;
    const auditCount = (): number => Number(db.prepare(
      "SELECT COUNT(*) AS count FROM audit_events WHERE action='DEFECT_RECORDED'",
    ).get()?.count);

    const first = service.recordDefect(reg08Record, operator);
    assert.equal(first.created, true);
    assert.equal(auditCount(), 1);
    service.recordDefect({ ...reg08Record, status: 'CLOSED' }, operator);
    assert.equal(auditCount(), 1, '幂等重放不重复写审计');
    assert.throws(
      () => service.recordDefect({ defectId: 'X-1', rootCause: '' }, operator),
      expectInputInvalid,
    );
    // qa 无 run.reconcile：登记被拒且零写入。
    assert.throws(() => service.recordDefect({ defectId: 'X-2', rootCause: '拒绝路径' }, qa), (error: unknown) =>
      error instanceof Error && (error as { code?: string }).code === 'PLATFORM_AUTHORIZATION_DENIED');
    assert.equal(listDefects(db).length, 1);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
