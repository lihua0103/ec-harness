// AC3 回归：查询失败受控失败进入终态分类 PARTIAL 非成功，不得放松既有 COMPLETE 硬门。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { digestOf } from '../dvp-observation/run-freeze.mjs';
import { DEFAULT_APP_VERSION, SCENARIO_ID } from './args.mjs';
import { classifyTerminalState, assertFormalTerminal, terminalExitCode } from './terminal-state.mjs';
import { runProject } from './project.mjs';

const doneSteps = [
  { stepId: 'lead', state: 'DONE' },
  { stepId: 'review', state: 'DONE' },
];

test('查询失败受控失败分类为 PARTIAL：非成功、不可正式评分、原因只含固定码', () => {
  const classified = classifyTerminalState({
    formationQueryFailed: true,
    generatedProduced: false,
    steps: [],
    shaVerdict: null,
    receipt: null,
  });
  assert.equal(classified.state, 'PARTIAL');
  assert.deepEqual(classified.reasons, ['FORMATION_QUERY_FAILED', 'GENERATED_NOT_FOUND']);
  assert.equal(classified.formalScorable, false);
  assert.equal(classified.diagnosticOnly, true);
  assert.equal(classified.exitCode, terminalExitCode('PARTIAL'));
});

test('超时优先于查询失败：第5错已到截止保持 TIMEOUT 口径', () => {
  const classified = classifyTerminalState({ timedOut: true, formationQueryFailed: true });
  assert.equal(classified.state, 'TIMEOUT');
  assert.ok(classified.reasons.includes('FORMATION_TIMEOUT'));
});

test('既有硬门不放松：查询失败不参与时缺权威回执仍 MISSING_DIGEST', () => {
  const classified = classifyTerminalState({
    generatedProduced: true,
    steps: doneSteps,
    shaVerdict: { status: 'match' },
    receipt: null,
  });
  assert.equal(classified.state, 'MISSING_DIGEST');
  assert.equal(classified.formalScorable, false);
});

test('assertFormalTerminal 对查询失败 PARTIAL 抛 FORMAL_STATE_NOT_COMPLETE', () => {
  assert.throws(
    () => assertFormalTerminal({ state: 'PARTIAL', reasons: ['FORMATION_QUERY_FAILED'] }),
    (error) => error?.code === 'FORMAL_STATE_NOT_COMPLETE' || /FORMAL_STATE_NOT_COMPLETE/.test(String(error?.message)),
  );
});

// ---- AC3 直测真实 runProject（QA 要求：成功1次非终态 + 连续5次异常 → 真实 summary 口径）----

const RUN_SENTINEL = 'AC3-PROJECT-SENTINEL-SHOULD-NOT-LEAK';

const withTempDir = async (fn) => {
  const dir = mkdtempSync(join(tmpdir(), 'ac3-generation-project-test-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

function scriptedProjectClient(firstView) {
  const calls = { getFormation: 0, getRun: 0 };
  const client = {
    createWork: async () => ({ status: 201, json: { workId: 'work-ac3' } }),
    startFormation: async () => ({ status: 201, json: { ok: true } }),
    getFormation: async () => {
      calls.getFormation += 1;
      if (calls.getFormation === 1) return { status: 200, json: firstView };
      if (calls.getFormation > 6) throw new Error('must-not-be-called');
      throw new Error(`${RUN_SENTINEL}#${calls.getFormation}`);
    },
    getRun: async () => {
      calls.getRun += 1;
      return { status: 404, json: { error: 'RUN_NOT_FOUND' } };
    },
  };
  return { client, calls };
}

test('真实 runProject：成功1次非终态+连续5次查询异常 → FORMATION_QUERY_FAILED、PARTIAL、不触发对照评分、零明文', async () => {
  await withTempDir(async (dir) => {
    const projectDir = join(dir, 'P1');
    const workspaceDir = join(projectDir, 'workspace');
    for (const name of ['1-Protocal', '2-ALS', '3-CRF']) mkdirSync(join(workspaceDir, name), { recursive: true });
    const baselineDir = join(projectDir, 'baseline', '4-Data Validation Plan');
    mkdirSync(baselineDir, { recursive: true });
    writeFileSync(join(baselineDir, 'manual-secret-baseline.xlsx'), 'baseline-bytes');
    mkdirSync(join(workspaceDir, '4-DVP'), { recursive: true });
    writeFileSync(join(workspaceDir, '4-DVP', 'P1_DVP_R4_TemplateMatched.xlsx'), 'generated-bytes');
    const { client, calls } = scriptedProjectClient({
      steps: [{ stepId: 'lead', roleId: 'clinical.dm-programmer', state: 'PENDING' }],
    });
    const logs = [];
    let compareCalls = 0;
    const summary = await runProject({
      ctx: {
        root: dir, roundId: 'R4', timeoutMin: 240, pollIntervalMs: 1, client, env: {},
        compareRound: async () => {
          compareCalls += 1;
          return { manifest: {} };
        },
        log: (line) => logs.push(line),
      },
      project: { dir: 'P1', shortName: 'P1', projectId: 'proj-1', workspaceId: 'ws-1', projectDir },
    });
    assert.equal(calls.getFormation, 6, '成功1次非终态+失败5次即短路，不做第7次查询');
    assert.equal(compareCalls, 0, '查询失败后不得触发对照/评分');
    assert.equal(calls.getRun, 0, '查询失败后不得再消费任何 Run 详情');
    assert.ok(summary.failureCodes.includes('FORMATION_QUERY_FAILED'), `实际 failureCodes=${JSON.stringify(summary.failureCodes)}`);
    assert.ok(!summary.failureCodes.includes('FORMATION_TIMEOUT'), '不得误判为超时');
    assert.ok(!summary.failureCodes.includes('FORMATION_FAILED'), '不得误判为模型/队形失败');
    assert.equal(summary.status, 'PARTIAL');
    const text = `${JSON.stringify(summary)}\n${logs.join('\n')}`;
    assert.ok(!text.includes('SENTINEL'), '摘要与日志不得回显底层错误明文');
    assert.ok(!text.includes('should-not-leak'), '摘要与日志不得回显哨兵明文');
  });
});

// ---- AC3 r3（E220 产品挑战 → E221 答辩 → 主控裁定；总监专项收敛）：授权全开反例与同配置合法对照 ----
// 同一准备函数：同一正式本地 HTTP 服务（真实鉴权 consume）、同一磁盘输入（生成件/人工基线/lead 写簿），
// 同一冻结与受权注入（consumerRuns/token/freeze/env 完全一致）；两用例只改变查询响应序列与预期。
// 反例：等待器按每次 wait 独立计数——错4→成功（返回非终态旧 lead 视图，计数清零）→连错5：
// 第 10 次查询未到截止短路；不得残留旧 view、不取 Run/评分/正式 consume（真实控制面服务零请求）。
// 对照：仅把查询序列换成首轮即终态，正式链完整走通，consume 恰 1 次。

const AC3R3_SENTINEL = 'ac3r3-query-error-secret';
const AC3R3_TOKEN = 'unit-fixture-synthetic-operator-token';
const AC3R3_LEAD_RUN_ID = 'run-lead-9';

function ac3r3Seed(dir) {
  const projectDir = join(dir, 'P1');
  const workspaceDir = join(projectDir, 'workspace');
  for (const name of ['1-Protocal', '2-ALS', '3-CRF', '4-DVP']) mkdirSync(join(workspaceDir, name), { recursive: true });
  const baselineDir = join(projectDir, 'baseline', '4-Data Validation Plan');
  mkdirSync(baselineDir, { recursive: true });
  writeFileSync(join(baselineDir, 'manual-secret-baseline.xlsx'), 'baseline-bytes');
  const generatedPath = join(workspaceDir, '4-DVP', 'P1_DVP_R4_TemplateMatched.xlsx');
  writeFileSync(generatedPath, 'generated-bytes');
  const generatedSha = createHash('sha256').update(readFileSync(generatedPath)).digest('hex');
  return {
    workspaceDir,
    generatedSha,
    project: { dir: 'P1', shortName: 'P1', projectId: 'proj-1', workspaceId: 'ws-1', projectDir },
  };
}

function ac3r3FormalSetup(dir) {
  const seed = ac3r3Seed(dir);
  // lead 写簿回执（platform-result）真实落盘：两用例共用同一份输入与同一 lead run。
  const resultDir = join(seed.workspaceDir, '.platform', 'runs', AC3R3_LEAD_RUN_ID);
  mkdirSync(resultDir, { recursive: true });
  writeFileSync(join(resultDir, 'platform-result.json'), JSON.stringify({ workbookSha256: seed.generatedSha }));
  const freezeInput = {
    files: [{ path: 'input.txt', sha256: 'e'.repeat(64) }],
    paramsDigest: 'd'.repeat(64),
  };
  const freeze = {
    app: { version: DEFAULT_APP_VERSION, commit: 'test-commit', dirty: false },
    knowledge: { manifestDigest: 'f'.repeat(64) },
    roles: [],
    model: { modelId: 'test-model', policyVersion: 'v1' },
    input: freezeInput,
  };
  return { ...seed, freeze, freezeInputDigest: digestOf(freezeInput) };
}

/** 两用例共用视图：同一份输入同一 lead run（run-lead-9）；仅步骤状态不同（终态 DONE vs 非终态 RUNNING）。 */
function ac3r3View({ leadState, reviewState }) {
  const terminal = leadState === 'DONE';
  return {
    scenarioId: SCENARIO_ID,
    planId: 'plan-formation-9',
    planVersion: 1,
    steps: [
      { stepId: 'lead', roleId: 'clinical.dm-programmer', state: leadState, runId: AC3R3_LEAD_RUN_ID, lastReason: terminal ? '主笔完成' : '上轮可用' },
      { stepId: 'review', roleId: 'clinical.qc', state: reviewState, runId: terminal ? 'run-qc-9' : null, lastReason: terminal ? '通过' : null },
    ],
  };
}

/** 查询序列驱动客户端：poll(第n次调用) 返回 { view } 或 { error:true }；计数器记录真实调用次数。
 *  runContext 仅对照用例注入（冻结绑定需已授权 run 真实字段）；反例不注入并断言 getRun===0。 */
function ac3r3ClientFromSequence(poll, { runContext = null } = {}) {
  const calls = { getFormation: 0, getRun: 0 };
  const client = {
    createWork: async () => ({ status: 201, json: { workId: 'work-ac3r3' } }),
    startFormation: async () => ({ status: 201, json: { ok: true } }),
    getFormation: async () => {
      calls.getFormation += 1;
      const step = poll(calls.getFormation);
      if (step.error) throw new Error(`${AC3R3_SENTINEL}#${calls.getFormation}`);
      return { status: 200, json: step.view };
    },
    getRun: async (requestedRunId) => {
      calls.getRun += 1;
      if (!runContext) return { status: 404, json: { error: 'RUN_NOT_FOUND' } };
      return { status: 200, json: { run: runContext(requestedRunId) } };
    },
  };
  return { client, calls };
}

function ac3r3Receipt({ sha, inputDigest }) {
  return {
    schemaVersion: 'final-receipt/v1',
    receiptId: 'receipt-dvp-1',
    parentReceiptId: 'receipt-parent-1',
    state: 'ACTIVE',
    terminalState: 'COMPLETE',
    receiptType: 'final',
    identity: { tenantId: 't1', projectId: 'proj-1', artifactId: 'art-1', revision: 1 },
    revision: 1,
    artifactId: 'art-1',
    producerRunId: AC3R3_LEAD_RUN_ID,
    formationId: 'formation-1',
    reviewAttemptId: 'review-1',
    eligibility: { state: 'ELIGIBLE' },
    artifact: { path: '4-DVP/P1_DVP_R4_TemplateMatched.xlsx', sha256: sha },
    digests: { input: inputDigest },
    consumer: { consumerRunId: 'run-consumer-1', purpose: 'scoring', authorized: true },
  };
}

/** 两用例共用控制面响应：真实 Bearer 鉴权 + 受权 consume（与反例/对照配置完全一致）。 */
function ac3r3Responder(setup) {
  return (req) => {
    if (req.headers.authorization !== `Bearer ${AC3R3_TOKEN}`) return { status: 401, body: { code: 'UNAUTHENTICATED' } };
    return {
      status: 200,
      body: {
        receipt: ac3r3Receipt({ sha: setup.generatedSha, inputDigest: setup.freezeInputDigest }),
        verdict: { authorized: true, consumerRunId: 'run-consumer-1' },
        verifiedArtifact: { artifactId: 'art-1', revision: 1, sha256: setup.generatedSha },
      },
    };
  };
}

async function ac3r3WithReceiptServer(respond, fn) {
  const requests = [];
  const server = createServer((req, res) => {
    req.resume();
    requests.push({ method: req.method, url: req.url, headers: req.headers });
    const reply = respond(req) ?? { status: 200, body: {} };
    res.statusCode = reply.status ?? 200;
    res.setHeader('Content-Type', 'application/json');
    res.end(reply.body === undefined ? '' : JSON.stringify(reply.body));
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    return await fn({ base, requests });
  } finally {
    await new Promise((done) => server.close(() => done()));
  }
}

/** 共用正式链注入：真实本地服务地址、受权 consumerRunId、冻结、共享对照评分捕获（两用例同配置）。 */
function ac3r3FormalCtx({ dir, base, setup, client, captured, logs }) {
  return {
    root: dir,
    roundId: 'R4',
    timeoutMin: 240,
    pollIntervalMs: 1,
    client,
    env: { SCORING_RECEIPT_AUTHORITY: '1', DVP_RUN_FREEZE: '1', DSH_CONTROL_BASE: base },
    consumerRuns: { P1: 'run-consumer-1' },
    token: AC3R3_TOKEN,
    freeze: setup.freeze,
    compareRound: async (input) => {
      captured.push(input);
      mkdirSync(input.outDir, { recursive: true });
      const excelPath = join(input.outDir, `round-${input.roundId}-full-diff.xlsx`);
      writeFileSync(excelPath, 'full-diff-bytes');
      return {
        manifest: { baselinePath: input.baselinePath, generatedPath: input.generatedPath },
        metrics: {
          pagePlanCoverage: 1, ruleScaleRatio: 0.8, typeDistSimilarity: 0.9, designCoverage: 0.85,
          ruleValidRate: 0.75, codingConsistency: 0.95, overallRatio: 0.86,
          totals: { union: 10, matched: 8 }, pages: [{ differing: 1 }, { differing: 0 }], others: [{ differing: 1 }],
        },
        files: { excelPath, manifestPath: join(input.outDir, 'round-diff.json') },
      };
    },
    log: (line) => logs.push(line),
  };
}

test('AC3 r3 反例：错4→成功非终态旧lead→错5，第10次未到截止短路：零旧view、真实服务零请求、零评分、零Run', async () => {
  await withTempDir(async (dir) => {
    const setup = ac3r3FormalSetup(dir);
    // 唯一与对照的差异：查询序列。错4（计数4）→成功但视图非终态（同一 lead run，RUNNING）→连错5＝第10次短路。
    const { client, calls } = ac3r3ClientFromSequence((n) => (n === 5
      ? { view: ac3r3View({ leadState: 'RUNNING', reviewState: 'PENDING' }) }
      : { error: true }));
    const captured = [];
    const logs = [];
    await ac3r3WithReceiptServer(ac3r3Responder(setup), async ({ base, requests }) => {
      const summary = await runProject({
        ctx: ac3r3FormalCtx({ dir, base, setup, client, captured, logs }),
        project: setup.project,
      });
      assert.equal(calls.getFormation, 10, '错4清零再错5＝第10次查询短路；不得第9次提前、不得第11次继续');
      assert.equal(requests.length, 0, '受控失败下真实控制面服务零请求：零 consume、零产物查询');
      assert.equal(calls.getRun, 0, '受控失败后不得取任何 Run 详情');
      assert.equal(captured.length, 0, '受控失败后不得进入对照评分');
      assert.equal(summary.status, 'PARTIAL');
      assert.ok(summary.failureCodes.includes('FORMATION_QUERY_FAILED'), `实际 failureCodes=${JSON.stringify(summary.failureCodes)}`);
      assert.ok(!summary.failureCodes.includes('FORMATION_TIMEOUT'), '未到截止不得误判为超时');
      assert.ok(!summary.failureCodes.includes('FORMATION_FAILED'), '不得误判为模型/队形失败');
      assert.deepEqual(summary.formation.steps, [], '不得残留旧 view 步骤');
      assert.equal(summary.formation.lastError, 'FORMATION_QUERY_FAILED', 'lastError 必须是固定码');
      assert.equal(summary.formation.timedOut, false);
      const text = `${JSON.stringify(summary)}\n${logs.join('\n')}`;
      assert.ok(!text.includes(AC3R3_LEAD_RUN_ID), '非终态旧 lead runId 不得残留到摘要/日志');
      assert.ok(!text.includes(AC3R3_SENTINEL), '摘要与日志不得回显底层错误明文');
    });
  });
});

test('AC3 r3 对照：同配置仅把查询序列换成首轮终态，正式链走通且正式 consume 恰 1 次', async () => {
  await withTempDir(async (dir) => {
    const setup = ac3r3FormalSetup(dir);
    const terminal = ac3r3View({ leadState: 'DONE', reviewState: 'DONE' });
    const { client, calls } = ac3r3ClientFromSequence(() => ({ view: terminal }), { runContext: (requestedRunId) => ({
      runId: requestedRunId,
      knowledge: { orgId: 't1' },
      workspace: { projectId: 'proj-1', executionDirectory: setup.workspaceDir },
      roundId: 'R4',
    }) });
    const captured = [];
    const logs = [];
    await ac3r3WithReceiptServer(ac3r3Responder(setup), async ({ base, requests }) => {
      const summary = await runProject({
        ctx: ac3r3FormalCtx({ dir, base, setup, client, captured, logs }),
        project: setup.project,
      });
      assert.ok(calls.getFormation >= 1, '对照序列至少完成一次成功查询');
      assert.equal(requests.length, 1, '正式 consume 恰 1 次（sha 校验走回执 manifest，无产物额外请求）');
      assert.ok(requests[0].url.includes('consumerRunId=run-consumer-1'), '控制面按显式 consumerRunId 授权');
      assert.equal(requests[0].headers.authorization, `Bearer ${AC3R3_TOKEN}`, '受信操作员通道鉴权真实可达');
      assert.equal(summary.status, 'SUCCEEDED');
      assert.equal(summary.terminalState, 'COMPLETE');
      assert.equal(summary.formalScoring, true);
      assert.equal(summary.receiptId, 'receipt-dvp-1');
      assert.equal(captured.length, 1, '对照评分恰执行 1 次');
      const text = `${JSON.stringify(summary)}\n${logs.join('\n')}`;
      assert.ok(!text.includes(AC3R3_TOKEN), '摘要与日志不得泄漏 token');
    });
  });
});
