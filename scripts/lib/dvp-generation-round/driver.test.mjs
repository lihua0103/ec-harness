import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_APP_VERSION,
  DEFAULT_CONCURRENCY,
  DEFAULT_CONTROL,
  DEFAULT_REGISTRY,
  DEFAULT_TIMEOUT_MIN,
  DEFAULT_TOKEN_ENV,
  SCENARIO_ID,
  parseArgs,
  parseConsumerRuns,
  resolveAppVersion,
} from './args.mjs';
import { locateProjectFiles } from './resolve.mjs';
import { buildGoalText } from './goal.mjs';
import { findLeadRunId, formationStepsSummary, verifyLeadGeneratedSha } from './formation.mjs';
import {
  METRIC_FIELDS,
  compareEnginePath,
  diffTotalOf,
  emptyMetricsSummary,
  loadCompareRound,
  summarizeMetrics,
} from './scoring.mjs';
import { mergeRoundSummary, summaryCollectionPath } from './summary.mjs';
import { runProject } from './project.mjs';
import { createClient } from '../dvp-learning-round/client.mjs';
import { runPool } from '../dvp-learning-round/limits.mjs';
import { digestOf } from '../dvp-observation/run-freeze.mjs';

const CREDENTIAL = 'unit-fixture-credential-should-not-appear';
const withTempDir = async (fn) => {
  const dir = mkdtempSync(join(tmpdir(), 'dvp-generation-test-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};
const fakeResponse = (status, body) => ({ status, text: async () => JSON.stringify(body) });

function prepareProject(dir, {
  shortName = 'P1',
  roundId = 'R4',
  baselineName = 'manual-secret-baseline.xlsx',
  withBaseline = true,
  withGenerated = false,
} = {}) {
  const projectDir = join(dir, shortName);
  const workspaceDir = join(projectDir, 'workspace');
  for (const name of ['1-Protocal', '2-ALS', '3-CRF']) mkdirSync(join(workspaceDir, name), { recursive: true });
  if (withBaseline) {
    const baselineDir = join(projectDir, 'baseline', '4-Data Validation Plan');
    mkdirSync(baselineDir, { recursive: true });
    writeFileSync(join(baselineDir, baselineName), 'baseline-bytes');
  }
  if (withGenerated) {
    mkdirSync(join(workspaceDir, '4-DVP'), { recursive: true });
    writeFileSync(join(workspaceDir, '4-DVP', `${shortName}_DVP_${roundId}_TemplateMatched.xlsx`), 'generated-bytes');
  }
  const locations = locateProjectFiles({ projectDir, shortName, roundId });
  return {
    projectDir,
    locations,
    project: { dir: shortName, shortName, projectId: 'proj-1', workspaceId: 'ws-1', projectDir },
  };
}

const terminalView = (leadRunId = 'run-lead-1') => ({
  scenarioId: SCENARIO_ID,
  steps: [
    { stepId: 'lead', roleId: 'clinical.dm-programmer', state: 'DONE', runId: leadRunId, lastReason: '主笔完成' },
    { stepId: 'contribute-1', roleId: 'clinical.dm', state: 'DONE', runId: 'run-c1', lastReason: null },
    { stepId: 'review', roleId: 'clinical.qc', state: 'DONE', runId: 'run-qc', lastReason: '通过' },
  ],
});

function authorizedRunContext(workspaceDir, { orgId = 't1', projectId = 'proj-1', roundId = 'R4' } = {}) {
  // A11：真实 GET /runs 响应为 publicRun 最小投影（无 context），结构化 roundId 在顶层。
  return (requestedRunId) => ({
    run: {
      runId: requestedRunId,
      knowledge: { orgId },
      workspace: { projectId, executionDirectory: workspaceDir },
      roundId,
    },
  });
}

function makeClient({ view = terminalView(), createdBodies = [], startedBodies = [], runContext = null } = {}) {
  return {
    createWork: async (body) => {
      createdBodies.push(body);
      return { status: 201, json: { workId: 'work-1' }, text: '{}' };
    },
    startFormation: async (workId, body) => {
      startedBodies.push({ workId, body });
      return { status: 201, json: view, text: '{}' };
    },
    getFormation: async () => ({ status: 200, json: view }),
    getRun: async (runId) => (runContext
      ? { status: 200, json: runContext(runId) }
      : { status: 404, json: { error: 'RUN_NOT_FOUND' } }),
  };
}

function fakeCompareRound(captured, { metricOverrides = {}, writeExcel = true } = {}) {
  return async (input) => {
    captured.push(input);
    mkdirSync(input.outDir, { recursive: true });
    const excelPath = join(input.outDir, `round-${input.roundId}-full-diff.xlsx`);
    if (writeExcel) writeFileSync(excelPath, 'full-diff-bytes');
    return {
      manifest: { baselinePath: input.baselinePath, generatedPath: input.generatedPath },
      metrics: {
        pagePlanCoverage: 1,
        ruleScaleRatio: 0.8,
        typeDistSimilarity: 0.9,
        designCoverage: 0.85,
        ruleValidRate: 0.75,
        codingConsistency: 0.95,
        overallRatio: 0.86,
        totals: { union: 10, matched: 8 },
        pages: [{ differing: 1 }, { differing: 0 }],
        others: [{ differing: 1 }],
        ...metricOverrides,
      },
      files: { excelPath, manifestPath: join(input.outDir, 'round-diff.json') },
    };
  };
}

// ---------------------------------------------------------------------------
// A6：正式链正向/反向夹具（本地回环 HTTP 鉴权、受权消费、QC 封存、冻结对账）
// ---------------------------------------------------------------------------
const FORMAL_TOKEN = 'unit-fixture-synthetic-operator-token';

async function withReceiptServer(respond, fn) {
  const requests = [];
  const server = createServer((req, res) => {
    req.resume();
    requests.push({ method: req.method, url: req.url, headers: req.headers });
    const reply = respond(req) ?? { status: 200, body: {} };
    res.statusCode = reply.status ?? 200;
    res.setHeader('Content-Type', 'application/json');
    if (reply.headers && typeof reply.headers === 'object') {
      for (const [key, value] of Object.entries(reply.headers)) res.setHeader(key, value);
    }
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

function formalFreeze() {
  const files = [{ path: 'input.txt', sha256: 'e'.repeat(64) }];
  const paramsDigest = 'd'.repeat(64);
  return {
    config: {
      app: { version: DEFAULT_APP_VERSION, commit: 'test-commit', dirty: false },
      knowledge: { manifestDigest: 'f'.repeat(64) },
      roles: [],
      model: { modelId: 'test-model', policyVersion: 'v1' },
      input: { files, paramsDigest },
    },
    contentDigest: digestOf({ files, paramsDigest }),
  };
}

// R1-QC AC4：生产契约（控制面 final-receipt-service 恒发 parentReceiptId）——正向夹具补父ID；
// producerRunId 参数化对应当轮 lead run（真实 producer 绑定）。负向用例在各自测试内改写/删除
// 字段构造，不改本夹具默认与既有断言。
function dvpReceipt({ sha, inputDigest, roundId = 'R4', shortName = 'P1', producerRunId = 'run-lead-1' }) {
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
    producerRunId,
    formationId: 'formation-1',
    reviewAttemptId: 'review-1',
    eligibility: { state: 'ELIGIBLE' },
    artifact: { path: `4-DVP/${shortName}_DVP_${roundId}_TemplateMatched.xlsx`, sha256: sha },
    digests: { input: inputDigest },
    consumer: { consumerRunId: 'run-consumer-1', purpose: 'scoring', authorized: true },
  };
}

function dvpConsumeBody({ sha, inputDigest, roundId = 'R4', shortName = 'P1', producerRunId = 'run-lead-1' }) {
  return {
    receipt: dvpReceipt({ sha, inputDigest, roundId, shortName, producerRunId }),
    verdict: { authorized: true, consumerRunId: 'run-consumer-1' },
    verifiedArtifact: { artifactId: 'art-1', revision: 1, sha256: sha },
  };
}

async function seedFormalDvp(dir, { leadRunId = 'run-lead-1' } = {}) {
  const prepared = prepareProject(dir, { withGenerated: true });
  const generatedSha = createHash('sha256').update(readFileSync(prepared.locations.generatedPath)).digest('hex');
  const resultDir = join(prepared.locations.workspaceDir, '.platform', 'runs', leadRunId);
  mkdirSync(resultDir, { recursive: true });
  writeFileSync(join(resultDir, 'platform-result.json'), JSON.stringify({ workbookSha256: generatedSha }));
  const freeze = formalFreeze();
  return { ...prepared, generatedSha, freeze: freeze.config, freezeInputDigest: freeze.contentDigest };
}

function dvpFormalCtx({ dir, base, freeze, compareRound, env = {} }) {
  return {
    root: dir,
    roundId: 'R4',
    timeoutMin: 240,
    pollIntervalMs: 1,
    client: makeClient({ runContext: authorizedRunContext(join(dir, 'P1', 'workspace')) }),
    env: { SCORING_RECEIPT_AUTHORITY: '1', DVP_RUN_FREEZE: '1', DSH_CONTROL_BASE: `${base}/api`, ...env },
    consumerRuns: { P1: 'run-consumer-1' },
    token: FORMAL_TOKEN,
    freeze,
    compareRound,
    log: () => {},
  };
}

function fakeConsumeFetch(respond) {
  return async (url) => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify(typeof respond === 'function' ? respond(String(url)) : respond),
  });
}

test('目标文本包含全部输入目录、产物路径、检索硬约束与禁止项，不含 token 与人工件文件名', async () => {
  await withTempDir(async (dir) => {
    const { locations, project } = prepareProject(dir, { withBaseline: true });
    const goal = buildGoalText({
      shortName: project.shortName,
      roundId: 'R4',
      projectId: project.projectId,
      workspaceDir: locations.workspaceDir,
      protocolDir: locations.protocolDir,
      alsDir: locations.alsDir,
      crfDir: locations.crfDir,
      baselineDir: locations.baselineDir,
      generatedPath: locations.generatedPath,
    });
    for (const expected of [
      locations.protocolDir,
      locations.alsDir,
      locations.crfDir,
      locations.generatedPath,
      locations.workspaceDir,
      'dm_dvp_methods',
      'template、firewhen、protocol、uat、cases',
      'runId',
      'platform_knowledge_search',
      "pluginId='dm-dvp'",
      '零命中',
      'dm_dvp_coverage_plan',
      'dm_dvp_reconcile',
      'dm_dvp_write_workbook',
      'preview',
      'expectedSha256',
      `禁止读取 ${locations.baselineDir} 目录下任何文件`,
      '禁止使用 pwsh、子进程与向人提问',
      '只使用当前 profile 提供的工具',
      '.xls',
      'docx',
      '受阻项',
      'SDTM',
      'ISO 8601',
      'NOT DONE',
      '访视名全库一致',
      'AE',
      '四类规则页',
      '按其 validationStrategy 逐条自检',
      '经验落实表',
      '每行 Query Type 必填',
      'Date/Custom/Missing/Range',
      '禁止把多条件逻辑简化成单字段 is [not] missing',
      'LISTING_<表单或主题缩写>_<序号>',
      'Visits Applied To 保持 All 或完整适用访视集合',
      'Query Targeted Field 写「表单名 + All field」',
      'Logic 写 Raw data',
      '不得只写 Dynamic Field',
      'Add/Update Event',
      'TEMPLATE_REGISTRY_REQUIRED',
      'template.useRegistry=false',
      '按母本实际字段级页名自动映射',
      'Edit Checks Rave',
      '{files:[',
      'dataRows',
      'COVERAGE_GUARDRAIL_FAIL',
      'COVERAGE_UNCOVERED_ROWS',
      'COVERAGE_PLAN_REQUIRED',
      'COVERAGE_ANCHOR_REF_UNKNOWN',
      'anchorRef=对应锚点 anchorId',
      '三个规则页',
    ]) {
      assert.ok(goal.includes(expected), `目标文本缺少: ${expected}`);
    }
    assert.ok(!goal.includes('manual-secret-baseline.xlsx'), '目标文本不得含人工件文件名');
    // CR-01：Query Type 枚举与 rules.ts QUERY_TYPES 同口径（四枚举），不得残留 Derivation 枚举引导。
    assert.ok(!goal.includes('Date/Custom/Missing/Range/Derivation'), 'Query Type 只允许 Date/Custom/Missing/Range 四枚举');
    // CR-02：模板串必须插值，不得残留 ${generatedPath} 字面量（路径未展开会误导非 lead 步骤）。
    assert.ok(!goal.includes('${generatedPath}'), 'generatedPath 必须以实际绝对路径展开');
    assert.ok(goal.includes(locations.generatedPath), '非 lead 步骤写入禁令中的交付路径须为实际路径');
    // R1-A1：撤销无依据的绝对子代理禁令（仅迁移此一条旧规格，不放宽其余约束）；正反断言直接锁定实际下发文本，不与源码共用常量。
    assert.ok(goal.includes('禁止使用 pwsh、子进程与向人提问'), '必须保留 pwsh、子进程与向人提问禁令');
    assert.ok(goal.includes('只使用当前 profile 提供的工具'), '必须保留 profile 工具边界');
    assert.ok(goal.includes('仅在当前授权、工具可用且确有必要时才可委派'), '委派须限定当前授权、工具可用且确有必要');
    assert.ok(goal.includes('不强制委派'), '委派不得强制');
    assert.ok(goal.includes('不可递归越权'), '不得递归越权');
    assert.ok(goal.includes('协助同受人工成品隔离约束'), '协助须同受人工成品隔离约束');
    assert.ok(goal.includes('不替独立 QC 判定或主笔写入'), '协助不得替独立 QC 或主笔写入');
    assert.ok(goal.includes('无委派仍须独立完成'), '无委派仍须独立完成');
    assert.ok(goal.includes('检索义务不免'), '检索义务不免');
    assert.ok(!goal.includes('禁止使用 pwsh、子进程、子代理与向人提问'), '旧绝对子代理禁令不得残留');
    assert.ok(!goal.includes('子代理与向人提问'), '旧禁令措辞不得残留');
    assert.ok(!goal.includes('必须委派'), '不得出现强制委派要求');
    assert.ok(!goal.includes(CREDENTIAL));
    assert.ok(!/Bearer\s+\S/i.test(goal));
    assert.ok(!goal.includes('Authorization'));
  });
});

test('参数默认值（并发 2、超时 240）与命令行解析、appVersion 回落', () => {
  assert.deepEqual(parseArgs(['--round', 'R4']), {
    registry: DEFAULT_REGISTRY,
    round: 'R4',
    projects: undefined,
    limit: undefined,
    concurrency: DEFAULT_CONCURRENCY,
    control: DEFAULT_CONTROL,
    appVersion: undefined,
    timeoutMin: DEFAULT_TIMEOUT_MIN,
    dryRun: false,
    tokenEnv: DEFAULT_TOKEN_ENV,
    consumerRuns: undefined,
    help: false,
  });
  assert.equal(DEFAULT_CONCURRENCY, 2);
  assert.equal(DEFAULT_TIMEOUT_MIN, 240);
  assert.equal(DEFAULT_TOKEN_ENV, 'DSH_KNOWLEDGE_OPERATOR_TOKEN');
  assert.equal(parseArgs(['--round', 'R4']).tokenEnv, 'DSH_KNOWLEDGE_OPERATOR_TOKEN');
  const parsed = parseArgs([
    '--round', 'R4', '--projects', 'a, b', '--limit', '1', '--concurrency', '3',
    '--control', 'http://127.0.0.1:4000/api/', '--app-version', '0.4.0', '--timeout-min', '5', '--dry-run',
    '--token-env', 'ALT_TOKEN',
  ]);
  assert.deepEqual(parsed.projects, ['a', 'b']);
  assert.equal(parsed.limit, 1);
  assert.equal(parsed.concurrency, 3);
  assert.equal(parsed.control, 'http://127.0.0.1:4000/api');
  assert.equal(parsed.appVersion, '0.4.0');
  assert.equal(parsed.timeoutMin, 5);
  assert.equal(parsed.dryRun, true);
  assert.equal(parsed.tokenEnv, 'ALT_TOKEN');
  assert.throws(() => parseArgs([]), /ARGUMENT_REQUIRED/);
  assert.throws(() => parseArgs(['--round', 'R4', '--unknown']), /ARGUMENT_UNKNOWN/);
  assert.equal(resolveAppVersion(undefined, {}), DEFAULT_APP_VERSION);
  assert.equal(resolveAppVersion(undefined, { appVersion: '0.9.1' }), '0.9.1');
  assert.equal(resolveAppVersion('1.2.3', { appVersion: '0.9.1' }), '1.2.3');
  assert.equal(SCENARIO_ID, 'dvp.produce');
});

test('输入目录、人工件、生成件、评分 outDir 与另存路径定位正确', async () => {
  await withTempDir(async (dir) => {
    const { locations } = prepareProject(dir, { withBaseline: true });
    assert.ok(locations.protocolDir.endsWith(join('workspace', '1-Protocal')));
    assert.ok(locations.alsDir.endsWith(join('workspace', '2-ALS')));
    assert.ok(locations.crfDir.endsWith(join('workspace', '3-CRF')));
    assert.equal(locations.baselinePath, join(dir, 'P1', 'baseline', '4-Data Validation Plan', 'manual-secret-baseline.xlsx'));
    assert.equal(locations.generatedPath, join(dir, 'P1', 'workspace', '4-DVP', 'P1_DVP_R4_TemplateMatched.xlsx'));
    assert.equal(locations.compareOutDir, join(dir, 'P1', 'workspace', '4-DVP', 'comparison', 'R4'));
    assert.equal(locations.deliverableExcelPath, join(dir, 'P1', 'comparison', 'R4', 'P1_DVP_R4_完整对照差异.xlsx'));
    assert.equal(locations.projectSummaryPath, join(locations.compareOutDir, 'generation-round-summary.json'));

    const missing = locateProjectFiles({ projectDir: join(dir, 'P2'), shortName: 'P2', roundId: 'R4' });
    assert.equal(missing.baselinePath, null);
    assert.equal(missing.baselineError, 'BASELINE_NOT_FOUND');
    const p3 = join(dir, 'P3');
    const planDir = join(p3, 'baseline', '4-Data Validation Plan');
    mkdirSync(planDir, { recursive: true });
    writeFileSync(join(planDir, 'a.xlsx'), 'a');
    writeFileSync(join(planDir, 'b.xlsx'), 'b');
    const ambiguous = locateProjectFiles({ projectDir: p3, shortName: 'P3', roundId: 'R4' });
    assert.equal(ambiguous.baselinePath, null);
    assert.equal(ambiguous.baselineError, 'BASELINE_AMBIGUOUS');
  });
});

test('生成件缺失时记 GENERATED_NOT_FOUND 不抛异常，摘要仍完整落盘', async () => {
  await withTempDir(async (dir) => {
    const { locations, project } = prepareProject(dir, { withGenerated: false });
    let compareCalls = 0;
    const summary = await runProject({
      ctx: {
        root: dir,
        roundId: 'R4',
        timeoutMin: 240,
        pollIntervalMs: 1,
        client: makeClient(),
        compareRound: async () => { compareCalls += 1; throw new Error('不应调用'); },
        log: () => {},
      },
      project,
    });
    assert.equal(compareCalls, 0);
    assert.equal(summary.generatedProduced, false);
    assert.equal(summary.failureCode, 'GENERATED_NOT_FOUND');
    assert.ok(summary.failureCodes.includes('GENERATED_NOT_FOUND'));
    assert.equal(summary.status, 'PARTIAL');
    assert.equal(summary.workId, 'work-1');
    assert.equal(summary.formation.steps.length, 3);
    assert.equal(summary.formation.steps[0].lastReason, '主笔完成');
    assert.deepEqual(Object.keys(summary.metrics).sort(), [...METRIC_FIELDS].sort());
    assert.equal(summary.metrics.pagePlanCoverage, null);
    for (const field of METRIC_FIELDS) assert.ok(field in summary.metrics);
    assert.equal(existsSync(locations.projectSummaryPath), true);
    assert.deepEqual(JSON.parse(readFileSync(locations.projectSummaryPath, 'utf8')).failureCode, 'GENERATED_NOT_FOUND');
  });
});

test('A6/DVP 正式正向流程：本地 HTTP 鉴权成功 + 受权消费 + QC 封存 + 冻结对账通过才写对照与摘要', async () => {
  await withTempDir(async (dir) => {
    const { locations, project, generatedSha, freeze, freezeInputDigest } = await seedFormalDvp(dir, { leadRunId: 'run-lead-9' });
    const captured = [];
    await withReceiptServer((req) => {
      if (req.headers.authorization !== `Bearer ${FORMAL_TOKEN}`) return { status: 401, body: { code: 'UNAUTHENTICATED' } };
      return { status: 200, body: dvpConsumeBody({ sha: generatedSha, inputDigest: freezeInputDigest, producerRunId: 'run-lead-9' }) };
    }, async ({ base, requests }) => {
      const logs = [];
      const summary = await runProject({
        ctx: {
          ...dvpFormalCtx({ dir, base, freeze, compareRound: fakeCompareRound(captured) }),
          client: makeClient({
            view: terminalView('run-lead-9'),
            runContext: authorizedRunContext(join(dir, 'P1', 'workspace')),
          }),
          log: (line) => logs.push(line),
        },
        project,
      });
      assert.equal(captured.length, 1);
      assert.deepEqual(captured[0], {
        baselinePath: locations.baselinePath,
        generatedPath: locations.generatedPath,
        roundId: 'R4',
        runId: 'run-lead-9',
        outDir: locations.compareOutDir,
      });
      assert.equal(requests.length, 1);
      assert.ok(requests[0].url.includes('consumerRunId=run-consumer-1'), '控制面按显式 consumerRunId 授权');
      assert.equal(requests[0].headers.authorization, `Bearer ${FORMAL_TOKEN}`);
      assert.equal(requests[0].headers['x-dsh-kind'], 'operator');
      assert.equal(summary.status, 'SUCCEEDED');
      assert.equal(summary.terminalState, 'COMPLETE');
      assert.equal(summary.formalScoring, true);
      assert.equal(summary.receiptId, 'receipt-dvp-1');
      assert.equal(summary.revision, 1);
      assert.equal(summary.freezeReceiptReconciled, true);
      assert.equal(summary.expectedDigestSource, 'control-plane-verified-artifact');
      assert.equal(summary.exitCode, 0);
      assert.equal(summary.deliverableExcelPath, locations.deliverableExcelPath);
      assert.equal(existsSync(locations.deliverableExcelPath), true);
      assert.equal(readFileSync(locations.deliverableExcelPath, 'utf8'), 'full-diff-bytes');
      assert.equal(summary.metrics.pagePlanCoverage, 1);
      assert.equal(summary.metrics.ruleScaleRatio, 0.8);
      assert.equal(summary.metrics.typeDistSimilarity, 0.9);
      assert.equal(summary.metrics.designCoverage, 0.85);
      assert.equal(summary.metrics.ruleValidRate, 0.75);
      assert.equal(summary.metrics.codingConsistency, 0.95);
      assert.equal(summary.metrics.overallRatio, 0.86);
      assert.equal(summary.metrics.diffTotal, 2);
      const fetched = JSON.parse(readFileSync(locations.projectSummaryPath, 'utf8'));
      assert.equal(fetched.deliverableExcelPath, locations.deliverableExcelPath);
      assert.equal(JSON.stringify(summary).includes(FORMAL_TOKEN), false);
      assert.equal(logs.join('\n').includes(FORMAL_TOKEN), false);
      assert.equal(findLeadRunId(terminalView('run-lead-9')), 'run-lead-9');
      // EL-02：缺 lead runId 不再回退占位 'scoring'，返回 null 由调用方拒绝。
      assert.equal(findLeadRunId({ steps: [{ stepId: 'lead', runId: null }] }), null);
      assert.equal(findLeadRunId({ steps: [{ stepId: 'contribute-1', runId: 'x' }] }), null);
      assert.deepEqual(formationStepsSummary({ steps: [{ stepId: 'lead', state: 'DONE', runId: 'r', lastReason: 'ok', extra: 1 }] }), [
        { stepId: 'lead', roleId: null, state: 'DONE', runId: 'r', lastReason: 'ok' },
      ]);
    });
  });
});

test('A6/CR01 反向：DVP 控制面消费 401（无授权）时阻断正式评分、仅诊断且无正式落盘', async () => {
  await withTempDir(async (dir) => {
    const { locations, project, freeze } = await seedFormalDvp(dir);
    let compareCalls = 0;
    await withReceiptServer(() => ({ status: 401, body: { code: 'UNAUTHENTICATED' } }), async ({ base, requests }) => {
      const summary = await runProject({
        ctx: dvpFormalCtx({
          dir,
          base,
          freeze,
          compareRound: async () => { compareCalls += 1; throw new Error('未授权不得进入正式评分'); },
        }),
        project,
      });
      assert.equal(requests.length, 1);
      assert.equal(requests[0].headers.authorization, `Bearer ${FORMAL_TOKEN}`);
      assert.equal(compareCalls, 0);
      assert.ok(summary.failureCodes.includes('RECEIPT_SOURCE_UNAVAILABLE'));
      assert.ok(summary.failureCodes.includes('FORMAL_STATE_NOT_COMPLETE'));
      assert.equal(summary.formalScoring, false);
      assert.equal(summary.status, 'PARTIAL');
      assert.notEqual(summary.exitCode, 0);
      assert.equal(summary.deliverableExcelPath, null);
      assert.equal(existsSync(locations.deliverableExcelPath), false);
      assert.equal(summary.metrics.overallRatio, null);
    });
  });
});

test('A6/CR08 反向：DVP 终稿与 QC 封存错版时 ARTIFACT_DIGEST_MISMATCH 阻断，不进入正式评分', async () => {
  await withTempDir(async (dir) => {
    const { locations, project, freeze, freezeInputDigest } = await seedFormalDvp(dir);
    const otherSha = createHash('sha256').update('other-version').digest('hex');
    let compareCalls = 0;
    await withReceiptServer(() => ({
      status: 200,
      body: dvpConsumeBody({ sha: otherSha, inputDigest: freezeInputDigest }),
    }), async ({ base }) => {
      const summary = await runProject({
        ctx: dvpFormalCtx({
          dir,
          base,
          freeze,
          compareRound: async () => { compareCalls += 1; throw new Error('错版不得进入正式评分'); },
        }),
        project,
      });
      assert.equal(compareCalls, 0);
      assert.ok(summary.failureCodes.includes('ARTIFACT_DIGEST_MISMATCH'));
      assert.ok(summary.failureCodes.includes('FORMAL_STATE_NOT_COMPLETE'));
      assert.equal(summary.formalScoring, false);
      assert.equal(summary.status, 'PARTIAL');
      assert.notEqual(summary.exitCode, 0);
      assert.equal(summary.deliverableExcelPath, null);
      assert.equal(existsSync(locations.deliverableExcelPath), false);
    });
  });
});

test('A6/CR08 反向：DVP 缺消费 grant（verdict.authorized=false）时 FINAL_RECEIPT_INVALID 阻断', async () => {
  await withTempDir(async (dir) => {
    const { locations, project, freeze } = await seedFormalDvp(dir);
    let compareCalls = 0;
    await withReceiptServer(() => ({
      status: 200,
      body: { verdict: { authorized: false, consumerRunId: 'run-consumer-1' }, diagnosis: 'consumer:unauthorized' },
    }), async ({ base }) => {
      const summary = await runProject({
        ctx: dvpFormalCtx({
          dir,
          base,
          freeze,
          compareRound: async () => { compareCalls += 1; throw new Error('缺 grant 不得进入正式评分'); },
        }),
        project,
      });
      assert.equal(compareCalls, 0);
      assert.ok(summary.failureCodes.includes('FINAL_RECEIPT_INVALID'));
      assert.ok(summary.failureCodes.includes('FORMAL_STATE_NOT_COMPLETE'));
      assert.equal(summary.formalScoring, false);
      assert.equal(summary.status, 'PARTIAL');
      assert.notEqual(summary.exitCode, 0);
      assert.equal(summary.deliverableExcelPath, null);
      assert.equal(existsSync(locations.deliverableExcelPath), false);
    });
  });
});

test('A7 控制面产物鉴权：verifyLeadGeneratedSha 复用受信操作员通道（本地 HTTP 成功 / 401 / 跨源重定向拒绝）', async () => {
  await withTempDir(async (dir) => {
    const { locations, generatedSha } = await seedFormalDvp(dir);
    const resultPath = join(locations.workspaceDir, '.platform', 'runs', 'run-lead-1', 'platform-result.json');
    writeFileSync(resultPath, JSON.stringify({ summary: 'no-structured-sha' }));
    const view = terminalView('run-lead-1');
    await withReceiptServer((req) => {
      if (req.url !== '/api/runs/run-lead-1/artifacts') return { status: 404, body: {} };
      if (req.headers.authorization !== `Bearer ${FORMAL_TOKEN}`) return { status: 401, body: { code: 'UNAUTHENTICATED' } };
      return {
        status: 200,
        body: { items: [{ name: 'P1_DVP_R4_TemplateMatched.xlsx', digest: `sha256:${generatedSha}` }] },
      };
    }, async ({ base, requests }) => {
      const logs = [];
      const verdict = await verifyLeadGeneratedSha({
        workspaceDir: locations.workspaceDir,
        generatedPath: locations.generatedPath,
        formationView: view,
        controlBase: `${base}/api`,
        token: FORMAL_TOKEN,
        log: (line) => logs.push(line),
      });
      assert.equal(verdict.status, 'match');
      assert.equal(requests.length, 1);
      assert.equal(requests[0].headers.authorization, `Bearer ${FORMAL_TOKEN}`);
      assert.equal(requests[0].headers['x-dsh-kind'], 'operator');
      assert.equal(requests[0].headers['x-dsh-subject'], 'operator:local-workbench');
      assert.equal(logs.join('\n').includes(FORMAL_TOKEN), false);
      assert.equal(JSON.stringify(verdict).includes(FORMAL_TOKEN), false);
    });
    await withReceiptServer(() => ({ status: 401, body: { code: 'UNAUTHENTICATED' } }), async ({ base, requests }) => {
      const logs = [];
      const verdict = await verifyLeadGeneratedSha({
        workspaceDir: locations.workspaceDir,
        generatedPath: locations.generatedPath,
        formationView: view,
        controlBase: `${base}/api`,
        token: 'unit-fixture-wrong-token',
        log: (line) => logs.push(line),
      });
      assert.equal(verdict.status, 'skipped');
      assert.equal(verdict.reason, 'PLATFORM_ARTIFACTS_UNAVAILABLE');
      assert.equal(requests.length, 1);
      assert.equal(requests[0].headers.authorization, 'Bearer unit-fixture-wrong-token');
      assert.equal(logs.join('\n').includes('unit-fixture-wrong-token'), false);
    });
    await withReceiptServer(() => ({
      status: 302,
      headers: { Location: 'http://127.0.0.1:9/other-origin' },
      body: undefined,
    }), async ({ base, requests }) => {
      const logs = [];
      const verdict = await verifyLeadGeneratedSha({
        workspaceDir: locations.workspaceDir,
        generatedPath: locations.generatedPath,
        formationView: view,
        controlBase: `${base}/api`,
        token: FORMAL_TOKEN,
        log: (line) => logs.push(line),
      });
      assert.equal(verdict.status, 'skipped');
      assert.equal(verdict.reason, 'PLATFORM_ARTIFACTS_UNAVAILABLE');
      assert.equal(requests.length, 1);
      assert.equal(logs.join('\n').includes(FORMAL_TOKEN), false);
    });
  });
});

test('A7 未授权：控制面 artifacts 401 时 DVP 正式链只诊断、无正式产物', async () => {
  await withTempDir(async (dir) => {
    const { locations, project, freeze } = await seedFormalDvp(dir);
    const resultPath = join(locations.workspaceDir, '.platform', 'runs', 'run-lead-1', 'platform-result.json');
    writeFileSync(resultPath, JSON.stringify({ summary: 'no-structured-sha' }));
    let compareCalls = 0;
    await withReceiptServer(() => ({ status: 401, body: { code: 'UNAUTHENTICATED' } }), async ({ base }) => {
      const summary = await runProject({
        ctx: dvpFormalCtx({
          dir,
          base,
          freeze,
          compareRound: async () => { compareCalls += 1; throw new Error('未授权不得进入正式评分'); },
        }),
        project,
      });
      assert.equal(compareCalls, 0);
      assert.equal(summary.formalScoring, false);
      assert.ok(summary.failureCodes.includes('RECEIPT_SOURCE_UNAVAILABLE'));
      assert.ok(summary.failureCodes.includes('FORMAL_STATE_NOT_COMPLETE'));
      assert.equal(summary.terminalState, 'MISSING_DIGEST');
      assert.equal(summary.shaVerdict.status, 'skipped');
      assert.notEqual(summary.exitCode, 0);
      assert.equal(existsSync(locations.deliverableExcelPath), false);
    });
  });
});

test('A6/CR08 兼容：DVP SCORING_RECEIPT_AUTHORITY 关时仅诊断，不调用 compareRound、无正式落盘', async () => {
  await withTempDir(async (dir) => {
    const { locations, project } = await seedFormalDvp(dir);
    let compareCalls = 0;
    let fetchCalls = 0;
    const summary = await runProject({
      ctx: {
        root: dir,
        roundId: 'R4',
        timeoutMin: 240,
        pollIntervalMs: 1,
        client: makeClient(),
        env: {},
        fetchImpl: async () => { fetchCalls += 1; throw new Error('关态不得请求控制面'); },
        compareRound: async () => { compareCalls += 1; throw new Error('关态不得正式评分'); },
        log: () => {},
      },
      project,
    });
    assert.equal(fetchCalls, 0);
    assert.equal(compareCalls, 0);
    assert.ok(summary.failureCodes.includes('SCORING_RECEIPT_AUTHORITY_DISABLED'));
    assert.equal(summary.formalScoring, false);
    assert.equal(summary.status, 'PARTIAL');
    assert.equal(summary.terminalState, null);
    assert.equal(summary.deliverableExcelPath, null);
    assert.equal(existsSync(locations.deliverableExcelPath), false);
    assert.equal(
      existsSync(locations.compareOutDir)
        && readdirSync(locations.compareOutDir).some((name) => name !== 'generation-round-summary.json'),
      false,
    );
    assert.equal(existsSync(locations.projectSummaryPath), true);
  });
});

test('compareRound 抛错时记失败码不抛异常；对照引擎缺失给出清晰错误', async () => {
  await withTempDir(async (dir) => {
    const { project, generatedSha, freeze, freezeInputDigest } = await seedFormalDvp(dir);
    const boom = new Error('COMPARE_FILE_NOT_FOUND: 生成件损坏');
    boom.code = 'COMPARE_FILE_NOT_FOUND';
    await withReceiptServer(() => ({
      status: 200,
      body: dvpConsumeBody({ sha: generatedSha, inputDigest: freezeInputDigest }),
    }), async ({ base }) => {
      const summary = await runProject({
        ctx: dvpFormalCtx({
          dir,
          base,
          freeze,
          compareRound: async () => { throw boom; },
        }),
        project,
      });
      assert.equal(summary.failureCode, 'COMPARE_FILE_NOT_FOUND');
      assert.equal(summary.status, 'PARTIAL');
      assert.equal(summary.formalScoring, true);
      assert.equal(summary.deliverableExcelPath, null);
      for (const field of METRIC_FIELDS) assert.equal(summary.metrics[field], null);
    });

    const missingEngineRoot = join(dir, 'no-plugins-here');
    assert.equal(compareEnginePath(missingEngineRoot), join(missingEngineRoot, 'plugins', 'dm-dvp', 'lib', 'index.js'));
    await assert.rejects(() => loadCompareRound(missingEngineRoot), /COMPARE_ENGINE_MISSING/);
  });
});

test('dry-run 只打印步骤与目标文本，不调用 fetch、不写任何文件', async () => {
  await withTempDir(async (dir) => {
    const { locations, project } = prepareProject(dir, { withGenerated: true });
    let fetchCalls = 0;
    let compareCalls = 0;
    const client = createClient({
      controlBase: 'http://ctl/api',
      knowledgeBase: 'http://kn',
      token: CREDENTIAL,
      fetchImpl: async () => { fetchCalls += 1; throw new Error('dry-run 不应调用 fetch'); },
    });
    const logs = [];
    const result = await runProject({
      ctx: {
        root: dir,
        roundId: 'R4',
        timeoutMin: 240,
        dryRun: true,
        client,
        compareRound: async () => { compareCalls += 1; throw new Error('dry-run 不应评分'); },
        log: (line) => logs.push(line),
      },
      project,
    });
    assert.equal(result.dryRun, true);
    assert.equal(fetchCalls, 0);
    assert.equal(compareCalls, 0);
    assert.equal(existsSync(locations.compareOutDir), false);
    assert.equal(existsSync(locations.deliverableDir), false);
    assert.equal(existsSync(locations.projectSummaryPath), false);
    const output = logs.join('\n');
    assert.ok(output.includes(locations.protocolDir));
    assert.ok(output.includes(locations.alsDir));
    assert.ok(output.includes(locations.crfDir));
    assert.ok(output.includes(locations.generatedPath));
    assert.ok(output.includes("scenarioId='dvp.produce'"));
    assert.ok(output.includes(locations.deliverableExcelPath));
    assert.ok(output.includes(result.goalText));
    assert.ok(!output.includes(CREDENTIAL));
    assert.ok(!/Bearer\s+\S/i.test(output));
  });
});

test('队形超时返回 timedOut 并记录各步 lastReason 与 FORMATION_TIMEOUT', async () => {
  await withTempDir(async (dir) => {
    const { project } = prepareProject(dir, { withGenerated: false });
    const view = {
      scenarioId: SCENARIO_ID,
      steps: [
        { stepId: 'lead', roleId: 'clinical.dm-programmer', state: 'RUNNING', runId: 'run-lead-1', lastReason: '仍在生成' },
        { stepId: 'review', roleId: 'clinical.qc', state: 'PENDING', runId: null, lastReason: null },
      ],
    };
    let clock = 0;
    let polls = 0;
    const client = {
      createWork: async () => ({ status: 201, json: { workId: 'work-timeout' }, text: '{}' }),
      startFormation: async () => ({ status: 201, json: view, text: '{}' }),
      getFormation: async () => { polls += 1; return { status: 200, json: view }; },
    };
    const summary = await runProject({
      ctx: {
        root: dir,
        roundId: 'R4',
        timeoutMin: 1,
        pollIntervalMs: 20_000,
        client,
        compareRound: async () => { throw new Error('生成件缺失时不应评分'); },
        now: () => clock,
        sleep: async (ms) => { clock += ms; },
        log: () => {},
      },
      project,
    });
    assert.ok(polls >= 2);
    assert.equal(summary.formation.timedOut, true);
    assert.equal(summary.formation.steps[0].lastReason, '仍在生成');
    assert.ok(summary.failureCodes.includes('FORMATION_TIMEOUT'));
    assert.ok(summary.failureCodes.includes('GENERATED_NOT_FOUND'));
    assert.equal(summary.status, 'PARTIAL');
  });
});

test('队形任一步骤 FAILED 时立即结束并记 FORMATION_FAILED，不再超时空等', async () => {
  await withTempDir(async (dir) => {
    const { project } = prepareProject(dir, { withGenerated: false });
    const view = {
      scenarioId: SCENARIO_ID,
      steps: [
        { stepId: 'lead', roleId: 'clinical.dm-programmer', state: 'FAILED', runId: 'run-lead-1', lastReason: 'Bearer secret-token 生成失败' },
        { stepId: 'review', roleId: 'clinical.qc', state: 'PENDING', runId: null, lastReason: null },
      ],
    };
    let clock = 0;
    let polls = 0;
    const client = {
      createWork: async () => ({ status: 201, json: { workId: 'work-failed' }, text: '{}' }),
      startFormation: async () => ({ status: 201, json: view, text: '{}' }),
      getFormation: async () => { polls += 1; return { status: 200, json: view }; },
    };
    const summary = await runProject({
      ctx: {
        root: dir,
        roundId: 'R4',
        timeoutMin: 1,
        pollIntervalMs: 20_000,
        client,
        compareRound: async () => { throw new Error('队形失败后不应评分'); },
        now: () => clock,
        sleep: async (ms) => { clock += ms; },
        log: () => {},
      },
      project,
    });
    assert.equal(polls, 1);
    assert.equal(summary.formation.timedOut, false);
    assert.equal(summary.formation.failed, true);
    assert.equal(summary.formation.failedSteps.length, 1);
    assert.ok(summary.failureCodes.includes('FORMATION_FAILED'));
    assert.ok(!summary.failureCodes.includes('FORMATION_TIMEOUT'));
    assert.equal(summary.status, 'PARTIAL');
    assert.ok(summary.failureReason.includes('lead'));
    assert.ok(!summary.failureReason.includes('secret-token'));
  });
});

test('HTTP 全链路：建工作不含场景字段、发队形用 dvp.produce、不泄漏 token', async () => {
  await withTempDir(async (dir) => {
    const { locations, project, generatedSha, freeze, freezeInputDigest } = await seedFormalDvp(dir, { leadRunId: 'run-lead-http' });
    const calls = [];
    const view = terminalView('run-lead-http');
    const client = createClient({
      controlBase: 'http://ctl/api',
      knowledgeBase: 'http://kn',
      token: CREDENTIAL,
      fetchImpl: async (url, init) => {
        const body = init.body ? JSON.parse(init.body) : undefined;
        calls.push({ url, method: init.method, body, headers: init.headers });
        if (url === 'http://ctl/api/works' && init.method === 'POST') return fakeResponse(201, { workId: 'work-http' });
        if (url === 'http://ctl/api/works/work-http/formation' && init.method === 'POST') return fakeResponse(201, view);
        if (url === 'http://ctl/api/works/work-http/formation' && init.method === 'GET') return fakeResponse(200, view);
        if (url === 'http://ctl/api/runs/run-lead-http' && init.method === 'GET') {
          return fakeResponse(200, authorizedRunContext(locations.workspaceDir)('run-lead-http'));
        }
        throw new Error(`unexpected request ${init.method} ${url}`);
      },
    });
    const captured = [];
    await withReceiptServer((req) => {
      if (req.headers.authorization !== `Bearer ${FORMAL_TOKEN}`) return { status: 401, body: { code: 'UNAUTHENTICATED' } };
      return { status: 200, body: dvpConsumeBody({ sha: generatedSha, inputDigest: freezeInputDigest, producerRunId: 'run-lead-http' }) };
    }, async ({ base }) => {
      const summary = await runProject({
        ctx: {
          ...dvpFormalCtx({ dir, base, freeze, compareRound: fakeCompareRound(captured) }),
          client,
        },
        project,
      });
      const createCall = calls.find((call) => call.url === 'http://ctl/api/works');
      assert.ok(createCall);
      assert.equal(createCall.body.projectId, 'proj-1');
      assert.equal(createCall.body.appId, 'ec.dvp');
      assert.equal(createCall.body.appVersion, DEFAULT_APP_VERSION);
      assert.equal(createCall.body.title, 'P1 DVP R4 生成');
      assert.equal(createCall.body.workspaceId, 'ws-1');
      assert.equal(createCall.body.batch, 'R4');
      assert.ok(createCall.body.goal.includes(locations.protocolDir));
      assert.ok(!createCall.body.goal.includes('manual-secret-baseline.xlsx'));
      assert.equal('scenario' in createCall.body, false);
      assert.equal('scenarioId' in createCall.body, false);
      const formationPost = calls.find((call) => call.method === 'POST' && call.url.endsWith('/formation'));
      assert.deepEqual(formationPost.body, { scenarioId: 'dvp.produce' });
      assert.ok(!JSON.stringify(calls).includes(CREDENTIAL));
      assert.ok(!JSON.stringify(calls).includes(FORMAL_TOKEN));
      assert.equal(summary.workId, 'work-http');
      assert.equal(captured[0].runId, 'run-lead-http');
      assert.equal(summary.status, 'SUCCEEDED');
    });
  });
});

test('单个项目抛错不中断整轮：并发池不 reject，其余项目结果与汇总保留', async () => {
  await withTempDir(async (dir) => {
    const { project: good, locations, generatedSha, freeze, freezeInputDigest } = await seedFormalDvp(dir);
    const badDir = join(dir, 'Broken');
    const bad = { dir: 'Broken', shortName: 'Broken', projectId: 'proj-2', workspaceId: 'ws-2', projectDir: badDir };
    const ctx = {
      root: dir,
      roundId: 'R4',
      timeoutMin: 240,
      pollIntervalMs: 1,
      client: makeClient({ runContext: authorizedRunContext(join(dir, 'P1', 'workspace')) }),
      env: { SCORING_RECEIPT_AUTHORITY: '1', DVP_RUN_FREEZE: '1', DSH_CONTROL_BASE: 'http://ctl/api' },
      consumerRuns: { P1: 'run-consumer-1' },
      token: FORMAL_TOKEN,
      freeze,
      fetchImpl: fakeConsumeFetch(dvpConsumeBody({ sha: generatedSha, inputDigest: freezeInputDigest })),
      compareRound: fakeCompareRound([]),
      log: () => {},
    };
    const summaries = await runPool([good, bad], 2, (project) => runProject({ ctx, project }));
    assert.equal(summaries[0].status, 'SUCCEEDED');
    assert.equal(summaries[1].status, 'FAILED');
    assert.ok(summaries[1].failureCodes.includes('PROJECT_DIR_MISSING'));
    assert.equal(existsSync(locations.deliverableExcelPath), true);
    const path = mergeRoundSummary({ root: dir, roundId: 'R4', summaries });
    const stored = JSON.parse(readFileSync(path, 'utf8'));
    assert.deepEqual(stored.projects.map((item) => item.project), ['Broken', 'P1']);
    assert.equal(stored.projects.find((item) => item.project === 'P1').status, 'SUCCEEDED');
  });
});

test('写项目摘要失败时只在 stderr 记一行并继续返回摘要', async () => {
  await withTempDir(async (dir) => {
    const { project, locations } = prepareProject(dir, { shortName: 'P1', withGenerated: true });
    writeFileSync(join(project.projectDir, 'workspace', '4-DVP', 'comparison'), 'blocking-file');
    const errors = [];
    const originalError = console.error;
    console.error = (...args) => errors.push(args.join(' '));
    try {
      const summary = await runProject({
        ctx: {
          root: dir,
          roundId: 'R4',
          timeoutMin: 240,
          pollIntervalMs: 1,
          client: makeClient(),
          compareRound: fakeCompareRound([]),
          log: () => {},
        },
        project,
      });
      assert.equal(summary.project, 'P1');
      assert.equal(errors.length, 1);
      assert.ok(errors[0].includes('写摘要失败'));
    } finally {
      console.error = originalError;
    }
    assert.equal(existsSync(locations.projectSummaryPath), false);
  });
});

test('指标摘要字段齐全、差异总数计算与汇总合并落盘', async () => {
  assert.deepEqual(Object.keys(summarizeMetrics()), METRIC_FIELDS);
  assert.deepEqual(Object.keys(emptyMetricsSummary()).sort(), [...METRIC_FIELDS].sort());
  const empty = summarizeMetrics(null);
  for (const field of METRIC_FIELDS) assert.equal(empty[field], null);
  assert.equal(diffTotalOf({ totals: { union: 12, matched: 5 } }), 7);
  assert.equal(diffTotalOf({ pages: [{ differing: 2 }], others: [{ differing: 3 }] }), 5);
  assert.equal(diffTotalOf(null), null);
  const partial = summarizeMetrics({ pagePlanCoverage: 1, overallRatio: 0.5 });
  assert.equal(partial.pagePlanCoverage, 1);
  assert.equal(partial.overallRatio, 0.5);
  assert.equal(partial.ruleValidRate, null);

  await withTempDir(async (dir) => {
    const first = mergeRoundSummary({
      root: dir,
      roundId: 'R4',
      summaries: [
        { project: 'P2', status: 'PARTIAL', metrics: emptyMetricsSummary() },
        { project: 'P1', status: 'SUCCEEDED', metrics: emptyMetricsSummary() },
      ],
    });
    assert.equal(first, summaryCollectionPath({ root: dir, roundId: 'R4' }));
    assert.ok(first.endsWith(join('.runtime', 'train-20261218', 'SUMMARY', 'generation-round-R4-summary.json')));
    const firstPayload = JSON.parse(readFileSync(first, 'utf8'));
    assert.deepEqual(firstPayload.projects.map((item) => item.project), ['P1', 'P2']);
    mergeRoundSummary({
      root: dir,
      roundId: 'R4',
      summaries: [{ project: 'P1', status: 'FAILED', metrics: emptyMetricsSummary() }],
    });
    const secondPayload = JSON.parse(readFileSync(first, 'utf8'));
    assert.deepEqual(secondPayload.projects.map((item) => item.project), ['P1', 'P2']);
    assert.equal(secondPayload.projects[0].status, 'FAILED');
    assert.equal(secondPayload.projects[1].status, 'PARTIAL');
  });
});


test('baselineFile 指定时选中该文件，即使基线目录里有多个 xlsx', async () => {
  await withTempDir(async (dir) => {
    const projectDir = join(dir, 'P1');
    const planDir = join(projectDir, 'baseline', '4-Data Validation Plan');
    mkdirSync(planDir, { recursive: true });
    writeFileSync(join(planDir, 'a.xlsx'), 'a');
    writeFileSync(join(planDir, 'b.xlsx'), 'b');
    const locations = locateProjectFiles({ projectDir, shortName: 'P1', roundId: 'R4', baselineFile: 'b.xlsx' });
    assert.equal(locations.baselinePath, join(planDir, 'b.xlsx'));
    assert.equal(locations.baselineError, null);
  });
});

test('baselineFile 指定但不存在时返回 BASELINE_FILE_NOT_FOUND', async () => {
  await withTempDir(async (dir) => {
    const projectDir = join(dir, 'P1');
    const planDir = join(projectDir, 'baseline', '4-Data Validation Plan');
    mkdirSync(planDir, { recursive: true });
    writeFileSync(join(planDir, 'a.xlsx'), 'a');
    const locations = locateProjectFiles({ projectDir, shortName: 'P1', roundId: 'R4', baselineFile: 'missing.xlsx' });
    assert.equal(locations.baselinePath, null);
    assert.equal(locations.baselineError, 'BASELINE_FILE_NOT_FOUND');
  });
});

test('baselineFile 含路径分隔符或为 . / .. 时返回 BASELINE_FILE_INVALID', async () => {
  await withTempDir(async (dir) => {
    const projectDir = join(dir, 'P1');
    const planDir = join(projectDir, 'baseline', '4-Data Validation Plan');
    mkdirSync(planDir, { recursive: true });
    writeFileSync(join(planDir, 'a.xlsx'), 'a');
    const backsep = 'sub' + String.fromCharCode(92) + 'a.xlsx';
    for (const bad of ['sub/a.xlsx', backsep, '.', '..']) {
      const locations = locateProjectFiles({ projectDir, shortName: 'P1', roundId: 'R4', baselineFile: bad });
      assert.equal(locations.baselinePath, null, '应拒绝: ' + bad);
      assert.equal(locations.baselineError, 'BASELINE_FILE_INVALID', '应拒绝: ' + bad);
    }
  });
});

// ---------------------------------------------------------------------------
// REV-DSH r5-A：DVP 正式链——受权消费 run 只认显式按项目映射（入口 --consumer-runs），
// 缺失 fail-closed 记 CONSUMER_RUN_MISSING，绝不从 producer/lead 步补，也不进入评分。
// ---------------------------------------------------------------------------

test('REV-DSH r5-A 参数：--consumer-runs 按项目解析与非法形状拒绝', () => {
  assert.deepEqual(
    parseArgs(['--round', 'R4', '--consumer-runs', 'P1=run-a, P2=run-b']).consumerRuns,
    { P1: 'run-a', P2: 'run-b' },
  );
  assert.throws(() => parseArgs(['--round', 'R4', '--consumer-runs', 'bad']), /ARGUMENT_INVALID/);
  assert.throws(() => parseArgs(['--round', 'R4', '--consumer-runs', 'P1=']), /ARGUMENT_INVALID/);
  assert.throws(() => parseArgs(['--round', 'R4', '--consumer-runs', 'P1=run-a,P1=run-b']), /ARGUMENT_INVALID/);
});

test('REV-DSH r5-A 反向：DVP 正式链缺显式受权消费 run 时不取 lead、不入评分', async () => {
  await withTempDir(async (dir) => {
    const { locations, project } = prepareProject(dir, { withGenerated: true });
    let fetchCalls = 0;
    let compareCalls = 0;
    const summary = await runProject({
      ctx: {
        root: dir,
        roundId: 'R4',
        timeoutMin: 240,
        pollIntervalMs: 1,
        client: makeClient(),
        env: { SCORING_RECEIPT_AUTHORITY: '1', DSH_CONTROL_BASE: 'http://ctl/api' },
        fetchImpl: async () => { fetchCalls += 1; throw new Error('缺受权消费 run 时不得请求控制面'); },
        compareRound: async () => { compareCalls += 1; throw new Error('正式评分未放行时不应评分'); },
        log: () => {},
      },
      project,
    });
    assert.equal(fetchCalls, 0);
    assert.equal(compareCalls, 0);
    assert.ok(summary.failureCodes.includes('CONSUMER_RUN_MISSING'));
    assert.ok(summary.failureCodes.includes('FORMAL_STATE_NOT_COMPLETE'));
    assert.equal(summary.formalScoring, false);
    assert.equal(summary.deliverableExcelPath, null);
    assert.equal(existsSync(locations.deliverableExcelPath), false);
    assert.equal(summary.status, 'PARTIAL');
    assert.equal(summary.terminalState, 'MISSING_DIGEST');
  });
});

// ---------------------------------------------------------------------------
// R1-QC/r1 AC4：受权 QC 封存终稿判定与真实 producer 绑定（仅新增用例，原有断言不动）
// ---------------------------------------------------------------------------

test('R1-QC AC4 正向：受权 QC 封存新版（lead 写簿差异）按封存终稿判 COMPLETE 并实际评分', async () => {
  await withTempDir(async (dir) => {
    const { locations, project, generatedSha, freeze, freezeInputDigest } = await seedFormalDvp(dir);
    // 主笔写簿为旧版（合法新修订）：磁盘交付件与 lead 写簿不一致，QC 封存=磁盘实算。
    writeFileSync(
      join(locations.workspaceDir, '.platform', 'runs', 'run-lead-1', 'platform-result.json'),
      JSON.stringify({ workbookSha256: createHash('sha256').update('lead-older-draft').digest('hex') }),
    );
    const captured = [];
    await withReceiptServer(() => ({
      status: 200,
      body: dvpConsumeBody({ sha: generatedSha, inputDigest: freezeInputDigest }),
    }), async ({ base }) => {
      const summary = await runProject({
        ctx: dvpFormalCtx({ dir, base, freeze, compareRound: fakeCompareRound(captured) }),
        project,
      });
      assert.equal(captured.length, 1);
      assert.equal(summary.terminalState, 'COMPLETE');
      assert.equal(summary.formalScoring, true);
      assert.equal(summary.status, 'SUCCEEDED');
      assert.ok(!summary.failureCodes.includes('ARTIFACT_DIGEST_MISMATCH'));
    });
  });
});

test('R1-QC AC4 反向：receipt.producerRunId 与当轮 lead 不一致（错 producer/跨轮）拒绝，compare=0', async () => {
  await withTempDir(async (dir) => {
    const { locations, project, generatedSha, freeze, freezeInputDigest } = await seedFormalDvp(dir);
    writeFileSync(
      join(locations.workspaceDir, '.platform', 'runs', 'run-lead-1', 'platform-result.json'),
      JSON.stringify({ workbookSha256: createHash('sha256').update('lead-older-draft').digest('hex') }),
    );
    const captured = [];
    await withReceiptServer(() => ({
      status: 200,
      body: dvpConsumeBody({ sha: generatedSha, inputDigest: freezeInputDigest, producerRunId: 'run-lead-other-round' }),
    }), async ({ base }) => {
      const summary = await runProject({
        ctx: dvpFormalCtx({ dir, base, freeze, compareRound: fakeCompareRound(captured) }),
        project,
      });
      assert.equal(captured.length, 0);
      assert.equal(summary.formalScoring, false);
      assert.ok(summary.failureCodes.includes('FINAL_RECEIPT_INVALID'));
      assert.ok(summary.failureCodes.includes('FORMAL_STATE_NOT_COMPLETE'));
      assert.equal(summary.terminalState, 'STALE_ARTIFACT');
      assert.equal(existsSync(locations.deliverableExcelPath), false);
    });
  });
});

test('R1-QC AC4 反向：当轮 lead run 缺失时先拒且不请求控制面，compare=0', async () => {
  await withTempDir(async (dir) => {
    const { locations, project, freeze } = await seedFormalDvp(dir);
    const captured = [];
    let fetchCalls = 0;
    const view = {
      ...terminalView(),
      steps: terminalView().steps.map((step) => (step.stepId === 'lead' ? { ...step, runId: null } : step)),
    };
    const summary = await runProject({
      ctx: {
        ...dvpFormalCtx({ dir, base: 'http://127.0.0.1:1', freeze, compareRound: fakeCompareRound(captured) }),
        client: makeClient({ view, runContext: authorizedRunContext(join(dir, 'P1', 'workspace')) }),
        fetchImpl: async () => { fetchCalls += 1; throw new Error('lead run 缺失不得请求控制面'); },
      },
      project,
    });
    assert.equal(fetchCalls, 0, '空 qcLeadRunId 不得发控制面消费请求');
    assert.equal(captured.length, 0);
    assert.equal(summary.formalScoring, false);
    assert.ok(summary.failureCodes.includes('FINAL_RECEIPT_INVALID'));
    assert.ok(summary.failureCodes.includes('FORMAL_STATE_NOT_COMPLETE'));
    assert.equal(summary.status, 'PARTIAL');
    assert.equal(existsSync(locations.deliverableExcelPath), false);
  });
});

test('R1-QC AC4 反向：receipt.roundId 与当轮 roundId 不一致拒绝，compare=0', async () => {
  await withTempDir(async (dir) => {
    const { locations, project, generatedSha, freeze, freezeInputDigest } = await seedFormalDvp(dir);
    const captured = [];
    const body = dvpConsumeBody({ sha: generatedSha, inputDigest: freezeInputDigest });
    body.receipt.roundId = 'R9';
    await withReceiptServer(() => ({ status: 200, body }), async ({ base, requests }) => {
      const summary = await runProject({
        ctx: dvpFormalCtx({ dir, base, freeze, compareRound: fakeCompareRound(captured) }),
        project,
      });
      assert.equal(requests.length, 1);
      assert.equal(captured.length, 0);
      assert.equal(summary.formalScoring, false);
      assert.ok(summary.failureCodes.includes('FINAL_RECEIPT_INVALID'));
      assert.ok(summary.failureCodes.includes('FORMAL_STATE_NOT_COMPLETE'));
      assert.equal(summary.status, 'PARTIAL');
      assert.equal(existsSync(locations.deliverableExcelPath), false);
    });
  });
});

test('R1-QC AC4 反向：回执缺 parentReceiptId 拒绝，compare=0', async () => {
  await withTempDir(async (dir) => {
    const { project, generatedSha, freeze, freezeInputDigest } = await seedFormalDvp(dir);
    const captured = [];
    const body = dvpConsumeBody({ sha: generatedSha, inputDigest: freezeInputDigest });
    delete body.receipt.parentReceiptId;
    await withReceiptServer(() => ({ status: 200, body }), async ({ base }) => {
      const summary = await runProject({
        ctx: dvpFormalCtx({ dir, base, freeze, compareRound: fakeCompareRound(captured) }),
        project,
      });
      assert.equal(captured.length, 0);
      assert.equal(summary.formalScoring, false);
      assert.ok(summary.failureCodes.includes('FINAL_RECEIPT_INVALID'));
      assert.ok(summary.failureCodes.includes('FORMAL_STATE_NOT_COMPLETE'));
    });
  });
});

test('R1-QC AC4 反向：verifiedArtifact.parentReceiptId 与回执父ID冲突拒绝，compare=0', async () => {
  await withTempDir(async (dir) => {
    const { project, generatedSha, freeze, freezeInputDigest } = await seedFormalDvp(dir);
    const captured = [];
    const body = dvpConsumeBody({ sha: generatedSha, inputDigest: freezeInputDigest });
    body.verifiedArtifact.parentReceiptId = 'receipt-parent-conflict';
    await withReceiptServer(() => ({ status: 200, body }), async ({ base }) => {
      const summary = await runProject({
        ctx: dvpFormalCtx({ dir, base, freeze, compareRound: fakeCompareRound(captured) }),
        project,
      });
      assert.equal(captured.length, 0);
      assert.equal(summary.formalScoring, false);
      assert.ok(summary.failureCodes.includes('FINAL_RECEIPT_INVALID'));
      assert.ok(summary.failureCodes.includes('FORMAL_STATE_NOT_COMPLETE'));
    });
  });
});

test('R1-QC AC4 反向：verdict.authorized=false 无授权拒绝，compare=0', async () => {
  await withTempDir(async (dir) => {
    const { project, generatedSha, freeze, freezeInputDigest } = await seedFormalDvp(dir);
    const captured = [];
    const body = dvpConsumeBody({ sha: generatedSha, inputDigest: freezeInputDigest });
    body.verdict = { authorized: false, consumerRunId: 'run-consumer-1' };
    await withReceiptServer(() => ({ status: 200, body }), async ({ base }) => {
      const summary = await runProject({
        ctx: dvpFormalCtx({ dir, base, freeze, compareRound: fakeCompareRound(captured) }),
        project,
      });
      assert.equal(captured.length, 0);
      assert.equal(summary.formalScoring, false);
      assert.ok(summary.failureCodes.includes('FINAL_RECEIPT_INVALID'));
      assert.ok(summary.failureCodes.includes('FORMAL_STATE_NOT_COMPLETE'));
    });
  });
});

test('R1-QC AC4 反向：QC 封存摘要与磁盘实算不一致（错封存）拒绝，compare=0', async () => {
  await withTempDir(async (dir) => {
    const { project, generatedSha, freeze, freezeInputDigest } = await seedFormalDvp(dir);
    const captured = [];
    const otherSha = createHash('sha256').update('qc-seal-other-version').digest('hex');
    await withReceiptServer(() => ({
      status: 200,
      body: dvpConsumeBody({ sha: otherSha, inputDigest: freezeInputDigest }),
    }), async ({ base }) => {
      const summary = await runProject({
        ctx: dvpFormalCtx({ dir, base, freeze, compareRound: fakeCompareRound(captured) }),
        project,
      });
      assert.equal(captured.length, 0);
      assert.equal(summary.formalScoring, false);
      assert.ok(summary.failureCodes.includes('ARTIFACT_DIGEST_MISMATCH'));
      assert.ok(summary.failureCodes.includes('FORMAL_STATE_NOT_COMPLETE'));
    });
  });
});
