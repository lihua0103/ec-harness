/** W5D 真实执行路由：真实 handle + matcher 正反例（鉴权、作用域反查、冲突、关态/无运行时、只读取证摘要）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import { AuthorizationError, type Principal, type PlatformAction, type ResourceScope } from '../src/policy.js';
import {
  clearRoleEvaluationGateRuntime,
  registerRoleEvaluationGateRuntime,
  type RoleEvaluationExecutionPorts,
} from '../src/training/role-evaluation-gate.js';
import type { RoleEvaluationSetRecord } from '../src/training/role-evaluation-store.js';
import type { RoleEvaluationPreregistrations } from '../src/training/role-evaluation-preregistration.js';
import {
  handleRoleEvaluationExecutionRequest,
  matchRoleEvaluationExecutionRoute,
} from '../src/training/role-evaluation-execution-routes.js';
import {
  handleRoleEvaluationRequest,
  matchRoleEvaluationRoute,
  type RoleEvaluationRouteDeps,
} from '../src/training/role-evaluation-routes.js';

const SWITCH_ENV = 'EVAL_PREREG_V1';
const principal = { actorId: 'actor-1', orgId: 'tenant-a', roles: [] } as unknown as Principal;
const setRecord = {
  setId: 'set-1', roleId: 'role-1', scenarioId: 'scenario-1',
} as unknown as RoleEvaluationSetRecord;
const preregRecord = {
  preregistrationId: 'pre-1',
  digest: 'digest-1',
  tenantId: 'tenant-a',
  projectId: 'proj-1',
  setId: 'set-1',
  roleId: 'role-1',
  scenarioId: 'scenario-1',
  content: {},
  registeredAt: '2026-12-23T00:00:00.000Z',
  createdBy: 'actor-1',
};

const preregistrationsOf = (record: unknown): RoleEvaluationPreregistrations => ({
  register: () => { throw new Error('unused'); },
  get: (preregistrationId: string) => (preregistrationId === 'pre-1' ? record : undefined),
}) as unknown as RoleEvaluationPreregistrations;

const attemptFacts = [
  {
    sourceFamilyId: 'fam-1', caseId: 'case-1', inputDigest: 'dig-1', template: 'tpl', scenario: 'scen',
    armId: 'arm-t', clusterId: 'cl-1', attempt: 1, outcome: 'COMPLETE', passed: true, runId: 'run-1',
  },
  {
    sourceFamilyId: 'fam-1', caseId: 'case-1', inputDigest: 'dig-1', template: 'tpl', scenario: 'scen',
    armId: 'arm-c', clusterId: 'cl-1', attempt: 1, outcome: 'COMPLETE', passed: false, runId: 'run-2',
  },
];
const receiptFacts = [
  { receiptId: 'rc-2', sampleId: 'case-1', armId: 'arm-t', runId: 'run-1' },
  { receiptId: 'rc-1', sampleId: 'case-1', armId: 'arm-c', runId: 'run-2' },
];
interface CommandReceiptFact {
  readonly receiptId: string;
  readonly sampleId: string;
  readonly armId: string;
  readonly runId: string;
  readonly attempt: number;
  readonly score: number;
}
type CommandReceiptPort = (query: {
  readonly preregistrationId: string;
  readonly tenantId: string;
  readonly projectId: string;
  readonly evaluationSetId: string;
  readonly receiptId: string;
  readonly runId: string;
}) => CommandReceiptFact | undefined;
let contaminationReads = 0;
const ports = {
  actualAttempts: () => attemptFacts,
  actualSafetyGate: () => undefined,
  actualContaminationClusters: () => {
    contaminationReads += 1;
    throw new Error('不得读取污染详情');
  },
  actualScoringReceipts: () => receiptFacts,
  actualArmSnapshots: () => [{ armId: 'arm-t', kind: 'k', snapshotDigest: 'snap-t' }],
  actualCommandScoringReceipt: (() => undefined) as CommandReceiptPort,
} as unknown as RoleEvaluationExecutionPorts;

const registerRuntime = (
  overrides?: Partial<RoleEvaluationExecutionPorts> & { actualCommandScoringReceipt?: CommandReceiptPort },
  result: unknown = { internal: 'secret' },
) => {
  const calls: Array<{ scope: unknown; actorId: string; command: unknown }> = [];
  registerRoleEvaluationGateRuntime({
    gate: { run: () => { throw new Error('gate 不应被执行路由调用'); } },
    preregistrationGet: () => undefined,
    preregistrations: preregistrationsOf(preregRecord),
    execution: {
      ports: { ...ports, ...overrides },
      execute: (scope, actorId, command) => {
        calls.push({ scope, actorId, command });
        return result;
      },
    },
  });
  return calls;
};

interface AuthCall { readonly action: PlatformAction; readonly resource?: ResourceScope }

const passthroughTransaction = <T>(_principal: Principal, action: () => T): T => action();

const depsOf = (options?: {
  set?: RoleEvaluationSetRecord;
  denyResource?: boolean;
  omitTransaction?: boolean;
  transaction?: <T>(principal: Principal, action: () => T) => T;
}) => {
  const authCalls: AuthCall[] = [];
  const deps = {
    service: undefined,
    get: (setId: string) => (setId === 'set-1' ? (options?.set ?? setRecord) : undefined),
    list: () => [],
    runListFor: () => [],
    authorize: (principalArg: Principal, action: PlatformAction, resource?: ResourceScope) => {
      assert.equal(principalArg, principal);
      authCalls.push({ action, ...(resource === undefined ? {} : { resource }) });
      if (options?.denyResource === true && resource !== undefined) {
        throw new AuthorizationError('denied');
      }
    },
    ...(options?.omitTransaction === true
      ? {}
      : { transaction: options?.transaction ?? passthroughTransaction }),
    preregistrations: preregistrationsOf(preregRecord),
  } as unknown as RoleEvaluationRouteDeps;
  return { deps, authCalls };
};

const requestOf = (
  method: string,
  segments: readonly string[],
  options?: { body?: unknown; query?: Record<string, string> },
) => ({
  method,
  segments,
  query: new URLSearchParams(options?.query ?? {}),
  readJsonBody: async () => options?.body,
  principal,
});

const expectCode = async (promise: Promise<unknown>, code: string): Promise<void> => {
  await assert.rejects(promise, (error: unknown) => error instanceof PlatformError && error.code === code);
};

const switchOn = (): void => { process.env[SWITCH_ENV] = '1'; };
const switchOff = (): void => { delete process.env[SWITCH_ENV]; };

test.afterEach(() => {
  clearRoleEvaluationGateRuntime();
  switchOn();
});

test('W5D matcher：新真实执行路径正例/反例，不覆盖旧 role-evaluation 路径', () => {
  assert.deepEqual(
    matchRoleEvaluationExecutionRoute('POST', ['api', 'role-evaluation', 'executions', 'pre-1', 'commands']),
    { op: 'execution.command', preregistrationId: 'pre-1' },
  );
  assert.deepEqual(
    matchRoleEvaluationExecutionRoute('GET', ['role-evaluation', 'executions', 'pre-1', 'evidence']),
    { op: 'execution.evidence', preregistrationId: 'pre-1' },
  );
  assert.equal(matchRoleEvaluationExecutionRoute('GET', ['api', 'role-evaluation', 'executions', 'pre-1', 'commands']), null);
  assert.equal(matchRoleEvaluationExecutionRoute('POST', ['api', 'role-evaluation', 'executions', 'pre-1', 'evidence']), null);
  assert.equal(matchRoleEvaluationExecutionRoute('POST', ['api', 'role-evaluation', 'executions', '', 'commands']), null);
  assert.equal(matchRoleEvaluationExecutionRoute('POST', ['api', 'role-evaluation', 'sets']), null);
  // 旧路径不被新路由覆盖
  assert.equal(matchRoleEvaluationRoute('POST', ['api', 'role-evaluation', 'executions', 'pre-1', 'commands']), null);
  assert.equal(matchRoleEvaluationRoute('GET', ['api', 'role-evaluation', 'sets', 'set-1'])?.op, 'set.get');
});

test('W5D POST 非评分命令：真实 handle 复用既有授权与鉴权主体，body.command 原样交领域且不回传内部返回值', async () => {
  switchOn();
  const calls = registerRuntime();
  const { deps, authCalls } = depsOf();
  const command = { kind: 'FREEZE', nested: { opaque: [1, 2] } };
  const result = await handleRoleEvaluationRequest(
    deps,
    requestOf('POST', ['api', 'role-evaluation', 'executions', 'pre-1', 'commands'], {
      body: { command, evaluationSetId: 'set-1' },
    }),
  );
  assert.deepEqual(result, { status: 200, body: { ok: true } });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], {
    scope: { tenantId: 'tenant-a', projectId: 'proj-1', preregistrationId: 'pre-1', evaluationSetId: 'set-1' },
    actorId: 'actor-1',
    command,
  });
  assert.equal(calls[0]!.command, command, 'command 原样透传（同一引用）');
  assert.deepEqual(authCalls, [
    { action: 'evaluation.manage' },
    { action: 'evaluation.manage', resource: { projectId: 'proj-1', orgId: 'tenant-a' } },
  ]);
  assert.equal(JSON.stringify(result).includes('secret'), false, '不回传领域内部返回值');
});

test('W5D POST 命令拒：空主体、未知登记、申报冲突、未知字段、越域授权、缺集、关态与无运行时', async () => {
  switchOn();
  const calls = registerRuntime();
  const segs = ['api', 'role-evaluation', 'executions', 'pre-1', 'commands'];
  const { deps } = depsOf();

  await expectCode(
    handleRoleEvaluationExecutionRequest(deps, {
      ...requestOf('POST', segs, { body: { command: {} } }),
      principal: { actorId: '', orgId: 'tenant-a' } as unknown as Principal,
    }),
    'ROLE_EVALUATION_SCOPE_ACCESS_DENIED',
  );
  await expectCode(
    handleRoleEvaluationExecutionRequest(deps, {
      ...requestOf('POST', segs, { body: { command: {} } }),
      principal: { actorId: 'actor-1', orgId: '' } as unknown as Principal,
    }),
    'ROLE_EVALUATION_SCOPE_ACCESS_DENIED',
  );
  await expectCode(
    handleRoleEvaluationExecutionRequest(deps, requestOf('POST', segs, { body: {} })),
    'ROLE_EVALUATION_INPUT_INVALID',
  );
  // 报错来自 authorize 之外的字段校验：先伪造 authorize 不抛，确保命中字段白名单
  const laxDeps = { ...deps, authorize: () => undefined } as RoleEvaluationRouteDeps;
  await expectCode(
    handleRoleEvaluationExecutionRequest(laxDeps, requestOf('POST', segs, {
      body: { command: {}, actorId: 'forged' },
    })),
    'ROLE_EVALUATION_INPUT_INVALID',
  );
  await expectCode(
    handleRoleEvaluationExecutionRequest(laxDeps, requestOf('POST', segs, {
      body: { command: {}, tenantId: 'tenant-b' },
    })),
    'PREREGISTRATION_MISMATCH',
  );
  await expectCode(
    handleRoleEvaluationExecutionRequest(laxDeps, requestOf('POST', segs, {
      body: { command: {}, evaluationSetId: 'set-other' },
    })),
    'PREREGISTRATION_MISMATCH',
  );
  await expectCode(
    handleRoleEvaluationExecutionRequest(laxDeps, requestOf('POST',
      ['api', 'role-evaluation', 'executions', 'pre-unknown', 'commands'], { body: { command: {} } })),
    'ROLE_EVALUATION_PREREG_NOT_FOUND',
  );
  // 越域授权与缺集统一不可见
  const denied = depsOf({ denyResource: true });
  await expectCode(
    handleRoleEvaluationExecutionRequest(denied.deps, requestOf('POST', segs, { body: { command: {} } })),
    'ROLE_EVALUATION_PREREG_NOT_FOUND',
  );
  const missingSet = depsOf({ set: undefined });
  await expectCode(
    handleRoleEvaluationExecutionRequest(
      { ...missingSet.deps, get: () => undefined } as RoleEvaluationRouteDeps,
      requestOf('POST', segs, { body: { command: {} } }),
    ),
    'ROLE_EVALUATION_PREREG_NOT_FOUND',
  );
  assert.equal(calls.length, 0, '所有拒绝路径不得调用领域执行');

  // 开关关态拒
  switchOff();
  await expectCode(
    handleRoleEvaluationExecutionRequest(laxDeps, requestOf('POST', segs, { body: { command: {} } })),
    'ROLE_EVALUATION_EXECUTION_UNAVAILABLE',
  );
  switchOn();
  // 无运行时拒
  clearRoleEvaluationGateRuntime();
  await expectCode(
    handleRoleEvaluationExecutionRequest(laxDeps, requestOf('POST', segs, { body: { command: {} } })),
    'ROLE_EVALUATION_EXECUTION_UNAVAILABLE',
  );
  assert.equal(calls.length, 0);
});

test('W5D GET 取证摘要：授权后按登记作用域取证，只回坐标与最小评分回执，不读污染详情', async () => {
  switchOn();
  contaminationReads = 0;
  registerRuntime();
  const { deps, authCalls } = depsOf();
  const result = await handleRoleEvaluationRequest(
    deps,
    requestOf('GET', ['api', 'role-evaluation', 'executions', 'pre-1', 'evidence'], {
      query: { evaluationSetId: 'set-1' },
    }),
  );
  assert.equal(contaminationReads, 0, '不得读取污染簇/安全闸详情');
  assert.ok(result !== null);
  assert.equal(result!.status, 200);
  const body = result!.body as Record<string, any>;
  assert.deepEqual(body.scope, {
    tenantId: 'tenant-a', projectId: 'proj-1', preregistrationId: 'pre-1', evaluationSetId: 'set-1',
  });
  assert.deepEqual(body.coordinates, {
    arms: ['arm-c', 'arm-t'],
    runIds: ['run-1', 'run-2'],
    sampleIds: ['case-1'],
  });
  assert.deepEqual(body.scoringReceipts, [
    { receiptId: 'rc-1', sampleId: 'case-1', armId: 'arm-c', runId: 'run-2' },
    { receiptId: 'rc-2', sampleId: 'case-1', armId: 'arm-t', runId: 'run-1' },
  ]);
  assert.deepEqual(body.armSnapshots, [{ armId: 'arm-t', kind: 'k', snapshotDigest: 'snap-t' }]);
  assert.equal(body.attempts.length, 2);
  assert.deepEqual(authCalls, [
    { action: 'evaluation.read' },
    { action: 'evaluation.read', resource: { projectId: 'proj-1', orgId: 'tenant-a' } },
  ]);
});

test('W5D GET 取证摘要拒：申报冲突、未知登记、缺证、关态与无运行时', async () => {
  switchOn();
  registerRuntime();
  const segs = ['api', 'role-evaluation', 'executions', 'pre-1', 'evidence'];
  const laxDeps = { ...depsOf().deps, authorize: () => undefined } as RoleEvaluationRouteDeps;

  await expectCode(
    handleRoleEvaluationExecutionRequest(laxDeps, requestOf('GET', segs, { query: { evaluationSetId: '' } })),
    'PREREGISTRATION_MISMATCH',
  );
  await expectCode(
    handleRoleEvaluationExecutionRequest(laxDeps, requestOf('GET', segs, { query: { projectId: 'proj-x' } })),
    'PREREGISTRATION_MISMATCH',
  );
  await expectCode(
    handleRoleEvaluationExecutionRequest(laxDeps, requestOf('GET',
      ['api', 'role-evaluation', 'executions', 'pre-x', 'evidence'])),
    'ROLE_EVALUATION_PREREG_NOT_FOUND',
  );
  // 缺证（臂快照读口 undefined）显式拒绝
  registerRuntime({ actualArmSnapshots: () => undefined });
  await expectCode(
    handleRoleEvaluationExecutionRequest(laxDeps, requestOf('GET', segs)),
    'ROLE_EVALUATION_EXECUTION_UNAVAILABLE',
  );
  switchOff();
  await expectCode(
    handleRoleEvaluationExecutionRequest(laxDeps, requestOf('GET', segs)),
    'ROLE_EVALUATION_EXECUTION_UNAVAILABLE',
  );
  switchOn();
  clearRoleEvaluationGateRuntime();
  await expectCode(
    handleRoleEvaluationExecutionRequest(laxDeps, requestOf('GET', segs)),
    'ROLE_EVALUATION_EXECUTION_UNAVAILABLE',
  );
});

test('W5D CR02 取证最小评分回执：授权后只回最小字段（含可选 score），丢弃额外与盲集污染字段', async () => {
  switchOn();
  contaminationReads = 0;
  const leakedReceipt = {
    receiptId: 'rc-9', sampleId: 'case-1', armId: 'arm-t', runId: 'run-1', score: 0.75,
    clusterId: 'cl-secret', blindSet: 'blind-secret',
  };
  registerRuntime({ actualScoringReceipts: () => [leakedReceipt] });
  const { deps, authCalls } = depsOf();
  const result = await handleRoleEvaluationRequest(
    deps,
    requestOf('GET', ['api', 'role-evaluation', 'executions', 'pre-1', 'evidence'], {
      query: { evaluationSetId: 'set-1' },
    }),
  );
  assert.equal(contaminationReads, 0, '不得读取污染簇/安全闸详情');
  assert.equal(result?.status, 200);
  assert.deepEqual(authCalls, [
    { action: 'evaluation.read' },
    { action: 'evaluation.read', resource: { projectId: 'proj-1', orgId: 'tenant-a' } },
  ]);
  assert.deepEqual((result!.body as Record<string, unknown>).scoringReceipts, [
    { receiptId: 'rc-9', sampleId: 'case-1', armId: 'arm-t', runId: 'run-1', score: 0.75 },
  ]);
  const serialized = JSON.stringify(result!.body);
  assert.equal(serialized.includes('blind-secret'), false, '不得回传盲集字段');
  assert.equal(serialized.includes('cl-secret'), false, '不得回传额外簇字段');
});

test('W5D CR03 先授权再比较申报：资源域未授权时错域申报统一按不可见，不泄露冲突差异', async () => {
  switchOn();
  registerRuntime();
  const denied = depsOf({ denyResource: true });
  const postSegs = ['api', 'role-evaluation', 'executions', 'pre-1', 'commands'];
  const getSegs = ['api', 'role-evaluation', 'executions', 'pre-1', 'evidence'];
  await expectCode(
    handleRoleEvaluationExecutionRequest(
      denied.deps,
      requestOf('POST', postSegs, { body: { command: {}, tenantId: 'tenant-b' } }),
    ),
    'ROLE_EVALUATION_PREREG_NOT_FOUND',
  );
  await expectCode(
    handleRoleEvaluationExecutionRequest(
      denied.deps,
      requestOf('GET', getSegs, { query: { evaluationSetId: 'set-other' } }),
    ),
    'ROLE_EVALUATION_PREREG_NOT_FOUND',
  );
  assert.equal(denied.authCalls.length, 4, '两条请求都先到资源域授权才被拒绝');
  assert.deepEqual(denied.authCalls[1], {
    action: 'evaluation.manage',
    resource: { projectId: 'proj-1', orgId: 'tenant-a' },
  });
  assert.deepEqual(denied.authCalls[3], {
    action: 'evaluation.read',
    resource: { projectId: 'proj-1', orgId: 'tenant-a' },
  });
});

test('W5D CR01 执行路由进入已认证租户事务：GET/POST 入事务并透传结果，未知路径与事务失败不入领域', async () => {
  switchOn();
  const calls = registerRuntime();
  const txCalls: Array<{ principal: Principal; result: unknown }> = [];
  const transaction = <T>(txPrincipal: Principal, action: () => T): T => {
    const result = action();
    txCalls.push({ principal: txPrincipal, result });
    return result;
  };
  const { deps } = depsOf();
  const txDeps = { ...deps, transaction } as RoleEvaluationRouteDeps;
  const postResult = await handleRoleEvaluationRequest(
    txDeps,
    requestOf('POST', ['api', 'role-evaluation', 'executions', 'pre-1', 'commands'], {
      body: { command: { kind: 'FREEZE' } },
    }),
  );
  assert.deepEqual(postResult, { status: 200, body: { ok: true } });
  const getResult = await handleRoleEvaluationRequest(
    txDeps,
    requestOf('GET', ['api', 'role-evaluation', 'executions', 'pre-1', 'evidence'], {
      query: { evaluationSetId: 'set-1' },
    }),
  );
  assert.equal(getResult?.status, 200);
  assert.equal(calls.length, 1, 'POST 命令在事务内执行一次');
  assert.equal(txCalls.length, 2, 'POST 与 GET 各进入一次已认证租户事务');
  assert.equal(txCalls[0]!.principal, principal);
  assert.equal(txCalls[1]!.principal, principal);
  assert.equal(txCalls[1]!.result, getResult);
  // 未知路径不入事务
  assert.equal(await handleRoleEvaluationRequest(txDeps, requestOf('GET', ['api', 'health'])), null);
  assert.equal(
    await handleRoleEvaluationRequest(
      txDeps,
      requestOf('GET', ['api', 'role-evaluation', 'executions', 'pre-1', 'unknown']),
    ),
    null,
  );
  assert.equal(txCalls.length, 2, '未知路径不得进入事务');
  // 反例：事务拒绝时不调用领域执行，错误原样透传
  const deniedCalls = registerRuntime();
  const deniedDeps = {
    ...deps,
    transaction: () => { throw new PlatformError('ROLE_EVALUATION_SCOPE_ACCESS_DENIED', '租户事务失败'); },
  } as RoleEvaluationRouteDeps;
  await expectCode(
    handleRoleEvaluationExecutionRequest(
      deniedDeps,
      requestOf('POST', ['api', 'role-evaluation', 'executions', 'pre-1', 'commands'], { body: { command: {} } }),
    ),
    'ROLE_EVALUATION_SCOPE_ACCESS_DENIED',
  );
  assert.equal(deniedCalls.length, 0, '事务失败不得执行领域命令');
});

test('W5D3 CR 评分命令只回本次最小 scoringReceipts：经独立命令回执读口同域精确绑定，不泄其他分数与内部值', async () => {
  switchOn();
  contaminationReads = 0;
  let statsReads = 0;
  const seenQueries: Array<Record<string, unknown>> = [];
  const receiptsWithScores = [
    { receiptId: 'rc-1', sampleId: 'case-1', armId: 'arm-c', runId: 'run-2', score: 0.1, clusterId: 'cl-secret' },
    { receiptId: 'rc-2', sampleId: 'case-1', armId: 'arm-t', runId: 'run-1', score: 0.9 },
  ];
  const calls = registerRuntime(
    {
      actualScoringReceipts: () => {
        statsReads += 1;
        return receiptsWithScores;
      },
      actualCommandScoringReceipt: (query) => {
        seenQueries.push({ ...query });
        return query.receiptId === 'rc-2' && query.runId === 'run-1'
          ? { receiptId: 'rc-2', sampleId: 'case-1', armId: 'arm-t', runId: 'run-1', attempt: 1, score: 0.9 }
          : undefined;
      },
    },
    { kind: 'SCORE', key: 'run-1', runId: 'run-1', receiptId: 'rc-2', internal: 'secret' },
  );
  const { deps } = depsOf();
  const result = await handleRoleEvaluationRequest(
    deps,
    requestOf('POST', ['api', 'role-evaluation', 'executions', 'pre-1', 'commands'], {
      body: { command: { kind: 'score' } },
    }),
  );
  assert.equal(contaminationReads, 0, '不得读取污染簇/安全闸详情');
  assert.equal(statsReads, 0, '不得以统计读口 actualScoringReceipts 代替命令回执读口');
  assert.deepEqual(seenQueries, [{
    preregistrationId: 'pre-1', tenantId: 'tenant-a', projectId: 'proj-1', evaluationSetId: 'set-1',
    receiptId: 'rc-2', runId: 'run-1',
  }]);
  assert.equal(calls.length, 1);
  assert.deepEqual(result, {
    status: 200,
    body: {
      ok: true,
      scoringReceipts: [
        { receiptId: 'rc-2', sampleId: 'case-1', armId: 'arm-t', runId: 'run-1', score: 0.9 },
      ],
    },
  });
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes('rc-1'), false, '不得泄露其他回执与分数');
  assert.equal(serialized.includes('0.1'), false);
  assert.equal(serialized.includes('secret'), false, '不得回传领域内部返回值');
  assert.equal(serialized.includes('cl-secret'), false);
});

test('W5D3 CR 评分回执独立绑定反例：统计口有证也不得代替，串用 Run 或身份缺失/冲突同事务抛错回滚', async () => {
  switchOn();
  contaminationReads = 0;
  const scoreResult = { kind: 'SCORE', key: 'run-1', runId: 'run-1', receiptId: 'rc-2', internal: 'secret' };
  const segs = ['api', 'role-evaluation', 'executions', 'pre-1', 'commands'];
  const body = { command: { kind: 'score' } };
  const { deps } = depsOf();
  // 反例 1：仅统计读口 actualScoringReceipts 有 rc-2，命令回执读口无证 -> 显式拒绝，不回退统计口
  const statsOnly = registerRuntime({ actualScoringReceipts: () => receiptFacts }, scoreResult);
  await expectCode(
    handleRoleEvaluationExecutionRequest(deps, requestOf('POST', segs, { body })),
    'ROLE_EVALUATION_EXECUTION_UNAVAILABLE',
  );
  assert.equal(statsOnly.length, 1, '领域命令已执行但回执缺证须抛错交由事务回滚');
  // 反例 2：命令回执读口返回 Run 串用（run-2）-> 拒绝
  registerRuntime({
    actualCommandScoringReceipt: (query) => ({
      receiptId: query.receiptId, sampleId: 'case-1', armId: 'arm-t', runId: 'run-2', attempt: 1, score: 0.9,
    }),
  }, scoreResult);
  await expectCode(
    handleRoleEvaluationExecutionRequest(deps, requestOf('POST', segs, { body })),
    'ROLE_EVALUATION_EXECUTION_UNAVAILABLE',
  );
  // 反例 3：回执缺合法 attempt 身份（0）-> 拒绝
  registerRuntime({
    actualCommandScoringReceipt: (query) => ({
      receiptId: query.receiptId, sampleId: 'case-1', armId: 'arm-t', runId: 'run-1', attempt: 0, score: 0.9,
    }),
  }, scoreResult);
  await expectCode(
    handleRoleEvaluationExecutionRequest(deps, requestOf('POST', segs, { body })),
    'ROLE_EVALUATION_EXECUTION_UNAVAILABLE',
  );
  // 反例 4：回执 sample 身份缺失 -> 拒绝
  registerRuntime({
    actualCommandScoringReceipt: (query) => ({
      receiptId: query.receiptId, sampleId: '', armId: 'arm-t', runId: 'run-1', attempt: 1, score: 0.9,
    }),
  }, scoreResult);
  await expectCode(
    handleRoleEvaluationExecutionRequest(deps, requestOf('POST', segs, { body })),
    'ROLE_EVALUATION_EXECUTION_UNAVAILABLE',
  );
  // 反例 5：回执读口返回 receiptId 与命令结果不符 -> 拒绝
  registerRuntime({
    actualCommandScoringReceipt: () => ({
      receiptId: 'rc-other', sampleId: 'case-1', armId: 'arm-t', runId: 'run-1', attempt: 1, score: 0.9,
    }),
  }, scoreResult);
  await expectCode(
    handleRoleEvaluationExecutionRequest(deps, requestOf('POST', segs, { body })),
    'ROLE_EVALUATION_EXECUTION_UNAVAILABLE',
  );
});

test('W5D3 CR1 评分回执缺失须抛错并交由事务回滚：不返回成功、不泄露', async () => {
  switchOn();
  contaminationReads = 0;
  registerRuntime({ actualScoringReceipts: () => receiptFacts }, {
    kind: 'SCORE', key: 'run-1', runId: 'run-1', receiptId: 'rc-missing',
  });
  let rolledBack = false;
  const transaction = <T>(_principal: Principal, action: () => T): T => {
    try {
      return action();
    } catch (error) {
      rolledBack = true;
      throw error;
    }
  };
  const { deps } = depsOf({ transaction });
  await expectCode(
    handleRoleEvaluationExecutionRequest(
      deps,
      requestOf('POST', ['api', 'role-evaluation', 'executions', 'pre-1', 'commands'], {
        body: { command: { kind: 'score' } },
      }),
    ),
    'ROLE_EVALUATION_EXECUTION_UNAVAILABLE',
  );
  assert.equal(rolledBack, true, '受信回执缺失须抛错以回滚事务');
  assert.equal(contaminationReads, 0);
});

test('W5D3 CR3 缺已认证租户事务明确拒绝：不鉴权、不读体、不读写库；事务失配错误透传', async () => {
  switchOn();
  const calls = registerRuntime();
  let authCalls = 0;
  let bodyReads = 0;
  let setReads = 0;
  let preregReads = 0;
  const base = depsOf({ omitTransaction: true }).deps;
  const guardedDeps = {
    ...base,
    authorize: () => { authCalls += 1; },
    get: (setId: string) => {
      setReads += 1;
      return setId === 'set-1' ? setRecord : undefined;
    },
    preregistrations: {
      register: () => { throw new Error('unused'); },
      get: () => { preregReads += 1; return preregRecord; },
    },
  } as unknown as RoleEvaluationRouteDeps;
  const postRequest = {
    ...requestOf('POST', ['api', 'role-evaluation', 'executions', 'pre-1', 'commands'], { body: { command: {} } }),
    readJsonBody: async () => { bodyReads += 1; return { command: {} }; },
  };
  await expectCode(
    handleRoleEvaluationExecutionRequest(guardedDeps, postRequest),
    'ROLE_EVALUATION_SCOPE_ACCESS_DENIED',
  );
  await expectCode(
    handleRoleEvaluationExecutionRequest(
      guardedDeps,
      requestOf('GET', ['api', 'role-evaluation', 'executions', 'pre-1', 'evidence'], { query: { evaluationSetId: 'set-1' } }),
    ),
    'ROLE_EVALUATION_SCOPE_ACCESS_DENIED',
  );
  assert.deepEqual(
    { authCalls, bodyReads, setReads, preregReads, executeCalls: calls.length },
    { authCalls: 0, bodyReads: 0, setReads: 0, preregReads: 0, executeCalls: 0 },
    '缺事务时不得鉴权、读体、读写库或执行领域命令',
  );
  // 事务失配/拒绝时错误原样透传且领域不执行
  const mismatchCalls = registerRuntime();
  const mismatchDeps = depsOf({
    transaction: () => { throw new PlatformError('ROLE_EVALUATION_SCOPE_ACCESS_DENIED', '租户事务失配'); },
  }).deps;
  await expectCode(
    handleRoleEvaluationExecutionRequest(
      mismatchDeps,
      requestOf('POST', ['api', 'role-evaluation', 'executions', 'pre-1', 'commands'], { body: { command: {} } }),
    ),
    'ROLE_EVALUATION_SCOPE_ACCESS_DENIED',
  );
  assert.equal(mismatchCalls.length, 0, '事务失配不得执行领域命令');
});

test('W5D 非匹配请求返回 null，不影响旧路由分发', async () => {
  switchOn();
  const { deps } = depsOf();
  assert.equal(await handleRoleEvaluationExecutionRequest(deps, requestOf('GET', ['api', 'health'])), null);
  assert.equal(
    await handleRoleEvaluationExecutionRequest(deps, requestOf('GET', ['api', 'role-evaluation', 'sets'])),
    null,
  );
});
