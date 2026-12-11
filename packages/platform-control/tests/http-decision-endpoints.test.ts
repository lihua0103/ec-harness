/** 决定包与全局停止的 HTTP 接线：列表 / 我的待办 / 详情 / 开包（201）/ 裁决 / 撤回 / 改派，
 *  无权限 403，全局停止的查看 / 触发（缺原因 400）/ 解除（缺确认人 403），全局停止激活后决策门
 *  给出的档位是 A1，以及调度拍的到期推进步。全部合成数据与临时目录；目录给全三级。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { IncomingMessage } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GlobalStopState, PostHolderDirectory } from '@ec-clinical/platform-runtime';
import { PlatformControlService, type RunExecutor, type RunLaunch } from '../src/service.js';
import { startWorkbenchServer, type RunningWorkbenchApi } from '../src/http.js';
import { RunScheduler } from '../src/scheduler.js';
import { DEFAULT_AUTONOMY_CATALOG, runDecisionGate } from '../src/decision-gate.js';
import type { Principal } from '../src/policy.js';

const operator: Principal = { actorId: 'dev:decider', kind: 'operator' };
const employee: Principal = { actorId: 'dev:employee-decision', kind: 'operator', role: 'employee' };
const servicePrincipal: Principal = { actorId: 'service:scheduler', kind: 'service' };

/** 岗位目录三级齐全：第 0 级岗位、项目负责人、平台负责人；处理人是 operator 本人。 */
const directory: PostHolderDirectory[] = [
  { postId: 'post-x', holders: [operator.actorId], transitional: false },
  { postId: 'project-owner', holders: ['dev:po'], transitional: false },
  { postId: 'platform-owner', holders: ['dev:plat'], transitional: false },
];
const projectMembers = [operator.actorId, 'dev:po', 'dev:plat'];

interface Ctx {
  root: string;
  service: PlatformControlService;
  api: RunningWorkbenchApi;
}

/** 空闲执行器：调度拍要派发 outbox 时必须已配置执行器，否则控制面按 EXECUTOR_NOT_CONFIGURED 拒绝。 */
class IdleExecutor implements RunExecutor {
  readonly kind = 'idle';
  async dispatch(input: { launchId?: string; fencingToken?: number }): Promise<RunLaunch> {
    return {
      launchId: input.launchId ?? 'launch-idle',
      fencingToken: input.fencingToken ?? 1,
      process: { pid: process.pid, identity: 'test-instance', mode: 'in-process' },
    };
  }
  async cancel(): Promise<boolean> {
    return true;
  }
}

/** 主体由请求头派生：缺省 operator，带 x-test-role: employee 时换成无决定包写权限的角色。 */
const setup = async (): Promise<Ctx> => {
  const root = await mkdtemp(join(tmpdir(), 'platform-decisions-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), new IdleExecutor());
  service.setDecisionRouting(() => ({
    directory,
    projectMembers,
    now: new Date().toISOString(),
  }));
  const api = await startWorkbenchServer({
    service,
    authenticate: (req: IncomingMessage) => (req.headers['x-test-role'] === 'employee' ? employee : operator),
  });
  return { root, service, api };
};

const teardown = async (ctx: Ctx): Promise<void> => {
  await ctx.api.close();
  ctx.service.close();
  await rm(ctx.root, { recursive: true, force: true });
};

const call = async (
  api: RunningWorkbenchApi,
  method: string,
  path: string,
  body?: unknown,
  role?: 'employee',
) => {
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

/** 一条开包请求体：有效期可覆盖，其余字段固定为可路由的最小合法集合。 */
const openBody = (packageId: string, validUntil: string) => ({
  packageId,
  subject: '是否按对齐口径放量',
  scenarioId: 'triage',
  evidence: [{ ref: 'artifact:abc123', label: '口径说明' }],
  options: [{ id: 'opt-a', summary: '维持现状' }, { id: 'opt-b', summary: '放量一档' }],
  recommendation: 'opt-b',
  counterEvidence: [{ ref: 'run:run-1/steps/1.json' }],
  validUntil,
  waitPolicy: { levelTimeoutSeconds: [3600, 3600, 3600], onExpiry: 'hold' },
  routing: { postId: 'post-x' },
  runId: 'run-1',
});

const inSeconds = (seconds: number): string => new Date(Date.now() + seconds * 1000).toISOString();

test('decisions endpoints: open returns 201, then list/todo/get/decide/withdraw/reassign answer', async () => {
  const ctx = await setup();
  try {
    const opened = await call(ctx.api, 'POST', '/api/decisions', openBody('pkg-http-1', inSeconds(3600)));
    assert.equal(opened.status, 201);
    assert.equal(opened.body.packageId, 'pkg-http-1');
    assert.equal(opened.body.status, 'PENDING');
    // 工作台合同把解析后的内核对象放在 package 字段。
    assert.equal(opened.body.package.packageId, 'pkg-http-1');
    assert.equal(opened.body.document, undefined);

    const list = await call(ctx.api, 'GET', '/api/decisions?runId=run-1&status=OPEN');
    assert.equal(list.status, 200);
    assert.equal(list.body.total, 1);
    assert.equal(list.body.items[0].packageId, 'pkg-http-1');

    const todo = await call(ctx.api, 'GET', '/api/decisions/todo');
    assert.equal(todo.status, 200);
    assert.deepEqual(todo.body.items.map((item: { packageId: string }) => item.packageId), ['pkg-http-1']);

    const detail = await call(ctx.api, 'GET', '/api/decisions/pkg-http-1');
    assert.equal(detail.status, 200);
    assert.equal(detail.body.package.routing.level, 0);

    const decided = await call(ctx.api, 'POST', '/api/decisions/pkg-http-1/decide', {
      outcome: 'approve',
      note: '按推荐方案执行',
    });
    assert.equal(decided.status, 200);
    assert.equal(decided.body.status, 'DECIDED');
    assert.equal(decided.body.package.decision.outcome, 'approve');

    // 已裁决的包不能再裁决：内核 CLOSED 原样透传成冲突类状态。
    const again = await call(ctx.api, 'POST', '/api/decisions/pkg-http-1/decide', { outcome: 'reject', note: 'x' });
    assert.equal(again.status, 409);
    assert.equal(again.body.code, 'DECISION_PACKAGE_CLOSED');

    await call(ctx.api, 'POST', '/api/decisions', openBody('pkg-http-2', inSeconds(3600)));
    const reassigned = await call(ctx.api, 'POST', '/api/decisions/pkg-http-2/reassign', {
      assignee: 'dev:other',
      reason: '改派给值班人',
    });
    assert.equal(reassigned.status, 200);
    assert.deepEqual(reassigned.body.package.routing.assignees, ['dev:other']);

    const withdrawn = await call(ctx.api, 'POST', '/api/decisions/pkg-http-2/withdraw', { reason: '不再需要' });
    assert.equal(withdrawn.status, 200);
    assert.equal(withdrawn.body.status, 'WITHDRAWN');
  } finally {
    await teardown(ctx);
  }
});

test('a role without the decision write actions is refused with 403', async () => {
  const ctx = await setup();
  try {
    // 读动作给读权限底座：员工可以看列表。
    const list = await call(ctx.api, 'GET', '/api/decisions', undefined, 'employee');
    assert.equal(list.status, 200);

    const opened = await call(ctx.api, 'POST', '/api/decisions', openBody('pkg-denied', inSeconds(3600)), 'employee');
    assert.equal(opened.status, 403);
    assert.equal(opened.body.code, 'PLATFORM_AUTHORIZATION_DENIED');

    const stop = await call(ctx.api, 'POST', '/api/global-stop/trigger', { reason: '越权' }, 'employee');
    assert.equal(stop.status, 403);
  } finally {
    await teardown(ctx);
  }
});

test('global stop: view, trigger requires a reason, release requires a second confirmer', async () => {
  const ctx = await setup();
  try {
    const before = await call(ctx.api, 'GET', '/api/global-stop');
    assert.equal(before.status, 200);
    assert.equal(before.body.active, false);
    assert.equal(before.body.epoch, 0);

    const noReason = await call(ctx.api, 'POST', '/api/global-stop/trigger', {});
    assert.equal(noReason.status, 400);

    const triggered = await call(ctx.api, 'POST', '/api/global-stop/trigger', { reason: '上游异常' });
    assert.equal(triggered.status, 200);
    assert.equal(triggered.body.active, true);
    assert.equal(triggered.body.epoch, 1);

    const noConfirmation = await call(ctx.api, 'POST', '/api/global-stop/release', {});
    assert.equal(noConfirmation.status, 403);

    const released = await call(ctx.api, 'POST', '/api/global-stop/release', {
      confirmationBy: 'dev:second-confirmer',
      reason: '上游恢复',
    });
    assert.equal(released.status, 200);
    assert.equal(released.body.active, false);
    assert.equal(released.body.confirmationBy, 'dev:second-confirmer');
    assert.equal(typeof released.body.rearmed, 'number');
  } finally {
    await teardown(ctx);
  }
});

test('an active global stop caps the decision gate at A1 and records the GLOBAL_STOP basis code', async () => {
  const ctx = await setup();
  try {
    const audits: Array<{ autonomyLevel: string; basis: string; rejected: boolean }> = [];
    const active: GlobalStopState = { active: true, epoch: 1, triggeredBy: 'dev:decider' };
    const outcome = runDecisionGate({
      action: 'run.create',
      appId: 'synthetic',
      scenarioId: 'default',
      principal: operator,
      humanApproved: true,
      independentEvidence: true,
      now: new Date().toISOString(),
      catalog: DEFAULT_AUTONOMY_CATALOG,
    }, {
      policyFor: () => ({
        schema: 'dsh.decision-policy/1',
        version: 1,
        entries: [{
          scenarioId: '*',
          roleId: '*',
          action: 'run.create',
          level: 'A2',
          rationale: 'synthetic A2 rule',
        }],
      }),
      appendAudit: (record) => {
        audits.push({ autonomyLevel: record.autonomyLevel, basis: record.basis, rejected: record.rejected });
        return audits.length;
      },
      stopStateOf: () => active,
    });
    assert.equal(outcome.level, 'A1');
    assert.ok(outcome.basis.includes('GLOBAL_STOP'));
    assert.equal(audits.length, 1);
    assert.equal(audits[0].autonomyLevel, 'A1');

    // 同一份策略在停止未激活时给出 A2：差异只来自停止状态。
    const idle = runDecisionGate({
      action: 'run.create',
      appId: 'synthetic',
      scenarioId: 'default',
      principal: operator,
      humanApproved: true,
      independentEvidence: true,
      now: new Date().toISOString(),
      catalog: DEFAULT_AUTONOMY_CATALOG,
    }, {
      policyFor: () => ({
        schema: 'dsh.decision-policy/1',
        version: 1,
        entries: [{
          scenarioId: '*',
          roleId: '*',
          action: 'run.create',
          level: 'A2',
          rationale: 'synthetic A2 rule',
        }],
      }),
      appendAudit: () => 1,
      stopStateOf: () => ({ active: false, epoch: 0 }),
    });
    assert.equal(idle.level, 'A2');

    // 服务装配的端口读的是存储里的开关状态：经 HTTP 触发后端口必须报激活。
    const portsOf = () => (ctx.service as unknown as {
      decisionGatePorts(): { stopStateOf?: () => GlobalStopState };
    }).decisionGatePorts();
    assert.equal(portsOf().stopStateOf?.().active, false);
    await call(ctx.api, 'POST', '/api/global-stop/trigger', { reason: '上游异常' });
    assert.equal(portsOf().stopStateOf?.().active, true);
  } finally {
    await teardown(ctx);
  }
});

test('the scheduler tick advances due decision packages before dispatching', async () => {
  const ctx = await setup();
  try {
    const opened = await call(ctx.api, 'POST', '/api/decisions', openBody('pkg-due', inSeconds(1)));
    assert.equal(opened.status, 201);

    const calls: string[] = [];
    const scheduler = new RunScheduler({
      renewOpenLaunchLeases: () => [],
      reconcileExpiredLaunches: () => ({ reconciled: 0 }),
      pumpFormations: async () => ({ launched: 0, dispatched: 0 }),
      processRunCommands: async () => ({ claimed: 0 }),
      failClosedDeadBinds: async () => 0,
      advanceDecisionExpiry: () => {
        calls.push('advanceDecisionExpiry');
        return { advanced: 0, expired: 0, unchanged: 0, expiredPackages: [] };
      },
      dispatchOutbox: async () => {
        calls.push('dispatchOutbox');
        return { claimed: 0 };
      },
      replayKnowledgeUsage: () => ({ claimed: 0, done: 0 }),
      drainKnowledgeCaptureOutbox: async () => ({ claimed: 0 }),
      drainKnowledgeValidation: async () => ({ claimed: 0 }),
    } as unknown as PlatformControlService, 1000, servicePrincipal);
    await scheduler.tick();
    assert.deepEqual(calls, ['advanceDecisionExpiry', 'dispatchOutbox']);

    // 真实一拍：等过有效期后由调度主体推进，包转 EXPIRED。
    await new Promise((resolve) => setTimeout(resolve, 1300));
    const real = new RunScheduler(ctx.service, 1000, servicePrincipal);
    await real.tick();
    const after = await call(ctx.api, 'GET', '/api/decisions/pkg-due');
    assert.equal(after.status, 200);
    assert.equal(after.body.status, 'EXPIRED');
  } finally {
    await teardown(ctx);
  }
});
