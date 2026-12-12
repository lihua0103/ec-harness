/** handoff.export 出口脱敏用例（ENG-04）：路由层对导出文档整体过 redactForExport 的开关两态。
 *  关/未注入：导出 JSON 与接线前逐字一致（handoff 原引用直传，不遍历、不拷贝、不改写）。
 *  开：受保护字段等长原位替换，整份文档长度与结构不变，非保护字段原样，原记录不被改写。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { HandoffRecord } from '@ec-clinical/platform-runtime';
import type { Principal } from '../src/policy.js';
import type { HandoffRow } from '../src/delivery/handoff-store.js';
import type { DataSecurityConfig } from '../src/security/data-security.js';
import { createHandoffService } from '../src/delivery/handoff-service.js';
import {
  HANDOFF_EXPORT_SCHEMA,
  handleHandoffRequest,
  type HandoffRouteDeps,
  type HandoffRouteRequest,
  type HandoffRouteResult,
} from '../src/delivery/handoff-routes.js';

const AT = '2026-01-01T00:00:00.000Z';
const principal: Principal = { actorId: 'op-1', kind: 'operator' };

/** 台账记录里夹带受试者标识的导出样本：受保护字段由脱敏清单按字段名识别。 */
const sampleRecord = (): HandoffRecord => ({
  handoffId: 'handoff-1',
  workId: 'work-1',
  counterpart: 'hospital-a',
  artifactDigest: 'sha256:artifact',
  mode: 'manual-import-export',
  stages: {
    GENERATED: { at: AT, evidenceRef: 'manual-generate' },
    SENT: { at: AT, evidenceRef: 'manual-export' },
  },
  patientName: '张三',
  subjectId: 'S-0001',
  phone: '13800001111',
  visitCount: 3,
} as unknown as HandoffRecord);

/** 路由依赖：真实服务 + 单行台账；dataSecurity 缺省时不注入该键。 */
const depsOf = (record: HandoffRecord, dataSecurity?: DataSecurityConfig): HandoffRouteDeps => {
  const row: HandoffRow = {
    handoffId: record.handoffId,
    workId: record.workId,
    counterpart: record.counterpart,
    artifactDigest: record.artifactDigest,
    stage: 'SENT',
    record: JSON.stringify(record),
    revision: 1,
    createdAt: AT,
    updatedAt: AT,
  };
  return {
    service: createHandoffService({
      upsert: () => {
        throw new Error('unexpected upsert');
      },
      get: (handoffId) => (handoffId === row.handoffId ? row : undefined),
      forWork: () => [],
      now: () => AT,
    }),
    get: (handoffId) => (handoffId === record.handoffId ? record : undefined),
    now: () => AT,
    authorize: () => {},
    canAccessWork: () => {},
    ...(dataSecurity === undefined ? {} : { dataSecurity }),
  };
};

/** 调 POST /api/handoffs/:id/export，返回导出文档。 */
const exportOf = async (deps: HandoffRouteDeps) => {
  const request: HandoffRouteRequest = {
    method: 'POST',
    segments: ['api', 'handoffs', 'handoff-1', 'export'],
    query: new URLSearchParams(),
    readJsonBody: async () => undefined,
    principal,
  };
  const result = await handleHandoffRequest(deps, request);
  assert.notEqual(result, null);
  return (result as HandoffRouteResult).body as {
    schema: string;
    handoff: HandoffRecord;
    exportedAt: string;
  };
};

test('开关关闭：导出文档与未接线逐字一致，handoff 原引用直传', async () => {
  const record = sampleRecord();
  const body = await exportOf(depsOf(record, { desensitize: false }));
  assert.equal(body.handoff, record);
  assert.equal(
    JSON.stringify(body),
    JSON.stringify({ schema: HANDOFF_EXPORT_SCHEMA, handoff: record, exportedAt: AT }),
  );
});

test('未注入 dataSecurity：等同关闭，原引用直传', async () => {
  const record = sampleRecord();
  const body = await exportOf(depsOf(record));
  assert.equal(body.handoff, record);
  assert.equal(
    JSON.stringify(body),
    JSON.stringify({ schema: HANDOFF_EXPORT_SCHEMA, handoff: record, exportedAt: AT }),
  );
});

test('开关打开：受保护字段等长原位替换，长度与结构不变', async () => {
  const record = sampleRecord();
  const before = JSON.stringify(record);
  const body = await exportOf(depsOf(record, { desensitize: true }));
  const handoff = body.handoff as unknown as Record<string, unknown>;
  assert.notEqual(handoff, record);
  assert.equal(JSON.stringify(record), before);
  for (const field of ['patientName', 'subjectId', 'phone']) {
    const original = (record as unknown as Record<string, unknown>)[field] as string;
    const redacted = handoff[field] as string;
    assert.equal(redacted.length, original.length);
    assert.notEqual(redacted, original);
  }
  assert.equal(handoff.counterpart, 'hospital-a');
  assert.equal(handoff.artifactDigest, 'sha256:artifact');
  assert.equal(handoff.visitCount, 3);
  assert.deepEqual(handoff.stages, record.stages);
  assert.equal(
    JSON.stringify(body).length,
    JSON.stringify({ schema: HANDOFF_EXPORT_SCHEMA, handoff: record, exportedAt: AT }).length,
  );
});
