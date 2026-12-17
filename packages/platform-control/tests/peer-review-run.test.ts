import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import { applyPeerReviewSchema } from '../src/review/peer-review-schema.js';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';
import {
  KNOWLEDGE_ACTIVATION_TOOLS,
  PEER_REVIEW_TOOL_FACE,
  createPeerReviewRunSpec,
} from '../src/review/peer-review-run.js';

const isPlatformError = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

const input = (patch: Partial<Parameters<typeof createPeerReviewRunSpec>[0]> = {}) => ({
  workId: 'work-1',
  sourceRunId: 'run-source',
  reviewerRoleId: 'role-qc',
  writingRoleIds: ['role-lead', 'role-contrib'],
  visibleInputs: ['artifact:input-1', 'artifact:candidate-2'],
  ...patch,
});

test('平级复核 Run 有独立 runId、sessionId 与 service 主体，kind 为 peer-review', (t) => {
  const spec = createPeerReviewRunSpec(input());
  assert.equal(spec.kind, 'peer-review');
  assert.equal(spec.workId, 'work-1');
  assert.notEqual(spec.runId, 'run-source');
  assert.equal(spec.sessionId.trim().length > 0, true);
  assert.notEqual(spec.sessionId, spec.runId);
  assert.equal(spec.principal.kind, 'service');
  assert.equal(spec.principal.actorId.includes('role-qc'), true);
});

test('两次生成得到不同的 runId 与会话，主体随 runId 变化（身份不复用）', (t) => {
  const first = createPeerReviewRunSpec(input());
  const second = createPeerReviewRunSpec(input());
  assert.notEqual(first.runId, second.runId);
  assert.notEqual(first.sessionId, second.sessionId);
  assert.notEqual(first.principal.actorId, second.principal.actorId);
});

test('角色绑定绑到新 Run 而不是源 Run，动作只有读与复核', (t) => {
  const spec = createPeerReviewRunSpec(input());
  assert.equal(spec.roleBinding.roleId, 'role-qc');
  assert.equal(spec.roleBinding.runId, spec.runId);
  assert.notEqual(spec.roleBinding.runId, 'run-source');
  assert.deepEqual([...spec.roleBinding.actions], ['run.read', 'run.review']);
});

test('可见输入按只读快照冻结，改原数组不影响规格', (t) => {
  const visible = ['artifact:input-1'];
  const spec = createPeerReviewRunSpec(input({ visibleInputs: visible }));
  visible.push('artifact:later');
  assert.deepEqual([...spec.visibleInputs], ['artifact:input-1']);
  assert.equal(Object.isFrozen(spec.visibleInputs), true);
  assert.equal(Object.isFrozen(spec), true);
});

test('复核岗位落在编写岗位内时抛 PEER_REVIEW_SELF_ASSIGNED（禁止生产者自提自批）', (t) => {
  assert.throws(
    () => createPeerReviewRunSpec(input({ reviewerRoleId: 'role-lead' })),
    isPlatformError('PEER_REVIEW_SELF_ASSIGNED'),
  );
});

test('缺字段或空数组时抛 PEER_REVIEW_INPUT_INVALID', (t) => {
  assert.throws(
    () => createPeerReviewRunSpec(input({ workId: ' ' })),
    isPlatformError('PEER_REVIEW_INPUT_INVALID'),
  );
  assert.throws(
    () => createPeerReviewRunSpec(input({ writingRoleIds: [] })),
    isPlatformError('PEER_REVIEW_INPUT_INVALID'),
  );
});

test('工具面白名单不含任何知识激活类工具', (t) => {
  const spec = createPeerReviewRunSpec(input());
  for (const tool of KNOWLEDGE_ACTIVATION_TOOLS) {
    assert.equal(spec.toolFace.includes(tool), false, `toolFace 不应含 ${tool}`);
  }
  assert.deepEqual([...spec.toolFace], [...PEER_REVIEW_TOOL_FACE]);
});

test('路由指向独立复核执行域，且带源 Run 与新 Run 的指向', (t) => {
  const spec = createPeerReviewRunSpec(input());
  assert.equal(spec.route.executionDomain, 'independent-review');
  assert.equal(spec.route.workId, 'work-1');
  assert.equal(spec.route.sourceRunId, 'run-source');
  assert.equal(spec.route.runId, spec.runId);
});

test('applyPeerReviewSchema 建表可重复执行，tool_face 与 visible_inputs 存 JSON 文本', (t) => {
  const db = openFixtureDb(t);
  try {
    applyPeerReviewSchema(db);
    applyPeerReviewSchema(db);
    const spec = createPeerReviewRunSpec(input());
    db.prepare(
      `INSERT INTO peer_review_runs(run_id,work_id,source_run_id,reviewer_role_id,principal_id,session_id,tool_face,visible_inputs,created_at)
       VALUES(?,?,?,?,?,?,?,?,?)`,
    ).run(
      spec.runId, spec.workId, 'run-source', 'role-qc', spec.principal.actorId, spec.sessionId,
      JSON.stringify(spec.toolFace), JSON.stringify(spec.visibleInputs), '2026-01-01T00:00:00.000Z',
    );
    const row = db.prepare('SELECT * FROM peer_review_runs WHERE run_id=?').get(spec.runId) as Record<string, unknown>;
    assert.deepEqual(JSON.parse(String(row['tool_face'])), [...spec.toolFace]);
    assert.deepEqual(JSON.parse(String(row['visible_inputs'])), [...spec.visibleInputs]);
    assert.equal(String(row['principal_id']), spec.principal.actorId);
  } finally {
    closeFixtureDb(db);
  }
});
