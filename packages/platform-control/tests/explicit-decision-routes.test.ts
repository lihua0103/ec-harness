/** DEC1C2 显式决策路由测试：正常、未知嵌套键（即使非串也拒）、越域自报、缺来源、
 *  未授权零调用（粗/实域/异步返回契约）、model 拒绝、错绑传播、撤回（不依赖知识）、
 *  端口失败显式拒绝。全部夹具为合成标识，不含真实业务数据。 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AuthorizationError, type Principal } from '../src/policy.js';
import { PlatformError } from '../src/registry.js';
import { EXPLICIT_DECISION_INVALID } from '../src/delivery/explicit-decision-codec.js';
import {
  createExplicitDecisionRoutes,
  type ExplicitDecisionRecordBody,
  type ExplicitDecisionRoutesDeps,
} from '../src/delivery/explicit-decision-routes.js';

const operator = { kind: 'operator', actorId: 'user-1', orgId: 'org-1', region: 'region-1', role: 'operator' } as unknown as Principal;
const modelPrincipal = { kind: 'model', actorId: 'run-1' } as unknown as Principal;
const servicePrincipal = { kind: 'service', actorId: 'svc-1', orgId: 'org-1', region: 'region-1', role: 'operator' } as unknown as Principal;

const validBody = (): ExplicitDecisionRecordBody => ({
  runId: 'run-1',
  target: { artifactId: 'art-1', revision: 3 },
  knowledgeRef: { entryId: 'kn-1', revision: 2 },
  decision: 'ADOPTED',
  reasonCode: 'APPLICABLE',
  rationale: '采用理由',
  nextRoundCheck: { plannedRoundId: 'round-1', criterionId: 'crit-1' },
  idempotencyKey: 'idem-1',
});

interface RecorderState {
  calls: { authorize: number; resolveScope: number; record: number; retract: number };
  lastResource: { projectId?: string; orgId?: string } | undefined;
  lastResolveQuery: { runId?: string; evidenceId?: string } | undefined;
  lastRecord: Parameters<ExplicitDecisionRoutesDeps['record']>[0] | undefined;
  lastRetract: Parameters<ExplicitDecisionRoutesDeps['retract']>[0] | undefined;
}

const baseDeps = (): ExplicitDecisionRoutesDeps & { state: RecorderState } => {
  const state: RecorderState = {
    calls: { authorize: 0, resolveScope: 0, record: 0, retract: 0 },
    lastResource: undefined,
    lastResolveQuery: undefined,
    lastRecord: undefined,
    lastRetract: undefined,
  };
  return {
    state,
    authorize: (_principal, _action, resource) => {
      state.calls.authorize += 1;
      state.lastResource = resource;
    },
    resolveScope: (query) => {
      state.calls.resolveScope += 1;
      state.lastResolveQuery = query;
      return { orgId: 'org-1', projectId: 'proj-1' };
    },
    record: async (command) => {
      state.calls.record += 1;
      state.lastRecord = command;
      return { evidenceId: 'ed-new', state: 'ACTIVE' };
    },
    retract: async (command) => {
      state.calls.retract += 1;
      state.lastRetract = command;
      return { evidenceId: 'ed-new', state: 'RETRACTED' };
    },
  };
};

const post = (
  deps: ExplicitDecisionRoutesDeps,
  segments: readonly string[],
  body: unknown,
  principal: Principal = operator,
): ReturnType<ReturnType<typeof createExplicitDecisionRoutes>['handle']> =>
  createExplicitDecisionRoutes(deps).handle('POST', segments, new URLSearchParams(''), async () => body, principal);

const rejectsInvalid = async (promise: Promise<unknown>, forbidden?: string): Promise<void> => {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof PlatformError);
    assert.equal((error as PlatformError).code, EXPLICIT_DECISION_INVALID);
    if (forbidden !== undefined) {
      assert.ok(!String((error as PlatformError).message).includes(forbidden), '错误信息不得泄露自报内容');
    }
    return true;
  });
};

test('记录：封闭 DTO 通过粗授权与实域授权后调用端口，返回最小 ID 与状态', async () => {
  const deps = baseDeps();
  const reply = await post(deps, ['api', 'delivery', 'explicit-decisions'], validBody());
  assert.ok(reply);
  assert.equal(reply.status, 201);
  assert.deepEqual(reply.body, { evidenceId: 'ed-new', state: 'ACTIVE' });
  assert.equal(deps.state.calls.authorize, 2);
  assert.deepEqual(deps.state.lastResource, { orgId: 'org-1', projectId: 'proj-1' });
  assert.deepEqual(deps.state.lastResolveQuery, { runId: 'run-1' });
  assert.equal(deps.state.calls.record, 1);
  assert.equal(deps.state.lastRecord?.actorId, 'user-1');
  assert.deepEqual(deps.state.lastRecord?.scope, { orgId: 'org-1', projectId: 'proj-1' });
  assert.deepEqual(deps.state.lastRecord?.body, validBody());
});

test('拒 model 主体：即使 DTO 合法也在任何端口调用前拒绝', async () => {
  const deps = baseDeps();
  await assert.rejects(
    post(deps, ['api', 'delivery', 'explicit-decisions'], validBody(), modelPrincipal),
    (error: unknown) => error instanceof AuthorizationError,
  );
  assert.equal(deps.state.calls.authorize, 0);
  assert.equal(deps.state.calls.resolveScope, 0);
  assert.equal(deps.state.calls.record, 0);
});

test('未知嵌套键拒绝：knowledgeRef.contentDigest / target.sha256 / nextRoundCheck.status', async () => {
  const poisons: unknown[] = [
    { ...validBody(), knowledgeRef: { entryId: 'kn-1', revision: 2, contentDigest: 'a'.repeat(64) } },
    { ...validBody(), target: { artifactId: 'art-1', revision: 3, sha256: 'b'.repeat(64) } },
    { ...validBody(), nextRoundCheck: { plannedRoundId: 'r', criterionId: 'c', status: 'PASSED' } },
  ];
  for (const poison of poisons) {
    const deps = baseDeps();
    await rejectsInvalid(post(deps, ['api', 'delivery', 'explicit-decisions'], poison));
    assert.equal(deps.state.calls.resolveScope, 0);
    assert.equal(deps.state.calls.record, 0);
  }
});

test('越域自报拒绝：scope/actorId/observedAt/evidenceId/correctionId/usageEvents/state 出现即拒（即使非串）', async () => {
  const poisons: unknown[] = [
    { ...validBody(), scope: { orgId: 'tenant-smuggle', projectId: 'proj-smuggle' } },
    { ...validBody(), actorId: 'someone-else' },
    { ...validBody(), observedAt: new Date(0) },
    { ...validBody(), evidenceId: 'ed-smuggled' },
    { ...validBody(), correctionId: 7 },
    { ...validBody(), usageEvents: [] },
    { ...validBody(), state: 'ACTIVE' },
  ];
  for (const poison of poisons) {
    const deps = baseDeps();
    await rejectsInvalid(post(deps, ['api', 'delivery', 'explicit-decisions'], poison), 'smuggle');
    assert.equal(deps.state.calls.resolveScope, 0);
    assert.equal(deps.state.calls.record, 0);
  }
});

test('缺来源：锚点解析不到即拒，记录端口零调用且错误脱敏', async () => {
  const deps = baseDeps();
  deps.resolveScope = () => undefined;
  await rejectsInvalid(post(deps, ['api', 'delivery', 'explicit-decisions'], validBody()), 'run-1');
  assert.equal(deps.state.calls.record, 0);
});

test('未授权零调用：粗授权抛错即拒，锚点与记录端口均零调用', async () => {
  const deps = baseDeps();
  deps.authorize = () => {
    throw new AuthorizationError('PLATFORM_AUTHORIZATION_DENIED', 'denied');
  };
  await assert.rejects(
    post(deps, ['api', 'delivery', 'explicit-decisions'], validBody()),
    (error: unknown) => error instanceof AuthorizationError,
  );
  assert.equal(deps.state.calls.resolveScope, 0);
  assert.equal(deps.state.calls.record, 0);
});

test('实域授权失败：粗授权通过但真实域资源级拒绝时记录端口零调用', async () => {
  const deps = baseDeps();
  let n = 0;
  deps.authorize = () => {
    n += 1;
    if (n >= 2) throw new AuthorizationError('PLATFORM_AUTHORIZATION_DENIED', 'scope');
  };
  await assert.rejects(
    post(deps, ['api', 'delivery', 'explicit-decisions'], validBody()),
    (error: unknown) => error instanceof AuthorizationError,
  );
  assert.equal(deps.state.calls.resolveScope, 1);
  assert.equal(deps.state.calls.record, 0);
});

test('授权契约：异步（thenable）返回按拒绝处理', async () => {
  const deps = baseDeps();
  deps.authorize = (() => Promise.resolve(undefined)) as unknown as ExplicitDecisionRoutesDeps['authorize'];
  await assert.rejects(
    post(deps, ['api', 'delivery', 'explicit-decisions'], validBody()),
    (error: unknown) => error instanceof AuthorizationError,
  );
  assert.equal(deps.state.calls.record, 0);
});

test('错绑：端口业务错误原样传播，不吞不改', async () => {
  const deps = baseDeps();
  deps.record = async () => {
    deps.state.calls.record += 1;
    throw new PlatformError('EXPLICIT_DECISION_NOT_ELIGIBLE', 'binding:mismatch');
  };
  await assert.rejects(
    post(deps, ['api', 'delivery', 'explicit-decisions'], validBody()),
    (error: unknown) => error instanceof PlatformError
      && (error as PlatformError).code === 'EXPLICIT_DECISION_NOT_ELIGIBLE',
  );
  assert.equal(deps.state.calls.record, 1);
});

test('撤回：最小原件定位+幂等+原因；命令不带知识字段', async () => {
  const deps = baseDeps();
  const reply = await post(
    deps,
    ['api', 'delivery', 'explicit-decisions', 'ed-orig', 'retract'],
    { idempotencyKey: 'idem-9', rationale: '撤回原因' },
  );
  assert.ok(reply);
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.body, { evidenceId: 'ed-new', state: 'RETRACTED' });
  assert.deepEqual(deps.state.lastResolveQuery, { evidenceId: 'ed-orig' });
  assert.deepEqual(deps.state.lastResource, { orgId: 'org-1', projectId: 'proj-1' });
  assert.equal(deps.state.lastRetract?.retractsEvidenceId, 'ed-orig');
  assert.equal(deps.state.lastRetract?.actorId, 'user-1');
  assert.deepEqual(deps.state.lastRetract?.body, { idempotencyKey: 'idem-9', rationale: '撤回原因' });
  assert.equal('knowledgeRef' in (deps.state.lastRetract?.body ?? {}), false);
});

test('撤回未知键拒绝：correctionId/知识字段/retractsEvidenceId 出现即拒，撤回端口零调用', async () => {
  const poisons: unknown[] = [
    { idempotencyKey: 'k', correctionId: 'c' },
    { idempotencyKey: 'k', knowledgeRef: { entryId: 'e', revision: 1 } },
    { idempotencyKey: 'k', retractsEvidenceId: 'other' },
  ];
  for (const poison of poisons) {
    const deps = baseDeps();
    await rejectsInvalid(post(deps, ['api', 'delivery', 'explicit-decisions', 'ed-orig', 'retract'], poison));
    assert.equal(deps.state.calls.retract, 0);
    assert.equal(deps.state.calls.resolveScope, 0);
  }
});

test('端口失败：撤回端口异常显式传播，不静默、不伪造成功', async () => {
  const deps = baseDeps();
  const boom = new Error('port:down');
  deps.retract = async () => {
    deps.state.calls.retract += 1;
    throw boom;
  };
  await assert.rejects(
    post(deps, ['api', 'delivery', 'explicit-decisions', 'ed-orig', 'retract'], { idempotencyKey: 'k' }),
    (error: unknown) => error === boom,
  );
  assert.equal(deps.state.calls.retract, 1);
});

test('未匹配路径或方法返回 null（上层 404 兜底），零端口调用', async () => {
  const deps = baseDeps();
  const handle = createExplicitDecisionRoutes(deps).handle;
  assert.equal(await handle('GET', ['api', 'delivery', 'explicit-decisions'], new URLSearchParams(''), async () => ({}), operator), null);
  assert.equal(await handle('POST', ['delivery', 'other'], new URLSearchParams(''), async () => ({}), operator), null);
  assert.equal(await handle('POST', ['api', 'delivery', 'explicit-decisions', 'ed-orig'], new URLSearchParams(''), async () => ({}), operator), null);
  assert.equal(deps.state.calls.authorize + deps.state.calls.resolveScope + deps.state.calls.record + deps.state.calls.retract, 0);
});

test('记录 rationale 复用 codec 安全口径：控制符/12位数字/绝对路径拒绝，先粗鉴权、零预读零写、拒不回显', async () => {
  const poisons: Array<[unknown, string | undefined]> = [
    [{ ...validBody(), rationale: '理由\u0007内含控制符' }, undefined],
    [{ ...validBody(), rationale: '编号123456789012合规文本' }, '123456789012'],
    [{ ...validBody(), rationale: '详见 /home/users/x.txt 说明' }, undefined],
    [{ ...validBody(), rationale: '详见 C:\\tmp\\x.txt 说明' }, undefined],
  ];
  for (const [poison, forbidden] of poisons) {
    const deps = baseDeps();
    await rejectsInvalid(post(deps, ['api', 'delivery', 'explicit-decisions'], poison), forbidden);
    assert.equal(deps.state.calls.authorize, 1);
    assert.equal(deps.state.calls.resolveScope, 0);
    assert.equal(deps.state.calls.record, 0);
  }
});

test('记录 rationale 正例：合法理由（含首尾空白裁剪与11位数字边界）通过并进入端口', async () => {
  const deps = baseDeps();
  const reply = await post(
    deps,
    ['api', 'delivery', 'explicit-decisions'],
    { ...validBody(), rationale: '  采用理由（参考12345678901号） ' },
  );
  assert.equal(reply?.status, 201);
  assert.equal(deps.state.lastRecord?.body.rationale, '采用理由（参考12345678901号）');
  assert.equal(deps.state.calls.record, 1);
});

test('撤回 rationale 同口径拒绝：控制符/12位数字/绝对路径/纯空白/空串，先粗鉴权、零预读零写', async () => {
  const poisons: unknown[] = [
    { idempotencyKey: 'k', rationale: '原因\u000b含控制符' },
    { idempotencyKey: 'k', rationale: '123456789012' },
    { idempotencyKey: 'k', rationale: '见 /var/tmp/a.txt' },
    { idempotencyKey: 'k', rationale: '见 D:\\data\\a.txt' },
    { idempotencyKey: 'k', rationale: '   ' },
    { idempotencyKey: 'k', rationale: '' },
  ];
  for (const poison of poisons) {
    const deps = baseDeps();
    await rejectsInvalid(post(deps, ['api', 'delivery', 'explicit-decisions', 'ed-orig', 'retract'], poison));
    assert.equal(deps.state.calls.authorize, 1);
    assert.equal(deps.state.calls.resolveScope, 0);
    assert.equal(deps.state.calls.retract, 0);
  }
});

test('撤回 rationale 正例：缺省 rationale 合法空值边界保留；带合法理由按 codec 裁剪', async () => {
  const absent = baseDeps();
  const absentReply = await post(
    absent,
    ['api', 'delivery', 'explicit-decisions', 'ed-orig', 'retract'],
    { idempotencyKey: 'k' },
  );
  assert.equal(absentReply?.status, 200);
  assert.deepEqual(absent.state.lastRetract?.body, { idempotencyKey: 'k' });
  const trimmed = baseDeps();
  await post(trimmed, ['api', 'delivery', 'explicit-decisions', 'ed-orig', 'retract'], { idempotencyKey: 'k', rationale: ' 原因 ' });
  assert.deepEqual(trimmed.state.lastRetract?.body, { idempotencyKey: 'k', rationale: '原因' });
});

/** DEC1C3D2A1：已验 operator 只读快照透传——正例带真实 role，额外属性不泄漏、actorId 一致。 */
test('DEC1C3D2A1 正例：operator 快照五项透传 record/retract，冻结且不泄漏多余属性', async () => {
  const sealed = { ...operator, role: 'operator', token: 'secret-token', credential: 'x', extra: 'extra-secret' } as unknown as Principal;
  const expected = { kind: 'operator', actorId: 'user-1', orgId: 'org-1', region: 'region-1', role: 'operator' };
  const deps = baseDeps();
  const reply = await post(deps, ['api', 'delivery', 'explicit-decisions'], validBody(), sealed);
  assert.equal(reply?.status, 201);
  assert.deepEqual(deps.state.lastRecord?.principal, expected);
  assert.deepEqual(Object.keys(deps.state.lastRecord?.principal ?? {}).sort(), ['actorId', 'kind', 'orgId', 'region', 'role']);
  assert.equal(Object.isFrozen(deps.state.lastRecord?.principal), true);
  assert.equal(deps.state.lastRecord?.actorId, deps.state.lastRecord?.principal?.actorId);
  const recordText = JSON.stringify(deps.state.lastRecord);
  assert.equal(recordText.includes('secret-token'), false);
  assert.equal(recordText.includes('extra-secret'), false);

  const retractDeps = baseDeps();
  const retracted = await post(
    retractDeps, ['api', 'delivery', 'explicit-decisions', 'ed-orig', 'retract'], { idempotencyKey: 'k' }, sealed,
  );
  assert.equal(retracted?.status, 200);
  assert.deepEqual(retractDeps.state.lastRetract?.principal, expected);
  assert.equal(Object.isFrozen(retractDeps.state.lastRetract?.principal), true);
  assert.equal(retractDeps.state.lastRetract?.actorId, 'user-1');
  assert.equal(JSON.stringify(retractDeps.state.lastRetract).includes('secret-token'), false);
});

test('DEC1C3D2A1 负例：service/model/缺上下文主体在授权与端口前拒绝；自报身份零预读零写', async () => {
  const badPrincipals: Principal[] = [
    servicePrincipal,
    modelPrincipal,
    { kind: 'operator', actorId: 'user-1', orgId: 'org-1', region: 'region-1' } as unknown as Principal,
    { kind: 'operator', actorId: 'user-1', orgId: 'org-1', role: 'operator' } as unknown as Principal,
    { kind: 'operator', actorId: 'user-1', region: 'region-1', role: 'operator' } as unknown as Principal,
    { kind: 'operator', actorId: 'user-1', orgId: 'org-1', region: 'region-1', role: '   ' } as unknown as Principal,
    { kind: 'operator', actorId: '   ', orgId: 'org-1', region: 'region-1', role: 'operator' } as unknown as Principal,
    { kind: 'operator', actorId: 'user-1', orgId: 'org-1', region: 'region-1', role: 7 } as unknown as Principal,
  ];
  for (const bad of badPrincipals) {
    const deps = baseDeps();
    await assert.rejects(
      post(deps, ['api', 'delivery', 'explicit-decisions'], validBody(), bad),
      (error: unknown) => error instanceof AuthorizationError,
    );
    assert.equal(
      deps.state.calls.authorize + deps.state.calls.resolveScope + deps.state.calls.record + deps.state.calls.retract,
      0,
    );
    const retractDeps = baseDeps();
    await assert.rejects(
      post(retractDeps, ['api', 'delivery', 'explicit-decisions', 'ed-orig', 'retract'], { idempotencyKey: 'k' }, bad),
      (error: unknown) => error instanceof AuthorizationError,
    );
    assert.equal(
      retractDeps.state.calls.authorize + retractDeps.state.calls.resolveScope
        + retractDeps.state.calls.record + retractDeps.state.calls.retract,
      0,
    );
  }
  const poisons: unknown[] = [
    { ...validBody(), principal: 'user-2' },
    { ...validBody(), role: 'admin' },
    { ...validBody(), kind: 'service' },
  ];
  for (const poison of poisons) {
    const deps = baseDeps();
    await rejectsInvalid(post(deps, ['api', 'delivery', 'explicit-decisions'], poison));
    assert.equal(deps.state.calls.resolveScope, 0);
    assert.equal(deps.state.calls.record, 0);
  }
});

test('DEC1C3D2A1R 负例：五项身份首尾带空白（非空）两路径授权与端口前拒绝、零调用', async () => {
  const paddedPrincipals: Principal[] = [
    { kind: ' operator ', actorId: 'user-1', orgId: 'org-1', region: 'region-1', role: 'operator' } as unknown as Principal,
    { kind: 'operator', actorId: ' user-1 ', orgId: 'org-1', region: 'region-1', role: 'operator' } as unknown as Principal,
    { kind: 'operator', actorId: 'user-1', orgId: ' org-1 ', region: 'region-1', role: 'operator' } as unknown as Principal,
    { kind: 'operator', actorId: 'user-1', orgId: 'org-1', region: ' region-1 ', role: 'operator' } as unknown as Principal,
    { kind: 'operator', actorId: 'user-1', orgId: 'org-1', region: 'region-1', role: ' operator ' } as unknown as Principal,
  ];
  for (const padded of paddedPrincipals) {
    const deps = baseDeps();
    await assert.rejects(
      post(deps, ['api', 'delivery', 'explicit-decisions'], validBody(), padded),
      (error: unknown) => error instanceof AuthorizationError,
    );
    assert.equal(
      deps.state.calls.authorize + deps.state.calls.resolveScope + deps.state.calls.record + deps.state.calls.retract,
      0,
    );
    const retractDeps = baseDeps();
    await assert.rejects(
      post(retractDeps, ['api', 'delivery', 'explicit-decisions', 'ed-orig', 'retract'], { idempotencyKey: 'k' }, padded),
      (error: unknown) => error instanceof AuthorizationError,
    );
    assert.equal(
      retractDeps.state.calls.authorize + retractDeps.state.calls.resolveScope
        + retractDeps.state.calls.record + retractDeps.state.calls.retract,
      0,
    );
  }
});

test('DEC1C3D2A1 授权失败零端口：粗/实域授权拒绝时 record/retract 端口均零调用，原序不变', async () => {
  let coarseCalls = 0;
  const coarse = baseDeps();
  coarse.authorize = () => {
    coarseCalls += 1;
    throw new AuthorizationError('PLATFORM_AUTHORIZATION_DENIED', 'coarse');
  };
  await assert.rejects(
    post(coarse, ['api', 'delivery', 'explicit-decisions'], validBody()),
    (error: unknown) => error instanceof AuthorizationError,
  );
  let n = 0;
  const fine = baseDeps();
  fine.authorize = () => {
    n += 1;
    if (n >= 2) throw new AuthorizationError('PLATFORM_AUTHORIZATION_DENIED', 'scope');
  };
  await assert.rejects(
    post(fine, ['api', 'delivery', 'explicit-decisions'], validBody()),
    (error: unknown) => error instanceof AuthorizationError,
  );
  assert.equal(coarseCalls, 1);
  assert.equal(coarse.state.calls.resolveScope, 0);
  assert.equal(fine.state.calls.resolveScope, 1);
  assert.equal(coarse.state.calls.record + coarse.state.calls.retract, 0);
  assert.equal(fine.state.calls.record + fine.state.calls.retract, 0);
});
