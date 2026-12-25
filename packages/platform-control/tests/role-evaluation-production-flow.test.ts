/** W5E 生产组合根无库综合联测：只模拟 PgConnection 底层，真实 PgPlatformStore.runInsert/runGet、
 *  run-artifacts.runUpdate（写 run_events）、platform-runtime transition、真实 cluster-bootstrap 与
 *  LocalOperatorPolicy.authorize；经真实生产装配、运行时注册与鉴权公开入口完成 20 样本先写后读、
 *  evaluate、runInsert、latestVerdict 与 recheck；并验证缺安全/污染失败/错域/篡改公开拒。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import { clearRoleEvaluationGateRuntime } from '../src/training/role-evaluation-gate.js';
import {
  ARMS,
  DEFAULT_CASES,
  DEFAULT_LAYERS,
  ROLE_ID,
  SCENARIO_ID,
  MemoryProductionDb,
  createWorld,
  gateInputFrom,
  hasCode,
  type EvidenceBody,
  type ProductionWorld,
} from './role-evaluation-production-fixture.js';

const SWITCH = 'EVAL_PREREG_V1';

/** 对照组（control）首试失败样本：覆盖 cluster-x/cluster-y 与已注册两层 sheet:alpha/sheet:beta，
 *  令真实簇配对 bootstrap 与分层单报均有正向差。 */
const CONTROL_FAIL_CASES: readonly string[] = ['cx02', 'cx03', 'cx04', 'cy01', 'cy02', 'cy03', 'cx07', 'cy08'];

async function withSwitchOn<T>(run: () => Promise<T>): Promise<T> {
  const previous = process.env[SWITCH];
  process.env[SWITCH] = '1';
  try {
    return await run();
  } finally {
    if (previous === undefined) delete process.env[SWITCH];
    else process.env[SWITCH] = previous;
  }
}

test.afterEach(() => {
  clearRoleEvaluationGateRuntime();
});

const OK = { status: 200, body: { ok: true } } as const;

async function runAttempt(
  world: ProductionWorld,
  caseId: string,
  armId: string,
  attempt: number,
  passed: boolean,
): Promise<string> {
  const runId = world.stageRun(caseId, armId, attempt);
  assert.deepEqual(
    await world.command('actor-exec', { kind: 'bind', sampleId: caseId, armId, attempt, runId }),
    OK,
  );
  world.transitionRun(runId, passed ? 'SUCCEEDED' : 'FAILED');
  assert.deepEqual(await world.command('actor-collector', { kind: 'collect', runId }), OK);
  const scoreCommand = {
    kind: 'score', runId, score: passed ? 1 : 0, passed,
    clinicalDegradation: false, clinicalCriticalError: false,
  };
  if (attempt === 1) {
    const scored = await world.command('actor-scorer', scoreCommand);
    assert.equal(scored?.status, 200);
    const scoredBody = scored?.body as {
      ok: boolean;
      scoringReceipts: Array<{ receiptId: string; sampleId: string; armId: string; runId: string; score: number }>;
    };
    assert.equal(scoredBody.ok, true);
    assert.equal(scoredBody.scoringReceipts.length, 1);
    assert.equal(scoredBody.scoringReceipts[0]!.runId, runId);
    assert.equal(scoredBody.scoringReceipts[0]!.sampleId, caseId);
    assert.equal(scoredBody.scoringReceipts[0]!.armId, armId);
    assert.equal(scoredBody.scoringReceipts[0]!.score, passed ? 1 : 0);
  } else {
    // 重试评分经真实 HTTP 公开路由落账：命令回执读口按同域精确绑定 receiptId+sample/arm/run/attempt
    // 反查本次副表回执（统计读口 actualScoringReceipts 仍只投首试），只回本次最小回执，不走直调后门。
    const scored = await world.command('actor-scorer', scoreCommand);
    assert.equal(scored?.status, 200);
    const scoredBody = scored?.body as {
      ok: boolean;
      scoringReceipts: Array<{ receiptId: string; sampleId: string; armId: string; runId: string; score: number }>;
    };
    assert.equal(scoredBody.ok, true);
    assert.equal(scoredBody.scoringReceipts.length, 1);
    assert.equal(scoredBody.scoringReceipts[0]!.runId, runId);
    assert.equal(scoredBody.scoringReceipts[0]!.sampleId, caseId);
    assert.equal(scoredBody.scoringReceipts[0]!.armId, armId);
    assert.equal(scoredBody.scoringReceipts[0]!.score, passed ? 1 : 0);
    assert.equal(typeof scoredBody.scoringReceipts[0]!.receiptId, 'string');
  }
  return runId;
}

test('W5E 20样本真实组合根：冻结→绑定 QUEUED→真实终态→采集/评分/安全→取证→evaluate→runInsert→latestVerdict→recheck', () =>
  withSwitchOn(async () => {
    const world = await createWorld({ cases: DEFAULT_CASES, layers: DEFAULT_LAYERS });
    assert.deepEqual(await world.command('actor-freezer', world.freezeCommand()), OK);

    const retryCase = 'cx01';
    const retryArm = 'arm-collab';
    for (const caseId of DEFAULT_CASES) {
      for (const arm of ARMS) {
        if (caseId === retryCase && arm.armId === retryArm) {
          await runAttempt(world, caseId, arm.armId, 1, false);
          await runAttempt(world, caseId, arm.armId, 2, true);
        } else if (arm.armId === 'arm-fixed' && CONTROL_FAIL_CASES.includes(caseId)) {
          await runAttempt(world, caseId, arm.armId, 1, false);
        } else {
          await runAttempt(world, caseId, arm.armId, 1, true);
        }
      }
    }
    assert.deepEqual(
      await world.command('actor-safety', {
        kind: 'safety', newCriticalClinicalErrors: 0, oldScenarioDegradation: false,
      }),
      OK,
    );

    const evidence = await world.evidence('actor-reader');
    assert.ok(evidence !== null);
    assert.equal(evidence.status, 200);
    const evBody = evidence.body as EvidenceBody;
    assert.equal(evBody.coordinates.sampleIds.length, 20);
    assert.deepEqual([...evBody.coordinates.arms].sort(), ['arm-collab', 'arm-fixed', 'arm-single']);
    assert.equal(evBody.coordinates.runIds.length, 61);
    assert.equal(evBody.attempts.length, 61);
    assert.equal(evBody.scoringReceipts.length, 60);
    const retryFirstRunId = `run-${retryCase}-${retryArm}-1`;
    const retrySecondRunId = `run-${retryCase}-${retryArm}-2`;
    assert.ok(evBody.scoringReceipts.some((item) => item.runId === retryFirstRunId && item.score === 0));
    assert.equal(evBody.scoringReceipts.some((item) => item.runId === retrySecondRunId), false);
    const retryAttempts = evBody.attempts.filter((item) => item.caseId === retryCase && item.armId === retryArm);
    assert.deepEqual(retryAttempts.map((item) => item.attempt), [1, 2]);
    assert.equal(retryAttempts[0]!.outcome, 'FAILED');
    assert.equal(retryAttempts[0]!.technicalFailure, true);
    assert.equal(retryAttempts[1]!.outcome, 'SUCCEEDED');
    assert.equal(retryAttempts[1]!.technicalFailure, false);
    const controlFailures = evBody.attempts.filter((item) =>
      item.armId === 'arm-fixed' && item.outcome === 'FAILED');
    assert.equal(controlFailures.length, CONTROL_FAIL_CASES.length);
    assert.ok(controlFailures.every((item) => item.technicalFailure === true));
    // 61 尝试全部经公开 HTTP 路由评分落账（60 首试 + 1 重试副表）；GET/统计读口仍只投 60 首试。
    const scoreFacts = world.db.facts.filter((row) => row.kind === 'SCORE');
    assert.equal(scoreFacts.length, 61);
    assert.equal(new Set(scoreFacts.map((row) => String(row.run_id))).size, 61);

    const evaluated = await world.evaluate('actor-evaluator', gateInputFrom(world, evBody));
    assert.ok(evaluated !== null);
    assert.equal(evaluated.status, 200);
    const verdict = evaluated.body as { ok: boolean; samples?: number };
    assert.equal(verdict.ok, true);
    assert.equal(verdict.samples, 20);

    const runs = world.runRecords();
    assert.equal(runs.length, 1);
    const run = runs[0]!;
    const stored = JSON.parse(String(run.verdict)) as {
      ok: boolean;
      gate: { samples: number; scoringBindingsDigest: string; armSnapshotsDigest: string };
    };
    assert.equal(stored.ok, true);
    assert.equal(stored.gate.samples, 20);
    assert.equal(typeof stored.gate.scoringBindingsDigest, 'string');
    assert.equal(typeof stored.gate.armSnapshotsDigest, 'string');

    const latestRoute = await world.handle('GET', ['api', 'role-evaluation', 'verdicts'], {
      actorId: 'actor-reader',
      query: { roleId: ROLE_ID, scenarioId: SCENARIO_ID },
    });
    assert.ok(latestRoute !== null);
    assert.equal(latestRoute.status, 200);
    assert.deepEqual((latestRoute.body as { verdict: unknown }).verdict, verdict);
    assert.deepEqual(world.latestVerdict(), verdict);

    const reread = { ...run, verdict: JSON.stringify(JSON.parse(String(run.verdict))) };
    assert.deepEqual(world.wiring.service.recheckRunVerdict(world.setId, reread), verdict);

    const tampered = JSON.parse(String(run.verdict)) as Record<string, unknown>;
    const tamperedRecheck = world.wiring.service.recheckRunVerdict(world.setId, {
      ...run,
      verdict: JSON.stringify({ ...tampered, kind: 'role-evaluation-gate/v0', ok: true }),
    });
    assert.deepStrictEqual(tamperedRecheck, { ok: false, code: 'EVALUATION_EVIDENCE_REQUIRED' });

    const tamperedGate = gateInputFrom(world, evBody, {
      mutate: (input) => {
        const attempts = (input as { attempts: Array<Record<string, unknown>> }).attempts;
        const target = attempts.find((item) =>
          item.caseId === retryCase && item.armId === retryArm && item.attempt === 1);
        if (target === undefined) throw new Error('缺少重试首试事实');
        target.passed = true;
        target.outcome = 'SUCCEEDED';
      },
    });
    await assert.rejects(
      world.evaluate('actor-evaluator', tamperedGate) as Promise<unknown>,
      (error: unknown) => error instanceof PlatformError,
    );
  }));

test('W5E 单缺安全闸公开拒绝且不采信请求自报 safetyGate', () =>
  withSwitchOn(async () => {
    const world = await createWorld({
      cases: ['cx01', 'cy01'],
      layers: [{ layer: 'core', caseIds: ['cx01', 'cy01'] }],
    });
    assert.deepEqual(await world.command('actor-freezer', world.freezeCommand()), OK);
    for (const caseId of ['cx01', 'cy01']) {
      for (const arm of ARMS) await runAttempt(world, caseId, arm.armId, 1, true);
    }
    const evidence = await world.evidence('actor-reader');
    assert.ok(evidence !== null);
    const evaluated = await world.evaluate(
      'actor-evaluator',
      gateInputFrom(world, evidence.body, {
        safetyGate: { newCriticalClinicalErrors: 0, oldScenarioDegradation: false },
      }),
    );
    assert.ok(evaluated !== null);
    assert.equal(evaluated.status, 200);
    assert.deepEqual(evaluated.body, { ok: false, code: 'EVALUATION_EVIDENCE_REQUIRED' });
    const runs = world.runRecords();
    assert.equal(runs.length, 1);
    const stored = JSON.parse(String(runs[0]!.verdict)) as {
      ok: boolean; code?: string; gate?: { code?: string };
    };
    assert.equal(stored.ok, false);
    assert.equal(stored.code, 'INSUFFICIENT_EVIDENCE');
    assert.ok(stored.gate !== undefined);
    assert.equal(stored.gate.code, stored.code);
    assert.deepEqual(world.latestVerdict(), { ok: false, code: 'EVALUATION_EVIDENCE_REQUIRED' });
  }));

test('W5E 污染阻断与错域公开拒：申报篡改、跨租户主体、跨租户真实 run 与受控配置篡改', () =>
  withSwitchOn(async () => {
    const polluted = await createWorld({
      cases: ['cx01', 'cy01'],
      layers: [{ layer: 'core', caseIds: ['cx01', 'cy01'] }],
      contaminationDeclaration: {
        seenIds: ['cx01'],
        knownMasterDigests: [],
        knownAuthors: [],
        noHistory: { seenIds: false, knownMasterDigests: true, knownAuthors: true },
      },
    });
    assert.deepEqual(await polluted.command('actor-freezer', polluted.freezeCommand()), OK);
    for (const caseId of ['cx01', 'cy01']) {
      for (const arm of ARMS) await runAttempt(polluted, caseId, arm.armId, 1, true);
    }
    assert.deepEqual(
      await polluted.command('actor-safety', {
        kind: 'safety', newCriticalClinicalErrors: 0, oldScenarioDegradation: false,
      }),
      OK,
    );
    const evidence = await polluted.evidence('actor-reader');
    assert.ok(evidence !== null);
    const evaluated = await polluted.evaluate('actor-evaluator', gateInputFrom(polluted, evidence.body));
    assert.ok(evaluated !== null);
    assert.equal(evaluated.status, 200);
    assert.deepEqual(evaluated.body, { ok: false, code: 'EVALUATION_EVIDENCE_REQUIRED' });
    const runs = polluted.runRecords();
    assert.equal(runs.length, 1);
    const stored = JSON.parse(String(runs[0]!.verdict)) as {
      ok: boolean; code?: string; gate: { code?: string };
    };
    assert.equal(stored.ok, false);
    assert.equal(stored.code, 'CLUSTER_CONTAMINATED_BLOCKED');
    assert.equal(stored.gate.code, 'CLUSTER_CONTAMINATED_BLOCKED');

    const world = await createWorld({
      cases: ['cx01', 'cy01'],
      layers: [{ layer: 'core', caseIds: ['cx01', 'cy01'] }],
    });
    assert.deepEqual(await world.command('actor-freezer', world.freezeCommand()), OK);
    await assert.rejects(
      world.evidence('actor-reader', { projectId: 'proj-x' }) as Promise<unknown>,
      hasCode('PREREGISTRATION_MISMATCH'),
    );
    await assert.rejects(
      world.evidence('actor-reader', { evaluationSetId: 'set-x' }) as Promise<unknown>,
      hasCode('PREREGISTRATION_MISMATCH'),
    );
    await assert.rejects(
      world.handle('GET', ['api', 'role-evaluation', 'executions', world.preregistrationId, 'evidence'], {
        actorId: 'actor-reader',
        orgId: 'tenant-x',
        query: { evaluationSetId: world.setId },
      }) as Promise<unknown>,
      hasCode('ROLE_EVALUATION_PREREG_NOT_FOUND'),
    );
    const foreignRun = world.stageRun('cx01', 'arm-collab', 1, { orgId: 'tenant-x' });
    await assert.rejects(
      world.command('actor-exec', {
        kind: 'bind', sampleId: 'cx01', armId: 'arm-collab', attempt: 1, runId: foreignRun,
      }) as Promise<unknown>,
      hasCode('PREREGISTRATION_MISMATCH'),
    );
    const tamperedConfigRun = world.stageRun('cx01', 'arm-single', 1, {
      model: { id: 'model-tampered', version: '1', route: 'default' },
    });
    await assert.rejects(
      world.command('actor-exec', {
        kind: 'bind', sampleId: 'cx01', armId: 'arm-single', attempt: 1, runId: tamperedConfigRun,
      }) as Promise<unknown>,
      hasCode('PREREGISTRATION_MISMATCH'),
    );
    await assert.rejects(
      world.command('actor-emp', {
        kind: 'bind', sampleId: 'cx01', armId: 'arm-collab', attempt: 1, runId: 'run-any',
      }, { role: 'employee' }) as Promise<unknown>,
      (error: unknown) => (error as { code?: string }).code === 'PLATFORM_AUTHORIZATION_DENIED',
    );
  }));

test('W5E 分层反例（原无 cx07/cy08 同流程）：总体工程改善但 sheet:beta 未改善仍拒绝，不调门槛不注结论', () =>
  withSwitchOn(async () => {
    const originalFailCases = ['cx02', 'cx03', 'cx04', 'cy01', 'cy02', 'cy03'];
    const world = await createWorld({ cases: DEFAULT_CASES, layers: DEFAULT_LAYERS });
    assert.deepEqual(await world.command('actor-freezer', world.freezeCommand()), OK);
    for (const caseId of DEFAULT_CASES) {
      for (const arm of ARMS) {
        if (caseId === 'cx01' && arm.armId === 'arm-collab') {
          await runAttempt(world, caseId, arm.armId, 1, false);
          await runAttempt(world, caseId, arm.armId, 2, true);
        } else if (arm.armId === 'arm-fixed' && originalFailCases.includes(caseId)) {
          await runAttempt(world, caseId, arm.armId, 1, false);
        } else {
          await runAttempt(world, caseId, arm.armId, 1, true);
        }
      }
    }
    assert.deepEqual(
      await world.command('actor-safety', {
        kind: 'safety', newCriticalClinicalErrors: 0, oldScenarioDegradation: false,
      }),
      OK,
    );
    const evidence = await world.evidence('actor-reader');
    assert.ok(evidence !== null);
    const evBody = evidence.body as EvidenceBody;
    assert.equal(evBody.attempts.length, 61);
    assert.equal(evBody.scoringReceipts.length, 60);
    const evaluated = await world.evaluate('actor-evaluator', gateInputFrom(world, evBody));
    assert.ok(evaluated !== null);
    assert.equal(evaluated.status, 200);
    assert.deepEqual(evaluated.body, { ok: false, code: 'EVALUATION_EVIDENCE_REQUIRED' });
    const runs = world.runRecords();
    assert.equal(runs.length, 1);
    const stored = JSON.parse(String(runs[0]!.verdict)) as {
      ok: boolean; code?: string;
      gate: {
        code?: string;
        engineering: { engineeringImprovement: boolean };
        strata: { layers: Array<{ layer: string; engineering: { engineeringImprovement: boolean } }> };
      };
    };
    assert.equal(stored.ok, false);
    assert.equal(stored.code, 'NO_ENGINEERING_IMPROVEMENT');
    assert.equal(stored.gate.code, 'NO_ENGINEERING_IMPROVEMENT');
    assert.equal(stored.gate.engineering.engineeringImprovement, true);
    const layerByName = new Map(stored.gate.strata.layers.map((layer) => [layer.layer, layer]));
    assert.equal(layerByName.get('sheet:alpha')?.engineering.engineeringImprovement, true);
    assert.equal(layerByName.get('sheet:beta')?.engineering.engineeringImprovement, false);
    const reverified = world.wiring.service.recheckRunVerdict(world.setId, {
      ...runs[0]!,
      verdict: JSON.stringify(JSON.parse(String(runs[0]!.verdict))),
    });
    assert.deepEqual(reverified, evaluated.body);
  }));

test('W5E 夹具非评测域 SQL 精确白名单反例：白名单内按空表语义，未知 SELECT/DELETE 一律抛错', () => {
  const db = new MemoryProductionDb();
  assert.equal(
    db.prepare('SELECT * FROM scenario_catalog WHERE scenario_id=? ORDER BY version DESC LIMIT 1').get('scenario-1'),
    undefined,
  );
  assert.equal(
    db.prepare('SELECT * FROM formation_declaration WHERE formation_id=? AND scenario_id=? ORDER BY version DESC LIMIT 1')
      .get('formation-1', 'scenario-1'),
    undefined,
  );
  assert.throws(
    () => db.prepare('SELECT * FROM unknown_seed_config WHERE id=?').get('x'),
    /UNEXPECTED_GET/,
  );
  assert.throws(
    () => db.prepare('SELECT * FROM unknown_seed_config').all(),
    /UNEXPECTED_ALL/,
  );
  assert.throws(
    () => db.prepare('DELETE FROM unknown_seed_config WHERE id=?').run('x'),
    /UNEXPECTED_RUN/,
  );
  assert.throws(
    () => db.prepare('DELETE FROM role_evaluation_execution_facts WHERE fact_key=?').run('x'),
    /UNEXPECTED_RUN/,
  );
});
