/** EL-04/13 运行时接线（非 PG 真实生产装配）：真实队形步骤终态 → 修订链持久化调用 → 同版侧栏；
 *  覆盖角色权限（服务端冻结角色）、CR06 动作拆分（整合只整合/复核只 QC/物化退回真实主笔）、QC 独立、
 *  QC 绑定被审 sha/报告摘要另存、缺绑定/缺授权 fail-closed、幂等重放、同版六段聚合、重启读取。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import { InMemoryRevisionAllocator } from '../src/delivery/revision-allocator.js';
import type { ReceiptScope } from '../src/delivery/final-receipt.js';
import type { RunRecord } from '../src/store.js';
import type { FormationSnapshot } from '../src/formation-store.js';
import type { FormationAttemptOutcome } from '../src/formation-attempt-store.js';
import {
  createProductionRevisionService,
  deserializeRevisionPlan,
  serializeRevisionPlan,
  type RevisionProductionStore,
} from '../src/collaboration/revision-production.js';
import type { RevisionPlanRepository, RevisionPlanState } from '../src/collaboration/revision-service.js';
import type { ExecutionActorResolver } from '../src/collaboration/revision-actor.js';
import {
  collabRecordsOfPlan,
  createCollaborationRevisionWiring,
  createPgQcVerdictResolver,
  readRunCollaborationRecords,
  type WiringRunArtifact,
} from '../src/collaboration/revision-wiring.js';
import { buildRunCollabViewResponse } from '../src/collaboration/run-collab-view.js';
import { runCollabViewRecordsOf } from '../src/collaboration/run-collab-view.js';
import type { Principal } from '../src/policy.js';

const SHA = (c: string) => c.repeat(64);
const NOW = '2026-12-22T00:00:00.000Z';
const isCode = (code: string) => (error: unknown) => error instanceof PlatformError && error.code === code;
const SCOPE: ReceiptScope = { orgId: 'org-1', regionId: 'CN', projectId: 'proj-1', sceneId: 'dvp.produce', formationVersion: '1' };

const LEAD_ROLE = 'clinical.dm-programmer';
const DM_ROLE = 'clinical.dm';
const INTEGRATOR_ROLE = 'clinical.integrator';
const QC_ROLE = 'clinical.qc';

const formation: FormationSnapshot = {
  formation: {
    formationId: 'formation-1', workId: 'work-1', scenarioId: 'dvp.produce', planId: 'plan-1', planRevision: 1,
    formationKind: 'coauthor', state: 'RUNNING', initiatedBy: 'op-1', initiatorKind: 'operator',
  },
  steps: [
    { stepId: 'lead', roleId: LEAD_ROLE, kind: 'lead', state: 'RUNNING' },
    { stepId: 'contribute-1', roleId: DM_ROLE, kind: 'contribution', state: 'PENDING' },
    { stepId: 'integrate', roleId: INTEGRATOR_ROLE, kind: 'integration', state: 'PENDING' },
    { stepId: 'review', roleId: QC_ROLE, kind: 'review', state: 'PENDING' },
  ],
} as unknown as FormationSnapshot;

const runOf = (runId: string): RunRecord => ({
  runId, workId: 'work-1', appId: 'ec.dvp', appVersion: '1.0.0',
  releaseDigest: SHA('a'), planDigest: SHA('b'), inputDigest: SHA('c'),
  knowledge: { snapshotDigest: SHA('d'), total: 1, pluginId: 'ec.dvp', orgId: 'org-1', region: 'CN', boundAt: NOW },
  model: { provider: 'p', model: 'm-1' } as never,
  snapshot: { runId, state: 'SUCCEEDED' } as never,
} as unknown as RunRecord);

const artifact: WiringRunArtifact = {
  name: 'dvp.xlsx', sha256: SHA('1'), sizeBytes: 128,
  mediaType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  relativePath: 'workspace/run/artifacts/dvp.xlsx',
};
const revisedArtifact: WiringRunArtifact = { ...artifact, sha256: SHA('2'), sizeBytes: 256 };

/** 固定岗位执行夹具：每 Run 的真实执行主体/岗位为预先固定的真实值，绝不回显查询；
 *  查询与固定记录不符按无权威返回 null（模拟 PG 解析器按持久记录核定）。 */
interface FixedExecution {
  actorId: string;
  roleId: string;
  stepId: string;
  attempt: number;
  /** 缺省为已授权引用；null 模拟缺授权绑定。 */
  authorizationRef?: string | null;
}

const fixedRecords = (): Record<string, FixedExecution> => ({
  'fs-lead': { actorId: 'user:lead-1', roleId: LEAD_ROLE, stepId: 'lead', attempt: 1 },
  'fs-lead-2': { actorId: 'user:lead-1', roleId: LEAD_ROLE, stepId: 'lead', attempt: 2 },
  'fs-lead-3': { actorId: 'user:lead-1', roleId: LEAD_ROLE, stepId: 'lead', attempt: 3 },
  'fs-c1': { actorId: 'user:dm-1', roleId: DM_ROLE, stepId: 'contribute-1', attempt: 1 },
  'fs-int': { actorId: 'user:int-1', roleId: INTEGRATOR_ROLE, stepId: 'integrate', attempt: 1 },
  'fs-review': { actorId: 'user:qc-1', roleId: QC_ROLE, stepId: 'review', attempt: 1 },
  'fs-review-2': { actorId: 'user:qc-1', roleId: QC_ROLE, stepId: 'review', attempt: 2 },
});

function harness(overrides: {
  records?: Record<string, FixedExecution | null>;
  noResolver?: boolean;
  noVerdictPort?: boolean;
  verdict?: 'approve' | 'request_revision' | 'missing'
    | ((query: import('../src/collaboration/revision-wiring.js').QcVerdictQuery) => import('../src/collaboration/revision-wiring.js').QcVerdictEvidence | null);
} = {}) {
  const snapshots = new Map<string, string>();
  const repo: RevisionPlanRepository = {
    createAttempt() {},
    load(planId) { const p = snapshots.get(planId); return p === undefined ? undefined : deserializeRevisionPlan(p) ?? undefined; },
    save(plan) { snapshots.set(plan.planId, serializeRevisionPlan(plan)); },
    takeover(prev, next) { snapshots.set(prev.planId, serializeRevisionPlan(prev)); snapshots.set(next.planId, serializeRevisionPlan(next)); },
    listAttempts() { return []; },
  };
  const allocator = new InMemoryRevisionAllocator({ now: () => NOW });
  let seq = 0;
  const service = createProductionRevisionService({
    store: {} as RevisionProductionStore, now: () => NOW, uuid: () => `w-${++seq}`,
    repository: repo, allocator,
  });
  const records: Record<string, FixedExecution | null> = { ...fixedRecords(), ...(overrides.records ?? {}) };
  const executionActorOf: ExecutionActorResolver = (query) => {
    const fixed = records[query.runId];
    if (fixed === undefined || fixed === null) return null;
    if (fixed.roleId !== query.roleId || fixed.stepId !== query.stepId || fixed.attempt !== query.attempt) return null;
    return {
      actorId: fixed.actorId,
      kind: 'operator',
      roleId: fixed.roleId,
      formationId: query.formationId,
      stepId: fixed.stepId,
      attempt: fixed.attempt,
      runId: query.runId,
      tenantId: query.tenantId,
      projectId: query.projectId,
      regionId: query.regionId,
      source: 'test:fixed-execution-record',
      ...(fixed.authorizationRef === null
        ? {}
        : { authorizationRef: fixed.authorizationRef ?? 'exec-grant:grant-1' }),
    };
  };
  const wiring = createCollaborationRevisionWiring({
    store: {} as RevisionProductionStore,
    revisionService: service,
    ...(overrides.noResolver === true ? {} : { executionActorOf }),
    ...(overrides.noVerdictPort === true ? {} : {
      qcVerdictOf: (query) => {
        if (overrides.verdict === 'missing') return null;
        if (typeof overrides.verdict === 'function') return overrides.verdict(query);
        return {
          decision: overrides.verdict === 'request_revision' ? 'request_revision' : 'approve',
          targetRevision: query.targetRevision,
          targetSha256: query.targetSha256,
          targetReceiptId: query.targetReceiptId,
          actorId: query.actorId,
        };
      },
    }),
    env: { COLLAB_REVISION_FLOW: '1' } as NodeJS.ProcessEnv,
    artifactsOf: () => [{
      name: artifact.name, digest: artifact.sha256, bytes: artifact.sizeBytes,
      mediaType: artifact.mediaType, createdAt: NOW,
    }],
  });
  return { snapshots, repo, allocator, service, wiring };
}

const attemptOf = (
  stepId: string,
  attempt: number,
  runId: string,
  outcome: FormationAttemptOutcome = 'DONE',
) => ({
  formationId: 'formation-1', stepId, attempt, runId, outcome, claimedAt: NOW, settledAt: NOW,
});

const stepTerminal = (
  h: ReturnType<typeof harness>,
  stepId: string,
  runId: string,
  options: {
    attempt?: number;
    outcome?: FormationAttemptOutcome;
    targetFormation?: FormationSnapshot;
    artifact?: WiringRunArtifact;
  } = {},
) => {
  const outcome = options.outcome ?? 'DONE';
  return h.wiring.onStepRunTerminal({
    formation: options.targetFormation ?? formation,
    run: runOf(runId),
    attempt: attemptOf(stepId, options.attempt ?? 1, runId, outcome),
    outcome,
    projectId: 'proj-1', tenantId: 'org-1', regionId: 'CN',
    artifact: options.artifact ?? artifact,
  });
};

function runChain(h: ReturnType<typeof harness>, targetFormation = formation) {
  const planId = 'collab-plan-formation-1';
  const leadRun = runOf('fs-lead');
  h.wiring.ensurePlanForLeadRun({ formation: targetFormation, leadRun, projectId: 'proj-1', tenantId: 'org-1', regionId: 'CN' });
  const lead = h.service.getPlan(planId);
  assert.equal(lead.state, 'FROZEN');
  const leadResult = h.wiring.onStepRunTerminal({
    formation: targetFormation, run: leadRun, attempt: attemptOf('lead', 1, 'fs-lead'),
    outcome: 'DONE', projectId: 'proj-1', tenantId: 'org-1', regionId: 'CN', artifact,
  });
  assert.equal(leadResult.action, 'DRAFTED');
  const contribResult = stepTerminal(h, 'contribute-1', 'fs-c1', { targetFormation });
  assert.equal(contribResult.action, 'CONTRIBUTED');
  const integrated = stepTerminal(h, 'integrate', 'fs-int', { targetFormation });
  assert.equal(integrated.action, 'INTEGRATED');
  // CR06 动作拆分：整合步骤只整合，不替主笔物化。
  assert.equal(h.service.getPlan(planId).state, 'INTEGRATED');
  assert.equal(h.service.getPlan(planId).materialized.length, 0);
  // CR06 物化退回真实主笔：主笔后续真实回调（attempt 2 新 Run）才物化。
  const materialized = stepTerminal(h, 'lead', 'fs-lead-2', { targetFormation, attempt: 2 });
  assert.equal(materialized.action, 'MATERIALIZED');
  const qc = stepTerminal(h, 'review', 'fs-review', { targetFormation });
  assert.equal(qc.action, 'QC_DECIDED');
  return planId;
}

test('生产接线（非 PG 装配）：真实步骤终态驱动草稿→贡献→整合→主笔物化→独立 QC，QC 绑定被审 sha 且报告摘要另存', () => {
  const h = harness({ records: { 'fs-x': { actorId: 'user:x-1', roleId: 'intruder', stepId: 'contribute-1', attempt: 2 } } });
  const planId = runChain(h);
  const view = h.service.getPlan(planId);
  assert.equal(view.state, 'APPROVED');
  assert.equal(view.materialized.length, 1);
  assert.equal(view.materialized[0].sha256, SHA('1'));
  // CR06 岗位真实身份：各动作 actor/岗位为各自固定执行记录原值，不重标、不借发起人。
  assert.equal(view.draft?.actorId, 'user:lead-1');
  assert.equal(view.draft?.roleId, LEAD_ROLE);
  assert.notEqual(view.draft?.actorId, 'op-1');
  assert.equal(view.contributions[0].actorId, 'user:dm-1');
  assert.equal(view.contributions[0].roleId, DM_ROLE);
  assert.equal(view.integrations[0].actorId, 'user:int-1');
  assert.equal(view.integrations[0].roleId, INTEGRATOR_ROLE);
  assert.equal(view.materialized[0].actorId, 'user:lead-1');
  assert.equal(view.materialized[0].roleId, LEAD_ROLE);
  assert.equal(view.qcDecisions[0].actorId, 'user:qc-1');
  assert.equal(view.qcDecisions[0].roleId, QC_ROLE);
  const decision = view.qcDecisions[0];
  assert.equal(decision.targetRevision, view.materialized[0].revision);
  assert.equal(decision.receipt.artifact.sha256, SHA('1'), 'QC 回执 artifact.sha256 必须是被审制品 sha');
  assert.notEqual(decision.reportDigest, SHA('1'), 'QC 报告摘要必须另存，不得冒充制品 sha');
  assert.equal(decision.receipt.identity.artifactId, 'work-1:dvp.produce');
  assert.equal(decision.receipt.reviewAttemptId, 'attempt-formation-1');
  assert.equal(decision.receipt.parentReceiptId, view.materialized[0].receipt.receiptId);
  // 权限/QC 独立：同一 actor 不能既贡献又作 QC；未授权角色被冻结角色表拒绝。
  const forbiddenRole = { ...formation, steps: formation.steps.map((s) => s.stepId === 'contribute-1' ? { ...s, roleId: 'intruder' } : s) } as FormationSnapshot;
  assert.throws(() => h.wiring.onStepRunTerminal({
    formation: forbiddenRole, run: runOf('fs-x'),
    attempt: attemptOf('contribute-1', 2, 'fs-x'),
    outcome: 'DONE', projectId: 'proj-1', tenantId: 'org-1', regionId: 'CN', artifact,
  }), isCode('TRUSTED_ROLE_MISMATCH'));
  // 错误版本/摘要：QC 绑定旧 revision 或错 sha 必须在打开阶段被拒。
  assert.throws(() => h.service.openQc(planId, {
    actorId: 'step:other-qc', roleId: 'clinical.qc', trustedSource: 'server',
    targetRevision: view.materialized[0].revision - 1, targetSha256: SHA('1'), targetReceiptId: view.materialized[0].receipt.receiptId,
  }), isCode('FINAL_RECEIPT_INVALID'));
});

test('同版侧栏真实读取：PG 行投影六段（意见/修订/整合/QC/终稿/学习缺项），final 版本归一被审修订；错版/缺证不通过', () => {
  const h = harness();
  const planId = runChain(h);
  const snapshot = h.snapshots.get(planId) as string;
  assert.ok(snapshot.length > 0);
  const finalPayload = JSON.stringify({
    producer: { roleId: 'clinical.dm-programmer', trustedSource: 'server' },
    eligibility: { state: 'ELIGIBLE' },
  });
  const fakeDb = {
    prepare(sql: string) {
      return {
        get() {
          if (sql.includes('FROM collaboration_revisions cr')) return { payload: snapshot, attempt_id: 'attempt-formation-1' };
          return undefined;
        },
        all() {
          if (sql.includes('FROM delivery_final_receipts')) {
            return [{
              receipt_id: 'ap-final-1', receipt_type: 'final', revision: 5, artifact_id: 'work-1:dvp.produce',
              state: 'ACTIVE', terminal_state: 'COMPLETE', created_at: NOW, artifact_sha256: SHA('1'),
              payload: finalPayload, revoked_reason: null,
            }];
          }
          return [];
        },
      };
    },
  } as never;
  const records = readRunCollaborationRecords(fakeDb, 'fs-lead');
  assert.equal(records.revisions.at(-1)?.revision, 3);
  assert.equal(records.opinions.length, 1);
  assert.equal(records.opinions[0].disposition, 'accept');
  assert.equal(records.qcReports[0].outcome, 'APPROVED');
  assert.equal(records.qcReports[0].revision, 3);
  assert.equal(records.receipts[0].revision, 3, 'AP final 回执版本归一为被审同 sha 修订');
  const operator: Principal = { actorId: 'op-1', kind: 'operator' };
  const viewRecords = runCollabViewRecordsOf(
    { getRun: () => ({ runId: 'fs-lead', workId: 'work-1', snapshot: { state: 'SUCCEEDED', revision: 1 } }), getWork: () => ({}) },
    operator, 'fs-lead', () => undefined,
    {
      revisionsOf: () => records.revisions, receiptsOf: () => records.receipts,
      qcReportsOf: () => records.qcReports, opinionsOf: () => records.opinions,
      learningStatesOf: () => records.learningStates,
    },
  );
  const body = buildRunCollabViewResponse(viewRecords, { WORKBENCH_COLLAB_VIEW: '1', CLINICAL_CORRECTION_V1: '1' } as NodeJS.ProcessEnv);
  assert.ok(body.summary);
  assert.equal(body.summary.chain.length, 6);
  assert.equal(body.summary.opinions.length, 1);
  assert.equal(body.summary?.qc?.approved, true);
  assert.equal(body.summary?.final?.status, 'PASSED');
  assert.equal(body.summary?.final?.passed, true);
  assert.equal(body.summary?.learning?.status, 'NONE'); // 缺学习来源如实缺项
  assert.equal(body.summary?.learning?.reason, 'LEARNING_SOURCE_UNAVAILABLE');
  // 错版反例：QC 报告摘要与当前修订不符 → 不得通过。
  const badRecords = { ...viewRecords, qcReports: [{ ...records.qcReports[0], sha256: SHA('f') }] };
  const bad = buildRunCollabViewResponse(badRecords, { WORKBENCH_COLLAB_VIEW: '1' } as NodeJS.ProcessEnv);
  assert.ok(bad.summary);
  assert.equal(bad.summary?.qc?.outcome, 'MISMATCH');
  assert.equal(bad.summary?.final?.passed, false);
});

test('重启后可恢复：新生产服务实例从持久化快照加载同版计划与 QC 目标', () => {
  const h = harness();
  const planId = runChain(h);
  const allocator2 = h.allocator;
  const service2 = createProductionRevisionService({
    store: {} as RevisionProductionStore, now: () => NOW, uuid: () => 'restart-1',
    repository: h.repo, allocator: allocator2,
  });
  const reloaded = service2.getPlan(planId);
  assert.equal(reloaded.state, 'APPROVED');
  assert.equal(reloaded.qcDecisions[0].targetRevision, 3);
  assert.equal(reloaded.qcDecisions[0].receipt.artifact.sha256, SHA('1'));
  const derived = collabRecordsOfPlan(deserializeRevisionPlan(h.snapshots.get(planId) ?? '') as RevisionPlanState);
  assert.equal(derived.revisions.at(-1)?.revision, 3);
});

test('CR06 真实执行主体（固定岗位夹具）：异 step 同人拒绝、缺授权拒绝、同岗拒绝、正确分工通过', () => {
  // 正确分工：草稿/物化=真实主笔，贡献=贡献岗位，整合=整合岗位，QC=独立 QC 岗位；不借发起人且不重标。
  const ok = harness();
  const okPlanId = runChain(ok);
  const okView = ok.service.getPlan(okPlanId);
  assert.equal(okView.state, 'APPROVED');
  assert.equal(okView.draft?.actorId, 'user:lead-1');
  assert.notEqual(okView.draft?.actorId, 'step:lead');
  assert.equal(okView.integrations[0].actorId, 'user:int-1');
  assert.equal(okView.integrations[0].roleId, INTEGRATOR_ROLE);
  assert.equal(okView.materialized[0].actorId, 'user:lead-1');
  assert.notEqual(okView.materialized[0].actorId, 'user:int-1');
  assert.equal(okView.qcDecisions[0].actorId, 'user:qc-1');

  // 异 step 同人：review 岗位绑定到主笔本人 → QC 独立性校验必拒（不因 stepId 不同误放行）。
  const samePerson = harness({ records: { 'fs-review': { actorId: 'user:lead-1', roleId: QC_ROLE, stepId: 'review', attempt: 1 } } });
  samePerson.wiring.ensurePlanForLeadRun({ formation, leadRun: runOf('fs-lead'), projectId: 'proj-1', tenantId: 'org-1', regionId: 'CN' });
  assert.equal(stepTerminal(samePerson, 'lead', 'fs-lead').action, 'DRAFTED');
  assert.equal(stepTerminal(samePerson, 'contribute-1', 'fs-c1').action, 'CONTRIBUTED');
  assert.equal(stepTerminal(samePerson, 'integrate', 'fs-int').action, 'INTEGRATED');
  assert.equal(stepTerminal(samePerson, 'lead', 'fs-lead-2', { attempt: 2 }).action, 'MATERIALIZED');
  assert.throws(() => stepTerminal(samePerson, 'review', 'fs-review'), (error: unknown) =>
    error instanceof PlatformError && error.code === 'FINAL_RECEIPT_INVALID');
  assert.equal(samePerson.service.getPlan('collab-plan-formation-1').state, 'MATERIALIZED');

  // 缺授权：受信执行记录缺授权引用 → fail-closed，不用请求者/步骤名/模型自报/runId 顶替。
  const noAuth = harness({ records: { 'fs-review': { actorId: 'user:qc-1', roleId: QC_ROLE, stepId: 'review', attempt: 1, authorizationRef: null } } });
  noAuth.wiring.ensurePlanForLeadRun({ formation, leadRun: runOf('fs-lead'), projectId: 'proj-1', tenantId: 'org-1', regionId: 'CN' });
  assert.equal(stepTerminal(noAuth, 'lead', 'fs-lead').action, 'DRAFTED');
  assert.equal(stepTerminal(noAuth, 'contribute-1', 'fs-c1').action, 'CONTRIBUTED');
  assert.equal(stepTerminal(noAuth, 'integrate', 'fs-int').action, 'INTEGRATED');
  assert.equal(stepTerminal(noAuth, 'lead', 'fs-lead-2', { attempt: 2 }).action, 'MATERIALIZED');
  assert.throws(() => stepTerminal(noAuth, 'review', 'fs-review'), (error: unknown) =>
    error instanceof PlatformError && error.code === 'COLLAB_EXECUTION_IDENTITY_MISSING');

  // 同岗：review 与 lead 同岗位（同 roleId）→ 冻结计划角色校验拒绝。
  const sameRole = { ...formation, steps: formation.steps.map((s) => s.stepId === 'review' ? { ...s, roleId: LEAD_ROLE } : s) } as FormationSnapshot;
  const sameRoleH = harness();
  assert.throws(() => sameRoleH.wiring.ensurePlanForLeadRun({
    formation: sameRole, leadRun: runOf('fs-lead'), projectId: 'proj-1', tenantId: 'org-1', regionId: 'CN',
  }), (error: unknown) => error instanceof PlatformError && error.code === 'FINAL_RECEIPT_INVALID');
});

test('CR06 动作拆分与拒代签：整合只整合、复核只 QC、物化退回真实主笔；旧回调与未物化/退回态复核不触发代签物化', () => {
  const h = harness();
  const planId = 'collab-plan-formation-1';
  h.wiring.ensurePlanForLeadRun({ formation, leadRun: runOf('fs-lead'), projectId: 'proj-1', tenantId: 'org-1', regionId: 'CN' });
  assert.equal(stepTerminal(h, 'lead', 'fs-lead').action, 'DRAFTED');
  assert.equal(stepTerminal(h, 'contribute-1', 'fs-c1').action, 'CONTRIBUTED');
  const integrated = stepTerminal(h, 'integrate', 'fs-int');
  assert.equal(integrated.action, 'INTEGRATED');
  assert.equal(integrated.continuation, 'LEAD', 'K9：整合完成未物化须请求真实主笔续作');
  const afterIntegration = h.service.getPlan(planId);
  assert.equal(afterIntegration.state, 'INTEGRATED');
  assert.equal(afterIntegration.materialized.length, 0, '整合步骤不得替主笔物化');
  assert.equal(afterIntegration.integrations[0].actorId, 'user:int-1');
  assert.equal(afterIntegration.integrations[0].roleId, INTEGRATOR_ROLE);
  // 复核步骤在未物化（INTEGRATED）时不得开 QC，更不得代主笔物化。
  assert.equal(stepTerminal(h, 'review', 'fs-review').action, 'IGNORED');
  const afterEarlyReview = h.service.getPlan(planId);
  assert.equal(afterEarlyReview.state, 'INTEGRATED');
  assert.equal(afterEarlyReview.qcDecisions.length, 0);
  assert.equal(afterEarlyReview.materialized.length, 0);
  // 主笔旧草稿回调（Run === producerRunId）重放不得触发物化。
  assert.equal(stepTerminal(h, 'lead', 'fs-lead').action, 'IGNORED');
  assert.equal(h.service.getPlan(planId).state, 'INTEGRATED');
  assert.equal(h.service.getPlan(planId).materialized.length, 0);
  // 主笔后续真实回调（attempt 2，新 Run）以真实主笔身份物化。
  assert.equal(stepTerminal(h, 'lead', 'fs-lead-2', { attempt: 2 }).action, 'MATERIALIZED');
  const afterMaterialize = h.service.getPlan(planId);
  assert.equal(afterMaterialize.state, 'MATERIALIZED');
  assert.equal(afterMaterialize.materialized[0].actorId, 'user:lead-1');
  assert.equal(afterMaterialize.materialized[0].roleId, LEAD_ROLE);
  // QC 仅 QC：独立岗位对当前物化件判定。
  assert.equal(stepTerminal(h, 'review', 'fs-review').action, 'QC_DECIDED');
  const final = h.service.getPlan(planId);
  assert.equal(final.state, 'APPROVED');
  assert.equal(final.qcDecisions[0].actorId, 'user:qc-1');
  assert.equal(final.qcDecisions[0].roleId, QC_ROLE);
});

test('CR06 错岗与无绑定必拒：非冻结岗位角色/无执行记录/无解析器均 fail-closed，状态不变', () => {
  const planId = 'collab-plan-formation-1';
  // 错岗：整合步骤固定执行记录实为主笔岗位（快照被改成主笔岗）→ 服务按冻结整合岗位拒绝，不重标。
  const wrongRoleRun = 'fs-int-wrong';
  const h = harness({ records: { [wrongRoleRun]: { actorId: 'user:wrong-1', roleId: LEAD_ROLE, stepId: 'integrate', attempt: 1 } } });
  h.wiring.ensurePlanForLeadRun({ formation, leadRun: runOf('fs-lead'), projectId: 'proj-1', tenantId: 'org-1', regionId: 'CN' });
  assert.equal(stepTerminal(h, 'lead', 'fs-lead').action, 'DRAFTED');
  assert.equal(stepTerminal(h, 'contribute-1', 'fs-c1').action, 'CONTRIBUTED');
  const relabeled = { ...formation, steps: formation.steps.map((s) => s.stepId === 'integrate' ? { ...s, roleId: LEAD_ROLE } : s) } as FormationSnapshot;
  assert.throws(() => stepTerminal(h, 'integrate', wrongRoleRun, { targetFormation: relabeled }), isCode('TRUSTED_ROLE_MISMATCH'));
  assert.equal(h.service.getPlan(planId).state, 'DRAFTED');
  assert.equal(h.service.getPlan(planId).integrations.length, 0);
  // 无绑定：Run 无任何受信执行记录 → 拒绝（不借发起人 op-1 / 步骤名 / runId）。
  assert.throws(() => stepTerminal(h, 'integrate', 'fs-ghost'), isCode('COLLAB_EXECUTION_IDENTITY_MISSING'));
  assert.equal(h.service.getPlan(planId).state, 'DRAFTED');
  // 无绑定（草稿）：主笔 Run 无受信记录 → 拒绝，plan 保持 FROZEN 无草稿。
  const ghost = harness({ records: { 'fs-lead': null } });
  ghost.wiring.ensurePlanForLeadRun({ formation, leadRun: runOf('fs-lead'), projectId: 'proj-1', tenantId: 'org-1', regionId: 'CN' });
  assert.throws(() => stepTerminal(ghost, 'lead', 'fs-lead'), isCode('COLLAB_EXECUTION_IDENTITY_MISSING'));
  assert.equal(ghost.service.getPlan(planId).state, 'FROZEN');
  assert.equal(ghost.service.getPlan(planId).draft, null);
  // 无解析器（未注入且 store 无 db）→ 拒绝。
  const bare = harness({ noResolver: true });
  bare.wiring.ensurePlanForLeadRun({ formation, leadRun: runOf('fs-lead'), projectId: 'proj-1', tenantId: 'org-1', regionId: 'CN' });
  assert.throws(() => stepTerminal(bare, 'lead', 'fs-lead'), isCode('COLLAB_EXECUTION_IDENTITY_MISSING'));
  assert.equal(bare.service.getPlan(planId).draft, null);
});

test('CR06 幂等重放：草稿/贡献/整合/物化/QC 回调重复投递不产生重复修订与回执', () => {
  const h = harness();
  const planId = 'collab-plan-formation-1';
  h.wiring.ensurePlanForLeadRun({ formation, leadRun: runOf('fs-lead'), projectId: 'proj-1', tenantId: 'org-1', regionId: 'CN' });
  assert.equal(stepTerminal(h, 'lead', 'fs-lead').action, 'DRAFTED');
  const afterDraft = h.service.getPlan(planId);
  assert.equal(stepTerminal(h, 'lead', 'fs-lead').action, 'IGNORED');
  const replayDraft = h.service.getPlan(planId);
  assert.equal(replayDraft.draft?.revision, afterDraft.draft?.revision);
  assert.equal(replayDraft.receipts.length, afterDraft.receipts.length);
  assert.equal(stepTerminal(h, 'contribute-1', 'fs-c1').action, 'CONTRIBUTED');
  assert.equal(stepTerminal(h, 'contribute-1', 'fs-c1').action, 'CONTRIBUTED');
  assert.equal(h.service.getPlan(planId).contributions.length, 1);
  const integrated = stepTerminal(h, 'integrate', 'fs-int');
  assert.equal(integrated.action, 'INTEGRATED');
  const replayIntegrated = stepTerminal(h, 'integrate', 'fs-int');
  assert.equal(replayIntegrated.action, 'INTEGRATED');
  assert.equal(replayIntegrated.revision, integrated.revision);
  assert.equal(h.service.getPlan(planId).integrations.length, 1);
  const materialized = stepTerminal(h, 'lead', 'fs-lead-2', { attempt: 2 });
  assert.equal(materialized.action, 'MATERIALIZED');
  assert.equal(stepTerminal(h, 'lead', 'fs-lead-2', { attempt: 2 }).action, 'IGNORED');
  assert.equal(h.service.getPlan(planId).materialized.length, 1);
  assert.equal(stepTerminal(h, 'review', 'fs-review').action, 'QC_DECIDED');
  const approved = h.service.getPlan(planId);
  assert.equal(approved.state, 'APPROVED');
  assert.equal(stepTerminal(h, 'review', 'fs-review').action, 'IGNORED');
  const afterReplay = h.service.getPlan(planId);
  assert.equal(afterReplay.state, 'APPROVED');
  assert.equal(afterReplay.qcDecisions.length, 1);
  assert.equal(afterReplay.receipts.length, approved.receipts.length);
});

test('CR06 QC 退回：复核只判退回，物化仍由主笔后续真实回调完成，不代签、不自动开第三轮', () => {
  const h = harness({
    verdict: (query) => ({
      decision: query.attempt === 1 ? 'request_revision' : 'approve',
      targetRevision: query.targetRevision,
      targetSha256: query.targetSha256,
      targetReceiptId: query.targetReceiptId,
      actorId: query.actorId,
    }),
  });
  const planId = 'collab-plan-formation-1';
  h.wiring.ensurePlanForLeadRun({ formation, leadRun: runOf('fs-lead'), projectId: 'proj-1', tenantId: 'org-1', regionId: 'CN' });
  assert.equal(stepTerminal(h, 'lead', 'fs-lead').action, 'DRAFTED');
  assert.equal(stepTerminal(h, 'contribute-1', 'fs-c1').action, 'CONTRIBUTED');
  assert.equal(stepTerminal(h, 'integrate', 'fs-int').action, 'INTEGRATED');
  assert.equal(stepTerminal(h, 'lead', 'fs-lead-2', { attempt: 2 }).action, 'MATERIALIZED');
  // 复核退回：仅显式受信判词 request_revision（技术成功 DONE 也必须退回），不替主笔物化。
  const revise = stepTerminal(h, 'review', 'fs-review');
  assert.equal(revise.action, 'QC_DECIDED');
  assert.equal(revise.continuation, 'LEAD');
  const afterRevise = h.service.getPlan(planId);
  assert.equal(afterRevise.state, 'REVISE');
  assert.equal(afterRevise.revisionRounds, 1);
  assert.equal(afterRevise.materialized.length, 1);
  // 退回态下复核步骤（含 DONE 回调重放）不得代主笔物化。
  assert.equal(stepTerminal(h, 'review', 'fs-review', { outcome: 'DONE' }).action, 'IGNORED');
  assert.equal(stepTerminal(h, 'review', 'fs-review', { outcome: 'FAILED' }).action, 'IGNORED', 'K12：已退回终态后的迟到失败回调不误扣');
  const stillRevise = h.service.getPlan(planId);
  assert.equal(stillRevise.state, 'REVISE');
  assert.equal(stillRevise.materialized.length, 1);
  // 主笔续作后续真实回调（attempt 3）以新内容物化第 1 轮修订。
  const revised = stepTerminal(h, 'lead', 'fs-lead-3', { attempt: 3, artifact: revisedArtifact });
  assert.equal(revised.action, 'MATERIALIZED');
  const afterRevised = h.service.getPlan(planId);
  assert.equal(afterRevised.state, 'MATERIALIZED');
  assert.equal(afterRevised.materialized.length, 2);
  assert.equal(afterRevised.materialized[1].actorId, 'user:lead-1');
  assert.equal(afterRevised.materialized[1].roleId, LEAD_ROLE);
  assert.equal(afterRevised.materialized[1].round, 1);
  assert.equal(afterRevised.materialized[1].sha256, SHA('2'));
  // 第二轮复核（新 attempt）对最新物化件通过。
  assert.equal(stepTerminal(h, 'review', 'fs-review-2', { attempt: 2 }).action, 'QC_DECIDED');
  const final = h.service.getPlan(planId);
  assert.equal(final.state, 'APPROVED');
  assert.equal(final.qcDecisions.length, 2);
  assert.equal(final.qcDecisions[1].targetRevision, afterRevised.materialized[1].revision);
  assert.equal(final.qcDecisions[1].actorId, 'user:qc-1');
});

test('CR06 草稿取代展示与接管首写：旧 attempt 草稿显示 SUPERSEDED；接管后新计划首事件落库并二次重启可读', () => {
  const h = harness();
  const planId = runChain(h);
  const next = h.service.takeover(planId, { actorId: 'owner-1', reasonCode: 'TAKEOVER', newReviewAttemptId: 'attempt-2' });
  const oldPlan = deserializeRevisionPlan(h.snapshots.get(planId) ?? '') as RevisionPlanState;
  const oldRecords = collabRecordsOfPlan(oldPlan);
  const oldDraft = oldRecords.revisions.find((item) => item.revision === 1);
  assert.equal(oldDraft?.state, 'SUPERSEDED');
  assert.match(oldDraft?.revokedReason ?? '', /^attempt-superseded:attempt-2$/);
  // 接管后新实例重载 FROZEN next 快照，首事件（草稿）落库。
  const service2 = createProductionRevisionService({
    store: {} as RevisionProductionStore, now: () => NOW, uuid: () => `w2-${Math.random().toString(16).slice(2, 8)}`,
    repository: h.repo, allocator: h.allocator,
  });
  const reloadedNext = service2.getPlan(next.planId);
  assert.equal(reloadedNext.reviewAttemptId, 'attempt-2');
  assert.equal(reloadedNext.state, 'FROZEN');
  const first = service2.submitDraft(next.planId, {
    actorId: 'user:lead-1', roleId: LEAD_ROLE, trustedSource: 'server',
    idempotencyKey: 'next-draft', relativePath: 'workspace/fs-lead/artifacts/dvp.xlsx',
    sha256: SHA('1'), sizeBytes: 128, mediaType: artifact.mediaType,
  });
  assert.equal(first.revision, 5);
  // 再次重启：从落库快照读回新计划 DRAFTED 与草稿回执。
  const service3 = createProductionRevisionService({
    store: {} as RevisionProductionStore, now: () => NOW, uuid: () => 'w3',
    repository: h.repo, allocator: h.allocator,
  });
  const afterRestart = service3.getPlan(next.planId);
  assert.equal(afterRestart.state, 'DRAFTED');
  assert.equal(afterRestart.reviewAttemptId, 'attempt-2');
  assert.equal(afterRestart.draft?.revision, 5);
});

test('K9 空 pending：同键重放返回原整合修订，新键不重复 mint（FINAL_RECEIPT_INVALID integration:no-pending）', () => {
  const h = harness({ records: { 'fs-int-2': { actorId: 'user:int-1', roleId: INTEGRATOR_ROLE, stepId: 'integrate', attempt: 2 } } });
  const planId = 'collab-plan-formation-1';
  h.wiring.ensurePlanForLeadRun({ formation, leadRun: runOf('fs-lead'), projectId: 'proj-1', tenantId: 'org-1', regionId: 'CN' });
  assert.equal(stepTerminal(h, 'lead', 'fs-lead').action, 'DRAFTED');
  assert.equal(stepTerminal(h, 'contribute-1', 'fs-c1').action, 'CONTRIBUTED');
  const first = stepTerminal(h, 'integrate', 'fs-int');
  assert.equal(first.action, 'INTEGRATED');
  assert.equal(first.continuation, 'LEAD');
  const afterFirst = h.service.getPlan(planId);
  assert.equal(afterFirst.integrations.length, 1);
  assert.equal(afterFirst.integrations[0].revision, first.revision);
  // 同键同内容重放：service 先 replay，返回原 revision/回执，不新增整合。
  const replay = stepTerminal(h, 'integrate', 'fs-int');
  assert.equal(replay.action, 'INTEGRATED');
  assert.equal(replay.revision, first.revision);
  assert.equal(h.service.getPlan(planId).integrations.length, 1);
  // 新键（新 attempt）待处置为空：拒绝且不再铸出新修订。
  assert.throws(() => stepTerminal(h, 'integrate', 'fs-int-2', { attempt: 2 }), isCode('FINAL_RECEIPT_INVALID'));
  const afterNewKey = h.service.getPlan(planId);
  assert.equal(afterNewKey.integrations.length, 1);
  assert.equal(afterNewKey.receipts.length, afterFirst.receipts.length);
});

test('K11 CR01/CR02 判词不可模型自报：缺 actor/冒名 actor/缺判词端口一律拒绝，计划保持可恢复 MATERIALIZED', () => {
  const planId = 'collab-plan-formation-1';
  const toMaterialized = (h: ReturnType<typeof harness>) => {
    h.wiring.ensurePlanForLeadRun({ formation, leadRun: runOf('fs-lead'), projectId: 'proj-1', tenantId: 'org-1', regionId: 'CN' });
    assert.equal(stepTerminal(h, 'lead', 'fs-lead').action, 'DRAFTED');
    assert.equal(stepTerminal(h, 'contribute-1', 'fs-c1').action, 'CONTRIBUTED');
    assert.equal(stepTerminal(h, 'integrate', 'fs-int').action, 'INTEGRATED');
    assert.equal(stepTerminal(h, 'lead', 'fs-lead-2', { attempt: 2 }).action, 'MATERIALIZED');
  };
  // 缺 actor：判词 target 全对也不得签发（服务层 findings 自报入口已移除，仅信受保护判词且 actor 必填）。
  const noActor = harness({ verdict: (query) => ({
    decision: 'approve', targetRevision: query.targetRevision, targetSha256: query.targetSha256,
    targetReceiptId: query.targetReceiptId,
  } as never) });
  toMaterialized(noActor);
  assert.throws(() => stepTerminal(noActor, 'review', 'fs-review'), isCode('COLLAB_QC_VERDICT_INVALID'));
  assert.equal(noActor.service.getPlan(planId).state, 'MATERIALIZED');
  assert.equal(noActor.service.getPlan(planId).qcDecisions.length, 0);
  // 冒名 actor（≠ 绑定执行主体 user:qc-1）拒绝。
  const wrongActor = harness({ verdict: (query) => ({
    decision: 'approve', targetRevision: query.targetRevision, targetSha256: query.targetSha256,
    targetReceiptId: query.targetReceiptId, actorId: 'user:someone-else',
  }) });
  toMaterialized(wrongActor);
  assert.throws(() => stepTerminal(wrongActor, 'review', 'fs-review'), isCode('COLLAB_QC_VERDICT_INVALID'));
  assert.equal(wrongActor.service.getPlan(planId).state, 'MATERIALIZED');
  assert.equal(wrongActor.service.getPlan(planId).qcDecisions.length, 0);
  // 缺判词端口：fail-closed 拒绝，计划仍可恢复（后续补端口重放可判定）。
  const noPort = harness({ noVerdictPort: true });
  toMaterialized(noPort);
  assert.throws(() => stepTerminal(noPort, 'review', 'fs-review'), isCode('COLLAB_QC_VERDICT_PORT_MISSING'));
  assert.equal(noPort.service.getPlan(planId).state, 'MATERIALIZED');
  assert.equal(noPort.service.getPlan(planId).qcDecisions.length, 0);
});

test('K12 终态不误扣 + 判词解析器直接测：已批准后的迟到失败不扣留；受保护判词审计严格数字 attempt/唯一绑定', () => {
  const h = harness();
  const planId = 'collab-plan-formation-1';
  runChain(h);
  assert.equal(h.service.getPlan(planId).state, 'APPROVED');
  // K12：已批准终态后的复核迟到技术失败回调返回 IGNORED，不抛错、不误扣留、不改计划。
  assert.equal(stepTerminal(h, 'review', 'fs-review', { outcome: 'FAILED' }).action, 'IGNORED');
  assert.equal(h.service.getPlan(planId).state, 'APPROVED');
  assert.equal(h.service.getPlan(planId).qcDecisions.length, 1);
  // 真实生产解析器 + 假连接：缺/多/错/正（严格数字 attempt、必填绑定主体与授权）。
  const query = {
    runId: 'fs-review', formationId: 'formation-1', stepId: 'review', attempt: 1, roleId: QC_ROLE,
    actorId: 'user:qc-1', planId, reviewAttemptId: 'attempt-formation-1',
    targetRevision: 3, targetSha256: SHA('1'), targetReceiptId: 'receipt-1',
  };
  const details = {
    runId: 'fs-review', formationId: 'formation-1', stepId: 'review', attempt: 1, roleId: QC_ROLE,
    planId, reviewAttemptId: 'attempt-formation-1', targetRevision: 3, targetSha256: SHA('1'),
    targetReceiptId: 'receipt-1', authorizedPrincipalId: 'user:qc-1', authorizationRef: 'exec-grant:grant-1',
    authorizedAt: NOW, decision: 'approve',
  };
  const resolverFor = (rows: Array<Record<string, unknown>>) =>
    createPgQcVerdictResolver({ prepare: () => ({ all: () => rows }) } as never)(query);
  const row = (over: Record<string, unknown> = {}) => [{ actor: 'user:qc-1', details: JSON.stringify({ ...details, ...over }) }];
  assert.equal(resolverFor([]), null, '缺记录拒绝');
  assert.equal(resolverFor([...row(), ...row()]), null, '多条记录拒绝');
  assert.equal(resolverFor(row({ attempt: '1' })), null, '字符串 attempt 不算命中（严格数字）');
  assert.equal(resolverFor(row({ attempt: 2 })), null, '错 attempt 拒绝');
  assert.equal(resolverFor(row({ authorizedPrincipalId: 'user:other' })), null, '主体与 actor 不符拒绝');
  assert.equal(resolverFor(row({ targetRevision: 2 })), null, '错 target 拒绝');
  assert.equal(resolverFor(row({ targetReceiptId: 'receipt-x' })), null, '错回执拒绝');
  const ok = resolverFor(row());
  assert.equal(ok?.decision, 'approve');
  assert.equal(ok?.actorId, 'user:qc-1');
  assert.equal(ok?.targetRevision, 3);
});

test('K15 协作形态复核缺计划不得静默忽略：消费侧抛出可追踪错误；普通无计划队形与开关关保持兼容', () => {
  const h = harness();
  // 协作形态但计划未创建/创建失败：复核终态不得 IGNORED，显式抛出。
  assert.throws(() => stepTerminal(h, 'review', 'fs-review'), isCode('COLLAB_REVISION_PLAN_MISSING'));
  // 普通无计划队形（缺 contribution/integration，不满足创建判据）：无计划复核回调保持 IGNORED 兼容。
  const ordinary = {
    ...formation,
    steps: formation.steps.filter((step) => step.kind === 'lead' || step.kind === 'review'),
  } as FormationSnapshot;
  assert.equal(stepTerminal(h, 'review', 'fs-review', { targetFormation: ordinary }).action, 'IGNORED');
  // 开关关：直接 DISABLED，不触发计划查询。
  const off = createCollaborationRevisionWiring({
    store: {} as RevisionProductionStore,
    revisionService: h.service,
    env: {} as NodeJS.ProcessEnv,
    artifactsOf: () => [],
  });
  const result = off.onStepRunTerminal({
    formation, run: runOf('fs-review'), attempt: attemptOf('review', 1, 'fs-review'),
    outcome: 'DONE', projectId: 'proj-1', tenantId: 'org-1', regionId: 'CN', artifact,
  });
  assert.equal(result.action, 'DISABLED');
});

test('K16 协作贡献/整合/复核缺计划同判据拒：不静默 IGNORED；普通无计划队形非参与步骤不误拦', () => {
  const h = harness();
  // 协作形态（lead+contribution+integration+review 齐全）计划未创建：实际参与贡献/整合/复核的终态
  // 一律显式抛错，不得静默 IGNORED 当作普通成功；不触发伪造身份/代签路径。
  for (const [stepId, runId] of [
    ['contribute-1', 'fs-c1'],
    ['integrate', 'fs-int'],
    ['review', 'fs-review'],
  ] as const) {
    assert.throws(() => stepTerminal(h, stepId, runId), isCode('COLLAB_REVISION_PLAN_MISSING'), `${stepId} 缺计划必须拒`);
  }
  // 普通无计划队形（不满足协作形态判据）：非参与的 lead/review/贡献步骤终态保持 IGNORED，不误拦。
  const ordinary = {
    ...formation,
    steps: formation.steps.filter((step) => step.kind === 'lead' || step.kind === 'review'),
  } as FormationSnapshot;
  assert.equal(stepTerminal(h, 'lead', 'fs-lead', { targetFormation: ordinary }).action, 'IGNORED');
  assert.equal(stepTerminal(h, 'review', 'fs-review', { targetFormation: ordinary }).action, 'IGNORED');
  const ordinaryContribution = {
    ...formation,
    steps: formation.steps.filter((step) => step.kind !== 'integration'),
  } as FormationSnapshot;
  assert.equal(stepTerminal(h, 'contribute-1', 'fs-c1', { targetFormation: ordinaryContribution }).action, 'IGNORED');
});

test('runCollabSourcesOf：db 缺席与有 db 无学习源均缺源 undefined，显式已查询 [] 才真空，多回调共享一次读取', async () => {
  const { runCollabSourcesOf } = await import('../src/collaboration/revision-wiring.js');
  const missing = runCollabSourcesOf(undefined, 'fs-lead');
  assert.equal(missing.learningStatesOf(), undefined);
  assert.deepEqual(missing.revisionsOf(), []);
  assert.deepEqual(missing.opinionsOf(), []);

  const h = harness();
  const planId = runChain(h);
  const snapshot = h.snapshots.get(planId) as string;
  let getCalls = 0;
  const fakeDb = {
    prepare(sql: string) {
      return {
        get() {
          getCalls += 1;
          if (sql.includes('FROM collaboration_revisions cr')) return { payload: snapshot, attempt_id: 'attempt-formation-1' };
          return undefined;
        },
        all() {
          return [];
        },
      };
    },
  } as never;
  const sources = runCollabSourcesOf(fakeDb, 'fs-lead');
  assert.equal(sources.learningStatesOf(), undefined, '有 db 但无学习源不得冒充有源真空 []');
  assert.ok(sources.revisionsOf().length > 0);
  assert.equal(sources.qcReportsOf().length, 1);
  assert.equal(sources.opinionsOf().length, 1);
  assert.equal(sources.learningStatesOf(), undefined);
  assert.equal(getCalls, 1, '多回调共享一次权威读取，不重复查库');

  // 生产来源→聚合→投影：有 db 但无学习源 → undefined 透传 → 可见 NONE 补 reason。
  const stub = {
    getRun: () => ({ runId: 'fs-lead', workId: 'work-1', snapshot: { state: 'SUCCEEDED', revision: 1 } }),
    getWork: () => ({}),
  };
  const operator: Principal = { actorId: 'op-1', kind: 'operator' };
  const viewRecords = runCollabViewRecordsOf(stub, operator, 'fs-lead', () => undefined, sources);
  assert.equal(viewRecords.learningStates, undefined);
  const body = buildRunCollabViewResponse(viewRecords, { WORKBENCH_COLLAB_VIEW: '1' } as NodeJS.ProcessEnv);
  assert.ok(body.summary);
  assert.equal(body.summary.learning?.status, 'NONE');
  assert.equal(body.summary.learning?.reason, 'LEARNING_SOURCE_UNAVAILABLE');

  // 显式已查询来源的 [] 才表示真空原合同：NONE 且 reason=null，版本摘要与缺源不同。
  const explicitEmpty = runCollabViewRecordsOf(stub, operator, 'fs-lead', () => undefined, {
    revisionsOf: () => sources.revisionsOf(),
    opinionsOf: () => sources.opinionsOf(),
    qcReportsOf: () => sources.qcReportsOf(),
    receiptsOf: () => sources.receiptsOf(),
    learningStatesOf: () => [],
  });
  assert.deepEqual(explicitEmpty.learningStates, []);
  const explicitBody = buildRunCollabViewResponse(explicitEmpty, { WORKBENCH_COLLAB_VIEW: '1' } as NodeJS.ProcessEnv);
  assert.equal(explicitBody.summary?.learning?.status, 'NONE');
  assert.equal(explicitBody.summary?.learning?.reason, null);
  assert.notEqual(explicitBody.summary?.versionTag, body.summary.versionTag);

  // db 缺席（缺源）→ undefined 透传 → 可见 NONE 补 reason=LEARNING_SOURCE_UNAVAILABLE。
  const unavailableRecords = runCollabViewRecordsOf(stub, operator, 'fs-lead', () => undefined, missing);
  assert.equal(unavailableRecords.learningStates, undefined);
  const unavailableBody = buildRunCollabViewResponse(unavailableRecords, { WORKBENCH_COLLAB_VIEW: '1' } as NodeJS.ProcessEnv);
  assert.equal(unavailableBody.summary?.learning?.status, 'NONE');
  assert.equal(unavailableBody.summary?.learning?.reason, 'LEARNING_SOURCE_UNAVAILABLE');
});
