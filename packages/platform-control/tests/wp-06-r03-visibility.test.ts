/** R03（ORC-04）阈值改写可见性用例：合成阈值经改写后进入正文、标题/摘要与交接摘要时，
 *  未授权整合岗三个入口都看不到改写值；授权整合岗原样可见；正常文本不受影响；
 *  同一文本多次命中只回调一次审计。交接台账用内存桩，不落真库。 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  THRESHOLD_REWRITE_PLACEHOLDER,
  redactThresholdRewrites,
  scanThresholdRewrites,
  type HandoffRecord,
} from '@ec-clinical/platform-runtime';
import type { Principal } from '../src/policy.js';
import { createHandoffService, type HandoffService } from '../src/delivery/handoff-service.js';
import type { HandoffRow } from '../src/delivery/handoff-store.js';
import {
  handleHandoffRequest,
  type HandoffRouteDeps,
  type HandoffRouteRequest,
} from '../src/delivery/handoff-routes.js';
import { createHandoffWiring } from '../src/wiring/handoff-wiring.js';
import { isIntegrationAuthorized } from '../src/http.js';

/** 三个入口各取一段带改写阈值的文本：正文、标题/摘要、交接摘要。 */
const ENTRIES = [
  { entry: '正文', text: '正文结论：将阈值 0.05 改写为 0.1 后放行。', leaked: ['0.05', '0.1'] },
  { entry: '标题/摘要', text: '复核摘要：门槛从 3 调整为 5', leaked: ['3', '5'] },
  { entry: '交接摘要', text: '交接摘要：上限 90% 放宽到 95%', leaked: ['90%', '95%'] },
] as const;

test('未授权：正文、标题/摘要、交接摘要三入口的阈值改写均被屏蔽', () => {
  for (const { entry, text, leaked } of ENTRIES) {
    const guarded = redactThresholdRewrites(text, { authorized: false });
    assert.ok(guarded.includes(THRESHOLD_REWRITE_PLACEHOLDER), `${entry} 应出现屏蔽标记`);
    for (const value of leaked) {
      assert.ok(!guarded.includes(value), `${entry} 不得残留改写值 ${value}`);
    }
  }
});

test('授权整合岗：三个入口原样返回，屏蔽标记不出现', () => {
  for (const { entry, text } of ENTRIES) {
    const guarded = redactThresholdRewrites(text, { authorized: true });
    assert.equal(guarded, text, `${entry} 授权时应原样返回`);
    assert.ok(!guarded.includes(THRESHOLD_REWRITE_PLACEHOLDER), `${entry} 授权时不得屏蔽`);
  }
});

test('正常文本不受影响：不含阈值改写的文本原样返回且不触发审计', () => {
  const clean = '本批次共 3 例，全部通过复核；结论已归档。';
  let blocked = 0;
  const guarded = redactThresholdRewrites(clean, { authorized: false, onBlocked: () => { blocked += 1; } });
  assert.equal(guarded, clean);
  assert.equal(blocked, 0);
});

test('审计记录一次：同一文本两处命中只回调一次，回传命中条数', () => {
  const text = '阈值 0.05 改写为 0.1；门槛从 3 调整为 5。';
  assert.equal(scanThresholdRewrites(text).length, 2);
  const calls: number[] = [];
  const guarded = redactThresholdRewrites(text, {
    authorized: false,
    onBlocked: (hitCount) => calls.push(hitCount),
  });
  assert.deepEqual(calls, [2]);
  assert.ok(!guarded.includes('0.05') && !guarded.includes('0.1'));
  assert.ok(!guarded.includes('3') && !guarded.includes('5'));
});

/** 内存台账桩：一次 Map 存取，now 每次调用前进一秒。 */
const openService = (): { service: HandoffService; rows: Map<string, HandoffRow> } => {
  const rows = new Map<string, HandoffRow>();
  let tick = 0;
  const service = createHandoffService({
    upsert: (row, expectedRevision) => {
      const current = rows.get(row.handoffId);
      if (expectedRevision === null && current !== undefined) throw new Error('HANDOFF_ALREADY_EXISTS');
      if (typeof expectedRevision === 'number' && current?.revision !== expectedRevision) {
        throw new Error('HANDOFF_REVISION_STALE');
      }
      rows.set(row.handoffId, row);
    },
    get: (handoffId) => rows.get(handoffId),
    forWork: (workId) => [...rows.values()].filter((row) => row.workId === workId),
    now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)).toISOString(),
  });
  return { service, rows };
};

const init = (handoffId: string, workId = 'work-1') => ({
  handoffId,
  workId,
  counterpart: 'hospital-a',
  artifactDigest: 'sha256:artifact',
  at: '2026-01-01T00:00:00.000Z',
  evidenceRef: 'export:batch-1',
});

test('交接摘要：未授权阶段备注被屏蔽，授权整合岗原样保留', () => {
  const opened = openService();
  const note = '交接摘要：上限 90% 放宽到 95%';
  opened.service.create(init('handoff-r03'));
  const denied = opened.service.recordStage('handoff-r03', 'SENT', {
    at: '2026-01-01T00:00:10.000Z',
    evidenceRef: 'mail:1',
    note,
  });
  assert.equal(denied.stages.SENT?.note?.includes(THRESHOLD_REWRITE_PLACEHOLDER), true);
  assert.equal(denied.stages.SENT?.note?.includes('95%'), false);

  opened.service.create(init('handoff-r03-authorized', 'work-2'));
  const allowed = opened.service.recordStage('handoff-r03-authorized', 'SENT', {
    at: '2026-01-01T00:00:10.000Z',
    evidenceRef: 'mail:1',
    note,
    authorized: true,
  });
  assert.equal(allowed.stages.SENT?.note, note);
});

/** 审计桩记下的条目：路由层只记入口与屏蔽条数，不落原文。 */
interface AuditEntry {
  actorId: string;
  event: string;
  subject: string;
  detail: Record<string, unknown>;
}

/** 路由夹具：真实服务 + 内存台账 + 整合岗判定与审计桩；now 每次前进一秒，newId 顺序编号。
 *  authorizedActor 为授权整合岗的 actorId，null 表示所有主体都按未授权处理。 */
const openRouteRig = (authorizedActor: string | null): {
  deps: HandoffRouteDeps;
  audits: AuditEntry[];
} => {
  const rows = new Map<string, HandoffRow>();
  let tick = 0;
  let idSeq = 0;
  const clock = (): string => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)).toISOString();
  const service = createHandoffService({
    upsert: (row, expectedRevision) => {
      const current = rows.get(row.handoffId);
      if (expectedRevision === null && current !== undefined) throw new Error('HANDOFF_ALREADY_EXISTS');
      if (typeof expectedRevision === 'number' && current?.revision !== expectedRevision) {
        throw new Error('HANDOFF_REVISION_STALE');
      }
      rows.set(row.handoffId, row);
    },
    get: (handoffId) => rows.get(handoffId),
    forWork: (workId) => [...rows.values()].filter((row) => row.workId === workId),
    now: clock,
  });
  const audits: AuditEntry[] = [];
  const deps: HandoffRouteDeps = {
    service,
    get: (handoffId) => {
      const row = rows.get(handoffId);
      return row === undefined ? undefined : (JSON.parse(row.record) as HandoffRecord);
    },
    newId: () => `handoff-${String(++idSeq)}`,
    now: clock,
    authorize: () => {},
    canAccessWork: () => {},
    isIntegrationAuthorized: (principal) => principal.actorId === authorizedActor,
    audit: (actorId, event, subject, detail) => audits.push({ actorId, event, subject, detail }),
  };
  return { deps, audits };
};

/** 最小请求描述：路径按 `/` 切段，体直接给对象。 */
const routeRequest = (
  method: string,
  path: string,
  body: unknown,
  actor: Principal,
): HandoffRouteRequest => ({
  method,
  segments: path.split('/').filter(Boolean),
  query: new URLSearchParams(),
  readJsonBody: async () => body,
  principal: actor,
});

/** 建一条交接并留一条带阈值改写的 SENT 备注；返回路由视图里的 SENT 备注。 */
const recordSentNote = async (authorizedActor: string | null, actorId: string): Promise<{
  note: string | undefined;
  audits: AuditEntry[];
}> => {
  const rig = openRouteRig(authorizedActor);
  const actor: Principal = { actorId, kind: 'operator' };
  const created = await handleHandoffRequest(rig.deps, routeRequest('POST', '/api/works/work-1/handoffs', {
    counterpart: 'hospital-a',
    artifactDigest: 'sha256:artifact',
  }, actor));
  assert.notEqual(created, null);
  const handoffId = (created?.body as { handoffId: string }).handoffId;
  const note = '交接摘要：上限 90% 放宽到 95%';
  const recorded = await handleHandoffRequest(rig.deps, routeRequest('POST', `/api/handoffs/${handoffId}/stages`, {
    stage: 'SENT',
    evidence: { at: '2026-01-01T00:00:10.000Z', evidenceRef: 'mail:1', note },
  }, actor));
  assert.notEqual(recorded, null);
  const view = recorded?.body as { stages: { SENT?: { note?: string } } };
  return { note: view.stages.SENT?.note, audits: rig.audits };
};

test('路由：授权整合岗的阶段备注原样保留，不记屏蔽审计', async () => {
  const { note, audits } = await recordSentNote('integration-op', 'integration-op');
  assert.equal(note, '交接摘要：上限 90% 放宽到 95%');
  assert.equal(note?.includes(THRESHOLD_REWRITE_PLACEHOLDER), false);
  assert.equal(audits.length, 0);
});

test('路由：未授权请求的阶段备注被屏蔽，且审计一次', async () => {
  const { note, audits } = await recordSentNote(null, 'plain-op');
  assert.equal(note?.includes(THRESHOLD_REWRITE_PLACEHOLDER), true);
  assert.equal(note?.includes('95%'), false);
  assert.equal(audits.length, 1);
  assert.equal(audits[0]?.event, 'THRESHOLD_REWRITE_BLOCKED');
  assert.equal(audits[0]?.detail.entry, 'handoff-summary');
  assert.ok(Number(audits[0]?.detail.hitCount) >= 1);
});

/** 生产挂接形状：createHandoffWiring 注入与 http.ts 同一份整合岗判定与审计口，内存台账桩。 */
const openProductionWiring = (): {
  wiring: ReturnType<typeof createHandoffWiring>;
  audits: AuditEntry[];
} => {
  const rows = new Map<string, HandoffRow>();
  let tick = 0;
  let idSeq = 0;
  const clock = (): string => new Date(Date.UTC(2026, 0, 2, 0, 0, tick++)).toISOString();
  const audits: AuditEntry[] = [];
  const wiring = createHandoffWiring({
    store: {
      handoffUpsert: (row, expectedRevision) => {
        const current = rows.get(row.handoffId);
        if (expectedRevision === null && current !== undefined) throw new Error('HANDOFF_ALREADY_EXISTS');
        if (typeof expectedRevision === 'number' && current?.revision !== expectedRevision) {
          throw new Error('HANDOFF_REVISION_STALE');
        }
        rows.set(row.handoffId, row);
      },
      handoffGet: (handoffId) => rows.get(handoffId),
      handoffsForWork: (workId) => [...rows.values()].filter((row) => row.workId === workId),
    },
    newId: () => `handoff-prod-${String(++idSeq)}`,
    now: clock,
    authorize: () => {},
    canAccessWork: () => {},
    isIntegrationAuthorized,
    audit: (actorId, event, subject, detail) => audits.push({ actorId, event, subject, detail }),
  });
  return { wiring, audits };
};

test('生产注入：授权主体备注原样保留，未授权主体被屏蔽且审计一次', async () => {
  const { wiring, audits } = openProductionWiring();
  const note = '交接摘要：上限 90% 放宽到 95%';
  const admin: Principal = { actorId: 'dev:admin', kind: 'operator', role: 'admin' };
  const employee: Principal = { actorId: 'dev:employee', kind: 'operator', role: 'employee' };
  const send = async (actor: Principal, workId: string): Promise<string | undefined> => {
    const created = await wiring.handle(
      'POST', ['api', 'works', workId, 'handoffs'], new URLSearchParams(),
      async () => ({ counterpart: 'hospital-a', artifactDigest: 'sha256:artifact' }),
      actor,
    );
    assert.equal(created?.status, 201);
    const handoffId = (created?.body as { handoffId: string }).handoffId;
    const recorded = await wiring.handle(
      'POST', ['api', 'handoffs', handoffId, 'stages'], new URLSearchParams(),
      async () => ({ stage: 'SENT', evidence: { at: '2026-01-01T00:00:10.000Z', evidenceRef: 'mail:1', note } }),
      actor,
    );
    assert.equal(recorded?.status, 200);
    return (recorded?.body as { stages: { SENT?: { note?: string } } }).stages.SENT?.note;
  };

  assert.equal(await send(admin, 'work-authorized'), note);
  assert.equal(audits.length, 0);
  const denied = await send(employee, 'work-unauthorized');
  assert.equal(denied?.includes(THRESHOLD_REWRITE_PLACEHOLDER), true);
  assert.equal(denied?.includes('95%'), false);
  assert.equal(audits.length, 1);
  assert.equal(audits[0]?.event, 'THRESHOLD_REWRITE_BLOCKED');
  assert.equal(audits[0]?.detail.entry, 'handoff-summary');
});
