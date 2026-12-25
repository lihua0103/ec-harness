/** K5 真实执行主体测试（无 PG，合成记录）：只认专用受信执行审计 FORMATION_STEP_EXECUTION_BOUND，
 *  创建者审计（runs.ts:198 恒为发起人）绝不能冒充执行主体；缺授权/歧义/不一致一律拒绝。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import {
  createPgExecutionActorResolver,
  EXECUTION_BOUND_AUDIT_ACTION,
  requireTrustedExecutionActor,
  type ExecutionActorQuery,
  type FormationStepExecutionBoundDetails,
  type TrustedExecutionActor,
} from '../src/collaboration/revision-actor.js';

const isCode = (code: string) => (error: unknown) => error instanceof PlatformError && error.code === code;

const QUERY: ExecutionActorQuery = {
  runId: 'run-step-1',
  formationId: 'formation-1',
  stepId: 'review',
  attempt: 1,
  roleId: 'clinical.qc',
  tenantId: 'org-1',
  projectId: 'proj-1',
  regionId: 'CN',
};

const DETAILS: FormationStepExecutionBoundDetails = {
  runId: 'run-step-1',
  formationId: 'formation-1',
  stepId: 'review',
  attempt: 1,
  roleId: 'clinical.qc',
  tenantId: 'org-1',
  projectId: 'proj-1',
  regionId: 'CN',
  authorizedPrincipalId: 'user:qc-1',
  authorizationRef: 'exec-grant:grant-1',
  authorizedAt: '2026-12-22T00:00:00.000Z',
};

interface Fixture {
  attemptRows?: Array<Record<string, unknown>>;
  formation?: Record<string, unknown>;
  step?: Record<string, unknown>;
  work?: Record<string, unknown>;
  run?: Record<string, unknown>;
  audit?: Array<Record<string, unknown>>;
}

const executionAudit = (overrides: Partial<FormationStepExecutionBoundDetails> = {}, actor = 'user:qc-1') => ({
  actor,
  action: EXECUTION_BOUND_AUDIT_ACTION,
  details: JSON.stringify({ ...DETAILS, ...overrides }),
});

function fakeDb(fixture: Fixture = {}) {
  const rows = {
    attemptRows: fixture.attemptRows ?? [{ formation_id: 'formation-1', step_id: 'review', attempt: 1, run_id: 'run-step-1' }],
    formation: fixture.formation ?? { work_id: 'work-1', initiated_by: 'op-creator', initiator_kind: 'operator' },
    step: fixture.step ?? { role_id: 'clinical.qc' },
    work: fixture.work ?? { project_id: 'proj-1' },
    run: fixture.run ?? {
      work_id: 'work-1',
      body: JSON.stringify({ knowledge: { orgId: 'org-1', region: 'CN', projectId: 'proj-1' } }),
    },
    audit: fixture.audit ?? [executionAudit()],
  };
  return {
    prepare(sql: string) {
      return {
        all() {
          if (sql.includes('FROM formation_step_attempts')) return rows.attemptRows;
          if (sql.includes('FROM audit_events')) {
            return rows.audit.filter((row) => !sql.includes('action=') || sql.includes(String(row.action)));
          }
          return [];
        },
        get() {
          if (sql.includes('FROM formations')) return rows.formation;
          if (sql.includes('FROM formation_steps')) return rows.step;
          if (sql.includes('FROM works')) return rows.work;
          if (sql.includes('FROM runs')) return rows.run;
          return undefined;
        },
      };
    },
  } as never;
}

test('受信执行主体：专用 FORMATION_STEP_EXECUTION_BOUND 审计通过，忽略创建者审计', () => {
  const resolver = createPgExecutionActorResolver(fakeDb({
    audit: [
      // runs.ts:198 创建审计恒为发起人：与执行审计共存也不得被当执行主体。
      { actor: 'op-creator', action: 'FORMATION_STEP_RUN_CREATED', details: JSON.stringify({ formationId: 'formation-1', stepId: 'review', roleId: 'clinical.qc', attempt: 1 }) },
      executionAudit(),
    ],
  }));
  const record = requireTrustedExecutionActor(resolver, QUERY);
  assert.equal(record.actorId, 'user:qc-1');
  assert.notEqual(record.actorId, 'op-creator');
  assert.equal(record.authorizationRef, 'exec-grant:grant-1');
  assert.equal(record.roleId, 'clinical.qc');
  assert.equal(record.formationId, 'formation-1');
  assert.equal(record.stepId, 'review');
  assert.equal(record.attempt, 1);
  assert.equal(record.tenantId, 'org-1');
  assert.equal(record.projectId, 'proj-1');
  assert.equal(record.regionId, 'CN');
  assert.equal(record.source, 'audit:FORMATION_STEP_EXECUTION_BOUND');
});

test('创建者冒充与缺授权反例：只有创建审计/缺字段/歧义/跨域/合成身份一律拒绝', () => {
  const resolverFrom = (fixture: Fixture) => createPgExecutionActorResolver(fakeDb(fixture));
  const creationOnly = [{
    actor: 'op-creator', action: 'FORMATION_STEP_RUN_CREATED',
    details: JSON.stringify({ formationId: 'formation-1', stepId: 'review', roleId: 'clinical.qc', attempt: 1 }),
  }];
  const cases: Array<[string, Fixture]> = [
    ['创建者冒充（只有 FORMATION_STEP_RUN_CREATED）', { audit: creationOnly }],
    ['RUN_CREATED 冒充', { audit: [{ actor: 'op-creator', action: 'RUN_CREATED', details: JSON.stringify(DETAILS) }] }],
    ['缺执行绑定审计', { audit: [] }],
    ['重复执行绑定审计', { audit: [executionAudit(), executionAudit({ authorizationRef: 'exec-grant:grant-2' }, 'user:qc-2')] }],
    ['合成 step 身份', { audit: [executionAudit({ authorizedPrincipalId: 'step:review' }, 'step:review')] }],
    ['审计 actor 与授权主体不一致', { audit: [executionAudit({}, 'user:other')] }],
    ['缺授权引用', { audit: [executionAudit({ authorizationRef: '' })] }],
    ['缺授权时刻', { audit: [executionAudit({ authorizedAt: '' })] }],
    ['授权时刻非法', { audit: [executionAudit({ authorizedAt: 'not-a-time' })] }],
    ['详情 runId 不符', { audit: [executionAudit({ runId: 'run-other' })] }],
    ['详情角色不符', { audit: [executionAudit({ roleId: 'clinical.dm' })] }],
    ['详情 attempt 不符', { audit: [executionAudit({ attempt: 2 })] }],
    ['详情租户不符', { audit: [executionAudit({ tenantId: 'org-other' })] }],
    ['详情项目不符', { audit: [executionAudit({ projectId: 'proj-other' })] }],
    ['详情区域不符', { audit: [executionAudit({ regionId: 'other-region' })] }],
    ['attempt 行缺失', { attemptRows: [] }],
    ['attempt 行重复', { attemptRows: [
      { formation_id: 'formation-1', step_id: 'review', attempt: 1, run_id: 'run-step-1' },
      { formation_id: 'formation-1', step_id: 'review', attempt: 1, run_id: 'run-step-1' },
    ] }],
    ['步骤岗位不符', { step: { role_id: 'clinical.dm' } }],
    ['项目跨域', { work: { project_id: 'proj-other' } }],
    ['租户不符', { run: { work_id: 'work-1', body: JSON.stringify({ knowledge: { orgId: 'org-other', region: 'CN', projectId: 'proj-1' } }) } }],
    ['运行知识缺失', { run: { work_id: 'work-1', body: JSON.stringify({}) } }],
    ['运行 work 不符', { run: { work_id: 'work-other', body: JSON.stringify({ knowledge: { orgId: 'org-1', region: 'CN', projectId: 'proj-1' } }) } }],
  ];
  for (const [name, fixture] of cases) {
    assert.equal(resolverFrom(fixture)(QUERY), null, name);
    assert.throws(() => requireTrustedExecutionActor(resolverFrom(fixture), QUERY), isCode('COLLAB_EXECUTION_IDENTITY_MISSING'), name);
  }
  assert.throws(() => requireTrustedExecutionActor(undefined, QUERY), isCode('COLLAB_EXECUTION_IDENTITY_MISSING'));
  const valid = requireTrustedExecutionActor(createPgExecutionActorResolver(fakeDb()), QUERY);
  const tampered: TrustedExecutionActor[] = [
    { ...valid, roleId: 'clinical.dm' },
    { ...valid, tenantId: 'org-other' },
    { ...valid, projectId: 'proj-other' },
    { ...valid, attempt: 2 },
    { ...valid, actorId: 'step:review' },
    { ...valid, source: '' },
    { ...valid, authorizationRef: '' },
  ];
  for (const record of tampered) {
    assert.throws(
      () => requireTrustedExecutionActor(() => record, QUERY),
      (error: unknown) => error instanceof PlatformError
        && (error.code === 'COLLAB_EXECUTION_IDENTITY_MISMATCH' || error.code === 'COLLAB_EXECUTION_IDENTITY_MISSING'),
    );
  }
});
